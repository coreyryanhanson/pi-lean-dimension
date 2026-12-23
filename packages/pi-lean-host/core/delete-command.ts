/**
 * `/api delete <domain> [--guide=<shortName>]` — remove a guide directory and
 * invalidate the per-session guide-store cache so the next api-guide /
 * api-fetch call does not serve the removed guide.
 *
 * - `delete <domain>`                    — whole-domain delete (interactive confirm).
 * - `delete <domain> --guide=<shortName>` — delete one guide by shortName (no confirm).
 *
 * Whole-domain delete mirrors `/api secrets --delete` (interactive confirm);
 * single-guide delete mirrors `/api secrets --delete <domain> <secret>` (no
 * confirm). After the `rm -rf` of the directory, `invalidateCache()` drops the
 * stale entry so a shell-side removal is not served from cache.
 *
 * Always-available (runs in **on** mode), not learn-gated, and not refused by
 * the focus-mode guard — it writes no toolset state (peer of secrets/verify).
 *
 * The agent has NO delete surface: api-learn's collision/malformed errors
 * tell it to ask the human to run this command.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Flags } from "pi-input/command";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { API_FLAG_NAMES, stringFlag } from "./api-flags.js";
import {
	findGuidesByDomain,
	invalidateCache,
	getUserGuidesDir,
} from "./guide-store.js";
import { formatGuideListings } from "./guide-catalog.js";
import { pickGuide, pickGuideForCommand } from "./guide-picker.js";
import { guardSafeDomain } from "./command-args.js";

/**
 * Handle the `delete` rule of `/api`.
 *
 * @param args  Structured positional args (`[domain]`)
 * @param flags Resolved declared flags (`guide`)
 * @param ctx   The extension command context
 */
export async function handleDeleteSubcommand(
	args: readonly string[],
	flags: Flags,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const domain = args[0]!;
	const guideSelector = stringFlag(flags, API_FLAG_NAMES.guide);

	// Path-traversal guard before any filesystem access — the literal-dir
	// fallback below joins the domain into the guides dir.
	if (guardSafeDomain(ctx, domain) === undefined) return;

	const matches = findGuidesByDomain(domain);

	if (matches.length === 0) {
		const literalDir = join(getUserGuidesDir(), domain);
		if (guideSelector !== undefined) {
			ctx.ui.notify(
				`No guide named '${guideSelector}' for '${domain}'. ` +
					(existsSync(literalDir)
						? `Run /api delete ${domain} without --guide to remove the malformed guide directory.`
						: `Call api-guide({}) to list available guides, or api-learn({domain: "${domain}"}) to author one.`),
				"warning",
			);
			return;
		}
		// Literal-dir fallback: a malformed guide's `domains:` block is
		// unreadable, so findGuidesByDomain can't address it — but the
		// malformed catalog line shows its dirName. `/api delete <dirName>`
		// recovers it. Whole-domain delete (confirm) since the guide can't be
		// enumerated from it.
		if (existsSync(literalDir)) {
			await deleteDir(ctx, domain, true);
			return;
		}
		ctx.ui.notify(
			`No API guide for '${domain}'. ` +
				`Call api-guide({}) to list available guides, or api-learn({domain: "${domain}"}) to author one.`,
			"warning",
		);
		return;
	}

	// guide selector present → resolve by shortName (1 or N guides), no confirm.
	if (guideSelector) {
		const sel = await pickGuideForCommand(
			ctx,
			domain,
			guideSelector,
			matches,
			"/api delete",
		);
		if (!sel) return;
		await deleteDir(ctx, sel.dirName, false);
		return;
	}

	if (matches.length === 1) {
		// Whole-domain delete — interactive confirm.
		await deleteDir(ctx, matches[0]!.dirName, true);
		return;
	}

	// N guides, no selector → interactive pick (TUI) or the menu
	// fallback (headless/RPC/print or cancelled), nothing removed.
	const picked = await pickGuide(ctx, matches);
	if (!picked) {
		ctx.ui.notify(
			[
				`${matches.length} API guides for '${domain}':`,
				formatGuideListings(matches),
				`Call /api delete ${domain} --guide=<shortName> to delete one guide (no confirm).`,
			].join("\n"),
			"info",
		);
		return;
	}
	await deleteDir(ctx, picked.dirName, false);
}

/**
 * Remove one guide directory and invalidate the cache. `confirm` is true for
 * whole-domain deletes (interactive confirm, headless skips it — mirroring
 * `/api secrets --delete`) and false for single-guide deletes.
 */
async function deleteDir(
	ctx: ExtensionCommandContext,
	dirName: string,
	confirm: boolean,
): Promise<void> {
	const dir = join(getUserGuidesDir(), dirName);
	if (!existsSync(dir)) {
		ctx.ui.notify(
			`No guide directory '${dirName}' — nothing to delete.`,
			"warning",
		);
		return;
	}
	if (confirm && ctx.hasUI) {
		const ok = await ctx.ui.confirm(
			`Delete the API guide directory '${dirName}'?`,
			`This removes ${dir} and its contents (guide.md, helper.ts, verify.json).`,
		);
		if (!ok) {
			ctx.ui.notify("Cancelled — nothing deleted.", "info");
			return;
		}
	}
	rmSync(dir, { recursive: true, force: true });
	invalidateCache();
	ctx.ui.notify(
		`🗑 Deleted API guide '${dirName}'. ` +
			`Cache invalidated — the next api-guide catalog will no longer list it.`,
		"info",
	);
}
