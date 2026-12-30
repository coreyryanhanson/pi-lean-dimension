/**
 * Snapshot output shaping — compaction, caching notice, dialog events,
 * fingerprint, and dialog detection from the parsed element cache.
 */

import { describe, it, expect, afterEach } from "vitest";
import { existsSync } from "node:fs";
import {
	compactSnapshot,
	presentSnapshot,
	dialogDetectedFromCache,
} from "../core/snapshot-output.js";
import { removeAllSnapshotFiles } from "../core/shared/snapshot-cache.js";
import type { AriaCachedNode } from "../core/shared/accessibility-tree.js";

function node(role: string): AriaCachedNode {
	return {
		ref: "e1",
		role,
		name: "",
		props: [],
		depth: 0,
		raw: "",
		occurrenceIndex: 0,
	};
}

afterEach(() => {
	removeAllSnapshotFiles();
});

describe("snapshot output presentation", () => {
	it("caches long snapshots and appends fingerprint and dialog events", () => {
		const raw = "- tree [test] content " + "word ".repeat(800).trim();
		const result = presentSnapshot({
			contextKey: "t1",
			rawSnapshot: raw,
			elementCount: 3,
			fingerprint: "abc123",
			dialogEvents: [
				{ type: "alert", message: "hello", handledAs: "accepted" },
			],
			elementCache: null,
		});

		expect(result.snapshot).toContain("Full snapshot cached at");
		expect(result.snapshot).toContain("fingerprint:abc123");
		expect(result.snapshot).toContain("[alert] hello (auto-accepted)");
		expect(result.dialogDetected).toBe(false);

		const path = result.snapshot.match(
			/\/[^\n]*snapshot-t1-[a-f0-9]+-\d+\.txt/,
		)?.[0];
		expect(path).toBeDefined();
		expect(existsSync(path!)).toBe(true);
	});

	it("detects dialog roles from the element cache", () => {
		expect(dialogDetectedFromCache(new Map([["e1", node("dialog")]]))).toBe(
			true,
		);
		expect(
			dialogDetectedFromCache(new Map([["e1", node("alertdialog")]])),
		).toBe(true);
		expect(dialogDetectedFromCache(new Map([["e1", node("button")]]))).toBe(
			false,
		);
		expect(dialogDetectedFromCache(null)).toBe(false);
	});

	it("returns the raw tree plus dialog events when compact=false", () => {
		const raw = "- tree [test] " + "word ".repeat(800).trim();
		const result = presentSnapshot({
			contextKey: "t3",
			rawSnapshot: raw,
			elementCount: 3,
			fingerprint: "fp",
			dialogEvents: [{ type: "alert", message: "hi" }],
			compact: false,
		});
		expect(result.snapshot).toContain(raw);
		expect(result.snapshot).toContain("[alert] hi");
		expect(result.snapshot).not.toContain("Full snapshot cached at");
		expect(result.snapshot).not.toContain("fingerprint:");
	});

	it("returns an empty snapshot for an empty raw tree", () => {
		const result = presentSnapshot({
			contextKey: "t2",
			rawSnapshot: "",
			elementCount: 0,
			fingerprint: "fp",
			dialogEvents: undefined,
			elementCache: new Map([["e1", node("alertdialog")]]),
		});
		expect(result.snapshot).toBe("");
		expect(result.dialogDetected).toBe(true);
	});

	it("preserves dialog events when the raw tree is empty", () => {
		const result = presentSnapshot({
			contextKey: "t4",
			rawSnapshot: "",
			elementCount: 0,
			fingerprint: "fp",
			dialogEvents: [{ type: "alert", message: "hi" }],
		});
		expect(result.snapshot).toContain("[alert] hi");
	});
});

describe("compactSnapshot()", () => {
	it("returns short snapshots unchanged", () => {
		const short = '- button "Click me"\n- link "More"\n';
		const result = compactSnapshot(short, 2);
		expect(result).toBe(short);
	});

	it("truncates medium snapshots at a newline boundary near 2500 chars", () => {
		// Create a snapshot in the medium range (2800-8000 chars)
		const content = "line content here\n".repeat(200); // ~3600 chars
		const result = compactSnapshot(content, 30);
		expect(result.length).toBeLessThan(content.length);
		// Should include element count hint
		expect(result).toContain("30 elements");
		// Should end with a truncation note
		expect(result).toContain("more chars");
	});

	it("preserves top section for very large snapshots (>8000)", () => {
		const content = "top-section-data-line\n".repeat(500); // ~12500 chars
		const result = compactSnapshot(content, 100);
		expect(result.length).toBeLessThan(content.length);
		// Should preserve roughly the top part
		expect(result).toContain("top-section-data-line");
	});

	it("handles empty snapshots gracefully", () => {
		const result = compactSnapshot("", 0);
		expect(result).toBe("");
	});

	it("includes element count hint in truncation notes", () => {
		const content = "x\n".repeat(2000); // 4000 chars — over the truncation threshold
		const result = compactSnapshot(content, 15);
		expect(result).toMatch(/\d+ elements/);
	});

	it("omits element count when count is zero", () => {
		const content = "x\n".repeat(2000); // 4000 chars — over the truncation threshold
		const result = compactSnapshot(content, 0);
		expect(result).not.toMatch(/\d+ elements/);
	});
});
