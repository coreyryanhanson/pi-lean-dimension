/**
 * firefox-remote integration — real connect-protocol attach, env-gated.
 *
 * The contract + persistence suites always attach to a locally launched
 * headless `firefox.launchServer` (spike-verified pairing, the same
 * `_sharedBrowser` flag the sidecar passes) — no Docker, no display —
 * because their fixtures are test servers bound to loopback, unreachable
 * from a browser living in a container. Set FIREFOX_REMOTE_ENDPOINT
 * (e.g. "ws://192.168.100.1:9223/firefox") to run the live-attach smoke
 * test against a running remote-browser container instead of the local
 * server; it needs no Playwright binaries.
 *
 * Naming: the "firefox" prefix keeps this file out of the structural CI job
 * (test:ci excludes firefox*-prefixed test files); it runs under the full
 * `npm test` behind the browser-absent skip gate, like firefox.test.ts.
 *
 * Headless reports a normal Firefox UA (no Headless token in Firefox), so
 * the no-override path (overrideUserAgent=false) is exercised realistically,
 * unlike the chromium-remote suite whose HeadlessChrome UA is synthetic.
 *
 * Teardown is not mechanical: the plugin's `browser.close()` is by design
 * inert over connect (`ignoreStopAndKill` in the server dispatcher — the
 * no-op that keeps the container alive), so nothing in the suite ends the
 * Firefox child on its own. A live BrowserServer holds a listening ws
 * socket plus the spawned Firefox process, so vitest would hang forever
 * draining an event loop that never empties. `afterAll` therefore closes
 * the server: `server.close()` is graceful (browserProcess.close(), the
 * same onclose → emit path the sidecar's death handler rides); `kill()`
 * is the forced equivalent. A dead browser makes the call inert, so a
 * mid-suite crash is safe.
 */

import { existsSync } from "node:fs";
import { firefox } from "playwright";
import type { BrowserServer } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runContractTests } from "./helpers/plugin-contract.js";
import { runPersistenceSuite } from "./helpers/persistence-suite.js";
import { startCookiePersistenceServer } from "./helpers/test-server.js";
import { FirefoxRemotePlugin } from "../backends/firefox-remote/index.js";

const EXTERNAL_ENDPOINT = process.env.FIREFOX_REMOTE_ENDPOINT;
const WS_PATH = "/firefox";

// _sharedBrowser is not public API surface on the pinned playwright
// (underscore option, spike item 3) — hence the cast. This is the same
// flag the sidecar passes; the ownership test below pins its behavior
// against playwright drift.
const LAUNCH_OPTS = {
	headless: true,
	wsPath: WS_PATH,
	_sharedBrowser: true,
} as Parameters<typeof firefox.launchServer>[0];

const localBrowserAvailable = (() => {
	try {
		return existsSync(firefox.executablePath());
	} catch {
		return false;
	}
})();

// Locally launched server backing the local mode (undefined in external
// endpoint mode — the container owns its browser).
let localServer: BrowserServer | undefined;

beforeAll(async () => {
	if (localBrowserAvailable) {
		localServer = await firefox.launchServer(LAUNCH_OPTS);
	}
});

afterAll(async () => {
	// The one close that ends the Firefox child — see the header note on
	// why the plugin's own close cannot do this. Inert if already dead.
	await localServer?.close();
});

// The ws URL exists only after beforeAll launches the server, so the
// endpoint must be read from the server rather than pinned as a constant
// (the chromium suite pins its CDP URL because --remote-debugging-port
// makes it deterministic; connect endpoints are minted at launch).
function createPlugin(endpoint: string): FirefoxRemotePlugin {
	const plugin = new FirefoxRemotePlugin();
	plugin.init({ endpoint });
	return plugin;
}

const localEndpoint = () => {
	if (!localServer) throw new Error("local launchServer not started");
	return localServer.wsEndpoint();
};

const TIMEOUT = 60_000;

// ─── Contract + persistence suites (local mode only — loopback fixtures) ──

const describeLocal = localBrowserAvailable ? describe : describe.skip;

describeLocal(
	"FirefoxRemotePlugin contract tests (real connect)",
	() => {
		runContractTests(
			"firefox-remote",
			() => createPlugin(localEndpoint()),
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
	name: "firefox-remote",
	getServerUrl: () => serverUrl,
	createPlugin: async () => createPlugin(localEndpoint()),
});

// ─── Shared-browser ownership semantics (the recipe depends on this) ─────

describeLocal(
	"FirefoxRemotePlugin shared-browser ownership",
	() => {
		it(
			"agent contexts survive a dropped connection with storage state intact",
			async () => {
				// First connection plays the agent: two contexts, each with its
				// own cookie (the storageState-shaped state the plugin persists).
				const conn1 = await firefox.connect(localEndpoint());
				const mark = async (value: string) => {
					const ctx = await conn1.newContext();
					// The page is the "window" half of the survival guarantee — a
					// context that survives disconnect with zero pages would be a
					// weaker claim than the recipe depends on.
					await ctx.newPage();
					await ctx.addCookies([
						{
							name: "owner-probe",
							value,
							url: "http://owner-probe.invalid/",
						},
					]);
				};
				await mark("one");
				await mark("two");

				// Drop the agent connection — connection-only by design
				// (ignoreStopAndKill); shared mode keeps the contexts alive.
				await conn1.close();

				// Reconnect as the plugin would after a crash: the contexts must
				// still be there, cookies intact. If launchServer ever stops
				// honoring _sharedBrowser, its per-connection cleanup wipes the
				// contexts on disconnect and this assertion fails.
				const conn2 = await firefox.connect(localEndpoint());
				try {
					const surviving: string[] = [];
					for (const ctx of conn2.contexts()) {
						for (const cookie of await ctx.cookies()) {
							if (cookie.name === "owner-probe") {
								surviving.push(cookie.value);
							}
						}
					}
					expect(surviving.sort()).toEqual(["one", "two"]);
				} finally {
					await conn2.close();
				}
			},
			TIMEOUT,
		);
	},
	TIMEOUT,
);

// ─── Live-attach smoke test (local server, or container via env) ─────────

const describeSmoke =
	localBrowserAvailable || EXTERNAL_ENDPOINT ? describe : describe.skip;

describeSmoke(
	"FirefoxRemotePlugin live attach",
	() => {
		it(
			"navigates over connect and reports the attached browser version",
			async () => {
				// Resolved inside the test: localServer only exists after beforeAll.
				const endpoint = EXTERNAL_ENDPOINT ?? localEndpoint();
				const plugin = createPlugin(endpoint);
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
						/\[firefox-remote\] attached to .+ at /,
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
