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
		renameSync: () => {
			throw new Error("simulated rename failure");
		},
		unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
			if (failUnlink) throw new Error("simulated unlink failure");
			return actual.unlinkSync(...args);
		},
	};
});

let failUnlink = false;

import {
	profileDir,
	profileFilePath,
	loadStorageState,
	removeSavedCookies,
	deleteStorageState,
} from "../core/shared/storage-state.js";
import { rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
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
			JSON.parse(readFileSync(profileFilePath(testProfile), "utf-8"))
				.cookies,
		).toHaveLength(1);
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
