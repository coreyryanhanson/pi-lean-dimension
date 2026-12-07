/**
 * `hostDir()` is the single resolver for all host-owned paths under the pi
 * agent dir: it must track `PI_CODING_AGENT_DIR` at call time (pi applies
 * `--agent-dir` after modules load, so caching at import time would break it).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { hostDir } from "../core/host-paths.js";

describe("hostDir", () => {
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	let agentDir: string | undefined;

	afterEach(() => {
		if (agentDir) {
			rmSync(agentDir, { recursive: true, force: true });
			agentDir = undefined;
		}
		if (savedAgentDir) {
			process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		} else {
			delete process.env.PI_CODING_AGENT_DIR;
		}
	});

	it("resolves <agent dir>/pi-lean-host/<sub> from PI_CODING_AGENT_DIR", () => {
		agentDir = mkdtempSync(join(tmpdir(), "pi-host-paths-"));
		process.env.PI_CODING_AGENT_DIR = agentDir;
		expect(hostDir("secrets")).toBe(join(agentDir, "pi-lean-host", "secrets"));
		expect(hostDir("api-guides")).toBe(
			join(agentDir, "pi-lean-host", "api-guides"),
		);
	});
});
