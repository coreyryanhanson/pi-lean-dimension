import {
	ensureProfileDir,
	isSessionProfile,
	listNamedProfiles,
	sanitizeProfileName,
	sessionProfileName,
} from "./shared/storage-state.js";
import { loadFullConfig } from "./plugin-config.js";
import { getConversationDefaultProfile } from "./shared/portal-state.js";

/** How a caller treats an unresolvable piSessionId in "session" mode:
 * "refuse" surfaces it as a refusal; "fallback-none" warns and proceeds
 * without persistence. */
export type UnresolvableSessionPolicy = "refuse" | "fallback-none";

/** Which profile an operation acts on, resolved end-to-end: `session` and
 * `named` carry the profile name; `none` carries whether a requested
 * `session` target degraded (unresolvable pi session id under the
 * `fallback-none` policy) versus a deliberate `none`; `refusal` carries the
 * agent-actionable error. Callers own what happens next with each kind
 * (navigate's existence/materialization policy, the cookie commands' none
 * policy, the footer's rendering). */
export type ProfileTarget =
	| { kind: "session" | "named"; profileName: string }
	| { kind: "none"; degraded: boolean }
	| { kind: "refusal"; error: string };

/** The tier inputs of profile resolution as pure data: precedence is
 * `explicit` > `conversationDefault` > `recordBaseline` > `settingsDefault`,
 * with `piSessionId` resolving `session`-mode targets. `recordBaseline` is
 * `undefined` when the conversation has no records, `null` when a record
 * exists with no profile (an explicit `none` target), otherwise the record's
 * profile name. */
export interface ProfileTiers {
	explicit?: string | undefined;
	conversationDefault?: string | undefined;
	recordBaseline?: string | null | undefined;
	settingsDefault?: string | undefined;
	piSessionId?: string | undefined;
}

/** Gather the ambient tier inputs — the one place profile resolution reads
 * module state. The conversation default comes from portal-state, the
 * settings default `browser.defaultProfile` from the cached config, and the
 * pi session id from the extension context. Callers pass the snapshot to
 * `resolveProfileTarget`, which stays pure: every consumer resolves the
 * defaults identically by construction, and unit tests pass literal tiers
 * without seeding state. */
export function gatherProfileTiers(
	ctx: { sessionManager?: { getSessionId?: () => string | undefined } },
	explicit?: string | undefined,
): ProfileTiers {
	return {
		explicit,
		conversationDefault: getConversationDefaultProfile(),
		settingsDefault: loadFullConfig().browser.defaultProfile,
		piSessionId: ctx.sessionManager?.getSessionId?.(),
	};
}

/** Resolve which profile an operation acts on, in one step: the precedence
 * merge over the gathered tiers, then mode resolution — none / session /
 * named, including the foreign-`_session-*` refusal. Pure: every ambient
 * value arrives via `gatherProfileTiers`. The caller owns each kind's
 * downstream policy (`resolveNavigateProfile` for navigate, the cookie
 * commands' none policy, the footer's rendering). */
export function resolveProfileTarget(
	tiers: ProfileTiers,
	onUnresolvableSession: UnresolvableSessionPolicy,
): ProfileTarget {
	const {
		explicit,
		conversationDefault,
		recordBaseline,
		settingsDefault,
		piSessionId,
	} = tiers;
	const baselineInput =
		recordBaseline === undefined
			? settingsDefault
			: recordBaseline === null
				? "none"
				: recordBaseline;
	const input = (explicit ?? conversationDefault ?? baselineInput)?.trim();

	if (input === undefined || input === "none") {
		return { kind: "none", degraded: false };
	}
	if (input === "session") {
		try {
			return {
				kind: "session",
				profileName: sessionProfileName(piSessionId ?? ""),
			};
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			if (onUnresolvableSession === "refuse") {
				return {
					kind: "refusal",
					error:
						`Cannot resolve the session profile: ${detail}. ` +
						`Set a named profile instead: /web profile <name>.`,
				};
			}
			// Can't resolve session profile without piSessionId — fall back with warning
			console.warn(
				"[pi-lean-portal] profile='session' requested but piSessionId unavailable. " +
					"Falling back to profile='none'.",
			);
			return { kind: "none", degraded: true };
		}
	}

	// Named profile
	let name: string;
	try {
		name = sanitizeProfileName(input);
	} catch (err) {
		return {
			kind: "refusal",
			error: err instanceof Error ? err.message : String(err),
		};
	}
	if (isSessionProfile(name)) {
		// `_session-*` names are internal. Accept only the one this
		// conversation owns — any other would adopt another conversation's
		// cookies. Session dirs materialize at save time; a missing dir just
		// yields fresh state.
		if (piSessionId && name === sessionProfileName(piSessionId)) {
			return { kind: "session", profileName: name };
		}
		return {
			kind: "refusal",
			error:
				`Profile '${name}' is managed internally. ` +
				`Use profile="session" to persist for this conversation, ` +
				`or profile="none" for a clean slate.`,
		};
	}
	return { kind: "named", profileName: name };
}

/**
 * Resolve the profile for a navigate call: `resolveProfileTarget` over the
 * gathered tiers for the precedence merge and mode resolution, plus
 * navigate's own policy layer. `profileSource` says who supplied a non-empty
 * tier: "agent" names are refused when the profile dir doesn't exist,
 * "conversation" names (any default) are materialized. Validation failures
 * and refusals return `kind: "refusal"` — navigate() turns that into a
 * navFailure without touching session state.
 */
export function resolveNavigateProfile(
	tiers: ProfileTiers,
	profileSource: "agent" | "conversation",
): ProfileTarget {
	const { piSessionId } = tiers;
	const target = resolveProfileTarget(tiers, "fallback-none");
	if (target.kind === "refusal") {
		return target;
	}
	if (target.kind === "none") {
		return { kind: "none", degraded: false };
	}
	const name = target.profileName;
	if (isSessionProfile(name)) {
		// Own session profile — no existence enforcement (the core refused
		// foreign `_session-*` names; dirs materialize at save time).
		return { kind: "session", profileName: name };
	}
	const names = listNamedProfiles();
	if (!names.includes(name)) {
		if (profileSource === "agent") {
			// Agent-typed name — refuse rather than lazy-create a likely typo.
			return {
				kind: "refusal",
				error: formatProfileRefusal(name, names),
			};
		}
		// Conversation default or settings default — a user-declared profile
		// materializes on first use (e.g. a dotfile-synced settings.json on a
		// fresh machine, or a /web profile default whose dir lapsed).
		try {
			ensureProfileDir(name);
		} catch (err) {
			console.warn(
				`[pi-lean-portal] Failed to create directory for default profile '${name}' — falling back: ${err instanceof Error ? err.message : String(err)}`,
			);
			// Mirror the session/none selection used when 'session' can't resolve.
			if (piSessionId) {
				return {
					kind: "session",
					profileName: sessionProfileName(piSessionId),
				};
			}
			return { kind: "none", degraded: false };
		}
	}
	return { kind: "named", profileName: name };
}

/** Agent-actionable refusal for a nonexistent named profile. The profile
 * list is capped at 10; the session/none fallback is listed last so it
 * doesn't read as the recommended move. */
export function formatProfileRefusal(name: string, names: string[]): string {
	const shown = names.slice(0, 10);
	const more = names.length - shown.length;
	return [
		`Profile '${name}' does not exist.`,
		names.length === 0
			? "No named profiles exist yet."
			: `Existing profiles: ${shown.join(", ")}${more > 0 ? ` …and ${more} more` : ""}`,
		`To use this profile, ask the user to create it first: /web profile create ${name}`,
		`To browse now without it, retry with profile="session" or profile="none" — cookies will NOT be saved to '${name}'.`,
	].join("\n");
}
