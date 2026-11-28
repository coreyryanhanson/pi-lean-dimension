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

	it("when the remote-browser recipe installs playwright, it installs the same exact version", () => {
		const pkgVersion = readPlaywrightVersion(join(pkgRoot, "package.json"));
		const recipeDir = join(pkgRoot, "..", "..", "docker", "remote-browser");
		const recipeFiles = ["Dockerfile.chromium", "Dockerfile.firefox", "start.sh", "compose.yaml"];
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
		// The recipe is a reference environment, not a build requirement: it may
		// not install playwright at all yet, but once it does the versions must agree.
		if (recipeVersion) expect(recipeVersion).toBe(pkgVersion);
	});
});
