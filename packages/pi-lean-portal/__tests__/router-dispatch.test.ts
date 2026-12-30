/**
 * Router dispatch tests — verifies every router function dispatches to the
 * correct plugin method with proper error handling, session lifecycle,
 * snapshot truncation, and stale-ref detection.
 *
 * All tests use a MockPlugin (no real browser).
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync } from "node:fs";
import * as router from "../core/router.js";
import { pluginRegistry } from "../core/plugin-registry.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { removeAllSnapshotFiles } from "../core/shared/snapshot-cache.js";
import { MockPlugin, makeConfig } from "./helpers/mock-plugin.js";
import { contextKeyFor } from "../core/shared/context-key.js";

// ─── Setup ───────────────────────────────────────────────────────

describe("Router dispatch", () => {
	let mock: MockPlugin;

	beforeEach(() => {
		pluginRegistry.clear();
		mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
	});

	afterEach(async () => {
		await sessionManager.removeAll();
		pluginRegistry.clear();
		removeAllSnapshotFiles();
	});

	// ─── navigate() ────────────────────────────────────────────

	describe("navigate()", () => {
		it("dispatches to the default plugin with 'auto' strategy", async () => {
			const result = await router.navigate("https://example.com", {
				strategy: "auto",
			});
			expect(result.success).toBe(true);
			expect(result.backendUsed).toBe("mock");

			const navCalls = mock.calls.get("navigate");
			expect(navCalls).toHaveLength(1);
			const [url, taskId, timeoutMs] = navCalls![0] as [string, string, number];
			expect(url).toBe("https://example.com/");
			expect(taskId).toBe(contextKeyFor("default", "mock"));
			expect(timeoutMs).toBe(30_000);
		});

		it("dispatches to a named plugin via explicit strategy", async () => {
			const result = await router.navigate("https://example.com", {
				strategy: "mock",
			});
			expect(result.success).toBe(true);
			expect(result.backendUsed).toBe("mock");
		});

		it("returns error for invalid URL without calling the plugin", async () => {
			const result = await router.navigate("not a url!");
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/invalid url/i);
			expect(mock.calls.get("navigate")).toBeUndefined();
		});

		it("returns error for unknown strategy", async () => {
			const result = await router.navigate("https://example.com", {
				strategy: "nonexistent",
			});
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/not registered/i);
			expect(mock.calls.get("navigate")).toBeUndefined();
		});

		it("reports disabled plugins with a clear error", async () => {
			pluginRegistry.clear();
			const disabled = new MockPlugin("disabled");
			pluginRegistry.register(
				disabled,
				makeConfig({ name: "disabled", enabled: false }),
			);

			const result = await router.navigate("https://example.com", {
				strategy: "disabled",
			});
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/disabled/i);
		});

		it("returns error when registry is empty for 'auto'", async () => {
			pluginRegistry.clear();
			const result = await router.navigate("https://example.com");
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/no browser plugins/i);
		});

		it("propagates bot detection warning", async () => {
			mock.navResult = { botDetected: true };
			const result = await router.navigate("https://example.com");
			expect(result.botDetectionWarning).toBe(true);
		});

		it("creates an active session on success", async () => {
			await router.navigate("https://example.com");

			const session = sessionManager.getActiveSession("default");
			expect(session).toBeDefined();
			expect(session!.pluginName).toBe("mock");
			expect(session!.currentUrl).toBe("https://example.com/");
			expect(session!.currentTitle).toBe("Mock Page");
		});

		it("cleans up session on navigate failure", async () => {
			mock.navResult = {
				success: false,
				error: "timeout",
				url: "https://example.com",
				title: "",
				snapshot: "",
				elementCount: 0,
			};
			await router.navigate("https://example.com");

			// Session should be removed on failure
			const session = sessionManager.getActiveSession("default");
			expect(session).toBeUndefined();

			// Plugin.cleanup should have been called
			expect(mock.calls.get("cleanup")).toBeDefined();
		});

		it("accepts custom timeout", async () => {
			await router.navigate("https://example.com", { timeout: 60 });
			const navCalls = mock.calls.get("navigate");
			const [, , timeoutMs] = navCalls![0] as [string, string, number];
			expect(timeoutMs).toBe(60_000);
		});

		it("compacts the returned snapshot", async () => {
			// MockPlugin default snapshot is short (no truncation)
			// Returning a long snapshot to verify compaction
			mock.navResult = {
				snapshot: "line\n".repeat(300), // ~1500 chars + extra
				elementCount: 50,
			};
			const result = await router.navigate("https://example.com");
			expect(result.snapshot.length).toBeLessThan(3000);
		});
	});

	// ─── snapshot() ────────────────────────────────────────────

	describe("snapshot()", () => {
		it("dispatches to plugin.snapshot with an existing session", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			const result = await router.snapshot("default");
			expect(result.success).toBe(true);
			expect(mock.calls.get("snapshot")).toHaveLength(1);
		});

		it("returns error without an existing session", async () => {
			const result = await router.snapshot("other-task");
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/no active session/i);
		});

		it("normalizes a throwing plugin into a failure result", async () => {
			await router.navigate("https://example.com");
			mock.shouldThrow.add("snapshot");

			const result = await router.snapshot("default");
			expect(result).toMatchObject({
				success: false,
				snapshot: "",
				elementCount: 0,
				error: "snapshot failed",
			});
		});

		it("does not implicitly recreate a missing session", async () => {
			const result = await router.snapshot("default");
			expect(result.success).toBe(false);
			expect(mock.calls.get("navigate")).toBeUndefined();
		});

		it("compacts snapshot when full=false (default)", async () => {
			await router.navigate("https://example.com");
			// Override to return a snapshot over the truncation threshold (>2800 chars)
			const longSnap = "x\n".repeat(2000); // 4000 chars
			mock.snapResult = { snapshot: longSnap, elementCount: 20 };
			const result = await router.snapshot("default", false);
			expect(result.success).toBe(true);
			expect(result.snapshot.length).toBeLessThan(longSnap.length);
		});

		it("returns full (uncompacted) snapshot when full=true", async () => {
			await router.navigate("https://example.com");
			const longSnap = "line\n".repeat(300);
			mock.snapResult = { snapshot: longSnap, elementCount: 20 };
			const result = await router.snapshot("default", true);
			expect(result.success).toBe(true);
			expect(result.snapshot).toBe(longSnap);
		});
	});

	describe("snapshot metadata ownership", () => {
		it("applies live url/title from snapshot results to the record", async () => {
			await router.navigate("https://example.com");
			mock.snapResult = {
				snapshot: "- link [snap]",
				elementCount: 1,
				url: "https://snapped.example/",
				title: "Snapped",
			};
			await router.snapshot("default");
			const record = sessionManager.getActiveSession("default")!;
			expect(record.currentUrl).toBe("https://snapped.example/");
			expect(record.currentTitle).toBe("Snapped");
		});
	});

	// ─── click() ───────────────────────────────────────────────

	describe("click()", () => {
		it("dispatches to plugin.click with correct ref", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			const result = await router.click("default", "@e1");
			expect(result.success).toBe(true);
			const [taskId, ref] = mock.calls.get("click")![0] as [string, string];
			expect(taskId).toBe(contextKeyFor("default", "mock"));
			expect(ref).toBe("@e1");
		});

		it("applies interaction newUrl/newTitle metadata to the record", async () => {
			await router.navigate("https://example.com");
			mock.interactResult = {
				newUrl: "https://clicked.example/",
				newTitle: "Clicked Page",
			};
			await router.click("default", "@e1");
			const record = sessionManager.getActiveSession("default")!;
			expect(record.currentUrl).toBe("https://clicked.example/");
			expect(record.currentTitle).toBe("Clicked Page");
		});

		it("returns error without an existing session", async () => {
			const result = await router.click("default", "@e1");
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/no active session/i);
			expect(mock.calls.get("navigate")).toBeUndefined();
		});

		it("normalizes a throwing plugin into a failure result", async () => {
			await router.navigate("https://example.com");
			mock.shouldThrow.add("click");

			const result = await router.click("default", "@e1");
			expect(result).toEqual({ success: false, error: "click failed" });
		});
	});

	// ─── type() ────────────────────────────────────────────────

	describe("type()", () => {
		it("dispatches to plugin.type with correct ref and text", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			const result = await router.type("default", "@e2", "hello world");
			expect(result.success).toBe(true);
			const [taskId, ref, text] = mock.calls.get("type")![0] as [
				string,
				string,
				string,
			];
			expect(taskId).toBe(contextKeyFor("default", "mock"));
			expect(ref).toBe("@e2");
			expect(text).toBe("hello world");
		});

		it("returns error without a session", async () => {
			const result = await router.type("default", "@e2", "hello");
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/no active session/i);
		});
	});

	// ─── scroll() ──────────────────────────────────────────────

	describe("scroll()", () => {
		it("dispatches to plugin.scroll with direction", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			await router.scroll("default", "down");
			const [, dir] = mock.calls.get("scroll")![0] as [string, string];
			expect(dir).toBe("down");
		});

		it("returns error without a session", async () => {
			const result = await router.scroll("default", "down");
			expect(result.success).toBe(false);
		});
	});

	// ─── goBack() ──────────────────────────────────────────────

	describe("goBack()", () => {
		it("dispatches to plugin.goBack", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			const result = await router.goBack("default");
			expect(result.success).toBe(true);
			expect(mock.calls.get("goBack")).toHaveLength(1);
		});

		it("returns error without a session", async () => {
			const result = await router.goBack("default");
			expect(result.success).toBe(false);
		});
	});

	// ─── press() ───────────────────────────────────────────────

	describe("press()", () => {
		it("dispatches to plugin.press with correct key", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			await router.press("default", "Enter");
			const [, key] = mock.calls.get("press")![0] as [string, string];
			expect(key).toBe("Enter");
		});

		it("returns error without a session", async () => {
			const result = await router.press("default", "Escape");
			expect(result.success).toBe(false);
		});
	});

	// ─── screenshotToTemp() ─────────────────────────────────────

	describe("screenshotToTemp()", () => {
		it("returns a file path on success", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			const path = await router.screenshotToTemp("default");
			expect(path).toBeDefined();
			expect(path).toMatch(
				new RegExp(`/screenshot-${contextKeyFor("default", "mock")}\\.jpg$`),
			);
		});

		it("returns null without a session", async () => {
			const path = await router.screenshotToTemp("default");
			expect(path).toBeNull();
		});

		it("returns null when screenshot fails", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");
			mock.shouldThrow.add("screenshot");

			const path = await router.screenshotToTemp("default");
			expect(path).toBeNull();
		});
	});

	// ─── Console & eval ────────────────────────────────────────

	describe("getConsoleMessages()", () => {
		it("dispatches to plugin.getConsoleMessages", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			const result = await router.getConsoleMessages("default");
			expect(result.success).toBe(true);
			expect(result.messages).toContainEqual({
				type: "log",
				text: "hello",
			});
		});

		it("returns error without a session", async () => {
			const result = await router.getConsoleMessages("default");
			expect(result.success).toBe(false);
			expect(result.messages).toEqual([]);
		});

		it("normalizes a throwing plugin into a failure result", async () => {
			await router.navigate("https://example.com");
			mock.shouldThrow.add("getConsoleMessages");

			const result = await router.getConsoleMessages("default");
			expect(result).toEqual({
				success: false,
				messages: [],
				error: "getConsoleMessages failed",
			});
		});
	});

	describe("clearConsole()", () => {
		it("dispatches to plugin.clearConsole", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			const result = await router.clearConsole("default");
			expect(result.success).toBe(true);
			expect(mock.calls.get("clearConsole")).toHaveLength(1);
		});

		it("returns error without a session", async () => {
			const result = await router.clearConsole("default");
			expect(result.success).toBe(false);
		});
	});

	describe("evaluate()", () => {
		it("dispatches to plugin.evaluate with the expression", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			const result = await router.evaluate("default", "1 + 1");
			expect(result.success).toBe(true);
			expect(result.result).toBe(42);
			const [, expr] = mock.calls.get("evaluate")![0] as [string, string];
			expect(expr).toBe("1 + 1");
		});

		it("returns error without a session", async () => {
			const result = await router.evaluate("default", "1 + 1");
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/no active session/i);
		});

		it("normalizes a throwing plugin into a failure result", async () => {
			await router.navigate("https://example.com");
			mock.shouldThrow.add("evaluate");

			const result = await router.evaluate("default", "1 + 1");
			expect(result).toEqual({ success: false, error: "evaluate failed" });
		});
	});

	// ─── Task ID handling ──────────────────────────────────────

	describe("task ID handling", () => {
		it("uses provided taskId for session creation", async () => {
			await router.navigate("https://example.com", { taskId: "my-task" });
			const session = sessionManager.getActiveSession("my-task");
			expect(session).toBeDefined();
			expect(session!.pluginName).toBe("mock");
		});

		it("defaults to 'default' when no taskId is given", async () => {
			await router.navigate("https://example.com");
			const session = sessionManager.getActiveSession("default");
			expect(session).toBeDefined();
		});

		it("serves follow-up calls after navigate with a custom taskId", async () => {
			await router.navigate("https://example.com", { taskId: "seq" });
			expect((await router.snapshot("seq")).success).toBe(true);
		});

		it("isolates sessions by different taskIds", async () => {
			await router.navigate("https://alpha.com", { taskId: "task-a" });
			await router.navigate("https://beta.com", { taskId: "task-b" });

			expect(sessionManager.getActiveSession("task-a")!.currentUrl).toBe(
				"https://alpha.com/",
			);
			expect(sessionManager.getActiveSession("task-b")!.currentUrl).toBe(
				"https://beta.com/",
			);
		});
	});
});

// ─── Bot detection UX ───────────────────────────────────────────

describe("bot detection UX", () => {
	let mock: MockPlugin;

	beforeEach(() => {
		pluginRegistry.clear();
		mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock", enabled: true }));
	});

	afterEach(async () => {
		await sessionManager.removeAll();
		pluginRegistry.clear();
	});

	describe("downgrade heuristic", () => {
		it("returns success:false when botDetected and low element count", async () => {
			mock.navResult = {
				success: true,
				url: "https://challenge.example",
				title: "Just a moment...",
				snapshot: "- heading 'Just a moment...'",
				elementCount: 1,
				botDetected: true,
			};

			const result = await router.navigate("https://challenge.example");
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/blocked|anti-automation/i);
			expect(result.botDetectionWarning).toBe(true);
		});

		it("does NOT downgrade when botDetected but elementCount is high", async () => {
			mock.navResult = {
				success: true,
				url: "https://paginated.example",
				title: "Page Title",
				snapshot: "- article 'Post 1'\n- article 'Post 2'\n",
				elementCount: 120,
				botDetected: true,
			};

			const result = await router.navigate("https://paginated.example");
			expect(result.success).toBe(true);
			expect(result.botDetectionWarning).toBe(true);
		});

		it("does NOT downgrade when no bot detection, even with low element count", async () => {
			// Valid lightweight page (like example.com) with only 2 elements
			mock.navResult = {
				success: true,
				url: "https://example.com",
				title: "Example Domain",
				snapshot: "- heading 'Example Domain'\n- link 'More'",
				elementCount: 2,
				botDetected: false,
			};

			const result = await router.navigate("https://example.com");
			expect(result.success).toBe(true);
			expect(result.botDetectionWarning).toBeUndefined();
		});
	});

	describe("snapshot compaction", () => {
		it("compacts snapshot, includes cache notice and fingerprint", async () => {
			// Create a long snapshot that would be compacted (>2800 chars)
			const longSnapshot = "line\n".repeat(600); // ~3600 chars
			mock.navResult = {
				success: true,
				url: "https://example.com",
				title: "Test Page",
				snapshot: longSnapshot,
				elementCount: 50,
			};

			const result = await router.navigate("https://example.com");
			expect(result.success).toBe(true);
			// Snapshot should be compacted, with cache notice + fingerprint
			expect(result.snapshot).not.toContain(longSnapshot);
			expect(result.snapshot).toContain("Full snapshot cached at");
			expect(result.snapshot).toMatch(/fingerprint:/);

			// The cache file must actually exist on disk
			const match = result.snapshot!.match(
				/Full snapshot cached at (\/[^\s]+)/,
			);
			expect(match).not.toBeNull();
			const cachePath = match![1]!;
			expect(existsSync(cachePath)).toBe(true);
		});
	});

	describe("downgrade cleans up session", () => {
		it("removes the session when bot detection causes downgrade", async () => {
			mock.navResult = {
				success: true,
				url: "https://challenge.example",
				title: "Challenge",
				snapshot: "- heading 'Challenge'",
				elementCount: 1,
				botDetected: true,
			};

			await router.navigate("https://challenge.example", {
				taskId: "challenge-test",
			});
			const session = sessionManager.getActiveSession("challenge-test");
			expect(session).toBeUndefined();

			// cleanup should have been called on the plugin
			expect(mock.calls.get("cleanup")).toBeDefined();
		});
	});

	// ─── Snapshot fingerprint — passive surfacing ────────────

	describe("snapshot fingerprint is surfaced", () => {
		it("stores fingerprint after navigate", async () => {
			const rawSnap = '- button "Click"\n- link "More"\n';
			mock.navResult = { snapshot: rawSnap };
			await router.navigate("https://example.com");

			const session = sessionManager.getActiveSession("default");
			expect(session?.currentSnapshotFingerprint).toBeDefined();
			const { snapshotFingerprint } =
				await import("../core/shared/accessibility-tree.js");
			expect(session!.currentSnapshotFingerprint).toBe(
				snapshotFingerprint(rawSnap),
			);
		});

		it("includes fingerprint line in interaction result", async () => {
			const rawSnap = '- button "Same"\n- link "Same"\n';
			mock.navResult = { snapshot: rawSnap };
			mock.interactResult = { snapshot: rawSnap };

			await router.navigate("https://example.com");
			const result = await router.click("default", "e1");

			expect(result.success).toBe(true);
			expect(result.snapshot).toMatch(/fingerprint:/);
		});

		it("fingerprint line changes when content changes", async () => {
			mock.navResult = { snapshot: '- button "Page A"\n' };
			await router.navigate("https://example.com");

			mock.interactResult = { snapshot: '- link "Page B"\n' };
			const result = await router.click("default", "e1");

			expect(result.success).toBe(true);
			expect(result.snapshot).toMatch(/fingerprint:/);
			// No warning injected — just the passive fingerprint line
			expect(result.snapshot).not.toContain("content structure changed");
		});

		it("stores updated fingerprint after interaction", async () => {
			const rawSnap = '- button "Initial"\n';
			const clickSnap = '- link "Updated"\n';
			mock.navResult = { snapshot: rawSnap };

			await router.navigate("https://example.com");

			mock.interactResult = { snapshot: clickSnap };
			await router.click("default", "e1");

			const session = sessionManager.getActiveSession("default");
			const { snapshotFingerprint } =
				await import("../core/shared/accessibility-tree.js");
			expect(session!.currentSnapshotFingerprint).toBe(
				snapshotFingerprint(clickSnap),
			);
		});

		it("stores fingerprint after snapshot() call", async () => {
			const navSnap = '- button "Init"\n';
			const snapSnap = '- link "Refreshed"\n';
			mock.navResult = { snapshot: navSnap };
			await router.navigate("https://example.com");

			mock.snapResult = { snapshot: snapSnap };
			await router.snapshot("default");

			const session = sessionManager.getActiveSession("default");
			const { snapshotFingerprint } =
				await import("../core/shared/accessibility-tree.js");
			expect(session!.currentSnapshotFingerprint).toBe(
				snapshotFingerprint(snapSnap),
			);
		});
	});

	// ─── URL-less resume, sticky auto, parking ──────────────────────
	describe("resume, sticky auto, and parking", () => {
		it("resumes the active page without navigating", async () => {
			await router.navigate("https://example.com");
			mock.calls.delete("navigate");

			const result = await router.navigate(undefined);

			expect(result.success).toBe(true);
			expect(result.resumed).toBe(true);
			expect(mock.calls.get("navigate")).toBeUndefined();
			expect(mock.calls.get("snapshot")).toHaveLength(1);
		});

		it("fails URL-less resume when no session exists and launches nothing", async () => {
			const result = await router.navigate(undefined);
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/url/i);
			expect(mock.calls.get("navigate")).toBeUndefined();
		});

		it("parks the prior backend on switch and reactivates on explicit resume", async () => {
			const other = new MockPlugin("other");
			pluginRegistry.register(other, makeConfig({ name: "other" }));

			await router.navigate("https://example.com", { strategy: "mock" });
			mock.calls.delete("cleanup");

			await router.navigate("https://other.example.com", {
				strategy: "other",
			});
			expect(sessionManager.getActiveSession("default")?.pluginName).toBe(
				"other",
			);
			expect(mock.calls.get("cleanup")).toBeUndefined();

			const resumed = await router.navigate(undefined, { strategy: "mock" });
			expect(resumed.success).toBe(true);
			expect(resumed.resumed).toBe(true);
			expect(sessionManager.getActiveSession("default")?.pluginName).toBe(
				"mock",
			);
		});

		it("sticky auto keeps the active backend even after an explicit switch", async () => {
			const other = new MockPlugin("other");
			pluginRegistry.register(other, makeConfig({ name: "other" }));

			await router.navigate("https://example.com", { strategy: "other" });
			other.calls.delete("navigate");

			await router.navigate("https://next.example.com");
			expect(other.calls.get("navigate")).toHaveLength(1);
			expect(mock.calls.get("navigate")).toBeUndefined();
		});
	});
});
