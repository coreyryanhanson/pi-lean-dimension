# AGENTS.md — pi-lean-portal (package)

> Portal package of the [pi-lean-dimension](../../AGENTS.md) monorepo.
>
> **This file is additive only.** The monorepo file owns the suite overview,
> install matrix, directory layout, dev commands, registered tools/commands,
> toggle defaults and co-activation, the test split principle and counts, and
> the CI pipeline. This file owns portal internals.
>
> Entry point: `index.ts` — registers tool definitions + lifecycle, calls
> `initBrowserToggle(pi)`.

## `BrowserPlugin` interface (`core/plugin-api.ts`)

The interface itself in `core/plugin-api.ts` is the method list (required, plus
optional `init`). Every browser tool is backend-agnostic because every backend
implements the whole set. What the method list does not tell you:

- The cookie methods are **command-handler-facing only**. `/web cookies` calls
  them on the owning plugin directly, never through the router — the router's
  session resolution would launch a browser.
- `getElementCache` is internal to `browser-inspect`; `init` and `cleanupAll`
  are framework lifecycles.
- Profile persistence is not a plugin method — both backend families call the
  shared `persistSessionState()` in `core/shared/storage-state.ts`.

## Router dispatch (`core/router.ts`)

Every tool call goes through the router. Invariants:

- **Strategy**: `resolveStrategy("auto")` picks the first enabled plugin;
  `"<name>"` picks that one.
- **Sessions**: one per taskId (`browser-NNN` via `core/shared/task-id.ts`),
  created on first navigate, torn down on shutdown. They survive `/reload`,
  `/resume` and `/fork` via `lastNav` recovery.
- **Truncation** (compact, everywhere): a snapshot over the compact limit is
  cut, and a very large one collapses to a top slice plus a summary — the
  `COMPACT_*` constants in `core/router.ts` are the numbers. Interaction and
  snapshot results end with `\nfingerprint:XXXXX` so a DOM change is detectable.
- **Bot detection**: `botDetected && elementCount < 5` fails the navigate hard,
  but the untruncated content still passes through for human judgement. Signals
  (title, body text, raw HTML) are mirrored in `core/shared/bot-detection.ts`
  and `backends/python-base/pi_browser_bridge/bot_detection.py` — a new signal
  goes in both.
- **Crashed sessions** are detected and re-navigated to `lastNav`.
- **Stale `@e` refs**: an interaction against a session that was just
  auto-created returns a fresh snapshot instead of performing the action.

## Profile resolution (`core/profile-resolution.ts`)

`resolveProfileTarget` is the one resolution, shared by navigate, the cookie
commands and the footer — `resolveNavigateProfile` is navigate's entry into it,
and `gatherProfileTiers` is its single module-state read point. Tiers, highest
first: explicit `profile` tool param > conversation default
(`/web profile <name>`, or `none` / `session` to reset it) >
`browser.defaultProfile` > `session`.

- **Agent-typed names are never lazy-created.** An explicit `profile` is
  agent-typed, a default is conversation-typed; a nonexistent agent-typed name
  fails with `errorKind: "profile-refusal"`, which `tools/browser-navigate.ts`
  renders as its own message rather than under `Failed to load page:`. Defaults
  _are_ materialized on first use; a mkdir failure warns and falls back to
  `session` / `none` per `piSessionId`.
- The refusal text is `formatProfileRefusal`: at most 10 existing names, the
  `/web profile create <name>` remedy, and a labelled `profile="session"` /
  `"none"` fallback last.
- **Session names are not user-facing.** A `_session-*` name is accepted only
  when it is exactly this conversation's `sessionProfileName(piSessionId)` — a
  foreign one would adopt another conversation's cookies. Name-taking
  `/web profile` subcommands sanitize via `sanitizeOrNotify`, and a
  `browser.defaultProfile` naming one is rejected at config load with a warning.
- **Profile dirs are the existence marker.** A named dir is created only
  deliberately — `/web profile create`, first use of a default (via
  `ensureProfileDir()`), or session save time — and `deleteStorageState()`
  (behind `/web profile clear`) keeps it. `profileExists()` matches exact
  directory names via `listNamedProfiles()`, so acceptance agrees with
  `/web profile list`, a case-only `Shopping`/`shopping` mismatch is refused on
  any filesystem, and symlinked profile dirs are invisible.
- **Removal is explicit**: `/web profile delete <name>` (dir + state; refuses
  `_session-*`; resets a matching conversation default), `clear` /
  `clear-all --confirm` (state only, dir kept), or `pruneStaleSessionProfiles()`
  (session GC — the one path that `deleteProfileDir()`s). `prune` never sweeps a
  profile with a live session — that is not stale by definition.

## Storage state (`core/shared/storage-state.ts`)

`<agent dir>/pi-lean-portal/browser-state/<profile>/storage-state.json`.
`PI_PORTAL_PROFILE_DIR` relocates the whole tree (tests use it; doing so in
production orphans saved state).

- **Load, then save before reuse.** On `navigate()` the router loads the
  profile's saved state and passes it as `options.storageState`;
  `requireInteractiveSession()` does the same when restoring from
  `lastNav.profileName`. Both families `_persistState()` before closing or
  reusing a context — `PlaywrightPluginBase._persistState` calls
  `context.storageState()`, `PythonPluginAdapter._persistState` fetches it over
  the `browser.getStorageState` RPC, and both land in `persistSessionState()` —
  so cookies set mid-session (consent, login) survive re-navigate, crash
  recovery, `/reload` and `/resume`. A save is keyed to the profile that created
  the context (the `profile` navigate option, recorded on the backend's per-task
  entry), never to `session.profileName`. On a profile or backend switch the
  router retires the old context first (persist-then-close via `cleanup()` on
  its owner), so the old cookies land in their own profile before the new state
  loads.
- **Chromium in-memory fallback.** `_persistState()` returns the state it just
  saved; a re-navigate to the context's owning profile prefers that over the
  router's pre-navigate disk read (falling back if the save failed), so cookies
  survive even when no disk copy existed before.
- **Atomic, best-effort concurrent.** `saveStorageState()` writes a temp file
  then renames, so no half-writes. Concurrent writers merge by cookie
  `name+domain+path` and localStorage `origin+name`, which is enough for two
  agents sharing a named profile — but best-effort: a save racing another
  writer's rename can still drop that writer's non-overlapping cookies or lower
  its freshly-raised `httpOnly` / `secure`. The import lift narrows that window
  in-process only; a concurrent process can still race it.

## Cookies (`browser-cookies.ts`)

Every `/web cookies` subcommand targets the **resolved profile** (above), with
**no live-session tier**: the running session never redefines the target. The
import/export formats live in `core/shared/cookie-import.ts`; paste and file
acquisition in `core/shared/cookie-source.ts`. Live calls go straight to the
owning plugin, never through the router — `requireInteractiveSession` would
create a session and navigate.

The read source is the live jar only when this conversation's own session record
holds a running, non-crashed context on that profile whose plugin is still
registered and passes the synchronous `hasLiveContext(taskId)` probe — a field
read no backend may answer with browser contact, so a cookie command cannot
respawn a dead bridge or launch a browser (family detail under "Engine parity
notes"). Otherwise it is the target's saved state on disk, labelled as such (a
missing file lists empty; corrupt state warns and lists nothing).

| subcommand          | live jar                 | disk                 | refuses                                     |
| ------------------- | ------------------------ | -------------------- | ------------------------------------------- |
| `list`              | own session on target    | labelled fallback    | —                                           |
| `clear --confirm`   | swept, then replaced     | replaced, not merged | —                                           |
| `remove` / `forget` | swept through the filter | filtered write       | multi-match without a picker, corrupt state |
| `import`            | synced best-effort       | written last         | corrupt state, none-mode                    |
| `export`            | read                     | read                 | existing file, none-mode                    |

Shared lifecycle rules:

- **Destructive writes sweep first, and sweep outcomes matter.**
  `clearProfileState(profileName, { mode })` in `core/live-jars.ts` is the one
  sweep-then-write lifecycle: `mode: "cookies"` keeps origins/localStorage on
  disk (`clear --confirm`), `mode: "all"` unlinks the state file
  (`profile clear`). Handlers render, the helper owns ordering and the write
  result — a failure is reported, never claimed as success. Results distinguish
  `removed` / `partial` / `failed`; `partial`/`failed` escalate to a stale-jar
  warning, and a verified-alive own-jar mid-batch failure aborts and skips the
  disk write. A sweep warns that swept sessions still hold localStorage, which
  their next save restores (shortcut: `BrowserPlugin` cannot clear localStorage
  yet).
- Traversal is `forEachLiveSession` / `stillOnProfile`, over **running**
  sessions (`getRunningSessions()`, not the display filter, so a session whose
  first navigation has not resolved is still reached), skipping sessions the
  probe verifies dead. A session whose plugin is gone is `unreachable`, not
  failed: its jar cannot be called, so it can neither revive a clear nor clobber
  an import — reported neutrally via `unreachableJarNotice`, never as a warning.
- **Corrupt state.** Default `onCorrupt: "repair"`: `clear` overwrites corrupt
  state with a valid empty one, and _is_ the repair. `remove` / `forget` pass
  `onCorrupt: "refuse"`, and `import` refuses over corrupt state too, so the
  preflight fires before any jar is touched or a picker opens.
- **Couldn't classify is a re-probe.** A failed live call is classified by
  re-running the probe: verified-dead → the disk path, verified-alive → refusal
  with nothing modified.

Per-subcommand detail:

- **`clear --confirm`** replaces the saved set (`removeSavedCookies()`) rather
  than merging — a merge would let a stale jar revive cleared cookies — and
  sweeps every _other_ running session's jar on the target first, other
  conversations' included, best-effort. A missing saved-state file is a reported
  no-op that does not re-materialize the profile dir.
- **`remove <name> --confirm`** removes the single case-sensitive name match; a
  multi-match refuses toward the picker. **`forget <domain> --confirm`** removes
  every dot-blind domain match (`example.com` and `.example.com` are one bucket;
  subdomains never cascade).
- **Pickers** (`cookie-picker.ts` owns the design and keybindings): the checked
  subset (membership over `cookieKey()` triples) is what gets removed, never the
  whole name-match set, and a picker never also demands `--confirm`. Non-TUI
  modes refuse, listing the matching domains.
- **`export [file]`** reads through the same path as `list`
  (`readCookieView()`), refuses to overwrite and never mkdirs; `sameSite` is
  dropped and cookies the format cannot represent are omitted and counted.
- **`import [file]`** syncs matching live sessions through the plugin, then
  persists via `saveStorageState` last so its write is final. Imported cookies
  never lower an existing `httpOnly` / `secure` on collision
  (`liftSecurityAttributes()`, dot-blind key) — the lift is import-scoped by
  design, because backend saves stay jar-authoritative. Paste mode is TUI-only
  and lossy at the editor boundary (submit trims trailing spaces), so file mode
  is the exact path for such values.
- **None-mode** targets act on a live session's ephemeral jar with no lifecycle
  call (`list` / `clear` / `remove` / `forget`), refusing without one; `import`
  / `export` always refuse.

## Guides (`core/guides.ts`)

5 builtin pattern guides (`bot-detection`, `cookie-consent`, `pagination`,
`raw-capture`, `search`) plus user-authored site guides: a `.md` file with YAML
frontmatter in `<agent dir>/pi-lean-portal/web-guides/`, auto-registered by its
`domains` field. `web-learn` invalidates the cache. Matching guides surface
together in the footer and badge — within a category `kind:"api"` orders before
`kind:"web"` (host-first: API access is cheaper in context), but both always
surface.

**Peer-package guide providers (the portal-owned receiving contract).**
`index.ts` exposes `globalThis.__piLeanPortalRegisterGuideProvider` =
`registerGuideProvider`. A co-installed peer (currently `pi-lean-host`) calls it
once at load with a provider returning a fresh `Record<string, Guide>` on every
`getGuideContent()`. Provider guides merge **below user guides and above
builtins**; a throwing provider is skipped so one bad peer cannot block the
store. Peer guides carry `kind: "web" | "api"` (default `web`) as a presentation
hint only — **no recipe-structured data crosses the boundary** (`apiHost`,
`operations`, `pagination`, `auth` are stripped peer-side before it reaches
portal). api-kind guides are keyed `api:<shortName>`, so a same-named user web
guide cannot collide, and `formatGuideFooter` routes them to the peer's
`api-guide({domain, guide})` using `ApplicableGuide.domain` (the declared
domain, not the navigated `www.` host). Portal never imports the peer; the
projection is a runtime feature-detect from the peer's side — see
`packages/pi-lean-host/AGENTS.md` for the sending side.

**Domain matching.** `resolveApplicableGuides` matches the declared domain
against the exact hostname **or any subdomain of it** (`example.com` covers
`www.example.com`), so an apex-only guide still surfaces. A domain may match
several guides (web + api); `sortApplicableGuides` dedups by name and applies
the host-first order.

## Status bar (`browser` slot)

One renderer, `updateFooterStatus` in `core/footer-status.ts`, also invoked from
`browser-toggle.ts` on toolset change/restore and from the `/web profile`
conversation-default setter.

- `○ web off` — tools disabled, no profile component.
- `● <profile component> <state component>` — tools enabled: the **profile**
  component (dim) is the same `resolveProfileTarget` target, as `session 📋` /
  `none 👻` / `<name> 👤` with names truncated to 24 chars; its presence is
  unconditional (even the packaged default renders), session records are never
  consulted, `_session-*` never renders, and a refused target renders `none 👻`.
  The **state** component is the `sessionManager.getStatus({ profiles: false })`
  body with the per-profile grouping and bracket tag suppressed while counts and
  crash text remain.
- The dot is green in learn mode, accent otherwise.

(The `search` slot is owned by `pi-lean-search` — see that package's
`AGENTS.md`.)

## Backends (`backends/` vs `core/`)

- `backends/` — plugin implementations (Node `index.ts` or Python `bridge.py`).
  `core/` — framework: plugin API, registry, config loader, router.
  `core/shared/` — used by both. Plugins and the router import
  `../../core/plugin-api.js` and `../../core/shared/*.js`.
  `core/shared/paths.ts` is the single resolver for portal-owned data roots
  (`pi-lean-portal/`, `web-guides/`, `user-backends/`, `sessions/`), resolved
  per call (never cached at module load) so the roots cannot diverge.
- Package-root modules are command handlers, not plugins; cookie source
  acquisition (paste dialog, file read, `resolveInputPath`) lives in
  `core/shared/cookie-source.ts`, next to the parser it feeds.

## Registration and discovery

Shipped and enabled: `chromium`, `firefox`. Opt-in through `browser.plugins[]`:
`chromium-py` / `firefox-py` (parity), `chromium-remote` / `firefox-remote`
(attach), and user stealth backends. A fresh install loads only the two launch
backends and must not emit validation errors for plugins nobody asked for
(`__tests__/plugin-config-browser.test.ts`).

- `browser.plugins` (`<agent dir>/settings.json`, merged with
  `.pi/settings.json`) is `{name, dir, enabled, config}[]`; `dir` maps to
  `backends/<dir>/` and the entry point is auto-detected.
- `detectPluginType(dir, roots)` (`core/plugin-config.ts`) tries an absolute
  path, then package `backends/`, then `userBackendsDir()`
  (`<agent dir>/pi-lean-portal/user-backends/`); the first root with an
  unambiguous entry point (`index.ts` XOR `bridge.py`) wins. `config.pythonPath`
  must be **absolute** — a relative one is not resolved against
  `userBackendsDir()`.
- **No post-launch hook** for third-party subclasses; shipped backends launch
  their own browser
  ([rationale](../../docs/decisions/miniwob-and-host-setup.md)). Attaching to an
  externally started browser is the two remote backends' job: `chromium-remote`
  (CDP) and `firefox-remote` (Playwright connect — CDP is Chromium-only), via
  `backends/playwright-base/remote-attach.ts`, normally against
  `docker/remote-browser/` (repo-only recipes, not shipped). Opt-in with
  `config.endpoint`; the plugin is always the client, portal never serves its
  own browser.
- **`browser.init` RPC.** After the `ping` handshake
  `backends/python-adapter.ts` sends one `browser.init` with `{config}`; the
  bridge stores `self._plugin_config` and subclasses read
  `self.plugin_config.get("launch", {})`. A bridge that does not recognize it
  rejects with "bridge too old", so upgrades fail loudly; it is re-sent after
  crash-recovery restarts.
- **`PYTHONPATH` injection.** `_buildPythonPath()` **appends** the package's
  `backends/python-base/` to the existing `PYTHONPATH`, so a user bridge in its
  own venv can import `pi_browser_bridge` without a `pip install` of
  `pi-browser-bridge` (which is not on PyPI). Appended, not prepended, so a
  user's own `PYTHONPATH` entries keep precedence — for the shipped `-py` venvs
  the editable install resolves to the same source directory, so the order is
  moot there.

## Stealth backends (user-managed)

User-installed plugins driving patched, fingerprint-managed binaries (e.g.
Camoufox) for sites that block the shipped Chromium/Firefox. Never shipped,
never auto-downloaded, no plugin marketplace: the user audits the bridge, builds
the venv, fetches the binary. Install flow and engine choice —
[`contributed/README.md`](contributed/README.md),
[`contributed/CHOOSING.md`](contributed/CHOOSING.md).

```text
<agent dir>/pi-lean-portal/user-backends/<name>-py/
├── bridge.py        (user copies from contributed/)
└── .venv/           (engine pip package + playwright)
```

That tree is trusted user code, and it is what `detectPluginType` reads at
runtime. It is unrelated to the gitignored test fixture at
`__tests__/contributed/settings.json`, and the MiniWoB content the harness uses
lives outside the repo entirely (`npm run setup:miniwob` clones to
`/tmp/miniwob-plusplus` by default). `package.json` `files` ships `index.ts`,
the package-root handlers, `backends/`, `core/` and `tools/`, so `contributed/`
and `__tests__/` stay in the repo only.

### Quirk flags

The stealth contract is a set of class attributes on `PlaywrightBridge`
(`backends/python-base/pi_browser_bridge/playwright_base.py`) set on your
subclass; each attribute's docstring there and the table in
[`contributed/README.md`](contributed/README.md#quirks-schema-reference) are
authoritative. All default to the shipped behaviour, so `chromium-py` /
`firefox-py` stay bit-identical to a pre-stealth install, and the two internal
tunables (`_settle_budget_ms`, `_url_stability_settle`) take their defaults from
the shared TS↔Python parity file `core/shared/browser-data.json` so both
runtimes stay in lockstep.

`browser.describeQuirks` reports only the 8 flags registered in `_QUIRK_FLAGS`:
a descriptor-visible flag must be registered there **and** mirrored in the
TypeScript `QuirksDescriptor` normalizer in `python-adapter.ts`.

**Camoufox is the shipped, tested template**:
`contributed/camoufox-py/bridge.py` (repo only, not in the npm tarball) plus
`pin.json` pinning package, binary and playwright, with
`_check_pinned_version()` warning on drift at bridge start. It injects its
fingerprint at browser launch (`camoufox.NewBrowser`, `main_world_eval=True`),
so plain `browser.new_context()` is correct — do not reintroduce a
`NewContext`/context-factory path. `headless='virtual'` needs the `xvfb` system
package on Linux; true headless (the template's default) does not.

## Engine parity notes

- **ARIA trees.** Playwright Firefox (Juggler) and Chromium (CDP) serialize the
  same YAML format, so `core/shared/accessibility-tree.ts` parses both — but the
  engines report different role sets and props for the same DOM. Contract tests
  therefore assert thresholds (`elementCount > 0`), never exact equality. The
  TypeScript parser and its Python mirror
  (`backends/python-base/pi_browser_bridge/accessibility.py`) are an identical
  single-pass algorithm — change both. A divergence that matters gets documented
  here rather than papered over.
- **User-Agent drift.** Node Firefox probes the real UA at lazy init and caches
  it; the Python Firefox bridge hardcodes a fallback (`rv:135.0`). It will drift
  with Firefox releases — update it in `backends/firefox-py/bridge.py` for
  UA-sensitive sites.
- **`hasLiveContext` differs by family.** Node answers from in-process entry
  presence (a closed page with a surviving context is still live, since its next
  save can write the jar); Python answers at process level (entry plus live
  process). A cross-process page-liveness check would need an RPC, which the
  probe contract forbids. The observable difference: the Python family treats
  the narrow "context died, process alive" window as a verified-alive refusal,
  where Node takes the disk path.

## Testing

The monorepo file owns the split principle and the counts table. Portal
structural tests are mocked unit tests in `__tests__/`, plus
`ship-manifest.test.ts` at the package root; per-backend contract tests
auto-skip without their engine. `run-contributed-suites.test.ts` runs the shared
contract, persistence, parity and quirks suites (builders in
`__tests__/helpers/`) against every discovered `user-backends/` backend, gated
by `CONTRIB_RUN=1`; `firefox-remote.test.ts` carries a live-container smoke test
gated by `FIREFOX_REMOTE_ENDPOINT`. Python bridge unit tests are pure-logic
pytest under `backends/python-base/tests/` (`npm run test:py-bridge`), including
a template contract that loads `contributed/camoufox-py/bridge.py` and pins its
flag declarations.

## Limits, invariants and debt

- **Console capture.** Both `-py` backends inherit the 500-entry console ring
  and dialog auto-dismissal from `PlaywrightBridge._setup_page_session()`. Every
  Python backend must subclass `PlaywrightBridge` to get session setup and RPC
  dispatch.
- **`AbortSignal` is not supported on the Python bridge.** The router passes
  `signal` unconditionally, with no capability check; the adapter accepts and
  silently ignores it.
- **Python reuses `BrowserContext`s across navigations.** `ensure_session()`
  returns the existing session (Chromium creates a fresh context per navigate),
  so in-process cookies survive without a save, but the router's `storageState`
  is ignored on re-navigate. Reuse stays within one profile — the router retires
  the context on a profile or backend switch.
- **Role-based locators only.** Always `getByRole()` via `buildLocator()`, with
  `.nth()` for duplicates — never XPath or CSS. `INTERACTIVE_ROLES` decides
  which roles get `@e` refs.
- **Screenshot.** JPEG at 80% quality, viewport constrained to 1280 px wide,
  returned as a data URI.
- **Truncation.** Snapshot limits live in the router; fetch
  (`COMPACT_FETCH_LIMIT` in `core/fetch-backend.ts`, plain `fetch()` +
  `node-html-parser` + `turndown`) spills to `/tmp/pi-lean-portal/fetch-*.md`;
  `browser-inspect` is capped by default (`maxChars=0` for full, `query` for
  case-insensitive substring on text, href and src). A truncated snapshot is
  written whole to `/tmp/pi-lean-portal/snapshot-*.txt` by
  `core/shared/snapshot-cache.ts`, last 2 per task, regardless of bot-detection
  status; I/O failure degrades to inline-only.
- **Element cache** (`core/shared/dom-extractor.ts`). `browser-inspect` requires
  `getElementCache()` and queries the parsed `Map<string, AriaCachedNode>`;
  `subtree=<role>` finds elements whose `parentRef` chain leads to a container
  with that role. `parentRef` is the nearest _interactive_ ancestor **at the
  immediately enclosing level**, so informational wrappers (`main`, `region`,
  `group`, `complementary`) create a gap and the wrapped element has none.
  `dialogDetected` is computed from that parsed cache (`role="dialog"` /
  `"alertdialog"`), so truncation cannot hide a dialog — unlike a string scan.
- **Guides have no builtin site content.** Everything is user-authored in
  `<agent dir>/pi-lean-portal/web-guides/`; a user file overrides a builtin by
  filename (a `bot-detection.md` shadows the builtin pattern). Output carries
  `updated` and `currentDate`.
- **Toggle specifics.** Co-activation, packaged defaults and the focus-mode
  guard are in the monorepo file. Portal-side: `SEARCH_TOOLSET_ID` in
  `browser-toggle.ts` is the only coupling to `pi-lean-search` (portal imports
  nothing from it), `refuseOnAllowlist` catches `AllowlistModeError` from
  `pi-tool-masking` **by `err.name`, never `instanceof`** (the shared registry
  may hand the toggle a different copy of the library), `/web learn` is off on a
  fresh session, and the agent never calls `web-learn` unprompted.
- **Command casing is deliberate.** Dispatch is case-strict — don't re-add
  keyword folding.
- **Install errors.** Backends tag executable-missing failures
  `errorKind: "not-installed"` on `NavigateResult`; `tools/browser-navigate.ts`
  keeps the generic message and adds a `/web install` notify (`INSTALL_HINT` in
  `core/plugin-api.ts`). Python backends never set the tag — their fix is a pip
  install.
- **Nav settle** (`core/shared/nav-settle.ts`). After click or press, a
  `framenavigated` listener plus a capped, error-swallowing `load`+`networkidle`
  wait runs before reading URL, title and snapshot; framework-agnostic via the
  `NavigationSettlePage` interface for testability.

## Debugging

`BROWSER_DEBUG=1` turns on structured `[browser]` stderr lines (navigate,
snapshot, click) in both `ChromiumPlugin` and the Python bridge:
`BROWSER_DEBUG=1 npx vitest run __tests__/chromium.test.ts`.
