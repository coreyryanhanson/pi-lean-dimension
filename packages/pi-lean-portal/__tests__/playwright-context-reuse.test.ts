import { beforeEach, describe, expect, it } from "vitest";
import type { BrowserContext, Page } from "playwright";
import { sessionManager } from "../core/shared/session-manager.js";
import {
	makeFakeBrowser,
	makeTestPlugin,
	type FakeBrowser,
	type FakeContext,
	type FakePage,
} from "./helpers/playwright-fakes.js";

type PluginInternals = {
	getOrCreateContext(
		contextKey: string,
		options?: { storageState?: unknown },
	): Promise<{
		context: BrowserContext;
		page: Page;
		isNew: boolean;
	}>;
	cleanup(contextKey: string): Promise<void>;
	_pages: Map<string, { context: BrowserContext; page: Page }>;
};

function setup() {
	const browsers: FakeBrowser[] = [];
	const plugin = makeTestPlugin({
		name: "test-reuse",
		launchBrowser: async () => {
			const browser = makeFakeBrowser({ emitDisconnectOnClose: true });
			browsers.push(browser);
			return browser;
		},
	});
	return { plugin: plugin as unknown as PluginInternals, browsers };
}

beforeEach(() => {
	sessionManager.removeAll();
});

describe("Node context reuse", () => {
	it("reuses the live context and ignores newly supplied storageState", async () => {
		const { plugin, browsers } = setup();
		const first = await plugin.getOrCreateContext("ctx");
		const second = await plugin.getOrCreateContext("ctx", {
			storageState: { cookies: [], origins: [] },
		});

		expect(first.isNew).toBe(true);
		expect(second.isNew).toBe(false);
		expect(second.context).toBe(first.context);
		expect(second.page).toBe(first.page);
		expect(browsers[0]!.contexts).toHaveLength(1);
	});

	it("recreates a closed page inside the preserved context", async () => {
		const { plugin } = setup();
		const first = await plugin.getOrCreateContext("ctx");
		(first.page as unknown as FakePage).closed = true;

		const second = await plugin.getOrCreateContext("ctx");

		expect(second.isNew).toBe(false);
		expect(second.context).toBe(first.context);
		expect(second.page).not.toBe(first.page);
		expect((second.page as unknown as FakePage).closed).toBe(false);
	});

	it("creates a fresh context after cleanup", async () => {
		const { plugin, browsers } = setup();
		const first = await plugin.getOrCreateContext("ctx");
		await plugin.cleanup("ctx");
		const second = await plugin.getOrCreateContext("ctx", {
			storageState: { cookies: [], origins: [] },
		});

		expect(second.isNew).toBe(true);
		expect(second.context).not.toBe(first.context);
		expect((first.context as unknown as FakeContext).closed).toBe(true);
		expect(browsers[0]!.contexts).toHaveLength(2);
	});

	it("closes the fresh context when newPage fails", async () => {
		const browsers: FakeBrowser[] = [];
		const plugin = makeTestPlugin({
			name: "test-rollback",
			launchBrowser: async () => {
				const browser = makeFakeBrowser();
				const newContext = browser.newContext;
				browser.newContext = async () => {
					const context = await newContext();
					(context as unknown as FakeContext).newPage = async () => {
						throw new Error("newPage failed");
					};
					return context;
				};
				browsers.push(browser);
				return browser;
			},
		});
		const internals = plugin as unknown as PluginInternals;

		await expect(internals.getOrCreateContext("ctx")).rejects.toThrow(
			"newPage failed",
		);

		expect(browsers[0]!.contexts).toHaveLength(1);
		expect((browsers[0]!.contexts[0] as unknown as FakeContext).closed).toBe(
			true,
		);
		expect(internals._pages.has("ctx")).toBe(false);
	});
});
