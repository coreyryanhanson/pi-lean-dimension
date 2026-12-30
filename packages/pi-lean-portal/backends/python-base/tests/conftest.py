"""Shared fixtures and helpers for Python bridge unit tests."""

import asyncio
import importlib.util
import threading
from pathlib import Path
from typing import Any

import pytest

import pi_browser_bridge.playwright_base as mod
import pi_browser_bridge.protocol_runtime as runtime_mod
from fakes import FakeBrowser, FakePlaywrightFactory, FakePW


# ── Bridge loading ─────────────────────────────────────────────

_BACKEND_CLASSES = {
    "chromium-py": "ChromiumPyBridge",
    "firefox-py": "FirefoxPyBridge",
}


def _load_bridge_class(backend_name: str):
    """Load a bridge class by backend name (chromium-py, firefox-py)."""
    dir_name = backend_name.replace("-", "_")
    bridge_path = (
        Path(__file__).resolve().parents[3] / "backends" / backend_name / "bridge.py"
    )
    assert bridge_path.exists(), f"bridge.py not found at {bridge_path}"
    spec = importlib.util.spec_from_file_location(f"{dir_name}_bridge", bridge_path)
    assert spec is not None, f"Could not create spec for {bridge_path}"
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # type: ignore[union-attr]
    return getattr(module, _BACKEND_CLASSES[backend_name])


@pytest.fixture(params=["chromium-py", "firefox-py"])
def bridge_factory(request):
    """Parametrized fixture yielding (backend_name, bridge_instance)."""
    backend_name = request.param
    cls = _load_bridge_class(backend_name)
    return backend_name, cls()


def run_async(coro):
    """Run a coroutine from a sync test without a pytest-asyncio dependency."""
    return asyncio.run(coro)


def init_bridge(bridge) -> None:
    """Complete the protocol-v2 handshake on a bridge instance."""
    result = run_async(
        bridge.handle_command(
            "browser.init",
            {"config": {}, "protocolVersion": 2},
            0,
        )
    )
    assert result["result"] == {"ok": True, "protocolVersion": 2}


def wait_for_stdin_reader(timeout_s: float = 1.0) -> None:
    """Join any run() stdin reader thread before monkeypatch restores sys.stdin."""
    for thread in threading.enumerate():
        if thread.name == "pi-bridge-stdin-reader":
            thread.join(timeout_s)


# ── Shared constants ──────────────────────────────────────────

# Derived from the bridge's dispatch table so the session-less call loop
# always covers every routed method except ``browser.init`` (which needs
# real launch config).  Methods that return a result without a session
# are classified in the test's ``no_session_ok`` set.
METHOD_NAMES = sorted(
    set(_load_bridge_class("chromium-py")._DISPATCH) - {"browser.init"}
)


# ── Mock objects ──────────────────────────────────────────────


class _MockConsolePage:
    """Mock Playwright page that records ``page.on("console")`` handlers.

    Lets us invoke captured handlers directly without a real browser.
    """

    def __init__(self) -> None:
        self._handlers: dict[str, list] = {}

    def on(self, event: str, handler) -> None:
        self._handlers.setdefault(event, []).append(handler)

    def fire_console(self, text: str) -> None:
        """Simulate a console event by calling all 'console' handlers."""
        for handler in self._handlers.get("console", []):
            handler(_FakeConsoleMessage(text))

    def fire_dialog(self, dialog: Any) -> None:
        """Simulate a dialog event by running all 'dialog' handlers."""
        for handler in self._handlers.get("dialog", []):
            run_async(handler(dialog))

    def fire_crash(self) -> None:
        """Simulate a page crash by calling all 'crash' handlers."""
        for handler in self._handlers.get("crash", []):
            handler()


class _FakeConsoleMessage:
    """Duck-typed substitute for Playwright's ConsoleMessage."""

    def __init__(self, text: str) -> None:
        self._text = text

    @property
    def type(self) -> str:
        return "log"

    @property
    def text(self) -> str:
        return self._text


# ── Protocol-v2 fake bridge ────────────────────────────────────


class FakeBridge(mod.PlaywrightBridge):
    _plugin_name = "fake-py"
    _install_hint = "install hint"

    def __init__(self) -> None:
        super().__init__()
        self.launch_count = 0
        self.browsers: list[FakeBrowser] = []
        self.pw_clients: list[FakePW] = []
        self.launch_started = asyncio.Event()
        self.launch_gate: asyncio.Event | None = None
        self.goto_started = asyncio.Event()
        self.goto_gate: asyncio.Event | None = None
        self.new_page_started = asyncio.Event()
        self.new_page_gate: asyncio.Event | None = None
        self.context_close_started = asyncio.Event()
        self.context_close_gate: asyncio.Event | None = None
        self.close_browser_started = asyncio.Event()
        self.close_browser_gate: asyncio.Event | None = None

    async def _launch_browser(self) -> FakeBrowser:
        self.launch_count += 1
        self.launch_started.set()
        gate = self.launch_gate
        if gate is not None:
            await gate.wait()
        browser = FakeBrowser(self)
        self.browsers.append(browser)
        return browser


def capture_responses(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    responses: list[dict[str, Any]] = []

    def capture(response):
        responses.append(response)

    monkeypatch.setattr(runtime_mod, "write_response", capture)
    return responses


async def make_bridge(monkeypatch: pytest.MonkeyPatch) -> FakeBridge:
    bridge = FakeBridge()
    monkeypatch.setattr(mod, "async_playwright", FakePlaywrightFactory(bridge))
    monkeypatch.setattr(mod, "_installed_playwright_version", lambda: (1, 64, 1))
    result = await bridge.handle_command(
        "browser.init",
        {"config": {}, "protocolVersion": 2},
        0,
    )
    assert result["result"] == {"ok": True, "protocolVersion": 2}
    return bridge


def spawn_request(
    bridge: FakeBridge, method: str, params: dict[str, Any], rid: Any
) -> runtime_mod._Request:
    req = runtime_mod._Request(rid, method, params)
    bridge._requests[rid] = req
    req.task = asyncio.create_task(bridge._run_request(req))
    return req


def task_of(req: runtime_mod._Request) -> asyncio.Task[Any]:
    task = req.task
    assert task is not None
    return task


async def dispatch(
    bridge: FakeBridge, method: str, params: dict[str, Any], rid: Any
) -> runtime_mod._Request:
    req = spawn_request(bridge, method, params, rid)
    await asyncio.sleep(0)
    return req


async def run_ok(
    bridge: FakeBridge, method: str, params: dict[str, Any], rid: Any
) -> runtime_mod._Request:
    req = spawn_request(bridge, method, params, rid)
    await task_of(req)
    return req


async def drain_teardown(bridge: FakeBridge) -> None:
    for _ in range(5):
        await asyncio.sleep(0)
        task = bridge._lifecycle.teardown_task
        if task is None or task.done():
            return
        await task
