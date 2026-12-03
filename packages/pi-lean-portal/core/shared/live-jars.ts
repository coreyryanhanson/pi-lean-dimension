/**
 * Live-jar traversal and the shared destructive-write lifecycle — used by
 * the cookie/profile commands.
 *
 * A live session's jar holds the profile's full state (cookies and
 * localStorage), and its next save union-merges that jar over the saved
 * state on disk. Any destructive disk write to a profile must therefore
 * reach every live session's jar on that profile first — other
 * conversations' included — so no later save can revive what was cleared.
 *
 * Calls go straight to the owning plugin — never through the router, whose
 * session resolution would auto-create and navigate — so a traversal cannot
 * launch a browser by construction.
 */

import type { BrowserPlugin } from "../plugin-api.js";
import { pluginRegistry } from "../plugin-registry.js";
import type { BrowserSession } from "./session-manager.js";
import { sessionManager } from "./session-manager.js";
import {
	deleteStorageState,
	removeSavedCookies,
	saveStorageState,
} from "./storage-state.js";

export interface SweepResult {
	cleared: number;
	failed: number;
	/** Sessions whose plugin is no longer registered — uncallable. Counted
	 * separately from failures: a plugin this process cannot resolve can
	 * never be asked to save, so its jar can neither revive a clear nor
	 * clobber an import. Render neutrally via `unreachableJarNotice`. */
	unreachable: number;
}

/** A running session resolved to hold a jar on the traversed profile. */
export interface LiveJarTarget {
	taskId: string;
	plugin: BrowserPlugin;
}

export interface TraversalSkips {
	/** Sessions whose plugin is no longer registered — uncallable. */
	unreachable: number;
	/** Sessions that flipped to another profile before their call. */
	flipped: number;
}

/**
 * True while the session still belongs to `profileName`. Callers re-run
 * this between their own awaits: a concurrent navigate can flip the
 * session's profile while a call is suspended, and acting on the new
 * owner's context would touch the wrong profile's jar.
 */
export function stillOnProfile(
	taskId: string,
	profileName: string | undefined,
): boolean {
	return sessionManager.getSession(taskId)?.profileName === profileName;
}

/** Why the gate denied live-jar access. `crashed` is unreachable inside
 * the sweep traversal (it iterates `getRunningSessions()`, which filters
 * crashed records) but is how cookie dispatch demotes a crashed own
 * session to the disk path. */
export type LiveJarSkip = "crashed" | "unreachable" | "dead" | "flipped";

/** Outcome of the shared live-jar gate for one session record: the plugin
 * to call directly, a denial worth counting/reporting, or a record that was
 * never on the target profile (uncounted — it is simply not a subject). */
export type LiveJarGate =
	| { plugin: BrowserPlugin }
	| { offProfile: true }
	| { skip: LiveJarSkip };

/**
 * The one liveness-and-ownership gate for acting on a session's cookie jar
 * on `targetProfile` (undefined = the none target): the record's profile
 * must match, the record must not be crashed, its plugin must still be
 * registered, and the synchronous probe must confirm a live context. Both
 * the cookie commands' own-session dispatch and the sweep traversal call
 * this, so the destructive-write safety predicate cannot drift between
 * them. A denial never touches the browser: callers proceed to the
 * profile's saved state on disk (or skip the visit), so no cookie command
 * can launch a browser by construction.
 */
export function resolveLiveJar(
	record: BrowserSession | undefined,
	targetProfile: string | undefined,
): LiveJarGate {
	if (!record || record.profileName !== targetProfile) {
		return { offProfile: true };
	}
	if (record.crashed) return { skip: "crashed" };
	const plugin = pluginRegistry.get(record.pluginName);
	// A record whose plugin is unregistered can be neither probed nor
	// called. The probe is a plain field read in both real families —
	// false here is verified-dead before any live call is attempted.
	if (!plugin) return { skip: "unreachable" };
	if (!plugin.hasLiveContext(record.taskId)) return { skip: "dead" };
	if (!stillOnProfile(record.taskId, targetProfile)) return { skip: "flipped" };
	return { plugin };
}

/**
 * Visit every running session holding a jar on `profileName` — other
 * conversations' included, this conversation's own excluded when its taskId
 * is passed as `excludeTaskId`. Traverses running sessions rather than the
 * status-bar display filter, so a record whose first navigation has not
 * resolved yet is still reached. Skips silently: a probe-dead bridge holds
 * no jar (calling through it would respawn the bridge only to fail), and a
 * session that flipped profiles before its call must not have its new
 * owner's jar touched. `fn` owns its own per-visit error handling; the
 * returned counts cover only the gates the traversal applies itself.
 */
export async function forEachLiveSession(
	profileName: string,
	excludeTaskId: string | undefined,
	fn: (target: LiveJarTarget) => Promise<void>,
): Promise<TraversalSkips> {
	const skips: TraversalSkips = { unreachable: 0, flipped: 0 };
	for (const s of sessionManager.getRunningSessions()) {
		if (s.taskId === excludeTaskId) continue;
		const gate = resolveLiveJar(s, profileName);
		if ("plugin" in gate) {
			await fn({ taskId: s.taskId, plugin: gate.plugin });
		} else if ("skip" in gate) {
			// `crashed` cannot occur here — getRunningSessions() filters
			// crashed records. `dead` and off-profile skip silently: a
			// probe-dead bridge holds no jar, and a record that is not on
			// this profile is simply not a subject of the traversal.
			if (gate.skip === "unreachable") skips.unreachable++;
			else if (gate.skip === "flipped") skips.flipped++;
		}
	}
	return skips;
}

/**
 * Clear every running session's cookie jar on `profileName` — other
 * conversations' included, and this conversation's own unless its taskId is
 * passed as `excludeTaskId` (the cookies handler clears its own jar through
 * the live-dispatch path instead). Best-effort: failures are counted, not
 * thrown. Writes nothing to disk — the caller owns the destructive write
 * and must order it after this sweep.
 */
export async function sweepLiveJarsOnProfile(
	profileName: string,
	excludeTaskId?: string,
): Promise<SweepResult> {
	let cleared = 0;
	let failed = 0;
	const { unreachable } = await forEachLiveSession(
		profileName,
		excludeTaskId,
		async ({ taskId, plugin }) => {
			try {
				const result = await plugin.clearCookies(taskId);
				if (result.success) cleared++;
				else failed++;
			} catch {
				failed++;
			}
		},
	);
	return { cleared, failed, unreachable };
}

/** Shared rendering of `unreachable` sessions for the destructive-write
 * and import notices. A plugin this process can neither resolve nor call
 * (`get()` hides unregistered and disabled alike) can never be asked to
 * save — its jar is frozen, so it can neither revive a clear nor clobber
 * an import. Neutral by construction: returns "" for zero so callers can
 * append unconditionally, and the sentence never warrants ⚠ severity. */
export function unreachableJarNotice(count: number): string {
	return count > 0
		? `${count} live session(s) could not be reached (their plugin is unregistered or disabled) — such a jar cannot save again, so it affects nothing.`
		: "";
}

/** Result of the destructive disk write in `clearProfileState`. */
export type ProfileStateClearResult =
	| { status: "ok"; removedCookies: number; repairedCorrupt: boolean }
	| { status: "missing" }
	| { status: "error"; error: string };

export interface ClearProfileStateResult {
	sweep: SweepResult;
	write: ProfileStateClearResult;
}

/**
 * The one destructive-write lifecycle shared by `/web cookies clear
 * --confirm` and `/web profile clear`/`clear-all`: sweep the profile's
 * live-session jars (every session on the profile, minus `excludeTaskId`
 * when the caller clears its own jar through live dispatch), then write
 * the saved state on disk. The sweep is ordered before the write here so
 * the callers cannot diverge on the ordering that keeps a stale jar's
 * next save from reviving cleared state.
 *
 * The `mode` split is a documented decision, not an accident of two
 * implementations: "cookies" empties only the cookie array and keeps
 * origins (localStorage) on disk — cookie-consent and login workflows
 * depend on it — while "all" unlinks the saved state file entirely.
 * Neither mode touches a live session's localStorage (the plugin interface
 * has no storage-clearing method), so a live session's next save restores
 * it; callers frame that hazard in their output.
 *
 * A corrupt saved state in "cookies" mode is replaced with a valid empty
 * cookie set (the clear is the repair; `repairedCorrupt` reports it).
 * "all" mode unlinks regardless of content, so corruption is irrelevant
 * there. A missing file is a no-op that writes nothing — a no-op clear
 * cannot re-materialize a deleted profile directory.
 */
export async function clearProfileState(
	profileName: string,
	opts: {
		mode: "cookies" | "all";
		excludeTaskId?: string;
		maxSizeBytes?: number;
	},
): Promise<ClearProfileStateResult> {
	const sweep = await sweepLiveJarsOnProfile(profileName, opts.excludeTaskId);
	if (opts.mode === "all") {
		const del = deleteStorageState(profileName);
		let write: ProfileStateClearResult;
		if (del.status === "ok") {
			write = { status: "ok", removedCookies: 0, repairedCorrupt: false };
		} else if (del.status === "missing") {
			write = { status: "missing" };
		} else {
			write = { status: "error", error: del.error };
		}
		return { sweep, write };
	}
	const removed = removeSavedCookies(profileName, opts.maxSizeBytes);
	if (removed.status === "error") {
		return { sweep, write: { status: "error", error: removed.error } };
	}
	if (removed.status === "missing") {
		return { sweep, write: { status: "missing" } };
	}
	if (removed.status === "corrupt") {
		// The repair write: an ordinary merge save whose corrupt-reads-as-
		// nothing hardening lands a valid empty cookie set for either
		// corruption class, preserving whatever origins remain readable.
		const repaired = saveStorageState(
			profileName,
			{ cookies: [], origins: [] },
			opts.maxSizeBytes,
		);
		const write: ProfileStateClearResult = repaired
			? { status: "ok", removedCookies: 0, repairedCorrupt: true }
			: {
					status: "error",
					error: "the corrupt saved state could not be replaced",
				};
		return { sweep, write };
	}
	return {
		sweep,
		write: {
			status: "ok",
			removedCookies: removed.removed,
			repairedCorrupt: false,
		},
	};
}
