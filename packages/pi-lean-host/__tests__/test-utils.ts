/**
 * Shared test scaffolding — only helpers duplicated across 3+ test files
 * belong here; single-file fixtures stay in their own test file.
 */

import { vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadApiGuidesFromDir } from "../core/guide-catalog.js";
import { setUserGuidesDir, invalidateCache } from "../core/guide-store.js";
import type { ApiGuide, Operation } from "../core/api-guide-types.js";

export const REGISTRY_KEY = "__piToolMaskingRegistry";
export const RESTORE_EVENT_KEY = "__piToolMaskingLastRestoreEvent";

/** Clear shared masking globals between test files. */
export function resetToolMaskingGlobals(): void {
	delete (globalThis as Record<string, unknown>)[REGISTRY_KEY];
	delete (globalThis as Record<string, unknown>)[RESTORE_EVENT_KEY];
}

export const ALL_TOOLS = [
	{ name: "api-guide", description: "API guide" },
	{ name: "api-fetch", description: "API fetch" },
	{ name: "api-learn", description: "API learn" },
	{ name: "api-probe", description: "API probe" },
	{ name: "api-scaffold", description: "API scaffold" },
	{ name: "api-store", description: "API store" },
	{ name: "oauth-mint", description: "OAuth mint" },
	{ name: "read", description: "read files" },
	{ name: "bash", description: "shell" },
	{ name: "edit", description: "edit files" },
	{ name: "write", description: "write files" },
];

export interface MockPi {
	pi: ExtensionAPI;
	events: EventEmitter;
	handlers: Map<string, Array<(...args: any[]) => void | Promise<void>>>;
	sendUserMessage: ReturnType<typeof vi.fn>;
	setActiveTools: ReturnType<typeof vi.fn>;
}

/** Shared ExtensionAPI mock for command/toggle tests. */
export function mockPi(initialTools?: string[]): MockPi {
	let active = initialTools ?? ALL_TOOLS.map((t) => t.name);
	const events = new EventEmitter();
	const handlers = new Map<
		string,
		Array<(...args: any[]) => void | Promise<void>>
	>();
	const sendUserMessage = vi.fn();
	const setActiveTools = vi.fn((names: string[]) => {
		active = [...names];
	});
	const pi = {
		getAllTools: vi.fn(() => ALL_TOOLS as any),
		getActiveTools: vi.fn(() => [...active]),
		setActiveTools,
		appendEntry: vi.fn(),
		registerCommand: vi.fn(),
		registerTool: vi.fn(),
		sendUserMessage,
		on: vi.fn(
			<T>(
				event: string,
				handler: (event: T, ctx: any) => void | Promise<void>,
			) => {
				if (!handlers.has(event)) handlers.set(event, []);
				handlers.get(event)!.push(handler as any);
			},
		),
		get events() {
			return {
				emit: (channel: string, data: unknown) => events.emit(channel, data),
				on: (channel: string, handler: (data: unknown) => void) => {
					events.on(channel, handler);
					return () => events.off(channel, handler);
				},
			};
		},
	} as unknown as ExtensionAPI;
	return { pi, events, handlers, sendUserMessage, setActiveTools };
}

/**
 * Shared command/toggle context mock. `notify` is always a captured vi.fn;
 * `input`/`confirm` are async vi.fn defaults and the toggle fields are inert
 * defaults — the superset base works for command, toggle, and bootstrap tests.
 */
export function mockCtx(overrides: Record<string, unknown> = {}): any {
	return {
		hasUI: true,
		sessionManager: { getBranch: () => [] },
		ui: {
			input: vi.fn(async () => undefined),
			confirm: vi.fn(async () => true),
			notify: vi.fn(),
			setStatus: vi.fn(),
			theme: { fg: (_c: string, t: string) => t },
		},
		...overrides,
	};
}

/** Mock context carrying an allowlist focus-mode entry in its session branch. */
export function focusAllowlistCtx(ids: string[]): any {
	const ctx = mockCtx();
	const baseBranch = ctx.sessionManager.getBranch();
	return {
		...ctx,
		sessionManager: {
			getBranch: () => [
				...baseBranch,
				{
					type: "custom",
					customType: "toolset-resolution-mode",
					data: { mode: "allowlist", allowlist: [...ids] },
				},
			],
		},
	};
}

/** Collect a mock ctx's notify() calls as one newline-joined string. */
export function notifyText(ctx: any): string {
	return ctx.ui.notify.mock.calls.map((c: unknown[]) => c[0]).join("\n");
}

/** Extract the handler registered for a command via registerCommand. */
export function captureApiHandler(
	pi: ExtensionAPI,
): (args: string, ctx: any) => Promise<void> {
	return (pi.registerCommand as any).mock.calls[0][1].handler;
}

/** Stub global fetch as a token-endpoint mock; returns the underlying vi.fn. */
export function stubTokenEndpoint(
	handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): ReturnType<typeof vi.fn> {
	const fetchMock = vi.fn((url: unknown, init?: RequestInit) =>
		Promise.resolve(handler(String(url), init ?? {})),
	);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

/** JSON token-endpoint response. */
export function tokenResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

/** Passthrough theme: fg returns its text argument unstyled. */
export const mockTheme = {
	fg: (_style: string, text: string) => text,
	bold: (s: string) => s,
} as any;

/**
 * Copy guide files from the api-guides tree into a fresh tmp guides dir under
 * `tmpBase` (one subdir per name), point the guide store at it, and load.
 * `guidesRoot` is the URL of the dir whose subdirs are named by `names`
 * (co-located tests pass `new URL("../", import.meta.url)`). `files` defaults
 * to ["guide.md"]; add "helper.ts" etc. for recipes with sibling files.
 * Returns `{ guides }` — loaded guides keyed by directory name.
 */
export function stageGuides(
	tmpBase: string,
	guidesRoot: URL,
	names: readonly string[],
	files: readonly string[] = ["guide.md"],
): { guides: Record<string, ApiGuide> } {
	const guidesDir = mkdtempSync(join(tmpBase, "guides-"));
	for (const name of names) {
		mkdirSync(join(guidesDir, name), { recursive: true });
		for (const file of files) {
			writeFileSync(
				join(guidesDir, name, file),
				readFileSync(new URL(`${name}/${file}`, guidesRoot), "utf-8"),
			);
		}
	}
	setUserGuidesDir(guidesDir);
	invalidateCache();
	return {
		guides: loadApiGuidesFromDir(guidesDir).guides as Record<string, ApiGuide>,
	};
}

/** Get an op by name from a loaded guide; throws naming the missing op. */
export function findOp(guide: ApiGuide, name: string): Operation {
	const op = guide.operations.find((o) => o.name === name);
	if (!op) throw new Error(`op ${name} not found`);
	return op;
}
