/**
 * Fixture tests for compose-changelog.mjs: the renderer turns published
 * child tarballs plus releases.json into the bundle's full-history
 * CHANGELOG.md. The synthetic fixture covers the refusal list and rendering
 * properties; the real bytes are rehearsed against published
 * tarballs by release-dimension.mjs --dry-run. The prettier-clean property
 * is pinned here with the ignore list bypassed, since .prettierignore will
 * match the generated path and would silently pass otherwise.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { composeChangelog } from "../compose-changelog.mjs";

const dirs: string[] = [];

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Write one extracted child tree (package.json + CHANGELOG.md). */
function writeChild(
	dir: string,
	child: string,
	version: string,
	changelog: string,
): void {
	mkdirSync(join(dir, child), { recursive: true });
	writeFileSync(
		join(dir, child, "package.json"),
		JSON.stringify({ name: child, version }),
	);
	writeFileSync(join(dir, child, "CHANGELOG.md"), changelog);
}

function childChangelog(entries: Entries): string {
	let out = "# Changelog\n\n## [Unreleased]\n";
	for (const [version, body] of entries)
		out += `\n## [${version}] - 2026-01-01\n${body}`;
	return out;
}

function expectRefusal(fn: () => unknown, fragment: string): void {
	try {
		fn();
		expect.unreachable(`expected a refusal mentioning '${fragment}'`);
	} catch (err) {
		expect((err as Error).message).toContain(fragment);
	}
}

type Entries = Array<[version: string, body: string]>;
type Ledger = Record<string, Record<string, string>>;

const PORTAL_FILLER: Entries = [["0.1.0", "\n### Added\n\n- portal\n"]];
const HOST_FILLER: Entries = [["0.1.0", "\n### Added\n\n- host\n"]];
const SEARCH_FILLER: Entries = [["0.1.0", "\n### Added\n\n- search\n"]];

const FILLER_LEDGER: Ledger = {
	"0.1.0": {
		date: "2026-08-15",
		"pi-lean-portal": "0.1.0",
		"pi-lean-host": "0.1.0",
		"pi-lean-search": "0.1.0",
	},
};

/**
 * One extracted child tree per child (all at 0.1.0 unless overridden) plus
 * the matching default ledger row. An override replaces a child's changelog
 * entries; the child's package.json version is its newest entry's version.
 * Tests needing raw changelog bytes or a mismatched manifest overwrite the
 * extracted files after the fixture returns.
 */
function fixture({
	portal = PORTAL_FILLER,
	host = HOST_FILLER,
	search = SEARCH_FILLER,
	ledger = FILLER_LEDGER,
}: {
	portal?: Entries;
	host?: Entries;
	search?: Entries;
	ledger?: Ledger;
} = {}): { dir: string; ledger: Ledger } {
	const dir = mkdtempSync(join(tmpdir(), "compose-test-"));
	dirs.push(dir);
	writeEntries(dir, "pi-lean-portal", portal);
	writeEntries(dir, "pi-lean-host", host);
	writeEntries(dir, "pi-lean-search", search);
	return { dir, ledger };
}

/** writeChild whose package.json version is the newest entry's version. */
function writeEntries(dir: string, child: string, entries: Entries): void {
	const newest = entries[0]?.[0];
	if (newest === undefined) throw new Error(`no entries for ${child}`);
	writeChild(dir, child, newest, childChangelog(entries));
}

describe("rendering", () => {
	it("renders a multi-package train, section-first, in fixed child order", () => {
		const { dir } = fixture({
			portal: [
				["0.8.0", "\n### Fixed\n\n- portal fix\n"],
				["0.7.0", "\n### New Features\n\n- portal feature\n"],
			],
			host: [
				[
					"0.8.0",
					"\n### New Features\n\n- host feature\n\n### Fixed\n\n- host fix\n",
				],
			],
			search: [["0.8.1", "\n### Changed\n\n- search change\n"]],
		});
		const ledger = {
			"0.1.0": { date: "2026-08-15", "pi-lean-portal": "0.7.0" },
			// portal's 0.2.0 block covers (0.7.0, 0.8.0] — only the Fixed bullet;
			// 0.7.0's New Features bullet renders under its own train below
			"0.2.0": {
				date: "2026-09-02",
				"pi-lean-portal": "0.8.0",
				"pi-lean-host": "0.8.0",
				"pi-lean-search": "0.8.1",
			},
		};
		const { markdown } = composeChangelog(ledger, dir);
		expect(markdown).toBe(
			[
				"# Changelog",
				"",
				"## [0.2.0] - 2026-09-02",
				"",
				"### New Features",
				"",
				"#### pi-lean-host",
				"",
				"- host feature",
				"",
				"### Changed",
				"",
				"#### pi-lean-search",
				"",
				"- search change",
				"",
				"### Fixed",
				"",
				"#### pi-lean-portal",
				"",
				"- portal fix",
				"",
				"#### pi-lean-host",
				"",
				"- host fix",
				"",
				"## [0.1.0] - 2026-08-15",
				"",
				"### New Features",
				"",
				"#### pi-lean-portal",
				"",
				"- portal feature",
				"",
			].join("\n"),
		);
	});

	it("renders an omitted child as no block beside the row-named children", () => {
		const { dir } = fixture({
			portal: [["0.2.0", "\n### Added\n\n- portal\n"]],
		});
		const ledger = {
			"0.1.0": {
				date: "2026-08-15",
				"pi-lean-host": "0.1.0",
				"pi-lean-search": "0.1.0",
			},
			"0.2.0": { date: "2026-09-02", "pi-lean-portal": "0.2.0" },
		};
		const { markdown } = composeChangelog(ledger, dir);
		// search shipped notes in its train but is not named by 0.2.0, so
		// 0.2.0 renders no search block at all
		const block2 = markdown.slice(
			markdown.indexOf("## [0.2.0]"),
			markdown.indexOf("## [0.1.0]"),
		);
		expect(block2).not.toContain("pi-lean-search");
		expect(markdown).toContain("#### pi-lean-search");
	});

	it("resumes a child's range from its last named version after intervening rows skip it", () => {
		const { dir } = fixture({
			portal: [
				["0.8.0", "\n### Fixed\n\n- newer fix\n"],
				["0.7.0", "\n### Fixed\n\n- middle fix\n"],
				["0.6.0", "\n### Added\n\n- old feature\n"],
			],
			host: [
				["0.2.0", "\n### Added\n\n- host update\n"],
				["0.1.0", "\n### Added\n\n- host\n"],
			],
		});
		const ledger = {
			"0.1.0": {
				date: "2026-08-15",
				"pi-lean-portal": "0.6.0",
				"pi-lean-host": "0.1.0",
				"pi-lean-search": "0.1.0",
			},
			// portal omitted here — the latest row naming portal is still 0.1.0
			"0.2.0": { date: "2026-09-02", "pi-lean-host": "0.2.0" },
			"0.3.0": { date: "2026-10-01", "pi-lean-portal": "0.8.0" },
		};
		const { markdown } = composeChangelog(ledger, dir);
		// 0.3.0's portal range is (0.6.0, 0.8.0] — the previous appearance
		// comes from 0.1.0, the latest earlier row naming portal, not from
		// the immediately preceding row (which skips portal)
		const block3 = markdown.slice(
			markdown.indexOf("## [0.3.0]"),
			markdown.indexOf("## [0.2.0]"),
		);
		expect(block3).toContain("- newer fix");
		expect(block3).toContain("- middle fix");
		expect(block3).not.toContain("- old feature");
		// and 0.2.0 still renders no portal block
		const block2 = markdown.slice(
			markdown.indexOf("## [0.2.0]"),
			markdown.indexOf("## [0.1.0]"),
		);
		expect(block2).not.toContain("#### pi-lean-portal");
		expect(block2).toContain("- host update");
	});

	it("refuses a row-named child with no canonical section in its range (misattributed row)", () => {
		const { dir } = fixture({
			portal: [["0.2.0", "\n### Added\n\n- portal\n"]],
			// host's manifest matches the row, but its 0.2.0 block carries only a
			// non-canonical section — no canonical content in the train's range
			host: [["0.2.0", "\n### Whimsy\n\n- host\n"]],
		});
		const ledger = {
			"0.1.0": {
				date: "2026-08-15",
				"pi-lean-portal": "0.1.0",
				"pi-lean-search": "0.1.0",
			},
			"0.2.0": {
				date: "2026-09-02",
				"pi-lean-portal": "0.2.0",
				"pi-lean-host": "0.2.0",
			},
		};
		expectRefusal(() => composeChangelog(ledger, dir), "misattributed");
	});

	it("renders both versions of a skipped child train inside one range", () => {
		const { dir } = fixture({
			portal: [
				["0.8.0", "\n### Fixed\n\n- newer fix\n"],
				["0.7.0", "\n### Fixed\n\n- middle fix\n"],
				["0.6.0", "\n### Fixed\n\n- old fix\n"],
			],
		});
		const ledger = {
			"0.1.0": {
				date: "2026-08-15",
				"pi-lean-portal": "0.6.0",
				"pi-lean-host": "0.1.0",
				"pi-lean-search": "0.1.0",
			},
			"0.2.0": { date: "2026-09-02", "pi-lean-portal": "0.8.0" },
		};
		const { markdown } = composeChangelog(ledger, dir);
		// (0.6.0, 0.8.0] covers both 0.7.0 and 0.8.0 — the old per-row delta
		// would have dropped the middle version
		const block = markdown.slice(
			markdown.indexOf("## [0.2.0]"),
			markdown.indexOf("## [0.1.0]"),
		);
		expect(block.indexOf("- newer fix")).toBeGreaterThan(-1);
		expect(block.indexOf("- middle fix")).toBeGreaterThan(-1);
		expect(block).not.toContain("- old fix");
		// newest version's bullets first, matching the child's file order
		expect(block.indexOf("- newer fix")).toBeLessThan(
			block.indexOf("- middle fix"),
		);
	});

	it("reconstructs the full history from several rows, newest semver first", () => {
		const { dir } = fixture({
			portal: [
				["0.10.0", "\n### Added\n\n- v10\n"],
				["0.9.0", "\n### Added\n\n- v9\n"],
				["0.1.0", "\n### Added\n\n- v1\n"],
			],
			host: [["0.9.0", "\n### Added\n\n- host v9\n"]],
			search: [["0.9.0", "\n### Added\n\n- search v9\n"]],
		});
		const ledger = {
			"0.1.0": { date: "2026-08-15", "pi-lean-portal": "0.1.0" },
			"0.9.0": {
				date: "2026-09-01",
				"pi-lean-portal": "0.9.0",
				"pi-lean-host": "0.9.0",
				"pi-lean-search": "0.9.0",
			},
			"0.10.0": { date: "2026-09-15", "pi-lean-portal": "0.10.0" },
		};
		const { markdown } = composeChangelog(ledger, dir);
		const at = (s: string) => markdown.indexOf(s);
		expect(at("## [0.10.0] - 2026-09-15")).toBeGreaterThan(-1);
		expect(at("## [0.10.0]")).toBeLessThan(at("## [0.9.0]"));
		expect(at("## [0.9.0]")).toBeLessThan(at("## [0.1.0]"));
		// 0.9.0's portal block covers (0.1.0, 0.9.0]
		const block9 = markdown.slice(at("## [0.9.0]"), at("## [0.1.0]"));
		expect(block9).toContain("- v9");
		expect(block9).not.toContain("- v1");
	});

	it("produces byte-identical output on repeat runs", () => {
		// Guards composeChangelog's promised determinism (no clock, no locale):
		// byte-stable release artifacts depend on it.
		const { dir, ledger } = fixture();
		const first = composeChangelog(ledger, dir);
		const second = composeChangelog(ledger, dir);
		expect(second.markdown).toBe(first.markdown);
	});

	it("renders a row naming no children as a bare heading", () => {
		const { dir } = fixture({
			portal: [["0.2.0", "\n### Added\n\n- portal\n"]],
		});
		const ledger = {
			"0.1.0": {
				date: "2026-08-15",
				"pi-lean-host": "0.1.0",
				"pi-lean-search": "0.1.0",
			},
			"0.2.0": { date: "2026-09-02" },
		};
		const { markdown } = composeChangelog(ledger, dir);
		expect(markdown).toContain("## [0.2.0] - 2026-09-02\n\n## [0.1.0]");
	});

	it("summarizes per-row, per-child, per-section bullet counts", () => {
		const { dir, ledger } = fixture({
			portal: [["0.1.0", "\n### Added\n\n- one\n\n- two\n"]],
			host: [["0.1.0", "\n### Fixed\n\n- host fix\n"]],
			search: [["0.1.0", "\n### Added\n\n- search\n"]],
		});
		const { summary } = composeChangelog(ledger, dir);
		expect(summary).toEqual([
			"0.1.0: pi-lean-portal: Added 2; pi-lean-host: Fixed 1; pi-lean-search: Added 1",
		]);
	});
});

describe("accepted child-changelog shapes", () => {
	it("ignores the H1 preamble and accepts an empty ## [Unreleased]", () => {
		const { dir, ledger } = fixture();
		const preamble =
			"# Changelog\n\nAll notable changes live here.\n\n## [Unreleased]\n";
		writeChild(
			dir,
			"pi-lean-portal",
			"0.1.0",
			`${preamble}\n## [0.1.0] - 2026-08-15\n\n### Added\n\n- portal\n`,
		);
		expect(() => composeChangelog(ledger, dir)).not.toThrow();
	});

	it("tolerates non-canonical ### headings (the release-side gate owns them)", () => {
		const { dir, ledger } = fixture({
			portal: [
				[
					"0.1.0",
					"\n### Whimsy\n\n- non-canonical\n\n### Added\n\n- canonical\n",
				],
			],
		});
		const { markdown } = composeChangelog(ledger, dir);
		// not a refusal, but not rendered either
		expect(markdown).not.toContain("Whimsy");
		expect(markdown).toContain("- canonical");
	});
});

describe("refusals", () => {
	it("refuses a child changelog missing from the extracted tarball (files[] mistake)", () => {
		const { dir, ledger } = fixture();
		rmSync(join(dir, "pi-lean-host", "CHANGELOG.md"));
		expectRefusal(() => composeChangelog(ledger, dir), "files[]");
	});

	it("refuses a duplicate ### section inside one version block", () => {
		const { dir, ledger } = fixture({
			portal: [
				["0.1.0", "\n### Added\n\n- portal\n\n### Added\n\n- more portal\n"],
			],
		});
		expectRefusal(() => composeChangelog(ledger, dir), "duplicate '### Added'");
	});

	it("refuses a duplicate version block", () => {
		const { dir, ledger } = fixture({
			portal: [
				["0.1.0", "\n### Added\n\n- portal\n"],
				["0.1.0", "\n### Fixed\n\n- dup\n"],
			],
		});
		expectRefusal(
			() => composeChangelog(ledger, dir),
			"duplicate version block '## [0.1.0]'",
		);
	});

	it("refuses a missing child directory under --from-dir", () => {
		const { dir, ledger } = fixture();
		rmSync(join(dir, "pi-lean-host"), { recursive: true, force: true });
		expectRefusal(() => composeChangelog(ledger, dir), "pi-lean-host");
	});

	it("refuses a missing or non-empty ## [Unreleased] block", () => {
		const { dir, ledger } = fixture();
		writeChild(
			dir,
			"pi-lean-search",
			"0.1.0",
			"## [Unreleased]\n\n- sneaked in\n\n## [0.1.0] - 2026-08-15\n\n### Added\n\n- search\n",
		);
		expectRefusal(
			() => composeChangelog(ledger, dir),
			"## [Unreleased] is not empty",
		);

		const { dir: dir2, ledger: ledger2 } = fixture();
		writeChild(
			dir2,
			"pi-lean-search",
			"0.1.0",
			"## [0.1.0] - 2026-08-15\n\n### Added\n\n- search\n",
		);
		expectRefusal(() => composeChangelog(ledger2, dir2), "no ## [Unreleased]");
	});

	it("refuses prose inside a version block outside its ### sections", () => {
		const { dir, ledger } = fixture({
			search: [["0.1.0", "\nLoose prose.\n\n### Added\n\n- search\n"]],
		});
		expectRefusal(
			() => composeChangelog(ledger, dir),
			"prose outside its ### sections",
		);
	});

	it("refuses a relative markdown link in the composed artifact", () => {
		const { dir, ledger } = fixture({
			portal: [["0.1.0", "\n### Added\n\n- see [docs](../doc.md)\n"]],
		});
		expectRefusal(
			() => composeChangelog(ledger, dir),
			"relative markdown link",
		);
	});

	it("refuses an extracted package.json version disagreeing with the ledger", () => {
		const { dir, ledger } = fixture();
		// search's manifest says 0.8.1, the row says 0.1.0
		writeFileSync(
			join(dir, "pi-lean-search", "package.json"),
			JSON.stringify({ name: "pi-lean-search", version: "0.8.1" }),
		);
		expectRefusal(() => composeChangelog(ledger, dir), "the row's bytes");
	});

	it("refuses ledger keys out of semver order", () => {
		const { dir } = fixture({
			portal: [["0.9.0", "\n### Added\n\n- portal\n"]],
			host: [["0.9.0", "\n### Added\n\n- host\n"]],
			search: [["0.9.0", "\n### Added\n\n- search\n"]],
		});
		const ledger = {
			"0.1.0": { date: "2026-08-15", "pi-lean-portal": "0.1.0" },
			"0.10.0": {
				date: "2026-09-20",
				"pi-lean-portal": "0.9.0",
				"pi-lean-host": "0.9.0",
				"pi-lean-search": "0.9.0",
			},
			"0.9.0": { date: "2026-09-01", "pi-lean-portal": "0.9.0" },
		};
		expectRefusal(
			() => composeChangelog(ledger, dir),
			"ascending semver order",
		);
	});

	it("refuses a row without a date, an unknown child, or a non-x.y.z pin", () => {
		const { dir } = fixture();
		expectRefusal(
			() => composeChangelog({ "0.1.0": { "pi-lean-portal": "0.1.0" } }, dir),
			"no date",
		);
		expectRefusal(
			() =>
				composeChangelog(
					{ "0.1.0": { date: "2026-08-15", "pi-lean-other": "0.1.0" } },
					dir,
				),
			"unknown child",
		);
		expectRefusal(
			() =>
				composeChangelog(
					{ "0.1.0": { date: "2026-08-15", "pi-lean-portal": "0.1.0-beta.1" } },
					dir,
				),
			"not x.y.z",
		);
	});
});

describe("prettier-clean bytes", () => {
	it("composed output passes prettier --check with the ignore list bypassed", () => {
		// long bullet forces proseWrap to earn its keep
		const { dir, ledger } = fixture({
			portal: [
				[
					"0.1.0",
					"\n### Added\n\n- a reasonably long bullet that wraps somewhere below the print width if needed\n  at all\n",
				],
			],
		});
		const { markdown } = composeChangelog(ledger, dir);
		const file = join(dir, "CHANGELOG.md");
		writeFileSync(file, markdown);
		// --ignore-path /dev/null bypasses .prettierignore; --config pins the
		// repo's formatting (the generated path sits inside the repo in real
		// runs, where config resolves by walking up)
		const res = spawnSync(
			join(process.cwd(), "node_modules", ".bin", "prettier"),
			[
				"--check",
				"--ignore-path",
				"/dev/null",
				"--config",
				".prettierrc.json",
				file,
			],
			{ cwd: process.cwd() },
		);
		expect(res.status, res.stdout.toString() + res.stderr.toString()).toBe(0);
	});
});
