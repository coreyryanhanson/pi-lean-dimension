"""
Protocol runtime for the Python browser bridge.

Owns the newline-delimited JSON-RPC request lifecycle: handshake gating,
per-task execution gates, request dispatch, cancellation, cleanup, and the
stdin command loop. Browser implementations subclass :class:`BridgeRuntime`
and provide ``do_*`` operations plus the session/teardown hooks.

Transport framing lives in ``transport.py``; shared constants live in
``browser_data.py``.
"""

import asyncio
import contextvars
import traceback
from collections.abc import Awaitable, Callable
from enum import StrEnum
from typing import TYPE_CHECKING, Any

from .transport import (
    CANCELLED_ERROR,
    INVALID_PARAMS,
    METHOD_NOT_FOUND,
    PROTOCOL_ERROR,
    PROTOCOL_VERSION,
    SESSION_ERROR,
    is_valid_request_id,
    make_application_error,
    make_error_response,
    make_invalid_request,
    make_parse_error,
    make_success_response,
    redirect_stdout_to_stderr,
    start_stdin_reader,
    write_response,
)

# ─── Default timeout ──────────────────────────────────────────────────

DEFAULT_NAVIGATION_TIMEOUT_MS: int = 30_000

#: Internal shutdown teardown budget; must stay below the adapter's 5 s grace.
_SHUTDOWN_CLEANUP_TIMEOUT_S: float = 3.0


# ─── Custom exceptions ────────────────────────────────────────────────


class SessionNotFoundError(Exception):
    """Raised when an operation requires a session but none exists."""


class InvalidParamsError(Exception):
    """Raised when a required parameter is missing or has the wrong type."""


# ─── Request dispatch state ───────────────────────────────────────────


class _TaskGate:
    """Per-task FIFO execution gate.

    Normal requests run one at a time under ``lock``. Cleanup sets
    ``closing``, clears ``reopened``, cancels and drains every request in
    ``requests`` until each request's ``settled_event`` is set (only
    ``_settle_request`` sets it), runs exclusively, then reopens the gate in
    ``finally``. Requests added to ``requests`` belong to a running task that
    settles them from ``_run_request``'s ``finally``, so cleanup can await
    each ``settled_event`` without a timeout.
    """

    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.closing = False
        self.reopened = asyncio.Event()
        self.reopened.set()
        self.requests: set[Any] = set()
        self.waiters = 0
        self.cleanup_future: asyncio.Future[Any] | None = None


class _RequestState(StrEnum):
    PENDING = "pending"
    RUNNING = "running"
    CANCELLING = "cancelling"
    SETTLED = "settled"


class _Request:
    """Bookkeeping and state transitions for one admitted JSON-RPC request."""

    def __init__(self, cmd_id: Any, method: str, params: dict[str, Any]) -> None:
        self.id = cmd_id
        self.method = method
        self.params = params
        self.task_id: str | None = (
            params.get("taskId") if isinstance(params, dict) else None
        )
        self.task: asyncio.Task[Any] | None = None
        self.state: _RequestState = _RequestState.PENDING
        self.response_written = False
        self.settled_event = asyncio.Event()
        self.browser_id: str | None = None
        self.cleanups: list[Callable[[], Awaitable[None]]] = []

    @property
    def cancelling(self) -> bool:
        return self.state is _RequestState.CANCELLING

    @property
    def settled(self) -> bool:
        return self.state is _RequestState.SETTLED

    def mark_running(self) -> None:
        """Advance pending -> running without overriding cancellation."""
        if self.state is _RequestState.PENDING:
            self.state = _RequestState.RUNNING

    def mark_settled(self) -> bool:
        """Mark settled; return False if it was already settled."""
        if self.state is _RequestState.SETTLED:
            return False
        self.state = _RequestState.SETTLED
        return True

    def cancel(self, *, require_live_task: bool = True) -> bool:
        """Mark cancelling and cancel the task when it is live.

        Returns False for a settled request, or when ``require_live_task``
        is true and there is no live task; repeated calls on a cancelling
        request return True without cancelling the task again.
        """
        if self.state is _RequestState.SETTLED:
            return False
        if self.state is _RequestState.CANCELLING:
            return True
        task = self.task
        if require_live_task and (task is None or task.done()):
            return False
        self.state = _RequestState.CANCELLING
        if task is not None and not task.done():
            task.cancel()
        return True


_current_request: contextvars.ContextVar[_Request | None] = contextvars.ContextVar(
    "pi_bridge_current_request", default=None
)

_PRE_INIT_METHODS = frozenset({"ping", "browser.init"})


class BridgeRuntime:
    """Protocol machinery shared by browser bridge implementations.

    Subclasses provide ``do_*`` operations and the browser/session hooks
    (``_liveness_data``, ``_cancelled_response``, ``_maybe_schedule_teardown``,
    ``_close_all_for_shutdown``, ``_log``, optionally
    ``_init_compatibility_error``).
    """

    _plugin_name: str = ""
    _QUIRK_FLAGS: tuple[tuple[str, Any], ...] = ()

    #: Methods that bypass the per-task FIFO gate. Subclasses can extend
    #: this set for their own control/helper methods.
    _NO_TASK_GATE_METHODS = frozenset(
        {
            "ping",
            "browser.init",
            "browser.cancel",
            "browser.cleanup",
            "browser.describeQuirks",
        }
    )

    #: Whether the bridge is still running.
    _running: bool

    #: Plugin configuration dict forwarded from the TypeScript adapter via
    #: the ``browser.init`` RPC. Defaults to ``{}`` for bridges run standalone.
    #: Subclasses read ``self.plugin_config.get("launch", {})``.
    _plugin_config: dict[str, Any]

    _initialized: bool
    _shutting_down: bool
    _requests: dict[Any, _Request]
    _task_gates: dict[str, _TaskGate]

    def __init__(self) -> None:
        self._running = False
        self._plugin_config = {}
        self._initialized = False
        self._shutting_down = False
        self._requests = {}
        self._task_gates = {}

    # ── Browser operation hooks (implemented by subclasses) ─────

    def _init_compatibility_error(self) -> str | None:
        """Return a handshake error message for runtime incompatibilities."""
        return None

    # Subclasses provide the `do_*` operations referenced by `_DISPATCH`
    # (browser.navigate, snapshot, click, type, scroll, goBack, press,
    # screenshot, console, evaluate, cookies, storage state, cleanup).
    if TYPE_CHECKING:

        async def do_navigate(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_snapshot(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_click(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_type(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_scroll(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_go_back(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_press(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_screenshot(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_get_console_messages(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_clear_console(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_evaluate(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_get_cookies(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_add_cookies(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_clear_cookies(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_get_storage_state(self, *args: Any, **kwargs: Any) -> Any: ...
        async def do_cleanup(self, *args: Any, **kwargs: Any) -> Any: ...

    def _liveness_data(self, request: _Request | None = None) -> dict[str, Any]:
        raise NotImplementedError

    def _cancelled_response(
        self, request: _Request, liveness: dict[str, Any]
    ) -> dict[str, Any]:
        """Return the JSON-RPC response for a cancelled request."""
        return make_error_response(
            request.id,
            CANCELLED_ERROR,
            "Request cancelled",
            data={"cancelled": True, **liveness},
        )

    def _maybe_schedule_teardown(self) -> None:
        raise NotImplementedError

    def _log(self, event: str, **data: Any) -> None:
        raise NotImplementedError

    async def _close_all_for_shutdown(self) -> None:
        raise NotImplementedError

    def current_request(self) -> _Request | None:
        """Return the request running in the current task context, if any."""
        return _current_request.get()

    def register_request_cleanup(self, cleanup: Callable[[], Awaitable[None]]) -> None:
        """Register an async cleanup to run if the current request is cancelled."""
        request = _current_request.get()
        if request is not None:
            request.cleanups.append(cleanup)

    def set_request_browser_id(self, browser_id: str | None) -> None:
        """Record the browser identity for liveness reporting on the current request."""
        request = _current_request.get()
        if request is not None:
            request.browser_id = browser_id

    # ── Command handlers ────────────────────────────────────────
    #
    # One ``_h_*`` method per JSON-RPC method.  Each extracts params and
    # calls the matching ``do_*`` method.  ``_DISPATCH`` (class attribute,
    # built at the bottom of the class body) maps method name → handler.

    async def _h_ping(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        return make_success_response(cmd_id, "pong")

    async def _h_init(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        # Forward plugin config from the TypeScript adapter.  Sent exactly
        # once after the ping handshake, before any other RPC.
        if self._initialized:
            return make_error_response(
                cmd_id,
                PROTOCOL_ERROR,
                f"The {self._plugin_name or 'python'} bridge is already initialized.",
            )
        version = params.get("protocolVersion")
        if isinstance(version, bool) or version != PROTOCOL_VERSION:
            return make_error_response(
                cmd_id,
                PROTOCOL_ERROR,
                f"Protocol version {version!r} is not supported by the "
                f"{self._plugin_name or 'python'} bridge: expected "
                f"protocolVersion {PROTOCOL_VERSION}. Update pi-lean-portal "
                "or the bridge.",
            )
        config = params.get("config")
        if config is None:
            config = {}
        elif not isinstance(config, dict):
            return make_error_response(
                cmd_id,
                INVALID_PARAMS,
                '"config" must be a JSON object',
            )
        compat_error = self._init_compatibility_error()
        if compat_error is not None:
            return make_error_response(cmd_id, PROTOCOL_ERROR, compat_error)
        self._plugin_config = config
        self._initialized = True
        return make_success_response(
            cmd_id, {"ok": True, "protocolVersion": PROTOCOL_VERSION}
        )

    async def _h_cancel(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        if "id" not in params:
            raise InvalidParamsError('Missing required parameter: "id"')
        target_id = params["id"]
        if not is_valid_request_id(target_id):
            raise InvalidParamsError(
                'Parameter "id" must be a string or number, '
                f"got {type(target_id).__name__}"
            )
        result = self._do_cancel(target_id, cmd_id)
        return make_success_response(cmd_id, result)

    async def _h_navigate(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        url = self._require_param(params, "url", str)
        task_id = self._require_param(params, "taskId", str)
        timeout_ms = params.get("timeoutMs", DEFAULT_NAVIGATION_TIMEOUT_MS)
        if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, int):
            raise InvalidParamsError(
                'Parameter "timeoutMs" must be of type int, '
                f"got {type(timeout_ms).__name__}"
            )
        storage_state = params.get("storageState")
        if storage_state is not None and not isinstance(storage_state, dict):
            raise InvalidParamsError('"storageState" must be a JSON object')
        result = await self.do_navigate(
            task_id,
            url,
            timeout_ms,
            storageState=storage_state,
        )
        return make_success_response(cmd_id, result)

    async def _h_snapshot(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        return make_success_response(cmd_id, await self.do_snapshot(task_id))

    async def _h_click(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        ref = self._require_param(params, "ref", str)
        return make_success_response(cmd_id, await self.do_click(task_id, ref))

    async def _h_type(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        ref = self._require_param(params, "ref", str)
        text = self._require_param(params, "text", str)
        return make_success_response(cmd_id, await self.do_type(task_id, ref, text))

    async def _h_scroll(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        direction = self._require_param(params, "direction", str)
        if direction not in ("up", "down"):
            return make_error_response(
                cmd_id,
                INVALID_PARAMS,
                'direction must be "up" or "down"',
            )
        return make_success_response(cmd_id, await self.do_scroll(task_id, direction))

    async def _h_go_back(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        return make_success_response(cmd_id, await self.do_go_back(task_id))

    async def _h_press(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        key = self._require_param(params, "key", str)
        return make_success_response(cmd_id, await self.do_press(task_id, key))

    async def _h_screenshot(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        full_page = params.get("fullPage", False)
        return make_success_response(
            cmd_id, await self.do_screenshot(task_id, full_page)
        )

    async def _h_get_console_messages(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        return make_success_response(
            cmd_id, await self.do_get_console_messages(task_id)
        )

    async def _h_clear_console(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        return make_success_response(cmd_id, await self.do_clear_console(task_id))

    async def _h_evaluate(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        expression = self._require_param(params, "expression", str)
        read_only = bool(params.get("readOnly", False))
        result = await self.do_evaluate(task_id, expression, read_only=read_only)
        return make_success_response(cmd_id, result)

    async def _h_get_cookies(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        return make_success_response(
            cmd_id, await self.do_get_cookies(task_id, params.get("urls"))
        )

    async def _h_add_cookies(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        cookies = self._require_param(params, "cookies", list)
        return make_success_response(
            cmd_id, await self.do_add_cookies(task_id, cookies)
        )

    async def _h_clear_cookies(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        # No required params beyond taskId — empty call clears ALL cookies
        result = await self.do_clear_cookies(
            task_id, params.get("name"), params.get("domain"), params.get("path")
        )
        return make_success_response(cmd_id, result)

    async def _h_get_storage_state(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        return make_success_response(cmd_id, await self.do_get_storage_state(task_id))

    async def _h_cleanup(self, params: dict[str, Any], cmd_id: Any) -> dict[str, Any]:
        task_id = self._require_param(params, "taskId", str)
        result = await self._do_cleanup_with_cancel(task_id, cmd_id)
        return make_success_response(cmd_id, result)

    async def _h_describe_quirks(
        self, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        # Return the bridge's declared quirks flags (see ``_QUIRK_FLAGS``).
        return make_success_response(
            cmd_id,
            {
                name[1:]: getattr(self, name, default)
                for name, default in self._QUIRK_FLAGS
            },
        )

    #: JSON-RPC method name → handler.  Built after the handlers are
    #: defined so the names are in scope.  ``handle_command`` looks up
    #: here and calls ``handler(self, params, cmd_id)``.
    _DISPATCH = {
        "ping": _h_ping,
        "browser.init": _h_init,
        "browser.navigate": _h_navigate,
        "browser.snapshot": _h_snapshot,
        "browser.click": _h_click,
        "browser.type": _h_type,
        "browser.scroll": _h_scroll,
        "browser.goBack": _h_go_back,
        "browser.press": _h_press,
        "browser.screenshot": _h_screenshot,
        "browser.getConsoleMessages": _h_get_console_messages,
        "browser.clearConsole": _h_clear_console,
        "browser.evaluate": _h_evaluate,
        "browser.getCookies": _h_get_cookies,
        "browser.addCookies": _h_add_cookies,
        "browser.clearCookies": _h_clear_cookies,
        "browser.getStorageState": _h_get_storage_state,
        "browser.cleanup": _h_cleanup,
        "browser.cancel": _h_cancel,
        "browser.describeQuirks": _h_describe_quirks,
    }

    # ── Command routing ─────────────────────────────────────────

    def _get_gate(self, task_id: str) -> _TaskGate:
        gate = self._task_gates.get(task_id)
        if gate is None:
            gate = _TaskGate()
            self._task_gates[task_id] = gate
        return gate

    def _maybe_prune_gate(self, task_id: str, gate: _TaskGate) -> None:
        if (
            self._task_gates.get(task_id) is gate
            and not gate.closing
            and not gate.lock.locked()
            and not gate.requests
            and gate.waiters == 0
            and gate.cleanup_future is None
        ):
            self._task_gates.pop(task_id, None)

    async def _acquire_gate(self, request: _Request, task_id: str) -> _TaskGate:
        gate = self._get_gate(task_id)
        gate.waiters += 1
        try:
            while True:
                if gate.closing:
                    await gate.reopened.wait()
                    continue
                gate.requests.add(request.id)
                try:
                    await gate.lock.acquire()
                except asyncio.CancelledError:
                    gate.requests.discard(request.id)
                    raise
                if gate.closing:
                    gate.lock.release()
                    gate.requests.discard(request.id)
                    await gate.reopened.wait()
                    continue
                return gate
        finally:
            gate.waiters -= 1

    def _write_response(self, response: dict[str, Any]) -> None:
        write_response(response)

    def _write_once(self, request: _Request, response: dict[str, Any]) -> None:
        if request.response_written:
            return
        self._write_response(response)
        request.response_written = True

    def _write_cancelled_response(self, request: _Request) -> None:
        if request.response_written:
            return
        response = self._cancelled_response(
            request,
            self._liveness_data(request),
        )
        self._write_once(request, response)

    async def _cleanup_cancelled_request(self, request: _Request) -> None:
        cleanups = request.cleanups
        request.cleanups = []
        for cleanup in cleanups:
            try:
                await cleanup()
            except Exception as exc:
                self._log("cleanup", resource="request", error=str(exc))

    def _settle_request(self, request: _Request) -> None:
        if not request.mark_settled():
            return
        if self._requests.get(request.id) is request:
            self._requests.pop(request.id, None)
        if isinstance(request.task_id, str):
            gate = self._task_gates.get(request.task_id)
            if gate is not None:
                gate.requests.discard(request.id)
                self._maybe_prune_gate(request.task_id, gate)
        request.cleanups = []
        request.settled_event.set()
        self._maybe_schedule_teardown()

    async def _run_request(self, request: _Request) -> None:
        token = _current_request.set(request)
        gate: _TaskGate | None = None
        gate_acquired = False
        try:
            task_id = request.task_id
            if request.method not in self._NO_TASK_GATE_METHODS and isinstance(
                task_id, str
            ):
                gate = await self._acquire_gate(request, task_id)
                gate_acquired = True
            request.mark_running()
            response = await self.handle_command(
                request.method, request.params, request.id
            )
            if request.cancelling:
                await asyncio.sleep(0)
            if request.cancelling:
                await self._cleanup_cancelled_request(request)
                if not self._shutting_down:
                    self._write_cancelled_response(request)
            elif not self._shutting_down:
                self._write_once(request, response)
        except asyncio.CancelledError:
            await self._cleanup_cancelled_request(request)
            if request.cancelling and not self._shutting_down:
                self._write_cancelled_response(request)
        except Exception as exc:
            tb = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
            if not self._shutting_down:
                self._write_once(
                    request,
                    make_application_error(request.id, str(exc), traceback_str=tb),
                )
        finally:
            if gate is not None:
                if gate_acquired:
                    gate.lock.release()
                gate.requests.discard(request.id)
            _current_request.reset(token)
            self._settle_request(request)

    def _do_cancel(self, target_id: Any, own_id: Any) -> dict[str, Any]:
        if target_id == own_id:
            return {"cancelled": False}
        target = self._requests.get(target_id)
        if target is None or not target.cancel():
            return {"cancelled": False}
        return {"cancelled": True}

    async def _do_cleanup_with_cancel(
        self, task_id: str, own_id: Any
    ) -> dict[str, Any]:
        gate = self._get_gate(task_id)
        existing = gate.cleanup_future
        if existing is not None:
            try:
                return await asyncio.shield(existing)
            except asyncio.CancelledError:
                if existing.cancelled():
                    raise RuntimeError("Cleanup was cancelled") from None
                raise

        future: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        gate.cleanup_future = future
        gate.closing = True
        gate.reopened.clear()
        try:
            while True:
                targets = []
                for rid in list(gate.requests):
                    if rid == own_id:
                        continue
                    target = self._requests.get(rid)
                    if target is not None and not target.settled:
                        targets.append(target)
                if not targets:
                    break
                for target in targets:
                    target.cancel(require_live_task=False)
                for target in targets:
                    await target.settled_event.wait()
            result = await self.do_cleanup(task_id)
        except asyncio.CancelledError:
            if not future.done():
                future.cancel()
            raise
        except BaseException as exc:
            if not future.done():
                future.set_exception(exc)
                # Mark retrieved so failures with no waiters do not warn.
                future.exception()
            raise
        else:
            if not future.done():
                future.set_result(result)
            return result
        finally:
            gate.closing = False
            gate.reopened.set()
            if gate.cleanup_future is future:
                gate.cleanup_future = None
            self._maybe_prune_gate(task_id, gate)

    async def handle_command(
        self, method: str, params: dict[str, Any], cmd_id: Any
    ) -> dict[str, Any]:
        """Route a JSON-RPC method to the appropriate operation handler.

        Returns a JSON-RPC response dict (either result or error).
        """
        try:
            if not self._initialized and method not in _PRE_INIT_METHODS:
                return make_error_response(
                    cmd_id,
                    PROTOCOL_ERROR,
                    f"Bridge protocol not initialized: call browser.init with "
                    f"protocolVersion {PROTOCOL_VERSION} before {method}.",
                )
            handler = self._DISPATCH.get(method)
            if handler is None:
                return make_error_response(
                    cmd_id, METHOD_NOT_FOUND, f"Method not found: {method}"
                )
            return await handler(self, params, cmd_id)

        except SessionNotFoundError as exc:
            return make_error_response(cmd_id, SESSION_ERROR, str(exc))
        except InvalidParamsError as exc:
            return make_error_response(cmd_id, INVALID_PARAMS, str(exc))
        except NotImplementedError as exc:
            return make_application_error(cmd_id, str(exc))
        except Exception as exc:
            tb = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
            return make_application_error(cmd_id, str(exc), traceback_str=tb)
        finally:
            self._maybe_schedule_teardown()

    # ── Main loop ─────────────────────────────────────────────

    async def _cancel_all_requests_for_shutdown(self) -> None:
        requests = list(self._requests.values())
        tasks_in_flight = []
        for req in requests:
            req.cancel(require_live_task=False)
            if req.task is not None:
                tasks_in_flight.append(req.task)
        if tasks_in_flight:
            await asyncio.gather(*tasks_in_flight, return_exceptions=True)

    async def _cancel_pending_startup(self) -> None:
        """Cancel any background browser/runtime startup before shutdown."""

    async def _await_teardown(self) -> None:
        """Await any in-flight teardown before closing remaining resources."""

    async def _shutdown_steps(self) -> None:
        await self._cancel_pending_startup()
        await self._cancel_all_requests_for_shutdown()
        await self._await_teardown()
        await self._close_all_for_shutdown()

    async def _perform_shutdown(self, cmd_id: Any, *, respond: bool) -> None:
        self._running = False
        self._shutting_down = True
        try:
            await asyncio.wait_for(
                self._shutdown_steps(), timeout=_SHUTDOWN_CLEANUP_TIMEOUT_S
            )
        except asyncio.TimeoutError:
            self._log("shutdown", success=False, error="cleanup timed out")
        except Exception as exc:
            self._log("shutdown", success=False, error=str(exc))
        if respond:
            self._write_response(make_success_response(cmd_id, "shutting_down"))

    async def run(self) -> None:
        """Start the main JSON-RPC command loop.

        A daemon stdin reader thread posts parsed requests onto the event
        loop; the loop dispatches one task per request and writes responses
        to the captured stdout stream.  Runs until EOF or a ``shutdown``
        command.
        """
        redirect_stdout_to_stderr()
        self._running = True
        queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()
        loop = asyncio.get_running_loop()
        start_stdin_reader(loop, queue)

        try:
            while self._running:
                try:
                    kind, payload = await queue.get()
                except KeyboardInterrupt:
                    break
                if kind == "eof":
                    await self._perform_shutdown(None, respond=False)
                    break
                if kind == "invalid_request":
                    self._write_response(make_invalid_request(None))
                    continue
                if kind == "parse_error":
                    self._write_response(make_parse_error(None))
                    continue
                if kind != "request":
                    continue

                request = payload
                cmd_id = request.get("id")
                method = request.get("method", "")
                params = request.get("params", {})

                if not isinstance(params, dict):
                    self._write_response(
                        make_error_response(
                            cmd_id,
                            INVALID_PARAMS,
                            '"params" must be a JSON object',
                        )
                    )
                    continue

                if method == "shutdown":
                    await self._perform_shutdown(cmd_id, respond=True)
                    break

                req = _Request(cmd_id, method, params)
                self._requests[cmd_id] = req
                task = asyncio.create_task(self._run_request(req))
                req.task = task
                await asyncio.sleep(0)

        except KeyboardInterrupt:
            return
        except Exception as exc:
            tb = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
            self._write_response(
                make_application_error(None, str(exc), traceback_str=tb)
            )

    # ── Internal helpers ──────────────────────────────────────

    @staticmethod
    def _require_param(
        params: dict[str, Any],
        key: str,
        expected_type: type,
    ) -> Any:
        """Require a param to exist and be of the expected type.

        Raises ``InvalidParamsError`` if the param is missing or has the
        wrong type; ``handle_command`` maps it to JSON-RPC ``INVALID_PARAMS``.
        """
        if key not in params:
            raise InvalidParamsError(f'Missing required parameter: "{key}"')
        value = params[key]
        if not isinstance(value, expected_type):
            raise InvalidParamsError(
                f'Parameter "{key}" must be of type {expected_type.__name__}, '
                f"got {type(value).__name__}"
            )
        return value
