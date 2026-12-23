/**
 * Argument-completion suppliers for `/api` — real candidate lists for the
 * enumerable word slots, wired through pi-input's `argumentCompletions`.
 *
 * Bootstrap's `<spec>` slot deliberately supplies nothing: it is a word slot
 * with no enumerable inventory to complete from. The `oauth init` paths are
 * guide-less, so guide domains are the wrong inventory; their domain slot
 * completes secrets-store domains that aren't already owned by an OAuth2
 * guide.
 */

import type { CompletionSuppliers } from "pi-input/command";
import type { apiCommand } from "./api-spec.js";
import type { ApiGuide } from "./api-guide-types.js";
import {
	findGuidesByDomain,
	getUserGuidesDir,
	loadAllGuides,
} from "./guide-store.js";
import { getAllHelpers } from "./local-helpers.js";
import { declaredSecretNamesForDomain } from "./auth.js";
import {
	listDomains as listSecretDomains,
	listNames,
} from "./secrets-store.js";
import { listTokenDomains } from "./oauth-store.js";

/** Merge candidate lists, dedupe, and sort so every popup is deterministic. */
function uniqueSorted(...lists: readonly (readonly string[])[]): string[] {
	return [...new Set(lists.flat())].sort((a, b) => a.localeCompare(b));
}

/** Suppliers own their filtering — pi-input passes the partial through. */
function matches(words: readonly string[], partial: string): readonly string[] {
	return words.filter((word) => word.startsWith(partial));
}

function guideDomainsWhere(
	predicate: (guide: ApiGuide) => boolean = () => true,
): string[] {
	return uniqueSorted(
		...Object.values(loadAllGuides().guides)
			.filter(predicate)
			.map((guide) => guide.domains ?? []),
	);
}

function guideDomains(): string[] {
	return guideDomainsWhere();
}

// Helper directories are keyed on the cached guide load and guides dir: the
// guide store invalidates on guide saves/deletes, when a new helper first
// becomes routable. A hand-added helper file surfaces at the next invalidation.
let helperCache:
	| { loaded: ReturnType<typeof loadAllGuides>; dir: string; names: string[] }
	| undefined;

function helperDomains(): readonly string[] {
	const loaded = loadAllGuides();
	const dir = getUserGuidesDir();
	if (helperCache?.loaded !== loaded || helperCache.dir !== dir) {
		helperCache = {
			loaded,
			dir,
			names: [...getAllHelpers()].sort((a, b) => a.localeCompare(b)),
		};
	}
	return helperCache.names;
}

function secretDomains(): readonly string[] {
	return uniqueSorted(guideDomains(), listSecretDomains());
}

function secretNamesFor(domain: string): readonly string[] {
	let stored: string[] = [];
	try {
		stored = listNames(domain);
	} catch {
		// Domain is not an addressable store file; keep the declared names.
	}
	return uniqueSorted(declaredSecretNamesForDomain(domain), stored);
}

function oauthGuideDomains(): string[] {
	return guideDomainsWhere((guide) => guide.auth.kind === "oauth2");
}

// Guide-less init needs provisioned secrets, but an OAuth2 guide owns its
// domain's guide-backed mint path.
function oauthInitDomains(): readonly string[] {
	return listSecretDomains().filter(
		(d) =>
			!findGuidesByDomain(d).some(({ guide }) => guide.auth.kind === "oauth2"),
	);
}

// Guide-less status/revoke also accept orphaned token-store domains.
function oauthStatusDomains(): readonly string[] {
	return uniqueSorted(oauthGuideDomains(), listTokenDomains());
}

export const apiCompletionSuppliers: CompletionSuppliers<typeof apiCommand> = {
	helpers: (partial) => matches(helperDomains(), partial),
	secrets: (partial, slot) =>
		slot.name === "secret"
			? matches(
					slot.words[0] === undefined ? [] : secretNamesFor(slot.words[0]),
					partial,
				)
			: matches(secretDomains(), partial),
	verify: (partial) => matches(guideDomains(), partial),
	delete: (partial) => matches(guideDomains(), partial),
	"oauth/status": (partial) => matches(oauthStatusDomains(), partial),
	"oauth/refresh": (partial) => matches(oauthGuideDomains(), partial),
	"oauth/revoke": (partial) => matches(oauthStatusDomains(), partial),
	"oauth/mint": (partial) => matches(oauthGuideDomains(), partial),
	"oauth/init/wizard": (partial) => matches(oauthInitDomains(), partial),
	"oauth/init/client_credentials": (partial) =>
		matches(oauthInitDomains(), partial),
	"oauth/init/authorization_code": (partial) =>
		matches(oauthInitDomains(), partial),
};
