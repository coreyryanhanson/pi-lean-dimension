/**
 * Cookie picker — the multi-select TUI dialogs behind
 * `/web cookies remove` / `forget` curation (one for cookies, one for
 * domains).
 *
 * Mounted via `ctx.ui.custom` (see `pickCookieSelection`). Modeled on the
 * /tbox group editor's GroupEditorComponent rather than pi-tui's SelectList:
 * SelectList's `setFilter` is prefix-only over the row value and resets the
 * selection, while curation needs fuzzy narrowing over a joined match string
 * with the checked set preserved.
 *
 * The candidate rows are fixed when the picker opens — the filter narrows
 * the view and never widens the selection pool. Ctrl+A / Ctrl+X check or
 * clear the currently filtered rows; the commit row (always visible,
 * unaffected by the filter) is the operation's confirmation — activating it
 * resolves the checked ids, and there is no additional `--confirm` gate.
 */

import {
	fuzzyFilter,
	getKeybindings,
	matchesKey,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import {
	columnWidths,
	formatCookieExpiry,
	padColumns,
} from "./cookie-render.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Cookie } from "./core/plugin-api.js";
import {
	cookieKey,
	compareCookies,
	normalizeDomain,
	type CookieFilter,
} from "./core/shared/cookie.js";

/** Minimal theme surface the picker renders through. */
export type PickerTheme = { fg(color: string, text: string): string };

/** One addressable row in the picker. */
export interface CookiePickerRow {
	/** Membership identity: the cookie's `cookieKey()` triple, or the
	 * dot-blind-normalized domain for the domain picker. */
	id: string;
	/** Structured columns, rendered padded to aligned widths under the
	 * picker's header row (widths computed over the full fixed pool, so
	 * columns stay stable while the filter and scroll window move). */
	cols: string[];
	/** The joined match fields the filter narrows over (cookie name and
	 * domain for the cookie picker; the domain for the domain picker). */
	match: string;
}

export interface CookiePickerConfig {
	title: string;
	/** Commit-row verb, e.g. "Remove" / "Forget" — rendered as
	 * `<verb> N <noun(s)>` with N the live checked count. */
	commitLabel: string;
	/** Commit-row noun, singular form ("cookie" / "domain"). */
	commitNoun: string;
	/** What the empty-commit guard names ("toggle a cookie row first"). */
	rowNoun: string;
	/** Column headers rendered dim above the rows when rows carry `cols`. */
	headers?: string[];
	/** Pre-set filter — the multi-match `remove <name>` disambiguation opens
	 * pre-filtered to the name; the no-argument pickers open unfiltered. */
	initialFilter?: string;
	/** Rows to render — production callers pass `cookiePickerRows` /
	 * `domainPickerRows` output derived from the target view; tests inject
	 * fixtures directly. */
	rows?: CookiePickerRow[];
	/** Commit activation — resolves the dialog with the checked ids. */
	onCommit: (ids: string[]) => void;
	/** Cancel (Esc with an empty filter) — resolves undefined. */
	onCancel: () => void;
}

const MAX_VISIBLE = 10;
const PREFIX_CHECKED = "\u2713"; // ✓
const PREFIX_UNCHECKED = "\u25CB"; // ○

/**
 * Windowed, searchable multi-select picker.
 *
 * Keyboard shortcuts:
 *   ↑/↓        — navigate (the last focus position is the commit row)
 *   →          — jump straight to the commit row (from any row)
 *   ←          — return to the rows (restores the row you came from)
 *   Enter      — toggle the focused row; on the commit row, commit
 *   Ctrl+A     — check all currently filtered rows
 *   Ctrl+X     — clear all currently filtered rows
 *   Esc        — clear a non-empty filter, else cancel
 *   typing     — narrows the filtered view (fuzzy, score-sorted)
 */
export class CookiePickerComponent {
	private readonly cfg: CookiePickerConfig;
	private readonly theme: PickerTheme;
	private readonly kb = getKeybindings();

	readonly allRows: CookiePickerRow[];
	readonly checked = new Set<string>();
	selectedIndex = 0;
	/** Row to restore when ← returns from the commit row. */
	private returnIndex: number | undefined;
	searchValue: string;
	/** In-dialog notice ("nothing selected") — cleared by the next input. */
	notice = "";

	constructor(cfg: CookiePickerConfig, theme: PickerTheme) {
		this.cfg = cfg;
		this.theme = theme;
		this.allRows = cfg.rows ?? [];
		this.searchValue = cfg.initialFilter ?? "";
	}

	/** The filtered view of the fixed row pool, fuzzy-score-sorted. */
	get filteredItems(): CookiePickerRow[] {
		const q = this.searchValue.trim();
		if (!q) return this.allRows;
		return fuzzyFilter(this.allRows, q, (r) => r.match);
	}

	// ── Input ──

	handleInput(data: string): void {
		const kb = this.kb;
		const items = this.filteredItems;
		// The focus space is the filtered rows plus the commit row — which
		// stays reachable (and visible) even when the filter matches nothing.
		const maxIndex = items.length; // items.length === commit row

		this.notice = "";

		if (kb.matches(data, "tui.select.down")) {
			if (this.selectedIndex < maxIndex) this.selectedIndex++;
			return;
		}
		if (kb.matches(data, "tui.select.up")) {
			if (this.selectedIndex > 0) this.selectedIndex--;
			return;
		}
		if (matchesKey(data, "right")) {
			// → jumps straight to the commit row from anywhere — no
			// ↓-walking a long list to reach it.
			if (this.selectedIndex !== maxIndex)
				this.returnIndex = this.selectedIndex;
			this.selectedIndex = maxIndex;
			return;
		}
		if (matchesKey(data, "left")) {
			// ← returns to the rows, restoring the row → jumped from; a
			// ↓-walked arrival falls back to the last row. No-op on list rows.
			if (this.selectedIndex === maxIndex && items.length > 0) {
				const restore = this.returnIndex ?? items.length - 1;
				this.returnIndex = undefined;
				this.selectedIndex = Math.min(restore, items.length - 1);
			}
			return;
		}
		if (kb.matches(data, "tui.select.confirm")) {
			if (this.selectedIndex === maxIndex) {
				if (this.checked.size === 0) {
					// The dialog stays open — the commit row is the only exit
					// that resolves, and it refuses to resolve empty.
					this.notice = `Nothing selected — toggle a ${this.cfg.rowNoun} first.`;
					return;
				}
				this.cfg.onCommit([...this.checked]);
				return;
			}
			const row = items[this.selectedIndex];
			if (!row) return;
			if (this.checked.has(row.id)) this.checked.delete(row.id);
			else this.checked.add(row.id);
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) {
			// Esc clears a non-empty filter before it closes the picker.
			if (this.searchValue) {
				this.searchValue = "";
				this.selectedIndex = 0;
				return;
			}
			this.cfg.onCancel();
			return;
		}
		if (matchesKey(data, "ctrl+a")) {
			for (const row of items) this.checked.add(row.id);
			return;
		}
		if (matchesKey(data, "ctrl+x")) {
			for (const row of items) this.checked.delete(row.id);
			return;
		}
		if (matchesKey(data, "backspace")) {
			if (this.searchValue) {
				this.searchValue = this.searchValue.slice(0, -1);
				this.selectedIndex = 0;
			}
			return;
		}
		if (
			data.length === 1 &&
			data.charCodeAt(0) >= 0x20 &&
			data.charCodeAt(0) <= 0x7e
		) {
			this.searchValue += data;
			this.selectedIndex = 0;
		}
	}

	// ── Render ──

	render(width: number): string[] {
		const th = this.theme;
		const trunc = (s: string) => truncateToWidth(s, width);
		const lines: string[] = [""];

		lines.push(trunc(th.fg("accent", this.cfg.title)));
		lines.push("");

		lines.push(trunc(th.fg("muted", `/ ${this.searchValue} `)));
		lines.push("");

		const items = this.filteredItems;
		const total = items.length;
		if (total === 0) {
			lines.push(
				trunc(
					"  " +
						th.fg("warning", this.searchValue ? "(no match)" : "(no rows)"),
				),
			);
		} else {
			const widths = columnWidths(
				this.allRows.map((row) => row.cols),
				this.cfg.headers,
			);
			if (this.cfg.headers) {
				lines.push(trunc(th.fg("dim", padColumns(this.cfg.headers, widths))));
			}
			// Windowed slice centered on the selection.
			let start = Math.max(0, this.selectedIndex - Math.floor(MAX_VISIBLE / 2));
			const end = Math.min(total, start + MAX_VISIBLE);
			if (end - start < MAX_VISIBLE && start > 0) {
				start = Math.max(0, end - MAX_VISIBLE);
			}
			for (const row of items.slice(start, end)) {
				const focused = row === items[this.selectedIndex];
				const mark = focused ? th.fg("accent", "\u2192 ") : "  ";
				const check = this.checked.has(row.id)
					? th.fg("success", PREFIX_CHECKED)
					: th.fg("dim", PREFIX_UNCHECKED);
				const text = padColumns(row.cols, widths);
				lines.push(
					trunc(
						`${mark}${check} ${focused ? th.fg("text", text) : th.fg("muted", text)}`,
					),
				);
			}
			if (total > MAX_VISIBLE) {
				lines.push(
					trunc(
						th.fg(
							"dim",
							`  (${Math.min(this.selectedIndex + 1, total)}/${total})`,
						),
					),
				);
			}
		}

		// The commit row renders unconditionally — the filter never hides it.
		const commitFocused = this.selectedIndex === total;
		const commitMark = commitFocused ? th.fg("accent", "\u2192 ") : "  ";
		const n = this.checked.size;
		const commitText = `${this.cfg.commitLabel} ${n} ${n === 1 ? this.cfg.commitNoun : `${this.cfg.commitNoun}s`}`;
		lines.push("");
		lines.push(
			trunc(
				commitMark +
					(commitFocused
						? th.fg("accent", commitText)
						: th.fg("muted", commitText)),
			),
		);

		if (this.notice) {
			lines.push(trunc(th.fg("warning", this.notice)));
		}
		lines.push("");
		lines.push(
			trunc(
				th.fg(
					"dim",
					"\u2191\u2193 navigate \u00B7 \u2192 commit \u00B7 enter toggle \u00B7 ctrl+a all \u00B7 ctrl+x clear \u00B7 esc cancel",
				),
			),
		);
		lines.push("");
		return lines;
	}

	invalidate(): void {
		/* no rendering state to invalidate */
	}
}

/**
 * Mount a cookie picker over `ctx.ui.custom` and resolve the checked row
 * ids on commit, or undefined on cancel. TUI-only — callers must guard with
 * `ctx.mode === "tui"`.
 */
export function pickCookieSelection(
	ctx: ExtensionContext,
	cfg: Omit<CookiePickerConfig, "onCommit" | "onCancel">,
): Promise<string[] | undefined> {
	return ctx.ui.custom<string[] | undefined>(
		(
			tui: { requestRender(): void },
			theme: PickerTheme,
			_kb: unknown,
			done: (value: string[] | undefined) => void,
		) => {
			const component = new CookiePickerComponent(
				{
					...cfg,
					onCommit: (ids) => done(ids),
					onCancel: () => done(undefined),
				},
				theme,
			);
			return {
				render(width: number) {
					return component.render(width);
				},
				invalidate() {
					component.invalidate();
				},
				handleInput(data: string) {
					component.handleInput(data);
					tui.requestRender();
				},
			};
		},
	);
}

// ─── Curation pick (remove / forget) ──────────────────────────

/** Cookie-picker rows over a target view: one row per distinct exact
 * triple, keyed by `cookieKey()` — a CHIPS partition-key pair is one triple
 * (one removal call), so it is one row. Cookies lacking `domain`/`path`
 * cannot form an exact triple (the fan-out would skip them) and are
 * excluded up front rather than offered as rows that could never be
 * removed. The match fields are the cookie name and domain. Rows sort
 * dot-blind by domain, then name, then path (`compareCookies`). */
export function cookiePickerRows(view: Cookie[]): CookiePickerRow[] {
	const ordered = [...view].sort(compareCookies);
	const byKey = new Map<string, CookiePickerRow>();
	for (const c of ordered) {
		if (c.domain === undefined || c.path === undefined) continue;
		const id = cookieKey({ name: c.name, domain: c.domain, path: c.path });
		if (byKey.has(id)) continue;
		const expires = formatCookieExpiry(c.expires);
		byKey.set(id, {
			id,
			cols: [c.name, c.domain, c.path, expires],
			match: `${c.name} ${c.domain}`,
		});
	}
	return [...byKey.values()];
}

/** Domain-picker rows over a target view: one row per dot-blind-normalized
 * domain with its aggregate cookie count across the bucket, sorted by
 * domain. */
export function domainPickerRows(view: Cookie[]): CookiePickerRow[] {
	const counts = new Map<string, number>();
	for (const c of view) {
		if (c.domain === undefined) continue;
		const d = normalizeDomain(c.domain);
		counts.set(d, (counts.get(d) ?? 0) + 1);
	}
	return [...counts.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([domain, n]) => ({
			id: domain,
			cols: [domain, String(n)],
			match: domain,
		}));
}

/** Open the curation picker over a target view and return the membership
 * predicate over the checked rows plus, for `forget`, the chosen domains —
 * or undefined when the dialog was cancelled (nothing was removed). The
 * commit row is the operation's confirmation; no `--confirm` is involved.
 * The returned predicate is a membership test over the chosen exact
 * triples (`cookieKey()` keys) or normalized domains, so the same
 * predicate governs the own-jar fan-out, the sweep, and the saved-store
 * write. */
export async function pickCuratedCookies(
	ctx: ExtensionContext,
	verb: "remove" | "forget",
	view: Cookie[],
	title: string,
	initialFilter: string,
): Promise<
	| {
			predicate: CookieFilter;
			domains: string[] | null;
	  }
	| undefined
> {
	const picked = await pickCookieSelection(ctx, {
		title,
		commitLabel: verb === "remove" ? "Remove" : "Forget",
		commitNoun: verb === "remove" ? "cookie" : "domain",
		rowNoun: verb === "remove" ? "cookie row" : "domain row",
		initialFilter,
		headers:
			verb === "remove"
				? ["NAME", "DOMAIN", "PATH", "EXPIRES"]
				: ["DOMAIN", "COOKIES"],
		rows: verb === "remove" ? cookiePickerRows(view) : domainPickerRows(view),
	});
	if (!picked) return undefined;
	if (verb === "remove") {
		const keys = new Set(picked);
		return {
			predicate: (c) =>
				c.domain !== undefined &&
				c.path !== undefined &&
				keys.has(
					cookieKey({
						name: c.name,
						domain: c.domain,
						path: c.path,
					}),
				),
			domains: null,
		};
	}
	const domains = new Set(picked);
	return {
		predicate: (c) =>
			c.domain !== undefined && domains.has(normalizeDomain(c.domain)),
		domains: [...domains].sort((a, b) => a.localeCompare(b)),
	};
}
