/**
 * browser-navigate tool tests — notify path when browser isn't installed,
 * profile-resolution passthrough to the router, and profile-refusal rendering.
 *
 * The router is mocked; tests assert the navigate options the tool forwards.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { browserNavigateTool } from "../tools/browser-navigate.js";
import { getConversationDefaultProfile } from "../core/shared/portal-state.js";
import { formatProfileRefusal } from "../core/profile-resolution.js";

// ─── Mock router ─────────────────────────────────────────────────

const mockNavigateResult = {
	success: false,
	url: "https://example.com/",
	title: "",
	snapshot: "",
	elementCount: 0,
	error: "Browser not installed. Run /web install to install it.",
	errorKind: "not-installed",
	backendUsed: "chromium",
};

vi.mock("../core/router.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../core/router.js")>();
	return {
		...actual,
		navigate: vi.fn(async () => mockNavigateResult),
		captureScreenshotLine: vi.fn(async () => ""),
	};
});

// ─── Mock utils — quiet the updateFooterStatus call ──────────────

vi.mock("../tools/utils.js", () => ({
	updateFooterStatus: vi.fn(),
	profileLine: vi.fn(() => ""),
	contentText: (
		result: { content?: Array<{ type: string; text?: string }> } | undefined,
		fallback = "",
	) =>
		result?.content?.[0]?.type === "text" ? result.content[0].text : fallback,
	renderExpandedText: vi.fn(
		(_base: string, _theme: unknown, content: string) => content,
	),
}));

// ─── Mock portal-state for getConversationDefaultProfile ────────

vi.mock("../core/shared/portal-state.js", () => ({
	getConversationDefaultProfile: vi.fn(() => undefined),
	setLastCtx: vi.fn(),
	getLastCtx: () => null,
	// Status-bar getters (core/footer-status.ts): browsing on, learn off.
	getToggleState: vi.fn(() => true),
	getLearnState: vi.fn(() => false),
}));

// ─── Mock plugin-config for gatherProfileTiers (settings default) ──

vi.mock("../core/plugin-config.js", () => ({
	loadFullConfig: () => ({
		browser: {
			defaultProfile: "session",
			maxStorageStateSize: 10 * 1024 * 1024,
		},
		plugins: { plugins: [], errors: [] },
	}),
	invalidateConfigCache: vi.fn(),
}));

// ─── Mock session-manager ───────────────────────────────────────

vi.mock("../core/shared/session-manager.js", () => ({
	sessionManager: {
		removeSessionByContextKey: vi.fn(),
		getSessionByContextKey: vi.fn(() => ({
			currentUrl: "",
			currentTitle: "",
			persistState: false,
		})),
		updateSessionByContextKey: vi.fn(),
		getStatus: vi.fn(() => "idle"),
		getProfileBaseline: vi.fn(() => undefined),
		getSessionId: vi.fn(() => "test-session"),
	},
}));

// ─── Mock snapshot-cache ────────────────────────────────────────

vi.mock("../core/shared/snapshot-cache.js", () => ({
	removeSnapshotFiles: vi.fn(),
}));

// ─── Mock guides ─────────────────────────────────────────────────

vi.mock("../core/guides.js", () => ({
	resolveApplicableGuides: vi.fn(() => []),
	formatGuideFooter: vi.fn(() => ""),
}));

// ─── Tests ──────────────────────────────────────────────────────

describe("browser-navigate notify path", () => {
	let notifySpy: ReturnType<typeof vi.fn>;
	let mockCtx: Record<string, unknown>;

	beforeEach(() => {
		notifySpy = vi.fn();
		mockCtx = {
			sessionManager: {
				getSessionId: vi.fn(() => "test-session"),
			},
			ui: {
				notify: notifySpy,
				setStatus: vi.fn(),
				theme: {
					fg: vi.fn((_c: string, t: string) => t),
				},
			},
		};
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it("emits ctx.ui.notify when browser is not installed", async () => {
		const result = await browserNavigateTool.execute(
			"call-1",
			{ url: "https://example.com/" },
			undefined,
			undefined,
			mockCtx as any,
		);

		// Tool should return an error result
		expect(result.details).toBeDefined();
		expect((result.details as Record<string, unknown>).error).toBe(true);

		// notify should have been called with the install command
		expect(notifySpy).toHaveBeenCalledTimes(1);
		expect(notifySpy).toHaveBeenCalledWith(
			"Browser not installed. Run /web install to install it.",
			"warning",
		);
	});

	it.each([
		{
			label: "generic failure",
			error: "Navigation timeout: page did not load within 30 seconds",
			backendUsed: "chromium",
		},
		{
			// Python backends produce "not installed" errors carrying their own
			// pip hint; they never set errorKind, so the notify must stay silent.
			label: "install-shaped error text without an errorKind tag",
			error:
				"ERROR: Playwright chromium is not installed.\n  pip install -U 'playwright>=1.64.1'",
			backendUsed: "chromium-py",
		},
	])("does not emit notify for $label", async ({ error, backendUsed }) => {
		const { navigate } = await import("../core/router.js");
		(navigate as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			success: false,
			url: "https://example.com/",
			title: "",
			snapshot: "",
			elementCount: 0,
			error,
			backendUsed,
		});

		await browserNavigateTool.execute(
			"call-2",
			{ url: "https://example.com/" },
			undefined,
			undefined,
			mockCtx as any,
		);

		// notify should NOT have been called
		expect(notifySpy).not.toHaveBeenCalled();
	});
});

// ─── Profile-resolution passthrough ───────────────────────────

const CONV_PROFILE = "navtest-prof";

describe("profile-resolution passthrough", () => {
	let navigate: ReturnType<typeof vi.fn>;
	let mockCtx: Record<string, unknown>;

	beforeEach(async () => {
		navigate = (await import("../core/router.js")).navigate as ReturnType<
			typeof vi.fn
		>;
		mockCtx = {
			sessionManager: { getSessionId: vi.fn(() => "test-session") },
			ui: {
				notify: vi.fn(),
				setStatus: vi.fn(),
				theme: { fg: vi.fn((_c: string, t: string) => t) },
			},
		};
		vi.mocked(getConversationDefaultProfile).mockReset();
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it.each([
		[
			"an explicit param over the conversation default",
			CONV_PROFILE,
			CONV_PROFILE,
			"explicit",
		],
		[
			"a named conversation default",
			undefined,
			CONV_PROFILE,
			"conversationDefault",
		],
	] as const)(
		"forwards %s to the router",
		async (_desc, param, expected, field) => {
			vi.mocked(getConversationDefaultProfile).mockReturnValue(
				param === undefined ? expected : "work",
			);

			await browserNavigateTool.execute(
				`call-prof-${field}-${expected}`,
				{ url: "https://example.com/", ...(param ? { profile: param } : {}) },
				undefined,
				undefined,
				mockCtx as any,
			);

			// The tool forwards the gathered tier snapshot; the router derives the
			// missing-name policy from tiers.explicit.
			const navOpts = navigate.mock.calls.at(-1)?.[1] as Record<
				string,
				unknown
			>;
			const tiers = navOpts.tiers as Record<string, unknown>;
			expect(tiers[field]).toBe(expected);
			expect(navOpts).not.toHaveProperty("profile");
			expect(navOpts).not.toHaveProperty("profileSource");
		},
	);

	it("sends a tier snapshot without explicit or conversation default when neither is set", async () => {
		vi.mocked(getConversationDefaultProfile).mockReturnValue(undefined);

		await browserNavigateTool.execute(
			"call-prof-5",
			{ url: "https://example.com/" },
			undefined,
			undefined,
			mockCtx as any,
		);

		// The settings default rides in tiers.settingsDefault ("session" from
		// the plugin-config mock) — the resolver applies the precedence.
		const navOpts = navigate.mock.calls.at(-1)?.[1] as Record<string, unknown>;
		const tiers = navOpts.tiers as Record<string, unknown>;
		expect(tiers.explicit).toBeUndefined();
		expect(tiers.conversationDefault).toBeUndefined();
		expect(tiers.settingsDefault).toBe("session");
		expect(navOpts).not.toHaveProperty("profile");
	});
});

// ─── Profile-refusal rendering ──────────────────────────────────

describe("profile-refusal rendering", () => {
	let notifySpy: ReturnType<typeof vi.fn>;
	let mockCtx: Record<string, unknown>;
	const refusalError = formatProfileRefusal("Shpping", ["shopping"]);

	beforeEach(() => {
		notifySpy = vi.fn();
		mockCtx = {
			sessionManager: { getSessionId: vi.fn(() => "test-session") },
			ui: {
				notify: notifySpy,
				setStatus: vi.fn(),
				theme: { fg: vi.fn((_c: string, t: string) => t) },
			},
		};
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it("renders the refusal as its own message, without the site-failure prefix", async () => {
		const { navigate } = await import("../core/router.js");
		(navigate as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			success: false,
			url: "https://example.com/",
			title: "",
			snapshot: "",
			elementCount: 0,
			error: refusalError,
			errorKind: "profile-refusal",
			backendUsed: "chromium",
		});

		const result = await browserNavigateTool.execute(
			"call-refusal-1",
			{ url: "https://example.com/", profile: "Shpping" },
			undefined,
			undefined,
			mockCtx as any,
		);

		const first = (result.content as Array<{ type: string; text: string }>)[0];
		expect(first?.text).toBe(refusalError);
		expect(first?.text).not.toContain("Failed to load page");
		expect((result.details as Record<string, unknown>).errorKind).toBe(
			"profile-refusal",
		);
		// A refusal is a name-validation failure, not an install problem.
		expect(notifySpy).not.toHaveBeenCalled();
	});

	it("renderResult prefixes the refusal with 'Refused:'", () => {
		const theme = { fg: (_c: string, t: string) => t } as any;
		const rendered = browserNavigateTool.renderResult!(
			{
				content: [{ type: "text", text: refusalError }],
				details: { error: true, errorKind: "profile-refusal" },
			} as any,
			{ expanded: false, isPartial: false },
			theme,
			undefined as any,
		);
		const text = (rendered as unknown as { render(w: number): string[] })
			.render(200)
			.join("\n");
		expect(text).toContain("Refused:");
		expect(text).not.toContain("Failed:");
	});

	it("renderResult renders the session label, never the raw _session-* name", () => {
		const theme = {
			fg: (_c: string, t: string) => t,
			bold: (t: string) => t,
		} as any;
		const rendered = browserNavigateTool.renderResult!(
			{
				content: [{ type: "text", text: "ok" }],
				details: {
					title: "Example",
					url: "https://example.com",
					backendUsed: "chromium",
					profileMode: "session",
					profileName: "_session-abc123",
				},
			} as any,
			{ expanded: false, isPartial: false },
			theme,
			undefined as any,
		);
		const text = (rendered as unknown as { render(w: number): string[] })
			.render(200)
			.join("\n");
		expect(text).toContain("📋 session");
		expect(text).not.toContain("_session-abc123");
	});
});

// ─── Cancelled-navigation rendering ────────────────────────────

describe("cancelled-navigation rendering", () => {
	const mockCtx = {
		sessionManager: { getSessionId: vi.fn(() => "test-session") },
		ui: {
			notify: vi.fn(),
			setStatus: vi.fn(),
			theme: { fg: vi.fn((_c: string, t: string) => t) },
		},
	};

	afterEach(() => {
		vi.clearAllMocks();
	});

	it("reports cancellation without the site-failure prefix", async () => {
		const { navigate } = await import("../core/router.js");
		(navigate as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			success: false,
			url: "https://example.com/",
			title: "",
			snapshot: "",
			elementCount: 0,
			error: "Navigation cancelled.",
			errorKind: "cancelled",
			backendUsed: "chromium-py",
			remainingBackend: "chromium",
		});

		const result = await browserNavigateTool.execute(
			"call-cancel-1",
			{ url: "https://example.com/" },
			undefined,
			undefined,
			mockCtx as any,
		);

		const first = (result.content as Array<{ type: string; text: string }>)[0];
		expect(first?.text).toContain("Navigation cancelled.");
		expect(first?.text).toContain("Active backend remains: chromium");
		expect(first?.text).not.toContain("Failed to load page");
		expect((result.details as Record<string, unknown>).errorKind).toBe(
			"cancelled",
		);
	});

	it("renderResult prefixes the cancellation with 'Cancelled:'", () => {
		const theme = { fg: (_c: string, t: string) => t } as any;
		const rendered = browserNavigateTool.renderResult!(
			{
				content: [{ type: "text", text: "Navigation cancelled." }],
				details: { error: true, errorKind: "cancelled" },
			} as any,
			{ expanded: false, isPartial: false },
			theme,
			undefined as any,
		);
		const text = (rendered as unknown as { render(w: number): string[] })
			.render(200)
			.join("\n");
		expect(text).toContain("Cancelled:");
		expect(text).not.toContain("Failed:");
	});
});
