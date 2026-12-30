/**
 * Stale-disconnect identity guard — the shared browser's `disconnected`
 * handler must tear down state only for the browser that is currently
 * `this._browser`. A disconnect event from a previous browser (possible
 * for attach backends that reconnect before the old socket's error
 * processing runs) must not null the live browser or flag its sessions
 * crashed. Structural: launchBrowser stubbed, no browser.
 */

import { beforeEach, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import {
	registerPluginDisconnectHandler,
	type PluginDisconnectReport,
} from "../core/plugin-api.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { seedSession } from "./helpers/session-fixtures.js";
import { handlePluginDisconnect } from "../core/router.js";
import {
	makeFakeBrowser,
	makeTestPlugin,
	type FakeBrowser,
} from "./helpers/playwright-fakes.js";

// Plugin private surface the tests reach into.
type PluginInternals = {
	getOrCreateContext(taskId: string): Promise<unknown>;
	_browser: FakeBrowser | null;
	_browserInit: Promise<Browser> | null;
	_clearBrowser(): void;
	_pages: Map<string, unknown>;
	_currentOrigin(): string | undefined;
};

function makePlugin(
	launchImpl?: (browsers: FakeBrowser[]) => Promise<Browser | FakeBrowser>,
	options?: { captureUserAgent?: boolean },
) {
	const browsers: FakeBrowser[] = [];
	const plugin = makeTestPlugin({
		name: "test-guard",
		captureUserAgent: options?.captureUserAgent ?? false,
		userAgent: "test-agent",
		installHint: "test hint",
		launchBrowser: async () => {
			if (launchImpl) return launchImpl(browsers);
			const browser = makeFakeBrowser();
			browsers.push(browser);
			return browser;
		},
	});
	return { plugin, browsers };
}

beforeEach(() => {
	registerPluginDisconnectHandler(handlePluginDisconnect);
	sessionManager.removeAll();
});

describe("stale-disconnect identity guard", () => {
	it("a live disconnect marks sessions crashed and nulls the browser", async () => {
		const { plugin } = makePlugin();
		const p = plugin as unknown as PluginInternals;
		const record = seedSession("t1", "test-guard");
		const contextKey = record.contextKey;
		await p.getOrCreateContext(contextKey);
		const browser = p._browser!;
		const origin = p._currentOrigin();
		if (origin)
			sessionManager.updateSessionByContextKey(contextKey, { origin });

		browser.emit("disconnected");

		expect(sessionManager.getActiveSession("t1")?.crashed).toBe(true);
		expect(p._browser).toBeNull();
		// The init memo clears with the browser — one helper owns that pair.
		expect(p._browserInit).toBeNull();
	});

	it("a stale disconnect from a replaced browser leaves the live browser and its sessions untouched", async () => {
		const { plugin, browsers } = makePlugin();
		const p = plugin as unknown as PluginInternals;
		const r1 = seedSession("t1", "test-guard");
		await p.getOrCreateContext(r1.contextKey);
		const first = browsers[0]!;
		const o1 = p._currentOrigin();
		if (o1)
			sessionManager.updateSessionByContextKey(r1.contextKey, { origin: o1 });
		// Simulate what cleanupAll / reconnect does: the old browser is
		// retired and a new one becomes the shared instance before the old
		// socket's disconnect event is delivered.
		p._clearBrowser();
		const r2 = seedSession("t2", "test-guard");
		await p.getOrCreateContext(r2.contextKey);
		const second = browsers[1]!;
		const o2 = p._currentOrigin();
		if (o2)
			sessionManager.updateSessionByContextKey(r2.contextKey, { origin: o2 });
		expect(p._browser).toBe(second);

		first.emit("disconnected");

		expect(p._browser).toBe(second);
		expect(sessionManager.getActiveSession("t1")?.crashed).toBe(false);
		expect(sessionManager.getActiveSession("t2")?.crashed).toBe(false);
		expect(p._pages.has(r2.contextKey)).toBe(true);
	});

	it("a cleanup during an in-flight launch disposes the stale browser instead of publishing it", async () => {
		let releaseLaunch!: (b: FakeBrowser) => void;
		const { plugin } = makePlugin(
			() =>
				new Promise<FakeBrowser>((resolve) => {
					releaseLaunch = resolve;
				}),
		);
		const p = plugin as unknown as PluginInternals;
		seedSession("t1", "test-guard");
		const launching = p.getOrCreateContext("t1");

		// Cleanup fires while the launch is still in flight — there is nothing
		// to close yet, so the late-arriving browser must never be published.
		await plugin.cleanupAll();

		const orphan = makeFakeBrowser();
		let closed = false;
		orphan.close = async () => {
			closed = true;
		};
		releaseLaunch(orphan);

		await expect(launching).rejects.toThrow("superseded by cleanup");
		expect(p._browser).toBeNull();
		expect(p._browserInit).toBeNull();
		expect(closed).toBe(true);
	});

	it("concurrent first navigates share a single browser launch", async () => {
		const { plugin, browsers } = makePlugin();
		const p = plugin as unknown as PluginInternals;
		seedSession("t1", "test-guard");
		seedSession("t2", "test-guard");
		await Promise.all([p.getOrCreateContext("t1"), p.getOrCreateContext("t2")]);

		expect(browsers).toHaveLength(1);
		expect(p._browser).toBe(browsers[0]!);
	});

	it("does not report a disconnect for intentional cleanupAll", async () => {
		const reports: PluginDisconnectReport[] = [];
		registerPluginDisconnectHandler((report) => reports.push(report));
		try {
			const { plugin } = makePlugin(async (created) => {
				const browser = makeFakeBrowser();
				browser.close = async () => {
					browser.emit("disconnected");
				};
				created.push(browser);
				return browser;
			});
			const p = plugin as unknown as PluginInternals;
			await p.getOrCreateContext("t1");

			await plugin.cleanupAll();

			expect(reports).toEqual([]);
		} finally {
			registerPluginDisconnectHandler(handlePluginDisconnect);
		}
	});

	it("a failed launch clears the memo so the next navigate retries", async () => {
		let attempts = 0;
		const { plugin, browsers } = makePlugin(async (created) => {
			attempts++;
			if (attempts === 1) throw new Error("ECONNREFUSED");
			const browser = makeFakeBrowser();
			created.push(browser);
			return browser;
		});
		const p = plugin as unknown as PluginInternals;

		await expect(p.getOrCreateContext("t1")).rejects.toThrow("ECONNREFUSED");
		expect(attempts).toBe(1);

		await p.getOrCreateContext("t1");
		expect(attempts).toBe(2);
		expect(p._browser).toBe(browsers[0]!);
	});

	it("treats a disconnect during UA capture as a launch failure", async () => {
		let attempts = 0;
		const { plugin, browsers } = makePlugin(
			async (created) => {
				attempts++;
				const browser = makeFakeBrowser();
				browser.newPage = async () => {
					if (attempts === 1) browser.emit("disconnected");
					return {
						evaluate: async () => "Test UA",
						close: async () => {},
					} as unknown as Page;
				};
				created.push(browser);
				return browser;
			},
			{ captureUserAgent: true },
		);
		const p = plugin as unknown as PluginInternals;

		await expect(p.getOrCreateContext("t1")).rejects.toThrow(
			"disconnected during launch",
		);
		expect(p._browser).toBeNull();
		expect(p._browserInit).toBeNull();

		await p.getOrCreateContext("t1");
		expect(attempts).toBe(2);
		expect(p._browser).toBe(browsers[1]!);
	});
});
