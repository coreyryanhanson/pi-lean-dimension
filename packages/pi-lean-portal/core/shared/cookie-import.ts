/**
 * Cookie import/export — Netscape `cookies.txt` parsing and serialization,
 * plus the shared security-lift and paste-restore helpers for
 * `/web cookies import [<file>]` and `/web cookies export [<file>]`.
 *
 * All exports are pure logic (no I/O):
 *
 * - `parseCookiesTxt` converts a Netscape cookies.txt export into
 *   `StoredCookie[]`, skipping malformed lines with per-line reason codes
 *   (warn-and-import-the-rest; the only hard abort — zero importable
 *   cookies — is decided by the caller on `cookies.length === 0`).
 * - `serializeCookiesTxt` is the inverse of the parser: cookies back out
 *   to a Netscape cookies.txt export (for `/web cookies export`).
 * - `liftSecurityAttributes` is the single home for the security rule
 *   applied on both write paths (live-session sync and disk persist):
 *   on a lift-key collision, `httpOnly`/`secure` are upward-only and the
 *   existing `sameSite` wins when present — the Netscape format cannot
 *   express "not HttpOnly" (several exporters omit the `#HttpOnly_`
 *   marker), so an absent marker must never lower an existing attribute.
 *
 * @module
 */

import type { Cookie } from "../plugin-api.js";
import { compareCookies, cookieKey, normalizeDomain } from "./cookie.js";
import type { StoredCookie } from "./storage-state.js";

// ─── Constants ────────────────────────────────────────────────────────

/** Hard cap on a single import, in bytes — checked via `stat` for a file
 * (before the read, so a multi-GB path is refused without being slurped) or
 * via `Buffer.byteLength` for pasted text. Independent of the save-side
 * size *warning* threshold. */
export const MAX_COOKIE_IMPORT_BYTES = 10 * 1024 * 1024;

/** The same cap in whole MB, for user-facing copy. */
export const MAX_COOKIE_IMPORT_MB = Math.round(
	MAX_COOKIE_IMPORT_BYTES / (1024 * 1024),
);

/** Chromium's per-cookie cap (RFC 6265 §6.1) — name+value bytes, exclusive. */
const MAX_COOKIE_BYTES = 4096;

/** Playwright rejects `expires` above this at `addCookies` (year-9999 epoch-seconds cap). */
const MAX_COOKIE_EXPIRES = 253402300799;

/** Hostname-shape rule for the domain field (IP literals pass). */
const DOMAIN_RE = /^\.?[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/** Dotted-quad IPv4 literal — the dot rewrites are skipped for these. */
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

const MAX_DOMAIN_LENGTH = 253;

/** C0 and C1 control characters — engine-invalid in cookie names and values. */
// eslint-disable-next-line no-control-regex -- matching control characters is the entire purpose of this pattern
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;

// ─── Parsing ──────────────────────────────────────────────────────────

/** Reason codes reported per skipped line (non-sensitive, no cookie data). */
export type SkipReason =
	| "field-count"
	| "bool"
	| "expiry"
	| "engine-shape"
	| "value-length"
	| "empty-key";

export interface ParsedCookiesTxt {
	cookies: StoredCookie[];
	/** Malformed lines: 1-based line number plus a reason code. */
	skipped: Array<{ line: number; reason: SkipReason }>;
	/** Cookies dropped because they were already expired at parse time. */
	expired: number;
	/** Exact-key duplicate lines collapsed by last-wins dedupe. */
	duplicates: number;
}

/**
 * Parse a Netscape cookies.txt export (TAB-separated, 7 fields per line).
 *
 * Malformed lines are skipped and reported (never fatal); expired cookies
 * are dropped and counted before dedupe; exact-key duplicates collapse
 * last-wins. A dot-differing domain pair (`example.com` vs `.example.com`)
 * is two cookies — the leading dot is semantic scope, preserved as-is.
 *
 * `sameSite` is absent from the format, so every parsed cookie gets the
 * browser-default `"Lax"` — provisional for colliding keys (the lift keeps
 * the existing cookie's value) and a documented guess for fresh keys.
 * `httpOnly` is `true` only for `#HttpOnly_` lines; the explicit `false`
 * elsewhere is provisional — the lift keeps it from ever lowering an
 * existing attribute.
 *
 * @param text - The raw file contents.
 * @param nowSec - Current time in unix **seconds** (the `Cookie.expires`
 *                 unit) so expiry tests can be exact; defaults to now.
 */
export function parseCookiesTxt(
	text: string,
	nowSec: number = Math.floor(Date.now() / 1000),
): ParsedCookiesTxt {
	const skipped: ParsedCookiesTxt["skipped"] = [];
	let expired = 0;
	let duplicates = 0;

	// A leading UTF-8 BOM would break the `#`-comment check on the header
	// line and cascade into misleading field-count skips.
	const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);

	// Last-wins dedupe by the match key. Map.set on an existing key keeps
	// the first occurrence's position, so output order follows the file.
	const byKey = new Map<string, StoredCookie>();

	for (let i = 0; i < lines.length; i++) {
		const lineNo = i + 1;
		const raw = lines[i] as string;

		// Blank and whitespace-only lines (incl. tab-only padding) are not
		// malformed. A real cookie line always contains tabs, so this cannot
		// eat data — and trimEnd() must never run: it would delete the
		// trailing TAB of a cookie with an empty value.
		if (!/\S/.test(raw)) continue;

		let httpOnly = false;
		let content = raw;
		if (content.startsWith("#")) {
			if (content.startsWith("#HttpOnly_")) {
				httpOnly = true;
				content = content.slice("#HttpOnly_".length);
			} else {
				continue; // comment
			}
		}

		const fields = content.split("\t");
		if (fields.length !== 7) {
			skipped.push({ line: lineNo, reason: "field-count" });
			continue;
		}
		const [domainRaw, subRaw, pathRaw, secureRaw, expiresRaw, name, value] =
			fields as [string, string, string, string, string, string, string];

		// Accept TRUE/FALSE case-insensitively for both boolean fields; any
		// other token is garbage and must not coerce to false.
		const subTok = subRaw.toUpperCase();
		const secTok = secureRaw.toUpperCase();
		if (
			(subTok !== "TRUE" && subTok !== "FALSE") ||
			(secTok !== "TRUE" && secTok !== "FALSE")
		) {
			skipped.push({ line: lineNo, reason: "bool" });
			continue;
		}
		const secure = secTok === "TRUE";
		const includeSubdomains = subTok === "TRUE";

		// Strict expiry: digits only (parseInt would silently truncate
		// `9999999999junk`), safe-integer range, and only 0/-1 mean "session".
		if (
			!/^-?\d+$/.test(expiresRaw) ||
			!Number.isSafeInteger(Number(expiresRaw)) ||
			(Number(expiresRaw) < 0 && Number(expiresRaw) !== -1)
		) {
			skipped.push({ line: lineNo, reason: "expiry" });
			continue;
		}
		const rawExpires = Number(expiresRaw);
		const expires = rawExpires === 0 || rawExpires === -1 ? -1 : rawExpires;

		if (!domainRaw || !name) {
			skipped.push({ line: lineNo, reason: "empty-key" });
			continue;
		}

		// Engine-shape gate — one bad cookie in the merged set would brick
		// every later navigate on the profile (throw-class) or be silently
		// dropped while inflating the imported count (drop-class); either
		// way it must never enter storage-state.json.
		if (
			(expires !== -1 && expires > MAX_COOKIE_EXPIRES) ||
			domainRaw.length > MAX_DOMAIN_LENGTH ||
			!DOMAIN_RE.test(domainRaw) ||
			/^\s*$/.test(name) ||
			CONTROL_CHARS_RE.test(name) ||
			CONTROL_CHARS_RE.test(value) ||
			// __Host- with a non-/ path (an empty path field stores as /), a dotted
			// domain, or includeSubdomains=TRUE (the rewrite would add the dot) —
			// all engine-rejected shapes.
			(name.startsWith("__Host-") &&
				((pathRaw || "/") !== "/" ||
					domainRaw.startsWith(".") ||
					includeSubdomains))
		) {
			skipped.push({ line: lineNo, reason: "engine-shape" });
			continue;
		}

		// String.length counts UTF-16 units; the engine cap is bytes.
		if (Buffer.byteLength(name + value, "utf-8") > MAX_COOKIE_BYTES) {
			skipped.push({ line: lineNo, reason: "value-length" });
			continue;
		}

		// The includeSubdomains flag is the authority on scope: dotless TRUE
		// gains a dot (some exporters omit it), dotted FALSE loses it (a kept
		// dot would widen a host-only cookie to subdomains). IP literals get
		// neither rewrite — `.192.168.1.1` is a cookie Playwright rejects.
		let domain = domainRaw.toLowerCase();
		if (!IPV4_RE.test(domain)) {
			if (includeSubdomains && !domain.startsWith(".")) domain = `.${domain}`;
			else if (!includeSubdomains) domain = domain.replace(/^\./, "");
		}

		const cookie: StoredCookie = {
			name,
			value,
			domain,
			path: pathRaw || "/",
			expires,
			httpOnly,
			secure,
			sameSite: "Lax",
		};

		// Expired-drop runs before dedupe: if dedupe ran first, an expired
		// last-wins duplicate would discard a valid earlier line.
		if (cookie.expires > 0 && cookie.expires <= nowSec) {
			expired++;
			continue;
		}

		const key = cookieKey(cookie);
		if (byKey.has(key)) duplicates++;
		byKey.set(key, cookie);
	}

	return { cookies: [...byKey.values()], skipped, expired, duplicates };
}

// ─── Serialization ───────────────────────────────────────────────────

export interface SerializedCookiesTxt {
	/** The Netscape cookies.txt text, header comment and trailing newline included. */
	text: string;
	/** Cookies omitted because the format cannot represent them: no domain, control characters in name, path or value, or an expiry past the engine cap. */
	unrepresentable: number;
}

/**
 * Serialize cookies to a Netscape cookies.txt export — the inverse of
 * `parseCookiesTxt`, so an export re-imports into the same cookie set.
 * `sameSite` has no field in the format and is dropped; on re-import the
 * lift keeps an existing cookie's value from ever being lowered. Output
 * order is the shared display order, matching `list` and the picker.
 */
export function serializeCookiesTxt(
	cookies: ReadonlyArray<Cookie>,
): SerializedCookiesTxt {
	const lines = [
		"# Netscape HTTP Cookie File",
		"# This is a generated file! Do not edit.",
		"",
	];
	let unrepresentable = 0;
	for (const c of [...cookies].sort(compareCookies)) {
		if (
			c.domain === undefined ||
			c.domain === "" ||
			// Tab/newline would corrupt the TSV line; other control chars are
			// engine-invalid anyway (parse rejects the same set).
			CONTROL_CHARS_RE.test(c.name) ||
			CONTROL_CHARS_RE.test(c.value) ||
			(c.path !== undefined && CONTROL_CHARS_RE.test(c.path)) ||
			// An expiry past the cap would parse back as engine-shape-skipped,
			// silently losing the cookie on re-import.
			(c.expires !== undefined && c.expires > MAX_COOKIE_EXPIRES)
		) {
			unrepresentable++;
			continue;
		}
		// The subdomains flag is the leading dot: TRUE for a dotted domain,
		// FALSE for a host-only one — the same authority parseCookiesTxt uses,
		// so a round-trip preserves the dot variant (IP literals included).
		const includeSubdomains = c.domain.toLowerCase().startsWith(".");
		lines.push(
			(c.httpOnly ? "#HttpOnly_" : "") +
				[
					c.domain.toLowerCase(),
					includeSubdomains ? "TRUE" : "FALSE",
					c.path || "/",
					c.secure ? "TRUE" : "FALSE",
					c.expires === undefined || c.expires <= 0 ? 0 : c.expires,
					c.name,
					c.value,
				].join("\t"),
		);
	}
	return { text: lines.join("\n") + "\n", unrepresentable };
}

// ─── Paste-mode tab restore ───────────────────────────────────────────

type RestorePastedTabsResult = { ok: true; text: string } | { ok: false };

/** A space run of 5–7 (plus any whole 4-groups) whose length is not a
 * multiple of 4 — the one shape a pasted-text restore cannot decode. The
 * anchors make it run-anchored, so 8- and 12-space runs (decodable as two
 * or three tabs) never match. */
const AMBIGUOUS_SPACE_RUN_RE = /(?<! ) {5,7}(?: {4})*(?! )/;

/**
 * Invert pi-tui's paste handling: the editor expands every pasted TAB to
 * 4 spaces, so a pasted Netscape export loses its delimiters. Runs only
 * when the text contains no real tab — a real export parses as-is, making
 * the restore self-disabling. On the restore path a 5+ space run whose
 * length is not a multiple of 4 could be real spaces plus an expanded tab;
 * the misparse would be silent, so refuse instead of guessing.
 *
 * shortcut: assumes pi-tui expands pasted tabs; when it preserves them,
 * delete this helper entirely.
 */
export function restorePastedTabs(text: string): RestorePastedTabsResult {
	if (/\t/.test(text)) return { ok: true, text };
	if (AMBIGUOUS_SPACE_RUN_RE.test(text)) return { ok: false };
	return { ok: true, text: text.replace(/ {4}/g, "\t") };
}

// ─── Security lift ────────────────────────────────────────────────────

export interface LiftResult {
	cookies: StoredCookie[];
	/** Lift keys of colliding cookies — imported values replaced existing/live cookies. Dedupes when one incoming set is lifted against several jars. */
	collidedKeys: string[];
	/** Lift keys of cookies dropped by the post-lift `__Secure-`/`__Host-` prefix gate — dedupes like `collidedKeys`. */
	rejectedKeys: string[];
}

/**
 * Merge imported cookies against existing (on-disk or live-jar) cookies
 * with security attributes never lowered: on a lift-key collision,
 * `httpOnly`/`secure` are upward-only in both directions and `sameSite`
 * keeps the existing value when present, falling back to the incoming
 * parsed value when the existing cookie lacks the field. Values and
 * expiries are file-wins — the same incoming-wins rule the disk merge
 * already applies. Fresh keys pass through unchanged.
 *
 * The lift key is the match key with the leading domain dot stripped
 * (dot-blind), derived by re-calling `cookieKey` on normalized fields —
 * never by editing the composite string. Dot-variant pairs stay two
 * cookies (identity is dot-aware) but the lift matches across the dot,
 * so a marker-less import cannot shadow a stored `.example.com` secret
 * with a script-readable duplicate. When several existing cookies share
 * a dot-blind key, booleans OR across matches and `sameSite` comes from
 * the first match carrying the field.
 *
 * Also owns the post-lift prefix gate: a `__Secure-`/`__Host-` cookie is
 * dropped (its key lands in `rejectedKeys`) only if it *still* carries
 * `secure: false` after the lift — parse-time rejection would defeat the
 * repair the lift exists for.
 */
export function liftSecurityAttributes(
	existing: Cookie[],
	incoming: StoredCookie[],
): LiftResult {
	const liftKey = (c: {
		name: string;
		domain?: string;
		path?: string;
	}): string =>
		cookieKey({
			name: c.name,
			domain: normalizeDomain(c.domain ?? ""),
			path: c.path ?? "",
		});

	const byKey = new Map<string, Cookie[]>();
	for (const c of existing) {
		const key = liftKey(c);
		const list = byKey.get(key);
		if (list) list.push(c);
		else byKey.set(key, [c]);
	}

	const cookies: StoredCookie[] = [];
	const collidedKeys: string[] = [];
	const rejectedKeys: string[] = [];

	for (const c of incoming) {
		const key = liftKey(c);
		let lifted = c;
		const matches = byKey.get(key);
		if (matches) {
			collidedKeys.push(key);
			let httpOnly = c.httpOnly;
			let secure = c.secure;
			let sameSite: Cookie["sameSite"];
			for (const m of matches) {
				if (m.httpOnly === true) httpOnly = true;
				if (m.secure === true) secure = true;
				if (sameSite === undefined && m.sameSite !== undefined) {
					sameSite = m.sameSite;
				}
			}
			lifted = { ...c, httpOnly, secure, sameSite: sameSite ?? c.sameSite };
		}
		if (
			!lifted.secure &&
			(lifted.name.startsWith("__Secure-") || lifted.name.startsWith("__Host-"))
		) {
			rejectedKeys.push(key);
			continue;
		}
		cookies.push(lifted);
	}

	return { cookies, collidedKeys, rejectedKeys };
}
