/**
 * Plugin Router — registry-based dispatch for interactive browser operations.
 * Navigation lifecycle lives in session-lifecycle; snapshot presentation lives
 * in snapshot-output; this module owns interaction dispatch, inspect, and the
 * disconnect sink consumer.
 */

import { writeFileSync } from "node:fs";
import { ensureBrowserTempDir, screenshotPath } from "./shared/paths.js";
import { sessionManager } from "./shared/session-manager.js";
import type { BrowserSession } from "./shared/session-manager.js";
import { snapshotFingerprint } from "./shared/accessibility-tree.js";
import { disposeContext } from "./context-disposal.js";
import {
	runExtractor,
	correlateElements,
	queryElementCache,
	formatElementList,
	formatRoleCountSummary,
	type ExtractResult,
	type QueryStatus,
} from "./shared/dom-extractor.js";
import {
	registerPluginDisconnectHandler,
	type BrowserPlugin,
	type PluginDisconnectReport,
	type SnapshotResult,
	type InteractionResult,
	type ConsoleMessagesResult,
	type EvaluateResult,
} from "./plugin-api.js";
import { presentSnapshot } from "./snapshot-output.js";
import { errMessage } from "./shared/errors.js";
import {
	navigate,
	resolveActiveSession as resolveSession,
	type NavigateOptions,
	type NavResult,
} from "./session-lifecycle.js";

export { navigate };
export type { NavigateOptions, NavResult };

// ─── browser-inspect truncation constants ────────────────────────────

/** Default truncation limit for browser-inspect text output when maxChars is not provided. */
const INSPECT_DEFAULT_LIMIT = 2500;

/** Apply compact truncation to auto-snapshots in interaction results */
function compactInteractionResult(
	contextKey: string,
	result: InteractionResult,
): InteractionResult {
	if (result.success) {
		const updates: { currentUrl?: string; currentTitle?: string } = {};
		if (result.newUrl !== undefined) updates.currentUrl = result.newUrl;
		if (result.newTitle !== undefined) updates.currentTitle = result.newTitle;
		if (Object.keys(updates).length > 0) {
			sessionManager.updateSessionByContextKey(contextKey, updates);
		}
	}
	if (result.success && result.snapshot && result.elementCount !== undefined) {
		const rawSnapshot = result.snapshot;
		const newFingerprint = snapshotFingerprint(rawSnapshot);

		result.snapshot = presentSnapshot({
			contextKey,
			rawSnapshot,
			elementCount: result.elementCount,
			fingerprint: newFingerprint,
			dialogEvents: result.dialogEvents,
		}).snapshot;

		const session = sessionManager.getSessionByContextKey(contextKey);
		if (session) {
			sessionManager.updateSessionByContextKey(contextKey, {
				currentSnapshotFingerprint: newFingerprint,
				cachePopulatedAt: Date.now(),
			});
		}
	}
	return result;
}

// ─── Snapshot (current page) ────────────────────────────────────────

export async function snapshot(
	taskId?: string,
	full?: boolean,
): Promise<SnapshotResult> {
	const resolved = await resolveSession(taskId);
	if (!resolved) {
		return {
			success: false,
			snapshot: "",
			elementCount: 0,
			error: noSessionMsg,
		};
	}

	const { tid, plugin } = resolved;
	let result: SnapshotResult;
	try {
		result = await plugin.snapshot(tid);
	} catch (err: unknown) {
		return {
			success: false,
			snapshot: "",
			elementCount: 0,
			error: errMessage(err),
		};
	}
	if (result.success) {
		// Update snapshot fingerprint and live page metadata
		const fp = snapshotFingerprint(result.snapshot);
		sessionManager.updateSessionByContextKey(tid, {
			currentSnapshotFingerprint: fp,
			...(result.url === undefined ? {} : { currentUrl: result.url }),
			...(result.title === undefined ? {} : { currentTitle: result.title }),
			cachePopulatedAt: Date.now(),
		});
		result.snapshot = presentSnapshot({
			contextKey: tid,
			rawSnapshot: result.snapshot,
			elementCount: result.elementCount,
			fingerprint: fp,
			dialogEvents: result.dialogEvents,
			compact: !full,
		}).snapshot;
	}
	return result;
}

// ─── Interaction tools ──────────────────────────────────────────────

/** Shared shape for the 5 ref-based interaction tools (click/type/scroll/goBack/press). */
async function wrapInteraction(
	taskId: string | undefined,
	run: (plugin: BrowserPlugin, tid: string) => Promise<InteractionResult>,
): Promise<InteractionResult> {
	const resolved = await resolveSession(taskId);
	if (!resolved) return noSessionError();
	sessionManager.updateSessionByContextKey(resolved.tid, {
		lastInteractionAt: Date.now(),
	});
	let result: InteractionResult;
	try {
		result = await run(resolved.plugin, resolved.tid);
	} catch (err: unknown) {
		return { success: false, error: errMessage(err) };
	}
	return compactInteractionResult(resolved.tid, result);
}

export async function click(
	taskId: string | undefined,
	ref: string,
): Promise<InteractionResult> {
	return wrapInteraction(taskId, (plugin, tid) => plugin.click(tid, ref));
}

export async function type(
	taskId: string | undefined,
	ref: string,
	text: string,
): Promise<InteractionResult> {
	return wrapInteraction(taskId, (plugin, tid) => plugin.type(tid, ref, text));
}

export async function scroll(
	taskId: string | undefined,
	direction: "up" | "down",
): Promise<InteractionResult> {
	return wrapInteraction(taskId, (plugin, tid) =>
		plugin.scroll(tid, direction),
	);
}

export async function goBack(taskId?: string): Promise<InteractionResult> {
	return wrapInteraction(taskId, (plugin, tid) => plugin.goBack(tid));
}

export async function press(
	taskId: string | undefined,
	key: string,
): Promise<InteractionResult> {
	return wrapInteraction(taskId, (plugin, tid) => plugin.press(tid, key));
}

/**
 * Capture a screenshot and save it to a temp file.
 * Returns the file path on success, or null on failure (graceful degradation).
 * Does NOT resize the viewport — captures at whatever the current viewport is.
 *
 * Uses a stable filename per task so new captures overwrite old ones.
 * The LLM can use `read` on the returned path to visually inspect the page.
 */
export async function screenshotToTemp(
	taskId?: string,
): Promise<string | null> {
	const resolved = await resolveSession(taskId);
	if (!resolved) return null;

	const { tid, plugin } = resolved;
	try {
		const result = await plugin.screenshot(tid, { fullPage: false });
		if (!result.success || !result.dataUri) return null;

		// Decode the base64 data URI
		const base64Data = result.dataUri.replace(/^data:image\/\w+;base64,/, "");
		if (!base64Data) return null;

		const buffer = Buffer.from(base64Data, "base64");
		ensureBrowserTempDir();
		const path = screenshotPath(tid);
		writeFileSync(path, buffer);
		return path;
	} catch {
		return null; // Non-critical — snapshot tree is still valid
	}
}

/**
 * Capture a screenshot and return a formatted output line for tool results,
 * or an empty string on failure (non-critical).
 *
 * The formatted line tells the LLM the screenshot is only current as of this
 * call and goes stale after any interaction tool (click/type/scroll/press/back).
 */
export async function captureScreenshotLine(tid: string): Promise<string> {
	const path = await screenshotToTemp(tid);
	if (!path) return "";
	return (
		`📷 Screenshot (current as of this call): ${path}` +
		`\n  → Stale after any subsequent click/type/scroll/press/back. Call browser-snapshot to refresh.`
	);
}

// ─── Console & eval ─────────────────────────────────────────────────

export async function getConsoleMessages(
	taskId?: string,
): Promise<ConsoleMessagesResult> {
	const resolved = await resolveSession(taskId);
	if (!resolved) {
		return { success: false, messages: [], error: noSessionMsg };
	}
	try {
		return await resolved.plugin.getConsoleMessages(resolved.tid);
	} catch (err: unknown) {
		return { success: false, messages: [], error: errMessage(err) };
	}
}

export async function evaluate(
	taskId: string | undefined,
	expression: string,
): Promise<EvaluateResult> {
	const resolved = await resolveSession(taskId);
	if (!resolved) {
		return { success: false, error: noSessionMsg };
	}
	try {
		return await resolved.plugin.evaluate(resolved.tid, expression);
	} catch (err: unknown) {
		return { success: false, error: errMessage(err) };
	}
}

export async function clearConsole(
	taskId?: string,
): Promise<{ success: boolean; error?: string }> {
	const resolved = await resolveSession(taskId);
	if (!resolved) {
		return { success: false, error: noSessionMsg };
	}

	try {
		await resolved.plugin.clearConsole(resolved.tid);
		return { success: true };
	} catch (err: unknown) {
		return {
			success: false,
			error: `Clear console failed: ${errMessage(err)}`,
		};
	}
}

// ─── browser-inspect public types ──────────────────────────────────

interface InspectParams {
	role?: string;
	name?: string;
	ref?: string;
	subtree?: string;
	text?: boolean;
	maxChars?: number;
	/** Filter extracted content to elements containing this case-insensitive substring. */
	query?: string;
}

export interface InspectResult {
	success: boolean;
	/** Formatted text or element list */
	content: string;
	/** Whether staleness notice was appended */
	staleCacheWarning?: boolean;
	/** Error message if unsuccessful */
	error?: string;
}

// ─── browser-inspect dispatch ───────────────────────────────────────

/**
 * browser-inspect: unified element query + text extraction.
 *
 * Dispatch logic:
 * - text=true: run DOM extractor, correlate with element cache
 * - role/name/ref/subtree: query element cache directly
 * - both (text + ref/role): text extraction with filters
 * - neither: count-by-role summary
 */
export async function browserInspect(
	taskId: string | undefined,
	params: InspectParams,
): Promise<InspectResult> {
	const resolved = await resolveSession(taskId);
	if (!resolved) {
		return {
			success: false,
			content: "",
			error: noSessionMsg,
		};
	}

	const { tid, plugin, session } = resolved;

	// Get element cache from the plugin
	let cache: ReturnType<BrowserPlugin["getElementCache"]>;
	try {
		cache = plugin.getElementCache(tid);
	} catch (err: unknown) {
		return {
			success: false,
			content: "",
			error: errMessage(err),
		};
	}
	const cacheExists = cache !== null && cache.size > 0;

	// Staleness check
	const cacheFresh = stalenessCheck(session);

	// Dispatch based on params
	if (params.text) {
		// --- Text extraction path ---
		if (!plugin.capabilities.supportsJavaScriptEvaluate) {
			return {
				success: false,
				content: "",
				error: "Text extraction is not supported by this backend.",
			};
		}

		if (!cacheExists) {
			return {
				success: false,
				content: "",
				error:
					"No elements cached yet — use browser-snapshot to populate element cache.",
			};
		}

		// Run the DOM extractor. The !cacheExists guard above guarantees
		// cache is non-null and non-empty here, so we always route to the
		// live-cache query hint on failure.
		const outcome = await runExtractor(tid, plugin);
		if (!outcome.ok) {
			return {
				success: false,
				content: "",
				error:
					`Text extraction failed: ${outcome.error}. ` +
					`A live element cache (${cache!.size} elements) is available — ` +
					"use browser-inspect with role=, name=, or ref= to query it, " +
					"or browser-snapshot to refresh.",
			};
		}

		const extracted = outcome.result;

		// Keyword filtering — case-insensitive substring match on extracted text
		if (params.query) {
			applyQueryFilter(extracted, params.query);
		}

		// Correlate with element cache
		const correlated = correlateElements(extracted, cache!, cacheFresh);

		let content = correlated.text;

		// maxChars truncation — default ~2500 when not specified
		const effectiveMaxChars =
			params.maxChars === undefined ? INSPECT_DEFAULT_LIMIT : params.maxChars;
		if (effectiveMaxChars > 0 && content.length > effectiveMaxChars) {
			const remaining = content.length - effectiveMaxChars;
			content =
				content.slice(0, effectiveMaxChars) +
				`\n… ${remaining} more chars (use maxChars=0 for full content)`;
		}

		const result: InspectResult = {
			success: true,
			content,
		};
		if (correlated.staleCache) {
			result.staleCacheWarning = true;
		}
		return result;
	}

	if (params.role || params.name || params.ref || params.subtree) {
		// --- Element query path ---
		if (!cacheExists) {
			return {
				success: false,
				content: "",
				error:
					"No elements cached yet — use browser-snapshot to populate element cache.",
			};
		}

		const status: QueryStatus = {};
		const filtered = queryElementCache(
			cache!,
			{
				...(params.role === undefined ? {} : { role: params.role }),
				...(params.name === undefined ? {} : { name: params.name }),
				...(params.ref === undefined ? {} : { ref: params.ref }),
				...(params.subtree === undefined ? {} : { subtree: params.subtree }),
			},
			status,
		);

		let content: string;
		if (filtered.length === 0 && status.refFilteredOut) {
			const { node, filter, value } = status.refFilteredOut;
			content =
				`Element @${node.ref} found in cache (role=${node.role}` +
				`${node.name ? `, name="${node.name}"` : ""}) but does not match ` +
				`filter ${filter}="${value}". Drop the ${filter} filter or adjust it.`;
		} else {
			content = formatElementList(
				filtered,
				params.ref === undefined ? {} : { ref: params.ref },
			);
		}

		return {
			success: true,
			content,
			staleCacheWarning: !cacheFresh && filtered.length > 0,
		};
	}

	// --- No params — role-count summary ---
	if (!cacheExists) {
		return {
			success: true,
			content:
				"No elements cached yet — use browser-snapshot to populate element cache.",
		};
	}

	const summary = formatRoleCountSummary(cache!);
	return {
		success: true,
		content: summary,
		staleCacheWarning: !cacheFresh,
	};
}

/**
 * Filter an ExtractResult in-place to only include elements whose text
 * contains the given query string (case-insensitive). Also checks link
 * hrefs and image sources for the query.
 *
 * When no elements match across any category, appends a notice to the
 * paragraphs array so the agent gets a clear signal.
 */
function applyQueryFilter(extracted: ExtractResult, query: string): void {
	const q = query.toLowerCase();

	extracted.headings = extracted.headings.filter((h) =>
		h.text.toLowerCase().includes(q),
	);
	extracted.paragraphs = extracted.paragraphs.filter((p) =>
		p.text.toLowerCase().includes(q),
	);
	extracted.links = extracted.links.filter(
		(l) => l.text.toLowerCase().includes(q) || l.href.toLowerCase().includes(q),
	);
	extracted.images = extracted.images.filter(
		(img) =>
			img.alt.toLowerCase().includes(q) || img.src.toLowerCase().includes(q),
	);
	extracted.interactive = extracted.interactive.filter((el) =>
		el.text.toLowerCase().includes(q),
	);

	const afterCount =
		extracted.headings.length +
		extracted.paragraphs.length +
		extracted.links.length +
		extracted.images.length +
		extracted.interactive.length;

	// Signal empty results so the agent doesn't get a silent empty page
	if (afterCount === 0) {
		extracted.paragraphs.push({
			text: `⚠ No content matched "${query}". Try a different keyword or remove the query parameter.`,
		});
	}
}

/**
 * Check whether the element cache is still fresh compared to the
 * last interaction time. Returns true if fresh or if timestamps
 * are unavailable (conservative: assume fresh).
 */
function stalenessCheck(session: BrowserSession | undefined): boolean {
	if (!session) return true; // No session — assume fresh
	if (session.cachePopulatedAt === undefined) return true; // No cache time — assume fresh
	if (session.lastInteractionAt === undefined) return true; // No interactions — assume fresh
	return session.cachePopulatedAt >= session.lastInteractionAt;
}

// ─── Error message constants ─────────────────────────────────────────

const noSessionMsg =
	"No active session — use browser-navigate to visit a page first, then retry";

function noSessionError(): InteractionResult {
	return { success: false, error: noSessionMsg };
}

/**
 * Framework consumer of the plugin disconnect sink.
 *
 * Reports are matched against the record's plugin name and live-instance
 * `origin`; a mismatched/stale report is ignored. The active record keeps the
 * existing crashed marker (no implicit re-navigation); parked records are
 * dropped through per-context disposal.
 */
export function handlePluginDisconnect(report: PluginDisconnectReport): void {
	for (const contextKey of report.contextKeys) {
		const record = sessionManager.getSessionByContextKey(contextKey);
		if (
			!record ||
			record.pluginName !== report.pluginName ||
			record.origin !== report.origin
		) {
			continue;
		}
		if (sessionManager.isActiveContextKey(contextKey)) {
			sessionManager.updateSessionByContextKey(contextKey, { crashed: true });
			continue;
		}
		void disposeContext(contextKey, {
			skipSave: true,
			immediate: true,
		});
	}
}

registerPluginDisconnectHandler(handlePluginDisconnect);
