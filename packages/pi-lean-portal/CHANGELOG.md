# Changelog

## [Unreleased]

### New Features

- **Simultaneous sessions across backends** — keep a live browser session on one
  backend while you navigate on another in the same chat. With the profile
  unchanged, the previous session is parked rather than closed, and an aborted
  navigation leaves existing sessions intact. Changing profile still retires the
  conversation's sessions to load the new profile's storage state.

### Breaking Changes

- **Python bridge protocol v2** — Python `-py` backends now require a versioned
  `browser.init` handshake and Python Playwright `>=1.64.1`. Older synchronous
  bridges and user-copied stealth bridges that do not speak protocol v2 are
  rejected with a compatibility error; update copied bridges to subclass the
  current `PlaywrightBridge`.
- **Cancellation wire contract** — `browser.cancel` returns `{cancelled: bool}`
  immediately; the cancelled request's own response carries the outcome and
  liveness (a failed navigation result with `errorKind: "cancelled"`).
  User-copied bridges implementing the old cancel result payload must be
  updated.
- **Python 3.12 minimum** — the Python bridge and stealth backends now require
  Python `>=3.12`; keep any user-managed stealth backend venv on 3.12 or newer.
- **Plugin storage-state export contract** — `BrowserPlugin` adds
  `exportStorageState(contextKey)`; the framework now owns persistence policy,
  navigation checkpoints, and disposal saves. Custom Node plugins must implement
  it.
- **Crash auto-recovery removed** — non-navigate tools no longer re-navigate
  from the last URL after a session crash or restart; call `browser-navigate`
  with a URL to establish a fresh session.

### Added

- **Async Python bridge** — Python parity and stealth backends run Playwright on
  one `asyncio` event loop, with concurrent per-task requests and
  browser-disconnect notifications.
- **Navigation cancellation** — `browser-navigate` can cancel an in-flight
  navigation through `AbortSignal` on all shipped backends; backend-level
  cancellation preserves a pre-existing page/context and closes contexts created
  by the cancelled request.
- **Sticky `auto` backend selection** — `strategy="auto"` keeps the
  conversation's active backend while it is enabled instead of always selecting
  the first configured plugin.
- **Parked backend resume** — switching backends parks the previous same-profile
  session; omitting the URL on `browser-navigate` resumes the active or parked
  page without reloading.

### Changed

- **Session record profiles take precedence over the settings default** —
  profile resolution now follows explicit `profile` > conversation default >
  active/parked record baseline > `browser.defaultProfile`; a record with no
  profile resolves to `none`.
- **Temp file names use context keys** — screenshot and cached snapshot files
  are named with `<contextKey>` instead of `<taskId>`.

## [0.9.0] - 2026-12-24

### New Features

- **Tab completion across `/web`** — typing the command now offers context-aware
  suggestions as you go, instead of requiring the whole invocation from memory.

### Breaking Changes

- **Profile names are stricter** — at most 64 chars containing only letters,
  digits, hyphens, or `_`, starting with a letter, digit, or `_` (no leading
  `-`), and not a `/web` command word (19 reserved words, up from 8). Existing
  profile directories that fail this stay on disk but are unaddressable:
  `clear-all --confirm` skips and reports them, and a matching
  `browser.defaultProfile` warns at load and falls back to `session`. Remove
  such directories manually.

### Added

- **Command completion.** `/web` completes its whole vocabulary — subcommands,
  verbs, flags, and `--help` — plus live named profiles for switching and
  `profile clear|delete`. Cookie payload slots deliberately offer no supplier
  candidates.
- **`--help` at every tier** — outranks payloads, arity, and flags without
  running a handler.

### Changed

- **`/web` now runs on [`pi-input`](https://github.com/coreyryanhanson/pi-input)
  0.1.1**, which owns tokenization, dispatch, completions, and refusal wording.
  Unknown verbs, extra words, missing slots, and unknown flags now refuse with a
  `--help` pointer instead of dumping usage; keywords and flags remain
  case-sensitive.
- **`/web install` uses flags instead of positional engine names** —
  `--chromium` / `--firefox` are combinable; bare `/web install` keeps the
  interactive path.
- **Bare `/web`, `/web cookies`, and `/web profile` now show help instead of
  status/list** — use `/web status` for live state and `list` for inventories.
- **Tokenization follows `pi-input`** — quote paths containing spaces, prefix
  flag-shaped filenames with `./` (e.g. `./--x`), and a quoted empty token stays
  a payload: `export ""` / `import ""` error instead of using the no-argument
  form, and `remove ""` / `forget ""` match nothing.
- **Project `browser.*` settings now merge with the global ones per key** (pi's
  `SettingsManager` deep-merge) instead of replacing the whole `browser`
  section. Settings are read through pi itself; requires pi ≥ 0.46.0.
- **Data paths follow the pi agent dir** (`--agent-dir` / `PI_CODING_AGENT_DIR`
  relocate profiles, sessions and user guides). Data under the default
  `~/.pi/agent/pi-lean-portal/` is not migrated — move the directory to keep it.

### Fixed

- **`/web profile prune` respects `--confirm`** — without it, reports stale
  session profiles without deleting them (previously deleted immediately while
  telling the user to rerun with `--confirm`).
- **`/web profile create --help` no longer creates a `--help` directory** — the
  flag renders help instead.
- **Install guidance for the `-py` backends** — the README and the
  browser-not-installed hints no longer reference the monorepo's `.venv`;
  install Playwright into the backend's interpreter (`python3` by default).

## [0.8.0] - 2026-12-06

### New Features

- **Remote browser backends** — attach to a browser someone else started instead
  of launching one: `chromium-remote` over CDP or `firefox-remote` over
  Playwright's connect protocol, both opt-in via `browser.plugins[]`, with
  `docker/remote-browser/` recipes that run each engine headed under Xvfb +
  x11vnc + noVNC so a human can watch the agent's screen and take over mid-run.
- **Cookie curation** — `/web cookies` gains `import`/`export` (Netscape
  `cookies.txt` round-trip; import is merge-only) and `remove`/`forget` (delete
  by name or by domain bucket, disambiguated in a picker).

### Breaking Changes

- **Plugin interface** — `BrowserPlugin.hasLiveContext(taskId)` is now required:
  the synchronous probe that the cookie commands use to verify a live context
  before acting on a live jar. Custom Node backends (`browser.plugins[]` entries
  pointing at an `index.ts`) must implement it; a plain field read answering
  `false` when no live context exists suffices. Shipped and Python backends
  already implement it.

### Added

- **`/web cookies export [file]`** — the inverse of import: writes the target
  profile's cookies, the live jar when this session runs on it, else the saved
  state, back out as a Netscape `cookies.txt` file in the same format import
  reads, so an export re-imports into the same cookie set (`sameSite` is
  dropped). With no file argument the text renders in a notify block for
  copy-out; with one, the path follows import's rules and an existing file is
  refused. Export only reads; nothing is persisted.
- **`/web cookies import [file]`** — imports a Netscape `cookies.txt` export
  into the selected profile (the conversation default set via
  `/web profile <name>`, else the settings default). Merge-only: collisions are
  keyed by `name+domain+path`, nothing already stored is removed, and
  `httpOnly`/`secure`/`sameSite` are never lowered on a collision. With no file
  argument, a TUI paste dialog accepts the pasted export under the same policy.
  Matching live sessions are synced best-effort: the open page picks up the
  cookies on its next reload/navigate.
- **`/web cookies remove|forget`** — curate the target profile's cookies:
  `remove <name>` deletes every case-sensitive name match, `forget <domain>`
  deletes every domain match (`example.com` and `.example.com` are one bucket;
  subdomains never cascade). Multi-matches disambiguate through a TUI
  multi-select picker; the no-argument forms open it directly. Removals sweep
  matching live sessions best-effort and persist; corrupt saved state is
  reported, never repaired (`clear` repairs).
- **`/web profile delete <name>`** — removes a named profile's directory
  including any saved state. Refuses `_session-*` names (use
  `/web profile prune`), no-ops when the profile doesn't exist, and resets the
  conversation default to `session` when it pointed at the deleted profile. When
  live sessions were swept, the notice warns that their next save recreates the
  directory (localStorage restored, cookies not). `delete` is now a reserved
  profile name.
- **`raw-capture` builtin pattern guide** — guidance for capturing as-received
  HTML (byte-accurate in-page `fetch` with the session's cookies) and saving
  large payloads to disk (download blob, no truncation) from a live session;
  retrieve via `web-guide guide="raw-capture"`.
- **Remote browser backends (`chromium-remote`, `firefox-remote`) plus
  `docker/remote-browser/` container recipes** — attach to a browser someone
  else started instead of launching one: `chromium-remote` over CDP
  (`endpoint: "http://…"`), `firefox-remote` over Playwright's connect protocol
  (`endpoint: "ws://…/firefox"`). The companion container recipe runs each
  engine headed under Xvfb + x11vnc + noVNC so a human can watch the agent's
  screen live and take over the mouse/keyboard mid-run. Both backends are opt-in
  (`browser.plugins[]`), never launch a browser themselves, keep profile
  persistence plugin-owned (`storageState` on host disk; agent contexts never
  touch the container's own profile), and accept a user's own local
  CDP/`launchServer` endpoint as a no-container swap (forgoing isolation and
  noVNC). Firefox-specific: the UA is left honest (no override), the container's
  server launches with `_sharedBrowser: true` so agent windows survive a dropped
  client connection, and `connect()` hard-fails on a Playwright major.minor
  mismatch between plugin and image; keep them in sync. Connects are bounded by
  a 15s deadline, and a failed or timed-out connect surfaces in one
  start-the-container message family.
- **`/web status` recognizes attach-only setups** — an optional `attach` flag on
  `PluginCapabilities` (set by the remote-attach base) lets the `Browsers:` line
  report `remote attach (no local binaries needed)` when every enabled backend
  attaches to an external browser, instead of a false `✗ (run /web install)`;
  mixed setups keep the local detection line.

### Changed

- **`/web cookies list` renders as a sorted table** — one line per cookie (Name,
  Value, Domain, Path, Expires, Flags; column widths fitted per listing) instead
  of the four-line card per cookie, and cookies sort by domain ignoring the
  leading dot, then name, then path (the curation pickers' order) in both the
  live-jar and saved-state views, so the two views of one profile line up for
  comparison. Values truncate at 40 chars and expiry shows the date only; full
  values and epochs live in `/web cookies export`.
- **Destructive profile writes sweep live jars first** —
  `/web profile clear <name>`, `clear-all --confirm`, and `delete <name>` now
  clear the cookie jar of every live session on the profile (other
  conversations' included) before the disk write, so no stale jar's next save
  can revive the cleared state. Swept sessions still hold localStorage, which
  their next save restores (`profile="none"` prevents that). A failed disk write
  is now reported as a failure instead of a success. `prune` is unaffected.
- **`/web profile list` aggregates session profiles** — the auto-generated
  `_session-*` profiles render as one
  `session 📋 (N conversations, <size> total)` line instead of one row per
  conversation; named profiles keep full rows.
- **Browser status bar shows the selected profile** — when browsing is enabled,
  the `browser` slot renders `● <profile> <state>`: `session 📋`, `none 👻`, or
  `<name> 👤`, naming the profile the next navigate or cookie command will
  target. The state component drops its per-profile tag and grouping
  (`/web status` keeps them). Changing the conversation default repaints the bar
  immediately. Display-only.
- **Internal session-profile names no longer leak into output** —
  `_session-<id>` names render as the stable label `session` in
  `browser-navigate`'s `Profile:` line and `/web status`. In `/web status`, the
  `← active` marker now marks every named profile with a running session instead
  of only the first.
- **`/web cookies` targets the selected profile, not the live session** — every
  subcommand resolves the same target a navigate would (conversation default >
  settings default); the running session's profile never overrides it.
  Previously `import` followed the live session's profile and `list`/`clear`
  acted on its jar. `clear --confirm` now replaces the target profile's saved
  cookie set instead of union-merging, sweeping every other active session's
  live jar on the target first so cleared cookies can't be revived. A corrupt
  saved state is overwritten with a valid empty state; `import` still refuses
  over one.
- **`/web cookies list`/`clear` work without a live browser** — when no session
  of this conversation runs on the target profile, both answer from the
  profile's saved state on disk instead of requiring a live session (`list`
  labels it as saved state). Backed by the `hasLiveContext` probe above.
- **Camoufox stack re-pinned (`159.0-beta.43` + playwright `1.64.1`)** —
  `contributed/camoufox-py/pin.json` moves past the playwright 1.65.x drift
  (protocol fields the pinned binary rejects). On the new binary, two
  workarounds are no longer needed and the contributed template stops setting
  them: `_skip_default_viewport` and `_skip_networkidle`.
  `_wrap_mw_eval_in_eval` stays set defensively: a no-op where the binary
  evaluates `mw:` scripts verbatim, and what keeps multi-statement evals working
  on engines with a legacy main-world wrapper. The dropped flags remain in
  `playwright_base.py` as opt-in quirk mechanisms for other stealth backends.
- **`chromium-py` / `firefox-py` are no longer registered by default** — fresh
  installs without a `browser.plugins` array load only `chromium` and `firefox`;
  the Python parity backends were developer tooling (parity references /
  authoring templates) and appeared in every default registration despite most
  users never using them. To use one, name it in `browser.plugins[]` (a supplied
  array replaces the default list wholesale, so re-list `chromium`/`firefox`
  alongside it).
- **`/web` subcommand payloads are now case-preserved** — the dispatcher
  lowercased the entire argument string, so mixed-case file paths and profile
  names never reached their handler (`/web profile Shopping` silently resolved
  to `shopping`). Keywords stay case-insensitive; payload text passes through
  untouched, so `/web profile create FooBar` now creates `FooBar` as a distinct
  exact-name directory (recoverable via `/web profile delete`).
- **Profile switches can no longer cross-contaminate saved cookies** —
  storage-state saves are keyed to the profile that created the browser context
  (passed to the plugin as a navigate option) instead of the live session
  record, and the router retires the old context on a profile switch before
  flipping the session. Previously, `browser-navigate` from profile `"work"` to
  `"shopping"` could write work's cookies into shopping's saved state (and a
  switch to `"none"` dropped the named profile's final cookies entirely).
- **`/web profile none` now beats a named settings default** — the conversation
  default round-trips `"none"` as a value, so an explicit `/web profile none` is
  honored on every navigate in the conversation (including after
  `/reload`/`/resume`) instead of falling through to `browser.defaultProfile`
  until the session restarts.
- **`browser-navigate` refuses nonexistent explicitly-passed named profiles** —
  `profile="<name>"` no longer lazy-creates the directory, so a typo fails with
  an agent-actionable error (existing profile names, the `/web profile create`
  remedy, a labelled `session`/`none` fallback) instead of silently becoming an
  empty profile. Profiles declared in settings (`browser.defaultProfile`) or as
  the conversation default still materialize on first use; an explicit
  `_session-*` name is accepted only when it names the current conversation (and
  still creates lazily).
- **`/web profile clear` keeps the profile directory** — the directory now stays
  behind as the profile's existence marker; remove a profile deliberately with
  `/web profile delete <name>`.
- **Playwright requirement is now `~1.65.1`** — raised from `^1.60.0` so the
  plugin shares a major.minor with the remote-browser image: the
  connect-protocol version gate compares major.minor only (patch drift is
  harmless by protocol) but hard-fails on a mismatch. Upgrading an existing
  checkout requires re-running `/web install` once (browser binaries are
  revision-keyed).

### Removed

- **`pi_browser_bridge.patch_playwright` module removed** — the `coreBundle.js`
  pageError guard it applied at import was needed only by the legacy Camoufox
  binary `135.0.1-beta.24`; with the stack pinned past it, the module is gone
  and the bridge ships no Playwright patches. Copies of the `camoufox-py`
  `bridge.py` template that predate this change import the module at startup and
  will fail with `ImportError`: update to the current template.

### Fixed

- **None-mode `list`/`clear` no longer misreport a failed live call** — when a
  live none-mode jar exists but the call fails on a verified-alive context, the
  command reports the failure (with the recovery remedy) instead of falling
  through to "there is no saved state to list/clear"; verified-dead falls
  through to the refusal.
- **`clearCookies` with an empty-string filter value** — the truthiness spread
  dropped `{ name: "" }` (and likewise for `domain`/`path`), widening a targeted
  removal to every cookie on the context; filter values are now forwarded on
  presence, matching Playwright's exact-match contract, in the Node backends and
  the Python adapter.
- **Click/type works on elements whose accessible name the parsers mis-read** —
  names with JSON escapes (`\"`, `\t`, `\uXXXX`), brackets
  (`Learn more [beta]`), or characters that make Playwright wrap the snapshot
  key in single quotes (`#`, `{}`) were mis-parsed: escapes stayed literal,
  bracketed tails were stripped as props, or quoted keys were dropped; in every
  case the `getByRole` locator missed and the interaction timed out after 5 s.
  Parsers now JSON-decode names, parse in emission order (role, quoted name,
  trailing props), and unwrap single-quoted keys (Node + Python bridge).
- **Node plugins no longer race at startup** — node plugins were imported
  concurrently, and when two configured backends shared a module the later
  import could receive a partially-initialized module record and fail with
  `Class extends value undefined`. Imports are now awaited sequentially; a
  superseded registration run (`/resume`) stops instead of re-registering into
  the cleared registry.
- **Camoufox evals no longer fail after a challenge-page settle** — a challenge
  page can settle-navigate between a snapshot and the next eval, destroying the
  `mw:` context (`Execution context was destroyed`). The one-retry recovery
  previously re-fired instantly on fast navigations and hit the same error; a
  100 ms settle beat after the load-wait now covers the context swap. The retry
  now lives on its own `_retry_context_destroyed` flag, which the template still
  sets.
- **Concurrent first navigates can no longer launch duplicate browsers** — lazy
  browser init is single-flight (the launch is memoised), a launch superseded by
  a cleanup is disposed instead of orphaned (previously an unclosable browser
  process leaked), and a stale `disconnected` event from a previous browser
  can't crash a freshly attached one.
- **Cross-backend profile switches no longer lose the old profile's cookies** —
  when a navigate changes the backend strategy mid-session, the router retires
  the _previous_ plugin's context (captured before the session record is
  flipped) instead of cleaning up on the new plugin, where the call was a no-op:
  that leaked the old backend's tab and silently dropped the old profile's final
  save.
- **`/web profile clear` follows the profile-name policy** — it now refuses
  `_session-*` names (use `/web profile prune`) and notifies on invalid names
  instead of throwing, matching `create`/`delete`/`switch`. `clear-all` never
  touches session profiles.
- **Page → localhost fetches work again on Chromium** — Chrome 138 gates these
  behind a Local Network Access prompt headless can't answer, so they failed
  with a bare `Failed to fetch`. Chromium contexts (`chromium` + `chromium-py`)
  now grant `local-network-access` context-wide; no-op on pre-LNA builds,
  failures logged under `BROWSER_DEBUG`. Trade-off: browsed pages can probe
  unauthenticated localhost/LAN services (reads stay CORS-gated): Firefox
  parity, not a new hole.

## [0.7.2] - 2026-10-07

### Changed

- Raised the `pi-tool-masking` floor from `^2.0.1` to `^2.1.0`. No code changes;
  no behavior change.

## [0.7.1] - 2026-10-06

### Changed

- **`/web` now co-activates search unconditionally** — `/web on` enables
  browsing and search and disables learn mode; `/web learn` enables learn mode
  and search (browsing follows); `/web off` disables browsing and search (learn
  follows). Previously co-activation rode search's mirror of the web
  state-change events, so it only fired when web's own state drifted: `/web on`
  with web already on left a separately-disabled search off, and web's events
  clobbered search selections made by other surfaces (disabling web alone
  un-enabled search, durably across `/reload`; focus release or defaults-restore
  dragged search to web's default instead of its own pin).

  Contract reversal (supersedes the 0.7.0 note): `/web on|learn` now re-enables
  search even if another surface disabled it. Non-`/web` toggle paths
  co-activate nothing, matching boot restore: search ends up off unless
  explicitly selected. Search remains independently toggleable and its glyph
  reflects its own state. Installs without search are unaffected.

## [0.7.0] - 2026-10-05

### Changed

- **`pi-tool-masking` 2.0.1 migration** — migrated to pi-tool-masking 2.0.1's
  intent-delta toggle gate, which replaces the focus-mode pre-check with thrown
  `AllowlistModeError` refusals, rendered as the friendly "Focus mode
  (allowlist) is active" notify. Same-value toggle repeats become silent no-ops
  in the library; the `/web` state cascade and persistence contract are
  otherwise unchanged. At session start each toolset restores to its own
  configured state with no cross-mirroring. **Ships in the same release window
  as `pi-tool-masking` 2.0.1**.

## [0.6.0] - 2026-09-16

### Added

- **`/web install` browser installer** — a user-triggered command that downloads
  the Node-backend browsers through the **bundled** Playwright CLI, so the
  revisions always match the Playwright version the backends actually run (the
  `npx` advice could resolve a different copy and install mismatched revisions).
  Bare `/web install` opens a TUI checklist (missing engines pre-checked,
  downloaded engines listed and toggleable); `/web install chromium|firefox`
  installs directly. Detection is shell-aware: Chromium is verified via its
  `chromium_headless_shell-<rev>` directory and Playwright's
  `INSTALLATION_COMPLETE` marker rather than the full-browser path, so a
  full-chromium-only cache correctly reports "missing". Non-TUI contexts print
  the resolved manual command instead of hanging on a silent download.
  Playwright resolves lazily, so a corrupt install degrades to that manual
  command rather than breaking `/web`.

### Changed

- **Missing-browser hints now point at `/web install`** — the install hints in
  the Chromium and Firefox backends, the `browser-navigate` failure notify, and
  the abstract `installHint` JSDoc now read
  `Browser not installed. Run /web install to install it.` (the `not installed`
  substring is load-bearing: `browser-navigate` gates its notify on it).
  `/web status` gains a `Browsers:` line showing per-engine state with a
  `(run /web install)` hint when something is missing. READMEs shift from
  `npx playwright install` to `/web install` (one cautioned `npx` footnote stays
  for CI/non-TUI setups), and the command tables gain the `install` entry.

### Fixed

- **Request timeouts now bound the response body, not just the headers** — in
  `web-fetch`'s `performFetch`, the abort timer was disarmed as soon as
  `fetch()` resolved, i.e. when response **headers** arrived, so a server that
  sent headers and then stalled the body hung the body read with no deadline,
  far past the advertised `timeout` budget. The timer now stays armed through
  the body read and is cleared in a `finally`; the caller already labels
  body-phase aborts as timeouts, so the fix is the timer coverage alone.

## [0.5.0] - 2026-09-11

### Changed

- **`BrowserPlugin.getStorageState` removed from the plugin interface** — it had
  no production caller: profile persistence routes through the shared
  `persistSessionState()` helper, and the Python adapter talks to the
  `browser.getStorageState` RPC directly. Custom Node backends in
  `user-backends/` should drop the method from their implementation. Nothing
  else changes: cookies keep their own `getCookies`/`addCookies`/`clearCookies`
  methods.
- **Plugin validation hard-requires more operations** — `REQUIRED_OPERATIONS`
  (`core/plugin-registry.ts`) now also rejects a backend missing
  `getElementCache`, `getCookies`, `addCookies`, `clearCookies`, or `cleanupAll`
  at load time. Custom Node backends in `user-backends/` that previously
  registered while missing any of these must implement them.
- **`web-fetch` 4xx failures now suggest `browser-navigate`** — when a plain
  HTTP fetch is rejected with a 4xx status (bot/UA gates, auth walls), the tool
  result appends a tip steering the agent toward `browser-navigate`, which a
  real browser often passes where a bare fetch is refused. 404s are exempt (a
  browser hits the same wall) and 5xx is out of scope (server-side, not a
  fetch-vs-browser gap).
- **Crash events now surface in navigate results** — `DialogEvent` gained a
  `"crash"` type and `handledAs` became optional (absent for non-dialog events).
  The router renders these under a renamed "Page events (dialogs, crashes)"
  footer with a 💥 prefix, so agents learn about page crashes the same way they
  learn about auto-dismissed dialogs.

### Fixed

- **Settings readers honor `PI_CODING_AGENT_DIR`** — the shared
  `settings-reader.ts` hardcoded the global `settings.json` path to
  `~/.pi/agent`, while the package's own dependency (`pi-tool-masking`'s
  `settingsPath()`) honors `PI_CODING_AGENT_DIR`. A user with a relocated agent
  dir got toolset defaults read from the relocated file but `browser` config
  read from the stale `~/.pi/agent/settings.json`: silent misconfig, no warning.
  The reader now resolves `$PI_CODING_AGENT_DIR/settings.json` with the
  `~/.pi/agent` fallback. Data directories (profiles, cookies, sessions) are
  deliberately unchanged.
- **`browser-inspect` `parentRef` chains were never built** — `subtree=` found
  nothing; ancestry now resolves for directly nested interactive elements. Both
  the TypeScript (`core/shared/accessibility-tree.ts`) and Python
  (`pi_browser_bridge/accessibility.py`) ARIA parsers treated the raw
  leading-space count of an `ariaSnapshot()` line as a nesting-level index.
  Playwright emits 2 spaces per level, so in the TypeScript parser
  `parentStack[depth - 1]` read an array hole and `parentRef` was never assigned
  for any nested element (`subtree=` ancestry silently found nothing), while the
  Python parser's append-based stack invented ancestry: siblings claimed each
  other as parents, so `subtree=` returned elements from outside the container.
  Both parsers now normalize depth to the nesting level (spaces ÷ 2), and the
  Python parent stack pads skipped levels (non-interactive containers create
  gaps) with `None`, matching the TS hole-filled array. Re-emitted snapshot
  indentation no longer doubles on nested elements, and sibling elements can no
  longer pass a `parentRef` chain check. Regression tests cover nested, sibling,
  and skip-level hierarchies on both runtimes.
- **`browser` status slot no longer flip-flops between renderers** —
  `updateFooterStatus` (`tools/utils.ts`) and `renderBrowserGlyph`
  (`browser-toggle.ts`) both wrote to the `browser` status slot from the same
  cached flags but emitted different strings (`● idle` vs
  `● PW: example.com [profile]`), so the display depended on which path ran
  last. The session-aware renderer is now the only one: `renderBrowserGlyph` is
  deleted, `syncCachedState` calls `updateFooterStatus` on toolset
  toggle/restore events, and the package docs' status-bar section reflects the
  session-aware format.
- **Snapshot shutdown no longer deletes other sessions' temp files** —
  `removeAllSnapshotFiles()` performed a recursive delete of the shared temp dir
  (`/tmp/pi-lean-portal`), which also contained other running sessions' fetch
  spill files and screenshots, so one conversation's shutdown could break
  another's in-flight reads. It now removes only the snapshot files it tracks.
  Tracked-file cleanup (hash prefix, per-task tracking, best-effort removal) is
  consolidated into a shared `core/shared/temp-files.ts` used by both the
  snapshot cache and the fetch backend; stale orphan files from crashed sessions
  now live until normal `/tmp` cleanup instead of being swept at shutdown.
- **`browser-inspect` schema no longer promises unsupported `ref` + `text=true`
  subtree scoping** — the `ref` description claimed that combining it with
  `text=true` scopes the DOM walker to that element's subtree, but `text=true`
  always extracts the whole page (`params.ref` is only consumed on the
  element-query path). The description is corrected; scoping remains a possible
  future feature.
- **`/web profile` restore now picks the newest choice, not the oldest** —
  `restoreProfile()` in `browser-toggle.ts` returned on the **first**
  `portal-conversation-state` entry found in the session branch, but
  `getBranch()` walks chronologically root→leaf, so after switching profiles
  mid-conversation (e.g. `/web profile work` → `/web profile shopping`), a
  `/reload`, `/resume`, or branch switch via `/tree` silently restored the
  **first** profile chosen in the session instead of the most recent one. The
  loop now keeps walking and the last valid entry wins, matching pi's own
  session-persistence convention (last-writer-wins) and fixing restore on both
  `session_start` and `session_tree`.

## [0.4.0] - 2026-08-02

### Changed

- **Settings-based toolset defaults now read by `pi-tool-masking`** — the
  `toolsetDefaults` block in `settings.json`
  (`toolset-state:pi-lean-dimension.web`, `.web-learn`, `.search`) is now read
  by the `pi-tool-masking` library at restore time, between the chat-branch tier
  and the toolset's packaged default. The legacy `browserToggle.defaultEnabled`
  key is **removed**: users who pinned it should add the matching
  `toolsetDefaults` entry (the 0.3.3 migration warning prepared this). The focus
  guards now use the typed `allowlist` resolution mode instead of string casts.
  `pi-tool-masking` bumped to `^1.2.0`.

## [0.3.3] - 2026-08-01

### Added

- **Migration warning for `browserToggle.defaultEnabled`** — a `session_start`
  warning fires when the legacy `browserToggle.defaultEnabled` key is present in
  `settings.json`. Settings-based toolset defaults are being offloaded to the
  `pi-tool-masking` library, which reads a new `toolsetDefaults` block keyed by
  persist key (`toolset-state:pi-lean-dimension.web`, `.web-learn`, `.search`).
  The legacy key is still honored for backward compat until the offload lands;
  the warning shows the new shape so users can migrate before the legacy read is
  removed. Once the `toolset-state:pi-lean-dimension.web` entry is present in
  `toolsetDefaults`, the warning is suppressed even if the legacy key is still
  on disk: the migration target exists, so the nudge is redundant. The README
  now marks `browserToggle.defaultEnabled` as deprecated at each reference and
  shows the forward-compatible `toolsetDefaults` shape.

### Fixed

- **Focus-mode guard** — `/web` actuating subcommands (`on`/`off`/`learn`) and
  the search co-activation mirror now refuse to modify toolset state while an
  allowlist focus is active, alongside the existing inclusion guard. Prevents a
  focus-resume bug where a consumer mirror wrote a focus-indistinguishable
  `{enabled}` entry on resume, corrupting the persisted branch across sessions.
  Bumped the `pi-tool-masking` dependency range to `^1.1.0`.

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

- **Renamed toolset IDs to a namespaced scheme** — the toolset identifiers are
  now `pi-lean-dimension.web` (was `portal.web`) and
  `pi-lean-dimension.web-learn` (was `portal.learn`), with `toolset-state:`
  persist keys following suit. The old names were generic enough to risk
  colliding with third-party plugin toolsets; the package-name prefix reserves
  the namespace and keeps co-activation wiring unambiguous. Existing persisted
  toggle state under the old keys is not migrated: a session branched before the
  rename re-resolves to defaults.

## [0.3.0] - 2026-07-26

### Breaking Changes

- **Python bridge API** — the abstract `BrowserBridge` class in
  `pi_browser_bridge/bridge.py` has been folded into its only subclass
  `PlaywrightBridge` in `playwright_base.py`. `bridge.py` is deleted and the
  module no longer exports `BrowserBridge`. User-installed stealth backends that
  subclassed `BrowserBridge` must now subclass `PlaywrightBridge` instead: the
  Camoufox template was already on `PlaywrightBridge`, so shipped examples are
  unaffected.
- **Toggle state persistence** — the `/web` toggle's persisted branch state
  moved from a single `web-toggle-state` entry (shape
  `{ browserToolsEnabled, learnToolsEnabled, defaultProfile }`) to three
  separate keys: `toolset-state:portal.web` (`{ enabled }`),
  `toolset-state:portal.learn` (`{ enabled }`), and `portal-conversation-state`
  (`{ defaultProfile }`). In-flight sessions that stored the legacy
  `web-toggle-state` shape are not found by the new restore logic: on upgrade to
  0.3.0 the toggle resets to defaults and any conversation-scoped profile
  override is lost. No migration is performed; the schema break is intentional,
  part of moving the low-level masking logic into the shared `pi-tool-masking`
  package.

### Added

- **Documented user-guide override of builtins** — a same-named `.md` in
  `~/.pi/agent/pi-lean-portal/web-guides/` (e.g. `bot-detection.md`) shadows the
  builtin guide entirely: whole-guide replacement, not field merge. The README
  and docs now spell out the override semantics, the `trigger.signal`
  requirement to keep a pattern guide firing after override, and that site
  guides and pattern guides live in disjoint namespaces (a site guide for
  `www.botdetection.com` does not collide with the `bot-detection` pattern).
- **Pinned Camoufox CI stack via `pin.json` sidecar** —
  `contributed/camoufox-py/pin.json` is the single source of truth for the
  `cloverlabs-camoufox` package (`==0.6.0`) and fetched binary
  (`official/152.0.4-beta.28`). The Camoufox bridge runs an advisory
  `_check_pinned_version()` at launch that warns to stderr on package or binary
  drift but never raises; user-facing install instructions stay unpinned so
  local users track latest.

### Changed

- **Removed the URL guard** — `core/shared/url-safety.ts` is deleted;
  `browser-navigate` and `web-fetch` no longer reject localhost, private-IP,
  non-http(s) schemes, or secret-bearing URLs. The guard was an SSRF-style
  boundary that doesn't fit a coding agent with filesystem `bash`/`read`/`write`
  already in scope: it patched one hole in a sieve. The malformed-URL
  `new URL()` parse at both call sites stays (input validation, not a guard), so
  `webFetch({ url: "not a url" })` still returns
  `{ success: false, error: "Invalid URL" }`.
- **Guide footer names the `web-guide` invocation** — `formatGuideFooter` now
  appends `(web-guide guide="<name>")` to each listed guide so the agent can
  call `web-guide` with the exact guide key instead of guessing from the short
  name.
- **Camoufox scroll quirk reversed for the current binary** —
  `_scroll_via_wheel` now defaults to `False` (eval-based `window.scrollBy`). On
  `152.0.4-beta.27+` the patched Juggler no-ops `page.mouse.wheel` (the `wheel`
  listener never fires), while the eval-write path that silently no-op'd on the
  legacy `135.0.1-beta.24` binary now works. The Camoufox template drops its
  `True` override; the base default is unchanged for shipped
  `chromium-py`/`firefox-py` (both already `False`).
- **Dropped the lazy guide-content cache** — `getGuideContent()` now always
  reads user guides from disk (cheap, and removes a stale-cache footgun where a
  freshly `web-learn`ed guide wouldn't appear until invalidation).
  `invalidateGuideContent()` is removed; `web-learn` no longer calls it.

### Fixed

- **Status-bar glyph now syncs after `/tree` navigation** — the `browser`
  status-bar slot was stale after navigating the conversation tree: the toggle's
  `session_tree` handler restored the toggle state and active-tool set from the
  branch, but nothing repainted the glyph, so the display could show `● idle`
  while the browser tools were actually disabled (or vice versa).
  `updateFooterStatus` now also runs on `session_tree`, mirroring the existing
  `session_start` repaint.
- **`_wait_for_navigation_settle` hardened against late-arriving navigations** —
  the blind 400ms sleep in the no-navigation branch is replaced with a 50ms
  polling loop, so a `setTimeout`-delayed redirect that fires late under CI load
  is still captured instead of racing past the settle window. The method became
  an instance method reading two new opt-in class attrs: `_settle_budget_ms`
  (default `400`) and `_url_stability_settle` (default `False`), both unchanged
  for shipped `chromium-py`/`firefox-py`. Camoufox overrides to `2000`/`True`:
  its patched Juggler fires `framenavigated` and updates `page.url` with higher
  latency than a standard Playwright browser, so it waits for the URL to hold
  stable for 150ms (or the wider budget) before declaring no-nav. Fixes the
  `clicks a link with delayed navigation` flake and the four downstream
  cookie-persistence failures.

## [0.2.4] - 2026-07-20

### Fixed

- **`/web off` no longer re-enables other extensions' disabled tools** —
  `applyBrowserState(false)` rebuilt the active set from `pi.getAllTools()`
  (every registered tool) and filtered out only the portal tools, silently
  re-activating any tool a peer extension or toggle had removed from the active
  set. The bug was latent as long as this extension was the only thing disabling
  tools; any co-installed extension managing its own tool visibility would have
  its state clobbered by a subsequent `/web off`. The disable path now subtracts
  from `pi.getActiveTools()` (the currently active set), matching the existing
  `applyLearnState` pattern, so peer toggles compose correctly. The symmetric
  enable path was already safe.

## [0.2.3] - 2026-07-15

### Fixed

- **`web-fetch` handles parallel calls without clobbering temp files** —
  `trackFetchFile` no longer eagerly deletes prior spill files for the same
  taskId on each new spill. Parallel fetches (e.g. two large pages fetched with
  the same default taskId) now both keep their temp files, fixing a data-loss
  bug where the agent would read a returned `filePath` only to find it already
  deleted.

## [0.2.2] - 2026-07-15

### Fixed

- **Agent-facing strings corrected** — fixed inaccurate wording in runtime
  messages the agent sees while interacting with the browser.
- **`browser.maxStorageStateSize` is now wired** — the setting was documented
  and referenced in a runtime warning but never read; it's now parsed in
  `plugin-config.ts` and threaded through both `_persistState` paths.

## [0.2.1] - 2026-07-14

### Fixed

- **Camoufox link** — corrected the upstream Camoufox URL in the package README
  and the contributed docs.

## [0.2.0] - 2026-07-14

### Added

- **User-installed stealth backends** — patched/fingerprint-managed browser
  binaries (e.g. Camoufox) can now be registered as plugins. They live under
  `~/.pi/agent/pi-lean-portal/user-backends/<name>-py/`, are never shipped in
  the npm tarball, and are never auto-downloaded: you write/audit the bridge,
  create the venv, fetch the binary, and register it in `settings.json`.
- **Camoufox reference template** — a tested `bridge.py` under
  `contributed/camoufox-py/`, plus `contributed/README.md` (install flow) and
  `contributed/CHOOSING.md` (when to reach for a stealth backend at all).
- **Quirks schema** — `PlaywrightBridge` subclasses declare engine quirks
  (`_fingerprint_managed_context`, `_skip_default_viewport`,
  `_scroll_via_wheel`, `_eval_prefix`) that the router and tools respect.
- **`probeUserBackend` helper** — discovers and validates user-managed Python
  backends for contract and parity testing.
- Multi-root plugin discovery, `browser.init` RPC, and `PYTHONPATH` injection
  for user backends (see the package docs).

### Changed

- **Strategy visibility** — `browser-navigate`'s `strategy` parameter
  description is patched at registration with the actually configured plugin
  names (and any disabled ones), so the agent doesn't second-guess which
  strategies exist.

## [0.1.0] - 2026-06-22

### Added

- **First public release** — the interactive web browsing package.
- **Browser tools** — `browser-navigate`, `browser-snapshot`, `browser-click`,
  `browser-type`, `browser-scroll`, `browser-back`, `browser-press`,
  `browser-console`, `browser-inspect`, plus `web-fetch`, `web-guide`, and
  `web-learn`.
- **`/web` command** — `on|off|learn|cookies|profile|status` toggle with a
  status-bar glyph.
- **Playwright install UX** — `.npmrc` suppresses browser downloads during
  `npm install`. On first `browser-navigate` with no browsers installed, a clear
  notification prints `npx playwright install chromium firefox`.
- **Persistent profiles** — session and named profiles for cookies/localStorage
  across conversations and subagents.
- **Navigation guides** — four built-in pattern guides (bot-detection,
  cookie-consent, pagination, search) plus user-authored site guides via
  `web-learn`.
