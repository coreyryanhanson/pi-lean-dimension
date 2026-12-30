"""Protocol-v2 disconnect notifications and startup/teardown lifecycle."""

import asyncio
from typing import Any

import pytest

import pi_browser_bridge.playwright_base as mod
import pi_browser_bridge.protocol_runtime as runtime_mod
from conftest import (
    capture_responses,
    dispatch,
    drain_teardown,
    FakeBridge,
    make_bridge,
    run_ok,
    spawn_request,
    task_of,
    run_async,
)
from fakes import (
    FakeBrowser,
    FakePage,
    FakePlaywrightFactory,
    FakePW,
)
from pi_browser_bridge.browser_lifecycle import BrowserState


class TestDisconnect:
    def test_unexpected_disconnect_emits_once_and_clears_state(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t1", "url": "https://example.test/"},
                1,
            )
            browser = bridge.browsers[0]
            old_browser_id = bridge._lifecycle.browser_id
            old_pw = bridge.pw_clients[0]
            old_handler = bridge._lifecycle.disconnect_handler
            assert old_browser_id is not None
            assert old_handler is not None

            browser.emit_disconnect()
            notifications = [r for r in responses if r.get("method") == "browser.event"]
            assert notifications == [
                {
                    "jsonrpc": "2.0",
                    "method": "browser.event",
                    "params": {
                        "event": "disconnected",
                        "browserId": old_browser_id,
                    },
                }
            ]
            assert bridge.sessions == {}
            assert bridge.element_caches == {}
            assert bridge._lifecycle.browser is None
            assert bridge._lifecycle.pw is None
            assert bridge._lifecycle.browser_id is None
            await drain_teardown(bridge)
            assert old_pw.stopped is True

            # A stale callback from the dead browser is ignored.
            old_handler()
            assert (
                len([r for r in responses if r.get("method") == "browser.event"]) == 1
            )

            # Next explicit navigate starts a fresh browser with a new id.
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t2", "url": "https://example.test/"},
                2,
            )
            new_browser_id = bridge._lifecycle.browser_id
            assert new_browser_id is not None
            assert new_browser_id != old_browser_id
            assert bridge.launch_count == 2
            old_handler()
            assert "t2" in bridge.sessions
            assert (
                len([r for r in responses if r.get("method") == "browser.event"]) == 1
            )
            await drain_teardown(bridge)

        run_async(scenario())

    def test_disconnect_during_session_creation_does_not_publish_session(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            bridge.new_page_gate = asyncio.Event()
            bridge.new_page_started.clear()
            nav = spawn_request(
                bridge,
                "browser.navigate",
                {"taskId": "race", "url": "https://example.test/"},
                1,
            )
            await asyncio.wait_for(bridge.new_page_started.wait(), timeout=1)
            browser = bridge.browsers[0]
            browser.emit_disconnect()
            assert bridge._lifecycle.browser is None
            assert bridge._lifecycle.browser_id is None
            assert bridge._lifecycle.state is BrowserState.STOPPING

            bridge.new_page_gate.set()
            await asyncio.wait_for(task_of(nav), timeout=1)
            error = next(r for r in responses if r.get("id") == 1)["error"]
            assert "disconnected" in error["message"].lower()
            assert "race" not in bridge.sessions
            assert "race" not in bridge.element_caches
            assert browser.contexts[0].closed is True
            await drain_teardown(bridge)

        run_async(scenario())

    def test_stale_session_with_wrong_browser_id_is_recreated(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://example.test/"},
                1,
            )
            old_context = bridge.browsers[0].contexts[0]
            bridge.sessions["t"]["browserId"] = "stale-browser"

            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://example.test/2"},
                2,
            )
            assert bridge.sessions["t"]["browserId"] == bridge._lifecycle.browser_id
            assert old_context.closed is True
            assert len(bridge.browsers[0].contexts) == 2
            await drain_teardown(bridge)

        run_async(scenario())

    def test_intentional_close_emits_no_notification(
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
            cleanup = await dispatch(bridge, "browser.cleanup", {"taskId": "t"}, 2)
            await asyncio.wait_for(task_of(cleanup), timeout=1)
            await drain_teardown(bridge)
            assert bridge.browsers[0].closed is True
            assert not [r for r in responses if r.get("method") == "browser.event"]

        run_async(scenario())


class TestLifecycle:
    def test_startup_is_single_flight_and_waiter_cancel_keeps_launch(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            capture_responses(monkeypatch)
            bridge.launch_gate = asyncio.Event()
            bridge.launch_started.clear()
            # Hold the quiescence gate open while the shared startup runs.
            hold = runtime_mod._Request(999, "ping", {})
            bridge._requests[999] = hold
            first = asyncio.create_task(bridge._ensure_playwright())
            second = asyncio.create_task(bridge._ensure_playwright())
            await asyncio.wait_for(bridge.launch_started.wait(), timeout=1)
            assert bridge.launch_count == 1

            first.cancel()
            with pytest.raises(asyncio.CancelledError):
                await first
            assert bridge._lifecycle.startup_task is not None
            assert not bridge._lifecycle.startup_task.done()
            assert bridge.launch_count == 1

            bridge.launch_gate.set()
            pw, browser = await asyncio.wait_for(second, timeout=1)
            assert pw is bridge.pw_clients[0]
            assert browser is bridge.browsers[0]
            assert bridge.launch_count == 1

            bridge._requests.pop(999, None)
            bridge._maybe_schedule_teardown()
            await drain_teardown(bridge)

        run_async(scenario())

    def test_startup_completion_with_no_sessions_tears_down(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            capture_responses(monkeypatch)
            bridge.launch_gate = asyncio.Event()
            bridge.launch_started.clear()
            waiter = asyncio.create_task(bridge._ensure_playwright())
            await asyncio.wait_for(bridge.launch_started.wait(), timeout=1)
            waiter.cancel()
            with pytest.raises(asyncio.CancelledError):
                await waiter
            startup_task = bridge._lifecycle.startup_task
            assert startup_task is not None
            bridge.launch_gate.set()
            await asyncio.wait_for(startup_task, timeout=1)
            await drain_teardown(bridge)
            assert bridge._lifecycle.browser is None
            assert bridge._lifecycle.pw is None
            assert bridge.browsers[0].closed is True
            assert bridge.pw_clients[0].stopped is True

        run_async(scenario())

    def test_disconnect_during_user_agent_capture_rolls_back_startup(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            capture_responses(monkeypatch)
            original_launch = bridge._launch_browser
            bridge._capture_user_agent = True

            async def launch() -> FakeBrowser:
                browser = await original_launch()

                async def new_page() -> FakePage:
                    browser.emit_disconnect()
                    return FakePage(bridge)

                browser.new_page = new_page  # type: ignore[method-assign]
                return browser

            bridge._launch_browser = launch  # type: ignore[method-assign]
            with pytest.raises(RuntimeError, match="disconnected during launch"):
                await bridge._ensure_playwright()
            assert bridge._lifecycle.state is BrowserState.IDLE
            assert bridge._lifecycle.browser is None
            assert bridge._lifecycle.browser_id is None
            assert bridge.browsers[0].closed is True
            assert bridge.pw_clients[0].stopped is True

        run_async(scenario())

    def test_launch_failure_maps_to_install_hint(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = FakeBridge()

            async def failing_launch() -> Any:
                raise RuntimeError("Executable doesn't exist at /missing/browser")

            monkeypatch.setattr(bridge, "_launch_browser", failing_launch)
            monkeypatch.setattr(mod, "HAS_PLAYWRIGHT", True)
            monkeypatch.setattr(mod, "async_playwright", FakePlaywrightFactory(bridge))
            with pytest.raises(RuntimeError, match="install hint"):
                await bridge._ensure_playwright()
            assert bridge._lifecycle.state is BrowserState.IDLE
            assert bridge.pw_clients[0].stopped is True

        run_async(scenario())

    def test_direct_handle_command_navigate_does_not_livelock_teardown(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            result = await asyncio.wait_for(
                bridge.handle_command(
                    "browser.navigate",
                    {"taskId": "t", "url": "https://example.test/"},
                    1,
                ),
                timeout=1,
            )
            assert result["result"]["success"] is True
            assert bridge.launch_count == 1
            assert "t" in bridge.sessions
            cleanup = await bridge.handle_command("browser.cleanup", {"taskId": "t"}, 2)
            assert cleanup["result"]["success"] is True
            await drain_teardown(bridge)
            assert bridge._lifecycle.browser is None

        run_async(scenario())

    def test_direct_ensure_playwright_completes_and_releases_teardown(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            pw, browser = await asyncio.wait_for(bridge._ensure_playwright(), timeout=1)
            assert bridge.launch_count == 1
            assert pw is bridge.pw_clients[0]
            assert browser is bridge.browsers[0]
            assert bridge._lifecycle.teardown_task is None
            bridge._maybe_schedule_teardown()
            await drain_teardown(bridge)
            assert browser.closed is True

        run_async(scenario())

    def test_teardown_clears_refs_before_awaiting_close(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://example.test/"},
                1,
            )
            first_browser_id = bridge._lifecycle.browser_id
            bridge.close_browser_gate = asyncio.Event()
            bridge.close_browser_started.clear()
            cleanup = await dispatch(bridge, "browser.cleanup", {"taskId": "t"}, 2)
            await asyncio.wait_for(task_of(cleanup), timeout=1)
            await asyncio.sleep(0)
            await asyncio.wait_for(bridge.close_browser_started.wait(), timeout=1)
            assert bridge._lifecycle.pw is None
            assert bridge._lifecycle.browser is None
            assert bridge._lifecycle.browser_id is None
            assert bridge._lifecycle.state is BrowserState.STOPPING

            next_nav = spawn_request(
                bridge,
                "browser.navigate",
                {"taskId": "t2", "url": "https://example.test/"},
                3,
            )
            await asyncio.sleep(0)
            assert bridge.launch_count == 1
            bridge.close_browser_gate.set()
            await asyncio.wait_for(task_of(next_nav), timeout=1)
            assert bridge.launch_count == 2
            assert bridge._lifecycle.browser_id != first_browser_id
            await drain_teardown(bridge)

        run_async(scenario())

    def test_shutdown_awaits_in_flight_teardown_once(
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
            bridge.close_browser_gate = asyncio.Event()
            bridge.close_browser_started.clear()
            cleanup = await dispatch(bridge, "browser.cleanup", {"taskId": "t"}, 2)
            await asyncio.wait_for(task_of(cleanup), timeout=1)
            await asyncio.sleep(0)
            await asyncio.wait_for(bridge.close_browser_started.wait(), timeout=1)

            shutdown_task = asyncio.create_task(
                bridge._perform_shutdown(9, respond=True)
            )
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            assert not shutdown_task.done()
            assert not [r for r in responses if r.get("id") == 9]
            bridge.close_browser_gate.set()
            await asyncio.wait_for(shutdown_task, timeout=1)
            assert bridge.browsers[0].close_count == 1
            result = next(r for r in responses if r.get("id") == 9)
            assert result["result"] == "shutting_down"

        run_async(scenario())

    def test_shutdown_teardown_is_bounded_when_close_hangs(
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
            monkeypatch.setattr(runtime_mod, "_SHUTDOWN_CLEANUP_TIMEOUT_S", 0.05)
            bridge.close_browser_gate = asyncio.Event()  # never set
            await asyncio.wait_for(
                bridge._perform_shutdown(9, respond=True), timeout=0.5
            )
            result = next(r for r in responses if r.get("id") == 9)
            assert result["result"] == "shutting_down"

        run_async(scenario())

    @pytest.mark.parametrize(
        "gate_name,started_name,expect_session_closed",
        [
            ("launch_gate", "launch_started", False),
            ("new_page_gate", "new_page_started", True),
        ],
        ids=["launch", "session-setup"],
    )
    def test_shutdown_bounds_in_flight_navigate(
        self,
        monkeypatch: pytest.MonkeyPatch,
        gate_name: str,
        started_name: str,
        expect_session_closed: bool,
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            responses = capture_responses(monkeypatch)
            setattr(bridge, gate_name, asyncio.Event())
            getattr(bridge, started_name).clear()
            nav = await dispatch(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://example.test/"},
                1,
            )
            await asyncio.wait_for(getattr(bridge, started_name).wait(), timeout=1)
            monkeypatch.setattr(runtime_mod, "_SHUTDOWN_CLEANUP_TIMEOUT_S", 0.05)
            await asyncio.wait_for(
                bridge._perform_shutdown(9, respond=True), timeout=0.5
            )
            result = next(r for r in responses if r.get("id") == 9)
            assert result["result"] == "shutting_down"
            assert task_of(nav).done()
            assert bridge._requests == {}
            if expect_session_closed:
                assert "t" not in bridge.sessions
                assert bridge.browsers[0].contexts[0].closed is True

        run_async(scenario())

    def test_normal_teardown_is_bounded_when_close_hangs(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            capture_responses(monkeypatch)
            await run_ok(
                bridge,
                "browser.navigate",
                {"taskId": "t", "url": "https://example.test/"},
                1,
            )
            monkeypatch.setattr(mod, "_RESOURCE_CLOSE_TIMEOUT_S", 0.05)
            bridge.close_browser_gate = asyncio.Event()  # never set
            cleanup = await dispatch(bridge, "browser.cleanup", {"taskId": "t"}, 2)
            await asyncio.wait_for(task_of(cleanup), timeout=1)
            teardown = bridge._lifecycle.teardown_task
            assert teardown is not None
            await asyncio.wait_for(teardown, timeout=0.5)
            assert bridge._lifecycle.state is BrowserState.IDLE
            assert bridge.browsers[0].close_count == 1

        run_async(scenario())

    def test_rollback_startup_is_bounded_when_close_hangs(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        async def scenario() -> None:
            bridge = await make_bridge(monkeypatch)
            capture_responses(monkeypatch)
            monkeypatch.setattr(mod, "_RESOURCE_CLOSE_TIMEOUT_S", 0.05)
            bridge.close_browser_gate = asyncio.Event()  # never set
            browser = FakeBrowser(bridge)
            pw = FakePW()
            await asyncio.wait_for(bridge._rollback_startup(pw, browser), timeout=0.5)
            assert browser.close_count == 1
            assert bridge._lifecycle.pw is None
            assert bridge._lifecycle.browser is None

        run_async(scenario())
