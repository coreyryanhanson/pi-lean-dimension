#!/usr/bin/env python3
"""
Camoufox-Py Bridge — Python-side stealth backend using Camoufox.
User-installed backend for fingerprint-managed browsing via cloverlabs-camoufox.
"""

import contextlib
import json
import sys
from pathlib import Path

from pi_browser_bridge.playwright_base import PlaywrightBridge


class CamoufoxPyBridge(PlaywrightBridge):
    """Stealth bridge using Camoufox (Firefox-based).

    The base's quirks dispatch handles eval-world routing (``mw:`` prefix)
    and eval-based scrolling (``window.scrollBy``).  This subclass sets
    the quirk flags and overrides ``_launch_browser`` to call
    ``camoufox.NewBrowser`` with the plugin config's launch options.

    Fingerprint injection happens at **browser launch** via Camoufox's
    patched binary and its ``env`` / ``firefox_user_prefs`` — not at
    context creation, so context creation uses the standard
    ``browser.new_context()``.
    ``_fingerprint_managed_context = True`` prevents the base from
    clobbering viewport/UA.

    Back navigation (``/web back``) works via the base class
    ``do_go_back()`` — the binary keeps session history by default;
    ``enable_cache=True`` (the default) only adds page/request caches
    on top.
    """

    _plugin_name: str = "camoufox-py"
    _fingerprint_managed_context: bool = True
    _eval_prefix: str = "mw:"
    # ``eval(<json>)`` wrap: a no-op where the binary evaluates ``mw:``
    # scripts verbatim (the pinned binary does), but it keeps
    # multi-statement scripts working on stealth binaries whose
    # main-world wrapper only accepts a single expression.
    _wrap_mw_eval_in_eval: bool = True
    # A challenge-page settle-navigate between snapshot and the next eval
    # destroys the ``mw:`` context (still reproducible on the current
    # binary, ``159.0-beta.43``); one load-wait + retry recovers it.  See
    # ``playwright_base._retry_context_destroyed``.
    _retry_context_destroyed: bool = True
    # ``page.mouse.wheel`` and the eval-based ``window.scrollBy`` both move
    # the page on the current binary, so the base's eval-scroll default
    # (``_scroll_via_wheel = False``) stays.  See
    # ``playwright_base._scroll_via_wheel`` for engines where only one
    # path moves the page.
    # The settle poll budget stays widened: the binary still fires
    # ``framenavigated`` events and updates ``page.url`` with higher
    # latency than a standard Playwright browser.  URL stability mode
    # confirms the URL has finished changing before declaring "no
    # navigation" — the 150 ms hold is negligible against the wider budget.
    _settle_budget_ms: int = 2000
    _url_stability_settle: bool = True
    _install_hint: str = (
        "Camoufox browser not installed.\n"
        "Run the following commands in your camoufox-py virtual environment:\n"
        "  pip install cloverlabs-camoufox[geoip]\n"
        "  python -m camoufox fetch"
    )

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

    def _launch_browser(self):  # type: ignore[override]
        """Launch Camoufox via ``camoufox.NewBrowser``.

        Reads launch options from the plugin config forwarded by
        ``browser.init``.  Applies sensible agent-friendly defaults
        that produce a stable, human-looking persona (all overridable
        via ``launch.*`` in ``settings.json``):

        * ``os="windows"`` — stable persona; real humans don't switch
          OS between sessions.
        * ``geoip=True`` — match timezone / locale / geolocation to
          the egress IP, avoiding the ``UTC`` bot tell.
        * ``humanize=True`` — bezier-curved mouse motion (the "looks
          human" knob; ~1.5s/click).
        * ``enable_cache=True`` — re-enable page/request caches on top of
          the binary's defaults (session history is kept by the binary
          itself since ``159.0-beta``; this now only speeds up back
          navigation, it is no longer required for ``/web back`` to work).
        * ``main_world_eval=True`` (always) — required for the ``mw:``
          prefix to route ``page.evaluate`` writes to the main world.

        Returns a standard Playwright ``Browser`` patched by Camoufox.
        """
        self._check_pinned_version()

        # Lazy-import so non-Camoufox bridges don't pay the import cost
        # and to give a clear error when the package is missing.
        try:
            import camoufox  # type: ignore[import-unresolved]
        except ImportError as exc:
            raise RuntimeError(self._install_hint) from exc

        launch = self.plugin_config.get("launch", {}) or {}

        # Build Camoufox NewBrowser kwargs from the plugin config.
        # Map camelCase TypeScript keys to snake_case Python kwargs.
        # Apply sensible defaults for a human-looking agent.
        kwargs: dict[str, object] = {
            # Default to true headless — works without xvfb on Linux servers.
            # Users can override with false (headed debugging) or 'virtual'
            # (xvfb-based high-coherence fingerprint).
            "headless": launch.get("headless", True),
            # Stable OS persona — a real human doesn't switch between
            # Windows/Mac/Linux every session.
            "os": launch.get("os", "windows"),
            # Match timezone/locale/geolocation to the egress IP.
            # Replaces the hardcoded UTC/en-US/no-geo with real values.
            "geoip": launch.get("geoip", True),
            # Bezier mouse motion (the "looks human" knob).
            "humanize": launch.get("humanize", True),
            # Re-enable page/request caches.  Session history itself is
            # kept by the binary's defaults — this accelerates back
            # navigation and matches a real browser's cache behaviour.
            "enable_cache": launch.get("enableCache", True),
        }

        _KEY_MAP: dict[str, str] = {
            # Keys WITHOUT defaults above — pass-through only when present.
            # (headless, os, geoip, humanize, enableCache are already handled
            # by the defaults dict above via launch.get(..., default).)
            "fingerprintPreset": "fingerprint_preset",
            "executablePath": "executable_path",
            "proxy": "proxy",
        }
        for ts_key, py_key in _KEY_MAP.items():
            if ts_key in launch:
                kwargs[py_key] = launch[ts_key]

        # main_world_eval must be True so the mw: prefix works
        kwargs["main_world_eval"] = launch.get("mainWorldEval", True)

        # Redirect third-party stdout to stderr during launch.
        # The camoufox package print()s to stdout (utils.py:154, addons.py:92,
        # etc.) with no file=stderr — polluting the JSON-RPC wire. Swap
        # sys.stdout → sys.stderr around the launch call so only
        # transport.write_response (which runs later, in the RPC loop,
        # with real stdout restored) ever writes to the real stdout.
        # ponytail: launch-window only. If post-launch pollution appears
        # (addon failures mid-session, inherited subprocess stdout), escalate
        # to a process-wide redirect with write_response holding its own
        # real_stdout ref captured at import.
        real_stdout = sys.stdout
        sys.stdout = sys.stderr
        try:
            return camoufox.NewBrowser(self._pw, **kwargs)
        finally:
            sys.stdout = real_stdout

    # NOTE: do_go_back is intentionally NOT overridden.
    #
    # Back navigation relies on the base class ``do_go_back()``.  The
    # binary keeps session history by default (``159.0-beta`` undid the
    # old ``max_entries=0`` stealth default), so ``page.go_back()`` works
    # without any workaround; ``enable_cache=True`` (the default) only
    # adds page/request caches on top.
    #
    # There is no need for a ``document.referrer`` workaround — some
    # patched Firefox binaries have a binary-level back-navigation bug
    # that requires that workaround; Camoufox does not.


# ═══════════════════════════════════════════════════════════════════════
#  Entry point
# ═══════════════════════════════════════════════════════════════════════

if __name__ == "__main__":
    # Print a JSON-RPC error and exit immediately if camoufox is missing,
    # so the TypeScript PythonPluginAdapter gets a parseable error.
    try:
        import camoufox  # type: ignore[import-unresolved] # noqa: F401
    except ImportError:
        print(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {
                        "code": -32000,
                        "message": (
                            "cloverlabs-camoufox is not installed.\n"
                            "Run: pip install cloverlabs-camoufox[geoip] && "
                            "python -m camoufox fetch"
                        ),
                    },
                }
            )
        )
        sys.stdout.flush()
        sys.exit(1)

    bridge = CamoufoxPyBridge()
    bridge.run()
