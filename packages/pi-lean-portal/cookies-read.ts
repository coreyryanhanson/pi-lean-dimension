/**
 * Read-path cookie flows: `/web cookies list` and `/web cookies export`.
 * Both render one shared `readCookieView` of the resolved target (live jar
 * when this conversation's own session runs on it, saved state otherwise).
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "node:fs";
import type { Cookie } from "./core/plugin-api.js";
import { serializeCookiesTxt } from "./core/shared/cookie-import.js";
import { resolveInputPath } from "./core/shared/cookie-source.js";
import { errMessage } from "./core/shared/errors.js";
import {
	getProfileLabel,
	readProfileState,
} from "./core/shared/storage-state.js";
import { taskId } from "./core/shared/task-id.js";
import { liveFailureNotice } from "./cookie-curate.js";
import {
	degradePrefix,
	degradeSeverity,
	formatLiveList,
	noneModeRefusal,
	renderSavedCookies,
	savedCorruptNotice,
} from "./cookie-render.js";
import {
	liveDispatch,
	readLiveJar,
	resolveCookieTarget,
} from "./cookies-shared.js";

/** One read of the target's cookie set, shared by `list` and `export`. Saved
 * variants carry rows from the single disk read; none mode serves a live
 * ephemeral jar and refuses without one. */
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
		const prefix = degradePrefix(target.degraded);
		const dispatch = liveDispatch(tid, undefined);
		if (dispatch.live) {
			const read = await readLiveJar(dispatch.plugin, dispatch.contextKey);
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
		const read = await readLiveJar(dispatch.plugin, dispatch.contextKey);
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

/** The `list` subcommand: show the target's cookies from the shared read view;
 * a failed live read degrades to the labelled saved state without refusal. */
export async function listCookies(ctx: ExtensionContext): Promise<void> {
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
		degradeSeverity(view.degraded),
	);
}

/** The `export [<file>]` subcommand: write the target's cookies as Netscape
 * cookies.txt through the shared read view. Without a file argument render for
 * copy-out; drop `sameSite`/unrepresentable cookies, refuse to overwrite, and
 * never persist or mkdir the profile. */
export async function exportCookies(
	ctx: ExtensionContext,
	arg: string | undefined,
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
		severity = degradeSeverity(view.degraded);
	}
	const { text, unrepresentable } = serializeCookiesTxt(cookies);
	if (unrepresentable > 0) severity = "warning";
	const omitted =
		unrepresentable > 0
			? `\n⚠ ${unrepresentable} cookie(s) could not be represented in cookies.txt and were omitted.`
			: "";
	if (arg === undefined) {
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
