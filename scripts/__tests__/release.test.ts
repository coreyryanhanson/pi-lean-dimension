/**
 * Tests for the release tooling's pure helpers in scripts/lib/
 * release-runtime.mjs: the semver arithmetic and vocabulary shared by the
 * release scripts, the registry probes, and the child releaser's tarball
 * files[]-coverage assertion. Changelog promotion lives in
 * normalize-changelog.mjs and is tested in normalize-changelog.test.ts. The
 * CLI pipeline itself is not unit-tested; it is verified by a --dry-run
 * rehearsal against the staged tarball.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	bumpVersion,
	compareVersions,
	findForbiddenMembers,
	missingFilesEntries,
	registryLatest,
	registryProbe,
} from "../lib/release-runtime.mjs";

describe("bumpVersion", () => {
	it("applies the same arithmetic npm version does", () => {
		expect(bumpVersion("0.7.2", "patch")).toBe("0.7.3");
		expect(bumpVersion("0.7.2", "minor")).toBe("0.8.0");
		expect(bumpVersion("0.7.2", "major")).toBe("1.0.0");
		expect(bumpVersion("0.0.0", "patch")).toBe("0.0.1");
	});
});

describe("compareVersions", () => {
	it("compares numerically, not lexicographically", () => {
		expect(compareVersions("0.10.0", "0.9.0")).toBeGreaterThan(0);
		expect(compareVersions("0.9.0", "0.10.0")).toBeLessThan(0);
		expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
		expect(compareVersions("0.7.2", "0.7.10")).toBeLessThan(0);
	});
});

describe("registryProbe / registryLatest", () => {
	const origPath = process.env.PATH;

	// spawnSync resolves `npm` via PATH, so a stub script stands in for the
	// registry; the pipeline glue around the probe is not unit-tested.
	function withFakeNpm(arms: string, fn: () => void): void {
		const dir = mkdtempSync(join(tmpdir(), "release-test-npm-"));
		const bin = join(dir, "npm");
		writeFileSync(
			bin,
			`#!/bin/sh
case "$*" in
	${arms}
	*) echo "unexpected npm args: $*" >&2; exit 1 ;;
esac
`,
		);
		chmodSync(bin, 0o755);
		process.env.PATH = `${dir}:${origPath ?? ""}`;
		try {
			fn();
		} finally {
			process.env.PATH = origPath;
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it("reports published, unpublished-with-latest and error verdicts", () => {
		withFakeNpm(
			[
				'*"view probe-pkg@1.0.0"*) exit 0 ;;',
				'*"view probe-pkg@2.0.0"*) echo "npm error code E404" >&2; exit 1 ;;',
				'*"view probe-pkg@3.0.0"*) echo "socket hang up" >&2; exit 1 ;;',
				'*"view probe-pkg version"*) echo 1.5.0 ;;',
			].join("\n"),
			() => {
				expect(registryProbe("probe-pkg", "1.0.0")).toEqual({
					published: true,
				});
				expect(registryProbe("probe-pkg", "2.0.0")).toEqual({
					published: false,
					latest: "1.5.0",
				});
				const probed = registryProbe("probe-pkg", "3.0.0");
				expect(probed.error).toContain("socket hang up");
				// A never-published package (E404 on the bare view) has no latest;
				// any other bare-view failure is an error, not a missing latest.
				withFakeNpm(
					'*"probe-empty"*) echo "npm error code E404" >&2; exit 1 ;;',
					() => {
						expect(registryLatest("probe-empty")).toEqual({
							latest: undefined,
						});
					},
				);
				withFakeNpm(
					'*"probe-err"*) echo "network unreachable" >&2; exit 1 ;;',
					() => {
						expect(registryLatest("probe-err").error).toContain(
							"network unreachable",
						);
					},
				);
			},
		);
	});
});

describe("missingFilesEntries", () => {
	it("accepts verbatim entries and strips the package/ prefix", () => {
		const members = [
			"package/index.ts",
			"package/CHANGELOG.md",
			"package/LICENSE",
		];
		expect(
			missingFilesEntries(members, ["index.ts", "CHANGELOG.md", "LICENSE"]),
		).toEqual([]);
	});

	it("trailing-slash entries need a prefix match", () => {
		const members = ["package/core/transport.ts", "package/core/auth.ts"];
		expect(missingFilesEntries(members, ["core/"])).toEqual([]);
		expect(missingFilesEntries(members, ["tools/"])).toEqual(["tools/"]);
	});

	it("skips ! negations and reports missing entries", () => {
		const members = ["package/index.ts"];
		expect(missingFilesEntries(members, ["!**/.venv/", "README.md"])).toEqual([
			"README.md",
		]);
	});
});

describe("findForbiddenMembers", () => {
	it.each([
		["package/.pi/settings.json"],
		["package/__tests__/foo.test.ts"],
		["package/backends/python-base/tests/test_bridge.py"],
		["package/__pycache__/x.cpython-312.pyc"],
		["package/backends/python-base/.venv/bin/python"],
		["package/backends/python-base/pi_browser_bridge.egg-info/PKG-INFO"],
		["package/AGENTS.md"],
		["package/core/AGENTS.md"],
		["package/tsconfig.json"],
		["package/contributed/camoufox-py/bridge.py"],
		["package/node_modules/pi-lean-portal/index.ts"],
	])("flags %s", (member) => {
		expect(findForbiddenMembers([member])).toEqual([
			member.replace(/^package\//, ""),
		]);
	});

	it("passes legitimate members", () => {
		expect(
			findForbiddenMembers([
				"package/index.ts",
				"package/core/transport.ts",
				"package/backends/python-base/pi_browser_bridge/bridge.py",
				"package/README.md",
				"package/CHANGELOG.md",
			]),
		).toEqual([]);
	});
});
