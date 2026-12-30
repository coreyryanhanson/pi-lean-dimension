/**
 * Playwright Plugin Base — shared abstract base for Playwright-based browser backends.
 *
 * Implements the full BrowserPlugin interface using Playwright. Subclasses
 * parameterize engine, user-agent, launch args, and capabilities.
 *
 * Architecture:
 * - All interaction logic (navigate, snapshot, click, type, scroll, etc.) lives here.
 * - Subclasses are thin: ~30 lines overriding name, capabilities, userAgent,
 *   and launchBrowser().
 * - UA capture (probe-then-cache at lazy browser init) is opt-in via captureUserAgent.
 * - Launch errors are wrapped with engine-specific install hints.
 */

import type { Browser, BrowserContext, Locator, Page } from "playwright";
import {
	parseSnapshot,
	buildLocator,
	type AriaCachedNode,
} from "../../core/shared/accessibility-tree.js";
import {
	getDialogLog,
	installDialogHandlers,
	getConsoleLog as getRawConsoleLog,
	clearConsoleLog,
	clearDialogLog,
} from "../../core/shared/browser-events.js";
import {
	checkBotErrorMessage,
	checkPage,
} from "../../core/shared/bot-detection.js";
import { waitForNavigationSettle } from "../../core/shared/nav-settle.js";
import { NAV_SETTLE } from "../../core/shared/browser-data.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { INSTALL_HINT, reportPluginDisconnect } from "../../core/plugin-api.js";
import type {
	BrowserPlugin,
	PluginCapabilities,
	DialogEvent,
	NavigateResult,
	PluginNavigateOptions,
	PluginStorageState,
	SnapshotResult,
	InteractionResult,
	ScreenshotResult,
	ConsoleMessagesResult,
	EvaluateResult,
	ResultBase,
	Cookie,
	CookieResult,
	ClearCookiesOptions,
} from "../../core/plugin-api.js";

// ─── Types ────────────────────────────────────────────────────────

/** A per-context record: BrowserContext + Page. */
type PageEntry = {
	context: BrowserContext;
	page: Page;
};

// ─── PlaywrightPluginBase ─────────────────────────────────────────

/**
 * Thrown when the browser executable is missing. Carries the engine-specific
 * install hint as its message; navigate() tags the failure result with
 * `errorKind: "not-installed"` so the tool layer can offer /web install
 * without string-sniffing the error text.
 */
class InstallError extends Error {}

const NAVIGATION_CANCELLED_MESSAGE = "Navigation cancelled.";

export abstract class PlaywrightPluginBase implements BrowserPlugin {
	// ── Subclass contract ──────────────────────────────────────

	/** Unique stable identifier (e.g. "chromium", "firefox") */
	abstract readonly name: string;

	abstract readonly capabilities: PluginCapabilities;

	/**
	 * User-agent for new contexts. Shipped launch backends override this with
	 * a hardcoded fallback string (used when `captureUserAgent` is false, or
	 * as fallback when dynamic capture fails). The default is undefined: the
	 * browser's own honest user-agent and client hints pass through unchanged
	 * — forcing any string over them would make navigator.userAgent diverge
	 * from the same browser's own Sec-CH-UA/userAgentData, a one-request bot
	 * tell. Attach backends rely on that default.
	 */
	protected get userAgent(): string | undefined {
		return undefined;
	}

	/**
	 * Launch a Playwright browser instance with engine-specific args.
	 * Called once at lazy init. Must return a connected Browser.
	 * Implementations should use `chromium.launch()` or `firefox.launch()`.
	 */
	protected abstract launchBrowser(): Promise<Browser>;

	/**
	 * Install hint, shown when the browser executable is not installed.
	 * Defaults to the shared `INSTALL_HINT`; override for a backend-specific
	 * message.
	 */
	protected get installHint(): string {
		return INSTALL_HINT;
	}

	/**
	 * Set to true to enable UA probe-then-cache at lazy browser init.
	 * When true, the base class opens about:blank, reads navigator.userAgent,
	 * and caches the result for all subsequent contexts.
	 * Chromium keeps this false (uses hardcoded UA).
	 */
	protected readonly captureUserAgent: boolean = false;

	/**
	 * Set to true to grant Chrome's Local Network Access permission on every
	 * new context (Chrome 138+ gates public -> localhost fetches behind a
	 * prompt headless can't answer). Chromium keeps this true.
	 */
	protected readonly localNetworkAccess: boolean = false;

	private readonly _debug = process.env.BROWSER_DEBUG === "1";

	private _log(event: string, data: Record<string, unknown>): void {
		if (this._debug) {
			process.stderr.write(`[browser] ${event}: ${JSON.stringify(data)}\n`);
		}
	}

	/**
	 * Wrap an async operation with automatic success/failure debug logging.
	 * Runs the body, then logs based on the result. Body should catch its own
	 * errors and return `{ success: false, error }` — an uncaught throw skips
	 * the log (but shouldn't happen in normal operation).
	 */
	private async _logOp<T extends { success: boolean; error?: string }>(
		op: string,
		ctx: Record<string, unknown>,
		body: () => Promise<T>,
		getExtra?: (result: T) => Record<string, unknown>,
	): Promise<T> {
		const result = await body();
		if (this._debug) {
			this._log(op, {
				...ctx,
				...(getExtra ? getExtra(result) : {}),
				success: result.success,
				...(result.error ? { error: result.error } : {}),
			});
		}
		return result;
	}

	/** Shared browser instance (lazy-initialised) */
	private _browser: Browser | null = null;

	/**
	 * In-flight lazy init, memoised so concurrent first navigates share one
	 * launch instead of racing duplicate launches (the loser would be an
	 * orphaned browser/connection that cleanupAll never closes). Resolves
	 * to the launched browser.
	 */
	private _browserInit: Promise<Browser> | null = null;

	/** Cached user-agent string after dynamic capture (Firefox) */
	private _cachedUA: string | null = null;

	/**
	 * Per-context + page tracking. Each contextKey owns one BrowserContext;
	 * navigations for the same contextKey reuse it, closed pages are replaced
	 * in place.
	 */
	private _pages = new Map<string, PageEntry>();

	/** Per-task element cache (ref → AriaCachedNode) */
	private _elementCache = new Map<string, Map<string, AriaCachedNode>>();

	/** Per-browser live-instance origin token for disconnect reports. */
	private _browserOrigins = new WeakMap<Browser, string>();

	private _currentOrigin(): string | undefined {
		return this._browser ? this._browserOrigins.get(this._browser) : undefined;
	}

	// ── Lifecycle ───────────────────────────────────────────────

	async init(_config?: Record<string, unknown>): Promise<void> {
		// No config needed — all behavior is hardcoded defaults.
	}

	async cleanupAll(): Promise<void> {
		// Close all pages — each cleanup() handles page + context lifecycle
		// eslint-disable-next-line unicorn/no-useless-spread -- snapshot: cleanup(contextKey) deletes from _pages during iteration
		for (const contextKey of [...this._pages.keys()]) {
			await this.cleanup(contextKey).catch(() => {});
		}

		const browser = this._browser;
		this._clearBrowser();
		if (browser) {
			try {
				await browser.close();
			} catch {
				/* browser may already be closed */
			}
		}
	}

	// ── Internal helpers ───────────────────────────────────────

	/**
	 * Effective user-agent for new contexts.
	 * Returns the cached UA (if captureUserAgent is true and capture succeeded)
	 * or the subclass's override; undefined = omit the option so the browser's
	 * own user-agent passes through.
	 */
	protected get effectiveUserAgent(): string | undefined {
		return this._cachedUA ?? this.userAgent;
	}

	/**
	 * Launch the browser engine with install-error wrapping.
	 * If the executable is missing, re-throws as an InstallError carrying the
	 * engine-specific install hint.
	 */
	private async _launchWithHint(): Promise<Browser> {
		try {
			return await this.launchBrowser();
		} catch (err: unknown) {
			if (
				err instanceof Error &&
				/Executable doesn't exist|browserType\.launch/i.test(err.message)
			) {
				throw new InstallError(this.installHint);
			}
			throw err;
		}
	}

	/**
	 * Drop the shared browser and the init memo together — the two fields
	 * are one invariant, so they are only ever cleared here.
	 */
	private _clearBrowser(): void {
		this._browser = null;
		this._browserInit = null;
	}

	/**
	 * Get the shared browser, launching it at most once (single-flight via
	 * the `_browserInit` memo). Publishing to `_browser` happens here, not
	 * in `_launchAndAttach`, so a launch that a cleanup superseded mid-flight
	 * (memo cleared) is disposed instead of becoming an orphan.
	 */
	private _ensureBrowser(): Promise<Browser> {
		const init = (this._browserInit ??= this._launchAndAttach());
		return init.then((browser) => {
			if (this._browserInit !== init) {
				browser.close().catch(() => {});
				throw new Error("browser launch superseded by cleanup");
			}
			this._browser = browser;
			return browser;
		});
	}

	/**
	 * Launch the shared browser and attach its disconnect recovery.
	 * Publishing to `_browser` is the caller's job (`_ensureBrowser`),
	 * which validates the launch was not superseded by a cleanup. A
	 * failure clears the memo so the next navigate can retry.
	 */
	private async _launchAndAttach(): Promise<Browser> {
		try {
			const browser = await this._launchWithHint();
			const origin = `${this.name}:${randomUUID()}`;
			this._browserOrigins.set(browser, origin);
			let disconnectedDuringLaunch = false;

			// Auto-recover from browser crash/disconnect. On disconnect:
			// report the lost instance through the framework sink, clear
			// caches, and null `_browser` so the next navigate() relaunches
			// via lazy-init (which attaches a fresh handler to the new browser).
			const onDisconnected = () => {
				disconnectedDuringLaunch = true;
				// Identity guard: a stale disconnect event from a previous browser
				// (possible for attach backends that reconnected to a restarted
				// container before the old socket's error processing ran) must not
				// null the live browser or crash its fresh sessions.
				if (this._browser !== browser) return;
				const contextKeys = [...this._pages.keys()];
				for (const contextKey of contextKeys) {
					this._elementCache.delete(contextKey);
				}
				this._pages.clear();
				this._clearBrowser();
				reportPluginDisconnect({
					pluginName: this.name,
					contextKeys,
					origin,
				});
			};
			browser.on("disconnected", onDisconnected);

			// UA capture at first launch (Firefox opt-in)
			if (this.captureUserAgent) {
				await this._captureUA(browser);
			}
			if (disconnectedDuringLaunch) {
				throw new Error("browser disconnected during launch");
			}
			return browser;
		} catch (err: unknown) {
			this._clearBrowser();
			throw err;
		}
	}

	/**
	 * Probe the user-agent from a throwaway about:blank page.
	 * Called once at lazy browser init when `captureUserAgent` is true.
	 * Silently falls back to `this.userAgent` on failure.
	 */
	private async _captureUA(browser: Browser): Promise<void> {
		if (this._cachedUA) return;
		let page: Page | undefined;
		try {
			page = await browser.newPage();
			this._cachedUA = (await page.evaluate(
				() => navigator.userAgent,
			)) as string;
		} catch {
			// Swallow — fallback to this.userAgent
		} finally {
			if (page) await page.close().catch(() => {});
		}
	}

	// ── Context lifecycle ────────────────────────────────────

	/**
	 * Get or create a BrowserContext and Page for a context key.
	 *
	 * A live context for the context key is reused, recreating a closed page
	 * in place. A missing entry creates a fresh context from the framework's
	 * preloaded `storageState`.
	 */
	private async getOrCreateContext(
		contextKey: string,
		options?: Pick<PluginNavigateOptions, "storageState">,
	): Promise<{
		context: BrowserContext;
		page: Page;
		isNew: boolean;
	}> {
		const existing = this._pages.get(contextKey);
		if (existing) {
			if (!this._isPageClosed(existing.page)) {
				return { context: existing.context, page: existing.page, isNew: false };
			}
			let replacedPage: Page | null = null;
			try {
				replacedPage = await existing.context.newPage();
				installDialogHandlers(contextKey, replacedPage);
				this._elementCache.set(contextKey, new Map());
				existing.page = replacedPage;
				return {
					context: existing.context,
					page: replacedPage,
					isNew: false,
				};
			} catch {
				// Context may be gone; clean up any page created above and
				// fall through to a fresh context.
				if (replacedPage) await replacedPage.close().catch(() => {});
			}
			await this.cleanup(contextKey).catch(() => {});
		}

		const context = await this._newBrowserContext(options?.storageState);
		try {
			const page = await context.newPage();
			installDialogHandlers(contextKey, page);
			this._elementCache.set(contextKey, new Map());
			const pageEntry: PageEntry = { context, page };
			this._pages.set(contextKey, pageEntry);
			return { context, page, isNew: true };
		} catch (err: unknown) {
			this._elementCache.delete(contextKey);
			clearDialogLog(contextKey);
			clearConsoleLog(contextKey);
			await context.close().catch(() => {});
			throw err;
		}
	}

	/**
	 * Create a new BrowserContext on the shared browser instance.
	 * Lazily initialises the shared browser if needed.
	 */
	private async _newBrowserContext(
		storageState?: unknown,
	): Promise<BrowserContext> {
		// Lazy-init the shared browser (single-flight: concurrent callers
		// await the same memoised init instead of launching twice)
		const browser = await this._ensureBrowser();

		const contextOptions: Record<string, unknown> = {
			viewport: { width: 1280, height: 720 },
		};
		// undefined (attach backends) omits the option entirely: the browser's
		// own UA + client hints reach the page unmodified.
		const ua = this.effectiveUserAgent;
		if (ua) {
			contextOptions.userAgent = ua;
		}

		// Apply storage state (cookies + localStorage) for profile restoration
		if (storageState !== undefined) {
			contextOptions.storageState = storageState;
		}

		const context = await browser.newContext(contextOptions);

		// Grant LNA context-wide so pages can reach local helper servers
		// (flag-gated: Firefox does not gate localhost fetches today).
		if (this.localNetworkAccess) {
			try {
				await context.grantPermissions(["local-network-access"]);
			} catch (e) {
				// Pre-LNA Chromium: nothing to grant. Logged under BROWSER_DEBUG
				// so the cause is diagnosable.
				this._log("grantLocalNetworkAccess", {
					success: false,
					error: String(e),
				});
			}
		}

		// Start Playwright trace capture if BROWSER_TRACE_DIR is set.
		const traceDir = process.env.BROWSER_TRACE_DIR;
		if (traceDir) {
			try {
				await context.tracing.start({
					screenshots: true,
					snapshots: true,
					sources: true,
				});
			} catch {
				// Best-effort — trace is diagnostic only
			}
		}

		return context;
	}

	private getPage(contextKey: string): Page | undefined {
		return this._pages.get(contextKey)?.page;
	}

	/**
	 * Returns the page for `contextKey` or `null` if there is no active session.
	 * Logs a "No active session" debug event when `op` is provided.
	 */
	private requirePage(contextKey: string, op?: string): Page | null {
		const page = this.getPage(contextKey);
		if (!page && op) {
			this._log(op, {
				contextKey,
				success: false,
				error: "No active session",
			});
		}
		return page ?? null;
	}

	/**
	 * Returns the full page entry (context + page) for `contextKey` or `null`.
	 * Logs a "No active session" debug event when `op` is provided.
	 * Used by cookie/storage methods that also need the BrowserContext.
	 */
	private requireEntry(contextKey: string, op?: string): PageEntry | null {
		const entry = this._pages.get(contextKey);
		if (!entry && op) {
			this._log(op, {
				contextKey,
				success: false,
				error: "No active session",
			});
		}
		return entry ?? null;
	}

	/**
	 * Public interface — returns null when no cache exists (no session yet).
	 * Does NOT auto-create an empty cache.
	 */
	getElementCache(contextKey: string): Map<string, AriaCachedNode> | null {
		return this._elementCache.get(contextKey) ?? null;
	}

	/**
	 * Private internal cache accessor — auto-creates an empty cache on miss
	 * so internal callers (takeSnapshot, etc.) never need null checks.
	 */
	private getOrCreateCache(contextKey: string): Map<string, AriaCachedNode> {
		let cache = this._elementCache.get(contextKey);
		if (!cache) {
			cache = new Map();
			this._elementCache.set(contextKey, cache);
		}
		return cache;
	}

	private async takeSnapshot(
		contextKey: string,
		page: Page,
		signal?: AbortSignal,
	): Promise<{
		snapshot: string;
		elementCount: number;
		dialogEvents: DialogEvent[];
	}> {
		try {
			const snap = await page.ariaSnapshot(
				signal === undefined ? undefined : { signal },
			);
			const parsed = parseSnapshot(snap);

			// Update cache
			const cache = this.getOrCreateCache(contextKey);
			cache.clear();
			for (const [ref, node] of parsed.elements) {
				cache.set(ref, node);
			}

			// Collect recent dialog/crash events (last 10)
			const rawDialogs = getDialogLog(contextKey);
			const dialogEvents = rawDialogs.slice(-10).map((d) => ({
				type: d.type,
				message: d.message,
				...(d.handledAs ? { handledAs: d.handledAs } : {}),
			}));

			return {
				snapshot: parsed.text,
				elementCount: parsed.count,
				dialogEvents,
			};
		} catch {
			return {
				snapshot: "(snapshot not available)",
				elementCount: 0,
				dialogEvents: [],
			};
		}
	}

	/**
	 * Check for bot/anti-automation detection signals via shared utility.
	 *
	 * Checks the page TITLE against specific challenge phrases (avoids
	 * false positives like Wikipedia mentioning "captcha"), and additionally
	 * checks the BODY against high-specificity patterns that are unique to
	 * CDN block pages (Akamai reference IDs, Cloudflare challenge URLs, etc.).
	 */
	private async checkBotDetection(page: Page): Promise<boolean> {
		try {
			const title = await page.title();
			const bodyText: string = await page.evaluate(
				"document.body?.innerText || ''",
			);
			// Also grab raw HTML to check for CAPTCHA widget embed codes.
			const html: string = await page.evaluate(
				"document.documentElement?.innerHTML || ''",
			);
			// checkPage handles all three: title (challenge phrases),
			// body (challenge phrases + CDN patterns), and HTML (CAPTCHA embeds).
			return checkPage(title, bodyText, html);
		} catch {
			return false;
		}
	}

	// ── Navigation & state ──────────────────────────────────────

	private _cancelledNavigateResult(url: string): NavigateResult {
		this._log("navigate", {
			url,
			plugin: this.name,
			success: false,
			botDetected: false,
			elementCount: 0,
			error: NAVIGATION_CANCELLED_MESSAGE,
		});
		return {
			success: false,
			url,
			title: "",
			snapshot: "",
			elementCount: 0,
			botDetected: false,
			error: NAVIGATION_CANCELLED_MESSAGE,
			errorKind: "cancelled",
		};
	}

	private async _gotoWithBudget(
		page: Page,
		url: string,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<void> {
		const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : null;
		let lastError: unknown;
		for (let attempt = 0; attempt < 2; attempt++) {
			let attemptTimeoutMs = timeoutMs;
			if (deadline !== null) {
				const remainingMs = deadline - Date.now();
				if (remainingMs <= 0) {
					throw (
						lastError ?? new Error(`Navigation timed out after ${timeoutMs}ms`)
					);
				}
				attemptTimeoutMs = Math.max(1, remainingMs);
			}
			try {
				await page.goto(url, {
					// "load" instead of "networkidle" so Cloudflare challenge pages
					// finish loading their HTML; "networkidle" hangs on challenge
					// pages that keep polling via XHR.
					waitUntil: "load",
					timeout: attemptTimeoutMs,
					...(signal === undefined ? {} : { signal }),
				});
				return;
			} catch (gotoErr: unknown) {
				if (signal?.aborted) throw gotoErr;
				const message =
					gotoErr instanceof Error ? gotoErr.message : String(gotoErr);
				const isTimeout =
					gotoErr instanceof Error && gotoErr.name === "TimeoutError";
				const isTransient =
					!isTimeout &&
					/net::ERR_|ECONNRESET|ECONNREFUSED|ETIMEDOUT|timeout|Interrupted/i.test(
						message,
					);
				if (!isTransient || attempt > 0) throw gotoErr;
				if (deadline !== null && deadline - Date.now() <= 2_000) throw gotoErr;
				lastError = gotoErr;
				await page.waitForTimeout(2_000);
			}
		}
		throw lastError ?? new Error("Navigation failed");
	}

	async navigate(
		url: string,
		contextKey: string,
		timeoutMs: number = 30_000,
		options?: PluginNavigateOptions,
	): Promise<NavigateResult> {
		const signal = options?.signal;
		if (signal?.aborted) return this._cancelledNavigateResult(url);

		let createdFresh = false;
		const cancelled = async (): Promise<NavigateResult> => {
			if (createdFresh) await this.cleanup(contextKey).catch(() => {});
			return this._cancelledNavigateResult(url);
		};

		try {
			const ctxOpts: Pick<PluginNavigateOptions, "storageState"> = {};
			if (options?.storageState !== undefined)
				ctxOpts.storageState = options.storageState;
			const { page, isNew } = await this.getOrCreateContext(
				contextKey,
				ctxOpts,
			);
			createdFresh = isNew;
			if (signal?.aborted) return await cancelled();

			await this._gotoWithBudget(page, url, timeoutMs, signal);
			if (signal?.aborted) return await cancelled();

			// Wait for dynamic content to settle
			try {
				await page.waitForFunction(NAV_SETTLE.domStabilizationJs, {
					timeout: NAV_SETTLE.navTimeoutMs,
					...(signal === undefined ? {} : { signal }),
				});
			} catch {
				if (signal?.aborted) return await cancelled();
				// Stabilization timed out — proceed with whatever is rendered
			}
			if (signal?.aborted) return await cancelled();

			// Check for bot detection (Cloudflare, etc.) — AFTER DOM stabilizes
			// so JS-injected challenge content is present when we check.
			const botDetected = await this.checkBotDetection(page);
			if (signal?.aborted) return await cancelled();

			const title = await page.title();
			if (signal?.aborted) return await cancelled();

			// Take accessibility snapshot + collect dialog events
			const {
				snapshot: snapshotText,
				elementCount,
				dialogEvents,
			} = await this.takeSnapshot(contextKey, page, signal);
			if (signal?.aborted) return await cancelled();

			this._log("navigate", {
				url: page.url(),
				plugin: this.name,
				success: true,
				botDetected: botDetected ?? false,
				elementCount,
			});

			const origin = this._currentOrigin();
			return {
				success: true,
				url: page.url(),
				title,
				snapshot: snapshotText,
				elementCount,
				botDetected,
				dialogEvents,
				...(origin === undefined ? {} : { origin }),
			};
		} catch (err: unknown) {
			if (signal?.aborted) return await cancelled();
			const msg = err instanceof Error ? err.message : String(err);

			// Try to check page content even on error — challenge pages may have
			// loaded their HTML before the timeout.  Without this, Cloudflare
			// challenges that hang on "load" (rare) or other failures silently
			// swallow the bot-detection signal.
			let pageBotDetected = false;
			try {
				const currentPage = this.getPage(contextKey);
				if (currentPage) {
					pageBotDetected = await this.checkBotDetection(currentPage);
				}
			} catch {
				// page may not exist
			}

			const botDetected = pageBotDetected || checkBotErrorMessage(msg);

			this._log("navigate", {
				url,
				plugin: this.name,
				success: false,
				botDetected: botDetected ?? false,
				elementCount: 0,
				error: msg,
			});

			return {
				success: false,
				url,
				title: "",
				snapshot: "",
				elementCount: 0,
				botDetected,
				error: msg,
				...(err instanceof InstallError
					? { errorKind: "not-installed" as const }
					: {}),
			};
		}
	}

	private _isPageClosed(page: Page): boolean {
		try {
			return typeof page.isClosed === "function" ? page.isClosed() : false;
		} catch {
			return false;
		}
	}

	async snapshot(contextKey: string): Promise<SnapshotResult> {
		const entry = this._pages.get(contextKey);
		if (!entry) {
			this._log("snapshot", {
				contextKey,
				success: false,
				error: "No active session",
			});
			return {
				success: false,
				snapshot: "",
				elementCount: 0,
				error: "No active session",
				errorKind: "context-gone",
			};
		}
		const { page } = entry;
		if (this._isPageClosed(page)) {
			return {
				success: false,
				snapshot: "",
				elementCount: 0,
				error: "Page is closed.",
				errorKind: "page-closed",
			};
		}

		return this._logOp(
			"snapshot",
			{ contextKey },
			async () => {
				try {
					const {
						snapshot: snapText,
						elementCount,
						dialogEvents,
					} = await this.takeSnapshot(contextKey, page);
					const title = await page.title();
					return {
						success: true,
						snapshot: snapText,
						elementCount,
						dialogEvents,
						url: page.url(),
						title,
					};
				} catch (err: unknown) {
					const errorKind = this._isPageClosed(page)
						? ("page-closed" as const)
						: this._pages.get(contextKey) === entry
							? undefined
							: ("context-gone" as const);
					return {
						success: false,
						snapshot: "",
						elementCount: 0,
						error: err instanceof Error ? err.message : String(err),
						...(errorKind === undefined ? {} : { errorKind }),
					};
				}
			},
			(r) => ({
				elementCount: r.elementCount,
				dialogEvents: r.dialogEvents?.length ?? 0,
				fingerprint: r.snapshot.slice(0, 16),
			}),
		);
	}

	/**
	 * Resolve a @ref to its page + locator, or return a failed InteractionResult.
	 * Handles the shared session/cache/locator preamble for interaction tools.
	 */
	private _resolveLocator(
		contextKey: string,
		ref: string,
		op: string,
	):
		| { page: Page; locator: Locator; node: AriaCachedNode }
		| InteractionResult {
		const page = this.requirePage(contextKey, op);
		if (!page) {
			return { success: false, error: "No active session" };
		}

		const key = ref.startsWith("@") ? ref.slice(1) : ref;
		const node = this.getOrCreateCache(contextKey).get(key);

		if (!node) {
			this._log(op, {
				contextKey,
				ref,
				role: "(none)",
				name: "(none)",
				result: "fail",
				error: `Element ${ref} not found in accessibility tree`,
			});
			return {
				success: false,
				error: `Element ${ref} not found in accessibility tree. Refresh with browser-snapshot first.`,
			};
		}

		const locator = buildLocator(page, node);
		if (!locator) {
			this._log(op, {
				contextKey,
				ref,
				role: node.role,
				name: node.name,
				result: "fail",
				error: `Could not build locator (role: ${node.role})`,
			});
			return {
				success: false,
				error: `Could not build locator for ${ref} (role: ${node.role})`,
			};
		}

		return { page, locator, node };
	}

	// ── Interaction ────────────────────────────────────────────

	async click(contextKey: string, ref: string): Promise<InteractionResult> {
		const resolved = this._resolveLocator(contextKey, ref, "click");
		if (!("page" in resolved)) {
			return resolved;
		}
		const { page, locator, node } = resolved;

		return this._logOp(
			"click",
			{ contextKey, ref, role: node.role, name: node.name },
			async () => {
				try {
					const urlBefore = page.url();
					await locator.click({ timeout: 5000 });

					// Wait for potential navigation to settle
					const { navigated: _navigated } = await waitForNavigationSettle(
						page,
						urlBefore,
					);

					const newUrl = page.url();
					const newTitle = await page.title();

					// Auto-snapshot
					const snapResult = await this.takeSnapshot(contextKey, page);

					return {
						success: true,
						newUrl,
						newTitle,
						snapshot: snapResult.snapshot,
						elementCount: snapResult.elementCount,
						dialogEvents: snapResult.dialogEvents,
					};
				} catch (err: unknown) {
					return {
						success: false,
						error: `Click failed: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
			},
		);
	}

	async type(
		contextKey: string,
		ref: string,
		text: string,
	): Promise<InteractionResult> {
		const resolved = this._resolveLocator(contextKey, ref, "type");
		if (!("page" in resolved)) {
			return resolved;
		}
		const { page, locator, node } = resolved;

		return this._logOp(
			"type",
			{ contextKey, ref, role: node.role, name: node.name },
			async () => {
				try {
					await locator.click({ timeout: 5000 }); // Focus first
					await locator.fill(text);

					// Auto-snapshot
					const snapResult = await this.takeSnapshot(contextKey, page);

					return {
						success: true,
						snapshot: snapResult.snapshot,
						elementCount: snapResult.elementCount,
						dialogEvents: snapResult.dialogEvents,
					};
				} catch (err: unknown) {
					return {
						success: false,
						error: `Type failed: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
			},
			(r) => ({ elementCount: r.elementCount }),
		);
	}

	async scroll(
		contextKey: string,
		direction: "up" | "down",
	): Promise<InteractionResult> {
		const page = this.requirePage(contextKey, "scroll");
		if (!page) {
			return { success: false, error: "No active session" };
		}

		return this._logOp(
			"scroll",
			{ contextKey, direction },
			async () => {
				try {
					const delta = direction === "down" ? 800 : -800;
					await page.evaluate(
						`window.scrollBy({ top: ${delta}, behavior: "smooth" })`,
					);
					await page.waitForTimeout(200);

					const snapResult = await this.takeSnapshot(contextKey, page);

					return {
						success: true,
						snapshot: snapResult.snapshot,
						elementCount: snapResult.elementCount,
						dialogEvents: snapResult.dialogEvents,
					};
				} catch (err: unknown) {
					return {
						success: false,
						error: `Scroll failed: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
			},
			(r) => ({ elementCount: r.elementCount }),
		);
	}

	async goBack(contextKey: string): Promise<InteractionResult> {
		const page = this.requirePage(contextKey, "goBack");
		if (!page) {
			return { success: false, error: "No active session" };
		}

		return this._logOp(
			"goBack",
			{ contextKey },
			async () => {
				try {
					await page.goBack({ waitUntil: "networkidle" });
					await page.waitForTimeout(300);

					const newUrl = page.url();
					const newTitle = await page.title();

					const snapResult = await this.takeSnapshot(contextKey, page);

					return {
						success: true,
						newUrl,
						newTitle,
						snapshot: snapResult.snapshot,
						elementCount: snapResult.elementCount,
						dialogEvents: snapResult.dialogEvents,
					};
				} catch (err: unknown) {
					return {
						success: false,
						error: `GoBack failed: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
			},
			(r) => ({ elementCount: r.elementCount }),
		);
	}

	async press(contextKey: string, key: string): Promise<InteractionResult> {
		const page = this.requirePage(contextKey, "press");
		if (!page) {
			return { success: false, error: "No active session" };
		}

		return this._logOp(
			"press",
			{ contextKey, key },
			async () => {
				try {
					const urlBefore = page.url();
					await page.keyboard.press(key);

					// Wait for potential navigation to settle.
					// Shorter nav timeout since Enter-on-link nav is typically fast.
					const { navigated: _navigated } = await waitForNavigationSettle(
						page,
						urlBefore,
						{
							navTimeoutMs: 3000,
						},
					);

					const newUrl = page.url();
					const newTitle = await page.title();

					const snapResult = await this.takeSnapshot(contextKey, page);

					return {
						success: true,
						newUrl,
						newTitle,
						snapshot: snapResult.snapshot,
						elementCount: snapResult.elementCount,
						dialogEvents: snapResult.dialogEvents,
					};
				} catch (err: unknown) {
					return {
						success: false,
						error: `Press failed: ${err instanceof Error ? err.message : String(err)}`,
					};
				}
			},
			(r) => ({ elementCount: r.elementCount }),
		);
	}

	// ── Media ──────────────────────────────────────────────────

	async screenshot(
		contextKey: string,
		options?: { fullPage?: boolean },
	): Promise<ScreenshotResult> {
		const page = this.requirePage(contextKey);
		if (!page) {
			return { success: false, dataUri: "", error: "No active session" };
		}

		try {
			const buffer = await page.screenshot({
				type: "jpeg",
				quality: 80,
				fullPage: options?.fullPage ?? false,
			});
			const base64 = buffer.toString("base64");
			const dataUri = `data:image/jpeg;base64,${base64}`;

			return { success: true, dataUri };
		} catch (err: unknown) {
			return {
				success: false,
				dataUri: "",
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	// ── Console & eval ─────────────────────────────────────────

	async getConsoleMessages(contextKey: string): Promise<ConsoleMessagesResult> {
		const raw = getRawConsoleLog(contextKey);
		return {
			success: true,
			messages: raw.map((c) => ({ type: c.type, text: c.text })),
		};
	}

	async clearConsole(contextKey: string): Promise<void> {
		clearConsoleLog(contextKey);
	}

	async evaluate(
		contextKey: string,
		expression: string,
		_readOnly?: boolean,
	): Promise<EvaluateResult> {
		const page = this.requirePage(contextKey);
		if (!page) {
			return { success: false, error: "No active session" };
		}

		try {
			const result = await page.evaluate(expression);
			return { success: true, result };
		} catch (err: unknown) {
			return {
				success: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	// ── Session liveness probe ────────────────────────────

	/**
	 * Synchronous liveness probe (BrowserPlugin contract): a plain
	 * field read off `_pages` — entry presence is the signal, matching
	 * the Python adapter's `_pages.has` + process check. A closed page
	 * deliberately does NOT demote the probe: the entry (and its
	 * context, the thing the cookie API reads) survives the page until
	 * cleanup or re-navigate, and under-reporting a live jar lets a
	 * later save revive cookies a destructive command cleared. The
	 * entry is deleted by cleanup and cleared on browser disconnect.
	 * Never an RPC, so it cannot disturb a live session or respawn a
	 * dead one.
	 */
	hasLiveContext(contextKey: string): boolean {
		return this._pages.has(contextKey);
	}

	// ── Cookies & storage state ───────────────────────────────

	async exportStorageState(
		contextKey: string,
	): Promise<PluginStorageState | undefined> {
		const entry = this._pages.get(contextKey);
		if (!entry) return undefined;
		return entry.context.storageState();
	}

	async getCookies(contextKey: string, urls?: string[]): Promise<CookieResult> {
		const entry = this.requireEntry(contextKey, "getCookies");
		if (!entry) {
			return { success: false, cookies: [], error: "No active session" };
		}

		return this._logOp(
			"getCookies",
			{ contextKey },
			async () => {
				try {
					const cookies = await entry.context.cookies(urls);
					return { success: true, cookies };
				} catch (err: unknown) {
					return {
						success: false,
						cookies: [],
						error: err instanceof Error ? err.message : String(err),
					};
				}
			},
			(r) => ({ count: r.cookies.length }),
		);
	}

	async addCookies(contextKey: string, cookies: Cookie[]): Promise<ResultBase> {
		const entry = this.requireEntry(contextKey, "addCookies");
		if (!entry) {
			return { success: false, error: "No active session" };
		}

		return this._logOp("addCookies", { contextKey }, async () => {
			try {
				await entry.context.addCookies(cookies);
				return { success: true };
			} catch (err: unknown) {
				return {
					success: false,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		});
	}

	async clearCookies(
		contextKey: string,
		options?: ClearCookiesOptions,
	): Promise<ResultBase> {
		const entry = this.requireEntry(contextKey, "clearCookies");
		if (!entry) {
			return { success: false, error: "No active session" };
		}

		return this._logOp("clearCookies", { contextKey }, async () => {
			try {
				await entry.context.clearCookies({
					// Exact-match contract: presence, not truthiness — an empty-string
					// filter matches cookies whose field is "" and must not widen.
					...(options?.name === undefined ? {} : { name: options.name }),
					...(options?.domain === undefined ? {} : { domain: options.domain }),
					...(options?.path === undefined ? {} : { path: options.path }),
				});
				return { success: true };
			} catch (err: unknown) {
				return {
					success: false,
					error: err instanceof Error ? err.message : String(err),
				};
			}
		});
	}

	// ── Per-context cleanup ────────────────────────────────────

	async cleanup(contextKey: string): Promise<void> {
		const entry = this._pages.get(contextKey);
		if (!entry) return;

		const { context, page } = entry;

		// ── Tracing: stop before closing (if enabled) ────────────────
		const traceDir = process.env.BROWSER_TRACE_DIR;
		if (traceDir) {
			try {
				mkdirSync(traceDir, { recursive: true });
				await context.tracing.stop({
					path: join(traceDir, `trace-${contextKey}-${Date.now()}.zip`),
				});
				this._log("tracing", {
					contextKey,
					action: "stop",
					dir: traceDir,
				});
			} catch {
				// Best-effort — trace is diagnostic only
			}
		}

		// ── Close page + context (always — no ref-counting) ──────────
		try {
			await page.close();
		} catch {
			/* page may already be closed */
		}
		try {
			await context.close();
		} catch {
			/* context may already be closed */
		}
		this._pages.delete(contextKey);
		this._elementCache.delete(contextKey);
		clearDialogLog(contextKey);
		clearConsoleLog(contextKey);
	}
}
