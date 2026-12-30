/**
 * Cancellable JSON-RPC request orchestration for the Python bridge adapter.
 *
 * A cancellation retires the request timer while `browser.cancel` runs, then
 * re-arms the remaining budget so a wedged cleanup still kills the bridge.
 * The cancelled request's own response remains the sole completion channel.
 */

import type {
	RpcRequestHandle,
	JsonRpcRequestOptions,
} from "./jsonrpc-connection.js";

const CANCEL_GRACE_MS = 2_000;

export interface CancellableRpcDeps {
	request(
		method: string,
		params: Record<string, unknown>,
		timeoutMs?: number,
		options?: JsonRpcRequestOptions,
	): Promise<unknown>;
	hasPending(id: number): boolean;
	transportTimeoutMs: number;
}

export interface CancellableRpcOptions {
	method: string;
	params: Record<string, unknown>;
	timeoutMs: number;
	signal: AbortSignal | undefined;
}

export type CancellableRpcOutcome =
	| { ok: true; raw: unknown; cancelledBySignal: boolean }
	| { ok: false; error: unknown; cancelledBySignal: boolean };

export async function sendCancellableRpc(
	deps: CancellableRpcDeps,
	options: CancellableRpcOptions,
): Promise<CancellableRpcOutcome> {
	const { method, params, timeoutMs, signal } = options;
	if (signal?.aborted) {
		return {
			ok: false,
			error: new Error("Request cancelled before start"),
			cancelledBySignal: true,
		};
	}
	const deadline = Date.now() + timeoutMs;
	let abortListener: (() => void) | undefined;
	let requestHandle: RpcRequestHandle | undefined;
	let cancelHandle: RpcRequestHandle | undefined;
	let cancellationActive = false;

	if (signal) {
		abortListener = () => {
			if (!requestHandle) return;
			cancellationActive = true;
			requestHandle.clearTimer();
			const graceMs = Math.min(CANCEL_GRACE_MS, deps.transportTimeoutMs);
			const rearmRequestTimer = () => {
				if (!requestHandle || !deps.hasPending(requestHandle.id)) return;
				requestHandle.rearmTimer(Math.max(graceMs, deadline - Date.now()));
			};
			const cancelTimeout = graceMs;
			void deps
				.request("browser.cancel", { id: requestHandle.id }, cancelTimeout, {
					prepare: (handle) => {
						cancelHandle = handle;
					},
				})
				.then(rearmRequestTimer, rearmRequestTimer);
		};
	}

	try {
		const raw = await deps.request(method, params, timeoutMs, {
			prepare: (handle) => {
				requestHandle = handle;
				if (signal && abortListener) {
					signal.addEventListener("abort", abortListener, { once: true });
				}
			},
		});
		return {
			ok: true,
			raw,
			cancelledBySignal: signal?.aborted === true && cancellationActive,
		};
	} catch (error) {
		return {
			ok: false,
			error,
			cancelledBySignal: signal?.aborted === true && cancellationActive,
		};
	} finally {
		if (abortListener && signal) {
			signal.removeEventListener("abort", abortListener);
		}
		cancelHandle?.ignore();
	}
}
