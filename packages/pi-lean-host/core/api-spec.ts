/**
 * The `/api` command spec — pi-input-driven routing, help, and refusals.
 *
 * Every family routes through this spec: the `on | off | learn` toggle
 * choice, `status`, `helpers`, `secrets`, `verify`, `delete`, `oauth` and
 * `bootstrap`. Bare `/api` and unmatched input fall to the router's own help
 * and refusal routes.
 */

import { defineCommand, defineGroup, fixed } from "pi-input/command";
import { API_FLAG_NAMES } from "./api-flags.js";

/** The toggle rule's fixed options; the handler classifies the matched word
 *  through pi-input's `optionOf`. */
export const API_TOGGLE_OPTIONS = [
	fixed("on"),
	fixed("off"),
	fixed("learn"),
] as const;

function valueFlag(name: string, description: string) {
	return { kind: "value" as const, name, description };
}

function boolFlag(name: string, description: string) {
	return { kind: "bool" as const, name, description };
}

const GUIDE_FLAG = valueFlag(
	API_FLAG_NAMES.guide,
	'pick a guide by name when the domain has several; quote the whole token for spaced names ("--guide=My Guide")',
);

const OAUTH_GRANT_FLAG = valueFlag(
	API_FLAG_NAMES.grant,
	"pick which stored token to use by grant type (optional; disambiguates 2+ slots)",
);

const TOKEN_URL_FLAG = valueFlag(API_FLAG_NAMES.tokenUrl, "token endpoint URL");
const CLIENT_ID_FLAG = valueFlag(
	API_FLAG_NAMES.clientId,
	"name of a secret in the secrets store, not the value itself",
);
const CLIENT_SECRET_FLAG = valueFlag(
	API_FLAG_NAMES.clientSecret,
	"name of a secret in the secrets store (required for client_credentials; optional for a PKCE public client)",
);
const SCOPES_FLAG = valueFlag(API_FLAG_NAMES.scopes, "comma-separated scopes");
const TOKEN_ENDPOINT_AUTH_METHOD_FLAG = valueFlag(
	API_FLAG_NAMES.tokenEndpointAuthMethod,
	"client_secret_post (default), client_secret_basic, or none",
);

/** Authorization-code start (`--redirect-uri`) and completion (`--code`) are
 *  separate steps, so the flags are mutually exclusive on every leaf. */
const AUTH_CODE_STEP_FLAGS = {
	kind: "set" as const,
	label: "authorization-code start / completion",
	flags: [
		valueFlag(
			API_FLAG_NAMES.code,
			"pasted redirect URL (or bare code) to complete an auth-code flow; not combinable with --redirect-uri",
		),
		valueFlag(
			API_FLAG_NAMES.redirectUri,
			"override the default redirect URI on the start call (http://127.0.0.1/callback; match your app registration); not combinable with --code",
		),
	],
};

const oauthInitGroup = defineGroup({
	rules: [
		{
			id: "wizard",
			match: { kind: "fallback" },
			slots: [{ kind: "word", name: "domain" }],
			summary: "Interactive OAuth2 setup wizard",
			details: [
				"Interactive (TUI): prompts for the grant, token/authorize URLs, and",
				"store-NAME credentials, then runs the mint/paste flow.",
				"Headless/scripting: select a grant leaf —",
				"  /api oauth init client_credentials <domain> [flags]",
				"  /api oauth init authorization_code <domain> [flags]",
			],
		},
		{
			id: "client_credentials",
			match: { kind: "words", word: "client_credentials" },
			slots: [{ kind: "word", name: "domain" }],
			flags: [
				TOKEN_URL_FLAG,
				CLIENT_ID_FLAG,
				CLIENT_SECRET_FLAG,
				SCOPES_FLAG,
				TOKEN_ENDPOINT_AUTH_METHOD_FLAG,
			],
			summary: "Set up a client-credentials token",
			details: [
				"Headless/scripting flags; with a TUI and no flags this starts the",
				"wizard with the grant preselected.",
				"Client credentials are secrets-store NAMES resolved from the store —",
				"values never enter the transcript.",
			],
		},
		{
			id: "authorization_code",
			match: { kind: "words", word: "authorization_code" },
			slots: [{ kind: "word", name: "domain" }],
			flags: [
				TOKEN_URL_FLAG,
				valueFlag(
					API_FLAG_NAMES.authorizeUrl,
					"authorization endpoint URL (authorization_code)",
				),
				CLIENT_ID_FLAG,
				CLIENT_SECRET_FLAG,
				SCOPES_FLAG,
				TOKEN_ENDPOINT_AUTH_METHOD_FLAG,
				valueFlag(
					API_FLAG_NAMES.authorizeParams,
					"extra authorize-URL parameters as comma-separated k=v pairs",
				),
				AUTH_CODE_STEP_FLAGS,
			],
			summary: "Set up an authorization-code flow (browser paste or PKCE)",
			details: [
				"Headless/scripting flags; with a TUI and no flags this starts the",
				"wizard with the grant preselected.",
				"auth-code start: omit --code (optionally pass --redirect-uri).",
				"auth-code completion (headless two-call): re-run with the same flags minus",
				"--redirect-uri, adding --code=<redirect-url-or-code>.",
				"Client credentials are secrets-store NAMES resolved from the store —",
				"omit the client-secret flag for a PKCE public client.",
			],
		},
	],
});

const oauthGroup = defineGroup({
	rules: [
		{
			id: "home",
			match: { kind: "bare" },
			summary: "List domains with stored OAuth2 tokens",
			details: [
				"Tokens are stored per domain (0600) at <agent dir>/pi-lean-host/oauth/<domain>.json,",
				"one per grant type, so a domain can hold an app token and a user token side by side.",
				"The client secret lives in the secrets store (/api secrets <domain>).",
			],
		},
		{
			id: "init",
			match: { kind: "words", word: "init" },
			sub: oauthInitGroup,
			summary: "Set up OAuth2 without a guide",
		},
		{
			id: "mint",
			match: { kind: "fallback" },
			slots: [{ kind: "word", name: "domain" }],
			flags: [GUIDE_FLAG, AUTH_CODE_STEP_FLAGS],
			summary: "Mint a token and stamp the token store",
			details: [
				"client_credentials: pure HTTP. authorization_code: print the authorize URL,",
				"consent in your browser, then paste the redirect URL back (or pass --code=<code>).",
				"--redirect-uri applies to the start call; --code completes the flow (mutually exclusive).",
			],
		},
		{
			id: "status",
			match: { kind: "words", word: "status" },
			slots: [{ kind: "word", name: "domain", optional: true }],
			flags: [GUIDE_FLAG, OAUTH_GRANT_FLAG],
			summary: "Metadata-only token state (no network)",
			details: [
				"Without a domain, lists the token store (same as bare /api oauth).",
				"Works guide-backed, or guide-less on orphaned slots; guide-less calls accept",
				"--grant=<qualifier> as a selector (needed when the domain has 2+ slots),",
				"while guide-backed calls derive the grant from the guide.",
			],
		},
		{
			id: "refresh",
			match: { kind: "words", word: "refresh" },
			slots: [{ kind: "word", name: "domain" }],
			flags: [GUIDE_FLAG],
			summary: "Force a fresh token",
			details: [
				"client_credentials: re-mint; authorization_code: refresh via the stored",
				"refresh token, or a fresh authorize URL when there is none.",
				"Requires an oauth2 guide; use /api oauth init for guide-less provisioning.",
			],
		},
		{
			id: "revoke",
			match: { kind: "words", word: "revoke" },
			slots: [{ kind: "word", name: "domain" }],
			flags: [GUIDE_FLAG, OAUTH_GRANT_FLAG],
			summary: "Revoke at the provider and clear the store",
			details: [
				"Revokes at the guide's revokeUrl when declared, then clears the slot.",
				"Also works guide-less on orphaned slots (local-only clear — no guide,",
				"so provider-side revocation is not attempted).",
			],
		},
	],
});

const bootstrapGroup = defineGroup({
	rules: [
		{
			id: "oauth",
			match: { kind: "words", word: "oauth" },
			slots: [
				{ kind: "word", name: "domain" },
				{ kind: "word", name: "spec" },
			],
			summary: "Hand OAuth2 bootstrap for a domain to the agent",
			details: [
				"Starts a follow-up turn from <spec> (a provider docs URL or file; quote it",
				"if it contains spaces), then exits. The agent researches the provider's",
				"OAuth2 shape and walks you through confirm → scopes → paste.",
				"Requires an interactive session. Automatically enables learn mode.",
			],
		},
	],
});

export const apiCommand = defineCommand({
	name: "api",
	rules: [
		{
			id: "toggle",
			match: { kind: "choice", options: API_TOGGLE_OPTIONS },
			summary: "Toggle API tools and learn mode",
		},
		{
			id: "status",
			match: { kind: "words", word: "status" },
			summary: "Show detailed status",
		},
		{
			id: "secrets",
			match: { kind: "words", word: "secrets" },
			slots: [
				{ kind: "word", name: "domain", optional: true },
				{ kind: "word", name: "secret", optional: true },
			],
			flags: [
				boolFlag(
					API_FLAG_NAMES.delete,
					"delete a stored secret or all secrets for a domain",
				),
			],
			summary: "List or provision secrets for a domain",
			details: [
				"Secrets are stored per-domain as JSON (0600), one file per domain:",
				"  <agent dir>/pi-lean-host/secrets/<domain>.json",
			],
		},
		{
			id: "oauth",
			match: { kind: "words", word: "oauth" },
			sub: oauthGroup,
			summary: "Provision, inspect, and revoke OAuth2 tokens",
		},
		{
			id: "bootstrap",
			match: { kind: "words", word: "bootstrap" },
			sub: bootstrapGroup,
			summary: "Hand OAuth2 discovery to the agent",
		},
		{
			id: "verify",
			match: { kind: "words", word: "verify" },
			slots: [{ kind: "word", name: "domain" }],
			flags: [
				GUIDE_FLAG,
				boolFlag(
					API_FLAG_NAMES.force,
					"mark verified without making any API calls",
				),
			],
			summary: "Verify a guide against its live API",
			details: [
				"Fetches every runnable operation; stamps verified: today when all pass.",
				"Operations that need params you haven't supplied are skipped, not failed.",
				"Supply those values in verify.json:",
				"  <agent dir>/pi-lean-host/api-guides/<dirName>/verify.json",
				'  { "<opName>": { "<param>": "<value>" } }',
				"Scaffold one via api-scaffold({domain, verify: true}) when params are unsatisfiable.",
				"Makes live GET requests against the target API and retries 429s.",
			],
		},
		{
			id: "delete",
			match: { kind: "words", word: "delete" },
			slots: [{ kind: "word", name: "domain" }],
			flags: [GUIDE_FLAG],
			summary: "Delete a guide directory",
			details: [
				"Deletes the whole guide directory after an interactive confirm, or with",
				"--guide=<short name> just that one guide with no confirm.",
				"Clears the in-session guide cache so the next api-guide / api-fetch no longer",
				"lists it (removing the folder from a shell leaves a stale entry).",
			],
		},
		{
			id: "helpers",
			match: { kind: "words", word: "helpers" },
			slots: [{ kind: "word", name: "dirName", optional: true }],
			summary: "List local helpers, or show one helper's source",
			details: [
				"Helpers live alongside their guide: api-guides/<dirName>/helper.ts.",
				"Call /api helpers <dirName> to view a helper's source; completion lists them.",
			],
		},
	],
});
