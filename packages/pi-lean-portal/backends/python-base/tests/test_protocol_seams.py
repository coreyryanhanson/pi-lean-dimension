"""White-box seam tests for protocol internals.

Request-state transitions, cleanup-gate bookkeeping, and UA capture
reach into private state to pin leak-free concurrency behavior.
Behavioral protocol suites live beside this file.
"""

import asyncio
import gc
import types
from typing import Any

import pytest

import pi_browser_bridge.protocol_runtime as runtime_mod
from conftest import (
    capture_responses,
    drain_teardown,
    FakeBridge,
    make_bridge,
    run_ok,
    spawn_request,
    task_of,
    run_async,
)
from fakes import (
    FakePage,
)


class TestRequestState:
    def test_transition_methods_guard_settle_and_cancel(self) -> None:
        req = runtime_mod._Request(1, "browser.snapshot", {"taskId": "t"})
        assert req.state is runtime_mod._RequestState.PENDING
        req.mark_running()
        assert req.state is runtime_mod._RequestState.RUNNING
        assert req.cancel() is False

        async def scenario() -> None:
            task = asyncio.create_task(asyncio.sleep(10))
            req.task = task
            assert req.cancel() is True
            assert req.state is runtime_mod._RequestState.CANCELLING
            assert req.cancel() is True
            await asyncio.gather(task, return_exceptions=True)
            assert req.mark_settled() is True
            assert req.settled
            assert req.mark_settled() is False
            assert req.cancel() is False

        run_async(scenario())

    def test_mark_running_does_not_override_cancellation(self) -> None:
        req = runtime_mod._Request(1, "browser.snapshot", {"taskId": "t"})
        assert req.cancel(require_live_task=False) is True
        req.mark_running()
        assert req.state is runtime_mod._RequestState.CANCELLING


class TestGateLifecycle:
    def test_empty_gate_is_pruned_after_last_request_settles(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "pruned", "url": "https://first.test/"},
                1,
            )
            assert "pruned" not in bridge._task_gates
            await drain_teardown(bridge)

        run_async(scenario())

    def test_same_task_requests_run_fifo(self, monkeypatch: pytest.MonkeyPatch) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            bridge.goto_gate = asyncio.Event()
            bridge.goto_started.clear()
            first = spawn_request(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://first.test/"},
                1,
            )
            await asyncio.wait_for(bridge.goto_started.wait(), timeout=1)
            second = spawn_request(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://second.test/"},
                2,
            )
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            page = bridge.sessions["t"]["page"]
            assert len(page.goto_calls) == 1
            assert not task_of(second).done()

            bridge.goto_gate.set()
            await asyncio.wait_for(
                asyncio.gather(task_of(first), task_of(second)), timeout=1
            )
            assert [c[0] for c in page.goto_calls] == [
                "https://first.test/",
                "https://second.test/",
            ]
            assert [r["id"] for r in responses] == [1, 2]
            await drain_teardown(bridge)

        run_async(scenario())

    def test_concurrent_cleanups_share_one_close_and_prune_gate(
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
            context = bridge.sessions["t"]["context"]
            bridge.context_close_gate = asyncio.Event()
            bridge.context_close_started.clear()
            first = spawn_request(bridge, "browser.cleanup", {"taskId": "t"}, 2)
            second = spawn_request(bridge, "browser.cleanup", {"taskId": "t"}, 3)
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            await asyncio.wait_for(bridge.context_close_started.wait(), timeout=1)
            assert not task_of(first).done()
            assert not task_of(second).done()

            bridge.context_close_gate.set()
            await asyncio.wait_for(
                asyncio.gather(task_of(first), task_of(second)), timeout=1
            )
            for rid in (2, 3):
                resp = next(r for r in responses if r.get("id") == rid)
                assert resp["result"] == {"success": True}
            assert context.close_count == 1
            assert "t" not in bridge.sessions
            assert "t" not in bridge._task_gates
            await drain_teardown(bridge)

        run_async(scenario())

    def test_failed_cleanup_propagates_without_unretrieved_exception(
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

            async def fail_cleanup(_task_id: str) -> dict[str, Any]:
                raise RuntimeError("cleanup failed")

            monkeypatch.setattr(bridge, "do_cleanup", fail_cleanup)
            loop = asyncio.get_running_loop()
            loop_errors: list[dict[str, Any]] = []
            previous_handler = loop.get_exception_handler()
            loop.set_exception_handler(
                lambda _loop, context: loop_errors.append(context)
            )
            try:
                await run_ok(bridge, "browser.cleanup", {"taskId": "t"}, 2)
                await asyncio.sleep(0)
                gc.collect()
                await asyncio.sleep(0)
            finally:
                loop.set_exception_handler(previous_handler)

            resp = next(r for r in responses if r.get("id") == 2)
            assert resp["error"]["message"] == "cleanup failed"
            assert "t" not in bridge._task_gates
            assert loop_errors == []
            await drain_teardown(bridge)

        run_async(scenario())

    def test_concurrent_failed_cleanups_share_one_error(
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
            started = asyncio.Event()
            release = asyncio.Event()
            calls = 0

            async def fail_cleanup(_task_id: str) -> dict[str, Any]:
                nonlocal calls
                calls += 1
                started.set()
                await release.wait()
                raise RuntimeError("shared cleanup failure")

            monkeypatch.setattr(bridge, "do_cleanup", fail_cleanup)
            first = spawn_request(bridge, "browser.cleanup", {"taskId": "t"}, 2)
            await asyncio.sleep(0)
            await asyncio.wait_for(started.wait(), timeout=1)
            second = spawn_request(bridge, "browser.cleanup", {"taskId": "t"}, 3)
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            assert not task_of(first).done()
            assert not task_of(second).done()

            release.set()
            await asyncio.wait_for(
                asyncio.gather(task_of(first), task_of(second)), timeout=1
            )
            for rid in (2, 3):
                resp = next(r for r in responses if r.get("id") == rid)
                assert resp["error"]["message"] == "shared cleanup failure"
            assert calls == 1
            assert "t" not in bridge._task_gates
            await drain_teardown(bridge)

        run_async(scenario())

    def test_cancelled_cleanup_wakes_waiters_with_error(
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
            started = asyncio.Event()
            release = asyncio.Event()

            async def slow_cleanup(_task_id: str) -> dict[str, Any]:
                started.set()
                await release.wait()
                return {"success": True}

            monkeypatch.setattr(bridge, "do_cleanup", slow_cleanup)
            owner = spawn_request(bridge, "browser.cleanup", {"taskId": "t"}, 2)
            await asyncio.sleep(0)
            await asyncio.wait_for(started.wait(), timeout=1)
            waiter = spawn_request(bridge, "browser.cleanup", {"taskId": "t"}, 3)
            await asyncio.sleep(0)
            await asyncio.sleep(0)

            task_of(owner).cancel()
            await asyncio.wait_for(task_of(owner), timeout=1)
            await asyncio.wait_for(task_of(waiter), timeout=1)
            resp = next(r for r in responses if r.get("id") == 3)
            assert resp["error"]["message"] == "Cleanup was cancelled"
            assert "t" not in bridge._task_gates
            await drain_teardown(bridge)

        run_async(scenario())


class TestUserAgentCapture:
    def test_capture_ua_caches_probe_and_closes_page(self) -> None:
        bridge = FakeBridge()
        bridge._user_agent = "Fallback UA"
        page = FakePage()
        page.eval_results = {"navigator.userAgent": "Mozilla/5.0 Probe"}
        calls = 0

        async def new_page() -> FakePage:
            nonlocal calls
            calls += 1
            return page

        browser = types.SimpleNamespace(new_page=new_page)
        run_async(bridge._capture_ua(browser))
        assert bridge._lifecycle.cached_ua == "Mozilla/5.0 Probe"
        assert bridge.effective_user_agent == "Mozilla/5.0 Probe"
        assert page.closed is True

        run_async(bridge._capture_ua(browser))
        assert calls == 1

    def test_capture_ua_falls_back_and_closes_page_on_failure(self) -> None:
        bridge = FakeBridge()
        bridge._user_agent = "Fallback UA"
        page = FakePage()
        page._eval_raise_always = True
        page._eval_raise_error = "evaluate failed"

        async def new_page() -> FakePage:
            return page

        browser = types.SimpleNamespace(new_page=new_page)
        run_async(bridge._capture_ua(browser))
        assert bridge._lifecycle.cached_ua == ""
        assert bridge.effective_user_agent == "Fallback UA"
        assert page.closed is True
