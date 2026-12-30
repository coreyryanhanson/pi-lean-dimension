/**
 * Clear flow: `/web cookies clear --confirm`. Replaces the target profile's
 * saved cookie set and sweeps every other running session's jar on it.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clearProfileState } from "./core/live-jars.js";
import { loadFullConfig } from "./core/plugin-config.js";
import { getProfileLabel } from "./core/shared/storage-state.js";
import { taskId } from "./core/shared/task-id.js";
import { sessionManager } from "./core/shared/session-manager.js";
import { liveFailureNotice } from "./cookie-curate.js";
import {
	CLEAR_REVIVAL_HAZARD,
	degradePrefix,
	degradeSeverity,
	noneModeRefusal,
	NONE_MODE_PERSISTENCE,
	unreachableJarNotice,
} from "./cookie-render.js";
import {
	clearLiveJar,
	liveDispatch,
	resolveCookieTarget,
	type ResolvedCookieTarget,
} from "./cookies-shared.js";

/** The `clear [--confirm]` subcommand: resolve the target once, render the
 * pre-confirm warning without the flag, otherwise clear through the shared
 * destructive-write lifecycle. */
export async function clearCookies(
	ctx: ExtensionContext,
	confirm: boolean,
): Promise<void> {
	const target = resolveCookieTarget(ctx, "fallback-none");
	if (target.kind === "refusal") {
		ctx.ui.notify(target.error, "warning");
		return;
	}
	if (!confirm) {
		notifyClearConfirmation(ctx, target);
		return;
	}
	await clearSavedCookies(ctx, target);
}

/** The pre-confirm notice for `/web cookies clear`. A none target without a
 * live none-mode session refuses immediately — the confirmed clear would. */
function notifyClearConfirmation(
	ctx: ExtensionContext,
	target: ResolvedCookieTarget,
): void {
	if (target.kind === "none") {
		const prefix = degradePrefix(target.degraded);
		if (!liveDispatch(taskId(ctx), undefined).live) {
			ctx.ui.notify(prefix + noneModeRefusal("clear"), "warning");
			return;
		}
		ctx.ui.notify(
			prefix +
				"⚠ This will clear ALL cookies for the current session.\n" +
				"  Run /web cookies clear --confirm to proceed.",
			"warning",
		);
		return;
	}
	ctx.ui.notify(
		`⚠ This will clear ALL cookies for profile '${getProfileLabel(target.profileName)}' — live session jars on it and its saved state on disk.\n` +
			"  Run /web cookies clear --confirm to proceed.",
		"warning",
	);
}

/** Clear the target's cookie set through the shared destructive-write
 * lifecycle. A missing file is a reported no-op that writes nothing (no
 * profile directory is recreated). */
async function clearSavedCookies(
	ctx: ExtensionContext,
	target: ResolvedCookieTarget,
): Promise<void> {
	const tid = taskId(ctx);
	if (target.kind === "none") {
		// None target — degraded or deliberate. A live none-mode session's
		// ephemeral jar is cleared (nothing is persisted); a failed clear on
		// a verified-alive context reports the failure instead of pretending
		// nothing exists; otherwise refuse.
		const prefix = degradePrefix(target.degraded);
		const dispatch = liveDispatch(tid, undefined);
		if (dispatch.live) {
			const cleared = await clearLiveJar(dispatch.plugin, dispatch.contextKey);
			if (cleared.ok) {
				ctx.ui.notify(
					prefix +
						`Cleared the live session's cookie jar (${NONE_MODE_PERSISTENCE}).`,
					degradeSeverity(target.degraded),
				);
				return;
			}
			if (cleared.outcome === "verified-alive") {
				ctx.ui.notify(
					prefix +
						liveFailureNotice(
							"clear",
							"the live session's cookies",
							cleared.error,
						),
					"warning",
				);
				return;
			}
			// Verified-dead: a dead context saves nothing, so the refusal
			// below describes the true state.
		}
		ctx.ui.notify(prefix + noneModeRefusal("clear"), "warning");
		return;
	}

	const profileName = target.profileName;
	const label = getProfileLabel(profileName);
	const detail: string[] = [];

	const dispatch = liveDispatch(tid, profileName);
	if (dispatch.live) {
		const cleared = await clearLiveJar(dispatch.plugin, dispatch.contextKey);
		if (cleared.ok) {
			detail.push("   Live jar cleared.");
		} else if (cleared.outcome === "verified-alive") {
			// A transient error must never leave a half-cleared live jar
			// whose next save revives the cleared state — refuse with
			// nothing modified: no sweep, no disk write.
			ctx.ui.notify(
				`Failed to clear cookies for profile '${label}': ${cleared.error}. ` +
					"Nothing was modified — re-navigate to recover the session and try again.",
				"warning",
			);
			return;
		}
		// Verified-dead: a dead context saves nothing, so the disk write
		// cannot be revived by this session — no warning owed.
	}

	const maxSizeBytes = loadFullConfig().browser.maxStorageStateSize;
	const excludeContextKey = sessionManager.getActiveSession(tid)?.contextKey;
	const { sweep, write } = await clearProfileState(profileName, {
		mode: "cookies",
		...(excludeContextKey === undefined ? {} : { excludeContextKey }),
		maxSizeBytes,
	});
	if (sweep.cleared > 0) {
		detail.push(
			`   Cleared ${sweep.cleared} other live session(s) on the profile.`,
		);
	}
	if (sweep.failed > 0) {
		detail.push(
			`   ⚠ ${sweep.failed} other live session(s) could not be cleared — their stale jar's next save may restore cookies.`,
		);
	}
	const unreachableNotice = unreachableJarNotice(sweep.unreachable);
	if (unreachableNotice) detail.push(`   ${unreachableNotice}`);

	// Post-sweep write failure: the live jars are already empty while disk
	// still holds the old cookies — the next save would revive them.
	if (write.status === "error") {
		ctx.ui.notify(
			[
				`Failed to clear saved cookies for profile '${label}': ${write.error}.`,
				`   ${CLEAR_REVIVAL_HAZARD}`,
				...detail,
			].join("\n"),
			"warning",
		);
		return;
	}

	if (write.status === "missing") {
		detail.push("   No saved state on disk — nothing written.");
	} else if (write.repairedCorrupt) {
		detail.push(
			"   The saved state on disk was corrupt — replaced with a valid empty state.",
		);
	} else if (write.removedCookies > 0) {
		detail.push(
			`   ${write.removedCookies} saved cookie(s) removed from disk.`,
		);
	} else {
		detail.push("   No saved cookies on disk.");
	}

	// The sweep-failure line above is the only ⚠ source in `detail`.
	const severity = sweep.failed > 0 ? "warning" : "info";
	ctx.ui.notify(
		[`Cleared cookies for profile '${label}'.`, ...detail].join("\n"),
		severity,
	);
}
