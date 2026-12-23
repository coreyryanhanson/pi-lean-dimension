/**
 * API Toggle — independent peer toggle for pi-lean-host.
 *
 * Owns the toolset toggle lifecycle, cached state, and status glyph; the
 * /api command layer lives in api-command.ts.
 *
 * Three states: on (api-guide + api-fetch), learn (on + api-learn + api-probe +
 * api-scaffold + api-store + oauth-mint), off (all disabled).
 *
 * Starts enabled (api-guide + api-fetch on; api-learn + api-probe + api-scaffold + api-store + oauth-mint off), mirroring
 * portal's browser toggle. Both defaults are overridable via the
 * `toolsetDefaults` settings tier read by pi-tool-masking. The /api toggle
 * is an independent peer: it composes freely with /web (portal's toggle)
 * by using additive-on / filter-off semantics.
 *
 * Persistence: handled by the pi-tool-masking library via ToolsetSpec.persistKey.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { defineToolset, TOOLSET_EVENTS } from "pi-tool-masking";
import type { ToolsetSpec } from "pi-tool-masking";
import { argumentCompletions, describeCommand } from "pi-input/command";
import { apiCommand } from "./api-spec.js";
import { apiCompletionSuppliers } from "./api-completions.js";
import { createApiHandlers, dispatchApiCommand } from "./api-command.js";

// ---- Toolset specs -----------------------------------------------

const HOST_API_SPEC: ToolsetSpec = {
	id: "pi-lean-dimension.api",
	names: new Set(["api-guide", "api-fetch"]),
	persistKey: "toolset-state:pi-lean-dimension.api",
};

const HOST_API_LEARN_SPEC: ToolsetSpec = {
	id: "pi-lean-dimension.api-learn",
	names: new Set([
		"api-learn",
		"api-probe",
		"api-scaffold",
		"api-store",
		"oauth-mint",
	]),
	persistKey: "toolset-state:pi-lean-dimension.api-learn",
	defaultEnabled: false,
	requires: ["pi-lean-dimension.api"],
};

/** The learn toolset's tool names, rendered for status/notify strings —
 *  derived from the spec so the enumeration can't rot when tools are added. */
function learnToolNames(): string {
	return [...HOST_API_LEARN_SPEC.names]
		.sort((a, b) => a.localeCompare(b))
		.join(" + ");
}

// ---- Status bar cached state (derived from library events) ------

/** @internal Last known api-tools toggle state for status bar rendering. */
let _lastToggleState = false;

/** @internal Last known learn state for status bar coloring. */
let _lastLearnState = false;

/** @internal Last captured ExtensionContext for event-driven glyph rendering. */
let _lastCtx: ExtensionContext | null = null;

export function getApiToggleState(): boolean {
	return _lastToggleState;
}

/**
 * Learn-mode gate for the learn-gated tools. Returns the cached learn state
 * synced on session_start and toolset events. A hard runtime gate (not just
 * toolset masking) so a learn-only tool call under `/api on` is refused even
 * if the tool is somehow reachable.
 */
export function isApiLearnEnabled(): boolean {
	return _lastLearnState;
}

// ---- Test helpers -------------------------------------------------

/** @internal Set cached state for test purposes only. */
export function _setToggleStateForTest(apiOn: boolean, learnOn: boolean): void {
	_lastToggleState = apiOn;
	_lastLearnState = learnOn;
}

/** @internal Reset cached state (called from index.ts on re-entry). */
function resetToggleModuleState(): void {
	_lastToggleState = false;
	_lastLearnState = false;
	_lastCtx = null;
}

export { resetToggleModuleState };

// ---- Glyph helpers -----------------------------------------------

function renderApiGlyph(
	ctx: {
		ui: {
			setStatus: (key: string, label: string) => void;
			theme: { fg: (c: ThemeColor, t: string) => string };
		};
	},
	apiEnabled: boolean,
	learnEnabled: boolean,
): void {
	if (!apiEnabled) {
		ctx.ui.setStatus("api", "○ api");
		return;
	}
	const color: ThemeColor = learnEnabled ? "success" : "accent";
	const dot = ctx.ui.theme?.fg(color, "●") ?? "●";
	ctx.ui.setStatus("api", `${dot} api`);
}

// ---- Extension factory -------------------------------------------

export default function initApiToggle(pi: ExtensionAPI): void {
	// Settings-based toolset defaults (`toolsetDefaults` tier) are read by
	// pi-tool-masking itself inside defineToolset/restore — pass the packaged
	// spec straight through.
	const apiToolset = defineToolset(pi, HOST_API_SPEC);
	const learnToolset = defineToolset(pi, HOST_API_LEARN_SPEC);

	// ── Keep cached state in sync with library events ─────────
	const syncCachedState = () => {
		_lastToggleState = apiToolset.isEnabled(pi);
		_lastLearnState = learnToolset.isEnabled(pi);
		if (_lastCtx) {
			renderApiGlyph(_lastCtx, _lastToggleState, _lastLearnState);
		}
	};

	pi.events.on(TOOLSET_EVENTS.changed, syncCachedState);
	pi.events.on(TOOLSET_EVENTS.restored, syncCachedState);

	// ── /api command ──────────────────────────────────────────
	const handlers = createApiHandlers({
		pi,
		apiToolset,
		learnToolset,
		learnToolNames: learnToolNames(),
	});

	pi.registerCommand("api", {
		getArgumentCompletions: argumentCompletions(
			apiCommand,
			apiCompletionSuppliers,
		),
		description: describeCommand(apiCommand),
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			await dispatchApiCommand(handlers, args, ctx);
		},
	});

	// ── Session handlers: capture ctx + render glyph ──────────
	pi.on("session_start", async (_event, ctx) => {
		_lastCtx = ctx;
		syncCachedState();
	});

	pi.on("session_tree", async (_event, ctx) => {
		_lastCtx = ctx;
		syncCachedState();
	});

	pi.on("session_shutdown", async () => {
		_lastCtx = null;
	});
}
