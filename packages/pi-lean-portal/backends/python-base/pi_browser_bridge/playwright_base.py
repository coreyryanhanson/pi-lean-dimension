"""
PlaywrightBridge — async Playwright browser automation bridge.

Subclasses set engine metadata (``_plugin_name``, ``_user_agent``,
``_install_hint``), implement ``_launch_browser()``, and optionally set the
quirks flags documented in ``contributed/README.md``.

Protocol: newline-delimited JSON-RPC 2.0 over stdin/stdout (see
``transport.py``). Requires Python Playwright >= 1.64.1. The TypeScript
adapter spawns the process, sends ``ping`` then ``browser.init`` with the
protocol version and plugin config, and drives requests until ``shutdown``
or EOF. Named profiles live on the TypeScript side; the bridge receives
``storageState`` on navigate, reuses live contexts per task, and recreates a
closed page inside a preserved context. Browser lifecycle state lives in
``browser_lifecycle.py``; evaluation and CSP-safe read-only helpers live in
``evaluate.py``.
"""

import asyncio
import base64
import contextlib
import json
import os
import re
import sys
import time
from collections.abc import Awaitable, Callable
from typing import Any

from .accessibility import AriaParseResult, build_locator_args, parse_snapshot
from .bot_detection import check_bot_detection, check_bot_error_message
from .browser_data import NAV_SETTLE, QUIRKS
from .browser_lifecycle import BrowserLifecycle
from .evaluate import (
    evaluate_page,
    install_readonly_extractor,
    read_only_extractor_script,
)
from .navigation_settle import (
    goto_with_budget,
    wait_for_navigation_settle,
)
from .page_session import setup_page_session
from .transport import make_notification, make_success_response

from .protocol_runtime import BridgeRuntime, SessionNotFoundError

# ─── Playwright import (lazy, for better error messages) ──────────────

try:
    from playwright.async_api import TimeoutError as PlaywrightTimeout
    from playwright.async_api import async_playwright  # type: ignore[import-unresolved]

    HAS_PLAYWRIGHT = True
except ImportError:
    HAS_PLAYWRIGHT = False
    async_playwright = None  # type: ignore[assignment]
    PlaywrightTimeout = TimeoutError  # type: ignore[misc]


# ─── Playwright version floor ─────────────────────────────────────────

MIN_PLAYWRIGHT_VERSION: tuple[int, ...] = (1, 64, 1)
_MIN_PLAYWRIGHT_VERSION_STR = ".".join(str(part) for part in MIN_PLAYWRIGHT_VERSION)


def _installed_playwright_version() -> tuple[int, ...] | None:
    """Return the installed Playwright version tuple, or None when unknown."""
    with contextlib.suppress(Exception):
        from playwright import _repo_version  # type: ignore[import-unresolved]

        raw_tuple = getattr(_repo_version, "version_tuple", None)
        if raw_tuple:
            parts = tuple(int(part) for part in raw_tuple)
            if parts:
                return parts

    try:
        from importlib.metadata import version as _dist_version

        raw = _dist_version("playwright")
    except Exception:
        return None

    numbers: list[int] = []
    for part in raw.split("."):
        match = re.match(r"(\d+)", part)
        if match is None:
            break
        numbers.append(int(match.group(1)))
    return tuple(numbers) if numbers else None


# ─── Nav-settle constants (loaded from shared browser-data.json) ──────

_DOM_STABILIZE_JS: str = NAV_SETTLE["domStabilizationJs"]

#: Bound for Playwright close/stop calls so a hung driver cannot wedge cleanup.
_RESOURCE_CLOSE_TIMEOUT_S: float = 5.0


# ─── Shared helper for bridge entry points ───────────────────────────


def check_playwright_or_exit(browser: str) -> None:
    """Check Playwright is installed; write the install hint to stderr and exit.

    Intended for use in bridge ``if __name__ == "__main__"`` blocks: the
    TypeScript ``PythonPluginAdapter`` surfaces stderr in its pre-handshake
    failure message.

    Args:
        browser: The browser channel name (e.g. ``"chromium"``, ``"firefox"``).
    """
    if not HAS_PLAYWRIGHT:
        msg = (
            f"ERROR: Playwright {browser} is not installed.\n"
            "Run the following commands to install:\n"
            f"  pip install -U 'playwright>={_MIN_PLAYWRIGHT_VERSION_STR}'\n"
            f"  playwright install {browser}\n"
        )
        print(msg.strip(), file=sys.stderr, flush=True)
        sys.exit(1)


def _parse_snapshot_tree(
    snap_text: str,
) -> tuple[AriaParseResult, dict[str, dict[str, Any]]]:
    """Parse an accessibility snapshot and build its element map off-loop."""
    parsed = parse_snapshot(snap_text)
    elements = {
        ref: {
            "role": node.role,
            "name": node.name,
            "props": list(node.props),
            "depth": node.depth,
            "raw": node.raw,
            "occurrenceIndex": node.occurrence_index,
            "parentRef": node.parent_ref,
        }
        for ref, node in parsed.elements.items()
    }
    return parsed, elements


class PlaywrightBridge(BridgeRuntime):
    """Base class for Playwright-based browser bridges.

    Subclasses set engine-specific attributes and implement
    ``_launch_browser()``; navigation, interaction, console, cookie, and
    storage operations are shared.
    """

    # ── Subclass contract ─────────────────────────────────────────

    #: Plugin identifier for log output (e.g. "chromium-py", "firefox-py").
    _plugin_name: str = ""

    #: Fallback user-agent string (used when ``_capture_user_agent`` is False or the dynamic probe fails).
    _user_agent: str = ""

    #: When True, dynamically probes the real UA from an about:blank page at lazy browser init.
    #: Set for engines (like Firefox) whose UA may change across Playwright versions.
    _capture_user_agent: bool = False

    #: When True, ``create_browser_context`` grants Chrome's Local Network
    #: Access permission context-wide so pages can fetch local helper servers
    #: (Chrome 138+ gates this behind a prompt headless cannot answer).
    #: Chromium-family engines only; Firefox does not gate localhost fetches.
    _local_network_access: bool = False

    #: Engine-specific install hint (shown when browser executable missing).
    _install_hint: str = ""

    # ── Stealth quirks ───────────────────────────────────────────────
    #
    # Opt-in flags for fingerprint-managed stealth engines; all default off.
    # The authoritative flag table lives in ``contributed/README.md``.
    #

    #: Omit viewport/user_agent from ``create_browser_context`` so the
    #: fingerprint package can supply them.
    _fingerprint_managed_context: bool = QUIRKS["fingerprint_managed_context"]

    #: Prefix prepended to ``page.evaluate`` expressions (e.g. ``"mw:"``).
    _eval_prefix: str = QUIRKS["eval_prefix"]

    #: Use ``page.mouse.wheel`` for scrolling instead of ``window.scrollBy``.
    _scroll_via_wheel: bool = QUIRKS["scroll_via_wheel"]

    #: Pass ``no_viewport=True`` to ``new_context`` (skip setDefaultViewport).
    _skip_default_viewport: bool = QUIRKS["skip_default_viewport"]

    #: Skip ``networkidle`` waits in navigation settle and ``goBack``.
    _skip_networkidle: bool = QUIRKS["skip_networkidle"]

    #: Wrap ``do_evaluate`` scripts in ``eval(<json>)`` before prefixing.
    _wrap_mw_eval_in_eval: bool = QUIRKS["wrap_mw_eval_in_eval"]

    #: Retry ``do_evaluate`` once after a transient
    #: ``Execution context was destroyed`` error.
    _retry_context_destroyed: bool = QUIRKS["retry_context_destroyed"]

    #: Serve read-only extractor evals from the ``<meta id="__pi-extract">``
    #: tag written by an init script instead of calling ``page.evaluate``.
    #: ponytail: stashed result is stale across SPA route changes until next
    #: load; fine for navigate→inspect. Re-run on demand if SPA freshness matters.
    _csp_safe_readonly_via_init_script: bool = QUIRKS[
        "csp_safe_readonly_via_init_script"
    ]

    #: Settle poll budget (ms) when no ``framenavigated`` event fires.
    _settle_budget_ms: int = NAV_SETTLE["settleTimeoutMs"]

    #: Wait for URL stability for 150 ms in the no-nav settle poll.
    _url_stability_settle: bool = False

    #: Quirk flags reported by ``browser.describeQuirks`` as
    #: ``(class attribute, fallback default)`` pairs; descriptor keys drop the
    #: leading underscore. Definitions live in shared ``browser-data.json``.
    #: Internal tunables (``_settle_budget_ms``, ``_url_stability_settle``) stay
    #: out of the descriptor.
    _QUIRK_FLAGS: tuple[tuple[str, Any], ...] = tuple(
        (f"_{name}", default) for name, default in QUIRKS.items()
    )

    # ── Session storage (persists across RPC calls) ─────────────

    #: Per-taskId session data: {task_id: {...}}.
    #: The dict contents are backend-specific (page, context, etc.).
    sessions: dict[str, dict[str, Any]]

    #: Per-taskId element cache: {task_id: AriaParseResult}.
    element_caches: dict[str, AriaParseResult]

    # ── Shared Playwright lifecycle (owned by BrowserLifecycle) ──

    def __init__(self) -> None:
        super().__init__()
        self.sessions = {}
        self.element_caches = {}
        # Extractor script from browser.init; set by
        # _register_readonly_extractor_init_script and gated in do_evaluate.
        self._readonly_extractor_script: str = ""
        self._lifecycle = BrowserLifecycle(
            launch_browser=lambda: self._launch_browser(),
            should_capture_user_agent=lambda: bool(self._capture_user_agent),
            install_hint=lambda: self._install_hint,
            log=self._log,
            has_playwright=lambda: HAS_PLAYWRIGHT,
            min_playwright_version=lambda: _MIN_PLAYWRIGHT_VERSION_STR,
            start_playwright=lambda: async_playwright().start(),  # type: ignore[union-attr]
            is_shutting_down=lambda: self._shutting_down,
            should_defer_teardown=lambda: bool(self.sessions or self._requests),
            close_timeout=lambda: _RESOURCE_CLOSE_TIMEOUT_S,
            clear_sessions=self._clear_browser_sessions,
            notify_disconnected=self._write_disconnected_notification,
        )

    # Subclass contract: _launch_browser() reads self._pw after
    # BrowserLifecycle starts Playwright; lifecycle state otherwise lives in
    # self._lifecycle.
    @property
    def _pw(self) -> Any:
        return self._lifecycle.pw

    def _init_compatibility_error(self) -> str | None:
        pw_version = _installed_playwright_version()
        floor = _MIN_PLAYWRIGHT_VERSION_STR
        if pw_version is None:
            return (
                "Could not determine the installed Python Playwright version; "
                f"pi-lean-portal requires Playwright >= {floor}. Upgrade with: "
                f"pip install -U 'playwright>={floor}'"
            )
        if pw_version < MIN_PLAYWRIGHT_VERSION:
            version_str = ".".join(str(part) for part in pw_version)
            return (
                f"Python Playwright {version_str} is too old; pi-lean-portal "
                f"requires Playwright >= {floor} for async cancellation. "
                f"Upgrade with: pip install -U 'playwright>={floor}'"
            )
        return None

    # ── Plugin config (forwarded via browser.init) ───────────────

    @property
    def plugin_config(self) -> dict[str, Any]:
        """Return the plugin config dict forwarded from the TypeScript adapter.

        Populated by the ``browser.init`` RPC handler.  Always returns a
        dict (empty when no init was received) so subclasses can safely
        call ``self.plugin_config.get("launch", {})``.
        """
        return self._plugin_config

    # ── Session helpers ─────────────────────────────────────────

    def get_session(self, task_id: str) -> dict[str, Any] | None:
        """Get the session data for a task, or None."""
        return self.sessions.get(task_id)

    def require_session(self, task_id: str) -> dict[str, Any]:
        """Get the session for a task, raising SESSION_ERROR if absent."""
        session = self.get_session(task_id)
        if session is None:
            raise SessionNotFoundError(
                f"No active session for task '{task_id}'. Call browser.navigate first."
            )
        return session

    def _session_live(self, task_id: str | None) -> bool:
        if not isinstance(task_id, str):
            return False
        session = self.sessions.get(task_id)
        return bool(session and session.get("context") is not None)

    def _liveness_data(self, request: Any = None) -> dict[str, Any]:
        task_id = request.task_id if request else None
        data: dict[str, Any] = {
            "sessionLive": self._session_live(task_id),
        }
        bid = request.browser_id if request is not None else None
        if bid is None and isinstance(task_id, str):
            session = self.sessions.get(task_id)
            if session is not None:
                bid = session.get("browserId")
        if bid is not None:
            data["browserId"] = bid
        return data

    def _browser_is_current(
        self,
        browser: Any = None,
        browser_id: str | None = None,
    ) -> bool:
        """Whether the shared browser is running and matches any given identity."""
        return self._lifecycle.is_current(browser=browser, browser_id=browser_id)

    def _session_matches_current_browser(self, session: dict[str, Any]) -> bool:
        return (
            self._browser_is_current()
            and session.get("browserId") == self._lifecycle.browser_id
        )

    def _cancelled_response(
        self, request: Any, liveness: dict[str, Any]
    ) -> dict[str, Any]:
        if request.method != "browser.navigate":
            return super()._cancelled_response(request, liveness)
        url = request.params.get("url")
        result = self._navigate_result(
            url if isinstance(url, str) else "",
            success=False,
            error="Navigation cancelled.",
            liveness=liveness,
        )
        result["errorKind"] = "cancelled"
        return make_success_response(request.id, result)

    async def _ensure_live_page(self, task_id: str, session: dict[str, Any]) -> bool:
        """Ensure a reused session has an open page; replace a closed page in place."""
        context = session.get("context")
        if context is None:
            return False
        page = session.get("page")
        if page is not None and not self._is_page_closed(page):
            return True
        try:
            new_page = await context.new_page()
        except Exception as exc:
            self._log(
                "navigation",
                resource="pageRecreate",
                success=False,
                error=str(exc),
            )
            return False
        session.update(self._setup_page_session(new_page))
        self.element_caches.pop(task_id, None)
        return True

    async def ensure_session(
        self, task_id: str, config: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """Get or create a session for the given task."""
        session = self.get_session(task_id)
        if session is not None:
            if not self._session_matches_current_browser(session):
                await self._close_detached_session(task_id, session)
            elif await self._ensure_live_page(task_id, session):
                return session
            else:
                await self._close_detached_session(task_id, session)
        new_session = await self.create_browser_session(task_id, config or {})
        if not self._session_matches_current_browser(new_session):
            await self._close_detached_session(task_id, new_session)
            raise RuntimeError("Browser disconnected during session creation")
        self.sessions[task_id] = new_session
        self.register_request_cleanup(
            lambda: self._close_detached_session(task_id, new_session)
        )
        self.set_request_browser_id(
            new_session.get("browserId") or self._lifecycle.browser_id
        )
        return new_session

    def get_element_cache(self, task_id: str) -> AriaParseResult | None:
        """Get the cached element parse result for a task, or None."""
        return self.element_caches.get(task_id)

    def set_element_cache(self, task_id: str, result: AriaParseResult) -> None:
        """Store a parsed element cache for a task."""
        self.element_caches[task_id] = result

    # ── Subclass extension point ───────────────────────────────

    async def _launch_browser(self) -> Any:
        """Create and return a Playwright Browser.

        Called from ``_ensure_playwright()`` after ``self._pw`` has been
        started.  Subclasses must await ``self._pw.chromium.launch(...)``
        or ``self._pw.firefox.launch(...)`` with engine-specific args.

        Raises:
            Exception: if the browser executable cannot be found or
                launched.  The base class catches this and re-raises with
                the engine-specific ``_install_hint``.
        """
        raise NotImplementedError("Subclass must override _launch_browser")

    # ── User-agent capture (probe-then-cache) ──────────────────────

    @property
    def effective_user_agent(self) -> str:
        """Return the cached dynamic UA, or the hardcoded fallback.

        When ``_capture_user_agent`` is True and the probe succeeded,
        returns the UA captured from an about:blank page.  Otherwise
        falls back to ``_user_agent``.
        """
        return self._lifecycle.cached_ua or self._user_agent

    async def _capture_ua(self, browser: Any = None) -> None:
        """Dynamically probe the real user-agent from a throwaway about:blank page."""
        await self._lifecycle.capture_ua(browser)

    # ── Debug logging ───────────────────────────────────────────

    @property
    def _debug(self) -> bool:
        """Whether structured debug logging is enabled."""
        return os.environ.get("BROWSER_DEBUG") == "1"

    def _log(self, event: str, **data: Any) -> None:
        """Structured debug log to stderr when BROWSER_DEBUG=1."""
        if self._debug:
            print(
                f"[browser] {event}: {json.dumps(data, default=str)}",
                file=sys.stderr,
                flush=True,
            )

    def _log_op(self, event: str, ctx: dict, result: dict) -> dict:
        """Log the operation result and return it."""
        if self._debug:
            log_data = dict(ctx)
            log_data["success"] = result.get("success", False)
            if result.get("error"):
                log_data["error"] = result["error"]
            self._log(event, **log_data)
        return result

    # ── Shared lifecycle delegation ────────────────────────────

    async def _close_bounded(
        self, resource: Any, method: str, *, event: str, name: str
    ) -> None:
        await self._lifecycle.close_bounded(resource, method, event=event, name=name)

    async def _rollback_startup(self, pw: Any, browser: Any) -> None:
        await self._lifecycle.rollback_startup(pw, browser)

    def _maybe_schedule_teardown(self) -> None:
        self._lifecycle.maybe_schedule_teardown()

    def _clear_browser_sessions(self) -> None:
        for task_id in list(self.sessions.keys()):
            self.sessions.pop(task_id, None)
            self.element_caches.pop(task_id, None)

    def _write_disconnected_notification(self, browser_id: str) -> None:
        self._write_response(
            make_notification(
                "browser.event",
                {
                    "event": "disconnected",
                    "browserId": browser_id,
                },
            )
        )

    def _handle_browser_disconnected(self, browser: Any, browser_id: str) -> None:
        self._lifecycle.handle_browser_disconnected(browser, browser_id)

    async def _ensure_playwright(self) -> tuple[Any, Any]:
        """Return the shared ``(pw, browser)`` pair, starting if needed."""
        return await self._lifecycle.ensure_playwright()

    async def _cancel_pending_startup(self) -> None:
        await self._lifecycle.cancel_startup()

    async def _await_teardown(self) -> None:
        await self._lifecycle.await_teardown()

    # ── Session lifecycle ──────────────────────────────────────────

    async def create_browser_context(self, config: dict[str, Any]) -> Any:
        """Create a new isolated BrowserContext for a task session.

        Applies the default viewport, :attr:`effective_user_agent`, and
        ``storageState`` from config — **unless**
        :attr:`_fingerprint_managed_context` is True, in which case viewport
        and user_agent are omitted so the stealth fingerprint package can
        generate them from the fingerprint without being clobbered.
        (fingerprint packages inject at browser launch via
        ``AsyncNewBrowser``; some stealth engines patch ``browser.new_context``.)

        Context creation always goes through ``browser.new_context(**kwargs)``.
        Stealth backends that need fingerprint injection at context creation
        time can override this method; the shipped Camoufox bridge injects at
        browser launch time and needs no override.

        Starts Playwright tracing if ``BROWSER_TRACE_DIR`` is set.

        Returns a Playwright ``BrowserContext`` (no Page yet).
        """
        _pw, browser = await self._ensure_playwright()

        context_kwargs: dict[str, Any] = {}
        if not self._fingerprint_managed_context:
            # Shipped bridges: hard-coded defaults.
            context_kwargs["viewport"] = {"width": 1280, "height": 720}
            user_agent = self.effective_user_agent
            if user_agent:
                context_kwargs["user_agent"] = user_agent
        elif self._skip_default_viewport:
            # The stealth binary rejects the ``isMobile`` property that
            # Playwright Firefox includes in ``Browser.setDefaultViewport``.
            # Skip the call entirely.
            context_kwargs["no_viewport"] = True
        # When fingerprint-managed, ONLY pass storage_state (and let the
        # fingerprint package set viewport/UA/screen/dpr).  proxy/geolocation
        # are forwarded by stealth subclasses at browser launch via their
        # ``_launch_browser`` override (e.g. ``camoufox.AsyncNewBrowser``).
        storage_state = config.get("storageState")
        if storage_state is not None:
            context_kwargs["storage_state"] = storage_state

        context = await browser.new_context(**context_kwargs)
        try:
            if self._local_network_access:
                try:
                    await context.grant_permissions(["local-network-access"])
                except Exception as e:  # pre-LNA Chromium: nothing to grant
                    self._log("grantLocalNetworkAccess", success=False, error=str(e))

            # Start Playwright trace capture if BROWSER_TRACE_DIR is set.
            _trace_dir = os.environ.get("BROWSER_TRACE_DIR")
            if _trace_dir:
                with contextlib.suppress(Exception):
                    await context.tracing.start(
                        screenshots=True,
                        snapshots=True,
                        sources=True,
                    )
                    self._log(
                        "tracing",
                        taskId=config.get("_task_id", "shared"),
                        action="start",
                        dir=_trace_dir,
                    )  # Best-effort

            # CSP-safe read-only eval path (see _register_readonly_extractor_init_script).
            if self._csp_safe_readonly_via_init_script:
                await self._register_readonly_extractor_init_script(context)
            if not self._browser_is_current(browser=browser):
                raise RuntimeError("Browser disconnected during context creation")
        except (asyncio.CancelledError, Exception):
            with contextlib.suppress(Exception):
                await context.close()
            raise

        return context

    async def _register_readonly_extractor_init_script(self, context: Any) -> None:
        """Stash the read-only extractor result in ``<meta id="__pi-extract">``.

        No-op with a debug log when the script is absent; ``do_evaluate`` then
        falls back to ``page.evaluate``.
        """
        script = read_only_extractor_script(self.plugin_config)
        if not script:
            self._log(
                "registerReadonlyExtractor",
                taskId="shared",
                success=False,
                reason="readOnlyExtractorScript not present in plugin config",
            )
            return
        self._readonly_extractor_script = script
        await install_readonly_extractor(context, script, self._log)

    def _setup_page_session(self, page: Any) -> dict[str, Any]:
        """Attach console capture and dialog handlers to a new page."""
        return setup_page_session(page, self._log)

    async def create_browser_session(
        self, task_id: str, config: dict[str, Any]
    ) -> dict[str, Any]:
        """Create a new BrowserContext + Page for the given task.

        Reuses the shared Playwright instance and Browser across tasks.
        Returns a session dict containing the page, context, and
        console-message accumulator.

        If ``config`` contains a ``storageState`` key, it is passed
        to :meth:`create_browser_context` to restore cookies and
        localStorage.
        """
        context = await self.create_browser_context({**config, "_task_id": task_id})
        page = None
        try:
            browser_id = self._lifecycle.browser_id
            if not self._browser_is_current(browser_id=browser_id):
                raise RuntimeError("Browser disconnected during session creation")
            page = await context.new_page()
            if not self._browser_is_current(browser_id=browser_id):
                raise RuntimeError("Browser disconnected during session creation")
            session = self._setup_page_session(page)
            session["context"] = context
            session["browserId"] = browser_id
            return session
        except (asyncio.CancelledError, Exception):
            await self._close_bounded(page, "close", event="cleanup", name="page")
            await self._close_bounded(context, "close", event="cleanup", name="context")
            raise

    async def _close_session_resources(
        self, task_id: str, session: dict[str, Any]
    ) -> None:
        """Close a session's page/context with individually guarded closes."""
        context: Any = session.get("context")
        page: Any = session.get("page")
        if page:
            for event, handler_key in (
                ("console", "_console_handler"),
                ("dialog", "_dialog_handler"),
                ("crash", "_crash_handler"),
            ):
                handler = session.get(handler_key)
                try:
                    if handler is not None:
                        page.remove_listener(event, handler)
                except Exception as exc:
                    self._log(
                        "cleanup",
                        resource=f"{event}Listener",
                        error=str(exc),
                    )
            try:
                dialog_tasks: set[asyncio.Task[Any]] = session.get(
                    "_dialog_tasks", set()
                )
                for task in list(dialog_tasks):
                    task.cancel()
                if dialog_tasks:
                    await asyncio.gather(*dialog_tasks, return_exceptions=True)
            except Exception as exc:
                self._log("cleanup", resource="dialogTasks", error=str(exc))
            if not self._is_page_closed(page):
                await self._close_bounded(page, "close", event="cleanup", name="page")

        # Stop and save Playwright trace if BROWSER_TRACE_DIR is set.
        _trace_dir = os.environ.get("BROWSER_TRACE_DIR")
        if _trace_dir and context:
            try:
                os.makedirs(_trace_dir, exist_ok=True)
                _trace_path = os.path.join(
                    _trace_dir,
                    f"trace-{task_id}-{int(time.time() * 1000)}.zip",
                )
                await context.tracing.stop(path=_trace_path)
                self._log("tracing", taskId=task_id, action="stop", dir=_trace_dir)
            except Exception as exc:
                # Best-effort: a failed trace save must not fail cleanup.
                self._log(
                    "tracing", taskId=task_id, action="stop-failed", error=str(exc)
                )

        if context:
            await self._close_bounded(context, "close", event="cleanup", name="context")

    async def close_browser_session(self, task_id: str) -> None:
        """Close the BrowserContext (and Page) for the given task.

        Closes the session's context directly and removes its session state.
        Named profiles and storage-state persistence are handled on the
        TypeScript side via ``storage-state.ts``.
        """
        session = self.sessions.get(task_id)
        if session is not None:
            await self._close_detached_session(task_id, session)
            return
        self.element_caches.pop(task_id, None)
        self._maybe_schedule_teardown()

    async def _close_detached_session(
        self, task_id: str, session: dict[str, Any]
    ) -> None:
        """Close a session's resources and remove its state if still registered."""
        await self._close_session_resources(task_id, session)
        if self.sessions.get(task_id) is session:
            self.sessions.pop(task_id, None)
            self.element_caches.pop(task_id, None)
        self._maybe_schedule_teardown()

    # ── Internal helpers ───────────────────────────────────────────

    def _get_page(self, task_id: str) -> Any:
        session = self.require_session(task_id)
        return session["page"]

    @staticmethod
    def _is_page_closed(page: Any) -> bool:
        try:
            return bool(page.is_closed())
        except Exception:
            return False

    def _get_dialog_events(self, task_id: str) -> list[dict[str, str]]:
        session = self.get_session(task_id)
        if not session:
            return []
        log: list[dict[str, str]] = session.get("dialog_log", [])
        events: list[dict[str, str]] = []
        for e in log[-10:]:
            event = {"type": e["type"], "message": e["message"]}
            if "handledAs" in e:
                event["handledAs"] = e["handledAs"]
            events.append(event)
        return events

    async def _take_snapshot_and_cache(
        self, task_id: str, page: Any
    ) -> tuple[str, int, dict[str, dict[str, Any]]]:
        try:
            snap_text: str = await page.aria_snapshot()
        except Exception:
            return "(snapshot not available)", 0, {}

        if not snap_text:
            return "(no accessibility tree)", 0, {}

        parsed, elements = await asyncio.to_thread(_parse_snapshot_tree, snap_text)
        self.set_element_cache(task_id, parsed)
        return parsed.text, parsed.count, elements

    async def _build_interaction_result(
        self, task_id: str, page: Any, **extra: Any
    ) -> dict[str, Any]:
        snap_text, element_count, elements = await self._take_snapshot_and_cache(
            task_id, page
        )
        result: dict[str, Any] = {
            "success": True,
            "snapshot": snap_text,
            "elementCount": element_count,
            "elements": elements,
            "dialogEvents": self._get_dialog_events(task_id),
        }
        result.update(extra)
        return result

    def _ref_debug_info(self, task_id: str, ref: str) -> tuple[str, str]:
        key = ref.removeprefix("@")
        cache = self.get_element_cache(task_id)
        node = cache.elements.get(key) if cache else None
        return (
            getattr(node, "role", "unknown") if node else "unknown",
            getattr(node, "name", "unknown") if node else "unknown",
        )

    def _locate_element(self, page: Any, task_id: str, ref: str) -> Any:
        """Resolve an @e ref to a Playwright locator.

        Args:
            page: Playwright Page.
            task_id: Task identifier for the element cache.
            ref: Element reference (e.g. "@e5" or "e5").

        Returns:
            A Playwright ``Locator``.

        Raises:
            RuntimeError: if the ref is not in the cache.
        """
        key = ref.removeprefix("@")
        cache = self.get_element_cache(task_id)
        if cache is None:
            raise RuntimeError(
                f"No element cache for task '{task_id}'. "
                "Call browser.navigate or browser.snapshot first."
            )
        node = cache.elements.get(key)
        if node is None:
            raise RuntimeError(
                f"Element @{key} not found in accessibility tree. "
                "Refresh with browser.snapshot first."
            )

        role, kwargs = build_locator_args(node)
        occurrence_index = kwargs.pop("occurrenceIndex", 0)
        locator = page.get_by_role(role, **kwargs)
        # Always use .nth(occurrence_index) to avoid strict-mode violations
        # when multiple elements share the same role+name.  For unique elements
        # (occurrence_index=0) this is equivalent to the bare locator.
        return locator.nth(occurrence_index)

    # ── Navigation settle helpers ───────────────────────────────

    async def _wait_for_navigation_settle(
        self,
        page: Any,
        url_before: str,
        nav_timeout_ms: int = NAV_SETTLE["navTimeoutMs"],
        skip_networkidle: bool = False,
    ) -> tuple[bool, str]:
        """Wait for navigation to settle after a user interaction."""
        return await wait_for_navigation_settle(
            page,
            url_before,
            nav_timeout_ms=nav_timeout_ms,
            skip_networkidle=skip_networkidle,
            settle_budget_ms=self._settle_budget_ms,
            url_stability_settle=self._url_stability_settle,
        )

    # ── Navigation & state ─────────────────────────────────────────

    async def _goto_with_budget(
        self, page: Any, url: str, timeout_ms: int
    ) -> str | None:
        """Navigate within one total deadline; retry transient network errors."""
        return await goto_with_budget(
            page, url, timeout_ms, timeout_error=PlaywrightTimeout
        )

    def _navigate_result(
        self,
        url: str,
        *,
        success: bool,
        title: str = "",
        snapshot: str = "",
        element_count: int = 0,
        error: str | None = None,
        liveness: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        result: dict[str, Any] = {
            "success": success,
            "url": url,
            "title": title,
            "snapshot": snapshot,
            "elementCount": element_count,
        }
        if error is not None:
            result["error"] = error
        if liveness:
            result.update(liveness)
        return result

    async def do_navigate(
        self,
        task_id: str,
        url: str,
        timeout_ms: int = 30_000,
        storageState: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Navigate the browser to a URL.

        Includes retry on transient network errors, DOM stabilisation
        wait, bot detection, and accessibility snapshot.

        An existing live context is reused (its page is recreated if closed);
        a fresh page/context receives ``storageState`` when provided. The
        TypeScript adapter owns profile-change cleanup and storage-state saves.
        """
        _t_start = time.time()
        config: dict[str, Any] = {}
        if storageState is not None:
            config["storageState"] = storageState

        session = await self.ensure_session(task_id, config)
        page: Any = session["page"]
        attempt_browser_id = session.get("browserId") or self._lifecycle.browser_id
        self.set_request_browser_id(attempt_browser_id)

        # ── Navigate (with retry on transient errors) ───────────
        last_error = await self._goto_with_budget(page, url, timeout_ms)

        # ── DOM stabilization wait ──────────────────────────────
        # Stabilization timeout is best-effort — proceed.
        with contextlib.suppress(Exception):
            await page.wait_for_function(
                _DOM_STABILIZE_JS,
                timeout=NAV_SETTLE["navTimeoutMs"],
            )

        # ── Bot detection ───────────────────────────────────────
        bot_detected = await check_bot_detection(page)

        # If navigation failed, also check error message keywords —
        # catches challenge pages that failed to render any HTML body.
        if last_error is not None and check_bot_error_message(last_error):
            bot_detected = True

        # ── Snapshot ────────────────────────────────────────────
        try:
            snap_text, element_count, elements = await self._take_snapshot_and_cache(
                task_id, page
            )
        except Exception:
            snap_text = "(snapshot not available)"
            element_count = 0
            elements = {}

        try:
            title: str = await page.title()
        except Exception:
            title = ""

        liveness: dict[str, Any] = {
            "sessionLive": self._session_live(task_id),
        }
        if attempt_browser_id is not None:
            liveness["browserId"] = attempt_browser_id

        result = self._navigate_result(
            page.url if last_error is None else url,
            success=last_error is None,
            title=title,
            snapshot=snap_text,
            element_count=element_count,
            error=last_error,
            liveness=liveness,
        )
        result["elements"] = elements
        result["botDetected"] = bot_detected
        if last_error is None:
            result["dialogEvents"] = self._get_dialog_events(task_id)
        return self._log_op(
            "navigate",
            {
                "url": url,
                "plugin": self._plugin_name,
                "botDetected": bot_detected,
                "elementCount": element_count,
                "time": round((time.time() - _t_start) * 1000),
            },
            result,
        )

    async def do_cleanup(self, task_id: str) -> dict[str, Any]:
        await self.close_browser_session(task_id)
        return {"success": True}

    async def do_snapshot(self, task_id: str) -> dict[str, Any]:
        session = self.get_session(task_id)
        if session is None or session.get("context") is None:
            result = {
                "success": False,
                "snapshot": "",
                "elementCount": 0,
                "error": "No active session for task.",
                "errorKind": "context-gone",
            }
            return self._log_op("snapshot", {"taskId": task_id}, result)

        page = session.get("page")
        if page is None or self._is_page_closed(page):
            result = {
                "success": False,
                "snapshot": "",
                "elementCount": 0,
                "error": "Page is closed.",
                "errorKind": "page-closed",
            }
            return self._log_op("snapshot", {"taskId": task_id}, result)

        try:
            url = page.url
            title = await page.title()
            snap_text, element_count, elements = await self._take_snapshot_and_cache(
                task_id, page
            )
            if self._is_page_closed(page):
                result = {
                    "success": False,
                    "snapshot": "",
                    "elementCount": 0,
                    "error": "Page is closed.",
                    "errorKind": "page-closed",
                }
            else:
                result = {
                    "success": True,
                    "snapshot": snap_text,
                    "elementCount": element_count,
                    "elements": elements,
                    "dialogEvents": self._get_dialog_events(task_id),
                    "url": url,
                    "title": title,
                }
        except Exception as exc:
            result = {
                "success": False,
                "snapshot": "",
                "elementCount": 0,
                "error": str(exc),
            }
            if self._is_page_closed(page):
                result["errorKind"] = "page-closed"
            elif self.get_session(task_id) is None:
                result["errorKind"] = "context-gone"
        return self._log_op("snapshot", {"taskId": task_id}, result)

    # ── Interaction ─────────────────────────────────────────────────

    async def _run_interaction_op(
        self,
        event: str,
        ctx: dict[str, Any],
        action: Callable[[], Awaitable[dict[str, Any]]],
        error_prefix: str,
    ) -> dict[str, Any]:
        try:
            result = await action()
        except SessionNotFoundError:
            raise
        except Exception as exc:
            result = {
                "success": False,
                "error": f"{error_prefix}: {exc}",
            }
        return self._log_op(event, ctx, result)

    async def do_click(self, task_id: str, ref: str) -> dict[str, Any]:
        _role, _name = self._ref_debug_info(task_id, ref)
        page = self._get_page(task_id)
        ctx = {"taskId": task_id, "ref": ref, "role": _role, "name": _name}

        try:
            locator = self._locate_element(page, task_id, ref)
        except RuntimeError as exc:
            self._log("click", **ctx, result="fail")
            return {"success": False, "error": str(exc)}

        async def _click() -> dict[str, Any]:
            url_before = page.url
            await locator.click(timeout=5_000)
            await self._wait_for_navigation_settle(
                page,
                url_before,
                skip_networkidle=self._skip_networkidle,
            )
            new_url = page.url
            new_title = await page.title()
            return await self._build_interaction_result(
                task_id,
                page,
                newUrl=new_url,
                newTitle=new_title,
            )

        return await self._run_interaction_op("click", ctx, _click, "Click failed")

    async def do_type(self, task_id: str, ref: str, text: str) -> dict[str, Any]:
        _role, _name = self._ref_debug_info(task_id, ref)
        page = self._get_page(task_id)
        ctx = {"taskId": task_id, "ref": ref, "role": _role, "name": _name}

        try:
            locator = self._locate_element(page, task_id, ref)
        except RuntimeError as exc:
            self._log("type", **ctx, result="fail")
            return {"success": False, "error": str(exc)}

        async def _type() -> dict[str, Any]:
            await locator.click(timeout=5_000)  # Focus first
            await locator.fill(text, timeout=5_000)
            return await self._build_interaction_result(task_id, page)

        return await self._run_interaction_op("type", ctx, _type, "Type failed")

    async def do_scroll(self, task_id: str, direction: str) -> dict[str, Any]:
        page = self._get_page(task_id)

        async def _scroll() -> dict[str, Any]:
            delta = 800 if direction == "down" else -800
            if self._scroll_via_wheel:
                # Stealth binaries may run page.evaluate in an isolated world
                # where the eval-write window.scrollBy silently no-ops; drive
                # the scroll via input events instead.
                await page.mouse.wheel(0, delta)
            else:
                await page.evaluate(
                    """(d) => window.scrollBy({ top: d, behavior: 'smooth' })""",
                    delta,
                )
            await asyncio.sleep(0.2)
            return await self._build_interaction_result(task_id, page)

        return await self._run_interaction_op(
            "scroll",
            {"taskId": task_id, "direction": direction},
            _scroll,
            "Scroll failed",
        )

    async def do_go_back(self, task_id: str) -> dict[str, Any]:
        page = self._get_page(task_id)

        async def _go_back() -> dict[str, Any]:
            if self._skip_networkidle:
                # Stealth patched Firefox may not fire networkidle; waiting for
                # it times out (30s default) and loitering in the event loop can
                # deadlock the Juggler driver for subsequent contexts.  Match
                # ``do_navigate``'s load-based settle instead.
                await page.go_back(wait_until="load", timeout=15_000)
            else:
                await page.go_back(wait_until="networkidle")
            await asyncio.sleep(0.3)

            new_url: str | None = None
            new_title: str | None = None
            with contextlib.suppress(Exception):
                new_url = page.url
                new_title = await page.title()

            extra: dict[str, Any] = {}
            if new_url is not None:
                extra["newUrl"] = new_url
            if new_title is not None:
                extra["newTitle"] = new_title
            return await self._build_interaction_result(task_id, page, **extra)

        return await self._run_interaction_op(
            "goBack", {"taskId": task_id}, _go_back, "GoBack failed"
        )

    async def do_press(self, task_id: str, key: str) -> dict[str, Any]:
        page = self._get_page(task_id)

        async def _press() -> dict[str, Any]:
            url_before = page.url
            await page.keyboard.press(key)
            await self._wait_for_navigation_settle(
                page,
                url_before,
                nav_timeout_ms=3000,
                skip_networkidle=self._skip_networkidle,
            )
            new_url = page.url
            new_title = await page.title()
            return await self._build_interaction_result(
                task_id,
                page,
                newUrl=new_url,
                newTitle=new_title,
            )

        return await self._run_interaction_op(
            "press", {"taskId": task_id, "key": key}, _press, "Press failed"
        )

    # ── Media ───────────────────────────────────────────────────────

    async def do_screenshot(
        self,
        task_id: str,
        full_page: bool = False,
    ) -> dict[str, Any]:
        page = self._get_page(task_id)

        try:
            buffer: bytes = await page.screenshot(
                type="jpeg",
                quality=80,
                full_page=full_page,
            )
            b64: str = base64.b64encode(buffer).decode("ascii")
            data_uri: str = f"data:image/jpeg;base64,{b64}"

            return {
                "success": True,
                "dataUri": data_uri,
            }

        except Exception as exc:
            return {
                "success": False,
                "dataUri": "",
                "error": str(exc),
            }

    # ── Console & eval ──────────────────────────────────────────────

    async def do_get_console_messages(self, task_id: str) -> dict[str, Any]:
        session = self.get_session(task_id)
        if session is None:
            return {
                "success": True,
                "messages": [],
            }
        messages: list[dict[str, str]] = session.get("console_messages", [])
        return {
            "success": True,
            "messages": messages,
        }

    async def do_clear_console(self, task_id: str) -> dict[str, Any]:
        session = self.get_session(task_id)
        if session is not None:
            messages = session.get("console_messages")
            if isinstance(messages, list):
                messages.clear()
        return {"success": True}

    async def do_evaluate(
        self, task_id: str, expression: str, *, read_only: bool = False
    ) -> dict[str, Any]:
        """Evaluate JavaScript in the page context.

        Applies ``_eval_prefix``, ``_wrap_mw_eval_in_eval``, and
        ``_retry_context_destroyed``. ``read_only=True`` bypasses prefix/wrap
        and may be served from the CSP-safe meta handoff.
        """
        page = self._get_page(task_id)
        return await evaluate_page(
            page,
            expression,
            task_id=task_id,
            read_only=read_only,
            csp_safe_readonly_via_init_script=self._csp_safe_readonly_via_init_script,
            readonly_extractor_script=self._readonly_extractor_script,
            wrap_mw_eval_in_eval=self._wrap_mw_eval_in_eval,
            eval_prefix=self._eval_prefix,
            retry_context_destroyed=self._retry_context_destroyed,
            log=self._log,
        )

    # ── Cookies & storage state ─────────────────────────────────

    async def do_get_cookies(
        self, task_id: str, urls: list[str] | None = None
    ) -> dict[str, Any]:
        try:
            session = self.require_session(task_id)
            context: Any = session["context"]
            raw = await context.cookies(urls or [])
            # Normalise to our Cookie shape
            cookies = [
                {
                    "name": c["name"],
                    "value": c["value"],
                    "domain": c.get("domain"),
                    "path": c.get("path"),
                    "expires": c.get("expires"),
                    "httpOnly": c.get("httpOnly"),
                    "secure": c.get("secure"),
                    "sameSite": c.get("sameSite"),
                }
                for c in raw
            ]
            return {"success": True, "cookies": cookies}
        except SessionNotFoundError:
            raise
        except Exception as exc:
            return {"success": False, "cookies": [], "error": str(exc)}

    async def do_add_cookies(
        self, task_id: str, cookies: list[dict[str, Any]]
    ) -> dict[str, Any]:
        try:
            session = self.require_session(task_id)
            context: Any = session["context"]
            await context.add_cookies(cookies)
            return {"success": True}
        except SessionNotFoundError:
            raise
        except Exception as exc:
            return {"success": False, "error": str(exc)}

    async def do_clear_cookies(
        self,
        task_id: str,
        name: str | None = None,
        domain: str | None = None,
        path: str | None = None,
    ) -> dict[str, Any]:
        try:
            session = self.require_session(task_id)
            context: Any = session["context"]
            # Playwright Python accepts name/domain/path as kwargs
            kwargs: dict[str, Any] = {}
            if name is not None:
                kwargs["name"] = name
            if domain is not None:
                kwargs["domain"] = domain
            if path is not None:
                kwargs["path"] = path
            await context.clear_cookies(**kwargs)
            return {"success": True}
        except SessionNotFoundError:
            raise
        except Exception as exc:
            return {"success": False, "error": str(exc)}

    async def do_get_storage_state(self, task_id: str) -> dict[str, Any]:
        try:
            session = self.require_session(task_id)
            context: Any = session["context"]
            state: dict[str, Any] = await context.storage_state()
            return {
                "success": True,
                "cookies": state.get("cookies", []),
                "origins": state.get("origins", []),
            }
        except SessionNotFoundError:
            raise
        except Exception as exc:
            return {
                "success": False,
                "cookies": [],
                "origins": [],
                "error": str(exc),
            }

    async def _close_all_for_shutdown(self) -> None:
        for task_id in list(self.sessions.keys()):
            session = self.sessions.pop(task_id, None)
            self.element_caches.pop(task_id, None)
            if session is not None:
                try:
                    await self._close_session_resources(task_id, session)
                except Exception as exc:
                    self._log("shutdown", resource="session", error=str(exc))
        await self._lifecycle.shutdown_browser()
