"""Evaluation and CSP-safe read-only extractor helpers for PlaywrightBridge."""

import contextlib
import json
from collections.abc import Callable
from typing import Any
from urllib.parse import unquote

READONLY_META_ID = "__pi-extract"


def read_only_extractor_script(
    plugin_config: dict[str, Any] | None,
) -> str | None:
    """Return the configured read-only extractor script, if present."""
    script = (plugin_config or {}).get("readOnlyExtractorScript")
    return script if script else None


def build_readonly_extractor_wrapper(script: str) -> str:
    """Build the isolated-world init script that stashes the extractor result."""
    # Strip trailing ';' so ``__r = <script>;`` stays one statement.
    script_body = script
    while script_body.endswith(";"):
        script_body = script_body[:-1]
    # Defer to DOMContentLoaded: document.head exists once parsed, and
    # isolated-world window load events are not delivered on some patched
    # binaries.
    return (
        "(() => {\n"
        "  const __piRun = () => {\n"
        "    let __r;\n"
        "    try { __r = " + script_body + "; }\n"
        "    catch (e) { __r = JSON.stringify({ error: (e && e.message) || String(e) }); }\n"
        "    let __m = document.getElementById('__pi-extract');\n"
        "    if (!__m) { __m = document.createElement('meta'); __m.id = '__pi-extract'; document.head.appendChild(__m); }\n"
        "    __m.setAttribute('content', encodeURIComponent(__r));\n"
        "  };\n"
        "  if (document.readyState !== 'loading') { __piRun(); }\n"
        "  else { document.addEventListener('DOMContentLoaded', __piRun, { once: true }); }\n"
        "})();"
    )


async def install_readonly_extractor(
    context: Any,
    script: str,
    log: Callable[..., None],
) -> None:
    """Attach the read-only extractor meta wrapper to a browser context."""
    try:
        await context.add_init_script(build_readonly_extractor_wrapper(script))
    except Exception as exc:
        log(
            "registerReadonlyExtractor",
            taskId="shared",
            success=False,
            error=str(exc),
        )


async def evaluate_page(
    page: Any,
    expression: str,
    *,
    task_id: str,
    read_only: bool,
    csp_safe_readonly_via_init_script: bool,
    readonly_extractor_script: str,
    wrap_mw_eval_in_eval: bool,
    eval_prefix: str,
    retry_context_destroyed: bool,
    log: Callable[..., None],
) -> dict[str, Any]:
    """Evaluate JavaScript in the page context with prefix/wrap/retry quirks."""
    # CSP-safe read-only handoff: only the registered extractor expression may
    # read the stashed meta; other read_only evals use page.evaluate.
    if (
        read_only
        and csp_safe_readonly_via_init_script
        and readonly_extractor_script
        and expression == readonly_extractor_script
    ):
        try:
            meta = await page.query_selector(f"meta#{READONLY_META_ID}")
            if meta is not None:
                raw = await meta.get_attribute("content")
                if raw:
                    return {"success": True, "result": unquote(raw)}
        except Exception as exc:
            # Fall through to page.evaluate below — on CSP-strict pages that
            # will also fail, but the error message is then the truthful CSP
            # one rather than a meta-read exception.
            log(
                "evaluate",
                taskId=task_id,
                success=False,
                via="csp_safe_meta",
                error=str(exc),
            )
        # Meta missing (page navigated before load fired, or init script not
        # registered). Fall through to page.evaluate as best-effort.

    # Build effective expression before the try block so the retry path can
    # reference it; read-only evals bypass prefix and wrap.
    if read_only:
        effective_expression = expression
    elif wrap_mw_eval_in_eval:
        # ``eval(<json>)`` is a single expression (valid inside a main-world
        # wrapper that requires one) that runs the script verbatim and returns
        # its completion value. ``json.dumps`` safely escapes the script into
        # a JS string literal.
        inner = "eval(" + json.dumps(expression) + ")"
        effective_expression = eval_prefix + inner if eval_prefix else inner
    else:
        effective_expression = eval_prefix + expression if eval_prefix else expression

    try:
        result: Any = await page.evaluate(effective_expression)
        return {
            "success": True,
            "result": result,
        }

    except Exception as exc:
        err_msg = str(exc)
        # Genuine context-destruction recovery: one wait + settle + retry for
        # the transient navigation race; any other error is terminal.
        # ponytail: single retry, no backoff — challenge pages settle in one
        # load cycle; add exponential backoff if a real challenge needs >1.
        retry_destroyed = False
        if retry_context_destroyed:
            retry_destroyed = "Execution context was destroyed" in err_msg
        if retry_destroyed:
            # Best-effort: proceed to retry even if wait fails
            with contextlib.suppress(Exception):
                await page.wait_for_load_state("load")
            # Settle beat: on zero-latency navigations the new execution
            # context isn't propagated yet when the load-wait resolves
            # instantly; retrying within ~10ms of the commit fails with the
            # same context-destroyed error. 100ms covers the swap.
            await page.wait_for_timeout(100)
            try:
                result = await page.evaluate(effective_expression)
                return {"success": True, "result": result}
            except Exception as retry_exc:
                return {"success": False, "error": str(retry_exc)}
        return {
            "success": False,
            "error": err_msg,
        }
