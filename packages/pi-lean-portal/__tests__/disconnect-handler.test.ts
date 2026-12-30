import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as router from "../core/router.js";
import { pluginRegistry } from "../core/plugin-registry.js";
import {
	registerPluginDisconnectHandler,
	reportPluginDisconnect,
} from "../core/plugin-api.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { contextKeyFor } from "../core/shared/context-key.js";
import { waitForAllPendingDisposals } from "../core/context-disposal.js";
import { MockPlugin, makeConfig } from "./helpers/mock-plugin.js";
import { seedSession } from "./helpers/session-fixtures.js";

describe("framework plugin-disconnect consumer", () => {
	let mock: MockPlugin;

	beforeEach(() => {
		pluginRegistry.clear();
		mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
		registerPluginDisconnectHandler(router.handlePluginDisconnect);
	});

	afterEach(async () => {
		await waitForAllPendingDisposals();
		sessionManager.removeAll();
		pluginRegistry.clear();
	});

	it("marks an active record crashed only when plugin and origin match", async () => {
		mock.navResult = { origin: "origin-1" };
		await router.navigate("https://example.com", { taskId: "c1" });
		const key = contextKeyFor("c1", "mock");
		const record = sessionManager.getSessionByContextKey(key)!;
		expect(record.origin).toBe("origin-1");

		reportPluginDisconnect({
			pluginName: "mock",
			contextKeys: [key],
			origin: "stale-origin",
		});
		expect(record.crashed).toBe(false);

		reportPluginDisconnect({
			pluginName: "other",
			contextKeys: [key],
			origin: "origin-1",
		});
		expect(record.crashed).toBe(false);

		reportPluginDisconnect({
			pluginName: "mock",
			contextKeys: [key],
			origin: "origin-1",
		});
		expect(record.crashed).toBe(true);
		expect(sessionManager.getSessionByContextKey(key)).toBe(record);
	});

	it("drops a non-active record through cleanup and removes side state", async () => {
		const parked = seedSession("c1", "mock");
		const other = seedSession("c1", "firefox");
		expect(parked.contextKey).not.toBe(other.contextKey);
		parked.origin = "parked-origin";
		other.origin = "active-origin";
		const otherPlugin = new MockPlugin("firefox");
		pluginRegistry.register(otherPlugin, makeConfig({ name: "firefox" }));

		reportPluginDisconnect({
			pluginName: "mock",
			contextKeys: [parked.contextKey],
			origin: "parked-origin",
		});
		expect(
			sessionManager.getSessionByContextKey(parked.contextKey),
		).toBeUndefined();
		await vi.waitFor(() =>
			expect(mock.calls.get("cleanup")).toEqual([[parked.contextKey]]),
		);
		expect(sessionManager.getSessionByContextKey(other.contextKey)).toBe(other);
	});

	it("waits for a pending disconnect cleanup before reusing the context key", async () => {
		const otherPlugin = new MockPlugin("firefox");
		pluginRegistry.register(otherPlugin, makeConfig({ name: "firefox" }));
		const parked = seedSession("c1", "mock");
		const active = seedSession("c1", "firefox");
		parked.origin = "parked-origin";
		active.origin = "active-origin";

		const events: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const realCleanup = mock.cleanup.bind(mock);
		vi.spyOn(mock, "cleanup").mockImplementation(async (contextKey) => {
			events.push("cleanup-start");
			await gate;
			await realCleanup(contextKey);
			events.push("cleanup-end");
		});
		const realNavigate = mock.navigate.bind(mock);
		vi.spyOn(mock, "navigate").mockImplementation(async (...args) => {
			events.push("navigate");
			return realNavigate(...args);
		});

		reportPluginDisconnect({
			pluginName: "mock",
			contextKeys: [parked.contextKey],
			origin: "parked-origin",
		});
		expect(
			sessionManager.getSessionByContextKey(parked.contextKey),
		).toBeUndefined();

		const navigation = router.navigate("https://example.com", {
			taskId: "c1",
			strategy: "mock",
		});
		await Promise.resolve();
		expect(events).toEqual(["cleanup-start"]);

		release();
		const result = await navigation;
		expect(result.success).toBe(true);
		expect(events).toEqual(["cleanup-start", "cleanup-end", "navigate"]);
	});
});
