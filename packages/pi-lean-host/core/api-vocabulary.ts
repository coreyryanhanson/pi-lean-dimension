/**
 * `/api` reserved grammar vocabulary — kept free of command-layer imports so
 * the guide parser and secrets store stay below the command spec. A tripwire
 * test asserts this matches `reservedLiterals(apiCommand)`.
 */

export const RESERVED_API_WORDS: ReadonlySet<string> = new Set([
	"on",
	"off",
	"learn",
	"status",
	"secrets",
	"oauth",
	"bootstrap",
	"verify",
	"delete",
	"helpers",
	"init",
	"refresh",
	"revoke",
	"client_credentials",
	"authorization_code",
]);

/** True when `name` cannot be passed as a positional `/api secrets` word. */
export function isUnaddressableSecretName(name: string): boolean {
	return RESERVED_API_WORDS.has(name) || name.startsWith("--");
}
