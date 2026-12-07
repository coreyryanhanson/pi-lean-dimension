/**
 * End-to-end wiring test for plugin-config.ts against the real
 * `SettingsManager` (no mocks): the global settings dir must resolve from
 * `PI_CODING_AGENT_DIR`, project `browser.*` keys must merge per key over
 * global (not replace the whole section), a project file must contribute
 * nothing unless the project is trusted, and a corrupt settings file must
 * degrade gracefully instead of throwing.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
	invalidateConfigCache,
	loadFullConfig,
} from "../core/plugin-config.js";

describe("loadFullConfig against real SettingsManager", () => {
	const cleanup: string[] = [];
	const savedCwd = process.cwd();

	beforeAll(() => {
		// Run from a temp cwd so a project `.pi/settings.json` in the repo (the
		// documented override mechanism) cannot leak into the global-only reads.
		const cwdDir = mkdtempSync(join(tmpdir(), "pi-portal-config-cwd-"));
		cleanup.push(cwdDir);
		process.chdir(cwdDir);
	});

	afterAll(() => {
		process.chdir(savedCwd);
		while (cleanup.length) {
			rmSync(cleanup.pop()!, { recursive: true, force: true });
		}
	});

	afterEach(() => {
		delete process.env.PI_CODING_AGENT_DIR;
		invalidateConfigCache();
	});

	function setupAgent(settings: object | string): string {
		const agent = mkdtempSync(join(tmpdir(), "pi-portal-agent-"));
		cleanup.push(agent);
		writeFileSync(
			join(agent, "settings.json"),
			typeof settings === "string" ? settings : JSON.stringify(settings),
		);
		process.env.PI_CODING_AGENT_DIR = agent;
		return agent;
	}

	it("reads the global settings via PI_CODING_AGENT_DIR", () => {
		setupAgent({ browser: { defaultProfile: "none" } });
		expect(loadFullConfig().browser.defaultProfile).toBe("none");
	});

	it("returns defaults on a corrupt settings file instead of throwing", () => {
		setupAgent("{not json");
		const browser = loadFullConfig().browser;
		expect(browser.defaultProfile).toBe("session");
		expect(browser.maxStorageStateSize).toBe(10 * 1024 * 1024);
	});

	describe("project trust + per-key merge", () => {
		function setupProject(): { agent: string; project: string } {
			const agent = setupAgent({
				browser: { defaultProfile: "none", maxStorageStateSize: 1000 },
			});
			const project = mkdtempSync(join(tmpdir(), "pi-portal-project-"));
			cleanup.push(project);
			mkdirSync(join(project, ".pi"));
			writeFileSync(
				join(project, ".pi", "settings.json"),
				JSON.stringify({ browser: { maxStorageStateSize: 2000 } }),
			);
			process.chdir(project);
			return { agent, project };
		}

		it("merges per key in a trusted repo — project wins per key, global keys survive", () => {
			const { project } = setupProject();
			new ProjectTrustStore(process.env.PI_CODING_AGENT_DIR!).set(
				project,
				true,
			);
			const browser = loadFullConfig().browser;
			expect(browser.maxStorageStateSize).toBe(2000);
			expect(browser.defaultProfile).toBe("none");
		});

		it("ignores project settings in a repo the user declined to trust", () => {
			const { project } = setupProject();
			new ProjectTrustStore(process.env.PI_CODING_AGENT_DIR!).set(
				project,
				false,
			);
			const browser = loadFullConfig().browser;
			expect(browser.maxStorageStateSize).toBe(1000);
			expect(browser.defaultProfile).toBe("none");
		});
	});
});
