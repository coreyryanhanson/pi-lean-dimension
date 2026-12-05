/**
 * Unit tests for cookie-render.ts — the pure half of the `/web cookies`
 * rendering: table alignment, expiry formatting, the live-list wrapper,
 * the revival-hazard constants, and the refusal/degrade notices. The
 * context-touching export (`renderSavedCookies`) is covered handler-side
 * in cookies-command.test.ts.
 */

import { describe, it, expect } from "vitest";
import {
	formatLiveList,
	noneModeRefusal,
	degradeNotice,
	unreachableJarNotice,
	savedCorruptNotice,
	ALL_MODE_WRITE_HAZARD,
	CLEAR_REVIVAL_HAZARD,
	CURATED_REVIVAL_HAZARD,
	columnWidths,
	padColumns,
	formatCookieExpiry,
} from "../cookie-render.js";
import type { Cookie } from "../core/plugin-api.js";

describe("columnWidths / padColumns", () => {
	it("widens each column to its longest cell, headers included", () => {
		const widths = columnWidths([["sid", "example.com"]], ["Name", "Domain"]);
		expect(widths).toEqual([4, 11]);
	});
	it("the last column is left unpadded and rows join with two-space gaps", () => {
		const widths = columnWidths(
			[
				["a", "bb"],
				["ccc", "d"],
			],
			["H1", "H2"],
		);
		// Widths are [3, 2] (max of headers + cells); the last column is
		// unpadded, the gap is two spaces.
		const padded = [
			padColumns(["a", "bb"], widths),
			padColumns(["ccc", "d"], widths),
		];
		expect(padded[0]).toBe("a    bb");
		expect(padded[1]).toBe("ccc  d");
	});
});

describe("formatCookieExpiry", () => {
	it("renders the expiry date-only", () => {
		expect(formatCookieExpiry(1_700_000_000)).toBe("2023-11-14");
	});
	it("renders session cookies as Session", () => {
		expect(formatCookieExpiry(undefined)).toBe("Session");
		expect(formatCookieExpiry(-1)).toBe("Session");
	});
});

describe("formatLiveList", () => {
	const cookies: Cookie[] = [
		{
			name: "sid",
			value: "v".repeat(45),
			domain: ".example.com",
			path: "/",
			expires: 1_700_000_000,
			httpOnly: true,
		},
	];

	it("announces the count and aligns the table", () => {
		const out = formatLiveList(cookies, "shopping");
		expect(out).toContain("Live cookies for profile 'shopping' — 1 cookie(s):");
		expect(out).toContain("Name");
		// Header and rows share the column widths.
		const nameCol = out.split("\n").find((l) => l.includes("  Name"));
		const row = out.split("\n").find((l) => l.includes("sid"));
		expect(nameCol).toBeDefined();
		expect(row).toBeDefined();
		// Rows and header start at the same column.
		expect(nameCol!.indexOf("Name")).toBe(row!.indexOf("sid"));
	});
	it("truncates the value at 40 chars with an ellipsis", () => {
		const out = formatLiveList(cookies);
		expect(out).toContain("v".repeat(40) + "…");
	});
	it("renders the HttpOnly flag", () => {
		expect(formatLiveList(cookies)).toContain("HttpOnly");
	});
	it("renders empty jars per target kind", () => {
		expect(formatLiveList([], "shopping")).toBe(
			"No live cookies for profile 'shopping'.",
		);
		expect(formatLiveList([])).toBe(
			"No cookies found for the current session.",
		);
	});
	it("sorts dot-blind by domain so live and saved views line up", () => {
		const out = formatLiveList([
			{ name: "b", value: "v", domain: "zzz.com", path: "/" },
			{ name: "a", value: "v", domain: ".example.com", path: "/" },
		]);
		// Row order follows display order: "a" (example.com) before "b"
		// (zzz.com), regardless of insertion order.
		expect(out.indexOf("  a ")).toBeLessThan(out.indexOf("  b "));
	});
});

describe("noneModeRefusal / degradeNotice / unreachableJarNotice", () => {
	it("noneModeRefusal names the verb and the remedies", () => {
		const msg = noneModeRefusal("clear");
		expect(msg).toContain("no saved state to clear");
		expect(msg).toContain("/web profile <name>");
	});
	it("degradeNotice explains the missing pi session id", () => {
		expect(degradeNotice()).toContain("degraded to none");
	});
	it("unreachableJarNotice is empty for zero and neutral for a count", () => {
		expect(unreachableJarNotice(0)).toBe("");
		const msg = unreachableJarNotice(2);
		expect(msg).toContain("2 live session(s)");
		expect(msg).not.toContain("⚠");
	});
	it("savedCorruptNotice names the unreadable state and the verb", () => {
		const msg = savedCorruptNotice("shopping", "exporting");
		expect(msg).toContain("Saved state for profile 'shopping' is unreadable");
		expect(msg).toContain("exporting nothing");
	});
	it("the revival hazards each name the disk state their flow leaves behind", () => {
		expect(CLEAR_REVIVAL_HAZARD).toContain("still holds the old cookies");
		expect(CURATED_REVIVAL_HAZARD).toContain("still holds them");
		expect(ALL_MODE_WRITE_HAZARD).toContain("cookies and localStorage");
		// No leading indent — callers indent to their own detail depth.
		for (const h of [
			ALL_MODE_WRITE_HAZARD,
			CLEAR_REVIVAL_HAZARD,
			CURATED_REVIVAL_HAZARD,
		]) {
			expect(h.startsWith(" ")).toBe(false);
		}
	});
});
