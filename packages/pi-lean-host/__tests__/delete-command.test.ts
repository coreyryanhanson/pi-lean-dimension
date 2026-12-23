/**
 * /api delete command tests — temp api-guides dir fixture (no network).
 *
 * Covers:
 *  - whole-domain delete → interactive confirm, directory gone + cache
 *    invalidated (next catalog lookup empty — the ghost-guide fix).
 *  - single-guide delete (guide selector) → no confirm, that directory gone,
 *    siblings intact, cache invalidated.
 *  - non-existent → not-found message, nothing removed.
 *  - N-guide no-selector → disambiguation menu, nothing removed.
 *  - malformed-guide literal-dir fallback (findGuidesByDomain can't address
 *    an unparseable guide) → whole-domain delete of the literal dirName.
 *  - cancelled confirm → nothing removed; path-traversal guard.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	existsSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	setUserGuidesDir,
	invalidateCache,
	findGuidesByDomain,
	loadAllGuides,
} from "../core/guide-store.js";
import { runApiForTest } from "./api-command-adapter.js";
import { mockCtx, notifyText } from "./test-utils.js";

// ═══════════════════════════════════════════════════════════════════
// Fixtures
// ═══════════════════════════════════════════════════════════════════

function recipe(domain: string, shortName: string): string {
	return `---
schemaVersion: 1
kind: api
domains: [${domain}]
icon: ✅
shortName: ${shortName}
apiHost: https://${domain}
operations:
  - name: get
    via: restGet
    path: /x
    accept: json
---
`;
}

let tmpGuidesDir: string;

beforeEach(() => {
	tmpGuidesDir = mkdtempSync(join(tmpdir(), "host-delete-"));
	setUserGuidesDir(tmpGuidesDir);
	invalidateCache();
	// Malformed-guide tests load broken fixtures — silence the load-time
	// console.warn so it doesn't leak into test output.
	vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
	rmSync(tmpGuidesDir, { recursive: true, force: true });
});

function setupGuide(dirName: string, recipeText: string): void {
	const dir = join(tmpGuidesDir, dirName);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "guide.md"), recipeText, "utf-8");
	invalidateCache();
}

function setupMalformedGuide(dirName: string): void {
	const dir = join(tmpGuidesDir, dirName);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "guide.md"),
		`---\nkind: api\ndomains: [${dirName}]\nshortName: Broken\napiHost: https://${dirName}\noperations:\n  - name: get\n    via: bogus\n    path: /x\n    accept: json\n---\n`,
		"utf-8",
	);
	invalidateCache();
}

// ═══════════════════════════════════════════════════════════════════
// Whole-domain delete (confirm)
// ═══════════════════════════════════════════════════════════════════

describe("/api delete — whole-domain (confirm)", () => {
	it("confirms, removes the directory, and invalidates the cache", async () => {
		setupGuide("delete", recipe("delete.test", "Delete"));
		const ctx = mockCtx();
		await runApiForTest("delete delete.test", ctx);

		expect(ctx.ui.confirm).toHaveBeenCalled();
		expect(existsSync(join(tmpGuidesDir, "delete"))).toBe(false);
		expect(notifyText(ctx)).toContain("Deleted API guide 'delete'");
		// Cache invalidated — the next lookup sees nothing (ghost-guide fix).
		expect(findGuidesByDomain("delete.test")).toEqual([]);
		expect(loadAllGuides().guides["delete"]).toBeUndefined();
	});

	it("removes nothing when the confirm is cancelled", async () => {
		setupGuide("delete", recipe("delete.test", "Delete"));
		const ctx = mockCtx({
			ui: { notify: vi.fn(), confirm: vi.fn(() => false) },
		});
		await runApiForTest("delete delete.test", ctx);

		expect(notifyText(ctx)).toContain("Cancelled — nothing deleted.");
		expect(existsSync(join(tmpGuidesDir, "delete"))).toBe(true);
	});

	it("headless (no UI) skips the confirm and deletes", async () => {
		setupGuide("delete", recipe("delete.test", "Delete"));
		const ctx = mockCtx({ hasUI: false });
		await runApiForTest("delete delete.test", ctx);

		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(existsSync(join(tmpGuidesDir, "delete"))).toBe(false);
	});
});

// ═══════════════════════════════════════════════════════════════════
// Single-guide delete (guide selector, no confirm)
// ═══════════════════════════════════════════════════════════════════

describe("/api delete — single-guide (selector)", () => {
	it("deletes one guide by shortName with no confirm, siblings intact", async () => {
		// Two guides claim the same domain (multi-recipe), different dirs.
		setupGuide("alpha", recipe("multi.example", "Alpha"));
		setupGuide("beta", recipe("multi.example", "Beta"));
		const ctx = mockCtx();
		await runApiForTest("delete multi.example --guide=beta", ctx);

		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(existsSync(join(tmpGuidesDir, "beta"))).toBe(false);
		expect(existsSync(join(tmpGuidesDir, "alpha"))).toBe(true);
		expect(notifyText(ctx)).toContain("Deleted API guide 'beta'");
		// Sibling still resolvable after cache invalidation.
		expect(findGuidesByDomain("multi.example").map((m) => m.dirName)).toEqual([
			"alpha",
		]);
	});

	it("reports a no-match selector and removes nothing", async () => {
		setupGuide("alpha", recipe("multi.example", "Alpha"));
		setupGuide("beta", recipe("multi.example", "Beta"));
		const ctx = mockCtx();
		await runApiForTest("delete multi.example --guide=nope", ctx);

		expect(notifyText(ctx)).toContain("No guide named 'nope'");
		expect(existsSync(join(tmpGuidesDir, "alpha"))).toBe(true);
		expect(existsSync(join(tmpGuidesDir, "beta"))).toBe(true);
	});
});

// ═══════════════════════════════════════════════════════════════════
// Not-found + disambiguation + malformed fallback
// ═══════════════════════════════════════════════════════════════════

describe("/api delete — not-found / menu / malformed fallback", () => {
	it("reports not-found for a non-existent domain and removes nothing", async () => {
		const ctx = mockCtx();
		await runApiForTest("delete ghost.example", ctx);

		expect(notifyText(ctx)).toContain("No API guide for 'ghost.example'");
		expect(ctx.ui.confirm).not.toHaveBeenCalled();
	});

	it("returns the disambiguation menu for an N-guide domain with no selector", async () => {
		setupGuide("alpha", recipe("multi.example", "Alpha"));
		setupGuide("beta", recipe("multi.example", "Beta"));
		const ctx = mockCtx();
		await runApiForTest("delete multi.example", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("2 API guides for 'multi.example'");
		expect(text).toContain("Alpha");
		expect(text).toContain("Beta");
		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(existsSync(join(tmpGuidesDir, "alpha"))).toBe(true);
		expect(existsSync(join(tmpGuidesDir, "beta"))).toBe(true);
	});

	it("picks a guide interactively (TUI) and deletes it without confirm", async () => {
		setupGuide("alpha", recipe("multi.example", "Alpha"));
		setupGuide("beta", recipe("multi.example", "Beta"));
		const ctx = mockCtx({
			mode: "tui",
			ui: {
				notify: vi.fn(),
				confirm: vi.fn(),
				custom: vi.fn(async () => "beta"),
			},
		});
		await runApiForTest("delete multi.example", ctx);

		// Picked the specific guide — no confirm (explicit selection), only that
		// directory removed, cache invalidated, sibling intact.
		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(existsSync(join(tmpGuidesDir, "beta"))).toBe(false);
		expect(existsSync(join(tmpGuidesDir, "alpha"))).toBe(true);
		expect(notifyText(ctx)).toContain("Deleted API guide 'beta'");
		expect(findGuidesByDomain("multi.example").map((m) => m.dirName)).toEqual([
			"alpha",
		]);
	});

	it("deletes a malformed guide by its literal dirName (unreadable domains block)", async () => {
		// A guide whose frontmatter won't parse — findGuidesByDomain can't
		// address it by routing domain, but the malformed catalog line shows
		// the dirName, so /api delete <dirName> recovers it.
		setupMalformedGuide("broken.example");
		// Sanity: the malformed guide is NOT resolvable by routing domain.
		expect(findGuidesByDomain("broken.example")).toEqual([]);

		const ctx = mockCtx();
		await runApiForTest("delete broken.example", ctx);

		expect(ctx.ui.confirm).toHaveBeenCalled();
		expect(existsSync(join(tmpGuidesDir, "broken.example"))).toBe(false);
		expect(notifyText(ctx)).toContain("Deleted API guide 'broken.example'");
	});

	it("refuses --guide on a malformed guide literal dir without deleting", async () => {
		setupMalformedGuide("broken.example");
		const ctx = mockCtx();
		await runApiForTest("delete broken.example --guide=nope", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("No guide named 'nope'");
		expect(text).toContain("without --guide");
		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(existsSync(join(tmpGuidesDir, "broken.example"))).toBe(true);
	});

	it("rejects a path-traversal domain before any filesystem access", async () => {
		const ctx = mockCtx();
		await runApiForTest("delete ../../etc", ctx);

		expect(notifyText(ctx)).toContain("Invalid domain");
		expect(ctx.ui.confirm).not.toHaveBeenCalled();
	});
});

// ═══════════════════════════════════════════════════════════════════
// Spec routing outcomes
// ═══════════════════════════════════════════════════════════════════

describe("/api delete — guide selector outcomes", () => {
	it("rejects an invalid --guide= on a single-guide domain without deleting", async () => {
		setupGuide("single", recipe("single.test", "Single"));
		const ctx = mockCtx();
		await runApiForTest("delete single.test --guide=nope", ctx);

		expect(notifyText(ctx)).toContain("No guide named 'nope'");
		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(existsSync(join(tmpGuidesDir, "single"))).toBe(true);
	});

	it("--guide=help targets and deletes a guide named help", async () => {
		setupGuide("alpha", recipe("multi.example", "Alpha"));
		setupGuide("beta", recipe("multi.example", "Beta"));
		setupGuide("help", recipe("multi.example", "help"));
		const ctx = mockCtx();
		await runApiForTest("delete multi.example --guide=help", ctx);

		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(existsSync(join(tmpGuidesDir, "help"))).toBe(false);
		expect(existsSync(join(tmpGuidesDir, "alpha"))).toBe(true);
		expect(existsSync(join(tmpGuidesDir, "beta"))).toBe(true);
	});
});
