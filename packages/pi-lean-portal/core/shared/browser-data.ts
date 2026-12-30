/**
 * Typed loader for shared browser data (bot-detection signals,
 * accessibility roles/icons, nav-settle constants, protocol constants,
 * quirk defaults).
 *
 * Imports from the sibling JSON file so the same source of truth is
 * available to both TypeScript and Python consumers.  The import
 * assertion ensures the JSON is loaded directly — no runtime path
 * resolution needed, which keeps vitest and the pi runtime happy.
 *
 * @module
 */

import _raw from "./browser-data.json" with { type: "json" };

// ─── Types ─────────────────────────────────────────────────────────────

interface BotSignals {
	blockSignals: string[];
	bodyOnlySignals: string[];
	bodyOnlyPatterns: string[];
	htmlSignals: string[];
	errorKeywords: string[];
}

interface AccessibilityData {
	interactiveRoles: string[];
	informationalRoles: string[];
	roleIcons: Record<string, string>;
}

interface NavSettleData {
	navTimeoutMs: number;
	settleTimeoutMs: number;
	settleRaceMs: number;
	domStabilizationJs: string;
}

interface ProtocolErrorCodes {
	parseError: number;
	invalidRequest: number;
	methodNotFound: number;
	invalidParams: number;
	applicationError: number;
	timeoutError: number;
	sessionError: number;
	cancelledError: number;
	protocolError: number;
}

interface ProtocolData {
	version: number;
	errorCodes: ProtocolErrorCodes;
}

export interface QuirksData {
	fingerprint_managed_context: boolean;
	eval_prefix: string;
	scroll_via_wheel: boolean;
	skip_default_viewport: boolean;
	skip_networkidle: boolean;
	wrap_mw_eval_in_eval: boolean;
	retry_context_destroyed: boolean;
	csp_safe_readonly_via_init_script: boolean;
}

interface BrowserDataFile {
	version: number;
	protocol: ProtocolData;
	quirks: QuirksData;
	botSignals: BotSignals;
	accessibility: AccessibilityData;
	navSettle: NavSettleData;
}

// SAFETY: browser-data.json is the shared schema source validated by the
// Python loader and browser-data tests; TypeScript cannot infer JSON imports.
const _data = _raw as unknown as BrowserDataFile;

// ─── Exports ───────────────────────────────────────────────────────────

export const PROTOCOL: ProtocolData = _data.protocol;
export const QUIRKS: QuirksData = _data.quirks;
export const BOT_SIGNALS: BotSignals = _data.botSignals;
export const ACCESSIBILITY: AccessibilityData = _data.accessibility;
export const NAV_SETTLE: NavSettleData = _data.navSettle;
