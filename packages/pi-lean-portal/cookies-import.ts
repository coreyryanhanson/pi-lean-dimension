import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { usageLine } from "pi-input/command";
import { forEachLiveSession, stillOnProfile } from "./core/live-jars.js";
import { loadFullConfig } from "./core/plugin-config.js";
import {
	liftSecurityAttributes,
	parseCookiesTxt,
} from "./core/shared/cookie-import.js";
import {
	readFileSource,
	readPasteSource,
} from "./core/shared/cookie-source.js";
import {
	getProfileLabel,
	probeStorageState,
	readProfileState,
	saveStorageState,
} from "./core/shared/storage-state.js";
import { webSpec } from "./core/web-spec.js";
import { noneModeRefusal, unreachableJarNotice } from "./cookie-render.js";
import { resolveCookieTarget } from "./cookies-shared.js";

/** Import a Netscape cookies.txt export (file read or TUI paste): parse,
 * preflight corrupt state, best-effort live sync, then fresh disk write last.
 * Paste is TUI-only and lossy at the editor boundary (trailing spaces trimmed);
 * imported cookies never lower existing `httpOnly`/`secure` on collision
 * (`liftSecurityAttributes`, dot-blind). The lift is import-scoped by design —
 * backend saves stay jar-authoritative. Notifies are counts/reason codes only —
 * never cookie names or values. */
export async function importCookies(
	ctx: ExtensionContext,
	arg: string | undefined,
): Promise<void> {
	// Preflight refusals share one contract: nothing happened. Post-sync
	// failures (unreadable state, save failure) deliberately never use this —
	// synced live contexts may already hold the imported cookies.
	const refuse = (msg: string) => {
		ctx.ui.notify(`${msg} Nothing was written.`, "warning");
	};
	const source =
		arg === undefined
			? await readPasteSource(ctx, usageLine(webSpec, "cookies/import"))
			: readFileSource(arg, ctx);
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
