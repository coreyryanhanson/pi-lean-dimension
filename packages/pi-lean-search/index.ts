/**
 * pi-lean-search — SearXNG search extension for Pi.
 *
 * Registers the `web-search` tool and a `/searxng-status` diagnostic command.
 * Manages the `search` status bar slot with health-colored glyphs.
 *
 * Owns the `pi-lean-dimension.search` toolset:
 *   ● searxng  (accent/blue)    — healthy and reachable
 *   ● searxng  (warning/yellow)  — server up but pipeline degraded
 *   ● searxng  (error/red)      — unreachable
 *   ○ searxng                    — search tools off
 *
 * Co-activation with the web workflow is portal-owned: `/web on|off|learn`
 * batches the search toolset id directly. Search is independently togglable
 * via /tbox and focus.
 */

import type {
	ExtensionAPI,
	ExtensionContext,
	ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { defineToolset, TOOLSET_EVENTS } from "pi-tool-masking";
import type { ToolsetSpec, ToolsetChangedEvent } from "pi-tool-masking";
import { readSearxngUrl } from "./search-config.js";
import { webSearchTool, normalizeBaseUrl } from "./web-search-tool.js";

// ─── Toolset spec ────────────────────────────────────────────────

const SEARCH_WEB_SPEC: ToolsetSpec = {
	id: "pi-lean-dimension.search",
	names: new Set(["web-search"]),
	persistKey: "toolset-state:pi-lean-dimension.search",
	defaultEnabled: true,
};

// ─── Module-level state ──────────────────────────────────────────

/** Cached SearXNG URL (read once at startup, stable mid-session). */
let _searxngUrl: string | undefined;

/** Last known pi-lean-dimension.search enabled state (updated by library events). */
let _lastSearchEnabled = true;

/** Last known health state: true=healthy, false=unreachable, null=unconfigured. */
let _lastHealth: boolean | null = null;

/** Whether the search pipeline is degraded (server up, aggregation broken). */
let _lastDegraded = false;

/** Cached ExtensionContext for event-driven glyph rendering. */
let _lastCtx: ExtensionContext | null = null;

/** Unsubscribers for the factory-time glyph-sync listeners — pi re-invokes
 *  the cached extension factory per load pass, so these are re-registered
 *  each time and torn down in the factory prologue / session_shutdown to avoid
 *  stacking duplicate listeners on the shared event bus. */
let _offSync: (() => void)[] = [];

// ─── Health probes ───────────────────────────────────────────────

/**
 * Shared probe — fetch a URL with a timeout, report reachability.
 * With `parseJson`, additionally require the body to parse as JSON
 * (full-pipeline check: triggers SearXNG upstream aggregation, slower).
 */
async function probe(
	url: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	opts?: { parseJson?: boolean },
): Promise<boolean> {
	try {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

		let res: Response;
		try {
			const mergedSignal = signal
				? AbortSignal.any([signal, controller.signal])
				: controller.signal;
			const init: RequestInit = { signal: mergedSignal };
			if (opts?.parseJson) init.headers = { Accept: "application/json" };
			res = await fetch(url, init);
		} finally {
			clearTimeout(timeoutId);
		}

		if (!res.ok) return false;
		if (!opts?.parseJson) return true;
		const text = await res.text();
		if (!text) return false;
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

/** Lightweight server probe — `/healthz`, HTTP response only. */
function checkServerReachable(url: string, signal?: AbortSignal) {
	return probe(`${normalizeBaseUrl(url)}/healthz`, 2000, signal);
}

/** Full-pipeline probe — `/search?q=ping&format=json`, JSON body required. */
function checkSearchReachable(url: string, signal?: AbortSignal) {
	return probe(
		`${normalizeBaseUrl(url)}/search?q=ping&format=json`,
		5000,
		signal,
		{ parseJson: true },
	);
}

// ─── Status slot helpers ─────────────────────────────────────────

/**
 * Normalize the SearXNG URL for display (strip protocol prefix for brevity).
 */
function displayUrl(url: string): string {
	return url.replace(/^https?:\/\//, "");
}

/**
 * Render the `search` status slot based on toolset state + health.
 *
 *   pi-lean-dimension.search off         → ○ searxng
 *   pi-lean-dimension.search on + healthy → ● searxng (accent/blue)
 *   pi-lean-dimension.search on + degraded → ● searxng (warning/yellow)
 *   pi-lean-dimension.search on + unreachable → ● searxng (error/red)
 *   unconfigured           → (clear slot)
 */
function renderSearchGlyph(ctx: {
	ui: {
		setStatus: (key: string, label: string) => void;
		theme: { fg: (c: ThemeColor, t: string) => string };
	};
}): void {
	const safeSetStatus = (text: string) => {
		try {
			ctx.ui.setStatus("search", text);
		} catch {
			/* ctx.ui may be unavailable */
		}
	};

	// Unconfigured — clear slot entirely
	if (_lastHealth === null) {
		safeSetStatus("");
		return;
	}

	// pi-lean-dimension.search disabled — show off state
	if (!_lastSearchEnabled) {
		safeSetStatus("○ searxng");
		return;
	}

	// pi-lean-dimension.search enabled — show health-colored glyph
	if (!_lastHealth) {
		safeSetStatus(ctx.ui.theme.fg("error", "●") + " searxng");
		return;
	}
	if (_lastDegraded) {
		safeSetStatus(ctx.ui.theme.fg("warning", "●") + " searxng");
		return;
	}
	safeSetStatus(ctx.ui.theme.fg("accent", "●") + " searxng");
}

// ─── Test helpers ─────────────────────────────────────────────────

/** @internal Reset cached state to defaults (test helper). */
function _resetStateForTest(): void {
	_lastSearchEnabled = true;
	_lastHealth = null;
	_lastDegraded = false;
	_lastCtx = null;
}

export { _resetStateForTest };

// ─── Extension entry point ───────────────────────────────────────

export default function (pi: ExtensionAPI) {
	// --- Ensure idempotent re-invocation ----------------------------
	// pi reuses the cached extension factory on /resume (same cwd),
	// which re-invokes this function with the same module-level
	// singletons.
	for (const off of _offSync) off();
	_offSync = [];

	// ── Register the web-search tool ─────────────────────────
	pi.registerTool(webSearchTool);

	// ── Define the pi-lean-dimension.search toolset ───────────
	// Registers restore handler on session_start / session_tree.
	defineToolset(pi, SEARCH_WEB_SPEC);

	// ── Keep cached state in sync with library events ────────
	// Glyph cache only — display re-render, not actuation. Co-activation
	// lives in portal's /web command (it batches this toolset id directly).
	const syncSearchState = (data: unknown) => {
		const event = data as ToolsetChangedEvent;
		if (event.id === "pi-lean-dimension.search") {
			_lastSearchEnabled = event.enabled;
			if (_lastCtx) renderSearchGlyph(_lastCtx);
		}
	};
	_offSync = [
		pi.events.on(TOOLSET_EVENTS.changed, syncSearchState),
		pi.events.on(TOOLSET_EVENTS.restored, syncSearchState),
	];

	// ── Session start: health probe + glyph ──────────────────
	pi.on("session_start", async (event, ctx) => {
		_lastCtx = ctx;

		// Re-read config in case it changed between sessions
		_searxngUrl = readSearxngUrl();

		if (!_searxngUrl) {
			_lastHealth = null;
			renderSearchGlyph(ctx);
			// Discoverability hint only on Pi process boot — not on /new,
			// /resume, or /fork, where it would be repeated noise.
			if (event.reason === "startup") {
				ctx.ui.notify(
					"SearXNG is not configured (set `searxng.url` in settings.json) — " +
						"web-search is disabled. Run /searxng-status after configuring.",
					"warning",
				);
			}
			return;
		}

		// Note: by now the library's restore handler has already
		// fired (registered by defineToolset), so _lastSearchEnabled
		// reflects the restored toolset state.

		const reachable = await checkServerReachable(
			_searxngUrl,
			ctx.signal ?? undefined,
		);
		_lastHealth = reachable;
		_lastDegraded = false;

		if (reachable) {
			ctx.ui.notify(
				`🔍 SearXNG at ${displayUrl(_searxngUrl)} is available`,
				"info",
			);
		} else {
			ctx.ui.notify(
				`⚠ SearXNG at ${displayUrl(_searxngUrl)} is unreachable. ` +
					"Web search will degrade gracefully with error messages.",
				"warning",
			);
		}

		renderSearchGlyph(ctx);
	});

	// ── Session tree: re-render with cached state ────────────
	pi.on("session_tree", async (_event, ctx) => {
		_lastCtx = ctx;
		renderSearchGlyph(ctx);
	});

	// ── Session shutdown: clean up ───────────────────────────
	pi.on("session_shutdown", async (_event, ctx) => {
		for (const off of _offSync) off();
		_offSync = [];
		_lastCtx = null;
		try {
			ctx?.ui?.setStatus?.("search", "");
		} catch {
			// ctx.ui may not be available during shutdown
		}
	});

	// ── Manual status check command ──────────────────────────
	pi.registerCommand("searxng-status", {
		description:
			"Test the full SearXNG search pipeline (server + aggregation) " +
			"and update the status bar. Use when web-search returns " +
			"errors or when you've just started/restarted SearXNG.",
		handler: async (_args, ctx) => {
			_lastCtx = ctx;

			if (!_searxngUrl) {
				ctx.ui.notify(
					"❌ SearXNG is not configured. " +
						"Set `searxng.url` in your Pi settings.json.",
					"error",
				);
				_lastHealth = null;
				renderSearchGlyph(ctx);
				return;
			}

			// Full pipeline probe (slower, triggers aggregation)
			const searchOk = await checkSearchReachable(
				_searxngUrl,
				ctx.signal ?? undefined,
			);

			if (searchOk) {
				_lastHealth = true;
				_lastDegraded = false;
				renderSearchGlyph(ctx);
				ctx.ui.notify(
					`✅ SearXNG search pipeline is working at ${displayUrl(_searxngUrl)}`,
					"info",
				);
				return;
			}

			// Distinguish: server down vs pipeline broken
			const serverOk = await checkServerReachable(
				_searxngUrl,
				ctx.signal ?? undefined,
			);

			if (serverOk) {
				_lastHealth = true;
				_lastDegraded = true;
				renderSearchGlyph(ctx);
				ctx.ui.notify(
					"⚠ SearXNG server is up but the search pipeline " +
						"may be broken (aggregation failed). " +
						"Try /searxng-status again after a moment.",
					"warning",
				);
			} else {
				_lastHealth = false;
				_lastDegraded = false;
				renderSearchGlyph(ctx);
				ctx.ui.notify(
					`❌ SearXNG at ${displayUrl(_searxngUrl)} is not responding. ` +
						"Check that the SearXNG service is running.",
					"error",
				);
			}
		},
	});
}
