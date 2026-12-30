/**
 * Shared profile-target resolution and live-vs-disk dispatch for the
 * `/web cookies` flows — the single gate before any live plugin call.
 *
 * Shared cookie contract (flow modules document only their own invariants):
 * - Target: every subcommand acts on the resolved profile (explicit >
 *   conversation default > record baseline > settings default
 *   `browser.defaultProfile`). `import` refuses an unresolvable
 *   session id; `list`/`clear`/`remove`/`forget` degrade to none handling.
 *   None mode acts on a live none-mode session's ephemeral jar and refuses
 *   without one; `import`/`export` always refuse.
 * - Live vs disk: the live jar is used only when this conversation's own
 *   session record holds a running, non-crashed context on that profile whose
 *   plugin is registered and passes the synchronous `hasLiveContext(contextKey)`
 *   probe — a field read with no browser contact, so a cookie command cannot
 *   respawn a dead bridge or launch a browser. Otherwise the saved state on
 *   disk is read/written
 *   (labelled as saved; missing file lists empty; corrupt state is refused or
 *   repaired per flow). Live calls go straight to the owning plugin, never
 *   through navigation (which could create or navigate a session).
 * - Live failures re-run the probe: verified-dead → disk path; verified-alive
 *   → refusal with nothing modified (mid-batch destructive failures abort and
 *   skip the disk write).
 * - Destructive writes sweep every relevant running session's jar first
 *   (`forEachLiveSession` / `stillOnProfile`, over running sessions including
 *   first-navigation-pending ones; unregistered plugins are reported neutrally
 *   as unreachable — their uncallable jar can neither revive nor clobber),
 *   then write last. `clearProfileState(profileName, { mode })` in
 *   `core/live-jars.ts` owns the sweep-then-write ordering (`cookies` keeps
 *   origins/localStorage, `all` unlinks state) and write result — handlers
 *   render, failures are never claimed as success; `removed`/`partial`/`failed`
 *   outcomes escalate per the flow. `clear` replaces rather than merges and
 *   repairs corrupt state; `remove`/`forget`/`import` refuse outright over
 *   corrupt state. A sweep warns that swept sessions still hold localStorage
 *   (shortcut: `BrowserPlugin` cannot clear localStorage yet).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BrowserPlugin, Cookie } from "./core/plugin-api.js";
import {
	classifyLiveFailure,
	resolveLiveJar,
	type LiveFailureClass,
} from "./core/live-jars.js";
import {
	gatherProfileTiers,
	resolveProfileTarget,
	type ProfileTarget,
	type UnresolvableSessionPolicy,
} from "./core/profile-resolution.js";
import { errMessage } from "./core/shared/errors.js";
import { sessionManager } from "./core/shared/session-manager.js";
import { taskId } from "./core/shared/task-id.js";

/** A resolved cookie target that can act (everything except a refusal). */
export type ResolvedCookieTarget = Exclude<ProfileTarget, { kind: "refusal" }>;

/** Resolve the single target profile for a `/web cookies` subcommand. The
 * `policy` decides an unresolvable session id (`import` refuses; `list`/
 * `clear` degrade to none handling); callers render through `getProfileLabel`. */
export function resolveCookieTarget(
	ctx: ExtensionContext,
	policy: UnresolvableSessionPolicy,
): ProfileTarget {
	const baseline = sessionManager.getProfileBaseline(taskId(ctx));
	return resolveProfileTarget(
		{ ...gatherProfileTiers(ctx), recordBaseline: baseline },
		policy,
	);
}

/** Outcome of the own-session live-jar dispatch. `live` carries the plugin
 * to call directly; `crashedMatch` marks a crashed record whose profile
 * matched the target — the caller may name it in a saved-state label (the
 * dispatch's only consumer of the signal). */
type LiveDispatch =
	| { live: true; plugin: BrowserPlugin; contextKey: string }
	| { live: false; crashedMatch: boolean };

/** Own-session live-jar gate (`resolveLiveJar`); `target === undefined` is the
 * none target (never the mode word). A false result never touches the browser. */
export function liveDispatch(
	tid: string,
	target: string | undefined,
): LiveDispatch {
	const record = sessionManager.getActiveSession(tid);
	const gate = resolveLiveJar(record, target);
	if ("plugin" in gate && record) {
		return { live: true, plugin: gate.plugin, contextKey: record.contextKey };
	}
	if ("skip" in gate && gate.skip === "crashed")
		return { live: false, crashedMatch: true };
	return { live: false, crashedMatch: false };
}

/** Failure arm shared by the live-jar operations: the call's failure
 * classified by re-running the liveness probe — `verified-alive` (transient;
 * each caller applies its own policy) or `verified-dead` (proceed to the
 * disk path). One shape so the classification cannot drift between them. */
type LiveJarFailure = { ok: false; outcome: LiveFailureClass; error: string };

/** A live-jar read: the cookies on success, otherwise the classified failure. */
type LiveJarRead = { ok: true; cookies: Cookie[] } | LiveJarFailure;

export async function readLiveJar(
	plugin: BrowserPlugin,
	tid: string,
): Promise<LiveJarRead> {
	try {
		const result = await plugin.getCookies(tid);
		if (result.success) return { ok: true, cookies: result.cookies };
		return {
			ok: false,
			outcome: classifyLiveFailure(plugin, tid),
			error: result.error ?? "unknown error",
		};
	} catch (err) {
		return {
			ok: false,
			outcome: classifyLiveFailure(plugin, tid),
			error: errMessage(err),
		};
	}
}

/** A live-jar clear: success, otherwise the classified failure. */
type LiveJarClear = { ok: true } | LiveJarFailure;

export async function clearLiveJar(
	plugin: BrowserPlugin,
	tid: string,
): Promise<LiveJarClear> {
	try {
		const result = await plugin.clearCookies(tid);
		if (result.success) return { ok: true };
		return {
			ok: false,
			outcome: classifyLiveFailure(plugin, tid),
			error: result.error ?? "unknown error",
		};
	} catch (err) {
		return {
			ok: false,
			outcome: classifyLiveFailure(plugin, tid),
			error: errMessage(err),
		};
	}
}
