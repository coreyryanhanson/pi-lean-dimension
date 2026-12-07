/**
 * End-to-end wiring test for search-config.ts against the real
 * `SettingsManager` (no mocks): the global settings dir must resolve from
 * `PI_CODING_AGENT_DIR`, custom keys like `searxng` must survive
 * `getSettings()` verbatim (they are not part of pi's typed schema), and a
 * corrupt settings file must degrade gracefully instead of throwing.
 *
 * Reads only the global settings file unless a project `.pi/settings.json`
 * and a recorded trust verdict are set up explicitly (see the trust tests;
 * the test runs from a temp cwd, so the repo's own config cannot interfere).
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { readSearxngUrl } from "../search-config.js";

describe("readSearxngUrl against real SettingsManager", () => {
	let agentDir: string | undefined;
	let cwdDir: string;
	const savedCwd = process.cwd();

	beforeAll(() => {
		// Run from a temp cwd so a project `.pi/settings.json` in the repo (the
		// documented override mechanism) cannot leak into the global-only reads.
		cwdDir = mkdtempSync(join(tmpdir(), "pi-search-cwd-"));
		process.chdir(cwdDir);
	});

	afterAll(() => {
		process.chdir(savedCwd);
		rmSync(cwdDir, { recursive: true, force: true });
	});

	afterEach(() => {
		delete process.env.PI_CODING_AGENT_DIR;
		if (agentDir) {
			rmSync(agentDir, { recursive: true, force: true });
			agentDir = undefined;
		}
	});

	it("reads the global settings via PI_CODING_AGENT_DIR, unknown keys intact", () => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-search-settings-"));
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				searxng: { url: "http://localhost:8888" },
				unknownCustomKey: { nested: true },
			}),
		);
		process.env.PI_CODING_AGENT_DIR = agentDir;
		expect(readSearxngUrl()).toBe("http://localhost:8888");
	});

	it("returns undefined on a corrupt settings file instead of throwing", () => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-search-settings-"));
		writeFileSync(join(agentDir, "settings.json"), "{not json");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		expect(readSearxngUrl()).toBeUndefined();
	});

	describe("project trust", () => {
		const cleanup: string[] = [];

		afterEach(() => {
			process.chdir(savedCwd);
			while (cleanup.length) {
				rmSync(cleanup.pop()!, { recursive: true, force: true });
			}
		});

		function setupProject() {
			const agent = mkdtempSync(join(tmpdir(), "pi-search-agent-"));
			const project = mkdtempSync(join(tmpdir(), "pi-search-project-"));
			cleanup.push(agent, project);
			mkdirSync(join(project, ".pi"));
			writeFileSync(
				join(agent, "settings.json"),
				JSON.stringify({ searxng: { url: "http://global:1" } }),
			);
			writeFileSync(
				join(project, ".pi", "settings.json"),
				JSON.stringify({ searxng: { url: "http://project:1" } }),
			);
			process.env.PI_CODING_AGENT_DIR = agent;
			process.chdir(project);
			return { agent, project };
		}

		it("ignores project settings in a repo the user declined to trust", () => {
			const { agent, project } = setupProject();
			new ProjectTrustStore(agent).set(project, false);
			expect(readSearxngUrl()).toBe("http://global:1");
		});

		it("applies project settings in a trusted repo", () => {
			const { agent, project } = setupProject();
			new ProjectTrustStore(agent).set(project, true);
			expect(readSearxngUrl()).toBe("http://project:1");
		});
	});
});
