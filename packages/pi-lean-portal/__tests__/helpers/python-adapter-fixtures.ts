/**
 * Shared fixtures and seam helpers for PythonPluginAdapter tests.
 *
 * `privateMethod`, `connectionOf`, `registryOf`, `stderrOf`, `runHandshake`,
 * `stubRpc`, `directRpcOf`, and `describeQuirksOf` intentionally reach into
 * private adapter internals for tests that cannot observe those seams
 * deterministically.
 * White-box-only unit tests live in `python-adapter-seams.test.ts`; integration tests use
 * these helpers to drive or inspect the mock bridge.
 */

import { expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import {
	PythonPluginAdapter,
	type PythonBridgeConfig,
} from "../../backends/python-adapter/adapter.js";
import { BridgeContextRegistry } from "../../backends/python-adapter/context-registry.js";
import type {
	JsonRpcConnection,
	JsonRpcHandshakeCall,
} from "../../backends/python-adapter/jsonrpc-connection.js";
import { toRawRecord } from "../../backends/python-adapter/results.js";
import type { ResultBase } from "../../core/plugin-api.js";
import { QUIRKS, type QuirksData } from "../../core/shared/browser-data.js";

export const MOCK_BRIDGE_PATH = resolve(__dirname, "mock-python-bridge.py");

const tempDirs: string[] = [];

export function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

export function cleanupTempDirs(): void {
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	}
}

export const PYTHON_AVAILABLE = (() => {
	const result = spawnSync("python3", ["--version"], {
		stdio: "ignore",
		timeout: 5_000,
	});
	return result.status === 0;
})();

/** Create an adapter for testing, using the mock bridge. */
export function createNamedAdapter(
	name: string,
	overrides: Partial<PythonBridgeConfig> = {},
): PythonPluginAdapter {
	return new PythonPluginAdapter(name, {
		bridgeScript: MOCK_BRIDGE_PATH,
		pythonPath: "python3",
		...overrides,
	});
}

export function createAdapter(
	overrides: Partial<PythonBridgeConfig> = {},
): PythonPluginAdapter {
	return createNamedAdapter("test", overrides);
}

/** Safely access a private member on the adapter. */
export function privateMethod<T>(
	adapter: PythonPluginAdapter,
	name: string,
): T {
	return (adapter as unknown as Record<string, unknown>)[name] as T;
}

export function connectionOf(adapter: PythonPluginAdapter): JsonRpcConnection {
	return privateMethod<JsonRpcConnection>(adapter, "_connection");
}

export function registryOf(
	adapter: PythonPluginAdapter,
): BridgeContextRegistry {
	return privateMethod<BridgeContextRegistry>(adapter, "_registry");
}

export function stderrOf(adapter: PythonPluginAdapter): string {
	return connectionOf(adapter).stderr;
}

export function runHandshake(
	adapter: PythonPluginAdapter,
	call: JsonRpcHandshakeCall,
): Promise<void> {
	const fn = privateMethod<(call: JsonRpcHandshakeCall) => Promise<void>>(
		adapter,
		"_runHandshake",
	);
	return fn.call(adapter, call);
}

interface BridgeScriptOptions {
	dir?: string;
	prelude?: string[];
}

/**
 * Write a configurable Python bridge script to a temp directory.
 */
export function writeBridge(
	handlers: Record<string, string>,
	options: BridgeScriptOptions = {},
): string {
	const dir = options.dir ?? tempDir("pi-lean-portal-bridge-");
	const path = join(dir, "bridge.py");
	const lines: string[] = ["import json, sys"];

	if (options.prelude) lines.push(...options.prelude);

	lines.push(
		"for _line in sys.stdin:",
		"    _line = _line.strip()",
		"    if not _line: continue",
		"    _req = json.loads(_line)",
		"    _m = _req.get('method', '')",
		"    _rid = _req.get('id')",
	);
	const indent = (body: string): string[] =>
		body.split("\n").map((line) => `        ${line}`);
	const pingBody =
		handlers.ping ??
		`sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':'pong'}) + '\\n')`;
	const initBody =
		handlers["browser.init"] ??
		`sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':{'ok':True,'protocolVersion':2}}) + '\\n')`;
	const shutdownBody =
		handlers.shutdown ??
		`sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'result':'bye'}) + '\\n')\nsys.stdout.flush()\nbreak`;

	lines.push(
		"    if _m == 'ping':",
		...indent(pingBody),
		"    elif _m == 'browser.init':",
		...indent(initBody),
		"    elif _m == 'shutdown':",
		...indent(shutdownBody),
	);

	for (const [method, body] of Object.entries(handlers)) {
		if (["ping", "browser.init", "shutdown"].includes(method)) continue;
		lines.push(`    elif _m == ${JSON.stringify(method)}:`);
		lines.push(...indent(body));
	}

	lines.push(
		"    else:",
		`        sys.stdout.write(json.dumps({'jsonrpc':'2.0','id':_rid,'error':{'code':-32601,'message':'unknown:'+_m}}) + '\\n')`,
		"    sys.stdout.flush()",
	);

	writeFileSync(path, lines.join("\n"), "utf-8");
	return path;
}

export type DirectRpc = (
	method: string,
	params: Record<string, unknown>,
	timeoutMs?: number,
) => Promise<unknown>;

export type StubRpcImpl = (...args: Parameters<DirectRpc>) => unknown;

/** Stub the adapter's direct-RPC seam, optionally short-circuiting startup. */
export function stubRpc(
	adapter: PythonPluginAdapter,
	impl: StubRpcImpl,
	options: { ensureRunning?: boolean } = {},
): void {
	const fields = adapter as unknown as Record<string, unknown>;
	if (options.ensureRunning) fields["ensureRunning"] = async () => {};
	fields["_directRpcCall"] = impl;
}

export function directRpcOf(adapter: PythonPluginAdapter): DirectRpc {
	const fn = privateMethod<DirectRpc>(adapter, "_directRpcCall");
	return fn.bind(adapter);
}

export type QuirksDescriptor = ResultBase & QuirksData;

const QUIRK_KEYS = Object.keys(QUIRKS) as Array<keyof QuirksData>;

function asQuirkString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asQuirkBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function defaultQuirks(error: string): QuirksDescriptor {
	return { success: false, ...QUIRKS, error };
}

function mapQuirks(raw: Record<string, unknown>): QuirksDescriptor {
	const result: Record<string, unknown> = { success: true };
	for (const key of QUIRK_KEYS) {
		const fallback = QUIRKS[key];
		const value = raw[key];
		result[key] =
			typeof fallback === "string"
				? (asQuirkString(value) ?? fallback)
				: (asQuirkBoolean(value) ?? fallback);
	}
	// SAFETY: every key in QUIRK_KEYS is populated with its declared default type.
	return result as unknown as QuirksDescriptor;
}

/**
 * Query the bridge for its declared quirks flags via the
 * `browser.describeQuirks` RPC, starting and handshaking the bridge without
 * launching a browser. Test-only adapter seam.
 */
export async function describeQuirksOf(
	adapter: PythonPluginAdapter,
): Promise<QuirksDescriptor> {
	const ensureRunning = privateMethod<() => Promise<void>>(
		adapter,
		"ensureRunning",
	);
	try {
		await ensureRunning.call(adapter);
	} catch (err: unknown) {
		return defaultQuirks(err instanceof Error ? err.message : String(err));
	}
	try {
		const raw = await directRpcOf(adapter)("browser.describeQuirks", {});
		return mapQuirks(toRawRecord(raw));
	} catch (err: unknown) {
		return defaultQuirks(err instanceof Error ? err.message : String(err));
	}
}

export async function waitForHeld(
	rpc: DirectRpc,
	taskId: string,
): Promise<void> {
	await expect
		.poll(async () => {
			const current = (await rpc("mock.getState", {})) as {
				held: string[];
			};
			return current.held.includes(taskId);
		})
		.toBe(true);
}
