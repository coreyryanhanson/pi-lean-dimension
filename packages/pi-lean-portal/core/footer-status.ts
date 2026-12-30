/**
 * Status-bar renderer for the `browser` slot.
 *
 * Owns the single `updateFooterStatus` renderer; the cached values it reads
 * live in `core/shared/portal-state.ts` and the profile resolution it
 * consumes is `core/profile-resolution.ts`. A dedicated module (rather than
 * hosting the renderer in portal-state) keeps the state module
 * dependency-free — profile-resolution reads portal-state, so a renderer
 * there would close a cycle.
 */

import {
	getToggleState,
	getLearnState,
	setLastCtx,
	type FooterCtx,
} from "./shared/portal-state.js";
import { sessionManager } from "./shared/session-manager.js";
import { taskId } from "./shared/task-id.js";
import {
	gatherProfileTiers,
	resolveProfileTarget,
} from "./profile-resolution.js";

function truncateName(name: string, max: number): string {
	// Ellipsis counts toward max; names are ASCII (PROFILE_NAME_RE), so length = width.
	return name.length > max ? `${name.slice(0, max - 1)}…` : name;
}

/** The status bar's profile component: what the next navigate or cookie
 * command will target, via the same resolveProfileTarget call they use. */
function resolveStatusProfile(ctx: {
	sessionManager?: { getSessionId?: () => string | undefined };
}): string {
	// A status repaint must not log the fallback warning; an unresolvable
	// session target refuses and renders as none, like any refused target.
	const baseline = sessionManager.getProfileBaseline(taskId(ctx));
	const target = resolveProfileTarget(
		{ ...gatherProfileTiers(ctx), recordBaseline: baseline },
		"refuse",
	);
	if (target.kind === "session") return "session 📋";
	if (target.kind === "named")
		return `${truncateName(target.profileName, 24)} 👤`;
	return "none 👻";
}

/**
 * Update the TUI status bar with the current browser state.
 *
 * When browsing is enabled the slot renders `● <profile> <glyph> <state>`:
 * the profile component names the target profile cookie and navigation
 * commands will resolve (glyph as trailing divider: 📋 session / 👻 none /
 * 👤 named), rendered dim; the state component is the profile-free
 * `getStatus({ profiles: false })` body. Profile presence is unconditional —
 * the packaged default (`session`) renders too.
 */
export function updateFooterStatus(ctx: FooterCtx): void {
	setLastCtx(ctx);
	const toggleState = getToggleState();
	if (toggleState === false) {
		ctx.ui.setStatus("browser", "○ web off");
		return;
	}
	const body = sessionManager.getStatus({ profiles: false });
	const profileComp = ctx.ui.theme.fg("dim", resolveStatusProfile(ctx));
	const learn = getLearnState();
	const dot = ctx.ui.theme.fg(learn ? "success" : "accent", "●");
	ctx.ui.setStatus("browser", `${dot} ${profileComp} ${body}`);
}
