"""Shared fake Playwright objects for bridge tests (no browser required)."""

from typing import Any


class FakeTracing:
    async def start(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def stop(self, *args: Any, **kwargs: Any) -> None:
        pass


class FakeMouse:
    """Records ``wheel`` calls so tests can assert wheel-based scrolling."""

    def __init__(self) -> None:
        self.wheel_calls: list[tuple[int, int]] = []

    async def wheel(self, dx: int, dy: int) -> None:
        self.wheel_calls.append((dx, dy))


class FakePage:
    """Minimal Playwright async Page stand-in."""

    def __init__(self, bridge: Any = None) -> None:
        self.bridge = bridge
        self.url = "about:blank"
        self.closed = False
        self.main_frame = "main"
        self.mouse = FakeMouse()
        self._listeners: dict[str, list[Any]] = {}
        # evaluate + settle recorders used by the quirks tests
        self.eval_calls: list[Any] = []
        self.eval_results: dict[str, Any] = {}
        self._eval_raise_always: bool = False
        self._eval_raise_error: str = ""
        self._eval_raise_once_error: str = ""
        self._eval_raise_once_count: int = 0
        self.wait_for_load_state_calls: list[tuple[str, int]] = []
        self.wait_for_timeout_calls: list[int] = []
        self.goto_calls: list[tuple[str, str, int]] = []

    def on(self, event: str, handler: Any) -> None:
        self._listeners.setdefault(event, []).append(handler)

    def remove_listener(self, event: str, handler: Any) -> None:
        self._listeners.get(event, []).remove(handler)

    def is_closed(self) -> bool:
        return self.closed

    async def goto(
        self, url: str, wait_until: str = "load", timeout: int = 30_000
    ) -> None:
        if self.closed:
            raise RuntimeError("Target page, context or browser has been closed")
        self.goto_calls.append((url, wait_until, timeout))
        if self.bridge is not None:
            started = getattr(self.bridge, "goto_started", None)
            if started is not None:
                started.set()
            gate = getattr(self.bridge, "goto_gate", None)
            if gate is not None:
                await gate.wait()
            hook = getattr(self.bridge, "goto_hook", None)
            if hook is not None:
                await hook(url, self)
        self.url = url

    async def title(self) -> str:
        if self.bridge is not None:
            return str(getattr(self.bridge, "page_title", "Example title"))
        return "Example title"

    async def aria_snapshot(self) -> str:
        if self.bridge is not None:
            return str(getattr(self.bridge, "page_snapshot", "- button 'ok'"))
        return "- button 'ok'"

    async def evaluate(self, expression: str, arg: Any = None) -> Any:
        self.eval_calls.append((expression, arg))
        if self._eval_raise_always and self._eval_raise_error:
            raise Exception(self._eval_raise_error)
        if self._eval_raise_once_error and self._eval_raise_once_count == 0:
            self._eval_raise_once_count += 1
            raise Exception(self._eval_raise_once_error)
        for key, val in self.eval_results.items():
            if key in expression:
                return val
        return None

    async def wait_for_function(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def wait_for_timeout(self, timeout: int) -> None:
        self.wait_for_timeout_calls.append(timeout)

    async def wait_for_load_state(self, state: str, timeout: int = 30_000) -> None:
        self.wait_for_load_state_calls.append((state, timeout))

    async def close(self) -> None:
        self.closed = True


class FakeContext:
    """Minimal BrowserContext stand-in."""

    def __init__(self, bridge: Any = None, raise_on_grant: bool = False) -> None:
        self.bridge = bridge
        self.tracing = FakeTracing()
        self.closed = False
        self.close_count = 0
        self.pages: list[FakePage] = []
        self.init_scripts: list[str] = []
        self.grant_calls: list[list[str]] = []
        self._raise_on_grant = raise_on_grant

    async def grant_permissions(self, permissions: list[str], **kwargs: Any) -> None:
        if self._raise_on_grant:
            raise Exception("Unknown permission: local-network-access")
        self.grant_calls.append(permissions)

    async def add_init_script(self, script: str) -> None:
        self.init_scripts.append(script)

    async def new_page(self) -> FakePage:
        if self.bridge is not None:
            started = getattr(self.bridge, "new_page_started", None)
            if started is not None:
                started.set()
            gate = getattr(self.bridge, "new_page_gate", None)
            if gate is not None:
                await gate.wait()
        page = FakePage(self.bridge)
        self.pages.append(page)
        return page

    async def close(self) -> None:
        self.close_count += 1
        if self.bridge is not None:
            started = getattr(self.bridge, "context_close_started", None)
            if started is not None:
                started.set()
            gate = getattr(self.bridge, "context_close_gate", None)
            if gate is not None:
                await gate.wait()
        for page in self.pages:
            page.closed = True
        self.closed = True


class FakeBrowser:
    """Minimal Browser stand-in with context recording and disconnect events."""

    def __init__(self, bridge: Any = None, raise_on_grant: bool = False) -> None:
        self.bridge = bridge
        self.contexts: list[FakeContext] = []
        self.new_context_calls: list[dict[str, Any]] = []
        self.closed = False
        self.close_count = 0
        self.listeners: dict[str, list[Any]] = {}
        self._raise_on_grant = raise_on_grant

    def on(self, event: str, handler: Any) -> None:
        self.listeners.setdefault(event, []).append(handler)

    def remove_listener(self, event: str, handler: Any) -> None:
        self.listeners.get(event, []).remove(handler)

    async def new_context(self, **kwargs: Any) -> FakeContext:
        self.new_context_calls.append(kwargs)
        context = FakeContext(
            self.bridge,
            raise_on_grant=self._raise_on_grant,
        )
        self.contexts.append(context)
        return context

    def emit_disconnect(self) -> None:
        for handler in list(self.listeners.get("disconnected", [])):
            handler(self)

    async def close(self) -> None:
        self.close_count += 1
        if self.bridge is not None:
            started = getattr(self.bridge, "close_browser_started", None)
            if started is not None:
                started.set()
            gate = getattr(self.bridge, "close_browser_gate", None)
            if gate is not None:
                await gate.wait()
        self.closed = True
        self.emit_disconnect()


class FakePW:
    def __init__(self) -> None:
        self.stop_count = 0
        self.stopped = False

    async def stop(self) -> None:
        self.stop_count += 1
        self.stopped = True


class FakePlaywrightConnection:
    def __init__(self, bridge: Any) -> None:
        self.bridge = bridge

    async def start(self) -> FakePW:
        pw = FakePW()
        clients = getattr(self.bridge, "pw_clients", None)
        if isinstance(clients, list):
            clients.append(pw)
        return pw


class FakePlaywrightFactory:
    def __init__(self, bridge: Any) -> None:
        self.bridge = bridge

    def __call__(self) -> FakePlaywrightConnection:
        return FakePlaywrightConnection(self.bridge)
