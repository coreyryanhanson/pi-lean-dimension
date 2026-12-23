/**
 * API toggle tests — command dispatch, cascade, peer composition, config
 * default, focus-mode guard, and glyph states.
 *
 * Invariant tests (peer composition, persist shape, restore) live in the
 * pi-tool-masking library. These tests cover host-specific wiring.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOLSET_EVENTS } from "pi-tool-masking";
import { invalidateCache, setUserGuidesDir } from "../core/guide-store.js";
import {
	ALL_TOOLS,
	captureApiHandler,
	focusAllowlistCtx,
	mockCtx,
	mockPi,
	notifyText,
	resetToolMaskingGlobals,
} from "./test-utils.js";
import initApiToggle, {
	getApiToggleState,
	isApiLearnEnabled,
	resetToggleModuleState,
} from "../core/api-toggle.js";

// Peer commands stay mocked here — their behavior lives in their own suites,
// and these tests only exercise toggle/focus wiring.
vi.mock("../core/helpers-command.js", () => ({
	handleHelpersSubcommand: vi.fn(),
}));

vi.mock("../core/secrets-command.js", () => ({
	handleSecretsSubcommand: vi.fn(),
}));

vi.mock("../core/verify-command.js", () => ({
	handleVerifySubcommand: vi.fn(),
}));

vi.mock("../core/delete-command.js", () => ({
	handleDeleteSubcommand: vi.fn(),
}));

vi.mock("../core/oauth-command.js", () => ({
	oauthGuideHandlers: {},
}));

vi.mock("../core/oauth-init.js", () => ({
	oauthInitHandlers: {},
}));

vi.mock("../core/bootstrap-command.js", () => ({
	handleBootstrapOauth: vi.fn(),
}));

let tmpGuidesDir: string;

beforeEach(() => {
	resetToggleModuleState();
	resetToolMaskingGlobals();
	tmpGuidesDir = mkdtempSync(join(tmpdir(), "api-toggle-guides-"));
	setUserGuidesDir(tmpGuidesDir);
	invalidateCache();
});

afterEach(() => {
	rmSync(tmpGuidesDir, { recursive: true, force: true });
});

// ─── Fixtures ────────────────────────────────────────────────────

const API_TOOL_NAMES = new Set(["api-guide", "api-fetch"]);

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
				description: expect.stringMatching(/^\/api\b/),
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
});

// ==================================================================
//  Root spec routing (pi-input-driven)
// ==================================================================
describe("/api root spec routing", () => {
	it("bare /api renders only the spec-derived root help page", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);
		const ctx = mockCtx();
		await captureApiHandler(pi)("", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("Toggle API tools and learn mode");
		expect(text).not.toContain("📡 API status");
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "info");
		expect(pi.setActiveTools).not.toHaveBeenCalled();
	});

	it("status keeps its detailed block, without the help menu", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);
		const ctx = mockCtx();
		await captureApiHandler(pi)("status", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("📡 API status");
		expect(text).not.toContain("Toggle API tools and learn mode");
	});
});

// ==================================================================
//  Case-strict dispatch
// ==================================================================
describe("/api case-strict dispatch", () => {
	it("mis-cased verb refuses instead of actuating", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		// Exact-case control: lowercase "on" actuates.
		await captureApiHandler(pi)("on", mockCtx());
		expect(pi.setActiveTools).toHaveBeenCalled();

		(pi.setActiveTools as any).mockClear();
		const ctx = mockCtx();
		await captureApiHandler(pi)("ON", ctx);

		expect(pi.setActiveTools).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "error");
	});

	it("no-argument subcommands reject trailing tokens as arity refusals", async () => {
		const { pi } = mockPi([]);
		initApiToggle(pi);

		(pi.setActiveTools as any).mockClear();
		const ctx = mockCtx();
		await captureApiHandler(pi)("on please", ctx);

		expect(pi.setActiveTools).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "error");
	});
});

// ==================================================================
//  getApiToggleState / learn-state getter
// ==================================================================
describe("getApiToggleState / learn-state getter", () => {
	it("cached state starts false/false before session_start sync", () => {
		expect(getApiToggleState()).toBe(false);
		expect(isApiLearnEnabled()).toBe(false);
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
		expect(isApiLearnEnabled()).toBe(true);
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

		// verify/delete never actuate a toolset, so the focus guard must not fire.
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
