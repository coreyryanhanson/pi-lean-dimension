/**
 * Conversation/session lifecycle coordinator.
 *
 * Owns navigation (URL and URL-less resume), sticky backend resolution,
 * profile baseline handling, per-conversation serialization, parking, and
 * deferred activation. Every removal still goes through context-disposal.
 */

import { pluginRegistry } from "./plugin-registry.js";
import {
	sessionManager,
	type BrowserSession,
} from "./shared/session-manager.js";
import { contextKeyFor } from "./shared/context-key.js";
import { snapshotFingerprint } from "./shared/accessibility-tree.js";
import { presentSnapshot } from "./snapshot-output.js";
import {
	disposeContext,
	persistContextStorageState,
	waitForPendingDisposal,
} from "./context-disposal.js";
import { isSessionProfile, loadStorageState } from "./shared/storage-state.js";
import { errMessage } from "./shared/errors.js";
import {
	resolveNavigateProfile,
	type ProfileTiers,
} from "./profile-resolution.js";
import type {
	BrowserPlugin,
	NavigateResult,
	PluginNavigateOptions,
	SnapshotResult,
} from "./plugin-api.js";

// ─── Exported types ──────────────────────────────────────────────────

export interface NavigateOptions {
	strategy?: string;
	timeout?: number;
	signal?: AbortSignal;
	taskId?: string;
	/** Profile-resolution tier inputs — see `ProfileTiers` and
	 *  `gatherProfileTiers` in core/profile-resolution.ts. `explicit` carries
	 *  the tool's profile param (agent-typed names are refused when the dir
	 *  is missing); the conversation and settings defaults materialize on
	 *  first use. */
	tiers?: ProfileTiers;
}

/** Failure classification: router validation plus the plugin-reported kinds. */
type NavErrorKind =
	| NonNullable<NavigateResult["errorKind"]>
	| "profile-refusal"
	| "page-closed";

/**
 * Navigate result as returned to the agent — the base `NavigateResult`
 * plus the backend that served the request, router-derived profile metadata,
 * and failure context naming any backend that remained active.
 */
export type NavResult = Omit<NavigateResult, "errorKind"> & {
	backendUsed: string;
	profileMode?: "none" | "session" | "named";
	profileName?: string;
	botDetectionWarning?: boolean;
	errorKind?: NavErrorKind;
	remainingBackend?: string;
	resumed?: boolean;
};

const BLOCKED_MESSAGE =
	"Page appears to be blocked by anti-automation protection. " +
	"Retry `browser-navigate` with a stealth backend name from the `strategy` parameter's listed backends, " +
	"or try `web-fetch` for the raw HTML (it skips JS fingerprinting but loses interactivity).";

// ─── Shared helpers ──────────────────────────────────────────────────

function navFailure(
	backendUsed: string,
	url: string,
	extra?: {
		error?: string | undefined;
		title?: string;
		botDetectionWarning?: boolean | undefined;
		errorKind?: NavErrorKind | undefined;
	},
): NavResult {
	return {
		success: false,
		url,
		title: extra?.title ?? "",
		snapshot: "",
		elementCount: 0,
		backendUsed,
		...(extra?.error ? { error: extra.error } : {}),
		...(extra?.botDetectionWarning ? { botDetectionWarning: true } : {}),
		...(extra?.errorKind ? { errorKind: extra.errorKind } : {}),
	};
}

function navOptionsFor(
	profileName: string | undefined,
	extra?: { signal?: AbortSignal | undefined },
): PluginNavigateOptions {
	// The coordinator disposes profile-mismatched records before navigate;
	// plugins apply preloaded state only when creating a fresh context.
	const navOptions: PluginNavigateOptions = {};
	if (extra?.signal) navOptions.signal = extra.signal;
	if (profileName) {
		const state = loadStorageState(profileName);
		if (state) navOptions.storageState = state;
	}
	return navOptions;
}

function profileModeFor(
	profileName: string | undefined,
): "none" | "session" | "named" {
	if (profileName === undefined) return "none";
	return isSessionProfile(profileName) ? "session" : "named";
}

function remainingBackend(taskId: string): string | undefined {
	return sessionManager.getActiveSession(taskId)?.pluginName;
}

function resolveTargetPlugin(
	strategy: string,
	taskId: string,
): { plugin?: BrowserPlugin; error?: string } {
	if (strategy === "auto") {
		const active = sessionManager.getActiveSession(taskId);
		if (active) {
			const sticky = pluginRegistry.get(active.pluginName);
			if (sticky) return { plugin: sticky };
		}
	}
	return pluginRegistry.resolveStrategy(strategy);
}

function noSessionResumeError(backend?: string): string {
	return backend
		? `No session exists on backend '${backend}'. Provide a URL to start one.`
		: "No active session. Provide a URL to start one.";
}

// ─── Per-conversation serialization ──────────────────────────────────

const navQueues = new Map<string, Promise<unknown>>();

function runSerialized<T>(taskId: string, work: () => Promise<T>): Promise<T> {
	const previous = navQueues.get(taskId) ?? Promise.resolve();
	const current = previous.catch(() => {}).then(work);
	navQueues.set(taskId, current);
	return current.finally(() => {
		if (navQueues.get(taskId) === current) navQueues.delete(taskId);
	});
}

// ─── Public navigation entry ─────────────────────────────────────────

export async function navigate(
	url: string | undefined,
	options: NavigateOptions = {},
): Promise<NavResult> {
	const taskId = options.taskId ?? "default";
	return runSerialized(taskId, async () => {
		const result = await navigateSerialized(url, options, taskId);
		if (!result.success) {
			const remaining = remainingBackend(taskId);
			if (remaining) result.remainingBackend = remaining;
		}
		return result;
	});
}

async function navigateSerialized(
	url: string | undefined,
	options: NavigateOptions,
	taskId: string,
): Promise<NavResult> {
	const strategy = options.strategy ?? "auto";
	const timeoutMs = (options.timeout ?? 30) * 1000;

	const target = resolveTargetPlugin(strategy, taskId);
	if (!target.plugin) {
		return navFailure(strategy, url ?? "", { error: target.error });
	}
	const plugin = target.plugin;

	let normalizedUrl: string | undefined;
	if (url !== undefined) {
		try {
			normalizedUrl = new URL(url).href;
		} catch {
			return navFailure(plugin.name, url, {
				error: `Invalid URL: ${url}`,
			});
		}
	}

	if (options.signal?.aborted) {
		return navFailure(plugin.name, normalizedUrl ?? url ?? "", {
			error: "Navigation cancelled.",
			errorKind: "cancelled",
		});
	}

	const baseline = sessionManager.getProfileBaseline(taskId);
	const tiers: ProfileTiers = {
		...options.tiers,
		recordBaseline: baseline,
	};
	const resolution = resolveNavigateProfile(
		tiers,
		options.tiers?.explicit !== undefined ? "agent" : "conversation",
	);
	if (resolution.kind === "refusal") {
		return navFailure(plugin.name, normalizedUrl ?? url ?? "", {
			error: resolution.error,
			errorKind: "profile-refusal",
		});
	}
	const resolvedProfileName =
		resolution.kind === "none" ? undefined : resolution.profileName;
	const profileMode = profileModeFor(resolvedProfileName);

	if (process.env.BROWSER_DEBUG) {
		const parts = [`[browser] profile: task=${taskId}`];
		if (resolvedProfileName) parts.push(`profile=${resolvedProfileName}`);
		parts.push(`mode=${profileMode}`);
		console.error(parts.join(" "));
	}

	if (normalizedUrl === undefined) {
		return resumeExisting({
			taskId,
			strategy,
			plugin,
			resolvedProfileName,
			profileMode,
		});
	}

	return navigateWithUrl({
		taskId,
		plugin,
		normalizedUrl,
		options,
		baseline,
		resolvedProfileName,
		profileMode,
		timeoutMs,
	});
}

async function resumeExisting(args: {
	taskId: string;
	strategy: string;
	plugin: BrowserPlugin;
	resolvedProfileName: string | undefined;
	profileMode: "none" | "session" | "named";
}): Promise<NavResult> {
	const { taskId, strategy, resolvedProfileName, profileMode } = args;
	let plugin = args.plugin;
	let record: BrowserSession | undefined;

	if (strategy === "auto") {
		record = sessionManager.getActiveSession(taskId);
		if (record) {
			const recordPlugin = pluginRegistry.get(record.pluginName);
			if (!recordPlugin) {
				return navFailure(plugin.name, "", {
					error: `Backend '${record.pluginName}' is disabled or unavailable.`,
				});
			}
			plugin = recordPlugin;
		}
	} else {
		record = sessionManager.getSessionByContextKey(
			contextKeyFor(taskId, plugin.name),
		);
	}

	if (!record) {
		return navFailure(plugin.name, "", {
			error: noSessionResumeError(
				strategy === "auto" ? undefined : plugin.name,
			),
		});
	}

	const contextKey = record.contextKey;
	const recordProfile = record.profileName;

	if (resolvedProfileName !== recordProfile) {
		return navFailure(plugin.name, record.currentUrl ?? "", {
			error:
				`Profile differs from the session's profile. ` +
				`Provide a URL to switch profiles.`,
		});
	}

	if (!plugin.hasLiveContext(contextKey)) {
		await disposeContext(contextKey, { skipSave: true });
		return navFailure(plugin.name, record.currentUrl ?? "", {
			error: noSessionResumeError(plugin.name),
			errorKind: "context-gone",
		});
	}

	let snap: SnapshotResult;
	try {
		snap = await plugin.snapshot(contextKey);
	} catch (err: unknown) {
		return navFailure(plugin.name, record.currentUrl ?? "", {
			error: errMessage(err),
		});
	}
	if (!snap.success) {
		if (snap.errorKind === "context-gone") {
			await disposeContext(contextKey, { skipSave: true });
			return navFailure(plugin.name, record.currentUrl ?? "", {
				error: noSessionResumeError(plugin.name),
				errorKind: "context-gone",
			});
		}
		if (snap.errorKind === "page-closed") {
			return navFailure(plugin.name, record.currentUrl ?? "", {
				error: "The page was closed. Provide a URL to navigate.",
				errorKind: "page-closed",
			});
		}
		return navFailure(plugin.name, record.currentUrl ?? "", {
			error: snap.error ?? "Snapshot failed.",
		});
	}

	sessionManager.setActiveSession(taskId, contextKey);
	const url = snap.url ?? record.currentUrl ?? "";
	const title = snap.title ?? record.currentTitle ?? "";
	const fp = snapshotFingerprint(snap.snapshot);
	sessionManager.updateSessionByContextKey(contextKey, {
		currentUrl: url,
		currentTitle: title,
		currentSnapshotFingerprint: fp,
		cachePopulatedAt: Date.now(),
		crashed: false,
	});

	const { snapshot: snapshotContent, dialogDetected } = presentSnapshot({
		contextKey,
		rawSnapshot: snap.snapshot,
		elementCount: snap.elementCount,
		fingerprint: fp,
		dialogEvents: snap.dialogEvents,
		elementCache: plugin.getElementCache(contextKey),
	});

	return {
		success: true,
		url,
		title,
		snapshot: snapshotContent,
		elementCount: snap.elementCount,
		dialogDetected,
		backendUsed: plugin.name,
		profileMode,
		...(resolvedProfileName !== undefined
			? { profileName: resolvedProfileName }
			: {}),
		resumed: true,
	};
}

async function navigateWithUrl(args: {
	taskId: string;
	plugin: BrowserPlugin;
	normalizedUrl: string;
	options: NavigateOptions;
	baseline: string | null | undefined;
	resolvedProfileName: string | undefined;
	profileMode: "none" | "session" | "named";
	timeoutMs: number;
}): Promise<NavResult> {
	const {
		taskId,
		plugin,
		normalizedUrl,
		options,
		baseline,
		resolvedProfileName,
		profileMode,
		timeoutMs,
	} = args;

	const baselineProfile = baseline === null ? undefined : baseline;
	const profileChanged =
		baseline !== undefined && resolvedProfileName !== baselineProfile;
	if (profileChanged) {
		for (const record of sessionManager.getSessionsForConversation(taskId)) {
			await disposeContext(record.contextKey);
		}
	}

	const contextKey = contextKeyFor(taskId, plugin.name);
	await waitForPendingDisposal(contextKey);

	let existing = sessionManager.getSessionByContextKey(contextKey);
	if (existing && existing.profileName !== resolvedProfileName) {
		await disposeContext(existing.contextKey);
		await waitForPendingDisposal(contextKey);
		existing = undefined;
	}

	const hadPreexistingLiveContext =
		existing !== undefined && plugin.hasLiveContext(contextKey);

	if (existing && hadPreexistingLiveContext && !options.signal?.aborted) {
		await persistContextStorageState(existing, plugin);
	}

	sessionManager.ensureSessionRecord(taskId, plugin.name, contextKey);
	sessionManager.updateSessionByContextKey(contextKey, {
		persistState: resolvedProfileName !== undefined,
		profileName: resolvedProfileName ?? null,
		...(options.tiers?.piSessionId === undefined
			? {}
			: { piSessionId: options.tiers.piSessionId }),
		crashed: false,
	});

	let result: NavigateResult;
	try {
		result = await plugin.navigate(
			normalizedUrl,
			contextKey,
			timeoutMs,
			navOptionsFor(resolvedProfileName, { signal: options.signal }),
		);
	} catch (err: unknown) {
		if (!hadPreexistingLiveContext) {
			await disposeContext(contextKey, { skipSave: true });
		}
		return navFailure(plugin.name, normalizedUrl, {
			error: errMessage(err),
		});
	}

	if (result.success) {
		if (result.botDetected && result.elementCount < 5) {
			await disposeContext(contextKey, { skipSave: true });
			return navFailure(plugin.name, result.url, {
				title: result.title,
				error: BLOCKED_MESSAGE,
				botDetectionWarning: true,
			});
		}

		sessionManager.setActiveSession(taskId, contextKey);
		const fp = snapshotFingerprint(result.snapshot);
		sessionManager.updateSessionByContextKey(contextKey, {
			currentUrl: result.url,
			currentTitle: result.title,
			currentSnapshotFingerprint: fp,
			origin: result.origin ?? null,
			cachePopulatedAt: Date.now(),
			crashed: false,
		});

		const { snapshot: snapshotContent, dialogDetected } = presentSnapshot({
			contextKey,
			rawSnapshot: result.snapshot,
			elementCount: result.elementCount,
			fingerprint: fp,
			dialogEvents: result.dialogEvents,
			elementCache: plugin.getElementCache(contextKey),
		});

		const successResult: NavResult = {
			success: true,
			url: result.url,
			title: result.title,
			snapshot: snapshotContent,
			elementCount: result.elementCount,
			dialogDetected,
			backendUsed: plugin.name,
		};
		successResult.profileMode = profileMode;
		if (resolvedProfileName !== undefined) {
			successResult.profileName = resolvedProfileName;
		}
		if (result.botDetected) successResult.botDetectionWarning = true;
		return successResult;
	}

	const cancelled =
		result.errorKind === "cancelled" || options.signal?.aborted === true;
	if (cancelled) {
		if (!hadPreexistingLiveContext) {
			await disposeContext(contextKey, { skipSave: true });
		}
		return navFailure(plugin.name, result.url || normalizedUrl, {
			error: result.error ?? "Navigation cancelled.",
			errorKind: "cancelled",
		});
	}

	await disposeContext(contextKey, { skipSave: true });
	return navFailure(plugin.name, result.url || normalizedUrl, {
		error: result.error,
		...(result.errorKind ? { errorKind: result.errorKind } : {}),
		botDetectionWarning: result.botDetected,
	});
}

/** Non-navigate tools operate only on the conversation's active record. */
export async function resolveActiveSession(
	taskId: string | undefined,
): Promise<{
	tid: string;
	session: BrowserSession;
	plugin: BrowserPlugin;
} | null> {
	const conversationId = taskId ?? "default";
	const session = sessionManager.getActiveSession(conversationId);
	if (!session || session.crashed) return null;
	const plugin = pluginRegistry.get(session.pluginName);
	if (!plugin) return null;
	return { tid: session.contextKey, session, plugin };
}
