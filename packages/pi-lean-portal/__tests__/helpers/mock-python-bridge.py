#!/usr/bin/env python3
"""Protocol-v2 adapter test bridge built on the real PlaywrightBridge.

The real bridge owns the JSON-RPC transport, handshake, dispatch, task
gates, cancellation, cleanup, and disconnect bookkeeping. This subclass
supplies shared fake Playwright objects plus deterministic canned
operation results for adapter tests.

Navigations to ``https://hold.example/`` wait on a deterministic gate
released by ``mock.release`` or cancelled by ``browser.cancel``.

Control methods (test helpers):
  mock.release       -> release a held navigate for params.taskId
  mock.disconnect    -> emit a browser.event disconnected notification
  mock.emitRaw       -> write params.line verbatim to stdout
"""

# pyright: reportMissingImports=false

import asyncio
import sys
from pathlib import Path
from typing import Any

_TEST_FAKES_PATH = (
    Path(__file__).resolve().parents[2] / "backends" / "python-base" / "tests"
)
sys.path.insert(0, str(_TEST_FAKES_PATH))

import pi_browser_bridge.playwright_base as pb_mod  # noqa: E402
import pi_browser_bridge.transport as transport_mod  # noqa: E402
from fakes import FakeBrowser, FakePlaywrightFactory  # noqa: E402  # type: ignore
from pi_browser_bridge.playwright_base import PlaywrightBridge  # noqa: E402
from pi_browser_bridge.protocol_runtime import (  # noqa: E402
    SessionNotFoundError,
)
from pi_browser_bridge.transport import make_success_response  # noqa: E402

ELEMENTS = {
    "e1": {
        "role": "link",
        "name": "Example Domain",
        "props": [],
        "depth": 0,
        "raw": '- link "Example Domain"',
        "occurrenceIndex": 0,
    },
    "e2": {
        "role": "button",
        "name": "Submit",
        "props": [],
        "depth": 0,
        "raw": '- button "Submit"',
        "occurrenceIndex": 0,
    },
}

COOKIES = [
    {
        "name": "consent",
        "value": "accepted",
        "domain": ".example.com",
        "path": "/",
        "expires": 9999999999,
        "httpOnly": False,
        "secure": False,
        "sameSite": "Lax",
    }
]


class MockBridge(PlaywrightBridge):
    _plugin_name = "mock-py"
    _NO_TASK_GATE_METHODS = PlaywrightBridge._NO_TASK_GATE_METHODS | frozenset(
        {
            "browser.error",
            "browser.missingSession",
            "mock.getState",
            "mock.setCancelMode",
            "mock.release",
            "mock.disconnect",
            "mock.emitRaw",
        }
    )
    page_title = "Mock Page"
    page_snapshot = '- link "Example Domain"\n- button "Submit"'

    def __init__(self) -> None:
        super().__init__()
        self.holds: dict[str, asyncio.Event] = {}
        self.cancel_mode = "normal"
        self.cancel_requests: list[int] = []

    async def _launch_browser(self) -> FakeBrowser:
        return FakeBrowser(self)

    async def goto_hook(self, url: str, _page: Any) -> None:
        if url.startswith("https://hold.example"):
            request = self.current_request()
            task_id = request.task_id if request is not None else ""
            event = asyncio.Event()
            self.holds[task_id or ""] = event
            try:
                await event.wait()
            finally:
                if self.holds.get(task_id or "") is event:
                    self.holds.pop(task_id or "", None)
        elif url.startswith("https://fail-live.example"):
            raise RuntimeError("Navigation failed")

    def _mock_navigate_result(self, url: str, session_live: bool) -> dict[str, Any]:
        result: dict[str, Any] = {
            "success": True,
            "url": url,
            "title": "Mock Page",
            "snapshot": "- @e1 [link] Example Domain\n- @e2 [button] Submit",
            "elementCount": 2,
            "botDetected": False,
            "elements": ELEMENTS,
            "sessionLive": session_live,
        }
        if self._lifecycle.browser_id is not None:
            result["browserId"] = self._lifecycle.browser_id
        return result

    def _interaction_result(
        self,
        snapshot: str,
        *,
        elements: dict[str, Any] | None = None,
        **extra: Any,
    ) -> dict[str, Any]:
        return {
            "success": True,
            "snapshot": snapshot,
            "elementCount": 1,
            "elements": elements if elements is not None else {"e1": ELEMENTS["e1"]},
            **extra,
        }

    async def do_navigate(
        self,
        task_id: str,
        url: str,
        timeout_ms: int = 30_000,
        storageState: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if url.startswith("https://fail-gone.example"):
            if task_id in self.sessions:
                await self.close_browser_session(task_id)
            result: dict[str, Any] = {
                "success": False,
                "url": url,
                "title": "",
                "snapshot": "",
                "elementCount": 0,
                "error": "No active session for task.",
                "sessionLive": False,
            }
            if self._lifecycle.browser_id is not None:
                result["browserId"] = self._lifecycle.browser_id
            return result
        if url.startswith("https://nosession.example"):
            if task_id in self.sessions:
                await self.close_browser_session(task_id)
            return self._mock_navigate_result(url, False)
        return await super().do_navigate(
            task_id, url, timeout_ms, storageState=storageState
        )

    async def do_snapshot(self, task_id: str) -> dict[str, Any]:
        if self.get_session(task_id) is None:
            return {
                "success": False,
                "snapshot": "",
                "elementCount": 0,
                "error": "No active session for task.",
                "errorKind": "context-gone",
            }
        return {
            "success": True,
            "snapshot": "- @e1 [link] Example",
            "elementCount": 1,
            "url": "https://example.com",
            "title": "Mock Page",
            "elements": {"e1": ELEMENTS["e1"]},
        }

    async def do_click(self, task_id: str, ref: str) -> dict[str, Any]:
        return self._interaction_result(
            "- @e1 [link] Clicked",
            elements={"e2": ELEMENTS["e2"]},
            newUrl="https://example.com/clicked",
            newTitle="Clicked",
        )

    async def do_type(self, task_id: str, ref: str, text: str) -> dict[str, Any]:
        return self._interaction_result("- @e1 [textbox] mock value")

    async def do_scroll(self, task_id: str, direction: str) -> dict[str, Any]:
        return self._interaction_result("- @e1 [link] Scrolled")

    async def do_go_back(self, task_id: str) -> dict[str, Any]:
        return self._interaction_result(
            "- @e1 [link] Previous",
            newUrl="https://example.com/prev",
            newTitle="Previous",
        )

    async def do_press(self, task_id: str, key: str) -> dict[str, Any]:
        return self._interaction_result("- @e1 [button] Pressed")

    async def do_screenshot(
        self, task_id: str, full_page: bool = False
    ) -> dict[str, Any]:
        return {"success": True, "dataUri": "data:image/jpeg;base64,mock"}

    async def do_get_console_messages(self, task_id: str) -> dict[str, Any]:
        return {
            "success": True,
            "messages": [{"type": "log", "text": "hello from mock"}],
        }

    async def do_clear_console(self, task_id: str) -> dict[str, Any]:
        return {"success": True}

    async def do_evaluate(
        self, task_id: str, expression: str, *, read_only: bool = False
    ) -> dict[str, Any]:
        return {"success": True, "result": 42}

    async def do_get_cookies(
        self, task_id: str, urls: list[str] | None = None
    ) -> dict[str, Any]:
        return {"success": True, "cookies": COOKIES}

    async def do_add_cookies(
        self, task_id: str, cookies: list[dict[str, Any]]
    ) -> dict[str, Any]:
        return {"success": True}

    async def do_clear_cookies(
        self,
        task_id: str,
        name: str | None = None,
        domain: str | None = None,
        path: str | None = None,
    ) -> dict[str, Any]:
        return {"success": True}

    async def do_get_storage_state(self, task_id: str) -> dict[str, Any]:
        self.require_session(task_id)
        return {
            "success": True,
            "cookies": COOKIES,
            "origins": [
                {
                    "origin": "https://example.com",
                    "localStorage": [{"name": "pref", "value": "dark_mode"}],
                }
            ],
        }

    async def _h_cancel(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        if "id" in params:
            target_id = params["id"]
            if not isinstance(target_id, int):
                return make_success_response(cmd_id, {"cancelled": False})
            if target_id != cmd_id:
                self.cancel_requests.append(target_id)
                if self.cancel_mode == "ignore":
                    await asyncio.Event().wait()
        return await super()._h_cancel(params, cmd_id)

    async def _h_browser_error(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        raise RuntimeError("Something went wrong")

    async def _h_browser_missing_session(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        raise SessionNotFoundError("No active session for task 'test'")

    async def _h_mock_get_state(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        browser = self._lifecycle.browser
        return make_success_response(
            cmd_id,
            {
                "browserId": self._lifecycle.browser_id or "",
                "held": sorted(self.holds),
                "sessions": sorted(self.sessions),
                "contexts": len(browser.contexts) if browser else 0,
                "closedContexts": (
                    sum(1 for c in browser.contexts if c.closed) if browser else 0
                ),
                "cancelMode": self.cancel_mode,
                "cancelRequests": list(self.cancel_requests),
            },
        )

    async def _h_mock_set_cancel_mode(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        mode = str(params.get("mode", "normal"))
        self.cancel_mode = mode
        return make_success_response(cmd_id, {"mode": mode})

    async def _h_mock_release(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        task_id = str(params.get("taskId", ""))
        event = self.holds.get(task_id)
        if event is None:
            return make_success_response(cmd_id, {"released": False})
        event.set()
        return make_success_response(cmd_id, {"released": True})

    async def _h_mock_disconnect(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        target_id = str(params.get("browserId") or self._lifecycle.browser_id or "")
        browser = self._lifecycle.browser
        if browser is not None:
            self._handle_browser_disconnected(browser, target_id)
        return make_success_response(cmd_id, {"ok": True, "browserId": target_id})

    async def _h_mock_emit_raw(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        line = str(params.get("line", ""))
        transport_mod._real_stdout.write(line if line.endswith("\n") else line + "\n")
        transport_mod._real_stdout.flush()
        return make_success_response(cmd_id, {"ok": True})


MockBridge._DISPATCH = {
    **PlaywrightBridge._DISPATCH,
    "browser.cancel": MockBridge._h_cancel,
    "browser.error": MockBridge._h_browser_error,
    "browser.missingSession": MockBridge._h_browser_missing_session,
    "mock.getState": MockBridge._h_mock_get_state,
    "mock.setCancelMode": MockBridge._h_mock_set_cancel_mode,
    "mock.release": MockBridge._h_mock_release,
    "mock.disconnect": MockBridge._h_mock_disconnect,
    "mock.emitRaw": MockBridge._h_mock_emit_raw,
}


def main() -> None:
    bridge = MockBridge()
    pb_mod.async_playwright = FakePlaywrightFactory(bridge)
    pb_mod.HAS_PLAYWRIGHT = True
    pb_mod._installed_playwright_version = lambda: pb_mod.MIN_PLAYWRIGHT_VERSION
    asyncio.run(bridge.run())


if __name__ == "__main__":
    main()
