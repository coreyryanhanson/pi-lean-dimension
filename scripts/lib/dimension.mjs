/**
 * Pure bundle-train resolution for the dimension releaser
 * (scripts/release-dimension.mjs): resolveTrain derives the train from the
 * worktree manifests and the ledger and nothing else; trainManifest and
 * trainLedger apply a resolved train. Unit-tested in
 * scripts/__tests__/release-dimension.test.ts.
 */

import {
	CHILD_ORDER,
	SEMVER_RE,
	bumpSeverity,
	bumpVersion,
	compareVersions,
} from "./release-runtime.mjs";

const DIMENSION = "pi-lean-dimension";
const SEVERITY_RANK = { patch: 0, minor: 1, major: 2 };

/**
 * Resolve the train from two reads — the worktree manifests and the ledger —
 * and nothing else. Returns { record, target } where record carries one
 * {child, version, moved} entry per child in CHILD_ORDER order (moved or not:
 * the pins consume every entry, the row only the moved ones) and target is
 * the computed train version. Refuses: a dependency set that is not
 * CHILD_ORDER exactly; a non-x.y.z version anywhere; a child below its last
 * recorded version; a train in which no child moved; a
 * newest ledger key that disagrees with the bundle manifest version (a
 * missing or extra train row — compose would misattribute the missing
 * train's notes).
 */
export function resolveTrain(childVersions, manifest, ledger) {
	const depKeys = Object.keys(manifest.dependencies ?? {});
	const missing = CHILD_ORDER.filter((c) => !depKeys.includes(c));
	const extra = depKeys.filter((c) => !CHILD_ORDER.includes(c));
	if (missing.length > 0 || extra.length > 0) {
		throw new Error(
			`Refusing: dimension's dependencies (${depKeys.join(", ")}) must equal ` +
				`CHILD_ORDER (${CHILD_ORDER.join(", ")}) exactly — a child added to ` +
				`the bundle without the constant would compose nothing, one dropped ` +
				`without it would strand every later train.`,
		);
	}
	if (!SEMVER_RE.test(manifest.version)) {
		throw new Error(
			`Refusing: ${DIMENSION} version '${manifest.version}' is not x.y.z.`,
		);
	}

	const keys = Object.keys(ledger);
	const newestKey = keys.reduce(
		(best, key) =>
			best === null || compareVersions(key, best) > 0 ? key : best,
		null,
	);
	// Last version the ledger records per child, in file order (rows are
	// appended chronologically; compose asserts ascending semver order).
	const lastRecorded = new Map();
	for (const key of keys) {
		for (const child of CHILD_ORDER) {
			const version = ledger[key][child];
			if (version !== undefined) lastRecorded.set(child, version);
		}
	}

	const record = [];
	let maxSeverity = null;
	for (const child of CHILD_ORDER) {
		const version = childVersions[child];
		if (typeof version !== "string" || !SEMVER_RE.test(version)) {
			throw new Error(
				`Refusing: packages/${child} version '${version}' is not x.y.z; ` +
					`release the child first (scripts/release.mjs).`,
			);
		}
		const last = lastRecorded.get(child);
		if (last !== undefined && compareVersions(version, last) < 0) {
			throw new Error(
				`Refusing: ${child} worktree is at ${version} but the ledger last ` +
					`recorded ${last} — a reverted bump or a stale checkout is ` +
					`corruption, not a delta.`,
			);
		}
		const moved = last === undefined || compareVersions(version, last) > 0;
		record.push({ child, version, moved });
		if (moved) {
			// A child absent from every row counts as moved; its severity is
			// read against 0.0.0, so its current triple decides.
			const severity = bumpSeverity(version, last ?? "0.0.0");
			if (
				maxSeverity === null ||
				SEVERITY_RANK[severity] > SEVERITY_RANK[maxSeverity]
			) {
				maxSeverity = severity;
			}
		}
	}
	if (maxSeverity === null) {
		throw new Error(
			`Refusing: no child moved since the last train — there is nothing to ship.`,
		);
	}
	// The newest ledger key is the previous train's manifest version by
	// construction, so any disagreement means a broken ledger.
	if (newestKey !== null && newestKey !== manifest.version) {
		throw new Error(
			`Refusing: the newest ledger key ${newestKey} disagrees with the ` +
				`${DIMENSION} manifest version ${manifest.version} — a train row ` +
				`is missing from the ledger.`,
		);
	}
	const target = bumpVersion(manifest.version, maxSeverity);
	return { record, target };
}

/** The dimension manifest with the train version and exact child pins applied. */
export function trainManifest(manifest, record, target) {
	const next = { ...manifest, version: target };
	const dependencies = { ...manifest.dependencies };
	for (const { child, version } of record) dependencies[child] = version;
	next.dependencies = dependencies;
	return next;
}

/** The ledger with the train's row appended (moved children only). */
export function trainLedger(ledger, target, record) {
	const date = new Date().toISOString().split("T")[0];
	const row = { date };
	for (const { child, version, moved } of record) {
		if (moved) row[child] = version;
	}
	return { ...ledger, [target]: row };
}
