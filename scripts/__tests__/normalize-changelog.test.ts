/**
 * Tests for scripts/normalize-changelog.mjs: the --sections normalizer
 * (canonical ordering, duplicate merging, and the fail-closed guards),
 * --tighten spacing, and the promotion helpers the release scripts build on
 * (findUnreleased, hasUnreleasedEntries, promoteUnreleased). The suite also
 * pins the three package changelogs as already normalized and tightened, so
 * structural edits must go through the script to keep the suite green; prose
 * wrapping is pinned by prettier --check in `lint:md` instead.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	findUnreleased,
	hasUnreleasedEntries,
	normalizeSections,
	promoteUnreleased,
	splitBlocks,
	tightenSpacing,
} from "../normalize-changelog.mjs";

const SCRIPT = fileURLToPath(
	new URL("../normalize-changelog.mjs", import.meta.url),
);
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const SAMPLE = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"### Fixed",
	"",
	"- fix bullet",
	"",
	"## [0.7.2] - 2026-10-07",
	"",
	"### Changed",
	"",
	"- raised the floor",
	"",
];

describe("splitBlocks", () => {
	it("does not split at ## headings inside fences", () => {
		const src = [
			"# Changelog",
			"",
			"## [0.2.0] - 2026-02-02",
			"",
			"```md",
			"## [9.9.9] - fake version heading in a fence",
			"```",
		];
		const blocks = splitBlocks(src);
		expect(blocks).toHaveLength(2); // preamble + the one real version
	});
});

describe("findUnreleased / hasUnreleasedEntries", () => {
	it("finds the Unreleased body and its entries", () => {
		const body = findUnreleased(SAMPLE);
		expect(body).not.toBeNull();
		expect(body.join("\n")).toContain("- fix bullet");
		expect(hasUnreleasedEntries(SAMPLE)).toBe(true);
	});

	it("treats a blank-only Unreleased body as empty", () => {
		const src = ["## [Unreleased]", "", "## [0.1.0] - 2026-01-01"];
		expect(hasUnreleasedEntries(src)).toBe(false);
	});

	it("returns null when there is no Unreleased heading", () => {
		expect(findUnreleased(["## [0.1.0] - 2026-01-01"])).toBeNull();
		expect(findUnreleased(["just a doc"])).toBeNull();
	});
});

describe("promoteUnreleased", () => {
	it("replaces the heading and inserts a fresh empty Unreleased above", () => {
		const out = promoteUnreleased(SAMPLE, "0.8.0", "2026-11-01");
		expect(out).not.toBeNull();
		const text = (out ?? []).join("\n");
		expect(text).toContain("## [Unreleased]\n\n## [0.8.0] - 2026-11-01");
		expect(text.match(/## \[Unreleased\]/g)).toHaveLength(1);
		expect(text).toContain("- fix bullet");
		expect(text).toContain("## [0.7.2] - 2026-10-07");
	});

	it("returns null when the heading is missing", () => {
		expect(
			promoteUnreleased(["## [0.1.0] - 2026-01-01"], "0.2.0", "2026-01-02"),
		).toBeNull();
	});

	it("ignores an Unreleased heading inside a code fence", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"```md",
			"## [Unreleased]",
			"```",
		];
		expect(promoteUnreleased(src, "0.2.0", "2026-01-02")).toBeNull();
	});

	it("promotes each shipped changelog and stays normalizer-clean", () => {
		for (const pkg of ["pi-lean-search", "pi-lean-host", "pi-lean-portal"]) {
			const path = `${REPO_ROOT}/packages/${pkg}/CHANGELOG.md`;
			const lines = readFileSync(path, "utf-8").split("\n");
			if (lines[lines.length - 1] === "") lines.pop();
			const promoted = promoteUnreleased(lines, "0.8.0", "2026-11-01");
			expect(promoted, `${pkg} has an Unreleased heading`).not.toBeNull();
			expect(
				normalizeSections(promoted),
				`${pkg} promoted sections clean`,
			).toBeNull();
			expect(
				tightenSpacing(promoted),
				`${pkg} promoted spacing clean`,
			).toBeNull();
		}
	});
});

describe("normalizeSections", () => {
	it("reorders known sections into canonical order", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"### Fixed",
			"",
			"- fix bullet",
			"",
			"### Added",
			"",
			"- added bullet",
			"",
		];
		const result = normalizeSections(src);
		expect(result).not.toBeNull();
		expect(result?.notes.join("\n")).toContain("Added, Fixed");
		const text = result?.lines.join("\n") ?? "";
		expect(text.indexOf("### Added")).toBeLessThan(text.indexOf("### Fixed"));
	});

	it("merges duplicate sections, preserving bullet order", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"### Added",
			"",
			"- first add",
			"",
			"### Added",
			"",
			"- second add",
			"",
		];
		const result = normalizeSections(src);
		const text = result?.lines.join("\n") ?? "";
		expect(text.match(/### Added/g)).toHaveLength(1);
		expect(text.indexOf("- first add")).toBeLessThan(
			text.indexOf("- second add"),
		);
	});

	it("leaves a version with an unknown section heading unsorted but still merges duplicates", () => {
		const src = [
			"## [0.1.0] - 2026-01-01",
			"",
			"### Fixed",
			"",
			"- fix bullet",
			"",
			"### Added",
			"",
			"- first add",
			"",
			"### Added",
			"",
			"- second add",
			"",
			"### Initial release — something custom",
			"",
			"- stays put",
			"",
		];
		const result = normalizeSections(src);
		const text = result?.lines.join("\n") ?? "";
		// Fixed stays ahead of Added because the unknown section blocks reorder
		expect(text.indexOf("### Fixed")).toBeLessThan(text.indexOf("### Added"));
		expect(text.match(/### Added/g)).toHaveLength(1);
	});

	it("returns null for content that is already normalized", () => {
		const src = [
			"# Changelog",
			"",
			"## [0.1.0] - 2026-01-01",
			"",
			"### Added",
			"",
			"- bullet",
			"",
		];
		expect(normalizeSections(src)).toBeNull();
		expect(normalizeSections(["just", "a", "doc"])).toBeNull();
	});
});

describe("tightenSpacing", () => {
	it("drops blank lines between consecutive bullets", () => {
		const src = ["### Added", "", "- first", "", "- second", "", "- third", ""];
		expect(tightenSpacing(src)).toEqual([
			"### Added",
			"",
			"- first",
			"- second",
			"- third",
			"",
		]);
	});

	it("keeps blank lines around headings, prose, and fences", () => {
		const src = [
			"- last bullet of the list",
			"",
			"### Fixed",
			"",
			"prose paragraph",
			"",
			"```md",
			"- not a bullet",
			"```",
			"",
			"- next bullet",
		];
		expect(tightenSpacing(src)).toBeNull();
	});

	it("drops a blank between a bullet's continuation and the next bullet", () => {
		const src = [
			"- **first bullet** — wraps over",
			"  several continuation lines here.",
			"",
			"- **second bullet** — starts fresh.",
		];
		expect(tightenSpacing(src)).toEqual([
			"- **first bullet** — wraps over",
			"  several continuation lines here.",
			"- **second bullet** — starts fresh.",
		]);
	});

	it("drops blank lines before a nested list under a bullet", () => {
		const src = [
			"- parent bullet",
			"",
			"  - nested item",
			"",
			"  - nested sibling",
		];
		expect(tightenSpacing(src)).toEqual([
			"- parent bullet",
			"  - nested item",
			"  - nested sibling",
		]);
	});

	it("is idempotent", () => {
		const src = [
			"- first",
			"",
			"- second",
			"",
			"### Fixed",
			"",
			"- fix",
			"",
			"- more",
			"",
		];
		const once = tightenSpacing(src);
		expect(once).not.toBeNull();
		expect(tightenSpacing(once ?? [])).toBeNull();
	});
});

describe("CLI", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(`${tmpdir()}/normalize-test-`);
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("exits non-zero with the path in the message for an unreadable file", () => {
		const missing = join(dir, "does-not-exist.md");
		try {
			execFileSync("node", [SCRIPT, missing], { stdio: "pipe" });
			expect.unreachable("CLI should have failed");
		} catch (err) {
			const stderr =
				err instanceof Error && "stderr" in err ? String(err.stderr) : "";
			expect(stderr).toContain(missing);
		}
	});

	it("reorders and merges via --sections and is idempotent", () => {
		const file = join(dir, "cl.md");
		writeFileSync(
			file,
			[
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- fix bullet",
				"",
				"### Added",
				"",
				"- added bullet",
				"",
			].join("\n"),
		);
		execFileSync("node", [SCRIPT, "--sections", file], { stdio: "pipe" });
		const once = readFileSync(file, "utf-8");
		expect(once.indexOf("### Added")).toBeLessThan(once.indexOf("### Fixed"));
		execFileSync("node", [SCRIPT, "--sections", file], { stdio: "pipe" });
		expect(readFileSync(file, "utf-8")).toBe(once);
	});

	it("is a byte-identical no-op on the shipped package changelogs", () => {
		for (const pkg of ["pi-lean-search", "pi-lean-host", "pi-lean-portal"]) {
			const file = join(REPO_ROOT, "packages", pkg, "CHANGELOG.md");
			const before = readFileSync(file, "utf-8");
			const lines = before.split("\n");
			if (lines[lines.length - 1] === "") lines.pop();
			expect(normalizeSections(lines), `${pkg} sections normalized`).toBeNull();
			expect(tightenSpacing(lines), `${pkg} spacing tightened`).toBeNull();
		}
	});
});
