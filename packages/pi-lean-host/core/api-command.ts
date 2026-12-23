/**
 * `/api` command composition — maps the pi-input spec handlers onto the
 * per-family command implementations.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
	dispatch,
	optionOf,
	renderRoute,
	type Handlers,
} from "pi-input/command";
import type { Toolset } from "pi-tool-masking";
import { apiCommand, API_TOGGLE_OPTIONS } from "./api-spec.js";
import { handleHelpersSubcommand } from "./helpers-command.js";
import { handleSecretsSubcommand } from "./secrets-command.js";
import { oauthGuideHandlers } from "./oauth-command.js";
import { oauthInitHandlers } from "./oauth-init.js";
import { handleVerifySubcommand } from "./verify-command.js";
import { handleDeleteSubcommand } from "./delete-command.js";
import { handleBootstrapOauth } from "./bootstrap-command.js";
import { loadAllGuides } from "./guide-store.js";
import { getAllHelpers, getDisabledHelperDomains } from "./local-helpers.js";

// Catch AllowlistModeError by name, never `instanceof` — the handle may come
// from a different library copy via the shared registry. Returns true when
// the toggle ran, false when it was refused (nothing changed).
function refuseOnAllowlist(
	ctx: ExtensionCommandContext,
	toggle: () => unknown,
	message = "Focus mode (allowlist) is active — this toolset can't be toggled while focus is holding the line. Exit focus there first.",
): boolean {
	try {
		toggle();
		return true;
	} catch (err) {
		if ((err as { name?: string } | undefined)?.name === "AllowlistModeError") {
			ctx.ui.notify(message, "warning");
			return false;
		}
		throw err;
	}
}

// ---- /api status command ------------------------------------------

function handleStatusSubcommand(
	apiOn: boolean,
	learnOn: boolean,
	learnToolNames: string,
	ctx: ExtensionCommandContext,
): void {
	let state: string;
	if (apiOn) {
		state = learnOn ? "learn" : "on";
	} else {
		state = "off";
	}
	const learnFlag = learnOn ? `✅ on (${learnToolNames} available)` : "❌ off";

	const allGuides = loadAllGuides();
	const guideCount = Object.keys(allGuides.guides).length;
	const domainList = Object.values(allGuides.guides)
		.flatMap((g) => g.domains ?? [])
		.filter(Boolean);
	const uniqueDomains = [...new Set(domainList)];

	const helpers = getAllHelpers();
	const disabled = getDisabledHelperDomains();

	const lines: string[] = [
		`📡 API status`,
		`  State: ${state}`,
		`  Learn: ${learnFlag}`,
		``,
		`  Guides: ${guideCount} active`,
	];

	if (uniqueDomains.length > 0) {
		lines.push(`  Domains: ${uniqueDomains.join(", ")}`);
	} else {
		lines.push(`  Domains: (none — write a guide via api-learn)`);
	}

	lines.push(`  Helpers: ${helpers.length} present`);
	if (disabled.length > 0) {
		lines.push(`  ⚠ Disabled: ${disabled.join(", ")}`);
	}
	if (helpers.length > 0) {
		lines.push(`  Run /api helpers to list them.`);
	}

	ctx.ui.notify(lines.join("\n"), "info");
}

interface ApiHandlerDeps {
	pi: ExtensionAPI;
	apiToolset: Toolset;
	learnToolset: Toolset;
	learnToolNames: string;
}

/** Build the /api spec handlers; exported so tests share the production map. */
export function createApiHandlers({
	pi,
	apiToolset,
	learnToolset,
	learnToolNames,
}: ApiHandlerDeps): Handlers<typeof apiCommand, ExtensionCommandContext> {
	return {
		async toggle(ctx, input) {
			// Focus-mode handling: allowlist refusals are caught by
			// refuseOnAllowlist — a caught AllowlistModeError means "refused,
			// nothing changed".
			switch (optionOf(input.args[0], { options: API_TOGGLE_OPTIONS })) {
				case "on": {
					if (
						!refuseOnAllowlist(ctx, () => {
							apiToolset.enable(pi, ctx.sessionManager);
							learnToolset.disable(pi, ctx.sessionManager);
						})
					)
						return;
					ctx.ui.notify(
						`📡 API tools enabled. /api learn to make ${learnToolNames} available.`,
						"info",
					);
					return;
				}

				case "off": {
					if (
						!refuseOnAllowlist(
							ctx,
							() => apiToolset.disable(pi, ctx.sessionManager), // cascades learn off via requires
						)
					)
						return;
					ctx.ui.notify("📡 API tools disabled. /api on to re-enable.", "info");
					return;
				}

				case "learn": {
					if (
						!refuseOnAllowlist(
							ctx,
							() => learnToolset.enable(pi, ctx.sessionManager), // cascades api on via requires
						)
					)
						return;
					ctx.ui.notify(
						`📖 ${learnToolNames} tools are now available. ` +
							"Agent will discover shapes and save/update guides when asked.",
						"info",
					);
					return;
				}

				default:
					return;
			}
		},

		async status(ctx) {
			handleStatusSubcommand(
				apiToolset.isEnabled(pi),
				learnToolset.isEnabled(pi),
				learnToolNames,
				ctx,
			);
		},

		// Peer commands (helpers, secrets, verify, delete, oauth) read or write
		// stores/guides but never actuate a toolset, so the focus-mode guard
		// does not apply.
		async helpers(ctx, input) {
			await handleHelpersSubcommand(input.args, ctx);
		},

		async secrets(ctx, input) {
			await handleSecretsSubcommand(input.args, input.flags, ctx);
		},

		async verify(ctx, input) {
			await handleVerifySubcommand(input.args, input.flags, ctx);
		},

		async delete(ctx, input) {
			await handleDeleteSubcommand(input.args, input.flags, ctx);
		},

		...oauthGuideHandlers,
		...oauthInitHandlers,

		async "bootstrap/oauth"(ctx, input) {
			// Writes toolset state (learn flip) only when learn was off, so the
			// focus-mode guard is enforced INSIDE the handler, scoped to the flip.
			await handleBootstrapOauth(
				input.args[0] ?? "",
				input.args[1] ?? "",
				{
					learnEnabled: () => learnToolset.isEnabled(pi),
					enableLearn: () =>
						refuseOnAllowlist(
							ctx,
							() => learnToolset.enable(pi, ctx.sessionManager), // cascades api on via requires
							"Focus mode (allowlist) is active — bootstrap needs to enable learn mode, which can't be toggled while focus is holding the line. Exit focus there first.",
						),
				},
				pi,
				ctx,
			);
		},
	};
}

/** Route one raw `/api` line through the spec and notify non-run routes. */
export async function dispatchApiCommand(
	handlers: Handlers<typeof apiCommand, ExtensionCommandContext>,
	raw: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const route = await dispatch(apiCommand, handlers, ctx, raw);
	if (route.kind !== "run") {
		ctx.ui.notify(renderRoute(apiCommand, route), route.level);
	}
}
