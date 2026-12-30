"""Page-session handlers for PlaywrightBridge.

Attaches console capture and dialog auto-dismissal handlers to a new page
and returns the per-page session fields.
"""

import asyncio
from collections.abc import Callable
from typing import Any


def setup_page_session(page: Any, log: Callable[..., None]) -> dict[str, Any]:
    """Attach console capture and dialog handlers to a new page.

    Returns a session dict with ``page``, ``console_messages``, and
    ``dialog_log`` plus the listeners/handler tasks needed to detach them.
    """
    # ── Console capture (ring buffer, capped at 500) ────────
    console_messages: list[dict[str, str]] = []

    def _capture_console(msg: Any) -> None:
        console_messages.append({"type": msg.type, "text": msg.text})
        if len(console_messages) > 500:
            console_messages.pop(0)

    page.on("console", _capture_console)

    # ── Dialog auto-dismissal ───────────────────────────────
    dialog_log: list[dict[str, str]] = []
    dialog_tasks: set[asyncio.Task[Any]] = set()

    async def _handle_dialog(dialog: Any) -> None:
        task = asyncio.current_task()
        if task is not None:
            dialog_tasks.add(task)
        try:
            entry = {
                "type": dialog.type,
                "message": dialog.message[:200],
                "handledAs": "accepted",
            }
            try:
                await dialog.accept()
            except Exception as exc:
                entry["handledAs"] = "dismissed"
                log("dialog", success=False, error=str(exc))
            dialog_log.append(entry)
        finally:
            if task is not None:
                dialog_tasks.discard(task)

    page.on("dialog", _handle_dialog)

    def _handle_crash(_page: Any = None) -> None:
        dialog_log.append({"type": "crash", "message": "⚠ Page crashed"})

    page.on("crash", _handle_crash)

    return {
        "page": page,
        "console_messages": console_messages,
        "dialog_log": dialog_log,
        "_console_handler": _capture_console,
        "_dialog_handler": _handle_dialog,
        "_crash_handler": _handle_crash,
        "_dialog_tasks": dialog_tasks,
    }
