# AGENTS.md — pi-lean-dimension (Monorepo)

> Compact instruction file for an agent working on this repository.
>
> **This file owns monorepo-level truth only.** For portal internals (the
> `BrowserPlugin` interface, router dispatch, status bar `browser` slot,
> profile/cookie persistence mechanics, guides, engine parity, snapshot cache,
> nav-settle, bot-detection, `BROWSER_DEBUG`, the `backends/` vs `core/`
> boundary, portal test layout, and the full constraints & debt list), see
> [`packages/pi-lean-portal/AGENTS.md`](packages/pi-lean-portal/AGENTS.md). For
> the search-owned `search` status bar slot, see
> [`packages/pi-lean-search/AGENTS.md`](packages/pi-lean-search/AGENTS.md). For
> host internals (the `/api` subcommand semantics, toggle states & focus-mode
> guard, guide schema & versioning, auth/secrets/oauth machinery, `api-guides/`
> axis fixtures, and the Files/test inventories), see
> [`packages/pi-lean-host/AGENTS.md`](packages/pi-lean-host/AGENTS.md). The
> dimension package has a small stub `AGENTS.md` that points back here.

## What This Is

An npm-workspaces monorepo containing four packages:

- **`pi-lean-portal`** — Interactive web browsing (owns `/web` command).
- **`pi-lean-search`** — SearXNG search tool (`web-search`), wired into portal's
  `/web` toggle (owns `/searxng-status`).
- **`pi-lean-host`** — Declarative HTTP API client (`api-guide`, `api-fetch`,
  `api-learn`, `api-probe`, `api-scaffold`, `api-store`, `oauth-mint`, `/api`
  namespace).
- **`pi-lean-dimension`** — Umbrella meta-package that bundles portal + search +
  host (codeless manifest).

The MiniWoB++ evaluation harness was dissolved out of the workspaces and lives
at `bench/miniwob/` — it is research tooling, not a pi extension.

Architecture: plugin-based dispatch via `PluginRegistry` + typed `BrowserPlugin`
interface + stateless `web-fetch` tool + declarative HTTP API helpers
(`pi-lean-host/core/resolve-op.ts` is the single shared guide-resolution →
helper → transform → auth → dispatch sequence used by both `api-fetch` and
`/api verify`). Portal entrypoint: `packages/pi-lean-portal/index.ts`. Host
entrypoint: `packages/pi-lean-host/index.ts`. Search entrypoint:
`packages/pi-lean-search/index.ts`.

## Developer Commands

```bash
npm test                                 # vitest run — all workspace tests (may hang if browser binaries missing)
npm run test:ci                          # Structural + contributed-backend contract tests; 2-3 min with backends installed
npm run lint                             # oxlint over the whole tree (warnings denied)
npm run fmt:check                        # oxfmt format check over the whole tree
npm run lint:md                          # prettier + markdownlint over **/*.md
npm run lint:json                        # prettier over **/*.{json,yml,yaml}
npm run lint:py                          # ruff lint over Python (via uv)
npm run fmt:py:check                     # ruff format check over Python (via uv)
npm run fmt:md                           # prettier --write over markdown
npm run fmt:json                         # prettier --write over JSON/YAML
npm run typecheck                        # tsc --noEmit per workspace package
npm run test:py-bridge                   # Python bridge tests (pytest; live tests auto-skip without browsers)
npm run test:miniwob                     # MiniWoB++ cross-engine suite (auto-skips without browsers) — see bench/AGENTS.md
npm run setup:miniwob                    # one-time clone of MiniWoB++ content
npm run test:watch                       # vitest in watch mode
npm run release -- <pi-lean-portal|pi-lean-host|pi-lean-search> <patch|minor|major|x.y.z> [--dry-run] [--stage]   # release one child (--stage uses `npm stage publish`, approve by hand)
npm run release:dimension [--dry-run] [--stage]   # release the pi-lean-dimension bundle (train resolved from manifests + releases.json)
npx vitest run <path/to/test.ts>         # single test file
```

There is no build step (`noEmit: true` in tsconfig). The extension is loaded
directly by pi from the source TypeScript files. Markdown is formatted with
prettier and linted with markdownlint-cli2 (`npm run lint:md`; enforced by a
`lint-staged` pre-commit hook). Children are released independently via
`scripts/release.mjs`, which bumps one workspace, promotes its `## [Unreleased]`
changelog section, packs and publishes it; there is no enforced lockstep and no
per-child git tags — the release commit (`release(<child>): <version>`) is the
durable record. The `pi-lean-dimension` bundle is released via
`npm run release:dimension` (`scripts/release-dimension.mjs`), which resolves
the train from the worktree manifests and the ledger (`releases.json`), composes
the bundle changelog from the published child tarballs
(`scripts/compose-changelog.mjs`), and commits the manifest + ledger row before
packing and publishing, then tags `v<train version>` and pushes main + the tag
atomically — the bundle (only) carries a release tag (`--dry-run`/`--stage`
supported; see
[`packages/pi-lean-dimension/AGENTS.md`](packages/pi-lean-dimension/AGENTS.md)).

## Directory Layout

Each subtree with its own `AGENTS.md` owns its internals — don't enumerate them
here. Pointers below are for locating the child file.

```text
pi-lean-dimension/                       (monorepo root)
├── package.json                         (name: pi-lean-portal-workspace, private, workspaces: the three children listed explicitly — dimension is not a workspace)
├── tsconfig.base.json
├── vitest.config.ts
├── scripts/                             release.mjs (per-child releaser), release-dimension.mjs (bundle releaser), compose-changelog.mjs (bundle changelog composer), lib/ (shared release plumbing), normalize-changelog.mjs, __tests__/
├── releases.json                        bundle release ledger — one row per train (date + per-child versions); release:dimension appends
├── AGENTS.md                            (this file — monorepo-level truth)
├── README.md                            (install matrix), LICENSE
├── bench/                               MiniWoB++ harness — see bench/AGENTS.md (not a workspace pkg; excluded from test:ci)
├── docker/                              Reference browser environments — see docker/remote-browser/README.md (not a workspace pkg; not in the npm tarball; the extension never auto-builds/starts containers)
└── packages/
    ├── pi-lean-portal/                  Browser + /web owner — entry index.ts, see packages/pi-lean-portal/AGENTS.md
    ├── pi-lean-search/                  SearXNG leaf — entry index.ts, see packages/pi-lean-search/AGENTS.md
    ├── pi-lean-host/                    HTTP API client — entry index.ts, see packages/pi-lean-host/AGENTS.md
    └── pi-lean-dimension/               Codeless umbrella meta-package — see packages/pi-lean-dimension/AGENTS.md
```

## Architecture (suite-level overview)

Portal dispatches through a `PluginRegistry` + typed `BrowserPlugin` interface
(`core/plugin-api.ts` is the method list); `web-fetch` is stateless. Every
backend implements the whole set, so the browser tools are backend-agnostic.

Agent-dir paths are owned per package: every data root goes through that
package's resolver (`pi-lean-portal/core/shared/paths.ts`,
`pi-lean-host/core/host-paths.ts`, `pi-lean-search/search-config.ts`), so the
roots cannot diverge. `getAgentDir()` must never be cached at module load: pi
applies `--agent-dir` by setting `PI_CODING_AGENT_DIR` after modules load.

**Shipped backends (config-driven):** `chromium` (Node, enabled), `firefox`
(Node, enabled), `chromium-py` (Python, opt-in), `firefox-py` (Python, opt-in) —
the `-py` parity backends and the remote-attach backends are never registered by
default; users name them in `browser.plugins[]`. User-installed stealth backends
(e.g. Camoufox) are never shipped, never auto-downloaded, and loaded only when
explicitly listed with an absolute `pythonPath` — see
`packages/pi-lean-portal/AGENTS.md` ("Stealth backends") and
`packages/pi-lean-portal/contributed/README.md`.

### Registered Tools

**Portal:** web-fetch, browser-navigate, browser-snapshot, browser-click,
browser-type, browser-scroll, browser-back, browser-press, browser-console,
browser-inspect, web-guide, web-learn

**Search:** web-search

**Host:** api-guide, api-fetch, api-learn, api-probe, api-scaffold, api-store,
oauth-mint

### Registered Commands

**Portal:** `/web` — subcommands `on`, `off`, `learn`, `install`, `cookies`,
`profile`, `status`.

**Search:** `/searxng-status` — test the SearXNG pipeline, update the status bar
glyph.

**Host:** `/api` — subcommands `on`, `off`, `learn`, `status`, `helpers`,
`secrets`, `verify`, `delete`, `oauth`, `bootstrap`. Subcommand semantics,
toggle states & focus-mode guard, and the two-state cascade live in
[`packages/pi-lean-host/AGENTS.md`](packages/pi-lean-host/AGENTS.md).

Portal routes `/web` through the `pi-input` spec in `core/web-spec.ts` (handler
map composed in `web-command.ts` from the package-root command modules;
completions in `core/web-completions.ts`). Host routes `/api` through the
`pi-input` spec in `core/api-spec.ts`. Parsing, routing, help, refusals, and
completions belong to pi-input — keep command grammar in the specs, not package
code. Host cannot import portal (pinned by `host-only-boundary.test.ts`).

**Defaults for new sessions** are resolved by the `pi-tool-masking` library, not
portal/search/host code: `initBrowserToggle` and `initApiToggle` pass the
packaged `ToolsetSpec` (with its own `defaultEnabled`) straight to
`defineToolset`, and the library's restore reads the `toolsetDefaults` block
from merged Pi settings (`~/.pi/agent/settings.json` + `.pi/settings.json`)
before falling back to the packaged default. Keys:
`toolset-state:pi-lean-dimension.web`,
`toolset-state:pi-lean-dimension.web-learn`,
`toolset-state:pi-lean-dimension.search` (search key only honored when
`pi-lean-search` is installed), `toolset-state:pi-lean-dimension.api`,
`toolset-state:pi-lean-dimension.api-learn` (host keys only honored when
`pi-lean-host` is installed). Packaged defaults: web on / web-learn off, search
on, api on / api-learn off.

Co-activation with `web-search` is **portal-owned**: each `/web on|off|learn`
handler issues one `toggleBatch` naming the ids that subcommand needs (`on`:
web + search + web-learn; `learn`: web-learn + search, web cascades on; `off`:
web + search, web-learn cascades off), so `/web` drags search along
unconditionally — even when web itself hasn't drifted. The search toolset id is
a string constant in portal's `web-command.ts` (the one coupling point; portal
imports nothing from `pi-lean-search`), and batch ops for unregistered toolsets
are filtered via masking's `getRegisteredToolsets()`, so portal-only installs
are unaffected. Non-`/web` paths (`/tbox`, groups, focus, restore) apply only to
the toolsets they name — search remains independently togglable, and search's
glyph follows `changed`/`restored` on search's own id.

## Testing

### Test split principle

**Subject under test** determines where a test lives, not _needs a browser_.

- **Portal structural tests** (`pi-lean-portal`): framework internals (router
  dispatch, registry, config loading, snapshot cache, nav-settle, storage state,
  accessibility parsing, url safety, plugin contract validation, browser toggle,
  fetch backend, python adapter). These are mocked unit tests — no real browser
  or MiniWoB content required.
- **Python bridge tests** (`pi-lean-portal/backends/python-base/tests/`): pytest
  tests for the shared `pi_browser_bridge` library (accessibility,
  bot-detection, JSON-RPC transport, chromium-py/firefox-py routing,
  `PlaywrightBridge` stealth-quirk flags, async protocol v2). Unit tests use
  fakes/mocks; the `playwright` import is lazily guarded. Live async-bridge
  cancellation/disconnect tests (`test_live_async_bridge.py`) auto-skip without
  a Chromium binary and run in CI against both the workspace Playwright (1.65.x)
  and a separate 1.64.1 floor environment. Run via `npm run test:py-bridge`;
  wired into the `structural` CI job.
- **MiniWoB behavioral tests** (`bench/miniwob/suites/`): behavioral evaluation
  against real browser engines (MiniWoB tasks, browser interaction pipeline
  verification). These require a live browser and MiniWoB++ content.
- **Host structural tests** (`pi-lean-host/__tests__/`): guide parsing,
  transport, auth, resolve-op, secrets, verify-stamp, scaffold, oauth-mint,
  bootstrap command, status hint, render, host-only boundary — mocked unit
  tests, no live HTTP.
- **Host recipe-validity tests** (`pi-lean-host/api-guides/<domain>/*.test.ts`):
  per-recipe endpoint coverage and helper transform tests co-located with their
  guide. All mocked-transport (no live endpoints — the live tier lives in the
  caritas repo, gated by its `HOST_INTEGRATION=1`). Excluded from the npm
  tarball.
- **Per-backend contract tests** (in `pi-lean-portal`): verify each backend
  (chromium, firefox, chromium-py, firefox-py, etc.) against the `BrowserPlugin`
  interface contract. Require their respective browser engine.

Portal test detail (the split principle is above) lives in
[`packages/pi-lean-portal/AGENTS.md`](packages/pi-lean-portal/AGENTS.md)
("Testing"). Host-owned test detail lives in
[`packages/pi-lean-host/AGENTS.md`](packages/pi-lean-host/AGENTS.md). MiniWoB
suite detail (preflight gate, prerequisites, env overrides, suite files,
coverage ceiling) lives in [`bench/AGENTS.md`](bench/AGENTS.md).

### MiniWoB Integration

Behavioral MiniWoB++ evaluation lives under `bench/` — research tooling, not a
workspace package: excluded from `npm run test:ci`, runs only under
`npm run test:miniwob`. See [`bench/AGENTS.md`](bench/AGENTS.md) for commands,
the preflight gate (don't bypass it), prerequisites, env overrides, suite files
and the coverage ceiling. Decision record:
[`docs/decisions/miniwob-and-host-setup.md`](docs/decisions/miniwob-and-host-setup.md).

## CI Pipeline

`.github/workflows/ci.yml` runs four jobs; the workflow file is the source of
truth for the step lists.

- **`structural`** — every PR/push and manual dispatch. Fast, no browser: md
  lint, oxfmt/oxlint format+lint gates, ruff lint/format gates (Python tooling
  runs via `uv`), `npm run test:ci`, Python bridge tests (Python 3.12 via uv;
  live browser tests auto-skip).
- **`playwright-floor`** — every PR/push and manual dispatch. Provisions a
  separate `playwright==1.64.1` venv outside the workspace lock, installs
  Chromium, and runs the live Python bridge cancellation/quiescence tests for
  the awaited-abort path.
- **`miniwob`** — always on push/PR, opt-in on `workflow_dispatch`. Depends on
  `structural`; installs Chromium + Firefox (Node) and uv-syncs the Python
  bridge environment from the committed `uv.lock`, then runs the remote-attach
  contract suites, the shipped `-py` contract/persistence suites, the live
  Python bridge tests under the workspace Playwright (1.65.x), and
  `npm run test:miniwob` over `bench/miniwob/suites/`. Each suite auto-skips
  without its browser prereqs, which keeps bare CI green without path filtering.
- **`contributed`** — opt-in only, depends on `structural`. Installs the pinned
  Camoufox stack from `packages/pi-lean-portal/contributed/camoufox-py/pin.json`
  and runs its contract + user-backends suites. The pinned stack and its upgrade
  procedure live in `packages/pi-lean-portal/contributed/README.md` ("Pinned CI
  stack").

Both `workflow_dispatch` inputs (**miniwob**, **contributed**) default to off,
so a bare manual run only exercises `structural` and `playwright-floor`. Never
bypass the MiniWoB preflight gate — see [`bench/AGENTS.md`](bench/AGENTS.md).

## Formatting

Tabs everywhere prettier/oxfmt governs (`useTabs: true` covers markdown + JSON
via prettier, and TS/JS via oxfmt). Exception: Python stays 4 spaces (PEP 8 /
ruff-format default).

- **TS/JS** is formatted by **oxfmt** and linted by **oxlint** (both pinned in
  root `package.json`; configs live in `.oxfmtrc.json` / `.oxlintrc.json`). The
  husky pre-commit hook runs lint-staged: `oxfmt` then
  `oxlint --fix --deny-warnings` on staged TS/JS files, prettier and
  markdownlint on staged markdown, prettier on staged JSON, and ruff
  format/check on staged Python files. `npm run fmt` / `npm run fmt:check` /
  `npm run lint` cover the whole tree.
- **markdown, JSON, and YAML** stay on prettier (`.prettierrc.json`, `lint:md`,
  `lint:json` (also covers yml/yaml), lint-staged).
- **Python** is formatted and linted by **ruff** (pinned as a dev dependency in
  the root `pyproject.toml` `[dependency-groups]`, a uv workspace whose lockfile
  lives at the repo root; invoked everywhere via `uv run`; config in `ruff.toml`
  — E712 is ignored under `**/tests/**` where `== True/False` pytest assertions
  are deliberate). Requires `uv` on PATH. The same venv carries ruff and pytest
  so pi-lens finds them in `.venv/bin`.
- **pi-lens auto-format is disabled** (`.pi-lens.json` `format.enabled: false`):
  its formatter detection would pick prettier for `.ts` (prettier's config file
  sorts ahead of oxfmt's in pi-lens selection), fighting oxfmt at the pre-commit
  hook. Formatting authority lives in the hook; pi-lens still dispatches oxlint
  for TS lint diagnostics.

## TypeScript Quirks

- `noEmit: true` — source-only, no build step
- `exactOptionalPropertyTypes: true` — `undefined` in optional params triggers
  type errors; use `Type.Optional()` wrapper from `@earendil-works/pi-ai` for
  tool parameters
- `noUncheckedIndexedAccess: true` — all indexed accesses require null checks
- `module: "nodenext"` — imports need `.js` extensions in source files
- `isolatedModules: true` — each file treated as a separate module; cross-file
  type analysis limited
- `noUncheckedSideEffectImports: true` — side-effect imports must be used or
  suppressed
- `moduleDetection: "force"` — every file is a module (no global augmentations)
