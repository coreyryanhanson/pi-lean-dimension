/**
 * Browser Profile management.
 *
 * Provides profile listing, formatting, and the `/web profile` subcommand
 * handler. The conversation default is read from portal-state directly;
 * writes go through the setter callback, which bundles persistence and a
 * status-bar repaint owned by browser-toggle.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, statSync } from "node:fs";
import {
	profileFilePath,
	deleteProfileDir,
	pruneStaleSessionProfiles,
	isSessionProfile,
	sanitizeProfileName,
	profileExists,
	getProfileLabel,
	ensureProfileDir,
	listNamedProfiles,
} from "./core/shared/storage-state.js";
import { formatBytes } from "./core/shared/paths.js";
import {
	clearProfileState,
	sweepLiveJarsOnProfile,
	unreachableJarNotice,
	type SweepResult,
} from "./core/shared/live-jars.js";
import { getConversationDefaultProfile } from "./core/shared/portal-state.js";

/** Human-readable sweep summary for destructive profile commands. Cookies
 * are swept from every live jar on the profile; localStorage is not —
 * shortcut: live jars keep their localStorage, upgrade when BrowserPlugin
 * gains a storage-clearing method. */
function sweepNotice(sweep: SweepResult): string {
	const parts: string[] = [];
	if (sweep.cleared > 0) {
		parts.push(
			`Swept cookies from ${sweep.cleared} live session jar(s). ⚠ Those session(s) still hold localStorage — their next save will restore it (without cookies). Switch them to profile="none" for this to stick.`,
		);
	}
	if (sweep.failed > 0) {
		parts.push(
			`⚠ ${sweep.failed} live session jar(s) could not be swept — their next save may restore cookies and localStorage.`,
		);
	}
	const unreachableNotice = unreachableJarNotice(sweep.unreachable);
	if (unreachableNotice) parts.push(unreachableNotice);
	return parts.join(" ");
}

/** ⚠ only for real sweep hazards — localStorage restore (swept jars) or
 * failed sweeps; an unreachable-only report is neutral. */
function sweepSeverity(cleared: number, failed: number): "warning" | "info" {
	return cleared > 0 || failed > 0 ? "warning" : "info";
}

/** Shared failure framing for a post-sweep "all"-mode write failure: the
 * live jars are already empty while disk still holds the cleared state. */
const ALL_MODE_WRITE_HAZARD =
	"   The live jars are already empty, but the saved state on disk remains — the next save may restore cookies and localStorage.";

/** The `clear-all --confirm` execution: sweep + unlink each named profile's
 * saved state, then render one aggregated notice. */
async function clearAllProfileStates(
	ctx: ExtensionContext,
	profiles: { name: string }[],
): Promise<void> {
	let swept = 0;
	let failed = 0;
	let unreachable = 0;
	const failedWrites: string[] = [];
	for (const p of profiles) {
		const { sweep, write } = await clearProfileState(p.name, { mode: "all" });
		swept += sweep.cleared;
		failed += sweep.failed;
		unreachable += sweep.unreachable;
		if (write.status === "error") {
			failedWrites.push(`${p.name}: ${write.error}`);
		}
	}
	const notice = sweepNotice({ cleared: swept, failed, unreachable });
	if (failedWrites.length > 0) {
		ctx.ui.notify(
			[
				`Cleared ${profiles.length - failedWrites.length} of ${profiles.length} profile(s); some saved states could not be removed:`,
				...failedWrites.map((f) => `  - ${f}`),
				ALL_MODE_WRITE_HAZARD,
				notice,
			]
				.filter(Boolean)
				.join("\n"),
			"warning",
		);
		return;
	}
	ctx.ui.notify(
		`Cleared ${profiles.length} profile(s).${notice ? ` ${notice}` : ""}`,
		sweepSeverity(swept, failed),
	);
}

// ─── Profile helpers ─────────────────────────────────────────────

/**
 * One stat per profile state file: the human-readable size label plus the
 * raw byte count `formatProfileList` aggregates over session profiles.
 * `bytes` is undefined exactly when the label could not come from a stat
 * (including names that no longer sanitize, which render as "?").
 */
function stateSizeOf(profileName: string): {
	label: string;
	bytes?: number | undefined;
} {
	try {
		const path = profileFilePath(profileName);
		if (!existsSync(path)) return { label: "no state" };
		const bytes = statSync(path).size;
		if (bytes === 0) return { label: "empty" };
		return { label: formatBytes(bytes), bytes };
	} catch {
		return { label: "?" };
	}
}

/**
 * List all profiles found on disk.
 * Returns an array of { name, stateSize, bytes } objects. `bytes` is the
 * raw state-file size when it could be read, undefined otherwise (used to
 * aggregate session-profile sizes in formatProfileList).
 */
export function listProfiles(): Array<{
	name: string;
	stateSize: string;
	bytes?: number | undefined;
}> {
	return listNamedProfiles({ includeSession: true }).map((name) => {
		const { label, bytes } = stateSizeOf(name);
		return { name, stateSize: label, bytes };
	});
}

/**
 * Format a profile list as a human-readable string.
 *
 * Session profiles (`_session-*`) are aggregated into a single summary line
 * with count and total size — they render identically via getProfileLabel
 * and no subcommand can act on them individually (only prune, which lists
 * its own names), so per-line entries carry no actionable information.
 */
export function formatProfileList(
	profiles: ReturnType<typeof listProfiles>,
): string {
	if (profiles.length === 0) {
		return "No profiles found on disk.";
	}
	const named = profiles.filter((p) => !isSessionProfile(p.name));
	const sessions = profiles.filter((p) => isSessionProfile(p.name));
	const header = sessions.length
		? `Profiles (${named.length} named + ${sessions.length} session):`
		: `Profiles (${named.length}):`;
	const lines = [header];
	for (const p of named) {
		lines.push(`  ${getProfileLabel(p.name)}  (${p.stateSize})`);
	}
	if (sessions.length > 0) {
		const total = sessions.reduce((sum, p) => sum + (p.bytes ?? 0), 0);
		const size = total > 0 ? `${formatBytes(total)} total` : "no state";
		const noun = sessions.length === 1 ? "conversation" : "conversations";
		lines.push(`  session 📋  (${sessions.length} ${noun}, ${size})`);
	}
	return lines.join("\n");
}

// ─── Profile subcommand handler ──────────────────────────────────

/**
 * Sanitize a profile name, notifying the user on failure.
 *
 * Session profiles (`_session-*`) are managed internally — they materialize
 * at save time and are removed by prune — so they are refused here for every
 * subcommand, with a per-subcommand hint on what to do instead.
 */
function sanitizeOrNotify(
	ctx: ExtensionContext,
	name: string,
	sessionHint = 'Use profile="session" instead.',
): boolean {
	if (isSessionProfile(name)) {
		ctx.ui.notify(
			`'${name}' is a session profile. ${sessionHint}`,
			"warning",
		);
		return false;
	}
	try {
		sanitizeProfileName(name);
		return true;
	} catch (err) {
		ctx.ui.notify(
			err instanceof Error ? err.message : String(err),
			"warning",
		);
		return false;
	}
}

/**
 * Handle the `/web profile` subcommand.
 *
 * The conversation default is read from portal-state at entry (before the
 * command can change it), and written back through the `setConversationDefaultProfile`
 * callback — which bundles the state write with persistence and a status-bar
 * repaint owned by browser-toggle.
 *
 * @param sub     The sub-command text after "profile" (e.g. "", "list", "create shopping")
 * @param ctx     The extension context (for UI notifications)
 * @param setConversationDefaultProfile  Callback setter — accepts "none" or a profile name
 */
export async function handleProfileSubcommand(
	sub: string,
	ctx: ExtensionContext,
	setConversationDefaultProfile: (profile: string) => void,
): Promise<void> {
	// Snapshot the pre-command default at entry: `delete` uses it to detect
	// that it removed the conversation's default.
	const defaultAtEntry = getConversationDefaultProfile();
	// Keywords are case-insensitive; profile-name payloads keep their case.
	const kw = sub.toLowerCase();
	// --- list (default) ---
	if (kw === "" || kw === "list") {
		const profiles = listProfiles();
		const formatted = formatProfileList(profiles);
		ctx.ui.notify(formatted, "info");

		// --- mode switches (special keywords) ---
	} else if (kw === "none") {
		setConversationDefaultProfile("none");
		ctx.ui.notify(
			"Default profile set to 'none' (ephemeral, no persistence).",
			"info",
		);
	} else if (kw === "session") {
		setConversationDefaultProfile("session");
		ctx.ui.notify(
			"Default profile set to 'session' (persists for this conversation).",
			"info",
		);

		// --- create <name> ---
	} else if (kw === "create" || kw.startsWith("create ")) {
		const name = sub === "create" ? "" : sub.slice("create ".length).trim();
		if (!name) {
			ctx.ui.notify(
				"Usage: /web profile create <name>\n" +
					"  Profile names must be alphanumeric, hyphens, and underscores only.\n" +
					"  Reserved names: none, session, create, list, clear, clear-all, delete, prune.",
				"warning",
			);
			return;
		}
		if (!sanitizeOrNotify(ctx, name)) return;
		try {
			ensureProfileDir(name);
			ctx.ui.notify(
				`Created profile '${name}'. Use browser-navigate profile="${name}" to start.`,
				"info",
			);
		} catch (err) {
			ctx.ui.notify(
				`Failed to create profile '${name}': ${err instanceof Error ? err.message : String(err)}`,
				"warning",
			);
		}

		// --- prune [--confirm] ---
	} else if (kw === "prune" || kw === "prune --confirm") {
		const result = pruneStaleSessionProfiles();
		if (result.pruned.length === 0) {
			ctx.ui.notify("No stale session profiles to prune.", "info");
			return;
		}
		if (kw === "prune") {
			ctx.ui.notify(
				`Found ${result.pruned.length} stale session profile(s): ${result.pruned.join(", ")}\n` +
					`  Run /web profile prune --confirm to delete.`,
				"warning",
			);
		} else {
			ctx.ui.notify(
				`Pruned ${result.pruned.length} stale session profile(s).`,
				"info",
			);
		}

		// --- delete <name> ---
	} else if (kw === "delete" || kw.startsWith("delete ")) {
		const name = sub === "delete" ? "" : sub.slice("delete ".length).trim();
		if (!name) {
			ctx.ui.notify(
				"Usage: /web profile delete <name> — provide a profile name.",
				"warning",
			);
			return;
		}
		if (!sanitizeOrNotify(ctx, name, "Use /web profile prune to remove stale session profiles.")) {
			return;
		}
		if (!profileExists(name)) {
			ctx.ui.notify(
				`Profile '${name}' does not exist. Nothing to delete.`,
				"info",
			);
			return;
		}
		try {
			const sweep = await sweepLiveJarsOnProfile(name);
			deleteProfileDir(name);
			const resetDefault = defaultAtEntry === name;
			if (resetDefault) setConversationDefaultProfile("session");
			const notice = sweepNotice(sweep);
			// A swept live session still saves (localStorage, no cookies), and
			// saveStorageState re-materializes the deleted directory.
			const recreate =
				sweep.cleared + sweep.failed > 0
					? " Live session(s) on this profile will recreate the directory on their next save (localStorage restored, cookies not)."
					: "";
			ctx.ui.notify(
				`Deleted profile '${name}'.${resetDefault ? " Conversation default reset to 'session'." : ""}${notice ? ` ${notice}` : ""}${recreate}`,
				sweepSeverity(sweep.cleared, sweep.failed),
			);
		} catch (err) {
			ctx.ui.notify(
				`Failed to delete profile '${name}': ${err instanceof Error ? err.message : String(err)}`,
				"warning",
			);
			return;
		}

		// --- clear <name> ---
	} else if (kw === "clear" || kw.startsWith("clear ")) {
		const name = sub === "clear" ? "" : sub.slice("clear ".length).trim();
		if (!name) {
			ctx.ui.notify(
				"Usage: /web profile clear <name> — provide a profile name.",
				"warning",
			);
			return;
		}
		if (
			!sanitizeOrNotify(ctx, name, "Use /web profile prune to remove stale session profiles.")
		) {
			return;
		}
		const path = profileFilePath(name);
		if (!existsSync(path)) {
			ctx.ui.notify(
				`Profile '${name}' has no saved state. Nothing to clear.`,
				"info",
			);
			return;
		}
		const { sweep, write } = await clearProfileState(name, { mode: "all" });
		const notice = sweepNotice(sweep);
		if (write.status === "error") {
			ctx.ui.notify(
				[
					`Failed to clear profile '${name}' state: ${write.error}.`,
					ALL_MODE_WRITE_HAZARD,
					notice,
				]
					.filter(Boolean)
					.join("\n"),
				"warning",
			);
			return;
		}
		ctx.ui.notify(
			`Cleared profile '${name}' state.${notice ? ` ${notice}` : ""}`,
			sweepSeverity(sweep.cleared, sweep.failed),
		);

		// --- clear-all [--confirm] ---
	} else if (kw === "clear-all" || kw === "clear-all --confirm") {
		// Session profiles are GC'd by prune, never bulk-cleared here.
		const profiles = listProfiles().filter((p) => !isSessionProfile(p.name));
		if (profiles.length === 0) {
			ctx.ui.notify(
				"No profiles to clear. (Stale session profiles: /web profile prune.)",
				"info",
			);
			return;
		}
		if (kw === "clear-all") {
			const names = profiles.map((p) => p.name).join(", ");
			ctx.ui.notify(
				`⚠ This will clear ALL profile states: ${names}\n` +
					`  Run /web profile clear-all --confirm to proceed.`,
				"warning",
			);
		} else {
			await clearAllProfileStates(ctx, profiles);
		}

		// --- unknown ---
	} else if (sub.includes(" ")) {
		ctx.ui.notify(
			`Unknown profile sub-command: "${sub}". ` +
				`Usage: /web profile [list|create <name>|<name>|none|session|clear <name>|clear-all [--confirm]|delete <name>|prune [--confirm]]`,
			"warning",
		);
	} else {
		// --- switch to existing named profile ---
		// Ordered last: specific subcommands above win by matching first. A
		// single word is tried as a profile switch; sanitize first so invalid
		// names report "Invalid profile name" rather than the generic
		// missing-profile message.
		if (!sanitizeOrNotify(ctx, sub)) return;
		if (!profileExists(sub)) {
			ctx.ui.notify(
				`Profile '${sub}' does not exist.\n` +
					`  Create it first with /web profile create ${sub}`,
				"warning",
			);
			return;
		}
		setConversationDefaultProfile(sub);
		ctx.ui.notify(
			`Default profile set to '${sub}' (shared across tasks).`,
			"info",
		);
	}
}
