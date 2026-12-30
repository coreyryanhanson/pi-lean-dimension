"""
JSON-RPC 2.0 transport over stdin/stdout for the Python bridge.

Protocol:
- Each message is a single JSON-RPC 2.0 request or response, one per line.
- Requests use newline-delimited framing (each JSON object on one line).
- Responses are written to stdout as a single JSON line, then flushed.

Request format::

    {"jsonrpc":"2.0","method":"browser.navigate","params":{...},"id":1}

Success response::

    {"jsonrpc":"2.0","result":{...},"id":1}

Error response::

    {"jsonrpc":"2.0","error":{"code":-32000,"message":"...","data":{...}},"id":1}
"""

import json
import sys
import threading
from typing import Any

from .browser_data import PROTOCOL

# Capture the real stdout at import time. Bridge entry points redirect
# ``sys.stdout`` to stderr before importing engine modules so third-party
# prints cannot pollute the wire; this captured stream is the only writer to
# real stdout.
_real_stdout: Any = sys.stdout


def redirect_stdout_to_stderr() -> None:
    """Redirect Python-level stdout to stderr without touching the wire writer."""
    sys.stdout = sys.stderr


# ─── Protocol version and error codes (shared browser-data.json) ────

_ERROR_CODES = PROTOCOL["errorCodes"]

PARSE_ERROR = _ERROR_CODES["parseError"]
INVALID_REQUEST = _ERROR_CODES["invalidRequest"]
METHOD_NOT_FOUND = _ERROR_CODES["methodNotFound"]
INVALID_PARAMS = _ERROR_CODES["invalidParams"]

# Custom error codes (application-level)
APPLICATION_ERROR = _ERROR_CODES["applicationError"]
TIMEOUT_ERROR = _ERROR_CODES["timeoutError"]
SESSION_ERROR = _ERROR_CODES["sessionError"]
CANCELLED_ERROR = _ERROR_CODES["cancelledError"]
PROTOCOL_ERROR = _ERROR_CODES["protocolError"]

#: Version of the bridge wire protocol (handshake + cancellation + events).
PROTOCOL_VERSION = PROTOCOL["version"]


# ─── Custom exceptions ────────────────────────────────────────────────


class InvalidRequestError(ValueError):
    """Raised when a request has valid JSON but is not a valid JSON-RPC
    Request object (e.g. missing ``jsonrpc`` or ``method`` fields).
    """


# ─── Reading requests ─────────────────────────────────────────────────


def is_valid_request_id(value: Any) -> bool:
    """Return whether a value is a valid JSON-RPC request id."""
    return isinstance(value, str) or (
        isinstance(value, (int, float)) and not isinstance(value, bool)
    )


def parse_request_line(line: str) -> dict[str, Any]:
    """Parse one non-empty JSON-RPC request line.

    Raises ValueError on JSON parse failure.
    Raises InvalidRequestError on structural validation failure.
    """
    try:
        request: dict[str, Any] = json.loads(line)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Failed to parse JSON-RPC request: {exc}") from exc

    # Validate basic JSON-RPC structure
    if not isinstance(request, dict):
        raise InvalidRequestError("JSON-RPC request must be a JSON object")

    if request.get("jsonrpc") != "2.0":
        raise InvalidRequestError('Missing or invalid "jsonrpc": "2.0" field')

    if "method" not in request or not isinstance(request.get("method"), str):
        raise InvalidRequestError('Missing or invalid "method" field')

    if "id" not in request or request["id"] is None:
        raise InvalidRequestError('Missing or invalid "id" field')
    if not is_valid_request_id(request["id"]):
        raise InvalidRequestError('Invalid "id" field')

    return request


def start_stdin_reader(loop: Any, queue: Any) -> threading.Thread:
    """Start the daemon thread that feeds stdin lines onto the event loop.

    Each item posted to ``queue`` is a ``(kind, payload)`` tuple where kind is
    ``"request"``, ``"parse_error"``, ``"invalid_request"``, or ``"eof"``.
    The thread never touches bridge state, Playwright, or stdout, and drops
    items silently once the loop is closed.
    """

    def _post(item: tuple[str, Any]) -> None:
        try:
            loop.call_soon_threadsafe(queue.put_nowait, item)
        except RuntimeError:
            pass  # loop closed during shutdown

    def _reader() -> None:
        while True:
            try:
                line = sys.stdin.readline()
            except Exception:
                _post(("eof", None))
                return
            if not line:
                _post(("eof", None))
                return
            stripped = line.strip()
            if not stripped:
                continue
            try:
                request = parse_request_line(stripped)
            except InvalidRequestError:
                _post(("invalid_request", None))
                continue
            except ValueError:
                _post(("parse_error", None))
                continue
            _post(("request", request))

    thread = threading.Thread(
        target=_reader, name="pi-bridge-stdin-reader", daemon=True
    )
    thread.start()
    return thread


# ─── Writing responses ────────────────────────────────────────────────


def write_response(response: dict[str, Any]) -> None:
    """Write a JSON-RPC response or notification line to the captured stdout."""
    line = json.dumps(response, ensure_ascii=False, default=str)
    _real_stdout.write(line + "\n")
    _real_stdout.flush()


def make_notification(method: str, params: Any) -> dict[str, Any]:
    """Build an id-less JSON-RPC notification."""
    return {
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
    }


def make_success_response(request_id: Any, result: Any) -> dict[str, Any]:
    """Build a JSON-RPC success response."""
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "result": result,
    }


def make_error_response(
    request_id: Any,
    code: int,
    message: str,
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a JSON-RPC error response."""
    error: dict[str, Any] = {
        "code": code,
        "message": message,
    }
    if data is not None:
        error["data"] = data
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": error,
    }


def make_parse_error(request_id: Any = None) -> dict[str, Any]:
    """Build a JSON-RPC parse error response."""
    return make_error_response(request_id, PARSE_ERROR, "Parse error")


def make_invalid_request(request_id: Any = None) -> dict[str, Any]:
    """Build a JSON-RPC invalid request response."""
    return make_error_response(request_id, INVALID_REQUEST, "Invalid Request")


def make_application_error(
    request_id: Any,
    message: str,
    traceback_str: str | None = None,
) -> dict[str, Any]:
    """Build an application-level error response."""
    data: dict[str, Any] = {}
    if traceback_str:
        data["traceback"] = traceback_str
    return make_error_response(
        request_id,
        APPLICATION_ERROR,
        message,
        data=data or None,
    )
