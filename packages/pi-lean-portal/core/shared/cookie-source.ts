/**
 * Import/export source acquisition for `/web cookies import [file]` and
 * `/web cookies export [file]`: turn the subcommand's path argument (or,
 * for import, a TUI paste dialog) into cookies.txt text, with the shared
 * path-safety and size-cap rules. Sits next to `cookie-import.ts` — the
 * pure parser/serializer — as its only I/O consumer; that module stays
 * I/O-free by contract.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { readFileSync, statSync, type Stats } from "node:fs";
import {
	MAX_COOKIE_IMPORT_BYTES,
	MAX_COOKIE_IMPORT_MB,
	restorePastedTabs,
} from "./cookie-import.js";
import { errMessage } from "./errors.js";

/** Resolve the subcommand's path argument. Leading `~/` (or bare `~`)
 * expands against the home directory; `~user/` forms are unsupported and
 * fail as literal paths. Relative paths resolve against the session's cwd,
 * not the pi process's launch directory. Never lowercased — real exports
 * have cased filenames and Linux is case-sensitive. */
export function resolveInputPath(arg: string, cwd: string): string {
	let filePath = arg;
	if (filePath === "~" || filePath.startsWith("~/")) {
		filePath = join(homedir(), filePath.slice(1));
	}
	return resolve(cwd, filePath);
}

/** The import's cookie text, or why acquiring it was refused. */
export type CookieSource =
	| { ok: true; text: string; label: string }
	| { ok: false; msg: string };

const refused = (msg: string): CookieSource => ({ ok: false, msg });

// The paste dialog is TUI-only: an RPC host that never answers the editor
// request would hang this await forever — the same unworked-around upstream
// class as the /reload disposal noted below.
export async function readPasteSource(
	ctx: ExtensionContext,
): Promise<CookieSource | undefined> {
	if (ctx.mode !== "tui") {
		return refused(
			"Usage: /web cookies import [file] — provide the path to a Netscape cookies.txt export. In the TUI, calling it with no file opens a paste dialog instead.",
		);
	}
	// shortcut: a dialog disposed by resetExtensionUI() (/reload, session
	// invalidation) never resolves this await — upstream pi-tui, not
	// worked around.
	let pasted: string | undefined;
	try {
		pasted = await ctx.ui.editor("Paste a Netscape cookies.txt export");
	} catch (err) {
		return refused(`Failed to open the paste dialog: ${errMessage(err)}.`);
	}
	// undefined = cancel; "" = empty submit (refused below) — branch on ===,
	// not truthiness.
	if (pasted === undefined) return undefined;
	if (!pasted.trim()) return refused("Nothing pasted.");
	if (Buffer.byteLength(pasted, "utf-8") > MAX_COOKIE_IMPORT_BYTES) {
		return refused(
			`Refusing to import the pasted text: it exceeds the ${MAX_COOKIE_IMPORT_MB} MB import limit.`,
		);
	}
	const restored = restorePastedTabs(pasted);
	if (!restored.ok) {
		return refused(
			"Refusing to import the pasted text: ambiguous space runs — paste mode cannot distinguish delimiters from real spaces; use import <file> instead.",
		);
	}
	return { ok: true, text: restored.text, label: "the pasted text" };
}

export function readFileSource(
	arg: string,
	ctx: ExtensionContext,
): CookieSource {
	const filePath = resolveInputPath(arg, ctx.cwd);
	// Bounded by stat before read — a multi-GB export must not be slurped
	// and a FIFO/char device must not block readFileSync forever.
	try {
		const stats: Stats = statSync(filePath);
		if (!stats.isFile()) {
			return refused(`Refusing to import '${arg}': not a regular file.`);
		}
		if (stats.size > MAX_COOKIE_IMPORT_BYTES) {
			return refused(
				`Refusing to import '${arg}': file exceeds the ${MAX_COOKIE_IMPORT_MB} MB import limit.`,
			);
		}
		return {
			ok: true,
			text: readFileSync(filePath, "utf-8"),
			label: `'${arg}'`,
		};
	} catch (err) {
		return refused(`Failed to read '${arg}': ${errMessage(err)}.`);
	}
}
