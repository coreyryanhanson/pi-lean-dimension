/**
 * Shared Path & Filename Utilities — single source of truth for temp file
 * directories, portal data roots, the pi session dir, and task ID
 * sanitization; every importer resolves these through here so the paths
 * cannot diverge.
 *
 * @module paths
 */

import { tmpdir } from "node:os";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Base temp directory for all pi-lean-portal ephemeral files.
 * Override via PI_BROWSER_TEMP_DIR env var (used by test isolation).
 */
export const BROWSER_TEMP_DIR =
	process.env.PI_BROWSER_TEMP_DIR ?? `${tmpdir()}/pi-lean-portal`;

/**
 * Portal-owned data root under the pi agent dir, namespaced by package name.
 * Houses user-authored guides, browser profiles, and any other runtime
 * user data that must survive package upgrades.
 * Siblings: sessions/ (pi-core owned — DO NOT move under this).
 *
 * Resolved per call: pi applies `--agent-dir` by setting `PI_CODING_AGENT_DIR`
 * after modules load, so `getAgentDir()` must never be cached at module load.
 */
export function portalDataDir(): string {
	return join(getAgentDir(), "pi-lean-portal");
}

/** User-installed Python backend root; sibling of web-guides/ and browser-state/. */
export function userBackendsDir(): string {
	return join(portalDataDir(), "user-backends");
}

/** User-authored web guides; sibling of user-backends/ and browser-state/. */
export function userGuidesDir(): string {
	return join(portalDataDir(), "web-guides");
}

/**
 * Pi's session tracking dir — pi-core owned, outside portalDataDir();
 * resolved per call (see portalDataDir above).
 */
export function sessionsDir(): string {
	return join(getAgentDir(), "sessions");
}

/**
 * Sanitize a taskId (or any string) for use in filenames.
 * Replaces any character that is not alphanumeric or hyphen with `_`.
 *
 * Note: `taskId()` from `task-id.ts` always returns filename-safe values
 * (`browser-N` or `browser-default`), so callers can skip this on its
 * output. This function is useful for sanitizing arbitrary strings such
 * as raw pi session IDs.
 */
export function safeTaskId(taskId: string): string {
	return taskId.replace(/[^a-zA-Z0-9-]/g, "_");
}

/** Path for a context's screenshot temp file. */
export function screenshotPath(contextKey: string): string {
	return `${BROWSER_TEMP_DIR}/screenshot-${safeTaskId(contextKey)}.jpg`;
}

/**
 * Ensure the browser temp directory exists (best-effort).
 * Creates the directory recursively. Silently ignores errors so that
 * callers don't need their own try-catch blocks.
 */
export function ensureBrowserTempDir(): void {
	try {
		mkdirSync(BROWSER_TEMP_DIR, { recursive: true });
	} catch {
		/* best-effort */
	}
}

/**
 * Format a byte count as a human-readable string (B, KB, MB).
 * Uses the same ladder as browser-profile's stateSizeOf.
 */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
