/**
 * updateFooterStatus composition tests — the status bar's profile component.
 * Renders are asserted as exact strings against an identity
 * theme; a separate recording-theme test pins the dim/accent styling.
 *
 * core/plugin-config.js is mocked because loadFullConfig() serves a
 * module-global cache: pointing PI_CODING_AGENT_DIR at a missing directory
 * does not reset an already-cached default, so the only sound isolation is
 * the mock — unmocked, `● session 📋 idle` fails on any machine whose
 * settings set browser.defaultProfile.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { updateFooterStatus } from "../core/footer-status.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { seedSession } from "./helpers/session-fixtures.js";
import { mockCtx } from "./helpers/mock-pi.js";

// ─── Mocks ───────────────────────────────────────────────────────

const mockConfig = vi.hoisted(() => ({
	defaultProfile: "session",
	maxStorageStateSize: 10 * 1024 * 1024,
}));

vi.mock("../core/plugin-config.js", () => ({
	loadFullConfig: () => ({
		browser: mockConfig,
		plugins: { plugins: [], errors: [] },
	}),
	invalidateConfigCache: vi.fn(),
}));

// Mutable toggle-tier defaults so each state is testable without the
// pi-tool-masking registry (footer-status.ts reads only these three getters
// plus setLastCtx).
const mockToggle = vi.hoisted(() => ({
	on: true,
	learn: false,
	convDefault: undefined as string | undefined,
}));

vi.mock("../core/shared/portal-state.js", () => ({
	getToggleState: () => mockToggle.on,
	getLearnState: () => mockToggle.learn,
	getConversationDefaultProfile: () => mockToggle.convDefault,
	setLastCtx: vi.fn(),
	getLastCtx: () => null,
}));

// ─── Fixtures ────────────────────────────────────────────────────

/** Status string the bar rendered for the browser slot. */
function renderedStatus(overrides: Record<string, unknown> = {}): string {
	const ctx = mockCtx(overrides);
	updateFooterStatus(ctx);
	const calls = ctx.ui.setStatus.mock.calls as unknown as Array<
		[key: string, label: string]
	>;
	expect(calls).toHaveLength(1);
	const [key, label] = calls[0]!;
	expect(key).toBe("browser");
	return label;
}

/** Active session fixture (chromium → PW symbol). */
function addActive(
	profileName?: string,
	key = "browser-1",
	url = "https://example.com/",
): void {
	const s = seedSession(key, "chromium");
	s.currentUrl = url;
	if (profileName !== undefined) s.profileName = profileName;
}

/** Crashed-session fixture (no URL — crashed sessions are not active). */
function addCrashed(key: string): void {
	seedSession(key, "chromium").crashed = true;
}

beforeEach(() => {
	sessionManager.removeAll();
	mockToggle.on = true;
	mockToggle.learn = false;
	mockToggle.convDefault = undefined;
	mockConfig.defaultProfile = "session";
});

// ─── Disabled state ──────────────────────────────────────────────

describe("updateFooterStatus — browsing disabled", () => {
	it("renders '○ web off' with no profile component and no glyph", () => {
		mockToggle.on = false;
		expect(renderedStatus()).toBe("○ web off");
	});
});

// ─── Idle (no sessions) ──────────────────────────────────────────

describe("updateFooterStatus — idle", () => {
	it("settings default 'session' renders the literal word with 📋", () => {
		expect(renderedStatus()).toBe("● session 📋 idle");
	});

	it("settings default 'none' renders the literal word with 👻", () => {
		mockConfig.defaultProfile = "none";
		expect(renderedStatus()).toBe("● none 👻 idle");
	});

	it("settings default named profile renders with 👤", () => {
		mockConfig.defaultProfile = "work";
		expect(renderedStatus()).toBe("● work 👤 idle");
	});

	// Precedence: the conversation default outranks the settings default —
	// the same two-step merge resolveCookieTarget applies.
	it("conversation default 'shopping' outranks settings default 'work'", () => {
		mockConfig.defaultProfile = "work";
		mockToggle.convDefault = "shopping";
		expect(renderedStatus()).toBe("● shopping 👤 idle");
	});

	it("conversation default 'none' renders 👻 even over a named settings default", () => {
		mockConfig.defaultProfile = "work";
		mockToggle.convDefault = "none";
		expect(renderedStatus()).toBe("● none 👻 idle");
	});

	// A corrupt restored conversation default naming a `_session-*` profile
	// is refused by the resolver (foreign session name) — the bar shows no
	// target rather than ever rendering the internal name.
	it("a restored `_session-*` default renders as no target (none)", () => {
		mockToggle.convDefault = "_session-xyz";
		expect(renderedStatus()).toBe("● none 👻 idle");
	});

	// The resolver owns the session-id step: with no session id available a
	// 'session' target refuses, and the bar shows no target — the same
	// resolution the cookie commands apply.
	it("a 'session' default with no session id available renders none", () => {
		expect(renderedStatus({ sessionManager: undefined })).toBe(
			"● none 👻 idle",
		);
	});
});

// ─── Active / crashed / multi-session states ─────────────────────

describe("updateFooterStatus — session states", () => {
	it("active single session renders the profile-free state body under the record baseline", () => {
		mockConfig.defaultProfile = "work";
		// The active record's profile is the baseline and outranks the
		// settings default; the state body carries no profile tag.
		addActive("other");
		expect(renderedStatus()).toBe("● other 👤 PW: example.com");
	});

	it("crashed-only sessions keep the crash count after the profile component", () => {
		mockConfig.defaultProfile = "work";
		addCrashed("browser-1");
		addCrashed("browser-2");
		expect(renderedStatus()).toBe("● none 👻 2 crashed");
	});

	it("multiple sessions render the grouped count without the profile list", () => {
		mockConfig.defaultProfile = "work";
		addActive("work", "browser-1");
		addActive("shopping", "browser-2", "https://other.com/");
		expect(renderedStatus()).toBe("● work 👤 2 active (PW)");
	});
});

// ─── named-profile length cap ───────────────────────────────────

describe("updateFooterStatus — named-profile length cap", () => {
	it("a 25-char name truncates to 23 chars plus '…'", () => {
		mockToggle.convDefault = "w".repeat(25);
		expect(renderedStatus()).toBe(`● ${"w".repeat(23)}… 👤 idle`);
	});

	it("a 24-char name fits without truncation", () => {
		mockToggle.convDefault = "a".repeat(24);
		expect(renderedStatus()).toBe(`● ${"a".repeat(24)} 👤 idle`);
	});
});

// ─── Styling ─────────────────────────────────────────────────────

describe("updateFooterStatus — styling", () => {
	it("renders the profile component dim and the dot accent (success when learn is on)", () => {
		const fgCalls: Array<[string, string]> = [];
		const ctx = mockCtx({
			ui: {
				notify: vi.fn(),
				setStatus: vi.fn(),
				setWidget: vi.fn(),
				theme: {
					fg: (c: string, t: string) => {
						fgCalls.push([c, t]);
						return t;
					},
				},
				custom: vi.fn(async () => undefined),
				editor: vi.fn(async () => undefined),
			},
		});
		updateFooterStatus(ctx);
		// Order: profile component first, then the dot.
		expect(fgCalls).toEqual([
			["dim", "session 📋"],
			["accent", "●"],
		]);

		mockToggle.learn = true;
		fgCalls.length = 0;
		updateFooterStatus(ctx);
		expect(fgCalls).toEqual([
			["dim", "session 📋"],
			["success", "●"],
		]);
	});
});
