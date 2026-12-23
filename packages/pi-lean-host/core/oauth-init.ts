/**
 * Guide-less `/api oauth init` — interactive wizard and headless grant-leaf
 * command handler.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	helpText,
	type CommandPaths,
	type Flags,
	type Handlers,
} from "pi-input/command";
import { apiCommand } from "./api-spec.js";
import { API_FLAG_NAMES, stringFlag } from "./api-flags.js";
import type { SelectItem } from "@earendil-works/pi-tui";
import { pickWithDescription } from "./select-picker.js";
import {
	buildSyntheticOAuth2Auth,
	credentialNameGap,
	mintFreshClientCredentials,
	resolveProvisionedParentDomain,
	slotOverwriteWarning,
	OAuthTokenMissingError,
} from "./auth.js";
import {
	isOAuth2TokenEndpointAuthMethod,
	type OAuth2Grant,
} from "./api-guide-types.js";
import type { SyntheticOAuth2Fields } from "./auth.js";
import { REDIRECT_URI, mintAuthCodeToken } from "./oauth-flow.js";
import { listNames } from "./secrets-store.js";
import {
	AUTHORIZE_PARAMS_SYNTAX_MESSAGE,
	fieldsFromInitFlags,
	parseAuthorizeParamsFlag,
	parseScopesFlag,
} from "./oauth-init-flags.js";
import { guardSafeDomain } from "./command-args.js";

/** The init leaf paths (wizard fallback + the two grant leaves). */
type OauthInitRulePath = Extract<
	CommandPaths<typeof apiCommand>,
	`oauth/init/${string}`
>;

function initUsageText(path: OauthInitRulePath): string {
	return path === "oauth/init/wizard"
		? helpText(apiCommand, "oauth/init")
		: helpText(apiCommand, path);
}

/** Wizard picker option meaning "no client secret" (PKCE public client). */
const OMIT_SECRET = "(omit — PKCE public client)";

/**
 * `/api oauth init` — provision a token without an oauth2 guide.
 *
 * Collects flow facts into a synthetic oauth2 auth and hands them to the shared
 * `mintAuthCodeToken` / `resolveAccessToken` machinery; nothing is saved to a
 * guide. Interactive (`ctx.hasUI`, no flags) runs the wizard; grant-leaf flags
 * drive headless/scripted calls. Token-store keying uses the secrets-store
 * parent-domain normalization so a subdomain bootstrap lands where a guide
 * keyed on the parent domain looks; a normalized stamp is called out.
 */
async function handleOauthInit(
	path: OauthInitRulePath,
	domain: string,
	flags: Flags,
	ctx: ExtensionCommandContext,
): Promise<void> {
	if (guardSafeDomain(ctx, domain) === undefined) return;

	// Token-store key wrinkle: normalize against the SECRETS store (same
	// longest-provisioned-parent lookup the probe uses) so a bootstrap as
	// `api.example.org` lands where a guide keyed `example.org` looks.
	// No provisioned match → use the domain as given (fail at exchange,
	// not silently).
	const storeDomain = resolveProvisionedParentDomain(domain);
	const viaFlags = flags.size > 0;
	const grantFromPath: OAuth2Grant | undefined =
		path === "oauth/init/client_credentials"
			? "client_credentials"
			: path === "oauth/init/authorization_code"
				? "authorization_code"
				: undefined;
	const codeArg =
		grantFromPath === "authorization_code"
			? stringFlag(flags, API_FLAG_NAMES.code)
			: undefined;
	const redirectUriFlag =
		grantFromPath === "authorization_code"
			? stringFlag(flags, API_FLAG_NAMES.redirectUri)
			: undefined;

	let fields: SyntheticOAuth2Fields;
	let wizardRedirectUri: string | undefined;
	if (viaFlags) {
		// Only the grant leaves declare flags; the router refuses flags on the
		// wizard path, so a flagged line always carries a concrete grant.
		const parsed = fieldsFromInitFlags(grantFromPath!, flags);
		if (!parsed.ok) {
			ctx.ui.notify(
				`⚡ ${parsed.message}\n\n${initUsageText(path)}`,
				"warning",
			);
			return;
		}
		fields = parsed.fields;
	} else if (ctx.hasUI) {
		const gathered = await wizardFields(ctx, storeDomain, grantFromPath);
		if (gathered === undefined) return; // cancelled / aborted (message shown)
		fields = gathered.fields;
		wizardRedirectUri = gathered.redirectUri;
	} else {
		ctx.ui.notify(initUsageText(path), "info");
		return;
	}

	let synthetic;
	try {
		synthetic = buildSyntheticOAuth2Auth(fields);
	} catch (err) {
		ctx.ui.notify(
			`⚡ ${err instanceof Error ? err.message : String(err)}\n\n${initUsageText(path)}`,
			"warning",
		);
		return;
	}

	// Store-name rule (hard): every credential is a provisioned store NAME,
	// resolved at flow time. A miss points at /api secrets — never a value
	// prompt, never a free-typed literal.
	const gap = credentialNameGap(
		storeDomain,
		fields.clientId,
		fields.clientSecret,
	);
	if (gap !== null) {
		ctx.ui.notify(gap, "warning");
		return;
	}

	const provisionedMsg = () => {
		const lines = [
			`🔑 OAuth2 token for '${storeDomain}' provisioned via /api oauth init (grant ${synthetic.grant}).`,
		];
		if (storeDomain !== domain) {
			// Ordering dependency worth flagging to the user: normalization matched the
			// SECRETS store, but the eventual guide keys on its domains[0].
			lines.push(
				`Note: provision secrets under the same domain the guide will claim as domains[0] — the token was stamped at '${storeDomain}' (normalized from '${domain}').`,
			);
		}
		ctx.ui.notify(lines.join("\n"), "info");
	};

	try {
		if (codeArg !== undefined) {
			// Headless two-call completion: reconstruct the synthetic auth from
			// the same flags used to start; the pending flow holds verifier+state.
			await mintAuthCodeToken(synthetic, storeDomain, ctx, { code: codeArg });
			provisionedMsg();
			return;
		}
		if (synthetic.grant === "client_credentials") {
			// Bootstrap wants a fresh mint, not a cached token (mirrors the
			// refresh verb path).
			const overwrite = slotOverwriteWarning(synthetic, storeDomain);
			if (overwrite) ctx.ui.notify(overwrite, "warning");
			await mintFreshClientCredentials(synthetic, storeDomain);
			provisionedMsg();
			return;
		}
		// authorization_code start: prints the authorize URL and persists the
		// pending flow (including the redirect URI, so the code completion
		// exchanges with the same value); interactive users complete inline,
		// headless awaits `init ... --code=<paste>`.
		const mintRedirectUri = redirectUriFlag ?? wizardRedirectUri;
		try {
			await mintAuthCodeToken(
				synthetic,
				storeDomain,
				ctx,
				mintRedirectUri === undefined ? {} : { redirectUri: mintRedirectUri },
			);
			provisionedMsg();
		} catch (err) {
			if (!(err instanceof OAuthTokenMissingError)) throw err;
			if (viaFlags) {
				// Headless start: the pending flow survived — teach the same-flags
				// completion without serializing a command line.
				ctx.ui.notify(
					`🔑 Awaiting the OAuth2 authorization result for '${storeDomain}'. ` +
						`Open the URL above, authorize, then complete:\n` +
						`  Re-run this command with the same flags minus --redirect-uri, adding --code=<redirect-url-or-code>.`,
					"info",
				);
			} else {
				// Wizard user cancelled the paste prompt — flags-based completion
				// isn't available to them; a re-run generates a fresh URL.
				ctx.ui.notify(
					`🔑 Cancelled. Re-run /api oauth init ${domain} to generate a fresh authorize URL.`,
					"info",
				);
			}
		}
	} catch (err) {
		if (err instanceof OAuthTokenMissingError) {
			ctx.ui.notify(`🔑 ${err.message}`, "warning");
			return;
		}
		ctx.ui.notify(
			`⚡ OAuth2 bootstrap failed for '${storeDomain}': ` +
				`${err instanceof Error ? err.message : String(err)}`,
			"warning",
		);
	}
}

/**
 * Interactive wizard — the wizard branch tree is deliberately short: grant → tokenUrl → client credentials as
 * store NAMES from a picker → auth-code extras. DPoP, PAR, device flow, JWT
 * assertions etc. must NOT grow wizard branches — this is a provisioning aid,
 * not an OAuth playground. Returns undefined when the user cancels/aborts.
 */
const GRANT_ITEMS: SelectItem[] = [
	{
		value: "client_credentials",
		label: "client_credentials",
		description:
			"Server-to-server — no browser; one POST to the token endpoint.",
	},
	{
		value: "authorization_code",
		label: "authorization_code",
		description:
			"Consent in your own browser (PKCE), then paste the redirect URL back.",
	},
];

const AUTH_METHOD_ITEMS: SelectItem[] = [
	{
		value: "client_secret_post",
		label: "client_secret_post",
		description: "Credentials in the token-POST body.",
	},
	{
		value: "client_secret_basic",
		label: "client_secret_basic",
		description: "Credentials in a Basic Authorization header.",
	},
];

async function wizardFields(
	ctx: ExtensionCommandContext,
	storeDomain: string,
	presetGrant?: OAuth2Grant,
): Promise<
	{ fields: SyntheticOAuth2Fields; redirectUri?: string } | undefined
> {
	const cancelled = () =>
		ctx.ui.notify("Cancelled — nothing provisioned.", "info");

	const grant =
		presetGrant ??
		(await pickWithDescription(
			ctx,
			`OAuth2 grant for '${storeDomain}'`,
			GRANT_ITEMS,
		));
	if (grant === undefined) {
		cancelled();
		return undefined;
	}
	let redirectUri: string | undefined;
	if (grant === "authorization_code") {
		// Ask first: the redirect URI is a fact of the user's app registration,
		// not the provider's API — if it isn't registered at the provider,
		// nothing later in the wizard matters, so fail fast (empty keeps the
		// RFC 8252 convention). The pending flow carries it through to the
		// code exchange (RFC 6749 §4.1.3).
		const raw = (
			await ctx.ui.input(
				`Redirect URI — make sure your provider app has this registered (empty for the default ${REDIRECT_URI})`,
				REDIRECT_URI,
			)
		)?.trim();
		if (raw === undefined) {
			cancelled();
			return undefined;
		}
		if (raw !== "") redirectUri = raw;
	}
	// ast-grep-ignore: hardcoded-url
	const tokenUrl = (
		await ctx.ui.input(
			`Token endpoint URL for '${storeDomain}'`,
			"https://provider.example.com/oauth/token",
		)
	)?.trim();
	if (!tokenUrl) {
		cancelled();
		return undefined;
	}
	// Store-name rule: client-id/secret are picked from provisioned secrets —
	// never values, never free-typed literals (the /api secrets audit rule).
	const names = listNames(storeDomain);
	if (names.length === 0) {
		ctx.ui.notify(
			`No provisioned secrets for '${storeDomain}' — client credentials are store NAMES, never free-typed literals. ` +
				`Provision them first: /api secrets ${storeDomain} <secret>.`,
			"warning",
		);
		return undefined;
	}
	const clientId = await ctx.ui.select(
		`client-id STORE NAME for '${storeDomain}' (value resolves from the store)`,
		names,
	);
	if (clientId === undefined) {
		cancelled();
		return undefined;
	}
	const clientSecret = await ctx.ui.select(
		`client-secret STORE NAME for '${storeDomain}'`,
		grant === "client_credentials" ? names : [OMIT_SECRET, ...names],
	);
	if (clientSecret === undefined) {
		cancelled();
		return undefined;
	}
	// A public PKCE client (secret omitted) sends no client credentials —
	// method is forced to none. Otherwise the user picks where the secret
	// goes (plenty of providers default to Basic; the runtime default is
	// post). cc always has a secret, so this covers both arms.
	const tokenEndpointAuthMethod =
		clientSecret === OMIT_SECRET
			? "none"
			: await pickWithDescription(
					ctx,
					"Token-endpoint auth method",
					AUTH_METHOD_ITEMS,
				);
	if (!isOAuth2TokenEndpointAuthMethod(tokenEndpointAuthMethod)) {
		cancelled();
		return undefined;
	}
	if (grant === "client_credentials") {
		return {
			fields: {
				grant: "client_credentials",
				tokenUrl,
				clientId,
				clientSecret: clientSecret!,
				tokenEndpointAuthMethod,
			},
		};
	}
	// ast-grep-ignore: hardcoded-url
	const authorizeUrl = (
		await ctx.ui.input(
			`Authorization endpoint URL for '${storeDomain}'`,
			"https://provider.example.com/oauth/authorize",
		)
	)?.trim();
	if (!authorizeUrl) {
		cancelled();
		return undefined;
	}
	const scopesRaw = await ctx.ui.input(
		"Scopes (comma-separated)",
		"e.g. read,profile — empty to skip",
	);
	if (scopesRaw === undefined) {
		cancelled();
		return undefined;
	}
	const scopes = parseScopesFlag(scopesRaw);
	// Extra authorize-URL parameters (refresh-token availability — e.g. Google's
	// access_type=offline + prompt=consent). Empty skips; malformed notifies.
	const authorizeParamsRaw = await ctx.ui.input(
		`Authorize-URL parameters for '${storeDomain}' (comma-separated k=v)`,
		"e.g. access_type=offline,prompt=consent — empty to skip",
	);
	if (authorizeParamsRaw === undefined) {
		cancelled();
		return undefined;
	}
	const authorizeParams =
		authorizeParamsRaw.trim() === ""
			? undefined
			: parseAuthorizeParamsFlag(authorizeParamsRaw);
	if (authorizeParamsRaw.trim() !== "" && authorizeParams === undefined) {
		ctx.ui.notify(`⚡ ${AUTHORIZE_PARAMS_SYNTAX_MESSAGE}`, "warning");
		return undefined;
	}
	return {
		fields: {
			grant: grant as SyntheticOAuth2Fields["grant"],
			tokenUrl,
			clientId,
			...(clientSecret === OMIT_SECRET ? {} : { clientSecret: clientSecret! }),
			authorizeUrl,
			...(scopes.length > 0 ? { scopes } : {}),
			...(authorizeParams === undefined ? {} : { authorizeParams }),
			tokenEndpointAuthMethod,
		},
		...(redirectUri === undefined ? {} : { redirectUri }),
	};
}

/** OAuth init leaf handlers keyed by the spec's paths. */
export const oauthInitHandlers = {
	"oauth/init/wizard": (ctx, input) =>
		handleOauthInit("oauth/init/wizard", input.args[0]!, input.flags, ctx),
	"oauth/init/client_credentials": (ctx, input) =>
		handleOauthInit(
			"oauth/init/client_credentials",
			input.args[0]!,
			input.flags,
			ctx,
		),
	"oauth/init/authorization_code": (ctx, input) =>
		handleOauthInit(
			"oauth/init/authorization_code",
			input.args[0]!,
			input.flags,
			ctx,
		),
} satisfies Pick<
	Handlers<typeof apiCommand, ExtensionCommandContext>,
	OauthInitRulePath
>;
