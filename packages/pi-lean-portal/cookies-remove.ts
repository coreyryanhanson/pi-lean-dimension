/**
 * Curated removal flows: `/web cookies remove <name>` and
 * `/web cookies forget <domain>`. Shared choice resolution feeds both the
 * named-profile lifecycle path and the none-mode ephemeral-jar path.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BrowserPlugin, Cookie } from "./core/plugin-api.js";
import { normalizeDomain, type CookieFilter } from "./core/shared/cookie.js";
import {
	classifyLiveFailure,
	clearProfileState,
	sweepFilteredJar,
} from "./core/live-jars.js";
import { loadFullConfig } from "./core/plugin-config.js";
import type { ProfileTarget } from "./core/profile-resolution.js";
import {
	getProfileLabel,
	readProfileState,
} from "./core/shared/storage-state.js";
import { taskId } from "./core/shared/task-id.js";
import { sessionManager } from "./core/shared/session-manager.js";
import {
	cappedList,
	curateGate,
	domainFilter,
	liveFailureNotice,
	nameFilter,
	sweepOutcomeLines,
} from "./cookie-curate.js";
import { pickCuratedCookies } from "./cookie-picker.js";
import {
	CURATED_REVIVAL_HAZARD,
	degradePrefix,
	degradeSeverity,
	noneModeRefusal,
	NONE_MODE_PERSISTENCE,
	unreachableJarNotice,
} from "./cookie-render.js";
import {
	liveDispatch,
	readLiveJar,
	resolveCookieTarget,
} from "./cookies-shared.js";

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
	opts: {
		/** The gate refusal's and picker titles' location phrase — `profile 'x'`
		 * or "the live session's jar". */
		where: string;
		/** Appended in parentheses to picker titles (none mode's persistence
		 * note). */
		pickerNote?: string;
		/** The no-argument form's empty-view message. */
		empty: string;
		/** Degrade prefix carried by every message this flow emits. */
		prefix: string;
	},
): Promise<{
	predicate: CookieFilter;
	subject: string;
	domains: string[] | null;
} | null> {
	const pickerWhere = opts.pickerNote
		? `${opts.where} (${opts.pickerNote})`
		: opts.where;
	if (arg !== undefined) {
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
				`Remove cookies — ${pickerWhere}`,
				arg,
			);
			if (!picked) return null;
			return { predicate: picked.predicate, subject: "", domains: null };
		}
		const gate = curateGate({
			verb,
			arg,
			phrase: opts.where,
			confirm,
			matched,
		});
		if (gate) {
			ctx.ui.notify(opts.prefix + gate.msg, gate.severity);
			return null;
		}
		return { predicate, subject, domains: null };
	}
	if (view.length === 0) {
		ctx.ui.notify(opts.prefix + opts.empty, "info");
		return null;
	}
	const picked = await pickCuratedCookies(
		ctx,
		verb,
		view,
		verb === "remove"
			? `Remove cookies — ${pickerWhere}`
			: `Forget domains — ${pickerWhere}`,
		"",
	);
	if (!picked) return null;
	return { predicate: picked.predicate, subject: "", domains: picked.domains };
}

/** The none-target branch of a curated removal: a live none-mode session's
 * ephemeral jar is curated (nothing is persisted — no lifecycle call, no
 * saved store); otherwise the command refuses, naming none and the remedy. */
async function curateNone(
	verb: "remove" | "forget",
	arg: string | undefined,
	confirm: boolean,
	tid: string,
	target: Extract<ProfileTarget, { kind: "none" }>,
	ctx: ExtensionContext,
): Promise<void> {
	const prefix = degradePrefix(target.degraded);
	const severity = degradeSeverity(target.degraded);
	const dispatch = liveDispatch(tid, undefined);
	if (!dispatch.live) {
		ctx.ui.notify(prefix + noneModeRefusal(verb), "warning");
		return;
	}
	// None mode has no disk target to fall back to — a verified-dead read
	// failure falls to the refusal; a verified-alive one reports it.
	const read = await readLiveJar(dispatch.plugin, dispatch.contextKey);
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
	const choice = await resolveRemovalChoice(ctx, verb, arg, confirm, cookies, {
		where: "the live session's jar",
		pickerNote: "nothing is persisted",
		empty: `No cookies in the live session's jar (${NONE_MODE_PERSISTENCE}).`,
		prefix,
	});
	if (!choice) return;
	const removal = choice.predicate;
	const subject = choice.subject;
	const pickerDomains = choice.domains;
	const outcome = await sweepFilteredJar(
		dispatch.contextKey,
		dispatch.plugin,
		undefined,
		removal,
		tid,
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

/** The `remove <name>` / `forget <domain>` subcommands: curate the resolved
 * target's cookies through the shared destructive-write lifecycle — the same
 * predicate governs the own jar's fan-out, other-session sweep, and disk write.
 * `remove` matches case-sensitively by name; `forget` is dot-blind by domain.
 * Both require `--confirm`; multi-match `remove` uses the pre-filtered TUI
 * picker (non-TUI lists domains), and no-arg forms open pickers (TUI only). */
export async function curateCookies(
	ctx: ExtensionContext,
	verb: "remove" | "forget",
	arg: string | undefined,
	confirm: boolean,
): Promise<void> {
	// The no-argument form is the TUI picker (both verbs); without a TUI
	// dialog there is no way to choose, so every mode refuses.
	if (arg === undefined && ctx.mode !== "tui") {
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
		await curateNone(verb, arg, confirm, tid, target, ctx);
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
	let ownContextKey: string | null = null;

	// The target view — the live jar when this conversation's session runs
	// on the target, else the saved store. Both the gate and the picker's
	// rows draw from this one pre-dialog read (the same dispatch `list`
	// uses). A failed live read re-runs the liveness probe: verified-alive
	// refuses (an unreadable jar's matches must not be treated as absent —
	// its next save would contradict the removal); verified-dead proceeds
	// with the saved store's view.
	let view: Cookie[] = [];
	if (dispatch.live) {
		const read = await readLiveJar(dispatch.plugin, dispatch.contextKey);
		if (read.ok) {
			liveOwn = true;
			ownPlugin = dispatch.plugin;
			ownContextKey = dispatch.contextKey;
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
		where: `profile '${label}'`,
		empty: `No cookies to curate for profile '${label}'.`,
		prefix: "",
	});
	if (!choice) return;
	const predicate = choice.predicate;
	const subject = choice.subject;
	const pickerDomains = choice.domains;
	const viewNames = [...new Set(view.filter(predicate).map((c) => c.name))];

	if (ownPlugin && ownContextKey) {
		const outcome = await sweepFilteredJar(
			ownContextKey,
			ownPlugin,
			profileName,
			predicate,
			tid,
		);
		// `outcome === null` = the session flipped away before anything was
		// removed — the saved-store removal below still applies to the
		// target.
		if (outcome?.status === "removed") {
			ownTotal = outcome.total;
			ownRemoved = outcome.removed;
		} else if (
			outcome &&
			classifyLiveFailure(ownPlugin, ownContextKey) === "verified-dead"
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

	const excludeContextKey = sessionManager.getActiveSession(tid)?.contextKey;
	const { sweep, write } = await clearProfileState(profileName, {
		mode: "cookies",
		...(excludeContextKey === undefined ? {} : { excludeContextKey }),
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
