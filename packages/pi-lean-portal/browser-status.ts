/**
 * Browser Status — /web status subcommand.
 *
 * Combines toggle state (browser on/off, learn on/off) with runtime state
 * (backend health, active sessions, plugins, profiles on disk).
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { sessionManager } from "./core/shared/session-manager.js";
import { pluginRegistry } from "./core/plugin-registry.js";
import { listProfiles } from "./browser-profile.js";
import { isSessionProfile } from "./core/shared/storage-state.js";
import {
	ENGINES,
	detectInstalledBrowsers,
	resolveBundledPlaywright,
} from "./browser-install.js";

/**
 * Show detailed browser runtime status.
 *
 * @param browserOn - whether browser tools are currently active in context
 * @param learnOn   - whether learn tools are currently active in context
 */
export function handleStatusSubcommand(
	ctx: ExtensionCommandContext,
	browserOn: boolean,
	learnOn: boolean,
): void {
	const status = sessionManager.getStatus();
	const active = sessionManager.getActiveSessions();

	let msg = `🌐 Browser tools: ${browserOn ? "✅ on" : "❌ off"}`;
	msg += `  |  📖 Learn mode: ${learnOn ? "✅ on" : "❌ off"}`;
	msg += `\n────────────────────────────────────────`;
	msg += `\nStatus: ${status}`;

	// List available plugins
	const allPlugins = pluginRegistry.availableAll();
	const enabledPlugins = allPlugins.filter((p) => p.enabled);
	const backendLines: string[] = [];
	for (const p of allPlugins) {
		if (p.enabled) {
			backendLines.push(p.name);
		} else {
			backendLines.push(`${p.name} (disabled)`);
		}
	}
	msg += `\nPlugins: ${backendLines.join(", ")}`;

	// Browser-binary presence for the Node backends, via the same detection
	// /web install uses. Resolution failure (corrupt install) just omits the
	// line — /web install reports the fallback command in that case.
	// Attach-type backends (capabilities.attach) connect to an externally
	// managed browser instead, so when every enabled backend is attach-type
	// the local line's run-/web-install hint would be false advice — report
	// the attach posture instead. Mixed setups keep the local line.
	if (
		enabledPlugins.length > 0 &&
		enabledPlugins.every((p) => p.capabilities.attach === true)
	) {
		msg += `\nBrowsers: remote attach (no local binaries needed)`;
	} else {
		try {
			const bundled = resolveBundledPlaywright();
			const detected = detectInstalledBrowsers(bundled.pw);
			const states = ENGINES.map((e) => `${e} ${detected[e] ? "✓" : "✗"}`).join(
				" ",
			);
			const anyMissing = ENGINES.some((e) => !detected[e]);
			msg += `\nBrowsers: ${states}${anyMissing ? " (run /web install)" : ""}`;
		} catch {
			/* playwright unresolvable — omit */
		}
	}

	msg += `\nUse web-fetch for stateless HTTP fetches.`;

	if (active.length > 0) {
		msg += `\nActive sessions: ${active.length}`;
		for (const s of active) {
			const sym = sessionManager.pluginSymbol(s.pluginName);
			msg += `\n  ${sym} [${s.pluginName}] ${s.currentUrl || "(pending)"}`;
			if (s.currentTitle) msg += ` — ${s.currentTitle}`;
			if (s.profileName)
				msg += ` [profile: ${isSessionProfile(s.profileName) ? "session" : s.profileName}]`;
		}
	}

	const parked = sessionManager
		.getRunningSessions()
		.filter((s) => !sessionManager.isActiveContextKey(s.contextKey));
	if (parked.length > 0) {
		msg += `\nParked: ${parked.length}`;
		for (const s of parked) {
			const sym = sessionManager.pluginSymbol(s.pluginName);
			msg += `\n  ${sym} [${s.pluginName}] ${s.currentUrl || "(pending)"}`;
			if (s.currentTitle) msg += ` — ${s.currentTitle}`;
			if (s.profileName)
				msg += ` [profile: ${isSessionProfile(s.profileName) ? "session" : s.profileName}]`;
		}
	}
	// Profiles section
	// Session profiles (auto-generated `_session-*`) are ephemeral and
	// not user-named — they clutter the dashboard, so they are collapsed
	// into a single summary line. Named profiles get full rows. Use
	// `/web profile prune` to remove stale session profiles.
	const profiles = listProfiles();
	const named = profiles.filter((p) => !isSessionProfile(p.name));
	const session = profiles.filter((p) => isSessionProfile(p.name));
	const activeProfiles = new Set(
		active.map((s) => s.profileName).filter((n): n is string => !!n),
	);

	if (named.length > 0) {
		const lines = [`\nProfiles: ${named.length} on disk (named)`];
		for (const p of named) {
			const current = activeProfiles.has(p.name) ? " ← active" : "";
			lines.push(`  ${p.name}  (${p.stateSize})${current}`);
		}
		msg += lines.join("\n");
	} else if (session.length === 0) {
		msg += `\nProfiles: none`;
	}

	if (session.length > 0) {
		const activeSession = session.some((p) => activeProfiles.has(p.name));
		const tag = activeSession ? " (active)" : "";
		msg += `\nSession profiles: ${session.length}${tag} (manage with /web profile)`;
	}

	ctx.ui.notify(msg, "info");
}
