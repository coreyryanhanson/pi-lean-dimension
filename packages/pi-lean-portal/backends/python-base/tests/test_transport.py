"""
Tests for pi_browser_bridge.transport — JSON-RPC 2.0 I/O helpers.

Tests use ``io.StringIO`` to mock stdin/stdout for the I/O functions,
while the response builder functions are pure and tested directly.
"""

import asyncio
import io
import json
import sys

import pytest

import pi_browser_bridge.transport as transport_mod
from pi_browser_bridge.transport import (
    APPLICATION_ERROR,
    INVALID_REQUEST,
    PARSE_ERROR,
    make_application_error,
    make_error_response,
    make_invalid_request,
    make_notification,
    make_parse_error,
    make_success_response,
    parse_request_line,
    redirect_stdout_to_stderr,
    start_stdin_reader,
    write_response,
)

# ═════════════════════════════════════════════════════════════════════
#  Response builders (pure functions, no I/O)
# ═════════════════════════════════════════════════════════════════════


class TestMakeSuccessResponse:
    def test_with_string_result(self) -> None:
        resp = make_success_response(1, "pong")
        assert resp == {"jsonrpc": "2.0", "id": 1, "result": "pong"}

    def test_with_dict_result(self) -> None:
        resp = make_success_response(2, {"success": True})
        assert resp["result"] == {"success": True}
        assert resp["id"] == 2

    def test_null_id(self) -> None:
        resp = make_success_response(None, "ok")
        assert resp["id"] is None


class TestMakeErrorResponse:
    def test_basic_error(self) -> None:
        resp = make_error_response(1, -32000, "Something went wrong")
        assert resp["error"]["code"] == -32000
        assert resp["error"]["message"] == "Something went wrong"
        assert "data" not in resp["error"]

    def test_with_data(self) -> None:
        resp = make_error_response(1, -32000, "fail", data={"traceback": "..."})
        assert resp["error"]["data"] == {"traceback": "..."}

    def test_none_id(self) -> None:
        resp = make_error_response(None, -32700, "Parse error")
        assert resp["id"] is None


class TestMakeParseError:
    def test_default_id(self) -> None:
        resp = make_parse_error()
        assert resp["error"]["code"] == PARSE_ERROR
        assert resp["id"] is None

    def test_custom_id(self) -> None:
        resp = make_parse_error(42)
        assert resp["id"] == 42


class TestMakeInvalidRequest:
    def test_code(self) -> None:
        resp = make_invalid_request()
        assert resp["error"]["code"] == INVALID_REQUEST

    def test_message(self) -> None:
        resp = make_invalid_request(99)
        assert "Invalid Request" in resp["error"]["message"]


class TestMakeNotification:
    def test_has_method_and_params_without_id(self) -> None:
        note = make_notification(
            "browser.event",
            {"event": "disconnected", "browserId": "b1"},
        )
        assert note == {
            "jsonrpc": "2.0",
            "method": "browser.event",
            "params": {"event": "disconnected", "browserId": "b1"},
        }
        assert "id" not in note


class TestMakeApplicationError:
    def test_basic(self) -> None:
        resp = make_application_error(1, "app error")
        assert resp["error"]["code"] == APPLICATION_ERROR
        assert resp["id"] == 1
        # Without traceback, data should be None
        assert resp["error"].get("data") is None

    def test_with_traceback(self) -> None:
        resp = make_application_error(2, "fail", traceback_str="Traceback ...")
        assert resp["error"]["data"]["traceback"] == "Traceback ..."

    def test_none_id(self) -> None:
        resp = make_application_error(None, "no-id error")
        assert resp["id"] is None


# ═════════════════════════════════════════════════════════════════════
#  parse_request_line — structural validation
# ═════════════════════════════════════════════════════════════════════


class TestParseRequestLine:
    def test_valid_request(self) -> None:
        request = {"jsonrpc": "2.0", "method": "ping", "id": 1}
        assert parse_request_line(json.dumps(request)) == request

    def test_invalid_json_raises_value_error(self) -> None:
        with pytest.raises(ValueError, match="Failed to parse"):
            parse_request_line("not json")

    @pytest.mark.parametrize(
        "payload, match",
        [
            ({"method": "ping", "id": 1}, 'jsonrpc.*"2.0"'),
            ({"jsonrpc": "1.0", "method": "ping", "id": 1}, 'jsonrpc.*"2.0"'),
            ({"jsonrpc": "2.0", "id": 1}, "method"),
            ({"jsonrpc": "2.0", "method": 42, "id": 1}, "method"),
            ({"jsonrpc": "2.0", "method": "ping"}, "id"),
            ({"jsonrpc": "2.0", "method": "ping", "id": None}, "id"),
            ({"jsonrpc": "2.0", "method": "ping", "id": [1]}, "id"),
            ({"jsonrpc": "2.0", "method": "ping", "id": {"a": 1}}, "id"),
            ({"jsonrpc": "2.0", "method": "ping", "id": True}, "id"),
            ('"just a string"', "JSON object"),
        ],
    )
    def test_structural_validation_failure(self, payload, match) -> None:
        line = payload if isinstance(payload, str) else json.dumps(payload)
        with pytest.raises(ValueError, match=match):
            parse_request_line(line)


# ═════════════════════════════════════════════════════════════════════
#  write_response — I/O via monkeypatched sys.stdout
# ═════════════════════════════════════════════════════════════════════


class TestWriteResponse:
    def test_writes_json_line(self, monkeypatch: pytest.MonkeyPatch) -> None:
        output = io.StringIO()
        monkeypatch.setattr(transport_mod, "_real_stdout", output)

        response = {"jsonrpc": "2.0", "result": "pong", "id": 1}
        write_response(response)

        written = output.getvalue()
        assert written == '{"jsonrpc": "2.0", "result": "pong", "id": 1}\n'

    def test_error_response(self, monkeypatch: pytest.MonkeyPatch) -> None:
        output = io.StringIO()
        monkeypatch.setattr(transport_mod, "_real_stdout", output)

        response = make_error_response(1, -32000, "fail")
        write_response(response)

        written = json.loads(output.getvalue())
        assert written["error"]["code"] == -32000
        assert written["error"]["message"] == "fail"

    def test_ignores_sys_stdout_redirect(self, monkeypatch: pytest.MonkeyPatch) -> None:
        real_out = io.StringIO()
        redirected = io.StringIO()
        monkeypatch.setattr(transport_mod, "_real_stdout", real_out)
        monkeypatch.setattr("sys.stdout", redirected)

        write_response({"jsonrpc": "2.0", "result": "ok", "id": 1})

        assert redirected.getvalue() == ""
        assert json.loads(real_out.getvalue())["result"] == "ok"

    def test_redirect_stdout_to_stderr(self, monkeypatch: pytest.MonkeyPatch) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        monkeypatch.setattr("sys.stdout", stdout)
        monkeypatch.setattr("sys.stderr", stderr)

        redirect_stdout_to_stderr()

        assert sys.stdout is stderr


class TestStdinReader:
    def test_posts_requests_framing_errors_and_eof(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        lines = (
            '{"jsonrpc": "2.0", "method": "ping", "id": 1}\n'
            "\n"
            "not json\n"
            '{"method": "ping", "id": 2}\n'
            '{"jsonrpc": "2.0", "method": "ping", "id": [3]}\n'
        )
        monkeypatch.setattr("sys.stdin", io.StringIO(lines))

        async def consume():
            queue: asyncio.Queue = asyncio.Queue()
            loop = asyncio.get_running_loop()
            thread = start_stdin_reader(loop, queue)
            items = [await queue.get() for _ in range(5)]
            thread.join(timeout=1)
            return items, thread

        items, thread = asyncio.run(consume())
        assert [kind for kind, _ in items] == [
            "request",
            "parse_error",
            "invalid_request",
            "invalid_request",
            "eof",
        ]
        assert items[0][1]["method"] == "ping"
        assert thread.daemon is True
        assert not thread.is_alive()
