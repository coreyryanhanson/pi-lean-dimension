/**
 * firefox-remote attach boundary — structural unit tests at the
 * `firefox.connect` call. playwright is mocked; no browser, no container.
 *
 * File naming matters twice over: the structural CI job excludes test files
 * whose names start with "chromium" or "firefox", so this file must not
 * carry the firefox prefix (the real-launchServer integration suite lives
 * in firefox-remote.test.ts, which intentionally does).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "playwright";

vi.mock("playwright", () => ({
	firefox: { connect: vi.fn() },
}));

import { firefox } from "playwright";
import { DEFAULT_CAPABILITIES } from "../core/plugin-api.js";
import { CONNECT_TIMEOUT_MS } from "../backends/playwright-base/remote-attach.js";
import { FirefoxRemotePlugin } from "../backends/firefox-remote/index.js";

const connect = vi.mocked(firefox.connect);

function makePlugin(initConfig?: Record<string, unknown>) {
	const plugin = new FirefoxRemotePlugin();
	plugin.init(initConfig ?? {});
	return plugin;
}

beforeEach(() => {
	connect.mockReset();
});

describe("firefox-remote statics", () => {
	it("opts out of UA override and mirrors the firefox local-network-access posture", () => {
		const plugin = new FirefoxRemotePlugin();
		const p = plugin as unknown as Record<string, unknown>;
		expect(p["overrideUserAgent"]).toBe(false);
		expect(p["localNetworkAccess"]).toBe(false);
	});

	it("reports the firefox engine", () => {
		const { capabilities } = new FirefoxRemotePlugin();
		expect(capabilities.engine).toBe("firefox");
		expect(capabilities.attach).toBe(true);
		expect(capabilities.supportsFullPageScreenshot).toBe(
			DEFAULT_CAPABILITIES.supportsFullPageScreenshot,
		);
		expect(capabilities.supportsJavaScriptEvaluate).toBe(
			DEFAULT_CAPABILITIES.supportsJavaScriptEvaluate,
		);
	});

	it("installHint points at the container recipe URL", () => {
		const plugin = new FirefoxRemotePlugin();
		const hint = (
			plugin as unknown as { installHint: string }
		).installHint;
		expect(hint).toContain(
			"https://github.com/coreyryanhanson/pi-lean-dimension/tree/main/docker/remote-browser",
		);
	});
});

describe("firefox-remote endpoint handling", () => {
	it("stores the endpoint from init and passes it to connect", async () => {
		connect.mockResolvedValue({ version: () => "159.0" } as Browser);
		const plugin = makePlugin({ endpoint: "ws://127.0.0.1:9223/firefox" });
		const p = plugin as unknown as {
			launchBrowser(): Promise<Browser>;
		};
		await p.launchBrowser();
		expect(connect).toHaveBeenCalledWith("ws://127.0.0.1:9223/firefox", {
			timeout: CONNECT_TIMEOUT_MS,
		});
	});

	it("throws the readable no-endpoint error when config.endpoint is absent", async () => {
		const plugin = makePlugin({});
		const p = plugin as unknown as {
			launchBrowser(): Promise<Browser>;
		};
		await expect(p.launchBrowser()).rejects.toThrow(
			"firefox-remote: no endpoint configured — set browser.plugins[].config.endpoint",
		);
		expect(connect).not.toHaveBeenCalled();
	});

	it("non-string endpoint values are treated as absent", async () => {
		const plugin = makePlugin({ endpoint: 9223 });
		const p = plugin as unknown as {
			launchBrowser(): Promise<Browser>;
		};
		await expect(p.launchBrowser()).rejects.toThrow("no endpoint configured");
	});
});

describe("firefox-remote connect-error classification", () => {
	it.each(["ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "Timeout 15000ms exceeded."])(
		"maps %s onto the one start-the-container message family",
		async (cause) => {
			connect.mockRejectedValue(new Error(`connect ${cause}`));
			const plugin = makePlugin({ endpoint: "ws://127.0.0.1:9223/firefox" });
			const p = plugin as unknown as {
				launchBrowser(): Promise<Browser>;
			};
			await expect(p.launchBrowser()).rejects.toThrow(
				/firefox-remote: cannot reach the browser container at ws:\/\/127\.0\.0\.1:9223\/firefox — start the browser container; see https:\/\/github\.com\/coreyryanhanson\/pi-lean-dimension\/tree\/main\/docker\/remote-browser \(or wait a few seconds for it to finish starting\)/,
			);
		},
	);

	it("does not absorb the connect version-mismatch refusal — it propagates raw", async () => {
		// Playwright's server sends an ASCII box naming both versions and the
		// sync remedy; absorbing it into the reachability family would hand
		// the user start-the-container advice for a container that is up.
		connect.mockRejectedValue(
			new Error("Playwright version mismatch\n+---------------------------+\n…keep your local Playwright version in sync with the remote service version…\n+---------------------------+"),
		);
		const plugin = makePlugin({ endpoint: "ws://127.0.0.1:9223/firefox" });
		const p = plugin as unknown as {
			launchBrowser(): Promise<Browser>;
		};
		const err = (await p.launchBrowser().catch((e: unknown) => e)) as Error;
		expect(err.message).toMatch(/Playwright version mismatch/);
		expect(err.message).not.toMatch(/cannot reach the browser container/);
	});

	it("passes unrelated errors through untouched", async () => {
		connect.mockRejectedValue(new Error("TLS handshake failed"));
		const plugin = makePlugin({ endpoint: "ws://127.0.0.1:9223/firefox" });
		const p = plugin as unknown as {
			launchBrowser(): Promise<Browser>;
		};
		await expect(p.launchBrowser()).rejects.toThrow("TLS handshake failed");
	});
});

describe("firefox-remote attach log", () => {
	it("records the attached browser version and endpoint", async () => {
		connect.mockResolvedValue({ version: () => "159.0" } as Browser);
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockReturnValue(true);
		vi.stubEnv("BROWSER_DEBUG", "1");
		try {
			const plugin = makePlugin({ endpoint: "ws://192.168.100.1:9223/firefox" });
			const p = plugin as unknown as {
				launchBrowser(): Promise<Browser>;
			};
			await p.launchBrowser();
			const logged = stderr.mock.calls
				.map((c) => String(c[0]))
				.join("");
			expect(logged).toContain(
				"[firefox-remote] attached to 159.0 at ws://192.168.100.1:9223/firefox",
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
		connect.mockResolvedValue({ version: () => "159.0" } as Browser);
		const stderr = vi
			.spyOn(process.stderr, "write")
			.mockReturnValue(true);
		try {
			const plugin = makePlugin({ endpoint: "ws://192.168.100.1:9223/firefox" });
			const p = plugin as unknown as {
				launchBrowser(): Promise<Browser>;
			};
			await p.launchBrowser();
			const logged = stderr.mock.calls
				.map((c) => String(c[0]))
				.join("");
			expect(logged).not.toContain("[firefox-remote]");
		} finally {
			stderr.mockRestore();
		}
	});
});
