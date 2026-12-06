/**
 * Compose packages/pi-lean-dimension/CHANGELOG.md from published child
 * tarballs and releases.json. Library only — release-dimension.mjs is the
 * sole caller; it extracts each child's published tarball and writes the
 * returned markdown.
 *
 * Inputs: one extracted child tree per child under fromDir (CHANGELOG.md +
 * package.json) and the ledger, the sole date source for every row. The
 * child set is CHILD_ORDER from scripts/lib/release-runtime.mjs; compose
 * reads only CHANGELOG.md and package.json inside those child directories.
 * The artifact is always the full history; the ledger row for the train
 * being cut is appended by the caller before composition runs.
 *
 * Newest ledger row first: an `# Changelog` H1, then one `## [x.y.z] - <date>`
 * per row, then one `### <section>` per canonical section with content
 * (SECTION_ORDER from scripts/normalize-changelog.mjs), each holding one
 * `#### <child>` block per contributing child in fixed child order. For row R
 * and child c the block covers every version of c in `(previous appearance,
 * R's version]` — c's version in the latest earlier row naming it, or
 * everything from its first version — so a child that shipped two versions
 * between trains renders both. A row naming no children renders as a bare
 * heading.
 *
 * Bytes are prettier-stable by construction: child bodies are copied
 * verbatim, everything the composer inserts or joins is normalized, and
 * .prettierignore matches the generated path so no downstream formatting
 * runs. Every invalid input is refused with a thrown Error before any write
 * — the throw messages are the contract. A stderr review summary lists, per
 * row, each named child's per-section bullet counts.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	CHILD_ORDER,
	SEMVER_RE,
	compareVersions,
} from "./lib/release-runtime.mjs";
import {
	FENCE_LINE,
	LIST_ITEM,
	SECTION_ORDER,
	splitBlocks,
	stripBlanks,
} from "./normalize-changelog.mjs";

const CHILD_VERSION_HEADING = /^## \[(\d+\.\d+\.\d+)\]/;
const CHILD_ORDER_SET = new Set(CHILD_ORDER);
const LINK_TARGET = /\]\(([^)]*)\)/g;

/** A wrapped bullet spans several lines; count markers, not lines. */
const countBullets = (body) =>
	body.filter((line) => LIST_ITEM.test(line)).length;

/**
 * Parse one child changelog into version blocks: a map from x.y.z version
 * to a map from section heading text to body lines, in file order. The
 * accepted grammar: everything before the first `## [` heading is ignored
 * (the H1 preamble), the `## [Unreleased]` block must be present and empty,
 * each `## [x.y.z]` block may contain only `###` sections and their bodies,
 * and a version may appear in at most one block. Non-canonical section
 * names are kept (rendering filters them); prose directly under a version
 * heading is refused.
 */
function parseChildChangelog(src, child) {
	const lines = src.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const versions = new Map();
	let sawUnreleased = false;
	for (const [header, body] of splitBlocks(lines)) {
		if (header === "") continue; // H1 preamble
		if (header === "## [Unreleased]") {
			sawUnreleased = true;
			if (body.some((line) => line.trim() !== "")) {
				throw new Error(
					`pi-lean-${child}: ## [Unreleased] is not empty — a bump ` +
						`without promotion; the published tarball must carry ` +
						`promoted sections only.`,
				);
			}
			continue;
		}
		const match = CHILD_VERSION_HEADING.exec(header);
		if (match === null) {
			throw new Error(
				`pi-lean-${child}: unexpected changelog heading '${header}' ` +
					`(expected '## [x.y.z] - date' or '## [Unreleased]').`,
			);
		}
		const sections = new Map();
		let section = null;
		let fenced = false;
		const prose = [];
		for (const line of body) {
			if (FENCE_LINE.test(line)) fenced = !fenced;
			if (!fenced && line.startsWith("### ")) {
				section = line.slice(4).trim();
				if (sections.has(section)) {
					throw new Error(
						`pi-lean-${child}: version ${match[1]} has a duplicate ` +
							`'### ${section}' section — the first body would be ` +
							`silently dropped from the composed artifact.`,
					);
				}
				sections.set(section, []);
			} else if (section === null) {
				if (line.trim() !== "") prose.push(line);
			} else {
				sections.get(section).push(line);
			}
		}
		if (prose.length > 0) {
			throw new Error(
				`pi-lean-${child}: version ${match[1]} has prose outside its ` +
					`### sections ('${prose[0].trim()}'); only ### sections and ` +
					`their bullets are accepted under a version heading.`,
			);
		}
		if (versions.has(match[1])) {
			throw new Error(
				`pi-lean-${child}: duplicate version block '## [${match[1]}]' — ` +
					`the first body would be silently dropped from the composed ` +
					`artifact.`,
			);
		}
		versions.set(match[1], sections);
	}
	if (!sawUnreleased) {
		throw new Error(
			`pi-lean-${child}: changelog has no ## [Unreleased] heading.`,
		);
	}
	return versions;
}

/** Child changelog versions inside `(prev, ver]`, in changelog file order. */
function versionsInRange(versions, prev, ver) {
	const inRange = [];
	for (const [version, sections] of versions) {
		if (prev !== undefined && compareVersions(version, prev) <= 0) continue;
		if (compareVersions(version, ver) > 0) continue;
		inRange.push([version, sections]);
	}
	return inRange;
}

/**
 * The child's version in the latest earlier row naming it, or undefined
 * when no earlier row names it (first appearance). An intervening row
 * that skips the child must not reset the range to its first version.
 */
function previousAppearance(ledger, keys, i, child) {
	for (let j = i - 1; j >= 0; j--) {
		const prev = ledger[keys[j]][child];
		if (prev !== undefined) return prev;
	}
	return undefined;
}

/**
 * Compose the full-history artifact from the ledger and the extracted
 * child trees under fromDir. Returns { markdown, summary } where summary is
 * the stderr review lines (per row, each named child's per-section bullet
 * counts). Deterministic: no clock, no locale, no sorting of bullets, fixed
 * child and section order.
 */
export function composeChangelog(ledger, fromDir) {
	const keys = Object.keys(ledger);

	// Ledger keys must sort semver-numerically as they appear in the file
	// (0.10.0 after 0.9.3), and every row must carry a date, known children
	// and x.y.z pins only.
	for (let i = 1; i < keys.length; i++) {
		if (compareVersions(keys[i - 1], keys[i]) >= 0) {
			throw new Error(
				`Ledger keys are not in ascending semver order: '${keys[i - 1]}' ` +
					`then '${keys[i]}' (0.10.0 must sort after 0.9.3).`,
			);
		}
	}
	for (const key of keys) {
		const row = ledger[key];
		if (typeof row.date !== "string" || row.date === "") {
			throw new Error(`Ledger row ${key} has no date.`);
		}
		for (const [child, version] of Object.entries(row)) {
			if (child === "date") continue;
			if (!CHILD_ORDER_SET.has(child)) {
				throw new Error(
					`Ledger row ${key} names unknown child '${child}' ` +
						`(expected one of ${CHILD_ORDER.join(", ")}).`,
				);
			}
			if (typeof version !== "string" || !SEMVER_RE.test(version)) {
				throw new Error(
					`Ledger row ${key} pins ${child} at '${version}', which is ` +
						`not x.y.z.`,
				);
			}
		}
	}

	// Load the extracted children: parsed changelogs plus the extracted
	// manifest's version, which must equal the most recent ledger row naming
	// that child — the extracted bytes must be the row's bytes.
	const children = new Map(); // child -> parsed changelog versions
	for (const child of CHILD_ORDER) {
		const dir = join(fromDir, child);
		let manifest;
		try {
			manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
		} catch (err) {
			throw new Error(
				`Child ${child}: no readable package.json under ${dir} ` +
					`(${err.message}).`,
			);
		}
		let src;
		try {
			src = readFileSync(join(dir, "CHANGELOG.md"), "utf-8");
		} catch {
			throw new Error(
				`Child ${child}: CHANGELOG.md is not in the extracted tarball — ` +
					`a files[] mistake in that child's manifest, not a missing ` +
					`release note.`,
			);
		}
		const versions = parseChildChangelog(src, child);
		let lastNamed;
		for (let i = keys.length - 1; i >= 0; i--) {
			if (ledger[keys[i]][child] !== undefined) {
				lastNamed = keys[i];
				break;
			}
		}
		if (
			lastNamed !== undefined &&
			manifest.version !== ledger[lastNamed][child]
		) {
			throw new Error(
				`Child ${child}: extracted package.json says ${manifest.version} ` +
					`but the most recent ledger row naming it (${lastNamed}) says ` +
					`${ledger[lastNamed][child]} — the extracted bytes must be ` +
					`the row's bytes.`,
			);
		}
		children.set(child, versions);
	}

	// Render, newest row first. Rows are consumed in reverse file order
	// (file order is asserted to be ascending semver).
	const out = ["# Changelog"];
	const summary = [];
	for (let i = keys.length - 1; i >= 0; i--) {
		const key = keys[i];
		const row = ledger[key];
		out.push("", `## [${key}] - ${row.date}`);

		// counts[row][child][section] = bullets, for the review summary
		const counts = new Map();
		for (const section of SECTION_ORDER) {
			const blocks = []; // [child, bodyLines]
			for (const child of CHILD_ORDER) {
				const ver = row[child];
				if (ver === undefined) continue;
				const prev = previousAppearance(ledger, keys, i, child);
				const childState = children.get(child); // CHILD_ORDER keys, always present
				const inRange = versionsInRange(childState, prev, ver);
				const bodies = [];
				for (const [, sections] of inRange) {
					const body = stripBlanks(sections.get(section) ?? []);
					if (body.length > 0) bodies.push(body);
				}
				if (bodies.length === 0) continue;
				blocks.push([
					child,
					bodies.flatMap((body, at) => (at === 0 ? body : ["", ...body])),
				]);
				const perChild = counts.get(child) ?? new Map();
				perChild.set(
					section,
					bodies.reduce((n, body) => n + countBullets(body), 0),
				);
				counts.set(child, perChild);
			}
			if (blocks.length === 0) continue;
			out.push("", `### ${section}`);
			for (const [child, bodyLines] of blocks) {
				out.push("", `#### ${child}`, "", ...bodyLines);
			}
		}

		// Misattributed-row refusal: a row-named child must have at least one
		// section in its train's range; otherwise the row names a child that
		// shipped no notes.
		for (const child of CHILD_ORDER) {
			if (row[child] === undefined) continue;
			if (!counts.has(child)) {
				const prev = previousAppearance(ledger, keys, i, child);
				throw new Error(
					`Ledger row ${key} names ${child} at ${row[child]}, but the ` +
						`child's changelog has no section content in ` +
						`(prev: ${prev ?? "first"}, ${row[child]}] — a misattributed ` +
						`ledger row.`,
				);
			}
		}

		if (counts.size > 0) {
			const parts = [];
			for (const child of CHILD_ORDER) {
				const perChild = counts.get(child);
				if (perChild === undefined) continue;
				parts.push(
					`${child}: ` + [...perChild].map(([s, n]) => `${s} ${n}`).join(", "),
				);
			}
			summary.push(`${key}: ${parts.join("; ")}`);
		}
	}

	const markdown = `${out.join("\n")}\n`;

	// No relative markdown link may ship: Pi rewrites relative links against
	// a base that is wrong for npm-installed packages. Only http(s) targets
	// and in-document anchors pass.
	for (const match of markdown.matchAll(LINK_TARGET)) {
		const target = match[1];
		if (
			!target.startsWith("http://") &&
			!target.startsWith("https://") &&
			!target.startsWith("#")
		) {
			throw new Error(
				`Composed artifact contains a relative markdown link ` +
					`'](${target})' — links must be absolute (http(s)://) or ` +
					`in-document anchors (#...).`,
			);
		}
	}

	return { markdown, summary };
}
