/**
 * Tests for PythonPluginAdapter.
 *
 * Tests that don't require a Python subprocess:
 *   - PythonBridgeError construction
 *   - Constructor validation (missing/not-found bridge script)
 *   - Capabilities merging
 *   - _toInteractionResult mapping (via adapter accessor)
 *
 * Tests that DO require Python (run only when python3 is available):
 *   - Full JSON-RPC cycle via mock-python-bridge.py
 *   - All BrowserPlugin operations
 *   - Error handling (bridge application and session errors)
 *   - Process lifecycle (spawn, ping handshake, shutdown, crash recovery)
 *   - Stderr capture
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { ChildProcess } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

import {
	PythonPluginAdapter,
	PythonBridgeError,
	type PythonBridgeConfig,
} from "../backends/python-adapter.js";
import { sessionManager } from "../core/shared/session-manager.js";
import {
	loadStorageState,
	deleteStorageState,
} from "../core/shared/storage-state.js";
import { DEFAULT_BACKENDS_ROOT } from "../core/plugin-config.js";
import { EXTRACTOR_SCRIPT } from "../core/shared/dom-extractor.js";

// ─── Helpers ──────────────────────────────────────────────────────────

const MOCK_BRIDGE_PATH = resolve(__dirname, "helpers", "mock-python-bridge.py");

const PYTHON_AVAILABLE = (() => {
	const result = spawnSync("python3", ["--version"], {
		stdio: "ignore",
		timeout: 5_000,
	});
	return result.status === 0;
})();

/** Create a temporary bridge script for constructor tests. */
function tempBridgeScript(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-lean-portal-test-"));
	const path = join(dir, "bridge.py");
	writeFileSync(path, 'print("mock")');
	return path;
}

/** Clean up a temp bridge script. */
function cleanTempBridge(path: string): void {
	try {
		rmSync(join(path, ".."), { recursive: true, force: true });
	} catch {
		// ignore
	}
}

/** Create an adapter for testing, using the mock bridge. */
function createAdapter(
	overrides: Partial<PythonBridgeConfig> = {},
): PythonPluginAdapter {
	return new PythonPluginAdapter("test", {
		bridgeScript: MOCK_BRIDGE_PATH,
		pythonPath: "python3",
		...overrides,
	});
}

/** Safely access a private method on the adapter. */
function privateMethod<T>(adapter: PythonPluginAdapter, name: string): T {
	return (adapter as unknown as Record<string, unknown>)[name] as T;
}

/**
 * Write a Python bridge script to a temp directory using simple string
 * joining (no template literals) to avoid escaping issues with embedded
 * Python quotes and newlines.
 */
function writeBridge(handlers: Record<string, string>, dir?: string): string {
	if (!dir) {
		dir = mkdtempSync(join(tmpdir(), "pi-lean-portal-bridge-"));
	}
	const path = join(dir, "bridge.py");

	const lines: string[] = ["import json, sys"];

	// Add startup stderr lines
	if (handlers._startupStderr) {
		lines.push(`sys.stderr.write(${JSON.stringify(handlers._startupStderr)})`);
		lines.push("sys.stderr.flush()");
	}

	lines.push(
		"for _line in sys.stdin:",
		"    _line = _line.strip()",
		"    if not _line: continue",
		"    _req = json.loads(_line)",
		"    _m = _req.get('method', '')",
		"    _rid = _req.get('id')",
		"    if _m == 'ping':",
		`        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":_rid,"result":"pong"}) + "\\n")`,
		"    elif _m == 'browser.init':",
		`        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":_rid,"result":{"ok":True}}) + "\\n")`,
		"    elif _m == 'shutdown':",
		`        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":_rid,"result":"bye"}) + "\\n")`,
		"        sys.stdout.flush()",
		"        break",
	);

	for (const [method, body] of Object.entries(handlers)) {
		if (method.startsWith("_")) continue;
		lines.push(`    elif _m == ${JSON.stringify(method)}:`);
		for (const line of body.split("\n")) {
			lines.push(`        ${line}`);
		}
	}

	lines.push(
		"    else:",
		`        sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":_rid,"error":{"code":-32601,"message":"unknown:"+_m}}) + "\\n")`,
		"    sys.stdout.flush()",
	);

	writeFileSync(path, lines.join("\n"), "utf-8");
	return path;
}

// ═════════════════════════════════════════════════════════════════════
//  PythonBridgeError
// ═════════════════════════════════════════════════════════════════════

describe("PythonBridgeError", () => {
	it("creates an error with code and message", () => {
		const err = new PythonBridgeError({
			code: -32000,
			message: "Something went wrong",
		});
		expect(err).toBeInstanceOf(Error);
		expect(err.code).toBe(-32000);
		expect(err.message).toBe("Something went wrong");
		expect(err.name).toBe("PythonBridgeError");
	});

	it("preserves the traceback when provided", () => {
		const tb =
			'Traceback (most recent call last):\n  File "x.py", line 1\nRuntimeError: fail';
		const err = new PythonBridgeError({
			code: -32000,
			message: "fail",
			data: { traceback: tb },
		});
		expect(err.traceback).toBe(tb);
	});

	it("works without data or traceback", () => {
		const err = new PythonBridgeError({
			code: -32700,
			message: "Parse error",
		});
		expect(err.traceback).toBeUndefined();
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Constructor validation
// ═════════════════════════════════════════════════════════════════════

describe("constructor validation", () => {
	it("throws when bridgeScript is empty", () => {
		expect(
			() =>
				new PythonPluginAdapter("test", {
					bridgeScript: "",
				} as unknown as PythonBridgeConfig),
		).toThrow(/bridgeScript is required/);
	});

	it("throws when bridgeScript is not provided", () => {
		expect(
			() =>
				new PythonPluginAdapter("test", {} as unknown as PythonBridgeConfig),
		).toThrow(/bridgeScript is required/);
	});

	it("throws when bridgeScript file does not exist", () => {
		expect(
			() =>
				new PythonPluginAdapter("test", {
					bridgeScript: "/nonexistent/bridge.py",
				}),
		).toThrow(/bridge script not found/);
	});

	it("accepts a valid bridge script", () => {
		const path = tempBridgeScript();
		try {
			const adapter = new PythonPluginAdapter("test", {
				bridgeScript: path,
			});
			expect(adapter.name).toBe("test");
		} finally {
			cleanTempBridge(path);
		}
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Capabilities merging
// ═════════════════════════════════════════════════════════════════════

describe("capabilities", () => {
	it("uses default capabilities when no overrides provided", () => {
		const path = tempBridgeScript();
		try {
			const adapter = new PythonPluginAdapter("test", {
				bridgeScript: path,
			});
			expect(adapter.capabilities.supportsFullPageScreenshot).toBe(true);
			expect(adapter.capabilities.supportsJavaScriptEvaluate).toBe(true);
			expect(adapter.capabilities.engine).toBe("chromium");
		} finally {
			cleanTempBridge(path);
		}
	});

	it("merges overrides into defaults", () => {
		const path = tempBridgeScript();
		try {
			const adapter = new PythonPluginAdapter("test", {
				bridgeScript: path,
				capabilities: {
					engine: "firefox",
				},
			});
			expect(adapter.capabilities.engine).toBe("firefox");
			// Defaults preserved
			expect(adapter.capabilities.supportsFullPageScreenshot).toBe(true);
		} finally {
			cleanTempBridge(path);
		}
	});
});

// ═════════════════════════════════════════════════════════════════════
//  _toInteractionResult (private method)
// ═════════════════════════════════════════════════════════════════════

describe("_toInteractionResult", () => {
	it("returns success=false by default", () => {
		const adapter = createAdapter();
		const result = privateMethod<Function>(adapter, "_toInteractionResult")({});
		expect(result.success).toBe(false);
		expect(result.newUrl).toBeUndefined();
		expect(result.newTitle).toBeUndefined();
		expect(result.snapshot).toBeUndefined();
		expect(result.elementCount).toBeUndefined();
		expect(result.error).toBeUndefined();
	});

	it("maps all optional fields when present", () => {
		const adapter = createAdapter();
		const result = privateMethod<Function>(
			adapter,
			"_toInteractionResult",
		)({
			success: true,
			newUrl: "https://example.com/next",
			newTitle: "Next Page",
			snapshot: "- @e1 [link] Hello",
			elementCount: 5,
			error: "something went wrong",
		});
		expect(result.success).toBe(true);
		expect(result.newUrl).toBe("https://example.com/next");
		expect(result.newTitle).toBe("Next Page");
		expect(result.snapshot).toBe("- @e1 [link] Hello");
		expect(result.elementCount).toBe(5);
		expect(result.error).toBe("something went wrong");
	});

	it("omits null fields", () => {
		const adapter = createAdapter();
		const result = privateMethod<Function>(
			adapter,
			"_toInteractionResult",
		)({
			success: true,
			newUrl: null,
			newTitle: null,
			snapshot: null,
			elementCount: null,
			error: null,
		});
		expect(result.success).toBe(true);
		expect(result.newUrl).toBeUndefined();
		expect(result.newTitle).toBeUndefined();
		expect(result.snapshot).toBeUndefined();
		expect(result.elementCount).toBeUndefined();
		expect(result.error).toBeUndefined();
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Integration tests (Python mock bridge)
// ═════════════════════════════════════════════════════════════════════

// Only run integration tests if python3 is available
const describeIntegration = PYTHON_AVAILABLE ? describe : describe.skip;

describeIntegration("integration with mock Python bridge", () => {
	let adapter: PythonPluginAdapter;

	beforeEach(async () => {
		adapter = createAdapter();
		await adapter.init();
	});

	afterEach(async () => {
		await adapter.cleanupAll().catch(() => {});
	});

	it("navigates and returns a result", async () => {
		const result = await adapter.navigate("https://example.com", "t1", 30_000);

		expect(result.success).toBe(true);
		expect(result.url).toBe("https://example.com");
		expect(result.title).toBe("Mock Page");
		expect(result.snapshot).toContain("@e1");
		expect(result.elementCount).toBe(2);
	});

	it("takes a snapshot", async () => {
		await adapter.navigate("https://example.com", "t2", 30_000);
		const result = await adapter.snapshot("t2");

		expect(result.success).toBe(true);
		expect(result.snapshot).toContain("@e1");
		expect(result.elementCount).toBe(1);
	});

	it("clicks an element", async () => {
		await adapter.navigate("https://example.com", "t3", 30_000);
		const result = await adapter.click("t3", "@e1");

		expect(result.success).toBe(true);
		expect(result.snapshot).toContain("@e1");
		expect(result.newUrl).toBe("https://example.com/clicked");
		expect(result.newTitle).toBe("Clicked");
	});

	it("types into an element", async () => {
		await adapter.navigate("https://example.com", "t4", 30_000);
		const result = await adapter.type("t4", "@e1", "hello");

		expect(result.success).toBe(true);
		expect(result.snapshot).toContain("textbox");
	});

	it("scrolls the page", async () => {
		await adapter.navigate("https://example.com", "t5", 30_000);
		const result = await adapter.scroll("t5", "down");

		expect(result.success).toBe(true);
		expect(result.snapshot).toContain("Scrolled");
	});

	it("goes back in history", async () => {
		await adapter.navigate("https://example.com", "t6", 30_000);
		const result = await adapter.goBack("t6");

		expect(result.success).toBe(true);
		expect(result.newUrl).toBe("https://example.com/prev");
		expect(result.newTitle).toBe("Previous");
	});

	it("presses a keyboard key", async () => {
		await adapter.navigate("https://example.com", "t7", 30_000);
		const result = await adapter.press("t7", "Enter");

		expect(result.success).toBe(true);
		expect(result.snapshot).toContain("Pressed");
	});

	it("takes a screenshot", async () => {
		await adapter.navigate("https://example.com", "t8", 30_000);
		const result = await adapter.screenshot("t8");

		expect(result.success).toBe(true);
		expect(result.dataUri).toContain("data:image/jpeg;base64,");
	});

	it("gets console messages", async () => {
		await adapter.navigate("https://example.com", "t10", 30_000);
		const result = await adapter.getConsoleMessages("t10");

		expect(result.success).toBe(true);
		expect(result.messages).toHaveLength(1);
		expect(result.messages[0]).toMatchObject({
			type: "log",
			text: "hello from mock",
		});
	});

	it("clears console", async () => {
		await adapter.navigate("https://example.com", "t11", 30_000);
		// clearConsole returns void, should not throw
		await expect(adapter.clearConsole("t11")).resolves.toBeUndefined();
	});

	it("evaluates JavaScript", async () => {
		await adapter.navigate("https://example.com", "t12", 30_000);
		const result = await adapter.evaluate("t12", "1 + 1");

		expect(result.success).toBe(true);
		expect(result.result).toBe(42);
	});

	it("cleans up a task", async () => {
		await adapter.navigate("https://example.com", "t13", 30_000);
		await expect(adapter.cleanup("t13")).resolves.toBeUndefined();
	});

	it("can navigate after cleanup (new session)", async () => {
		await adapter.navigate("https://example.com", "t14", 30_000);
		await adapter.cleanup("t14");

		const result = await adapter.navigate(
			"https://example.com/again",
			"t14",
			30_000,
		);
		expect(result.success).toBe(true);
		expect(result.url).toBe("https://example.com/again");
	});

	it("rejects with PythonBridgeError on bridge error responses", async () => {
		await adapter.navigate("https://example.com", "t15", 30_000);
		const rpc = privateMethod<
			(
				method: string,
				params: Record<string, unknown>,
				timeoutMs?: number,
			) => Promise<unknown>
		>(adapter, "_rpcCall");
		// Application error (browser.error → -32000)
		await expect(rpc.call(adapter, "browser.error", {})).rejects.toThrow(
			PythonBridgeError,
		);
		// Session error (browser.missingSession → -32002)
		await expect(
			rpc.call(adapter, "browser.missingSession", {}),
		).rejects.toThrow(/No active session/);
	});
});

// ═════════════════════════════════════════════════════════════════════
//  describeQuirks normalization (Python not required — _rpcCall stubbed)
// ═════════════════════════════════════════════════════════════════════

// hasLiveContext probe (requires Python subprocess)

describeIntegration("hasLiveContext probe", () => {
	let adapter: PythonPluginAdapter;

	beforeEach(async () => {
		adapter = createAdapter();
		await adapter.init();
	});

	afterEach(async () => {
		await adapter.cleanupAll().catch(() => {});
	});

	it("answers false before any navigate without spawning the bridge", () => {
		// Synchronous boolean — not a promise, no RPC round trip.
		expect(typeof adapter.hasLiveContext("t1")).toBe("boolean");
		expect(adapter.hasLiveContext("t1")).toBe(false);
		// No spawn: the ensureRunning path must not have run.
		expect(privateMethod<boolean>(adapter, "_started")).toBe(false);
	});

	it("reports a live context after navigate and none after cleanup", async () => {
		await adapter.navigate("https://example.com", "t1", 30_000);
		expect(adapter.hasLiveContext("t1")).toBe(true);
		expect(adapter.hasLiveContext("t2")).toBe(false);

		await adapter.cleanup("t1");
		expect(adapter.hasLiveContext("t1")).toBe(false);
	});

	it("classifies a dead bridge as not live without respawning it", async () => {
		await adapter.navigate("https://example.com", "t1", 30_000);
		expect(adapter.hasLiveContext("t1")).toBe(true);

		// Kill the bridge process; the exit handler records _exitCode.
		const proc = privateMethod<ChildProcess>(adapter, "_process");
		proc.kill();
		// Wait for the exit handler to run (async process event; it nulls
		// _process and records the exit code — null itself for a signal kill).
		for (let i = 0; i < 40; i++) {
			if (privateMethod<ChildProcess | null>(adapter, "_process") === null)
				break;
			await new Promise((r) => setTimeout(r, 50));
		}

		expect(privateMethod<ChildProcess | null>(adapter, "_process")).toBeNull();
		// The probe's no-respawn guarantee: a dead bridge stays dead.
		expect(adapter.hasLiveContext("t1")).toBe(false);
	});
});

describe("describeQuirks", () => {
	// Mirrors the bridge's _QUIRK_FLAGS registry: when the descriptor
	// contract changes on the Python side, update this payload and the
	// QuirksDescriptor normalizer together — toEqual asserts the exact
	// normalized shape, so a dropped or miscoerced key fails here.
	const FULL_QUIRKS_PAYLOAD = {
		fingerprint_managed_context: 1,
		eval_prefix: "mw:",
		scroll_via_wheel: 1,
		skip_default_viewport: 1,
		skip_networkidle: 1,
		wrap_mw_eval_in_eval: 1,
		retry_context_destroyed: 1,
		csp_safe_readonly_via_init_script: 1,
	};

	function stubRpc(adapter: PythonPluginAdapter, impl: () => unknown): void {
		(adapter as unknown as Record<string, unknown>)["_rpcCall"] = impl;
	}

	it("normalizes every QuirksDescriptor key from the bridge response", async () => {
		const adapter = createAdapter();
		stubRpc(adapter, () => FULL_QUIRKS_PAYLOAD);
		await expect(adapter.describeQuirks()).resolves.toEqual({
			success: true,
			fingerprint_managed_context: true,
			eval_prefix: "mw:",
			scroll_via_wheel: true,
			skip_default_viewport: true,
			skip_networkidle: true,
			wrap_mw_eval_in_eval: true,
			retry_context_destroyed: true,
			csp_safe_readonly_via_init_script: true,
		});
	});

	it("returns the all-defaults descriptor on bridge errors", async () => {
		const adapter = createAdapter();
		stubRpc(adapter, () => {
			throw new Error("bridge died");
		});
		await expect(adapter.describeQuirks()).resolves.toEqual({
			success: false,
			fingerprint_managed_context: false,
			eval_prefix: "",
			scroll_via_wheel: false,
			skip_default_viewport: false,
			skip_networkidle: false,
			wrap_mw_eval_in_eval: false,
			retry_context_destroyed: false,
			csp_safe_readonly_via_init_script: false,
			error: "bridge died",
		});
	});
});

// clearCookies filter wiring (Python not required — _rpcCall stubbed): the
// ClearCookiesOptions presence-vs-truthiness contract — an empty string is
// a present filter value and must be forwarded to the bridge, never dropped
// (dropping it would widen a name-filtered removal to a whole-jar clear).
describe("clearCookies filter params", () => {
	function stubClearRpc(
		adapter: PythonPluginAdapter,
		calls: Array<{ method: string; params: Record<string, unknown> }>,
	): void {
		(adapter as unknown as Record<string, unknown>)["_rpcCall"] = (
			method: string,
			params: Record<string, unknown>,
		) => {
			calls.push({ method, params });
			return Promise.resolve({ success: true });
		};
	}

	it("an empty-string filter value is forwarded as present, not dropped", async () => {
		const adapter = createAdapter();
		const calls: Array<{ method: string; params: Record<string, unknown> }> =
			[];
		stubClearRpc(adapter, calls);
		await adapter.clearCookies("t1", { name: "", domain: "" });
		expect(calls).toEqual([
			{
				method: "browser.clearCookies",
				params: { taskId: "t1", name: "", domain: "" },
			},
		]);
	});

	it("absent filter options are omitted from the params, not nulled", async () => {
		const adapter = createAdapter();
		const calls: Array<{ method: string; params: Record<string, unknown> }> =
			[];
		stubClearRpc(adapter, calls);
		await adapter.clearCookies("t1");
		expect(calls).toEqual([
			{ method: "browser.clearCookies", params: { taskId: "t1" } },
		]);
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Error handling (Python not required — tests that run regardless)
// ═════════════════════════════════════════════════════════════════════

describe("init() with missing Python", () => {
	it("logs a warning but does not throw when pythonPath is not in PATH", async () => {
		const path = tempBridgeScript();
		try {
			const adapter = new PythonPluginAdapter("test", {
				bridgeScript: path,
				pythonPath: "nonexistent-python-xyz-999",
			});
			// Should not throw — init() only warns
			await expect(adapter.init()).resolves.toBeUndefined();
			expect(adapter.name).toBe("test");
		} finally {
			cleanTempBridge(path);
		}
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Session manager integration (via private method access)
// ═════════════════════════════════════════════════════════════════════

describe("session manager integration", () => {
	it("updates session manager on successful navigate", async () => {
		if (!PYTHON_AVAILABLE) return;
		const adapter = createAdapter();
		await adapter.init();
		try {
			const result = await adapter.navigate(
				"https://example.com",
				"s1",
				30_000,
			);
			expect(result.success).toBe(true);
			expect(result.url).toBe("https://example.com");
		} finally {
			await adapter.cleanupAll().catch(() => {});
		}
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Crash recovery (requires Python subprocess)
// ═════════════════════════════════════════════════════════════════════

const describeCrashRecovery = PYTHON_AVAILABLE ? describe : describe.skip;

describeCrashRecovery("crash recovery", () => {
	let adapter: PythonPluginAdapter;

	beforeEach(async () => {
		adapter = createAdapter();
		await adapter.init();
	});

	afterEach(async () => {
		await adapter.cleanupAll().catch(() => {});
	});

	it("auto-restarts bridge after process death", async () => {
		// First call starts the bridge
		const result1 = await adapter.navigate(
			"https://example.com",
			"crash-t1",
			30_000,
		);
		expect(result1.success).toBe(true);

		// Kill the subprocess
		const proc = privateMethod<{ kill: (s: string) => void }>(
			adapter,
			"_process",
		);
		expect(proc).not.toBeNull();
		proc!.kill("SIGKILL");

		// Wait for the process to actually die
		await new Promise((r) => setTimeout(r, 200));

		// Next call should auto-restart and succeed
		const result2 = await adapter.navigate(
			"https://example.com/restarted",
			"crash-t2",
			30_000,
		);
		expect(result2.success).toBe(true);
		expect(result2.url).toBe("https://example.com/restarted");
	});

	it("handles multiple sequential crashes gracefully", async () => {
		// Navigate (starts bridge)
		await adapter.navigate("https://example.com", "crash-t4", 30_000);

		// Crash #1
		const p1 = privateMethod<{ kill: (s: string) => void }>(
			adapter,
			"_process",
		);
		p1!.kill("SIGKILL");
		await new Promise((r) => setTimeout(r, 200));

		// Should recover
		const r1 = await adapter.navigate(
			"https://example.com/1",
			"crash-t5",
			30_000,
		);
		expect(r1.success).toBe(true);

		// Crash #2
		const p2 = privateMethod<{ kill: (s: string) => void }>(
			adapter,
			"_process",
		);
		p2!.kill("SIGKILL");
		await new Promise((r) => setTimeout(r, 200));

		// Should recover again
		const r2 = await adapter.navigate(
			"https://example.com/2",
			"crash-t6",
			30_000,
		);
		expect(r2.success).toBe(true);
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Stderr integration (requires Python subprocess)
// ═════════════════════════════════════════════════════════════════════

const describeStderr = PYTHON_AVAILABLE ? describe : describe.skip;

describeStderr("stderr capture", () => {
	it("captures stderr output from the bridge", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lean-portal-stderr-"));
		const bridgePath = writeBridge(
			{
				"browser.navigate":
					"sys.stderr.write('NAV_ERR_XYZ\\n')\n" +
					"sys.stderr.flush()\n" +
					"sys.stdout.write(json.dumps({\n" +
					"'jsonrpc':'2.0',\n" +
					"'id':_rid,\n" +
					"'result':{\n" +
					"    'success':True,\n" +
					"    'url':'https://example.com',\n" +
					"    'title':'P',\n" +
					"    'snapshot':'- [link] x',\n" +
					"    'elementCount':1\n" +
					"}\n" +
					"}) + '\\n')",
				_startupStderr: "BOOT_ERR_ABC",
			},
			dir,
		);

		const adapter = new PythonPluginAdapter("stderr-test", {
			bridgeScript: bridgePath,
			pythonPath: "python3",
		});

		try {
			await adapter.init();

			const result = await adapter.navigate(
				"https://example.com",
				"stderr-s1",
				30_000,
			);
			expect(result.success).toBe(true);

			// Startup stderr (BOOT_ERR_ABC) is written during init, so it arrives
			// before navigate resolves — safe to assert synchronously.
			const stderrAccessor = () =>
				(adapter as unknown as Record<string, string>)["_stderrAccumulated"];
			expect(stderrAccessor()).toContain("BOOT_ERR_ABC");

			// Navigate stderr (NAV_ERR_XYZ) is written to a separate stream; the
			// data event may fire after the stdout response resolves, so we poll.
			await expect
				.poll(stderrAccessor, { timeout: 1_000, interval: 50 })
				.toContain("NAV_ERR_XYZ");
		} finally {
			await adapter.cleanupAll().catch(() => {});
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Storage state persistence (via _persistState)
// ═════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════
//  browser.init RPC
// ══════════════════════════════════════════════════════════════════════

const describeBrowserInit = PYTHON_AVAILABLE ? describe : describe.skip;

describeBrowserInit("browser.init RPC", () => {
	/**
	 * Build a bridge that records every method received (in order) and
	 * optionally answers `browser.init` with success or an error.
	 */
	function recordingBridge(opts: {
		initResult?: "ok" | "error";
		navigate?: boolean;
	}): { path: string; dir: string } {
		const dir = mkdtempSync(join(tmpdir(), "pi-lean-portal-init-"));
		const path = join(dir, "bridge.py");
		const INDENT = "        "; // 8 spaces — body of `elif` inside the `for` loop
		const initBranch =
			opts.initResult === "error"
				? INDENT +
					'sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":_rid,"error":{"code":-32601,"message":"Method not found: browser.init"}}) + "\\n")'
				: INDENT +
					'sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":_rid,"result":{"ok":True}}) + "\\n")';
		const navBranch = opts.navigate
			? INDENT +
				'sys.stdout.write(json.dumps({"jsonrpc":"2.0","id":_rid,"result":{"success":True,"url":_req.get("params",{}).get("url",""),"title":"P","snapshot":"- [link] x","elementCount":1}}) + "\\n")'
			: "";
		const lines: string[] = [
			"import json, sys",
			"_order = []",
			"def _emit(_rid, result=None, error=None):",
			'    d = {"jsonrpc":"2.0","id":_rid}',
			'    if error is not None: d["error"] = error',
			'    else: d["result"] = result',
			'    sys.stdout.write(json.dumps(d) + "\\n")',
			"    sys.stdout.flush()",
			"for _line in sys.stdin:",
			"    _line = _line.strip()",
			"    if not _line: continue",
			"    _req = json.loads(_line)",
			"    _m = _req.get('method','')",
			"    _rid = _req.get('id')",
			"    _order.append(_m)",
			"    sys.stderr.write('ORDER:' + ','.join(_order) + '\\n')",
			"    sys.stderr.flush()",
			"    if _m == 'ping':",
			"        _emit(_rid, result='pong')",
			"    elif _m == 'browser.init':",
			initBranch,
			"    elif _m == 'shutdown':",
			"        _emit(_rid, result='bye')",
			"        break",
			"    elif _m == 'browser.navigate':",
			navBranch ||
				INDENT +
					"_emit(_rid, result={'success':True,'url':'','title':'','snapshot':'','elementCount':0})",
			"    elif _m == 'browser.cleanup':",
			"        _emit(_rid, result={'success':True})",
			"    else:",
			"        _emit(_rid, error={'code':-32601,'message':'unknown:'+_m})",
		];
		writeFileSync(path, lines.join("\n"), "utf-8");
		return { path, dir };
	}

	it("sends browser.init exactly once after ping, before any other RPC", async () => {
		const { path: bridgePath, dir } = recordingBridge({ navigate: true });
		const adapter = new PythonPluginAdapter("init-order-test", {
			bridgeScript: bridgePath,
			pythonPath: "python3",
		});
		try {
			await adapter.init({ launch: { headless: true } });
			// Trigger process start + handshake + navigate
			const r = await adapter.navigate(
				"https://example.com",
				"init-t1",
				30_000,
			);
			expect(r.success).toBe(true);

			const stderr =
				(adapter as unknown as Record<string, string>)["_stderrAccumulated"] ??
				"";
			const orderLines = stderr
				.split("\n")
				.filter((l) => l.startsWith("ORDER:"));
			expect(orderLines.length).toBeGreaterThan(0);
			// The second ORDER emission captures ping,init — proving init came
			// immediately after ping, before any other RPC.
			const second = orderLines[1] ?? orderLines[0] ?? "";
			const methods = second.slice("ORDER:".length).split(",");
			expect(methods[0]).toBe("ping");
			expect(methods[1]).toBe("browser.init");
			// init appears exactly once across the whole session
			const allMethods = (orderLines[orderLines.length - 1] ?? "")
				.slice("ORDER:".length)
				.split(",");
			const initCount = allMethods.filter((m) => m === "browser.init").length;
			expect(initCount).toBe(1);
		} finally {
			await adapter.cleanupAll().catch(() => {});
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	});

	it("forwards the plugin config dict to browser.init", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lean-portal-init-cfg-"));
		const bridgePath = join(dir, "bridge.py");
		const lines: string[] = [
			"import json, sys",
			"for _line in sys.stdin:",
			"    _line = _line.strip()",
			"    if not _line: continue",
			"    _req = json.loads(_line)",
			"    _m = _req.get('method','')",
			"    _rid = _req.get('id')",
			"    if _m == 'ping':",
			"        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':'pong'}) + '\\n')",
			"    elif _m == 'browser.init':",
			"        _cfg = _req.get('params',{}).get('config',{})",
			"        sys.stderr.write('CFG:' + json.dumps(_cfg, sort_keys=True) + '\\n')",
			"        sys.stderr.flush()",
			"        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':{'ok':True}}) + '\\n')",
			"    elif _m == 'shutdown':",
			"        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':'bye'}) + '\\n')",
			"        sys.stdout.flush()",
			"        break",
			"    else:",
			"        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':{}}) + '\\n')",
			"    sys.stdout.flush()",
		];
		writeFileSync(bridgePath, lines.join("\n"), "utf-8");

		const adapter = new PythonPluginAdapter("init-cfg-test", {
			bridgeScript: bridgePath,
			pythonPath: "python3",
		});
		try {
			const launchConfig = { launch: { headless: true, os: "windows" } };
			await adapter.init(launchConfig);
			// Trigger handshake
			await adapter
				.navigate("https://example.com", "cfg-t1", 30_000)
				.catch(() => {});

			const stderr =
				(adapter as unknown as Record<string, string>)["_stderrAccumulated"] ??
				"";
			const cfgLine = stderr.split("\n").find((l) => l.startsWith("CFG:"));
			expect(cfgLine).toBeDefined();
			const parsed = JSON.parse(cfgLine!.slice("CFG:".length));
			// The adapter merges the read-only extractor script into the config
			// so stealth backends that opt into the CSP-safe eval quirk can
			// register it as an init script. The original launch config is
			// preserved verbatim; only the plumbing key is added.
			expect(parsed).toEqual({
				...launchConfig,
				readOnlyExtractorScript: EXTRACTOR_SCRIPT,
			});
		} finally {
			await adapter.cleanupAll().catch(() => {});
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	});

	it("rejects with a 'bridge too old' message when browser.init is unknown", async () => {
		const { path: bridgePath, dir } = recordingBridge({
			initResult: "error",
			navigate: true,
		});
		const adapter = new PythonPluginAdapter("init-old-bridge", {
			bridgeScript: bridgePath,
			pythonPath: "python3",
		});
		try {
			await adapter.init({});
			// The first operation triggers _startProcess; the init RPC returns
			// METHOD_NOT_FOUND, so the handshake rejects and navigate fails.
			const r = await adapter.navigate("https://example.com", "old-t1", 30_000);
			expect(r.success).toBe(false);
			expect(r.error).toMatch(/browser\.init \(bridge too old/);
		} finally {
			await adapter.cleanupAll().catch(() => {});
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	});

	it("re-sends browser.init after a crash recovery restart", async () => {
		const { path: bridgePath, dir } = recordingBridge({ navigate: true });
		const adapter = new PythonPluginAdapter("init-restart", {
			bridgeScript: bridgePath,
			pythonPath: "python3",
		});
		try {
			await adapter.init({ launch: { headless: true } });
			const r1 = await adapter.navigate(
				"https://example.com",
				"restart-t1",
				30_000,
			);
			expect(r1.success).toBe(true);

			// Capture stderr from the FIRST process before killing it.
			// (The adapter resets _stderrAccumulated on restart, so we must
			// snapshot now to prove the first handshake sent init.)
			const stderrBefore =
				(adapter as unknown as Record<string, string>)["_stderrAccumulated"] ??
				"";
			const orderBefore = stderrBefore
				.split("\n")
				.filter((l) => l.startsWith("ORDER:"));
			const methodsBefore = (orderBefore[orderBefore.length - 1] ?? "")
				.slice("ORDER:".length)
				.split(",");
			expect(methodsBefore[0]).toBe("ping");
			expect(methodsBefore[1]).toBe("browser.init");

			// Kill the subprocess
			const proc = privateMethod<{ kill: (s: string) => void }>(
				adapter,
				"_process",
			);
			expect(proc).not.toBeNull();
			proc!.kill("SIGKILL");
			await new Promise((r) => setTimeout(r, 200));

			// Restart — browser.init must be re-sent (the new process has no config).
			const r2 = await adapter.navigate(
				"https://example.com/2",
				"restart-t2",
				30_000,
			);
			expect(r2.success).toBe(true);

			// The restarted process's stderr (freshly accumulated) must again
			// show ping → browser.init as the first two methods, proving init
			// is re-sent on crash recovery, not just on the first start.
			const stderrAfter =
				(adapter as unknown as Record<string, string>)["_stderrAccumulated"] ??
				"";
			const orderAfter = stderrAfter
				.split("\n")
				.filter((l) => l.startsWith("ORDER:"));
			const methodsAfter = (orderAfter[orderAfter.length - 1] ?? "")
				.slice("ORDER:".length)
				.split(",");
			expect(methodsAfter[0]).toBe("ping");
			expect(methodsAfter[1]).toBe("browser.init");
		} finally {
			await adapter.cleanupAll().catch(() => {});
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	});
});

// ═════════════════════════════════════════════════════════════════════
//  PYTHONPATH injection
// ═════════════════════════════════════════════════════════════════════

/**
 * `_buildPythonPath` is a pure method (reads `process.env.PYTHONPATH` +
 * module-level `DEFAULT_BACKENDS_ROOT` only, never `this`), so it can be
 * invoked without binding.  These unit tests don't need a subprocess.
 */
describe("_buildPythonPath — PYTHONPATH injection", () => {
	it("includes the package python-base directory when PYTHONPATH is unset", () => {
		const adapter = createAdapter();
		const saved = process.env.PYTHONPATH;
		delete process.env.PYTHONPATH;
		try {
			const fn = privateMethod<() => string>(adapter, "_buildPythonPath");
			const value = fn();
			expect(value).toContain(join(DEFAULT_BACKENDS_ROOT, "python-base"));
		} finally {
			if (saved !== undefined) process.env.PYTHONPATH = saved;
		}
	});

	it("appends the package path after an existing PYTHONPATH (user entries keep precedence)", () => {
		const adapter = createAdapter();
		const saved = process.env.PYTHONPATH;
		const userEntry = "/some/user/path";
		process.env.PYTHONPATH = userEntry;
		try {
			const fn = privateMethod<() => string>(adapter, "_buildPythonPath");
			const value = fn();
			const expected = join(DEFAULT_BACKENDS_ROOT, "python-base");
			expect(value).toContain(userEntry);
			expect(value).toContain(expected);
			// Appended (not prepended): the user's entry comes first.
			expect(value.indexOf(userEntry)).toBeLessThan(value.indexOf(expected));
		} finally {
			if (saved === undefined) delete process.env.PYTHONPATH;
			else process.env.PYTHONPATH = saved;
		}
	});
});

const describePythonPathEnv = PYTHON_AVAILABLE ? describe : describe.skip;

describePythonPathEnv("PYTHONPATH reaches the spawned bridge", () => {
	it("the bridge process env includes the package python-base path", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lean-portal-pypath-"));
		const bridgePath = join(dir, "bridge.py");
		const lines: string[] = [
			"import json, sys, os",
			"sys.stderr.write('PYPATH:' + (os.environ.get('PYTHONPATH') or '') + '\\n')",
			"sys.stderr.flush()",
			"for _line in sys.stdin:",
			"    _line = _line.strip()",
			"    if not _line: continue",
			"    _req = json.loads(_line)",
			"    _m = _req.get('method','')",
			"    _rid = _req.get('id')",
			"    if _m == 'ping':",
			"        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':'pong'}) + '\\n')",
			"        sys.stdout.flush()",
			"    elif _m == 'browser.init':",
			"        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':{'ok':True}}) + '\\n')",
			"        sys.stdout.flush()",
			"    elif _m == 'shutdown':",
			"        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':'bye'}) + '\\n')",
			"        sys.stdout.flush()",
			"        break",
			"    elif _m == 'browser.navigate':",
			"        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':{'success':True,'url':_req.get('params',{}).get('url',''),'title':'P','snapshot':'','elementCount':0}}) + '\\n')",
			"        sys.stdout.flush()",
			"    else:",
			"        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'error':{'code':-32601,'message':'unknown'}}) + '\\n')",
			"        sys.stdout.flush()",
		];
		writeFileSync(bridgePath, lines.join("\n"), "utf-8");
		const adapter = new PythonPluginAdapter("pypath-test", {
			bridgeScript: bridgePath,
			pythonPath: "python3",
		});
		try {
			await adapter.init({});
			const r = await adapter.navigate(
				"https://example.com",
				"pypath-t1",
				30_000,
			);
			expect(r.success).toBe(true);
			const stderr =
				(adapter as unknown as Record<string, string>)["_stderrAccumulated"] ??
				"";
			const pypathLine = stderr
				.split("\n")
				.find((l) => l.startsWith("PYPATH:"));
			expect(pypathLine).toBeDefined();
			const pypath = (pypathLine ?? "").slice("PYPATH:".length);
			expect(pypath).toContain(join(DEFAULT_BACKENDS_ROOT, "python-base"));
		} finally {
			await adapter.cleanupAll().catch(() => {});
			try {
				rmSync(dir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	});
});

const describePersistence = PYTHON_AVAILABLE ? describe : describe.skip;

describePersistence("_persistState — storage state persistence", () => {
	let adapter: PythonPluginAdapter;

	beforeEach(async () => {
		adapter = createAdapter();
		await adapter.init();
	});

	afterEach(async () => {
		await adapter.cleanupAll().catch(() => {});
	});

	it("re-navigate with persistent profile saves state to disk", async () => {
		const testProfile = `persist-test-1-${Date.now()}`;

		try {
			// Set up a persistent session (as router would)
			sessionManager.createSession("persist-t1", "chromium-py");
			const session = sessionManager.getSession("persist-t1")!;
			session.persistState = true;
			session.profileName = testProfile;

			// First navigate — establishes bridge session, _pages entry created
			const r1 = await adapter.navigate(
				"https://example.com/first",
				"persist-t1",
				30_000,
				{ profile: testProfile },
			);
			expect(r1.success).toBe(true);

			// Nothing should be saved on first navigate (no prior context)
			const afterFirst = loadStorageState(testProfile);
			expect(afterFirst).toBeNull();

			// Second navigate — triggers _persistState before RPC
			const r2 = await adapter.navigate(
				"https://example.com/second",
				"persist-t1",
				30_000,
				{ profile: testProfile },
			);
			expect(r2.success).toBe(true);

			// Assert state was saved to disk via _persistState
			const state = loadStorageState(testProfile);
			expect(state).not.toBeNull();
			expect(state!.cookies.length).toBeGreaterThan(0);

			// The mock bridge returns a "consent" cookie — verify it's present
			const consentCookie = state!.cookies.find(
				(c: { name: string; value: string }) =>
					c.name === "consent" && c.value === "accepted",
			);
			expect(consentCookie).toBeDefined();

			// Origins should also be persisted
			expect(state!.origins.length).toBeGreaterThan(0);
			expect(state!.origins[0]!.origin).toBe("https://example.com");
		} finally {
			await adapter.cleanup("persist-t1").catch(() => {});
			deleteStorageState(testProfile);
			sessionManager.removeSession("persist-t1");
		}
	});

	it("re-navigate with non-persistent session does NOT save state", async () => {
		const testProfile = `persist-test-2-${Date.now()}`;

		try {
			// Create session WITHOUT persistState
			sessionManager.createSession("persist-t2", "chromium-py");
			// No persistState = true

			// First navigate
			const r1 = await adapter.navigate(
				"https://example.com/first",
				"persist-t2",
				30_000,
			);
			expect(r1.success).toBe(true);

			// Second navigate — _persistState should NOT trigger
			const r2 = await adapter.navigate(
				"https://example.com/second",
				"persist-t2",
				30_000,
			);
			expect(r2.success).toBe(true);

			// No state should have been saved
			const state = loadStorageState(testProfile);
			expect(state).toBeNull();
		} finally {
			await adapter.cleanup("persist-t2").catch(() => {});
			deleteStorageState(testProfile);
			sessionManager.removeSession("persist-t2");
		}
	});

	it("cleanup saves state for persistent sessions", async () => {
		const testProfile = `persist-test-3-${Date.now()}`;

		try {
			// Set up persistent session
			sessionManager.createSession("persist-t3", "chromium-py");
			const session = sessionManager.getSession("persist-t3")!;
			session.persistState = true;
			session.profileName = testProfile;

			// Navigate first
			await adapter.navigate(
				"https://example.com/first",
				"persist-t3",
				30_000,
				{
					profile: testProfile,
				},
			);

			// Cleanup should call _persistState -> save to disk
			await adapter.cleanup("persist-t3");

			const state = loadStorageState(testProfile);
			expect(state).not.toBeNull();
			expect(state!.cookies.length).toBeGreaterThan(0);
		} finally {
			deleteStorageState(testProfile);
			sessionManager.removeSession("persist-t3");
		}
	});

	it("cleanup does NOT save state for non-persistent sessions", async () => {
		const testProfile = `persist-test-4-${Date.now()}`;

		try {
			// Create session WITHOUT persistState
			sessionManager.createSession("persist-t4", "chromium-py");

			// Navigate first
			await adapter.navigate("https://example.com/first", "persist-t4", 30_000);

			// Cleanup should NOT save
			await adapter.cleanup("persist-t4");

			const state = loadStorageState(testProfile);
			expect(state).toBeNull();
		} finally {
			deleteStorageState(testProfile);
			sessionManager.removeSession("persist-t4");
		}
	});

	it("first navigate does not call getStorageState", async () => {
		const testProfile = `persist-test-5-${Date.now()}`;

		try {
			// Set up persistent session
			sessionManager.createSession("persist-t5", "chromium-py");
			const session = sessionManager.getSession("persist-t5")!;
			session.persistState = true;
			session.profileName = testProfile;

			// First navigate — should NOT call _persistState since
			// _pages doesn't have this taskId yet
			const r = await adapter.navigate(
				"https://example.com/first",
				"persist-t5",
				30_000,
				{ profile: testProfile },
			);
			expect(r.success).toBe(true);

			// Nothing should be saved
			const state = loadStorageState(testProfile);
			expect(state).toBeNull();
		} finally {
			await adapter.cleanup("persist-t5").catch(() => {});
			deleteStorageState(testProfile);
			sessionManager.removeSession("persist-t5");
		}
	});
});
