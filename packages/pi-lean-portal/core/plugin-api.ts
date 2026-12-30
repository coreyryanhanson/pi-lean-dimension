/**
 * Plugin Architecture v2 — Core Interface & Unified Result Types
 *
 * This module defines the contract that every interactive browser backend
 * must satisfy.  The required operations map to the registered tools
 * (screenshot is required internally for auto-capture). Lifecycle hooks
 * (init, cleanupAll) are called by the framework.
 *
 * Plugins return **raw results**.  The router is responsible for
 * cross-cutting transformations (truncation, count fields, botDetected
 * warning injection, etc.).
 */

import type { AriaCachedNode } from "./shared/accessibility-tree.js";

// ─── Capabilities ────────────────────────────────────────────────

/**
 * Read-only capabilities that a plugin advertises.  The router uses
 * these to adapt behaviour (e.g. fall back from fullPage to viewport
 * screenshot when unsupported); the plugin contract suite also asserts
 * them as part of the backend validation contract.
 */
export interface PluginCapabilities {
	supportsFullPageScreenshot: boolean;
	supportsJavaScriptEvaluate: boolean;
	/**
	 * Browser engine identity. Not read by the router — this is contract
	 * surface: the plugin contract suite asserts it, and stealth backends
	 * whose engine differs from their name must set it explicitly.
	 */
	engine: "chromium" | "firefox" | "webkit" | string;
	/**
	 * True when the backend attaches to an externally managed browser
	 * (remote container or user-launched endpoint) instead of launching a
	 * local engine binary. Optional: backends that omit it are launch-type.
	 * Read by /web status so the Browsers line stays honest for attach-only
	 * setups (an install hint there would be false advice).
	 */
	attach?: boolean;
}

/** Shared install hint for the shipped backends and the tool-layer notify,
 * so the missing-browser message stays identical everywhere it appears. */
export const INSTALL_HINT =
	"Browser not installed. Run /web install to install it.";

/** Default capabilities matching a full-featured Chromium backend. */
export const DEFAULT_CAPABILITIES: PluginCapabilities = {
	supportsFullPageScreenshot: true,
	supportsJavaScriptEvaluate: true,
	engine: "chromium",
};

// ─── Unified Result Types ─────────────────────────────────────────

/**
 * A JavaScript dialog event (alert, confirm, prompt, beforeunload) that was
 * auto-dismissed by the browser plugin.  Returned as part of navigate,
 * snapshot, and interaction results so the router can surface them to
 * the agent without polluting the accessibility tree text.
 */
export interface DialogEvent {
	/** Event type as reported by the browser (dialog types or "crash") */
	type: string;
	message: string;
	/** How a dialog was handled; absent for non-dialog events like crash */
	handledAs?: "accepted" | "dismissed";
}

/**
 * Base shape shared by all result types.
 * Operations return `{ success: false, error }` for expected failures.
 * They **may throw** for infrastructure failures (process crash, OOM).
 * The router catches throws and normalises them.
 */
export interface ResultBase {
	success: boolean;
	error?: string;
}

/** Raw browser storage state exported by a plugin for framework-owned saving. */
export interface PluginStorageState {
	cookies: unknown[];
	origins: unknown[];
}

/** Options a plugin's navigate receives — one shared definition so all
 *  plugins and the router stay in sync. (Distinct from the router's
 *  tool-facing `NavigateOptions`.) */
export interface PluginNavigateOptions {
	signal?: AbortSignal;
	/** Playwright storage state for profile-based session restoration.
	 *  Applied only when the plugin creates a fresh context; a live context
	 *  reused for the same context key treats its in-memory state as
	 *  authoritative. Profile changes are disposed by the framework before
	 *  navigate, so plugins never own profile identity. */
	storageState?: unknown;
}

export interface NavigateResult extends ResultBase {
	url: string;
	title: string;
	/** Accessibility-tree text with @e refs */
	snapshot: string;
	elementCount: number;
	/** Plugin-internal signal: page may be blocked by bot detection */
	botDetected?: boolean;
	/** Failure classification. Omitted for failures with no specific class. */
	errorKind?: "not-installed" | "cancelled" | "context-gone";
	/** Live-instance token matching the disconnect sink's `origin`; present
	 *  only when the result leaves a live context behind. */
	origin?: string;
	/** Whether a dialog (role="dialog" or role="alertdialog") was detected in the parsed element cache */
	dialogDetected?: boolean;
	/** Auto-dismissed JavaScript dialogs (alert/confirm/prompt) since last navigate */
	dialogEvents?: DialogEvent[];
}

export interface SnapshotResult extends ResultBase {
	/** Accessibility-tree text with @e refs */
	snapshot: string;
	elementCount: number;
	/** Live page URL as reported by the engine (not the last navigation target) */
	url?: string;
	/** Live page title as reported by the engine */
	title?: string;
	/** Failure classification for a closed page or missing session context */
	errorKind?: "page-closed" | "context-gone";
	/** Auto-dismissed JavaScript dialogs (alert/confirm/prompt) since last snapshot */
	dialogEvents?: DialogEvent[];
}

/** Result from interaction tools (click, type, scroll, goBack, press) */
export interface InteractionResult extends ResultBase {
	/** URL after the interaction (if navigation occurred) */
	newUrl?: string;
	/** Title after the interaction (if navigation occurred) */
	newTitle?: string;
	/** Auto-captured snapshot after the interaction */
	snapshot?: string;
	elementCount?: number;
	/** Auto-dismissed JavaScript dialogs since the interaction */
	dialogEvents?: DialogEvent[];
}

export interface ScreenshotResult extends ResultBase {
	/** JPEG data URI of the screenshot */
	dataUri: string;
}

export interface ConsoleMessagesResult extends ResultBase {
	messages: Array<{ type: string; text: string }>;
}

/** Result from evaluate (browser-console JS eval) */
export interface EvaluateResult extends ResultBase {
	result?: unknown;
}

// ─── Disconnect Sink ─────────────────────────────────────────────

/** Lifecycle fact reported by a plugin when a browser or bridge instance is
 *  lost unexpectedly. `origin` is an opaque plugin-scoped token, never reused
 *  for a later instance, matched against `NavigateResult.origin`. */
export interface PluginDisconnectReport {
	pluginName: string;
	contextKeys: string[];
	origin: string;
}

export type PluginDisconnectHandler = (report: PluginDisconnectReport) => void;

let disconnectHandler: PluginDisconnectHandler | null = null;

/** Framework registration point for the single disconnect sink consumer. */
export function registerPluginDisconnectHandler(
	handler: PluginDisconnectHandler | null,
): void {
	disconnectHandler = handler;
}

/** Synchronous, plugin-facing lifecycle sink. No-op until the framework
 *  registers a handler. */
export function reportPluginDisconnect(report: PluginDisconnectReport): void {
	disconnectHandler?.(report);
}

// ─── Cookie & Storage State Types ─────────────────────────────────

/**
 * A single browser cookie, matching Playwright's Cookie shape.
 * Fields are optional to accommodate both directions:
 * - Reading (cookies() output): all fields are always populated
 * - Writing (addCookies() input): domain and path are effectively required
 *   at runtime by Playwright; sameSite defaults to browser policy (Lax).
 */
export interface Cookie {
	name: string;
	value: string;
	domain?: string;
	path?: string;
	/** Unix timestamp in seconds; -1 for session cookies */
	expires?: number;
	httpOnly?: boolean;
	secure?: boolean;
	sameSite?: "Strict" | "Lax" | "None";
}

export interface CookieResult extends ResultBase {
	cookies: Cookie[];
}

/**
 * Options for browser-clearCookies — all fields optional (omit all to clear everything).
 *
 * Filter contract: when present, each field is an exact, case-sensitive match
 * on the cookie's corresponding field, and all provided fields are ANDed
 * together (conjunctive). An empty string is a valid filter value (matches
 * cookies whose field is exactly "") — never treated as "no filter". The
 * match is exact: no substring, glob, or RegExp semantics; in particular a
 * `domain` filter does not match subdomains or dot-blind variants
 * (`example.com` does not match `.example.com`).
 */
export interface ClearCookiesOptions {
	name?: string;
	domain?: string;
	path?: string;
}

// ─── BrowserPlugin Interface ──────────────────────────────────────

/**
 * The contract every interactive browser backend must implement.
 *
 * The 19 required operations plus the optional `init` hook make up
 * the full contract. Lifecycle hooks (init, cleanupAll) are called by
 * the framework, not the agent. Plugin methods take a context key; the
 * framework is the sole writer of session records.
 */
export interface BrowserPlugin {
	// ── Identity ───────────────────────────────────────────────
	/** Unique stable identifier (e.g. "chromium", "camoufox") */
	readonly name: string;

	/** Advertised capabilities — read by the router for adaptation */
	readonly capabilities: PluginCapabilities;

	// ── Lifecycle hooks (framework-triggered) ─────────────────

	/**
	 * Optional one-time initialisation.  Called once at plugin
	 * registration (extension startup).  Receives the `config` bag
	 * from `settings.json`.
	 */
	init?(config?: Record<string, unknown>): Promise<void>;

	/**
	 * Required shutdown hook.  Called on extension shutdown.
	 * Cleans up ALL sessions and resources (browsers, subprocesses, etc.).
	 */
	cleanupAll(): Promise<void>;

	// ── Session liveness ────────

	/**
	 * Required synchronous liveness probe: does `contextKey` hold a running
	 * browser context in this plugin's own process state?  A plain field
	 * read — no RPC, no browser contact — so it cannot respawn a dead
	 * subprocess or disturb a live one.  Backends without process-local
	 * session tracking return false (cookie commands then treat their
	 * sessions as not live and act on saved state).
	 */
	hasLiveContext(contextKey: string): boolean;

	// ── Navigation & state ────────────────────────────────────

	navigate(
		url: string,
		contextKey: string,
		timeoutMs: number,
		options?: PluginNavigateOptions,
	): Promise<NavigateResult>;

	snapshot(contextKey: string): Promise<SnapshotResult>;

	// ── Cookies & storage state ────────────────────────────────

	getCookies(contextKey: string, urls?: string[]): Promise<CookieResult>;

	/**
	 * Export the live context's raw storage state (`{ cookies, origins }`) for
	 * the framework to persist. Returns `undefined` when the task has no live
	 * context or live process; must not spawn a process or launch a browser.
	 * Failures throw so the framework's save path can warn and continue.
	 */
	exportStorageState(
		contextKey: string,
	): Promise<PluginStorageState | undefined>;

	/**
	 * Add cookies to the browser context.
	 * Playwright requires name, value, domain, and path at runtime.
	 */
	addCookies(contextKey: string, cookies: Cookie[]): Promise<ResultBase>;

	/**
	 * Clear cookies from the browser context.
	 * With no options, ALL cookies are cleared (Playwright default).
	 */
	clearCookies(
		contextKey: string,
		options?: ClearCookiesOptions,
	): Promise<ResultBase>;

	// ── Interaction ───────────────────────────────────────────

	click(contextKey: string, ref: string): Promise<InteractionResult>;

	type(
		contextKey: string,
		ref: string,
		text: string,
	): Promise<InteractionResult>;

	scroll(
		contextKey: string,
		direction: "up" | "down",
	): Promise<InteractionResult>;

	goBack(contextKey: string): Promise<InteractionResult>;

	press(contextKey: string, key: string): Promise<InteractionResult>;

	// ── Media ─────────────────────────────────────────────────

	screenshot(
		contextKey: string,
		options?: { fullPage?: boolean },
	): Promise<ScreenshotResult>;

	// ── Console & eval ────────────────────────────────────────

	getConsoleMessages(contextKey: string): Promise<ConsoleMessagesResult>;

	clearConsole(contextKey: string): Promise<void>;

	evaluate(
		contextKey: string,
		expression: string,
		readOnly?: boolean,
	): Promise<EvaluateResult>;

	// ── Element cache access ─────────────────────────────────

	/**
	 * Return the plugin's element cache for the given context key.
	 * Returns null if the context has no cache (navigate or snapshot has not
	 * been called yet).
	 */
	getElementCache(contextKey: string): Map<string, AriaCachedNode> | null;

	// ── Per-context cleanup ───────────────────────────────────

	cleanup(contextKey: string): Promise<void>;
}
