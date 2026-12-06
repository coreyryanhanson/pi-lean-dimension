#!/usr/bin/env node
/**
 * Per-child release script: bumps one workspace, promotes its changelog's
 * ## [Unreleased] to a released section, packs the exact verified bytes and
 * publishes them.
 *
 * Invariants the code cannot show: the tarball is packed once and the staged
 * bytes are what gets published (never re-packed); the release commit is
 * created before the pack, so the published tarball is provably HEAD's bytes
 * (no per-child tag — `release(<child>): <version>` is the durable record);
 * --dry-run is an offline rehearsal that reverts the bump and promotion in a
 * finally block.
 *
 * Usage:
 *   node scripts/release.mjs <pi-lean-portal|pi-lean-host|pi-lean-search> <patch|minor|major|x.y.z> [--dry-run] [--stage]
 *   npm run release -- pi-lean-search minor
 *
 * --stage submits the tarball via `npm stage publish` instead of publishing
 * directly: staging never prompts for 2FA, so automated runs work on accounts
 * with 2FA in auth-and-writes mode; a human then runs `npm stage approve`.
 *
 * The pipeline steps map onto the functions below, cheapest refusals first.
 */

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	findUnreleased,
	hasUnreleasedEntries,
	normalizeSections,
	promoteUnreleased,
	tightenSpacing,
} from "./normalize-changelog.mjs";
import {
	assertCleanTree,
	assertMainSynced,
	assertOnMain,
	capture,
	fail,
	findForbiddenMembers,
	packToStage,
	publishAndPush,
	readJson,
	registryProbe,
	run,
} from "./lib/release-runtime.mjs";

const CHILDREN = new Set(["pi-lean-portal", "pi-lean-host", "pi-lean-search"]);
const BUMP_TYPES = new Set(["major", "minor", "patch"]);
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const USAGE =
	"Usage: node scripts/release.mjs <pi-lean-portal|pi-lean-host|pi-lean-search> <patch|minor|major|x.y.z> [--dry-run] [--stage]";

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in scripts/__tests__/release.test.ts)
// ---------------------------------------------------------------------------

/** The target version `npm version <bump>` computes from `current`. */
export function bumpVersion(current, bump) {
	const [major, minor, patch] = current.split(".").map(Number);
	if (bump === "major") return `${major + 1}.0.0`;
	if (bump === "minor") return `${major}.${minor + 1}.0`;
	return `${major}.${minor}.${patch + 1}`;
}

/** Numeric semver comparison: negative when a < b, positive when a > b, 0 when equal. */
export function compareVersions(a, b) {
	const left = a.split(".").map(Number);
	const right = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/**
 * files[] entries a tarball member list does not cover. Members carry the
 * `package/` prefix, which is stripped before matching. `!`-prefixed
 * negations are skipped (npm applies them best-effort; the exclusions they
 * stand for are asserted positively via findForbiddenMembers instead).
 * A trailing-`/` entry needs at least one member with that prefix; every
 * other entry must appear verbatim.
 */
export function missingFilesEntries(members, files) {
	const stripped = members.map((m) => m.replace(/^package\//, ""));
	const missing = [];
	for (const entry of files) {
		if (entry.startsWith("!")) continue;
		const covered = entry.endsWith("/")
			? stripped.some((m) => m.startsWith(entry))
			: stripped.includes(entry);
		if (!covered) missing.push(entry);
	}
	return missing;
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------

function parseArgs(argv) {
	const dryRun = argv.includes("--dry-run");
	const stage = argv.includes("--stage");
	const positional = argv.filter((a) => a !== "--dry-run" && a !== "--stage");
	if (positional.length !== 2)
		fail(`${USAGE}\nA bare release needs a package and a bump.`);
	const [child, bump] = positional;
	if (!CHILDREN.has(child)) fail(`Unknown package '${child}'.\n${USAGE}`);
	if (!BUMP_TYPES.has(bump) && !SEMVER_RE.test(bump)) {
		fail(`Invalid bump '${bump}'.\n${USAGE}`);
	}
	return { child, bump, dryRun, stage };
}

function readManifest(child) {
	try {
		return readJson(join("packages", child, "package.json"));
	} catch (err) {
		fail(`Error reading packages/${child}/package.json: ${err.message}`);
	}
}

function preflight({ child, bump, dryRun }) {
	console.log(
		`node ${process.version} / npm ${capture("npm", ["--version"]).trim()}`,
	);

	const { name, version } = readManifest(child);
	if (!SEMVER_RE.test(version)) {
		fail(
			`Refusing: packages/${child} version '${version}' is not x.y.z; ` +
				`fix the manifest before releasing.`,
		);
	}
	const changelogPath = join("packages", child, "CHANGELOG.md");

	// Cheapest refusals first: arguments and worktree only, no slow gates.
	const changelog = readFileSync(changelogPath, "utf-8").split("\n");
	if (findUnreleased(changelog) === null) {
		fail(
			`Refusing: packages/${child}/CHANGELOG.md has no ## [Unreleased] heading.`,
		);
	}
	if (!hasUnreleasedEntries(changelog)) {
		fail(
			`Refusing: packages/${child}/CHANGELOG.md ## [Unreleased] is empty.\n` +
				"A bump with nothing to say is not a release; add a housekeeping bullet if needed.",
		);
	}

	const target = BUMP_TYPES.has(bump) ? bumpVersion(version, bump) : bump;
	if (SEMVER_RE.test(bump) && compareVersions(bump, version) <= 0) {
		fail(
			`Refusing: explicit version ${bump} must be greater than the current version ${version}.`,
		);
	}
	console.log(`${child}: ${version} → ${target}${dryRun ? " (dry-run)" : ""}`);

	// Environment checks.
	assertCleanTree();
	assertOnMain(dryRun);

	if (dryRun) {
		// A rehearsal never publishes, so it has no business touching the
		// registry: no whoami, no version probe.
		console.log(
			"[dry-run] Rehearsal: skipping the main sync, whoami and the registry probe.",
		);
	} else {
		assertMainSynced();

		console.log(`Registry account: ${whoami()}`);

		const probe = registryProbe(name, target);
		if (probe.published) {
			fail(
				`Refusing: ${child}@${target} is already on the registry (EPUBLISHCONFLICT).`,
			);
		}
		if (probe.error !== undefined) {
			fail(
				`Refusing: registry probe for ${child}@${target} failed; refusing to guess.\n${probe.error}`,
			);
		}
		// A dangling release commit (its publish failed and the operator moved
		// on) leaves the local version ahead of the registry; releasing past it
		// would ship a changelog history claiming a version that never existed.
		if (
			probe.latest !== undefined &&
			compareVersions(version, probe.latest) > 0
		) {
			fail(
				`Refusing: local ${child} is at ${version} but the registry's 'latest' is ${probe.latest}; ` +
					`an earlier release commit never published. Undo it (revert or reset) or publish ` +
					`that version's tarball by hand, then retry.`,
			);
		}
		if (
			probe.latest !== undefined &&
			compareVersions(target, probe.latest) <= 0
		) {
			fail(
				`Refusing: ${child}@${target} would not advance 'latest' (registry is at ${probe.latest}); pass a greater explicit version.`,
			);
		}

		console.log("Running test:ci gate...");
		run("npm", ["run", "test:ci"]);
	}

	return { changelogPath, target, name };
}

function whoami() {
	try {
		return capture("npm", ["whoami"]).trim();
	} catch (err) {
		fail(
			`Refusing: npm whoami failed — run \`npm login\` and retry.\n${err.message}`,
		);
	}
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

function revertPathsFor(child) {
	return [`packages/${child}`, "package-lock.json"];
}

function bumpAndAssertLock(child, bump, target) {
	const revertCmd = `git checkout -- ${revertPathsFor(child).join(" ")}`;
	console.log(
		`\nIf anything below fails mid-run, revert with:\n  ${revertCmd}`,
	);

	console.log("\nBumping version...");
	run("npm", [
		"version",
		bump,
		"--ignore-scripts",
		"-w",
		`packages/${child}`,
		"--no-git-tag-version",
	]);
	const version = readManifest(child).version;
	if (version !== target) {
		throw new Error(
			`Version drift: npm version produced ${version}, but preflight probed ${target}.`,
		);
	}

	console.log("\nAsserting the lock survived the bump...");
	run("npm", [
		"ci",
		"--dry-run",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
	]);
	const lockEntry =
		readJson("package-lock.json").packages?.[`packages/${child}`]?.version;
	if (lockEntry !== version) {
		throw new Error(
			`Lock/workspace version drift: package-lock.json has ${lockEntry ?? "no entry"}, ` +
				`package.json has ${version}.`,
		);
	}
	console.log(`  Lock entry for packages/${child} is ${version}`);
	return version;
}

function promoteChangelog(child, changelogPath, version, date) {
	console.log("\nPromoting ## [Unreleased]...");
	const src = readFileSync(changelogPath, "utf-8").split("\n");
	if (src[src.length - 1] === "") src.pop();
	const promoted = promoteUnreleased(src, version, date);
	if (promoted === null) {
		// preflight already refused this; throw (not exit) so a dry-run's
		// finally-block revert still runs
		throw new Error(
			`Refusing: no ## [Unreleased] heading in ${changelogPath}.`,
		);
	}
	writeFileSync(changelogPath, `${promoted.join("\n")}\n`);

	console.log("Formatting and linting the release bytes...");
	run("npx", [
		"prettier",
		"--write",
		join("packages", child, "package.json"),
		changelogPath,
	]);
	run("npx", ["markdownlint-cli2", changelogPath]);

	// The promoted file must stay a no-op for both normalizer passes:
	// normalize-changelog.test.ts pins the shipped changelogs as clean and
	// runs in test:ci, so a non-normal shape here would turn main red only
	// after the irreversible publish.
	const lines = readFileSync(changelogPath, "utf-8").split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	if (normalizeSections(lines) !== null) {
		throw new Error(
			"Promoted changelog is not normalizeSections-clean; refusing.",
		);
	}
	if (tightenSpacing(lines) !== null) {
		throw new Error(
			"Promoted changelog is not tightenSpacing-clean; refusing.",
		);
	}
}

function packAndAssert(child, name, version, date) {
	console.log("\nPacking into a fresh stage directory...");
	const { stage, tgz, members } = packToStage(
		["-w", `packages/${child}`],
		name,
		version,
	);

	const files = readJson(join("packages", child, "package.json")).files ?? [];
	const missing = missingFilesEntries(members, files);
	if (missing.length > 0) {
		throw new Error(
			`Tarball is missing files[] entries: ${missing.join(", ")}`,
		);
	}
	const forbidden = findForbiddenMembers(members);
	if (forbidden.length > 0) {
		throw new Error(
			`Tarball contains forbidden paths: ${forbidden.join(", ")}`,
		);
	}

	if (!members.includes("package/CHANGELOG.md")) {
		throw new Error("Tarball does not contain CHANGELOG.md.");
	}
	const packedChangelog = capture("tar", [
		"-xzf",
		tgz,
		"-O",
		"package/CHANGELOG.md",
	]);
	const packedHeading = `## [${version}] - ${date}`;
	if (!packedChangelog.includes(packedHeading)) {
		throw new Error(
			`Tarball changelog is missing the promoted heading '${packedHeading}'.`,
		);
	}
	const packedUnreleased = findUnreleased(packedChangelog.split("\n"));
	if (
		packedUnreleased === null ||
		packedUnreleased.some((line) => line.trim() !== "")
	) {
		throw new Error(
			"Tarball changelog's ## [Unreleased] is missing or not empty.",
		);
	}

	console.log(`\nStaged tarball: ${tgz}`);
	console.log("Tarball contents:");
	for (const member of members) console.log(`  ${member}`);
	console.log(`Install for inspection: pi install ${tgz}`);
	return { stage, tgz };
}

function commit(child, version) {
	console.log("\nCommitting (no tag — tags come with the bundle release)...");
	run("git", [
		"add",
		`packages/${child}/package.json`,
		`packages/${child}/CHANGELOG.md`,
		"package-lock.json",
	]);
	run("git", ["commit", "-m", `release(${child}): ${version}`]);
	const dirty = capture("git", ["status", "--porcelain"]);
	if (dirty.trim()) {
		throw new Error(
			"The pre-commit hook left changes in the tree; the committed bytes would " +
				"diverge from the packed bytes. Revert and fix the hook.\n" +
				dirty,
		);
	}
}

function main(argv) {
	const { child, bump, dryRun, stage } = parseArgs(argv);
	const { changelogPath, target, name } = preflight({ child, bump, dryRun });
	const date = new Date().toISOString().split("T")[0];

	if (dryRun) {
		try {
			const version = bumpAndAssertLock(child, bump, target);
			promoteChangelog(child, changelogPath, version, date);
			packAndAssert(child, name, version, date);
		} finally {
			console.log("\n[dry-run] Reverting bump and promotion...");
			run("git", ["checkout", "--", ...revertPathsFor(child)]);
			console.log(
				"[dry-run] Tree restored; the stage directory above is kept for inspection.",
			);
		}
		return;
	}

	const version = bumpAndAssertLock(child, bump, target);
	promoteChangelog(child, changelogPath, version, date);
	commit(child, version);
	let packed;
	try {
		packed = packAndAssert(child, name, version, date);
	} catch (err) {
		console.error(
			"Packing or tarball assertions failed after the release commit; undo " +
				"it with `git reset --hard HEAD~1`, fix and retry.",
		);
		throw err;
	}
	const { stage: stageDir, tgz } = packed;
	const outcome = publishAndPush(tgz, { stage });
	rmSync(stageDir, { recursive: true, force: true });
	if (outcome === "staged") {
		console.log(
			`\n=== Staged ${child}@${version}; approve by hand with ` +
				`\`npm stage list ${child}\` then ` +
				`\`npm stage approve <stage-id>\` (prompts for 2FA) ===`,
		);
	} else {
		console.log(`\n=== Released ${child}@${version} ===`);
	}
}

const invokedDirectly =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main(process.argv.slice(2));
