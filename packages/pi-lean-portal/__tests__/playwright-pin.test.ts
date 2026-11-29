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
	it("the playwright dependency is an exact version, not a range — the attach sidecar and a future firefox-remote image pin the same number in lockstep", () => {
		const version = readPlaywrightVersion(join(pkgRoot, "package.json"));
		expect(version).toBeDefined();
		expect(version).toMatch(/^\d+\.\d+\.\d+$/);
	});

	it("the remote-browser recipe pins the same exact playwright version", () => {
		const pkgVersion = readPlaywrightVersion(join(pkgRoot, "package.json"));
		const recipeDir = join(pkgRoot, "..", "..", "docker", "remote-browser");
		const recipeFiles = ["Dockerfile.chromium", "start.sh", "compose.yaml"];
		const recipeText = recipeFiles
			.map((f) => {
				try {
					return readFileSync(join(recipeDir, f), "utf8");
				} catch {
					return "";
				}
			})
			.join("\n");
		const recipeVersion = /PLAYWRIGHT_VERSION[=:]\s*"?(\d+\.\d+\.\d+)"?/.exec(recipeText)?.[1];
		// The Dockerfile carries the pin as ARG (feeding FROM), so it is always
		// present and must equal the package version.
		expect(recipeVersion).toBe(pkgVersion);
	});

	it("the recipe's base-image FROM tag resolves to the same pinned version", () => {
		const pkgVersion = readPlaywrightVersion(join(pkgRoot, "package.json"));
		const dockerfile = readFileSync(
			join(pkgRoot, "..", "..", "docker", "remote-browser", "Dockerfile.chromium"),
			"utf8",
		);
		// The version must be carried as ARG and interpolated into FROM, so the
		// image tag and the grepped PLAYWRIGHT_VERSION string are the same
		// number by construction — a literal tag beside a stale ARG would drift.
		const argVersion = /^ARG PLAYWRIGHT_VERSION=(\d+\.\d+\.\d+)$/m.exec(dockerfile)?.[1];
		expect(argVersion).toBe(pkgVersion);
		const fromTag = /^FROM mcr\.microsoft\.com\/playwright:(\S+)$/m.exec(dockerfile)?.[1];
		expect(fromTag).toBeDefined();
		expect(fromTag).toBe("v${PLAYWRIGHT_VERSION}-noble");
	});
});
