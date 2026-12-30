import { contextKeyFor } from "./context-key.js";
import { getProfileLabel } from "./storage-state.js";

/**
 * Session manager — tracks browser session records per context key.
 *
 * A record's `taskId` is the conversation's base id (tool/command-facing);
 * its `contextKey` is the plugin-facing id for one live context on one
 * backend (`taskId + "-" + hex(backendName)`). Records are stored by
 * context key; an active pointer per conversation names the record that
 * non-navigate operations target, while other records remain parked. Framework
 * modules are the sole writers; plugins receive context keys and never read
 * session records.
 */

/** Runtime state of a single browsing session */
export interface BrowserSession {
	/** Conversation base task id (tool/command-facing) */
	taskId: string;
	/** Plugin-facing context key identifying this live context */
	contextKey: string;
	/** Name of the plugin this session is bound to */
	pluginName: string;
	/** Live-instance token matching the disconnect sink's `origin` */
	origin?: string;
	/** The URL currently loaded in this session */
	currentUrl?: string;
	/** Page title if available */
	currentTitle?: string;
	/** Stable hash of the last snapshot's accessibility tree (for DOM-change detection) */
	currentSnapshotFingerprint?: string;
	/** Timestamp when element cache was last populated (for staleness detection) */
	cachePopulatedAt?: number;
	/** Timestamp of the last interaction that may have mutated the DOM */
	lastInteractionAt?: number;
	/** Whether the session has crashed and needs recovery */
	crashed: boolean;
	/** Whether to auto-save storage state on cleanup */
	persistState?: boolean;
	/** Profile name used for this session (undefined = default) */
	profileName?: string;
	/** pi session ID for session-scoped profiles */
	piSessionId?: string;
}

type SessionUpdates = Omit<
	Partial<BrowserSession>,
	"taskId" | "contextKey" | "profileName" | "origin"
> & {
	/** `null` clears the field instead of setting it */
	profileName?: string | null;
	origin?: string | null;
};

class SessionManager {
	/** Records keyed by contextKey. */
	#sessions = new Map<string, BrowserSession>();
	/** Active contextKey per conversation base task id. */
	#active = new Map<string, string>();

	private _activeRecord(taskId: string): BrowserSession | undefined {
		const contextKey = this.#active.get(taskId);
		return contextKey === undefined
			? undefined
			: this.#sessions.get(contextKey);
	}

	/**
	 * Upsert a record without changing the conversation's active pointer.
	 * Navigation creates/updates its target record first and activates it only
	 * after the navigation validates.
	 */
	ensureSessionRecord(
		taskId: string,
		pluginName: string,
		contextKey: string = contextKeyFor(taskId, pluginName),
	): BrowserSession {
		const existing = this.#sessions.get(contextKey);
		if (existing) {
			existing.pluginName = pluginName;
			return existing;
		}
		const session: BrowserSession = {
			taskId,
			contextKey,
			pluginName,
			crashed: false,
		};
		this.#sessions.set(contextKey, session);
		return session;
	}

	/** The conversation's active record (by base task id). */
	getActiveSession(taskId: string): BrowserSession | undefined {
		return this._activeRecord(taskId);
	}

	/** A record by its plugin-facing context key. */
	getSessionByContextKey(contextKey: string): BrowserSession | undefined {
		return this.#sessions.get(contextKey);
	}

	/** Whether `contextKey` is the active record of its conversation. */
	isActiveContextKey(contextKey: string): boolean {
		const record = this.#sessions.get(contextKey);
		return (
			record !== undefined && this.#active.get(record.taskId) === contextKey
		);
	}

	setActiveSession(taskId: string, contextKey: string): void {
		const record = this.#sessions.get(contextKey);
		if (!record || record.taskId !== taskId) return;
		this.#active.set(taskId, contextKey);
	}

	/**
	 * Update a session record by its plugin-facing context key.
	 * This is framework-owned; plugins never call it.
	 */
	updateSessionByContextKey(contextKey: string, updates: SessionUpdates): void {
		const session = this.#sessions.get(contextKey);
		if (!session) return;
		if (updates.profileName === null) delete session.profileName;
		else if (updates.profileName !== undefined)
			session.profileName = updates.profileName;
		if (updates.origin === null) delete session.origin;
		else if (updates.origin !== undefined) session.origin = updates.origin;
		if (updates.pluginName !== undefined)
			session.pluginName = updates.pluginName;
		if (updates.currentUrl !== undefined)
			session.currentUrl = updates.currentUrl;
		if (updates.currentTitle !== undefined)
			session.currentTitle = updates.currentTitle;
		if (updates.currentSnapshotFingerprint !== undefined)
			session.currentSnapshotFingerprint = updates.currentSnapshotFingerprint;
		if (updates.cachePopulatedAt !== undefined)
			session.cachePopulatedAt = updates.cachePopulatedAt;
		if (updates.lastInteractionAt !== undefined)
			session.lastInteractionAt = updates.lastInteractionAt;
		if (updates.crashed !== undefined) session.crashed = updates.crashed;
		if (updates.persistState !== undefined)
			session.persistState = updates.persistState;
		if (updates.piSessionId !== undefined)
			session.piSessionId = updates.piSessionId;
	}

	// ─── Session lifecycle ────────────────────────────────────────────

	removeSessionByContextKey(contextKey: string): void {
		const record = this.#sessions.get(contextKey);
		if (!record) return;
		const wasActive = this.#active.get(record.taskId) === contextKey;
		this.#sessions.delete(contextKey);
		if (wasActive) this.#active.delete(record.taskId);
	}

	removeAll(): void {
		this.#sessions.clear();
		this.#active.clear();
	}

	/**
	 * Get a display symbol for a plugin name.
	 * Known plugins get short symbols; unknown plugins get the first 3 chars.
	 */
	pluginSymbol(pluginName: string): string {
		switch (pluginName) {
			case "chromium":
				return "PW";
			case "firefox":
				return "FF";
			case "chromium-remote":
				return "CR";
			case "firefox-remote":
				return "FR";
			default:
				// Return up to 3 uppercase chars for custom plugins
				return pluginName.slice(0, 3).toUpperCase();
		}
	}

	/**
	 * Status body for the TUI status bar. `profiles: false` suppresses
	 * profile information (the single-session bracket tag and the
	 * multi-session grouped profile list) while keeping plugin symbol,
	 * domain, session counts, and crash counts — used when the bar renders
	 * the profile separately as the resolved target.
	 */
	getStatus(options?: { profiles?: boolean }): string {
		const showProfiles = options?.profiles !== false;
		const active = this.getActiveSessions();
		const crashed = Array.from(this.#sessions.values()).filter(
			(s) => s.crashed,
		);
		const withCrashed = (status: string): string =>
			crashed.length > 0 ? `${status} · ${crashed.length} crashed` : status;

		if (active.length === 0) {
			if (crashed.length > 0) {
				return `${crashed.length} crashed`;
			}
			return "idle";
		}
		if (active.length === 1) {
			const s = active[0]!;
			const domain = s.currentUrl ? extractDomain(s.currentUrl) : undefined;
			const sym = this.pluginSymbol(s.pluginName);
			const profileTag =
				showProfiles && s.profileName
					? ` [${profileDisplayName(s.profileName)}]`
					: "";
			return withCrashed(
				domain ? `${sym}: ${domain}${profileTag}` : `${sym}${profileTag}`,
			);
		}
		const sym = this.pluginSymbol(active[0]!.pluginName);
		if (!showProfiles) {
			return withCrashed(`${active.length} active (${sym})`);
		}
		// Multiple active sessions — group by profile
		const byProfile = new Map<string, number>();
		for (const s of active) {
			const key = s.profileName ?? "ephemeral";
			byProfile.set(key, (byProfile.get(key) ?? 0) + 1);
		}
		const profileParts = Array.from(byProfile.entries()).map(([name, count]) =>
			count > 1
				? `${profileDisplayName(name)}×${count}`
				: profileDisplayName(name),
		);
		return withCrashed(
			`${active.length} active (${sym}): ${profileParts.join(", ")}`,
		);
	}

	/** Active records only (one per conversation), excluding crashed/unstarted. */
	getActiveSessions(): BrowserSession[] {
		const seen = new Set<string>();
		const result: BrowserSession[] = [];
		for (const contextKey of this.#active.values()) {
			if (seen.has(contextKey)) continue;
			seen.add(contextKey);
			const record = this.#sessions.get(contextKey);
			if (record && record.currentUrl && !record.crashed) {
				result.push(record);
			}
		}
		return result;
	}

	/**
	 * Sessions with a running, non-crashed context — including records whose
	 * first navigation has not resolved yet and parked contexts. This is the
	 * liveness predicate for jar sweeps and import syncs; see getActiveSessions
	 * for the display view of the same records.
	 */
	getRunningSessions(): BrowserSession[] {
		return Array.from(this.#sessions.values()).filter((s) => !s.crashed);
	}

	/** All records (active and parked, crashed included). */
	getAllSessions(): BrowserSession[] {
		return Array.from(this.#sessions.values());
	}

	/** All records belonging to one conversation, crashed included. */
	getSessionsForConversation(taskId: string): BrowserSession[] {
		return Array.from(this.#sessions.values()).filter(
			(s) => s.taskId === taskId,
		);
	}

	/**
	 * Profile baseline for a conversation: the active record's profile when one
	 * exists, otherwise any remaining record's profile. `undefined` means the
	 * conversation has no records; `null` means a record exists with no profile.
	 */
	getProfileBaseline(taskId: string): string | null | undefined {
		const active = this._activeRecord(taskId);
		if (active) return active.profileName ?? null;
		for (const record of this.#sessions.values()) {
			if (record.taskId === taskId) return record.profileName ?? null;
		}
		return undefined;
	}

	/** All records (active and parked) belonging to a pi session id. */
	getSessionsByPiSessionId(piSessionId: string): BrowserSession[] {
		return Array.from(this.#sessions.values()).filter(
			(s) => s.piSessionId === piSessionId,
		);
	}
}

/**
 * Short display name for a profile in the TUI status bar.
 * Session-scoped profiles render as a "📋 session" badge; named profiles show
 * their name; "ephemeral" (no profile) label shows as-is.
 */
function profileDisplayName(name: string): string {
	if (name === "ephemeral") return "ephemeral";
	return getProfileLabel(name);
}

function extractDomain(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return url;
	}
}

export const sessionManager = new SessionManager();
