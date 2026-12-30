/**
 * PythonPluginAdapter integration and process-lifecycle coverage against the
 * mock Python bridge (requires python3/skip-gated where noted).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	PythonPluginAdapter,
	PythonBridgeError,
} from "../backends/python-adapter/adapter.js";
import type { JsonRpcHandshakeCall } from "../backends/python-adapter/jsonrpc-connection.js";
import { QUIRKS } from "../core/shared/browser-data.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { seedSession } from "./helpers/session-fixtures.js";
import { DEFAULT_BACKENDS_ROOT } from "../core/plugin-config.js";
import {
	registerPluginDisconnectHandler,
	type PluginDisconnectReport,
} from "../core/plugin-api.js";
import {
	MOCK_BRIDGE_PATH,
	PYTHON_AVAILABLE,
	cleanupTempDirs,
	connectionOf,
	createAdapter,
	describeQuirksOf,
	directRpcOf,
	privateMethod,
	registryOf,
	stderrOf,
	tempDir,
	waitForHeld,
	writeBridge,
} from "./helpers/python-adapter-fixtures.js";

afterEach(cleanupTempDirs);

const describeWithPython = PYTHON_AVAILABLE ? describe : describe.skip;

// ═════════════════════════════════════════════════════════════════════
//  Integration tests (Python mock bridge)
// ═════════════════════════════════════════════════════════════════════

describeWithPython("integration with mock Python bridge", () => {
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

	const CLICKED_URL = "https://example.com/clicked";
	const PREV_URL = "https://example.com/prev";
	const ok = (extra: Record<string, unknown> = {}) => ({
		success: true,
		...extra,
	});
	const has = (field: string, text: string) =>
		ok({ [field]: expect.stringContaining(text) });
	const snap = (text: string, extra: Record<string, unknown> = {}) =>
		ok({ snapshot: expect.stringContaining(text), ...extra });

	type OpCase = [
		label: string,
		invoke: (adapter: PythonPluginAdapter, taskId: string) => Promise<unknown>,
		expected: Record<string, unknown> | undefined,
	];
	const sessionOps: OpCase[] = [
		["snapshot", (a, id) => a.snapshot(id), snap("@e1", { elementCount: 1 })],
		[
			"click",
			(a, id) => a.click(id, "@e1"),
			snap("@e1", { newUrl: CLICKED_URL, newTitle: "Clicked" }),
		],
		["type", (a, id) => a.type(id, "@e1", "hello"), snap("textbox")],
		["scroll", (a, id) => a.scroll(id, "down"), snap("Scrolled")],
		[
			"goBack",
			(a, id) => a.goBack(id),
			ok({ newUrl: PREV_URL, newTitle: "Previous" }),
		],
		["press", (a, id) => a.press(id, "Enter"), snap("Pressed")],
		[
			"screenshot",
			(a, id) => a.screenshot(id),
			has("dataUri", "data:image/jpeg;base64,"),
		],
		[
			"console",
			(a, id) => a.getConsoleMessages(id),
			ok({ messages: [{ type: "log", text: "hello from mock" }] }),
		],
		["clearConsole", (a, id) => a.clearConsole(id), undefined],
		["evaluate", (a, id) => a.evaluate(id, "1 + 1"), ok({ result: 42 })],
		["cleanup", (a, id) => a.cleanup(id), undefined],
	];

	it.each(sessionOps)("%s", async (label, invoke, expected) => {
		const taskId = `op-${label}`;
		await adapter.navigate("https://example.com", taskId, 30_000);
		const result = await invoke(adapter, taskId);
		if (expected === undefined) expect(result).toBeUndefined();
		else expect(result).toMatchObject(expected);
	});

	it("refreshes the element cache and session metadata after interactions", async () => {
		const record = seedSession("meta-t1", "test");
		const contextKey = record.contextKey;
		try {
			const result = await adapter.navigate(
				"https://example.com",
				contextKey,
				30_000,
			);
			expect(result.success).toBe(true);
			expect(result.url).toBe("https://example.com");
			expect(adapter.getElementCache(contextKey)?.size ?? 0).toBeGreaterThan(0);

			const clicked = await adapter.click(contextKey, "@e1");
			expect([...(adapter.getElementCache(contextKey)?.keys() ?? [])]).toEqual([
				"e2",
			]);
			expect(clicked.newUrl).toBe("https://example.com/clicked");
			expect(clicked.newTitle).toBe("Clicked");

			const back = await adapter.goBack(contextKey);
			expect(back.newUrl).toBe("https://example.com/prev");
			expect(back.newTitle).toBe("Previous");
		} finally {
			sessionManager.removeSessionByContextKey(contextKey);
		}
	});

	it("sends browser.cleanup even when the local entry is missing", async () => {
		const taskId = "cleanup-drift";
		await adapter.navigate("https://example.com", taskId, 30_000);
		registryOf(adapter).dropContext(taskId);

		await adapter.cleanup(taskId);

		const state = (await directRpcOf(adapter)("mock.getState", {})) as {
			sessions: string[];
		};
		expect(state.sessions).not.toContain(taskId);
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

	it("reuses the live context on direct re-navigate", async () => {
		const taskId = "context-reuse";
		// Keep the browser alive so only the re-navigated task's context is tracked.
		const seed = await adapter.navigate(
			"https://example.com/seed",
			"reuse-seed",
			30_000,
		);
		expect(seed.success).toBe(true);
		const first = await adapter.navigate(
			"https://example.com/a",
			taskId,
			30_000,
			{ storageState: { cookies: [], origins: [] } },
		);
		expect(first.success).toBe(true);

		const second = await adapter.navigate(
			"https://example.com/b",
			taskId,
			30_000,
			{ storageState: { cookies: [], origins: [] } },
		);
		expect(second.success).toBe(true);
		expect(adapter.hasLiveContext(taskId)).toBe(true);

		const state = (await directRpcOf(adapter)("mock.getState", {})) as {
			contexts: number;
			closedContexts: number;
		};
		expect(state.contexts).toBe(2);
		expect(state.closedContexts).toBe(0);
	});

	it("rejects with PythonBridgeError on bridge error responses", async () => {
		await adapter.navigate("https://example.com", "t15", 30_000);
		const rpc = directRpcOf(adapter);
		// Application error (browser.error → -32000)
		await expect(rpc("browser.error", {})).rejects.toThrow(PythonBridgeError);
		// Session error (browser.missingSession → -32002)
		await expect(rpc("browser.missingSession", {})).rejects.toThrow(
			/No active session/,
		);
	});
});

// ═════════════════════════════════════════════════════════════════════
//  hasLiveContext probe (requires Python subprocess)
// ═════════════════════════════════════════════════════════════════════

describeWithPython("hasLiveContext probe", () => {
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
		expect(connectionOf(adapter).isReady()).toBe(false);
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

		// Kill the bridge process; the exit handler records the exit code.
		const proc = connectionOf(adapter).process as ChildProcess;
		proc.kill();
		// Wait for the exit handler to run (async process event: it nulls
		// connection.process and records the exit code — null itself for a signal kill).
		for (let i = 0; i < 40; i++) {
			if (connectionOf(adapter).process === null) break;
			await new Promise((r) => setTimeout(r, 50));
		}

		expect(connectionOf(adapter).process).toBeNull();
		// The probe's no-respawn guarantee: a dead bridge stays dead.
		expect(adapter.hasLiveContext("t1")).toBe(false);
	});
});

describe("init() with missing Python", () => {
	it("resolves without spawning when pythonPath is not in PATH", async () => {
		const adapter = new PythonPluginAdapter("test", {
			bridgeScript: MOCK_BRIDGE_PATH,
			pythonPath: "nonexistent-python-xyz-999",
		});
		await expect(adapter.init()).resolves.toBeUndefined();
		expect(adapter.name).toBe("test");
		expect(connectionOf(adapter).hasLiveProcess()).toBe(false);
	});

	it("fails fast with no phantom process and bounded cleanup", async () => {
		const adapter = createAdapter({
			pythonPath: "nonexistent-python-xyz-999",
		});
		await adapter.init();
		const result = await adapter.navigate(
			"https://example.com",
			"spawn-t1",
			30_000,
		);
		expect(result.success).toBe(false);
		expect(result.error).toMatch(/Failed to spawn process/);
		expect(connectionOf(adapter).hasLiveProcess()).toBe(false);
		expect(connectionOf(adapter).process).toBeNull();

		const start = Date.now();
		await adapter.cleanupAll();
		expect(Date.now() - start).toBeLessThan(2_000);
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Crash recovery (requires Python subprocess)
// ═════════════════════════════════════════════════════════════════════

describeWithPython("crash recovery", () => {
	let adapter: PythonPluginAdapter;

	beforeEach(() => {
		adapter = createAdapter();
	});

	afterEach(async () => {
		await adapter.cleanupAll().catch(() => {});
	});

	it("auto-restarts bridge and re-sends browser.init across crashes", async () => {
		const connection = connectionOf(adapter);
		const requestSpy = vi.spyOn(connection, "request");
		const methods = (): string[] =>
			requestSpy.mock.calls.map(([method]) => method);
		const expectHandshakeThenNavigate = (): void => {
			expect(methods().slice(0, 3)).toEqual([
				"ping",
				"browser.init",
				"browser.navigate",
			]);
			expect(
				methods().filter((method) => method === "browser.init"),
			).toHaveLength(1);
		};
		try {
			await adapter.init({ launch: { headless: true } });
			for (let crash = 0; crash < 2; crash++) {
				requestSpy.mockClear();
				const url = `https://example.com/crash-${crash}`;
				const result = await adapter.navigate(url, `crash-t${crash}`, 30_000);
				expect(result.success).toBe(true);
				expect(result.url).toBe(url);
				expectHandshakeThenNavigate();

				const proc = connection.process as ChildProcess;
				expect(proc).not.toBeNull();
				proc.kill("SIGKILL");
				await expect.poll(() => connection.process).toBeNull();
			}

			requestSpy.mockClear();
			const result = await adapter.navigate(
				"https://example.com/final",
				"crash-final",
				30_000,
			);
			expect(result.success).toBe(true);
			expect(result.url).toBe("https://example.com/final");
			expectHandshakeThenNavigate();
		} finally {
			requestSpy.mockRestore();
		}
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Stderr integration (requires Python subprocess)
// ═════════════════════════════════════════════════════════════════════

describeWithPython("stderr capture", () => {
	it("captures stderr output from the bridge", async () => {
		const dir = tempDir("pi-lean-portal-stderr-");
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
					"    'elementCount':1,\n" +
					"    'sessionLive':True,\n" +
					"    'browserId':'test-browser'\n" +
					"}\n" +
					"}) + '\\n')",
			},
			{
				dir,
				prelude: ["sys.stderr.write('BOOT_ERR_ABC\\n')", "sys.stderr.flush()"],
			},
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
			const stderrAccessor = () => stderrOf(adapter);
			expect(stderrAccessor()).toContain("BOOT_ERR_ABC");

			// Navigate stderr (NAV_ERR_XYZ) is written to a separate stream; the
			// data event may fire after the stdout response resolves, so we poll.
			await expect
				.poll(stderrAccessor, { timeout: 1_000, interval: 50 })
				.toContain("NAV_ERR_XYZ");
		} finally {
			await adapter.cleanupAll().catch(() => {});
		}
	});
});

describeWithPython("browser.init RPC", () => {
	it("serializes concurrent cold-start calls behind the handshake", async () => {
		const adapter = createAdapter();
		await adapter.init();
		try {
			const [first, second] = await Promise.all([
				adapter.navigate("https://example.com/a", "cold-t1", 30_000),
				adapter.navigate("https://example.com/b", "cold-t2", 30_000),
			]);
			expect(first.success).toBe(true);
			expect(second.success).toBe(true);
		} finally {
			await adapter.cleanupAll().catch(() => {});
		}
	});

	it("queues session-scoped RPCs behind an in-flight handshake", async () => {
		const adapter = createAdapter();
		await adapter.init();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let handshakeStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			handshakeStarted = resolve;
		});
		const original = privateMethod<
			(call: JsonRpcHandshakeCall) => Promise<void>
		>(adapter, "_runHandshake");
		(adapter as unknown as Record<string, unknown>)["_runHandshake"] = async (
			call: JsonRpcHandshakeCall,
		) => {
			handshakeStarted();
			await gate;
			return original.call(adapter, call);
		};
		try {
			const nav = adapter.navigate("https://example.com/a", "gate-t1", 30_000);
			await started;
			const snap = adapter.snapshot("gate-t1");
			let snapSettled = false;
			void snap.then(() => {
				snapSettled = true;
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(snapSettled).toBe(false);

			release();
			const [navResult, snapResult] = await Promise.all([nav, snap]);
			expect(navResult.success).toBe(true);
			expect(snapResult.error ?? "").not.toMatch(/protocol not initialized/i);
		} finally {
			release();
			await adapter.cleanupAll().catch(() => {});
		}
	});

	it("surfaces pre-handshake stderr install hints", async () => {
		const dir = tempDir("pi-lean-portal-exit-stderr-");
		const bridgePath = join(dir, "bridge.py");
		writeFileSync(
			bridgePath,
			[
				"import sys",
				"sys.stderr.write(\"ERROR: Playwright chromium is not installed.\\n  pip install -U 'playwright>=1.64.1'\\n\")",
				"sys.stderr.flush()",
				"sys.exit(1)",
			].join("\n"),
			"utf-8",
		);
		const adapter = new PythonPluginAdapter("init-exit-stderr", {
			bridgeScript: bridgePath,
			pythonPath: "python3",
		});
		try {
			await adapter.init({});
			const r = await adapter.navigate("https://example.com", "ee-t1", 30_000);
			expect(r.success).toBe(false);
			expect(r.error).toContain("Playwright chromium is not installed");
			expect(r.error).toContain("playwright>=1.64.1");
		} finally {
			await adapter.cleanupAll().catch(() => {});
		}
	});
});

describeWithPython("spawned bridge environment", () => {
	it("passes UTF-8 stdio and package python-base env to the bridge", async () => {
		const dir = tempDir("pi-lean-portal-env-");
		const bridgePath = writeBridge(
			{
				"browser.navigate":
					"sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':{'success':True,'url':_req.get('params',{}).get('url',''),'title':'P','snapshot':'','elementCount':0,'sessionLive':True,'browserId':'test-browser'}}) + '\\n')",
			},
			{
				dir,
				prelude: [
					"import os",
					"sys.stderr.write('IOENC:' + (os.environ.get('PYTHONIOENCODING') or '') + '\\n')",
					"sys.stderr.write('PYPATH:' + (os.environ.get('PYTHONPATH') or '') + '\\n')",
					"sys.stderr.flush()",
				],
			},
		);
		const adapter = new PythonPluginAdapter("env-test", {
			bridgeScript: bridgePath,
			pythonPath: "python3",
		});
		try {
			await adapter.init({});
			const r = await adapter.navigate("https://example.com", "env-t1", 30_000);
			expect(r.success).toBe(true);
			const lines = stderrOf(adapter).split("\n");
			expect(lines.find((l) => l.startsWith("IOENC:"))).toBe("IOENC:utf-8");
			const pypathLine = lines.find((l) => l.startsWith("PYPATH:"));
			expect(pypathLine).toBeDefined();
			const pypath = (pypathLine ?? "").slice("PYPATH:".length);
			expect(pypath).toContain(join(DEFAULT_BACKENDS_ROOT, "python-base"));
		} finally {
			await adapter.cleanupAll().catch(() => {});
		}
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Storage state export (framework-owned persistence)
// ═════════════════════════════════════════════════════════════════════

describeWithPython("exportStorageState — raw storage state export", () => {
	let adapter: PythonPluginAdapter;

	beforeEach(async () => {
		adapter = createAdapter();
		await adapter.init();
	});

	afterEach(async () => {
		await adapter.cleanupAll().catch(() => {});
	});

	it("exports cookies and origins for a live context, undefined after cleanup", async () => {
		const result = await adapter.navigate(
			"https://example.com",
			"exp-t1",
			30_000,
		);
		expect(result.success).toBe(true);

		const state = await adapter.exportStorageState("exp-t1");
		expect(state).toBeDefined();
		expect(state!.cookies.length).toBeGreaterThan(0);
		expect(state!.origins.length).toBeGreaterThan(0);
		expect((state!.origins[0] as { origin?: string }).origin).toBe(
			"https://example.com",
		);

		await adapter.cleanup("exp-t1");
		expect(await adapter.exportStorageState("exp-t1")).toBeUndefined();
	});

	it("returns undefined without a live process and does not spawn the bridge", async () => {
		const cold = createAdapter();
		expect(await cold.exportStorageState("cold-t1")).toBeUndefined();
		expect(connectionOf(cold).process).toBeNull();
	});

	it("returns undefined and drops local context when the bridge has no session", async () => {
		const contextKey = "exp-gone";
		const nav = await adapter.navigate(
			"https://example.com",
			contextKey,
			30_000,
		);
		expect(nav.success).toBe(true);
		await directRpcOf(adapter)("browser.cleanup", { taskId: contextKey });
		expect(adapter.hasLiveContext(contextKey)).toBe(true);

		await expect(
			adapter.exportStorageState(contextKey),
		).resolves.toBeUndefined();
		expect(adapter.hasLiveContext(contextKey)).toBe(false);
	});
});

// ═════════════════════════════════════════════════════════════════════
//  Protocol v2 adapter behavior — no-spawn, notifications, identity
// ═════════════════════════════════════════════════════════════════════

describe("no-spawn session operations", () => {
	it("fail without starting the bridge when no live process exists", async () => {
		const adapter = createAdapter();
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		try {
			const snapshot = await adapter.snapshot("t1");
			expect(snapshot.success).toBe(false);
			expect(snapshot.errorKind).toBe("context-gone");

			expect((await adapter.click("t1", "e1")).success).toBe(false);
			expect((await adapter.evaluate("t1", "1")).success).toBe(false);
			expect((await adapter.screenshot("t1")).success).toBe(false);
			expect((await adapter.getCookies("t1")).success).toBe(false);
			expect((await adapter.getConsoleMessages("t1")).success).toBe(false);
			await adapter.clearConsole("t1");
			await expect(adapter.cleanup("t1")).resolves.toBeUndefined();

			expect(connectionOf(adapter).process).toBeNull();
			expect(connectionOf(adapter).isReady()).toBe(false);
		} finally {
			consoleError.mockRestore();
		}
	});
});

describeWithPython("protocol v2 notifications and identity", () => {
	let adapter: PythonPluginAdapter;
	let reports: PluginDisconnectReport[];

	beforeEach(async () => {
		reports = [];
		registerPluginDisconnectHandler((report) => reports.push(report));
		adapter = createAdapter();
		await adapter.init();
	});

	afterEach(async () => {
		registerPluginDisconnectHandler(null);
		await adapter.cleanupAll().catch(() => {});
	});

	it("clears matching local entries once and reports their recorded origin", async () => {
		const r1 = await adapter.navigate("https://example.com/a", "n-t1", 30_000);
		const r2 = await adapter.navigate("https://example.com/b", "n-t2", 30_000);
		expect(r1.success).toBe(true);
		expect(r1.origin).toBeDefined();
		expect(r2.origin).toBe(r1.origin);
		expect(adapter.getElementCache("n-t1")).not.toBeNull();

		const rpc = directRpcOf(adapter);
		const state = (await rpc("mock.getState", {})) as { browserId: string };
		await rpc("mock.disconnect", {
			browserId: state.browserId,
		});

		expect(reports).toHaveLength(1);
		expect(reports[0]?.pluginName).toBe("test");
		expect(reports[0]?.origin).toBe(r1.origin);
		expect([...(reports[0]?.contextKeys ?? [])].sort()).toEqual([
			"n-t1",
			"n-t2",
		]);
		expect(adapter.hasLiveContext("n-t1")).toBe(false);
		expect(adapter.hasLiveContext("n-t2")).toBe(false);
		expect(adapter.getElementCache("n-t1")).toBeNull();
		expect(
			registryOf(adapter).isBrowserDisconnected(
				state.browserId,
				connectionOf(adapter).generation,
			),
		).toBe(false);

		// A repeated/stale notification for the same browser does not re-report.
		await rpc("mock.emitRaw", {
			line: JSON.stringify({
				jsonrpc: "2.0",
				method: "browser.event",
				params: {
					event: "disconnected",
					browserId: state.browserId,
				},
			}),
		});
		expect(reports).toHaveLength(1);
	});

	it("treats a navigate response for a remembered disconnected browserId as context-gone", async () => {
		await adapter.navigate("https://example.com/seed", "d-seed", 30_000);
		const rpc = directRpcOf(adapter);
		const state = (await rpc("mock.getState", {})) as { browserId: string };

		const navPromise = adapter.navigate(
			"https://hold.example/",
			"d-t1",
			30_000,
		);
		await waitForHeld(rpc, "d-t1");

		await rpc("mock.disconnect", {
			browserId: state.browserId,
		});
		await rpc("mock.release", { taskId: "d-t1" });

		const r = await navPromise;
		expect(r.success).toBe(false);
		expect(r.errorKind).toBe("context-gone");
		expect(r.origin).toBeUndefined();
		expect(adapter.hasLiveContext("d-t1")).toBe(false);
		expect(adapter.getElementCache("d-t1")).toBeNull();
		expect(
			registryOf(adapter).isBrowserDisconnected(
				state.browserId,
				connectionOf(adapter).generation,
			),
		).toBe(false);
	});

	it("retains remembered ids until every in-flight navigation settles", async () => {
		await adapter.navigate("https://example.com/seed", "m-seed", 30_000);
		const rpc = directRpcOf(adapter);
		const state = (await rpc("mock.getState", {})) as { browserId: string };

		const first = adapter.navigate("https://hold.example/1", "m-t1", 30_000);
		await waitForHeld(rpc, "m-t1");
		const second = adapter.navigate("https://hold.example/2", "m-t2", 30_000);
		await waitForHeld(rpc, "m-t2");

		await rpc("mock.disconnect", { browserId: state.browserId });
		await rpc("mock.release", { taskId: "m-t1" });

		const firstResult = await first;
		expect(firstResult.errorKind).toBe("context-gone");
		expect(
			registryOf(adapter).isBrowserDisconnected(
				state.browserId,
				connectionOf(adapter).generation,
			),
		).toBe(true);

		await rpc("mock.release", { taskId: "m-t2" });
		const secondResult = await second;
		expect(secondResult.errorKind).toBe("context-gone");
		expect(
			registryOf(adapter).isBrowserDisconnected(
				state.browserId,
				connectionOf(adapter).generation,
			),
		).toBe(false);
	});

	it("clears stale local page/cache state on sessionLive=false", async () => {
		await adapter.navigate("https://example.com/a", "ns-t1", 30_000);
		expect(adapter.hasLiveContext("ns-t1")).toBe(true);
		expect(adapter.getElementCache("ns-t1")).not.toBeNull();

		const r = await adapter.navigate(
			"https://nosession.example/",
			"ns-t1",
			30_000,
		);
		expect(r.success).toBe(false);
		expect(r.errorKind).toBe("context-gone");
		expect(r.origin).toBeUndefined();
		expect(adapter.hasLiveContext("ns-t1")).toBe(false);
		expect(adapter.getElementCache("ns-t1")).toBeNull();
	});

	it("drops local context state when snapshot reports context-gone", async () => {
		await adapter.navigate("https://example.com/a", "sg-t1", 30_000);
		await directRpcOf(adapter)("browser.cleanup", { taskId: "sg-t1" });
		expect(adapter.hasLiveContext("sg-t1")).toBe(true);

		const result = await adapter.snapshot("sg-t1");
		expect(result.success).toBe(false);
		expect(result.errorKind).toBe("context-gone");
		expect(adapter.hasLiveContext("sg-t1")).toBe(false);
	});

	it("records origin only for sessionLive=true and tracks failed navigations with live contexts", async () => {
		const live = await adapter.navigate(
			"https://fail-live.example/",
			"fl-t1",
			30_000,
		);
		expect(live.success).toBe(false);
		expect(live.origin).toBeDefined();
		expect(adapter.hasLiveContext("fl-t1")).toBe(true);

		const gone = await adapter.navigate(
			"https://fail-gone.example/",
			"fl-t1",
			30_000,
		);
		expect(gone.success).toBe(false);
		expect(gone.origin).toBeUndefined();
		expect(adapter.hasLiveContext("fl-t1")).toBe(false);
	});

	it("reports process exit once and clears per-process state", async () => {
		const r = await adapter.navigate("https://example.com/a", "ex-t1", 30_000);
		expect(r.success).toBe(true);
		const rpc = directRpcOf(adapter);
		const pending = rpc(
			"browser.navigate",
			{
				url: "https://hold.example/",
				taskId: "ex-t2",
				timeoutMs: 30_000,
			},
			5_000,
		);
		const pendingError = pending.catch((err: unknown) => err);
		await waitForHeld(rpc, "ex-t2");

		const proc = connectionOf(adapter).process as ChildProcess;
		proc.kill("SIGKILL");
		await expect.poll(() => connectionOf(adapter).process).toBeNull();
		await expect.poll(() => reports.length).toBe(1);
		expect(reports[0]).toEqual({
			pluginName: "test",
			contextKeys: ["ex-t1"],
			origin: r.origin,
		});
		expect(await pendingError).toBeInstanceOf(PythonBridgeError);
		expect(adapter.hasLiveContext("ex-t1")).toBe(false);
		expect(adapter.getElementCache("ex-t1")).toBeNull();

		const r2 = await adapter.navigate("https://example.com/b", "ex-t3", 30_000);
		expect(r2.success).toBe(true);
		expect(r2.origin).not.toBe(r.origin);
		expect(reports).toHaveLength(1);
	});

	it("does not report a disconnect for intentional cleanupAll", async () => {
		await adapter.navigate("https://example.com/a", "in-t1", 30_000);
		await adapter.cleanupAll();
		expect(reports).toHaveLength(0);
	});

	it("ignores unknown/malformed notifications and id:null responses while keeping transport alive", async () => {
		await adapter.navigate("https://example.com/a", "mal-t1", 30_000);
		const rpc = directRpcOf(adapter);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await rpc("mock.emitRaw", {
				line: JSON.stringify({
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error" },
				}),
			});
			expect(errorSpy).not.toHaveBeenCalled();

			await rpc("mock.emitRaw", {
				line: JSON.stringify({
					jsonrpc: "2.0",
					method: "browser.unknown",
					params: {},
				}),
			});
			await rpc("mock.emitRaw", {
				line: JSON.stringify({
					jsonrpc: "2.0",
					method: "browser.event",
					params: { event: "disconnected" },
				}),
			});
			await rpc("mock.emitRaw", {
				line: JSON.stringify({
					jsonrpc: "2.0",
					method: "browser.event",
					params: { event: "weird", browserId: "x" },
				}),
			});
			expect(errorSpy.mock.calls.length).toBeGreaterThanOrEqual(3);

			const snap = await adapter.snapshot("mal-t1");
			expect(snap.success).toBe(true);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("ordinary request timeout kills the bridge and reports existing contexts", async () => {
		const r = await adapter.navigate(
			"https://example.com/seed",
			"to-t1",
			30_000,
		);
		expect(r.success).toBe(true);
		const rpc = directRpcOf(adapter);
		const held1 = rpc(
			"browser.navigate",
			{
				url: "https://hold.example/",
				taskId: "to-t2",
				timeoutMs: 30_000,
			},
			500,
		);
		const held1Error = held1.catch((err: unknown) => err);
		await waitForHeld(rpc, "to-t2");
		const held2 = rpc(
			"browser.navigate",
			{
				url: "https://hold.example/",
				taskId: "to-t3",
				timeoutMs: 30_000,
			},
			5_000,
		);
		const held2Error = held2.catch((err: unknown) => err);

		expect(await held1Error).toBeInstanceOf(PythonBridgeError);
		expect(await held2Error).toBeInstanceOf(PythonBridgeError);
		await expect.poll(() => reports.length).toBe(1);
		expect(reports[0]).toEqual({
			pluginName: "test",
			contextKeys: ["to-t1"],
			origin: r.origin,
		});
		expect(adapter.hasLiveContext("to-t1")).toBe(false);
	});
});

describeWithPython("describeQuirks integration", () => {
	it("starts the bridge and handshakes without launching a browser", async () => {
		const adapter = createAdapter();
		try {
			const descriptor = await describeQuirksOf(adapter);
			expect(descriptor).toEqual({ success: true, ...QUIRKS });
			expect(connectionOf(adapter).isReady()).toBe(true);

			const state = (await directRpcOf(adapter)("mock.getState", {})) as {
				browserId: string;
				sessions: string[];
			};
			expect(state.browserId).toBe("");
			expect(state.sessions).toEqual([]);
		} finally {
			await adapter.cleanupAll().catch(() => {});
		}
	});
});
