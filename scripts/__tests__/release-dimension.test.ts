/**
 * Tests for the bundle releaser's pure resolver (scripts/lib/dimension.mjs):
 * the moved/omitted/lower classification against the
 * ledger's last mention per child, the computed train version, the
 * ledger↔manifest agreement gate, and the ledger row appender. The CLI
 * pipeline itself is not unit-tested; it is
 * verified by a --dry-run rehearsal against the staged tarball.
 */
import { describe, expect, it } from "vitest";
import { resolveTrain, trainLedger, trainManifest } from "../lib/dimension.mjs";

// The worktree state under test: children at
// 0.8.0/0.8.0/0.8.1, dimension manifest untouched at 0.7.2 with ^0.7.2
// ranges, ledger's newest key 0.7.2.
const MANIFEST = {
	version: "0.7.2",
	dependencies: {
		"pi-lean-portal": "^0.7.2",
		"pi-lean-host": "^0.7.2",
		"pi-lean-search": "^0.7.2",
	},
};
const CHILD_VERSIONS = {
	"pi-lean-portal": "0.8.0",
	"pi-lean-host": "0.8.0",
	"pi-lean-search": "0.8.1",
};

type LedgerRow = { date: string } & Record<string, string>;

/** A minimal ledger ending at 0.7.2 with every child recorded. */
function ledger(
	tail: Record<string, LedgerRow> = {
		"0.7.2": {
			date: "2026-10-07",
			"pi-lean-portal": "0.7.2",
			"pi-lean-host": "0.7.2",
			"pi-lean-search": "0.7.2",
		},
	},
): Record<string, LedgerRow> {
	return {
		"0.1.0": {
			date: "2026-06-22",
			"pi-lean-portal": "0.1.0",
			"pi-lean-search": "0.1.0",
		},
		"0.7.1": {
			date: "2026-10-06",
			"pi-lean-portal": "0.7.1",
			"pi-lean-search": "0.7.1",
		},
		...tail,
	};
}

describe("resolveTrain", () => {
	it("computes the 0.7.2 → 0.8.0 train", () => {
		// Severity is read against each child's last ledger appearance (0.7.2
		// for all three), not against the previous published version: search's
		// 0.8.1 is a minor step over 0.7.2, so the train is a minor.
		const { record, target } = resolveTrain(CHILD_VERSIONS, MANIFEST, ledger());
		expect(target).toBe("0.8.0");
		expect(record).toEqual([
			{ child: "pi-lean-portal", version: "0.8.0", moved: true },
			{ child: "pi-lean-host", version: "0.8.0", moved: true },
			{ child: "pi-lean-search", version: "0.8.1", moved: true },
		]);
	});

	it("omits a child whose worktree version equals its last recorded version", () => {
		const versions = {
			"pi-lean-portal": "0.8.0",
			"pi-lean-host": "0.8.0",
			"pi-lean-search": "0.7.2",
		};
		const { record, target } = resolveTrain(versions, MANIFEST, ledger());
		expect(record).toEqual([
			{ child: "pi-lean-portal", version: "0.8.0", moved: true },
			{ child: "pi-lean-host", version: "0.8.0", moved: true },
			{ child: "pi-lean-search", version: "0.7.2", moved: false },
		]);
		expect(target).toBe("0.8.0");
	});

	it("reads the last mention through rows that skip the child", () => {
		// host is recorded at 0.7.0, then rows 0.7.1/0.7.2 skip it; a worktree
		// version below that must still compare against the last mention (0.7.0),
		// not against the newest row or the child's first version.
		const rows = {
			"0.7.0": {
				date: "2026-10-05",
				"pi-lean-portal": "0.7.0",
				"pi-lean-host": "0.7.0",
				"pi-lean-search": "0.7.0",
			},
			"0.7.1": {
				date: "2026-10-06",
				"pi-lean-portal": "0.7.1",
				"pi-lean-search": "0.7.1",
			},
			"0.7.2": {
				date: "2026-10-07",
				"pi-lean-portal": "0.7.2",
				"pi-lean-search": "0.7.2",
			},
		};
		const versions = {
			"pi-lean-portal": "0.8.0",
			"pi-lean-host": "0.6.9",
			"pi-lean-search": "0.8.1",
		};
		expect(() => resolveTrain(versions, MANIFEST, ledger(rows))).toThrow(
			/pi-lean-host worktree is at 0.6.9 but the ledger last recorded 0.7.0/,
		);
		// Above the last mention the child is moved, with severity read against
		// that mention (0.7.1 over 0.7.0 is a patch) — the train stays minor.
		const moved = resolveTrain(
			{ ...versions, "pi-lean-host": "0.7.1" },
			MANIFEST,
			ledger(rows),
		);
		expect(moved.record[1]).toEqual({
			child: "pi-lean-host",
			version: "0.7.1",
			moved: true,
		});
		expect(moved.target).toBe("0.8.0");
	});

	it("refuses a child below its last recorded version", () => {
		const versions = {
			"pi-lean-portal": "0.7.1",
			"pi-lean-host": "0.8.0",
			"pi-lean-search": "0.8.1",
		};
		expect(() => resolveTrain(versions, MANIFEST, ledger())).toThrow(
			/corruption, not a delta/,
		);
	});

	it("counts a child absent from every row as moved", () => {
		const rows = {
			"0.7.1": {
				date: "2026-10-06",
				"pi-lean-portal": "0.7.1",
				"pi-lean-search": "0.7.1",
			},
			"0.7.2": {
				date: "2026-10-07",
				"pi-lean-portal": "0.7.2",
				"pi-lean-search": "0.7.2",
			},
		};
		const versions = {
			"pi-lean-portal": "0.8.0",
			"pi-lean-host": "0.1.0",
			"pi-lean-search": "0.7.2",
		};
		const { record, target } = resolveTrain(versions, MANIFEST, ledger(rows));
		// Severity against 0.0.0: 0.1.0 is a minor step, so the train stays minor.
		expect(record[1]).toEqual({
			child: "pi-lean-host",
			version: "0.1.0",
			moved: true,
		});
		expect(target).toBe("0.8.0");
	});

	it("takes the maximum severity across moved children", () => {
		const versions = {
			"pi-lean-portal": "1.0.0",
			"pi-lean-host": "0.8.0",
			"pi-lean-search": "0.8.1",
		};
		const { target } = resolveTrain(versions, MANIFEST, ledger());
		expect(target).toBe("1.0.0");
	});

	it("refuses a train in which no child moved", () => {
		const versions = {
			"pi-lean-portal": "0.7.2",
			"pi-lean-host": "0.7.2",
			"pi-lean-search": "0.7.2",
		};
		expect(() => resolveTrain(versions, MANIFEST, ledger())).toThrow(
			/nothing to ship/,
		);
	});

	it("refuses a dependency set that is not CHILD_ORDER exactly", () => {
		expect(() =>
			resolveTrain(
				CHILD_VERSIONS,
				{ ...MANIFEST, dependencies: { "pi-lean-portal": "^0.7.2" } },
				ledger(),
			),
		).toThrow(/CHILD_ORDER/);
		expect(() =>
			resolveTrain(
				CHILD_VERSIONS,
				{
					...MANIFEST,
					dependencies: {
						...MANIFEST.dependencies,
						"pi-lean-extra": "^0.1.0",
					},
				},
				ledger(),
			),
		).toThrow(/CHILD_ORDER/);
	});

	it("refuses a newest ledger key ahead of the manifest version", () => {
		const rows = {
			"0.7.2": {
				date: "2026-10-07",
				"pi-lean-portal": "0.7.2",
				"pi-lean-host": "0.7.2",
				"pi-lean-search": "0.7.2",
			},
			"0.9.0": { date: "2026-10-08", "pi-lean-portal": "0.8.0" },
		};
		expect(() => resolveTrain(CHILD_VERSIONS, MANIFEST, ledger(rows))).toThrow(
			/disagrees/,
		);
	});

	it("refuses a manifest version ahead of the newest ledger key (missing row)", () => {
		expect(() =>
			resolveTrain(CHILD_VERSIONS, { ...MANIFEST, version: "0.7.3" }, ledger()),
		).toThrow(/missing from the ledger/);
	});

	it("refuses a non-x.y.z version in the worktree or the manifest", () => {
		expect(() =>
			resolveTrain(
				{ ...CHILD_VERSIONS, "pi-lean-host": "0.8.0-rc.1" },
				MANIFEST,
				ledger(),
			),
		).toThrow(/not x.y.z/);
		expect(() =>
			resolveTrain(
				CHILD_VERSIONS,
				{ ...MANIFEST, version: "0.7.2-beta" },
				ledger(),
			),
		).toThrow(/not x.y.z/);
	});
});

describe("trainManifest", () => {
	it("applies the train version and exact pins for every child, moved or not", () => {
		const next = trainManifest(
			MANIFEST,
			[
				{ child: "pi-lean-portal", version: "0.8.0", moved: true },
				{ child: "pi-lean-host", version: "0.8.0", moved: false },
				{ child: "pi-lean-search", version: "0.8.1", moved: false },
			],
			"0.8.0",
		);
		expect(next.version).toBe("0.8.0");
		expect(next.dependencies).toEqual({
			"pi-lean-portal": "0.8.0",
			"pi-lean-host": "0.8.0",
			"pi-lean-search": "0.8.1",
		});
		expect(next).not.toBe(MANIFEST);
	});
});

describe("trainLedger", () => {
	it("appends the moved children's row without touching existing rows", () => {
		const before = ledger();
		const next = trainLedger(before, "0.8.0", [
			{ child: "pi-lean-portal", version: "0.8.0", moved: true },
			{ child: "pi-lean-host", version: "0.8.0", moved: false },
		]);
		expect(next["0.8.0"]).toEqual({
			date: expect.any(String),
			"pi-lean-portal": "0.8.0",
		});
		expect(next["0.7.2"]).toEqual(before["0.7.2"]);
		expect(next["0.1.0"]).toEqual(before["0.1.0"]);
	});
});
