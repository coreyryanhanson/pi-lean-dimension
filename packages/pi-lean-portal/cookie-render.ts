/**
 * Human-facing rendering for the `/web cookies` subcommands: the aligned
 * cookie table, the live-list wrapper, and the shared refusal/degrade
 * notices. Line-building is pure; the only context touch is the final
 * `ctx.ui.notify`, so the column set, truncation rule, and table alignment
 * stay testable without a mocked `ExtensionContext`. The cookie command flows
 * (`cookies-*.ts`) own dispatch and flow control.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Cookie } from "./core/plugin-api.js";
import { compareCookies } from "./core/shared/cookie.js";
import { isSessionProfile } from "./core/shared/storage-state.js";

/** Column widths over the full row pool (headers included) — computed
 * once over the whole pool so alignment holds while a filtered window
 * moves. */
export function columnWidths(rows: string[][], headers?: string[]): number[] {
	const widths: number[] = [];
	const widen = (s: string, i: number) => {
		widths[i] = Math.max(widths[i] ?? 0, s.length);
	};
	headers?.forEach(widen);
	for (const row of rows) row.forEach(widen);
	return widths;
}

/** Columns joined with two-space gaps, each padded to its column width
 * (the last column is left unpadded). */
export function padColumns(cols: string[], widths: number[]): string {
	return cols
		.map((c, i) => (i < cols.length - 1 ? c.padEnd(widths[i] ?? 0) : c))
		.join("  ");
}

/** The shared Expires column value — date-only, so the notify table and
 * the picker render the same timestamp; `Session` without an expiry. */
export function formatCookieExpiry(expires: number | undefined): string {
	return expires && expires > 0
		? new Date(expires * 1000).toISOString().slice(0, 10)
		: "Session";
}

/** Per-cookie render rows shared by the live-jar and saved-state lists —
 * one aligned line per cookie for scanning; full lossless values live in
 * `/web cookies export`. */
function cookieLines(cookies: Cookie[]): string[] {
	// Render order is the shared display order, never the source's
	// iteration order — live jar and saved state line up.
	const rows = [...cookies].sort(compareCookies).map((c) => ({
		name: c.name,
		value: c.value.slice(0, 40) + (c.value.length > 40 ? "…" : ""),
		domain: c.domain ?? "?",
		path: c.path ?? "/",
		expires: formatCookieExpiry(c.expires),
		flags: [
			c.httpOnly ? "HttpOnly" : "",
			c.secure ? "Secure" : "",
			c.sameSite || "",
		]
			.filter(Boolean)
			.join(" "),
	}));
	const cells = (r: (typeof rows)[number]) => [
		r.name,
		r.value,
		r.domain,
		r.path,
		r.expires,
		r.flags,
	];
	const head = ["Name", "Value", "Domain", "Path", "Expires", "Flags"];
	const widths = columnWidths(rows.map(cells), head);
	return [
		padColumns(head, widths),
		...rows.map((r) => padColumns(cells(r), widths)),
	].map((l) => `  ${l}`.trimEnd());
}

/** The live-jar list render. A target with a label (named or session)
 * names the profile it acted on; the none-mode call site omits it — there
 * the ephemeral jar really is the current session's. */
export function formatLiveList(cookies: Cookie[], label?: string): string {
	if (cookies.length === 0) {
		return label
			? `No live cookies for profile '${label}'.`
			: "No cookies found for the current session.";
	}
	const header = label
		? `Live cookies for profile '${label}' — ${cookies.length} cookie(s):`
		: `Found ${cookies.length} cookie(s):`;
	return [header, "", ...cookieLines(cookies)].join("\n");
}

/** The none-mode persistence clause the curation and clear notices
 * repeat — one wording for every mention. */
export const NONE_MODE_PERSISTENCE = "profile 'none' — nothing is persisted";

/** Revival-hazard wording for the destructive-write flows — one constant
 * per flow shape, since each flow's subject differs: a full clear leaves
 * the old cookies on disk, a curated removal leaves the matched ones, an
 * all-mode unlink leaves the whole file. In every case the live jars have
 * already lost what the disk still holds, so a jar's next save may restore
 * it. Callers indent to their own detail-line depth. */
export const CLEAR_REVIVAL_HAZARD =
	"The live jars are already empty, but the saved state on disk still holds the old cookies — the next save may restore them.";
export const CURATED_REVIVAL_HAZARD =
	"The live jars already lost the matched cookies, but the saved state on disk still holds them — the next save may restore them.";
export const ALL_MODE_WRITE_HAZARD =
	"The live jars are already empty, but the saved state on disk remains — the next save may restore cookies and localStorage.";

/** The none-mode refusal shared by the list/clear/curation/import flows:
 * nothing is persisted in none mode, so with no live session there is no
 * disk target to answer from. */
export function noneModeRefusal(verb: string): string {
	return (
		`Profile mode is 'none' (no persistence) — there is no saved state to ${verb}. ` +
		"Set a profile first: /web profile <name>, or /web profile session."
	);
}

/** Shared rendering of `unreachable` sessions for the destructive-write
 * and import notices (cookie commands and `/web profile` sweeps alike).
 * A plugin this process can neither resolve nor call (`get()` hides
 * unregistered and disabled alike) can never be asked to save — its jar is
 * frozen, so it can neither revive a clear nor clobber an import. Neutral
 * by construction: returns "" for zero so callers can append
 * unconditionally, and the sentence never warrants ⚠ severity. */
export function unreachableJarNotice(count: number): string {
	return count > 0
		? `${count} live session(s) could not be reached (their plugin is unregistered or disabled) — such a jar cannot save again, so it affects nothing.`
		: "";
}

/** The unresolvable-session degrade notice. The resolver's own console.warn
 * is stderr-only and invisible in the TUI, so the handler emits this line
 * itself: the merged default was the session mode but the pi session id was
 * missing, so the target degraded to none. */
export function degradeNotice(): string {
	return (
		"⚠ No pi session id — the 'session' target degraded to none (nothing persists). " +
		"Set a named profile: /web profile <name>."
	);
}

/** The degrade prefix every degraded none-mode message carries. */
export function degradePrefix(degraded: boolean): string {
	return degraded ? `${degradeNotice()}\n` : "";
}

/** Severity for a degraded none-mode message; info otherwise. */
export function degradeSeverity(degraded: boolean): "info" | "warning" {
	return degraded ? "warning" : "info";
}

/** The corrupt-saved-state notice for the read paths — the verb names
 * what the command gives up ("showing" for list, "exporting" for
 * export). */
export function savedCorruptNotice(label: string, verb: string): string {
	return `Saved state for profile '${label}' is unreadable (corrupt or not valid storage state) — ${verb} nothing.`;
}

/** Render the target profile's saved cookie store under the saved-state
 * label naming the profile and the staleness warning. The rows come from
 * the caller's one disk read (the `readCookieView` saved variants); a
 * corrupt store is refused upstream as its own view variant. */
export function renderSavedCookies(
	ctx: ExtensionContext,
	profileName: string,
	cookies: Cookie[],
	label: string,
	crashedMatch: boolean,
): void {
	const lines = [
		`Saved cookies for profile '${label}' (read from disk — values may be stale).`,
	];
	if (isSessionProfile(profileName)) {
		// Session jars are conversation-scoped: never imply they stay
		// reachable past this conversation.
		lines.push(
			"   This session jar is conversation-scoped — it goes stale when the conversation ends and is swept only by /web profile prune.",
		);
	}
	if (crashedMatch) {
		lines.push(
			"   The session on this profile has crashed — recovery reloads this saved state.",
		);
	}
	if (cookies.length === 0) {
		lines.push("   No saved cookies.");
	} else {
		lines.push("", ...cookieLines(cookies));
	}
	ctx.ui.notify(lines.join("\n"), "info");
}
