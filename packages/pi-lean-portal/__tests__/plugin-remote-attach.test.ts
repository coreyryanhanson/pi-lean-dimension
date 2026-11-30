/**
 * chromium-remote attach boundary — structural unit tests at the
 * `connectOverCDP` call. playwright is mocked; no browser, no container.
 *
 * File naming matters: the structural CI job excludes test files whose names
 * start with "chromium", so this file must not carry that prefix (the
 * real-CDP integration suite lives in chromium-remote.test.ts, which
 * intentionally does).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";

vi.mock("playwright", () => ({
	chromium: { connectOverCDP: vi.fn() },
}));

import { chromium } from "playwright";
import { PlaywrightPluginBase } from "../backends/playwright-base/playwright-plugin.js";
import { DEFAULT_CAPABILITIES } from "../core/plugin-api.js";
import {
	CONNECT_TIMEOUT_MS,
	REMOTE_ATTACH_CAPABILITIES,
} from "../backends/playwright-base/remote-attach.js";
import { ChromiumRemotePlugin } from "../backends/chromium-remote/index.js";

const connectOverCDP = vi.mocked(chromium.connectOverCDP);

function makePlugin(initConfig?: Record<string, unknown>) {
	const plugin = new ChromiumRemotePlugin();
	plugin.init(initConfig ?? {});
	return plugin;
}

beforeEach(() => {
	connectOverCDP.mockReset();
});

describe("chromium-remote statics", () => {
	it("opts out of UA override and local-network-access", () => {
		const plugin = new ChromiumRemotePlugin();
		const p = plugin as unknown as Record<string, unknown>;
		expect(p["overrideUserAgent"]).toBe(false);
		expect(p["localNetworkAccess"]).toBe(false);
	});

	it("advertises attach capabilities", () => {
		const { capabilities } = new ChromiumRemotePlugin();
		expect(capabilities).toBe(REMOTE_ATTACH_CAPABILITIES);
	});

	it("installHint points at the container recipe URL", () => {
		const plugin = new ChromiumRemotePlugin();
		const hint = (
			plugin as unknown as { installHint: string }
		).installHint;
		expect(hint).toContain(
			"https://github.com/coreyryanhanson/pi-lean-dimension/tree/main/docker/remote-browser",
		);
	});
});

describe("chromium-remote endpoint handling", () => {
	it("stores the endpoint from init and passes it to connectOverCDP", async () => {
		connectOverCDP.mockResolvedValue({ version: () => "156.0.8078.114" } as Browser);
		const plugin = makePlugin({ endpoint: "http://127.0.0.1:9222" });
		const p = plugin as unknown as {
			launchBrowser(): Promise<Browser>;
		};
		await p.launchBrowser();
		expect(connectOverCDP).toHaveBeenCalledWith("http://127.0.0.1:9222", {
			timeout: CONNECT_TIMEOUT_MS,
		});
	});

	it("throws the readable no-endpoint error when config.endpoint is absent", async () => {
		const plugin = makePlugin({});
		const p = plugin as unknown as {
			launchBrowser(): Promise<Browser>;
		};
		await expect(p.launchBrowser()).rejects.toThrow(
			"chromium-remote: no endpoint configured — set browser.plugins[].config.endpoint",
		);
		expect(connectOverCDP).not.toHaveBeenCalled();
	});

	it("non-string endpoint values are treated as absent", async () => {
		const plugin = makePlugin({ endpoint: 9222 });
		const p = plugin as unknown as {
			launchBrowser(): Promise<Browser>;
		};
		await expect(p.launchBrowser()).rejects.toThrow("no endpoint configured");
	});
});

describe("chromium-remote connect-error classification", () => {
	it.each([
		"ECONNREFUSED",
		"ETIMEDOUT",
		"ECONNRESET",
		"DevTools remote debugging",
		"Timeout 15000ms exceeded.",
	])(
		"maps %s onto the one start-the-container message family",
		async (cause) => {
			connectOverCDP.mockRejectedValue(new Error(`fetch failed: ${cause}`));
			const plugin = makePlugin({ endpoint: "http://127.0.0.1:9222" });
			const p = plugin as unknown as {
				launchBrowser(): Promise<Browser>;
			};
			await expect(p.launchBrowser()).rejects.toThrow(
				/chromium-remote: cannot reach the browser container at http:\/\/127\.0\.0\.1:9222 — start the browser container; see https:\/\/github\.com\/coreyryanhanson\/pi-lean-dimension\/tree\/main\/docker\/remote-browser \(or wait a few seconds for it to finish starting\)/,
			);
		},
	);

	it("passes unrelated errors through untouched", async () => {
		connectOverCDP.mockRejectedValue(new Error("TLS handshake failed"));
		const plugin = makePlugin({ endpoint: "http://127.0.0.1:9222" });
		const p = plugin as unknown as {
			launchBrowser(): Promise<Browser>;
		};
		await expect(p.launchBrowser()).rejects.toThrow("TLS handshake failed");
	});
});

describe("chromium-remote attach log", () => {
	it("records the attached browser version and endpoint", async () => {
		connectOverCDP.mockResolvedValue({ version: () => "156.0.8078.114" } as Browser);
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockReturnValue(true);
		vi.stubEnv("BROWSER_DEBUG", "1");
		try {
			const plugin = makePlugin({ endpoint: "http://192.168.100.1:9222" });
			const p = plugin as unknown as {
				launchBrowser(): Promise<Browser>;
			};
			await p.launchBrowser();
			const logged = stderr.mock.calls
				.map((c) => String(c[0]))
				.join("");
			expect(logged).toContain(
				"[chromium-remote] attached to 156.0.8078.114 at http://192.168.100.1:9222",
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
		connectOverCDP.mockResolvedValue({ version: () => "156.0.8078.114" } as Browser);
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockReturnValue(true);
		try {
			const plugin = makePlugin({ endpoint: "http://192.168.100.1:9222" });
			const p = plugin as unknown as {
				launchBrowser(): Promise<Browser>;
			};
			await p.launchBrowser();
			const logged = stderr.mock.calls
				.map((c) => String(c[0]))
				.join("");
			expect(logged).not.toContain("[chromium-remote]");
		} finally {
			stderr.mockRestore();
		}
	});
});

// ─── overrideUserAgent base-class conditional ────────────────────────

function makeProbePlugin(override: boolean): PlaywrightPluginBase {
	class ProbePlugin extends PlaywrightPluginBase {
		readonly name = "probe";
		readonly capabilities = DEFAULT_CAPABILITIES;
		protected readonly overrideUserAgent = override;
		protected get userAgent(): string {
			return "probe-agent";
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

describe("overrideUserAgent contextOptions conditional", () => {
	it("default (true) still sets userAgent from the subclass", async () => {
		const plugin = makeProbePlugin(true);
		const p = plugin as unknown as {
			_newBrowserContext(): Promise<unknown>;
			captured?: Record<string, unknown>;
		};
		await p._newBrowserContext();
		expect(p.captured?.["userAgent"]).toBe("probe-agent");
	});

	it("overrideUserAgent=false omits userAgent entirely", async () => {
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
