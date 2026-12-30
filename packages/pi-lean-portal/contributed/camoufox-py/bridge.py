#!/usr/bin/env python3
"""
Camoufox-Py Bridge — Python-side stealth backend using Camoufox.
User-installed backend for fingerprint-managed browsing via cloverlabs-camoufox.
Requires Python Playwright >= 1.64.1; pin.json keeps 1.64.1 for binary
compatibility.
"""

import asyncio
import contextlib
import json
import sys
from pathlib import Path
from typing import Any

if __name__ == "__main__":
    from pi_browser_bridge.transport import redirect_stdout_to_stderr

    redirect_stdout_to_stderr()

from pi_browser_bridge.playwright_base import PlaywrightBridge  # noqa: E402


class CamoufoxPyBridge(PlaywrightBridge):
    """Stealth bridge using Camoufox (Firefox-based).

    Fingerprint injection happens at browser launch via
    ``camoufox.AsyncNewBrowser``, so context creation uses standard
    ``browser.new_context()`` and the base omits viewport/UA.
    """

    _plugin_name: str = "camoufox-py"
    _fingerprint_managed_context: bool = True
    _eval_prefix: str = "mw:"
    # No-op where mw: scripts evaluate verbatim; keeps multi-statement
    # scripts working on single-expression main-world wrappers.
    _wrap_mw_eval_in_eval: bool = True
    # Challenge-page settle navigation can destroy the mw: eval context;
    # one load-wait + retry recovers it.
    _retry_context_destroyed: bool = True
    # Juggler event/URL latency needs a wider budget and URL-stability mode.
    _settle_budget_ms: int = 2000
    _url_stability_settle: bool = True
    _install_hint: str = (
        "Camoufox browser not installed.\n"
        "Run the following commands in your camoufox-py virtual environment:\n"
        "  pip install cloverlabs-camoufox[geoip]\n"
        "  python -m camoufox fetch"
    )

    def __init__(self) -> None:
        super().__init__()
        self._camoufox: Any = None

    def _prepare_camoufox(self) -> Any:
        """Import Camoufox and run the advisory pin check before launch.

        Called before entering the event loop by the entry point, or through
        ``asyncio.to_thread`` from ``_launch_browser`` when the bridge is used
        directly.
        """
        try:
            import camoufox  # type: ignore[import-unresolved]
        except ImportError as exc:
            raise RuntimeError(self._install_hint) from exc
        self._camoufox = camoufox
        self._check_pinned_version()
        return camoufox

    def _check_pinned_version(self) -> None:
        """Best-effort runtime check that the installed Camoufox stack matches pin.json.

        Reads ``pin.json`` (same directory as this module) and
        compares the pinned ``cloverlabs-camoufox`` package version
        against what's actually installed via pip metadata.
        Warns to stderr on any mismatch or if the check cannot be
        performed.  Never raises — this is advisory only.
        """
        try:
            pin_path = Path(__file__).parent / "pin.json"
            if not pin_path.exists():
                return
            pinned = json.loads(pin_path.read_text())
        except Exception:
            return

        expected_pkg = pinned.get("package", "")
        if expected_pkg:
            # package not installed or metadata unavailable — advisory only
            with contextlib.suppress(Exception):
                from importlib.metadata import version as _get_version

                installed = _get_version("cloverlabs-camoufox")
                expected_ver = expected_pkg.split("==")[-1].split("[")[0]
                if installed != expected_ver:
                    print(
                        "pi-bridge camoufox-py: pin.json pins "
                        f"cloverlabs-camoufox=={expected_ver} but "
                        f"{installed} is installed — browser binary "
                        "drift risk.",
                        file=sys.stderr,
                    )

        expected_playwright = pinned.get("playwright", "")
        if expected_playwright:
            # playwright not installed or metadata unavailable — advisory only
            with contextlib.suppress(Exception):
                from importlib.metadata import version as _get_version

                installed_pw = _get_version("playwright")
                if installed_pw != expected_playwright:
                    print(
                        "pi-bridge camoufox-py: pin.json pins "
                        f"playwright=={expected_playwright} but "
                        f"{installed_pw} is installed — the driver may "
                        "send protocol fields this binary rejects "
                        "(e.g. Browser.setDownloadOptions).",
                        file=sys.stderr,
                    )

        expected_binary = pinned.get("binary", "")
        if expected_binary:
            # camoufox not importable yet — check is advisory only
            with contextlib.suppress(Exception):
                camoufox = self._camoufox
                if camoufox is None:
                    import camoufox  # type: ignore[import-unresolved]

                _binary_version = None
                for _attr in (
                    "__binary_version__",
                    "_binary_version",
                    "binary_version",
                ):
                    _candidate = getattr(camoufox, _attr, None)
                    if _candidate is not None:
                        _binary_version = _candidate
                        break
                if _binary_version is None:
                    _sync = getattr(camoufox, "sync", None)
                    if _sync is not None:
                        for _attr in (
                            "__binary_version__",
                            "_binary_version",
                            "binary_version",
                        ):
                            _candidate = getattr(_sync, _attr, None)
                            if _candidate is not None:
                                _binary_version = _candidate
                                break
                if _binary_version is None:
                    return
                expected_ref = expected_binary.split("/")[-1]
                if _binary_version != expected_ref:
                    print(
                        "pi-bridge camoufox-py: pin.json expects binary "
                        f"{expected_ref} but {_binary_version} is "
                        "installed — binary drift risk.",
                        file=sys.stderr,
                    )

    async def _launch_browser(self):  # type: ignore[override]
        """Launch Camoufox via ``camoufox.AsyncNewBrowser``.

        Reads launch options from the plugin config forwarded by
        ``browser.init`` and applies agent-friendly defaults (overridable
        via ``launch.*`` in ``settings.json``): stable OS persona, geoip
        timezone/locale, humanized mouse motion, and page/request caches.
        ``main_world_eval`` defaults to True so the ``mw:`` prefix routes
        ``page.evaluate`` writes to the main world.

        Returns a standard Playwright ``Browser`` patched by Camoufox.
        """
        camoufox = self._camoufox
        if camoufox is None:
            camoufox = await asyncio.to_thread(self._prepare_camoufox)

        launch = self.plugin_config.get("launch", {}) or {}

        # Build Camoufox AsyncNewBrowser kwargs from the plugin config.
        # Map camelCase TypeScript keys to snake_case Python kwargs.
        # Apply sensible defaults for a human-looking agent.
        kwargs: dict[str, object] = {
            # True headless works without xvfb; false is headed debugging,
            # 'virtual' uses xvfb for a high-coherence fingerprint.
            "headless": launch.get("headless", True),
            # Stable OS persona across sessions.
            "os": launch.get("os", "windows"),
            # Match timezone/locale/geolocation to the egress IP.
            "geoip": launch.get("geoip", True),
            # Bezier-curved mouse motion.
            "humanize": launch.get("humanize", True),
            # Enable page/request caches alongside the binary's session history.
            "enable_cache": launch.get("enableCache", True),
        }

        _KEY_MAP: dict[str, str] = {
            # Pass-through keys without defaults above.
            "fingerprintPreset": "fingerprint_preset",
            "executablePath": "executable_path",
            "proxy": "proxy",
        }
        for ts_key, py_key in _KEY_MAP.items():
            if ts_key in launch:
                kwargs[py_key] = launch[ts_key]

        # main_world_eval must be True so the mw: prefix works
        kwargs["main_world_eval"] = launch.get("mainWorldEval", True)

        return await camoufox.AsyncNewBrowser(self._pw, **kwargs)

    # Back navigation uses the base ``do_go_back()``; Camoufox needs no override.


# ═══════════════════════════════════════════════════════════════════════
#  Entry point
# ═══════════════════════════════════════════════════════════════════════

if __name__ == "__main__":
    # Surface the install hint on stderr before the handshake if camoufox is
    # missing; the TypeScript adapter includes stderr in pre-handshake errors.
    try:
        import camoufox  # type: ignore[import-unresolved]
    except ImportError:
        msg = (
            "cloverlabs-camoufox is not installed.\n"
            "Run: pip install cloverlabs-camoufox[geoip] && "
            "python -m camoufox fetch"
        )
        print(msg, file=sys.stderr, flush=True)
        sys.exit(1)

    bridge = CamoufoxPyBridge()
    bridge._camoufox = camoufox
    bridge._check_pinned_version()
    asyncio.run(bridge.run())
