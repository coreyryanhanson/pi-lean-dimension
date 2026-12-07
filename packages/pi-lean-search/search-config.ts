/**
 * Config reader for pi-lean-search.
 *
 * Reads `searxng.url` from pi's merged settings (global
 * `<agent dir>/settings.json` + project-local `.pi/settings.json`), read
 * through pi's own `SettingsManager` so extension-visible settings match
 * what pi itself sees. The global dir resolves via pi's `getAgentDir()`
 * (honors `PI_CODING_AGENT_DIR`) inside `SettingsManager`.
 *
 * The expected shape in settings.json:
 * ```json
 * { "searxng": { "url": "http://localhost:8888" } }
 * ```
 */

import {
	SettingsManager,
	ProjectTrustStore,
	hasTrustRequiringProjectResources,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";

// ─── Reader ───────────────────────────────────────────────────────

/**
 * Read the configured SearXNG URL from merged pi settings.
 *
 * Looks up `searxng.url` in the settings `SettingsManager` merges
 * (global settings.json + project-local `.pi/settings.json`, project
 * wins). `searxng` is not part of pi's settings schema, so `getSettings()`
 * passes it through verbatim.
 *
 * Returns the URL string if configured, or `undefined` if absent
 * (caller should degrade gracefully — the tool returns a setup
 * message when no URL is configured). Graceful degradation covers
 * missing/invalid *settings* files; a corrupt `trust.json` throws,
 * matching pi's own bootstrap.
 */
export function readSearxngUrl(): string | undefined {
	// Project settings are only honored when pi's own project-trust decision
	// says trusted; an untrusted repo's `.pi/settings.json` must not be able
	// to redirect search traffic. The fallback mirrors pi's own bootstrap:
	// trust.json verdict if recorded, otherwise only repos without
	// trust-requiring resources (which includes `.pi/settings.json`) count
	// as trusted.
	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const projectTrusted =
		new ProjectTrustStore(agentDir).get(cwd) ??
		!hasTrustRequiringProjectResources(cwd);
	// SAFETY: `searxng` is not part of pi's typed settings schema, so the
	// interface has no index signature; getSettings() preserves unknown keys
	// verbatim (verified against pi 1.8.0), making the cast sound.
	const merged = SettingsManager.create(cwd, agentDir, {
		projectTrusted,
	}).getSettings() as unknown as Record<string, unknown>;

	const searxng = merged.searxng;
	if (searxng && typeof searxng === "object" && !Array.isArray(searxng)) {
		const url = (searxng as Record<string, unknown>).url;
		if (typeof url === "string" && url.length > 0) return url;
	}
	return undefined;
}
