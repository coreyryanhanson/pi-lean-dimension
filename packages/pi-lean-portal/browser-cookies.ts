/**
 * Browser Cookies management.
 *
 * Provides the `/web cookies` subcommand handler: inspecting, clearing, and
 * importing session cookies against a single resolved target profile (the
 * conversation default, else the settings default) — the live jar when this
 * conversation's own session runs on the target, the profile's saved state
 * on disk otherwise. Import reads a Netscape cookies.txt export (from a file
 * path, or pasted into a TUI editor dialog when the argument is omitted).
 * Live calls go straight to the owning plugin — never through the router,
 * whose session resolution would auto-create and navigate — so a cookie
 * command cannot launch a browser by construction.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { readFileSync, statSync, type Stats } from "node:fs";
import type { BrowserPlugin, Cookie } from "./core/plugin-api.js";
import { loadFullConfig } from "./core/plugin-config.js";
import { taskId } from "./core/shared/task-id.js";
import { sessionManager } from "./core/shared/session-manager.js";
import {
	liftSecurityAttributes,
	MAX_COOKIE_IMPORT_BYTES,
	MAX_COOKIE_IMPORT_MB,
	parseCookiesTxt,
	restorePastedTabs,
} from "./core/shared/cookie-import.js";
import {
	gatherProfileTiers,
	resolveProfileTarget,
	type ProfileTarget,
	type UnresolvableSessionPolicy,
} from "./core/profile-resolution.js";
import {
	clearProfileState,
	forEachLiveSession,
	resolveLiveJar,
	stillOnProfile,
	unreachableJarNotice,
} from "./core/shared/live-jars.js";
import {
	getProfileLabel,
	isSessionProfile,
	probeStorageState,
	readProfileState,
	saveStorageState,
} from "./core/shared/storage-state.js";

function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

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
	} else if (kw === "clear" || kw === "clear --confirm") {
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
				`Usage: /web cookies [list|clear [--confirm]|import [file]]`,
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
 * gate (core/shared/live-jars.ts) decides whether this conversation's own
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

/** Per-cookie render lines shared by the live-jar and saved-state lists. */
function cookieLines(cookies: Cookie[]): string[] {
	const lines: string[] = [];
	for (const c of cookies) {
		const flags = [
			c.httpOnly ? "HttpOnly" : "",
			c.secure ? "Secure" : "",
			c.sameSite || "",
		]
			.filter(Boolean)
			.join(" ");
		const expires =
			c.expires && c.expires > 0
				? new Date(c.expires * 1000).toISOString()
				: "Session";
		lines.push(
			`  ${c.name}=${c.value.slice(0, 80)}${c.value.length > 80 ? "…" : ""}`,
		);
		lines.push(`    Domain: ${c.domain ?? "?"}  Path: ${c.path ?? "/"}`);
		lines.push(`    Expires: ${expires}  ${flags}`.trimEnd());
		lines.push("");
	}
	return lines;
}

/** The live-jar list render. A target with a label (named or session)
 * names the profile it acted on; the none-mode call site omits it — there
 * the ephemeral jar really is the current session's. */
function formatLiveList(cookies: Cookie[], label?: string): string {
	if (cookies.length === 0) {
		return label
			? `No live cookies for profile '${label}'.`
			: "No cookies found for the current session.";
	}
	const header = label
		? `Live cookies for profile '${label}' — ${cookies.length} cookie(s):`
		: `Found ${cookies.length} cookie(s):`;
	return [header, "", ...cookieLines(cookies)].join("\n");
}

/** The none-mode refusal shared by list/clear: nothing is persisted in
 * none mode, so with no live session there is no disk target to answer
 * from. */
function noneModeRefusal(verb: string): string {
	return (
		`Profile mode is 'none' (no persistence) — there is no saved state to ${verb}. ` +
		"Set a profile first: /web profile <name>, or /web profile session."
	);
}

/** The unresolvable-session degrade notice. The resolver's own console.warn
 * is stderr-only and invisible in the TUI, so the handler emits this line
 * itself: the merged default was the session mode but the pi session id was
 * missing, so the target degraded to none. */
function degradeNotice(): string {
	return (
		"⚠ No pi session id — the 'session' target degraded to none (nothing persists). " +
		"Set a named profile: /web profile <name>."
	);
}

/** Render the target profile's saved cookie store from disk under the
 * saved-state label naming the profile and the staleness warning. A missing
 * file lists as empty; a corrupt one warns and shows nothing. */
function renderSavedCookies(
	ctx: ExtensionContext,
	profileName: string,
	label: string,
	crashedMatch: boolean,
): void {
	const read = readProfileState(profileName);
	if (read.status === "corrupt") {
		ctx.ui.notify(
			`Saved state for profile '${label}' is unreadable (corrupt or not valid storage state) — showing nothing.`,
			"warning",
		);
		return;
	}
	const cookies = read.status === "ok" ? read.state.cookies : [];
	const lines = [
		`Saved cookies for profile '${label}' (read from disk — values may be stale).`,
	];
	if (isSessionProfile(profileName)) {
		// Session jars are conversation-scoped: never imply they stay
		// reachable past this conversation.
		lines.push(
			"   This session jar is conversation-scoped — it goes stale when the conversation ends and is swept only by /web profile prune.",
		);
	}
	if (crashedMatch) {
		lines.push(
			"   The session on this profile has crashed — recovery reloads this saved state.",
		);
	}
	if (cookies.length === 0) {
		lines.push("   No saved cookies.");
	} else {
		lines.push("", ...cookieLines(cookies));
	}
	ctx.ui.notify(lines.join("\n"), "info");
}

/**
 * The `list` subcommand: render the target profile's cookies — the live jar
 * when this conversation's own session runs on the target, otherwise the
 * profile's saved state on disk under the saved-state label. The target is
 * the chosen profile (conversation default > settings default); session
 * state never overrides it, so a session on another profile is never read.
 * A failed live read degrades to the labeled saved state with no follow-up
 * probe and no refusal — a read cannot create the write hazard failure
 * classification guards, and a labeled, possibly-stale answer touches
 * nothing.
 */
async function listCookies(ctx: ExtensionContext): Promise<void> {
	const tid = taskId(ctx);
	const target = resolveCookieTarget(ctx, "fallback-none");
	if (target.kind === "refusal") {
		ctx.ui.notify(target.error, "warning");
		return;
	}
	if (target.kind === "none") {
		// None target — degraded or deliberate. A live none-mode session's
		// ephemeral jar is served (with nothing persisted); otherwise the
		// command refuses.
		const prefix = target.degraded ? `${degradeNotice()}\n` : "";
		const dispatch = liveDispatch(tid, undefined);
		if (dispatch.live) {
			try {
				const result = await dispatch.plugin.getCookies(tid);
				if (result.success) {
					ctx.ui.notify(
						prefix + formatLiveList(result.cookies),
						target.degraded ? "warning" : "info",
					);
					return;
				}
			} catch {
				// Fall through to the refusal — none mode has no disk target
				// to degrade to.
			}
		}
		ctx.ui.notify(prefix + noneModeRefusal("list"), "warning");
		return;
	}

	const label = getProfileLabel(target.profileName);
	const dispatch = liveDispatch(tid, target.profileName);
	if (!dispatch.live) {
		renderSavedCookies(ctx, target.profileName, label, dispatch.crashedMatch);
		return;
	}
	try {
		const result = await dispatch.plugin.getCookies(tid);
		if (result.success) {
			ctx.ui.notify(formatLiveList(result.cookies, label), "info");
			return;
		}
	} catch {
		// Degrade to the labeled saved state below.
	}
	renderSavedCookies(ctx, target.profileName, label, false);
}

// ─── Clear ──────────────────────────────────────────────────────

/** Classification of a failed live-jar clear, by re-running the liveness
 * probe — the ground-truth signal error strings cannot supply (Node
 * mid-call deaths surface as arbitrary Playwright messages and the Python
 * adapter collapses transport failures into free-form text, so no message
 * pattern separates "dead" from "transient" in either family). */
type ClearFailureClass = "verified-dead" | "verified-alive";

function classifyClearFailure(
	plugin: BrowserPlugin,
	tid: string,
): ClearFailureClass {
	return plugin.hasLiveContext(tid) ? "verified-alive" : "verified-dead";
}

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
		// ephemeral jar is cleared (nothing is persisted); otherwise refuse.
		const prefix = target.degraded ? `${degradeNotice()}\n` : "";
		const dispatch = liveDispatch(tid, undefined);
		if (dispatch.live) {
			try {
				const result = await dispatch.plugin.clearCookies(tid);
				if (result.success) {
					ctx.ui.notify(
						prefix +
							"Cleared the live session's cookie jar (profile 'none' — nothing is persisted).",
						target.degraded ? "warning" : "info",
					);
					return;
				}
			} catch {
				// Fall through to the refusal — none mode has no disk target.
			}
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
			const cls = classifyClearFailure(dispatch.plugin, tid);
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

	// Shared framing for post-sweep write failures: the live jars are
	// already empty while disk still holds the old cookies — the next save
	// would revive them. Say so.
	const revivalHazard =
		"The live jars are already empty, but the saved state on disk still holds the old cookies — the next save may restore them.";
	if (write.status === "error") {
		ctx.ui.notify(
			[
				`Failed to clear saved cookies for profile '${label}': ${write.error}.`,
				`   ${revivalHazard}`,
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
		detail.push(`   ${write.removedCookies} saved cookie(s) removed from disk.`);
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

// ─── Import ──────────────────────────────────────────────────────

/** The import's cookie text, or why acquiring it was refused. */
type CookieSource =
	| { ok: true; text: string; label: string }
	| { ok: false; msg: string };

const refused = (msg: string): CookieSource => ({ ok: false, msg });

// The paste dialog is TUI-only: an RPC host that never answers the editor
// request would hang this await forever — the same unworked-around upstream
// class as the /reload disposal noted below.
async function readPasteSource(
	ctx: ExtensionContext,
): Promise<CookieSource | undefined> {
	if (ctx.mode !== "tui") {
		return refused(
			"Usage: /web cookies import [file] — provide the path to a Netscape cookies.txt export. In the TUI, calling it with no file opens a paste dialog instead.",
		);
	}
	// shortcut: a dialog disposed by resetExtensionUI() (/reload, session
	// invalidation) never resolves this await — upstream pi-tui, not
	// worked around.
	let pasted: string | undefined;
	try {
		pasted = await ctx.ui.editor("Paste a Netscape cookies.txt export");
	} catch (err) {
		return refused(`Failed to open the paste dialog: ${errMessage(err)}.`);
	}
	// undefined = cancel; "" = empty submit (refused below) — branch on ===,
	// not truthiness.
	if (pasted === undefined) return undefined;
	if (!pasted.trim()) return refused("Nothing pasted.");
	if (Buffer.byteLength(pasted, "utf-8") > MAX_COOKIE_IMPORT_BYTES) {
		return refused(
			`Refusing to import the pasted text: it exceeds the ${MAX_COOKIE_IMPORT_MB} MB import limit.`,
		);
	}
	const restored = restorePastedTabs(pasted);
	if (!restored.ok) {
		return refused(
			"Refusing to import the pasted text: ambiguous space runs — paste mode cannot distinguish delimiters from real spaces; use import <file> instead.",
		);
	}
	return { ok: true, text: restored.text, label: "the pasted text" };
}

function readFileSource(arg: string, ctx: ExtensionContext): CookieSource {
	// Expand a leading `~/` (or bare `~`); `~user/` forms are unsupported and
	// fail as literal paths. Relative paths resolve against the session's
	// cwd, not the pi process's launch directory. Never lowercased — real
	// exports have cased filenames and Linux is case-sensitive.
	let filePath = arg;
	if (filePath === "~" || filePath.startsWith("~/")) {
		filePath = join(homedir(), filePath.slice(1));
	}
	filePath = resolve(ctx.cwd, filePath);
	// Bounded by stat before read — a multi-GB export must not be slurped
	// and a FIFO/char device must not block readFileSync forever.
	try {
		const stats: Stats = statSync(filePath);
		if (!stats.isFile()) {
			return refused(`Refusing to import '${arg}': not a regular file.`);
		}
		if (stats.size > MAX_COOKIE_IMPORT_BYTES) {
			return refused(
				`Refusing to import '${arg}': file exceeds the ${MAX_COOKIE_IMPORT_MB} MB import limit.`,
			);
		}
		return {
			ok: true,
			text: readFileSync(filePath, "utf-8"),
			label: `'${arg}'`,
		};
	} catch (err) {
		return refused(`Failed to read '${arg}': ${errMessage(err)}.`);
	}
}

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
async function importCookies(arg: string, ctx: ExtensionContext): Promise<void> {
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
	const { unreachable, flipped } = await forEachLiveSession(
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
	syncSkipped += flipped;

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
