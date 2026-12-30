"""
Tests for Python bridge backends (chromium-py, firefox-py).

Pure-logic unit tests parametrized over both backends.  Engine-specific
assertions live in top-level test functions (not parametrized).
"""

import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

import pi_browser_bridge.transport as transport_mod
from conftest import (
    METHOD_NAMES,
    _MockConsolePage,
    _load_bridge_class,
    init_bridge,
    run_async,
    wait_for_stdin_reader,
)

_BRIDGE_SCRIPTS = {
    "chromium-py": Path(__file__).resolve().parents[3]
    / "backends"
    / "chromium-py"
    / "bridge.py",
    "firefox-py": Path(__file__).resolve().parents[3]
    / "backends"
    / "firefox-py"
    / "bridge.py",
    "camoufox-py": Path(__file__).resolve().parents[3]
    / "contributed"
    / "camoufox-py"
    / "bridge.py",
}


# ═══════════════════════════════════════════════════════════════════════
#  Engine-specific construction tests
# ═══════════════════════════════════════════════════════════════════════


class TestChromiumPyBridgeConstruction:
    def test_constructs_without_playwright_browser(self) -> None:
        """ChromiumPyBridge can be instantiated without a Playwright browser."""
        Cls = _load_bridge_class("chromium-py")
        bridge = Cls()
        assert bridge.sessions == {}
        assert bridge.element_caches == {}
        # Shipped chromium-py opts into LNA (Chrome 138+ localhost fetch gate).
        assert bridge._local_network_access is True


class TestFirefoxPyBridgeConstruction:
    def test_constructs_without_playwright_browser(self) -> None:
        """FirefoxPyBridge has engine-specific name, UA hint, and install hint."""
        Cls = _load_bridge_class("firefox-py")
        bridge = Cls()
        assert bridge._plugin_name == "firefox-py"
        assert bridge._user_agent is not None
        assert bridge._install_hint is not None
        assert "playwright install firefox" in bridge._install_hint


# ═══════════════════════════════════════════════════════════════════════
#  Test: Dispatch layer (all methods routed correctly)
# ═══════════════════════════════════════════════════════════════════════


class TestDispatch:
    """Verify that all methods are routed correctly in handle_command."""

    def test_all_methods_have_dispatch_entries(self, bridge_factory) -> None:
        """Every method gets routed (even if it returns a session error)."""
        _, bridge = bridge_factory
        init_bridge(bridge)
        # Exact _DISPATCH keys; ping is bare (unprefixed) there.
        no_session_ok = {
            "browser.getConsoleMessages",
            "browser.clearConsole",
            "browser.cleanup",
            "browser.describeQuirks",
            "browser.snapshot",
            "ping",
        }
        valid_codes = {
            transport_mod.SESSION_ERROR,
            transport_mod.INVALID_PARAMS,
            transport_mod.METHOD_NOT_FOUND,
        }
        for method in METHOD_NAMES:
            params = {"taskId": "no-session-test"}
            result = run_async(bridge.handle_command(method, params, 99))
            if method in no_session_ok:
                assert "result" in result, f"{method} should return a result"
                if method == "browser.snapshot":
                    assert result["result"]["success"] is False
                    assert result["result"]["errorKind"] == "context-gone"
                continue
            assert "error" in result, f"{method} did not produce an error"
            code = result["error"]["code"]
            _msg = f"{method}: unexpected error code {code}: {result['error']['message'][:60]}"
            assert code in valid_codes, _msg

    @pytest.mark.parametrize(
        ("method", "params", "missing", "rid"),
        [
            ("browser.navigate", {"taskId": "t"}, "url", 1),
            (
                "browser.navigate",
                {"url": "https://example.com"},
                "taskId",
                2,
            ),
            ("browser.click", {"taskId": "t"}, "ref", 3),
            ("browser.type", {"taskId": "t", "ref": "e1"}, "text", 4),
            ("browser.evaluate", {"taskId": "t"}, "expression", 5),
            ("browser.cleanup", {}, "taskId", 7),
        ],
    )
    def test_missing_required_params(
        self, bridge_factory, method, params, missing, rid
    ) -> None:
        """Missing required params return INVALID_PARAMS naming the param."""
        _, bridge = bridge_factory
        init_bridge(bridge)
        result = run_async(bridge.handle_command(method, params, rid))
        assert result["error"]["code"] == transport_mod.INVALID_PARAMS
        assert missing in result["error"]["message"]

    def test_run_dispatches_ping_with_stdout_redirected(
        self, bridge_factory, monkeypatch
    ) -> None:
        """run() reads via the reader thread, writes to captured stdout, and
        redirects sys.stdout to stderr process-wide."""
        _, bridge = bridge_factory
        init_bridge(bridge)
        request = {"jsonrpc": "2.0", "method": "ping", "id": 1}
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(request) + "\n"))
        real_out = io.StringIO()
        redirected = io.StringIO()
        monkeypatch.setattr(transport_mod, "_real_stdout", real_out)
        monkeypatch.setattr("sys.stdout", io.StringIO())
        monkeypatch.setattr("sys.stderr", redirected)

        run_async(bridge.run())
        wait_for_stdin_reader()

        assert sys.stdout is redirected
        response = json.loads(real_out.getvalue())
        assert response == {"jsonrpc": "2.0", "id": 1, "result": "pong"}


# ═══════════════════════════════════════════════════════════════════════
#  Test: Console capture ring-buffer cap
# ═══════════════════════════════════════════════════════════════════════


class TestConsoleCap:
    """Verify the 500-entry ring buffer on console capture."""

    def test_console_capped_at_500(self, bridge_factory) -> None:
        """After 501 events, only the last 500 are retained."""
        _, bridge = bridge_factory
        init_bridge(bridge)
        page = _MockConsolePage()
        session = bridge._setup_page_session(page)
        messages: list[dict[str, str]] = session["console_messages"]

        for i in range(501):
            page.fire_console(f"msg-{i}")

        assert len(messages) == 500, f"Expected 500, got {len(messages)}"
        assert messages[0]["text"] == "msg-1", (
            "First entry should be msg-1 (msg-0 popped)"
        )
        assert messages[-1]["text"] == "msg-500", "Last entry should be msg-500"

    def test_console_under_cap_retains_all(self, bridge_factory) -> None:
        """Fewer than 501 events are all retained."""
        _, bridge = bridge_factory
        init_bridge(bridge)
        page = _MockConsolePage()
        session = bridge._setup_page_session(page)
        messages: list[dict[str, str]] = session["console_messages"]

        for i in range(10):
            page.fire_console(f"msg-{i}")

        assert len(messages) == 10, f"Expected 10, got {len(messages)}"
        assert messages[0]["text"] == "msg-0"
        assert messages[-1]["text"] == "msg-9"

    def test_clear_console_keeps_future_capture(self, bridge_factory) -> None:
        """Clearing the log keeps the listener writing to the live buffer."""
        _, bridge = bridge_factory
        init_bridge(bridge)
        page = _MockConsolePage()
        session = bridge._setup_page_session(page)
        bridge.sessions["t"] = session

        page.fire_console("before")
        run_async(bridge.do_clear_console("t"))
        page.fire_console("after")

        result = run_async(bridge.do_get_console_messages("t"))
        assert result["success"] is True
        assert [m["text"] for m in result["messages"]] == ["after"]


# ═══════════════════════════════════════════════════════════════════════
#  Test: Dialog and crash event parity with Node
# ═══════════════════════════════════════════════════════════════════════


class _FakeDialog:
    def __init__(self, accept_fails: bool = False) -> None:
        self.type = "alert"
        self.message = "hello"
        self._accept_fails = accept_fails

    async def accept(self) -> None:
        if self._accept_fails:
            raise RuntimeError("dialog already handled")


class TestDialogAndCrashEvents:
    @pytest.mark.parametrize(
        ("accept_fails", "expected_handled_as"),
        [(False, "accepted"), (True, "dismissed")],
    )
    def test_dialog_outcome_matches_accept_result(
        self, bridge_factory, accept_fails, expected_handled_as
    ) -> None:
        _, bridge = bridge_factory
        init_bridge(bridge)
        page = _MockConsolePage()
        bridge.sessions["t"] = bridge._setup_page_session(page)

        page.fire_dialog(_FakeDialog(accept_fails=accept_fails))

        assert bridge._get_dialog_events("t") == [
            {
                "type": "alert",
                "message": "hello",
                "handledAs": expected_handled_as,
            }
        ]

    def test_crash_event_is_reported_without_handled_as(self, bridge_factory) -> None:
        _, bridge = bridge_factory
        init_bridge(bridge)
        page = _MockConsolePage()
        bridge.sessions["t"] = bridge._setup_page_session(page)

        page.fire_crash()

        assert bridge._get_dialog_events("t") == [
            {"type": "crash", "message": "⚠ Page crashed"}
        ]


# ═══════════════════════════════════════════════════════════════════════
#  Test: browser.evaluate RPC dispatch with readOnly
# ═══════════════════════════════════════════════════════════════════════


class TestEvaluateReadOnly:
    """Verify ``browser.evaluate`` reads the ``readOnly`` param
    and forwards it to ``do_evaluate`` as ``read_only``."""

    @pytest.mark.parametrize(
        ("extra_params", "expected"),
        [
            ({"readOnly": True}, True),
            ({}, False),
        ],
    )
    def test_readonly_param_reaches_do_evaluate(
        self, bridge_factory, extra_params, expected
    ) -> None:
        _, bridge = bridge_factory
        init_bridge(bridge)
        recorded: list[bool] = []

        async def spy(task_id, expression, *, read_only=False):
            recorded.append(read_only)
            return {"success": True, "result": None}

        bridge.do_evaluate = spy  # type: ignore[assignment]
        run_async(
            bridge.handle_command(
                "browser.evaluate",
                {"taskId": "t", "expression": "1+1", **extra_params},
                999,
            )
        )
        assert recorded == [expected]


class TestProtocolV2:
    def test_run_handles_shutdown(self, bridge_factory, monkeypatch) -> None:
        _, bridge = bridge_factory
        request = {"jsonrpc": "2.0", "method": "shutdown", "id": 7}
        monkeypatch.setattr("sys.stdin", io.StringIO(json.dumps(request) + "\n"))
        real_out = io.StringIO()
        monkeypatch.setattr(transport_mod, "_real_stdout", real_out)
        monkeypatch.setattr("sys.stdout", io.StringIO())
        monkeypatch.setattr("sys.stderr", io.StringIO())

        run_async(bridge.run())
        wait_for_stdin_reader()

        responses = [json.loads(line) for line in real_out.getvalue().splitlines()]
        assert responses == [{"jsonrpc": "2.0", "id": 7, "result": "shutting_down"}]


class TestStdoutCapture:
    @pytest.mark.parametrize("backend", sorted(_BRIDGE_SCRIPTS))
    def test_entrypoint_redirects_before_importing_engines(
        self, tmp_path: Path, backend: str
    ) -> None:
        """Entry-point guard redirects stdout before Playwright/engine imports."""
        fake_site = tmp_path / "fake-site"
        playwright_pkg = fake_site / "playwright"
        playwright_pkg.mkdir(parents=True)
        (playwright_pkg / "__init__.py").write_text(
            'print("NOISY_PLAYWRIGHT_IMPORT", flush=True)\n',
            encoding="utf-8",
        )
        (playwright_pkg / "async_api.py").write_text(
            'raise ImportError("fake playwright")\n', encoding="utf-8"
        )
        (fake_site / "camoufox.py").write_text(
            'print("NOISY_CAMOUFOX_IMPORT", flush=True)\n', encoding="utf-8"
        )
        env = os.environ.copy()
        python_base = Path(__file__).resolve().parents[1]
        env["PYTHONPATH"] = os.pathsep.join(
            part
            for part in (
                str(fake_site),
                str(python_base),
                env.get("PYTHONPATH", ""),
            )
            if part
        )

        result = subprocess.run(
            [sys.executable, str(_BRIDGE_SCRIPTS[backend])],
            input="",
            capture_output=True,
            text=True,
            env=env,
            timeout=10,
        )

        assert result.stdout == ""
        assert "NOISY_PLAYWRIGHT_IMPORT" in result.stderr
        if backend == "camoufox-py":
            assert "NOISY_CAMOUFOX_IMPORT" in result.stderr
