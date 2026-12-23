/**
 * Guide-store tests — once-per-process load-warning suppression behavior.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	getUserGuidesDir,
	setUserGuidesDir,
	invalidateCache,
	loadAllGuides,
	_resetLoadWarningsForTest,
} from "../core/guide-store.js";

let tmpGuidesDir: string;
let savedGuidesDir: string;

beforeEach(() => {
	savedGuidesDir = getUserGuidesDir();
	tmpGuidesDir = mkdtempSync(join(tmpdir(), "host-guide-store-"));
	setUserGuidesDir(tmpGuidesDir);
	invalidateCache();
	_resetLoadWarningsForTest();
});

afterEach(() => {
	setUserGuidesDir(savedGuidesDir);
	invalidateCache();
	rmSync(tmpGuidesDir, { recursive: true, force: true });
});

function setupGuide(dirName: string, recipeText: string): void {
	const dir = join(tmpGuidesDir, dirName);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "guide.md"), recipeText, "utf-8");
	invalidateCache();
}

describe("load-time warning suppression (once per process)", () => {
	it("emits warnings on the first cold scan, then suppresses on later scans", () => {
		// Divergent folder: shortName BOE slugs to "boe", folder is "boe.es" —
		// malformed, so its per-guide warning must fire exactly once at startup.
		setupGuide(
			"boe.es",
			`---
schemaVersion: 1
kind: api
domains: [boe.es]
icon: ✅
shortName: BOE
apiHost: https://boe.es
operations:
  - name: get
    via: restGet
    path: /x
    accept: json
---
`,
		);
		const notify = vi.fn();

		// First cold scan (pi startup): the per-guide warning fires.
		loadAllGuides(notify);
		expect(notify).toHaveBeenCalled();
		const msgs = notify.mock.calls.map((c) => String(c[0])).join("\n");
		expect(msgs).toContain("Malformed guide");

		// Later scans (navigating chats / running commands): suppressed.
		notify.mockClear();
		invalidateCache();
		loadAllGuides(notify);
		expect(notify).not.toHaveBeenCalled();
	});
});
