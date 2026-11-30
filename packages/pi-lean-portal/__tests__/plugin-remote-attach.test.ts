/**
 * Remote-attach structural unit tests at the engine connect call, run for
 * both attach backends over the shared `RemoteAttachPluginBase`. playwright
 * is mocked; no browser, no container.
 *
 * File naming matters: the structural CI job excludes test files whose names
 * start with "chromium" or "firefox" (those prefixes mark the real-browser
 * suites), so this file must carry neither.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Browser } from "playwright";

vi.mock("playwright", () => ({
	chromium: { connectOverCDP: vi.fn() },
	firefox: { connect: vi.fn() },
}));

import { chromium, firefox } from "playwright";
import { PlaywrightPluginBase } from "../backends/playwright-base/playwright-plugin.js";
import {
	DEFAULT_CAPABILITIES,
	type PluginCapabilities,
} from "../core/plugin-api.js";
import {
	CONNECT_TIMEOUT_MS,
	type RemoteAttachPluginBase,
	REMOTE_RECIPE_URL,
} from "../backends/playwright-base/remote-attach.js";
import { ChromiumRemotePlugin } from "../backends/chromium-remote/index.js";
import { FirefoxRemotePlugin } from "../backends/firefox-remote/index.js";

interface EngineRow {
	id: string;
	Plugin: new () => RemoteAttachPluginBase;
	connect: Mock;
	endpoint: string;
	connectCauses: string[];
	makeConnectError: (cause: string) => Error;
	assertCapabilities: (capabilities: PluginCapabilities) => void;
	version: string;
}

const rows: EngineRow[] = [
	{
		id: "chromium-remote",
		Plugin: ChromiumRemotePlugin,
		connect: vi.mocked(chromium.connectOverCDP) as Mock,
		endpoint: "http://127.0.0.1:9222",
		connectCauses: [
			"ECONNREFUSED",
			"ETIMEDOUT",
			"ECONNRESET",
			"DevTools remote debugging",
			"Timeout 15000ms exceeded.",
		],
		makeConnectError: (cause) => new Error(`fetch failed: ${cause}`),
		assertCapabilities: (capabilities) => {
			expect(capabilities.engine).toBe("chromium");
			expect(capabilities.attach).toBe(true);
			expect(capabilities.supportsFullPageScreenshot).toBe(
				DEFAULT_CAPABILITIES.supportsFullPageScreenshot,
			);
			expect(capabilities.supportsJavaScriptEvaluate).toBe(
				DEFAULT_CAPABILITIES.supportsJavaScriptEvaluate,
			);
		},
		version: "156.0.8078.114",
	},
	{
		id: "firefox-remote",
		Plugin: FirefoxRemotePlugin,
		connect: vi.mocked(firefox.connect) as Mock,
		endpoint: "ws://127.0.0.1:9223/firefox",
		connectCauses: [
			"ECONNREFUSED",
			"ETIMEDOUT",
			"ECONNRESET",
			"Timeout 15000ms exceeded.",
		],
		makeConnectError: (cause) => new Error(`connect ${cause}`),
		assertCapabilities: (capabilities) => {
			expect(capabilities.engine).toBe("firefox");
			expect(capabilities.attach).toBe(true);
			expect(capabilities.supportsFullPageScreenshot).toBe(
				DEFAULT_CAPABILITIES.supportsFullPageScreenshot,
			);
			expect(capabilities.supportsJavaScriptEvaluate).toBe(
				DEFAULT_CAPABILITIES.supportsJavaScriptEvaluate,
			);
		},
		version: "159.0",
	},
];

function makePlugin(row: EngineRow, config: Record<string, unknown>) {
	const plugin = new row.Plugin();
	plugin.init(config);
	return plugin;
}

function launchBrowser(plugin: RemoteAttachPluginBase): Promise<Browser> {
	return (plugin as unknown as { launchBrowser(): Promise<Browser> }).launchBrowser();
}

beforeEach(() => {
	for (const row of rows) {
		row.connect.mockReset();
	}
});

describe.each(rows)("$id statics", (row) => {
	it("uses the base's pass-through UA default and opts out of local-network-access", () => {
		const plugin = new row.Plugin();
		const p = plugin as unknown as Record<string, unknown>;
		expect(p["effectiveUserAgent"]).toBeUndefined();
		expect(p["localNetworkAccess"]).toBe(false);
	});

	it("reports engine capabilities", () => {
		const { capabilities } = new row.Plugin();
		row.assertCapabilities(capabilities);
	});

	it("installHint points at the container recipe URL", () => {
		const plugin = new row.Plugin();
		const hint = (
			plugin as unknown as { installHint: string }
		).installHint;
		expect(hint).toContain(REMOTE_RECIPE_URL);
	});
});

describe.each(rows)("$id endpoint handling", (row) => {
	it("stores the endpoint from init and passes it to the engine connect call", async () => {
		row.connect.mockResolvedValue({
			version: () => row.version,
		} as unknown as Browser);
		const plugin = makePlugin(row, { endpoint: row.endpoint });
		await launchBrowser(plugin);
		expect(row.connect).toHaveBeenCalledWith(row.endpoint, {
			timeout: CONNECT_TIMEOUT_MS,
		});
	});

	it("throws the readable no-endpoint error when config.endpoint is absent", async () => {
		const plugin = makePlugin(row, {});
		await expect(launchBrowser(plugin)).rejects.toThrow(
			`${row.id}: no endpoint configured — set browser.plugins[].config.endpoint`,
		);
		expect(row.connect).not.toHaveBeenCalled();
	});

	it("non-string endpoint values are treated as absent", async () => {
		const plugin = makePlugin(row, { endpoint: 9222 });
		await expect(launchBrowser(plugin)).rejects.toThrow("no endpoint configured");
	});
});

describe.each(rows)("$id connect-error classification", (row) => {
	it.each(row.connectCauses)(
		"maps %s onto the one start-the-container message family",
		async (cause) => {
			row.connect.mockRejectedValue(row.makeConnectError(cause));
			const plugin = makePlugin(row, { endpoint: row.endpoint });
			await expect(launchBrowser(plugin)).rejects.toThrow(
				`${row.id}: cannot reach the browser container at ${row.endpoint} — start the browser container; see ${REMOTE_RECIPE_URL} (or wait a few seconds for it to finish starting)`,
			);
		},
	);

	it("passes unrelated errors through untouched", async () => {
		row.connect.mockRejectedValue(new Error("TLS handshake failed"));
		const plugin = makePlugin(row, { endpoint: row.endpoint });
		await expect(launchBrowser(plugin)).rejects.toThrow("TLS handshake failed");
	});
});

describe("firefox-remote version-mismatch refusal", () => {
	// Playwright's server sends an ASCII box naming both versions and the
	// sync remedy; absorbing it into the reachability family would hand
	// the user start-the-container advice for a container that is up.
	const row = rows[1]!;

	it("does not absorb the connect version-mismatch refusal — it propagates raw", async () => {
		row.connect.mockRejectedValue(
			new Error("Playwright version mismatch\n+---------------------------+\n…keep your local Playwright version in sync with the remote service version…\n+---------------------------+"),
		);
		const plugin = makePlugin(row, { endpoint: row.endpoint });
		const err = (await launchBrowser(plugin).catch((e: unknown) => e)) as Error;
		expect(err.message).toMatch(/Playwright version mismatch/);
		expect(err.message).not.toMatch(/cannot reach the browser container/);
	});
});

describe.each(rows)("$id attach log", (row) => {
	it("records the attached browser version and endpoint", async () => {
		row.connect.mockResolvedValue({
			version: () => row.version,
		} as unknown as Browser);
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockReturnValue(true);
		vi.stubEnv("BROWSER_DEBUG", "1");
		try {
			const plugin = makePlugin(row, { endpoint: row.endpoint });
			await launchBrowser(plugin);
			const logged = stderr.mock.calls
				.map((c) => String(c[0]))
				.join("");
			expect(logged).toContain(
				`[${row.id}] attached to ${row.version} at ${row.endpoint}`,
			);
		} finally {
			stderr.mockRestore();
			vi.unstubAllEnvs();
		}
	});

	it("stays silent without BROWSER_DEBUG", async () => {
		// Stub to empty so the test is deterministic even when the ambient
		// environment runs with BROWSER_DEBUG=1.
		vi.stubEnv("BROWSER_DEBUG", "");
		row.connect.mockResolvedValue({
			version: () => row.version,
		} as unknown as Browser);
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockReturnValue(true);
		try {
			const plugin = makePlugin(row, { endpoint: row.endpoint });
			await launchBrowser(plugin);
			const logged = stderr.mock.calls
				.map((c) => String(c[0]))
				.join("");
			expect(logged).not.toContain(`[${row.id}]`);
		} finally {
			stderr.mockRestore();
		}
	});
});

// ─── userAgent contextOptions seam (base class, engine-agnostic) ────────

function makeProbePlugin(overrideUA: boolean): PlaywrightPluginBase {
	class ProbePlugin extends PlaywrightPluginBase {
		readonly name = "probe";
		readonly capabilities = DEFAULT_CAPABILITIES;
		protected get userAgent(): string | undefined {
			return overrideUA ? "probe-agent" : undefined;
		}
		protected get installHint(): string {
			return "probe";
		}
		protected async launchBrowser(): Promise<Browser> {
			return {
				on: vi.fn(),
				newContext: vi.fn(async (opts: Record<string, unknown>) => {
					(probePlugin as unknown as { captured: unknown }).captured = opts;
					return { grantPermissions: vi.fn() } as unknown as Awaited<
						ReturnType<Browser["newContext"]>
					>;
				}),
			} as unknown as Browser;
		}
	}
	const probePlugin = new ProbePlugin();
	return probePlugin;
}

describe("userAgent contextOptions conditional", () => {
	it("a subclass override sets userAgent in contextOptions", async () => {
		const plugin = makeProbePlugin(true);
		const p = plugin as unknown as {
			_newBrowserContext(): Promise<unknown>;
			captured?: Record<string, unknown>;
		};
		await p._newBrowserContext();
		expect(p.captured?.["userAgent"]).toBe("probe-agent");
	});

	it("no override omits userAgent entirely", async () => {
		const plugin = makeProbePlugin(false);
		const p = plugin as unknown as {
			_newBrowserContext(): Promise<unknown>;
			captured?: Record<string, unknown>;
		};
		await p._newBrowserContext();
		expect("userAgent" in (p.captured ?? {})).toBe(false);
		expect(p.captured?.["viewport"]).toEqual({ width: 1280, height: 720 });
	});
});
