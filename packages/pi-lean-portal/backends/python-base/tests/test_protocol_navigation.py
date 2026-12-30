"""Protocol-v2 navigation and snapshot behavior."""

import asyncio
from typing import Any

import pytest

import pi_browser_bridge.playwright_base as mod
import pi_browser_bridge.transport as transport_mod
from conftest import (
    capture_responses,
    drain_teardown,
    make_bridge,
    run_ok,
    run_async,
)


class TestNavigateAndSnapshot:
    @pytest.mark.parametrize("bad_timeout", ["5000", True, None, 1.5])
    def test_navigate_rejects_non_int_timeout_ms(
        self, monkeypatch: pytest.MonkeyPatch, bad_timeout: Any
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {
                    "taskId": "t",
                    "url": "https://example.test/",
                    "timeoutMs": bad_timeout,
                },
                1,
            )
            error = next(r for r in responses if r.get("id") == 1)["error"]
            assert error["code"] == transport_mod.INVALID_PARAMS
            assert "timeoutMs" in error["message"]
            assert bridge.launch_count == 0

        run_async(scenario())

    def test_navigate_rejects_non_object_storage_state(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {
                    "taskId": "t",
                    "url": "https://example.test/",
                    "storageState": ["not", "an", "object"],
                },
                1,
            )
            error = next(r for r in responses if r.get("id") == 1)["error"]
            assert error["code"] == transport_mod.INVALID_PARAMS
            assert "storageState" in error["message"]
            assert bridge.launch_count == 0

        run_async(scenario())

    def test_navigate_reports_browser_id_and_session_live(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            nav_req = await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://example.test/"},
                1,
            )
            assert bridge._requests.get(1) is None
            assert nav_req.cleanups == []
            assert "t" in bridge.sessions
            browser_id = bridge._lifecycle.browser_id
            assert browser_id is not None
            assert bridge.sessions["t"]["browserId"] == browser_id
            nav = next(r for r in responses if r.get("id") == 1)["result"]
            assert nav["browserId"] == browser_id
            assert nav["sessionLive"] is True

        run_async(scenario())

    def test_snapshot_reports_url_title_and_classifies_failures(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://example.test/"},
                1,
            )
            await run_ok(bridge, "browser.snapshot", {"taskId": "t"}, 2)
            snap = next(r["result"] for r in responses if r.get("id") == 2)
            assert snap["success"] is True
            assert snap["url"] == "https://example.test/"
            assert snap["title"] == "Example title"

            page = bridge.sessions["t"]["page"]
            page.closed = True
            await run_ok(bridge, "browser.snapshot", {"taskId": "t"}, 3)
            closed = next(r["result"] for r in responses if r.get("id") == 3)
            assert closed["success"] is False
            assert closed["errorKind"] == "page-closed"

            bridge.sessions["t"]["context"] = None
            await run_ok(bridge, "browser.snapshot", {"taskId": "t"}, 4)
            gone = next(r["result"] for r in responses if r.get("id") == 4)
            assert gone["success"] is False
            assert gone["errorKind"] == "context-gone"

            await drain_teardown(bridge)

        run_async(scenario())

    def test_navigate_recreates_closed_page_in_reused_context(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://first.test/"},
                1,
            )
            session = bridge.sessions["t"]
            old_page = session["page"]
            context = session["context"]
            old_page.closed = True

            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://second.test/"},
                2,
            )

            nav = next(r["result"] for r in responses if r.get("id") == 2)
            assert nav["success"] is True
            assert bridge.sessions["t"] is session
            assert session["context"] is context
            assert session["page"] is not old_page
            assert not session["page"].closed
            assert session["page"].goto_calls[-1][0] == "https://second.test/"
            await drain_teardown(bridge)

        run_async(scenario())

    def test_navigate_closes_old_context_when_page_recreation_fails(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://first.test/"},
                1,
            )
            session = bridge.sessions["t"]
            old_page = session["page"]
            old_context = session["context"]
            old_page.closed = True

            async def fail_new_page() -> Any:
                raise RuntimeError("new_page failed")

            old_context.new_page = fail_new_page  # type: ignore[method-assign]

            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://second.test/"},
                2,
            )

            nav = next(r["result"] for r in responses if r.get("id") == 2)
            assert nav["success"] is True
            assert old_context.closed is True
            assert old_context.close_count == 1
            assert bridge.sessions["t"] is not session
            await drain_teardown(bridge)

        run_async(scenario())

    def test_navigate_recreates_session_when_context_is_gone(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://first.test/"},
                1,
            )
            session = bridge.sessions["t"]
            session["context"] = None

            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://second.test/"},
                2,
            )

            nav = next(r["result"] for r in responses if r.get("id") == 2)
            assert nav["success"] is True
            assert bridge.sessions["t"] is not session
            assert bridge.sessions["t"]["context"] is not None
            await drain_teardown(bridge)

        run_async(scenario())

    def test_navigate_timeout_is_not_retried(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)

            async def hook(_url: str, _page: Any) -> None:
                raise mod.PlaywrightTimeout("Timeout 5000ms exceeded")

            bridge.goto_hook = hook  # type: ignore[attr-defined]
            await run_ok(
                bridge,
                "browser.navigate",
                {
                    "taskId": "t",
                    "url": "https://slow.test/",
                    "timeoutMs": 5000,
                },
                1,
            )

            nav = next(r for r in responses if r.get("id") == 1)["result"]
            assert nav["success"] is False
            assert "Timeout" in nav["error"]
            page = bridge.sessions["t"]["page"]
            assert len(page.goto_calls) == 1
            assert page.goto_calls[0][2] <= 5000
            await drain_teardown(bridge)

        run_async(scenario())

    def test_navigate_retry_uses_remaining_budget(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            real_sleep = asyncio.sleep

            async def fast_sleep(seconds: float) -> None:
                if seconds == 0:
                    await real_sleep(0)

            monkeypatch.setattr(mod.asyncio, "sleep", fast_sleep)
            attempts: list[int] = []

            async def hook(_url: str, page: Any) -> None:
                attempts.append(page.goto_calls[-1][2])
                if len(attempts) == 1:
                    raise Exception("net::ERR_CONNECTION_RESET")

            bridge.goto_hook = hook  # type: ignore[attr-defined]
            await run_ok(
                bridge,
                "browser.navigate",
                {
                    "taskId": "t",
                    "url": "https://flaky.test/",
                    "timeoutMs": 5000,
                },
                2,
            )

            nav = next(r for r in responses if r.get("id") == 2)["result"]
            assert nav["success"] is True
            assert len(attempts) == 2
            assert attempts[0] <= 5000
            assert attempts[1] <= attempts[0]
            await drain_teardown(bridge)

        run_async(scenario())
