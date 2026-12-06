/**
 * Shared release plumbing for the release scripts (the child releaser
 * scripts/release.mjs today, the bundle releaser when it lands): process
 * helpers, git preflight gates, registry probes, pack-to-stage with tarball
 * member assertions, and the publish step. Release policy — what to bump,
 * which changelog to promote, what to commit and tag — stays in the callers.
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

export function publishTarball(tgz) {
	try {
		run("npm", ["publish", tgz, "--access", "public"]);
	} catch (err) {
		console.error(
			`Publish failed; the release commit already exists. Either publish the ` +
				`staged tarball by hand (\`npm publish ${tgz} --access public\`) or undo ` +
				`the commit with \`git reset --hard HEAD~1\`.`,
		);
		throw err;
	}
}
