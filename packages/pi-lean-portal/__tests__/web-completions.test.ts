/**
 * `/web` argument-completion suppliers plus the registerCommand wiring seam
 * through pi-input's completion walker.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CompletionSlot } from "pi-input/command";
import initBrowserToggle, {
	resetToggleModuleState,
} from "../browser-toggle.js";
import { webCompletionSuppliers } from "../core/web-completions.js";
import {
	deleteProfileDir,
	ensureProfileDir,
	profilesRoot,
} from "../core/shared/storage-state.js";
import { mockPi } from "./helpers/mock-pi.js";

type Completer = (prefix: string) => Promise<unknown[] | null>;

const NAMES = ["alpha", "beta", "zeta"] as const;
const LEGACY_DIRS = ["on", "-legacy", "bad.name"] as const;

const slot = (words: string[] = []): CompletionSlot => ({
	position: words.length,
	words,
	flags: [],
	name: "name",
});

let completer: Completer;
let createdDirs: string[];

async function values(prefix: string): Promise<string[]> {
	const result = await completer(prefix);
	return (result ?? []).map((item) => (item as { value: string }).value);
}

beforeAll(() => {
	const root = profilesRoot();
	createdDirs = [...NAMES, ...LEGACY_DIRS].map((name) => join(root, name));
	for (const dir of createdDirs) mkdirSync(dir, { recursive: true });

	resetToggleModuleState();
	const { pi } = mockPi();
	initBrowserToggle(pi);
	const options = (pi.registerCommand as ReturnType<typeof vi.fn>).mock
		.calls[0]?.[1] as { getArgumentCompletions?: Completer } | undefined;
	if (typeof options?.getArgumentCompletions !== "function") {
		throw new Error("getArgumentCompletions was not wired on /web");
	}
	completer = options.getArgumentCompletions;
});

afterAll(() => {
	for (const dir of createdDirs) rmSync(dir, { recursive: true, force: true });
});

describe("/web completion suppliers", () => {
	it("profile/switch completes valid named profiles, filtered by partial", () => {
		expect(webCompletionSuppliers["profile/switch"]!("", slot())).toEqual([
			...NAMES,
		]);
		expect(webCompletionSuppliers["profile/switch"]!("be", slot())).toEqual([
			"beta",
		]);
	});

	it("profile/mutate completes clear/delete only and drops legacy invalid dirs", () => {
		expect(
			webCompletionSuppliers["profile/mutate"]!("", slot(["clear"])),
		).toEqual([...NAMES]);
		expect(
			webCompletionSuppliers["profile/mutate"]!("", slot(["delete"])),
		).toEqual([...NAMES]);
		expect(
			webCompletionSuppliers["profile/mutate"]!("", slot(["create"])),
		).toEqual([]);
	});

	it("cookie payload slots have no suppliers", () => {
		expect(webCompletionSuppliers["cookies/remove"]).toBeUndefined();
		expect(webCompletionSuppliers["cookies/forget"]).toBeUndefined();
		expect(webCompletionSuppliers["cookies/import"]).toBeUndefined();
		expect(webCompletionSuppliers["cookies/export"]).toBeUndefined();
	});

	it("invalidates when profile directories are created or removed", () => {
		const added = `added-${process.pid}`;
		ensureProfileDir(added);
		try {
			expect(webCompletionSuppliers["profile/switch"]!("", slot())).toContain(
				added,
			);
		} finally {
			deleteProfileDir(added);
		}
		expect(webCompletionSuppliers["profile/switch"]!("", slot())).not.toContain(
			added,
		);
	});

	it("cache is keyed by profilesRoot()", () => {
		const original = process.env.PI_PORTAL_PROFILE_DIR!;
		const alternate = `${original}-alternate-${process.pid}`;
		mkdirSync(join(alternate, "alt-only"), { recursive: true });
		try {
			process.env.PI_PORTAL_PROFILE_DIR = alternate;
			expect(webCompletionSuppliers["profile/switch"]!("", slot())).toEqual([
				"alt-only",
			]);
			process.env.PI_PORTAL_PROFILE_DIR = original;
			expect(webCompletionSuppliers["profile/switch"]!("", slot())).toEqual([
				...NAMES,
			]);
		} finally {
			process.env.PI_PORTAL_PROFILE_DIR = original;
			rmSync(alternate, { recursive: true, force: true });
		}
	});
});

describe("/web argumentCompletions wiring", () => {
	it("completes vocabulary, profile inventories, flags, and --help", async () => {
		expect(await values("")).toEqual(
			expect.arrayContaining(["on ", "cookies ", "--help "]),
		);
		expect(await values("profile ")).toEqual(
			expect.arrayContaining([
				"profile list ",
				"profile alpha ",
				"profile --help ",
			]),
		);
		const cookie = await values("cookies remove ");
		expect(cookie).toEqual(
			expect.arrayContaining([
				"cookies remove --confirm ",
				"cookies remove --help ",
			]),
		);
		const install = await values("install --chromium ");
		expect(install).toEqual(
			expect.arrayContaining([
				"install --chromium --firefox ",
				"install --chromium --help ",
			]),
		);
	});
});
