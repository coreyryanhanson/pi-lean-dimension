# Changelog

## [Unreleased]

### Added

- **`pi-lean-portal` — `/web cookies export [file]`** — the inverse of
  import: writes the target profile's cookies — the live jar when this
  session runs on it, else the saved state — back out as a Netscape
  `cookies.txt` file in the same format import reads, so an export
  re-imports into the same cookie set (`sameSite` is dropped). With no
  file argument the text renders in a notify block for copy-out; with
  one, the path follows import's rules and an existing file is refused.
  Export only reads; nothing is persisted.

- **`pi-lean-host` — first-class byte downloads (`download: true` +
  `saveTo`)** — a guide flags a `restGet` op `download: true` (exclusive
  with the JSON-shaped surfaces), the caller passes `saveTo` (honored on
  any op — caller intent wins), and the body streams straight to disk,
  bounded by free disk space rather than RAM. Auth resolves through the
  normal machinery — secrets never enter agent context; a failed or
  cancelled transfer never touches a pre-existing destination, only 2xx
  bodies are written, and oversized compressed error bodies render their
  reason. Results are metadata only (`file: {path, bytes, contentType}`);
  `/api verify` proves download ops with a bounded byte-budget probe.

- **`pi-lean-host` — OAuth2 `authorizeParams`** — new optional
  `OAuth2Auth.authorizeParams` map (authorization_code-only) spread into the
  authorize URL after the built-ins, for providers that gate refresh tokens
  behind consent flags (Google's `access_type=offline` + `prompt=consent`);
  without it such slots mint but never refresh. Supplied on the guide or at
  mint time (`oauth-mint` param, `/api oauth init --authorize-params` flag
  + wizard prompt).

- **`pi-lean-portal` — `/web cookies import [file]`** — imports a Netscape
  `cookies.txt` export into the selected profile (the conversation
  default set via `/web profile <name>`, else the settings default).
  Merge-only: collisions are keyed by `name+domain+path`,
  nothing already stored is removed, and `httpOnly`/`secure`/`sameSite`
  are never lowered on a collision. With no file argument, a TUI paste
  dialog accepts the pasted export under the same policy. Matching live
  sessions are synced best-effort — the open page picks up the cookies on
  its next reload/navigate.
- **`pi-lean-portal` — `/web cookies remove|forget`** — curate the target
  profile's cookies: `remove <name>` deletes every case-sensitive name
  match, `forget <domain>` deletes every domain match (`example.com` and
  `.example.com` are one bucket; subdomains never cascade). Multi-matches
  disambiguate through a TUI multi-select picker; the no-argument forms
  open it directly. Removals sweep matching live sessions best-effort
  and persist; corrupt saved state is reported, never repaired
  (`clear` repairs).
- **`pi-lean-portal` — `/web profile delete <name>`** — removes a named profile's
  directory including any saved state. Refuses `_session-*` names (use
  `/web profile prune`), no-ops when the profile doesn't exist, and resets the
  conversation default to `session` when it pointed at the deleted profile.
  When live sessions were swept, the notice warns that their next save
  recreates the directory (localStorage restored, cookies not).
  `delete` is now a reserved profile name.

- **`pi-lean-portal` — `raw-capture` builtin pattern guide** — guidance for capturing
  as-received HTML (byte-accurate in-page `fetch` with the session's cookies) and saving
  large payloads to disk (download blob, no truncation) from a live session; retrieve
  via `web-guide guide="raw-capture"`.

- **`pi-lean-portal` — remote browser backends (`chromium-remote`, `firefox-remote`)
  plus `docker/remote-browser/` container recipes** — attach to a browser someone
  else started instead of launching one: `chromium-remote` over CDP
  (`endpoint: "http://…"`), `firefox-remote` over Playwright's connect protocol
  (`endpoint: "ws://…/firefox"`). The companion container recipe runs each engine
  headed under Xvfb + x11vnc + noVNC so a human can watch the agent's screen
  live and take over the mouse/keyboard mid-run. Both backends are opt-in
  (`browser.plugins[]`), never launch a browser themselves, keep profile
  persistence plugin-owned (`storageState` on host disk; agent contexts never
  touch the container's own profile), and accept a user's own local CDP/`launchServer` endpoint as a
  no-container swap (forgoing isolation and noVNC). Firefox-specific: the UA is
  left honest (no override), the container's server launches with
  `_sharedBrowser: true` so agent windows survive a dropped client connection,
  and `connect()` hard-fails on a Playwright major.minor mismatch between plugin
  and image — keep them in sync. Connects are bounded by a 15s deadline, and a
  failed or timed-out connect surfaces in one start-the-container message family.
- **`pi-lean-portal` — `/web status` recognizes attach-only setups** — an
  optional `attach` flag on `PluginCapabilities` (set by the remote-attach
  base) lets the `Browsers:` line report `remote attach (no local binaries
  needed)` when every enabled backend attaches to an external browser,
  instead of a false `✗ (run /web install)`; mixed setups keep the local
  detection line.

### Changed

- **`pi-lean-portal` — `/web cookies list` renders as a sorted table** —
  one line per cookie (Name / Value / Domain / Path / Expires / Flags,
  column widths fitted per listing) instead of the four-line card per
  cookie, and cookies sort by domain ignoring the leading dot, then
  name, then path (the curation pickers' order) in both the live-jar
  and saved-state views, so the two views of one profile line up for
  comparison. Values truncate at 40 chars and expiry shows the date
  only — full values and epochs live in `/web cookies export`.

- **Breaking (plugin interface):** `BrowserPlugin.hasLiveContext(taskId)`
  is now required — the synchronous probe cookie commands use to verify a
  live context before acting on a live jar. Custom Node backends
  (`browser.plugins[]` entries pointing at an `index.ts`) must implement
  it; a plain field read answering `false` when no live context exists
  suffices. Shipped and Python backends already implement it.

- **`pi-lean-portal` — destructive profile writes sweep live jars first** —
  `/web profile clear <name>`, `clear-all --confirm`, and `delete <name>`
  now clear the cookie jar of every live session on the profile (other
  conversations' included) before the disk write, so no stale jar's next
  save can revive the cleared state. Swept sessions still hold
  localStorage, which their next save restores (`profile="none"`
  prevents that). A failed disk write is now reported as a failure
  instead of a success. `prune` is unaffected.

- **`pi-lean-portal` — `/web profile list` aggregates session profiles** —
  the auto-generated `_session-*` profiles render as one
  `session 📋 (N conversations, <size> total)` line instead of one row
  per conversation; named profiles keep full rows.

- **`pi-lean-portal` — browser status bar shows the selected profile** —
  when browsing is enabled, the `browser` slot renders
  `● <profile> <state>` — `session 📋`, `none 👻`, or `<name> 👤` —
  naming the profile the next navigate or cookie command will target.
  The state component drops its per-profile tag and grouping (`/web
  status` keeps them). Changing the conversation default repaints the
  bar immediately. Display-only.

- **`pi-lean-portal` — internal session-profile names no longer leak into
  output** — `_session-<id>` names render as the stable label `session`
  in `browser-navigate`'s `Profile:` line and `/web status`. In `/web
  status`, the `← active` marker now marks every named profile with a
  running session instead of only the first.

- **`pi-lean-portal` — `/web cookies` targets the selected profile, not the
  live session** — every subcommand resolves the same target a navigate
  would (conversation default > settings default); the running session's
  profile never overrides it. Previously `import` followed the live
  session's profile and `list`/`clear` acted on its jar. `clear --confirm`
  now replaces the target profile's saved cookie set instead of
  union-merging, sweeping every other active session's live jar on the
  target first so cleared cookies can't be revived. A corrupt saved
  state is overwritten with a valid empty state; `import` still refuses
  over one.

- **`pi-lean-portal` — `/web cookies list`/`clear` work without a live
  browser** — when no session of this conversation runs on the target
  profile, both answer from the profile's saved state on disk instead of
  requiring a live session (`list` labels it as saved state). Backed by
  the `hasLiveContext` probe above.

- **`pi-lean-portal` — Camoufox stack re-pinned (`159.0-beta.43` + playwright `1.64.1`)** —
  `contributed/camoufox-py/pin.json` moves past the playwright 1.65.x
  drift (protocol fields the pinned binary rejects). On the new binary,
  two workarounds are no longer needed and the contributed template
  stops setting them: `_skip_default_viewport` and `_skip_networkidle`.
  `_wrap_mw_eval_in_eval` stays set defensively — a no-op where the
  binary evaluates `mw:` scripts verbatim, and what keeps
  multi-statement evals working on engines with a legacy main-world
  wrapper. The dropped flags remain in `playwright_base.py` as opt-in
  quirk mechanisms for other stealth backends.
- **`pi-lean-portal` — `chromium-py` / `firefox-py` are no longer registered by default** —
  fresh installs without a `browser.plugins` array load only `chromium` and
  `firefox`; the Python parity backends were developer tooling (parity
  references / authoring templates) and appeared in every default registration
  despite most users never using them. To use one, name it in
  `browser.plugins[]` (a supplied array replaces the default list wholesale,
  so re-list `chromium`/`firefox` alongside it).
- **`pi-lean-portal` — `/web` subcommand payloads are now case-preserved** —
  the dispatcher lowercased the entire argument string, so mixed-case file
  paths and profile names never reached their handler (`/web profile
  Shopping` silently resolved to `shopping`). Keywords stay
  case-insensitive; payload text passes through untouched, so
  `/web profile create FooBar` now creates `FooBar` as a distinct
  exact-name directory (recoverable via `/web profile delete`).
- **`pi-lean-portal` — profile switches can no longer cross-contaminate saved cookies** —
  storage-state saves are keyed to the profile that created the browser context
  (passed to the plugin as a navigate option) instead of the live session record,
  and the router retires the old context on a profile switch before flipping the
  session. Previously, `browser-navigate` from profile `"work"` to `"shopping"`
  could write work's cookies into shopping's saved state (and a switch to
  `"none"` dropped the named profile's final cookies entirely).
- **`pi-lean-portal` — `/web profile none` now beats a named settings default** —
  the conversation default round-trips `"none"` as a value, so an explicit
  `/web profile none` is honored on every navigate in the conversation
  (including after `/reload`/`/resume`) instead of falling through to
  `browser.defaultProfile` until the session restarts.
- **`pi-lean-portal` — `browser-navigate` refuses nonexistent explicitly-passed named
  profiles** — `profile="<name>"` no longer lazy-creates the directory, so a typo
  fails with an agent-actionable error (existing profile names, the
  `/web profile create` remedy, a labelled `session`/`none` fallback) instead of
  silently becoming an empty profile. Profiles declared in settings
  (`browser.defaultProfile`) or as the conversation default still materialize on
  first use; an explicit `_session-*` name is accepted only when it names the
  current conversation (and still creates lazily).
- **`pi-lean-portal` — `/web profile clear` keeps the profile directory** — the
  directory now stays behind as the profile's existence marker; remove a profile
  deliberately with `/web profile delete <name>`.

- **`pi-lean-host` — the OAuth authorize URL is now printed in full** — the
  paste prompt previously showed only `origin + path` with the full URL in
  the OSC 8 hyperlink target, which terminals like kitty (ctrl-click opens
  the target) can't surface. Both the notify banner and paste-dialog title
  now show the complete URL as text; the OSC 8 hyperlink remains as a
  self-targeting bonus, and the wrap warning now applies everywhere.
- **`pi-lean-portal` — playwright requirement is now `~1.65.1`** — raised from
  `^1.60.0` so the plugin shares a major.minor with the remote-browser image:
  the connect-protocol version gate compares major.minor only (patch drift is
  harmless by protocol) but hard-fails on a mismatch. Upgrading an existing
  checkout requires re-running `/web install` once (browser binaries are
  revision-keyed).

### Removed

- **`pi-lean-portal` — `pi_browser_bridge.patch_playwright` module removed** —
  the `coreBundle.js` pageError guard it applied at import was needed
  only by the legacy Camoufox binary `135.0.1-beta.24`; with the stack
  pinned past it, the module is gone and the bridge ships no Playwright
  patches. Copies of the `camoufox-py` `bridge.py` template that predate
  this change import the module at startup and will fail with
  `ImportError` — update to the current template.

### Fixed

- **`pi-lean-portal` — none-mode `list`/`clear` no longer misreport a failed
  live call** — when a live none-mode jar exists but the call fails on a
  verified-alive context, the command reports the failure (with the recovery
  remedy) instead of falling through to "there is no saved state to
  list/clear"; verified-dead falls through to the refusal.

- **`pi-lean-portal` — `clearCookies` with an empty-string filter value** —
  the truthiness spread dropped `{ name: "" }` (and likewise for
  `domain`/`path`), widening a targeted removal to every cookie on the
  context; filter values are now forwarded on presence, matching
  Playwright's exact-match contract, in the Node backends and the Python
  adapter.

- **`pi-lean-host` — 429 backoff honors the call's timeout contract** — a
  server-supplied `Retry-After` is now clamped at 60s (previously a broken
  or hostile server could demand an hours-long wait that silently blew the
  call's own timeout), and tool-call cancellation preempts the backoff sleep
  instead of waiting it out.

- **`pi-lean-portal` — click/type works on elements whose accessible name
  the parsers mis-read** — names with JSON escapes (`\"`, `\t`, `\uXXXX`),
  brackets (`Learn more [beta]`), or characters that make Playwright wrap
  the snapshot key in single quotes (`#`, `{}`) were mis-parsed: escapes
  stayed literal, bracketed tails were stripped as props, or quoted keys
  were dropped — in every case the `getByRole` locator missed and the
  interaction timed out after 5 s. Parsers now JSON-decode names, parse in
  emission order (role, quoted name, trailing props), and unwrap
  single-quoted keys (Node + Python bridge).
- **`pi-lean-portal` — node plugins no longer race at startup** — node
  plugins were imported concurrently, and when two configured backends
  shared a module the later import could receive a
  partially-initialized module record and fail with `Class extends value
  undefined`. Imports are now awaited sequentially; a superseded
  registration run (`/resume`) stops instead of re-registering into the
  cleared registry.
- **`pi-lean-portal` — Camoufox evals no longer fail after a challenge-page
  settle** — a challenge page can settle-navigate between a snapshot and
  the next eval, destroying the `mw:` context (`Execution context was
  destroyed`). The one-retry recovery previously re-fired instantly on
  fast navigations and hit the same error; a 100 ms settle beat after
  the load-wait now covers the context swap. The retry now lives on its
  own `_retry_context_destroyed` flag, which the template still sets.
- **`pi-lean-portal` — concurrent first navigates can no longer launch duplicate
  browsers** — lazy browser init is single-flight (the launch is memoised), a
  launch superseded by a cleanup is disposed instead of orphaned (previously an
  unclosable browser process leaked), and a stale `disconnected` event from a
  previous browser can't crash a freshly attached one.
- **`pi-lean-portal` — cross-backend profile switches no longer lose the old
  profile's cookies** — when a navigate changes the backend strategy mid-session,
  the router retires the *previous* plugin's context (captured before the session
  record is flipped) instead of cleaning up on the new plugin, where the call was
  a no-op — that leaked the old backend's tab and silently dropped the old
  profile's final save.
- **`pi-lean-portal` — `/web profile clear` follows the profile-name policy** — it
  now refuses `_session-*` names (use `/web profile prune`) and notifies on
  invalid names instead of throwing, matching `create`/`delete`/`switch`.
  `clear-all` never touches session profiles.
- **`pi-lean-portal` — page → localhost fetches work again on Chromium** —
  Chrome 138 gates these behind a Local Network Access prompt headless can't
  answer, so they failed with a bare `Failed to fetch`. Chromium contexts
  (`chromium` + `chromium-py`) now grant `local-network-access` context-wide;
  no-op on pre-LNA builds, failures logged under `BROWSER_DEBUG`. Trade-off:
  browsed pages can probe unauthenticated localhost/LAN services (reads stay
  CORS-gated) — Firefox parity, not a new hole.

## [0.7.2] - 2026-10-07

### Changed

- All three extensions (portal, search, host) raise their `pi-tool-masking`
  floor from `^2.0.1` to `^2.1.0`. No code changes; no extension behavior
  change.

## [0.7.1] - 2026-10-06

### Fixed

- **`/web` now co-activates search unconditionally** — `/web on` enables
  browsing + search and disables learn mode; `/web learn` enables learn mode
  + search (browsing follows); `/web off` disables browsing + search (learn
  follows). Previously co-activation rode search's mirror of web's
  state-change events, so it only fired when web's own state drifted —
  `/web on` with web already on left a separately-disabled search off — and
  web's events clobbered search selections made by other surfaces
  (disabling web alone un-enabled search, durably across `/reload`; focus
  release or defaults-restore dragged search to web's default instead of
  its own pin).

  Contract reversal (supersedes the 0.7.0 note): `/web on|learn` now
  re-enables search even if another surface disabled it. Non-`/web` toggle
  paths co-activate nothing, matching boot restore: search ends up off
  unless explicitly selected. Search remains independently toggleable and
  its glyph reflects its own state. Portal-only installs are unaffected.

## [0.7.0] - 2026-10-05

### Changed

- **`pi-tool-masking` 2.0.1 migration** — all three extensions (portal, search,
  host) migrate to pi-tool-masking 2.0.1's intent-delta toggle gate, which
  requires a branch reader (`ctx.sessionManager`) on every
  `Toolset.enable`/`disable` call and replaces the `getDefaultResolutionMode()`
  focus-mode pre-check with thrown `AllowlistModeError` refusals (caught by
  name, never `instanceof`, and rendered as the friendly
  "Focus mode (allowlist) is active" notify — once per command, not once per
  toggle). `/web` (portal) and `/api` (host) command behavior is unchanged
  apart from refusal timing; search's co-activation mirror now registers
  inside `session_start` so its reader always exists (no reader-less window).
  Same-value toggle repeats become silent no-ops in the library — the
  `/web`/`/api` state cascade and persistence contract are unchanged. The
  search co-activation mirror consequently fires only on real `web` deltas:
  if another surface disabled search while web stayed on, a redundant
  `/web on` no longer re-coactivates it — run `/web off` then `/web on`.
  Restore-time co-activation is also gone: at session start each toolset
  restores to its own configured state (branch entry → settings pin →
  packaged default) with no mirroring, so asymmetric `web`/`search`
  configurations now survive startup as configured; the mirror re-syncs on
  the first `/web on|off`.
  **Ships in the same release window as `pi-tool-masking` 2.0.1**.

## [0.6.0] - 2026-09-16

### Added

- **`pi-lean-host` — OAuth paste-prompt recovery** — Esc at the auth-code
  paste prompt no longer discards the flow. It now opens a recovery input:
  Enter repastes into the untouched pending flow, typing a corrected
  redirect URI restarts the authorization (fresh PKCE/state/authorize URL)
  with every wizard answer preserved, and Esc still aborts to the
  `--code` nudge. Fixes the dead end where a wrong redirect URI — never
  registered at the provider, so no code was ever issued — cost the whole
  wizard redo.

- **`pi-lean-portal` — `/web install` browser installer** — a
  user-triggered command that downloads the Node-backend browsers
  through the **bundled** Playwright CLI, so the revisions always match
  the Playwright version the backends actually run (the `npx` advice
  could resolve a different copy and install mismatched revisions). Bare
  `/web install` opens a TUI checklist — missing engines pre-checked,
  downloaded engines listed and toggleable — while
  `/web install chromium|firefox` installs directly. Detection is
  shell-aware: Chromium is verified via its
  `chromium_headless_shell-<rev>` directory and Playwright's
  `INSTALLATION_COMPLETE` marker rather than the full-browser path, so a
  full-chromium-only cache correctly reports "missing". Non-TUI contexts
  print the resolved manual command instead of hanging on a silent
  download. Playwright resolves lazily, so a corrupt install degrades to
  that manual command rather than breaking `/web`.

### Changed

- **`pi-lean-host` — org header on all tool-channel disambiguation menus** —
  when a domain is claimed by multiple guides sharing one `organization:`, the
  `api-learn` and `api-scaffold` menus now show the `(organization: X)` header
  like `api-guide`'s menu already did, giving the agent the same ownership
  signal when picking between sibling recipes. Shared menu/error rendering
  extracted to one helper (no other behavior change).

- **`pi-lean-portal` — missing-browser hints now point at `/web install`** —
  the install hints in the Chromium and Firefox backends, the
  `browser-navigate` failure notify, and the abstract `installHint` JSDoc
  now read `Browser not installed. Run /web install to install it.`
  (the `not installed` substring is load-bearing — `browser-navigate`
  gates its notify on it). `/web status` gains a `Browsers:` line showing
  per-engine state with a `(run /web install)` hint when something is
  missing. READMEs shift from `npx playwright install` to `/web install`
  (one cautioned `npx` footnote stays for CI/non-TUI setups), and the
  command tables gain the `install` entry.

### Fixed

- **Request timeouts now bound the response body, not just the headers** —
  in `web-search` (`pi-lean-search`) and `web-fetch`'s `performFetch`
  (`pi-lean-portal`), the abort timer was disarmed as soon as `fetch()`
  resolved — i.e. when response **headers** arrived — so a server that
  sent headers and then stalled the body hung the body read with no
  deadline, far past the advertised `timeout` budget (only undici's
  internal ~300s idle limit stopped it). The timer now stays armed
  through the body read and is cleared in a `finally`. In `web-search`
  an abort raised during the body read previously surfaced in the
  JSON-parse catch and would have been mislabeled `parseError:
  "SearXNG may be misconfigured"`; both catches now route aborts through
  one shared handler that reports the timeout/cancel correctly. Portal's
  caller already labeled body-phase aborts as timeouts, so its fix is
  the timer coverage alone.

## [0.5.0] - 2026-09-11

### Added

- **`pi-lean-host` — declarative REST API client package** — a new
  workspace package giving the agent recipe-based access to REST APIs. A
  guide is one markdown file with YAML frontmatter (`guide.md`) declaring
  an API's host, endpoints, auth, pagination, and response shape; a fixed
  executor runs the declared operation so an API encoded once is reusable
  forever, not re-derived each session. Guides live at
  `~/.pi/agent/pi-lean-host/api-guides/<slug(shortName)>/` — only files you
  place there execute. Ships 7 tools (`api-guide`, `api-fetch`,
  `api-learn`, `api-probe`, `api-scaffold`, `api-store`, `oauth-mint`) and
  the `/api` command. GET-read only — no mutation helper. Declares
  `pi-lean-portal` as an **optional peer dependency** — host-only installs
  are valid.
- **`/api` toggle — independent peer of `/web`** — three states (`on`,
  `learn`, `off`); the authoring tools are gated behind `learn`; starts
  **on**. The two toggles compose freely (e.g. `/api on` + `/web off` =
  pure api-only context for batch structured-data pulls), each with its
  own status-bar glyph. Subcommands: `verify` (live-runs a guide's ops and
  stamps `verified` on success, strict threshold, `--force` for
  human-attested), `delete`, `oauth`, `bootstrap`, `secrets`, `helpers`,
  `status`. State persists via `pi-tool-masking`; actuating subcommands
  are refused while a focus mode is active. Persist keys:
  `toolset-state:pi-lean-dimension.api` / `.api-learn` (overridable via the
  `toolsetDefaults` settings block).
- **Authoring loop** — `api-learn` stages a working copy to
  `/tmp/pi-lean-host/` for template creation and fetched-recipe editing,
  then mirror-saves a staged directory back (deletion-safety gate refuses
  unconfirmed sibling wipes). `api-probe` fetches an exploratory path,
  summarizes the JSON shape, and emits a draft operation block — it
  suggests, never writes. `api-scaffold` bootstraps a starter
  `verify.json` (sentinel-filled) and/or `helper.ts` stub into the same
  staging dir. `/api verify` runs the ops against the live API.
- **Auth and secrets** — `auth.kind` is a `NoneAuth | StaticKeyAuth |
  OAuth2Auth` union with nested `SecretRef`s (`{ secret, prefix?,
  optional? }`). Secrets persist per-domain at
  `~/.pi/agent/pi-lean-host/secrets/<domain>.json` (mode `0600`),
  provisioned transcript-safely via `/api secrets` (names only, never
  values). Values are resolved and injected in code — they never enter
  agent context — and are scrubbed from error bodies and surfaced headers,
  with query-param secrets redacted on every surfaced URL. OAuth2 covers
  `client_credentials` (auto-mint/refresh) and a headless paste-based
  auth-code flow; `oauth-mint` is the human-in-the-loop mint tool and
  `api-store` a read-only view of both credential stores (metadata only).
- **Execution** — six pagination styles (`offset-limit`, `page`,
  `nextLink`, `cursor`, `resumptionToken`, `tokenBag`) with a
  `gatherAll` exhaustion walk under a per-op ceiling; op-level
  `errorPath` envelopes fail present-only-on-error 200 bodies; `helper.ts`
  files reshape params pre-call (`helper: true`) and a per-op built-in
  transform runs post-parse (`transform: true`) — distinct mechanisms, each
  under a load/call guard. The shared transport caches
  only on an explicit server freshness grant (`Cache-Control: max-age` or
  ETag/304 — never a fabricated TTL), and the SSRF guard blocks
  loopback/private/metadata targets on server-supplied pagination URLs.
  The guide schema is closed (unknown keys are parse errors) and
  `schemaVersion`-stamped; a truncated `api-fetch` result spills the full
  JSON to disk for the session.
- **Multi-recipe domains** — a domain may claim multiple guides;
  `api-guide` disambiguates and `api-fetch` resolves ops by name across
  all matches. Bundled `api-guides/` are repo-only test fixtures, not
  recipes to copy — the comprehensive recipe library lives in the
  separate `Caritas` repo.

### Changed

- **`pi-lean-portal` — `BrowserPlugin.getStorageState` removed from the
  plugin interface** — it had no production caller: profile persistence
  routes through the shared `persistSessionState()` helper, and the
  Python adapter talks to the `browser.getStorageState` RPC directly.
  Custom Node backends in `user-backends/` should drop the method from
  their implementation. Nothing else changes — cookies keep their own
  `getCookies`/`addCookies`/`clearCookies` methods.

- **`pi-lean-portal` — plugin validation hard-requires more operations** —
  `REQUIRED_OPERATIONS` (`core/plugin-registry.ts`) now also rejects a
  backend missing `getElementCache`, `getCookies`, `addCookies`,
  `clearCookies`, or `cleanupAll` at load time. Custom Node backends in
  `user-backends/` that previously registered while missing any of these
  must implement them.

- **`pi-lean-search` — unconfigured-SearXNG startup notice** — when
  `searxng.url` is unset, the `search` status bar slot stays hidden
  (existing behavior) but a one-time warning notify now fires on Pi
  process boot pointing at the `searxng.url` setting and
  `/searxng-status`. Skipped on `/new`, `/resume`, and `/fork` so it
  never repeats mid-session; users who deliberately don't run SearXNG
  see one boot-time message instead of a hidden slot with no
  explanation.

- **`web-fetch` 4xx failures now suggest `browser-navigate`** — when a
  plain HTTP fetch is rejected with a 4xx status (bot/UA gates, auth
  walls), the tool result appends a tip to steer the agent toward
  `browser-navigate`, which a real browser often passes where a bare
  fetch is refused. 404s are exempt (a browser hits the same wall) and
  5xx is out of scope (server-side, not a fetch-vs-browser gap).
- **Crash events now surface in navigate results** — `DialogEvent`
  gained a `"crash"` type and `handledAs` became optional (absent for
  non-dialog events). The router renders these under a renamed
  "Page events (dialogs, crashes)" footer with a 💥 prefix, so agents
  learn about page crashes the same way they learn about auto-dismissed
  dialogs.

- **`pi-tool-masking` bumped to `^1.3.0`** — spawned `pi` children no
  longer enforce `toolsetDefaults` pins, including the
  `toolset-state:pi-lean-dimension.*` toggle keys, since a spawner that
  explicitly configures a child's tools shouldn't be overridden by global
  settings pins. Set `"piToolMasking": { "childPolicy": "settings" }` to
  restore enforcement in children (see the pi-tool-masking 1.3.0
  changelog for full semantics).

### Fixed

- **Settings readers honor `PI_CODING_AGENT_DIR`** — the global
  `settings.json` path in `pi-lean-search`'s `search-config.ts` and
  portal's shared `settings-reader.ts` was hardcoded to `~/.pi/agent`,
  while their own dependency (`pi-tool-masking`'s `settingsPath()`)
  honors `PI_CODING_AGENT_DIR`. A user with a relocated agent dir got
  toolset defaults read from the relocated file but `searxng.url` and
  `browser` config read from the stale `~/.pi/agent/settings.json` —
  silent misconfig, no warning. Both readers now resolve
  `$PI_CODING_AGENT_DIR/settings.json` with the `~/.pi/agent` fallback,
  matching the library. Portal-owned data directories (profiles,
  cookies, sessions) are deliberately unchanged.

- **`browser-inspect` `parentRef` chains were never built, so `subtree=`
  found nothing; ancestry now resolves for directly nested interactive
  elements** — both the TypeScript (`core/shared/accessibility-tree.ts`)
  and Python (`pi_browser_bridge/accessibility.py`) ARIA parsers treated the
  raw leading-space count of an `ariaSnapshot()` line as a nesting-level
  index. Playwright emits 2 spaces per level, so in the TypeScript parser
  `parentStack[depth - 1]` read an array hole and `parentRef` was never
  assigned for any nested element (`subtree=` ancestry silently found
  nothing), while the Python parser's append-based stack invented ancestry —
  siblings claimed each other as parents, so `subtree=` returned elements
  from outside the container. Both parsers now normalize depth to the
  nesting level (spaces ÷ 2), and the Python parent stack pads skipped
  levels (non-interactive containers create gaps) with `None`, matching the
  TS hole-filled array. Re-emitted snapshot indentation no longer doubles on
  nested elements, and sibling elements can no longer pass a `parentRef`
  chain check. Regression tests cover nested, sibling, and skip-level
  hierarchies on both runtimes.
- **`browser` status slot no longer flip-flops between renderers** —
  `updateFooterStatus` (`tools/utils.ts`) and `renderBrowserGlyph`
  (`browser-toggle.ts`) both wrote to the `browser` status slot from the
  same cached flags but emitted different strings (`● idle` vs
  `● PW: example.com [profile]`), so the display depended on which path
  ran last. The session-aware renderer is now the only one:
  `renderBrowserGlyph` is deleted, `syncCachedState` calls
  `updateFooterStatus` on toolset toggle/restore events, and the portal
  `AGENTS.md` status-bar section reflects the session-aware format.
- **Snapshot shutdown no longer deletes other sessions' temp files** —
  `removeAllSnapshotFiles()` performed a recursive delete of the shared
  temp dir (`/tmp/pi-lean-portal`), which also contained other running
  sessions' fetch spill files and screenshots, so one conversation's
  shutdown could break another's in-flight reads. It now removes only
  the snapshot files it tracks. Tracked-file cleanup (hash prefix,
  per-task tracking, best-effort removal) is consolidated into a shared
  `core/shared/temp-files.ts` used by both the snapshot cache and the
  fetch backend; stale orphan files from crashed sessions now live
  until normal `/tmp` cleanup instead of being swept at shutdown.
- **`browser-inspect` schema no longer promises unsupported `ref` +
  `text=true` subtree scoping** — the `ref` description claimed that
  combining it with `text=true` scopes the DOM walker to that element's
  subtree, but `text=true` always extracts the whole page (`params.ref`
  is only consumed on the element-query path). The description is
  corrected; scoping remains a possible future feature.

- **`/web profile` restore now picks the newest choice, not the oldest** —
  `restoreProfile()` in `browser-toggle.ts` returned on the **first**
  `portal-conversation-state` entry found in the session branch, but
  `getBranch()` walks chronologically root→leaf — so after switching
  profiles mid-conversation (e.g. `/web profile work` →
  `/web profile shopping`), a `/reload`, `/resume`, or branch switch via
  `/tree` silently restored the **first** profile chosen in the session
  instead of the most recent one. The loop now keeps walking and the last
  valid entry wins, matching pi's own session-persistence convention
  (last-writer-wins) and fixing restore on both `session_start` and
  `session_tree`. Covered by a new regression test feeding two
  chronological entries and asserting the newest wins.

## [0.4.0] - 2026-08-02

### Changed

- **Settings-based toolset defaults now read by `pi-tool-masking`** — the
  `toolsetDefaults` block in `settings.json`
  (`toolset-state:pi-lean-dimension.web`, `.web-learn`, `.search`) is now read
  by the `pi-tool-masking` library at restore time, between the chat-branch
  tier and the toolset's packaged default. The legacy
  `browserToggle.defaultEnabled` key is **removed** — users who pinned it
  should add the matching `toolsetDefaults` entry (the 0.3.3 migration
  warning prepared this). Focus guards in `pi-lean-portal` and
  `pi-lean-search` now use the typed `allowlist` resolution mode instead of
  string casts. `pi-tool-masking` bumped to `^1.2.0`.

## [0.3.3] - 2026-08-01

### Added

- **Migration warning for `browserToggle.defaultEnabled`** — `pi-lean-portal`
  now warns on `session_start` when the legacy `browserToggle.defaultEnabled`
  key is present in `settings.json`. Settings-based toolset defaults are being
  offloaded to the `pi-tool-masking` library, which reads a new
  `toolsetDefaults` block keyed by persist key
  (`toolset-state:pi-lean-dimension.web`, `.web-learn`, `.search`). The legacy
  key is still honored for backward compat until the offload lands; the warning
  shows the new shape so users can migrate before the legacy read is removed.
  Once the `toolset-state:pi-lean-dimension.web` entry is present in
  `toolsetDefaults`, the warning is suppressed even if the legacy key is still
  on disk — the migration target exists, so the nudge is redundant. The root
  and portal READMEs now mark `browserToggle.defaultEnabled` as deprecated at
  each reference and show the forward-compatible `toolsetDefaults` shape.

### Fixed

- **Focus-mode guards in `pi-lean-portal` and `pi-lean-search`** — `/web` actuating
  subcommands (`on`/`off`/`learn`) and the search co-activation mirror now refuse to
  modify toolset state while an allowlist focus is active, alongside the existing
  inclusion guard. Prevents a focus-resume bug where a consumer mirror wrote a
  focus-indistinguishable `{enabled}` entry on resume, corrupting the persisted
  branch across sessions. The guards read the shared `globalThis` resolution-mode
  state (a string cast bridges the unpublished `"allowlist"` mode until
  `pi-tool-masking@1.2.0`) and are a no-op on published versions where nothing
  writes that mode. Bumped the `pi-tool-masking` dependency range to `^1.1.0`.

## [0.3.2] - 2026-07-26

### Fixed

- **`pi-tool-masking` now ships as a regular dependency** — it was
  incorrectly declared as a `peerDependency` in `pi-lean-portal` and
  `pi-lean-search`, but unlike the `@earendil-works/*` and `typebox`
  peers it is a standalone package the pi runtime does not provide.
  npm does not auto-install peers on global/transitive installs, so a
  clean `pi` install failed to load both extensions with
  `Cannot find module 'pi-tool-masking'`. Reclassifying it as a
  `dependency` lets npm hoist it to a single deduped instance
  (preserving the singleton `TOOLSET_EVENTS` contract) on every install
  path. The umbrella `pi-lean-dimension` package needs no change — it
  pulls the dep transitively through its bundled children.

## [0.3.1] - 2026-07-26

### Changed

- **Renamed toolset IDs to a namespaced scheme** — the three toolset
  identifiers are now `pi-lean-dimension.web` (was `portal.web`),
  `pi-lean-dimension.web-learn` (was `portal.learn`), and
  `pi-lean-dimension.search` (was `search.web`), with `toolset-state:`
  persist keys following suit. The old names were generic enough to risk
  colliding with third-party plugin toolsets; the package-name prefix
  reserves the namespace and keeps co-activation wiring unambiguous.
  Existing persisted toggle state under the old keys is not migrated — a
  session branched before the rename re-resolves to defaults.

## [0.3.0] - 2026-07-26

### Added

- **Documented user-guide override of builtins** — a same-named `.md` in
  `~/.pi/agent/pi-lean-portal/web-guides/` (e.g. `bot-detection.md`) shadows
  the builtin guide entirely: whole-guide replacement, not field merge. The
  README and `AGENTS.md` now spell out the override semantics, the
  `trigger.signal` requirement to keep a pattern guide firing after override,
  and that site guides and pattern guides live in disjoint namespaces (a site
  guide for `www.botdetection.com` does not collide with the `bot-detection`
  pattern). Tests pin all four override cases.

- **Pinned Camoufox CI stack via `pin.json` sidecar** —
  `contributed/camoufox-py/pin.json` is now the single source of truth for
  the `cloverlabs-camoufox` package (`==0.6.0`) and fetched binary
  (`official/152.0.4-beta.28`) the `contributed` job runs against. CI reads
  both with `jq` before the Python venv exists. The Camoufox bridge runs an
  advisory `_check_pinned_version()` at launch that warns to stderr on
  package or binary drift but never raises. `contributed/README.md`
  documents the pin and a 4-step upgrade procedure; user-facing install
  instructions stay unpinned so local users track latest.

- **`workflow_dispatch` input toggles** — `ci.yml` gains `miniwob` and
  `contributed` boolean inputs (both default `false`). A manual run with
  both off now runs only `structural`; `miniwob` stays on for every push/PR,
  and `contributed` stays manual-only but now requires its input toggled on
  instead of firing on any dispatch.

### Changed

- **Removed the portal URL guard** — `core/shared/url-safety.ts` and its
  tests are deleted; `browser-navigate` and `web-fetch` no longer reject
  localhost, private-IP, non-http(s) schemes, or secret-bearing URLs. The
  guard was an SSRF-style boundary that doesn't fit a coding agent with
  filesystem `bash`/`read`/`write` already in scope — it patched one hole in
  a sieve. The malformed-URL `new URL()` parse at both call sites stays
  (input validation, not a guard), so `webFetch({ url: "not a url" })` still
  returns `{ success: false, error: "Invalid URL" }`. The portal
  `AGENTS.md` constraint listing the guard is dropped.

- **Guide footer names the `web-guide` invocation** — `formatGuideFooter`
  now appends `(web-guide guide="<name>")` to each listed guide so the
  agent can call `web-guide` with the exact guide key instead of guessing
  from the short name.

- **Camoufox scroll quirk reversed for the current binary** —
  `_scroll_via_wheel` now defaults to `False` (eval-based
  `window.scrollBy`). On `152.0.4-beta.27+` the patched Juggler no-ops
  `page.mouse.wheel` (the `wheel` listener never fires), while the
  eval-write path that silently no-op'd on the legacy `135.0.1-beta.24`
  binary now works. The Camoufox template drops its `True` override; the
  base default is unchanged for shipped `chromium-py`/`firefox-py` (both
  already `False`).

- **Contributed test suites force `launch.humanize=false`** —
  `run-contributed-suites.test.ts` and `miniwob-user-backends.test.ts`
  override `humanize` to `false` for every discovered backend. Camoufox's
  humanized-click motion (~1.5s bezier) makes `locator.click(timeout=5s)`
  flake and exceeds MiniWoB's ~10s task budgets; the suites exercise the
  backend *contract*, not human-emulation, so the override is test-mode
  only. Real users keep the `humanize=True` default.

- **Breaking (Python bridge API):** the abstract `BrowserBridge` class in
  `pi_browser_bridge/bridge.py` has been folded into its only subclass
  `PlaywrightBridge` in `playwright_base.py`. `bridge.py` is deleted and the
  module no longer exports `BrowserBridge`. User-installed stealth backends
  that subclassed `BrowserBridge` must now subclass `PlaywrightBridge`
  instead — the Camoufox template was already on `PlaywrightBridge`, so
  shipped examples are unaffected.

- **Breaking (toggle state persistence):** the `/web` toggle's persisted
  branch state moved from a single `web-toggle-state` entry (shape
  `{ browserToolsEnabled, learnToolsEnabled, defaultProfile }`) to three
  separate keys: `toolset-state:portal.web` (`{ enabled }`),
  `toolset-state:portal.learn` (`{ enabled }`), and
  `portal-conversation-state` (`{ defaultProfile }`). In-flight sessions
  that stored the legacy `web-toggle-state` shape are not found by the new
  restore logic — on upgrade to 0.3.0 the toggle resets to defaults and
  any conversation-scoped profile override is lost. No migration is
  performed; the schema break is intentional, part of moving the low-level
  masking logic into the shared `pi-tool-masking` package (see Internal).

### Internal

- **Toggle masking offloaded to `pi-tool-masking`** — the low-level
  active-set masking logic that lived in `browser-toggle.ts`
  (`applyBrowserState`, `applyLearnState`, `SIBLING_TOOL_NAMES`, the
  peer-tool union math) is replaced by the shared `pi-tool-masking`
  package's `defineToolset` / `defineToolsetPeer` / `TOOLSET_EVENTS` API.
  Portal now owns only command dispatch, glyph rendering, and profile
  persistence; toolset state, peer composition, branch restore, and the
  requires-cascade live in the library. `pi-lean-search` migrated from
  portal's old `setSearchSlot` callback to a self-managed `search.web`
  toolset that mirrors `portal.web` via `TOOLSET_EVENTS`. Both portal and
  search declare `pi-tool-masking` as a peerDependency; the package has no
  runtime transitive deps. The masking seam is clean — no logic is
  duplicated across the boundary.
- Refactor and documentation cleanup: deduplicated `setSearchStatus`, shared a
  `formatBytes` helper, simplified the bot-detection result shape, and removed
  unused exports across `core/shared`. No behavior change.
- **Dropped the lazy guide-content cache** — `getGuideContent()` now always
  reads user guides from disk (cheap, and removes a stale-cache footgun where
  a freshly `web-learn`ed guide wouldn't appear until invalidation).
  `invalidateGuideContent()` is removed; `web-learn` no longer calls it.
  `_setGuideContentForTest` now layers test overrides on top of the real
  builtin+user guides instead of replacing a cached map, and the guide tests
  mock `node:fs.existsSync` for the web-guides dir so on-disk user guides
  can't leak into the suite.

### Fixed

- **Status-bar glyph now syncs after `/tree` navigation** — the `browser`
  status-bar slot was stale after navigating the conversation tree:
  `browser-toggle`'s `session_tree` handler restored the toggle state and
  active-tool set from the branch, but nothing repainted the glyph, so the
  display could show `● idle` while the browser tools were actually
  disabled (or vice versa). `index.ts` now calls `updateFooterStatus` on
  `session_tree`, mirroring the existing `session_start` repaint. The fix
  is isolated to portal and ships independently of the in-flight host
  work.

- **`_wait_for_navigation_settle` hardened against late-arriving
  navigations** — the blind 400ms sleep in the no-navigation branch is
  replaced with a 50ms polling loop, so a `setTimeout`-delayed redirect
  that fires late under CI load is still captured instead of racing past
  the settle window. The method became an instance method reading two new
  opt-in class attrs: `_settle_budget_ms` (default `400`) and
  `_url_stability_settle` (default `False`), both unchanged for shipped
  `chromium-py`/`firefox-py`. Camoufox overrides to `2000`/`True` — its
  patched Juggler fires `framenavigated` and updates `page.url` with
  higher latency than a standard Playwright browser, so it waits for the
  URL to hold stable for 150ms (or the wider budget) before declaring
  no-nav. Fixes the `clicks a link with delayed navigation` flake and the
  four downstream cookie-persistence failures.

## [0.2.4] - 2026-07-20

### Fixed

- **`/web off` no longer re-enables other extensions' disabled tools** —
  `applyBrowserState(false)` rebuilt the active set from
  `pi.getAllTools()` (every registered tool) and filtered out only portal's
  own tools, silently re-activating any tool a peer extension or toggle had
  removed from the active set. The bug was latent as long as portal was the
  only thing disabling tools; any co-installed extension managing its own
  tool visibility would have its state clobbered by a subsequent `/web off`.
  The disable path now subtracts from `pi.getActiveTools()` (the
  currently-active set), matching the existing `applyLearnState` pattern,
  so peer toggles compose correctly. The symmetric enable path was already
  safe.

## [0.2.3] - 2026-07-15

### Added

- **`web-search` guidelines document bang syntax, engine restriction, and site operators** —
  `promptGuidelines` now advertises SearXNG bangs (`!wp`, `!images`, `!map`, `:<lang>`),
  the `engines` param for upstream restriction, and `site:`/`inurl:`/`intitle:`/`filetype:`
  operators (engine-dependent). All three features already worked; only visibility was missing.

### Fixed

- **`web-fetch` handles parallel calls without clobbering temp files** —
  `trackFetchFile` no longer eagerly deletes prior spill files for the same
  taskId on each new spill. Parallel fetches (e.g. two large pages fetched
  with the same default taskId) now both keep their temp files, fixing a
  data-loss bug where the agent would read a returned `filePath` only to
  find it already deleted. Adds a regression test.

## [0.2.2] - 2026-07-15

### Added

- **`web-search` surfaces SearXNG instant answers** — calculator, unit
  convert, `random uuid`, hashes, DuckDuckGo definitions, translations, and
  weather answers now render above the result list (in boxed blocks) instead
  of being silently dropped. Answers show even when there are zero web
  results, so an answerer-driven query like `avg 1 2 3` returns the answer
  rather than "No results found". The `SearXNGResponse.answers` type was
  corrected from `string[]` to a discriminated union on `template`. The TUI
  status line gains a `💡 N answer(s)` badge, `details` carries
  `answers`/`answerCount`, and `promptGuidelines` notes answerer-friendly
  query forms.

### Fixed

- **Agent-facing strings** — corrected inaccuracies in runtime messaging the
  agent sees when interacting with the browser:
- **`browser.maxStorageStateSize` is now wired** — the setting was documented
  and referenced in a runtime warning but never read; it's now parsed in
  `plugin-config.ts` and threaded through both `_persistState` paths.

## [0.2.1] - 2026-07-14

### Fixed

- **Camoufox link** — corrected the upstream Camoufox URL in the root and
  portal READMEs and the contributed docs.

## [0.2.0] - 2026-07-14

### Stealth backends (user-managed)

- **User-installed stealth backends** — patched/fingerprint-managed browser
  binaries (e.g. Camoufox) can now be registered as plugins. They live under
  `~/.pi/agent/pi-lean-portal/user-backends/<name>-py/`, are never shipped in
  the npm tarball, and are never auto-downloaded — you write/audit the bridge,
  create the venv, fetch the binary, and register it in `settings.json`.
- **Camoufox reference template** — a tested `bridge.py` under
  `packages/pi-lean-portal/contributed/camoufox-py/`, plus
  `contributed/README.md` (install flow) and `contributed/CHOOSING.md` (when
  to reach for a stealth backend at all).
- **Quirks schema** — `PlaywrightBridge` subclasses declare engine quirks
  (`_fingerprint_managed_context`, `_skip_default_viewport`,
  `_scroll_via_wheel`, `_eval_prefix`) that the router and tools respect.
- **`probeUserBackend` helper** — discovers and validates user-managed Python
  backends for contract and parity testing.
- Multi-root plugin discovery, `browser.init` RPC, and `PYTHONPATH` injection
  for user backends (see `packages/pi-lean-portal/AGENTS.md`).

### MiniWoB++ evaluation harness

- **`bench/miniwob/`** — a `plugin.evaluate`-driven MiniWoB++ episode
  lifecycle with a Node `@e`-ref action layer, replacing the prior
  BrowserGym-based approach. Public API: `runMiniwobTask` and
  `registerMiniwobSuite` (lets user-owned parity files register custom
  backends without editing shipped code).
- **Per-backend suites** — chromium, firefox, chromium-py, firefox-py, plus
  adapter-smoke and a user-backends discovery suite (130 tasks × backend,
  auto-skips when prerequisites are absent).
- **Decision record** — `docs/decisions/miniwob-and-host-setup.md`
  documents the BrowserGym removal and host/MiniWoB setup rationale.

### Shared data & Python bridge

- **Shared JSON data tables** — bot-detection and accessibility tables moved
  to `core/shared/browser-data.json`, consumed by both Node
  (`browser-data.ts`) and Python (`browser_data.py`).
- **Python bridge refactor** — `playwright_base.py` rewrite with the stealth
  quirks schema; new `patch_playwright.py`; consolidated and expanded pytest
  suite (`test_py_bridges`, `test_playwright_base_quirks`,
  `test_browser_data`, `conftest`) — 243 pure-logic tests, needs only
  `pytest>=9.0`.

### Search

- **Pagination** — `web-search` now paginates results.

### Tools

- **Strategy visibility** — `browser-navigate`'s `strategy` parameter
  description is patched at registration with the actually configured plugin
  names (and any disabled ones), so the agent doesn't second-guess which
  strategies exist.

### CI & testing

- **GitHub Actions pipeline** (`.github/workflows/ci.yml`) — three jobs:
  `structural` (fast, no browser), `miniwob` (cross-engine browser tests), and
  an opt-in `contributed` job (Camoufox user-backends validation, manual
  trigger only).
- **New npm scripts** — `test:ci` (structural + contributed contract tests),
  `test:py-bridge` (Python bridge unit tests), `setup:miniwob`,
  `test:miniwob`.
- **Test infrastructure** — shared `persistence-suite`,
  `create-py-backend-harness`, `load-plugin-config-from-file`, and
  `probe-user-backend` helpers; an auto-discovery `run-contributed-suites`
  runner; expanded plugin-loading, registry, config, and session-manager
  tests.

## [0.1.0] - 2026-06-22

### Initial release — the web-tools suite

First public release of the pi-lean-dimension monorepo — three Pi extension
packages for web browsing and search.

- **`pi-lean-portal`** — Interactive browser, owns `/web` command (recommended).
- **`pi-lean-search`** — SearXNG search tool, wires into portal's `/web` toggle.
- **`pi-lean-dimension`** — Umbrella meta-package that bundles both.

### Features

- **13 tools**: `browser-navigate`, `browser-snapshot`, `browser-click`,
  `browser-type`, `browser-scroll`, `browser-back`, `browser-press`,
  `browser-console`, `browser-inspect`, `web-fetch`, `web-guide`, `web-learn`,
  `web-search`.
- **2 commands**: `/web on|off|learn|cookies|profile|status` and
  `/searxng-status`.
- **Playwright install UX:** `.npmrc` suppresses browser downloads during
  `npm install`. On first `browser-navigate` with no browsers installed, a
  clear notification prints `npx playwright install chromium firefox`.
- **Status bar:** Two independent glyphs (`browser`, `search`) show toggle
  state and SearXNG health.
- **Graceful degradation:** `web-search` registers even without SearXNG
  configured; on first unconfigured call it returns a setup message instead
  of failing silently or throwing.
- **Persistent profiles:** Session and named profiles for cookies/localStorage
  across conversations and subagents.
- **Navigation guides:** Four built-in pattern guides (bot-detection,
  cookie-consent, pagination, search) plus user-authored site guides via
  `web-learn`.
- **Lockstep versioning:** All three packages share v0.1.0.
