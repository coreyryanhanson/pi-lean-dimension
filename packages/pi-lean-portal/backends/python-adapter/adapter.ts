/**
 * PythonPluginAdapter — TypeScript side of the Python bridge protocol.
 * BrowserPlugin orchestration lives here; handshake policy lives in
 * `handshake.ts`, wire result mapping in `results.ts`, plugin-local context
 * state in `context-registry.ts`, cancellation orchestration in
 * `cancellable-rpc.ts`, process launch assembly in `launch.ts`, and
 * subprocess/JSON-RPC transport and managed startup in `jsonrpc-connection.ts`.
 */

import { existsSync } from "node:fs";

import {
	JsonRpcConnection,
	PythonBridgeError,
	type JsonRpcHandshakeCall,
	type JsonRpcConnectionExit,
	type RpcRequestHandle,
	DEFAULT_TRANSPORT_TIMEOUT_MS,
} from "./jsonrpc-connection.js";
import { BridgeContextRegistry, type PageEntry } from "./context-registry.js";
import {
	mapConsoleMessagesResult,
	mapCookieResult,
	mapEvaluateResult,
	mapInteractionResult,
	mapNavigateResult,
	mapResultBase,
	mapScreenshotResult,
	mapSnapshotResult,
	mapStorageStateResult,
	parseElementCache,
	parseNavigateLiveness,
	toRawRecord,
	type RawInteractionEnvelope,
	type RawNavigateEnvelope,
	type RawSnapshotEnvelope,
} from "./results.js";
import { sendCancellableRpc } from "./cancellable-rpc.js";
import { buildPythonLaunchSpec } from "./launch.js";
import { runBridgeHandshake } from "./handshake.js";

import {
	DEFAULT_CAPABILITIES,
	reportPluginDisconnect,
	type BrowserPlugin,
	type PluginCapabilities,
	type NavigateResult,
	type PluginNavigateOptions,
	type PluginStorageState,
	type SnapshotResult,
	type InteractionResult,
	type ScreenshotResult,
	type ConsoleMessagesResult,
	type EvaluateResult,
	type Cookie,
	type CookieResult,
	type ClearCookiesOptions,
	type ResultBase,
} from "../../core/plugin-api.js";
import type { AriaCachedNode } from "../../core/shared/accessibility-tree.js";
import { PROTOCOL } from "../../core/shared/browser-data.js";
import { EXTRACTOR_SCRIPT } from "../../core/shared/dom-extractor.js";

export { PythonBridgeError };

// ─── Constants ─────────────────────────────────────────────────────────

/** Grace period after sending `shutdown` before force-killing. */
const SHUTDOWN_GRACE_MS = 5_000;

const NAVIGATION_CANCELLED_MESSAGE = "Navigation cancelled.";

// ─── Configuration ────────────────────────────────────────────────────

/** Configuration for a PythonPluginAdapter instance. */
export interface PythonBridgeConfig {
	/** Absolute path to the Python bridge script (required). */
	bridgeScript: string;

	/** Python interpreter path (default: "python3"). */
	pythonPath?: string;

	/** Additional arguments to pass to the Python process. */
	pythonArgs?: string[];

	/**
	 * Advertised capabilities overrides.  Defaults to DEFAULT_CAPABILITIES.
	 */
	capabilities?: Partial<PluginCapabilities>;

	/**
	 * JSON-RPC transport timeout in milliseconds (default: 60 000).
	 * This is the wall-clock limit for waiting for a response from the
	 * bridge.  Operations that accept their own timeout (e.g. navigate)
	 * get `timeoutMs + 10s` as the transport timeout so the bridge has
	 * room to report the timeout itself.
	 */
	transportTimeoutMs?: number;
}

// ─── PythonPluginAdapter ──────────────────────────────────────────────

/**
 * Adapts a Python browser backend (running the `PlaywrightBridge` protocol)
 * to the TypeScript `BrowserPlugin` interface.
 */
export class PythonPluginAdapter implements BrowserPlugin {
	readonly name: string;
	readonly capabilities: PluginCapabilities;

	// ── Transport & per-context state ──────────────────────────
	private readonly _connection: JsonRpcConnection;
	private readonly _registry = new BridgeContextRegistry();
	/** Navigations in flight; disconnected IDs stay remembered until this reaches zero. */
	private _inFlightNavigations = 0;

	// ── Config ─────────────────────────────────────────────────
	private readonly _pythonPath: string;
	private readonly _bridgeScript: string;
	private readonly _pythonArgs: readonly string[];
	private readonly _transportTimeoutMs: number;

	/**
	 * Plugin config dict forwarded to the bridge via the `browser.init` RPC
	 * immediately after the ping handshake.  Populated by `init()` from the
	 * user's `settings.json` `config.config` object (which carries the
	 * `launch` sub-object for stealth backends).  Empty when no config was
	 * provided — the bridge defaults `_plugin_config` to `{}` either way.
	 */
	private _pluginInitConfig: Record<string, unknown> | undefined;

	/**
	 * @param name  Unique plugin identifier (e.g. "chromium-py").
	 * @param config  Bridge configuration.
	 */
	constructor(name: string, config: PythonBridgeConfig) {
		this.name = name;

		// Validate bridge script exists
		if (!config.bridgeScript) {
			throw new Error(
				`PythonPluginAdapter('${name}'): bridgeScript is required`,
			);
		}
		if (!existsSync(config.bridgeScript)) {
			throw new Error(
				`PythonPluginAdapter('${name}'): bridge script not found: ${config.bridgeScript}`,
			);
		}

		this._bridgeScript = config.bridgeScript;
		this._pythonPath = config.pythonPath ?? "python3";
		this._pythonArgs = config.pythonArgs ?? [];
		this._transportTimeoutMs =
			config.transportTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;

		// Merge capabilities
		this.capabilities = {
			...DEFAULT_CAPABILITIES,
			...config.capabilities,
		};

		this._connection = new JsonRpcConnection({
			label: this.name,
			transportTimeoutMs: this._transportTimeoutMs,
			onNotification: (method, params) =>
				this._handleNotification(method, params),
			onExit: (info) => this._handleConnectionExit(info),
			onProcessError: (_error, info) => this._handleConnectionExit(info),
			onForcedStop: (reportDisconnect) =>
				this._handleForcedStop(reportDisconnect),
		});
	}

	// ═════════════════════════════════════════════════════════════════
	//  Lifecycle hooks
	// ═════════════════════════════════════════════════════════════════

	/**
	 * Initialise the adapter.  Does NOT spawn the subprocess or probe the
	 * Python interpreter; spawn failures surface on first use.
	 *
	 * Stores the supplied plugin config dict (the user's `config.config`
	 * from `settings.json`) so it can be forwarded to the bridge via the
	 * `browser.init` RPC immediately after the ping handshake.  This is the
	 * channel that carries stealth launch options (`config.launch`) to the
	 * Python-side bridge.
	 */
	async init(config?: Record<string, unknown>): Promise<void> {
		// Stash the plugin config for the post-ping browser.init RPC.
		this._pluginInitConfig = config;
	}

	/**
	 * Clean up ALL resources.  Closes all pages, then sends ``shutdown`` to the bridge.
	 */
	async cleanupAll(): Promise<void> {
		for (const contextKey of this._registry.contextKeys()) {
			await this.cleanup(contextKey).catch(() => {});
		}
		await this._connection.shutdown(SHUTDOWN_GRACE_MS);
	}

	// ═════════════════════════════════════════════════════════════════
	//  Process management
	// ═════════════════════════════════════════════════════════════════

	/**
	 * Ensure the Python subprocess is running and handshaken.
	 *
	 * Startup concurrency and lifecycle rejection live in
	 * `JsonRpcConnection.ensureStarted`; this method supplies the spawn spec
	 * and the browser-specific handshake policy.
	 */
	private async ensureRunning(): Promise<void> {
		try {
			await this._connection.ensureStarted(
				buildPythonLaunchSpec({
					bridgeScript: this._bridgeScript,
					pythonPath: this._pythonPath,
					pythonArgs: this._pythonArgs,
				}),
				(call) => this._runHandshake(call),
			);
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			throw new Error(`PythonPluginAdapter('${this.name}'): ${message}`);
		}
	}

	/**
	 * Perform the versioned `ping` → `browser.init` handshake against the
	 * freshly spawned process.
	 */
	private _runHandshake(call: JsonRpcHandshakeCall): Promise<void> {
		return runBridgeHandshake(call, {
			name: this.name,
			pluginInitConfig: {
				...this._pluginInitConfig,
				// CSP-safe read-only eval plumbing; backends opt in via
				// PlaywrightBridge._csp_safe_readonly_via_init_script.
				readOnlyExtractorScript: EXTRACTOR_SCRIPT,
			},
		});
	}

	private _handleConnectionExit(info: JsonRpcConnectionExit): void {
		const entries = this._registry.takeAll();

		if (!info.intentional) {
			this._reportDisconnectedEntries(entries);
		}
	}

	private _handleForcedStop(reportDisconnect: boolean): void {
		const entries = this._registry.takeAll();
		if (reportDisconnect) {
			this._reportDisconnectedEntries(entries);
		}
	}

	private _reportDisconnectedEntries(
		entries: Iterable<readonly [string, PageEntry]>,
	): void {
		const byOrigin = new Map<string, string[]>();
		for (const [contextKey, entry] of entries) {
			const contextKeys = byOrigin.get(entry.origin) ?? [];
			contextKeys.push(contextKey);
			byOrigin.set(entry.origin, contextKeys);
		}
		for (const [origin, contextKeys] of byOrigin) {
			reportPluginDisconnect({
				pluginName: this.name,
				contextKeys,
				origin,
			});
		}
	}

	// ═════════════════════════════════════════════════════════════════
	//  JSON-RPC communication
	// ═════════════════════════════════════════════════════════════════

	/**
	 * Direct JSON-RPC call — never spawns or calls ensureRunning, but awaits an
	 * already-in-flight startup so session RPCs queue behind the handshake.
	 *
	 * Used for session-scoped operations (no-spawn) and the test-only
	 * describeQuirks probe after its explicit ensureRunning.
	 */
	private async _directRpcCall(
		method: string,
		params: Record<string, unknown>,
		timeoutMs?: number,
		options: {
			killOnTimeout?: boolean;
			prepare?: (handle: RpcRequestHandle) => void;
		} = {},
	): Promise<unknown> {
		await this._connection.awaitInFlightStartup();
		try {
			return await this._connection.request(method, params, timeoutMs, options);
		} catch (err: unknown) {
			if (
				this._isSessionNotFoundError(err) &&
				typeof params.taskId === "string"
			) {
				this._registry.dropContext(params.taskId);
			}
			throw err;
		}
	}

	private _isSessionNotFoundError(err: unknown): err is PythonBridgeError {
		return (
			err instanceof PythonBridgeError &&
			err.code === PROTOCOL.errorCodes.sessionError
		);
	}

	private _handleNotification(method: string, params: unknown): void {
		if (method !== "browser.event") {
			console.error(
				`[pi-lean-portal] PythonPluginAdapter('${this.name}'): Unknown notification method '${method}'`,
			);
			return;
		}
		if (!params || typeof params !== "object" || Array.isArray(params)) {
			console.error(
				`[pi-lean-portal] PythonPluginAdapter('${this.name}'): Malformed browser.event payload`,
			);
			return;
		}
		const payload = params as Record<string, unknown>;
		if (payload.event !== "disconnected") {
			console.error(
				`[pi-lean-portal] PythonPluginAdapter('${this.name}'): Unknown browser event '${String(payload.event)}'`,
			);
			return;
		}
		const browserId = payload.browserId;
		if (typeof browserId !== "string" || browserId.length === 0) {
			console.error(
				`[pi-lean-portal] PythonPluginAdapter('${this.name}'): Malformed browser.event disconnected payload`,
			);
			return;
		}
		this._handleDisconnectNotification(browserId);
	}

	private _handleDisconnectNotification(browserId: string): void {
		const matched = this._registry.markBrowserDisconnected(
			browserId,
			this._connection.generation,
			this._inFlightNavigations > 0,
		);
		this._reportDisconnectedEntries(matched);
	}

	// ═════════════════════════════════════════════════════════════════
	//  BrowserPlugin: Navigation & state
	// ═════════════════════════════════════════════════════════════════

	async navigate(
		url: string,
		contextKey: string,
		timeoutMs: number = 30_000,
		options?: PluginNavigateOptions,
	): Promise<NavigateResult> {
		const signal = options?.signal;

		// Abort before any persistence or RPC work: never start the bridge.
		if (signal?.aborted) {
			return this._navigateFailure(url, NAVIGATION_CANCELLED_MESSAGE, {
				errorKind: "cancelled",
			});
		}

		this._inFlightNavigations++;
		try {
			const rpcParams: Record<string, unknown> = {
				url,
				taskId: contextKey,
				timeoutMs,
			};
			if (options?.storageState !== undefined) {
				rpcParams.storageState = options.storageState;
			}

			const transportTimeout = timeoutMs + 10_000;
			await this.ensureRunning();
			if (signal?.aborted) {
				return this._navigateFailure(url, NAVIGATION_CANCELLED_MESSAGE, {
					errorKind: "cancelled",
				});
			}

			const outcome = await sendCancellableRpc(
				{
					request: (method, params, rpcTimeoutMs, requestOptions) =>
						this._connection.request(
							method,
							params,
							rpcTimeoutMs,
							requestOptions,
						),
					hasPending: (id) => this._connection.hasPending(id),
					transportTimeoutMs: this._transportTimeoutMs,
				},
				{
					method: "browser.navigate",
					params: rpcParams,
					timeoutMs: transportTimeout,
					signal,
				},
			);
			if (!outcome.ok) {
				return this._handleNavigateError(
					outcome.error,
					url,
					outcome.cancelledBySignal,
				);
			}
			return this._handleNavigateResult(
				outcome.raw,
				url,
				contextKey,
				outcome.cancelledBySignal,
			);
		} catch (err: unknown) {
			return this._handleNavigateError(err, url);
		} finally {
			this._inFlightNavigations--;
			if (this._inFlightNavigations === 0) {
				this._registry.clearDisconnectedBrowserIds();
			}
		}
	}

	private _originFor(browserId: string): string {
		return `${this.name}:${this._connection.generation}:${browserId}`;
	}

	private _navigateFailure(
		url: string,
		error: string,
		options: {
			errorKind?: NavigateResult["errorKind"];
			origin?: string | undefined;
		} = {},
	): NavigateResult {
		const result: NavigateResult = {
			success: false,
			url,
			title: "",
			snapshot: "",
			elementCount: 0,
			error,
		};
		if (options.errorKind !== undefined) result.errorKind = options.errorKind;
		if (options.origin !== undefined) result.origin = options.origin;
		return result;
	}

	private _applyNavigateLiveness(
		contextKey: string,
		browserId: string | undefined,
		sessionLive: boolean,
	): { origin: string | undefined; disconnected: boolean } {
		const generation = this._connection.generation;
		if (
			browserId !== undefined &&
			this._registry.isBrowserDisconnected(browserId, generation)
		) {
			this._registry.dropContext(contextKey);
			return { origin: undefined, disconnected: true };
		}
		if (!sessionLive || browserId === undefined) {
			this._registry.dropContext(contextKey);
			return { origin: undefined, disconnected: false };
		}
		const origin = this._originFor(browserId);
		this._registry.registerPage(contextKey, { browserId, origin });
		return { origin, disconnected: false };
	}

	private _handleNavigateResult(
		result: unknown,
		url: string,
		contextKey: string,
		cancelledBySignal = false,
	): NavigateResult {
		const raw: RawNavigateEnvelope = toRawRecord(result);
		const { browserId, sessionLive } = parseNavigateLiveness(raw);
		const liveness = this._applyNavigateLiveness(
			contextKey,
			browserId,
			sessionLive,
		);
		if (liveness.disconnected) {
			const mapped = mapNavigateResult(raw, url, undefined);
			return this._navigateFailure(
				url,
				mapped.error ?? "Browser disconnected.",
				{ errorKind: "context-gone" },
			);
		}

		if (cancelledBySignal) {
			return this._navigateFailure(url, NAVIGATION_CANCELLED_MESSAGE, {
				errorKind: "cancelled",
				origin: liveness.origin,
			});
		}

		const mapped = mapNavigateResult(raw, url, liveness.origin);
		if (mapped.success && liveness.origin === undefined) {
			return this._navigateFailure(
				url,
				mapped.error ?? "No active session for task.",
				{ errorKind: "context-gone" },
			);
		}
		if (mapped.success) {
			// Populate the local element cache only for a live context.
			this._applyElementCache(contextKey, raw.elements);
		}
		return mapped;
	}

	private _handleNavigateError(
		err: unknown,
		url: string,
		cancelledBySignal = false,
	): NavigateResult {
		const message = err instanceof Error ? err.message : String(err);
		return cancelledBySignal
			? this._navigateFailure(url, NAVIGATION_CANCELLED_MESSAGE, {
					errorKind: "cancelled",
				})
			: this._navigateFailure(url, message);
	}

	async snapshot(contextKey: string): Promise<SnapshotResult> {
		return this._rpcCallTyped(
			"browser.snapshot",
			{ taskId: contextKey },
			(raw) => {
				const rawSnapshot: RawSnapshotEnvelope = raw;
				const result = mapSnapshotResult(rawSnapshot);
				if (result.success) {
					// Populate local element cache from bridge response
					this._applyElementCache(contextKey, rawSnapshot.elements);
				} else if (result.errorKind === "context-gone") {
					this._registry.dropContext(contextKey);
				}
				return result;
			},
			(error) => {
				const result: SnapshotResult = {
					success: false,
					snapshot: "",
					elementCount: 0,
					error,
					dialogEvents: [],
				};
				if (!this._connection.hasLiveProcess()) {
					result.errorKind = "context-gone";
				}
				return result;
			},
		);
	}

	// ═════════════════════════════════════════════════════════════════
	//  BrowserPlugin: Interaction
	// ═════════════════════════════════════════════════════════════════

	async click(contextKey: string, ref: string): Promise<InteractionResult> {
		return this._interactionCall(contextKey, "browser.click", {
			taskId: contextKey,
			ref,
		});
	}

	async type(
		contextKey: string,
		ref: string,
		text: string,
	): Promise<InteractionResult> {
		return this._interactionCall(contextKey, "browser.type", {
			taskId: contextKey,
			ref,
			text,
		});
	}

	async scroll(
		contextKey: string,
		direction: "up" | "down",
	): Promise<InteractionResult> {
		return this._interactionCall(contextKey, "browser.scroll", {
			taskId: contextKey,
			direction,
		});
	}

	async goBack(contextKey: string): Promise<InteractionResult> {
		return this._interactionCall(contextKey, "browser.goBack", {
			taskId: contextKey,
		});
	}

	async press(contextKey: string, key: string): Promise<InteractionResult> {
		return this._interactionCall(contextKey, "browser.press", {
			taskId: contextKey,
			key,
		});
	}

	// ═════════════════════════════════════════════════════════════════
	//  BrowserPlugin: Media
	// ═════════════════════════════════════════════════════════════════

	async screenshot(
		contextKey: string,
		options?: { fullPage?: boolean },
	): Promise<ScreenshotResult> {
		// If capabilities don't support fullPage, never pass it
		const fullPage =
			this.capabilities.supportsFullPageScreenshot &&
			options?.fullPage === true;

		return this._rpcCallTyped(
			"browser.screenshot",
			{ taskId: contextKey, fullPage },
			(raw) => mapScreenshotResult(raw),
			(error) => ({ success: false, dataUri: "", error }),
		);
	}

	// ═════════════════════════════════════════════════════════════════
	//  BrowserPlugin: Console & eval
	// ═════════════════════════════════════════════════════════════════

	async getConsoleMessages(contextKey: string): Promise<ConsoleMessagesResult> {
		return this._rpcCallTyped(
			"browser.getConsoleMessages",
			{ taskId: contextKey },
			(raw) => mapConsoleMessagesResult(raw),
			(error) => ({ success: false, messages: [], error }),
		);
	}

	async clearConsole(contextKey: string): Promise<void> {
		try {
			await this._directRpcCall("browser.clearConsole", {
				taskId: contextKey,
			});
		} catch (err: unknown) {
			// clearConsole is best-effort; swallow the error
			console.error(
				`[pi-lean-portal] PythonPluginAdapter('${this.name}'): clearConsole failed:`,
				err,
			);
		}
	}

	async evaluate(
		contextKey: string,
		expression: string,
		readOnly?: boolean,
	): Promise<EvaluateResult> {
		return this._rpcCallTyped(
			"browser.evaluate",
			readOnly === undefined
				? { taskId: contextKey, expression }
				: { taskId: contextKey, expression, readOnly },
			(raw) => mapEvaluateResult(raw),
			(error) => ({ success: false, error, result: undefined }),
		);
	}

	/**
	 * Synchronous liveness probe (BrowserPlugin contract): plain field
	 * reads — registry page entry plus bridge-process liveness.
	 * No RPC, so it cannot respawn a dead bridge (the `ensureRunning`
	 * path) or trip its kill-on-timeout handler.
	 *
	 * `JsonRpcConnection.hasLiveProcess()` is the authoritative signal: the
	 * process exit handler nulls the process on every exit path, and `kill()`
	 * nulls it too. (`exitCode` alone is not — a signal-killed bridge exits
	 * with `code = null`, leaving the field null on a dead process.)
	 */
	hasLiveContext(contextKey: string): boolean {
		return (
			this._registry.hasPage(contextKey) && this._connection.hasLiveProcess()
		);
	}

	// ═════════════════════════════════════════════════════════════════
	//  BrowserPlugin: Cookies & storage state
	// ═════════════════════════════════════════════════════════════════

	async exportStorageState(
		contextKey: string,
	): Promise<PluginStorageState | undefined> {
		if (!this._registry.hasPage(contextKey)) return undefined;
		if (!this._connection.hasLiveProcess()) return undefined;
		let raw: unknown;
		try {
			raw = await this._directRpcCall("browser.getStorageState", {
				taskId: contextKey,
			});
		} catch (err: unknown) {
			if (this._isSessionNotFoundError(err)) return undefined;
			throw err;
		}
		const result = mapStorageStateResult(toRawRecord(raw));
		if (!result.success) {
			throw new Error("bridge.getStorageState returned failure");
		}
		return { cookies: result.cookies, origins: result.origins };
	}

	async getCookies(contextKey: string, urls?: string[]): Promise<CookieResult> {
		return this._rpcCallTyped(
			"browser.getCookies",
			{ taskId: contextKey, ...(urls ? { urls } : {}) },
			(raw) => mapCookieResult(raw),
			(error) => ({ success: false, cookies: [], error }),
		);
	}

	async addCookies(contextKey: string, cookies: Cookie[]): Promise<ResultBase> {
		return this._rpcCallTyped(
			"browser.addCookies",
			{ taskId: contextKey, cookies },
			(raw) => mapResultBase(raw),
			(error) => ({ success: false, error }),
		);
	}

	async clearCookies(
		contextKey: string,
		options?: ClearCookiesOptions,
	): Promise<ResultBase> {
		return this._rpcCallTyped(
			"browser.clearCookies",
			{
				taskId: contextKey,
				// Exact-match contract: presence, not truthiness — an empty-string
				// filter matches cookies whose field is "" and must not widen.
				...(options?.name === undefined ? {} : { name: options.name }),
				...(options?.domain === undefined ? {} : { domain: options.domain }),
				...(options?.path === undefined ? {} : { path: options.path }),
			},
			(raw) => mapResultBase(raw),
			(error) => ({ success: false, error }),
		);
	}

	// ═════════════════════════════════════════════════════════════════
	//  BrowserPlugin: Per-context cleanup
	// ═════════════════════════════════════════════════════════════════

	async cleanup(contextKey: string): Promise<void> {
		// Clean up local state unconditionally, even when the bridge is dead.
		this._registry.dropContext(contextKey);

		if (!this._connection.hasLiveProcess()) return;

		try {
			await this._directRpcCall("browser.cleanup", {
				taskId: contextKey,
			});
		} catch (err: unknown) {
			console.error(
				`[pi-lean-portal] PythonPluginAdapter('${this.name}'): cleanup failed for context '${contextKey}':`,
				err,
			);
		}
	}

	// ═════════════════════════════════════════════════════════════════
	//  BrowserPlugin: Element cache access
	// ═════════════════════════════════════════════════════════════════

	/**
	 * Return the local element cache for the given task.
	 * Returns null if no cache has been populated yet (navigate/snapshot
	 * has not been called, or the bridge doesn't support element caching).
	 */
	getElementCache(contextKey: string): Map<string, AriaCachedNode> | null {
		return this._registry.getElementCache(contextKey);
	}

	/**
	 * Replace the local element cache when the bridge supplies an object
	 * `elements` payload; absent or non-object payloads leave it untouched.
	 */
	private _applyElementCache(contextKey: string, elements: unknown): void {
		const cache = parseElementCache(elements);
		if (cache) this._registry.setElementCache(contextKey, cache);
	}

	// ═════════════════════════════════════════════════════════════════

	/**
	 * Execute an RPC method with consistent error handling.
	 *
	 * Calls the direct RPC seam, then passes the raw response to
	 * `onSuccess` for type-specific processing.  On failure, calls `onError`
	 * with the formatted error message.

	 * @param method  JSON-RPC method name (e.g. "browser.click").
	 * @param params  Parameters object.
	 * @param onSuccess  Transforms the raw RPC response into the result type.
	 * @param onError  Returns a failure result for the given error message.
	 * @returns The transformed result on success, or the error result on failure.
	 */
	private async _rpcCallTyped<T extends { success: boolean }>(
		method: string,
		params: Record<string, unknown>,
		onSuccess: (raw: Record<string, unknown>) => T,
		onError: (error: string) => T,
	): Promise<T> {
		try {
			const raw = await this._directRpcCall(method, params);
			return onSuccess(toRawRecord(raw));
		} catch (err: unknown) {
			return onError(err instanceof Error ? err.message : String(err));
		}
	}

	// ═════════════════════════════════════════════════════════════════
	//  Result conversion helpers
	// ═════════════════════════════════════════════════════════════════

	private _interactionCall(
		contextKey: string,
		method: string,
		params: Record<string, unknown>,
	): Promise<InteractionResult> {
		return this._rpcCallTyped(
			method,
			params,
			(raw) => {
				const payload: RawInteractionEnvelope = raw;
				const result = mapInteractionResult(payload);
				if (!result.success) return result;
				this._applyElementCache(contextKey, payload.elements);
				// Metadata is applied by the framework/router from the returned result.
				return result;
			},
			(error) => ({ success: false, error }),
		);
	}
}
