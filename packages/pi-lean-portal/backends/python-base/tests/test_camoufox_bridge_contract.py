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
import io
import sys
import types
from pathlib import Path

import pytest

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
        result = bridge.handle_command("browser.describeQuirks", {}, 1)
        q = result["result"]
        assert q["eval_prefix"] == "mw:"
        assert q["retry_context_destroyed"] is True
        assert q["wrap_mw_eval_in_eval"] is True
        assert q["skip_default_viewport"] is False
        assert q["skip_networkidle"] is False
        assert q["scroll_via_wheel"] is False
        assert q["fingerprint_managed_context"] is True


class TestLaunchStdoutHygiene:
    """The launch window redirects third-party stdout prints (camoufox
    print()s to stdout with no file=stderr) to stderr so the JSON-RPC wire
    stays clean, restoring ``sys.stdout`` even when the launch fails."""

    @staticmethod
    def _install_camoufox_stub(monkeypatch, new_browser):
        stub = types.ModuleType("camoufox")
        stub.__dict__["NewBrowser"] = new_browser
        monkeypatch.setitem(sys.modules, "camoufox", stub)

    def test_launch_redirects_stdout_pollution_to_stderr(self, monkeypatch) -> None:
        """camoufox's launch-time prints go to stderr; stdout stays clean."""
        real_stdout = sys.stdout

        def new_browser(pw, **kwargs):
            print("Skipping unknown patch: X")
            return "browser-sentinel"

        self._install_camoufox_stub(monkeypatch, new_browser)
        bridge = _load_bridge_class()()

        captured_out, captured_err = io.StringIO(), io.StringIO()
        sys.stdout, sys.stderr = captured_out, captured_err
        try:
            result = bridge._launch_browser()
        finally:
            sys.stdout, sys.stderr = real_stdout, sys.stderr

        assert result == "browser-sentinel"
        assert captured_out.getvalue() == ""
        assert "Skipping unknown patch" in captured_err.getvalue()
        assert sys.stdout is real_stdout

    def test_launch_restores_stdout_on_error(self, monkeypatch) -> None:
        """``sys.stdout`` is restored even when the launch raises."""
        real_stdout = sys.stdout

        def new_browser(pw, **kwargs):
            raise RuntimeError("launch failed")

        self._install_camoufox_stub(monkeypatch, new_browser)
        bridge = _load_bridge_class()()

        with pytest.raises(RuntimeError, match="launch failed"):
            bridge._launch_browser()
        assert sys.stdout is real_stdout
