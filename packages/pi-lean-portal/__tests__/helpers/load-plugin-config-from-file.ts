/**
 * Load and validate plugin configuration from a specific settings file path.
 *
 * Moved out of core/plugin-config.ts so the function doesn't ship in the
 * npm tarball (core/ is in the package `files` allowlist).
 */

import {
	parsePluginConfig,
	type PluginConfigLoadResult,
	defaultBackendRoots,
} from "../../core/plugin-config.js";
import { existsSync, readFileSync } from "node:fs";

/** Test-local tolerant settings reader — the helper reads an arbitrary
 * fixture path, which pi's `SettingsManager` (fixed global/project paths)
 * cannot express. */
function readSettingsFile(path: string): Record<string, unknown> {
	try {
		if (!existsSync(path)) return {};
		const raw = readFileSync(path, "utf-8");
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return {};
	} catch {
		return {};
	}
}

/**
 * Same parsing/validation as {@link import("../../core/plugin-config.js").parsePluginConfig},
 * but reads from a specific file path instead of the merged global + project
 * settings. One-shot read — no caching.
 *
 * The file must have the same top-level shape as `settings.json`:
 * ```json
 * { "browser": { "plugins": [...] } }
 * ```
 *
 * When the file is absent or has no `browser` section, falls back to the
 * default plugin list (same as `parsePluginConfig(undefined, …)` with no settings).
 *
 * @param path  Absolute or relative path to a settings.json file.
 * @param roots  Optional ordered list of backend roots to resolve
 *               plugin `dir` values against.  Defaults to
 *               `defaultBackendRoots()`.
 */
export function loadPluginConfigFromFile(
	path: string,
	roots?: readonly string[],
): PluginConfigLoadResult {
	const raw = readSettingsFile(path);
	const browserConfig = raw["browser"];
	const effectiveRoots = roots ?? defaultBackendRoots();

	if (
		!browserConfig ||
		typeof browserConfig !== "object" ||
		Array.isArray(browserConfig)
	) {
		return parsePluginConfig(undefined, effectiveRoots);
	}

	return parsePluginConfig(
		browserConfig as Record<string, unknown>,
		effectiveRoots,
	);
}
