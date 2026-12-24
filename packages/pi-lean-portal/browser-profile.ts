/**
 * Browser Profile management.
 *
 * Provides profile listing, formatting, and the `/web profile` handlers.
 * The conversation default is read from portal-state directly;
 * writes go through the setter callback, which bundles persistence and a
 * status-bar repaint owned by browser-toggle.
 */

import type {
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	optionOf,
	type CommandPaths,
	type HandlerInput,
	type Handlers,
} from "pi-input/command";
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
	type SweepResult,
} from "./core/live-jars.js";
import {
	ALL_MODE_WRITE_HAZARD,
	unreachableJarNotice,
} from "./cookie-render.js";
import { getConversationDefaultProfile } from "./core/shared/portal-state.js";
import { errMessage } from "./core/shared/errors.js";
import { WEB_WORDS as W } from "./core/web-words.js";
import {
	WEB_BULK_OPTIONS,
	WEB_MUTATE_OPTIONS,
	WEB_SWITCH_OPTIONS,
	type webSpec,
} from "./core/web-spec.js";

type ProfilePath = Extract<CommandPaths<typeof webSpec>, `profile/${string}`>;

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
		try {
			const { sweep, write } = await clearProfileState(p.name, { mode: "all" });
			swept += sweep.cleared;
			failed += sweep.failed;
			unreachable += sweep.unreachable;
			if (write.status === "error") {
				failedWrites.push(`${p.name}: ${write.error}`);
			}
		} catch (err) {
			failedWrites.push(`${p.name}: ${errMessage(err)}`);
		}
	}
	const notice = sweepNotice({ cleared: swept, failed, unreachable });
	if (failedWrites.length > 0) {
		ctx.ui.notify(
			[
				`Cleared ${profiles.length - failedWrites.length} of ${profiles.length} profile(s); some saved states could not be removed:`,
				...failedWrites.map((f) => `  - ${f}`),
				`   ${ALL_MODE_WRITE_HAZARD}`,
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
 * (including names that fail validation, which render as "?").
 */
function stateSizeOf(profileName: string): {
	label: string;
	bytes?: number | undefined;
} {
	try {
		const path = profileFilePath(profileName);
		if (!existsSync(path)) return { label: "no state" };
		const bytes = statSync(path).size;
		if (bytes === 0) return { label: "empty", bytes: 0 };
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
		ctx.ui.notify(`'${name}' is a session profile. ${sessionHint}`, "warning");
		return false;
	}
	try {
		sanitizeProfileName(name);
		return true;
	} catch (err) {
		ctx.ui.notify(errMessage(err), "warning");
		return false;
	}
}

/**
 * Build the `/web profile` leaf handlers. The conversation default is written
 * through `setConversationDefaultProfile`, which bundles state persistence
 * and status-bar repaint in browser-toggle.
 */
export function createProfileHandlers(
	setConversationDefaultProfile: (
		profile: string,
		ctx: ExtensionCommandContext,
	) => void,
) {
	return {
		"profile/list": async (ctx: ExtensionCommandContext) => {
			const profiles = listProfiles();
			const formatted = formatProfileList(profiles);
			ctx.ui.notify(formatted, "info");
		},

		"profile/mutate": async (
			ctx: ExtensionCommandContext,
			input: HandlerInput<"profile/mutate">,
		) => {
			const verb = optionOf(input.args[0], { options: WEB_MUTATE_OPTIONS });
			const name = input.args[1] ?? "";
			if (verb === "create") {
				if (!sanitizeOrNotify(ctx, name)) return;
				try {
					ensureProfileDir(name);
					ctx.ui.notify(
						`Created profile '${name}'. Use browser-navigate profile="${name}" to start.`,
						"info",
					);
				} catch (err) {
					ctx.ui.notify(
						`Failed to create profile '${name}': ${errMessage(err)}`,
						"warning",
					);
				}
				return;
			}
			if (verb === "delete") {
				// Snapshot before any await: `delete` uses it to detect that it
				// removed the conversation's default.
				const defaultAtEntry = getConversationDefaultProfile();
				if (
					!sanitizeOrNotify(
						ctx,
						name,
						"Use /web profile prune to remove stale session profiles.",
					)
				) {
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
					if (resetDefault) setConversationDefaultProfile(W.session, ctx);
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
						`Failed to delete profile '${name}': ${errMessage(err)}`,
						"warning",
					);
				}
				return;
			}
			if (verb === "clear") {
				if (
					!sanitizeOrNotify(
						ctx,
						name,
						"Use /web profile prune to remove stale session profiles.",
					)
				) {
					return;
				}
				const file = profileFilePath(name);
				if (!existsSync(file)) {
					ctx.ui.notify(
						`Profile '${name}' has no saved state. Nothing to clear.`,
						"info",
					);
					return;
				}
				const { sweep, write } = await clearProfileState(name, {
					mode: "all",
				});
				const notice = sweepNotice(sweep);
				if (write.status === "error") {
					ctx.ui.notify(
						[
							`Failed to clear profile '${name}' state: ${write.error}.`,
							`   ${ALL_MODE_WRITE_HAZARD}`,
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
			}
		},

		"profile/bulk": async (
			ctx: ExtensionCommandContext,
			input: HandlerInput<"profile/bulk">,
		) => {
			const verb = optionOf(input.args[0], { options: WEB_BULK_OPTIONS });
			const confirm = input.flags.get("confirm") === true;
			if (verb === "prune") {
				const result = pruneStaleSessionProfiles({ dryRun: !confirm });
				if (result.pruned.length === 0) {
					ctx.ui.notify("No stale session profiles to prune.", "info");
					return;
				}
				if (!confirm) {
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
				return;
			}
			if (verb === "clear-all") {
				// Session profiles are GC'd by prune, never bulk-cleared here.
				const profiles = listProfiles().filter(
					(p) => !isSessionProfile(p.name),
				);
				if (profiles.length === 0) {
					ctx.ui.notify(
						"No profiles to clear. (Stale session profiles: /web profile prune.)",
						"info",
					);
					return;
				}
				if (!confirm) {
					const names = profiles.map((p) => p.name).join(", ");
					ctx.ui.notify(
						`⚠ This will clear ALL profile states: ${names}\n` +
							`  Run /web profile clear-all --confirm to proceed.`,
						"warning",
					);
				} else {
					await clearAllProfileStates(ctx, profiles);
				}
			}
		},

		"profile/switch": async (
			ctx: ExtensionCommandContext,
			input: HandlerInput<"profile/switch">,
		) => {
			const name = input.args[0] ?? "";
			const mode = optionOf(name, { options: WEB_SWITCH_OPTIONS });
			if (mode === W.none) {
				setConversationDefaultProfile(W.none, ctx);
				ctx.ui.notify(
					"Default profile set to 'none' (ephemeral, no persistence).",
					"info",
				);
				return;
			}
			if (mode === W.session) {
				setConversationDefaultProfile(W.session, ctx);
				ctx.ui.notify(
					"Default profile set to 'session' (persists for this conversation).",
					"info",
				);
				return;
			}
			if (!sanitizeOrNotify(ctx, name)) return;
			if (!profileExists(name)) {
				ctx.ui.notify(
					`Profile '${name}' does not exist.\n` +
						`  Create it first with /web profile create ${name}`,
					"warning",
				);
				return;
			}
			setConversationDefaultProfile(name, ctx);
			ctx.ui.notify(
				`Default profile set to '${name}' (shared across tasks).`,
				"info",
			);
		},
	} satisfies Pick<
		Handlers<typeof webSpec, ExtensionCommandContext>,
		ProfilePath
	>;
}
