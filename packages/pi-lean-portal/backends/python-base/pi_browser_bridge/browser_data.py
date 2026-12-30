"""
Shared data loader for ``browser-data.json``.

Single source of truth that mirrors the TypeScript ``browser-data.ts``
loader.  Opened and validated once at import time, then re-exported
as module-level dicts that the consumers (``bot_detection``,
``accessibility``, ``playwright_base``, ``transport``) import.

Loud failure: missing/corrupt file or missing keys raises RuntimeError
at import time, so both the TS and Python sides fail identically.
"""

import json
import os
from typing import Any

_SHARED_DATA_PATH = os.path.join(
    os.path.dirname(__file__),
    "..",
    "..",
    "..",
    "core",
    "shared",
    "browser-data.json",
)


def _validate_quirks(data: dict[str, Any]) -> None:
    quirks = data["quirks"]
    for key, value in quirks.items():
        expected_type = str if key == "eval_prefix" else bool
        if not isinstance(value, expected_type):
            raise RuntimeError(
                f"[pi-lean-portal] browser-data.json: invalid 'quirks.{key}' "
                f"in {_SHARED_DATA_PATH}"
            )


def _load() -> dict[str, Any]:
    """Open, parse, and validate every expected key in browser-data.json."""
    try:
        with open(_SHARED_DATA_PATH) as f:
            data = json.load(f)
    except Exception as exc:
        raise RuntimeError(
            f"[pi-lean-portal] Failed to load shared browser data from "
            f"{_SHARED_DATA_PATH}: {exc}"
        ) from exc

    if not isinstance(data.get("version"), int) or data["version"] < 1:
        raise RuntimeError(
            f"[pi-lean-portal] browser-data.json has invalid or missing version "
            f"field in {_SHARED_DATA_PATH}"
        )

    # Required sections and their required keys.
    required: dict[str, tuple[str, ...]] = {
        "protocol": ("version", "errorCodes"),
        "quirks": (
            "fingerprint_managed_context",
            "eval_prefix",
            "scroll_via_wheel",
            "skip_default_viewport",
            "skip_networkidle",
            "wrap_mw_eval_in_eval",
            "retry_context_destroyed",
            "csp_safe_readonly_via_init_script",
        ),
        "botSignals": (
            "blockSignals",
            "bodyOnlySignals",
            "bodyOnlyPatterns",
            "htmlSignals",
            "errorKeywords",
        ),
        "accessibility": ("interactiveRoles", "informationalRoles", "roleIcons"),
        "navSettle": (
            "navTimeoutMs",
            "settleTimeoutMs",
            "settleRaceMs",
            "domStabilizationJs",
        ),
    }
    for section, keys in required.items():
        val = data.get(section)
        if not isinstance(val, dict):
            raise RuntimeError(
                f"[pi-lean-portal] browser-data.json: missing '{section}' section "
                f"in {_SHARED_DATA_PATH}"
            )
        for key in keys:
            if key not in val:
                raise RuntimeError(
                    f"[pi-lean-portal] browser-data.json: missing "
                    f"'{section}.{key}' in {_SHARED_DATA_PATH}"
                )

    protocol = data["protocol"]
    if not isinstance(protocol["version"], int) or protocol["version"] < 1:
        raise RuntimeError(
            f"[pi-lean-portal] browser-data.json: invalid 'protocol.version' "
            f"in {_SHARED_DATA_PATH}"
        )
    error_codes = protocol["errorCodes"]
    if not isinstance(error_codes, dict):
        raise RuntimeError(
            f"[pi-lean-portal] browser-data.json: invalid 'protocol.errorCodes' "
            f"in {_SHARED_DATA_PATH}"
        )
    for code_key in (
        "parseError",
        "invalidRequest",
        "methodNotFound",
        "invalidParams",
        "applicationError",
        "timeoutError",
        "sessionError",
        "cancelledError",
        "protocolError",
    ):
        if not isinstance(error_codes.get(code_key), int):
            raise RuntimeError(
                f"[pi-lean-portal] browser-data.json: missing or invalid "
                f"'protocol.errorCodes.{code_key}' in {_SHARED_DATA_PATH}"
            )

    _validate_quirks(data)
    return data


_RAW = _load()

# ─── Section exports (dicts) ─────────────────────────────────────────

PROTOCOL: dict[str, Any] = _RAW["protocol"]
QUIRKS: dict[str, Any] = _RAW["quirks"]
BOT_SIGNALS: dict[str, Any] = _RAW["botSignals"]
ACCESSIBILITY: dict[str, Any] = _RAW["accessibility"]
NAV_SETTLE: dict[str, Any] = _RAW["navSettle"]
