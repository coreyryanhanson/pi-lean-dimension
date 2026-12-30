/**
 * Per-context disposal and side-state cleanup tests — clears snapshot cache
 * files, screenshot temp files, and dialog/console logs for one context key.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import type { Page } from "playwright";
import { clearContextSideState } from "../core/shared/context-side-state.js";
import {
	disposeContext,
	waitForAllPendingDisposals,
} from "../core/context-disposal.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { pluginRegistry } from "../core/plugin-registry.js";
import { MockPlugin, makeConfig } from "./helpers/mock-plugin.js";
import { seedSession } from "./helpers/session-fixtures.js";
import {
	getConsoleLog,
	getDialogLog,
	installDialogHandlers,
} from "../core/shared/browser-events.js";
import {
	cacheSnapshot,
	removeAllSnapshotFiles,
} from "../core/shared/snapshot-cache.js";
import { snapshotFingerprint } from "../core/shared/accessibility-tree.js";
import { ensureBrowserTempDir, screenshotPath } from "../core/shared/paths.js";
import {
	deleteStorageState,
	loadStorageState,
} from "../core/shared/storage-state.js";
import { uniqueName } from "./helpers/setup-temp-dir.js";

const LONG_SNAPSHOT = "- tree " + "x".repeat(3000);
const TARGET = "browser-1-ab";
const OTHER = "browser-1-cd";

async function seedState(contextKey: string): Promise<string> {
	const snapshot = cacheSnapshot(
		contextKey,
		LONG_SNAPSHOT,
		snapshotFingerprint(LONG_SNAPSHOT),
	);
	if (!snapshot) throw new Error("expected snapshot to be cached");
	ensureBrowserTempDir();
	writeFileSync(screenshotPath(contextKey), "jpeg");

	const handlers = new Map<string, (arg: unknown) => unknown>();
	const page = {
		on: (event: string, handler: (arg: unknown) => unknown) => {
			handlers.set(event, handler);
		},
	} as unknown as Page;
	installDialogHandlers(contextKey, page);
	await handlers.get("dialog")!({
		type: () => "alert",
		message: () => "hello",
		defaultValue: () => "",
		accept: async () => {},
	});
	handlers.get("console")!({
		type: () => "log",
		text: () => "message",
	});
	return snapshot.path;
}

afterEach(async () => {
	await waitForAllPendingDisposals();
	clearContextSideState(TARGET);
	clearContextSideState(OTHER);
	removeAllSnapshotFiles();
	sessionManager.removeAll();
	pluginRegistry.clear();
});

describe("clearContextSideState", () => {
	it("clears snapshot, screenshot, dialog, and console state for one context only", async () => {
		const targetSnapshot = await seedState(TARGET);
		const otherSnapshot = await seedState(OTHER);

		expect(existsSync(targetSnapshot)).toBe(true);
		expect(existsSync(screenshotPath(TARGET))).toBe(true);
		expect(getDialogLog(TARGET)).toHaveLength(1);
		expect(getConsoleLog(TARGET)).toHaveLength(1);

		clearContextSideState(TARGET);

		expect(existsSync(targetSnapshot)).toBe(false);
		expect(existsSync(screenshotPath(TARGET))).toBe(false);
		expect(getDialogLog(TARGET)).toEqual([]);
		expect(getConsoleLog(TARGET)).toEqual([]);
		expect(existsSync(otherSnapshot)).toBe(true);
		expect(existsSync(screenshotPath(OTHER))).toBe(true);
		expect(getDialogLog(OTHER)).toHaveLength(1);
		expect(getConsoleLog(OTHER)).toHaveLength(1);
	});

	it("is a no-op when no side state exists", () => {
		expect(() => clearContextSideState("browser-missing")).not.toThrow();
		expect(getDialogLog("browser-missing")).toEqual([]);
		expect(getConsoleLog("browser-missing")).toEqual([]);
	});
});

describe("disposeContext", () => {
	it("clears side state and removes the record when the plugin is unregistered", async () => {
		const snapshot = await seedState(TARGET);
		seedSession("browser-1", "missing", TARGET);

		await disposeContext(TARGET);

		expect(sessionManager.getSessionByContextKey(TARGET)).toBeUndefined();
		expect(existsSync(snapshot)).toBe(false);
		expect(existsSync(screenshotPath(TARGET))).toBe(false);
		expect(getDialogLog(TARGET)).toEqual([]);
		expect(getConsoleLog(TARGET)).toEqual([]);
	});

	it("exports and saves persistent state before plugin cleanup", async () => {
		const profile = uniqueName("dispose-save");
		const mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
		seedSession("browser-1", "mock", TARGET);
		sessionManager.updateSessionByContextKey(TARGET, {
			persistState: true,
			profileName: profile,
		});
		mock.liveTaskIds.add(TARGET);
		mock.storageStateResult = {
			cookies: [
				{
					name: "consent",
					value: "accepted",
					domain: ".example.com",
					path: "/",
					expires: Date.now() / 1000 + 3600,
					httpOnly: false,
					secure: false,
					sameSite: "Lax",
				},
			],
			origins: [],
		};

		const events: string[] = [];
		const realExport = mock.exportStorageState.bind(mock);
		vi.spyOn(mock, "exportStorageState").mockImplementation(
			async (contextKey) => {
				events.push("export");
				return realExport(contextKey);
			},
		);
		const realCleanup = mock.cleanup.bind(mock);
		vi.spyOn(mock, "cleanup").mockImplementation(async (contextKey) => {
			events.push("cleanup");
			await realCleanup(contextKey);
		});

		try {
			await disposeContext(TARGET);

			expect(events).toEqual(["export", "cleanup"]);
			const saved = loadStorageState(profile);
			expect(saved).not.toBeNull();
			expect(saved?.cookies).toHaveLength(1);
			expect(saved?.cookies[0]?.name).toBe("consent");
			expect(sessionManager.getSessionByContextKey(TARGET)).toBeUndefined();
		} finally {
			deleteStorageState(profile);
		}
	});

	it("skipSave suppresses export and leaves the record unmutated during cleanup", async () => {
		const mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
		seedSession("browser-1", "mock", TARGET);
		sessionManager.updateSessionByContextKey(TARGET, {
			persistState: true,
			profileName: "work",
		});
		mock.liveTaskIds.add(TARGET);

		let seenPersist: boolean | undefined;
		let seenProfile: string | undefined;
		const realCleanup = mock.cleanup.bind(mock);
		vi.spyOn(mock, "cleanup").mockImplementation(async (contextKey) => {
			const record = sessionManager.getSessionByContextKey(contextKey);
			seenPersist = record?.persistState;
			seenProfile = record?.profileName;
			await realCleanup(contextKey);
		});
		const exportSpy = vi.spyOn(mock, "exportStorageState");

		await disposeContext(TARGET, { skipSave: true });

		expect(exportSpy).not.toHaveBeenCalled();
		expect(seenPersist).toBe(true);
		expect(seenProfile).toBe("work");
		expect(mock.calls.get("cleanup")).toEqual([[TARGET]]);
		expect(sessionManager.getSessionByContextKey(TARGET)).toBeUndefined();
	});

	it("immediate disposal clears the record and side state before cleanup settles", async () => {
		const snapshot = await seedState(TARGET);
		const mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
		seedSession("browser-1", "mock", TARGET);

		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let cleanupFinished = false;
		vi.spyOn(mock, "cleanup").mockImplementation(async () => {
			await gate;
			cleanupFinished = true;
		});

		const pending = disposeContext(TARGET, {
			skipSave: true,
			immediate: true,
		});

		expect(sessionManager.getSessionByContextKey(TARGET)).toBeUndefined();
		expect(existsSync(snapshot)).toBe(false);
		expect(cleanupFinished).toBe(false);

		release();
		await pending;
		expect(cleanupFinished).toBe(true);
	});

	it("clears the record and side state even when plugin cleanup throws", async () => {
		const snapshot = await seedState(TARGET);
		const mock = new MockPlugin("mock");
		pluginRegistry.register(mock, makeConfig({ name: "mock" }));
		seedSession("browser-1", "mock", TARGET);
		vi.spyOn(mock, "cleanup").mockImplementation(() => {
			throw new Error("cleanup failed");
		});

		await expect(disposeContext(TARGET)).resolves.toBeUndefined();

		expect(sessionManager.getSessionByContextKey(TARGET)).toBeUndefined();
		expect(existsSync(snapshot)).toBe(false);
	});
});
