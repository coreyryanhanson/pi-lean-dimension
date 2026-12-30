/**
 * Install-error tagging — a missing browser executable surfaces as a
 * NavigateResult with `errorKind: "not-installed"` (consumed by
 * tools/browser-navigate.ts to offer /web install), while ordinary launch
 * failures stay untagged. Structural: launchBrowser is stubbed, no browser.
 */

import { describe, it, expect } from "vitest";
import { makeTestPlugin } from "./helpers/playwright-fakes.js";

function makePlugin(launchError: string) {
	return makeTestPlugin({
		name: "test-uninstalled",
		userAgent: "test-agent",
		installHint: "Browser not installed. Run /web install to install it.",
		launchBrowser: async () => {
			throw new Error(launchError);
		},
	});
}

describe("install-error tagging", () => {
	it("missing executable → failure result tagged errorKind=not-installed with the install hint", async () => {
		const result = await makePlugin(
			"Executable doesn't exist at /fake/ms-playwright/chromium-1",
		).navigate("https://example.com", "t1");

		expect(result.success).toBe(false);
		expect(result.error).toBe(
			"Browser not installed. Run /web install to install it.",
		);
		expect(result.errorKind).toBe("not-installed");
	});

	it("ordinary launch failure → untagged failure result with the raw error", async () => {
		const result = await makePlugin("connection refused").navigate(
			"https://example.com",
			"t1",
		);

		expect(result.success).toBe(false);
		expect(result.error).toBe("connection refused");
		expect(result.errorKind).toBeUndefined();
	});
});
