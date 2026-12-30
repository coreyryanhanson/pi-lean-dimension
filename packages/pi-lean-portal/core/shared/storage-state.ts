/**
 * Storage State Persistence — profile-based save/restore for cookies,
 * localStorage, and IndexedDB.
 *
 * Profiles are stored at
 * <agent dir>/pi-lean-portal/browser-state/<profile>/storage-state.json
 * with version headers for forward compatibility.
 *
 * @module
 */

import {
	mkdirSync,
	readFileSync,
	writeFileSync,
	renameSync,
	existsSync,
	unlinkSync,
	rmSync,
	readdirSync,
	statSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { portalDataDir, sessionsDir } from "./paths.js";
import { cookieKey, type CookieFilter } from "./cookie.js";
import { WEB_RESERVED_WORDS } from "../web-words.js";

// ─── Constants ────────────────────────────────────────────────────────

// Narrow env override (test isolation) — do NOT override portalDataDir();
// user-backends/ and web-guides/ must keep resolving to the real tree.
export function profilesRoot(): string {
	return (
		process.env.PI_PORTAL_PROFILE_DIR ?? join(portalDataDir(), "browser-state")
	);
}

/** Current storage state version. Increment on breaking format changes. */
const STORAGE_STATE_VERSION = 1;

/** Default size limit (10 MB) before a warning is logged on save. */
export const DEFAULT_MAX_STORAGE_STATE_SIZE = 10 * 1024 * 1024;

/** Profile name validation regex. */
const PROFILE_NAME_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/;

const RESERVED_PROFILE_NAMES = WEB_RESERVED_WORDS;

/** Prefix for auto-generated session-scoped profiles. */
const SESSION_PROFILE_PREFIX = "_session-";

// Bumped whenever a profile directory is created or removed so derived
// inventories (e.g. argument completions) can invalidate without rescanning.
let profileInventoryVersion = 0;

/** Monotonic counter for profile-directory inventory changes. */
export function getProfileInventoryVersion(): number {
	return profileInventoryVersion;
}

// ─── Types ────────────────────────────────────────────────────────────

/** A single cookie as stored by Playwright's storageState. */
export interface StoredCookie {
	name: string;
	value: string;
	domain: string;
	path: string;
	expires: number;
	httpOnly: boolean;
	secure: boolean;
	sameSite: "Strict" | "Lax" | "None";
}

interface StoredLocalStorageEntry {
	name: string;
	value: string;
}

interface StoredOrigin {
	origin: string;
	localStorage: StoredLocalStorageEntry[];
}

/**
 * The on-disk format for a storage state file.
 *
 * The `_piVersion` and `_savedAt` fields are added by this module;
 * `cookies` and `origins` match Playwright's storageState output.
 */
export interface StorageStateFile {
	_piVersion: number;
	_savedAt: string;
	_playwrightVersion?: string;
	cookies: StoredCookie[];
	origins: StoredOrigin[];
}

// ─── Profile Name Validation ──────────────────────────────────────────

/** Validate the session ID embedded in a `_session-*` profile name — shared by
 * sanitizeProfileName and sessionProfileName so the two cannot drift. */
function validSessionId(sessionId: string): boolean {
	return sessionId.length > 0 && !/[/\\..\s]/.test(sessionId);
}

/**
 * Validate a profile name.
 *
 * Rules:
 * - Must be 1-64 characters long
 * - Must start with a letter, digit, or underscore
 * - Only alphanumeric, hyphens, and underscores allowed
 * - Must not be a `/web` command word
 * - Session-scoped names (`_session-*`) are allowed with embedded ID validation
 *
 * @throws {Error} If the name is invalid.
 * @returns The sanitized name (same as input on success).
 */
export function sanitizeProfileName(name: string): string {
	if (typeof name !== "string" || name.length === 0) {
		throw new Error("Profile name must be a non-empty string");
	}

	// Session profiles: validate the embedded session ID, then bypass regex
	if (name.toLowerCase().startsWith(SESSION_PROFILE_PREFIX)) {
		const sessionId = name.slice(SESSION_PROFILE_PREFIX.length);
		if (!validSessionId(sessionId)) {
			throw new Error(
				`Invalid session profile name '${name}': embedded session ID must be non-empty ` +
					"and must not contain path traversal characters.",
			);
		}
		return name; // Bypass normal regex
	}

	if (!PROFILE_NAME_RE.test(name)) {
		throw new Error(
			`Invalid profile name '${name}'. ` +
				"Profile names must be 1-64 characters, start with a letter, digit, or underscore, and contain only letters, digits, hyphens, and underscores.",
		);
	}

	// Reserved names are tool vocabulary — matched case-insensitively so a
	// mixed-case variant can't materialize a dir the slash commands can't
	// address (`create None`, `create SESSION`).
	if (RESERVED_PROFILE_NAMES.has(name.toLowerCase())) {
		throw new Error(
			`'${name}' is a reserved /web command word and cannot be used as a profile name.`,
		);
	}

	return name;
}

// ─── Path Helpers ─────────────────────────────────────────────────────

/**
 * Get the filesystem path to a profile directory.
 * Profile names are sanitized before path construction.
 */
export function profileDir(profileName: string): string {
	const safe = sanitizeProfileName(profileName);
	return join(profilesRoot(), safe);
}

export function profileFilePath(profileName: string): string {
	return join(profileDir(profileName), "storage-state.json");
}

/**
 * Create a profile's directory if it does not exist (mode 0700).
 * A no-op when the directory already exists.
 *
 * @throws {Error} If the name is invalid or the mkdir fails.
 */
export function ensureProfileDir(profileName: string): void {
	const created = mkdirSync(profileDir(profileName), {
		recursive: true,
		mode: 0o700,
	});
	if (created !== undefined) profileInventoryVersion++;
}

/**
 * Remove a profile's directory and everything in it.
 *
 * @throws {Error} If the name is invalid or the removal fails.
 */
export function deleteProfileDir(profileName: string): void {
	rmSync(profileDir(profileName), { recursive: true, force: true });
	profileInventoryVersion++;
}

/**
 * List profile names found on disk, sorted.
 *
 * By default only named (non-`_session-*`) profiles are returned;
 * pass `{ includeSession: true }` to include session-scoped ones.
 * Hidden directories are always skipped.
 *
 * @returns Sorted profile names, or `[]` if the profile directory
 *          is missing or unreadable.
 */
export function listNamedProfiles(
	opts: { includeSession?: boolean } = {},
): string[] {
	try {
		if (!existsSync(profilesRoot())) return [];
		return readdirSync(profilesRoot(), { withFileTypes: true })
			.filter(
				(e) =>
					e.isDirectory() &&
					!e.name.startsWith(".") &&
					(opts.includeSession || !isSessionProfile(e.name)),
			)
			.map((e) => e.name)
			.sort((a, b) => a.localeCompare(b));
	} catch {
		return [];
	}
}

/**
 * Whether a named (non-session) profile dir exists on disk. Matches exact
 * directory names, so acceptance agrees with `/web profile list` — unlike
 * a raw `existsSync(profileDir(name))`, which follows filesystem
 * case-sensitivity and accepts symlinked dirs.
 */
export function profileExists(name: string): boolean {
	return listNamedProfiles().includes(name);
}

// ─── Read / Write ─────────────────────────────────────────────────────

/**
 * Classification shared by every state-file reader: `missing` = no file
 * (including a concurrent delete racing the read), `corrupt` = unparseable
 * JSON or a parsed object whose `cookies` is not an array, `ok` otherwise.
 * `state` carries the parsed object whenever JSON.parse succeeded — even
 * for shape-invalid (corrupt) reads, so the save-path merge can salvage
 * its valid fields; `error` carries the parse failure message.
 */
export type StateFileRead =
	| { status: "missing" }
	| {
			status: "corrupt";
			state?: StorageStateFile | undefined;
			error?: string | undefined;
	  }
	| { status: "ok"; state: StorageStateFile };

/**
 * Read + parse the storage state file at `path` and classify the result.
 * Silent — logging is each caller's call. Single owner of the
 * missing-vs-corrupt discrimination, including the exists→read race.
 */
function readStateFile(path: string): StateFileRead {
	if (!existsSync(path)) return { status: "missing" };
	let parsed: StorageStateFile;
	try {
		parsed = JSON.parse(readFileSync(path, "utf-8")) as StorageStateFile;
	} catch (err) {
		// The file can vanish between the existsSync above and this read
		// (a concurrent delete) — that is a missing state, not a corrupt one.
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
			return { status: "missing" };
		}
		return {
			status: "corrupt",
			error: err instanceof Error ? err.message : String(err),
		};
	}
	if (!parsed || !Array.isArray(parsed.cookies)) {
		return { status: "corrupt", state: parsed };
	}
	return { status: "ok", state: parsed };
}

/**
 * Load storage state for a named profile.
 *
 * Returns `null` if no state file exists (first use), the name is invalid,
 * or the file is unreadable/corrupt.
 * Logs a warning if the version is higher than the current code understands.
 *
 * @param profileName - The profile name.
 * @returns The parsed storage state, or null if no file exists.
 */
export function loadStorageState(profileName: string): StorageStateFile | null {
	const read = readProfileState(profileName);
	if (read.status === "missing") return null;
	if (read.status === "corrupt") {
		console.warn(
			`[pi-lean-portal] Failed to load storage state for profile ` +
				`'${profileName}'` +
				(read.error ? `: ${read.error}` : "") +
				". Starting with fresh state.",
		);
		return null;
	}
	// Version check — warn on newer versions
	if (
		typeof read.state._piVersion === "number" &&
		read.state._piVersion > STORAGE_STATE_VERSION
	) {
		console.warn(
			`[pi-lean-portal] Storage state for profile '${profileName}' ` +
				`has version ${read.state._piVersion}, but this extension ` +
				`understands version ${STORAGE_STATE_VERSION}. ` +
				"New fields may be ignored.",
		);
	}
	return read.state;
}

/** One read of a profile's saved state, classified. Consumers that need
 * both the corrupt check and the parsed state read once here instead of
 * pairing `probeStorageState` with `loadStorageState`. Silent — logging is
 * each caller's call. */
export function readProfileState(profileName: string): StateFileRead {
	return readStateFile(profileFilePath(profileName));
}

/** Disambiguate `loadStorageState()`'s null: "no file yet" (fresh profile)
 * vs "present but unreadable". Callers that must refuse over corrupt state
 * (e.g. cookie import) probe instead of guessing from null. */
export function probeStorageState(
	profileName: string,
): "missing" | "corrupt" | "ok" {
	return readProfileState(profileName).status;
}

// ─── Private Helpers ──────────────────────────────────────────────────

const TEMP_FILE_PREFIX = ".storage-state.";
const TEMP_FILE_SUFFIX = ".tmp";

/** ReDoS-safe suffix char: hex digit. */
function tmpSuffix(): string {
	return randomBytes(6).toString("hex");
}

/** A temp file younger than this may belong to a concurrent writer sitting
 * between write and rename; only older ones are orphaned crash debris. */
const TEMP_FILE_SWEEP_MIN_AGE_MS = 60_000;

/**
 * Best-effort sweep of orphaned temp files in a profile directory.
 * These can accumulate if a process crashes between write and rename.
 * Fresh temp files are left alone (a concurrent writer may be mid-save).
 * Failures are silently ignored.
 */
function sweepOrphanedTempFiles(dir: string): void {
	try {
		if (!existsSync(dir)) return;
		const now = Date.now();
		for (const entry of readdirSync(dir)) {
			if (
				!entry.startsWith(TEMP_FILE_PREFIX) ||
				!entry.endsWith(TEMP_FILE_SUFFIX)
			) {
				continue;
			}
			try {
				if (
					now - statSync(join(dir, entry)).mtimeMs >
					TEMP_FILE_SWEEP_MIN_AGE_MS
				) {
					unlinkSync(join(dir, entry));
				}
			} catch {
				/* best-effort */
			}
		}
	} catch {
		/* best-effort */
	}
}

/**
 * Write `serialized` to `path` atomically: write to a sibling temp file,
 * then rename over the target.  On POSIX, rename is atomic on the same
 * filesystem, so a concurrent reader sees either the old or the new file,
 * never a partial write.
 *
 * The temp file lives in the same directory (guaranteed same filesystem)
 * with a short random suffix to avoid collisions between concurrent
 * writers.  Best-effort cleanup of the temp file on rename failure.
 *
 * File mode is 0600.  The directory is assumed to already exist
 * (callers create it with mode 0700).
 */
function atomicWriteFileSync(path: string, serialized: string): void {
	const dir = dirname(path);
	const tmp = join(dir, `${TEMP_FILE_PREFIX}${tmpSuffix()}${TEMP_FILE_SUFFIX}`);
	try {
		writeFileSync(tmp, serialized, { mode: 0o600 });
		renameSync(tmp, path);
	} catch (err) {
		try {
			if (existsSync(tmp)) unlinkSync(tmp);
		} catch {
			/* best-effort */
		}
		throw err;
	}
}

/** Coerce a possibly shape-invalid parsed field to an array (corrupt reads as nothing). */
function coerceArray<T>(value: unknown): T[] {
	return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * Serialize a payload, apply the size warning, and write it atomically.
 * Shared by `saveStorageState` and `removeSavedCookies` so the size
 * warning and the write path cannot drift between the two.
 */
function writeStatePayload(
	path: string,
	profileName: string,
	payload: StorageStateFile,
	maxSizeBytes: number,
): void {
	const serialized = JSON.stringify(payload, null, 2);
	const byteSize = Buffer.byteLength(serialized, "utf-8");

	// Size warning (best-effort, don't block save)
	if (byteSize > maxSizeBytes) {
		const mb = (byteSize / (1024 * 1024)).toFixed(1);
		console.warn(
			`[pi-lean-portal] Storage state for profile '${profileName}' ` +
				`is ${mb} MB — large states may impact startup/save latency. ` +
				`Set browser.maxStorageStateSize to adjust the threshold.`,
		);
	}

	// Atomic write: temp file + rename (atomic on POSIX)
	atomicWriteFileSync(path, serialized);
}

/**
 * Merge two cookie arrays by `name+domain+path`, last-writer-wins.
 * `incoming` (the just-captured in-memory state) overrides `existing`
 * (the current on-disk state) on collision.
 */
function mergeCookies(
	existing: StoredCookie[],
	incoming: StoredCookie[],
): StoredCookie[] {
	const map = new Map<string, StoredCookie>();
	for (const c of existing) map.set(cookieKey(c), c);
	for (const c of incoming) map.set(cookieKey(c), c); // incoming wins
	return [...map.values()];
}

/**
 * Merge two origins arrays by `origin`, unioning localStorage by `name`
 * (incoming wins on collision).  Origins only in `existing` are preserved;
 * origins only in `incoming` are added.
 */
function mergeOrigins(
	existing: StoredOrigin[],
	incoming: StoredOrigin[],
): StoredOrigin[] {
	const byOrigin = new Map<string, StoredOrigin>();

	// A shape-invalid nested localStorage field (e.g. a string) reads as
	// nothing — the same treatment the top-level arrays get — so a repair
	// write lands a valid state instead of spreading the string into
	// per-character entries.
	const lsEntries = (o: StoredOrigin): StoredLocalStorageEntry[] =>
		coerceArray<StoredLocalStorageEntry>(o.localStorage);

	// Seed with existing; lsEntries normalises each origin's localStorage.
	for (const o of existing) {
		byOrigin.set(o.origin, {
			origin: o.origin,
			localStorage: lsEntries(o),
		});
	}
	// Merge incoming over existing
	for (const inc of incoming) {
		const cur = byOrigin.get(inc.origin);
		if (!cur) {
			byOrigin.set(inc.origin, {
				origin: inc.origin,
				localStorage: lsEntries(inc),
			});
			continue;
		}
		const lsMap = new Map<string, StoredLocalStorageEntry>();
		for (const e of cur.localStorage) lsMap.set(e.name, e);
		for (const e of inc.localStorage) lsMap.set(e.name, e); // incoming wins
		cur.localStorage = [...lsMap.values()];
	}
	return [...byOrigin.values()];
}

/**
 * Save storage state for a named profile.
 *
 * Uses cookie-level merge (union by `name+domain+path`) and atomic
 * writes (temp file + rename) to prevent two failure modes under
 * concurrent use of a shared named profile:
 *
 * 1. **Half-write race**: a concurrent reader never sees a partial file.
 * 2. **Wholesale-replace clobber**: non-overlapping cookies set by
 *    concurrent writers are preserved via merge, not erased.
 *
 * Creates the profile directory with 0700 permissions if needed.
 * Logs a warning if the state exceeds `maxSizeBytes` but saves anyway.
 *
 * @param profileName - The profile name.
 * @param state - The raw state object from Playwright's context.storageState().
 *                Must be `{ cookies: [...], origins: [...] }`.
 * @param maxSizeBytes - Optional size limit for warning (default: 10 MB).
 * @returns true if save succeeded, false on failure (logged via console.warn).
 */
export function saveStorageState(
	profileName: string,
	state: { cookies: unknown[]; origins: unknown[] },
	maxSizeBytes: number = DEFAULT_MAX_STORAGE_STATE_SIZE,
): boolean {
	try {
		const dir = profileDir(profileName);
		const path = profileFilePath(profileName);

		// Create profile directory with restricted permissions
		ensureProfileDir(profileName);

		// Best-effort sweep of orphaned temp files from prior crashes
		sweepOrphanedTempFiles(dir);

		// Read current on-disk state for merge: undefined = missing, a
		// corrupt read keeps its parseable fields for the field-level merge.
		const diskRead = readStateFile(path);
		const diskState =
			diskRead.status === "missing" ? undefined : diskRead.state;

		// Merge: union by cookie key (name+domain+path) and origin+name,
		// incoming wins on collision, non-overlapping entries preserved.
		// Shape-invalid disk state (cookies/origins not arrays) reads as
		// nothing — the same treatment unparseable JSON gets — so a repair
		// write over a corrupt file lands a valid state instead of
		// throwing inside the merge.
		const payload: StorageStateFile = {
			_piVersion: STORAGE_STATE_VERSION,
			_savedAt: new Date().toISOString(),
			cookies: mergeCookies(
				coerceArray<StoredCookie>(diskState?.cookies),
				state.cookies as StoredCookie[],
			),
			origins: mergeOrigins(
				coerceArray<StoredOrigin>(diskState?.origins),
				state.origins as StoredOrigin[],
			),
		};

		writeStatePayload(path, profileName, payload, maxSizeBytes);

		return true;
	} catch (err) {
		console.warn(
			`[pi-lean-portal] Failed to save storage state for profile ` +
				`'${profileName}': ${err instanceof Error ? err.message : String(err)}. ` +
				"Session state will be lost.",
		);
		return false;
	}
}

// ─── Saved-Cookie Removal ────────────────────────────────────────────

/** Result of `removeSavedCookies`. */
export type RemoveSavedCookiesResult =
	| { status: "ok"; removed: number }
	| { status: "missing" }
	| { status: "corrupt" }
	| { status: "error"; error: string };

/**
 * Delete-only read-replace-write: remove all saved cookies of a profile's
 * stored state, keeping origins (localStorage) intact.
 *
 * Unlike `saveStorageState` this never merges — the on-disk cookie array is
 * replaced by the filtered one — so it cannot serve as a save path: a
 * read-replace-write clobbers cookies a concurrent writer saved between the
 * read and the write (the tradeoff the union merge exists to prevent).
 * Callers accept that only for destructive commands, where the clobbered
 * writes are exactly the cookies being removed.
 *
 * A missing file is a no-op (`missing` — no write at all, so a no-op removal
 * cannot re-create a deleted profile directory). Corrupt state (`corrupt` —
 * unparseable JSON, or parsed JSON whose `cookies` is not an array, the same
 * classification `probeStorageState` uses) is never written through this
 * primitive: the caller decides whether to refuse or repair. A failed write
 * maps to `error` — a destructive command must never report a removal that
 * did not happen.
 *
 * @param profileName - The profile name.
 * @param maxSizeBytes - Size-warning threshold (default 10 MB); callers that
 *   honor `browser.maxStorageStateSize` pass the configured value, as
 *   `saveStorageState` callers do.
 * @param filter - When given, remove only the cookies the predicate matches
 *   (curated removal); the rest survive the read-replace-write. A filter
 *   matching nothing skips the write entirely — a no-op removal must not
 *   clobber a concurrent writer's unrelated saves. Without a filter the
 *   whole cookie set is removed (the `clear` path).
 */
export function removeSavedCookies(
	profileName: string,
	maxSizeBytes: number = DEFAULT_MAX_STORAGE_STATE_SIZE,
	filter?: CookieFilter,
): RemoveSavedCookiesResult {
	const path = profileFilePath(profileName);
	const read = readStateFile(path);
	if (read.status !== "ok") return { status: read.status };
	const diskState = read.state;

	// No filter removes the whole set (the `clear` path); with a
	// filter only the matched cookies leave the array.
	const surviving = filter ? diskState.cookies.filter((c) => !filter(c)) : [];
	const removed = diskState.cookies.length - surviving.length;
	if (removed === 0) return { status: "ok", removed: 0 };

	const payload: StorageStateFile = {
		_piVersion: STORAGE_STATE_VERSION,
		_savedAt: new Date().toISOString(),
		cookies: surviving,
		// Origins pass through untouched (localStorage retention); a
		// shape-invalid origins array reads as nothing so the write
		// always lands a valid state.
		origins: coerceArray<StoredOrigin>(diskState.origins),
	};

	try {
		writeStatePayload(path, profileName, payload, maxSizeBytes);
	} catch (err) {
		return {
			status: "error",
			error: err instanceof Error ? err.message : String(err),
		};
	}
	return { status: "ok", removed };
}

/** Result of `deleteStorageState`. */
export type DeleteStorageStateResult =
	| { status: "ok" }
	| { status: "missing" }
	| { status: "error"; error: string };

/**
 * Delete the storage state file for a named profile.
 *
 * The profile directory is kept: an on-disk named-profile directory
 * is the marker that the profile was deliberately declared. Full
 * removal (directory included) is the `/web profile delete` path.
 * Does NOT throw — the result carries the failure so a destructive
 * command can refuse to report a removal that did not happen.
 *
 * @param profileName - The profile name.
 */
export function deleteStorageState(
	profileName: string,
): DeleteStorageStateResult {
	const path = profileFilePath(profileName);
	try {
		if (!existsSync(path)) return { status: "missing" };
		unlinkSync(path);
		return { status: "ok" };
	} catch (err) {
		// A file that vanished between the existence check and the unlink
		// reached the goal state — report it as missing, not as a failure.
		if ((err as { code?: string }).code === "ENOENT") {
			return { status: "missing" };
		}
		return {
			status: "error",
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

// ─── Session Profile Helpers ───────────────────────────────────────

/**
 * Persist storage state for a session record if it is marked persistent.
 *
 * Framework-owned: disposal and navigation checkpoints call this with the
 * owning record and a getter backed by `BrowserPlugin.exportStorageState`.
 * Plugins never call this helper. It owns the `persistState` gate, the
 * `saveStorageState` call, and the warn-and-swallow error path.
 *
 * @param session - The session-manager entry, or null/undefined. Only
 *                  sessions with `persistState` true trigger a save.
 * @param getStorageState - Callback that produces the raw storage state, or
 *                  `undefined` when the plugin has no live context to export
 *                  (skipped silently, without a warning).
 * @param opts.profileName - Name of the profile that owns the context
 *                      being saved; the save is keyed to it. A save without
 *                      an owning profile name is skipped.
 * @param opts.resolveMaxSizeBytes - Optional lazy size-warning threshold
 *                        resolver (e.g.
 *                        `() => loadFullConfig().browser.maxStorageStateSize`).
 *                        Evaluated only when a save runs; a resolver
 *                        failure falls back to
 *                        `DEFAULT_MAX_STORAGE_STATE_SIZE` with a warning.
 * @returns The raw state object, or `undefined` if the session is
 *          non-persistent, has no live state, or the save failed.
 */
export async function persistSessionState(
	session: { persistState?: boolean } | null | undefined,
	getStorageState: () => Promise<
		{ cookies: unknown[]; origins: unknown[] } | undefined
	>,
	opts: {
		profileName: string | undefined;
		resolveMaxSizeBytes?: () => number;
	},
): Promise<{ cookies: unknown[]; origins: unknown[] } | undefined> {
	const { profileName, resolveMaxSizeBytes } = opts;
	if (!session?.persistState) return undefined;
	// `persistState` is only set alongside a resolved profile; no owning
	// profile here would mean a framework bug — saving under an undeclared
	// profile name would create a profile the user never asked for.
	if (!profileName) return undefined;
	try {
		const state = await getStorageState();
		if (!state) return undefined;
		let maxSizeBytes = DEFAULT_MAX_STORAGE_STATE_SIZE;
		if (resolveMaxSizeBytes) {
			try {
				maxSizeBytes = resolveMaxSizeBytes();
			} catch (err) {
				console.warn(
					`[pi-lean-portal] Could not read browser.maxStorageStateSize; ` +
						`using the default warning threshold: ` +
						`${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		saveStorageState(profileName, state, maxSizeBytes);
		return state;
	} catch (err) {
		console.warn(
			`[pi-lean-portal] Failed to auto-save storage state for profile ` +
				`'${profileName}': ` +
				`${err instanceof Error ? err.message : String(err)}. ` +
				"Session state may be lost.",
		);
		return undefined;
	}
}

/**
 * Get a human-readable label for a profile name.
 * Session-scoped profiles render as "📋 session"; others show their name.
 */
export function getProfileLabel(name: string): string {
	if (isSessionProfile(name)) return "📋 session";
	return name;
}

/**
 * Check whether a profile name follows the session-scoped naming convention.
 *
 * Session profiles start with `SESSION_PROFILE_PREFIX` (`_session-`) and
 * encode the pi session ID. They are auto-created for `profile="session"`
 * and cleaned up when the pi session ends.
 *
 * @param name - The profile name to check.
 * @returns `true` if the name starts with `_session-`.
 */
export function isSessionProfile(name: string): boolean {
	return name.toLowerCase().startsWith(SESSION_PROFILE_PREFIX);
}

/**
 * Generate a session-scoped profile name from a pi session ID.
 *
 * The returned name follows the `_session-<piSessionId>` convention and
 * can be used with `loadStorageState`/`saveStorageState`.
 *
 * @param piSessionId - The pi session ID (must be non-empty, no path or whitespace chars).
 * @returns The session-scoped profile name.
 * @throws {Error} If the piSessionId is empty or contains path traversal characters.
 */
export function sessionProfileName(piSessionId: string): string {
	if (!validSessionId(piSessionId)) {
		throw new Error(
			`Invalid piSessionId for session profile: '${piSessionId}'`,
		);
	}
	return `${SESSION_PROFILE_PREFIX}${piSessionId}`;
}

/**
 * Check whether a session-scoped profile's backing pi session still exists.
 *
 * Pi writes a session tracking file at `<agent dir>/sessions/<sessionId>.json` for
 * each active conversation. This function checks for that file. If the file
 * is missing, the session has ended and the profile state is stale.
 *
 * Non-session profiles always return `false` (not stale by this metric).
 *
 * @param profileName - The profile name to check.
 * @returns `true` if the profile is session-scoped and its session file is missing.
 */
export function isSessionStale(profileName: string): boolean {
	if (!isSessionProfile(profileName)) return false;
	const sessionId = profileName.slice(SESSION_PROFILE_PREFIX.length);
	const sessionFile = join(sessionsDir(), `${sessionId}.json`);
	return !existsSync(sessionFile);
}

/**
 * Scan the profile directory and remove state for stale session profiles.
 *
 * A session profile is stale when its backing pi session tracking file
 * no longer exists at `<agent dir>/sessions/<sessionId>.json`. This can happen
 * when a conversation ends, is deleted, or the session system is reset.
 *
 * Named profiles (non-`_session-*`) are never touched.
 *
 * @param opts.dryRun - Report stale and active profiles without deleting.
 * @returns An object with `pruned` (removed, or stale when dryRun) and `kept` (active session profile names).
 */
export function pruneStaleSessionProfiles(opts: { dryRun?: boolean } = {}): {
	pruned: string[];
	kept: string[];
} {
	const result = { pruned: [] as string[], kept: [] as string[] };

	if (!existsSync(profilesRoot())) return result;

	let entries: string[];
	try {
		entries = readdirSync(profilesRoot());
	} catch {
		return result; // Can't read directory — best-effort
	}

	for (const entry of entries) {
		if (!isSessionProfile(entry)) continue;

		try {
			if (isSessionStale(entry)) {
				if (!opts.dryRun) deleteProfileDir(entry);
				result.pruned.push(entry);
			} else {
				result.kept.push(entry);
			}
		} catch {
			// Best-effort — skip problematic entries
		}
	}

	return result;
}
