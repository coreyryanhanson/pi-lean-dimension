/**
 * Pure `/api oauth init` flag parsing, shared by the init command handler and
 * tests.
 */

import type { Flags } from "pi-input/command";
import type { SyntheticOAuth2Fields } from "./auth.js";
import { API_FLAG_NAMES, stringFlag } from "./api-flags.js";
import {
	OAUTH2_TOKEN_ENDPOINT_AUTH_METHODS,
	isOAuth2TokenEndpointAuthMethod,
	type OAuth2Grant,
} from "./api-guide-types.js";

/** Shared user-facing error for malformed authorize-URL parameter input. */
export const AUTHORIZE_PARAMS_SYNTAX_MESSAGE =
	"Authorize-URL parameters expect comma-separated k=v pairs (e.g. access_type=offline,prompt=consent).";

/**
 * Parse the `--authorize-params` flag value — comma-separated `k=v` pairs —
 * into the SyntheticOAuth2Fields record. Undefined on any malformed entry
 * (missing `=`, empty key, empty value) so the caller can notify with usage
 * instead of provisioning a half-specified flow.
 */
export function parseAuthorizeParamsFlag(
	raw: string,
): Record<string, string> | undefined {
	const out: Record<string, string> = {};
	for (const pair of raw.split(",")) {
		const eq = pair.indexOf("=");
		if (eq <= 0) return undefined;
		const key = pair.slice(0, eq).trim();
		const value = pair.slice(eq + 1).trim();
		if (!key || !value) return undefined;
		out[key] = value;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Parse a comma-separated scope list into the trimmed, non-empty entries. */
export function parseScopesFlag(raw: string): string[] {
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}

/**
 * Parse the declared `oauth init <grant>` flags into synthetic-auth fields.
 * Only flags declared on the selected grant leaf are read; malformed values
 * return a user-facing message.
 */
export function fieldsFromInitFlags(
	grant: OAuth2Grant,
	flags: Flags,
):
	| { ok: true; fields: SyntheticOAuth2Fields }
	| { ok: false; message: string } {
	const tokenUrl = stringFlag(flags, API_FLAG_NAMES.tokenUrl) ?? "";
	const clientId = stringFlag(flags, API_FLAG_NAMES.clientId) ?? "";
	const clientSecret = stringFlag(flags, API_FLAG_NAMES.clientSecret);
	const scopesRaw = stringFlag(flags, API_FLAG_NAMES.scopes);
	const methodRaw = stringFlag(flags, API_FLAG_NAMES.tokenEndpointAuthMethod);
	if (methodRaw !== undefined && !isOAuth2TokenEndpointAuthMethod(methodRaw)) {
		return {
			ok: false,
			message: `token endpoint auth method must be ${OAUTH2_TOKEN_ENDPOINT_AUTH_METHODS.join(" | ")} (got: ${methodRaw})`,
		};
	}

	let authorizeUrl: string | undefined;
	let authorizeParams: Record<string, string> | undefined;
	if (grant === "authorization_code") {
		authorizeUrl = stringFlag(flags, API_FLAG_NAMES.authorizeUrl);
		const authorizeParamsRaw = stringFlag(
			flags,
			API_FLAG_NAMES.authorizeParams,
		);
		if (authorizeParamsRaw !== undefined) {
			authorizeParams = parseAuthorizeParamsFlag(authorizeParamsRaw);
			if (authorizeParams === undefined) {
				return {
					ok: false,
					message: AUTHORIZE_PARAMS_SYNTAX_MESSAGE,
				};
			}
		}
	}

	return {
		ok: true,
		fields: {
			grant,
			tokenUrl,
			clientId,
			...(clientSecret === undefined ? {} : { clientSecret }),
			...(authorizeUrl === undefined ? {} : { authorizeUrl }),
			...(scopesRaw === undefined
				? {}
				: { scopes: parseScopesFlag(scopesRaw) }),
			...(methodRaw === undefined
				? {}
				: { tokenEndpointAuthMethod: methodRaw }),
			...(authorizeParams === undefined ? {} : { authorizeParams }),
		},
	};
}
