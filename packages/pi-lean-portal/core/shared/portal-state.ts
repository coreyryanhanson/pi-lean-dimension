/**
 * Shared cached state for the browser status bar.
 *
 * A leaf module: `browser-toggle.ts` writes it (from pi-tool-masking
 * events, session-restore, and the `/web profile` handler) while
 * `core/profile-resolution.ts` (via `gatherProfileTiers`) and
 * `core/footer-status.ts` read it to resolve profiles and render the status
 * bar. Both sides import this module directly so the display layer never
 * depends on the command handler that owns the writes.
 */

import type { ThemeColor } from "@earendil-works/pi-coding-agent";

/** Last known web-toggle state for status bar rendering. */
let _lastToggleState = true;

/** Last known learn state for status bar coloring. */
let _lastLearnState = false;

/** Shape of the pi extension context the status bar needs. */
export interface FooterCtx {
	sessionManager?: { getSessionId?: () => string | undefined };
	ui: {
		setStatus: (key: string, label: string) => void;
		theme: { fg: (c: ThemeColor, t: string) => string };
	};
}

/** Last known extension context, so event handlers that fire outside a
 * tool/ctx scope (e.g. browser-toggle's toolset changed/restored listeners)
 * can still repaint the status bar. */
let _lastCtx: FooterCtx | null = null;

/** @internal — read by browser-toggle's event-driven status repaint */
export function getLastCtx(): FooterCtx | null {
	return _lastCtx;
}

/** @internal — updated on session_start/session_tree, cleared on shutdown */
export function setLastCtx(ctx: FooterCtx | null): void {
	_lastCtx = ctx;
}

let _conversationDefaultProfile: string | undefined;

export function getToggleState(): boolean {
	return _lastToggleState;
}

export function setToggleState(enabled: boolean): void {
	_lastToggleState = enabled;
}

export function getLearnState(): boolean {
	return _lastLearnState;
}

export function setLearnState(enabled: boolean): void {
	_lastLearnState = enabled;
}

export function getConversationDefaultProfile(): string | undefined {
	return _conversationDefaultProfile;
}

export function setConversationDefaultProfile(
	profile: string | undefined,
): void {
	_conversationDefaultProfile = profile;
}
