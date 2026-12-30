/**
 * Node navigate parity — one total navigation deadline, no retry on
 * Playwright timeout, transient retries bounded by remaining budget,
 * and case-insensitive failed-load bot keyword matching.
 */

import { describe, expect, it } from "vitest";
import {
	makeFakeBrowser,
	makeTestPlugin,
	type FakePage,
} from "./helpers/playwright-fakes.js";

function makePlugin(configure: (page: FakePage) => void) {
	const pages: FakePage[] = [];
	const plugin = makeTestPlugin({
		name: "test-nav-parity",
		launchBrowser: async () =>
			makeFakeBrowser({
				configurePage: configure,
				onPage: (page) => pages.push(page),
			}),
	});
	return { plugin, pages };
}

describe("PlaywrightPluginBase.navigate parity", () => {
	it("does not retry a Playwright timeout", async () => {
		const { plugin, pages } = makePlugin((page) => {
			page.goto = async (_url, options) => {
				page.gotoCalls++;
				page.timeouts.push(options?.timeout ?? -1);
				const err = new Error("page.goto: Timeout 100ms exceeded");
				err.name = "TimeoutError";
				throw err;
			};
		});

		const result = await plugin.navigate(
			"https://example.com/",
			"t-timeout",
			100,
		);

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/Timeout/);
		expect(pages[0]!.gotoCalls).toBe(1);
	});

	it("retries a transient network error within the remaining budget", async () => {
		const { plugin, pages } = makePlugin((page) => {
			page.goto = async (_url, options) => {
				page.gotoCalls++;
				page.timeouts.push(options?.timeout ?? -1);
				if (page.gotoCalls === 1) {
					throw new Error("net::ERR_CONNECTION_RESET");
				}
			};
		});

		const result = await plugin.navigate(
			"https://example.com/",
			"t-retry",
			5000,
		);

		expect(result.success).toBe(true);
		expect(pages[0]!.gotoCalls).toBe(2);
		expect(pages[0]!.timeouts[1]!).toBeLessThanOrEqual(pages[0]!.timeouts[0]!);
	});

	it("matches failed-load bot keywords case-insensitively", async () => {
		const { plugin, pages } = makePlugin((page) => {
			page.goto = async (_url, options) => {
				page.gotoCalls++;
				page.timeouts.push(options?.timeout ?? -1);
				throw new Error("Request BLOCKED by edge");
			};
		});

		const result = await plugin.navigate("https://example.com/", "t-bot", 5000);

		expect(result.success).toBe(false);
		expect(result.botDetected).toBe(true);
		expect(pages[0]!.gotoCalls).toBe(1);
	});
});
