# AGENTS.md — pi-lean-dimension (package)

> Umbrella meta-package of the [pi-lean-dimension](../../AGENTS.md) monorepo.
>
> **This file is a stub.** For the suite overview, install matrix, dev commands,
> and testing strategy, see [`../../AGENTS.md`](../../AGENTS.md). For the
> bundled children's internals, see
> [`../pi-lean-portal/AGENTS.md`](../pi-lean-portal/AGENTS.md),
> [`../pi-lean-search/AGENTS.md`](../pi-lean-search/AGENTS.md), and
> [`../pi-lean-host/AGENTS.md`](../pi-lean-host/AGENTS.md).

## What this package is

**A codeless manifest package.** It bundles `pi-lean-portal`, `pi-lean-search`,
and `pi-lean-host` into a single `pi install` command: the children are plain
`dependencies` (pinned to exact released versions by the releaser), and
`pi.extensions` names one wrapper file per child under `extensions/`, each a
one-line re-export of that child's runtime entry point (e.g.
`extensions/portal.ts` is `export { default } from "pi-lean-portal";`).

One `pi install npm:pi-lean-dimension` loads all three extensions under a single
settings entry. `/web` registers **once** (owned by the bundled `pi-lean-portal`
— no `/web:1`/`/web:2` suffix). This is the full-suite power-user install; it
requires a running SearXNG server + URL config for search to function (the
browser works immediately; `web-search` self-documents its setup on first call
if SearXNG isn't configured).

## Release

The bundle ships via `npm run release:dimension`
(`scripts/release-dimension.mjs`): it resolves the train from the worktree
manifests and the ledger, refuses unless the newest ledger key equals this
package's manifest version (a missing train row must be repaired, not skipped),
appends the train's row to `releases.json` (repo root — the sole date and
attribution source), composes `CHANGELOG.md` from the published child tarballs
(`scripts/compose-changelog.mjs`), commits manifest + ledger row, then packs,
verifies (tarball integrity, wrapper re-exports, registry state), publishes, and
finally tags `v<train version>` and pushes main + the tag atomically (the push
only after the registry serves the version; if the tag or push fails, the
printed instructions finish it by hand). `--dry-run` and `--stage`
(`npm stage publish`, approve by hand) are supported. The committed manifest is
the source of truth for the child pins; the tarball's
`CHANGELOG.md`/`LICENSE`/`README.md` are generated at pack time and are not part
of the release commit.

## Files

- `package.json` — the manifest: `pi.extensions` wrapper targets, exact child
  pins after a release, `files[]`.
- `extensions/` — one wrapper per child, re-exporting the child's runtime entry.
- `__tests__/` — structural guards over the manifest and wrappers
  (`manifest.test.ts`, `host-deps.test.ts`), run in `test:ci`.
- `AGENTS.md` — this file.

Everything else in the published tarball is generated at pack time. Changes to
the suite happen in the bundled children; this package only ships when the
bundled set or a child version changes.
