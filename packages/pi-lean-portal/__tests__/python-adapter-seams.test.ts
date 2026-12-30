/**
 * White-box seam tests for PythonPluginAdapter.
 *
 * These tests stub or call private adapter methods directly because the
 * branches they cover (constructor validation, capabilities, clearCookies
 * filter wiring, result wiring, snapshot classification, handshake policy,
 * launch spec assembly) are deterministic seams that real subprocesses cannot
 * isolate cleanly. Integration coverage lives in the lifecycle and cancellation
 * suites.
 */

import { describe, it, expect, vi } from "vitest";
import { join } from "node:path";

import {
	PythonBridgeError,
	PythonPluginAdapter,
	type PythonBridgeConfig,
} from "../backends/python-adapter/adapter.js";
import { BridgeContextRegistry } from "../backends/python-adapter/context-registry.js";
import type { JsonRpcHandshakeCall } from "../backends/python-adapter/jsonrpc-connection.js";
import {
	buildPythonLaunchSpec,
	buildPythonPath,
} from "../backends/python-adapter/launch.js";
import { DEFAULT_BACKENDS_ROOT } from "../core/plugin-config.js";
import { EXTRACTOR_SCRIPT } from "../core/shared/dom-extractor.js";
import {
	MOCK_BRIDGE_PATH,
	connectionOf,
	createAdapter,
	createNamedAdapter,
	runHandshake,
	stubRpc,
} from "./helpers/python-adapter-fixtures.js";

describe("constructor validation", () => {
	it.each([
		{ label: "empty", bridgeScript: "" },
		{ label: "omitted", bridgeScript: undefined },
	])("throws when bridgeScript is $label", ({ bridgeScript }) => {
		expect(
			() =>
				new PythonPluginAdapter("test", {
					bridgeScript,
				} as unknown as PythonBridgeConfig),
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
});

describe("capabilities", () => {
	it("uses default capabilities when no overrides provided", () => {
		const adapter = new PythonPluginAdapter("test", {
			bridgeScript: MOCK_BRIDGE_PATH,
		});
		expect(adapter.capabilities.supportsFullPageScreenshot).toBe(true);
		expect(adapter.capabilities.supportsJavaScriptEvaluate).toBe(true);
		expect(adapter.capabilities.engine).toBe("chromium");
	});

	it("merges overrides into defaults", () => {
		const adapter = new PythonPluginAdapter("test", {
			bridgeScript: MOCK_BRIDGE_PATH,
			capabilities: {
				engine: "firefox",
			},
		});
		expect(adapter.capabilities.engine).toBe("firefox");
		// Defaults preserved
		expect(adapter.capabilities.supportsFullPageScreenshot).toBe(true);
	});
});

// clearCookies filter wiring (Python not required — direct-RPC stubbed): the
// ClearCookiesOptions presence-vs-truthiness contract — an empty string is
// a present filter value and must be forwarded to the bridge, never dropped
// (dropping it would widen a name-filtered removal to a whole-jar clear).
type RpcCall = { method: string; params: Record<string, unknown> };

describe("clearCookies filter params", () => {
	function stubClearRpc(adapter: PythonPluginAdapter, calls: RpcCall[]): void {
		stubRpc(adapter, (method, params) => {
			calls.push({ method, params });
			return { success: true };
		});
	}

	it("an empty-string filter value is forwarded as present, not dropped", async () => {
		const adapter = createAdapter();
		const calls: RpcCall[] = [];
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
		const calls: RpcCall[] = [];
		stubClearRpc(adapter, calls);
		await adapter.clearCookies("t1");
		expect(calls).toEqual([
			{ method: "browser.clearCookies", params: { taskId: "t1" } },
		]);
	});
});

describe("BridgeContextRegistry disconnected browser memory", () => {
	it("retains remembered ids for the current generation until cleared or restarted", () => {
		const registry = new BridgeContextRegistry();
		for (let i = 0; i < 70; i++) {
			registry.markBrowserDisconnected(`b-${i}`, 1, true);
		}
		expect(registry.isBrowserDisconnected("b-0", 1)).toBe(true);
		expect(registry.isBrowserDisconnected("b-69", 1)).toBe(true);

		registry.clearDisconnectedBrowserIds();
		expect(registry.isBrowserDisconnected("b-0", 1)).toBe(false);
		expect(registry.isBrowserDisconnected("b-69", 1)).toBe(false);

		registry.markBrowserDisconnected("b-70", 1, true);
		expect(registry.isBrowserDisconnected("b-70", 2)).toBe(false);
	});

	it("can mark a disconnect without remembering its id", () => {
		const registry = new BridgeContextRegistry();
		registry.markBrowserDisconnected("b-0", 1, false);
		expect(registry.isBrowserDisconnected("b-0", 1)).toBe(false);
	});
});

// ══════════════════════════════════════════════════════════════════════
//  browser.init RPC
// ══════════════════════════════════════════════════════════════════════

describe("browser.init handshake policy", () => {
	it("sends browser.init exactly once after ping, before any other RPC", async () => {
		const adapter = createAdapter();
		const calls: string[] = [];
		const call: JsonRpcHandshakeCall = async (method) => {
			calls.push(method);
			return method === "ping" ? "pong" : { ok: true, protocolVersion: 2 };
		};

		await runHandshake(adapter, call);

		expect(calls).toEqual(["ping", "browser.init"]);
	});

	it("forwards the plugin config dict to browser.init", async () => {
		const launchConfig = { launch: { headless: true, os: "windows" } };
		const adapter = createAdapter();
		await adapter.init(launchConfig);
		let initParams: Record<string, unknown> | undefined;

		await runHandshake(adapter, async (method, params) => {
			if (method === "ping") return "pong";
			initParams = params;
			return { ok: true, protocolVersion: 2 };
		});

		expect(initParams).toEqual({
			config: {
				...launchConfig,
				// The adapter merges the read-only extractor script into the
				// config so stealth backends can opt into the CSP-safe eval quirk.
				readOnlyExtractorScript: EXTRACTOR_SCRIPT,
			},
			protocolVersion: 2,
		});
	});

	it("rejects with a 'bridge too old' message when browser.init is unknown", async () => {
		const adapter = createAdapter();
		const call: JsonRpcHandshakeCall = async (method) => {
			if (method === "ping") return "pong";
			throw new PythonBridgeError({
				code: -32601,
				message: "Method not found: browser.init",
			});
		};

		await expect(runHandshake(adapter, call)).rejects.toThrow(
			/browser\.init \(bridge too old/,
		);
	});

	it.each([
		{
			label: "init-missing-version",
			init: {
				kind: "result" as const,
				value: { ok: true },
			},
			errorPatterns: [/protocol version 2/i, /init-missing-version/],
		},
		{
			label: "init-wrong-version",
			init: {
				kind: "result" as const,
				value: { ok: true, protocolVersion: 1 },
			},
			errorPatterns: [/protocol version 2/i, /init-wrong-version/],
		},
		{
			label: "init-protocol-error",
			init: {
				kind: "error" as const,
				value: new PythonBridgeError({
					code: -32004,
					message: "Python Playwright 1.50.0 is too old; upgrade",
				}),
			},
			errorPatterns: [
				/browser\.init compatibility/,
				/Python Playwright 1\.50\.0 is too old/,
			],
		},
	] as const)(
		"rejects invalid browser.init result ($label)",
		async ({ label, init, errorPatterns }) => {
			const adapter = createNamedAdapter(label);
			const calls: string[] = [];
			const call: JsonRpcHandshakeCall = async (method) => {
				calls.push(method);
				if (method === "ping") return "pong";
				if (init.kind === "error") throw init.value;
				return init.value;
			};

			let caught: unknown;
			try {
				await runHandshake(adapter, call);
			} catch (err: unknown) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(Error);
			const message = (caught as Error).message;
			for (const pattern of errorPatterns) {
				expect(message).toMatch(pattern);
			}
			expect(message).not.toMatch(/Ping handshake/);
			expect(calls).toEqual(["ping", "browser.init"]);
		},
	);
});

// ═════════════════════════════════════════════════════════════════════
//  PYTHONPATH injection
// ═════════════════════════════════════════════════════════════════════

describe("buildPythonPath — PYTHONPATH injection", () => {
	it("includes the package python-base directory when PYTHONPATH is unset", () => {
		expect(buildPythonPath(undefined)).toContain(
			join(DEFAULT_BACKENDS_ROOT, "python-base"),
		);
	});

	it("appends the package path after an existing PYTHONPATH (user entries keep precedence)", () => {
		const userEntry = "/some/user/path";
		const value = buildPythonPath(userEntry);
		const expected = join(DEFAULT_BACKENDS_ROOT, "python-base");
		expect(value).toContain(userEntry);
		expect(value).toContain(expected);
		// Appended (not prepended): the user's entry comes first.
		expect(value.indexOf(userEntry)).toBeLessThan(value.indexOf(expected));
	});
});

describe("buildPythonLaunchSpec — spawn spec assembly", () => {
	it("uses defaults and injects Python env over the base env", () => {
		const spec = buildPythonLaunchSpec(
			{ bridgeScript: "/tmp/bridge.py" },
			{ PATH: "/bin", PYTHONPATH: "/user/path" },
		);
		expect(spec.command).toBe("python3");
		expect(spec.args).toEqual(["/tmp/bridge.py"]);
		expect(spec.env.PATH).toBe("/bin");
		expect(spec.env.PYTHONUNBUFFERED).toBe("1");
		expect(spec.env.PYTHONIOENCODING).toBe("utf-8");
		expect(spec.env.PYTHONPATH).toContain("/user/path");
		expect(spec.env.PYTHONPATH).toContain(
			join(DEFAULT_BACKENDS_ROOT, "python-base"),
		);
	});

	it("applies a custom interpreter and passes extra args after the bridge script", () => {
		const spec = buildPythonLaunchSpec(
			{
				bridgeScript: "/tmp/bridge.py",
				pythonPath: "/venv/bin/python",
				pythonArgs: ["-u", "--flag"],
			},
			{},
		);
		expect(spec.command).toBe("/venv/bin/python");
		expect(spec.args).toEqual(["/tmp/bridge.py", "-u", "--flag"]);
	});
});

describe("simple result wiring", () => {
	it("routes cookie payloads through the result mapper", async () => {
		const adapter = createAdapter();
		stubRpc(adapter, async () => ({
			success: true,
			cookies: [{ name: "a", value: "b" }],
		}));

		expect(await adapter.getCookies("t1")).toEqual({
			success: true,
			cookies: [{ name: "a", value: "b" }],
		});
	});

	it("treats non-object RPC payloads as failed results without throwing", async () => {
		const adapter = createAdapter();
		stubRpc(adapter, async () => null);

		await expect(adapter.click("t1", "e1")).resolves.toEqual({
			success: false,
		});
		await expect(adapter.getCookies("t1")).resolves.toEqual({
			success: false,
			cookies: [],
		});
	});
});

describe("snapshot result fields", () => {
	it("passes through url, title and failure errorKind", async () => {
		const adapter = createAdapter();
		stubRpc(adapter, async () => ({
			success: true,
			snapshot: "- @e1 [link] Live",
			elementCount: 1,
			url: "https://live.example/",
			title: "Live Page",
			elements: {},
		}));
		const ok = await adapter.snapshot("s-t1");
		expect(ok.success).toBe(true);
		expect(ok.url).toBe("https://live.example/");
		expect(ok.title).toBe("Live Page");

		stubRpc(adapter, async () => ({
			success: false,
			snapshot: "",
			elementCount: 0,
			error: "Page is closed.",
			errorKind: "page-closed",
		}));
		const closed = await adapter.snapshot("s-t1");
		expect(closed.success).toBe(false);
		expect(closed.errorKind).toBe("page-closed");

		stubRpc(adapter, async () => {
			throw new PythonBridgeError({
				code: -32001,
				message: "transport failed",
			});
		});
		const failed = await adapter.snapshot("s-t1");
		expect(failed.success).toBe(false);
		expect(failed.errorKind).toBe("context-gone");
	});

	it("leaves errorKind undefined when the snapshot RPC fails with a live bridge", async () => {
		const adapter = createAdapter();
		vi.spyOn(connectionOf(adapter), "hasLiveProcess").mockReturnValue(true);
		stubRpc(adapter, async () => {
			throw new PythonBridgeError({
				code: -32601,
				message: "Method not found: browser.snapshot",
			});
		});
		const failed = await adapter.snapshot("s-live");
		expect(failed.success).toBe(false);
		expect(failed.errorKind).toBeUndefined();
	});
});
