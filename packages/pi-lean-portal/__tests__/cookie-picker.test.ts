/**
 * Unit tests for the CookiePickerComponent TUI dialog (the multi-select
 * picker behind `/web cookies remove` / `forget` curation): filtering,
 * selection semantics, the arrow-key commit-row shortcuts, and rendering.
 *
 * Handler-level picker flow (what rows are built and what happens to the
 * checked ids) lives in cookies-command.test.ts.
 */

import { describe, it, expect } from "vitest";
import {
	CookiePickerComponent,
	cookiePickerRows,
	domainPickerRows,
} from "../cookie-picker.js";

describe("CookiePickerComponent", () => {
	const theme = { fg: (_c: string, t: string) => t };

	/** Three-row fixture; ids/matches stand in for cookie triples. */
	function makeComponent(opts: { initialFilter?: string } = {}): {
		comp: CookiePickerComponent;
		committed: string[][];
		cancelled: () => number;
	} {
		const rows = [
			{
				id: "a",
				cols: ["alpha", "example.com", "/"],
				match: "alpha example.com",
			},
			{
				id: "b",
				cols: ["beta", "api.example.com", "/"],
				match: "beta api.example.com",
			},
			{ id: "c", cols: ["gamma", "other.com", "/"], match: "gamma other.com" },
		];
		const committed: string[][] = [];
		let cancels = 0;
		const comp = new CookiePickerComponent(
			{
				title: "Remove cookies — profile 'work'",
				commitLabel: "Remove",
				commitNoun: "cookie",
				rowNoun: "cookie row",
				rows,
				onCommit: (ids) => committed.push(ids),
				onCancel: () => cancels++,
				...opts,
			},
			theme,
		);
		return { comp, committed, cancelled: () => cancels };
	}

	it("typing narrows the view over the match fields and the checked set survives filtering", () => {
		const { comp, cancelled } = makeComponent();
		comp.handleInput("\r"); // toggle row a
		expect([...comp.checked]).toEqual(["a"]);
		for (const ch of "bet") comp.handleInput(ch);
		expect(comp.filteredItems.map((r) => r.id)).toEqual(["b"]);
		comp.handleInput("\x01"); // ctrl+a — filtered rows only
		expect([...comp.checked].sort()).toEqual(["a", "b"]);
		comp.handleInput("\x1b"); // esc clears the filter first
		expect(comp.searchValue).toBe("");
		expect(comp.filteredItems).toHaveLength(3);
		expect([...comp.checked].sort()).toEqual(["a", "b"]);
		expect(cancelled()).toBe(0);
	});

	it("esc cancels only once the filter is already empty", () => {
		const { comp, cancelled } = makeComponent();
		comp.handleInput("x");
		comp.handleInput("\x1b");
		expect(comp.searchValue).toBe("");
		expect(cancelled()).toBe(0);
		comp.handleInput("\x1b");
		expect(cancelled()).toBe(1);
	});

	it("ctrl+x clears only the filtered rows, leaving hidden checks intact", () => {
		const { comp } = makeComponent();
		comp.handleInput("\x01"); // ctrl+a — all three
		expect(comp.checked.size).toBe(3);
		for (const ch of "bet") comp.handleInput(ch);
		comp.handleInput("\x18"); // ctrl+x — filtered rows only
		expect([...comp.checked].sort()).toEqual(["a", "c"]);
	});

	it("the commit row sits past the last row, guards an empty commit, and resolves the checked ids", () => {
		const { comp, committed } = makeComponent();
		comp.handleInput("\x1b[B"); // down ×4 — past all rows onto the commit row
		comp.handleInput("\x1b[B");
		comp.handleInput("\x1b[B");
		comp.handleInput("\x1b[B");
		comp.handleInput("\r");
		expect(committed).toEqual([]);
		comp.handleInput("\x1b[A"); // up — back onto the last row
		expect(comp.notice).toBe("");
		comp.handleInput("\r"); // toggle row c
		comp.handleInput("\x1b[B"); // down — commit row again
		comp.handleInput("\r");
		expect(committed).toEqual([["c"]]);
	});

	it("→ jumps to the commit row and ← restores the row you came from", () => {
		const { comp, committed } = makeComponent();
		comp.handleInput("\x1b[B"); // down to row b (index 1)
		comp.handleInput("\x1b[C"); // right — commit row
		comp.handleInput("\x1b[D"); // left — back to row b
		expect(comp.selectedIndex).toBe(1);
		comp.handleInput("\r"); // toggle row b
		comp.handleInput("\x1b[C"); // right — commit row
		comp.handleInput("\r");
		expect(committed).toEqual([["b"]]);
	});

	it("← from the commit row after a ↓-walk lands on the last row", () => {
		const { comp } = makeComponent();
		for (let i = 0; i < 4; i++) comp.handleInput("\x1b[B"); // down ×4 — commit row
		comp.handleInput("\x1b[D"); // left
		expect(comp.selectedIndex).toBe(2); // last row
	});

	it("← on a list row is a no-op", () => {
		const { comp } = makeComponent();
		comp.handleInput("\x1b[C"); // right to commit, remembering row 0
		comp.handleInput("\x1b[D"); // back to row 0
		comp.handleInput("\x1b[D"); // no-op on a list row
		expect(comp.selectedIndex).toBe(0);
	});

	it("an initial filter pre-filters the view without shrinking the pool", () => {
		const { comp } = makeComponent({ initialFilter: "gamma" });
		expect(comp.filteredItems.map((r) => r.id)).toEqual(["c"]);
		comp.handleInput("\x1b"); // esc clears the filter
		expect(comp.filteredItems).toHaveLength(3);
	});

	it("the commit row renders even when the filter matches nothing", () => {
		const { comp } = makeComponent();
		for (const ch of "zzz") comp.handleInput(ch);
		const lines = comp.render(80).join("\n");
		expect(lines).toContain("(no match)");
		expect(lines).toContain("Remove 0 cookies");
	});
});

describe("picker row order", () => {
	it("cookie rows sort dot-blind by domain, then name, then path", () => {
		const rows = cookiePickerRows([
			{ name: "zeta", value: "v", domain: "example.com", path: "/" },
			{ name: "beta", value: "v", domain: "api.example.com", path: "/" },
			{ name: "alpha", value: "v", domain: ".example.com", path: "/sub" },
		]);
		// api.example.com first; the .example.com variant lands in the
		// example.com bucket and sorts by name within it.
		expect(rows.map((r) => r.cols[0])).toEqual(["beta", "alpha", "zeta"]);
	});

	it("domain rows sort by domain", () => {
		const rows = domainPickerRows([
			{ name: "a", value: "v", domain: "zeta.com" },
			{ name: "b", value: "v", domain: ".alpha.com" },
		]);
		expect(rows.map((r) => r.id)).toEqual(["alpha.com", "zeta.com"]);
	});
});
