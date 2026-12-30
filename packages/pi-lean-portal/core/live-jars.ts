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
 * Calls go straight to the owning plugin — never through the router's
 * navigation lifecycle — so a traversal cannot launch a browser by
 * construction.
 */

import type { BrowserPlugin } from "./plugin-api.js";
import { pluginRegistry } from "./plugin-registry.js";
import type { BrowserSession } from "./shared/session-manager.js";
import { sessionManager } from "./shared/session-manager.js";
import {
	deleteStorageState,
	removeSavedCookies,
	saveStorageState,
} from "./shared/storage-state.js";
import { cookieKey, type CookieFilter } from "./shared/cookie.js";

/** One visited session's outcome in a filtered sweep. Per-triple fan-out
 * makes "some but not all triples removed" the normal failure shape, so
 * `partial` is distinct from `failed`; `total` is the matched-cookie count
 * found in the jar (0 when enumeration itself failed — the matches, if
 * any, survive). */
export interface SweepSessionOutcome {
	taskId: string;
	status: "removed" | "partial" | "failed";
	total: number;
	removed: number;
}

export interface SweepResult {
	cleared: number;
	failed: number;
	/** Sessions whose plugin is no longer registered — uncallable. Counted
	 * separately from failures: a plugin this process cannot resolve can
	 * never be asked to save, so its jar can neither revive a clear nor
	 * clobber an import. Render neutrally via `unreachableJarNotice`. */
	unreachable: number;
	/** Per-session outcomes of a filtered sweep; absent on the unfiltered
	 * sweep `clear` and `/web profile clear` use. */
	sessions?: SweepSessionOutcome[];
}

/** A running session resolved to hold a jar on the traversed profile. */
export interface LiveJarTarget {
	/** Conversation base task id (reporting/outcome identity). */
	taskId: string;
	/** Plugin-facing context key (live jar calls). */
	contextKey: string;
	plugin: BrowserPlugin;
}

export interface TraversalSkips {
	/** Sessions whose plugin is no longer registered — uncallable. */
	unreachable: number;
}

/**
 * True while the session still belongs to `profileName`. Callers re-run
 * this between their own awaits: a concurrent navigate can flip the
 * session's profile while a call is suspended, and acting on the new
 * owner's context would touch the wrong profile's jar.
 */
export function stillOnProfile(
	contextKey: string,
	profileName: string | undefined,
): boolean {
	return (
		sessionManager.getSessionByContextKey(contextKey)?.profileName ===
		profileName
	);
}

/** Why the gate denied live-jar access. `crashed` is unreachable inside
 * the sweep traversal (it iterates `getRunningSessions()`, which filters
 * crashed records) but is how cookie dispatch demotes a crashed own
 * session to the disk path. */
export type LiveJarSkip = "crashed" | "unreachable" | "dead";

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
	if (!plugin.hasLiveContext(record.contextKey)) return { skip: "dead" };
	return { plugin };
}

/** Classification of a failed live-jar call, by re-running the liveness
 * probe — the ground-truth signal error strings cannot supply (Node
 * mid-call deaths surface as arbitrary Playwright messages and the Python
 * adapter collapses transport failures into free-form text, so no message
 * pattern separates "dead" from "transient" in either family). The inverse
 * of the `resolveLiveJar` gate: the same probe both decides whether a call
 * may be attempted and classifies why a failed one could not be retried. */
export type LiveFailureClass = "verified-dead" | "verified-alive";

export function classifyLiveFailure(
	plugin: BrowserPlugin,
	taskId: string,
): LiveFailureClass {
	return plugin.hasLiveContext(taskId) ? "verified-alive" : "verified-dead";
}

/**
 * Visit every running session holding a jar on `profileName` — other
 * conversations' included, this conversation's own excluded when its context
 * key is passed as `excludeContextKey`. Traverses running sessions rather
 * than the status-bar display filter, so a record whose first navigation has
 * not resolved yet is still reached. Skips silently: a probe-dead bridge holds
 * no jar (calling through it would respawn the bridge only to fail). `fn`
 * owns its own per-visit error handling; the returned counts cover only
 * the gates the traversal applies itself.
 */
export async function forEachLiveSession(
	profileName: string,
	excludeContextKey: string | undefined,
	fn: (target: LiveJarTarget) => Promise<void>,
): Promise<TraversalSkips> {
	const skips: TraversalSkips = { unreachable: 0 };
	for (const s of sessionManager.getRunningSessions()) {
		if (excludeContextKey !== undefined && s.contextKey === excludeContextKey) {
			continue;
		}
		const gate = resolveLiveJar(s, profileName);
		if ("plugin" in gate) {
			await fn({
				taskId: s.taskId,
				contextKey: s.contextKey,
				plugin: gate.plugin,
			});
		} else if ("skip" in gate) {
			// `crashed` cannot occur here — getRunningSessions() filters
			// crashed records. `dead` and off-profile skip silently: a
			// probe-dead bridge holds no jar, and a record that is not on
			// this profile is simply not a subject of the traversal.
			if (gate.skip === "unreachable") skips.unreachable++;
		}
	}
	return skips;
}

/**
 * Clear every running session's cookie jar on `profileName` — other
 * conversations' included, and this conversation's own unless its context
 * key is passed as `excludeContextKey` (the cookies handler clears its own
 * jar through the live-dispatch path instead). Best-effort: failures are
 * counted, not thrown. Writes nothing to disk — the caller owns the
 * destructive write and must order it after this sweep.
 *
 * With a `filter`, the sweep is curated: each visited jar is enumerated via
 * `getCookies` and the matched cookies are removed with one exact-triple
 * `clearCookies({ name, domain, path })` call per match (deduped by
 * `cookieKey()`). A jar cookie without `domain` or `path` cannot form an
 * exact triple and is skipped as not removed — never degraded into a
 * name-only clear. Each visited session yields a per-session outcome; a
 * session that flips profiles before anything was removed is skipped
 * silently, as on the unfiltered path.
 */
export async function sweepLiveJarsOnProfile(
	profileName: string,
	excludeContextKey?: string,
	filter?: CookieFilter,
): Promise<SweepResult> {
	let cleared = 0;
	let failed = 0;
	const sessions: SweepSessionOutcome[] = [];
	const { unreachable } = await forEachLiveSession(
		profileName,
		excludeContextKey,
		async ({ taskId, contextKey, plugin }) => {
			if (!filter) {
				try {
					const result = await plugin.clearCookies(contextKey);
					if (result.success) cleared++;
					else failed++;
				} catch {
					failed++;
				}
				return;
			}
			const outcome = await sweepFilteredJar(
				contextKey,
				plugin,
				profileName,
				filter,
				taskId,
			);
			// A session that flipped before any removal is not a subject.
			if (!outcome) return;
			sessions.push(outcome);
			if (outcome.status === "removed") cleared++;
			else failed++;
		},
	);
	return filter
		? { cleared, failed, unreachable, sessions }
		: { cleared, failed, unreachable };
}

/** Remove the filter-matched cookies from one live jar, one exact-triple
 * `clearCookies` call per match. Shared by the filtered sweep and the cookie
 * commands' own-session fan-out (the same removal mechanism on both paths,
 * so per-triple semantics cannot drift). Returns the session's outcome, or
 * null when the session flipped to another profile before anything was
 * removed (it left the target — the unfiltered sweep's silent skip). */
export async function sweepFilteredJar(
	contextKey: string,
	plugin: BrowserPlugin,
	profileName: string | undefined,
	filter: CookieFilter,
	outcomeTaskId: string = contextKey,
): Promise<SweepSessionOutcome | null> {
	const taskId = outcomeTaskId;
	let triples: Array<{ name: string; domain: string; path: string }>;
	try {
		const jar = await plugin.getCookies(contextKey);
		if (!jar.success) {
			// A failed read reports success:false instead of throwing —
			// treat it exactly like the thrown enumeration failure below.
			return { taskId, status: "failed", total: 0, removed: 0 };
		}
		// Dedupe by cookieKey: two jar cookies sharing the triple (e.g. a
		// CHIPS partition-key pair) are indistinguishable to the plugin
		// filter and are removed together by one call.
		const byKey = new Map<
			string,
			{ name: string; domain: string; path: string }
		>();
		for (const c of jar.cookies ?? []) {
			if (c.domain === undefined || c.path === undefined) continue;
			if (!filter(c)) continue;
			const triple = { name: c.name, domain: c.domain, path: c.path };
			byKey.set(cookieKey(triple), triple);
		}
		triples = [...byKey.values()];
	} catch {
		// Enumeration failed — the jar could not be read, so its matches
		// (if any) survive and its next save may revive a removal.
		return { taskId, status: "failed", total: 0, removed: 0 };
	}
	let removed = 0;
	let failed = false;
	for (const triple of triples) {
		// Re-check between calls: a concurrent navigate can flip the
		// session's profile while a call is suspended — never touch the
		// new owner's jar.
		if (!stillOnProfile(contextKey, profileName)) {
			return removed > 0
				? { taskId, status: "partial", total: triples.length, removed }
				: null;
		}
		try {
			const result = await plugin.clearCookies(contextKey, triple);
			failed = !result.success;
		} catch {
			failed = true;
		}
		// A mid-batch failure aborts the remaining triples — earlier ones
		// are already gone.
		if (failed) break;
		removed++;
	}
	if (failed) {
		return {
			taskId,
			status: removed > 0 ? "partial" : "failed",
			total: triples.length,
			removed,
		};
	}
	return { taskId, status: "removed", total: triples.length, removed };
}

/** Result of the destructive disk write in `clearProfileState`. `corrupt`
 * is produced only in refuse mode: the saved state is corrupt and the
 * caller chose to refuse rather than repair (`clear` remains the only
 * repairer). */
export type ProfileStateClearResult =
	| { status: "ok"; removedCookies: number; repairedCorrupt: boolean }
	| { status: "missing" }
	| { status: "corrupt" }
	| { status: "error"; error: string };

/** The repair-policy write result: the repair replaces a corrupt read, so
 * `corrupt` cannot occur and is absent from the type. */
type RepairedProfileStateClearResult = Exclude<
	ProfileStateClearResult,
	{ status: "corrupt" }
>;

/** The repair-policy lifecycle result: the write cannot be `corrupt`. */
export interface RepairedClearProfileStateResult {
	sweep: SweepResult;
	write: RepairedProfileStateClearResult;
}

export interface ClearProfileStateOpts {
	mode: "cookies" | "all";
	excludeContextKey?: string;
	maxSizeBytes?: number;
	/** Remove only the cookies the predicate matches (curated removal);
	 * absent = remove the whole set (the `clear` path). */
	filter?: CookieFilter;
}

export interface ClearProfileStateResult {
	sweep: SweepResult;
	write: ProfileStateClearResult;
}

/**
 * The one destructive-write lifecycle shared by `/web cookies clear
 * --confirm` and `/web profile clear`/`clear-all`: sweep the profile's
 * live-session jars (every session on the profile, minus `excludeContextKey`
 * when the caller clears its own jar through live dispatch), then write
 * the saved state on disk. The sweep is ordered before the write here so
 * the callers cannot diverge on the ordering that keeps a stale jar's
 * next save from reviving cleared state.
 *
 * The `mode` split is deliberate: "cookies" empties only the cookie array
 * and keeps origins (localStorage) on disk — cookie-consent and login
 * workflows depend on it — while "all" unlinks the saved state file
 * entirely.
 * Neither mode touches a live session's localStorage (the plugin interface
 * has no storage-clearing method), so a live session's next save restores
 * it; callers frame that hazard in their output.
 *
 * A corrupt saved state in "cookies" mode is governed by `onCorrupt`:
 * "repair" (the default) replaces it with a valid empty cookie set (the
 * clear is the repair; `repairedCorrupt` reports it) — the policy `clear`
 * and `/web profile clear` use. "refuse" — the curated-removal policy —
 * reports `corrupt` without modifying anything when the saved-store read
 * surfaces corruption; callers refuse before jars are touched (their own
 * preflight read) and render the post-sweep `corrupt` write status when a
 * race makes the state corrupt after that preflight.
 * "all" mode unlinks regardless of content, so corruption is irrelevant
 * there (and `filter` is ignored — the file goes away either way). A
 * missing file is a no-op that writes nothing — a no-op clear
 * cannot re-materialize a deleted profile directory.
 *
 * The `onCorrupt` overloads make that policy type-enforced: a
 * repair-policy caller's write result omits `corrupt`, a refuse-mode
 * caller's includes it — the "clear is the only repairer" rule cannot
 * be quietly mishandled.
 */
export async function clearProfileState(
	profileName: string,
	opts: ClearProfileStateOpts & { onCorrupt?: "repair" },
): Promise<RepairedClearProfileStateResult>;
export async function clearProfileState(
	profileName: string,
	opts: ClearProfileStateOpts & { onCorrupt: "refuse" },
): Promise<ClearProfileStateResult>;
export async function clearProfileState(
	profileName: string,
	opts: ClearProfileStateOpts & { onCorrupt?: "repair" | "refuse" },
): Promise<ClearProfileStateResult> {
	const onCorrupt = opts.onCorrupt ?? "repair";
	// A filter is a curated-removal concept — "all" mode unlinks the file
	// regardless, so it never filters.
	const filter = opts.mode === "cookies" ? opts.filter : undefined;
	const sweep = await sweepLiveJarsOnProfile(
		profileName,
		opts.excludeContextKey,
		filter,
	);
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
	const removed = removeSavedCookies(profileName, opts.maxSizeBytes, filter);
	if (removed.status === "error") {
		return { sweep, write: { status: "error", error: removed.error } };
	}
	if (removed.status === "missing") {
		return { sweep, write: { status: "missing" } };
	}
	if (removed.status === "corrupt") {
		if (onCorrupt === "refuse") {
			// A corrupt read surfacing here (after the sweep) is reported,
			// never repaired — `clear` remains the only repairer.
			return { sweep, write: { status: "corrupt" } };
		}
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
