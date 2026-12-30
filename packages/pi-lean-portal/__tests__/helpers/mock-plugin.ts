/**
 * MockPlugin — fully-configurable BrowserPlugin fixture for testing.
 *
 * Every operation returns a success result by default; individual
 * methods can be overridden via `navResult`, `snapResult`, etc.
 * All calls are tracked in `calls` for assertion.
 */

import type {
	BrowserPlugin,
	PluginCapabilities,
	NavigateResult,
	PluginNavigateOptions,
	PluginStorageState,
	SnapshotResult,
	InteractionResult,
	ScreenshotResult,
	ConsoleMessagesResult,
	EvaluateResult,
	CookieResult,
	ClearCookiesOptions,
	ResultBase,
} from "../../core/plugin-api.js";
import type { PluginConfig } from "../../core/plugin-config.js";
import { DEFAULT_CAPABILITIES } from "../../core/plugin-api.js";
import type { AriaCachedNode } from "../../core/shared/accessibility-tree.js";

export class MockPlugin implements BrowserPlugin {
	readonly name: string;
	readonly capabilities: PluginCapabilities;

	/** Track which methods were called and with what args */
	readonly calls: Map<string, unknown[]> = new Map();

	/** Per-operation configurable return values */
	navResult: Partial<NavigateResult> = {};
	snapResult: Partial<SnapshotResult> = {};
	interactResult: Partial<InteractionResult> = {};
	screenshotResult: Partial<ScreenshotResult> = {};
	consoleResult: Partial<ConsoleMessagesResult> = {};
	evalResult: Partial<EvaluateResult> = {};
	cookieResult: Partial<CookieResult> = {};
	addCookieResult: Partial<ResultBase> = {};
	clearCookieResult: Partial<ResultBase> = {};

	/** Raw state returned by exportStorageState for live tasks. */
	storageStateResult: PluginStorageState = { cookies: [], origins: [] };

	/** If set, this operation throws instead of returning */
	shouldThrow: Set<string> = new Set();

	private readonly _origin: string;
	private _lastUrl: string | undefined;
	private _lastTitle: string | undefined;

	/**
	 * Mock element cache (ref → AriaCachedNode) for browser-inspect tests.
	 * Default: empty. Tests can populate it with mock nodes.
	 */
	elementCache: Map<string, AriaCachedNode> = new Map();

	constructor(name = "mock", capabilities: Partial<PluginCapabilities> = {}) {
		this.name = name;
		this._origin = `${name}:mock-origin:${Math.random().toString(36).slice(2)}`;
		this.capabilities = { ...DEFAULT_CAPABILITIES, ...capabilities };
	}

	private record(op: string, args: unknown[]): void {
		const existing = this.calls.get(op) ?? [];
		existing.push(args);
		this.calls.set(op, existing);
	}

	async init(config?: Record<string, unknown>): Promise<void> {
		this.record("init", [config]);
		if (this.shouldThrow.has("init")) throw new Error("init failed");
	}

	async cleanupAll(): Promise<void> {
		this.record("cleanupAll", []);
		if (this.shouldThrow.has("cleanupAll"))
			throw new Error("cleanupAll failed");
		this.liveTaskIds.clear();
	}

	/** Context keys with a successful navigate whose cleanup has not run —
	 * the mock's stand-in for the real backends' per-context entry map. Tests
	 * that fabricate live sessions without a navigate add the key directly. */
	liveTaskIds = new Set<string>();

	hasLiveContext(contextKey: string): boolean {
		this.record("hasLiveContext", [contextKey]);
		return this.liveTaskIds.has(contextKey);
	}

	async exportStorageState(
		contextKey: string,
	): Promise<PluginStorageState | undefined> {
		this.record("exportStorageState", [contextKey]);
		if (this.shouldThrow.has("exportStorageState"))
			throw new Error("exportStorageState failed");
		return this.liveTaskIds.has(contextKey)
			? this.storageStateResult
			: undefined;
	}

	async navigate(
		url: string,
		contextKey: string,
		timeoutMs: number,
		options?: PluginNavigateOptions,
	): Promise<NavigateResult> {
		this.record("navigate", [url, contextKey, timeoutMs, options]);
		if (options?.signal?.aborted) {
			return {
				success: false,
				url,
				title: "",
				snapshot: "",
				elementCount: 0,
				error: "Navigation cancelled.",
				errorKind: "cancelled",
			};
		}
		if (this.shouldThrow.has("navigate")) throw new Error("navigate failed");
		this.liveTaskIds.add(contextKey);
		const result: NavigateResult = {
			success: true,
			url,
			title: "Mock Page",
			snapshot: "- tree [url] mock content",
			elementCount: 5,
			origin: this._origin,
			...this.navResult,
		};
		if (result.success) {
			this._lastUrl = result.url;
			this._lastTitle = result.title;
		}
		return result;
	}

	async snapshot(contextKey: string): Promise<SnapshotResult> {
		this.record("snapshot", [contextKey]);
		if (this.shouldThrow.has("snapshot")) throw new Error("snapshot failed");
		if (!this.liveTaskIds.has(contextKey)) {
			return {
				success: false,
				snapshot: "",
				elementCount: 0,
				error: "No active session for task.",
				errorKind: "context-gone",
				...this.snapResult,
			};
		}
		return {
			success: true,
			snapshot: "- tree [mock] snapshot",
			elementCount: 3,
			...(this._lastUrl === undefined ? {} : { url: this._lastUrl }),
			...(this._lastTitle === undefined ? {} : { title: this._lastTitle }),
			...this.snapResult,
		};
	}

	async click(contextKey: string, ref: string): Promise<InteractionResult> {
		this.record("click", [contextKey, ref]);
		if (this.shouldThrow.has("click")) throw new Error("click failed");
		return {
			success: true,
			snapshot: "- tree [clicked]",
			elementCount: 3,
			...this.interactResult,
		};
	}

	async type(
		contextKey: string,
		ref: string,
		text: string,
	): Promise<InteractionResult> {
		this.record("type", [contextKey, ref, text]);
		if (this.shouldThrow.has("type")) throw new Error("type failed");
		return {
			success: true,
			snapshot: "- tree [typed]",
			elementCount: 3,
			...this.interactResult,
		};
	}

	async scroll(
		contextKey: string,
		direction: "up" | "down",
	): Promise<InteractionResult> {
		this.record("scroll", [contextKey, direction]);
		if (this.shouldThrow.has("scroll")) throw new Error("scroll failed");
		return {
			success: true,
			snapshot: "- tree [scrolled]",
			elementCount: 3,
			...this.interactResult,
		};
	}

	async goBack(contextKey: string): Promise<InteractionResult> {
		this.record("goBack", [contextKey]);
		if (this.shouldThrow.has("goBack")) throw new Error("goBack failed");
		return {
			success: true,
			newUrl: "https://example.com/prev",
			snapshot: "- tree [back]",
			elementCount: 3,
			...this.interactResult,
		};
	}

	async press(contextKey: string, key: string): Promise<InteractionResult> {
		this.record("press", [contextKey, key]);
		if (this.shouldThrow.has("press")) throw new Error("press failed");
		return {
			success: true,
			snapshot: "- tree [pressed]",
			elementCount: 3,
			...this.interactResult,
		};
	}

	async screenshot(
		contextKey: string,
		options?: { fullPage?: boolean },
	): Promise<ScreenshotResult> {
		this.record("screenshot", [contextKey, options]);
		if (this.shouldThrow.has("screenshot"))
			throw new Error("screenshot failed");
		return {
			success: true,
			dataUri: "data:image/jpeg;base64,mockdata",
			...this.screenshotResult,
		};
	}

	async getConsoleMessages(contextKey: string): Promise<ConsoleMessagesResult> {
		this.record("getConsoleMessages", [contextKey]);
		if (this.shouldThrow.has("getConsoleMessages"))
			throw new Error("getConsoleMessages failed");
		return {
			success: true,
			messages: [{ type: "log", text: "hello" }],
			...this.consoleResult,
		};
	}

	async clearConsole(contextKey: string): Promise<void> {
		this.record("clearConsole", [contextKey]);
		if (this.shouldThrow.has("clearConsole"))
			throw new Error("clearConsole failed");
	}

	async evaluate(
		contextKey: string,
		expression: string,
		readOnly?: boolean,
	): Promise<EvaluateResult> {
		this.record("evaluate", [contextKey, expression, readOnly]);
		if (this.shouldThrow.has("evaluate")) throw new Error("evaluate failed");
		return {
			success: true,
			result: 42,
			...this.evalResult,
		};
	}

	getElementCache(contextKey: string): Map<string, AriaCachedNode> | null {
		this.record("getElementCache", [contextKey]);
		if (this.shouldThrow.has("getElementCache"))
			throw new Error("getElementCache failed");
		return this.elementCache.size > 0 ? this.elementCache : null;
	}

	async cleanup(contextKey: string): Promise<void> {
		this.record("cleanup", [contextKey]);
		if (this.shouldThrow.has("cleanup")) throw new Error("cleanup failed");
		this.liveTaskIds.delete(contextKey);
	}

	async getCookies(contextKey: string, urls?: string[]): Promise<CookieResult> {
		this.record("getCookies", [contextKey, urls]);
		if (this.shouldThrow.has("getCookies"))
			throw new Error("getCookies failed");
		return {
			success: true,
			cookies: [
				{
					name: "mock",
					value: "value",
					domain: ".example.com",
					path: "/",
				},
			],
			...this.cookieResult,
		};
	}

	async addCookies(
		contextKey: string,
		cookies: import("../../core/plugin-api.js").Cookie[],
	): Promise<ResultBase> {
		this.record("addCookies", [contextKey, cookies]);
		if (this.shouldThrow.has("addCookies"))
			throw new Error("addCookies failed");
		return {
			success: true,
			...this.addCookieResult,
		};
	}

	async clearCookies(
		contextKey: string,
		options?: ClearCookiesOptions,
	): Promise<ResultBase> {
		this.record("clearCookies", [contextKey, options]);
		if (this.shouldThrow.has("clearCookies"))
			throw new Error("clearCookies failed");
		return {
			success: true,
			...this.clearCookieResult,
		};
	}
}

/** Build a default PluginConfig for testing (with sensible defaults). */
export function makeConfig(
	overrides: Partial<PluginConfig> = {},
): PluginConfig {
	return {
		name: "mock",
		dir: "mock",
		enabled: true,
		config: {},
		...overrides,
	};
}
