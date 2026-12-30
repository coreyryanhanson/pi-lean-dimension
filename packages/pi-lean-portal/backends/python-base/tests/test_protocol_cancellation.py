"""Protocol-v2 cancellation and cleanup ordering behavior."""

import asyncio
from typing import Any

import pytest

import pi_browser_bridge.transport as transport_mod
from conftest import (
    capture_responses,
    dispatch,
    drain_teardown,
    make_bridge,
    run_ok,
    spawn_request,
    task_of,
    run_async,
)


class TestCancellation:
    def test_cancel_during_fresh_session_creation_closes_orphan_and_repeated_cancel_returns_immediately(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            bridge.new_page_gate = asyncio.Event()
            bridge.new_page_started.clear()
            nav = await dispatch(
                bridge,
                "browser.navigate",
                {"taskId": "fresh", "url": "https://example.test/"},
                10,
            )
            await asyncio.wait_for(bridge.new_page_started.wait(), timeout=1)

            cancel_one = spawn_request(bridge, "browser.cancel", {"id": 10}, 11)
            cancel_two = spawn_request(bridge, "browser.cancel", {"id": 10}, 12)
            await asyncio.wait_for(
                asyncio.gather(task_of(cancel_one), task_of(cancel_two)),
                timeout=1,
            )
            # Cancellation interrupts page creation promptly without waiting
            # for the gated Playwright call to finish.
            await asyncio.wait_for(task_of(nav), timeout=1)
            assert not bridge.new_page_gate.is_set()

            assert "fresh" not in bridge.sessions
            assert "fresh" not in bridge.element_caches
            cancelled = [r for r in responses if r.get("id") == 10]
            assert len(cancelled) == 1
            payload = cancelled[0]["result"]
            assert payload["success"] is False
            assert payload["errorKind"] == "cancelled"
            assert payload["sessionLive"] is False
            one = next(r["result"] for r in responses if r.get("id") == 11)
            two = next(r["result"] for r in responses if r.get("id") == 12)
            assert one == two == {"cancelled": True}
            # The context created for the cancelled request was closed.
            browser = bridge.browsers[0]
            assert browser.contexts[0].closed is True
            assert bridge.sessions == {}

            await drain_teardown(bridge)

        run_async(scenario())

    def test_cancel_during_fresh_navigation_closes_created_session(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            bridge.goto_gate = asyncio.Event()
            bridge.goto_started.clear()
            nav = await dispatch(
                bridge,
                "browser.navigate",
                {"taskId": "fresh", "url": "https://example.test/"},
                10,
            )
            await asyncio.wait_for(bridge.goto_started.wait(), timeout=1)
            assert "fresh" in bridge.sessions
            context = bridge.sessions["fresh"]["context"]

            cancel = await dispatch(bridge, "browser.cancel", {"id": 10}, 11)
            await asyncio.wait_for(
                asyncio.gather(task_of(cancel), task_of(nav)), timeout=1
            )

            assert not bridge.goto_gate.is_set()
            assert "fresh" not in bridge.sessions
            assert "fresh" not in bridge.element_caches
            assert context.closed is True
            cancelled = next(r for r in responses if r.get("id") == 10)["result"]
            assert cancelled["success"] is False
            assert cancelled["errorKind"] == "cancelled"
            assert cancelled["sessionLive"] is False
            await drain_teardown(bridge)

        run_async(scenario())

    def test_cancel_during_reused_navigation_preserves_session(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "reused", "url": "https://first.test/"},
                1,
            )
            session = bridge.sessions["reused"]
            context = session["context"]

            bridge.goto_gate = asyncio.Event()
            bridge.goto_started.clear()
            nav = await dispatch(
                bridge,
                "browser.navigate",
                {"taskId": "reused", "url": "https://second.test/"},
                2,
            )
            await asyncio.wait_for(bridge.goto_started.wait(), timeout=1)

            cancel = await dispatch(bridge, "browser.cancel", {"id": 2}, 3)
            await asyncio.wait_for(
                asyncio.gather(task_of(cancel), task_of(nav)), timeout=1
            )

            assert bridge.sessions["reused"] is session
            assert context.closed is False
            cancelled = next(r for r in responses if r.get("id") == 2)["result"]
            assert cancelled["success"] is False
            assert cancelled["errorKind"] == "cancelled"
            assert cancelled["sessionLive"] is True
            await drain_teardown(bridge)

        run_async(scenario())

    def test_cancel_rejects_invalid_target_ids(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            cases = ((1, True), (2, None), (3, []), (4, {}))
            for rid, target in cases:
                await run_ok(bridge, "browser.cancel", {"id": target}, rid)
            for rid, _target in cases:
                resp = next(r for r in responses if r.get("id") == rid)
                assert resp["error"]["code"] == transport_mod.INVALID_PARAMS
                assert '"id"' in resp["error"]["message"]
            await drain_teardown(bridge)

        run_async(scenario())

    def test_cancel_non_navigate_returns_cancelled_error_with_liveness(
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
            started = asyncio.Event()
            release = asyncio.Event()

            async def slow_snapshot(_task_id: str) -> dict[str, Any]:
                started.set()
                await release.wait()
                return {"success": True, "snapshot": "late", "elementCount": 0}

            monkeypatch.setattr(bridge, "do_snapshot", slow_snapshot)
            snapshot = await dispatch(bridge, "browser.snapshot", {"taskId": "t"}, 2)
            await asyncio.wait_for(started.wait(), timeout=1)

            cancel = await dispatch(bridge, "browser.cancel", {"id": 2}, 3)
            await asyncio.wait_for(
                asyncio.gather(task_of(cancel), task_of(snapshot)), timeout=1
            )

            cancel_resp = next(r for r in responses if r.get("id") == 3)
            assert cancel_resp["result"] == {"cancelled": True}
            cancelled = [r for r in responses if r.get("id") == 2]
            assert len(cancelled) == 1
            error = cancelled[0]["error"]
            assert error["code"] == transport_mod.CANCELLED_ERROR
            assert error["message"] == "Request cancelled"
            assert error["data"]["cancelled"] is True
            assert error["data"]["sessionLive"] is True
            assert "browserId" in error["data"]
            assert "t" in bridge.sessions
            assert bridge._requests == {}
            await drain_teardown(bridge)

        run_async(scenario())


# ═══════════════════════════════════════════════════════════════════════
#  Cleanup ordering
# ═══════════════════════════════════════════════════════════════════════


class TestCleanupCancellation:
    def test_cleanup_cancels_queued_and_running_and_gates_arrivals(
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

            bridge.goto_gate = asyncio.Event()
            bridge.goto_started.clear()
            running = await dispatch(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://running.test/"},
                20,
            )
            await asyncio.wait_for(bridge.goto_started.wait(), timeout=1)
            queued = await dispatch(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://queued.test/"},
                21,
            )
            assert not task_of(queued).done()

            bridge.context_close_gate = asyncio.Event()
            bridge.context_close_started.clear()
            cleanup = spawn_request(bridge, "browser.cleanup", {"taskId": "t"}, 22)
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            await asyncio.wait_for(bridge.context_close_started.wait(), timeout=1)

            # An arrival during cleanup must wait for close to complete.
            arrival = await dispatch(bridge, "browser.snapshot", {"taskId": "t"}, 23)
            assert not task_of(arrival).done()
            assert not task_of(cleanup).done()

            bridge.context_close_gate.set()
            await asyncio.wait_for(
                asyncio.gather(
                    task_of(running),
                    task_of(queued),
                    task_of(cleanup),
                    task_of(arrival),
                ),
                timeout=1,
            )

            for rid in (20, 21):
                resp = next(r for r in responses if r.get("id") == rid)
                payload = resp["result"]
                assert payload["success"] is False
                assert payload["errorKind"] == "cancelled"
                assert payload["sessionLive"] is True
            cleanup_resp = next(r for r in responses if r.get("id") == 22)
            assert cleanup_resp["result"] == {"success": True}
            arrival_resp = next(r for r in responses if r.get("id") == 23)
            assert arrival_resp["result"]["errorKind"] == "context-gone"
            assert responses.index(cleanup_resp) < responses.index(arrival_resp)
            assert "t" not in bridge.sessions
            await drain_teardown(bridge)

        run_async(scenario())
