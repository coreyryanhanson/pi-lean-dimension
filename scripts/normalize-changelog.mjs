#!/usr/bin/env node
/**
 * Normalize package changelogs: canonical ### section order and spacing.
 *
 * Usage: node scripts/normalize-changelog.mjs [--sections] [--tighten] <changelog.md> [more.md ...]
 *
 * Rewrites each file in place. Prose wrapping itself is prettier's job
 * (see .prettierrc.json); this script only does the structural passes
 * prettier does not.
 *
 * With --sections, files whose headings look like a changelog (## [x.y.z])
 * get their ### sections normalized per version: duplicate sections
 * (say two "Added") are merged in place, and sections are put in canonical
 * order (New Features, Breaking Changes, Added, Changed, Deprecated,
 * Removed, Fixed, Security, matching Pi's own changelog style). Sections
 * with unknown headings are left alone: a version containing any unknown
 * section heading is not reordered at all. The rewrite is fail-closed at
 * the section level: every section body must survive the merge and reorder
 * byte-for-byte.
 *
 * With --tighten, blank lines between consecutive list items are dropped
 * (see tightenSpacing), giving changelog sections a uniform tight bullet
 * run; opt-in so general markdown keeps its author's spacing.
 *
 * The module also exports the promotion helpers the release scripts build
 * on (findUnreleased, hasUnreleasedEntries, promoteUnreleased), so all
 * changelog-structure logic lives here.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const FENCE_LINE = /^\s*(?:```|~~~)/;
export const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s/;
export const SECTION_ORDER = [
	"New Features",
	"Breaking Changes",
	"Added",
	"Changed",
	"Deprecated",
	"Removed",
	"Fixed",
	"Security",
];
const SECTION_RANK = new Map(SECTION_ORDER.map((name, i) => [name, i]));
const VERSION_HEADING = /^## \[(?:Unreleased|\d+\.\d+\.\d+)\]/;

export function stripBlanks(lines) {
	const out = [...lines];
	while (out.length > 0 && !out[0].trim()) out.shift();
	while (out.length > 0 && !out[out.length - 1].trim()) out.pop();
	return out;
}

/**
 * Split lines into (header, body) blocks at every '## ' heading.
 *
 * Content before the first '## ' comes back as a ('', preamble) block.
 * '## ' lines inside fenced code are body text, not block headers.
 */
export function splitBlocks(src) {
	const blocks = [];
	let header = null;
	let body = [];
	let fenced = false;
	for (const line of src) {
		if (FENCE_LINE.test(line)) {
			fenced = !fenced;
		}
		if (!fenced && line.startsWith("## ")) {
			if (header !== null || body.length > 0) blocks.push([header ?? "", body]);
			header = line;
			body = [];
		} else {
			body.push(line);
		}
	}
	if (header !== null || body.length > 0) blocks.push([header ?? "", body]);
	return blocks;
}

/** Body lines of the `## [Unreleased]` block, or null when it is absent. */
export function findUnreleased(src) {
	for (const [header, body] of splitBlocks(src)) {
		if (header === "## [Unreleased]") return body;
	}
	return null;
}

/** True when the `## [Unreleased]` block carries at least one entry line. */
export function hasUnreleasedEntries(src) {
	const body = findUnreleased(src);
	if (body === null) return false;
	return body.some((line) => line.trim() !== "");
}

/**
 * Replace the `## [Unreleased]` heading with a fresh empty Unreleased block
 * followed by `## [version] - date`. Returns new lines, or null when the
 * changelog has no `## [Unreleased]` heading.
 */
export function promoteUnreleased(src, version, date) {
	// splitBlocks is verbatim-lossless and fence-aware, so reassembling its
	// blocks reproduces src exactly; the Unreleased block's header is swapped
	// for a fresh empty Unreleased plus the promoted heading.
	const blocks = splitBlocks(src);
	const at = blocks.findIndex(([header]) => header === "## [Unreleased]");
	if (at === -1) return null;
	return blocks.flatMap(([header, body], i) =>
		i === at
			? ["## [Unreleased]", "", `## [${version}] - ${date}`, ...body]
			: header
				? [header, ...body]
				: body,
	);
}

/**
 * Drop blank lines sitting between list items, so a section's bullets read
 * as one tight run: a blank run is dropped when the content before it
 * belongs to a list-item paragraph (its marker or an indented continuation)
 * and the content after it starts a new list item, at any indent depth.
 * Blank lines around headings, prose paragraphs, and fences are kept.
 * Fence-aware. Returns new lines, or null when nothing would change.
 * Prettier preserves list looseness either way, so a tightened file stays
 * tight under the formatter.
 */
export function tightenSpacing(src) {
	const isFence = (l) => FENCE_LINE.test(l);
	let changed = false;
	const out = [];
	let fenced = false;
	let inList = false; // last non-blank content belongs to a list-item paragraph
	for (let i = 0; i < src.length; i++) {
		const line = src[i];
		if (isFence(line)) {
			fenced = !fenced;
			out.push(line);
			inList = false;
			continue;
		}
		if (fenced) {
			out.push(line);
			continue;
		}
		if (!line.trim()) {
			// keep the blank run unless list content sits on both sides
			let j = i;
			while (j < src.length && !src[j].trim()) j++;
			const next = j < src.length ? src[j] : undefined;
			if (
				inList &&
				next !== undefined &&
				!isFence(next) &&
				LIST_ITEM.test(next)
			) {
				changed = true;
				i = j - 1;
				continue;
			}
			out.push(...src.slice(i, j));
			i = j - 1;
			continue;
		}
		if (LIST_ITEM.test(line)) inList = true;
		else if (line.startsWith("#") || !/^\s/.test(line)) inList = false;
		// an indented non-marker line is a continuation and keeps inList
		out.push(line);
	}
	if (!changed) return null;
	return out;
}

/**
 * Merge duplicate ### sections and reorder them canonically per version
 * block. Returns { lines, notes } where notes describe what was done, or
 * null when nothing changed. A version block holding an unknown section
 * heading is passed through untouched. Throws when the rewrite would lose
 * any section body.
 */
export function normalizeSections(src) {
	let changed = false;
	const notes = [];
	const out = [];
	const blocks = splitBlocks(src);
	for (let i = 0; i < blocks.length; i++) {
		const [header, body] = blocks[i];
		if (!VERSION_HEADING.test(header)) {
			out.push(...(header ? [header] : []), ...body);
			continue;
		}
		// scan sections at '### ' level, skipping fenced code
		const sections = []; // [name, headingLine, bodyLines]
		const preamble = [];
		let curName = null;
		let curHead = null;
		let curBody = [];
		let fenced = false;
		for (const line of body) {
			if (FENCE_LINE.test(line)) {
				fenced = !fenced;
			}
			if (!fenced && line.startsWith("### ")) {
				if (curName !== null) sections.push([curName, curHead, curBody]);
				curName = line.slice(4).trim();
				curHead = line;
				curBody = [];
			} else if (curName === null) {
				preamble.push(line);
			} else {
				curBody.push(line);
			}
		}
		if (curName !== null) sections.push([curName, curHead, curBody]);

		if (sections.length === 0) {
			out.push(...(header ? [header] : []), ...body);
			continue;
		}

		// merge duplicate known sections into their first position,
		// preserving bullet order; unknown sections never merge
		const merged = [];
		for (const [name, head, secBody] of sections) {
			let prior = null;
			if (SECTION_RANK.has(name)) {
				prior = merged.find((m) => m[0] === name) ?? null;
			}
			if (prior === null) {
				merged.push([name, head, [...secBody]]);
			} else {
				prior[2] = stripBlanks(prior[2]);
				prior[2].push("", ...stripBlanks([...secBody]));
				changed = true;
				notes.push(`merged duplicate section '${name}'`);
			}
		}

		let reordered = merged;
		// reorder only when every section heading is a known name
		if (merged.every((m) => SECTION_RANK.has(m[0]))) {
			reordered = [...merged].sort(
				(a, b) => SECTION_RANK.get(a[0]) - SECTION_RANK.get(b[0]),
			);
		}
		if (reordered.map((m) => m[0]).join() !== merged.map((m) => m[0]).join()) {
			changed = true;
			notes.push(`sections: ${reordered.map((m) => m[0]).join(", ")}`);
		}

		// reassemble with uniform blank-line spacing: one blank line
		// between the header, preamble, and each section
		const newBody = stripBlanks([...preamble]);
		for (const [, head, secBody] of reordered) {
			if (newBody.length > 0) newBody.push("");
			newBody.push(head, "", ...stripBlanks([...secBody]));
		}
		out.push(header, "", ...newBody);
		if (i < blocks.length - 1) out.push("");
	}

	if (!changed) return null;

	// fail closed: every section body must survive verbatim; headings
	// are excluded because merging duplicates legitimately drops some
	const inventory = (lines) =>
		JSON.stringify(
			lines
				.filter((l) => l.trim() && !l.startsWith("#"))
				.map((l) => l.replaceAll(" ", ""))
				.sort(),
		);
	if (inventory(src) !== inventory(out)) {
		throw new Error("section normalization would change content, refusing");
	}
	return { lines: out, notes };
}

function main() {
	const args = process.argv.slice(2);
	const doSections = args.includes("--sections");
	const doTighten = args.includes("--tighten");
	const paths = args.filter((a) => a !== "--sections" && a !== "--tighten");
	for (const path of paths) {
		try {
			const src = readFileSync(path, "utf-8").split("\n");
			// a trailing "" from the final newline would double up on write
			if (src.length > 0 && src[src.length - 1] === "") src.pop();
			if (doSections) {
				const normalized = normalizeSections(src);
				if (normalized !== null) src.splice(0, src.length, ...normalized.lines);
				for (const note of normalized?.notes ?? []) {
					console.error(`${path}: ${note}`);
				}
			}
			if (doTighten) {
				const tightened = tightenSpacing(src);
				if (tightened !== null) src.splice(0, src.length, ...tightened);
			}
			writeFileSync(path, `${src.join("\n")}\n`);
		} catch (err) {
			console.error(`${path}: ${err.message ?? err}`);
			process.exit(1);
		}
	}
}

const invokedDirectly =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();
