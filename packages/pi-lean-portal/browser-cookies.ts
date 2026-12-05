/**
 * Browser Cookies management.
 *
 * Provides the `/web cookies` subcommand handler: inspecting, clearing,
 * curating, and importing session cookies against a single resolved target
 * profile (the conversation default, else the settings default) — the live
 * jar when this conversation's own session runs on the target, the profile's
 * saved state on disk otherwise. `remove`/`forget` curate the target's
 * cookies by name / dot-blind domain; import reads a Netscape cookies.txt
 * export (from a file path, or pasted into a TUI editor dialog when the
 * argument is omitted); export writes the target's cookies back out as a
 * Netscape cookies.txt file (or renders the text without a file
 * argument). Live calls go straight to the owning plugin — never
 * through the router, whose session resolution would auto-create and
 * navigate — so a cookie command cannot launch a browser by construction.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";
import type { BrowserPlugin, Cookie } from "./core/plugin-api.js";
import {
	cappedList,
	curateGate,
	domainFilter,
	liveFailureNotice,
	nameFilter,
	splitConfirm,
	sweepOutcomeLines,
} from "./cookie-curate.js";
import { pickCuratedCookies } from "./cookie-picker.js";
import { normalizeDomain, type CookieFilter } from "./core/shared/cookie.js";
import {
	CLEAR_REVIVAL_HAZARD,
	CURATED_REVIVAL_HAZARD,
	degradeNotice,
	formatLiveList,
	noneModeRefusal,
	NONE_MODE_PERSISTENCE,
	renderSavedCookies,
	savedCorruptNotice,
	unreachableJarNotice,
} from "./cookie-render.js";
import { errMessage } from "./core/shared/errors.js";
import {
	readFileSource,
	readPasteSource,
	resolveInputPath,
} from "./core/shared/cookie-source.js";
import { loadFullConfig } from "./core/plugin-config.js";
import { taskId } from "./core/shared/task-id.js";
import { sessionManager } from "./core/shared/session-manager.js";
import {
	liftSecurityAttributes,
	parseCookiesTxt,
	serializeCookiesTxt,
} from "./core/shared/cookie-import.js";
import {
	gatherProfileTiers,
	resolveProfileTarget,
	type ProfileTarget,
	type UnresolvableSessionPolicy,
} from "./core/profile-resolution.js";
import {
	classifyLiveFailure,
	clearProfileState,
	forEachLiveSession,
	resolveLiveJar,
	sweepFilteredJar,
	stillOnProfile,
	type LiveFailureClass,
} from "./core/live-jars.js";
import {
	getProfileLabel,
	probeStorageState,
	readProfileState,
	saveStorageState,
} from "./core/shared/storage-state.js";

// ─── Handler ─────────────────────────────────────────────────────

/**
 * Handle the `/web cookies` subcommand.
 *
 * @param sub  The case-preserved sub-command text after "cookies"
 *             (e.g. "", "list", "clear --confirm", "import /path/to/file")
 * @param ctx  The extension context (for UI notifications)
 */
export async function handleCookiesSubcommand(
	sub: string,
	ctx: ExtensionContext,
): Promise<void> {
	// Keywords are case-insensitive; the payload (import file path) keeps its case.
	const kw = sub.toLowerCase();
	if (kw === "" || kw === "list") {
		await listCookies(ctx);
	} else if (/^clear(\s+--confirm)?$/.test(kw)) {
		// Whitespace-normalized to match remove/forget's `\s+--confirm` —
		// but only here: import/export payloads are file paths, whose inner
		// whitespace must stay verbatim.
		if (kw === "clear") {
			// The pre-confirm warning names the resolved target — the same
			// profile the confirmed clear will act on.
			const target = resolveCookieTarget(ctx, "fallback-none");
			if (target.kind === "refusal") {
				// The confirmed clear would refuse the same way — say so now.
				ctx.ui.notify(target.error, "warning");
				return;
			}
			const subject =
				target.kind === "none"
					? "the current session"
					: `profile '${getProfileLabel(target.profileName)}' — live session jars on it and its saved state on disk`;
			ctx.ui.notify(
				`⚠ This will clear ALL cookies for ${subject}.\n` +
					"  Run /web cookies clear --confirm to proceed.",
				"warning",
			);
			return;
		}
		await clearSavedCookies(ctx);
	} else if (kw === "remove" || kw.startsWith("remove ")) {
		await curateCookies("remove", sub.slice("remove".length).trim(), ctx);
	} else if (kw === "forget" || kw.startsWith("forget ")) {
		await curateCookies("forget", sub.slice("forget".length).trim(), ctx);
	} else if (kw === "export" || kw.startsWith("export ")) {
		// The whole remainder after the verb is the file path (optional) —
		// the same no-quoting-needed rule as import.
		const arg = sub === "export" ? "" : sub.slice("export ".length).trim();
		await exportCookies(arg, ctx);
	} else if (kw === "import" || kw.startsWith("import ")) {
		// The whole remainder after the verb is the file path — profile names
		// can never contain spaces but file paths can, so no quoting is needed.
		const arg = sub === "import" ? "" : sub.slice("import ".length).trim();
		await importCookies(arg, ctx);
	} else {
		// shortcut: Netscape cookies.txt format only — no JSON import; upgrade
		// when a non-Netscape exporter ships.
		ctx.ui.notify(
			`Unknown cookies sub-command: "${sub}". ` +
				`Usage: /web cookies [list|clear [--confirm]|import [file]|export [file]|remove <name> [--confirm]|forget <domain> [--confirm]]`,
			"warning",
		);
	}
}

// ─── Target resolution ──────────────────────────────────────

/** Resolve the single target profile for a `/web cookies` subcommand via the shared
 * `resolveProfileTarget` over the ambient tiers (conversation default >
 * settings default (`browser.defaultProfile`) — the same resolution a
 * default-driven navigate uses, minus the explicit parameter). No live-session
 * tier: session state never overrides the target. The policy names what
 * happens when a session-mode target cannot resolve its pi session id
 * (`import` refuses; `list`/`clear` degrade to the none handling). Callers
 * render the target through `getProfileLabel` — the same label the profile
 * commands use. */
function resolveCookieTarget(
	ctx: ExtensionContext,
	policy: UnresolvableSessionPolicy,
): ProfileTarget {
	return resolveProfileTarget(gatherProfileTiers(ctx), policy);
}

// ─── Live-vs-disk dispatch ───────────────────────────────────────

/** Outcome of the own-session live-jar dispatch. `live` carries the plugin
 * to call directly; `crashedMatch` marks a crashed record whose profile
 * matched the target — the caller may name it in a saved-state label (the
 * dispatch's only consumer of the signal). */
type LiveDispatch =
	| { live: true; plugin: BrowserPlugin }
	| { live: false; crashedMatch: boolean };

/**
 * Live-vs-disk dispatch for a cookie subcommand: the shared `resolveLiveJar`
 * gate (core/live-jars.ts) decides whether this conversation's own
 * session may be acted on live. `target === undefined` is the none target,
 * matched by a deleted profileName — never the mode word.
 *
 * A false result never touches the browser: the caller proceeds to the
 * profile's saved state on disk, so no cookie command can launch a browser
 * by construction.
 */
function liveDispatch(tid: string, target: string | undefined): LiveDispatch {
	const gate = resolveLiveJar(sessionManager.getSession(tid), target);
	if ("plugin" in gate) return { live: true, plugin: gate.plugin };
	if ("skip" in gate && gate.skip === "crashed")
		return { live: false, crashedMatch: true };
	return { live: false, crashedMatch: false };
}

/** One attempt to read a session's live jar: the jar on success, otherwise
 * the failure classified by re-running the liveness probe — `verified-alive`
 * (transient; each caller applies its own policy) or `verified-dead`
 * (proceed to the disk path). Shared by every live-jar read in this file so
 * the classification cannot drift between them. */
type LiveJarRead =
	| { ok: true; cookies: Cookie[] }
	| { ok: false; outcome: LiveFailureClass; error: string };

async function readLiveJar(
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

/** One read of the target's cookie set, shared by `list` and `export`:
 * the live jar when this conversation's own session runs on the target,
 * the profile's saved state on disk otherwise. The saved variants carry
 * the store's rows from the single disk read, so the two commands render
 * one classification. The none-mode live jar is served (with nothing
 * persisted); without one, none mode refuses. */
type CookieView =
	| {
			kind: "live";
			cookies: Cookie[];
			label: string | undefined;
			prefix: string;
			degraded: boolean;
	  }
	| {
			kind: "saved";
			profileName: string;
			cookies: Cookie[];
			label: string;
			crashedMatch: boolean;
	  }
	| { kind: "saved-corrupt"; label: string }
	| { kind: "none-refusal"; prefix: string }
	| { kind: "live-failure"; message: string }
	| { kind: "refusal"; error: string };

async function readCookieView(ctx: ExtensionContext): Promise<CookieView> {
	const tid = taskId(ctx);
	const target = resolveCookieTarget(ctx, "fallback-none");
	if (target.kind === "refusal")
		return { kind: "refusal", error: target.error };
	if (target.kind === "none") {
		// None target — degraded or deliberate. A live none-mode session's
		// ephemeral jar is served (with nothing persisted); a failed read
		// on a verified-alive context reports the failure instead of
		// pretending nothing exists; otherwise the command refuses.
		const prefix = target.degraded ? `${degradeNotice()}\n` : "";
		const dispatch = liveDispatch(tid, undefined);
		if (dispatch.live) {
			const read = await readLiveJar(dispatch.plugin, tid);
			if (read.ok)
				return {
					kind: "live",
					cookies: read.cookies,
					label: undefined,
					prefix,
					degraded: target.degraded,
				};
			if (read.outcome === "verified-alive")
				return {
					kind: "live-failure",
					message:
						prefix +
						liveFailureNotice("read", "the live session's cookies", read.error),
				};
		}
		return { kind: "none-refusal", prefix };
	}
	const label = getProfileLabel(target.profileName);
	const dispatch = liveDispatch(tid, target.profileName);
	if (dispatch.live) {
		const read = await readLiveJar(dispatch.plugin, tid);
		if (read.ok)
			return {
				kind: "live",
				cookies: read.cookies,
				label,
				prefix: "",
				degraded: false,
			};
		// A read cannot create the write hazard, so the failure
		// classification is not consulted — degrade to the saved state.
	}
	// One saved-state read supplies both the corruption signal and the rows.
	const storeRead = readProfileState(target.profileName);
	if (storeRead.status === "corrupt") return { kind: "saved-corrupt", label };
	return {
		kind: "saved",
		profileName: target.profileName,
		cookies: storeRead.status === "ok" ? storeRead.state.cookies : [],
		label,
		crashedMatch: dispatch.live ? false : dispatch.crashedMatch,
	};
}

/** The head outcomes shared by the read-path subcommands — target
 * refusal, none-mode refusal, live read failure. Notifies and returns
 * true when the view was one of them (consumed). */
function renderHeadOutcome(
	ctx: ExtensionContext,
	view: CookieView,
	verb: string,
): view is Extract<
	CookieView,
	{ kind: "refusal" | "none-refusal" | "live-failure" }
> {
	if (view.kind === "refusal") {
		ctx.ui.notify(view.error, "warning");
		return true;
	}
	if (view.kind === "none-refusal") {
		ctx.ui.notify(view.prefix + noneModeRefusal(verb), "warning");
		return true;
	}
	if (view.kind === "live-failure") {
		ctx.ui.notify(view.message, "warning");
		return true;
	}
	return false;
}

/** The `list` subcommand: render the target profile's cookies — the live
 * jar when this conversation's own session runs on the target, otherwise
 * the profile's saved state on disk under the saved-state label. The
 * target is the chosen profile (conversation default > settings default);
 * session state never overrides it, so a session on another profile is
 * never read. A failed live read degrades to the labeled saved state with
 * no refusal — a read cannot create the write hazard, and a labeled,
 * possibly-stale answer touches nothing. */
async function listCookies(ctx: ExtensionContext): Promise<void> {
	const view = await readCookieView(ctx);
	if (renderHeadOutcome(ctx, view, "list")) return;
	if (view.kind === "saved") {
		renderSavedCookies(
			ctx,
			view.profileName,
			view.cookies,
			view.label,
			view.crashedMatch,
		);
		return;
	}
	if (view.kind === "saved-corrupt") {
		ctx.ui.notify(savedCorruptNotice(view.label, "showing"), "warning");
		return;
	}
	ctx.ui.notify(
		view.prefix + formatLiveList(view.cookies, view.label),
		view.degraded ? "warning" : "info",
	);
}

/**
 * The `export [file]` subcommand: write the target's cookies as a Netscape
 * cookies.txt export — the same read path as `list` (the live jar when this
 * conversation's own session runs on the target, else the saved state on
 * disk; a failed live read degrades to the saved state). Without a file
 * argument the text renders in a notify block for copy-out. `sameSite` has
 * no field in the format and is dropped. Nothing is persisted to the
 * profile — export only reads.
 */
async function exportCookies(
	arg: string,
	ctx: ExtensionContext,
): Promise<void> {
	const view = await readCookieView(ctx);
	if (renderHeadOutcome(ctx, view, "export from")) return;
	if (view.kind === "saved-corrupt") {
		ctx.ui.notify(savedCorruptNotice(view.label, "exporting"), "warning");
		return;
	}
	let cookies: Cookie[];
	let subject: string;
	// The degrade notice rides the live view only — a saved target cannot
	// be degraded (a degraded `session` target resolves to none mode).
	let prefix = "";
	let severity: "info" | "warning" = "info";
	if (view.kind === "saved") {
		cookies = view.cookies;
		subject = `saved cookies for profile '${view.label}' (read from disk)`;
	} else {
		cookies = view.cookies;
		subject = view.label
			? `live cookies for profile '${view.label}'`
			: "the live session's cookies";
		prefix = view.prefix;
		severity = view.degraded ? "warning" : "info";
	}
	const { text, unrepresentable } = serializeCookiesTxt(cookies);
	if (unrepresentable > 0) severity = "warning";
	const omitted =
		unrepresentable > 0
			? `\n⚠ ${unrepresentable} cookie(s) could not be represented in cookies.txt and were omitted.`
			: "";
	if (arg === "") {
		// No file argument — render the cookies.txt text for copy-out.
		ctx.ui.notify(
			prefix +
				`Netscape cookies.txt export of ${subject}:${omitted}\n\n${text}`,
			severity,
		);
		return;
	}
	const filePath = resolveInputPath(arg, ctx.cwd);
	try {
		// Cookies are credentials — the export is never world-readable.
		// `wx` refuses atomically when the path exists — no overwrite race.
		writeFileSync(filePath, text, {
			encoding: "utf-8",
			mode: 0o600,
			flag: "wx",
		});
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			ctx.ui.notify(
				`Refusing to overwrite '${arg}' — choose a path that does not exist yet. Nothing was written.`,
				"warning",
			);
			return;
		}
		ctx.ui.notify(
			`Failed to write '${arg}': ${errMessage(err)}. Nothing was written.`,
			"warning",
		);
		return;
	}
	const count = cookies.length - unrepresentable;
	ctx.ui.notify(
		prefix +
			`Exported ${count} cookie(s) from ${subject} to '${arg}'.${omitted}`,
		severity,
	);
}

// ─── Clear ──────────────────────────────────────────────────────

/**
 * The `clear --confirm` subcommand: empty the target profile's cookie set
 * wherever it lives — the live jar when this conversation's session runs on
 * the target, else the saved state on disk. The saved set is replaced, never
 * union-merged: a merge would let a stale jar's next save revive the cleared
 * cookies. Every other running session on the profile is swept first for the
 * same reason. localStorage is kept in every case. A corrupt saved state is
 * overwritten with a valid empty state (the clear is the repair); a missing
 * file is a reported no-op that writes nothing, so a no-op clear cannot
 * re-materialize a deleted profile directory.
 */
async function clearSavedCookies(ctx: ExtensionContext): Promise<void> {
	const tid = taskId(ctx);
	const target = resolveCookieTarget(ctx, "fallback-none");
	if (target.kind === "refusal") {
		ctx.ui.notify(target.error, "warning");
		return;
	}
	if (target.kind === "none") {
		// None target — degraded or deliberate. A live none-mode session's
		// ephemeral jar is cleared (nothing is persisted); a failed clear on
		// a verified-alive context reports the failure instead of pretending
		// nothing exists; otherwise refuse.
		const prefix = target.degraded ? `${degradeNotice()}\n` : "";
		const dispatch = liveDispatch(tid, undefined);
		if (dispatch.live) {
			let failure: string | null = null;
			try {
				const result = await dispatch.plugin.clearCookies(tid);
				if (result.success) {
					ctx.ui.notify(
						prefix +
							`Cleared the live session's cookie jar (${NONE_MODE_PERSISTENCE}).`,
						target.degraded ? "warning" : "info",
					);
					return;
				}
				failure = result.error ?? "unknown error";
			} catch (err) {
				failure = errMessage(err);
			}
			if (classifyLiveFailure(dispatch.plugin, tid) === "verified-alive") {
				ctx.ui.notify(
					prefix +
						liveFailureNotice("clear", "the live session's cookies", failure),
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
		let failure: string | null = null;
		try {
			const result = await dispatch.plugin.clearCookies(tid);
			if (!result.success) failure = result.error ?? "unknown error";
		} catch (err) {
			failure = errMessage(err);
		}
		if (failure === null) {
			detail.push("   Live jar cleared.");
		} else {
			const cls = classifyLiveFailure(dispatch.plugin, tid);
			if (cls === "verified-alive") {
				// A transient error must never leave a half-cleared live jar
				// whose next save revives the cleared state — refuse with
				// nothing modified: no sweep, no disk write.
				ctx.ui.notify(
					`Failed to clear cookies for profile '${label}': ${failure}. ` +
						"Nothing was modified — re-navigate to recover the session and try again.",
					"warning",
				);
				return;
			}
			// Verified-dead: a dead context saves nothing, so the disk write
			// cannot be revived by this session — no warning owed.
		}
	}

	const maxSizeBytes = loadFullConfig().browser.maxStorageStateSize;
	const { sweep, write } = await clearProfileState(profileName, {
		mode: "cookies",
		excludeTaskId: tid,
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

// ─── Curated removal (remove / forget) ──────────────────────

/** Resolve what a curated removal deletes — the half shared by the
 * named-profile and none-mode flows (their tails differ; this must not).
 * The argument form's filter runs behind its gate; a multi-match `remove`
 * in the TUI opens the pre-filtered picker and the checked subset — not
 * the whole name-match set — is what gets removed. The no-argument form
 * is the picker (the commit row is its confirmation). Returns null when
 * the flow is done — refusal, empty view, or picker cancelled — having
 * notified. */
async function resolveRemovalChoice(
	ctx: ExtensionContext,
	verb: "remove" | "forget",
	arg: string | undefined,
	confirm: boolean,
	view: Cookie[],
	phrasing: {
		/** The gate refusal's location phrase — `profile 'x'` or "the live
		 * session's jar". */
		gate: string;
		/** The picker titles' subject — the gate phrase, plus the none-mode
		 * persistence note where one exists. */
		picker: string;
		/** The no-argument form's empty-view message. */
		empty: string;
	},
	prefix = "",
): Promise<{
	predicate: CookieFilter;
	subject: string;
	domains: string[] | null;
} | null> {
	if (arg) {
		const predicate = verb === "remove" ? nameFilter(arg) : domainFilter(arg);
		// The forget subject echoes the normalized domain — dot-blind input
		// (`forget .example.com`) reads back as its canonical bucket.
		const subject =
			verb === "remove"
				? `named '${arg}'`
				: `with domain '${normalizeDomain(arg)}'`;
		const matched = view.filter(predicate);
		if (verb === "remove" && matched.length > 1 && ctx.mode === "tui") {
			const picked = await pickCuratedCookies(
				ctx,
				"remove",
				view,
				`Remove cookies — ${phrasing.picker}`,
				arg,
			);
			if (!picked) return null;
			return { predicate: picked.predicate, subject: "", domains: null };
		}
		const gate = curateGate({
			verb,
			arg,
			phrase: phrasing.gate,
			confirm,
			matched,
		});
		if (gate) {
			ctx.ui.notify(prefix + gate.msg, gate.severity);
			return null;
		}
		return { predicate, subject, domains: null };
	}
	if (view.length === 0) {
		ctx.ui.notify(prefix + phrasing.empty, "info");
		return null;
	}
	const picked = await pickCuratedCookies(
		ctx,
		verb,
		view,
		verb === "remove"
			? `Remove cookies — ${phrasing.picker}`
			: `Forget domains — ${phrasing.picker}`,
		"",
	);
	if (!picked) return null;
	return { predicate: picked.predicate, subject: "", domains: picked.domains };
}

/** The none-target branch of a curated removal: a live none-mode session's
 * ephemeral jar is curated (nothing is persisted — no lifecycle call, no
 * saved store); otherwise the command refuses, naming none and the remedy.
 * With no argument the TUI picker chooses the removals (the commit row is
 * its confirmation); the argument form filters behind its gate, with a
 * multi-match `remove` opening the pre-filtered picker in the TUI — the
 * checked subset is what gets removed. */
async function curateNone(
	verb: "remove" | "forget",
	arg: string | undefined,
	confirm: boolean,
	tid: string,
	target: Extract<ProfileTarget, { kind: "none" }>,
	ctx: ExtensionContext,
): Promise<void> {
	const prefix = target.degraded ? `${degradeNotice()}\n` : "";
	const severity = target.degraded ? "warning" : "info";
	const dispatch = liveDispatch(tid, undefined);
	if (!dispatch.live) {
		ctx.ui.notify(prefix + noneModeRefusal(verb), "warning");
		return;
	}
	// None mode has no disk target to fall back to — a verified-dead read
	// failure falls to the refusal; a verified-alive one reports it.
	const read = await readLiveJar(dispatch.plugin, tid);
	if (!read.ok) {
		if (read.outcome === "verified-alive") {
			// The degrade prefix every other none-mode message carries.
			ctx.ui.notify(
				prefix +
					liveFailureNotice("read", "the live session's cookies", read.error),
				"warning",
			);
		} else {
			ctx.ui.notify(prefix + noneModeRefusal(verb), "warning");
		}
		return;
	}
	const cookies = read.cookies;
	// Resolve what gets removed — shared with the named-profile flow.
	const choice = await resolveRemovalChoice(
		ctx,
		verb,
		arg,
		confirm,
		cookies,
		{
			gate: "the live session's jar",
			picker: "the live session's jar (nothing is persisted)",
			empty: `No cookies in the live session's jar (${NONE_MODE_PERSISTENCE}).`,
		},
		prefix,
	);
	if (!choice) return;
	const removal = choice.predicate;
	const subject = choice.subject;
	const pickerDomains = choice.domains;
	const outcome = await sweepFilteredJar(
		tid,
		dispatch.plugin,
		undefined,
		removal,
	);
	if (outcome && outcome.status !== "removed") {
		ctx.ui.notify(
			prefix +
				`Removed ${outcome.removed} of ${outcome.total} matched cookie(s) from the live session's jar before the removal failed (${NONE_MODE_PERSISTENCE}).`,
			"warning",
		);
		return;
	}
	const removed = outcome?.removed ?? 0;
	const matched = cookies.filter(removal);
	const removedMsg = `Removed ${removed} cookie(s) from the live session's jar (${NONE_MODE_PERSISTENCE}).\n   Names: ${cappedList([...new Set(matched.map((c) => c.name))])}`;
	const noMatchMsg = `No cookies ${subject} in the live session's jar (${NONE_MODE_PERSISTENCE}).`;
	const nothingMsg = `Nothing was removed from the live session's jar (${NONE_MODE_PERSISTENCE}).`;
	let message = nothingMsg;
	if (removed > 0) message = removedMsg;
	else if (matched.length === 0) message = noMatchMsg;
	// The forget picker's chosen domains are echoed like the named path's.
	if (removed > 0 && pickerDomains && pickerDomains.length > 0) {
		message += `\n   Domains: ${cappedList(pickerDomains)}`;
	}
	ctx.ui.notify(prefix + message, severity);
}

/**
 * The `remove <name>` / `forget <domain>` subcommands: curate the resolved
 * target profile's cookies through the shared destructive-write lifecycle
 * with a command-layer filter — the same predicate governs the own jar's
 * fan-out, the other sessions' sweep, and the saved-store write.
 *
 * `remove <name>` matches case-sensitively by name; `forget <domain>`
 * matches dot-blind by domain. Both require `--confirm` (the refusal names
 * the match count and the remedy); a multi-match `remove` disambiguates
 * through the TUI picker — pre-filtered to the matches, the checked subset
 * is what gets removed — and refuses in non-TUI modes, listing the
 * matching domains. The no-argument forms open the pickers (TUI only).
 * The corrupt-saved-state preflight runs before any jar is touched (or
 * a picker opens): a curated removal refuses over corrupt state, and
 * `clear` remains the only repairer.
 *
 * On the live path the own jar's removal is the per-triple fan-out. A
 * mid-batch failure on a context the probe verifies alive aborts there —
 * the saved-store write is skipped and the partial removal is reported (a
 * complete-looking report would hide that the jar still holds surviving
 * matches). A verified-dead failure proceeds to the disk path: a dead
 * context saves nothing, so its partial jar cannot revive. The lifecycle
 * helper is called with `excludeTaskId`, so its sweep covers only the other
 * sessions and its saved-store write lands after all jar removals.
 */
async function curateCookies(
	verb: "remove" | "forget",
	rest: string,
	ctx: ExtensionContext,
): Promise<void> {
	const { arg, confirm } = splitConfirm(rest);
	// The no-argument form is the TUI picker (both verbs); without a TUI
	// dialog there is no way to choose, so every mode refuses.
	if (!arg && ctx.mode !== "tui") {
		ctx.ui.notify(
			`Usage: /web cookies ${verb} <${verb === "remove" ? "name" : "domain"}> [--confirm].`,
			"warning",
		);
		return;
	}
	const tid = taskId(ctx);
	const target = resolveCookieTarget(ctx, "fallback-none");
	if (target.kind === "refusal") {
		ctx.ui.notify(target.error, "warning");
		return;
	}

	if (target.kind === "none") {
		await curateNone(verb, arg || undefined, confirm, tid, target, ctx);
		return;
	}

	const profileName = target.profileName;
	const label = getProfileLabel(profileName);

	// One read classifies the state and supplies it: on the
	// disk path the same read is the picker/gate view; on the live path the
	// parsed state is unused — the view comes from the jar.
	const savedRead = readProfileState(profileName);
	if (savedRead.status === "corrupt") {
		ctx.ui.notify(
			`Saved state for profile '${label}' is corrupt (unreadable or not valid storage state) — nothing was removed. ` +
				"Repair it first: /web cookies clear --confirm.",
			"warning",
		);
		return;
	}

	const maxSizeBytes = loadFullConfig().browser.maxStorageStateSize;
	const dispatch = liveDispatch(tid, profileName);

	// Own-view state from the live path (all null/0 when the disk path
	// supplies the view). `ownDeadPartial` marks a mid-batch failure the
	// probe verified dead — reported without a stale-jar warning, since a
	// dead context saves nothing.
	let liveOwn = false;
	let ownTotal: number | null = null;
	let ownRemoved = 0;
	let ownDeadPartial = false;
	let ownPlugin: BrowserPlugin | null = null;

	// The target view — the live jar when this conversation's session runs
	// on the target, else the saved store. Both the gate and the picker's
	// rows draw from this one pre-dialog read (the same dispatch `list`
	// uses). A failed live read re-runs the liveness probe: verified-alive
	// refuses (an unreadable jar's matches must not be treated as absent —
	// its next save would contradict the removal); verified-dead proceeds
	// with the saved store's view.
	let view: Cookie[] = [];
	if (dispatch.live) {
		const read = await readLiveJar(dispatch.plugin, tid);
		if (read.ok) {
			liveOwn = true;
			ownPlugin = dispatch.plugin;
			view = read.cookies;
		} else if (read.outcome === "verified-alive") {
			// An unreadable jar's matches must not be treated as absent —
			// its next save would contradict the removal.
			ctx.ui.notify(
				liveFailureNotice("read", `cookies for profile '${label}'`, read.error),
				"warning",
			);
			return;
		}
	}
	if (!liveOwn) {
		view = savedRead.status === "ok" ? savedRead.state.cookies : [];
	}

	// Resolve what gets removed — shared with the none-mode flow.
	const choice = await resolveRemovalChoice(ctx, verb, arg, confirm, view, {
		gate: `profile '${label}'`,
		picker: `profile '${label}'`,
		empty: `No cookies to curate for profile '${label}'.`,
	});
	if (!choice) return;
	const predicate = choice.predicate;
	const subject = choice.subject;
	const pickerDomains = choice.domains;
	const viewNames = [...new Set(view.filter(predicate).map((c) => c.name))];

	if (ownPlugin) {
		const outcome = await sweepFilteredJar(
			tid,
			ownPlugin,
			profileName,
			predicate,
		);
		// `outcome === null` = the session flipped away before anything was
		// removed — the saved-store removal below still applies to the
		// target.
		if (outcome?.status === "removed") {
			ownTotal = outcome.total;
			ownRemoved = outcome.removed;
		} else if (
			outcome &&
			classifyLiveFailure(ownPlugin, tid) === "verified-dead"
		) {
			// Verified-dead mid-batch failure: the dead context saves
			// nothing, so its partial jar cannot revive — the disk path
			// still applies.
			ownTotal = outcome.total;
			ownRemoved = outcome.removed;
			ownDeadPartial = true;
		} else if (outcome) {
			// Living-context failure: an unreadable-jar enumeration refuses
			// the same way the gate read does; a mid-batch failure has
			// already removed earlier triples, so the saved-store write is
			// skipped either way — persisting a partial removal as if
			// complete would misreport it.
			const unreadable = outcome.status === "failed" && outcome.total === 0;
			ctx.ui.notify(
				unreadable
					? liveFailureNotice(
							"read",
							`cookies for profile '${label}'`,
							"the jar could not be enumerated",
						)
					: `Removed ${outcome.removed} of ${outcome.total} matched cookie(s) from the live jar for profile '${label}' before the removal failed. ` +
							"Nothing was written to disk — the surviving matches are still in the jar and the removed ones are still in the saved state, so the next save or reload may restore them. " +
							"Re-navigate to recover the session and try again.",
				"warning",
			);
			return;
		}
	}

	const { sweep, write } = await clearProfileState(profileName, {
		mode: "cookies",
		excludeTaskId: tid,
		maxSizeBytes,
		filter: predicate,
		onCorrupt: "refuse",
	});
	const sessions = sweep.sessions ?? [];
	const sweepRemoved = sessions.reduce((n, s) => n + s.removed, 0);
	const sweepHazard = sessions.some((s) => s.status !== "removed");
	const jarTouched = ownRemoved > 0 || sweepRemoved > 0;
	// `ownTotal === null` means the own jar contributed nothing on the live
	// path (never live, or flipped away before any removal) — the disk
	// write is then the whole truth for the headline count.
	const ownViewRemoved =
		ownTotal !== null
			? ownRemoved
			: write.status === "ok"
				? write.removedCookies
				: 0;
	const total = ownViewRemoved + sweepRemoved;

	const detail: string[] = [];
	if (pickerDomains && pickerDomains.length > 0) {
		detail.push(`   Domains: ${cappedList(pickerDomains)}`);
	}
	if (liveOwn) {
		if (ownDeadPartial && (ownTotal ?? 0) > 0) {
			detail.push(
				`   Removed ${ownRemoved} of ${ownTotal} matched cookie(s) from the live jar before the session died — it saves nothing, so nothing can restore the survivors.`,
			);
		} else if (ownRemoved > 0) {
			detail.push(
				`   Removed ${ownRemoved} matched cookie(s) from the live jar.`,
			);
		}
	}
	if (write.status === "ok" && write.removedCookies > 0) {
		detail.push(
			`   ${write.removedCookies} saved cookie(s) removed from disk.`,
		);
	}
	if (write.status === "missing") {
		detail.push("   No saved state on disk — nothing written.");
	}
	detail.push(...sweepOutcomeLines(sessions));
	const unreachableNotice = unreachableJarNotice(sweep.unreachable);
	if (unreachableNotice) detail.push(`   ${unreachableNotice}`);

	// Post-sweep write failure: the jars already lost the matches while
	// the saved state still holds them — the next save may restore them.
	if (write.status === "corrupt") {
		// Surfaced after the preflight (a race) — reported, never repaired:
		// `clear` remains the only repairer.
		ctx.ui.notify(
			[
				`The saved state for profile '${label}' is corrupt — the removal could not be persisted.`,
				jarTouched ? `   ${CURATED_REVIVAL_HAZARD}` : "   Nothing was removed.",
				"   Repair the saved state first: /web cookies clear --confirm.",
				...detail,
			].join("\n"),
			"warning",
		);
		return;
	}
	if (write.status === "error") {
		ctx.ui.notify(
			[
				`Failed to remove saved cookies for profile '${label}': ${write.error}.`,
				jarTouched ? `   ${CURATED_REVIVAL_HAZARD}` : "   Nothing was removed.",
				...detail,
			].join("\n"),
			"warning",
		);
		return;
	}

	const severity = sweepHazard ? "warning" : "info";
	const headline =
		total > 0
			? `Removed ${total} cookie(s)${subject ? ` ${subject}` : ""} for profile '${label}'.`
			: `No matching cookies were removed for profile '${label}'.`;
	const namesLine =
		total > 0 && viewNames.length > 0
			? `   Names: ${cappedList(viewNames)}`
			: null;
	ctx.ui.notify(
		[headline, namesLine, ...detail].filter(Boolean).join("\n"),
		severity,
	);
}

// ─── Import ──────────────────────────────────────────────────────

/**
 * Import a Netscape cookies.txt export into the active profile. One flow
 * whose text comes from a file read (`import <file>`) or the TUI paste
 * dialog (bare `import`): get the text (paste mode adds pre-parse refusals:
 * empty submit, size cap, ambiguity guard) → parse (skip-and-warn, hard
 * abort only on zero importable cookies) → resolve the target profile
 * (conversation default > settings default `browser.defaultProfile`; no
 * live-session tier; "none" refused) →
 * preflight the disk state → best-effort live-session sync → fresh disk
 * re-read + security lift → `saveStorageState` (the last write) →
 * counts-only notify. Cookie values never appear in any notify — counts and
 * reason codes only.
 */
async function importCookies(
	arg: string,
	ctx: ExtensionContext,
): Promise<void> {
	// Preflight refusals share one contract: nothing happened. Post-sync
	// failures (unreadable state, save failure) deliberately never use this —
	// synced live contexts may already hold the imported cookies.
	const refuse = (msg: string) => {
		ctx.ui.notify(`${msg} Nothing was written.`, "warning");
	};
	const source = arg ? readFileSource(arg, ctx) : await readPasteSource(ctx);
	// undefined = paste dialog cancelled (Esc/Ctrl+C) — silently return.
	if (!source) return;
	if (!source.ok) return refuse(source.msg);

	const parsed = parseCookiesTxt(source.text);
	if (parsed.cookies.length === 0) {
		// The single hard abort: zero importable cookies signals a wrong or
		// unreadable source, not a damaged export.
		return refuse(
			`No importable cookies in ${source.label} (skipped ${parsed.skipped.length} malformed line(s), ${parsed.expired} expired, ${parsed.duplicates} duplicate line(s)) — is this a Netscape cookies.txt export?`,
		);
	}

	// Resolve the target profile — the user-chosen default (conversation
	// default > settings default); session state never overrides it. Unlike
	// navigate (console-warn + fall back to none, dropping the cookies), an
	// unresolvable session id surfaces as a refusal here.
	const target = resolveCookieTarget(ctx, "refuse");
	if (target.kind === "none") {
		ctx.ui.notify(noneModeRefusal("import into"), "warning");
		return;
	}
	if (target.kind === "refusal") {
		ctx.ui.notify(target.error, "warning");
		return;
	}
	const profileName = target.profileName;
	const label = getProfileLabel(profileName);

	// Preflight the on-disk state before any live mutation — a refusal must
	// never fire after live contexts were already modified.
	if (probeStorageState(profileName) === "corrupt") {
		return refuse(
			`Existing profile state for '${label}' is unreadable (corrupt or not valid storage state). Refusing to import over it — repair or clear the profile state first.`,
		);
	}

	// Sync running live sessions on the target profile — best-effort, and run
	// before the disk persist so the import's write is the last write (a
	// synced context's subsequent save preserves the imported cookies).
	// Direct plugin calls via the shared traversal — never through the
	// router, whose session resolution can auto-create and *navigate* a
	// session; a cookie import must never launch a browser.
	let synced = 0;
	let syncFailed = 0;
	// Skips are benign: a session that flipped already had its retire-save
	// land before the flip (the import's write below comes last), and an
	// unreachable or probe-dead bridge holds no reachable jar — neither can
	// clobber the imported cookies. Only real call failures can.
	let syncSkipped = 0;
	// Distinct lift keys, not running counts: the same incoming set is lifted
	// once per live session plus once for the disk merge, so counts would
	// multiply one real collision across every target.
	const collisionKeys = new Set<string>();
	const rejectedKeys = new Set<string>();
	const { unreachable } = await forEachLiveSession(
		profileName,
		undefined,
		async ({ taskId, plugin }) => {
			try {
				const got = await plugin.getCookies(taskId);
				if (!got.success) {
					syncFailed++;
					return;
				}
				// Re-check after the await: a concurrent navigate can flip the
				// session's profile while this call is suspended, and pushing into
				// the new owner's context would contaminate that profile's next save.
				if (!stillOnProfile(taskId, profileName)) {
					syncSkipped++;
					return;
				}
				// Pull-lift-push: the live jar supplies the security-attribute
				// ground truth, the file supplies the values (file-wins — the same
				// incoming-wins rule as the disk merge).
				const lift = liftSecurityAttributes(got.cookies, parsed.cookies);
				for (const k of lift.collidedKeys) collisionKeys.add(k);
				for (const k of lift.rejectedKeys) rejectedKeys.add(k);
				const added = await plugin.addCookies(taskId, lift.cookies);
				if (added.success) synced++;
				else syncFailed++;
			} catch {
				syncFailed++;
			}
		},
	);

	// Post-sync outcome framing for both failure exits: a synced context
	// holds the imported cookies (its next save heals the file); otherwise
	// nothing was touched at all.
	const recovery =
		synced > 0
			? ` The ${synced} synced live session(s) hold the imported cookies; their next save should heal the file.`
			: " Nothing was written.";

	// Everything past the sync loop is post-mutation and reports through the
	// single failure exit below — never through refuse().
	// Fresh re-read (not the preflight result) — one read classifies the
	// state and supplies it: a cookie that gained httpOnly/secure on disk
	// during the sync window must not be lowered by the import's write.
	// Skipped when corrupt — the lift then runs against an empty jar and its
	// keys are never read by the failure exit.
	const diskRead = readProfileState(profileName);
	const corrupt = diskRead.status === "corrupt";
	const disk = diskRead.status === "ok" ? diskRead.state : undefined;
	const lift = liftSecurityAttributes(disk?.cookies ?? [], parsed.cookies);
	for (const k of lift.collidedKeys) collisionKeys.add(k);
	for (const k of lift.rejectedKeys) rejectedKeys.add(k);
	// No await between the unreadable-state check above and this save, so no
	// in-process code can interleave; a concurrent process sharing the
	// profile can still race the window (the merge's own best-effort caveat,
	// applied to attribute-lowering rather than dropped cookies).
	let saved = false;
	if (!corrupt) {
		try {
			saved = saveStorageState(
				profileName,
				{ cookies: lift.cookies, origins: [] },
				loadFullConfig().browser.maxStorageStateSize,
			);
		} catch {
			saved = false;
		}
	}
	if (corrupt || !saved) {
		ctx.ui.notify(
			corrupt
				? `Existing profile state for '${label}' turned unreadable before the import could be saved.${recovery}`
				: `Failed to save imported cookies to profile '${label}'.${recovery}`,
			"warning",
		);
		return;
	}

	// Counts only — never cookie names or values.
	const lines = [
		`📥 Imported ${lift.cookies.length} cookie(s) into profile '${label}'.`,
	];
	if (parsed.skipped.length > 0) {
		const shown = parsed.skipped
			.slice(0, 10)
			.map((s) => `line ${s.line}: ${s.reason}`);
		if (parsed.skipped.length > 10) {
			shown.push(`…and ${parsed.skipped.length - 10} more`);
		}
		lines.push(
			`   Skipped ${parsed.skipped.length} malformed line(s): ${shown.join("; ")}`,
		);
	}
	if (parsed.expired > 0 || parsed.duplicates > 0) {
		lines.push(
			`   Dropped ${parsed.expired} expired, collapsed ${parsed.duplicates} duplicate line(s).`,
		);
	}
	if (synced > 0) lines.push(`   Synced ${synced} live session(s).`);
	if (collisionKeys.size > 0) {
		lines.push(
			`   Imported values replaced ${collisionKeys.size} existing/live cookie(s) — re-export and re-import to refresh a session that changed after the export.`,
		);
	}
	if (rejectedKeys.size > 0) {
		lines.push(
			`   ${rejectedKeys.size} cookie(s) dropped: __Host-/__Secure- prefix without Secure (the lift could not repair it).`,
		);
	}
	if (syncSkipped > 0) {
		lines.push(
			`   ${syncSkipped} live session(s) skipped — no longer on this profile; nothing to sync.`,
		);
	}
	const unreachableNotice = unreachableJarNotice(unreachable);
	if (unreachableNotice) lines.push(`   ${unreachableNotice}`);
	if (syncFailed > 0) {
		lines.push(
			`   ⚠ ${syncFailed} live session(s) could not be synced — their stale jar's next save may overwrite imported cookies on disk.`,
		);
	}
	ctx.ui.notify(
		lines.join("\n"),
		parsed.skipped.length > 0 || syncFailed > 0 ? "warning" : "info",
	);
}
