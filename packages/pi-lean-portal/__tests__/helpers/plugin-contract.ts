/**
 * Plugin Contract Test Harness — reusable test suite that validates
 * any BrowserPlugin implementation against the expected API contract.
 *
 * Usage:
 *   import { runContractTests } from "./helpers/plugin-contract.js";
 *   import { MockPlugin } from "./helpers/mock-plugin.js";
 *
 *   runContractTests("mock", () => new MockPlugin());
 *
 * For real-browser plugins (ChromiumPlugin, PythonPluginAdapter):
 *   runContractTests("chromium", () => new ChromiumPlugin(), {
 *     realBrowser: true,
 *   });
 */

import {
	describe,
	it,
	expect,
	beforeAll,
	afterAll,
	beforeEach,
	afterEach,
} from "vitest";
import type {
	BrowserPlugin,
	InteractionResult,
	PluginCapabilities,
} from "../../core/plugin-api.js";
import { startTestServer, type TestServer } from "./test-server.js";

// ─── Options ──────────────────────────────────────────────────────

export interface ContractTestOptions {
	/**
	 * Set true when the plugin drives a real browser (ChromiumPlugin,
	 * PythonPluginAdapter).  Enables behavioral tests that navigate to
	 * an HTTP test server and interact with real DOM elements.
	 *
	 * When false (default), only structural/shape tests run — these
	 * work with MockPlugin and validate result types without a browser.
	 */
	realBrowser?: boolean;

	/**
	 * Maximum time to wait for navigation (ms).  Default: 15_000.
	 * Only used when realBrowser is true.
	 */
	navigateTimeout?: number;

	/**
	 * Set true when the backend supports `waitForNavigationSettle`.
	 * Enables the slow-nav regression test which verifies that clicks
	 * with delayed navigation produce consistent URL/snapshot results.
	 * Default: false.
	 */
	navigationSettle?: boolean;

	/**
	 * Vitest test timeout (ms) for every `it()` in this suite.
	 * When set, each test gets this timeout instead of vitest's default
	 * (15s).  Useful for real-browser plugins (e.g. Camoufox) where
	 * the first-navigate bridge launch can exceed the default.
	 * Default: undefined (vitest default: 15_000).
	 */
	testTimeout?: number;

	/**
	 * Set true to run the cache-survives-eval-failure parity test.
	 * Used by stealth backends (Camoufox) where eval can fail on
	 * JS-active pages but the cache path must still work.
	 * Default: false.
	 */
	runCacheSurvivesEvalFailure?: boolean;
}

// ─── HTML Fixtures ────────────────────────────────────────────────

/** Simple page with a title and some text. */
const SIMPLE_HTML = `<!DOCTYPE html>
<html><head><title>Contract Test — Simple</title></head>
<body>
  <h1>Simple Page</h1>
  <p>Hello from the contract test server.</p>
</body></html>`;

/** Page with a link and a button that can be clicked. */
const INTERACTIVE_HTML = `<!DOCTYPE html>
<html><head><title>Contract Test — Interactive</title></head>
<body>
  <h1>Interactive Page</h1>
  <nav><a href="/simple">Go to simple page</a></nav>
  <main>
    <button id="counter-btn" type="button">Click me</button>
    <p id="counter">0</p>
    <input id="text-input" type="text" placeholder="Type here" />
    <label for="text-input">Name</label>
    <textarea id="area" rows="3"></textarea>
  </main>
  <script>
    let count = 0;
    document.getElementById('counter-btn').addEventListener('click', () => {
      count++;
      document.getElementById('counter').textContent = count;
    });
    console.log('page loaded');
  </script>
</body></html>`;

/** Long page that requires scrolling. */
const SCROLL_HTML = `<!DOCTYPE html>
<html><head><title>Contract Test — Scroll</title></head>
<body>
  <h1>Scroll Test</h1>
  ${Array.from({ length: 50 }, (_, i) => `<p>Paragraph ${i + 1}: This is content to make the page scrollable.</p>`).join("\n  ")}
  <p id="bottom-marker">You reached the bottom!</p>
</body></html>`;

/** Page that uses console.log, console.warn, console.error. */
const CONSOLE_HTML = `<!DOCTYPE html>
<html><head><title>Contract Test — Console</title></head>
<body>
  <h1>Console Test</h1>
  <script>
    console.log("hello from console");
    console.warn("a warning");
    console.error("an error");
  </script>
</body></html>`;

/** Two-page navigation sequence for goBack testing. */
const PAGE_A_HTML = `<!DOCTYPE html>
<html><head><title>Page A</title></head>
<body>
  <h1>Page A</h1>
  <a href="/page-b">Go to Page B</a>
</body></html>`;

const PAGE_B_HTML = `<!DOCTYPE html>
<html><head><title>Page B</title></head>
<body>
  <h1>Page B</h1>
  <p>You are on page B.</p>
</body></html>`;

/** Page with duplicate accessible elements — tests strict-mode disambiguation.
 *
 * Three links all expose the same name "Same Link" in the accessibility tree.
 * Each navigates to a different destination so we can verify the correct one
 * was clicked.  The input fields also share the same name for type testing.
 */
const DUPLICATE_HTML = `<!DOCTYPE html>
<html><head><title>Contract Test — Duplicates</title></head>
<body>
  <h1>Duplicate Elements</h1>
  <nav>
    <a href="/page-a" id="link-1">Same Link</a>
    <a href="/page-b" id="link-2">Same Link</a>
    <a href="/page-a" id="link-3">Same Link</a>
  </nav>
  <p id="output">ready</p>
</body></html>`;

/**
 * Slow-nav page: the link navigates to /slow-nav-redirect, which holds
 * the HTTP response for 280ms before 302-ing to the destination. The
 * delay is server-side, so engines that throttle or humanize JS timers
 * (stealth browsers) cannot postpone the "late" navigation past the
 * settle window — from the bridge's viewpoint the lateness it must
 * detect (click → commit gap) is the same shape as a JS-timer redirect.
 * 280ms exceeds the initial detection window (150ms) but stays inside
 * the late-arrival gate, testing that waitForNavigationSettle catches
 * late-arriving navigations.
 */
const SLOW_NAV_HTML = `<!DOCTYPE html>
<html><head><title>Slow Nav Source</title></head>
<body>
  <h1>Slow Nav Source</h1>
  <a href="/slow-nav-redirect">Go to Destination</a>
</body></html>`;

const SLOW_NAV_TARGET_HTML = `<!DOCTYPE html>
<html><head><title>Slow Nav Destination</title></head>
<body>
  <h1>Slow Nav Destination</h1>
</body></html>`;

/** 404 page. */
const NOT_FOUND_HTML = `<!DOCTYPE html>
<html><head><title>Not Found</title></head>
<body><h1>404 — Page Not Found</h1></body></html>`;

// ─── Test Server Router ──────────────────────────────────────────

/**
 * Build an HTTP request handler that serves the contract test fixtures.
 */
function contractTestHandler(
	req: import("node:http").IncomingMessage,
	res: import("node:http").ServerResponse,
): void {
	const url = new URL(req.url ?? "/", "http://localhost");

	// HTML pages
	const pages: Record<string, string> = {
		"/simple": SIMPLE_HTML,
		"/interactive": INTERACTIVE_HTML,
		"/scroll": SCROLL_HTML,
		"/console": CONSOLE_HTML,
		"/page-a": PAGE_A_HTML,
		"/page-b": PAGE_B_HTML,
		"/duplicates": DUPLICATE_HTML,
		"/slow-nav": SLOW_NAV_HTML,
		"/slow-nav-destination": SLOW_NAV_TARGET_HTML,
	};

	const html = pages[url.pathname];
	if (html) {
		res.writeHead(200, {
			"Content-Type": "text/html; charset=utf-8",
		});
		res.end(html);
		return;
	}

	// Server-side delayed redirect: holds the response 280ms so the
	// navigation commits late regardless of the engine's timer behavior.
	if (url.pathname === "/slow-nav-redirect") {
		const timer = setTimeout(() => {
			res.writeHead(302, { Location: "/slow-nav-destination" });
			res.end();
		}, 280);
		// Clear on client abort so the timer never writes to a destroyed
		// response at teardown. Fires after end() too — clearTimeout is a
		// no-op then.
		res.on("close", () => clearTimeout(timer));
		return;
	}

	// Root redirects to /simple
	if (url.pathname === "/") {
		res.writeHead(302, { Location: "/simple" });
		res.end();
		return;
	}

	// Everything else is 404
	res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
	res.end(NOT_FOUND_HTML);
}

function expectInteractionShape(result: InteractionResult): void {
	expect(result).toBeDefined();
	expect(typeof result.success).toBe("boolean");
	if (result.success) {
		if (result.snapshot !== undefined) {
			expect(typeof result.snapshot).toBe("string");
		}
		if (result.elementCount !== undefined) {
			expect(typeof result.elementCount).toBe("number");
		}
		if (result.newUrl !== undefined) {
			expect(typeof result.newUrl).toBe("string");
		}
		if (result.newTitle !== undefined) {
			expect(typeof result.newTitle).toBe("string");
		}
	} else {
		expect(result.error).toBeTruthy();
	}
}

// ─── Main Export ─────────────────────────────────────────────────

/**
 * Register a full contract test suite for a BrowserPlugin.
 *
 * @param name        Display name for the test suite (e.g. "mock", "chromium")
 * @param createPlugin  Factory that creates a fresh plugin instance
 * @param options     Configuration for which test groups to run
 */
export function runContractTests(
	name: string,
	createPlugin: () => BrowserPlugin | Promise<BrowserPlugin>,
	options: ContractTestOptions = {},
): void {
	const {
		realBrowser = false,
		navigateTimeout = 15_000,
		navigationSettle = false,
		testTimeout,
		runCacheSurvivesEvalFailure = false,
	} = options;
	const TASK_ID = "contract-test";

	// Scoped test creator: when testTimeout is set, every `it()` call in this
	// suite uses that timeout, so slow real-browser plugins (e.g. Camoufox)
	// don't hit the default 15s vitest timeout on first-navigate bridge launch.
	//
	// Typed as simple callables (not vitest's TestAPI / AfterEachAPI) because
	// arrow functions lack the chainable .only/.skip/.runIf properties that
	// the vitest types include.  Chainable variants are never needed here —
	// the one .runIf call in this file uses the original `it` directly.
	const _it = testTimeout
		? (name: string, fn: (...args: unknown[]) => unknown): void => {
				it(name, fn, testTimeout);
			}
		: it;

	// Scoped afterEach: when testTimeout is set, apply it to the cleanup
	// hook too — plugin.cleanupAll() may exceed the default 10s hook timeout
	// for real-browser plugins with expensive teardown.
	const _afterEach = testTimeout
		? (fn: (...args: unknown[]) => unknown): void => {
				afterEach(fn, testTimeout);
			}
		: afterEach;

	// ═══════════════════════════════════════════════════════════
	// Structural tests — work with any BrowserPlugin (including MockPlugin)
	// ═══════════════════════════════════════════════════════════

	describe(`BrowserPlugin contract — ${name}`, () => {
		let plugin: BrowserPlugin;

		beforeEach(async () => {
			plugin = await createPlugin();
		});

		_afterEach(async () => {
			await plugin.cleanupAll().catch(() => {});
		});

		// ─── Identity & Capabilities ───────────────────────────

		describe("identity", () => {
			_it("has a non-empty name", () => {
				expect(plugin.name).toBeTruthy();
				expect(typeof plugin.name).toBe("string");
			});

			_it("has complete capabilities", () => {
				const caps: PluginCapabilities = plugin.capabilities;
				expect(typeof caps.supportsFullPageScreenshot).toBe("boolean");
				expect(typeof caps.supportsJavaScriptEvaluate).toBe("boolean");
				expect(typeof caps.engine).toBe("string");
			});
		});

		// ─── Navigate ─────────────────────────────────────────

		describe("navigate()", () => {
			_it("returns a NavigateResult with required fields", async () => {
				const result = await plugin.navigate(
					"https://example.com/",
					TASK_ID,
					30_000,
				);

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
				expect(typeof result.url).toBe("string");
				expect(typeof result.title).toBe("string");
				expect(typeof result.snapshot).toBe("string");
				expect(typeof result.elementCount).toBe("number");

				if (result.success) {
					expect(result.url).toBeTruthy();
					expect(result.snapshot).toBeTruthy();
					expect(result.elementCount).toBeGreaterThanOrEqual(0);
					expect(typeof result.origin).toBe("string");
					expect(result.origin).toBeTruthy();
				} else {
					expect(result.error).toBeTruthy();
					if (result.errorKind !== undefined) {
						expect(["not-installed", "cancelled", "context-gone"]).toContain(
							result.errorKind,
						);
					}
				}
			});

			_it(
				"returns a well-formed result for any URL (success or error)",
				async () => {
					const result = await plugin.navigate("not-a-url", TASK_ID, 30_000);

					expect(result).toBeDefined();
					expect(typeof result.success).toBe("boolean");
					if (!result.success) {
						expect(result.error).toBeTruthy();
					}
				},
			);

			_it("does not set botDetected for normal pages", async () => {
				const result = await plugin.navigate(
					"https://example.com/",
					TASK_ID,
					30_000,
				);

				if (result.success) {
					expect(result.botDetected).toBeFalsy();
				}
			});

			_it("classifies a pre-aborted navigation as cancelled", async () => {
				const controller = new AbortController();
				controller.abort();

				const result = await plugin.navigate(
					"https://example.com/",
					TASK_ID,
					30_000,
					{ signal: controller.signal },
				);

				expect(result.success).toBe(false);
				expect(result.errorKind).toBe("cancelled");
				expect(result.error).toBeTruthy();
			});
		});

		// ─── Snapshot ─────────────────────────────────────────

		describe("snapshot()", () => {
			_it("returns a SnapshotResult with required fields", async () => {
				// Ensure a session exists first
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.snapshot(TASK_ID);

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
				expect(typeof result.snapshot).toBe("string");
				expect(typeof result.elementCount).toBe("number");

				if (result.success) {
					expect(result.snapshot).toBeTruthy();
					expect(result.elementCount).toBeGreaterThanOrEqual(0);
					expect(typeof result.url).toBe("string");
					expect(result.url).toBeTruthy();
					expect(typeof result.title).toBe("string");
				} else {
					expect(result.error).toBeTruthy();
				}
			});

			_it("reports context-gone after cleanup", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);
				await plugin.cleanup(TASK_ID);

				const result = await plugin.snapshot(TASK_ID);

				expect(result.success).toBe(false);
				expect(result.error).toBeTruthy();
				expect(result.errorKind).toBe("context-gone");
			});
		});

		// ─── Click ────────────────────────────────────────────

		describe("click()", () => {
			_it("returns an InteractionResult with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				// Use a ref that might exist; structural test just checks shape
				const result = await plugin.click(TASK_ID, "@e1");

				expectInteractionShape(result);
			});
		});

		// ─── Type ────────────────────────────────────────────

		describe("type()", () => {
			_it("returns an InteractionResult with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.type(TASK_ID, "@e1", "hello");

				expectInteractionShape(result);
			});
		});

		// ─── Scroll ──────────────────────────────────────────

		describe("scroll()", () => {
			_it("returns an InteractionResult with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.scroll(TASK_ID, "down");

				expectInteractionShape(result);
			});

			_it("accepts 'up' direction", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.scroll(TASK_ID, "up");

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
			});
		});

		// ─── GoBack ──────────────────────────────────────────

		describe("goBack()", () => {
			_it("returns an InteractionResult with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.goBack(TASK_ID);

				expectInteractionShape(result);
			});
		});

		// ─── Press ───────────────────────────────────────────

		describe("press()", () => {
			_it("returns an InteractionResult with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.press(TASK_ID, "Enter");

				expectInteractionShape(result);
			});
		});

		// ─── Screenshot ──────────────────────────────────────

		describe("screenshot()", () => {
			_it("returns a ScreenshotResult with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.screenshot(TASK_ID);

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");

				if (result.success) {
					expect(result.dataUri).toBeTruthy();
					expect(typeof result.dataUri).toBe("string");
					// Should be a JPEG data URI
					expect(result.dataUri).toMatch(/^data:image\/jpeg;base64,/);
				} else {
					expect(result.error).toBeTruthy();
				}
			});

			_it("accepts fullPage option when supported", async () => {
				if (!plugin.capabilities.supportsFullPageScreenshot) return;

				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.screenshot(TASK_ID, {
					fullPage: true,
				});

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
			});
		});

		// ─── Console ─────────────────────────────────────────

		describe("getConsoleMessages()", () => {
			_it("returns a ConsoleMessagesResult with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.getConsoleMessages(TASK_ID);

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");

				if (result.success) {
					expect(Array.isArray(result.messages)).toBe(true);
					for (const msg of result.messages) {
						expect(typeof msg.type).toBe("string");
						expect(typeof msg.text).toBe("string");
					}
				} else {
					expect(result.error).toBeTruthy();
				}
			});
		});

		// ─── ClearConsole ────────────────────────────────────

		describe("clearConsole()", () => {
			_it("does not throw", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				// Should resolve without error
				await expect(plugin.clearConsole(TASK_ID)).resolves.toBeUndefined();
			});
		});

		// ─── Evaluate ────────────────────────────────────────

		describe("evaluate()", () => {
			_it("returns an EvaluateResult with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				if (!plugin.capabilities.supportsJavaScriptEvaluate) {
					return;
				}

				const result = await plugin.evaluate(TASK_ID, "1 + 1");

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");

				if (result.success) {
					// result.result is optional (unknown type) — structural
					// test validates type only, not value
					if (result.result !== undefined) {
						expect(result.result).toBeDefined();
					}
				} else {
					expect(result.error).toBeTruthy();
				}
			});
		});

		// ─── Cookies & storage state ─────────────────────────

		describe("getCookies()", () => {
			_it("returns a CookieResult with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.getCookies(TASK_ID);

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
				expect(Array.isArray(result.cookies)).toBe(true);

				if (result.success) {
					for (const c of result.cookies) {
						expect(typeof c.name).toBe("string");
						expect(typeof c.value).toBe("string");
					}
				} else {
					expect(result.error).toBeTruthy();
				}
			});

			_it("accepts optional urls filter", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.getCookies(TASK_ID, [
					"https://example.com",
				]);

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
				expect(Array.isArray(result.cookies)).toBe(true);
			});
		});

		describe("addCookies()", () => {
			_it("returns a ResultBase with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.addCookies(TASK_ID, [
					{
						name: "test",
						value: "value",
						domain: ".example.com",
						path: "/",
					},
				]);

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
				if (!result.success && !result.error) {
					expect(result.error).toBeTruthy();
				}
			});

			_it("rejects cookies without required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				// Missing domain and path — may fail at Playwright level
				const result = await plugin.addCookies(TASK_ID, [
					{ name: "incomplete", value: "test" },
				]);

				// Either success (Playwright infers domain/path) or error — both are valid
				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
			});
		});

		describe("clearCookies()", () => {
			_it("returns a ResultBase with required fields", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.clearCookies(TASK_ID);

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
			});

			_it("accepts optional filter params", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				const result = await plugin.clearCookies(TASK_ID, {
					name: "test-cookie",
				});

				expect(result).toBeDefined();
				expect(typeof result.success).toBe("boolean");
			});

			// Filter-contract pinning: a name filter removes exactly the named
			// cookie(s) and nothing else (exact, conjunctive, case-sensitive).
			// Requires real jar semantics — skipped for the structural mock.
			if (realBrowser)
				_it("name filter is exact — the other cookie survives", async () => {
					await plugin.navigate("https://example.com/", TASK_ID, 30_000);

					const addResult = await plugin.addCookies(TASK_ID, [
						{ name: "exact-a", value: "a", domain: ".example.com", path: "/" },
						{ name: "exact-b", value: "b", domain: ".example.com", path: "/" },
					]);
					expect(addResult.success).toBe(true);

					const clearResult = await plugin.clearCookies(TASK_ID, {
						name: "exact-a",
					});
					expect(clearResult.success).toBe(true);

					const listResult = await plugin.getCookies(TASK_ID);
					expect(listResult.success).toBe(true);
					const names = (listResult.cookies ?? []).map((c) => c.name);
					expect(names).not.toContain("exact-a");
					expect(names).toContain("exact-b");
				});

			if (realBrowser)
				_it(
					"domain filter is dot-exact — host and subdomain cookies survive",
					async () => {
						// The curated `forget` fan-out sends one exact-triple
						// clearCookies call per match; a dot-blind engine filter
						// would delete the parent domain's and subdomains' cookies
						// from the same jar.
						await plugin.navigate("https://example.com/", TASK_ID, 30_000);

						const addResult = await plugin.addCookies(TASK_ID, [
							{ name: "dot", value: "1", domain: ".example.com", path: "/" },
							{ name: "dot", value: "2", domain: "example.com", path: "/" },
							{
								name: "dot",
								value: "3",
								domain: ".api.example.com",
								path: "/",
							},
						]);
						expect(addResult.success).toBe(true);

						const clearResult = await plugin.clearCookies(TASK_ID, {
							name: "dot",
							domain: ".example.com",
							path: "/",
						});
						expect(clearResult.success).toBe(true);

						const listResult = await plugin.getCookies(TASK_ID);
						expect(listResult.success).toBe(true);
						const domains = (listResult.cookies ?? []).map((c) => c.domain);
						expect(domains).not.toContain(".example.com");
						expect(domains).toContain("example.com");
						expect(domains).toContain(".api.example.com");
					},
				);
		});

		// ─── Cleanup ────────────────────────────────────────

		describe("cleanup()", () => {
			_it("does not throw for an active session", async () => {
				await plugin.navigate("https://example.com/", TASK_ID, 30_000);

				await expect(plugin.cleanup(TASK_ID)).resolves.toBeUndefined();
			});
		});

		// ─── Session liveness probe ─────────────────────

		describe("hasLiveContext()", () => {
			_it("is a synchronous boolean", () => {
				expect(typeof plugin.hasLiveContext("no-such-task")).toBe("boolean");
			});

			_it("is false for an unknown taskId", () => {
				expect(plugin.hasLiveContext("no-such-task")).toBe(false);
			});

			_it(
				"is true after a successful navigate, false after cleanup",
				async () => {
					const nav = await plugin.navigate(
						"https://example.com/",
						TASK_ID,
						30_000,
					);
					if (nav.success) expect(plugin.hasLiveContext(TASK_ID)).toBe(true);
					await plugin.cleanup(TASK_ID);
					expect(plugin.hasLiveContext(TASK_ID)).toBe(false);
				},
			);
		});

		// ─── CleanupAll ──────────────────────────────────────

		describe("cleanupAll()", () => {
			_it("does not throw", async () => {
				await expect(plugin.cleanupAll()).resolves.toBeUndefined();
			});
		});
	});

	// ═══════════════════════════════════════════════════════════
	// Behavioral tests — require realBrowser and an HTTP test server
	// ═══════════════════════════════════════════════════════════

	if (!realBrowser) return;

	describe(`BrowserPlugin behavioral contract — ${name}`, () => {
		let plugin: BrowserPlugin;
		let server: TestServer;

		beforeAll(async () => {
			server = await startTestServer(contractTestHandler);
		});

		afterAll(async () => {
			await server.stop();
		});

		beforeEach(async () => {
			plugin = await createPlugin();
		});

		_afterEach(async () => {
			await plugin.cleanupAll().catch(() => {});
		});

		// ─── Navigate ─────────────────────────────────────────

		describe("navigate() — real pages", () => {
			_it("loads a page and returns correct title", async () => {
				const result = await plugin.navigate(
					`${server.url}/simple`,
					TASK_ID,
					navigateTimeout,
				);

				expect(result.success).toBe(true);
				expect(result.title).toBe("Contract Test — Simple");
				expect(result.url).toContain("/simple");
			});

			_it(
				"returns a snapshot with @e refs for interactive elements",
				async () => {
					const result = await plugin.navigate(
						`${server.url}/interactive`,
						TASK_ID,
						navigateTimeout,
					);

					expect(result.success).toBe(true);
					expect(result.snapshot).toBeTruthy();
					// Interactive page should have at least some elements
					expect(result.elementCount).toBeGreaterThan(0);
				},
			);

			_it("follows redirects", async () => {
				const result = await plugin.navigate(
					server.url,
					TASK_ID,
					navigateTimeout,
				);

				expect(result.success).toBe(true);
				expect(result.url).toContain("/simple");
			});

			_it("handles 404 pages", async () => {
				const result = await plugin.navigate(
					`${server.url}/nonexistent`,
					TASK_ID,
					navigateTimeout,
				);

				// 404 is still a successful page load
				expect(result.success).toBe(true);
				expect(result.title).toBe("Not Found");
			});
		});

		// ─── Click ────────────────────────────────────────────

		describe("click() — real interaction", () => {
			_it(
				"clicks duplicate-named links without strict-mode violation",
				async () => {
					await plugin.navigate(
						`${server.url}/duplicates`,
						TASK_ID,
						navigateTimeout,
					);

					const snap = await plugin.snapshot(TASK_ID);
					expect(snap.success).toBe(true);

					// Extract all link @e refs from the snapshot
					const linkRefs: string[] = [];
					const linkMatches = snap.snapshot.matchAll(/@(e\d+)\s.*?link/g);
					for (const m of linkMatches) {
						linkRefs.push(`@${m[1]!}`);
					}

					expect(linkRefs.length).toBeGreaterThanOrEqual(3);

					// Click each duplicate link in sequence — should not throw strict mode
					// Each link with the same name "Same Link" must be clickable via its @e ref
					for (const ref of linkRefs) {
						const result = await plugin.click(TASK_ID, ref);
						expect(result.success).toBe(true);

						// Navigate back to duplicates page for next click
						await plugin.navigate(
							`${server.url}/duplicates`,
							TASK_ID,
							navigateTimeout,
						);
					}
				},
			);
		});

		it.runIf(navigationSettle)(
			"clicks a link with delayed navigation and returns consistent URL/snapshot",
			async () => {
				await plugin.navigate(
					`${server.url}/slow-nav`,
					TASK_ID,
					navigateTimeout,
				);

				const snap = await plugin.snapshot(TASK_ID);
				expect(snap.success).toBe(true);

				// Find the "Go to Destination" link ref
				const linkMatch = snap.snapshot.match(/@(e\d+).*?link.*?Destination/);
				expect(linkMatch).toBeTruthy();
				const ref = `@${linkMatch![1]!}`;

				const result = await plugin.click(TASK_ID, ref);
				expect(result.success).toBe(true);

				// The redirect commits after a 280ms server-side delay; the
				// settle helper must detect the late-arriving nav and wait for
				// page readiness. URL and snapshot should be consistent.
				expect(result.newUrl).toContain("/slow-nav-destination");
				expect(result.newTitle).toBe("Slow Nav Destination");
				if (result.snapshot) {
					expect(result.snapshot).toContain("Slow Nav Destination");
				}
			},
		);

		// ─── Scroll ──────────────────────────────────────────

		describe("scroll() — real interaction", () => {
			_it("scrolls down on a long page", async () => {
				await plugin.navigate(`${server.url}/scroll`, TASK_ID, navigateTimeout);

				const result = await plugin.scroll(TASK_ID, "down");

				expect(result.success).toBe(true);
			});

			_it("scrolls back up", async () => {
				await plugin.navigate(`${server.url}/scroll`, TASK_ID, navigateTimeout);

				await plugin.scroll(TASK_ID, "down");
				const result = await plugin.scroll(TASK_ID, "up");

				expect(result.success).toBe(true);
			});

			_it("scrolls to the bottom after repeated scrolls", async () => {
				await plugin.navigate(`${server.url}/scroll`, TASK_ID, navigateTimeout);

				let bottomReached = false;
				const MAX_SCROLLS = 100;
				for (let i = 0; i < MAX_SCROLLS; i++) {
					const scroll = await plugin.scroll(TASK_ID, "down");
					expect(scroll.success).toBe(true);

					const evalResult = await plugin.evaluate(
						TASK_ID,
						"document.getElementById('bottom-marker').getBoundingClientRect().top < window.innerHeight",
					);

					if (evalResult.success && evalResult.result === true) {
						bottomReached = true;
						break;
					}
				}

				expect(bottomReached).toBe(true);
			});
		});

		// ─── GoBack ──────────────────────────────────────────

		describe("goBack() — real navigation", () => {
			_it("navigates back to the previous page", async () => {
				// Navigate to page A
				await plugin.navigate(`${server.url}/page-a`, TASK_ID, navigateTimeout);

				// Click a link to navigate to page B (creates browser history entry)
				const snap = await plugin.snapshot(TASK_ID);
				expect(snap.success).toBe(true);

				const linkMatch = snap.snapshot.match(
					/@(e\d+)\b.*?link.*?Go to Page B/,
				);
				expect(linkMatch).toBeTruthy();
				if (!linkMatch) return;

				const ref = `@${linkMatch[1]}`;
				const clickResult = await plugin.click(TASK_ID, ref);
				expect(clickResult.success).toBe(true);

				// Now go back
				const result = await plugin.goBack(TASK_ID);

				expect(result.success).toBe(true);
				if (result.newUrl) {
					expect(result.newUrl).toContain("/page-a");
				}
			});
		});

		// ─── Press ───────────────────────────────────────────

		describe("press() — real interaction", () => {
			_it("presses Enter key", async () => {
				await plugin.navigate(
					`${server.url}/interactive`,
					TASK_ID,
					navigateTimeout,
				);

				const result = await plugin.press(TASK_ID, "Enter");

				expect(result.success).toBe(true);
			});
		});

		// ─── Screenshot ──────────────────────────────────────

		describe("screenshot() — real capture", () => {
			_it("returns a valid JPEG data URI", async () => {
				await plugin.navigate(`${server.url}/simple`, TASK_ID, navigateTimeout);

				const result = await plugin.screenshot(TASK_ID);

				expect(result.success).toBe(true);
				expect(result.dataUri).toMatch(
					/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/,
				);
				// Should have reasonable base64 length (at least a few KB)
				const base64 = result.dataUri.split(",")[1]!;
				expect(base64.length).toBeGreaterThan(100);
			});
		});

		// ─── Console ─────────────────────────────────────────

		describe("console — real capture", () => {
			_it("captures console messages from the page", async () => {
				await plugin.navigate(
					`${server.url}/console`,
					TASK_ID,
					navigateTimeout,
				);

				const result = await plugin.getConsoleMessages(TASK_ID);

				expect(result.success).toBe(true);
				expect(result.messages.length).toBeGreaterThan(0);

				const texts = result.messages.map((m: { text: string }) => m.text);
				expect(
					texts.some((t: string) => t.includes("hello from console")),
				).toBe(true);
			});

			_it("clears console messages", async () => {
				await plugin.navigate(
					`${server.url}/console`,
					TASK_ID,
					navigateTimeout,
				);

				await plugin.clearConsole(TASK_ID);

				const result = await plugin.getConsoleMessages(TASK_ID);
				expect(result.success).toBe(true);
				expect(result.messages).toHaveLength(0);
			});
		});

		// ─── Evaluate ────────────────────────────────────────

		describe("evaluate() — real execution", () => {
			_it("evaluates a JavaScript expression", async () => {
				if (!plugin.capabilities.supportsJavaScriptEvaluate) return;

				await plugin.navigate(`${server.url}/simple`, TASK_ID, navigateTimeout);

				const result = await plugin.evaluate(TASK_ID, "document.title");

				expect(result.success).toBe(true);
				expect(result.result).toBe("Contract Test — Simple");
			});

			_it("evaluates arithmetic", async () => {
				if (!plugin.capabilities.supportsJavaScriptEvaluate) return;

				await plugin.navigate(`${server.url}/simple`, TASK_ID, navigateTimeout);

				const result = await plugin.evaluate(TASK_ID, "2 + 3");

				expect(result.success).toBe(true);
				expect(result.result).toBe(5);
			});

			_it("returns error for invalid expressions", async () => {
				if (!plugin.capabilities.supportsJavaScriptEvaluate) return;

				await plugin.navigate(`${server.url}/simple`, TASK_ID, navigateTimeout);

				const result = await plugin.evaluate(
					TASK_ID,
					"throw new Error('test error')",
				);

				expect(result.success).toBe(false);
				expect(result.error).toBeTruthy();
			});
		});

		// ─── Lifecycle ───────────────────────────────────────

		describe("lifecycle — real sessions", () => {
			_it("creates and cleans up a session", async () => {
				await plugin.navigate(`${server.url}/simple`, TASK_ID, navigateTimeout);

				// Session should be working
				const snap = await plugin.snapshot(TASK_ID);
				expect(snap.success).toBe(true);

				// Cleanup
				await plugin.cleanup(TASK_ID);

				// After cleanup, snapshot should fail
				const afterCleanup = await plugin.snapshot(TASK_ID);
				expect(afterCleanup.success).toBe(false);
			});

			_it("isolates sessions by taskId", async () => {
				const TASK_A = "task-a";
				const TASK_B = "task-b";

				await plugin.navigate(`${server.url}/simple`, TASK_A, navigateTimeout);

				await plugin.navigate(
					`${server.url}/interactive`,
					TASK_B,
					navigateTimeout,
				);

				// Each session should have its own snapshot
				const snapA = await plugin.snapshot(TASK_A);
				const snapB = await plugin.snapshot(TASK_B);

				expect(snapA.success).toBe(true);
				expect(snapB.success).toBe(true);

				// Different pages → different content
				expect(snapA.snapshot).not.toBe(snapB.snapshot);

				// Cleanup
				await plugin.cleanup(TASK_A);
				await plugin.cleanup(TASK_B);
			});
		});

		// ─── Cache survives eval failure (parity invariant) ─

		describe("cache survives eval failure", () => {
			// ponytail: This test asserts a structural invariant — the cache
			// is not invalidated by an eval call, even one that fails.  It does
			// NOT force an actual eval failure (which is engine-dependent and
			// not reproducible in CI without a challenge page).  A passing eval
			// call must not invalidate the cache either — the invariant is that
			// cache-query and eval are independent paths.
			//
			// Full regression guard for the eval-failure class: if navigate
			// populated an N-element a11y tree, the cache-query path works even
			// when the eval path fails (e.g. on Camoufox challenge pages where
			// the main-world context is destroyed).
			_it("cache query works after evaluate call", async () => {
				if (!runCacheSurvivesEvalFailure) return;

				await plugin.navigate(
					`${server.url}/interactive`,
					TASK_ID,
					navigateTimeout,
				);

				// Snapshot → a11y tree populated
				const snap1 = await plugin.snapshot(TASK_ID);
				expect(snap1.success).toBe(true);
				expect(snap1.elementCount).toBeGreaterThan(0);

				// Evaluate (may succeed or fail — not forced). The
				// invariant: an eval call does not invalidate the cache.
				await plugin.evaluate(TASK_ID, "document.title");

				// Re-run snapshot — must still succeed with same content
				const snap2 = await plugin.snapshot(TASK_ID);
				expect(snap2.success).toBe(true);
				expect(snap2.elementCount).toBeGreaterThan(0);
				expect(snap2.snapshot).toBe(snap1.snapshot);
			});
		});
	});
}
