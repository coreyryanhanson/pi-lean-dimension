/**
 * `/web` command composition — maps the pi-input spec handlers onto the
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
import {
	getRegisteredToolsets,
	toggleBatch,
	type BatchOp,
	type Toolset,
} from "pi-tool-masking";
import { WEB_TOGGLE_OPTIONS, webSpec } from "./core/web-spec.js";
import { createProfileHandlers } from "./browser-profile.js";
import { cookieHandlers } from "./browser-cookies.js";
import { handleInstallSubcommand } from "./browser-install.js";
import { handleStatusSubcommand } from "./browser-status.js";

export const WEB_TOOLSET_ID = "pi-lean-dimension.web";
export const LEARN_TOOLSET_ID = "pi-lean-dimension.web-learn";
// Portal names search's toolset id as a string constant; search imports
// nothing back.
const SEARCH_TOOLSET_ID = "pi-lean-dimension.search";

// Catch AllowlistModeError by name, never `instanceof` — the handle may come
// from a different library copy via the shared registry. Returns true when
// the toggle ran, false when it was refused (nothing changed).
function refuseOnAllowlist(
	ctx: ExtensionCommandContext,
	toggle: () => unknown,
): boolean {
	try {
		toggle();
		return true;
	} catch (err) {
		if ((err as { name?: string } | undefined)?.name === "AllowlistModeError") {
			ctx.ui.notify(
				"Focus mode (allowlist) is active — this toolset can't be toggled while focus is holding the line. Exit focus there first.",
				"warning",
			);
			return false;
		}
		throw err;
	}
}

/** toggleBatch throws on an explicit unregistered op — on a portal-only
 *  install the search id isn't registered, so filter it out. Only the search
 *  op can ever drop out; web and web-learn are registered by this factory. */
function registeredOps(ops: readonly BatchOp[]) {
	const registered = new Set(
		getRegisteredToolsets().map((entry) => entry.spec.id),
	);
	return ops.filter((op) => registered.has(op.id));
}

/** Run one /web batch. `ran` is false only when the allowlist refusal
 *  aborted the subcommand (nothing changed). `searchDelta` is the direction
 *  of the search delta the batch produced — "on" when a separately-disabled
 *  search was just switched back on, "off" when search was just disabled —
 *  and undefined when search didn't drift (already in desired state, or the
 *  op was filtered out on a portal-only install). */
function applyWebBatch(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	ops: readonly BatchOp[],
): { ran: boolean; searchDelta?: "on" | "off" | undefined } {
	let searchDelta: "on" | "off" | undefined;
	const ran = refuseOnAllowlist(ctx, () => {
		const hit = toggleBatch(pi, ctx.sessionManager, registeredOps(ops)).find(
			(r) => r.id === SEARCH_TOOLSET_ID,
		);
		searchDelta = hit ? (hit.enabled ? "on" : "off") : undefined;
	});
	return { ran, searchDelta };
}

interface WebHandlerDeps {
	pi: ExtensionAPI;
	webToolset: Toolset;
	learnToolset: Toolset;
	setConversationDefaultProfile: (
		profile: string,
		ctx: ExtensionCommandContext,
	) => void;
}

type ToggleVerb = "on" | "off" | "learn";

interface ToggleAction {
	ops: readonly BatchOp[];
	notify: string;
}

const SEARCH_NOTE = {
	on: " Search re-enabled.",
	off: " Search disabled.",
} as const;

const TOGGLE_ACTIONS = {
	// One batch = the whole web workflow: web on, search dragged along
	// unconditionally, and web-learn explicitly off — `requires` is one-way
	// (learn needs web), so enabling web does not clear learn on its own.
	on: {
		ops: [
			{ id: WEB_TOOLSET_ID, desired: true },
			{ id: SEARCH_TOOLSET_ID, desired: true },
			{ id: LEARN_TOOLSET_ID, desired: false },
		],
		notify: "🌐 Browser tools enabled. /web learn to make web-learn available.",
	},
	// web-learn's requires cascades web on; search co-activates
	// unconditionally (no drift required).
	learn: {
		ops: [
			{ id: LEARN_TOOLSET_ID, desired: true },
			{ id: SEARCH_TOOLSET_ID, desired: true },
		],
		notify:
			"📖 web-learn tool is now available. Agent will save/update guides when asked.",
	},
	// web-learn follows web off via its requires cascade inside the batch.
	off: {
		ops: [
			{ id: WEB_TOOLSET_ID, desired: false },
			{ id: SEARCH_TOOLSET_ID, desired: false },
		],
		notify: "🌐 Browser tools disabled. /web on to re-enable.",
	},
} as const satisfies Record<ToggleVerb, ToggleAction>;

/** Build the /web spec handlers. */
export function createWebHandlers({
	pi,
	webToolset,
	learnToolset,
	setConversationDefaultProfile,
}: WebHandlerDeps): Handlers<typeof webSpec, ExtensionCommandContext> {
	return {
		async toggle(ctx, input) {
			const verb = optionOf(input.args[0], { options: WEB_TOGGLE_OPTIONS });
			// optionOf widens to string; narrow to the handler's fixed verbs.
			if (verb !== "on" && verb !== "learn" && verb !== "off") return;
			const action = TOGGLE_ACTIONS[verb];
			const { ran, searchDelta } = applyWebBatch(pi, ctx, action.ops);
			if (!ran) return;
			ctx.ui.notify(
				action.notify + (searchDelta ? SEARCH_NOTE[searchDelta] : ""),
				"info",
			);
		},

		async status(ctx) {
			handleStatusSubcommand(
				ctx,
				webToolset.isEnabled(pi),
				learnToolset.isEnabled(pi),
			);
		},

		async install(ctx, input) {
			await handleInstallSubcommand(ctx, input);
		},

		...createProfileHandlers(setConversationDefaultProfile),
		...cookieHandlers,
	};
}

/** Route one raw `/web` line through the spec and notify non-run routes. */
export async function dispatchWebCommand(
	handlers: Handlers<typeof webSpec, ExtensionCommandContext>,
	raw: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const route = await dispatch(webSpec, handlers, ctx, raw);
	if (route.kind === "error" && route.reason === "reserved") {
		ctx.ui.notify(
			`That word is reserved by /web and can't be used as a value here. See: /${route.address} --help.`,
			route.level,
		);
		return;
	}
	if (route.kind !== "run") {
		ctx.ui.notify(renderRoute(webSpec, route), route.level);
	}
}
