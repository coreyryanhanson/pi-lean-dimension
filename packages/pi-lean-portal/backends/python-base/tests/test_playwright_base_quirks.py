"""
Tests for ``pi_browser_bridge.playwright_base.PlaywrightBridge`` stealth quirk flags.

The quirks change base-class behavior — see the ``Stealth quirks`` docstring
section in ``pi_browser_bridge.playwright_base`` for what each flag does.

These are pure-logic tests — no Playwright browser required.  A small
fake page/context mocks the few Playwright methods the code paths touch.
"""

from typing import Any

import pytest

from conftest import init_bridge, run_async
from fakes import (
    FakeBrowser as _FakeBrowser,
    FakeContext as _FakeContext,
    FakePage as _FakePage,
)
from pi_browser_bridge.browser_lifecycle import BrowserState
from pi_browser_bridge.playwright_base import PlaywrightBridge

# ═══════════════════════════════════════════════════════════════════════
#  Test bridge subclass that uses fakes
# ═══════════════════════════════════════════════════════════════════════


class _FakePlaywrightBridge(PlaywrightBridge):
    """A ``PlaywrightBridge`` whose ``_ensure_playwright`` returns fakes.

    Skips the real Playwright import/lifecycle by overriding
    ``_ensure_playwright`` to hand back a ``_FakeBrowser``.  The quirks
    under test don't depend on a real Playwright instance.
    """

    _plugin_name = "fake-py"
    _install_hint = "install hint"

    def __init__(self, raise_on_grant: bool = False) -> None:
        super().__init__()
        self._fake_browser = _FakeBrowser(raise_on_grant=raise_on_grant)

    async def _ensure_playwright(self) -> tuple[Any, Any]:
        # Return (pw, browser); pw is unused by the code paths under test.
        if self._lifecycle.browser is None:
            self._lifecycle.browser = self._fake_browser
            self._lifecycle.browser_id = "fake-browser"
            self._lifecycle.state = BrowserState.RUNNING
        return (None, self._fake_browser)

    async def _launch_browser(self) -> Any:  # pragma: no cover — not called
        return self._fake_browser


def _bind_session(bridge: _FakePlaywrightBridge, page: _FakePage) -> None:
    """Bind a fake page/context to ``task_id="t"`` on ``bridge``."""
    bridge.sessions["t"] = {"page": page, "context": _FakeContext()}


# ═══════════════════════════════════════════════════════════════════════
#  _fingerprint_managed_context
# ═══════════════════════════════════════════════════════════════════════


class TestFingerprintManagedContext:
    @pytest.mark.parametrize(
        "flag,has_viewport,has_ua", [(False, True, True), (True, False, False)]
    )
    def test_context_viewport_and_user_agent_presence(
        self, flag, has_viewport, has_ua
    ) -> None:
        bridge = _FakePlaywrightBridge()
        bridge._user_agent = "Test UA"
        bridge._fingerprint_managed_context = flag
        run_async(bridge.create_browser_context({}))
        call = bridge._fake_browser.new_context_calls[-1]
        assert ("viewport" in call) == has_viewport
        if has_viewport:
            assert call["viewport"] == {"width": 1280, "height": 720}
        assert ("user_agent" in call) == has_ua

    def test_empty_user_agent_is_omitted(self) -> None:
        bridge = _FakePlaywrightBridge()
        assert bridge._user_agent == ""
        run_async(bridge.create_browser_context({}))
        call = bridge._fake_browser.new_context_calls[-1]
        assert "user_agent" not in call

    def test_storage_state_forwarded_in_both_modes(self) -> None:
        bridge = _FakePlaywrightBridge()
        state = {"cookies": [], "origins": []}
        # Default mode
        run_async(bridge.create_browser_context({"storageState": state}))
        assert bridge._fake_browser.new_context_calls[-1]["storage_state"] is state
        # Fingerprint-managed mode
        bridge._fingerprint_managed_context = True
        run_async(bridge.create_browser_context({"storageState": state}))
        assert bridge._fake_browser.new_context_calls[-1]["storage_state"] is state


# ═══════════════════════════════════════════════════════════════════════
#  _skip_default_viewport
# ═══════════════════════════════════════════════════════════════════════


class TestSkipDefaultViewport:
    """``_skip_default_viewport`` makes ``create_browser_context`` pass
    ``no_viewport=True`` to skip ``Browser.setDefaultViewport`` on binaries
    that reject its ``isMobile`` property. Only meaningful alongside
    ``_fingerprint_managed_context = True``.
    """

    def test_default_does_not_pass_no_viewport(self) -> None:
        bridge = _FakePlaywrightBridge()
        bridge._fingerprint_managed_context = True
        # default _skip_default_viewport = False
        run_async(bridge.create_browser_context({}))
        call = bridge._fake_browser.new_context_calls[-1]
        assert "no_viewport" not in call

    def test_skip_passes_no_viewport_true(self) -> None:
        bridge = _FakePlaywrightBridge()
        bridge._fingerprint_managed_context = True
        bridge._skip_default_viewport = True
        run_async(bridge.create_browser_context({}))
        call = bridge._fake_browser.new_context_calls[-1]
        assert call["no_viewport"]
        # viewport/user_agent still omitted (fingerprint-managed)
        assert "viewport" not in call
        assert "user_agent" not in call

    def test_skip_ignored_when_not_fingerprint_managed(self) -> None:
        # The elif branch only fires under fingerprint-managed mode;
        # shipped bridges keep their hard-coded viewport/UA regardless.
        bridge = _FakePlaywrightBridge()
        bridge._user_agent = "Test UA"
        bridge._skip_default_viewport = True
        run_async(bridge.create_browser_context({}))
        call = bridge._fake_browser.new_context_calls[-1]
        assert "no_viewport" not in call
        assert call["viewport"] == {"width": 1280, "height": 720}
        assert "user_agent" in call


# ═══════════════════════════════════════════════════════════════════════
#  _local_network_access
# ═══════════════════════════════════════════════════════════════════════


class TestLocalNetworkAccess:
    """``create_browser_context`` grants LNA only when the flag is on,
    and a raising grant (pre-LNA Chromium / older Playwright) is
    suppressed so context creation still succeeds."""

    def test_flag_off_does_not_grant(self) -> None:
        context = run_async(_FakePlaywrightBridge().create_browser_context({}))
        assert context.grant_calls == []

    def test_flag_on_grants_lna(self) -> None:
        bridge = _FakePlaywrightBridge()
        bridge._local_network_access = True
        context = run_async(bridge.create_browser_context({}))
        assert context.grant_calls == [["local-network-access"]]

    def test_raising_grant_is_suppressed(self) -> None:
        bridge = _FakePlaywrightBridge(raise_on_grant=True)
        bridge._local_network_access = True
        context = run_async(bridge.create_browser_context({}))
        assert context.grant_calls == []


# ═══════════════════════════════════════════════════════════════════════
#  _scroll_via_wheel
# ═══════════════════════════════════════════════════════════════════════


class TestScrollViaWheel:
    def test_default_uses_eval_scrollby(self) -> None:
        bridge = _FakePlaywrightBridge()
        page = _FakePage()
        _bind_session(bridge, page)
        run_async(bridge.do_scroll("t", "down"))
        assert page.mouse.wheel_calls == []
        assert len(page.eval_calls) == 1
        expr, arg = page.eval_calls[0]
        assert "window.scrollBy" in expr
        assert arg == 800

    @pytest.mark.parametrize("direction,expected_dy", [("down", 800), ("up", -800)])
    def test_scroll_via_wheel_uses_mouse_wheel(self, direction, expected_dy) -> None:
        bridge = _FakePlaywrightBridge()
        bridge._scroll_via_wheel = True
        page = _FakePage()
        _bind_session(bridge, page)
        run_async(bridge.do_scroll("t", direction))
        assert len(page.mouse.wheel_calls) == 1
        dx, dy = page.mouse.wheel_calls[0]
        assert dx == 0
        assert dy == expected_dy
        assert page.eval_calls == []  # no eval path taken


# ═══════════════════════════════════════════════════════════════════════
#  _eval_prefix
# ═══════════════════════════════════════════════════════════════════════


class TestEvalPrefix:
    @pytest.mark.parametrize(
        "prefix,expression,eval_key,expected_result",
        [
            ("", "() => 1 + 1", "1 + 1", 2),
            ("mw:", "() => 1 + 1", "mw:", 2),
            ("mw:", "() => navigator.userAgent", "mw:", "UA-string"),
        ],
    )
    def test_eval_prefix(self, prefix, expression, eval_key, expected_result) -> None:
        # Prefix is prepended unconditionally — writes and reads both get it.
        bridge = _FakePlaywrightBridge()
        bridge._eval_prefix = prefix
        page = _FakePage()
        page.eval_results = {eval_key: expected_result}
        _bind_session(bridge, page)
        result = run_async(bridge.do_evaluate("t", expression))
        assert result["success"]
        assert result["result"] == expected_result
        assert page.eval_calls[0][0] == prefix + expression


# ═══════════════════════════════════════════════════════════════════════
#  _wrap_mw_eval_in_eval
# ═══════════════════════════════════════════════════════════════════════


class TestWrapMwEvalInEval:
    """``_wrap_mw_eval_in_eval`` makes ``do_evaluate`` rewrite the
    expression as ``eval(<JSON-string of expression>)`` before prepending
    ``_eval_prefix``, so multi-statement scripts survive Camoufox's
    ``let _s = (${script})`` main-world wrapper.
    """

    @pytest.mark.parametrize(
        "prefix,expected", [("", "let x = 5; x + 1"), ("mw:", "mw:let x = 5; x + 1")]
    )
    def test_default_off_expression_unwrapped(self, prefix, expected) -> None:
        """Default off: expression passes through unwrapped, with only the
        prefix prepended when set."""
        bridge = _FakePlaywrightBridge()
        bridge._eval_prefix = prefix
        page = _FakePage()
        _bind_session(bridge, page)
        run_async(bridge.do_evaluate("t", "let x = 5; x + 1"))
        assert page.eval_calls[0][0] == expected
        assert len(page.eval_calls) == 1

    @pytest.mark.parametrize(
        "prefix,script,expected_expr,eval_key,expected_result",
        [
            ("", "let x = 5; x + 1", 'eval("let x = 5; x + 1")', None, None),
            ("mw:", "let x = 5; x + 1", 'mw:eval("let x = 5; x + 1")', None, None),
            ("mw:", "3 + 4", 'mw:eval("3 + 4")', "eval(", 7),
        ],
    )
    def test_flag_on_wraps_in_eval(
        self, prefix, script, expected_expr, eval_key, expected_result
    ) -> None:
        """Flag on: expression becomes ``eval(<json>)`` (with ``_eval_prefix``
        prepended when set) — the production shape; a plain expression still
        round-trips its value."""
        bridge = _FakePlaywrightBridge()
        bridge._wrap_mw_eval_in_eval = True
        bridge._eval_prefix = prefix
        page = _FakePage()
        if eval_key is not None:
            page.eval_results = {eval_key: expected_result}
        _bind_session(bridge, page)
        result = run_async(bridge.do_evaluate("t", script))
        assert page.eval_calls[0][0] == expected_expr
        assert len(page.eval_calls) == 1
        if expected_result is not None:
            assert result["success"] is True
            assert result["result"] == expected_result

    def test_flag_on_escapes_special_characters(self) -> None:
        """Flag on: quotes / newlines / backslashes in the script are JSON-escaped
        so the embedded string literal is always valid JS."""
        bridge = _FakePlaywrightBridge()
        bridge._wrap_mw_eval_in_eval = True
        bridge._eval_prefix = "mw:"
        page = _FakePage()
        _bind_session(bridge, page)
        # a script with a double-quote and a newline (JSON must escape both)
        script = "let s = 'a\"b';\n s"
        run_async(bridge.do_evaluate("t", script))
        sent = page.eval_calls[0][0]
        assert sent.startswith("mw:eval(")
        assert sent.endswith(")")
        # The inner literal must be a valid JSON string (round-trips to script)
        import json as _json

        literal = sent[len("mw:eval(") : -1]
        assert _json.loads(literal) == script

    def test_no_retry_on_syntax_error(self) -> None:
        """A terminal eval error (e.g. a genuine SyntaxError through the
        eval wrap) propagates after a SINGLE call — no retry, no
        wait_for_load_state."""
        bridge = _FakePlaywrightBridge()
        bridge._wrap_mw_eval_in_eval = True
        bridge._retry_context_destroyed = True
        bridge._eval_prefix = "mw:"
        page = _FakePage()
        page._eval_raise_always = True
        page._eval_raise_error = "SyntaxError: Unexpected identifier"
        _bind_session(bridge, page)
        result = run_async(bridge.do_evaluate("t", "let x = 5; x + 1"))
        assert result["success"] is False
        assert "syntaxerror" in result["error"].lower()
        assert len(page.eval_calls) == 1  # no retry
        assert page.wait_for_load_state_calls == []  # no recovery machinery

    def test_retry_once_on_context_destroyed(self) -> None:
        """A transient "Execution context was destroyed" error triggers one
        wait_for_load_state + retry.  After the retry succeeds, the result
        is returned as success."""
        bridge = _FakePlaywrightBridge()
        bridge._wrap_mw_eval_in_eval = True
        bridge._retry_context_destroyed = True
        bridge._eval_prefix = "mw:"
        page = _FakePage()
        page._eval_raise_once_error = (
            "Execution context was destroyed, most likely because of a navigation."
        )
        page.eval_results = {"eval(": "retry_success"}
        _bind_session(bridge, page)
        result = run_async(bridge.do_evaluate("t", "let x = 5; x + 1"))
        assert result["success"]
        assert result["result"] == "retry_success"
        assert len(page.eval_calls) == 2  # first raise, retry succeeds
        assert len(page.wait_for_load_state_calls) == 1
        assert page.wait_for_load_state_calls[0][0] == "load"
        assert page.wait_for_timeout_calls == [100]


# ═══════════════════════════════════════════════════════════════════════
#  browser.describeQuirks RPC handler
# ═══════════════════════════════════════════════════════════════════════


class TestDescribeQuirks:
    """Tests for the ``browser.describeQuirks`` introspection RPC handler
    on ``PlaywrightBridge``.

    Verifies the handler returns the bridge's class-attribute quirks
    flags correctly, including default values.
    """

    @pytest.mark.parametrize(
        "overrides",
        [
            {},
            {
                "_fingerprint_managed_context": True,
                "_eval_prefix": "mw:",
                "_scroll_via_wheel": True,
                "_skip_default_viewport": True,
                "_skip_networkidle": True,
                "_wrap_mw_eval_in_eval": True,
                "_retry_context_destroyed": True,
                "_csp_safe_readonly_via_init_script": True,
            },
            {"_scroll_via_wheel": True, "_eval_prefix": "mw:"},
        ],
    )
    def test_describe_quirks_surfaces_overrides(self, overrides) -> None:
        """The handler surfaces defaults and overridden quirks."""
        bridge = _FakePlaywrightBridge()
        init_bridge(bridge)
        for k, v in overrides.items():
            setattr(bridge, k, v)
        result = run_async(bridge.handle_command("browser.describeQuirks", {}, 1))
        expected = {
            name[1:]: overrides.get(name, getattr(PlaywrightBridge, name))
            for name, _ in PlaywrightBridge._QUIRK_FLAGS
        }
        assert result["result"] == expected

    def test_registry_names_are_declared_attributes(self) -> None:
        """Every registry name is a declared class attribute, so a renamed
        flag without a registry update fails here instead of silently
        dropping from the descriptor."""
        for name, _ in PlaywrightBridge._QUIRK_FLAGS:
            assert name in PlaywrightBridge.__annotations__


# ═══════════════════════════════════════════════════════════════════════
#  read_only eval path
# ═══════════════════════════════════════════════════════════════════════


class TestReadOnlyEval:
    """``do_evaluate(…, read_only=True)`` bypasses ``_eval_prefix`` and
    the ``eval()`` wrap, routing the expression through the isolated-world
    context instead of the main-world (``mw:``) context.
    """

    @pytest.mark.parametrize(
        "prefix,wrap,eval_key,expected_result",
        [
            ("mw:", True, None, None),  # bypasses prefix and wrap
            ("", False, "1 + 1", 2),  # same result as read_only=False
        ],
    )
    def test_read_only_bypasses_prefix_and_wrap(
        self, prefix, wrap, eval_key, expected_result
    ) -> None:
        """read_only=True: no mw: prefix, no eval() wrap — raw expression."""
        bridge = _FakePlaywrightBridge()
        bridge._eval_prefix = prefix
        bridge._wrap_mw_eval_in_eval = wrap
        page = _FakePage()
        if eval_key is not None:
            page.eval_results = {eval_key: expected_result}
        _bind_session(bridge, page)
        result = run_async(bridge.do_evaluate("t", "() => 1 + 1", read_only=True))
        assert page.eval_calls[0][0] == "() => 1 + 1"
        if expected_result is not None:
            assert result["success"]
            assert result["result"] == expected_result


# ═══════════════════════════════════════════════════════════════════════
#  CSP-safe read-only eval (_csp_safe_readonly_via_init_script)
# ═══════════════════════════════════════════════════════════════════════


class _FakeMeta:
    """Stand-in for the ``<meta id="__pi-extract">`` ElementHandle."""

    def __init__(self, content: str) -> None:
        self._content = content

    async def get_attribute(self, name: str) -> str | None:
        if name == "content":
            return self._content
        return None


class _CspFakePage(_FakePage):
    """``_FakePage`` whose ``query_selector`` returns a canned meta element."""

    def __init__(self, meta_content: str | None) -> None:
        super().__init__()
        self._meta_content = meta_content
        self.query_calls: list[str] = []

    async def query_selector(self, selector: str) -> _FakeMeta | None:
        self.query_calls.append(selector)
        if self._meta_content is None:
            return None
        return _FakeMeta(self._meta_content)


class TestCspSafeReadonlyViaInitScript:
    """Tests for the CSP-safe read-only eval quirk (patched-Firefox stealth
    binaries whose page.evaluate is CSP-blocked on strict sites)."""

    def test_register_noops_without_script(self) -> None:
        """No ``readOnlyExtractorScript`` in config → no init script registered."""
        bridge = _FakePlaywrightBridge()
        bridge._plugin_config = {}
        ctx = _FakeContext()
        run_async(bridge._register_readonly_extractor_init_script(ctx))
        assert ctx.init_scripts == []
        assert bridge._readonly_extractor_script == ""

    def test_register_strips_trailing_semicolon_and_uses_dcl(self) -> None:
        """The wrapper assigns the script directly (no wrapping parens that
        would put the script's trailing ``;`` inside parens → SyntaxError),
        and defers to ``DOMContentLoaded`` (not ``load``)."""
        bridge = _FakePlaywrightBridge()
        # A self-contained IIFE ending with a trailing ';' — the real
        # EXTRACTOR_SCRIPT shape.
        script = "(() => { return JSON.stringify({a:1}); })();"
        bridge._plugin_config = {"readOnlyExtractorScript": script}
        ctx = _FakeContext()
        run_async(bridge._register_readonly_extractor_init_script(ctx))
        assert bridge._readonly_extractor_script == script
        assert len(ctx.init_scripts) == 1
        wrapper = ctx.init_scripts[0]
        # Direct assignment of the IIFE's return value — the script is
        # ``(() => {...})()`` so ``__r = (() =>`` is the correct shape.
        assert "__r = (() =>" in wrapper
        # The wrapper must not place the script's trailing ';' inside parens.
        assert "})(););" not in wrapper
        # Defers to DOMContentLoaded, not the window load event (which does
        # not fire from the isolated world on the affected binary).
        assert "DOMContentLoaded" in wrapper
        assert "addEventListener('load'" not in wrapper
        assert 'addEventListener("load"' not in wrapper
        # Writes to the known meta tag.
        assert "__pi-extract" in wrapper

    def test_do_evaluate_read_only_serves_from_meta(self) -> None:
        """``do_evaluate(read_only=True)`` with the matching expression reads
        the stashed meta and returns the urldecoded JSON — no ``page.evaluate``."""
        from urllib.parse import quote

        bridge = _FakePlaywrightBridge()
        bridge._csp_safe_readonly_via_init_script = True
        script = "(() => { return JSON.stringify({title: 'x'}); })();"
        bridge._plugin_config = {"readOnlyExtractorScript": script}
        # Populate the registered-script gate.
        run_async(bridge._register_readonly_extractor_init_script(_FakeContext()))
        payload = '{"title": "Reddit Clone"}'
        page = _CspFakePage(meta_content=quote(payload))
        _bind_session(bridge, page)
        res = run_async(bridge.do_evaluate("t", script, read_only=True))
        assert res["success"] is True
        assert res["result"] == payload
        # The meta was read via the native query_selector (CSP-free).
        assert page.query_calls == ["meta#__pi-extract"]
        # page.evaluate was NOT called (CSP would block it).
        assert page.eval_calls == []

    @pytest.mark.parametrize(
        "registered_script,sent_expression,eval_key,expected_result,expect_query",
        [
            # Expression doesn't match the gate → query_selector skipped → eval.
            ("REAL_EXTRACTOR;", "other expression", "other", "ok", False),
            # Expression matches the gate but meta is absent → eval best-effort.
            (
                "(() => { return JSON.stringify({a:1}); })();",
                "(() => { return JSON.stringify({a:1}); })();",
                "(() => { return JSON.stringify({a:1}); })();",
                "fallback",
                True,
            ),
        ],
    )
    def test_do_evaluate_read_only_falls_through_to_eval(
        self,
        registered_script,
        sent_expression,
        eval_key,
        expected_result,
        expect_query,
    ) -> None:
        """A read_only eval that can't be served from the meta (expression
        doesn't match the gate, or the meta is absent) falls through to
        ``page.evaluate`` — no silent stale-meta return."""
        bridge = _FakePlaywrightBridge()
        bridge._csp_safe_readonly_via_init_script = True
        bridge._plugin_config = {"readOnlyExtractorScript": registered_script}
        run_async(bridge._register_readonly_extractor_init_script(_FakeContext()))
        page = _CspFakePage(meta_content=None)
        page.eval_results[eval_key] = expected_result
        _bind_session(bridge, page)
        res = run_async(bridge.do_evaluate("t", sent_expression, read_only=True))
        assert res["success"] is True
        assert res["result"] == expected_result
        if expect_query:
            assert page.query_calls == ["meta#__pi-extract"]
        else:
            assert page.query_calls == []


class TestSettleDefaultsFromSharedJson:
    """Settle defaults derive from ``browser-data.json`` (navSettle) so the
    TS and Python settles stay in lockstep — no hard-coded copies."""

    def test_settle_budget_default_matches_shared_json(self) -> None:
        from pi_browser_bridge.browser_data import NAV_SETTLE

        assert PlaywrightBridge._settle_budget_ms == NAV_SETTLE["settleTimeoutMs"]

    def test_race_window_uses_shared_settle_race_ms(self) -> None:
        """The race window waits exactly the shared ``navSettle.settleRaceMs``
        duration — no hard-coded copy and no premature load-wait."""
        from pi_browser_bridge.browser_data import NAV_SETTLE

        bridge = _FakePlaywrightBridge()
        bridge._settle_budget_ms = 0  # no-nav poll loop never runs
        page = _FakePage()

        navigated, _url = run_async(
            bridge._wait_for_navigation_settle(page, page.url, nav_timeout_ms=5000)
        )

        assert navigated is False
        # The race window is one wait of exactly the shared JSON value —
        # a hard-coded copy would surface here as a different duration.
        assert page.wait_for_timeout_calls == [NAV_SETTLE["settleRaceMs"]]
        assert page.wait_for_load_state_calls == []  # no-nav path skips page-ready
