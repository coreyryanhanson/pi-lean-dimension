/**
 * Router profile dispatch tests — validates that the router's navigate()
 * function correctly handles the `profile` parameter:
 *
 * - profile="none" (default): fresh context, no persistence
 * - profile="session": persist for this conversation
 * - Named profile: profile-specific state, auto-save on cleanup
 * - Invalid profile names: rejected with clear error
 * - profile="none" with existing session: old context cleaned up
 * - profile mode / profile name surfaced in result
 *
 * All tests use a MockPlugin (no real browser).
 */

import {
	describe,
	it,
	expect,
	beforeAll,
	afterAll,
	beforeEach,
	afterEach,
	vi,
} from "vitest";
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pluginRegistry } from "../core/plugin-registry.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { contextKeyFor } from "../core/shared/context-key.js";
import {
	saveStorageState,
	deleteStorageState,
	loadStorageState,
	profileDir,
	ensureProfileDir,
} from "../core/shared/storage-state.js";
import { MockPlugin, makeConfig } from "./helpers/mock-plugin.js";
import { uniqueName } from "./helpers/setup-temp-dir.js";

/** Extract the options object from the single navigate call `mock` recorded. */
function navOptions(mock: MockPlugin): Record<string, unknown> {
	const navCalls = mock.calls.get("navigate");
	expect(navCalls).toHaveLength(1);
	const [, , , options] = navCalls![0] as [
		string,
		string,
		number,
		Record<string, unknown>,
	];
	return options;
}

// Partial mock: ensureProfileDir delegates to the real implementation
// (real fs); the mkdir-failure test overrides it via vi.mocked().
vi.mock("../core/shared/storage-state.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../core/shared/storage-state.js")>();
	return { ...actual, ensureProfileDir: vi.fn(actual.ensureProfileDir) };
});

/**
 * Shared piSessionId for tests that use profile="session".
 * Simulates the value passed by tools/browser-navigate.ts from
 * ctx.sessionManager.getSessionId().
 */
const TEST_PI_SESSION_ID = "test-session-001";

// Mock plugin-config (router.ts reaches it transitively via
// profile-resolution); router tests pass tier values explicitly, so the
// mocked settings default is never read.
vi.mock("../core/plugin-config.js", () => ({
	loadFullConfig: () => ({
		browser: {
			defaultProfile: "none",
			maxStorageStateSize: 10 * 1024 * 1024,
		},
		plugins: { plugins: [], errors: [] },
	}),
}));

// Must import router AFTER the mock is set up
import * as router from "../core/router.js";

// ─── Setup ───────────────────────────────────────────────────────

describe("Router session / profile dispatch", () => {
	let mock: MockPlugin;

	// Explicitly-passed named profiles must exist on disk — materialize
	// the names these tests navigate with.
	beforeAll(() => {
		mkdirSync(profileDir("work"), { recursive: true });
		mkdirSync(profileDir("shopping"), { recursive: true });
	});

	afterAll(() => {
		rmSync(profileDir("work"), { recursive: true, force: true });
		rmSync(profileDir("shopping"), { recursive: true, force: true });
	});

	beforeEach(() => {
		pluginRegistry.clear();
		mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
	});

	afterEach(async () => {
		await sessionManager.removeAll();
		pluginRegistry.clear();
	});

	// ─── Backend errorKind passthrough ────────────────────────────

	describe("normalizes plugin throws", () => {
		it("disposes a fresh navigate record when plugin.navigate throws", async () => {
			mock.shouldThrow.add("navigate");

			const result = await router.navigate("https://example.com");

			expect(result.success).toBe(false);
			expect(result.error).toBe("navigate failed");
			expect(sessionManager.getActiveSession("default")).toBeUndefined();
			expect(mock.calls.get("cleanup")).toBeDefined();
		});

		it("returns navigation failure when resume snapshot throws", async () => {
			await router.navigate("https://example.com");
			mock.shouldThrow.add("snapshot");

			const result = await router.navigate(undefined);

			expect(result.success).toBe(false);
			expect(result.error).toBe("snapshot failed");
		});
	});

	describe("backend errorKind passthrough", () => {
		it("forwards errorKind=not-installed from the plugin failure to the NavResult", async () => {
			mock.navResult = {
				success: false,
				error: "Browser not installed. Run /web install to install it.",
				errorKind: "not-installed",
			};

			const result = await router.navigate("https://example.com");

			expect(result.success).toBe(false);
			expect(result.errorKind).toBe("not-installed");
		});
	});

	// ─── Default: profile="none" ──────────────────────────────

	describe("default (no profile)", () => {
		const noneCases: Array<{
			label: string;
			opts: { tiers?: { explicit: string } };
		}> = [
			{ label: "omitted", opts: {} },
			{ label: 'explicit "none"', opts: { tiers: { explicit: "none" } } },
		];
		it.each(noneCases)(
			"creates session with persistState=false when profile is $label",
			async ({ opts }) => {
				const result = await router.navigate("https://example.com", opts);

				expect(result.success).toBe(true);
				expect(result.profileMode).toBe("none");
				expect(result.profileName).toBeUndefined();

				const session = sessionManager.getActiveSession("default");
				expect(session).toBeDefined();
				expect(session?.persistState).toBe(false);
				expect(session?.profileName).toBeUndefined();
			},
		);

		// Switching to none tears down the old context for any persistent
		// starting profile (named or session-scoped).
		it.each(["work", "session"] as const)(
			'profile="none" destroys an existing %s session',
			async (start) => {
				await router.navigate("https://example.com", {
					tiers: {
						explicit: start,
						piSessionId: start === "session" ? TEST_PI_SESSION_ID : undefined,
					},
				});
				expect(sessionManager.getActiveSession("default")?.persistState).toBe(
					true,
				);
				mock.calls.delete("navigate");

				const result = await router.navigate("https://example.com/other", {
					tiers: { explicit: "none" },
				});

				expect(result.success).toBe(true);
				expect(result.profileMode).toBe("none");
				expect(result.profileName).toBeUndefined();

				// Switching to none retires the old context: cleanup runs (with its
				// state save under the old profile) before the session is flipped.
				expect(mock.calls.get("cleanup")?.length).toBe(1);

				const session = sessionManager.getActiveSession("default");
				expect(session?.persistState).toBe(false);
				expect(session?.profileName).toBeUndefined();
			},
		);
	});

	// ─── profile="session" ───────────────────────────────────────

	describe('profile="session"', () => {
		it("resolves to session-scoped profile when piSessionId is available", async () => {
			const result = await router.navigate("https://example.com", {
				tiers: { explicit: "session", piSessionId: TEST_PI_SESSION_ID },
			});

			expect(result.success).toBe(true);
			expect(result.profileName).toContain("_session-");
			expect(result.profileName).toContain(TEST_PI_SESSION_ID);
			expect(result.profileMode).toBe("session");

			const session = sessionManager.getActiveSession("default");
			expect(session?.persistState).toBe(true);
			expect(session?.profileName).toContain("_session-");
		});

		it('without piSessionId, profile="session" falls back to "none"', async () => {
			// The fallback warns — the agent asked for persistence and got none.
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				const result = await router.navigate("https://example.com", {
					tiers: { explicit: "session" },
				});

				expect(result.success).toBe(true);
				expect(result.profileMode).toBe("none");
				expect(result.profileName).toBeUndefined();
				expect(warnSpy).toHaveBeenCalled();

				const session = sessionManager.getActiveSession("default");
				expect(session?.persistState).toBe(false);
			} finally {
				warnSpy.mockRestore();
			}
		});
	});

	// ─── Named profile ──────────────────────────────────────────

	describe("named profile", () => {
		it("uses the profile name in the session and result", async () => {
			const result = await router.navigate("https://example.com", {
				tiers: { explicit: "work" },
			});

			expect(result.success).toBe(true);
			expect(result.profileName).toBe("work");

			const session = sessionManager.getActiveSession("default");
			expect(session?.persistState).toBe(true);
			expect(session?.profileName).toBe("work");
		});

		it("triggers cleanup if switching from a different profile", async () => {
			await router.navigate("https://example.com", {
				tiers: { explicit: "work" },
			});
			mock.calls.delete("navigate");
			mock.calls.delete("cleanup");

			// cleanup (and its state save) must run while the session record
			// still names the OLD profile, before it flips to the new one.
			let sawProfileAtCleanup: string | null | undefined;
			const realCleanup = mock.cleanup.bind(mock);
			vi.spyOn(mock, "cleanup").mockImplementation(async (tid) => {
				sawProfileAtCleanup =
					sessionManager.getSessionByContextKey(tid)?.profileName;
				return realCleanup(tid);
			});

			// Switch to a different profile — should clean up old context
			await router.navigate("https://example.com", {
				tiers: { explicit: "shopping" },
			});

			// Old context retired before the session flipped to "shopping",
			// so its cookies persist under "work"
			expect(mock.calls.get("cleanup")?.length).toBe(1);
			expect(sawProfileAtCleanup).toBe("work");

			// Navigate was called again for a fresh context; profile ownership
			// lives on the session record, not in plugin options.
			const navArgs = mock.calls.get("navigate")?.[0] as unknown[];
			expect(navArgs[3]).not.toHaveProperty("profile");
			const session = sessionManager.getActiveSession("default");
			expect(session?.profileName).toBe("shopping");
		});

		it("closes the prior backend on a profile switch", async () => {
			const other = new MockPlugin("other");
			pluginRegistry.register(other, makeConfig({ name: "other" }));

			await router.navigate("https://example.com", {
				strategy: "mock",
				tiers: { explicit: "work" },
			});
			mock.calls.delete("cleanup");
			other.calls.delete("cleanup");

			await router.navigate("https://example.com", {
				strategy: "other",
				tiers: { explicit: "shopping" },
			});

			expect(mock.calls.get("cleanup")?.length).toBe(1);
			expect(other.calls.get("cleanup")).toBeUndefined();
			const session = sessionManager.getActiveSession("default");
			expect(session?.pluginName).toBe("other");
			expect(session?.profileName).toBe("shopping");
		});

		it("parks the prior backend when switching backends on the same profile", async () => {
			const other = new MockPlugin("other");
			pluginRegistry.register(other, makeConfig({ name: "other" }));

			await router.navigate("https://example.com", {
				strategy: "mock",
				tiers: { explicit: "work" },
			});
			mock.calls.delete("cleanup");

			await router.navigate("https://example.com", {
				strategy: "other",
				tiers: { explicit: "work" },
			});

			expect(mock.calls.get("cleanup")).toBeUndefined();
			expect(
				sessionManager
					.getSessionsForConversation("default")
					.filter((s) => !s.crashed),
			).toHaveLength(2);
			const session = sessionManager.getActiveSession("default");
			expect(session?.pluginName).toBe("other");
			expect(session?.profileName).toBe("work");
		});
	});

	// ─── Invalid profile names ──────────────────────────────────

	describe("invalid profile names", () => {
		// Validation rules themselves are pinned in storage-state.test.ts
		// (sanitizeProfileName); this pins only how a bad name surfaces
		// through router.navigate.
		it("refuses an invalid profile name as profile-refusal", async () => {
			const result = await router.navigate("https://example.com", {
				tiers: { explicit: "" },
			});

			expect(result.success).toBe(false);
			expect(result.error).toContain("Profile name must be a non-empty string");
			expect(result.errorKind).toBe("profile-refusal");
		});

		it("refuses a reserved /web command word with the shared validation message", async () => {
			const result = await router.navigate("https://example.com", {
				tiers: { explicit: "import" },
			});

			expect(result.success).toBe(false);
			expect(result.errorKind).toBe("profile-refusal");
			expect(result.error).toContain(
				"'import' is a reserved /web command word",
			);
		});
	});

	// ─── Explicit named-profile existence ──────────────────

	describe("explicit named-profile existence", () => {
		it("refuses a nonexistent explicitly-passed named profile without creating it", async () => {
			const name = uniqueName("refused");
			const result = await router.navigate("https://example.com", {
				tiers: { explicit: name },
			});

			expect(result.success).toBe(false);
			expect(result.errorKind).toBe("profile-refusal");
			expect(result.error).toContain(`Profile '${name}' does not exist.`);
			// Existing named profiles are listed for near-miss self-correction —
			// the wording/cap/fallback shape is covered by the pure
			// formatProfileRefusal tests.
			expect(result.error).toContain("work");

			// The absence is the contract — no lazy-create
			expect(existsSync(profileDir(name))).toBe(false);
		});

		// Own/foreign _session-* acceptance and refusal are pinned at the unit
		// level in profile-resolution.test.ts; the invalid-name describe below
		// pins how a refusal surfaces through router.navigate.
	});
});

// ─── Non-agent default profile materialization ─────────────────
// A conversation default and a settings default (the settingsDefault tier)
// take the identical non-agent branch in resolveNavigateProfile, so each
// behavior is tested once per source.

describe("non-agent default profile materialization", () => {
	let mock: MockPlugin;
	let warnSpy: ReturnType<typeof vi.spyOn>;

	// How each source delivers the nonexistent profile name to navigate().
	const sources: Array<
		[
			label: string,
			opts: (name: string) => {
				tiers: { settingsDefault?: string; conversationDefault?: string };
			},
		]
	> = [
		[
			"conversation default",
			(name) => ({ tiers: { conversationDefault: name } }),
		],
		["settings default", (name) => ({ tiers: { settingsDefault: name } })],
	];

	beforeEach(() => {
		pluginRegistry.clear();
		mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
		warnSpy = vi.spyOn(console, "warn");
		warnSpy.mockImplementation(() => {});
	});

	afterEach(async () => {
		warnSpy.mockRestore();
		vi.mocked(ensureProfileDir).mockReset();
		await sessionManager.removeAll();
		pluginRegistry.clear();
	});

	it.each(sources)(
		"materializes a nonexistent %s named profile",
		async (_label, opts) => {
			const name = uniqueName("default-materialize");
			try {
				const result = await router.navigate("https://example.com", opts(name));

				expect(result.success).toBe(true);
				expect(result.profileMode).toBe("named");
				expect(result.profileName).toBe(name);
				// The user decision stands — the dir is created, not refused.
				expect(existsSync(profileDir(name))).toBe(true);
			} finally {
				rmSync(profileDir(name), { recursive: true, force: true });
			}
		},
	);

	it.each(sources)(
		"falls back to session with a warning when the %s cannot be created",
		async (_label, opts) => {
			const name = uniqueName("default-uncreatable");
			vi.mocked(ensureProfileDir).mockImplementation(() => {
				throw new Error("EACCES: permission denied");
			});

			const result = await router.navigate("https://example.com", {
				tiers: { ...opts(name).tiers, piSessionId: TEST_PI_SESSION_ID },
			});

			// The fallback mirrors the one used when profile='session' can't
			// resolve — the request never lands on a different named profile.
			expect(result.success).toBe(true);
			expect(result.profileMode).toBe("session");
			expect(result.profileName).toContain(TEST_PI_SESSION_ID);
			expect(warnSpy).toHaveBeenCalled();
		},
	);
});

// ─── Router profile-tier routing ────────────────────────

describe("Router profile-tier routing", () => {
	let mock: MockPlugin;

	// "shopping" is used as an explicit named profile in these tests and must
	// exist on disk.
	beforeAll(() => {
		mkdirSync(profileDir("shopping"), { recursive: true });
	});

	afterAll(() => {
		rmSync(profileDir("shopping"), { recursive: true, force: true });
	});

	beforeEach(() => {
		pluginRegistry.clear();
		mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
	});

	afterEach(async () => {
		await sessionManager.removeAll();
		pluginRegistry.clear();
	});

	it("defaults to the settingsDefault tier's session profile when a piSessionId is available", async () => {
		const result = await router.navigate("https://example.com", {
			tiers: { settingsDefault: "session", piSessionId: TEST_PI_SESSION_ID },
		});

		expect(result.success).toBe(true);
		expect(result.profileName).toContain("_session-");
		expect(result.profileMode).toBe("session");

		const session = sessionManager.getActiveSession("default");
		expect(session?.profileName).toContain("_session-");
		expect(session?.persistState).toBe(true);
	});

	it("uses explicit profile='none' even when the settingsDefault tier says 'session'", async () => {
		const result = await router.navigate("https://example.com", {
			taskId: "custom-task",
			tiers: { explicit: "none", settingsDefault: "session" },
		});

		expect(result.success).toBe(true);
		expect(result.profileMode).toBe("none");
		expect(result.profileName).toBeUndefined();

		const session = sessionManager.getActiveSession("custom-task");
		expect(session?.persistState).toBe(false);
	});

	it("still accepts an explicit named profile over the settingsDefault tier", async () => {
		const result = await router.navigate("https://example.com", {
			tiers: { explicit: "shopping", settingsDefault: "session" },
		});

		expect(result.success).toBe(true);
		expect(result.profileName).toBe("shopping");
		expect(result.profileMode).toBe("named");

		const session = sessionManager.getActiveSession("default");
		expect(session?.profileName).toBe("shopping");
		expect(session?.persistState).toBe(true);
	});

	it("navigates when the settingsDefault tier names an existing profile", async () => {
		const result = await router.navigate("https://example.com", {
			tiers: { settingsDefault: "shopping" },
		});

		expect(result.success).toBe(true);
		expect(result.profileMode).toBe("named");
		expect(result.profileName).toBe("shopping");
	});

	it("conversation default 'none' beats a named settingsDefault tier", async () => {
		const result = await router.navigate("https://example.com", {
			tiers: { conversationDefault: "none", settingsDefault: "shopping" },
		});

		expect(result.success).toBe(true);
		expect(result.profileMode).toBe("none");
		expect(result.profileName).toBeUndefined();
	});
});

// ─── Profile storage state load from disk ──────────────────────

describe("profile storage state load from disk", () => {
	const SAVED_PROFILE = uniqueName("test-persistence-saved");
	const FRESH_PROFILE = uniqueName("test-persistence-fresh");
	const CORRUPT_PROFILE = uniqueName("test-persistence-corrupt");

	const TEST_STATE = {
		cookies: [
			{
				name: "consent",
				value: "accepted",
				domain: ".example.com",
				path: "/",
				expires: Date.now() / 1000 + 3600,
				httpOnly: false,
				secure: false,
				sameSite: "Lax" as const,
			},
		],
		origins: [],
	};

	beforeAll(() => {
		// FRESH_PROFILE has an existing but empty dir — literal first use of an
		// explicitly-passed named profile is a refusal, so "no saved state"
		// is tested against an existing dir.
		mkdirSync(profileDir(FRESH_PROFILE), { recursive: true });
		// Write known state for SAVED_PROFILE
		saveStorageState(SAVED_PROFILE, TEST_STATE);
		// Write corrupt JSON for CORRUPT_PROFILE
		try {
			const dir = profileDir(CORRUPT_PROFILE);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "storage-state.json"), "not valid json");
		} catch {
			/* ok */
		}
	});

	afterAll(() => {
		deleteStorageState(SAVED_PROFILE);
		deleteStorageState(FRESH_PROFILE);
		deleteStorageState(CORRUPT_PROFILE);
	});

	let mock: MockPlugin;

	beforeEach(() => {
		pluginRegistry.clear();
		mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
	});

	afterEach(async () => {
		await sessionManager.removeAll();
		pluginRegistry.clear();
	});

	it("passes storageState when named profile has saved state on disk", async () => {
		const result = await router.navigate("https://example.com", {
			tiers: { explicit: SAVED_PROFILE },
		});
		expect(result.success).toBe(true);

		const options = navOptions(mock);
		const state = options.storageState as { cookies: Array<{ name: string }> };
		expect(state.cookies).toHaveLength(1);
		expect(state.cookies[0]!.name).toBe("consent");
	});

	// `loadStorageState` yields no state for all three: no profile requested,
	// an existing-but-empty dir, and an unreadable state file.
	it.each([
		{ label: 'profile="none"', tiers: { explicit: "none" } },
		{ label: "empty profile dir", tiers: { explicit: FRESH_PROFILE } },
		{
			label: "corrupt storage-state file",
			tiers: { explicit: CORRUPT_PROFILE },
		},
	])("does not pass storageState for $label", async ({ tiers }) => {
		const result = await router.navigate("https://example.com", { tiers });
		expect(result.success).toBe(true);

		const options = navOptions(mock);
		expect(options.storageState).toBeUndefined();
	});

	it("failed navigate suppresses the auto-save", async () => {
		mock.navResult = { success: false, error: "boom" };
		const exportSpy = vi.spyOn(mock, "exportStorageState");

		const result = await router.navigate("https://example.com", {
			tiers: { explicit: SAVED_PROFILE },
		});
		expect(result.success).toBe(false);
		expect(mock.calls.get("cleanup")).toHaveLength(1);
		expect(exportSpy).not.toHaveBeenCalled();
		expect(sessionManager.getActiveSession("default")).toBeUndefined();
	});
});

// ─── Same-context checkpoint ───────────────────────────────────

describe("same-profile navigation checkpoint", () => {
	let mock: MockPlugin;
	let profile: string;

	beforeEach(() => {
		pluginRegistry.clear();
		sessionManager.removeAll();
		mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
		profile = uniqueName("checkpoint");
		mkdirSync(profileDir(profile), { recursive: true });
	});

	afterEach(async () => {
		await sessionManager.removeAll();
		pluginRegistry.clear();
		deleteStorageState(profile);
		rmSync(profileDir(profile), { recursive: true, force: true });
	});

	it("exports live state before navigating the same profile", async () => {
		await router.navigate("https://example.com", {
			tiers: { explicit: profile },
		});
		mock.storageStateResult = {
			cookies: [
				{
					name: "session",
					value: "live",
					domain: ".example.com",
					path: "/",
					expires: Date.now() / 1000 + 3600,
					httpOnly: false,
					secure: false,
					sameSite: "Lax",
				},
			],
			origins: [],
		};

		const events: string[] = [];
		const realExport = mock.exportStorageState.bind(mock);
		vi.spyOn(mock, "exportStorageState").mockImplementation(async (id) => {
			events.push("export");
			return realExport(id);
		});
		const realNavigate = mock.navigate.bind(mock);
		vi.spyOn(mock, "navigate").mockImplementation(async (...args) => {
			events.push("navigate");
			return realNavigate(...args);
		});

		const result = await router.navigate("https://example.com/second", {
			tiers: { explicit: profile },
		});

		expect(result.success).toBe(true);
		expect(events).toEqual(["export", "navigate"]);
		const saved = loadStorageState(profile);
		expect(saved?.cookies[0]?.name).toBe("session");
	});

	it("does not checkpoint when the target context is not live", async () => {
		const contextKey = contextKeyFor("default", "mock");
		await router.navigate("https://example.com", {
			tiers: { explicit: profile },
		});
		mock.liveTaskIds.delete(contextKey);
		mock.calls.delete("exportStorageState");

		const result = await router.navigate("https://example.com/second", {
			tiers: { explicit: profile },
		});

		expect(result.success).toBe(true);
		expect(mock.calls.get("exportStorageState")).toBeUndefined();
	});
});
