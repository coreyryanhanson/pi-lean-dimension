/**
 * JsonRpcConnection — subprocess + newline-delimited JSON-RPC 2.0 transport
 * for the Python browser bridge.
 *
 * Owns the child process lifecycle (spawn, managed single-flight startup,
 * exit, graceful shutdown, kill), stderr capture, request IDs/pending
 * requests/timers, line framing, and response/notification parsing. The
 * browser-specific handshake policy lives in `handshake.ts` and plugin state
 * in `PythonPluginAdapter`; process events are reported through hooks so
 * disconnect/page cleanup ordering stays adapter-owned.
 */

import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import { PROTOCOL } from "../../core/shared/browser-data.js";

export const DEFAULT_TRANSPORT_TIMEOUT_MS = 60_000;
const STDERR_TAIL_LIMIT = 16 * 1024;
const STDERR_TRUNCATION_MARKER = "[stderr truncated]\n";

// A child can exit before its stdio closes; bound the drain if a descendant
// keeps the pipe open after the child dies.
const EXIT_DRAIN_FALLBACK_MS = 250;

const { applicationError: APPLICATION_ERROR, timeoutError: TIMEOUT_ERROR } =
	PROTOCOL.errorCodes;

// ─── Custom error ─────────────────────────────────────────────────────

/**
 * Error thrown when the Python bridge returns a JSON-RPC error response
 * or when a transport-level failure occurs.
 */
export interface PythonBridgeErrorData {
	[key: string]: unknown;
}

export class PythonBridgeError extends Error {
	/** JSON-RPC error code */
	readonly code: number;
	/** Raw JSON-RPC error data (liveness fields, cancellation metadata, …) */
	readonly data?: PythonBridgeErrorData;

	constructor(error: {
		code: number;
		message: string;
		data?: PythonBridgeErrorData;
	}) {
		super(error.message);
		this.name = "PythonBridgeError";
		this.code = error.code;

		if (error.data !== undefined) {
			this.data = error.data;
		}
	}
}

// ─── Connection interfaces ────────────────────────────────────────────

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (reason: unknown) => void;
	timer: ReturnType<typeof setTimeout> | null;
}

export interface RpcRequestHandle {
	id: number;
	clearTimer(): void;
	rearmTimer(remainingMs: number): void;
	ignore(): void;
}

export interface JsonRpcConnectionExit {
	code: number | null;
	signal: string | null;
	intentional: boolean;
	stderr: string;
}

export type SpawnProcess = (
	command: string,
	args: readonly string[],
	options: {
		stdio: ["pipe", "pipe", "pipe"];
		env: NodeJS.ProcessEnv;
	},
) => ChildProcess;

export interface JsonRpcConnectionOptions {
	/** Plugin name used in diagnostic log prefixes. */
	label: string;
	/** Default wall-clock request timeout in milliseconds. */
	transportTimeoutMs?: number;
	/** Injectable spawn seam for unit tests. */
	spawnProcess?: SpawnProcess;
	onNotification: (method: string, params: unknown) => void;
	onExit: (info: JsonRpcConnectionExit) => void;
	onProcessError: (err: Error, info: JsonRpcConnectionExit) => void;
	onForcedStop: (reportDisconnect: boolean) => void;
}

export interface JsonRpcConnectionSpawnSpec {
	command: string;
	args: readonly string[];
	env: NodeJS.ProcessEnv;
}

export type JsonRpcHandshakeCall = (
	method: string,
	params: Record<string, unknown>,
	timeoutMs?: number,
) => Promise<unknown>;

export type JsonRpcHandshake = (call: JsonRpcHandshakeCall) => Promise<void>;

export interface JsonRpcRequestOptions {
	killOnTimeout?: boolean;
	prepare?: (handle: RpcRequestHandle) => void;
}

interface ProcessRun {
	process: ChildProcess | null;
	exitCode: number | null;
	ready: boolean;
	active: boolean;
	intentionalShutdown: boolean;
	stderrAccumulated: string;
	buffer: string;
	pendingExit: {
		code: number | null;
		signal: string | null;
		timer: ReturnType<typeof setTimeout>;
	} | null;
	finalizeWaiters: Array<() => void>;
}

interface StartupFailure {
	run: ProcessRun;
	reject: (reason: Error) => void;
	error: Error | null;
}

// ─── Connection ───────────────────────────────────────────────────────

export class JsonRpcConnection {
	private readonly _label: string;
	private readonly _transportTimeoutMs: number;
	private readonly _spawnProcess: SpawnProcess;
	private readonly _onNotification: (method: string, params: unknown) => void;
	private readonly _onExit: (info: JsonRpcConnectionExit) => void;
	private readonly _onProcessError: (
		err: Error,
		info: JsonRpcConnectionExit,
	) => void;
	private readonly _onForcedStop: (reportDisconnect: boolean) => void;

	// ── Process state ──────────────────────────────────────────
	private _run: ProcessRun | null = null;
	private _generation = 0;
	private _startupPromise: Promise<void> | null = null;
	private _startupFailure: StartupFailure | null = null;

	// ── JSON-RPC state ─────────────────────────────────────────
	private _reqId = 0;
	private _pending = new Map<number, PendingRequest>();

	constructor(options: JsonRpcConnectionOptions) {
		this._label = options.label;
		this._transportTimeoutMs =
			options.transportTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
		this._spawnProcess = options.spawnProcess ?? nodeSpawn;
		this._onNotification = options.onNotification;
		this._onExit = options.onExit;
		this._onProcessError = options.onProcessError;
		this._onForcedStop = options.onForcedStop;
	}

	get process(): ChildProcess | null {
		return this._run?.process ?? null;
	}

	get exitCode(): number | null {
		return this._run?.exitCode ?? null;
	}

	get generation(): number {
		return this._generation;
	}

	get stderr(): string {
		return this._run?.stderrAccumulated ?? "";
	}

	hasLiveProcess(): boolean {
		const run = this._run;
		return run !== null && run.process !== null && run.exitCode === null;
	}

	isReady(): boolean {
		const run = this._run;
		return run !== null && run.ready && this.hasLiveProcess();
	}

	hasPending(id: number): boolean {
		return this._pending.has(id);
	}

	/**
	 * Low-level spawn seam for isolated transport tests. Production startup
	 * goes through `ensureStarted` so the handshake and single-flight guard
	 * always run.
	 *
	 * @internal
	 */
	start(spec: JsonRpcConnectionSpawnSpec): number {
		this._startRun(spec);
		return this._generation;
	}

	private _startRun(spec: JsonRpcConnectionSpawnSpec): ProcessRun {
		const previousRun = this._run;
		if (previousRun?.pendingExit) {
			const { code, signal } = previousRun.pendingExit;
			this._finalizeExit(previousRun, code, signal);
		}
		if (previousRun?.active) {
			this._resolveFinalizeWaiters(previousRun);
		}
		this._rejectAllPending(
			new PythonBridgeError({
				code: APPLICATION_ERROR,
				message: "Python bridge restarted before request completed",
			}),
		);
		// Terminate a live prior process before replacing it; its events are
		// ignored by the run-identity check after the new start.
		if (this.hasLiveProcess()) {
			this.kill({ reportDisconnect: false });
		}

		this._generation++;
		const run: ProcessRun = {
			process: null,
			exitCode: null,
			ready: false,
			active: true,
			intentionalShutdown: false,
			stderrAccumulated: "",
			buffer: "",
			pendingExit: null,
			finalizeWaiters: [],
		};
		this._run = run;

		let proc: ChildProcess;
		try {
			proc = this._spawnProcess(spec.command, spec.args, {
				stdio: ["pipe", "pipe", "pipe"],
				env: spec.env,
			});
		} catch (err: unknown) {
			run.active = false;
			throw err;
		}
		run.process = proc;

		const stdout = proc.stdout;
		if (stdout) {
			const decoder = new StringDecoder("utf8");
			stdout.on("data", (chunk: Buffer) => {
				if (!this._isActive(run)) return;
				run.buffer += decoder.write(chunk);
				this._flushBuffer(run);
			});

			stdout.on("end", () => {
				if (!this._isActive(run)) return;
				run.buffer += decoder.end();
				if (run.buffer.trim()) {
					this._flushBuffer(run);
				}
			});
		}

		const stderr = proc.stderr;
		if (stderr) {
			const decoder = new StringDecoder("utf8");
			stderr.on("data", (chunk: Buffer) => {
				if (!this._isActive(run)) return;
				this._appendStderr(run, decoder.write(chunk));
			});
			stderr.on("end", () => {
				if (!this._isActive(run)) return;
				this._appendStderr(run, decoder.end());
			});
		}

		const stdin = proc.stdin;
		if (stdin) {
			stdin.on("error", (err: Error) => {
				if (!this._isActive(run)) return;
				this._handleProcessError(run, proc, err);
			});
		}

		proc.on("error", (err: Error) => {
			if (!this._isActive(run)) return;
			this._handleProcessError(run, proc, err);
		});

		proc.on("exit", (code: number | null, signal: string | null) => {
			if (!this._isActive(run)) return;
			run.exitCode = code;
			run.ready = false;
			run.process = null;
			if (run.pendingExit) clearTimeout(run.pendingExit.timer);
			const timer = setTimeout(() => {
				if (this._run !== run || run.pendingExit?.timer !== timer) return;
				this._finalizeExit(run, code, signal);
			}, EXIT_DRAIN_FALLBACK_MS);
			run.pendingExit = { code, signal, timer };
		});

		proc.on("close", (code: number | null, signal: string | null) => {
			if (!this._isActive(run)) return;
			this._finalizeExit(run, code, signal);
		});

		return run;
	}

	private _isActive(run: ProcessRun): boolean {
		return this._run === run && run.active;
	}

	/**
	 * Common teardown for a dead/retired run: clear the drain timer, drop
	 * process/buffer state, fail pending requests, and release finalization
	 * waiters. Callers own their distinct error text, callbacks, and signal
	 * escalation.
	 */
	private _retireRun(run: ProcessRun, pendingReason: PythonBridgeError): void {
		if (run.pendingExit) {
			clearTimeout(run.pendingExit.timer);
			run.pendingExit = null;
		}
		run.active = false;
		run.ready = false;
		run.process = null;
		run.buffer = "";
		this._rejectAllPending(pendingReason);
		this._resolveFinalizeWaiters(run);
	}

	private _finalizeExit(
		run: ProcessRun,
		code: number | null,
		signal: string | null,
	): void {
		const pendingExit = run.pendingExit;
		if (pendingExit) {
			clearTimeout(pendingExit.timer);
			code = pendingExit.code;
			signal = pendingExit.signal;
			run.pendingExit = null;
		}
		if (!this._isActive(run)) return;

		run.exitCode = code;
		const intentional = run.intentionalShutdown;
		const stderrSuffix = this._stderrSuffix(run);

		this._failManagedStartup(
			run,
			new Error(
				`Process exited before handshake (code: ${code}, signal: ${signal})` +
					stderrSuffix,
			),
		);

		this._retireRun(
			run,
			new PythonBridgeError({
				code: APPLICATION_ERROR,
				message:
					`Python bridge exited unexpectedly ` +
					`(code: ${code}, signal: ${signal}). ` +
					`Use browser-navigate to start a fresh session.` +
					stderrSuffix,
			}),
		);

		this._onExit({
			code,
			signal,
			intentional,
			stderr: run.stderrAccumulated,
		});
	}

	private _resolveFinalizeWaiters(run: ProcessRun): void {
		const waiters = run.finalizeWaiters.splice(0);
		for (const resolve of waiters) resolve();
	}

	private _waitForFinalization(
		run: ProcessRun,
		timeoutMs: number,
	): Promise<boolean> {
		if (!this._isActive(run)) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (finalized: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const index = run.finalizeWaiters.indexOf(onFinalized);
				if (index !== -1) run.finalizeWaiters.splice(index, 1);
				resolve(finalized);
			};
			const onFinalized = () => finish(true);
			run.finalizeWaiters.push(onFinalized);
			const timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
		});
	}

	/** Await an in-flight managed startup without spawning a new process. */
	async awaitInFlightStartup(): Promise<void> {
		if (this._startupPromise) await this._startupPromise;
	}

	/**
	 * Spawn and handshake a fresh subprocess, reusing a ready process.
	 *
	 * Concurrent callers share one spawn + handshake. The connection owns
	 * startup resolution/rejection; the protocol layer supplies the handshake
	 * callback, which runs after spawn errors have had a tick to surface. A
	 * failed handshake kills the process.
	 */
	async ensureStarted(
		spec: JsonRpcConnectionSpawnSpec,
		handshake: JsonRpcHandshake,
	): Promise<void> {
		if (this.isReady()) return;
		if (this._startupPromise) {
			await this._startupPromise;
			return;
		}
		const startup = this._startManaged(spec, handshake);
		this._startupPromise = startup;
		try {
			await startup;
		} finally {
			if (this._startupPromise === startup) this._startupPromise = null;
		}
	}

	private async _startManaged(
		spec: JsonRpcConnectionSpawnSpec,
		handshake: JsonRpcHandshake,
	): Promise<void> {
		let run: ProcessRun;
		try {
			run = this._startRun(spec);
		} catch (err: unknown) {
			throw new Error(
				`Failed to spawn process: ${err instanceof Error ? err.message : String(err)}`,
			);
		}

		let rejectLifecycle!: (reason: Error) => void;
		const lifecycleFailure = new Promise<never>((_, reject) => {
			rejectLifecycle = reject;
		});
		const failure: StartupFailure = {
			run,
			reject: rejectLifecycle,
			error: null,
		};
		this._startupFailure = failure;

		try {
			await Promise.race([
				this._performHandshake(run, handshake, failure),
				lifecycleFailure,
			]);
			if (!this._isActive(run) || !this.hasLiveProcess()) {
				throw (
					failure.error ?? new Error("Python bridge exited before handshake")
				);
			}
			run.ready = true;
		} catch (err: unknown) {
			if (this._isActive(run)) {
				if (run.exitCode !== null) {
					await this._waitForFinalization(run, EXIT_DRAIN_FALLBACK_MS);
				}
				if (this._isActive(run)) {
					this.kill({ reportDisconnect: false });
				}
			}
			throw failure.error ?? err;
		} finally {
			if (this._startupFailure === failure) this._startupFailure = null;
		}
	}

	private async _performHandshake(
		run: ProcessRun,
		handshake: JsonRpcHandshake,
		failure: StartupFailure,
	): Promise<void> {
		// Let an asynchronous spawn error surface before sending handshake requests.
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (!this._isActive(run) || !this.hasLiveProcess()) {
			throw failure.error ?? new Error("Python bridge exited before handshake");
		}

		await handshake((method, params, timeoutMs) => {
			if (!this._isActive(run) || !this.hasLiveProcess()) {
				return Promise.reject(
					new PythonBridgeError({
						code: APPLICATION_ERROR,
						message: "Python bridge is no longer running",
					}),
				);
			}
			return this.request(method, params, timeoutMs);
		});

		if (!this._isActive(run) || !this.hasLiveProcess()) {
			throw failure.error ?? new Error("Python bridge exited before handshake");
		}
	}

	private _failManagedStartup(run: ProcessRun, error: Error): void {
		const failure = this._startupFailure;
		if (!failure || failure.run !== run) return;
		failure.error = error;
		this._startupFailure = null;
		failure.reject(error);
	}

	/**
	 * Send a JSON-RPC request and return its promise. The caller is
	 * responsible for ensuring a process is running before calling.
	 */
	request(
		method: string,
		params: Record<string, unknown>,
		timeoutMs?: number,
		options: JsonRpcRequestOptions = {},
	): Promise<unknown> {
		const id = ++this._reqId;
		const transportTimeout = timeoutMs ?? this._transportTimeoutMs;
		const request = {
			jsonrpc: "2.0" as const,
			method,
			params,
			id,
		};

		let resolveFn: (value: unknown) => void = () => {};
		let rejectFn: (reason: unknown) => void = () => {};
		const promise = new Promise<unknown>((resolve, reject) => {
			resolveFn = resolve;
			rejectFn = reject;
		});

		const pending: PendingRequest = {
			resolve: resolveFn,
			reject: rejectFn,
			timer: null,
		};

		const clearTimer = () => {
			if (pending.timer !== null) {
				clearTimeout(pending.timer);
				pending.timer = null;
			}
		};

		const armTimer = (durationMs: number) => {
			clearTimer();
			pending.timer = setTimeout(
				() => {
					if (this._pending.get(id) !== pending) return;
					this._pending.delete(id);
					pending.timer = null;
					const stderrSuffix = this._stderrSuffix();
					if (options.killOnTimeout !== false) {
						// The process is stuck — kill it and report disconnect.
						this.kill({ reportDisconnect: true });
					}
					pending.reject(
						new PythonBridgeError({
							code: TIMEOUT_ERROR,
							message:
								`Request timed out after ${transportTimeout}ms: ${method}` +
								stderrSuffix,
						}),
					);
				},
				Math.max(0, durationMs),
			);
		};

		const settleReject = (reason: unknown) => {
			if (this._pending.get(id) !== pending) return;
			clearTimer();
			this._pending.delete(id);
			pending.reject(reason);
		};

		const handle: RpcRequestHandle = {
			id,
			clearTimer,
			rearmTimer: (remainingMs) => {
				if (this._pending.get(id) !== pending) return;
				armTimer(remainingMs);
			},
			ignore: () => {
				if (this._pending.get(id) === pending) {
					this._pending.delete(id);
				}
				clearTimer();
			},
		};

		armTimer(transportTimeout);
		this._pending.set(id, pending);

		try {
			options.prepare?.(handle);
		} catch (err: unknown) {
			settleReject(err);
			return promise;
		}

		try {
			const line = JSON.stringify(request) + "\n";
			const stdin = this._run?.process?.stdin;
			if (!stdin || stdin.destroyed) {
				settleReject(
					new PythonBridgeError({
						code: APPLICATION_ERROR,
						message: "Python bridge stdin is closed or unavailable",
					}),
				);
				return promise;
			}
			stdin.write(line);
		} catch (err: unknown) {
			settleReject(
				new PythonBridgeError({
					code: APPLICATION_ERROR,
					message: `Failed to write to Python bridge stdin: ${err instanceof Error ? err.message : String(err)}`,
				}),
			);
		}
		return promise;
	}

	/**
	 * Gracefully request shutdown, wait for exit, then escalate to signals.
	 */
	async shutdown(graceMs: number): Promise<void> {
		const run = this._run;
		const proc = run?.process;
		if (!run || !proc || proc.killed || run.exitCode !== null) {
			if (run) run.process = null;
			if (run?.pendingExit) {
				await this._waitForFinalization(
					run,
					Math.max(graceMs, EXIT_DRAIN_FALLBACK_MS),
				);
			}
			return;
		}
		if (!this._isActive(run)) {
			run.process = null;
			return;
		}
		run.intentionalShutdown = true;

		const deadline = Date.now() + graceMs;
		const remaining = () => Math.max(0, deadline - Date.now());

		try {
			await this.request("shutdown", {}, remaining(), {
				killOnTimeout: false,
			});
		} catch {
			// Shutdown command failed — wait for exit/kill below
		}

		const exited = await this._waitForExit(run, proc, remaining());
		if (!exited) {
			try {
				proc.kill("SIGTERM");
			} catch {
				// Process may have already exited
			}
			const terminated = await this._waitForExit(run, proc, 500);
			if (!terminated) {
				try {
					proc.kill("SIGKILL");
				} catch {
					// Process may have already exited
				}
			}
		}

		if (this._isActive(run)) {
			if (run.exitCode !== null) {
				await this._waitForFinalization(
					run,
					Math.max(remaining(), EXIT_DRAIN_FALLBACK_MS),
				);
			}
			if (this._isActive(run)) {
				this.kill({ reportDisconnect: false, notifyForcedStop: false });
			}
		}
	}

	/** Force-kill the active subprocess and fail all pending requests. */
	kill(
		options: { reportDisconnect?: boolean; notifyForcedStop?: boolean } = {},
	): void {
		const pendingReason = new PythonBridgeError({
			code: APPLICATION_ERROR,
			message: "Python bridge was shut down",
		});
		const run = this._run;
		if (run) {
			const proc = run.process;
			const exitCode = run.exitCode;
			run.intentionalShutdown = false;
			this._retireRun(run, pendingReason);
			if (proc) this._terminateProcess(proc, exitCode);
		} else {
			this._rejectAllPending(pendingReason);
		}

		if (options.notifyForcedStop !== false) {
			this._onForcedStop(options.reportDisconnect === true);
		}
	}

	/** SIGTERM a live child, escalating to SIGKILL after a short grace. */
	private _terminateProcess(proc: ChildProcess, exitCode: number | null): void {
		if (proc.killed || exitCode !== null) return;
		try {
			proc.kill("SIGTERM");
			setTimeout(() => {
				try {
					if (proc.exitCode === null && proc.signalCode === null) {
						proc.kill("SIGKILL");
					}
				} catch {
					// Process may have already exited
				}
			}, 500).unref();
		} catch {
			// May already have exited
		}
	}

	private _appendStderr(run: ProcessRun, chunk: string): void {
		if (!chunk) return;
		const next = run.stderrAccumulated + chunk;
		run.stderrAccumulated =
			next.length > STDERR_TAIL_LIMIT
				? STDERR_TRUNCATION_MARKER + next.slice(-STDERR_TAIL_LIMIT)
				: next;
	}

	private _stderrSuffix(run: ProcessRun | null = this._run): string {
		return run?.stderrAccumulated ? `\nstderr:\n${run.stderrAccumulated}` : "";
	}

	private _handleProcessError(
		run: ProcessRun,
		proc: ChildProcess,
		err: Error,
	): void {
		if (!this._isActive(run)) return;
		const intentional = run.intentionalShutdown;
		const exitCode = proc.exitCode;
		run.exitCode = exitCode;
		const stderrSuffix = this._stderrSuffix(run);
		this._failManagedStartup(
			run,
			new Error(`Failed to spawn process: ${err.message}${stderrSuffix}`),
		);
		this._retireRun(
			run,
			new PythonBridgeError({
				code: APPLICATION_ERROR,
				message: `Python bridge process error: ${err.message}${stderrSuffix}`,
			}),
		);
		this._terminateProcess(proc, exitCode);
		this._onProcessError(err, {
			code: exitCode,
			signal: null,
			intentional,
			stderr: run.stderrAccumulated,
		});
	}

	private _waitForExit(
		run: ProcessRun,
		proc: ChildProcess,
		timeoutMs: number,
	): Promise<boolean> {
		if (!this._isActive(run) || run.process !== proc || run.exitCode !== null) {
			return Promise.resolve(true);
		}
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (exited: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				proc.off("exit", onExit);
				proc.off("close", onExit);
				proc.off("error", onExit);
				resolve(exited);
			};
			const onExit = () => finish(true);
			const timer = setTimeout(() => finish(false), timeoutMs);
			proc.once("exit", onExit);
			proc.once("close", onExit);
			proc.once("error", onExit);
		});
	}

	private _rejectAllPending(reason: PythonBridgeError): void {
		const pendingSnapshot = new Map(this._pending);
		this._pending.clear();
		for (const [, pending] of pendingSnapshot) {
			if (pending.timer !== null) clearTimeout(pending.timer);
			pending.reject(reason);
		}
	}

	private _flushBuffer(run: ProcessRun): void {
		const lines = run.buffer.split("\n");
		// Keep the last (possibly incomplete) segment in the buffer
		run.buffer = lines.pop() ?? "";

		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue; // Skip empty lines
			this._handleResponseLine(trimmed);
		}
	}

	private _handleResponseLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// Invalid JSON on the wire — this is a protocol violation.
			// Log and skip; if it's critical the transport timeout will fire.
			console.error(
				`[pi-lean-portal] JsonRpcConnection('${this._label}'): Invalid JSON from bridge: ${line.slice(0, 200)}`,
			);
			return;
		}

		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			console.error(
				`[pi-lean-portal] JsonRpcConnection('${this._label}'): Malformed JSON-RPC message: ${line.slice(0, 200)}`,
			);
			return;
		}

		const message = parsed as Record<string, unknown>;
		const hasId = Object.prototype.hasOwnProperty.call(message, "id");

		// Notification: identified by a method field with no id property.
		if (typeof message.method === "string" && !hasId) {
			this._onNotification(message.method, message.params);
			return;
		}
		if (!hasId && message.method !== undefined) {
			console.error(
				`[pi-lean-portal] JsonRpcConnection('${this._label}'): Malformed notification from bridge: ${line.slice(0, 200)}`,
			);
			return;
		}

		// Responses with id null/undefined (e.g. framing errors) are ignored.
		if (message.id === undefined || message.id === null) return;

		const id = typeof message.id === "number" ? message.id : Number(message.id);
		const pending = this._pending.get(id);
		if (!pending) {
			// Response for an already-resolved/rejected request — stale
			return;
		}

		if (pending.timer !== null) clearTimeout(pending.timer);
		this._pending.delete(id);

		if (message.error) {
			pending.reject(
				new PythonBridgeError(
					message.error as {
						code: number;
						message: string;
						data?: PythonBridgeErrorData;
					},
				),
			);
		} else {
			pending.resolve(message.result);
		}
	}
}
