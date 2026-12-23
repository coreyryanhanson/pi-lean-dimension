/**
 * `/api helpers [dirName]` — list and read local user helpers.
 *
 * Visibility-only read command. Authoring is via `api-learn` in learn mode
 * (or hand-editing the helper file).
 *
 * Mirrors `/web cookies list` / `/web profile` in portal.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	getAllHelpers,
	readHelperSource,
	getDisabledHelperDomains,
} from "./local-helpers.js";
import { guardSafeDomain } from "./command-args.js";

/**
 * Handle the `helpers` rule of `/api`.
 *
 * @param args  Structured positional args (`[dirName]` when supplied)
 * @param ctx   The extension command context
 */
export async function handleHelpersSubcommand(
	args: readonly string[],
	ctx: ExtensionCommandContext,
): Promise<void> {
	const dirName = args[0];

	if (!dirName) {
		// ── List all helpers ────────────────────────────────────
		const all = getAllHelpers();
		const disabled = getDisabledHelperDomains();
		const disabledSet = new Set(disabled);

		if (all.length === 0) {
			ctx.ui.notify(
				"No local helpers found. Helpers live alongside their guide: " +
					`api-guides/<dirName>/helper.ts.\n\n` +
					"Scaffold a starter helper via api-scaffold({domain, helper: true}) (writes to the staged /tmp dir), " +
					"uncomment the export you need, and save via api-learn({domain, dir}).",
				"info",
			);
			return;
		}

		const lines: string[] = [`Found ${all.length} helper(s):`, ""];

		for (const name of all) {
			if (disabledSet.has(name)) {
				lines.push(`  ⚠ ${name}  (disabled — errored this session)`);
			} else {
				lines.push(`  · ${name}`);
			}
		}

		lines.push(
			"",
			"Call /api helpers <dirName> to view a helper's source.",
			"Call api-learn({domain, dir}) to author or update a guide (and its helper).",
		);

		ctx.ui.notify(lines.join("\n"), "info");
		return;
	}

	// ── Show single helper source ───────────────────────────────
	if (guardSafeDomain(ctx, dirName) === undefined) return;
	const source = readHelperSource(dirName);
	if (source === null) {
		const all = getAllHelpers();
		const known =
			all.length > 0
				? ` Known helpers: ${all.join(", ")}.`
				: " No helpers found.";
		ctx.ui.notify(
			`No helper for '${dirName}'.${known}\n\n` +
				`Helpers live alongside guides at api-guides/<dirName>/helper.ts.\n` +
				"Scaffold one via api-scaffold({domain, helper: true}), then save via api-learn({domain, dir}).",
			"warning",
		);
		return;
	}

	const lines: string[] = [
		`📋 Helper: ${dirName}.ts`,
		"",
		"```typescript",
		source,
		"```",
		"",
		"Helper contract:",
		"  (params: Record<string, unknown>, ctx: { operation: string; domain: string })",
		"    => Record<string, unknown> | Promise<Record<string, unknown>>",
		"",
		"The helper is a synchronous-pure or fully-awaited pre-call transform.",
		"No background work — setTimeout/setInterval/process.on callbacks",
		"escape as uncaughtException and cannot be caught.",
	];

	ctx.ui.notify(lines.join("\n"), "info");
}
