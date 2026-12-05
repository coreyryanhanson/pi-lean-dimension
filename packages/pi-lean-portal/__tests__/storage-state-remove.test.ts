/**
 * `removeSavedCookies()` write-failure path — separated from the main
 * storage-state suite because it needs `renameSync` to fail, which a
 * module-level mock makes deterministic (real-FS failure states are
 * unreachable as root).  The seed state is written by hand because
 * `saveStorageState` itself would hit the mocked rename.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		renameSync: (...args: Parameters<typeof actual.renameSync>) => {
			renameCalls++;
			if (failRename) throw new Error("simulated rename failure");
			return actual.renameSync(...args);
		},
		unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
			if (failUnlink) throw new Error("simulated unlink failure");
			return actual.unlinkSync(...args);
		},
	};
});

let failUnlink = false;
let failRename = false;
/** renameSync call count — atomicWriteFileSync is its only caller, so this
 * observes whether a removal wrote anything. */
let renameCalls = 0;

import {
	profileDir,
	profileFilePath,
	loadStorageState,
	removeSavedCookies,
	deleteStorageState,
} from "../core/shared/storage-state.js";
import {
	rmSync,
	writeFileSync,
	mkdirSync,
	readFileSync,
	existsSync,
} from "node:fs";
import { uniqueName } from "./helpers/setup-temp-dir.js";

const TEST_COOKIE = {
	name: "session",
	value: "abc123",
	domain: ".example.com",
	path: "/",
	expires: 9999999999,
	httpOnly: true,
	secure: true,
	sameSite: "Lax" as const,
};

describe("removeSavedCookies() write failure", () => {
	const testProfile = uniqueName("_test_remove_fail");

	beforeAll(() => {
		failRename = true;
		mkdirSync(profileDir(testProfile), { recursive: true, mode: 0o700 });
		writeFileSync(
			profileFilePath(testProfile),
			JSON.stringify({
				_piVersion: 1,
				_savedAt: new Date().toISOString(),
				cookies: [TEST_COOKIE],
				origins: [],
			}),
			"utf-8",
		);
	});

	afterAll(() => {
		failRename = false;
		rmSync(profileDir(testProfile), { recursive: true, force: true });
	});

	it("maps a failed write to the error status, never ok", () => {
		const result = removeSavedCookies(testProfile);

		expect(result.status).toBe("error");
		if (result.status === "error") {
			expect(result.error).toContain("simulated rename failure");
		}
		// The old state is still on disk — the failed removal must not
		// report a removal that did not happen or leave a half-written
		// file behind.
		expect(loadStorageState(testProfile)!.cookies).toHaveLength(1);
		expect(
			JSON.parse(readFileSync(profileFilePath(testProfile), "utf-8")).cookies,
		).toHaveLength(1);
	});
});

describe("removeSavedCookies() with a filter", () => {
	/** Cookie fixture varying name/domain/path; other fields fixed. */
	function mkCookie(name: string, domain: string, path = "/") {
		return { ...TEST_COOKIE, name, domain, path };
	}

	function seedState(
		profile: string,
		cookies: Array<ReturnType<typeof mkCookie>>,
	): void {
		mkdirSync(profileDir(profile), { recursive: true, mode: 0o700 });
		writeFileSync(
			profileFilePath(profile),
			JSON.stringify({
				_piVersion: 1,
				_savedAt: new Date().toISOString(),
				cookies,
				origins: [
					{
						origin: "https://example.com",
						localStorage: [{ name: "k", value: "v" }],
					},
				],
			}),
			"utf-8",
		);
	}

	beforeEach(() => {
		failRename = false;
		renameCalls = 0;
	});

	it("removes only the matching subset and keeps the rest", () => {
		const profile = uniqueName("_test_remove_filter");
		seedState(profile, [
			mkCookie("sid", "example.com"),
			mkCookie("other", "example.com"),
			mkCookie("sid", "other.com"),
		]);

		const result = removeSavedCookies(
			profile,
			undefined,
			(c) => c.name === "sid" && c.domain === "example.com",
		);

		expect(result).toEqual({ status: "ok", removed: 1 });
		const state = JSON.parse(readFileSync(profileFilePath(profile), "utf-8"));
		expect(state.cookies).toEqual([
			mkCookie("other", "example.com"),
			mkCookie("sid", "other.com"),
		]);
		// Origins (localStorage) pass through untouched.
		expect(state.origins).toHaveLength(1);
	});

	it("a filter matching nothing skips the write entirely", () => {
		const profile = uniqueName("_test_remove_filter");
		seedState(profile, [mkCookie("a", "example.com")]);
		const before = readFileSync(profileFilePath(profile), "utf-8");

		const result = removeSavedCookies(profile, undefined, () => false);

		expect(result).toEqual({ status: "ok", removed: 0 });
		// A no-op removal must not rewrite the file — a concurrent writer's
		// unrelated saves must survive the no-op.
		expect(renameCalls).toBe(0);
		expect(readFileSync(profileFilePath(profile), "utf-8")).toBe(before);
	});

	it("corrupt saved state refuses untouched", () => {
		const profile = uniqueName("_test_remove_filter");
		mkdirSync(profileDir(profile), { recursive: true, mode: 0o700 });
		writeFileSync(profileFilePath(profile), "{not json", "utf-8");

		const result = removeSavedCookies(profile, undefined, () => true);

		expect(result).toEqual({ status: "corrupt" });
		expect(readFileSync(profileFilePath(profile), "utf-8")).toBe("{not json");
	});

	it("the filterless path removes the whole set, as clear uses it", () => {
		const profile = uniqueName("_test_remove_filter");
		seedState(profile, [
			mkCookie("a", "example.com"),
			mkCookie("b", "other.com"),
		]);

		const result = removeSavedCookies(profile);

		expect(result).toEqual({ status: "ok", removed: 2 });
		expect(
			JSON.parse(readFileSync(profileFilePath(profile), "utf-8")).cookies,
		).toHaveLength(0);
	});
});

describe("deleteStorageState() write failure", () => {
	const testProfile = uniqueName("_test_delete_fail");

	beforeAll(() => {
		mkdirSync(profileDir(testProfile), { recursive: true, mode: 0o700 });
		writeFileSync(
			profileFilePath(testProfile),
			JSON.stringify({
				_piVersion: 1,
				_savedAt: new Date().toISOString(),
				cookies: [],
				origins: [],
			}),
			"utf-8",
		);
	});

	afterAll(() => {
		failUnlink = false;
		rmSync(profileDir(testProfile), { recursive: true, force: true });
	});

	it("maps a failed unlink to the error status, never ok", () => {
		failUnlink = true;
		const result = deleteStorageState(testProfile);
		expect(result.status).toBe("error");
		if (result.status === "error") {
			expect(result.error).toContain("simulated unlink failure");
		}
		// The file is still on disk — the failed removal must not report
		// a removal that did not happen.
		expect(existsSync(profileFilePath(testProfile))).toBe(true);
	});
});
