"""Protocol-v2 handshake, Playwright version floor, stdout capture, and main loop."""

import builtins
import io
import sys
import types
from typing import Any

import pytest

import pi_browser_bridge.playwright_base as mod
import pi_browser_bridge.protocol_runtime as runtime_mod
import pi_browser_bridge.transport as transport_mod
from conftest import (
    capture_responses,
    make_bridge,
    run_async,
)


class TestInitGate:
    def test_pre_init_command_rejected(self) -> None:
        bridge = mod.PlaywrightBridge()
        result = run_async(
            bridge.handle_command("browser.snapshot", {"taskId": "t"}, 1)
        )
        assert result["error"]["code"] == transport_mod.PROTOCOL_ERROR
        assert "browser.init" in result["error"]["message"]

    def test_missing_playwright_metadata_fails_closed(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        bridge = mod.PlaywrightBridge()
        monkeypatch.setattr(mod, "_installed_playwright_version", lambda: None)
        result = run_async(
            bridge.handle_command(
                "browser.init", {"protocolVersion": 2, "config": {}}, 1
            )
        )
        assert result["error"]["code"] == transport_mod.PROTOCOL_ERROR
        assert "1.64.1" in result["error"]["message"]
        assert bridge._initialized is False

    def test_old_playwright_rejected(self, monkeypatch: pytest.MonkeyPatch) -> None:
        bridge = mod.PlaywrightBridge()
        monkeypatch.setattr(mod, "_installed_playwright_version", lambda: (1, 62, 0))
        result = run_async(
            bridge.handle_command(
                "browser.init", {"protocolVersion": 2, "config": {}}, 1
            )
        )
        assert result["error"]["code"] == transport_mod.PROTOCOL_ERROR
        assert "1.64.1" in result["error"]["message"]
        assert bridge._initialized is False

    def test_floor_version_accepts_handshake(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        bridge = mod.PlaywrightBridge()
        monkeypatch.setattr(mod, "_installed_playwright_version", lambda: (1, 64, 1))
        result = run_async(
            bridge.handle_command(
                "browser.init",
                {"protocolVersion": 2, "config": {"x": 1}},
                1,
            )
        )
        assert result["result"] == {"ok": True, "protocolVersion": 2}
        assert bridge._initialized is True
        assert bridge.plugin_config == {"x": 1}

    @pytest.mark.parametrize(
        "init_arg",
        [
            {"protocolVersion": 2},
            {"config": None, "protocolVersion": 2},
        ],
    )
    def test_init_defaults_config_to_empty_dict(
        self, monkeypatch: pytest.MonkeyPatch, init_arg: dict[str, Any]
    ) -> None:
        bridge = mod.PlaywrightBridge()
        assert bridge.plugin_config == {}
        monkeypatch.setattr(mod, "_installed_playwright_version", lambda: (1, 64, 1))
        result = run_async(bridge.handle_command("browser.init", init_arg, 2))
        assert result["result"] == {"ok": True, "protocolVersion": 2}
        assert bridge.plugin_config == {}

    @pytest.mark.parametrize(
        "params",
        [
            {},
            {"protocolVersion": None},
            {"protocolVersion": True},
            {"protocolVersion": "2"},
            {"protocolVersion": 1},
        ],
    )
    def test_rejects_missing_or_invalid_protocol_version(
        self, monkeypatch: pytest.MonkeyPatch, params: dict[str, Any]
    ) -> None:
        bridge = mod.PlaywrightBridge()
        monkeypatch.setattr(mod, "_installed_playwright_version", lambda: (1, 64, 1))
        result = run_async(bridge.handle_command("browser.init", params, 1))
        assert result["error"]["code"] == transport_mod.PROTOCOL_ERROR
        assert bridge._initialized is False

    @pytest.mark.parametrize("config", [[], "x", 1, True])
    def test_rejects_non_object_config(
        self, monkeypatch: pytest.MonkeyPatch, config: Any
    ) -> None:
        bridge = mod.PlaywrightBridge()
        monkeypatch.setattr(mod, "_installed_playwright_version", lambda: (1, 64, 1))
        result = run_async(
            bridge.handle_command(
                "browser.init",
                {"protocolVersion": 2, "config": config},
                1,
            )
        )
        assert result["error"]["code"] == transport_mod.INVALID_PARAMS
        assert bridge._initialized is False
        assert bridge.plugin_config == {}

    def test_rejects_duplicate_init(self, monkeypatch: pytest.MonkeyPatch) -> None:
        bridge = mod.PlaywrightBridge()
        monkeypatch.setattr(mod, "_installed_playwright_version", lambda: (1, 64, 1))
        first = run_async(
            bridge.handle_command(
                "browser.init", {"protocolVersion": 2, "config": {"x": 1}}, 1
            )
        )
        assert first["result"] == {"ok": True, "protocolVersion": 2}
        second = run_async(
            bridge.handle_command(
                "browser.init", {"protocolVersion": 2, "config": {"y": 2}}, 2
            )
        )
        assert second["error"]["code"] == transport_mod.PROTOCOL_ERROR
        assert bridge.plugin_config == {"x": 1}

    def test_installed_version_prefers_repo_version(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        fake_pkg = types.ModuleType("playwright")
        fake_repo = types.ModuleType("playwright._repo_version")
        fake_repo.version_tuple = (1, 64, 1)  # type: ignore[attr-defined]
        fake_pkg._repo_version = fake_repo  # type: ignore[attr-defined]
        monkeypatch.setitem(sys.modules, "playwright", fake_pkg)
        monkeypatch.setitem(sys.modules, "playwright._repo_version", fake_repo)
        monkeypatch.setattr(
            "importlib.metadata.version",
            lambda name: (_ for _ in ()).throw(RuntimeError("no metadata")),
        )
        assert mod._installed_playwright_version() == (1, 64, 1)

    def test_installed_version_falls_back_to_metadata(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        original_import = builtins.__import__

        def fake_import(name: str, *args: Any, **kwargs: Any) -> Any:
            if name == "playwright":
                raise ImportError("no playwright module")
            return original_import(name, *args, **kwargs)

        monkeypatch.setattr(builtins, "__import__", fake_import)
        monkeypatch.setattr("importlib.metadata.version", lambda name: "1.64.1")
        assert mod._installed_playwright_version() == (1, 64, 1)

        monkeypatch.setattr("importlib.metadata.version", lambda name: "garbage")
        assert mod._installed_playwright_version() is None


class TestStdoutCapture:
    def test_early_exit_error_writes_stderr(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        captured = io.StringIO()
        redirected = io.StringIO()
        stderr = io.StringIO()
        monkeypatch.setattr(transport_mod, "_real_stdout", captured)
        monkeypatch.setattr(mod, "HAS_PLAYWRIGHT", False)
        monkeypatch.setattr("sys.stdout", redirected)
        monkeypatch.setattr("sys.stderr", stderr)
        with pytest.raises(SystemExit):
            mod.check_playwright_or_exit("chromium")
        assert captured.getvalue() == ""
        assert redirected.getvalue() == ""
        assert "Playwright chromium is not installed" in stderr.getvalue()
        assert "playwright>=1.64.1" in stderr.getvalue()


class TestMainLoop:
    def test_invalid_request_and_parse_error_do_not_stop_loop(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            monkeypatch.setattr(runtime_mod, "redirect_stdout_to_stderr", lambda: None)

            def fake_reader(loop: Any, queue: Any) -> None:
                queue.put_nowait(("invalid_request", None))
                queue.put_nowait(("parse_error", None))
                queue.put_nowait(("eof", None))

            monkeypatch.setattr(runtime_mod, "start_stdin_reader", fake_reader)
            await bridge.run()
            assert [response["error"]["code"] for response in responses] == [
                transport_mod.INVALID_REQUEST,
                transport_mod.PARSE_ERROR,
            ]

        run_async(scenario())
