/**
 * Framework-owned per-context disposal coordinator.
 *
 * Every context removal goes through one path: apply the path's save policy,
 * invoke the owning plugin's cleanup when it is registered and enabled, clear
 * framework side state, and remove the session record. Disposals for the same
 * context key are serialized; context reuse waits for any pending disposal so
 * a stale cleanup cannot race a fresh context on the same key.
 *
 * @module context-disposal
 */

import { pluginRegistry } from "./plugin-registry.js";
import { loadFullConfig } from "./plugin-config.js";
import {
	sessionManager,
	type BrowserSession,
} from "./shared/session-manager.js";
import { clearContextSideState } from "./shared/context-side-state.js";
import { persistSessionState } from "./shared/storage-state.js";
import type { BrowserPlugin, PluginStorageState } from "./plugin-api.js";

export interface DisposeContextOptions {
	/** Suppress storage-state auto-save for this removal path. */
	skipSave?: boolean;
	/**
	 * Remove the record and framework side state synchronously, queueing the
	 * save (unless `skipSave`) and plugin cleanup. Used by the synchronous
	 * disconnect sink.
	 */
	immediate?: boolean;
}

const pendingDisposals = new Map<string, Promise<void>>();

function enqueueDisposal(
	contextKey: string,
	work: () => Promise<void>,
): Promise<void> {
	const previous = pendingDisposals.get(contextKey);
	const run = async () => {
		if (previous) await previous.catch(() => {});
		await work();
	};
	const promise = run().catch(() => {});
	pendingDisposals.set(contextKey, promise);
	const clear = () => {
		if (pendingDisposals.get(contextKey) === promise) {
			pendingDisposals.delete(contextKey);
		}
	};
	promise.then(clear, clear);
	return promise;
}

/**
 * Save a context's storage state through the framework-owned path.
 *
 * The plugin exports raw state before cleanup/checkpoint mutates or closes the
 * context; this helper gates on the record's persistence policy, resolves the
 * configured size threshold, and saves (best-effort, warning on failure).
 */
export async function persistContextStorageState(
	record: BrowserSession | undefined,
	plugin: Pick<BrowserPlugin, "exportStorageState"> | undefined,
): Promise<PluginStorageState | undefined> {
	if (!record || !plugin) return undefined;
	return persistSessionState(
		record,
		() => plugin.exportStorageState(record.contextKey),
		{
			profileName: record.profileName,
			resolveMaxSizeBytes: () => loadFullConfig().browser.maxStorageStateSize,
		},
	);
}

export function disposeContext(
	contextKey: string,
	options: DisposeContextOptions = {},
): Promise<void> {
	const record = sessionManager.getSessionByContextKey(contextKey);
	const plugin = record ? pluginRegistry.get(record.pluginName) : undefined;

	const saveState = async () => {
		if (options.skipSave) return;
		await persistContextStorageState(record, plugin);
	};
	const cleanupPlugin = async () => {
		if (!plugin) return;
		try {
			await plugin.cleanup(contextKey);
		} catch {
			/* cleanup is best-effort; disposal still clears framework state */
		}
	};
	const clearFrameworkState = () => {
		if (
			record &&
			sessionManager.getSessionByContextKey(contextKey) === record
		) {
			sessionManager.removeSessionByContextKey(contextKey);
		}
		clearContextSideState(contextKey);
	};

	if (options.immediate) {
		clearFrameworkState();
		return enqueueDisposal(contextKey, async () => {
			await saveState();
			await cleanupPlugin();
		});
	}

	return enqueueDisposal(contextKey, async () => {
		// Save is best-effort; cleanup and framework clearing must always run.
		try {
			await saveState();
		} finally {
			try {
				await cleanupPlugin();
			} finally {
				clearFrameworkState();
			}
		}
	});
}

/** Wait until every queued disposal for a context key has settled. */
export async function waitForPendingDisposal(
	contextKey: string,
): Promise<void> {
	while (true) {
		const pending = pendingDisposals.get(contextKey);
		if (!pending) return;
		await pending;
	}
}

/** Wait until all queued disposals have settled. */
export async function waitForAllPendingDisposals(): Promise<void> {
	while (pendingDisposals.size > 0) {
		await Promise.allSettled(Array.from(pendingDisposals.values()));
	}
}
