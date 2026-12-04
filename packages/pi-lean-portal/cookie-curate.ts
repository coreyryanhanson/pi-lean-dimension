/**
 * Curation policy for `/web cookies remove` / `forget` — the pure,
 * context-free half of the curated-removal flow: argument parsing, match
 * predicates, the pre-removal gate, and the per-session outcome rendering.
 * The command handler (browser-cookies.ts) owns dispatch and notification,
 * and the picker dialogs live in cookie-picker.ts; this module owns the
 * decisions, so they are unit-testable without a mocked ExtensionContext.
 *
 * The removal itself runs through the shared destructive-write lifecycle
 * (`sweepFilteredJar` / `clearProfileState` in core/live-jars.ts);
 * nothing here touches a browser, the disk, or the TUI.
 */

import type { Cookie } from "./core/plugin-api.js";
import {
	normalizeDomain,
	type CookieFilter,
} from "./core/shared/cookie.js";
import type { SweepSessionOutcome } from "./core/live-jars.js";

/** Split a curated subcommand's payload into its argument and the
 * `--confirm` flag. The trailing `--confirm` token is the flag; the
 * remainder (trimmed) is the case-preserved name or domain. */
export function splitConfirm(rest: string): { arg: string; confirm: boolean } {
	if (/^--confirm$/i.test(rest)) return { arg: "", confirm: true };
	const m = rest.match(/^(.*?)\s+--confirm$/i);
	if (m) return { arg: m[1]?.trim() ?? "", confirm: true };
	return { arg: rest.trim(), confirm: false };
}

/** `remove <name>`: exact, case-sensitive name equality over the shared
 * cookie shape. A jar cookie without `domain`/`path` matches here but
 * cannot form an exact triple — the fan-out skips it (never a name-only
 * clear). */
export function nameFilter(name: string): CookieFilter {
	return (c) => c.name === name;
}

/** `forget <domain>`: dot-blind equality — input and cookie domain are
 * both normalized, so `example.com` matches `example.com` and
 * `.example.com` while `api.example.com` matches only its own dot-variant,
 * never the parent domain. Never sent to the plugin as a `domain` filter —
 * the plugin filter is exact and cannot express this matching. */
export function domainFilter(domain: string): CookieFilter {
	const want = normalizeDomain(domain);
	return (c) => c.domain !== undefined && normalizeDomain(c.domain) === want;
}

/** Render up to 10 items, then "…and N more" — the notify readability
 * cap for cookie names and matching domains. */
export function cappedList(items: string[]): string {
	const shown = items.slice(0, 10);
	if (items.length > 10) shown.push(`…and ${items.length - 10} more`);
	return shown.join(", ");
}

/** The pre-removal gate over the target view's matched cookies: null
 * proceeds; a result is the refusal to notify. The multi-match `remove`
 * refusal precedes the `--confirm` refusal — with several cookies sharing
 * the name, disambiguation (the TUI picker) is what's missing, not
 * confirmation. */
export function curateGate(opts: {
	verb: "remove" | "forget";
	arg: string;
	phrase: string;
	confirm: boolean;
	matched: Cookie[];
}): { msg: string; severity: "info" | "warning" } | null {
	const { verb, arg, phrase, confirm, matched } = opts;
	const subject =
		verb === "remove" ? `named '${arg}'` : `with domain '${arg}'`;
	if (verb === "remove" && matched.length > 1) {
		const domains = [...new Set(matched.map((c) => c.domain ?? "?"))];
		return {
			severity: "warning",
			msg:
				`${matched.length} cookie(s) ${subject} in ${phrase} ` +
				`(domains: ${cappedList(domains)}). Nothing was removed — ` +
				"several cookies share the name; pick them in the TUI.",
		};
	}
	if (!confirm) {
		if (matched.length === 0) {
			return {
				severity: "info",
				msg: `No cookies ${subject} in ${phrase}.`,
			};
		}
		return {
			severity: "warning",
			msg:
				`Removing cookie(s) ${subject} from ${phrase} requires ` +
				`confirmation — ${matched.length} matching cookie(s). ` +
				`Run /web cookies ${verb} ${arg} --confirm. Nothing was removed.`,
		};
	}
	return null;
}

/** Per-session render lines for a filtered sweep's outcomes. `partial` and
 * `failed` carry the stale-jar warning (⚠): the session's next save may
 * restore the removed cookies. A read-failure outcome (total 0) warns that
 * any matches it holds may be restored — the jar could not be enumerated.
 * A session with zero matches cannot revive anything, so it renders no
 * line — the sweep still counts it, the report just stays quiet about it. */
export function sweepOutcomeLines(sessions: SweepSessionOutcome[]): string[] {
	return sessions
		.map((s): string | null => {
			if (s.status === "removed") {
				return s.removed > 0
					? `   Session ${s.taskId}: removed ${s.removed} matched cookie(s).`
					: null;
			}
			if (s.status === "partial") {
				return `   ⚠ Session ${s.taskId}: removed ${s.removed} of ${s.total} matched cookie(s) — its next save may restore the removed cookies.`;
			}
			return s.total > 0
				? `   ⚠ Session ${s.taskId}: none of ${s.total} matched cookie(s) could be removed — its stale jar's next save may restore them.`
				: `   ⚠ Session ${s.taskId}: its jar could not be read — any matching cookies it holds may be restored by its next save.`;
		})
		.filter((line): line is string => line !== null);
}

/** The shared live-flow failure refusal: a jar that could not be read or
 * cleared must not have its matches treated as absent — its next save
 * could revive a removal — so every verified-alive live failure refuses
 * with the recovery remedy and nothing modified. */
export function liveFailureNotice(
	action: "read" | "clear",
	subject: string,
	error: string,
): string {
	return (
		`Failed to ${action} ${subject}: ${error}. ` +
		"Nothing was modified — re-navigate to recover the session and try again."
	);
}
