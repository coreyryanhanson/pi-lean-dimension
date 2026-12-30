#!/usr/bin/env python3
"""
Firefox-Py Bridge — Python-side parity reference for Firefox-based stealth backends.

Thin subclass of :class:`PlaywrightBridge` that drives Firefox via
Playwright Python. All shared logic lives in
:mod:`pi_browser_bridge.playwright_base`.

Disabled by default — users enable explicitly via ``settings.json``
when parity-testing against the Node ``firefox`` backend.

Usage
-----
Run the bridge from the command line — it reads JSON-RPC 2.0 requests
from stdin and writes responses to stdout::

    python backends/firefox-py/bridge.py

The ``PythonPluginAdapter`` (TypeScript) spawns this process and
communicates via stdin/stdout.

Requires
--------
* Python >= 3.12
* ``playwright`` >= 1.64.1  (``pip install 'playwright>=1.64.1'``)
* Playwright Firefox browsers installed (``playwright install firefox``)
"""

import asyncio

if __name__ == "__main__":
    from pi_browser_bridge.transport import redirect_stdout_to_stderr

    redirect_stdout_to_stderr()

from pi_browser_bridge.playwright_base import (  # noqa: E402
    PlaywrightBridge,
    check_playwright_or_exit,
)


class FirefoxPyBridge(PlaywrightBridge):
    """Concrete bridge that drives Firefox via Playwright Python.

    Thin subclass — engine-specific settings only.
    """

    _plugin_name: str = "firefox-py"
    _user_agent: str = (
        "Mozilla/5.0 (X11; Linux x86_64; rv:135.0) Gecko/20100101 Firefox/135.0"
    )
    _capture_user_agent: bool = True
    _install_hint: str = (
        "Firefox browser not installed. "
        "Run: playwright install firefox (into the interpreter running "
        "this backend)"
    )

    async def _launch_browser(self):
        """Launch a Firefox browser instance.

        Launches Firefox directly with ``firefox.launch()`` and drives its
        own page; the plugin is the sole browser owner.  No external-attach
        endpoint is exposed.
        """
        return await self._pw.firefox.launch(headless=True)


# ═══════════════════════════════════════════════════════════════════════
#  Entry point
# ═══════════════════════════════════════════════════════════════════════

if __name__ == "__main__":
    check_playwright_or_exit("firefox")
    bridge = FirefoxPyBridge()
    asyncio.run(bridge.run())
