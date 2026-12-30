/**
 * Framework-owned per-context side-state disposal.
 *
 * Clears the framework's per-context artifacts keyed by contextKey: cached
 * snapshot files, the screenshot temp file, and shared dialog/console logs.
 * Plugin-local state is cleared by the owning plugin's `cleanup(contextKey)`.
 *
 * @module context-side-state
 */

import { rmSync } from "node:fs";
import { screenshotPath } from "./paths.js";
import { removeSnapshotFiles } from "./snapshot-cache.js";
import { clearConsoleLog, clearDialogLog } from "./browser-events.js";

/** Clear framework side state associated with one context key. */
export function clearContextSideState(contextKey: string): void {
	removeSnapshotFiles(contextKey);
	clearDialogLog(contextKey);
	clearConsoleLog(contextKey);
	try {
		rmSync(screenshotPath(contextKey), {
			force: true,
		});
	} catch {
		/* best-effort */
	}
}
