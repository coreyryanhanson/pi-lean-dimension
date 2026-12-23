/**
 * `/api secrets [domain [secret]]` — list and provision stored API secrets.
 *
 * - `secrets`                            — list stored domains + names (names only).
 * - `secrets <domain>`                   — detail view + assisted entry for a domain.
 * - `secrets <domain> <secret>`          — manual entry (escape valve for the chicken-and-egg case).
 * - `secrets <domain> --delete`          — delete all secrets for a domain (interactive confirm).
 * - `secrets <domain> <secret> --delete` — delete a single secret (no confirm).
 *
 * All values are entered via `ctx.ui.input()` and land only in the store; the
 * value never touches a tool result, `pi.sendMessage`, or the session file.
 * Returns metadata-only status lines (names, never values).
 *
 * Headless (`ctx.hasUI` false): print direct-file-write instructions; never
 * prompt or hang. Full usage is available via `--help`; the bare list prints a
 * one-line hint pointing there.
 *
 * Focus-mode guard is **not** applied — this is a peer of `status`/`helpers`,
 * not an actuation.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { pointer, usageLine, type Flags } from "pi-input/command";
import {
	deleteDomain,
	deleteSecret,
	getSecretsDir,
	listDomains,
	listNames,
	readSecret,
	writeSecret,
} from "./secrets-store.js";
import { findGuidesByDomain } from "./guide-store.js";
import { declaredSecretNamesForDomain } from "./auth.js";
import { API_FLAG_NAMES } from "./api-flags.js";
import { apiCommand } from "./api-spec.js";
import { guardSafeDomain, guardSafeSecretName } from "./command-args.js";

/** One-line pointer to `--help`, derived from the spec. */
const HELP_HINT = pointer(apiCommand, "secrets");

/** Direct-file-write instructions for headless mode / manual provisioning. */
function fileWriteInstructions(): string {
	return (
		"Secrets are stored per-domain as JSON (0600), one file per domain:\n" +
		`  ${getSecretsDir()}/<domain>.json\n\n` +
		"Each file maps secret name → value. To provision manually, write:\n" +
		'  { "api_key": "<value>" }\n' +
		"into `<domain>.json`, then run /api secrets <domain> to verify."
	);
}

/**
 * Handle the `secrets` rule of `/api`.
 *
 * @param args  Structured positional args (`[domain]` / `[domain, name]`)
 * @param flags Resolved declared flags (`delete`)
 * @param ctx   The extension command context
 */
export async function handleSecretsSubcommand(
	args: readonly string[],
	flags: Flags,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const deleteFlag = flags.get(API_FLAG_NAMES.delete) === true;
	let domain: string | undefined;
	let name: string | undefined;
	if (args.length > 0) {
		domain = guardSafeDomain(ctx, args[0]!);
		if (domain === undefined) return;
	}
	if (args.length > 1) {
		name = guardSafeSecretName(ctx, args[1]!);
		if (name === undefined) return;
	}

	if (deleteFlag && !domain) {
		ctx.ui.notify(
			`${usageLine(apiCommand, "secrets")} — --delete requires <domain>. ${HELP_HINT}`,
			"warning",
		);
		return;
	}
	if (domain && name) {
		if (deleteFlag) {
			await deleteOne(ctx, domain, name);
		} else {
			await provisionOne(ctx, domain, name);
		}
		return;
	}
	if (domain) {
		if (deleteFlag) {
			await deleteAllSecrets(ctx, domain);
		} else {
			await assistedEntry(ctx, domain);
		}
		return;
	}
	listAll(ctx);
}

// ── No-arg list ────────────────────────────────────────────────────

function listAll(ctx: ExtensionCommandContext): void {
	const domains = listDomains();
	if (domains.length === 0) {
		ctx.ui.notify("(no secrets stored)\n\n" + HELP_HINT, "info");
		return;
	}

	const lines = domains.map((d) => {
		const names = listNames(d);
		const listing = names.length ? names.join(", ") : "(no names)";
		return `  · ${d}: ${listing}`;
	});

	ctx.ui.notify(
		["Stored secrets (names only):", ...lines, "", HELP_HINT].join("\n"),
		"info",
	);
}

/**
 * The guide-declared header prefix for a secret name, or undefined. When a
 * guide maps a secret to a prefixed header, the store must hold the raw
 * credential (the guide adds the prefix at fetch time) — surface that in the
 * provisioning prompt so the user pastes the raw token, not the prefixed form.
 */
function declaredPrefixHint(domain: string, name: string): string | undefined {
	for (const { guide } of findGuidesByDomain(domain)) {
		switch (guide.auth.kind) {
			case "static-key":
				for (const ref of Object.values(guide.auth.secretRefs ?? {})) {
					if (ref.secret === name && ref.prefix) return ref.prefix;
				}
				break;
			case "oauth2":
			case "none":
				break;
			default: {
				const _exhaustive: never = guide.auth;
				throw new Error(`Unhandled auth kind: ${_exhaustive}`);
			}
		}
	}
	return undefined;
}

// ── Assisted entry: /api secrets <domain> ──────────────────────────

async function assistedEntry(
	ctx: ExtensionCommandContext,
	domain: string,
): Promise<void> {
	const stored = listNames(domain);
	const storedLine = stored.length ? stored.join(", ") : "(none)";
	const declared = declaredSecretNamesForDomain(domain);

	if (!ctx.hasUI) {
		ctx.ui.notify(
			`Stored secrets for '${domain}': ${storedLine}\n\n` +
				fileWriteInstructions(),
			"info",
		);
		return;
	}

	const detailLines = [`🔐 Secrets for '${domain}'`, `  Stored: ${storedLine}`];
	if (declared.length > 0) {
		detailLines.push(`  Declared (guide): ${declared.join(", ")}`);
		const missing = declared.filter((n) => !stored.includes(n));
		if (missing.length) detailLines.push(`  Missing: ${missing.join(", ")}`);
	}
	ctx.ui.notify(detailLines.join("\n"), "info");

	// Guide-aware assisted entry: exactly one declared secret name → prompt
	// its value directly; multiple → a picker. No declared names (public API
	// or no registered guide) → fall back to a name + value prompt.
	if (declared.length === 1) {
		await promptAndStore(ctx, domain, declared[0]!);
		return;
	}
	if (declared.length > 1) {
		const picked = await ctx.ui.select(
			`Secret to provision for '${domain}'`,
			declared,
		);
		if (picked === undefined) {
			ctx.ui.notify("Cancelled — nothing stored.", "info");
			return;
		}
		await promptAndStore(ctx, domain, picked);
		return;
	}

	const newName = await ctx.ui.input(
		`Secret name for '${domain}'`,
		"e.g. api_key",
	);
	if (newName === undefined) return; // cancelled
	const trimmedName = newName.trim();
	if (!trimmedName) {
		ctx.ui.notify("Aborted — empty secret name.", "warning");
		return;
	}
	await promptAndStore(ctx, domain, trimmedName);
}

/** Prompt for a secret's value and store it. Value never leaves the store. */
async function promptAndStore(
	ctx: ExtensionCommandContext,
	domain: string,
	name: string,
): Promise<void> {
	const validName = guardSafeSecretName(ctx, name);
	if (validName === undefined) return;
	const prefix = declaredPrefixHint(domain, validName);
	const value = await ctx.ui.input(
		prefix
			? `Value for '${domain}'.${validName} (raw token — the guide adds \`${prefix}\`)`
			: `Value for '${domain}'.${validName}`,
		prefix ? "paste the raw token" : "paste the secret value",
	);
	if (value === undefined) return; // cancelled
	const trimmed = value.trim();
	if (!trimmed) {
		ctx.ui.notify("Aborted — empty value.", "warning");
		return;
	}
	writeSecret(domain, validName, trimmed);
	ctx.ui.notify(`Stored secret '${validName}' for '${domain}'.`, "info");
}

// ── Delete: /api secrets <domain> [secret] --delete ────────────────

// Delete a single secret. Explicit by name — no confirmation, headless or not
// (deleting needs no value from the user, so headless never hangs).
async function deleteOne(
	ctx: ExtensionCommandContext,
	domain: string,
	name: string,
): Promise<void> {
	if (readSecret(domain, name) === null) {
		ctx.ui.notify(`No secret '${name}' stored for '${domain}'.`, "warning");
		return;
	}
	deleteSecret(domain, name);
	ctx.ui.notify(`Deleted secret '${name}' for '${domain}'.`, "info");
}

// Delete all secrets for a domain. The bigger hammer (wipes several keys at
// once) — confirm once in interactive mode. Headless skips the confirm and
// just does it; no prompt, no hang.
async function deleteAllSecrets(
	ctx: ExtensionCommandContext,
	domain: string,
): Promise<void> {
	const names = listNames(domain);
	if (names.length === 0) {
		ctx.ui.notify(`No secrets stored for '${domain}'.`, "warning");
		return;
	}
	if (ctx.hasUI) {
		const ok = await ctx.ui.confirm(
			`Delete all secrets for '${domain}'?`,
			`This removes: ${names.join(", ")}.`,
		);
		if (!ok) {
			ctx.ui.notify("Cancelled — nothing deleted.", "info");
			return;
		}
	}
	deleteDomain(domain);
	ctx.ui.notify(`Deleted all secrets for '${domain}'.`, "info");
}

// ── Manual entry: /api secrets <domain> <secret> ───────────────────

async function provisionOne(
	ctx: ExtensionCommandContext,
	domain: string,
	name: string,
): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify(
			`No interactive UI — write the value for '${name}' in ` +
				`${getSecretsDir()}/${domain}.json manually.\n\n` +
				fileWriteInstructions(),
			"info",
		);
		return;
	}

	// Escape-valve validation: when a guide declares secret names, a manual
	// name outside them is likely a typo — warn but still store (this is the
	// chicken-and-egg escape hatch).
	const declared = declaredSecretNamesForDomain(domain);
	if (declared.length > 0 && !declared.includes(name)) {
		ctx.ui.notify(
			`⚠ '${name}' is not a declared secret for '${domain}' ` +
				`(guide declares: ${declared.join(", ")}). Storing anyway.`,
			"warning",
		);
	}

	await promptAndStore(ctx, domain, name);
}
