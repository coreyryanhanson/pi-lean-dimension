/**
 * `/api` flag names and declared-flag helpers shared by the command spec,
 * handlers, and pure serializers — no command-spec or pi-input runtime import.
 */

import type { Flags } from "pi-input/command";

/** Read a declared value flag without leaking `true` from a bool flag. */
export function stringFlag(flags: Flags, name: string): string | undefined {
	const value = flags.get(name);
	return typeof value === "string" ? value : undefined;
}

/** Flag names shared by the spec declarations and the command handlers. */
export const API_FLAG_NAMES = {
	guide: "guide",
	grant: "grant",
	code: "code",
	redirectUri: "redirect-uri",
	tokenUrl: "token-url",
	authorizeUrl: "authorize-url",
	clientId: "client-id",
	clientSecret: "client-secret",
	scopes: "scopes",
	tokenEndpointAuthMethod: "token-endpoint-auth-method",
	authorizeParams: "authorize-params",
	force: "force",
	delete: "delete",
} as const;
