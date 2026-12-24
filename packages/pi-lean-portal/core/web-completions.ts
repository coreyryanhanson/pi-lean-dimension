/**
 * Argument-completion suppliers for `/web` — named profile inventories for
 * the profile switch and mutate rules, wired through pi-input's
 * `argumentCompletions`.
 *
 * Cookie payload slots deliberately have no suppliers: the candidate
 * inventory depends on the resolved target profile and file paths are not
 * fixed inventory.
 */

import { optionOf, type CompletionSuppliers } from "pi-input/command";
import { WEB_MUTATE_OPTIONS, type webSpec } from "./web-spec.js";
import {
	getProfileInventoryVersion,
	listNamedProfiles,
	profilesRoot,
	sanitizeProfileName,
} from "./shared/storage-state.js";

/** Suppliers own their filtering — pi-input passes the partial through. */
function matches(names: readonly string[], partial: string): readonly string[] {
	return names.filter((name) => name.startsWith(partial));
}

// Cache keyed by root + inventory version: internal profile-dir changes bump
// the version; manual directory edits are intentionally outside this cache
// until the next internal change or process restart.
let profileNameCache:
	| { root: string; version: number; names: readonly string[] }
	| undefined;

/** Directories whose names fail validation are never offered. */
function addressableProfileNames(): readonly string[] {
	const root = profilesRoot();
	const version = getProfileInventoryVersion();
	if (profileNameCache?.root === root && profileNameCache.version === version) {
		return profileNameCache.names;
	}
	const names = listNamedProfiles().filter((name) => {
		try {
			sanitizeProfileName(name);
			return true;
		} catch {
			return false;
		}
	});
	profileNameCache = { root, version, names };
	return names;
}

export const webCompletionSuppliers: CompletionSuppliers<typeof webSpec> = {
	"profile/switch": (partial) => matches(addressableProfileNames(), partial),
	"profile/mutate": (partial, slot) => {
		// `create` has no existing inventory to complete from.
		const verb = optionOf(slot.words[0], { options: WEB_MUTATE_OPTIONS });
		return verb !== undefined && verb !== "create"
			? matches(addressableProfileNames(), partial)
			: [];
	},
};
