import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { updateFooterStatus } from "./core/footer-status.js";
import {
	defineToolset,
	toggleBatch,
	getRegisteredToolsets,
	TOOLSET_EVENTS,
} from "pi-tool-masking";
import type { ToolsetSpec, BatchOp } from "pi-tool-masking";
import {
	setConversationDefaultProfile,
	setLearnState,
	setToggleState,
	getLastCtx,
	setLastCtx,
} from "./core/shared/portal-state.js";

// Catch AllowlistModeError by name, never `instanceof` — the handle may come
// from a different library copy via the shared registry. Returns true when
// the toggle ran, false when it was refused (nothing changed).
function refuseOnAllowlist(
	ctx: ExtensionContext,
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

// ---- Toolset specs -----------------------------------------------

const WEB_TOOLSET_ID = "pi-lean-dimension.web";
const LEARN_TOOLSET_ID = "pi-lean-dimension.web-learn";
// Portal names search's toolset id as a string constant; search imports
// nothing back (see /web handler below).
const SEARCH_TOOLSET_ID = "pi-lean-dimension.search";

const PORTAL_WEB_SPEC: ToolsetSpec = {
	id: WEB_TOOLSET_ID,
	names: new Set([
		"web-fetch",
		"browser-navigate",
		"browser-snapshot",
		"browser-click",
		"browser-type",
		"browser-scroll",
		"browser-back",
		"browser-press",
		"browser-console",
		"browser-inspect",
		"web-guide",
	]),
	persistKey: "toolset-state:pi-lean-dimension.web",
};

const PORTAL_LEARN_SPEC: ToolsetSpec = {
	id: LEARN_TOOLSET_ID,
	names: new Set(["web-learn"]),
	persistKey: "toolset-state:pi-lean-dimension.web-learn",
	defaultEnabled: false,
	requires: ["pi-lean-dimension.web"],
};

// ---- Conversation-scoped default profile -------------------------

// The cached toggle/learn flags and the profile value itself live in
// core/shared/portal-state.ts, keeping the module graph acyclic.

const PROFILE_PERSIST_KEY = "portal-conversation-state";

interface ProfileState {
	defaultProfile: string;
}

function persistProfile(pi: ExtensionAPI, profile: string): void {
	pi.appendEntry<ProfileState>(PROFILE_PERSIST_KEY, {
		defaultProfile: profile,
	});
}

function restoreProfile(_pi: ExtensionAPI, ctx: ExtensionContext): void {
	// Start clean: a branch with no profile entry must not inherit the
	// previous conversation's default.
	setConversationDefaultProfile(undefined);
	// getBranch() is chronological root→leaf, so keep walking and the last
	// entry wins (newest /web profile choice on /reload, /resume, /tree).
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === PROFILE_PERSIST_KEY) {
			const data = entry.data as Record<string, unknown> | undefined;
			if (data && typeof data.defaultProfile === "string") {
				setConversationDefaultProfile(data.defaultProfile);
			}
		}
	}
}

/**
 * Reset cached module state to defaults.
 *
 * Called from index.ts on re-entry (pi reuses the cached module factory,
 * e.g. during /resume) and from tests.
 */
export function resetToggleModuleState(): void {
	setToggleState(true);
	setLearnState(false);
	setConversationDefaultProfile(undefined);
}

// ---- /web batch ops ----------------------------------------------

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
	ctx: ExtensionContext,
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

// ---- Toggle initializer ------------------------------------------

// Unsubscribers for the glyph-sync listeners — pi re-invokes the factory
// per load pass, so drain the previous pair before re-registering.
let _offSync: (() => void)[] = [];

export default function initBrowserToggle(pi: ExtensionAPI) {
	for (const off of _offSync) off();
	_offSync = [];
	// Settings-based toolset defaults (`toolsetDefaults` tier) are read by
	// pi-tool-masking itself inside defineToolset/restore — pass the packaged
	// spec straight through.
	const webToolset = defineToolset(pi, PORTAL_WEB_SPEC);
	const learnToolset = defineToolset(pi, PORTAL_LEARN_SPEC);

	// ── Keep cached state in sync with library events ─────────
	// Re-render the status bar on every change/restore so external callers
	// (e.g. pi-tbox's `/tbox all off`) keep the slot in sync — the cached
	// flags alone don't update the status bar.
	const syncCachedState = () => {
		setToggleState(webToolset.isEnabled(pi));
		setLearnState(learnToolset.isEnabled(pi));
		const ctx = getLastCtx();
		if (ctx) {
			updateFooterStatus(ctx);
		}
	};

	_offSync = [
		pi.events.on(TOOLSET_EVENTS.changed, syncCachedState),
		pi.events.on(TOOLSET_EVENTS.restored, syncCachedState),
	];

	// ── /web command ──────────────────────────────────────────
	pi.registerCommand("web", {
		description:
			"Enable/disable browser automation tools. " +
			"Usage: /web on | off | learn | profile | cookies | install | status",
		handler: async (args, ctx) => {
			const raw = args.trim();
			const sep = raw.search(/\s/);
			const verb = sep < 0 ? raw : raw.slice(0, sep);
			const sub = sep < 0 ? "" : raw.slice(sep).trim();
			// on/learn/off/status take no arguments: trailing tokens are a
			// misfire, not payload — routed to the unknown-subcommand renderer.
			const noArgJunk =
				["on", "learn", "off", "status"].includes(verb) && sub !== "";

			switch (noArgJunk ? "" : verb) {
				case "on": {
					// One batch = the whole web workflow: web on, search dragged
					// along unconditionally, learn explicitly off — the requires
					// cascade does not imply it.
					const { ran, searchDelta } = applyWebBatch(pi, ctx, [
						{ id: WEB_TOOLSET_ID, desired: true },
						{ id: SEARCH_TOOLSET_ID, desired: true },
						{ id: LEARN_TOOLSET_ID, desired: false },
					]);
					if (!ran) return;
					ctx.ui.notify(
						"🌐 Browser tools enabled. /web learn to make web-learn available." +
							(searchDelta === "on" ? " Search re-enabled." : ""),
						"info",
					);
					return;
				}
				case "learn": {
					// web-learn's requires cascades web on; search co-activates
					// unconditionally (no drift required).
					const { ran, searchDelta } = applyWebBatch(pi, ctx, [
						{ id: LEARN_TOOLSET_ID, desired: true },
						{ id: SEARCH_TOOLSET_ID, desired: true },
					]);
					if (!ran) return;
					ctx.ui.notify(
						"📖 web-learn tool is now available. Agent will save/update guides when asked." +
							(searchDelta === "on" ? " Search re-enabled." : ""),
						"info",
					);
					return;
				}
				case "off": {
					// web-learn follows web off via its requires cascade inside
					// the batch.
					const { ran, searchDelta } = applyWebBatch(pi, ctx, [
						{ id: WEB_TOOLSET_ID, desired: false },
						{ id: SEARCH_TOOLSET_ID, desired: false },
					]);
					if (!ran) return;
					ctx.ui.notify(
						"🌐 Browser tools disabled. /web on to re-enable." +
							(searchDelta === "off" ? " Search disabled." : ""),
						"info",
					);
					return;
				}
				case "profile": {
					const { handleProfileSubcommand } =
						await import("./browser-profile.js");
					await handleProfileSubcommand(sub, ctx, (profile: string) => {
						// "none" round-trips as a value so a settings default can't
						// silently override an explicit /web profile none.
						setConversationDefaultProfile(profile);
						persistProfile(pi, profile);
						// Repaint the status bar's profile component with this
						// handler's live ctx — not getLastCtx(), which can hold a
						// stale prior session's ctx across teardown / /resume.
						updateFooterStatus(ctx);
					});
					return;
				}
				case "cookies": {
					const { handleCookiesSubcommand } =
						await import("./browser-cookies.js");
					await handleCookiesSubcommand(sub, ctx);
					return;
				}
				case "install": {
					const { handleInstallSubcommand } =
						await import("./browser-install.js");
					await handleInstallSubcommand(sub, ctx);
					return;
				}
				case "status": {
					const { handleStatusSubcommand } =
						await import("./browser-status.js");
					handleStatusSubcommand(
						ctx,
						webToolset.isEnabled(pi),
						learnToolset.isEnabled(pi),
					);
					return;
				}
				default: {
					// Show the menu; a non-empty unrecognized verb gets a loud
					// rejection line above it (mirrors /api's unknown-subcommand idiom,
					// echoing the whole remainder rather than only the first token).
					const lines = [
						`🌐 Browser tools: ${webToolset.isEnabled(pi) ? "✅ on" : "❌ off"}\n` +
							`📖 Learn mode: ${learnToolset.isEnabled(pi) ? "✅ on" : "❌ off"}`,
						`   /web profile     manage browser profiles`,
						`   /web cookies     inspect, curate, export, import, or clear session cookies`,
						`   /web install     install browser binaries (bundled playwright CLI)`,
						`   /web off         disable all browser tools`,
						`   /web on          enable browsing only`,
						`   /web learn       enable browsing + guide-saving`,
						`   /web status      detailed runtime status (sessions, plugins, profiles)`,
						`   /web             show this status`,
					];
					if (raw !== "") {
						lines.unshift(`Unknown /web subcommand: "${raw}".`, "");
					}
					ctx.ui.notify(lines.join("\n"), "info");
				}
			}
		},
	});

	// ── Session handlers: restore profile + render status bar ─
	pi.on("session_start", async (_event, ctx) => {
		restoreProfile(pi, ctx);
		setLastCtx(ctx);
		syncCachedState();
	});

	pi.on("session_tree", async (_event, ctx) => {
		restoreProfile(pi, ctx);
		setLastCtx(ctx);
		syncCachedState();
	});

	pi.on("session_shutdown", async () => {
		setLastCtx(null);
	});
}
