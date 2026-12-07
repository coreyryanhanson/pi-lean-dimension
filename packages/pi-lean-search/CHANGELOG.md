# Changelog

## [Unreleased]

### Changed

- The `searxng.url` settings path follows pi's agent dir.
- Settings are now read through pi's `SettingsManager`; requires pi ≥ 0.46.0.

## [0.8.1] - 2026-12-06

### Changed

- The server-reachability probe now hits `/healthz` instead of the root HTML
  page.

## [0.8.0] - 2026-12-06

### Added

- **`web-search` explains empty results** — when a search returns no results,
  the tool now appends SearXNG's `unresponsive_engines` (failed engines and why)
  and first `corrections` entry ("Did you mean: …") to its output, so a sick
  instance is diagnosable instead of looking like a barren query.

## [0.7.2] - 2026-10-07

### Changed

- Raised the `pi-tool-masking` floor from `^2.0.1` to `^2.1.0`. No code changes;
  no behavior change.

## [0.7.1] - 2026-10-06

### Changed

- **`/web` now co-activates the toolset unconditionally** — portal's
  `/web on|off|learn` handlers issue one toggle batch naming the toolsets that
  subcommand needs, so `/web on` re-enables the toolset even when another
  surface disabled it, and web's events no longer clobber toolset selections
  made by other surfaces. Previously co-activation rode the mirror of web's
  state-change events, so it fired only when web's own state drifted; disabling
  web alone un-enabled the toolset, durably across `/reload`. Non-`/web` toggle
  paths co-activate nothing, matching boot restore. Contract reversal: this
  supersedes the 0.7.0 note.

## [0.7.0] - 2026-10-05

### Changed

- **`pi-tool-masking` 2.0.1 migration** — migrated to pi-tool-masking 2.0.1's
  intent-delta toggle gate; same-value toggle repeats become silent no-ops in
  the library. The co-activation contract as shipped here is superseded by
  0.7.1. **Ships in the same release window as `pi-tool-masking` 2.0.1**.

## [0.6.0] - 2026-09-16

### Fixed

- **Request timeouts now bound the response body, not just the headers** — in
  `web-search`, the abort timer was disarmed as soon as `fetch()` resolved, i.e.
  when response **headers** arrived, so a server that sent headers and then
  stalled the body hung the body read with no deadline, far past the advertised
  `timeout` budget. The timer now stays armed through the body read and is
  cleared in a `finally`; an abort raised during the body read is routed through
  one shared handler that reports the timeout/cancel correctly instead of being
  mislabeled `parseError: "SearXNG may be misconfigured"`.

## [0.5.0] - 2026-09-11

### Added

- **Unconfigured-SearXNG startup notice** — when `searxng.url` is unset, the
  status bar slot stays hidden (existing behavior) but a one-time warning notify
  now fires on Pi process boot pointing at the `searxng.url` setting and
  `/searxng-status`. Skipped on `/new`, `/resume`, and `/fork` so it never
  repeats mid-session; users who deliberately don't run SearXNG see one
  boot-time message instead of a hidden slot with no explanation.

### Changed

- **`pi-tool-masking` bumped to `^1.3.0`** — spawned `pi` children no longer
  enforce `toolsetDefaults` pins, including the
  `toolset-state:pi-lean-dimension.search` key, since a spawner that explicitly
  configures a child's tools shouldn't be overridden by global settings pins.
  Set `"piToolMasking": { "childPolicy": "settings" }` to restore enforcement in
  children (see the pi-tool-masking 1.3.0 changelog for full semantics).

### Fixed

- **Settings readers honor `PI_CODING_AGENT_DIR`** — the global `settings.json`
  path in `search-config.ts` was hardcoded to `~/.pi/agent`, while the package's
  own dependency (`pi-tool-masking`'s `settingsPath()`) honors
  `PI_CODING_AGENT_DIR`. A user with a relocated agent dir got toolset defaults
  read from the relocated file but `searxng.url` read from the stale
  `~/.pi/agent/settings.json`: silent misconfig, no warning. The reader now
  resolves `$PI_CODING_AGENT_DIR/settings.json` with the `~/.pi/agent` fallback.

## [0.4.0] - 2026-08-02

### Changed

- **Settings-based toolset defaults now read by `pi-tool-masking`** — the
  `toolsetDefaults` block in `settings.json`
  (`toolset-state:pi-lean-dimension.search` among them) is now read by the
  `pi-tool-masking` library at restore time, between the chat-branch tier and
  the toolset's packaged default. The legacy `browserToggle.defaultEnabled` key
  is **removed**. The focus guard now uses the typed `allowlist` resolution mode
  instead of a string cast. `pi-tool-masking` bumped to `^1.2.0`.

## [0.3.3] - 2026-08-01

### Fixed

- **Focus-mode guard** — the co-activation mirror now refuses to modify toolset
  state while an allowlist focus is active, alongside the existing inclusion
  guard. Prevents a focus-resume bug where the mirror wrote a
  focus-indistinguishable `{enabled}` entry on resume, corrupting the persisted
  branch across sessions. Bumped the `pi-tool-masking` dependency range to
  `^1.1.0`.

## [0.3.2] - 2026-07-26

### Fixed

- **`pi-tool-masking` now ships as a regular dependency** — it was incorrectly
  declared as a `peerDependency`, but unlike the `@earendil-works/*` and
  `typebox` peers it is a standalone package the pi runtime does not provide.
  npm does not auto-install peers on global/transitive installs, so a clean `pi`
  install failed to load the extension with
  `Cannot find module 'pi-tool-masking'`. Reclassifying it as a `dependency`
  lets npm hoist it to a single deduped instance (preserving the singleton
  `TOOLSET_EVENTS` contract) on every install path.

## [0.3.1] - 2026-07-26

### Changed

- **Renamed toolset ID to a namespaced scheme** — the toolset identifier is now
  `pi-lean-dimension.search` (was `search.web`), with the `toolset-state:`
  persist key following suit. The old name was generic enough to risk colliding
  with third-party plugin toolsets; the package-name prefix reserves the
  namespace. Existing persisted toggle state under the old key is not migrated:
  a session branched before the rename re-resolves to defaults.

## [0.3.0] - 2026-07-26

### Changed

- **Self-managed toolset via `pi-tool-masking`** — migrated from portal's old
  `setSearchSlot` callback to a self-managed `search.web` toolset that mirrors
  `portal.web` via `TOOLSET_EVENTS`. `pi-tool-masking` is declared as a
  peerDependency; toolset state, peer composition, and branch restore now live
  in the library.

## [0.2.3] - 2026-07-15

### Added

- **`web-search` guidelines document bang syntax, engine restriction, and site
  operators** — `promptGuidelines` now advertises SearXNG bangs (`!wp`,
  `!images`, `!map`, `:<lang>`), the `engines` param for upstream restriction,
  and `site:`/`inurl:`/`intitle:`/`filetype:` operators (engine-dependent). All
  three features already worked; only visibility was missing.

## [0.2.2] - 2026-07-15

### Added

- **`web-search` surfaces SearXNG instant answers** — calculator, unit convert,
  `random uuid`, hashes, DuckDuckGo definitions, translations, and weather
  answers now render above the result list (in boxed blocks) instead of being
  silently dropped. Answers show even when there are zero web results, so an
  answerer-driven query like `avg 1 2 3` returns the answer rather than "No
  results found". The TUI status line gains a `💡 N answer(s)` badge, `details`
  carries `answers`/`answerCount`, and `promptGuidelines` notes
  answerer-friendly query forms.

## [0.2.0] - 2026-07-14

### Added

- **Pagination** — `web-search` now paginates results.

## [0.1.0] - 2026-06-22

### Added

- **First public release** — the SearXNG search package.
- **`web-search` tool** — SearXNG-backed web search; self-hosted or public
  instance, no API keys or quotas. Registers even without SearXNG configured; on
  the first unconfigured call it returns a setup message instead of failing
  silently or throwing.
- **`/searxng-status` command** — tests the full SearXNG search pipeline and
  updates the status bar glyph.
- **Status bar** — a dedicated glyph shows toggle state and SearXNG health.
- **Co-activation** — wires into portal's `/web` toggle.
