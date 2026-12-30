import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import * as router from "../core/router.js";
import { pluginRegistry } from "../core/plugin-registry.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { contextKeyFor } from "../core/shared/context-key.js";
import { profileDir } from "../core/shared/storage-state.js";
import { MockPlugin, makeConfig } from "./helpers/mock-plugin.js";
import { uniqueName } from "./helpers/setup-temp-dir.js";

class FailingPlugin extends MockPlugin {
	async navigate(...args: Parameters<MockPlugin["navigate"]>) {
		const result = await super.navigate(...args);
		return { ...result, success: false, error: "boom" };
	}
}

class CancellingPlugin extends MockPlugin {
	async navigate(...args: Parameters<MockPlugin["navigate"]>) {
		const result = await super.navigate(...args);
		if (!result.success) return result;
		return {
			...result,
			success: false,
			error: "Navigation cancelled.",
			errorKind: "cancelled" as const,
		};
	}
}

describe("session lifecycle coordinator", () => {
	let mock: MockPlugin;

	beforeEach(() => {
		pluginRegistry.clear();
		sessionManager.removeAll();
		mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
	});

	afterEach(() => {
		sessionManager.removeAll();
		pluginRegistry.clear();
	});

	it("pre-aborted navigation leaves an existing session and context intact", async () => {
		await router.navigate("https://example.com/");
		mock.calls.delete("navigate");
		mock.calls.delete("cleanup");

		const controller = new AbortController();
		controller.abort();
		const before = sessionManager.getActiveSession("default")!;
		const result = await router.navigate("https://next.example.com/", {
			signal: controller.signal,
		});

		expect(result.success).toBe(false);
		expect(result.errorKind).toBe("cancelled");
		expect(mock.calls.get("navigate")).toBeUndefined();
		expect(mock.calls.get("cleanup")).toBeUndefined();
		expect(sessionManager.getActiveSession("default")).toBe(before);
	});

	it("pre-aborted resume returns cancelled without snapshotting", async () => {
		await router.navigate("https://example.com/");
		mock.calls.delete("snapshot");
		const controller = new AbortController();
		controller.abort();
		const before = sessionManager.getActiveSession("default")!;

		const result = await router.navigate(undefined, {
			signal: controller.signal,
		});

		expect(result.success).toBe(false);
		expect(result.errorKind).toBe("cancelled");
		expect(mock.calls.get("snapshot")).toBeUndefined();
		expect(sessionManager.getActiveSession("default")).toBe(before);
	});

	it("aborted fresh target is disposed while the prior active backend remains active", async () => {
		const cancelling = new CancellingPlugin("other");
		pluginRegistry.register(cancelling, makeConfig({ name: "other" }));
		await router.navigate("https://example.com/", { strategy: "mock" });
		mock.calls.delete("cleanup");

		const result = await router.navigate("https://other.example.com/", {
			strategy: "other",
		});

		expect(result.success).toBe(false);
		expect(result.remainingBackend).toBe("mock");
		expect(sessionManager.getActiveSession("default")?.pluginName).toBe("mock");
		expect(
			sessionManager.getSessionByContextKey(contextKeyFor("default", "other")),
		).toBeUndefined();
		expect(cancelling.calls.get("cleanup")).toHaveLength(1);
		expect(mock.calls.get("cleanup")).toBeUndefined();
	});

	it("aborted retry of a crashed active record disposes the fresh target context", async () => {
		await router.navigate("https://example.com/");
		const record = sessionManager.getActiveSession("default")!;
		record.crashed = true;
		mock.liveTaskIds.delete(record.contextKey);
		mock.calls.delete("cleanup");
		const realNavigate = mock.navigate.bind(mock);
		mock.navigate = async (...args) => {
			const result = await realNavigate(...args);
			return {
				...result,
				success: false,
				error: "Navigation cancelled.",
				errorKind: "cancelled" as const,
			};
		};

		const result = await router.navigate("https://retry.example.com/");

		expect(result.success).toBe(false);
		expect(result.errorKind).toBe("cancelled");
		expect(mock.calls.get("cleanup")).toHaveLength(1);
		expect(sessionManager.getActiveSession("default")).toBeUndefined();
		expect(
			sessionManager.getSessionByContextKey(record.contextKey),
		).toBeUndefined();
		expect(mock.liveTaskIds.has(record.contextKey)).toBe(false);
	});

	it("aborted navigation to a pre-existing parked backend keeps it parked", async () => {
		const other = new MockPlugin("other");
		pluginRegistry.register(other, makeConfig({ name: "other" }));
		await router.navigate("https://example.com/", { strategy: "mock" });
		await router.navigate("https://other.example.com/", { strategy: "other" });
		// Return to mock so "other" is the parked target.
		await router.navigate(undefined, { strategy: "mock" });
		other.calls.delete("cleanup");
		const parked = sessionManager.getSessionByContextKey(
			contextKeyFor("default", "other"),
		)!;
		const realNavigate = other.navigate.bind(other);
		other.navigate = async (...args) => {
			await realNavigate(...args);
			return {
				success: false,
				url: args[0],
				title: "",
				snapshot: "",
				elementCount: 0,
				error: "Navigation cancelled.",
				errorKind: "cancelled",
			};
		};

		const result = await router.navigate("https://other2.example.com/", {
			strategy: "other",
		});

		expect(result.success).toBe(false);
		expect(other.calls.get("cleanup")).toBeUndefined();
		expect(
			sessionManager.getSessionByContextKey(contextKeyFor("default", "other")),
		).toBe(parked);
		expect(sessionManager.getActiveSession("default")?.pluginName).toBe("mock");
	});

	it("failed navigation closes only the failed target and leaves prior active intact", async () => {
		const failing = new FailingPlugin("other");
		pluginRegistry.register(failing, makeConfig({ name: "other" }));
		await router.navigate("https://example.com/", { strategy: "mock" });
		mock.calls.delete("cleanup");

		const result = await router.navigate("https://other.example.com/", {
			strategy: "other",
		});

		expect(result.success).toBe(false);
		expect(result.remainingBackend).toBe("mock");
		expect(sessionManager.getActiveSession("default")?.pluginName).toBe("mock");
		expect(failing.calls.get("cleanup")).toHaveLength(1);
		expect(mock.calls.get("cleanup")).toBeUndefined();
	});

	it("blocked navigation keeps the prior active backend", async () => {
		const other = new MockPlugin("other");
		other.navResult = { botDetected: true, elementCount: 1 };
		pluginRegistry.register(other, makeConfig({ name: "other" }));
		await router.navigate("https://example.com/", { strategy: "mock" });

		const result = await router.navigate("https://blocked.example.com/", {
			strategy: "other",
		});

		expect(result.success).toBe(false);
		expect(result.botDetectionWarning).toBe(true);
		expect(result.remainingBackend).toBe("mock");
		expect(sessionManager.getActiveSession("default")?.pluginName).toBe("mock");
		expect(other.calls.get("cleanup")).toHaveLength(1);
	});

	it("resume returns page-closed without dropping the record", async () => {
		await router.navigate("https://example.com/");
		mock.snapResult = {
			success: false,
			error: "Page is closed.",
			errorKind: "page-closed",
		};

		const result = await router.navigate(undefined);

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/url/i);
		expect(sessionManager.getActiveSession("default")).toBeDefined();
	});

	it("resume drops a context-gone record and fails with the no-session message", async () => {
		await router.navigate("https://example.com/");
		const record = sessionManager.getActiveSession("default")!;
		mock.liveTaskIds.delete(record.contextKey);

		const result = await router.navigate(undefined);

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/url/i);
		expect(sessionManager.getActiveSession("default")).toBeUndefined();
	});

	it("resume refuses a profile mismatch without closing records", async () => {
		await router.navigate("https://example.com/", {
			tiers: { explicit: "none" },
		});
		const record = sessionManager.getActiveSession("default")!;
		mock.calls.delete("cleanup");

		const result = await router.navigate(undefined, {
			tiers: { explicit: "session", piSessionId: "pi-abc" },
		});

		expect(result.success).toBe(false);
		expect(result.error).toMatch(/profile/i);
		expect(sessionManager.getActiveSession("default")).toBe(record);
		expect(mock.calls.get("cleanup")).toBeUndefined();
	});

	it("profile change closes every active and parked record", async () => {
		const work = uniqueName("work");
		const shopping = uniqueName("shopping");
		mkdirSync(profileDir(work), { recursive: true });
		mkdirSync(profileDir(shopping), { recursive: true });
		try {
			const other = new MockPlugin("other");
			pluginRegistry.register(other, makeConfig({ name: "other" }));
			await router.navigate("https://example.com/", {
				strategy: "mock",
				tiers: { explicit: work },
			});
			await router.navigate("https://other.example.com/", {
				strategy: "other",
				tiers: { explicit: work },
			});
			mock.calls.delete("cleanup");
			other.calls.delete("cleanup");

			await router.navigate("https://shopping.example.com/", {
				strategy: "mock",
				tiers: { explicit: shopping },
			});

			expect(mock.calls.get("cleanup")).toHaveLength(1);
			expect(other.calls.get("cleanup")).toHaveLength(1);
			expect(
				sessionManager
					.getSessionsForConversation("default")
					.filter((s) => !s.crashed),
			).toHaveLength(1);
		} finally {
			rmSync(profileDir(work), { recursive: true, force: true });
			rmSync(profileDir(shopping), { recursive: true, force: true });
		}
	});

	it("crashed active records fail non-navigate tools but still satisfy sticky auto navigation", async () => {
		await router.navigate("https://example.com/");
		sessionManager.getActiveSession("default")!.crashed = true;
		mock.calls.delete("navigate");
		mock.calls.delete("snapshot");

		const snap = await router.snapshot("default");
		expect(snap.success).toBe(false);
		expect(snap.error).toMatch(/no active session/i);
		expect(mock.calls.get("snapshot")).toBeUndefined();

		const nav = await router.navigate("https://retry.example.com/");
		expect(nav.success).toBe(true);
		expect(mock.calls.get("navigate")).toHaveLength(1);
	});

	it("serializes concurrent navigations for one conversation", async () => {
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let calls = 0;
		const realNavigate = mock.navigate.bind(mock);
		mock.navigate = async (...args) => {
			calls++;
			if (calls === 1) await firstGate;
			return realNavigate(...args);
		};

		const first = router.navigate("https://first.example.com/");
		const second = router.navigate("https://second.example.com/");
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(calls).toBe(1);

		releaseFirst();
		const [r1, r2] = await Promise.all([first, second]);
		expect(r1.success).toBe(true);
		expect(r2.success).toBe(true);
		expect(calls).toBe(2);
	});
});
