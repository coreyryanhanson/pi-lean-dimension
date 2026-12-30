/**
 * Snapshot output shaping — disk caching, compaction, cache notices, dialog
 * event formatting, and dialog detection from the parsed element cache.
 *
 * @module snapshot-output
 */

import type { AriaCachedNode } from "./shared/accessibility-tree.js";
import {
	cacheSnapshot,
	formatCacheNotice,
	SNAPSHOT_TRUNCATE_THRESHOLD,
	type CacheResult,
} from "./shared/snapshot-cache.js";
import { cutAtNewline } from "./shared/temp-files.js";
import type { DialogEvent } from "./plugin-api.js";

// ─── Snapshot truncation constants ────────────────────────────────────

/** Target truncation length for compact snapshots (newline-aware). */
const COMPACT_SNAPSHOT_LIMIT = 2500;

/** Snapshots exceeding this use "very large page" strategy. */
const COMPACT_SNAPSHOT_VERY_LARGE = 8000;

/** How much of the tree top to preserve for very large pages. */
const COMPACT_SNAPSHOT_TOP_LIMIT = 2000;

// ─── Formatting helpers ──────────────────────────────────────────────

function formatDialogEvents(events: DialogEvent[]): string {
	if (events.length === 0) return "";
	const lines = events.map((d) => {
		const prefix = { alert: "📢", confirm: "❓", crash: "💥" }[d.type] ?? "💬";
		const handled = d.handledAs ? ` (auto-${d.handledAs})` : "";
		return `${prefix} [${d.type}] ${d.message}${handled}`;
	});
	return "\n\n--- Page events (dialogs, crashes) ---\n" + lines.join("\n");
}

export function compactSnapshot(
	snapshot: string,
	elementCount: number,
): string {
	if (snapshot.length <= SNAPSHOT_TRUNCATE_THRESHOLD) return snapshot;

	const remaining = elementCount > 0 ? elementCount : undefined;

	if (snapshot.length > COMPACT_SNAPSHOT_VERY_LARGE) {
		const topCut = cutAtNewline(snapshot, COMPACT_SNAPSHOT_TOP_LIMIT);
		const topSection = snapshot.slice(0, topCut);
		const bottomHint = remaining
			? `\n… ${snapshot.length - topSection.length} more chars, ${remaining} elements total`
			: `\n… ${snapshot.length - topSection.length} more chars`;
		return topSection + bottomHint;
	}

	const cut = cutAtNewline(snapshot, COMPACT_SNAPSHOT_LIMIT);
	const topSection = snapshot.slice(0, cut);
	const tail = remaining
		? `\n… ${snapshot.length - topSection.length} more chars, ${remaining} elements total`
		: `\n… ${snapshot.length - topSection.length} more chars`;
	return topSection + tail;
}

function renderSnapshotBlock(
	raw: string,
	elementCount: number,
	fingerprint: string,
	cacheResult: CacheResult | null,
	dialogEvents?: DialogEvent[],
): string {
	return (
		compactSnapshot(raw, elementCount) +
		formatCacheNotice(cacheResult, raw.length, elementCount) +
		`\nfingerprint:${fingerprint}` +
		(dialogEvents ? formatDialogEvents(dialogEvents) : "")
	);
}

export function dialogDetectedFromCache(
	cache: Map<string, AriaCachedNode> | null,
): boolean {
	if (!cache) return false;
	for (const node of cache.values()) {
		if (node.role === "dialog" || node.role === "alertdialog") return true;
	}
	return false;
}

export interface SnapshotPresentation {
	snapshot: string;
	dialogDetected: boolean;
}

export interface PresentSnapshotArgs {
	contextKey: string;
	rawSnapshot: string;
	elementCount: number;
	fingerprint: string;
	dialogEvents?: DialogEvent[] | undefined;
	/** False returns the raw tree plus dialog events (no compaction, caching, or fingerprint). */
	compact?: boolean | undefined;
	/** Parsed element cache used to detect dialog roles. */
	elementCache?: Map<string, AriaCachedNode> | null | undefined;
}

/** Cache, compact, and format one raw snapshot for any snapshot-producing path. */
export function presentSnapshot(
	args: PresentSnapshotArgs,
): SnapshotPresentation {
	const {
		contextKey,
		rawSnapshot,
		elementCount,
		fingerprint,
		dialogEvents,
		compact = true,
		elementCache = null,
	} = args;
	const snapshot =
		compact && rawSnapshot
			? renderSnapshotBlock(
					rawSnapshot,
					elementCount,
					fingerprint,
					cacheSnapshot(contextKey, rawSnapshot, fingerprint),
					dialogEvents,
				)
			: rawSnapshot + formatDialogEvents(dialogEvents ?? []);
	return {
		snapshot,
		dialogDetected: dialogDetectedFromCache(elementCache),
	};
}
