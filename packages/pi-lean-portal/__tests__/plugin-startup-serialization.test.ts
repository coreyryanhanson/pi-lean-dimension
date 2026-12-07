/**
 * Pins sequential node-plugin registration: concurrent dynamic imports of
 * backends that share a module race in the TS loader ("Class extends value
 * undefined"). Fixture entry modules record their evaluation windows in a
 * shared trace; the test asserts the windows never interleave.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { mockPi } from "./helpers/mock-pi.js";
import { pluginRegistry } from "../core/plugin-registry.js";

/** Absolute path of __tests__/helpers — the generated fixtures import from there. */
const helpersDir = join(dirname(fileURLToPath(import.meta.url)), "helpers");

/**
 * Entry-module source for a fixture backend: records its evaluation window
 * in the shared trace, then exports a plugin class derived from MockPlugin
 * (mirrors the real backends' `class X extends ImportedBase` shape).
 */
function fixtureSource(name: string): string {
	const mockPluginPath = JSON.stringify(join(helpersDir, "mock-plugin.js"));
	return `
import { MockPlugin } from ${mockPluginPath};
(globalThis.__serialTrace ??= []).push("start:${name}");
await new Promise((resolve) => setTimeout(resolve, 25));
globalThis.__serialTrace.push("end:${name}");
export default class extends MockPlugin {
	constructor() {
		super("${name}");
	}
}
`;
}

describe("plugin startup serialization", () => {
	let settingsDir: string;
	let cwdDir: string;
	let savedCwd: string;
	let fixtureConfigs: Array<{ name: string; dir: string }>;

	beforeAll(() => {
		// Run from a temp cwd so a project `.pi/settings.json` in the repo (the
		// documented override mechanism) cannot leak into the fixture config.
		savedCwd = process.cwd();
		cwdDir = mkdtempSync(join(tmpdir(), "pi-portal-serial-cwd-"));
		process.chdir(cwdDir);
		settingsDir = mkdtempSync(join(tmpdir(), "pi-portal-serial-settings-"));
		// SettingsManager resolves the global settings dir from this env var at
		// read time, so the factory loads the fixture config from the temp tree.
		process.env.PI_CODING_AGENT_DIR = settingsDir;

		fixtureConfigs = ["alpha", "beta"].map((name) => {
			const dir = mkdtempSync(join(tmpdir(), `pi-portal-serial-${name}-`));
			writeFileSync(join(dir, "index.ts"), fixtureSource(name));
			return { name, dir };
		});

		writeFileSync(
			join(settingsDir, "settings.json"),
			JSON.stringify({
				browser: {
					plugins: fixtureConfigs.map(({ name, dir }) => ({
						name,
						dir,
						enabled: true,
						config: {},
					})),
				},
			}),
		);
	});

	afterAll(() => {
		process.chdir(savedCwd);
		rmSync(cwdDir, { recursive: true, force: true });
		for (const { dir } of fixtureConfigs) {
			rmSync(dir, { recursive: true, force: true });
		}
		rmSync(settingsDir, { recursive: true, force: true });
		delete process.env.PI_CODING_AGENT_DIR;
	});

	it("registers node plugins sequentially — no overlapping module evaluation", async () => {
		const mod = await import("../index.js");
		mod.default(mockPi().pi);
		// The getter reads the factory's latest completion signal (the initial
		// Promise.resolve() until the factory assigns the real one).
		await mod.registrationDone();

		expect((globalThis as any).__serialTrace).toEqual([
			"start:alpha",
			"end:alpha",
			"start:beta",
			"end:beta",
		]);
		expect(pluginRegistry.available()).toEqual(["alpha", "beta"]);
	});
});
