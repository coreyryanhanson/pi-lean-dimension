/**
 * Node navigate abort plumbing — pre-aborted signals must not launch a
 * browser, fresh contexts are cleaned up, pre-existing pages stay open, and
 * post-navigation aborts do nothing.
 */

import { describe, expect, it } from "vitest";
import {
	makeFakeBrowser,
	makeTestPlugin,
	type FakeBrowser,
	type FakePage,
} from "./helpers/playwright-fakes.js";

function makePlugin(options?: {
	launchGate?: Promise<void>;
	onLaunchStart?: () => void;
	configurePage?: (page: FakePage) => void;
}) {
	const pages: FakePage[] = [];
	const browsers: FakeBrowser[] = [];
	let launches = 0;
	const plugin = makeTestPlugin({
		name: "test-nav-abort",
		userAgent: "test-agent",
		launchBrowser: async () => {
			launches++;
			options?.onLaunchStart?.();
			if (options?.launchGate) await options.launchGate;
			const browser = makeFakeBrowser({
				configurePage: options?.configurePage,
				onPage: (page) => pages.push(page),
			});
			browsers.push(browser);
			return browser;
		},
	});
	return { plugin, pages, browsers, launchCount: () => launches };
}

function pendingGoto(
	page: FakePage,
	onSignal?: (signal: AbortSignal | undefined) => void,
) {
	page.goto = (_url, options) => {
		page.gotoCalls++;
		onSignal?.(options?.signal);
		return new Promise<void>((_resolve, reject) => {
			options?.signal?.addEventListener(
				"abort",
				() => reject(new Error("page.goto: This operation was aborted")),
				{ once: true },
			);
		});
	};
}

describe("PlaywrightPluginBase.navigate abort signal", () => {
	it("ignores a pre-aborted signal without launching a browser", async () => {
		const controller = new AbortController();
		controller.abort();
		const { plugin, launchCount } = makePlugin();

		const result = await plugin.navigate(
			"https://example.com/",
			"t-pre",
			30_000,
			{ signal: controller.signal },
		);

		expect(result.success).toBe(false);
		expect(result.errorKind).toBe("cancelled");
		expect(result.error).toMatch(/cancelled/i);
		expect(launchCount()).toBe(0);
	});

	it("closes the new page and skips navigation when aborted during context creation", async () => {
		let releaseLaunch!: () => void;
		const launchGate = new Promise<void>((resolve) => {
			releaseLaunch = resolve;
		});
		let markLaunchStarted!: () => void;
		const launchStarted = new Promise<void>((resolve) => {
			markLaunchStarted = resolve;
		});
		const controller = new AbortController();
		const { plugin, pages, browsers } = makePlugin({
			launchGate,
			onLaunchStart: () => markLaunchStarted(),
		});

		const navigation = plugin.navigate(
			"https://example.com/",
			"t-setup",
			30_000,
			{ signal: controller.signal },
		);
		await launchStarted;
		controller.abort();
		releaseLaunch();
		const result = await navigation;

		expect(result.success).toBe(false);
		expect(result.errorKind).toBe("cancelled");
		expect(result.error).toMatch(/cancelled/i);
		expect(pages).toHaveLength(1);
		expect(pages[0]!.gotoCalls).toBe(0);
		expect(pages[0]!.closeCalls).toBe(1);
		expect(browsers[0]!.contexts[0]!.closed).toBe(true);
	});

	it("closes a fresh context on a mid-flight abort", async () => {
		let markGotoStarted!: () => void;
		const gotoStarted = new Promise<void>((resolve) => {
			markGotoStarted = resolve;
		});
		const controller = new AbortController();
		const { plugin, pages, browsers } = makePlugin({
			configurePage: (page) => {
				pendingGoto(page, (signal) => {
					expect(signal).toBe(controller.signal);
					markGotoStarted();
				});
			},
		});

		const navigation = plugin.navigate(
			"https://example.com/",
			"t-fresh-flight",
			30_000,
			{ signal: controller.signal },
		);
		await gotoStarted;
		controller.abort();
		const result = await navigation;

		expect(result.success).toBe(false);
		expect(result.errorKind).toBe("cancelled");
		expect(result.error).toMatch(/cancelled/i);
		expect(pages).toHaveLength(1);
		expect(pages[0]!.closeCalls).toBe(1);
		expect(pages[0]!.closed).toBe(true);
		expect(browsers[0]!.contexts[0]!.closed).toBe(true);
	});

	it("leaves a pre-existing page open on a mid-flight abort", async () => {
		let holdGoto = false;
		let markGotoStarted!: () => void;
		const gotoStarted = new Promise<void>((resolve) => {
			markGotoStarted = resolve;
		});
		const controller = new AbortController();
		const { plugin, pages, browsers } = makePlugin({
			configurePage: (page) => {
				const defaultGoto = page.goto;
				page.goto = (url, options) => {
					if (!holdGoto) return defaultGoto(url, options);
					page.gotoCalls++;
					markGotoStarted();
					return new Promise<void>((_resolve, reject) => {
						options?.signal?.addEventListener(
							"abort",
							() => reject(new Error("page.goto: This operation was aborted")),
							{ once: true },
						);
					});
				};
			},
		});

		const first = await plugin.navigate(
			"https://first.example/",
			"t-reuse",
			30_000,
		);
		expect(first.success).toBe(true);
		const page = pages[0]!;

		holdGoto = true;
		const navigation = plugin.navigate(
			"https://second.example/",
			"t-reuse",
			30_000,
			{ signal: controller.signal },
		);
		await gotoStarted;
		controller.abort();
		const result = await navigation;

		expect(result.success).toBe(false);
		expect(result.errorKind).toBe("cancelled");
		expect(page.closeCalls).toBe(0);
		expect(page.closed).toBe(false);
		expect(browsers[0]!.contexts).toHaveLength(1);

		holdGoto = false;
		const again = await plugin.navigate(
			"https://third.example/",
			"t-reuse",
			30_000,
		);
		expect(again.success).toBe(true);
		expect(pages).toHaveLength(1);
	});

	it("leaves a pre-existing page open when aborted during stabilization", async () => {
		let holdStabilization = false;
		let markStabilizationStarted!: () => void;
		const stabilizationStarted = new Promise<void>((resolve) => {
			markStabilizationStarted = resolve;
		});
		const controller = new AbortController();
		const { plugin, pages } = makePlugin({
			configurePage: (page) => {
				const defaultWaitForFunction = page.waitForFunction;
				page.waitForFunction = (script, options) => {
					if (!holdStabilization) {
						return defaultWaitForFunction(script, options);
					}
					const signal = options?.signal;
					expect(signal).toBe(controller.signal);
					markStabilizationStarted();
					return new Promise<boolean>((_resolve, reject) => {
						signal?.addEventListener(
							"abort",
							() =>
								reject(
									new Error("page.waitForFunction: This operation was aborted"),
								),
							{ once: true },
						);
					});
				};
			},
		});

		const first = await plugin.navigate(
			"https://first.example/",
			"t-stabilize",
			30_000,
		);
		expect(first.success).toBe(true);
		const page = pages[0]!;

		holdStabilization = true;
		const navigation = plugin.navigate(
			"https://second.example/",
			"t-stabilize",
			30_000,
			{ signal: controller.signal },
		);
		await stabilizationStarted;
		controller.abort();
		const result = await navigation;

		expect(result.success).toBe(false);
		expect(result.errorKind).toBe("cancelled");
		expect(page.gotoCalls).toBe(2);
		expect(page.closeCalls).toBe(0);
		expect(page.closed).toBe(false);
	});

	it("does not close the page when the signal aborts after a successful navigation", async () => {
		const controller = new AbortController();
		const { plugin, pages } = makePlugin();

		const result = await plugin.navigate(
			"https://example.com/",
			"t-done",
			30_000,
			{ signal: controller.signal },
		);
		expect(result.success).toBe(true);
		expect(pages).toHaveLength(1);

		controller.abort();
		await Promise.resolve();
		expect(pages[0]!.closeCalls).toBe(0);
		expect(pages[0]!.closed).toBe(false);
	});
});
