/**
 * Plugin Config Loader — reads browser.plugins from settings.json,
 * validates entries, detects plugin type, and provides typed PluginConfig[].
 *
 * Config is read once at startup.
 */

import { existsSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { userBackendsDir } from "./shared/paths.js";
import {
	sanitizeProfileName,
	isSessionProfile,
	DEFAULT_MAX_STORAGE_STATE_SIZE,
} from "./shared/storage-state.js";
import {
	SettingsManager,
	ProjectTrustStore,
	hasTrustRequiringProjectResources,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
// ─── Plugin Config types ──────────────────────────────────────────

/** A single plugin entry from the user's settings.json */
export interface PluginConfig {
	/** Stable identifier used in strategy param, session tracking, errors */
	name: string;
	/** Directory name (or absolute path) containing the plugin code.
	 * Resolved by `detectPluginType` against the configured roots: an
	 * absolute path short-circuits; otherwise the shipped `backends/`
	 * root is tried first, then the user `user-backends/` tree. */
	dir: string;
	/** Whether this plugin is active (default: true) */
	enabled: boolean;
	/** Plugin-specific overrides passed to init() */
	config: Record<string, unknown>;
}

/** Plugin type — determines how the plugin is loaded and run */
export type PluginType = "node" | "python";

/** Result of inspecting a plugin directory for type detection */
export interface PluginDetection {
	type: PluginType;
	/** Absolute or relative path to the entry point */
	entryPoint: string;
}
// ─── Config types & loading ────────────────────────────────────────

/**
 * Parsed browser configuration from settings.json.
 * Provides defaults for all fields — every field is always present.
 */
export interface BrowserConfig {
	/**
	 * Default profile mode or named profile when `browser-navigate` omits the `profile` parameter.
	 * - "none": clean slate, no persistence
	 * - "session": persist for this conversation
	 * - A named profile string (e.g. "shopping", "work")
	 */
	defaultProfile: "none" | "session" | string;
	/**
	 * Byte threshold before a profile's saved storage state logs a size
	 * warning (still saved). Defaults to 10 MB (`DEFAULT_MAX_STORAGE_STATE_SIZE`).
	 * Set via `browser.maxStorageStateSize` in settings.json.
	 */
	maxStorageStateSize: number;
}

/** Raw plugin entry from settings.json (before validation) */
interface RawPluginEntry {
	name?: unknown;
	dir?: unknown;
	enabled?: unknown;
	config?: unknown;
}

/** A validated plugin config with its resolved entry-point detection */
export type ResolvedPluginConfig = PluginConfig & {
	/** Result of detectPluginType() for this plugin's dir */
	detection: PluginDetection;
};

/** Result of loading and validating the plugin config */
export interface PluginConfigLoadResult {
	/** Validated plugin configs (with resolved entry points) in order */
	plugins: ResolvedPluginConfig[];
	/** Validation errors (non-fatal — logged but not thrown) */
	errors: string[];
}

/** Internal cache for loadFullConfig() — invalidated via invalidateConfigCache() */
let _fullConfigCache: {
	browser: BrowserConfig;
	plugins: PluginConfigLoadResult;
} | null = null;

/**
 * Parse the browser config section from settings JSON.
 * Extracts and validates defaultProfile.
 */
function parseBrowserConfig(
	raw: Record<string, unknown> | undefined,
): BrowserConfig {
	const errors: string[] = [];

	// Defaults
	const config: BrowserConfig = {
		defaultProfile: "session",
		maxStorageStateSize: DEFAULT_MAX_STORAGE_STATE_SIZE,
	};

	if (!raw) return config;

	// ── defaultProfile ───────────────────────────────────────────
	if (raw.defaultProfile !== undefined) {
		if (typeof raw.defaultProfile === "string" && raw.defaultProfile.trim()) {
			const v = raw.defaultProfile.trim();
			// Validate: "none", "session", or a named profile
			if (v === "none" || v === "session") {
				config.defaultProfile = v;
			} else if (isSessionProfile(v)) {
				// Conversation-scoped — a settings default naming one would refuse every navigate.
				errors.push(
					`browser.defaultProfile: '${v}' is a session profile; use "session" instead.`,
				);
			} else {
				try {
					config.defaultProfile = sanitizeProfileName(v);
				} catch (err) {
					errors.push(
						`browser.defaultProfile: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		} else {
			errors.push(
				`browser.defaultProfile: expected a non-empty string, got ${typeof raw.defaultProfile}`,
			);
		}
	}

	// ── maxStorageStateSize ─────────────────────────────────────
	if (raw.maxStorageStateSize !== undefined) {
		if (
			typeof raw.maxStorageStateSize === "number" &&
			Number.isFinite(raw.maxStorageStateSize) &&
			raw.maxStorageStateSize > 0
		) {
			config.maxStorageStateSize = Math.floor(raw.maxStorageStateSize);
		} else {
			errors.push(
				`browser.maxStorageStateSize: expected a positive finite number, got ${JSON.stringify(raw.maxStorageStateSize)}`,
			);
		}
	}

	// Log validation errors (non-fatal, but surfaced in return)
	for (const err of errors) {
		console.warn(`[pi-lean-portal] Config warning: ${err}`);
	}

	return config;
}

/**
 * Parse and validate the plugin config section from settings JSON.
 *
 * Extracts and validates the `browser.plugins` array.
 * If no plugins are configured, returns a single default Chromium plugin.
 */
/** @internal */
export function parsePluginConfig(
	raw: Record<string, unknown> | undefined,
	roots: readonly string[],
): PluginConfigLoadResult {
	const errors: string[] = [];

	// Extract plugins from the raw browser config section
	const rawPlugins = raw?.["plugins"];

	// Default fallback: chromium + firefox, both enabled. The -py parity
	// backends and the remote-attach backends are opt-in: a user who wants
	// them names them in browser.plugins[]. Entry points are constructed
	// directly (not via detectPluginType) — the shipped backends live
	// deterministically under roots[0], and the fs mock
	// in plugin-config-browser.test.ts keeps existsSync false, so no fs probes
	// here. If a shipped dir is genuinely missing, the Node import in index.ts
	// fails with its own error handling.
	if (!Array.isArray(rawPlugins)) {
		const shippedRoot = roots[0] ?? "";
		return {
			plugins: [
				{
					name: "chromium",
					dir: "chromium",
					enabled: true,
					config: {},
					detection: {
						type: "node",
						entryPoint: join(shippedRoot, "chromium", "index.ts"),
					},
				},
				{
					name: "firefox",
					dir: "firefox",
					enabled: true,
					config: {},
					detection: {
						type: "node",
						entryPoint: join(shippedRoot, "firefox", "index.ts"),
					},
				},
			],
			errors: [],
		};
	}

	// Validate each entry
	const seenNames = new Set<string>();
	const plugins: ResolvedPluginConfig[] = [];

	for (let i = 0; i < rawPlugins.length; i++) {
		const validated = validateEntry(rawPlugins[i], i, errors, seenNames);
		if (validated) {
			// Also validate that the directory exists and is unambiguous,
			// keeping the detection result so callers don't re-detect
			try {
				const detection = detectPluginType(validated.dir, roots);
				plugins.push({ ...validated, detection });
			} catch (err) {
				errors.push(
					`plugins[${i}] ('${validated.name}'): ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	return { plugins, errors };
}

/**
 * Read the merged browser config object from pi's settings (global
 * `<agent dir>/settings.json` + project-local `.pi/settings.json`, read
 * through pi's own `SettingsManager` so extension-visible settings match
 * what pi itself sees).
 *
 * Returns the browser config object, or undefined if not present or invalid.
 * Graceful degradation covers missing/invalid *settings* files; a corrupt
 * `trust.json` throws, matching pi's own bootstrap.
 */
function readBrowserConfigRaw(): Record<string, unknown> | undefined {
	// Project settings are only honored when pi's own project-trust decision
	// says trusted: project config can name executable code
	// (browser.plugins[].dir, pythonPath), so a repo the user declined to
	// trust must contribute nothing here. The fallback mirrors pi's own
	// bootstrap: trust.json verdict if recorded, otherwise only repos
	// without trust-requiring resources (which includes
	// `.pi/settings.json`) count as trusted.
	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const projectTrusted =
		new ProjectTrustStore(agentDir).get(cwd) ??
		!hasTrustRequiringProjectResources(cwd);
	// SAFETY: `browser` is not part of pi's typed settings schema, so the
	// interface has no index signature; getSettings() preserves unknown keys
	// verbatim (verified against pi 1.8.0), making the cast sound.
	const merged = SettingsManager.create(cwd, agentDir, {
		projectTrusted,
	}).getSettings() as unknown as Record<string, unknown>;
	const browserConfig = merged["browser"];

	if (
		!browserConfig ||
		typeof browserConfig !== "object" ||
		Array.isArray(browserConfig)
	) {
		return undefined;
	}

	return browserConfig as Record<string, unknown>;
}

/**
 * Load and cache the full browser configuration from settings.json.
 *
 * Reads settings.json once on first call and caches the result for
 * subsequent calls.
 */
export function loadFullConfig(roots?: readonly string[]): {
	browser: BrowserConfig;
	plugins: PluginConfigLoadResult;
} {
	if (_fullConfigCache) return _fullConfigCache;

	const raw = readBrowserConfigRaw();
	const effectiveRoots = roots ?? defaultBackendRoots();

	_fullConfigCache = {
		browser: parseBrowserConfig(raw),
		plugins: parsePluginConfig(raw, effectiveRoots),
	};

	return _fullConfigCache;
}

/**
 * Invalidate the config cache — forces the next call to re-read from disk.
 * Used in tests to reset state between test cases.
 */
export function invalidateConfigCache(): void {
	_fullConfigCache = null;
}

// ─── Validation ───────────────────────────────────────────────────

/**
 * Validate a single raw plugin entry from settings.json.
 * Returns a PluginConfig if valid, or adds errors to the error list.
 */
function validateEntry(
	raw: unknown,
	index: number,
	errors: string[],
	seenNames: Set<string>,
): PluginConfig | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		errors.push(
			`plugins[${index}]: Entry must be an object, got ${typeof raw}`,
		);
		return null;
	}

	const entry = raw as RawPluginEntry;

	// name is required
	if (typeof entry.name !== "string" || !entry.name.trim()) {
		errors.push(
			`plugins[${index}]: 'name' is required and must be a non-empty string`,
		);
		return null;
	}

	const name = entry.name.trim();

	// Check for duplicate names
	if (seenNames.has(name)) {
		errors.push(`plugins[${index}]: Duplicate plugin name '${name}'`);
		return null;
	}
	seenNames.add(name);

	// dir is required
	if (typeof entry.dir !== "string" || !entry.dir.trim()) {
		errors.push(
			`plugins[${index}]: 'dir' is required and must be a non-empty string`,
		);
		return null;
	}

	const dir = entry.dir.trim();

	// enabled defaults to true
	const enabled = typeof entry.enabled === "boolean" ? entry.enabled : true;

	// config must be an object if provided
	let config: Record<string, unknown> = {};
	if (entry.config !== undefined) {
		if (
			typeof entry.config !== "object" ||
			Array.isArray(entry.config) ||
			entry.config === null
		) {
			errors.push(`plugins[${index}]: 'config' must be an object if provided`);
		} else {
			config = entry.config as Record<string, unknown>;
		}
	}

	return { name, dir, enabled, config };
}

// ─── Plugin type detection ────────────────────────────────────────

/**
 * Detect the plugin type from the directory contents.
 *
 * Resolution order for `dir`:
 *   1. **Absolute path** — if `dir` is absolute, it is used directly
 *      (skips all roots; useful for development / power users).
 *   2. **Each root in `roots`, in order** — `join(root, dir)`. The first
 *      root that contains an unambiguous entry point wins.
 *
 * Per-root ambiguity: if a single resolved dir contains *both*
 * `index.ts` and `bridge.py`, that is an error (the original behaviour).
 * If the first root has `index.ts` and a later root has `bridge.py`, the
 * first root wins — that is a legitimate multi-root layout, not ambiguity.
 *
 * If no resolved dir has any entry point, throws an error naming every
 * root searched so users can see where the loader looked.
 *
 * - `backends/<dir>/index.ts` exists → Node plugin
 * - `backends/<dir>/bridge.py` exists → Python plugin
 * - Both exist in the same resolved dir → error (ambiguous)
 * - Neither exists anywhere → error
 */
export function detectPluginType(
	dir: string,
	roots: readonly string[],
): PluginDetection {
	const candidatePaths: string[] = [];
	if (isAbsolute(dir)) {
		candidatePaths.push(dir);
	} else {
		for (const root of roots) {
			candidatePaths.push(join(root, dir));
		}
	}

	for (const dirPath of candidatePaths) {
		const indexPath = join(dirPath, "index.ts");
		const bridgePath = join(dirPath, "bridge.py");

		const hasIndex = existsSync(indexPath);
		const hasBridge = existsSync(bridgePath);

		if (hasIndex && hasBridge) {
			throw new Error(
				`Plugin dir '${dir}' is ambiguous: both index.ts and bridge.py found in ${dirPath}. Remove one.`,
			);
		}

		if (hasIndex) {
			return { type: "node", entryPoint: indexPath };
		}

		if (hasBridge) {
			return { type: "python", entryPoint: bridgePath };
		}
	}

	const searched = candidatePaths.length
		? candidatePaths.join(", ")
		: "(no roots provided)";
	throw new Error(
		`Plugin dir '${dir}' has no entry point. Expected index.ts (Node) or bridge.py (Python). ` +
			`Searched: ${searched}`,
	);
}

// ─── Main loader ───────────────────────────────────────────────────

/**
 * Default backends root — relative to this file.
 * core/plugin-config.ts → backends/ is ../../backends/
 */
export const DEFAULT_BACKENDS_ROOT = join(__dirname, "..", "backends");

/**
 * Default root search order for plugin discovery: the shipped package
 * `backends/` first, then the user-writable `user-backends/` tree under
 * the pi agent dir.  Callers may pass a custom `roots` array (e.g. tests
 * with temp dirs); when omitted, this default is used.
 */
export function defaultBackendRoots(): readonly string[] {
	return [DEFAULT_BACKENDS_ROOT, userBackendsDir()];
}
