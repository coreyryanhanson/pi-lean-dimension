import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { updateFooterStatus } from "./core/footer-status.js";
import { defineToolset, TOOLSET_EVENTS } from "pi-tool-masking";
import type { ToolsetSpec } from "pi-tool-masking";
import { argumentCompletions, describeCommand } from "pi-input/command";
import {
	createWebHandlers,
	dispatchWebCommand,
	LEARN_TOOLSET_ID,
	WEB_TOOLSET_ID,
} from "./web-command.js";
import { webSpec } from "./core/web-spec.js";
import { webCompletionSuppliers } from "./core/web-completions.js";
import {
	setConversationDefaultProfile,
	setLearnState,
	setToggleState,
	getLastCtx,
	setLastCtx,
} from "./core/shared/portal-state.js";

// ---- Toolset specs -----------------------------------------------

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
	const handlers = createWebHandlers({
		pi,
		webToolset,
		learnToolset,
		setConversationDefaultProfile: (profile, commandCtx) => {
			setConversationDefaultProfile(profile);
			persistProfile(pi, profile);
			// Repaint the status bar's profile component with this
			// handler's live ctx — not getLastCtx(), which can hold a
			// stale prior session's ctx across teardown / /resume.
			updateFooterStatus(commandCtx);
		},
	});

	pi.registerCommand("web", {
		getArgumentCompletions: argumentCompletions(
			webSpec,
			webCompletionSuppliers,
		),
		description: describeCommand(webSpec),
		handler: async (args, ctx) => {
			await dispatchWebCommand(handlers, args, ctx);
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
