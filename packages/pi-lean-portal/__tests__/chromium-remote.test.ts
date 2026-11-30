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
 * `npm test` behind the browser-absent skip gate, like chromium.test.ts, and
 * the miniwob CI job runs it explicitly after installing browser binaries.
 *
 * The headless test browser reports a HeadlessChrome UA, which passes
 * through unoverridden (attach backends set no user-agent) — this exercises
 * the no-override path, not headed realism.
 */

import { existsSync } from "node:fs";
import { chromium } from "playwright";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe } from "vitest";
import { runRemoteAttachSuites } from "./helpers/remote-attach-suite.js";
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

runRemoteAttachSuites({
	name: "chromium-remote",
	attachMode: "CDP",
	describeLocal: localBrowserAvailable ? describe : describe.skip,
	describeSmoke: localBrowserAvailable || EXTERNAL_ENDPOINT
		? describe
		: describe.skip,
	createPlugin,
	getContractEndpoint: () => LOCAL_ENDPOINT,
	// --remote-debugging-port makes the local CDP URL deterministic, so it
	// is pinned as a constant; connect endpoints are minted at launch.
	getSmokeEndpoint: () => EXTERNAL_ENDPOINT ?? LOCAL_ENDPOINT,
});
