/**
 * Structural guard over the bundle's manifest and wrapper extensions: the
 * dependency set must equal CHILD_ORDER exactly, and each pi.extensions
 * target must exist on disk and re-export one declared dependency, one
 * wrapper per child. The releaser re-asserts these against the packed
 * tarball (scripts/release-dimension.mjs); this keeps the worktree honest
 * in CI without npm or network.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHILD_ORDER } from "../../../scripts/lib/release-runtime.mjs";

const PKG_DIR = join("packages", "pi-lean-dimension");

const manifest = JSON.parse(
	readFileSync(join(PKG_DIR, "package.json"), "utf8"),
) as {
	pi?: { extensions?: string[] };
	dependencies?: Record<string, string>;
};

/** The dependency specifier a wrapper file re-exports, or null. */
function wrapperSpecifier(target: string): string | null {
	const file = join(PKG_DIR, target);
	expect(existsSync(file), `${target} is missing from the package`).toBe(true);
	return (
		/^export \{ default \} from "([^"]+)";?$/.exec(
			readFileSync(file, "utf8").trim(),
		)?.[1] ?? null
	);
}

const wrapperTargets = manifest.pi?.extensions ?? [];

describe("bundle manifest and wrappers", () => {
	it("declares exactly the bundle children as dependencies", () => {
		expect(Object.keys(manifest.dependencies ?? {}).sort()).toEqual(
			[...CHILD_ORDER].sort(),
		);
	});

	it("declares one wrapper per dependency", () => {
		const specifiers = wrapperTargets.map(wrapperSpecifier);
		expect(
			specifiers,
			"every pi.extensions target must be a one-line default re-export",
		).not.toContain(null);
		expect(
			new Set(specifiers).size,
			"two wrappers must not re-export the same child",
		).toBe(CHILD_ORDER.length);
	});

	for (const target of wrapperTargets) {
		it(`wrapper ${target} re-exports a declared dependency`, () => {
			const specifier = wrapperSpecifier(target);
			expect(
				manifest.dependencies?.[specifier as string],
				`${target} re-exports '${specifier}', which is not a dependency`,
			).toBeDefined();
		});
	}
});
