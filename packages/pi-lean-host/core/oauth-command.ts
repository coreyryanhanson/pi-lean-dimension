/**
 * `/api oauth` — provision / inspect / revoke OAuth2 tokens.
 *
 * - `oauth` and `oauth status [<domain>]` — list token-store slots, or show
 *   metadata-only token state (no network) for a domain.
 * - `oauth <domain>` — mint a token and stamp the token store.
 *   client_credentials: pure HTTP. authorization_code: print the authorize URL
 *   (redirect_uri = http://127.0.0.1/callback, RFC 8252 §7.3), the user
 *   consents in their own browser and pastes the redirect URL back — inline
 *   prompt (TUI) or `--code=<redirect-url-or-code>` (headless/scripting).
 * - `oauth refresh <domain>` — force a fresh token (client_credentials:
 *   re-mint; authorization_code: refresh via the stored refresh token, or a
 *   fresh authorize URL when there is none).
 * - `oauth revoke <domain>` — revoke at the provider's revokeUrl (if declared) and clear the store.
 *   Tokens live in slot-keyed store entries (`<grant>__<hash(tokenUrl)>` within
 *   one `<domain>.json`), so an app token and a user token coexist per domain.
 * - `oauth init <domain>` — guide-less bootstrap wizard (ctx.hasUI). Headless
 *   and scripting select a grant leaf: `init client_credentials <domain> [flags]`
 *   or `init authorization_code <domain> [flags]`; auth-code completion is the
 *   two-call form `<same flags minus --redirect-uri> --code=<paste>`. Client credentials are
 *   secrets-store NAMES picked from what's provisioned — values never enter
 *   the transcript.
 *
 * Tokens can outlive their guide (deleted via /api delete, or minted while
 * testing), so bare listing, the `status` verb, and the `revoke` verb also work
 * guide-less (keyed by the literal domain; revoke is then local-only — no
 * revokeUrl without a guide). Minting/refreshing goes through the guide's flow,
 * or guide-less through `init`.
 *
 * Always-available / not focus-guarded — a peer of `secrets`/`verify`/`delete`
 * (writes the token store, not toolset state). The client secret lives in the
 * secrets store; only minted tokens land here.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	pointer,
	type CommandPaths,
	type HandlerInput,
	type Handlers,
} from "pi-input/command";
import { API_FLAG_NAMES, stringFlag } from "./api-flags.js";
import { apiCommand } from "./api-spec.js";
import { findGuidesByDomain } from "./guide-store.js";
import { pickGuideForCommand } from "./guide-picker.js";
import { guardSafeDomain } from "./command-args.js";
import {
	canonicalStoreDomain,
	isTokenExpired,
	resolveAccessToken,
	resolveProvisionedParentDomain,
	revokeAccessToken,
	OAuthTokenMissingError,
} from "./auth.js";
import {
	readToken,
	deleteToken,
	deletePendingFlow,
	readPendingFlow,
	listTokenDomains,
	listSlots,
} from "./oauth-store.js";
import type { OAuthToken, TokenSlotInfo } from "./oauth-store.js";
import { mintAuthCodeToken } from "./oauth-flow.js";
import {
	OAUTH2_GRANTS,
	isOAuth2Grant,
	type OAuth2Auth,
} from "./api-guide-types.js";

function tokenState(token: OAuthToken): string {
	return isTokenExpired(token)
		? `expired${token.refreshToken ? " (refreshable)" : ""}`
		: "valid";
}

function tokenExpiry(token: OAuthToken): string {
	return token.expiresAt === undefined
		? "unknown"
		: new Date(token.expiresAt).toISOString();
}

/** State/Expires/Refresh/Scope detail lines shared by both status arms. */
function tokenDetailLines(token: OAuthToken): string[] {
	return [
		`  State: ${tokenState(token)}`,
		`  Expires: ${tokenExpiry(token)}`,
		...(token.refreshToken ? ["  Refresh token: present"] : []),
		...(token.scope ? [`  Scope: ${token.scope}`] : []),
	];
}

/** Render slot rows (grant · issuer · state) for a listing / usage error. */
function slotRows(
	slots: { grant: string; tokenUrl: string; token: OAuthToken }[],
): string {
	return slots
		.map((s) => `  · ${s.grant} · ${s.tokenUrl} — ${tokenState(s.token)}`)
		.join("\n");
}

/** The guide-backed oauth rule paths, derived from the spec so they cannot drift. */
type OauthRulePath = Exclude<
	Extract<CommandPaths<typeof apiCommand>, `oauth/${string}`>,
	`oauth/init/${string}`
>;
type OauthMintPath = Extract<OauthRulePath, "oauth/mint" | "oauth/refresh">;

/** Shared refusal prose for auth-code-only flags on a pure-HTTP mint arm. */
function authCodeOnlyFlagsNote(storeDomain: string, grant: string): string {
	return (
		"--code= and --redirect-uri= apply only to the authorization_code grant — " +
		`'${storeDomain}' mints via ${grant} (pure HTTP, nothing to paste).`
	);
}

/** List the token store (bare `/api oauth` and domain-less `status`). */
function listTokenStore(ctx: ExtensionCommandContext): void {
	const domains = listTokenDomains();
	if (domains.length === 0) {
		ctx.ui.notify(
			`🔑 OAuth2 token store is empty. Provision a token with /api oauth <domain> (needs an oauth2 guide) or guide-less with /api oauth init <domain> — ${pointer(apiCommand, "oauth")}`,
			"info",
		);
		return;
	}
	const lines = ["🔑 OAuth2 token store:"];
	for (const d of domains) {
		const slots = listSlots(d);
		if (slots.length === 0) {
			lines.push(`  ${d} — unreadable`);
			continue;
		}
		for (const s of slots) {
			lines.push(
				`  ${d} · ${s.grant} · ${s.tokenUrl} — ${tokenState(s.token)}, expires ${tokenExpiry(s.token)}`,
			);
		}
	}
	ctx.ui.notify(lines.join("\n"), "info");
}

type GuidedOauthTarget = { auth: OAuth2Auth; storeDomain: string };

type OauthTargetResolution =
	| { kind: "guide-less" }
	| ({ kind: "guide" } & GuidedOauthTarget);

interface OauthTargetQuery {
	domainArg: string;
	selector: string | undefined;
	qualifier?: string | undefined;
	command: string;
	allowGuideLess?: boolean;
}

/** Resolve a domain to its oauth2 guide (or report a guided refusal). */
async function resolveOauthTarget(
	ctx: ExtensionCommandContext,
	{
		domainArg,
		selector,
		qualifier,
		command,
		allowGuideLess = false,
	}: OauthTargetQuery,
): Promise<OauthTargetResolution | undefined> {
	const allMatches = findGuidesByDomain(domainArg);
	if (allMatches.length === 0) return { kind: "guide-less" };

	const matches = allMatches.filter(
		({ guide }) => guide.auth.kind === "oauth2",
	);
	if (matches.length === 0) {
		// status/revoke may inspect orphaned slots on a non-OAuth2-guide domain,
		// but a --guide= selector must still resolve an OAuth2 guide.
		if (allowGuideLess && selector === undefined) return { kind: "guide-less" };
		ctx.ui.notify(
			`No OAuth2 guide for '${domainArg}' (${allMatches.length} guide(s) found, none with auth.kind: oauth2). ` +
				`Token provisioning needs an oauth2 guide.`,
			"warning",
		);
		return undefined;
	}

	// --grant= is only for guide-less slots; a guide-backed call derives its
	// grant from the guide. Refuse before any guide picker/menu runs.
	if (qualifier !== undefined) {
		ctx.ui.notify(
			`--grant= applies only to guide-less calls — guide-backed calls derive the grant from the guide for '${domainArg}'.`,
			"warning",
		);
		return undefined;
	}

	const selected = await pickGuideForCommand(
		ctx,
		domainArg,
		selector,
		matches,
		command,
		"OAuth2 guides",
	);
	if (!selected) return undefined;

	const { guide } = selected;
	if (guide.auth.kind !== "oauth2") return undefined; // unreachable — filtered above
	// Token store key is the canonical store domain, decoupled from the
	// routing `domain` (same rule as the secrets store).
	return {
		kind: "guide",
		auth: guide.auth,
		storeDomain: canonicalStoreDomain(guide),
	};
}

/** Resolve the single orphaned token slot for a guide-less status/revoke call. */
function resolveGuideLessTarget(
	ctx: ExtensionCommandContext,
	domainArg: string,
	selector: string | undefined,
	qualifier: string | undefined,
): { storeDomain: string; slot: TokenSlotInfo } | undefined {
	if (selector !== undefined) {
		ctx.ui.notify(
			`--guide= applies only to guide-backed calls — no API guide for '${domainArg}'.`,
			"warning",
		);
		return undefined;
	}
	const storeDomain = resolveProvisionedParentDomain(domainArg);
	if (qualifier !== undefined && !isOAuth2Grant(qualifier)) {
		ctx.ui.notify(
			`Unknown grant qualifier '${qualifier}' — use ${OAUTH2_GRANTS.join(" or ")}.`,
			"warning",
		);
		return undefined;
	}
	const slots = listSlots(storeDomain);
	if (slots.length === 0) {
		ctx.ui.notify(
			`🔑 OAuth2 for '${storeDomain}' (no guide): no token.`,
			"info",
		);
		return undefined;
	}
	const target =
		qualifier === undefined
			? slots
			: slots.filter((s) => s.grant === qualifier);
	if (target.length === 0) {
		ctx.ui.notify(
			`🔑 OAuth2 for '${storeDomain}' — no '${qualifier}' slot. Slots:\n` +
				slotRows(slots),
			"info",
		);
		return undefined;
	}
	if (target.length > 1) {
		if (qualifier === undefined) {
			// 2+ slots and no qualifier — list + usage error, never a guess.
			ctx.ui.notify(
				`🔑 OAuth2 for '${storeDomain}' (no guide) has ${target.length} slots — pass the grant qualifier (client_credentials | authorization_code):\n` +
					slotRows(target),
				"info",
			);
			return undefined;
		}
		// Same grant on two issuers behind one domain — the grant qualifier
		// alone can't disambiguate; list and stop, never a guess.
		ctx.ui.notify(
			`🔑 OAuth2 for '${storeDomain}' has ${target.length} '${qualifier}' slots (two issuers, same grant) — the grant qualifier alone can't disambiguate; use a guide-backed call.\n` +
				slotRows(target),
			"info",
		);
		return undefined;
	}
	return { storeDomain, slot: target[0]! };
}

function notifyNoApiGuide(
	ctx: ExtensionCommandContext,
	domainArg: string,
): void {
	ctx.ui.notify(
		`No API guide for '${domainArg}'. ` +
			`Call api-guide({}) to list available guides, or api-learn({domain: "${domainArg}"}) to author one. ` +
			`To bootstrap a token guide-less, run: /api oauth init ${domainArg}.`,
		"warning",
	);
}

async function handleOauthHome(ctx: ExtensionCommandContext): Promise<void> {
	listTokenStore(ctx);
}

async function handleOauthStatus(
	ctx: ExtensionCommandContext,
	{ args, flags }: HandlerInput<"oauth/status">,
): Promise<void> {
	const rawDomain = args[0];
	const selector = stringFlag(flags, API_FLAG_NAMES.guide);
	const qualifier = stringFlag(flags, API_FLAG_NAMES.grant);

	if (rawDomain === undefined) {
		if (qualifier !== undefined || selector !== undefined) {
			ctx.ui.notify(
				`Missing <domain> — the grant/guide flags apply only with a domain. ${pointer(apiCommand, "oauth/status")}`,
				"warning",
			);
			return;
		}
		listTokenStore(ctx);
		return;
	}

	const domainArg = guardSafeDomain(ctx, rawDomain);
	if (domainArg === undefined) return;

	const resolved = await resolveOauthTarget(ctx, {
		domainArg,
		selector,
		qualifier,
		command: "/api oauth status",
		allowGuideLess: true,
	});
	if (!resolved) return;

	if (resolved.kind === "guide-less") {
		// Guide-less fallback: tokens can outlive their guide, so status works
		// on orphaned slots with the same parent-domain normalization init stamps.
		const target = resolveGuideLessTarget(ctx, domainArg, selector, qualifier);
		if (!target) return;
		const { storeDomain, slot } = target;
		const pending = readPendingFlow(storeDomain, slot.grant, slot.tokenUrl);
		ctx.ui.notify(
			[
				`🔑 OAuth2 for '${storeDomain}' (no guide) — slot ${slot.grant}`,
				`  Token URL: ${slot.tokenUrl}`,
				...tokenDetailLines(slot.token),
				...(pending ? ["  Pending flow: awaiting --code=<paste>"] : []),
			].join("\n"),
			"info",
		);
		return;
	}

	const { auth, storeDomain } = resolved;
	const token = readToken(storeDomain, auth.grant, auth.tokenUrl);
	if (!token) {
		ctx.ui.notify(
			`🔑 OAuth2 for '${storeDomain}': no token. Run /api oauth ${storeDomain} to mint one.`,
			"info",
		);
		return;
	}
	ctx.ui.notify(
		[
			`🔑 OAuth2 for '${storeDomain}' (grant ${auth.grant})`,
			...tokenDetailLines(token),
		].join("\n"),
		"info",
	);
}

async function handleOauthRevoke(
	ctx: ExtensionCommandContext,
	{ args, flags }: HandlerInput<"oauth/revoke">,
): Promise<void> {
	const selector = stringFlag(flags, API_FLAG_NAMES.guide);
	const qualifier = stringFlag(flags, API_FLAG_NAMES.grant);
	const domainArg = guardSafeDomain(ctx, args[0]!);
	if (domainArg === undefined) return;

	const resolved = await resolveOauthTarget(ctx, {
		domainArg,
		selector,
		qualifier,
		command: "/api oauth revoke",
		allowGuideLess: true,
	});
	if (!resolved) return;

	if (resolved.kind === "guide-less") {
		const target = resolveGuideLessTarget(ctx, domainArg, selector, qualifier);
		if (!target) return;
		const { storeDomain, slot } = target;
		// revoke — guide-less, so provider-side revocation isn't possible.
		// The slot's record is stamped (grant + tokenUrl), so these facts
		// round-trip the exact slot key the record was written under.
		deletePendingFlow(storeDomain, slot.grant, slot.tokenUrl);
		deleteToken(storeDomain, slot.grant, slot.tokenUrl);
		ctx.ui.notify(
			`🔑 OAuth2 token slot (${slot.grant}) for '${storeDomain}' cleared locally — no guide, so provider-side revocation was not attempted.`,
			"info",
		);
		return;
	}

	const { auth, storeDomain } = resolved;
	await revokeAccessToken(auth, storeDomain);
	// Slot-scoped: a bare pending delete would leave a stale verifier for a
	// sibling-grant/prior-issuer slot to consume.
	deletePendingFlow(storeDomain, auth.grant, auth.tokenUrl);
	ctx.ui.notify(
		`🔑 OAuth2 token for '${storeDomain}' revoked and cleared.`,
		"info",
	);
}

async function executeGuidedOauthMint(
	ctx: ExtensionCommandContext,
	target: GuidedOauthTarget,
	options: {
		refresh: boolean;
		code: string | undefined;
		redirectUri: string | undefined;
	},
): Promise<void> {
	const { auth, storeDomain } = target;
	const { refresh, code, redirectUri } = options;
	if (
		auth.grant !== "authorization_code" &&
		(code !== undefined || redirectUri !== undefined)
	) {
		ctx.ui.notify(authCodeOnlyFlagsNote(storeDomain, auth.grant), "warning");
		return;
	}
	try {
		if (auth.grant === "authorization_code") {
			const mintOptions: {
				code?: string;
				refresh?: boolean;
				redirectUri?: string;
			} = {};
			if (code !== undefined) mintOptions.code = code;
			if (refresh) mintOptions.refresh = true;
			if (redirectUri !== undefined) mintOptions.redirectUri = redirectUri;
			await mintAuthCodeToken(auth, storeDomain, ctx, mintOptions);
		} else {
			// Cached token resolves as-is; the delete is conditional on the
			// refresh verb (unlike the bootstrap paths, which always want a
			// fresh mint).
			if (refresh) deleteToken(storeDomain, auth.grant, auth.tokenUrl);
			await resolveAccessToken(auth, storeDomain);
		}
	} catch (err) {
		if (err instanceof OAuthTokenMissingError) {
			ctx.ui.notify(`🔑 ${err.message}`, "warning");
			return;
		}
		ctx.ui.notify(
			`⚡ OAuth2 provisioning failed for '${storeDomain}': ` +
				`${err instanceof Error ? err.message : String(err)}`,
			"warning",
		);
		return;
	}
	ctx.ui.notify(
		`🔑 OAuth2 token for '${storeDomain}' ${refresh ? "refreshed" : "provisioned"} (grant ${auth.grant}).`,
		"info",
	);
}

async function runOauthMint(
	ctx: ExtensionCommandContext,
	{ args, flags }: HandlerInput<OauthMintPath>,
	options: { refresh: boolean; command: string },
): Promise<void> {
	const selector = stringFlag(flags, API_FLAG_NAMES.guide);
	const domainArg = guardSafeDomain(ctx, args[0]!);
	if (domainArg === undefined) return;

	const resolved = await resolveOauthTarget(ctx, {
		domainArg,
		selector,
		command: options.command,
	});
	if (!resolved) return;
	if (resolved.kind === "guide-less") {
		notifyNoApiGuide(ctx, domainArg);
		return;
	}

	await executeGuidedOauthMint(ctx, resolved, {
		refresh: options.refresh,
		code: stringFlag(flags, API_FLAG_NAMES.code),
		redirectUri: stringFlag(flags, API_FLAG_NAMES.redirectUri),
	});
}

async function handleOauthMint(
	ctx: ExtensionCommandContext,
	input: HandlerInput<"oauth/mint">,
): Promise<void> {
	await runOauthMint(ctx, input, { refresh: false, command: "/api oauth" });
}

async function handleOauthRefresh(
	ctx: ExtensionCommandContext,
	input: HandlerInput<"oauth/refresh">,
): Promise<void> {
	await runOauthMint(ctx, input, {
		refresh: true,
		command: "/api oauth refresh",
	});
}

/** Guide-backed OAuth leaf handlers keyed by the spec's paths. */
export const oauthGuideHandlers = {
	"oauth/home": handleOauthHome,
	"oauth/status": handleOauthStatus,
	"oauth/refresh": handleOauthRefresh,
	"oauth/revoke": handleOauthRevoke,
	"oauth/mint": handleOauthMint,
} satisfies Pick<
	Handlers<typeof apiCommand, ExtensionCommandContext>,
	OauthRulePath
>;
