/**
 * Shared release plumbing for the release scripts (the child releaser
 * scripts/release.mjs and the bundle releaser scripts/release-dimension.mjs):
 * the pure version/manifest vocabulary, process helpers, git preflight gates,
 * registry probes, pack-to-stage with tarball member assertions, and the
 * publish step. Release policy — what to bump, which changelog to promote,
 * what to commit and tag — stays in the callers.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function fail(message) {
	console.error(message);
	process.exit(1);
}

export function run(cmd, args) {
	console.log(`$ ${cmd} ${args.join(" ")}`);
	const res = spawnSync(cmd, args, { stdio: ["ignore", "inherit", "inherit"] });
	if (res.status !== 0) {
		throw new Error(
			`Command failed (exit ${res.status}): ${cmd} ${args.join(" ")}`,
		);
	}
}

export function capture(cmd, args) {
	const res = spawnSync(cmd, args, { encoding: "utf-8" });
	if (res.status !== 0) {
		throw new Error(
			`Command failed (exit ${res.status}): ${cmd} ${args.join(" ")}\n${res.stderr ?? ""}`,
		);
	}
	return res.stdout ?? "";
}

export function readJson(path) {
	return JSON.parse(readFileSync(path, "utf-8"));
}

// ---------------------------------------------------------------------------
// Pure vocabulary (unit-tested in scripts/__tests__/release.test.ts)
// ---------------------------------------------------------------------------

/** Ordered child set, shared by every release script and the bundle tooling. */
export const CHILD_ORDER = ["pi-lean-portal", "pi-lean-host", "pi-lean-search"];

/** Strict x.y.z semver: the only version shape the release tooling accepts. */
export const SEMVER_RE = /^\d+\.\d+\.\d+$/;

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

/** Bump severity read off the version triple: major > minor > patch. */
export function bumpSeverity(version, prev) {
	const next = version.split(".").map(Number);
	const old = prev.split(".").map(Number);
	if (next[0] !== old[0]) return "major";
	if (next[1] !== old[1]) return "minor";
	return "patch";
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

/** The authenticated npm account; a stale token fails here, before any write. */
export function whoami() {
	try {
		return capture("npm", ["whoami"]).trim();
	} catch (err) {
		fail(
			`Refusing: npm whoami failed — run \`npm login\` and retry.\n${err.message}`,
		);
	}
}

export function assertCleanTree() {
	const dirty = capture("git", ["status", "--porcelain"]);
	if (dirty.trim()) {
		fail(
			"Refusing: uncommitted changes detected. Commit or stash first.\n" +
				dirty,
		);
	}
}

export function assertOnMain(dryRun) {
	const branch = capture("git", ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
	if (branch !== "main") {
		if (!dryRun) {
			fail(`Refusing: releases run on main, not '${branch}'.`);
		}
		console.warn(
			`[dry-run] Warning: not on main ('${branch}'); the real run refuses.`,
		);
	}
}

// A stale checkout would publish stale code and only learn it at the final
// push, after npm publish; real runs therefore refuse a main that is not
// origin/main.
export function assertMainSynced() {
	run("git", ["fetch", "--quiet", "origin", "main"]);
	const head = capture("git", ["rev-parse", "HEAD"]).trim();
	const originMain = capture("git", ["rev-parse", "origin/main"]).trim();
	if (head !== originMain) {
		fail("Refusing: local main is not origin/main; pull (or push) first.");
	}
}

/**
 * The version currently under the `latest` dist-tag: `{ latest }`, with
 * `latest` undefined when the package has no releases yet (E404), or
 * `{ error }` when the lookup fails for another reason — a silent failure
 * here would skip every latest-based gate.
 */
export function registryLatest(name) {
	const res = spawnSync("npm", ["view", name, "version"], {
		encoding: "utf-8",
	});
	const detail = `${res.stderr ?? ""}${res.stdout ?? ""}`;
	if (res.status === 0) return { latest: res.stdout.trim() || undefined };
	if (/\bcode E404\b/.test(detail)) return { latest: undefined };
	return { error: detail.trim().split("\n").slice(0, 5).join("\n") };
}

/**
 * The registry-probe verdict for `name@version`: `{ published: true }` when
 * npm has it, `{ published: false, latest }` on E404 (the version is absent —
 * safe to publish; `latest` lets preflight refuse a release that would not
 * advance the latest dist-tag), `{ error }` on anything else (stale token,
 * degraded network) so a late EPUBLISHCONFLICT becomes a preflight refusal
 * instead.
 */
export function registryProbe(name, version) {
	const res = spawnSync("npm", ["view", `${name}@${version}`, "version"], {
		encoding: "utf-8",
	});
	const detail = `${res.stderr ?? ""}${res.stdout ?? ""}`;
	if (res.status === 0) return { published: true };
	if (/\bcode E404\b/.test(detail)) {
		const latest = registryLatest(name);
		if (latest.error !== undefined) return { error: latest.error };
		return { published: false, latest: latest.latest };
	}
	return { error: detail.trim().split("\n").slice(0, 5).join("\n") };
}

// No forbidden path may appear inside a packed package. Tarball members are
// checked per path segment; `tests`, `.venv` and egg-info mirror the `!`
// negations in the portal package's files[], asserted positively because npm
// applies files negations best-effort.
const FORBIDDEN_SEGMENTS = new Set([
	".pi",
	"__tests__",
	"__pycache__",
	".venv",
	"tests",
	"node_modules",
	"contributed",
]);
const FORBIDDEN_NAMES = new Set(["AGENTS.md", "tsconfig.json"]);

export function tarballMembers(tgz) {
	return capture("tar", ["-tzf", tgz])
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

/** Tarball members (after stripping the `package/` prefix) carrying forbidden paths. */
export function findForbiddenMembers(members) {
	const forbidden = [];
	for (const member of members) {
		const path = member.replace(/^package\//, "");
		const segments = path.split("/");
		const last = segments[segments.length - 1];
		const bad =
			segments.some(
				(s) => FORBIDDEN_SEGMENTS.has(s) || s.endsWith(".egg-info"),
			) || FORBIDDEN_NAMES.has(last);
		if (bad) forbidden.push(path);
	}
	return forbidden;
}

/**
 * The tarball-basics assertions both releasers share: files[] coverage and
 * no forbidden member. Caller-specific assertions (the promoted-heading
 * check, the bundle's wrapper re-exports and composed-changelog bytes)
 * stay with each caller.
 */
export function assertTarballBasics(members, files) {
	const missing = missingFilesEntries(members, files);
	if (missing.length > 0) {
		throw new Error(
			`Tarball is missing files[] entries: ${missing.join(", ")}.`,
		);
	}
	const forbidden = findForbiddenMembers(members);
	if (forbidden.length > 0) {
		throw new Error(
			`Tarball contains forbidden paths: ${forbidden.join(", ")}.`,
		);
	}
}

/**
 * Pack `packArgs` (a `-w <workspace>` pair or a package directory) into a
 * fresh stage directory; npm names the tarball after the package, so `name`
 * and `version` must match the packed manifest. Returns the stage dir, the
 * tarball path and its member list.
 */
export function packToStage(packArgs, name, version) {
	const stage = mkdtempSync(join(tmpdir(), `pi-release-${name}-`));
	run("npm", ["pack", ...packArgs, "--pack-destination", stage]);
	const tgz = join(stage, `${name}-${version}.tgz`);
	return { stage, tgz, members: tarballMembers(tgz) };
}

/**
 * Publish (or, with `stage`, submit to npm's staging area) the packed tarball,
 * then push the release commit. Returns "released" or "staged" so callers can
 * print their final summary; release policy stays with the callers. With
 * `stage`, the tarball goes through `npm stage publish` — never an OTP prompt
 * — and publishing happens when a human runs `npm stage approve`.
 */
export function publishAndPush(tgz, { stage = false } = {}) {
	console.log(
		stage ? "\nStaging the tarball..." : "\nPublishing the tarball...",
	);
	publishTarball(tgz, { stage });
	console.log("\nPushing the release commit...");
	try {
		run("git", ["push", "origin", "main"]);
	} catch (err) {
		console.error(
			(stage ? "Staging" : "Publishing") +
				" succeeded but the push failed; retry `git push origin main`, " +
				"or if it was rejected as non-fast-forward, " +
				"`git pull --rebase origin main && git push origin main`.",
		);
		throw err;
	}
	return stage ? "staged" : "released";
}

/** Publish or stage a tarball. */
export function publishTarball(tgz, { stage = false } = {}) {
	try {
		run(
			"npm",
			stage
				? ["stage", "publish", tgz, "--access", "public"]
				: ["publish", tgz, "--access", "public"],
		);
	} catch (err) {
		console.error(
			stage
				? `Staging failed; the release commit already exists. Either stage the ` +
						`tarball by hand (\`npm stage publish ${tgz} --access public\`), reject ` +
						`any partial stage with \`npm stage reject <stage-id>\`, or undo the ` +
						`commit with \`git reset --hard HEAD~1\`.`
				: `Publish failed; the release commit already exists. Either publish the ` +
						`staged tarball by hand (\`npm publish ${tgz} --access public\`) or undo ` +
						`the commit with \`git reset --hard HEAD~1\`.`,
		);
		throw err;
	}
}
