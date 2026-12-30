"""
pi_browser_bridge — Shared Python bridge library for pi-lean-portal.
Provides PlaywrightBridge base class for Python browser backends.
"""

from typing import TYPE_CHECKING, Any

from .protocol_runtime import SessionNotFoundError, InvalidParamsError
from .accessibility import (
    AriaCachedNode,
    AriaParseResult,
    parse_snapshot,
    build_locator_args,
    INTERACTIVE_ROLES,
    INFORMATIONAL_ROLES,
)
from .bot_detection import check_bot_detection

if TYPE_CHECKING:
    from .playwright_base import PlaywrightBridge

__all__ = [
    "PlaywrightBridge",
    "SessionNotFoundError",
    "InvalidParamsError",
    "AriaCachedNode",
    "AriaParseResult",
    "parse_snapshot",
    "build_locator_args",
    "INTERACTIVE_ROLES",
    "INFORMATIONAL_ROLES",
    "check_bot_detection",
]


def __getattr__(name: str) -> Any:
    # Deferred so importing transport helpers does not import Playwright.
    if name == "PlaywrightBridge":
        from .playwright_base import PlaywrightBridge

        globals()[name] = PlaywrightBridge
        return PlaywrightBridge
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
