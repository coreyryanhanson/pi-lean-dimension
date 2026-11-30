/**
 * Shared remote-attach integration suite — contract, persistence, and
 * live-attach smoke tests for the remote-attach backends, plus an optional
 * hook for engine-specific suites registered between persistence and smoke.
 *
 * The caller owns everything engine-specific: the local browser/server
 * launch and teardown in beforeAll/afterAll, the endpoint strings, and the
 * skip gates (the calling files keep their chromium/firefox prefixes so the
 * structural CI job excludes them).
 */

import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { PlaywrightPluginBase } from "../../backends/playwright-base/playwright-plugin.js";
import { runContractTests } from "./plugin-contract.js";
import { runPersistenceSuite, type DescribeFn } from "./persistence-suite.js";
import { startCookiePersistenceServer } from "./test-server.js";

/** Options for {@link runRemoteAttachSuites}. */
export interface RemoteAttachSuiteOptions {
	/** Backend name ("chromium-remote") — used in titles and the attach-log regex. */
	name: string;

	/** Attach protocol shown in test titles ("CDP" or "connect"). */
	attachMode: string;

	/** `describe` or `describe.skip`, per the caller's local-browser probe. */
	describeLocal: DescribeFn;

	/** `describe` or `describe.skip` for the smoke test (local browser or external endpoint). */
	describeSmoke: DescribeFn;

	/** Plugin factory; the endpoint is the only config a remote backend needs. */
	createPlugin: (endpoint: string) => PlaywrightPluginBase;

	/** Endpoint for the contract + persistence suites (loopback fixtures). */
	getContractEndpoint: () => string;

	/** Endpoint for the live-attach smoke test (external container when configured). */
	getSmokeEndpoint: () => string;

	/** Engine-specific suites registered between persistence and smoke. */
	extraSuites?: () => void;
}

const TIMEOUT = 60_000;

/**
 * Register the shared contract + persistence + smoke suites for one
 * remote-attach backend. Hooks and `it` blocks land in the caller's file
 * suite, so the caller's own beforeAll/afterAll (browser launch/teardown)
 * run around them.
 */
export function runRemoteAttachSuites(options: RemoteAttachSuiteOptions): void {
	const {
		name,
		attachMode,
		describeLocal,
		describeSmoke,
		createPlugin,
	} = options;

	describeLocal(
		`${name} contract tests (real ${attachMode})`,
		() => {
			runContractTests(
				name,
				() => createPlugin(options.getContractEndpoint()),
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
	// context churn, the storageState path these backends rely on.
	let serverUrl: string;
	let stopServer: () => Promise<void>;

	beforeAll(async () => {
		const server = await startCookiePersistenceServer();
		serverUrl = server.url;
		stopServer = server.stop;
	});
	afterAll(async () => {
		// Inert when the beforeAll never ran (e.g. an earlier hook failed).
		await stopServer?.();
	});

	runPersistenceSuite(describeLocal, {
		name,
		getServerUrl: () => serverUrl,
		createPlugin: async () => createPlugin(options.getContractEndpoint()),
	});

	options.extraSuites?.();

	describeSmoke(
		`${name} live attach`,
		() => {
			it(
				`navigates over ${attachMode} and reports the attached browser version`,
				async () => {
					const plugin = createPlugin(options.getSmokeEndpoint());
					const stderr = vi
						.spyOn(process.stderr, "write")
						.mockReturnValue(true);
					vi.stubEnv("BROWSER_DEBUG", "1");
					try {
						const result = await plugin.navigate("https://example.com/", "t1");
						expect(result.success).toBe(true);
						expect(result.title).toContain("Example");
						const logged = stderr.mock.calls
							.map((c) => String(c[0]))
							.join("");
						expect(logged).toMatch(
							new RegExp(`\\[${name}\\] attached to .+ at `),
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
}
