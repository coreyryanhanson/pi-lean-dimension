"""Navigation wait and retry helpers for PlaywrightBridge.

These helpers operate on a Playwright Page only; bridge-specific quirk
configuration is passed in by the caller.
"""

import asyncio
import contextlib
import re
import time
from collections.abc import Awaitable, Callable
from typing import Any

from .browser_data import NAV_SETTLE

PageReadyWaiter = Callable[[Any, int, bool], Awaitable[None]]


async def wait_for_page_ready(
    page: Any, timeout_ms: int, skip_networkidle: bool = False
) -> None:
    """Wait for page readiness after a navigation.

    Mirrors the TypeScript ``waitForPageReady`` helper — each load
    state check gets the full timeout budget, and timeouts are
    silently swallowed so the caller always proceeds (matching TS
    ``.catch(() => {})`` behavior).  Required to prevent long-polling
    or streaming sites from failing the entire settle via networkidle.

    Args:
        page: Playwright Page.
        timeout_ms: Timeout for each wait_for_load_state call.
        skip_networkidle: When True, skip the ``networkidle`` wait —
            stealth patched-Firefox binaries don't fire it reliably and
            loitering for it can deadlock the Juggler driver.
    """
    with contextlib.suppress(Exception):
        await page.wait_for_load_state("load", timeout=timeout_ms)
    if not skip_networkidle:
        with contextlib.suppress(Exception):
            await page.wait_for_load_state("networkidle", timeout=timeout_ms)


async def wait_for_navigation_settle(
    page: Any,
    url_before: str,
    *,
    nav_timeout_ms: int = NAV_SETTLE["navTimeoutMs"],
    skip_networkidle: bool = False,
    settle_budget_ms: int = NAV_SETTLE["settleTimeoutMs"],
    url_stability_settle: bool = False,
    page_ready: PageReadyWaiter = wait_for_page_ready,
) -> tuple[bool, str]:
    """Wait for navigation to settle after a user interaction.

    Listens for the ``framenavigated`` event and waits for page readiness
    only when a navigation has actually started.

    Args:
        page: Playwright Page.
        url_before: The page URL before the interaction.
        nav_timeout_ms: Max time (ms) to wait for each page readiness
                        check (load and networkidle each get the full
                        budget). Default: 5000.
        skip_networkidle: When True, skip the ``networkidle`` wait.
        settle_budget_ms: Poll budget (ms) when no ``framenavigated`` event
                          fires (default 400, Camoufox 2000).
        url_stability_settle: When True, wait for the URL to stabilize at a
                              new value for 150 ms before declaring no
                              navigation occurred.
        page_ready: Readiness waiter called after a detected navigation
                    (defaults to :func:`wait_for_page_ready`).

    Returns:
        ``(navigated, url)`` — whether a main-frame navigation was
        detected, and the page URL after settling.
    """
    navigated = False

    def _on_nav(frame: Any) -> None:
        nonlocal navigated
        if frame == page.main_frame:
            navigated = True

    page.on("framenavigated", _on_nav)

    try:
        # Wait for a potential navigation to start (shared race window,
        # ``navSettle.settleRaceMs`` in browser-data.json — same value
        # the TS nav-settle races against ``framenavigated``).
        await page.wait_for_timeout(NAV_SETTLE["settleRaceMs"])

        waited_for_load = False
        if navigated:
            await page_ready(page, nav_timeout_ms, skip_networkidle)
            waited_for_load = True
        elif page.url != url_before:
            # URL changed without framenavigated event
            await page_ready(page, nav_timeout_ms, skip_networkidle)
            waited_for_load = True
        else:
            # No navigation yet — poll for a late-starting navigation
            # (e.g. ``setTimeout``-delayed redirects).  A fixed blind
            # ``wait_for_timeout`` races the ``framenavigated`` event under
            # load; polling at 50 ms granularity catches the nav as soon
            # as it fires within the settle budget.
            # ponytail: 50 ms poll, budget = settle_budget_ms
            # (default 400, Camoufox 2000).  Switch to
            # ``page.wait_for_function`` if sub-50 ms latency matters.
            remaining = settle_budget_ms

            if url_stability_settle:
                # URL-stability mode: wait for the URL to stabilize at a
                # new value for 150 ms, or until the budget expires.
                # Stealth backends with high Juggler event latency (e.g.
                # Camoufox) benefit from confirming the URL has finished
                # changing before declaring no navigation occurred.
                url_stable_since: float | None = None
                while remaining > 0 and not navigated:
                    await page.wait_for_timeout(50)
                    remaining -= 50
                    if navigated:
                        break
                    if page.url != url_before:
                        if url_stable_since is None:
                            url_stable_since = time.monotonic()
                        elif (time.monotonic() - url_stable_since) >= 0.150:
                            break  # URL stable for 150 ms
                    else:
                        url_stable_since = None
            else:
                # Tight-poll mode: exit as soon as the URL changes or
                # the event fires.
                while remaining > 0 and not navigated and page.url == url_before:
                    await page.wait_for_timeout(50)
                    remaining -= 50

        # Late-arrival gate: catch navigations that started during settle
        if not waited_for_load and (navigated or page.url != url_before):
            await page_ready(page, nav_timeout_ms, skip_networkidle)

    finally:
        page.remove_listener("framenavigated", _on_nav)

    return navigated, page.url


async def goto_with_budget(
    page: Any,
    url: str,
    timeout_ms: int,
    *,
    timeout_error: type[BaseException],
) -> str | None:
    """Navigate within one total deadline; retry transient network errors.

    ``timeout_error`` is the caller's Playwright timeout exception class;
    navigation timeouts are returned immediately rather than retried.
    """
    deadline = time.monotonic() + timeout_ms / 1000.0 if timeout_ms > 0 else None
    last_error: str | None = None
    for attempt in range(2):
        if deadline is None:
            attempt_timeout_ms = timeout_ms
        else:
            remaining_s = deadline - time.monotonic()
            if remaining_s <= 0:
                last_error = last_error or f"Navigation timed out after {timeout_ms}ms"
                break
            attempt_timeout_ms = max(1, int(remaining_s * 1000))
        try:
            await page.goto(url, wait_until="load", timeout=attempt_timeout_ms)
            return None
        except timeout_error as exc:
            return str(exc)
        except Exception as exc:
            msg = str(exc)
            is_transient = bool(
                re.search(
                    r"net::ERR_|ECONNRESET|ECONNREFUSED|ETIMEDOUT|"
                    r"timeout|Interrupted",
                    msg,
                    re.IGNORECASE,
                )
            )
            if not is_transient or attempt > 0:
                return msg
            if deadline is not None and deadline - time.monotonic() <= 2.0:
                return msg
            await asyncio.sleep(2)
            last_error = msg
    return last_error
