/**
 * Unit tests for JsonRpcConnection using an injected fake child process.
 *
 * Covers line framing, notifications, error responses, malformed/stale
 * messages, timeout-kill ordering, managed startup, and unexpected exit
 * handling without spawning Python.
 */

import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import {
	JsonRpcConnection,
	PythonBridgeError,
	type JsonRpcConnectionOptions,
} from "../backends/python-adapter/jsonrpc-connection.js";

class FakeProcess extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly stdin: EventEmitter & {
		destroyed: boolean;
		write: (line: string) => boolean;
	};
	readonly requests: Array<Record<string, unknown>> = [];
	readonly kill = vi.fn((_signal?: string) => {
		this.killed = true;
		return true;
	});
	killed = false;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;

	constructor() {
		super();
		const stdin = new EventEmitter() as EventEmitter & {
			destroyed: boolean;
			write: (line: string) => boolean;
		};
		stdin.destroyed = false;
		stdin.write = (line: string) => {
			this.requests.push(JSON.parse(line) as Record<string, unknown>);
			return true;
		};
		this.stdin = stdin;
	}

	emitExit(
		code: number | null,
		signal: NodeJS.Signals | null = null,
		close = true,
	): void {
		this.exitCode = code;
		this.signalCode = signal;
		this.emit("exit", code, signal);
		if (close) this.emitClose(code, signal);
	}

	emitClose(
		code: number | null = this.exitCode,
		signal: NodeJS.Signals | null = this.signalCode,
	): void {
		this.emit("close", code, signal);
	}
}

function setup(options: Partial<JsonRpcConnectionOptions> = {}) {
	let proc: FakeProcess | undefined;
	const onNotification = vi.fn();
	const onExit = vi.fn();
	const onProcessError = vi.fn();
	const onForcedStop = vi.fn();
	const spawnProcess = vi.fn(() => {
		proc = new FakeProcess();
		return proc as unknown as ChildProcess;
	});
	const connection = new JsonRpcConnection({
		label: "test",
		transportTimeoutMs: 1_000,
		spawnProcess,
		onNotification,
		onExit,
		onProcessError,
		onForcedStop,
		...options,
	});
	return {
		connection,
		spawnProcess,
		getProc: () => {
			if (!proc) throw new Error("process not spawned");
			return proc;
		},
		onNotification,
		onExit,
		onProcessError,
		onForcedStop,
	};
}

const SPAWN = {
	command: "python3",
	args: ["bridge.py"],
	env: { PATH: "/bin" },
};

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

	it("preserves error data when provided", () => {
		const tb =
			'Traceback (most recent call last):\n  File "x.py", line 1\nRuntimeError: fail';
		const err = new PythonBridgeError({
			code: -32000,
			message: "fail",
			data: { traceback: tb },
		});
		expect(err.data?.traceback).toBe(tb);
	});

	it("works without data", () => {
		const err = new PythonBridgeError({
			code: -32700,
			message: "Parse error",
		});
		expect(err.data).toBeUndefined();
	});
});

describe("JsonRpcConnection", () => {
	it("spawns with the supplied spec and frames chunked responses/notifications", async () => {
		const ctx = setup();
		const generation = ctx.connection.start(SPAWN);
		expect(generation).toBe(1);
		expect(ctx.spawnProcess).toHaveBeenCalledWith("python3", ["bridge.py"], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { PATH: "/bin" },
		});

		const pending = ctx.connection.request("ping", {}, 1_000);
		const proc = ctx.getProc();
		const request = proc.requests[0];
		expect(request?.method).toBe("ping");
		const id = request?.id as number;

		proc.stdout.write(`{"jsonrpc":"2.0","id":${id},"res`);
		proc.stdout.write(
			'ult":"pong"}\n{"jsonrpc":"2.0","method":"browser.event","params":{"event":"disconnected"}}\n',
		);

		await expect(pending).resolves.toBe("pong");
		expect(ctx.onNotification).toHaveBeenCalledWith("browser.event", {
			event: "disconnected",
		});
	});

	it("decodes UTF-8 characters split across stdout and stderr chunks", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const pending = ctx.connection.request("ping", {}, 1_000);
		const proc = ctx.getProc();
		const id = proc.requests[0]?.id as number;

		const response = Buffer.from(
			`{"jsonrpc":"2.0","id":${id},"result":"caf\u00e9 \ud83d\ude00"}\n`,
			"utf8",
		);
		const split = (response.indexOf(Buffer.from("\u00e9")) ?? 0) + 1;
		proc.stdout.write(response.subarray(0, split));
		proc.stdout.write(response.subarray(split));

		await expect(pending).resolves.toBe("caf\u00e9 \ud83d\ude00");

		const stderrBytes = Buffer.from("warn: na\u00efve \ud83d\ude00\n", "utf8");
		const stderrSplit = (stderrBytes.indexOf(Buffer.from("\u00ef")) ?? 0) + 1;
		proc.stderr.write(stderrBytes.subarray(0, stderrSplit));
		proc.stderr.write(stderrBytes.subarray(stderrSplit));
		proc.emitExit(1, null);

		expect(ctx.onExit).toHaveBeenCalledWith({
			code: 1,
			signal: null,
			intentional: false,
			stderr: "warn: na\u00efve \ud83d\ude00\n",
		});
	});

	it("bounds accumulated stderr to a tail", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const proc = ctx.getProc();
		proc.stderr.write(Buffer.from("A".repeat(20_000) + "TAIL"));
		expect(ctx.connection.stderr.startsWith("[stderr truncated]\n")).toBe(true);
		expect(ctx.connection.stderr.endsWith("TAIL")).toBe(true);
		expect(ctx.connection.stderr.length).toBeLessThan(17_000);
	});

	it("rejects JSON-RPC error responses and ignores malformed/stale lines", async () => {
		const consoleError = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		try {
			const ctx = setup();
			ctx.connection.start(SPAWN);
			const proc = ctx.getProc();

			proc.stdout.write("not json\n");
			proc.stdout.write("[1,2]\n");
			proc.stdout.write('{"jsonrpc":"2.0","method":42}\n');
			proc.stdout.write('{"jsonrpc":"2.0","id":999,"result":null}\n');
			expect(ctx.connection.hasLiveProcess()).toBe(true);

			const pending = ctx.connection.request("browser.error", {}, 1_000);
			const id = proc.requests[0]?.id as number;
			proc.stdout.write(
				`${JSON.stringify({
					jsonrpc: "2.0",
					id,
					error: {
						code: -32000,
						message: "boom",
						data: { traceback: "Traceback ..." },
					},
				})}\n`,
			);

			await expect(pending).rejects.toMatchObject({
				name: "PythonBridgeError",
				code: -32000,
				message: "boom",
				data: { traceback: "Traceback ..." },
			});
			expect(consoleError).toHaveBeenCalled();
			expect(consoleError).toHaveBeenCalledWith(
				expect.stringContaining("Malformed notification from bridge"),
			);
		} finally {
			consoleError.mockRestore();
		}
	});

	it("times out, kills the process, and reports forced disconnect", async () => {
		vi.useFakeTimers();
		try {
			const ctx = setup();
			ctx.connection.start(SPAWN);
			const pending = ctx.connection.request("slow", {}, 100);
			const assertion = expect(pending).rejects.toMatchObject({
				code: -32001,
				message: "Request timed out after 100ms: slow",
			});

			await vi.advanceTimersByTimeAsync(100);
			await assertion;
			expect(ctx.getProc().kill).toHaveBeenCalledWith("SIGTERM");
			expect(ctx.onForcedStop).toHaveBeenCalledWith(true);
			expect(ctx.connection.hasLiveProcess()).toBe(false);
			expect(ctx.connection.exitCode).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("reports process errors through the hook and finalizes the connection", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const pending = ctx.connection.request("ping", {}, 1_000);
		const assertion = expect(pending).rejects.toBeInstanceOf(PythonBridgeError);
		const error = new Error("spawn ENOENT");
		const proc = ctx.getProc();
		proc.emit("error", error);
		await assertion;
		expect(ctx.onProcessError).toHaveBeenCalledWith(error, {
			code: null,
			signal: null,
			intentional: false,
			stderr: "",
		});
		expect(ctx.connection.hasLiveProcess()).toBe(false);
		expect(ctx.connection.process).toBeNull();
		expect(proc.kill).toHaveBeenCalledWith("SIGTERM");

		// A late exit event for the failed generation is ignored.
		proc.emitExit(1, null);
		expect(ctx.onExit).not.toHaveBeenCalled();
	});

	it("rejects pending requests when stdin emits an error", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const pending = ctx.connection.request("ping", {}, 1_000);
		const assertion = expect(pending).rejects.toMatchObject({
			message: "Python bridge process error: EPIPE",
		});
		const proc = ctx.getProc();
		const error = new Error("EPIPE");
		proc.stdin.emit("error", error);
		await assertion;
		expect(ctx.onProcessError).toHaveBeenCalledWith(error, {
			code: null,
			signal: null,
			intentional: false,
			stderr: "",
		});
		expect(ctx.connection.hasLiveProcess()).toBe(false);
		expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
	});

	it("marks a process error during intentional shutdown", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const stopping = ctx.connection.shutdown(1_000);
		const proc = ctx.getProc();
		const error = new Error("kill failed");
		proc.emit("error", error);
		await stopping;
		expect(ctx.onProcessError).toHaveBeenCalledWith(error, {
			code: null,
			signal: null,
			intentional: true,
			stderr: "",
		});
	});

	it("rejects pending requests and terminates the live prior process when restarted", async () => {
		const ctx = setup();
		const first = ctx.connection.start(SPAWN);
		const oldProc = ctx.getProc();
		const pending = ctx.connection.request("ping", {}, 1_000);
		const assertion = expect(pending).rejects.toMatchObject({
			message: "Python bridge restarted before request completed",
		});
		const second = ctx.connection.start(SPAWN);
		await assertion;
		expect(second).toBeGreaterThan(first);
		expect(oldProc.kill).toHaveBeenCalledWith("SIGTERM");
		expect(ctx.onForcedStop).toHaveBeenCalledWith(false);
	});

	it("fails pending requests and reports exit metadata when the process exits", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const pending = ctx.connection.request("browser.navigate", {}, 1_000);
		const assertion = expect(pending).rejects.toBeInstanceOf(PythonBridgeError);
		const proc = ctx.getProc();
		proc.stderr.write(Buffer.from("boom stderr"));
		proc.emitExit(1, null);

		await assertion;
		expect(ctx.onExit).toHaveBeenCalledWith({
			code: 1,
			signal: null,
			intentional: false,
			stderr: "boom stderr",
		});
		expect(ctx.connection.process).toBeNull();
		expect(ctx.connection.exitCode).toBe(1);
	});

	it("marks a graceful shutdown as intentional", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const stopping = ctx.connection.shutdown(1_000);
		const proc = ctx.getProc();
		const request = proc.requests[0];
		expect(request?.method).toBe("shutdown");
		proc.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: request?.id,
				result: "shutting_down",
			})}\n`,
		);
		await new Promise((resolve) => setImmediate(resolve));
		proc.emitExit(0, null);
		await stopping;

		expect(ctx.onExit).toHaveBeenCalledWith({
			code: 0,
			signal: null,
			intentional: true,
			stderr: "",
		});
		expect(ctx.onForcedStop).not.toHaveBeenCalled();
		expect(ctx.connection.exitCode).toBe(0);
	});

	it("escalates shutdown from SIGTERM to SIGKILL when the process refuses to exit", async () => {
		vi.useFakeTimers();
		try {
			const ctx = setup();
			ctx.connection.start(SPAWN);
			const stopping = ctx.connection.shutdown(50);
			await vi.runAllTimersAsync();
			await stopping;

			const kill = ctx.getProc().kill;
			expect(kill.mock.calls.map(([signal]) => signal)).toEqual([
				"SIGTERM",
				"SIGKILL",
			]);
			expect(ctx.connection.process).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it("escalates manual kill to SIGKILL after the grace delay", () => {
		vi.useFakeTimers();
		try {
			const ctx = setup();
			ctx.connection.start(SPAWN);
			const proc = ctx.getProc();
			ctx.connection.kill({ notifyForcedStop: false });

			expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
			expect(proc.kill).not.toHaveBeenCalledWith("SIGKILL");

			vi.advanceTimersByTime(500);
			expect(proc.kill).toHaveBeenCalledWith("SIGKILL");
		} finally {
			vi.useRealTimers();
		}
	});

	it("drains stdout and stderr written before exit before finalizing", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const pending = ctx.connection.request("ping", {}, 1_000);
		const proc = ctx.getProc();
		const id = proc.requests[0]?.id as number;

		proc.emitExit(0, null, false);
		expect(ctx.connection.hasLiveProcess()).toBe(false);
		expect(ctx.connection.exitCode).toBe(0);
		expect(ctx.onExit).not.toHaveBeenCalled();

		proc.stderr.write(Buffer.from("late stderr\n"));
		proc.stdout.write(
			`${JSON.stringify({ jsonrpc: "2.0", id, result: "pong" })}\n`,
		);
		await expect(pending).resolves.toBe("pong");
		expect(ctx.onExit).not.toHaveBeenCalled();

		proc.emitClose(0, null);
		expect(ctx.onExit).toHaveBeenCalledWith({
			code: 0,
			signal: null,
			intentional: false,
			stderr: "late stderr\n",
		});
	});

	it("finalizes via fallback when close never arrives", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const pending = ctx.connection.request("ping", {}, 1_000);
		const assertion = expect(pending).rejects.toBeInstanceOf(PythonBridgeError);
		const proc = ctx.getProc();

		proc.emitExit(1, null, false);
		await assertion;
		expect(ctx.onExit).toHaveBeenCalledWith({
			code: 1,
			signal: null,
			intentional: false,
			stderr: "",
		});
		expect(ctx.connection.hasLiveProcess()).toBe(false);
	});

	it("finalizes an exited generation before starting a new one", async () => {
		const ctx = setup();
		const first = ctx.connection.start(SPAWN);
		const pending = ctx.connection.request("ping", {}, 1_000);
		const assertion = expect(pending).rejects.toBeInstanceOf(PythonBridgeError);
		const oldProc = ctx.getProc();
		oldProc.emitExit(1, null, false);

		const second = ctx.connection.start(SPAWN);
		await assertion;
		expect(second).toBeGreaterThan(first);
		expect(ctx.onExit).toHaveBeenCalledWith({
			code: 1,
			signal: null,
			intentional: false,
			stderr: "",
		});
		expect(ctx.connection.process).not.toBeNull();

		oldProc.emitClose(1, null);
		expect(ctx.onExit).toHaveBeenCalledTimes(1);
	});

	it("finalizes when the process exits before the handshake starts", async () => {
		const ctx = setup();
		const handshake = vi.fn(async () => {});
		const startup = ctx.connection.ensureStarted(SPAWN, handshake);
		const proc = ctx.getProc();
		proc.emitExit(1, null, false);
		const assertion = expect(startup).rejects.toThrow(
			"Process exited before handshake (code: 1, signal: null)",
		);
		await assertion;
		expect(ctx.onExit).toHaveBeenCalledWith({
			code: 1,
			signal: null,
			intentional: false,
			stderr: "",
		});
		expect(ctx.onForcedStop).not.toHaveBeenCalled();
	});

	it("waits for already-exited finalization when shutdown starts", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const proc = ctx.getProc();
		proc.emitExit(1, null, false);

		const stopping = ctx.connection.shutdown(1_000);
		let settled = false;
		void stopping.then(() => {
			settled = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(settled).toBe(false);

		proc.emitClose(1, null);
		await stopping;
		expect(ctx.onExit).toHaveBeenCalledWith({
			code: 1,
			signal: null,
			intentional: false,
			stderr: "",
		});
	});

	it("waits for exit finalization before graceful shutdown resolves", async () => {
		const ctx = setup();
		ctx.connection.start(SPAWN);
		const stopping = ctx.connection.shutdown(1_000);
		const proc = ctx.getProc();
		const request = proc.requests[0];
		proc.stdout.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: request?.id,
				result: "shutting_down",
			})}\n`,
		);
		await new Promise((resolve) => setImmediate(resolve));
		proc.emitExit(0, null, false);

		let settled = false;
		void stopping.then(() => {
			settled = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(settled).toBe(false);

		proc.emitClose(0, null);
		await stopping;
		expect(ctx.onExit).toHaveBeenCalledWith({
			code: 0,
			signal: null,
			intentional: true,
			stderr: "",
		});
		expect(ctx.onForcedStop).not.toHaveBeenCalled();
	});

	it("ensureStarted runs the injected handshake once and reuses a ready process", async () => {
		const ctx = setup();
		let releaseHandshake!: () => void;
		const handshakeGate = new Promise<void>((resolve) => {
			releaseHandshake = resolve;
		});
		let calls = 0;
		const handshake = vi.fn(async (call) => {
			calls++;
			const proc = ctx.getProc();
			const ping = call("ping", {}, 1_000);
			const id = proc.requests.at(-1)?.id;
			proc.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, result: "pong" })}\n`,
			);
			await ping;
			if (calls === 1) await handshakeGate;
		});

		const first = ctx.connection.ensureStarted(SPAWN, handshake);
		const second = ctx.connection.ensureStarted(SPAWN, handshake);
		await new Promise((resolve) => setImmediate(resolve));
		expect(ctx.spawnProcess).toHaveBeenCalledTimes(1);
		expect(handshake).toHaveBeenCalledTimes(1);

		releaseHandshake();
		await Promise.all([first, second]);
		expect(ctx.connection.isReady()).toBe(true);

		await expect(
			ctx.connection.ensureStarted(SPAWN, handshake),
		).resolves.toBeUndefined();
		expect(ctx.spawnProcess).toHaveBeenCalledTimes(1);
		expect(handshake).toHaveBeenCalledTimes(1);
	});

	it("ensureStarted kills the process on handshake failure and allows a retry", async () => {
		const ctx = setup();
		const handshake = vi.fn(async () => {
			throw new Error("bad handshake");
		});
		await expect(
			ctx.connection.ensureStarted(SPAWN, handshake),
		).rejects.toThrow("bad handshake");
		expect(ctx.getProc().kill).toHaveBeenCalledWith("SIGTERM");
		expect(ctx.connection.hasLiveProcess()).toBe(false);
		expect(ctx.connection.isReady()).toBe(false);
		expect(ctx.onForcedStop).toHaveBeenCalledWith(false);

		const retryHandshake = vi.fn(async (call) => {
			const proc = ctx.getProc();
			const ping = call("ping", {}, 1_000);
			const id = proc.requests.at(-1)?.id;
			proc.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, result: "pong" })}\n`,
			);
			await ping;
		});
		await expect(
			ctx.connection.ensureStarted(SPAWN, retryHandshake),
		).resolves.toBeUndefined();
		expect(ctx.spawnProcess).toHaveBeenCalledTimes(2);
		expect(ctx.connection.isReady()).toBe(true);
	});

	it("ensureStarted rejects startup on a spawn error before the handshake", async () => {
		const ctx = setup();
		const handshake = vi.fn(async () => {});
		const startup = ctx.connection.ensureStarted(SPAWN, handshake);
		const error = new Error("spawn ENOENT");
		ctx.getProc().emit("error", error);
		await expect(startup).rejects.toThrow(
			"Failed to spawn process: spawn ENOENT",
		);
		expect(handshake).not.toHaveBeenCalled();
		expect(ctx.connection.hasLiveProcess()).toBe(false);
		expect(ctx.connection.isReady()).toBe(false);
		expect(ctx.onProcessError).toHaveBeenCalledWith(error, {
			code: null,
			signal: null,
			intentional: false,
			stderr: "",
		});
	});

	it("ensureStarted rejects when the process exits before the handshake completes", async () => {
		const ctx = setup();
		const handshake = vi.fn(async () => {});
		const startup = ctx.connection.ensureStarted(SPAWN, handshake);
		ctx.getProc().emitExit(1, null);
		await expect(startup).rejects.toThrow(
			"Process exited before handshake (code: 1, signal: null)",
		);
		expect(handshake).not.toHaveBeenCalled();
		expect(ctx.connection.isReady()).toBe(false);
	});
});
