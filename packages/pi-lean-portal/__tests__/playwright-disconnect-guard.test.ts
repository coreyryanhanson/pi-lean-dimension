/**
 * Stale-disconnect identity guard — the shared browser's `disconnected`
 * handler must tear down state only for the browser that is currently
 * `this._browser`. A disconnect event from a previous browser (possible
 * for attach backends that reconnect before the old socket's error
 * processing runs) must not null the live browser or flag its sessions
 * crashed. Structural: launchBrowser stubbed, no browser.
 */

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { PlaywrightPluginBase } from "../backends/playwright-base/playwright-plugin.js";
import { DEFAULT_CAPABILITIES } from "../core/plugin-api.js";
import { sessionManager } from "../core/shared/session-manager.js";

// Playwright's Browser/Context/Page are EventEmitters at runtime; the fakes
// provide only the members the disconnect path touches.
type FakeBrowser = Browser & EventEmitter;

// Plugin private surface the tests reach into.
type PluginInternals = {
	getOrCreateContext(taskId: string): Promise<unknown>;
	_browser: FakeBrowser | null;
	_browserInit: Promise<Browser> | null;
	_clearBrowser(): void;
	_pages: Map<string, unknown>;
};

function makeBrowser(): FakeBrowser {
	const browser = new EventEmitter() as unknown as FakeBrowser;
	browser.newContext = async () => {
		const context = new EventEmitter() as unknown as BrowserContext;
		context.newPage = async () =>
			new EventEmitter() as unknown as Page;
		return context;
	};
	return browser;
}

function makePlugin(
	launchImpl?: (browsers: FakeBrowser[]) => Promise<Browser>,
): {
	plugin: PlaywrightPluginBase;
	browsers: FakeBrowser[];
} {
	const browsers: FakeBrowser[] = [];
	class TestPlugin extends PlaywrightPluginBase {
		readonly name = "test-guard";
		readonly capabilities = DEFAULT_CAPABILITIES;
		protected get userAgent(): string {
			return "test-agent";
		}
		protected get installHint(): string {
			return "test hint";
		}
		protected async launchBrowser(): Promise<Browser> {
			if (launchImpl) return launchImpl(browsers);
			const browser = makeBrowser();
			browsers.push(browser);
			return browser;
		}
	}
	return { plugin: new TestPlugin(), browsers };
}

beforeEach(() => {
	sessionManager.removeAll();
});

describe("stale-disconnect identity guard", () => {
	it("a live disconnect marks sessions crashed and nulls the browser", async () => {
		const { plugin } = makePlugin();
		const p = plugin as unknown as PluginInternals;
		sessionManager.createSession("t1", "test-guard");
		await p.getOrCreateContext("t1");
		const browser = p._browser!;

		browser.emit("disconnected");

		expect(sessionManager.getSession("t1")?.crashed).toBe(true);
		expect(p._browser).toBeNull();
		// The init memo clears with the browser — one helper owns that pair.
		expect(p._browserInit).toBeNull();
	});

	it("a stale disconnect from a replaced browser leaves the live browser and its sessions untouched", async () => {
		const { plugin, browsers } = makePlugin();
		const p = plugin as unknown as PluginInternals;
		sessionManager.createSession("t1", "test-guard");
		await p.getOrCreateContext("t1");
		const first = browsers[0]!;
		// Simulate what cleanupAll / reconnect does: the old browser is
		// retired and a new one becomes the shared instance before the old
		// socket's disconnect event is delivered.
		p._clearBrowser();
		sessionManager.createSession("t2", "test-guard");
		await p.getOrCreateContext("t2");
		const second = browsers[1]!;
		expect(p._browser).toBe(second);

		first.emit("disconnected");

		expect(p._browser).toBe(second);
		expect(sessionManager.getSession("t1")?.crashed).toBe(false);
		expect(sessionManager.getSession("t2")?.crashed).toBe(false);
		expect(p._pages.has("t2")).toBe(true);
	});

	it("a cleanup during an in-flight launch disposes the stale browser instead of publishing it", async () => {
		let releaseLaunch!: (b: FakeBrowser) => void;
		const { plugin } = makePlugin(
			() => new Promise<FakeBrowser>((resolve) => { releaseLaunch = resolve; }),
		);
		const p = plugin as unknown as PluginInternals;
		sessionManager.createSession("t1", "test-guard");
		const launching = p.getOrCreateContext("t1");

		// Cleanup fires while the launch is still in flight — there is nothing
		// to close yet, so the late-arriving browser must never be published.
		await plugin.cleanupAll();

		const orphan = makeBrowser();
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
		sessionManager.createSession("t1", "test-guard");
		sessionManager.createSession("t2", "test-guard");
		await Promise.all([
			p.getOrCreateContext("t1"),
			p.getOrCreateContext("t2"),
		]);

		expect(browsers).toHaveLength(1);
		expect(p._browser).toBe(browsers[0]!);
	});

	it("a failed launch clears the memo so the next navigate retries", async () => {
		let attempts = 0;
		const { plugin, browsers } = makePlugin(async (created) => {
			attempts++;
			if (attempts === 1) throw new Error("ECONNREFUSED");
			const browser = makeBrowser();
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
});
