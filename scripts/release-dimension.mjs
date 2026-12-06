#!/usr/bin/env node
/**
 * Bundle releaser: ships pi-lean-dimension as wrapper extensions over the
 * published children, with a CHANGELOG.md composed from the children's
 * published tarballs and releases.json.
 *
 * Usage:
 *   node scripts/release-dimension.mjs [--dry-run] [--stage]
 *
 * Failure split: before the commit → revert with `git checkout -- <manifest>
 * <ledger>` and rerun; after the commit, before a successful publish →
 * `git reset --hard HEAD~1` and rerun; after a successful publish → finish by
 * hand (tag + push), never reset, never re-publish.
 */

import { createHash } from "node:crypto";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { composeChangelog } from "./compose-changelog.mjs";
import {
	CHILD_ORDER,
	SEMVER_RE,
	assertCleanTree,
	assertMainSynced,
	assertOnMain,
	assertTarballBasics,
	capture,
	compareVersions,
	fail,
	packToStage,
	publishTarball,
	readJson,
	registryLatest,
	registryProbe,
	run,
	whoami,
} from "./lib/release-runtime.mjs";
import { resolveTrain, trainLedger, trainManifest } from "./lib/dimension.mjs";

const DIMENSION = "pi-lean-dimension";
const PKG_DIR = join("packages", DIMENSION);
const MANIFEST_PATH = join(PKG_DIR, "package.json");
const LEDGER_PATH = "releases.json";
const USAGE = "Usage: node scripts/release-dimension.mjs [--dry-run] [--stage]";

// ---------------------------------------------------------------------------
// Preflight and resolution glue
// ---------------------------------------------------------------------------

function preflight({ dryRun }) {
	console.log(
		`node ${process.version} / npm ${capture("npm", ["--version"]).trim()}`,
	);
	assertCleanTree();
	assertOnMain(dryRun);
	if (dryRun) {
		console.log(
			"[dry-run] Rehearsal: skipping the main sync and the test:ci gate; " +
				"registry verification still runs (the dry run is online).",
		);
	} else {
		assertMainSynced();
		console.log("Running test:ci gate...");
		run("npm", ["run", "test:ci"]);
	}
}

function readChildVersions() {
	const childVersions = {};
	for (const child of CHILD_ORDER) {
		childVersions[child] = readJson(
			join("packages", child, "package.json"),
		).version;
	}
	return childVersions;
}

// ---------------------------------------------------------------------------
// Registry verification and extraction (before any write)
// ---------------------------------------------------------------------------

/** Sleep without spawning or timers on the event loop. */
function wait(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Fetch one child tarball by exact version, verify its bytes against the
 * advertised integrity, its latest dist-tag (retried briefly — npm view can
 * lag a just-published child), and deprecation; extract into
 * <fromDir>/<child> for compose. Returns nothing; throws on any refusal.
 */
function fetchAndVerifyChild(child, version, stage, fromDir) {
	console.log(`Fetching ${child}@${version}...`);
	run("npm", ["pack", `${child}@${version}`, "--pack-destination", stage]);
	const tgz = join(stage, `${child}-${version}.tgz`);
	const advertised = capture("npm", [
		"view",
		`${child}@${version}`,
		"dist.integrity",
	]).trim();
	const actual = `sha512-${createHash("sha512").update(readFileSync(tgz)).digest("base64")}`;
	if (advertised === "" || actual !== advertised) {
		throw new Error(
			`Refusing: ${child}@${version}'s downloaded bytes do not match the ` +
				`advertised dist.integrity.`,
		);
	}

	for (let attempt = 1; attempt <= 5; attempt++) {
		const probe = registryLatest(child);
		if (probe.error !== undefined) {
			fail(
				`Refusing: registry lookup for ${child} failed; refusing to guess.\n${probe.error}`,
			);
		}
		if (probe.latest === version) break;
		if (attempt < 5) {
			console.log(
				`  npm view ${child} version reports ${probe.latest}, expected ` +
					`${version}; retrying (registry lag?)...`,
			);
			wait(5000);
		} else {
			fail(
				`Refusing: ${child}@${version} is not the registry's current 'latest' ` +
					`(${probe.latest}) after 5 probes — either the registry is lagging a ` +
					`just-published child (retry shortly) or a newer child version ` +
					`shipped and the train must compose from it; there is no override.`,
			);
		}
	}

	const deprecated = capture("npm", [
		"view",
		`${child}@${version}`,
		"deprecated",
	]).trim();
	if (deprecated !== "") {
		throw new Error(
			`Refusing: ${child}@${version} is deprecated: ${deprecated}.`,
		);
	}

	const dir = join(fromDir, child);
	mkdirSync(dir, { recursive: true });
	run("tar", ["-xzf", tgz, "--strip-components=1", "-C", dir]);
	const extracted = readJson(join(dir, "package.json"));
	if (extracted.version !== version) {
		throw new Error(
			`Refusing: extracted ${child} manifest says ${extracted.version}, ` +
				`expected ${version}.`,
		);
	}
	console.log(`  ${child}@${version}: integrity, latest, extracted.`);
}

function verifyRegistry(manifestVersion, record, target, stage) {
	console.log(`Registry account: ${whoami()}`);

	const probe = registryProbe(DIMENSION, target);
	if (probe.published) {
		fail(
			`Refusing: ${DIMENSION}@${target} is already on the registry ` +
				`(EPUBLISHCONFLICT) — a rerun after a train that published but never ` +
				`pushed; the finish for that state is the manual tag-and-push, not a ` +
				`rerun.`,
		);
	}
	if (probe.error !== undefined) {
		fail(
			`Refusing: registry probe for ${DIMENSION}@${target} failed; refusing to ` +
				`guess.\n${probe.error}`,
		);
	}
	// A dangling release commit (its publish failed or a --stage run was
	// aborted) leaves the local version ahead of the registry; releasing past
	// it would ship a composed changelog with a section for a version that
	// never existed. Mirrors the child releaser's guard (release.mjs).
	if (
		probe.latest !== undefined &&
		compareVersions(manifestVersion, probe.latest) > 0
	) {
		fail(
			`Refusing: ${DIMENSION} is at ${manifestVersion} but the registry's ` +
				`'latest' is ${probe.latest}; an earlier release commit never ` +
				`published. Undo it (revert or reset) or publish that version's ` +
				`tarball by hand, then retry.`,
		);
	}
	if (
		probe.latest !== undefined &&
		compareVersions(target, probe.latest) <= 0
	) {
		fail(
			`Refusing: ${DIMENSION}@${target} would not advance 'latest' (registry ` +
				`is at ${probe.latest}).`,
		);
	}

	const fromDir = mkdtempSync(join(tmpdir(), "pi-dimension-children-"));
	try {
		for (const { child, version } of record) {
			fetchAndVerifyChild(child, version, stage, fromDir);
		}
	} catch (err) {
		rmSync(fromDir, { recursive: true, force: true });
		throw err;
	}
	return fromDir;
}

// ---------------------------------------------------------------------------
// Train writes (manifest, ledger row, composed changelog)
// ---------------------------------------------------------------------------

/** JSON document bytes (tabs, one trailing newline). */
const jsonBytes = (value) => `${JSON.stringify(value, null, "\t")}\n`;

/**
 * Print the exact changes the real run would commit: the appended ledger row
 * (the ledger diff is exactly that row — the ledger is append-only) and the
 * manifest's version and pin changes.
 */
function printTrainDiff(manifest, record, target, ledger) {
	const row = trainLedger(ledger, target, record)[target];
	console.log("\nLedger row appended:");
	console.log(jsonBytes({ [target]: row }).trimEnd());
	console.log(`\nManifest changes:`);
	console.log(`  version: ${manifest.version} → ${target}`);
	for (const { child, version } of record) {
		console.log(
			`  dependencies.${child}: ${manifest.dependencies[child]} → ${version}`,
		);
	}
}

// ---------------------------------------------------------------------------
// Pack assertions
// ---------------------------------------------------------------------------

/**
 * Pack pkgDir (the real package directory, or the dry run's temp sibling) and
 * assert the packed bytes: files[] coverage, no forbidden member (the
 * node_modules guard), wrapper files present with re-export specifiers that
 * are dependency keys, no bundledDependencies
 * key and no range operator in the packed dependencies, and the packed
 * CHANGELOG.md byte-identical to the composed artifact.
 */
function packAndAssert(pkgDir, target, composedPath) {
	const manifest = readJson(join(pkgDir, "package.json"));
	// Absolute path: a relative one-slash spec ("packages/.pi-dimension-dry-*")
	// is misread by npm-package-arg as a github shorthand and packs nothing.
	const { stage, tgz, members } = packToStage(
		[resolve(pkgDir)],
		DIMENSION,
		target,
	);

	assertTarballBasics(members, manifest.files ?? []);

	const packedManifest = JSON.parse(
		capture("tar", ["-xOzf", tgz, "package/package.json"]),
	);
	if ("bundledDependencies" in packedManifest) {
		throw new Error(
			`Packed manifest carries bundledDependencies — its absence is the leak ` +
				`guard.`,
		);
	}
	for (const [dep, spec] of Object.entries(packedManifest.dependencies ?? {})) {
		if (!SEMVER_RE.test(spec)) {
			throw new Error(
				`Packed manifest dependency ${dep} is '${spec}', not an exact pin.`,
			);
		}
	}
	for (const wrapperTarget of packedManifest.pi?.extensions ?? []) {
		if (wrapperTarget.includes("..")) {
			throw new Error(
				`pi.extensions target '${wrapperTarget}' escapes the package.`,
			);
		}
		const member = `package/${wrapperTarget.replace(/^\.\//, "")}`;
		if (!members.includes(member)) {
			throw new Error(
				`Tarball is missing the wrapper file '${wrapperTarget}' the manifest ` +
					`names.`,
			);
		}
		const source = capture("tar", ["-xOzf", tgz, member]);
		const specifier = /from\s+["']([^"']+)["']/.exec(source)?.[1];
		if (specifier === undefined) {
			throw new Error(`Wrapper '${wrapperTarget}' has no re-export specifier.`);
		}
		if (!(specifier in (packedManifest.dependencies ?? {}))) {
			throw new Error(
				`Wrapper '${wrapperTarget}' re-exports '${specifier}', which is not a ` +
					`key of dimension's dependencies — npm will not install it.`,
			);
		}
	}

	if (!members.includes("package/CHANGELOG.md")) {
		throw new Error(`Tarball does not contain CHANGELOG.md at its root.`);
	}
	const packedChangelog = capture("tar", [
		"-xOzf",
		tgz,
		"package/CHANGELOG.md",
	]);
	const composed = readFileSync(composedPath, "utf-8");
	if (packedChangelog !== composed) {
		throw new Error(
			`Tarball CHANGELOG.md is not byte-identical to the composed artifact.`,
		);
	}

	console.log(`\nStaged tarball: ${tgz}`);
	console.log("Tarball contents:");
	for (const member of members) console.log(`  ${member}`);
	return { stage, tgz };
}

/** Unpacked size of the staged tarball, informational only. */
function printUnpackedSize(tgz, stage) {
	const dir = join(stage, "unpacked");
	mkdirSync(dir, { recursive: true });
	run("tar", ["-xzf", tgz, "-C", dir]);
	const kib = capture("du", ["-sk", dir]).split("\t")[0];
	console.log(`Unpacked size: ${kib} KiB`);
}

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

async function runDry({ manifest, ledger, record, target, fromDir }) {
	// Sibling of the package under packages/, so prepack's ../../LICENSE
	// resolves against the repo root and prettier finds .prettierrc.json by
	// walking up. Removed in finally: a leftover untracked directory would
	// trip the next run's clean-tree preflight.
	const tempDir = mkdtempSync(join("packages", ".pi-dimension-dry-"));
	try {
		cpSync(join(PKG_DIR, "extensions"), join(tempDir, "extensions"), {
			recursive: true,
		});
		const tempManifestPath = join(tempDir, "package.json");
		const tempLedgerPath = join(tempDir, "releases.json");
		writeFileSync(
			tempManifestPath,
			jsonBytes(trainManifest(manifest, record, target)),
		);
		writeFileSync(
			tempLedgerPath,
			jsonBytes(trainLedger(ledger, target, record)),
		);

		const { markdown, summary } = composeChangelog(
			readJson(tempLedgerPath),
			fromDir,
		);
		const composedPath = join(tempDir, "CHANGELOG.md");
		writeFileSync(composedPath, markdown);
		console.error("\nReview summary:");
		for (const line of summary) console.error(line);

		const { stage, tgz } = packAndAssert(tempDir, target, composedPath);
		printUnpackedSize(tgz, stage);

		console.log("\n=== DRY RUN — nothing was written to the repo ===");
		printTrainDiff(manifest, record, target, ledger);
		console.log(
			`\nComposed artifact (${composedPath}, removed with the temp dir):`,
		);
		process.stdout.write(markdown);
		rmSync(stage, { recursive: true, force: true });
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------------------
// Real run
// ---------------------------------------------------------------------------

const REVERT_CMD = `git checkout -- ${MANIFEST_PATH} ${LEDGER_PATH}`;

async function realRun({ manifest, ledger, record, target, fromDir, stage }) {
	// Before the commit: a failure leaves a dirty manifest and row.
	console.log(
		`\nIf anything below fails before the commit, revert with:\n  ${REVERT_CMD}`,
	);
	let composedPath;
	try {
		writeFileSync(
			MANIFEST_PATH,
			jsonBytes(trainManifest(manifest, record, target)),
		);
		writeFileSync(LEDGER_PATH, jsonBytes(trainLedger(ledger, target, record)));

		console.log("\nComposing the changelog...");
		const { markdown, summary } = composeChangelog(
			readJson(LEDGER_PATH),
			fromDir,
		);
		composedPath = join(PKG_DIR, "CHANGELOG.md");
		writeFileSync(composedPath, markdown);
		console.error("Review summary:");
		for (const line of summary) console.error(line);
	} catch (err) {
		console.error(
			`\nSteps before the commit failed; revert with \`${REVERT_CMD}\`, fix ` +
				`the cause and rerun; nothing was published.`,
		);
		throw err;
	}

	// Commit, clean-tree check, pack, assertions.
	let packed;
	try {
		console.log("\nCommitting...");
		run("git", ["add", MANIFEST_PATH, LEDGER_PATH]);
		run("git", ["commit", "-m", `release(${DIMENSION}): ${target}`]);
		const dirty = capture("git", ["status", "--porcelain"]);
		if (dirty.trim()) {
			throw new Error(
				"The pre-commit hook left changes in the tree; the committed bytes " +
					"would diverge from the packed bytes. Revert and fix the hook.\n" +
					dirty,
			);
		}
		packed = packAndAssert(PKG_DIR, target, composedPath);
	} catch (err) {
		console.error(
			"\nFailure after the release commit; undo it with " +
				"`git reset --hard HEAD~1`, fix and retry; nothing was published.",
		);
		throw err;
	}
	const { tgz } = packed;

	// Publish, then tag and push — the push only after the registry serves the
	// version. From here the version exists on the registry: the finish is
	// tag-and-push, never a reset, never a re-publish.
	publishTarball(tgz, { stage });
	if (stage) {
		console.log(
			"\n=== Staged; approve by hand with `npm stage approve <stage-id>` " +
				"(the id is in the output above) or in the web UI's pending stages. " +
				"Press Enter after approving to re-probe the registry. ===",
		);
		await waitForStageApproval(target);
	}
	try {
		run("git", ["tag", `v${target}`]);
		run("git", ["push", "--atomic", "origin", "main", `v${target}`]);
	} catch (err) {
		console.error(
			`\n${DIMENSION}@${target} is published but the tag or push failed; ` +
				`finish by hand: \`git tag v${target}\` then ` +
				`\`git push --atomic origin main v${target}\`. If the push was rejected ` +
				`as non-fast-forward, recover with \`git pull --rebase origin main && ` +
				`git push --atomic origin main v${target}\`. Never reset, never ` +
				`re-publish.`,
		);
		throw err;
	}

	rmSync(packed.stage, { recursive: true, force: true });
	assertCleanTree();
	console.log(`\n=== Released ${DIMENSION}@${target} ===`);
}

/**
 * --stage approval loop: each Enter re-probes the registry; a match continues
 * to the tag and push, E404 waits again. The keypress only decides when to
 * look — the registry decides whether the version is published.
 */
function waitForStageApproval(target) {
	const rl = createInterface({ input: process.stdin });
	return new Promise((done) => {
		// The stage is submitted but unapproved — nothing is published. The
		// release commit already exists; the finish is manual, never a reset.
		rl.on("SIGINT", () => {
			rl.close();
			console.error(
				`\nAborted before approval; nothing is published. Finish by hand: ` +
					`approve the stage, then once \`npm view ${DIMENSION}@${target} version\` ` +
					`serves it, \`git tag v${target}\` and ` +
					`\`git push --atomic origin main v${target}\`.`,
			);
			process.exit(1);
		});
		const ask = () => {
			rl.question(
				"Press Enter to re-probe the registry (Ctrl-C to abort)... ",
				() => {
					const probe = registryProbe(DIMENSION, target);
					if (probe.published) {
						rl.close();
						done();
						return;
					}
					console.log(
						probe.error !== undefined
							? `Probe failed; press Enter to retry.\n${probe.error}`
							: "Not visible yet; press Enter to re-probe.",
					);
					ask();
				},
			);
		};
		ask();
	});
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(argv) {
	const dryRun = argv.includes("--dry-run");
	const stage = argv.includes("--stage");
	const unknown = argv.filter((a) => a !== "--dry-run" && a !== "--stage");
	if (unknown.length > 0) fail(`Unknown argument '${unknown[0]}'.\n${USAGE}`);

	preflight({ dryRun });

	const manifest = readJson(MANIFEST_PATH);
	const ledger = readJson(LEDGER_PATH);
	const childVersions = readChildVersions();

	let resolution;
	try {
		resolution = resolveTrain(childVersions, manifest, ledger);
	} catch (err) {
		fail(err.message);
	}
	const { record, target } = resolution;
	console.log(
		`${DIMENSION}: ${manifest.version} → ${target}${dryRun ? " (dry-run)" : ""}`,
	);
	for (const { child, version, moved } of record) {
		console.log(`  ${child}: ${version}${moved ? " (moved)" : " (unchanged)"}`);
	}

	const stageDir = mkdtempSync(join(tmpdir(), `pi-release-${DIMENSION}-`));
	let fromDir;
	try {
		fromDir = verifyRegistry(manifest.version, record, target, stageDir);
		if (dryRun) {
			await runDry({ manifest, ledger, record, target, fromDir });
		} else {
			await realRun({
				manifest,
				ledger,
				record,
				target,
				fromDir,
				stage,
			});
		}
	} finally {
		rmSync(stageDir, { recursive: true, force: true });
		if (fromDir !== undefined) {
			rmSync(fromDir, { recursive: true, force: true });
		}
	}
}

const invokedDirectly =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly)
	main(process.argv.slice(2)).catch((err) => {
		console.error(err instanceof Error ? err.message : err);
		process.exit(1);
	});
