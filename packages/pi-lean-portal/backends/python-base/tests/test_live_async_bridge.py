"""Live Playwright async-bridge tests for cancellation and disconnect behavior.

Drives a real ``chromium-py`` bridge subprocess over the protocol-v2 JSON-RPC
wire against a local HTTP server. The tests skip when Playwright's Chromium
binary is unavailable; CI runs them against both the workspace Playwright
(1.65.x) and a separate 1.64.1 floor environment. Live coverage is
Chromium-only; Firefox and Camoufox quirk paths are covered by the fake and
contract suites.
"""

import contextlib
import json
import os
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast

import pytest

_BRIDGE_PATH = (
    Path(__file__).resolve().parents[3] / "backends" / "chromium-py" / "bridge.py"
)
_PACKAGE_ROOT = Path(__file__).resolve().parents[1]
_RPC_TIMEOUT_S = 10.0


class _TestServer(ThreadingHTTPServer):
    daemon_threads = True
    slow_asset_started: threading.Event
    slow_page_committed: threading.Event
    release_slow_asset: threading.Event


class _Handler(BaseHTTPRequestHandler):
    def _test_server(self) -> _TestServer:
        return cast(_TestServer, self.server)

    def log_message(self, format: str, *args: Any) -> None:
        pass

    def _send_html(self, title: str, body: str) -> None:
        payload = (
            "<!doctype html><html><head><title>"
            + title
            + "</title></head><body>"
            + body
            + "</body></html>"
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        with contextlib.suppress(BrokenPipeError, ConnectionResetError):
            self.wfile.write(payload)
            self.wfile.flush()

    def do_GET(self) -> None:
        if self.path == "/fast":
            self._send_html("Fast Page", "<p>fast</p>")
            return
        if self.path == "/slow":
            # The inline script only executes after the document commits; the
            # held image request keeps page.goto(wait_until="load") pending.
            self._send_html(
                "Slow Page",
                "<p>slow</p><img src='/slow-asset' alt='slow'>"
                "<script>fetch('/slow-committed').catch(() => {})</script>",
            )
            return
        if self.path == "/slow-committed":
            self._test_server().slow_page_committed.set()
            self.send_response(204)
            self.end_headers()
            return
        if self.path == "/slow-asset":
            self._test_server().slow_asset_started.set()
            self._test_server().release_slow_asset.wait(timeout=10)
            payload = b"asset"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(payload)
                self.wfile.flush()
            return
        self.send_error(404)


@pytest.fixture()
def local_server():
    server = _TestServer(("127.0.0.1", 0), _Handler)
    server.slow_asset_started = threading.Event()
    server.slow_page_committed = threading.Event()
    server.release_slow_asset = threading.Event()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server, f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.release_slow_asset.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2.0)


class _BridgeProcess:
    """Minimal JSON-RPC line client around a bridge subprocess."""

    def __init__(self) -> None:
        env = os.environ.copy()
        existing = env.get("PYTHONPATH")
        env["PYTHONPATH"] = str(_PACKAGE_ROOT) + (
            os.pathsep + existing if existing else ""
        )
        self.proc = subprocess.Popen(
            [sys.executable, str(_BRIDGE_PATH)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env=env,
        )
        assert self.proc.stdin is not None
        assert self.proc.stdout is not None
        assert self.proc.stderr is not None
        self._next_id = 1
        self._cond = threading.Condition()
        self._responses: dict[Any, dict[str, Any]] = {}
        self._notifications: list[dict[str, Any]] = []
        self._stderr_lines: list[str] = []
        self._eof = False
        self._stdout_thread = threading.Thread(target=self._read_stdout, daemon=True)
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True)
        self._stdout_thread.start()
        self._stderr_thread.start()

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        try:
            with contextlib.suppress(OSError, ValueError):
                for line in self.proc.stdout:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        message = json.loads(line)
                    except json.JSONDecodeError:
                        self._stderr_lines.append(f"[non-json stdout] {line}\n")
                        continue
                    if not isinstance(message, dict):
                        self._stderr_lines.append(f"[non-object stdout] {line}\n")
                        continue
                    with self._cond:
                        if "id" in message and "method" not in message:
                            self._responses[message["id"]] = message
                        elif "method" in message and "id" not in message:
                            self._notifications.append(message)
                        self._cond.notify_all()
        finally:
            with self._cond:
                self._eof = True
                self._cond.notify_all()

    def _read_stderr(self) -> None:
        assert self.proc.stderr is not None
        with contextlib.suppress(OSError, ValueError):
            for line in self.proc.stderr:
                self._stderr_lines.append(line)

    def _diagnostics(self) -> str:
        return "".join(self._stderr_lines)[-2000:]

    def send(self, method: str, params: dict[str, Any] | None = None) -> int:
        request_id = self._next_id
        self._next_id += 1
        assert self.proc.stdin is not None
        self.proc.stdin.write(
            json.dumps(
                {
                    "jsonrpc": "2.0",
                    "method": method,
                    "params": params or {},
                    "id": request_id,
                }
            )
            + "\n"
        )
        self.proc.stdin.flush()
        return request_id

    def wait_response(
        self, request_id: Any, timeout: float = _RPC_TIMEOUT_S
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        with self._cond:
            while request_id not in self._responses:
                if self._eof:
                    raise AssertionError(
                        f"bridge exited before response {request_id}; "
                        f"stderr={self._diagnostics()}"
                    )
                remaining = deadline - time.monotonic()
                assert remaining > 0, (
                    f"timed out waiting for response {request_id}; "
                    f"stderr={self._diagnostics()}"
                )
                self._cond.wait(remaining)
            return self._responses[request_id]

    def request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        timeout: float = _RPC_TIMEOUT_S,
    ) -> dict[str, Any]:
        return self.wait_response(self.send(method, params), timeout)

    def wait_notification(
        self, predicate: Any, timeout: float = _RPC_TIMEOUT_S
    ) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        with self._cond:
            while True:
                for notification in self._notifications:
                    if predicate(notification):
                        return notification
                if self._eof:
                    raise AssertionError(
                        "bridge exited before notification; "
                        f"stderr={self._diagnostics()}"
                    )
                remaining = deadline - time.monotonic()
                assert remaining > 0, (
                    f"timed out waiting for notification; stderr={self._diagnostics()}"
                )
                self._cond.wait(remaining)

    def close(self) -> None:
        if self.proc.poll() is None:
            with contextlib.suppress(Exception):
                self.request("shutdown", {}, timeout=5.0)
                self.proc.wait(timeout=5.0)
        if self.proc.poll() is None:
            self.proc.terminate()
            with contextlib.suppress(subprocess.TimeoutExpired):
                self.proc.wait(timeout=2.0)
        if self.proc.poll() is None:
            self.proc.kill()
            with contextlib.suppress(subprocess.TimeoutExpired):
                self.proc.wait(timeout=2.0)
        for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            if stream is not None:
                with contextlib.suppress(Exception):
                    stream.close()
        self._stdout_thread.join(timeout=1.0)
        self._stderr_thread.join(timeout=1.0)


def _handshake(proc: _BridgeProcess) -> None:
    ping = proc.request("ping", {})
    assert ping.get("result") == "pong", ping
    init = proc.request("browser.init", {"config": {}, "protocolVersion": 2})
    assert init.get("result") == {"ok": True, "protocolVersion": 2}, init


def _is_browser_missing(message: str) -> bool:
    lower = message.lower()
    return (
        "playwright install" in lower
        or "not installed" in lower
        or "executable doesn't exist" in lower
    )


def _navigate(
    proc: _BridgeProcess, base_url: str, task_id: str, path: str, timeout_ms: int
) -> dict[str, Any]:
    response = proc.request(
        "browser.navigate",
        {
            "taskId": task_id,
            "url": f"{base_url}{path}",
            "timeoutMs": timeout_ms,
        },
        timeout=max(15.0, timeout_ms / 1000 + 5),
    )
    if "error" in response:
        message = str(response["error"].get("message", ""))
        if _is_browser_missing(message):
            pytest.skip(f"Playwright Chromium unavailable: {message}")
        pytest.fail(f"navigate failed: {response}")
    result = response.get("result", {})
    if not result.get("success"):
        message = str(result.get("error", ""))
        if _is_browser_missing(message):
            pytest.skip(f"Playwright Chromium unavailable: {message}")
        pytest.fail(f"navigate failed: {response}")
    return result


def _cmdline(pid: int) -> list[str]:
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return []
    return [part.decode(errors="replace") for part in raw.split(b"\0") if part]


def _descendant_pids(root_pid: int) -> list[int]:
    children: dict[int, list[int]] = {}
    for entry in Path("/proc").iterdir():
        if not entry.name.isdigit():
            continue
        try:
            stat = (entry / "stat").read_text()
        except OSError:
            continue
        close_paren = stat.rfind(")")
        if close_paren == -1:
            continue
        fields = stat[close_paren + 2 :].split()
        if len(fields) < 2:
            continue
        try:
            ppid = int(fields[1])
        except ValueError:
            continue
        children.setdefault(ppid, []).append(int(entry.name))
    descendants: list[int] = []
    stack = list(children.get(root_pid, []))
    while stack:
        pid = stack.pop()
        descendants.append(pid)
        stack.extend(children.get(pid, []))
    return descendants


def _browser_pids(root_pid: int) -> list[int]:
    pids: list[int] = []
    for pid in _descendant_pids(root_pid):
        args = _cmdline(pid)
        if not args:
            continue
        executable = Path(args[0]).name.lower()
        if "chrom" in executable or "headless_shell" in executable:
            pids.append(pid)
    return pids


class TestLiveAsyncBridge:
    def test_cancel_during_committed_navigation_quiesces_on_reused_session(
        self, local_server
    ) -> None:
        server, base_url = local_server
        proc = _BridgeProcess()
        try:
            _handshake(proc)
            first = _navigate(proc, base_url, "t1", "/fast", 10_000)
            browser_id = first["browserId"]
            assert first["sessionLive"] is True

            nav_id = proc.send(
                "browser.navigate",
                {
                    "taskId": "t1",
                    "url": f"{base_url}/slow",
                    "timeoutMs": 20_000,
                },
            )
            assert server.slow_asset_started.wait(timeout=10), (
                "slow subresource request never arrived"
            )
            assert server.slow_page_committed.wait(timeout=10), (
                "slow navigation never committed"
            )
            cancel_id = proc.send("browser.cancel", {"id": nav_id})

            cancel = proc.wait_response(cancel_id, timeout=10)
            cancelled = proc.wait_response(nav_id, timeout=10)

            assert cancel["result"] == {"cancelled": True}
            payload = cancelled["result"]
            assert payload["success"] is False
            assert payload["errorKind"] == "cancelled"
            assert payload["error"] == "Navigation cancelled."
            assert payload["sessionLive"] is True
            assert payload["browserId"] == browser_id

            # The reused session survives and is usable immediately.
            snapshot = proc.request("browser.snapshot", {"taskId": "t1"}, timeout=5)
            result = snapshot["result"]
            assert result["success"] is True, snapshot
            assert result["url"] == f"{base_url}/slow"
            assert result["title"] == "Slow Page"

            cleanup = proc.request("browser.cleanup", {"taskId": "t1"})
            assert cleanup["result"] == {"success": True}
        finally:
            server.release_slow_asset.set()
            proc.close()

    @pytest.mark.skipif(
        not sys.platform.startswith("linux") or not Path("/proc").is_dir(),
        reason="needs /proc to locate the bridge's Chromium process",
    )
    def test_unexpected_disconnect_notifies_and_next_navigate_relaunches(
        self, local_server
    ) -> None:
        _, base_url = local_server
        proc = _BridgeProcess()
        try:
            _handshake(proc)
            first = _navigate(proc, base_url, "t1", "/fast", 10_000)
            browser_id = first["browserId"]
            assert first["sessionLive"] is True

            pids = _browser_pids(proc.proc.pid)
            assert pids, "no Chromium process found under the bridge process"
            for pid in pids:
                with contextlib.suppress(ProcessLookupError, PermissionError):
                    os.kill(pid, signal.SIGKILL)

            notification = proc.wait_notification(
                lambda n: n.get("method") == "browser.event"
                and n.get("params", {}).get("event") == "disconnected"
                and n.get("params", {}).get("browserId") == browser_id,
                timeout=10,
            )
            assert notification["params"] == {
                "event": "disconnected",
                "browserId": browser_id,
            }

            snapshot = proc.request("browser.snapshot", {"taskId": "t1"})
            result = snapshot["result"]
            assert result["success"] is False
            assert result["errorKind"] == "context-gone"

            second = _navigate(proc, base_url, "t1", "/fast", 10_000)
            assert second["browserId"] != browser_id
            assert second["sessionLive"] is True
        finally:
            proc.close()
