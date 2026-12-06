/**
 * Manifest-only guard over the three child packages a consumer install of
 * pi-lean-dimension resolves. Host-provided modules (@earendil-works/pi-*,
 * typebox) are supplied by the pi host itself — its loader aliases them and
 * its installer deliberately never installs them — so a child that declares
 * one in an install-time field, or narrows a peer range below "*", would
 * break or duplicate the host's copies at consumer install time. Source-level
 * imports of these specifiers are deliberately not checked: pi aliases them
 * at load time, so they are legal.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHILD_ORDER } from "../../../scripts/lib/release-runtime.mjs";

// Children whose manifests a consumer install resolves; the shared CHILD_ORDER
// constant owns the list.
const CHILDREN = CHILD_ORDER;

// Modules the pi host provides at runtime; update when pi adds an alias.
const HOST_PROVIDED = [
	"@earendil-works/pi-ai",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-agent-core",
	"@mariozechner/pi-ai",
	"@mariozechner/pi-coding-agent",
	"@mariozechner/pi-tui",
	"@mariozechner/pi-agent-core",
	"typebox",
	"@sinclair/typebox",
] as const;

// Install-time fields: anything npm resolves and installs for a consumer.
const INSTALL_TIME_FIELDS = [
	"dependencies",
	"bundledDependencies",
	"optionalDependencies",
] as const;

function readManifest(child: string): Record<string, unknown> {
	return JSON.parse(
		readFileSync(join("packages", child, "package.json"), "utf8"),
	) as Record<string, unknown>;
}

const isHostProvided = (name: string) =>
	(HOST_PROVIDED as readonly string[]).includes(name);

describe("host-provided dependency guard", () => {
	for (const child of CHILDREN) {
		it(`${child} keeps host-provided modules out of install-time fields`, () => {
			const manifest = readManifest(child);
			for (const field of INSTALL_TIME_FIELDS) {
				const deps = manifest[field];
				if (deps === undefined) continue;
				const names = Array.isArray(deps) ? deps : Object.keys(deps as object);
				const offenders = names.filter(isHostProvided);
				expect(
					offenders,
					`${child} ${field} must not name host-provided modules`,
				).toEqual([]);
			}
		});

		it(`${child} keeps host-provided peer ranges open`, () => {
			const manifest = readManifest(child);
			const peers = (manifest.peerDependencies ?? {}) as Record<string, string>;
			for (const [name, range] of Object.entries(peers)) {
				if (!isHostProvided(name)) continue;
				expect(range, `${child} peer ${name} must be "*"`).toBe("*");
			}
		});
	}
});
