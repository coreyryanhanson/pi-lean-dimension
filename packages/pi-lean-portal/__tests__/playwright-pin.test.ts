import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function readPlaywrightVersion(path: string): string | undefined {
	const text = readFileSync(path, "utf8");
	return /"playwright":\s*"([^"]+)"/.exec(text)?.[1];
}

describe("playwright pin", () => {
	it("the playwright dependency is an exact version, not a range — the attach sidecars and the remote-browser image pin the same number in lockstep", () => {
		const version = readPlaywrightVersion(join(pkgRoot, "package.json"));
		expect(version).toBeDefined();
		expect(version).toMatch(/^\d+\.\d+\.\d+$/);
	});

	// The firefox pin is doubly load-bearing: connect() hard-fails on
	// major.minor drift where CDP forgave it.
	it("the Dockerfile pins the same exact playwright version", () => {
		const pkgVersion = readPlaywrightVersion(join(pkgRoot, "package.json"));
		const text = readFileSync(join(pkgRoot, "..", "..", "docker", "remote-browser", "Dockerfile"), "utf8");
		// The version is carried as ARG (feeding FROM), so it is always present
		// and must equal the package version.
		const argVersion = /^ARG PLAYWRIGHT_VERSION=(\d+\.\d+\.\d+)$/m.exec(text)?.[1];
		expect(argVersion, "Dockerfile must pin PLAYWRIGHT_VERSION as ARG").toBe(pkgVersion);
	});

	it("the base-image FROM tag resolves to the same pinned version", () => {
		const text = readFileSync(join(pkgRoot, "..", "..", "docker", "remote-browser", "Dockerfile"), "utf8");
		// The version must be interpolated into FROM, so the image tag and the
		// grepped PLAYWRIGHT_VERSION string are the same number by construction —
		// a literal tag beside a stale ARG would drift.
		const fromTag = /^FROM mcr\.microsoft\.com\/playwright:(\S+)$/m.exec(text)?.[1];
		expect(fromTag, "Dockerfile must FROM the mcr playwright image").toBeDefined();
		expect(fromTag).toBe("v${PLAYWRIGHT_VERSION}-noble");
	});
});
