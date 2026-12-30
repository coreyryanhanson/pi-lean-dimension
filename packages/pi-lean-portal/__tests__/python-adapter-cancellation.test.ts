/**
 * Python bridge cancellation, timeout, and concurrent-navigation coverage.
 */

import { describe, it, expect } from "vitest";

import type { PythonPluginAdapter } from "../backends/python-adapter/adapter.js";
import { sendCancellableRpc } from "../backends/python-adapter/cancellable-rpc.js";
import {
	registerPluginDisconnectHandler,
	type PluginDisconnectReport,
} from "../core/plugin-api.js";
import {
	PYTHON_AVAILABLE,
	connectionOf,
	createAdapter,
	directRpcOf,
	privateMethod,
	waitForHeld,
} from "./helpers/python-adapter-fixtures.js";

const describeWithPython = PYTHON_AVAILABLE ? describe : describe.skip;

describe("sendCancellableRpc", () => {
	it("sends browser.cancel within the transport budget and rearms the request timer", async () => {
		const controller = new AbortController();
		let timer = -1;
		let cancelTimeout: number | undefined;
		let resolveRequest: (value: unknown) => void = () => {};

		const promise = sendCancellableRpc(
			{
				request: async (method, _params, timeoutMs, options) => {
					if (method === "browser.cancel") {
						cancelTimeout = timeoutMs;
						return { cancelled: true };
					}
					options?.prepare?.({
						id: 7,
						clearTimer: () => {},
						rearmTimer: (ms) => {
							timer = ms;
						},
						ignore: () => {},
					});
					return new Promise((resolve) => {
						resolveRequest = resolve;
					});
				},
				hasPending: () => true,
				transportTimeoutMs: 5_000,
			},
			{
				method: "browser.navigate",
				params: {},
				timeoutMs: 1_000,
				signal: controller.signal,
			},
		);
		await Promise.resolve();
		controller.abort();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(cancelTimeout).toBeDefined();
		expect(cancelTimeout).toBeLessThanOrEqual(5_000);
		expect(timer).toBeGreaterThanOrEqual(0);
		resolveRequest({ success: true });
		const outcome = await promise;
		expect(outcome).toEqual({
			ok: true,
			raw: { success: true },
			cancelledBySignal: true,
		});
	});

	it("keeps cancel grace when aborting near the request deadline", async () => {
		const controller = new AbortController();
		let timer = -1;
		let cancelTimeout = -1;
		let resolveRequest: (value: unknown) => void = () => {};

		const promise = sendCancellableRpc(
			{
				request: async (method, _params, timeoutMs, options) => {
					if (method === "browser.cancel") {
						cancelTimeout = timeoutMs ?? -1;
						return { cancelled: true };
					}
					options?.prepare?.({
						id: 8,
						clearTimer: () => {},
						rearmTimer: (ms) => {
							timer = ms;
						},
						ignore: () => {},
					});
					return new Promise((resolve) => {
						resolveRequest = resolve;
					});
				},
				hasPending: () => true,
				transportTimeoutMs: 300,
			},
			{
				method: "browser.navigate",
				params: {},
				timeoutMs: 1,
				signal: controller.signal,
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
		controller.abort();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(cancelTimeout).toBe(300);
		expect(timer).toBe(300);
		resolveRequest({ success: true });
		const outcome = await promise;
		expect(outcome.cancelledBySignal).toBe(true);
	});

	it("caps the cancel wait at the grace budget under production defaults", async () => {
		const controller = new AbortController();
		let cancelTimeout = -1;
		let timer = -1;
		let resolveRequest: (value: unknown) => void = () => {};

		const promise = sendCancellableRpc(
			{
				request: async (method, _params, timeoutMs, options) => {
					if (method === "browser.cancel") {
						cancelTimeout = timeoutMs ?? -1;
						return { cancelled: true };
					}
					options?.prepare?.({
						id: 9,
						clearTimer: () => {},
						rearmTimer: (ms) => {
							timer = ms;
						},
						ignore: () => {},
					});
					return new Promise((resolve) => {
						resolveRequest = resolve;
					});
				},
				hasPending: () => true,
				transportTimeoutMs: 60_000,
			},
			{
				method: "browser.navigate",
				params: {},
				timeoutMs: 40_000,
				signal: controller.signal,
			},
		);
		await Promise.resolve();
		controller.abort();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(cancelTimeout).toBe(2_000);
		expect(timer).toBeGreaterThanOrEqual(2_000);
		resolveRequest({ success: true });
		const outcome = await promise;
		expect(outcome.cancelledBySignal).toBe(true);
	});

	it("returns cancelled without sending when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		let requests = 0;

		const outcome = await sendCancellableRpc(
			{
				request: async () => {
					requests += 1;
					return { success: true };
				},
				hasPending: () => true,
				transportTimeoutMs: 1_000,
			},
			{
				method: "browser.navigate",
				params: {},
				timeoutMs: 1_000,
				signal: controller.signal,
			},
		);
		expect(requests).toBe(0);
		expect(outcome.ok).toBe(false);
		expect(outcome.cancelledBySignal).toBe(true);
	});
});

describeWithPython("concurrent protocol-v2 mock bridge", () => {
	let adapter: PythonPluginAdapter;

	beforeEach(async () => {
		adapter = createAdapter();
		await adapter.init();
	});

	afterEach(async () => {
		await adapter.cleanupAll().catch(() => {});
	});

	it("answers unrelated requests while a navigation is held", async () => {
		await adapter.navigate("https://example.com/seed", "c-t0", 30_000);
		const rpc = directRpcOf(adapter);
		const navPromise = adapter.navigate(
			"https://hold.example/",
			"c-t1",
			30_000,
		);
		await waitForHeld(rpc, "c-t1");

		const clicked = await adapter.click("c-t0", "e1");
		expect(clicked.success).toBe(true);
		await rpc("mock.release", { taskId: "c-t1" });
		const nav = await navPromise;
		expect(nav.success).toBe(true);
		expect(nav.origin).toBeDefined();
	});
});

describeWithPython("protocol v2 cancellation", () => {
	it("returns cancelled without spawning when the signal is already aborted", async () => {
		const adapter = createAdapter();
		const controller = new AbortController();
		controller.abort();
		const r = await adapter.navigate(
			"https://example.com/aborted",
			"ab-t1",
			30_000,
			{ signal: controller.signal },
		);
		expect(r.success).toBe(false);
		expect(r.errorKind).toBe("cancelled");
		expect(r.error).toMatch(/cancel/i);
		expect(connectionOf(adapter).process).toBeNull();
		expect(connectionOf(adapter).isReady()).toBe(false);
	});

	it("does not send browser.navigate or browser.cancel when aborted during startup", async () => {
		const adapter = createAdapter();
		await adapter.init();
		try {
			const controller = new AbortController();
			const origEnsure = privateMethod<() => Promise<void>>(
				adapter,
				"ensureRunning",
			).bind(adapter);
			(adapter as unknown as Record<string, unknown>)["ensureRunning"] =
				async () => {
					await origEnsure();
					controller.abort();
				};

			const r = await adapter.navigate(
				"https://example.com/after-start",
				"as-t1",
				30_000,
				{ signal: controller.signal },
			);
			expect(r.success).toBe(false);
			expect(r.errorKind).toBe("cancelled");
			expect(connectionOf(adapter).isReady()).toBe(true);
			const rpc = directRpcOf(adapter);
			const state = (await rpc("mock.getState", {})) as {
				held: string[];
				sessions: string[];
				cancelRequests: number[];
			};
			expect(state.held).not.toContain("as-t1");
			expect(state.sessions).not.toContain("as-t1");
			expect(state.cancelRequests).toHaveLength(0);
			expect(adapter.hasLiveContext("as-t1")).toBe(false);
		} finally {
			await adapter.cleanupAll().catch(() => {});
		}
	});

	it("cancels an in-flight navigation and preserves the pre-existing session", async () => {
		const adapter = createAdapter();
		await adapter.init();
		try {
			const seed = await adapter.navigate(
				"https://example.com/seed",
				"ci-t1",
				30_000,
			);
			const rpc = directRpcOf(adapter);
			const controller = new AbortController();
			const navPromise = adapter.navigate(
				"https://hold.example/",
				"ci-t1",
				30_000,
				{ signal: controller.signal },
			);
			await waitForHeld(rpc, "ci-t1");
			controller.abort();
			controller.abort();

			const r = await navPromise;
			expect(r.success).toBe(false);
			expect(r.errorKind).toBe("cancelled");
			expect(r.error).toMatch(/cancel/i);
			expect(r.origin).toBe(seed.origin);
			expect(adapter.hasLiveContext("ci-t1")).toBe(true);

			const state = (await rpc("mock.getState", {})) as {
				sessions: string[];
				cancelRequests: number[];
			};
			expect(state.sessions).toContain("ci-t1");
			expect(state.cancelRequests).toHaveLength(1);
		} finally {
			await adapter.cleanupAll().catch(() => {});
		}
	});

	it("does not record a local page entry when a fresh navigation is cancelled", async () => {
		const adapter = createAdapter();
		await adapter.init();
		try {
			const rpc = directRpcOf(adapter);
			const controller = new AbortController();
			const navPromise = adapter.navigate(
				"https://hold.example/",
				"cf-t1",
				30_000,
				{ signal: controller.signal },
			);
			await waitForHeld(rpc, "cf-t1");
			controller.abort();

			const r = await navPromise;
			expect(r.success).toBe(false);
			expect(r.errorKind).toBe("cancelled");
			expect(r.origin).toBeUndefined();
			expect(adapter.hasLiveContext("cf-t1")).toBe(false);
			expect(adapter.getElementCache("cf-t1")).toBeNull();
			const state = (await rpc("mock.getState", {})) as {
				sessions: string[];
			};
			expect(state.sessions).not.toContain("cf-t1");
		} finally {
			await adapter.cleanupAll().catch(() => {});
		}
	});

	it("reports a racing success as cancelled and ignores the late cancel timeout", async () => {
		const reports: PluginDisconnectReport[] = [];
		registerPluginDisconnectHandler((report) => reports.push(report));
		const adapter = createAdapter({ transportTimeoutMs: 500 });
		await adapter.init();
		try {
			const rpc = directRpcOf(adapter);
			const controller = new AbortController();
			const navPromise = adapter.navigate(
				"https://hold.example/",
				"rs-t1",
				30_000,
				{ signal: controller.signal },
			);
			await waitForHeld(rpc, "rs-t1");
			await rpc("mock.setCancelMode", { mode: "ignore" });
			controller.abort();
			await expect
				.poll(async () => {
					const current = (await rpc("mock.getState", {})) as {
						cancelRequests: number[];
					};
					return current.cancelRequests.length;
				})
				.toBeGreaterThan(0);

			await rpc("mock.release", { taskId: "rs-t1" });
			const r = await navPromise;
			expect(r.success).toBe(false);
			expect(r.errorKind).toBe("cancelled");
			expect(r.origin).toBeDefined();
			expect(adapter.hasLiveContext("rs-t1")).toBe(true);

			// Wait past the ignored cancel request's timeout: the bridge stays up.
			await new Promise((resolveTimer) => setTimeout(resolveTimer, 700));
			expect(reports).toHaveLength(0);
			expect(connectionOf(adapter).process).not.toBeNull();
			const snap = await adapter.snapshot("rs-t1");
			expect(snap.success).toBe(true);
		} finally {
			registerPluginDisconnectHandler(null);
			await adapter.cleanupAll().catch(() => {});
		}
	});

	it("treats an unanswered cancel timeout as a wedge and kills the bridge", async () => {
		const reports: PluginDisconnectReport[] = [];
		registerPluginDisconnectHandler((report) => reports.push(report));
		const adapter = createAdapter({ transportTimeoutMs: 200 });
		await adapter.init();
		try {
			const seed = await adapter.navigate(
				"https://example.com/seed",
				"uc-seed",
				30_000,
			);
			expect(seed.success).toBe(true);
			const rpc = directRpcOf(adapter);
			await rpc("mock.setCancelMode", { mode: "ignore" });
			const controller = new AbortController();
			const navPromise = adapter.navigate(
				"https://hold.example/",
				"uc-hang",
				30_000,
				{ signal: controller.signal },
			);
			await waitForHeld(rpc, "uc-hang");
			controller.abort();

			const r = await navPromise;
			expect(r.success).toBe(false);
			expect(r.errorKind).toBe("cancelled");
			expect(r.error).toMatch(/cancel/i);
			await expect.poll(() => reports.length).toBe(1);
			expect(reports[0]).toEqual({
				pluginName: "test",
				contextKeys: ["uc-seed"],
				origin: seed.origin,
			});
			expect(adapter.hasLiveContext("uc-seed")).toBe(false);
			expect(connectionOf(adapter).process).toBeNull();
		} finally {
			registerPluginDisconnectHandler(null);
			await adapter.cleanupAll().catch(() => {});
		}
	});
});
