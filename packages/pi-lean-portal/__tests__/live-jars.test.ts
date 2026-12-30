/**
 * Unit tests for the shared destructive-write lifecycle in
 * core/live-jars.ts — the filtered sweep's per-session outcomes,
 * the exact-triple fan-out, and the corrupt-state policies.
 *
 * Handler-level behavior (which subcommand invokes the lifecycle and how
 * it renders the results) lives in cookies-command.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { rmSync, writeFileSync, readFileSync } from "node:fs";
import {
	profileFilePath,
	saveStorageState,
} from "../core/shared/storage-state.js";
import { clearProfileState } from "../core/live-jars.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { pluginRegistry } from "../core/plugin-registry.js";
import { uniqueName } from "./helpers/setup-temp-dir.js";
import {
	addLiveSession,
	jarCookie,
	readState,
	saveCookie,
} from "./helpers/cookie-fixtures.js";
import type { ResultBase } from "../core/plugin-api.js";

describe("clearProfileState with a filter", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		rmSync(process.env.PI_PORTAL_PROFILE_DIR!, {
			recursive: true,
			force: true,
		});
		sessionManager.removeAll();
		pluginRegistry.clear();
	});

	afterEach(() => {
		sessionManager.removeAll();
		pluginRegistry.clear();
	});

	it("removes the matched subset from the swept jar and the saved store", async () => {
		const profile = uniqueName("work");
		saveStorageState(profile, {
			cookies: [jarCookie("sid"), jarCookie("other")],
			origins: [
				{
					origin: "https://example.com",
					localStorage: [{ name: "k", value: "v" }],
				},
			],
		});
		const foreign = addLiveSession(profile, "browser-foreign");
		foreign.cookieResult.cookies = [jarCookie("sid"), jarCookie("other")];
		const foreignKey =
			sessionManager.getActiveSession("browser-foreign")!.contextKey;

		const { sweep, write } = await clearProfileState(profile, {
			mode: "cookies",
			filter: (c) => c.name === "sid",
		});

		expect(write).toEqual({
			status: "ok",
			removedCookies: 1,
			repairedCorrupt: false,
		});
		expect(sweep.sessions).toEqual([
			{ taskId: "browser-foreign", status: "removed", total: 1, removed: 1 },
		]);
		// The sweep's clearCookies call is the exact triple, not a whole-jar
		// clear and not a name-only one.
		expect(foreign.calls.get("clearCookies")).toEqual([
			[foreignKey, { name: "sid", domain: "example.com", path: "/" }],
		]);
		expect(readState(profile).cookies.map((c) => c.name)).toEqual(["other"]);
		// Origins (localStorage) pass through untouched — owned by
		// storage-state-remove.test.ts at the removeSavedCookies level.
	});

	it("a jar cookie without domain or path is skipped — never a name-only clear", async () => {
		const profile = uniqueName("work");
		const foreign = addLiveSession(profile, "browser-foreign");
		const foreignKey =
			sessionManager.getActiveSession("browser-foreign")!.contextKey;
		foreign.cookieResult.cookies = [
			{ name: "sid", value: "v" },
			jarCookie("sid"),
		];

		const { sweep } = await clearProfileState(profile, {
			mode: "cookies",
			filter: (c) => c.name === "sid",
		});

		expect(foreign.calls.get("clearCookies")).toEqual([
			[foreignKey, { name: "sid", domain: "example.com", path: "/" }],
		]);
		expect(sweep.sessions).toEqual([
			{ taskId: "browser-foreign", status: "removed", total: 1, removed: 1 },
		]);
	});

	it("a mid-batch clearCookies failure aborts the remaining triples — partial outcome", async () => {
		const profile = uniqueName("work");
		const foreign = addLiveSession(profile, "browser-foreign");
		foreign.cookieResult.cookies = [
			jarCookie("a"),
			jarCookie("b"),
			jarCookie("c"),
		];
		let clearCalls = 0;
		foreign.clearCookies = vi.fn(async (): Promise<ResultBase> => ({
			success: ++clearCalls !== 2,
		}));

		const { sweep } = await clearProfileState(profile, {
			mode: "cookies",
			filter: () => true,
		});

		expect(sweep.sessions).toEqual([
			{ taskId: "browser-foreign", status: "partial", total: 3, removed: 1 },
		]);
		// Aborted after the failed second triple — the third never ran.
		expect(foreign.clearCookies).toHaveBeenCalledTimes(2);
	});

	// Both shipped backends report read failure as success:false rather
	// than throwing — the outcome must match the thrown case exactly.
	it.each(["by throwing", "as success:false (no throw)"])(
		"a failed jar enumeration %s is a failed outcome with no removal attempt",
		async (how) => {
			const profile = uniqueName("work");
			const foreign = addLiveSession(profile, "browser-foreign");
			if (how === "by throwing") {
				foreign.cookieResult.cookies = [jarCookie("sid")];
				foreign.shouldThrow.add("getCookies");
			} else {
				foreign.cookieResult = { success: false, cookies: [], error: "boom" };
			}

			const { sweep } = await clearProfileState(profile, {
				mode: "cookies",
				filter: () => true,
			});

			// The matches (if any) survive — the jar could not be read.
			expect(sweep.sessions).toEqual([
				{ taskId: "browser-foreign", status: "failed", total: 0, removed: 0 },
			]);
			expect(foreign.calls.get("clearCookies")).toBeUndefined();
		},
	);

	it("per-session outcomes distinguish removed and failed across sessions", async () => {
		const profile = uniqueName("work");
		const okSession = addLiveSession(profile, "browser-ok");
		okSession.cookieResult.cookies = [jarCookie("a")];
		const failedSession = addLiveSession(profile, "browser-fail");
		failedSession.cookieResult.cookies = [jarCookie("b")];
		failedSession.shouldThrow.add("clearCookies");

		const { sweep } = await clearProfileState(profile, {
			mode: "cookies",
			filter: () => true,
		});

		expect(sweep.sessions).toEqual([
			{ taskId: "browser-ok", status: "removed", total: 1, removed: 1 },
			{ taskId: "browser-fail", status: "failed", total: 1, removed: 0 },
		]);
		expect(sweep.cleared).toBe(1);
		expect(sweep.failed).toBe(1);
	});

	it("a corrupt read surfacing after the sweep is reported corrupt, never repaired", async () => {
		const profile = uniqueName("work");
		saveCookie(profile, "disk-sid");
		const foreign = addLiveSession(profile, "browser-foreign");
		// Simulate the race: the saved state turns corrupt between the
		// refuse-mode probe and the saved-store re-read.
		const realGetCookies = foreign.getCookies.bind(foreign);
		foreign.getCookies = vi.fn(async (tid: string, urls?: string[]) => {
			const result = await realGetCookies(tid, urls);
			writeFileSync(profileFilePath(profile), "{not json");
			return result;
		});

		const { sweep, write } = await clearProfileState(profile, {
			mode: "cookies",
			onCorrupt: "refuse",
			filter: () => true,
		});

		// The jar removal already happened...
		expect(sweep.sessions).toEqual([
			{ taskId: "browser-foreign", status: "removed", total: 1, removed: 1 },
		]);
		expect(foreign.calls.get("clearCookies")).toBeDefined();
		// ...but the corrupt disk state is reported, not repaired.
		expect(write).toEqual({ status: "corrupt" });
		expect(readFileSync(profileFilePath(profile), "utf-8")).toBe("{not json");
	});

	it("excludeContextKey keeps excluding the caller's own jar on the unfiltered clear path", async () => {
		const profile = uniqueName("work");
		const own = addLiveSession(profile, "browser-1");
		const foreign = addLiveSession(profile, "browser-foreign");
		const ownKey = sessionManager.getActiveSession("browser-1")!.contextKey;

		const { sweep } = await clearProfileState(profile, {
			mode: "cookies",
			excludeContextKey: ownKey,
		});

		expect(own.calls.get("clearCookies")).toBeUndefined();
		expect(foreign.calls.get("clearCookies")).toBeDefined();
		// Unfiltered sweep reports session counts without per-session outcomes.
		expect(sweep).toEqual({ cleared: 1, failed: 0, unreachable: 0 });
	});

	it("a session that flips to another profile mid-fan-out stops there — the new owner's jar is never touched", async () => {
		const profile = uniqueName("work");
		const foreign = addLiveSession(profile, "browser-foreign");
		foreign.cookieResult.cookies = [jarCookie("a"), jarCookie("b")];
		let clearCalls = 0;
		foreign.clearCookies = vi.fn(async (): Promise<ResultBase> => {
			// Flip away between the triples — the between-calls re-check must
			// notice before the second clearCookies call.
			if (++clearCalls === 1) {
				sessionManager.getActiveSession("browser-foreign")!.profileName =
					uniqueName("elsewhere");
			}
			return { success: true };
		});

		const { sweep } = await clearProfileState(profile, {
			mode: "cookies",
			filter: () => true,
		});

		expect(sweep.sessions).toEqual([
			{ taskId: "browser-foreign", status: "partial", total: 2, removed: 1 },
		]);
		expect(foreign.clearCookies).toHaveBeenCalledTimes(1);
	});

	it("a session that flips before any removal is skipped silently — no outcome, no jar touch", async () => {
		const profile = uniqueName("work");
		const foreign = addLiveSession(profile, "browser-foreign");
		foreign.cookieResult.cookies = [jarCookie("a")];
		const realGetCookies = foreign.getCookies.bind(foreign);
		foreign.getCookies = vi.fn(async (tid: string, urls?: string[]) => {
			const result = await realGetCookies(tid, urls);
			// Flip away after enumeration, before the first removal call.
			sessionManager.getActiveSession("browser-foreign")!.profileName =
				uniqueName("elsewhere");
			return result;
		});

		const { sweep } = await clearProfileState(profile, {
			mode: "cookies",
			filter: () => true,
		});

		// No per-session outcome: the session left the profile before any
		// removal, so it is not a subject of the filtered sweep.
		expect(sweep.sessions).toEqual([]);
		expect(foreign.calls.get("clearCookies")).toBeUndefined();
	});
});
