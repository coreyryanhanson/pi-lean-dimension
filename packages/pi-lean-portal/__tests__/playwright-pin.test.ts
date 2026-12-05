import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function readPlaywrightVersion(path: string): string | undefined {
	const text = readFileSync(path, "utf8");
	return /"playwright":\s*"([^"]+)"/.exec(text)?.[1];
}

// The connect-protocol version gate (playwright-core userAgentVersionMatches-
// ErrorMessage) compares major.minor only, so patch drift between the plugin
// and the image is harmless by protocol; major.minor lockstep is the contract
// the pin must enforce. The image ARG itself stays exact — an image build must
// be reproducible.
function majorMinor(version: string | undefined): string | undefined {
	return /(\d+\.\d+)\.\d+/.exec(version ?? "")?.[1];
}

describe("playwright pin", () => {
	it("the playwright dependency is a tilde range — patch-level drift with the image is allowed, minor drift is not", () => {
		const version = readPlaywrightVersion(join(pkgRoot, "package.json"));
		expect(version).toBeDefined();
		expect(version).toMatch(/^~\d+\.\d+\.\d+$/);
	});

	// The firefox pin is doubly load-bearing: connect() hard-fails on
	// major.minor drift where CDP forgave it.
	it("the Dockerfile ARG equals the dependency's major.minor and stays patch-exact", () => {
		const pkgVersion = readPlaywrightVersion(join(pkgRoot, "package.json"));
		const text = readFileSync(
			join(pkgRoot, "..", "..", "docker", "remote-browser", "Dockerfile"),
			"utf8",
		);
		// The version is carried as ARG (feeding FROM), so it is always present.
		// The ARG is patch-exact for reproducible builds; the dependency range
		// must still resolve into the same major.minor the gate enforces.
		const argVersion = /^ARG PLAYWRIGHT_VERSION=(\d+\.\d+\.\d+)$/m.exec(
			text,
		)?.[1];
		expect(
			argVersion,
			"Dockerfile must pin PLAYWRIGHT_VERSION as ARG",
		).toBeDefined();
		expect(
			majorMinor(pkgVersion),
			"package.json range must resolve into the image's major.minor",
		).toBe(majorMinor(argVersion));
	});

	it("the base-image FROM tag resolves to the same pinned version", () => {
		const text = readFileSync(
			join(pkgRoot, "..", "..", "docker", "remote-browser", "Dockerfile"),
			"utf8",
		);
		// The version must be interpolated into FROM, so the image tag and the
		// grepped PLAYWRIGHT_VERSION string are the same number by construction —
		// a literal tag beside a stale ARG would drift.
		const fromTag = /^FROM mcr\.microsoft\.com\/playwright:(\S+)$/m.exec(
			text,
		)?.[1];
		expect(
			fromTag,
			"Dockerfile must FROM the mcr playwright image",
		).toBeDefined();
		expect(fromTag).toBe("v${PLAYWRIGHT_VERSION}-noble");
	});
});
