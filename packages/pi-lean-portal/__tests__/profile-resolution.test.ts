/**
 * Direct unit tests for core/profile-resolution.ts. The resolvers are pure —
 * every ambient value arrives via gatherProfileTiers, whose own ambient
 * reads (mocked loadFullConfig() below, plus portal-state) are covered by
 * its own describe — so resolution tests pass literal tiers and run against
 * the PI_PORTAL_PROFILE_DIR temp dir from setup-temp-dir.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	profileDir,
	sessionProfileName,
} from "../core/shared/storage-state.js";
import {
	gatherProfileTiers,
	resolveNavigateProfile,
	resolveProfileTarget,
	type ProfileTiers,
} from "../core/profile-resolution.js";
import { setConversationDefaultProfile } from "../core/shared/portal-state.js";
import { uniqueName } from "./helpers/setup-temp-dir.js";

// loadFullConfig() serves a module-global cache, so the settings default
// must be mocked for machine-independent gathering (same pattern as
// footer-status.test.ts).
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

const PI_SESSION = "test-session-1234";

/** Narrow a resolution to its refusal branch (throws on success). */
function refusalOf(r: ReturnType<typeof resolveNavigateProfile>) {
	if (r.kind !== "refusal")
		throw new Error(`expected refusal, got ${JSON.stringify(r)}`);
	return r;
}

describe("resolveNavigateProfile", () => {
	const created: string[] = [];

	afterEach(() => {
		for (const name of created)
			rmSync(profileDir(name), { recursive: true, force: true });
		created.length = 0;
	});

	it("resolves an explicit 'none' to no profile", () => {
		expect(
			resolveNavigateProfile(
				{ explicit: "none", piSessionId: PI_SESSION },
				"agent",
			),
		).toEqual({
			kind: "none",
			degraded: false,
		});
	});

	it("resolves 'session' to the conversation's own _session-* name", () => {
		const r = resolveNavigateProfile(
			{ explicit: "session", piSessionId: PI_SESSION },
			"agent",
		);
		expect(r).toEqual({
			kind: "session",
			profileName: sessionProfileName(PI_SESSION),
		});
	});

	it("accepts the conversation's own _session-* name even when the dir is missing", () => {
		const own = sessionProfileName(PI_SESSION);
		const r = resolveNavigateProfile(
			{ explicit: own, piSessionId: PI_SESSION },
			"agent",
		);
		expect(r).toEqual({ kind: "session", profileName: own });
	});

	it("refuses a foreign _session-* name without creating a directory", () => {
		const r = resolveNavigateProfile(
			{ explicit: "_session-someone-else", piSessionId: PI_SESSION },
			"agent",
		);
		expect(refusalOf(r).error).toContain("managed internally");
		expect(existsSync(profileDir("_session-someone-else"))).toBe(false);
	});

	it("resolves an existing named profile without touching the dir", () => {
		const name = uniqueName("existing");
		mkdirSync(profileDir(name), { recursive: true });
		created.push(name);
		const r = resolveNavigateProfile(
			{ explicit: name, piSessionId: PI_SESSION },
			"agent",
		);
		expect(r).toEqual({ kind: "named", profileName: name });
	});
});

describe("resolveProfileTarget", () => {
	it("applies explicit > conversation default > record baseline > settings default", () => {
		const t = (tiers: ProfileTiers) =>
			resolveProfileTarget(tiers, "fallback-none");
		expect(
			t({ explicit: "a", conversationDefault: "c", recordBaseline: "b" }),
		).toEqual({
			kind: "named",
			profileName: "a",
		});
		expect(t({ conversationDefault: "c", recordBaseline: "b" })).toEqual({
			kind: "named",
			profileName: "c",
		});
		expect(t({ recordBaseline: "b", settingsDefault: "session" })).toEqual({
			kind: "named",
			profileName: "b",
		});
		// the settings default rides in tiers; parseBrowserConfig defaults it
		// to "session" — unresolvable without a session id, resolved with one.
		expect(t({ settingsDefault: "session" })).toEqual({
			kind: "none",
			degraded: true,
		});
		expect(t({ settingsDefault: "session", piSessionId: PI_SESSION })).toEqual({
			kind: "session",
			profileName: sessionProfileName(PI_SESSION),
		});
	});

	it("treats a null record baseline as an explicit none and an undefined baseline as absent", () => {
		const t = (tiers: ProfileTiers) =>
			resolveProfileTarget(tiers, "fallback-none");
		expect(
			t({
				recordBaseline: null,
				settingsDefault: "session",
				piSessionId: PI_SESSION,
			}),
		).toEqual({ kind: "none", degraded: false });
		expect(
			t({
				recordBaseline: undefined,
				settingsDefault: "session",
				piSessionId: PI_SESSION,
			}),
		).toEqual({
			kind: "session",
			profileName: sessionProfileName(PI_SESSION),
		});
		expect(t({ conversationDefault: "none", recordBaseline: "b" })).toEqual({
			kind: "none",
			degraded: false,
		});
	});

	it("a deliberate 'none' is not degraded", () => {
		expect(resolveProfileTarget({ explicit: "none" }, "fallback-none")).toEqual(
			{
				kind: "none",
				degraded: false,
			},
		);
	});

	it("an unresolvable session target degrades under fallback-none and refuses under refuse", () => {
		const tiers = { explicit: "session", piSessionId: undefined } as const;
		expect(resolveProfileTarget(tiers, "fallback-none")).toEqual({
			kind: "none",
			degraded: true,
		});
		const refused = resolveProfileTarget(tiers, "refuse");
		expect(refused.kind).toBe("refusal");
		if (refused.kind === "refusal")
			expect(refused.error).toContain("Cannot resolve the session profile");
	});

	it("refuses an invalid named profile", () => {
		const r = resolveProfileTarget({ explicit: "not a valid name!" }, "refuse");
		expect(r.kind).toBe("refusal");
	});
});

describe("gatherProfileTiers", () => {
	afterEach(() => {
		setConversationDefaultProfile(undefined);
	});

	it("assembles the ambient tier snapshot — the one ambient read point", () => {
		setConversationDefaultProfile("shopping");
		expect(
			gatherProfileTiers(
				{ sessionManager: { getSessionId: () => PI_SESSION } },
				"work",
			),
		).toEqual({
			explicit: "work",
			conversationDefault: "shopping",
			settingsDefault: "session",
			piSessionId: PI_SESSION,
		});
	});

	it("omits unset ambient values", () => {
		setConversationDefaultProfile(undefined);
		expect(gatherProfileTiers({})).toEqual({
			explicit: undefined,
			conversationDefault: undefined,
			settingsDefault: "session",
			piSessionId: undefined,
		});
	});
});
