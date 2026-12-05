/**
 * Cookie identity vocabulary shared by the cookie flows: the composite
 * slot key (state merges, sweep dedupe, picker rows, fan-out), the
 * removal-predicate type, and the dot-blind domain bucket (forget
 * matching, domain-picker rows).
 *
 * Two normalizations with opposite leading-dot handling live here by
 * design; both lowercase — the one normalization the engines themselves
 * apply:
 * - `cookieKey` preserves the leading dot: it is semantic (host-only vs
 *   domain-wide scope), so dot-variant pairs are distinct cookies.
 * - `normalizeDomain` drops the leading dot: `example.com` and
 *   `.example.com` are one bucket for dot-blind matching; a subdomain
 *   never normalizes into its parent.
 */

/** Composite key identifying a unique cookie slot by name+domain+path.
 * The leading dot is preserved (see the module doc) so dot-variant pairs
 * stay distinct slots — engine-written state and hand-edited
 * uppercase-domain state still merge into one slot. */
export function cookieKey(c: {
	name: string;
	domain: string;
	path: string;
}): string {
	return `${c.name}|${c.domain.toLowerCase()}|${c.path}`;
}

/** Dot-blind domain normalization: drop the leading-dot variant and
 * lowercase (see the module doc). */
export function normalizeDomain(domain: string): string {
	return (domain.startsWith(".") ? domain.slice(1) : domain).toLowerCase();
}

/** Deterministic display order for cookie rows and lists: dot-blind by
 * domain, then name, then path — so the live-jar view and the disk view
 * of one profile render identically and line-align for comparison. */
export function compareCookies(
	a: { name: string; domain?: string; path?: string },
	b: { name: string; domain?: string; path?: string },
): number {
	return (
		normalizeDomain(a.domain ?? "").localeCompare(
			normalizeDomain(b.domain ?? ""),
		) ||
		a.name.localeCompare(b.name) ||
		(a.path ?? "").localeCompare(b.path ?? "")
	);
}

/**
 * Predicate selecting the cookies a curated removal targets, over the
 * fields shared by every cookie record (`StoredCookie`, the live sweep's
 * `Cookie`). Jar records may omit `domain`/`path`; a cookie without them
 * cannot be matched exactly and must never be removed, so predicates
 * return false for them.
 */
export type CookieFilter = (cookie: {
	name: string;
	domain?: string;
	path?: string;
}) => boolean;
