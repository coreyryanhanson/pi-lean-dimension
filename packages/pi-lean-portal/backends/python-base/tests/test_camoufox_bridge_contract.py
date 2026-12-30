"""Quirk + launch contract for the shipped Camoufox bridge template.

The Camoufox bridge template (``contributed/camoufox-py/bridge.py``)
must declare the quirk flags its pinned binary still needs.  The fake-page
retry unit tests exercise the recovery mechanism with the flag set on the
fake itself, so they cannot detect a template that stops setting it —
this module loads the real template class and pins the contract, so a
silently dropped flag fails the fast structural job instead of only
showing up as a behavioural regression.
"""

import importlib.util
import sys
import types
from pathlib import Path

from conftest import run_async

_BRIDGE_PATH = (
    Path(__file__).resolve().parents[3] / "contributed" / "camoufox-py" / "bridge.py"
)


def _load_bridge_class():
    """Load the real bridge template class (imports are lazy — no browser)."""
    spec = importlib.util.spec_from_file_location(
        "camoufox_bridge_template", _BRIDGE_PATH
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.CamoufoxPyBridge


class TestCamoufoxBridgeQuirkContract:
    """Pins the quirk flags the shipped Camoufox template must declare."""

    def test_describe_quirks_reports_the_contract(self) -> None:
        bridge = _load_bridge_class()()
        init = run_async(
            bridge.handle_command(
                "browser.init", {"config": {}, "protocolVersion": 2}, 0
            )
        )
        assert init["result"] == {"ok": True, "protocolVersion": 2}
        result = run_async(bridge.handle_command("browser.describeQuirks", {}, 1))
        q = result["result"]
        assert q["eval_prefix"] == "mw:"
        assert q["retry_context_destroyed"] is True
        assert q["wrap_mw_eval_in_eval"] is True
        assert q["skip_default_viewport"] is False
        assert q["skip_networkidle"] is False
        assert q["scroll_via_wheel"] is False
        assert q["fingerprint_managed_context"] is True


class TestAsyncLaunchContract:
    """The template prepares Camoufox before the loop and awaits AsyncNewBrowser."""

    @staticmethod
    def _install_camoufox_stub(monkeypatch, async_new_browser):
        stub = types.ModuleType("camoufox")
        stub.__dict__["AsyncNewBrowser"] = async_new_browser
        monkeypatch.setitem(sys.modules, "camoufox", stub)

    def test_launch_uses_async_new_browser_with_kwargs_mapping(
        self, monkeypatch
    ) -> None:
        captured = {}

        async def async_new_browser(pw, **kwargs):
            captured["pw"] = pw
            captured["kwargs"] = kwargs
            return "browser-sentinel"

        self._install_camoufox_stub(monkeypatch, async_new_browser)
        bridge = _load_bridge_class()()
        bridge._lifecycle.pw = "pw-sentinel"
        bridge._plugin_config = {
            "launch": {
                "headless": False,
                "os": "linux",
                "geoip": False,
                "humanize": False,
                "enableCache": False,
                "fingerprintPreset": "preset",
                "executablePath": "/tmp/browser",
                "proxy": {"server": "http://proxy"},
                "mainWorldEval": False,
            }
        }

        bridge._prepare_camoufox()
        # Removing the module proves launch uses the prepared reference rather
        # than importing inside the awaited launch.
        sys.modules.pop("camoufox", None)
        result = run_async(bridge._launch_browser())

        assert result == "browser-sentinel"
        assert captured["pw"] == "pw-sentinel"
        assert captured["kwargs"] == {
            "headless": False,
            "os": "linux",
            "geoip": False,
            "humanize": False,
            "enable_cache": False,
            "fingerprint_preset": "preset",
            "executable_path": "/tmp/browser",
            "proxy": {"server": "http://proxy"},
            "main_world_eval": False,
        }

    def test_prepare_imports_and_runs_pin_check_before_loop(self, monkeypatch) -> None:
        checked = []

        async def async_new_browser(pw, **kwargs):
            return "browser-sentinel"

        self._install_camoufox_stub(monkeypatch, async_new_browser)
        bridge = _load_bridge_class()()
        bridge._check_pinned_version = lambda: checked.append(True)
        camoufox = bridge._prepare_camoufox()
        assert checked == [True]
        assert bridge._camoufox is camoufox
