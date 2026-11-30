/**
 * chromium-remote integration — real CDP attach, env-gated.
 *
 * The contract + persistence suites always attach to a locally launched
 * headless Playwright Chromium (chromium.launch with
 * --remote-debugging-port) — no Docker, no display — because their fixtures
 * are test servers bound to loopback, unreachable from a browser living in
 * a container. Set CHROMIUM_REMOTE_ENDPOINT (e.g. "http://192.168.100.1:9222")
 * to run the live-attach smoke test against a running remote-browser
 * container instead of the local browser; it needs no Playwright binaries.
 *
 * Naming: the "chromium" prefix keeps this file out of the structural CI job
 * (test:ci excludes chromium*-prefixed test files); it runs under the full
 * `npm test` behind the browser-absent skip gate, like chromium.test.ts.
 *
 * The headless test browser reports a HeadlessChrome UA, which passes
 * through unoverridden (attach backends set no user-agent) — this exercises
 * the no-override path, not headed realism.
 */

import { existsSync } from "node:fs";
import { chromium } from "playwright";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runContractTests } from "./helpers/plugin-contract.js";
import { runPersistenceSuite } from "./helpers/persistence-suite.js";
import { startCookiePersistenceServer } from "./helpers/test-server.js";
import { ChromiumRemotePlugin } from "../backends/chromium-remote/index.js";

const EXTERNAL_ENDPOINT = process.env.CHROMIUM_REMOTE_ENDPOINT;
const LOCAL_ENDPOINT = "http://127.0.0.1:9333";

const localBrowserAvailable = (() => {
	try {
		return existsSync(chromium.executablePath());
	} catch {
		return false;
	}
})();

// Locally launched browser backing the local mode (undefined in external
// endpoint mode — the container owns its browser).
let localBrowser: Browser | undefined;

beforeAll(async () => {
	if (localBrowserAvailable) {
		localBrowser = await chromium.launch({
			headless: true,
			args: ["--remote-debugging-port=9333"],
		});
	}
});

afterAll(async () => {
	await localBrowser?.close();
});

function createPlugin(endpoint: string): ChromiumRemotePlugin {
	const plugin = new ChromiumRemotePlugin();
	plugin.init({ endpoint });
	return plugin;
}

const TIMEOUT = 60_000;

// ─── Contract + persistence suites (local mode only — loopback fixtures) ──

const describeLocal = localBrowserAvailable ? describe : describe.skip;

describeLocal(
	"ChromiumRemotePlugin contract tests (real CDP)",
	() => {
		runContractTests(
			"chromium-remote",
			() => createPlugin(LOCAL_ENDPOINT),
			{
				realBrowser: true,
				navigateTimeout: 30_000,
				navigationSettle: true,
			},
		);
	},
	TIMEOUT,
);

// Persistence suite — cookie/localStorage survival across per-navigate
// context churn, the storageState path this backend relies on.
let serverUrl: string;
let stopServer: () => Promise<void>;

beforeAll(async () => {
	const s = await startCookiePersistenceServer();
	serverUrl = s.url;
	stopServer = s.stop;
});
afterAll(async () => {
	await stopServer();
});

runPersistenceSuite(describeLocal, {
	name: "chromium-remote",
	getServerUrl: () => serverUrl,
	createPlugin: async () => createPlugin(LOCAL_ENDPOINT),
});

// ─── Live-attach smoke test (local browser, or container via env) ────────

const smokeEndpoint = EXTERNAL_ENDPOINT ?? LOCAL_ENDPOINT;
const describeSmoke = localBrowserAvailable || EXTERNAL_ENDPOINT
	? describe
	: describe.skip;

describeSmoke(
	"ChromiumRemotePlugin live attach",
	() => {
		it(
			"navigates over CDP and reports the attached browser version",
			async () => {
				const plugin = createPlugin(smokeEndpoint);
				const stderr = vi
					.spyOn(process.stderr, "write")
					.mockReturnValue(true);
				vi.stubEnv("BROWSER_DEBUG", "1");
				try {
					const result = await plugin.navigate("https://example.com/", "t1");
					expect(result.success).toBe(true);
					expect(result.title).toContain("Example");
					const logged = stderr.mock.calls.map((c) => String(c[0])).join("");
					expect(logged).toMatch(
						/\[chromium-remote\] attached to .+ at /,
					);
				} finally {
					stderr.mockRestore();
					vi.unstubAllEnvs();
					await plugin.cleanupAll();
				}
			},
			TIMEOUT,
		);
	},
	TIMEOUT,
);
