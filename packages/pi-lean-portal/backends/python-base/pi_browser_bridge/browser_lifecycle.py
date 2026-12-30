"""Browser/Playwright lifecycle state machine for Python bridges.

Owns the shared Playwright instance, browser instance, startup/teardown
tasks, user-agent cache, and disconnect handling. ``PlaywrightBridge`` wires
host callbacks into this collaborator and exposes ``_pw`` for subclasses.
"""

import asyncio
import contextlib
import re
import uuid
from collections.abc import Awaitable, Callable
from enum import StrEnum
from typing import Any


class BrowserState(StrEnum):
    IDLE = "idle"
    STARTING = "starting"
    RUNNING = "running"
    STOPPING = "stopping"


class BrowserLifecycle:
    """Owns the browser process lifecycle and its async shutdown coordination."""

    def __init__(
        self,
        *,
        launch_browser: Callable[[], Awaitable[Any]],
        should_capture_user_agent: Callable[[], bool],
        install_hint: Callable[[], str],
        log: Callable[..., None],
        has_playwright: Callable[[], bool],
        min_playwright_version: Callable[[], str],
        start_playwright: Callable[[], Awaitable[Any]],
        is_shutting_down: Callable[[], bool],
        should_defer_teardown: Callable[[], bool],
        close_timeout: Callable[[], float],
        clear_sessions: Callable[[], None],
        notify_disconnected: Callable[[str], None],
    ) -> None:
        self._launch_browser = launch_browser
        self._should_capture_user_agent = should_capture_user_agent
        self._install_hint = install_hint
        self._log = log
        self._has_playwright = has_playwright
        self._min_playwright_version = min_playwright_version
        self._start_playwright = start_playwright
        self._is_shutting_down = is_shutting_down
        self._should_defer_teardown = should_defer_teardown
        self._close_timeout = close_timeout
        self._clear_sessions = clear_sessions
        self._notify_disconnected = notify_disconnected

        self.pw: Any = None
        self.browser: Any = None
        self.browser_id: str | None = None
        self.state: BrowserState = BrowserState.IDLE
        self.startup_waiters: int = 0
        self.cached_ua: str = ""
        self.disconnect_handler: Any = None
        self.startup_task: asyncio.Task[Any] | None = None
        self.teardown_task: asyncio.Task[Any] | None = None

    def is_current(
        self,
        *,
        browser: Any = None,
        browser_id: str | None = None,
    ) -> bool:
        """Whether the shared browser is running and matches any given identity."""
        return (
            self.state is BrowserState.RUNNING
            and self.browser is not None
            and self.browser_id is not None
            and (browser is None or self.browser is browser)
            and (browser_id is None or self.browser_id == browser_id)
        )

    def running_browser(self) -> tuple[Any, Any] | None:
        """Return the live ``(pw, browser)`` pair, or None when not running."""
        if not self.is_current() or self.pw is None:
            return None
        return self.pw, self.browser

    async def capture_ua(self, browser: Any = None) -> None:
        """Dynamically probe the real user-agent from a throwaway page."""
        if self.cached_ua:
            return
        target = browser if browser is not None else self.browser
        page = None
        try:
            page = await target.new_page()
            self.cached_ua = await page.evaluate("() => navigator.userAgent")
            self._log("captureUA", success=True, ua=self.cached_ua)
        except Exception:
            self._log("captureUA", success=False, ua="(fallback)")
        finally:
            if page is not None:
                with contextlib.suppress(Exception):
                    await page.close()

    async def close_bounded(
        self, resource: Any, method: str, *, event: str, name: str
    ) -> None:
        if resource is None:
            return
        try:
            await asyncio.wait_for(
                getattr(resource, method)(), timeout=self._close_timeout()
            )
        except asyncio.TimeoutError:
            self._log(
                event,
                resource=name,
                success=False,
                error=f"{method} timed out",
            )
        except Exception as exc:
            self._log(event, resource=name, success=False, error=str(exc))

    async def rollback_startup(self, pw: Any, browser: Any) -> None:
        await self.close_bounded(browser, "close", event="teardown", name="browser")
        await self.close_bounded(pw, "stop", event="teardown", name="playwright")
        self.pw = None
        self.browser = None
        self.browser_id = None
        self.disconnect_handler = None
        self.cached_ua = ""

    async def startup(self) -> tuple[Any, Any]:
        pw = None
        browser = None
        published = False
        try:
            if self._is_shutting_down():
                raise RuntimeError("Bridge is shutting down")
            while self.teardown_task is not None and not self.teardown_task.done():
                await asyncio.shield(self.teardown_task)
            if not self._has_playwright():
                hint = self._install_hint()
                raise RuntimeError(
                    "Playwright is not installed. "
                    f"Run: pip install -U 'playwright>={self._min_playwright_version()}' && "
                    + (hint if hint else "playwright install <browser>")
                )
            pw = await self._start_playwright()
            self.pw = pw
            try:
                browser = await self._launch_browser()
            except Exception as _exc:
                if re.search(
                    r"Executable doesn't exist|browserType\.launch",
                    str(_exc),
                    re.IGNORECASE,
                ):
                    raise RuntimeError(self._install_hint()) from _exc
                raise
            bid = str(uuid.uuid4())
            disconnected_during_launch = False

            def _on_disconnect(_browser: Any = None) -> None:
                nonlocal disconnected_during_launch
                disconnected_during_launch = True
                self.handle_browser_disconnected(browser, bid)

            browser.on("disconnected", _on_disconnect)
            if self._should_capture_user_agent():
                await self.capture_ua(browser)
            if disconnected_during_launch:
                raise RuntimeError("browser disconnected during launch")
            self.pw = pw
            self.browser = browser
            self.browser_id = bid
            self.disconnect_handler = _on_disconnect
            self.state = BrowserState.RUNNING
            published = True
            return pw, browser
        except (asyncio.CancelledError, Exception):
            await self.rollback_startup(pw, browser)
            raise
        finally:
            if not published:
                self.state = BrowserState.IDLE
            if self.startup_task is asyncio.current_task():
                self.startup_task = None
            self.maybe_schedule_teardown()

    async def teardown_resources(self, pw: Any, browser: Any) -> None:
        try:
            await self.close_bounded(browser, "close", event="teardown", name="browser")
            await self.close_bounded(pw, "stop", event="teardown", name="playwright")
        finally:
            if self.state is BrowserState.STOPPING:
                self.state = BrowserState.IDLE
            if self.teardown_task is asyncio.current_task():
                self.teardown_task = None

    def launch_teardown(self, pw: Any, browser: Any) -> None:
        self.state = BrowserState.STOPPING
        handler = self.disconnect_handler
        if browser is not None and handler is not None:
            with contextlib.suppress(Exception):
                browser.remove_listener("disconnected", handler)
        self.pw = None
        self.browser = None
        self.browser_id = None
        self.disconnect_handler = None
        self.cached_ua = ""
        self.teardown_task = asyncio.get_running_loop().create_task(
            self.teardown_resources(pw, browser)
        )

    def maybe_schedule_teardown(self) -> None:
        if self._is_shutting_down():
            return
        if self._should_defer_teardown() or self.startup_waiters:
            return
        if self.startup_task is not None and not self.startup_task.done():
            return
        if self.teardown_task is not None and not self.teardown_task.done():
            return
        if self.state is not BrowserState.RUNNING:
            return
        if self.pw is None and self.browser is None:
            self.state = BrowserState.IDLE
            return
        self.launch_teardown(self.pw, self.browser)

    def handle_browser_disconnected(self, browser: Any, browser_id: str) -> None:
        if not self.is_current(browser=browser, browser_id=browser_id):
            return
        self._clear_sessions()
        pw = self.pw
        self.launch_teardown(pw, browser)
        self._notify_disconnected(browser_id)

    async def ensure_playwright(self) -> tuple[Any, Any]:
        """Return the shared ``(pw, browser)`` pair, starting if needed.

        Concurrent callers wait on one bridge-owned startup task; a waiter's
        cancellation only cancels its wait (the startup task is shielded).
        """
        self.startup_waiters += 1
        try:
            while True:
                running = self.running_browser()
                if running is not None:
                    return running
                if self._is_shutting_down():
                    raise RuntimeError("Bridge is shutting down")
                teardown = self.teardown_task
                if teardown is not None and not teardown.done():
                    await asyncio.shield(teardown)
                    continue
                startup = self.startup_task
                if startup is not None and not startup.done():
                    await asyncio.shield(startup)
                    continue
                self.state = BrowserState.STARTING
                self.startup_task = asyncio.create_task(self.startup())
                await asyncio.shield(self.startup_task)
        finally:
            self.startup_waiters -= 1

    async def cancel_startup(self) -> None:
        startup = self.startup_task
        if startup is not None:
            if not startup.done():
                startup.cancel()
            await asyncio.gather(startup, return_exceptions=True)

    async def await_teardown(self) -> None:
        teardown = self.teardown_task
        if teardown is not None:
            if not teardown.done():
                await asyncio.gather(teardown, return_exceptions=True)
            self.teardown_task = None

    async def shutdown_browser(self) -> None:
        pw = self.pw
        browser = self.browser
        handler = self.disconnect_handler
        if browser is not None and handler is not None:
            with contextlib.suppress(Exception):
                browser.remove_listener("disconnected", handler)
        self.state = BrowserState.STOPPING
        self.pw = None
        self.browser = None
        self.browser_id = None
        self.disconnect_handler = None
        self.cached_ua = ""
        await self.teardown_resources(pw, browser)
