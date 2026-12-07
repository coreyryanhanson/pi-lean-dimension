/**
 * API toggle tests — command dispatch, cascade, peer composition, config
 * default, focus-mode guard, and glyph states.
 *
 * Invariant tests (peer composition, persist shape, restore) live in the
 * pi-tool-masking library. These tests cover host-specific wiring.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { TOOLSET_EVENTS } from "pi-tool-masking";
import { captureApiHandler } from "./test-utils.js";
import initApiToggle, {
	getApiToggleState,
	_getApiLearnStateForTest,
	_resetToggleStateForTest,
} from "../core/api-toggle.js";

// The verify subcommand is a peer of secrets/status — mock it so the dispatch
// tests assert routing without running live HTTP.
vi.mock("../core/verify-command.js", () => ({
	handleVerifySubcommand: vi.fn(),
}));

// Same for delete — a destructive command must never run in a dispatch test.
vi.mock("../core/delete-command.js", () => ({
	handleDeleteSubcommand: vi.fn(),
}));

// Clean globalThis registry between test files
const REGISTRY_KEY = "__piToolMaskingRegistry";
const RESTORE_EVENT_KEY = "__piToolMaskingLastRestoreEvent";

beforeEach(() => {
	_resetToggleStateForTest();
	delete (globalThis as any)[REGISTRY_KEY];
	delete (globalThis as any)[RESTORE_EVENT_KEY];
});

// ─── Fixtures ────────────────────────────────────────────────────

const ALL_TOOLS = [
	{ name: "api-guide", description: "API guide" },
	{ name: "api-fetch", description: "API fetch" },
	{ name: "api-learn", description: "API learn" },
	{ name: "api-scaffold", description: "API scaffold" },
	{ name: "read", description: "read files" },
	{ name: "bash", description: "shell" },
	{ name: "edit", description: "edit files" },
	{ name: "write", description: "write files" },
];

const API_TOOL_NAMES = new Set(["api-guide", "api-fetch"]);

// Under 2.0.0 the branch's mode entry is the authority — an allowlist
// governance entry makes every toggle throw AllowlistModeError, which the
// command handler catches and renders as the friendly refusal.
function focusAllowlistCtx(ids: string[]): any {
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

// ─── Mock builder ────────────────────────────────────────────────

interface MockPi {
	pi: ExtensionAPI;
	events: EventEmitter;
	handlers: Map<string, Array<(...args: any[]) => void>>;
}

function mockPi(initialTools?: string[]): MockPi {
	let active = initialTools ?? ALL_TOOLS.map((t) => t.name);
	const eventEmitter = new EventEmitter();
	const handlers = new Map<
		string,
		Array<(...args: any[]) => void | Promise<void>>
	>();

	const pi = {
		getAllTools: vi.fn(() => ALL_TOOLS as any),
		getActiveTools: vi.fn(() => [...active]),
		setActiveTools: vi.fn((names: string[]) => {
			active = [...names];
		}),
		appendEntry: vi.fn(),
		registerCommand: vi.fn(),
		registerTool: vi.fn(),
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
				emit: (channel: string, data: unknown) =>
					eventEmitter.emit(channel, data),
				on: (channel: string, handler: (data: unknown) => void) => {
					eventEmitter.on(channel, handler);
					return () => eventEmitter.off(channel, handler);
				},
			};
		},
	} as unknown as ExtensionAPI;

	return { pi, events: eventEmitter, handlers };
}

function mockCtx(overrides: Partial<ExtensionContext> = {}): any {
	return {
		sessionManager: { getBranch: () => [] },
		ui: {
			setStatus: vi.fn(),
			theme: { fg: (_c: string, t: string) => t },
			notify: vi.fn(),
		},
		mode: "tui",
		cwd: "/mock",
		hasUI: true,
		isIdle: () => true,
		modelRegistry: {} as any,
		...overrides,
	};
}

// ==================================================================
//  Default export
// ==================================================================
describe("initApiToggle", () => {
	it("registers the /api command", () => {
		const { pi } = mockPi();
		initApiToggle(pi);
		expect(pi.registerCommand).toHaveBeenCalledWith(
			"api",
			expect.objectContaining({
				description: expect.stringContaining("API tools"),
			}),
		);
	});

	it("registers session_start and session_tree handlers", () => {
		const { pi, handlers } = mockPi();
		initApiToggle(pi);
		expect(handlers.has("session_start")).toBe(true);
		expect(handlers.has("session_tree")).toBe(true);
	});
});

// ==================================================================
//  /api command dispatch
// ==================================================================
describe("/api command dispatch", () => {
	it("on — enables API tools, disables learn tools", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		await captureApiHandler(pi)("on", mockCtx());

		const finalActive = pi.getActiveTools();
		for (const name of API_TOOL_NAMES) {
			expect(finalActive).toContain(name);
		}
		expect(finalActive).not.toContain("api-learn");
		expect(finalActive).not.toContain("api-scaffold");
	});

	it("off — disables API tools (learn cascades off via requires)", async () => {
		const { pi } = mockPi();
		initApiToggle(pi);

		await captureApiHandler(pi)("off", mockCtx());

		const finalActive = pi.getActiveTools();
		for (const name of API_TOOL_NAMES) {
			expect(finalActive).not.toContain(name);
		}
		expect(finalActive).not.toContain("api-learn");
	});

	it("learn — enables both API and learn tools", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		await captureApiHandler(pi)("learn", mockCtx());

		const finalActive = pi.getActiveTools();
		for (const name of API_TOOL_NAMES) {
			expect(finalActive).toContain(name);
		}
		expect(finalActive).toContain("api-learn");
		expect(finalActive).toContain("api-scaffold");
	});

	it("status — does not change state", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		(pi.setActiveTools as any).mockClear();
		await captureApiHandler(pi)("status", mockCtx());

		expect(pi.setActiveTools).not.toHaveBeenCalled();
	});

	it("handles unknown arg — shows status, no state change", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		(pi.setActiveTools as any).mockClear();
		await captureApiHandler(pi)("xyz", mockCtx());

		expect(pi.setActiveTools).not.toHaveBeenCalled();
	});

	it("handles empty args — shows status, no state change", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		(pi.setActiveTools as any).mockClear();
		await captureApiHandler(pi)("", mockCtx());

		expect(pi.setActiveTools).not.toHaveBeenCalled();
	});
});

// ==================================================================
//  Case-strict dispatch
// ==================================================================
describe("/api case-strict dispatch", () => {
	it("mis-cased verb reports unknown subcommand instead of actuating", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		// Exact-case control: lowercase "on" actuates.
		await captureApiHandler(pi)("on", mockCtx());
		expect(pi.setActiveTools).toHaveBeenCalled();

		(pi.setActiveTools as any).mockClear();
		const ctx = mockCtx();
		await captureApiHandler(pi)("ON", ctx);

		expect(pi.setActiveTools).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining('Unknown /api subcommand: "ON".'),
			"info",
		);
	});

	it("no-argument subcommands reject trailing tokens", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		(pi.setActiveTools as any).mockClear();
		const ctx = mockCtx();
		await captureApiHandler(pi)("on please", ctx);

		expect(pi.setActiveTools).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining('Unknown /api subcommand: "on please".'),
			"info",
		);
	});

	it("bare /api still shows the plain menu without the unknown line", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);
		const ctx = mockCtx();

		await captureApiHandler(pi)("", ctx);

		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.not.stringContaining("Unknown /api subcommand"),
			"info",
		);
	});
});

// ==================================================================
//  getApiToggleState / learn-state getter
// ==================================================================
describe("getApiToggleState / learn-state getter", () => {
	it("cached state starts false/false before session_start sync", () => {
		expect(getApiToggleState()).toBe(false);
		expect(_getApiLearnStateForTest()).toBe(false);
	});

	it("update after /api on and /api off", async () => {
		const { pi } = mockPi();
		initApiToggle(pi);

		const handler = captureApiHandler(pi);
		await handler("on", mockCtx());
		expect(getApiToggleState()).toBe(true);

		await handler("off", mockCtx());
		expect(getApiToggleState()).toBe(false);
	});

	it("learn state true after /api learn", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		await captureApiHandler(pi)("learn", mockCtx());

		expect(getApiToggleState()).toBe(true);
		expect(_getApiLearnStateForTest()).toBe(true);
	});
});

// ==================================================================
//  appendEntry persist keys
// ==================================================================
describe("persistence key split", () => {
	it("appends toolset-state:pi-lean-dimension.api on enable", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		await captureApiHandler(pi)("on", mockCtx());

		const apiCalls = (pi.appendEntry as any).mock.calls.filter(
			(c: any) => c[0] === "toolset-state:pi-lean-dimension.api",
		);
		expect(apiCalls.length).toBeGreaterThanOrEqual(1);
	});

	it("appends toolset-state:pi-lean-dimension.api-learn on learn", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		await captureApiHandler(pi)("learn", mockCtx());

		const learnCalls = (pi.appendEntry as any).mock.calls.filter(
			(c: any) => c[0] === "toolset-state:pi-lean-dimension.api-learn",
		);
		expect(learnCalls.length).toBeGreaterThanOrEqual(1);
	});
});

// ==================================================================
//  session_start — renders glyph
// ==================================================================
describe("session_start integration", () => {
	it("renders api glyph on session_start", async () => {
		const { pi, handlers } = mockPi();
		initApiToggle(pi);

		const startHandlers = handlers.get("session_start")!;
		const ctx = mockCtx();

		for (const h of startHandlers) {
			await h({}, ctx);
		}

		expect(ctx.ui.setStatus).toHaveBeenCalledWith("api", expect.any(String));
	});
});

// ==================================================================
//  /api verify / delete dispatch — routing, never toolset actuation
// ==================================================================
describe("/api verify dispatch", () => {
	it("verify routes to handleVerifySubcommand regardless of tool masking (no toolset actuation)", async () => {
		// Verify is a command that calls the executor/auth/transport directly,
		// so masking api-fetch/api-guide is irrelevant — routing never actuates.
		const { pi } = mockPi([]);
		initApiToggle(pi);
		const ctx = mockCtx();
		await captureApiHandler(pi)("verify verify.test", ctx);

		const { handleVerifySubcommand } =
			await import("../core/verify-command.js");
		expect(handleVerifySubcommand).toHaveBeenCalledWith("verify.test", ctx);
		expect(pi.setActiveTools).not.toHaveBeenCalled();
	});
});

describe("/api delete dispatch", () => {
	it("delete routes to handleDeleteSubcommand regardless of tool masking (no toolset actuation)", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);
		const ctx = mockCtx();
		await captureApiHandler(pi)("delete delete.test", ctx);

		const { handleDeleteSubcommand } =
			await import("../core/delete-command.js");
		expect(handleDeleteSubcommand).toHaveBeenCalledWith("delete.test", ctx);
		expect(pi.setActiveTools).not.toHaveBeenCalled();
	});
});

// ==================================================================
//  Focus-mode guard — /api on/off/learn refuse while focus holds
// ==================================================================
describe("/api focus-mode guard", () => {
	it("refuses /api on/off/learn while allowlist focus is active", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		for (const sub of ["on", "off", "learn"]) {
			(pi.setActiveTools as any).mockClear();
			const ctx = focusAllowlistCtx(["pi-lean-dimension.api"]);
			await captureApiHandler(pi)(sub, ctx);

			expect(ctx.ui.notify).toHaveBeenCalledWith(
				expect.stringContaining("Focus mode (allowlist) is active"),
				"warning",
			);
			// Refusal must not be followed by the subcommand's success notify.
			expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
			expect(pi.setActiveTools).not.toHaveBeenCalled();
		}
	});

	it("read-only subcommands unaffected by allowlist focus", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		// verify/delete never actuate a toolset, so they stay unguarded —
		// pinned here since their dedicated focus tests are gone.
		for (const sub of [
			"status",
			"helpers",
			"verify verify.test",
			"delete delete.test",
			"",
		]) {
			const ctx = focusAllowlistCtx(["pi-lean-dimension.api"]);
			await captureApiHandler(pi)(sub, ctx);

			expect(ctx.ui.notify).not.toHaveBeenCalledWith(
				expect.stringContaining("Focus mode (allowlist) is active"),
				"warning",
			);
		}
	});

	it("actuating subcommands work when focus is off (exclusion)", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		const ctx = mockCtx();
		await captureApiHandler(pi)("on", ctx);

		expect(ctx.ui.notify).not.toHaveBeenCalledWith(
			expect.stringContaining("Focus mode (allowlist) is active"),
			"warning",
		);
		const finalActive = pi.getActiveTools();
		for (const name of API_TOOL_NAMES) {
			expect(finalActive).toContain(name);
		}
	});
});

// ==================================================================
//  Glyph sync on external-plugin changed events
// ==================================================================
describe("external-plugin glyph sync", () => {
	it("re-renders api glyph when external plugin fires pi-lean-dimension.api disabled", async () => {
		const { pi, handlers, events } = mockPi();
		initApiToggle(pi);

		// Fire session_start once to establish _lastCtx
		const startCtx = mockCtx();
		for (const h of handlers.get("session_start") ?? []) {
			await h({}, startCtx);
		}

		vi.clearAllMocks();

		// Simulate an external plugin disabling pi-lean-dimension.api
		const nonApi = ALL_TOOLS.map((t) => t.name).filter(
			(n) => !API_TOOL_NAMES.has(n) && n !== "api-learn",
		);
		(pi.getActiveTools as any).mockReturnValue(nonApi);

		events.emit(TOOLSET_EVENTS.changed, {
			id: "pi-lean-dimension.api",
			enabled: false,
		});

		expect(startCtx.ui.setStatus).toHaveBeenCalledWith("api", "○ api");
	});
});
