/**
 * Command-boundary validation for user-supplied domain and secret arguments.
 * Reuses the store validators so unsafe input is rejected with a warning
 * before any prompt, filesystem access, or toolset side effect.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { assertSafeDomain } from "./path-template.js";
import { assertProvisionableSecretName } from "./secrets-store.js";

function notifyInvalid(
	ctx: ExtensionCommandContext,
	err: unknown,
	fallback: string,
): undefined {
	ctx.ui.notify(err instanceof Error ? err.message : fallback, "warning");
	return undefined;
}

/** Return the domain when safe, otherwise notify and return undefined. */
export function guardSafeDomain(
	ctx: ExtensionCommandContext,
	domain: string,
): string | undefined {
	try {
		return assertSafeDomain(domain);
	} catch (err) {
		return notifyInvalid(ctx, err, `Invalid domain '${domain}'.`);
	}
}

/** Return the secret name when provisionable, otherwise notify and return undefined. */
export function guardSafeSecretName(
	ctx: ExtensionCommandContext,
	name: string,
): string | undefined {
	try {
		assertProvisionableSecretName(name);
		return name;
	} catch (err) {
		return notifyInvalid(ctx, err, `Invalid secret name '${name}'.`);
	}
}
