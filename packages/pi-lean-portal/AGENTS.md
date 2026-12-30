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
- Profile persistence is framework-owned: plugins expose raw state through
  `exportStorageState(contextKey)`; disposal and navigate checkpoints call the
  shared `persistSessionState()` in `core/shared/storage-state.ts` with the
  owning record's policy. Plugins never read session records for saves.

## Router dispatch (`core/router.ts`)

Every tool call goes through the router. Invariants:

- **Strategy**: sticky `"auto"` targets the conversation's active backend when
  it is still enabled, otherwise the first enabled plugin; `"<name>"` picks that
  one.
- **Context identity and records**: the conversation's base taskId
  (`browser-NNN` via `core/shared/task-id.ts`) is tool/command-facing. Each live
  context is stored under a `contextKey = baseTaskId + "-" + hex(backendName)`
  (`core/shared/context-key.ts`), and plugins receive contextKeys as their task
  ids. `SessionManager` stores records by contextKey with an active pointer per
  conversation and exposes active-only and running (active + parked) views.
  Framework modules are the sole record writers; plugins return
  URL/title/newUrl/newTitle metadata through result contracts and report
  lifecycle events through the disconnect sink. Per-context disposal
  (`core/context-disposal.ts`) saves per policy, invokes plugin cleanup, clears
  snapshot/screenshot/dialog/console side state
  (`core/shared/context-side-state.ts`), and removes the record.
- **Navigation lifecycle** (`core/session-lifecycle.ts`): one coordinator owns
  URL navigation and URL-less resume, serialized per conversation. Same-profile
  backend switches park the prior record; a failed or blocked navigation closes
  only its target; abort leaves a pre-existing target intact and disposes a
  fresh target; activation flips only after validation. Profile changes dispose
  all conversation records through context-disposal. Non-navigate tools resolve
  only the active record and never auto-navigate.
- **Truncation** (compact, everywhere): a snapshot over the compact limit is
  cut, and a very large one collapses to a top slice plus a summary — the
  `COMPACT_SNAPSHOT_*` constants in `core/snapshot-output.ts` are the numbers;
  snapshot formatting, cache notices, dialog events, and dialog detection from
  the element cache live there. Compact snapshots and successful interactions
  with a non-empty snapshot end with `\nfingerprint:XXXXX` so a DOM change is
  detectable; full (`full: true`) and empty snapshots intentionally return raw
  text/dialog events without a fingerprint or cache notice.
- **Bot detection**: `botDetected && elementCount < 5` fails the navigate hard
  and closes the navigated target, leaving any other active/parked record
  untouched. Signal lists and failed-navigation error keywords live in
  `core/shared/browser-data.json`; `core/shared/bot-detection.ts` and
  `backends/python-base/pi_browser_bridge/bot_detection.py` both implement
  matching against that shared data.
- **Disconnect consumer**: `handlePluginDisconnect` (registered in
  `core/router.ts`) matches reports by pluginName and live-instance `origin`; an
  active record is marked crashed, while a non-active record is disposed through
  its plugin cleanup and side-state removal. Stale-origin reports are ignored.

## Profile resolution (`core/profile-resolution.ts`)

`resolveProfileTarget` is the one resolution, shared by navigate, resume, the
cookie commands and the footer — `resolveNavigateProfile` is navigate's entry
into it, and `gatherProfileTiers` is its single module-state read point. Tiers,
highest first: explicit `profile` tool param > conversation default
(`/web profile <name>`, or `none` / `session` to reset it) > the conversation's
record baseline (active record's profile, else a parked record's; a record with
no profile is an explicit `none` target) > `browser.defaultProfile` > `session`.

- **Agent-typed names are never lazy-created.** An explicit `profile` is
  agent-typed, a default is conversation-typed; a nonexistent agent-typed name
  fails with `errorKind: "profile-refusal"`, which `tools/browser-navigate.ts`
  renders as its own message rather than under `Failed to load page:`. Defaults
  _are_ materialized on first use; a mkdir failure warns and falls back to
  `session` / `none` per `piSessionId`.
- The refusal text is `formatProfileRefusal`: at most 10 existing names, the
  `/web profile create <name>` remedy, and a labelled `profile="session"` /
  `"none"` fallback last.
- **Profile name policy.** `sanitizeProfileName` is the single
  validation-wording owner: the regex is `^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$` (no
  leading `-`), and reserved names come from the neutral `core/web-words.ts`
  vocabulary shared with `web-spec.ts` (pinned to `reservedLiterals(webSpec)` by
  tests). Those exact messages surface from the profile handler warning, the
  `browser.defaultProfile` config-load warning (which then falls back to
  `session`), and the navigate refusal. The use-time reserved check folds case
  (`None`, `SESSION`) because pi-input's reserved words match exactly.
  Directories whose names fail validation stay on disk unaddressable — no
  migration or rename; `clear-all --confirm` clears valid profiles and reports
  the skipped invalid directories as failures.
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

- **Load, then save before reuse.** On `navigate()` the coordinator loads the
  profile's saved state and passes it as `options.storageState` for fresh
  contexts. Saving is framework-owned: before navigating a live same-profile
  context, the coordinator checkpoints through `persistContextStorageState()`
  (which calls `persistSessionState()` with the record's `persistState` gate and
  `plugin.exportStorageState()`), and `disposeContext()` saves before plugin
  cleanup unless `skipSave` is set. The Node base exports via
  `context.storageState()`; the Python adapter fetches `browser.getStorageState`
  over JSON-RPC. Plugins only close contexts in `cleanup()` and never read
  session records or write disk. Cookies set mid-session (consent, login)
  survive re-navigate, profile switches, and conversation end; saves are keyed
  to the record's profile name. A profile change retires every conversation
  record through disposal before the new state loads; a same-profile backend
  switch parks the prior context untouched.
- **Live-context authority.** Both backend families reuse a live context for its
  context key (`ensure_session()` / `getOrCreateContext()`) and ignore any
  preloaded `storageState` there; a closed page is recreated inside the
  preserved context with fresh page state. Profile identity and profile-change
  disposal are framework-owned: plugin navigate receives only a context key, an
  optional abort signal, and optional `storageState`, which applies only when a
  fresh context is created. A profile change disposes the old record and context
  before the plugin is called.
- **Atomic, best-effort concurrent.** `saveStorageState()` writes a temp file
  then renames, so no half-writes. Concurrent writers merge by cookie
  `name+domain+path` and localStorage `origin+name`, which is enough for two
  agents sharing a named profile — but best-effort: a save racing another
  writer's rename can still drop that writer's non-overlapping cookies or lower
  its freshly-raised `httpOnly` / `secure`. The import lift narrows that window
  in-process only; a concurrent process can still race it.

## Cookies (`browser-cookies.ts`, `cookies-*.ts`)

Flows live in `cookies-read.ts`, `cookies-clear.ts`, `cookies-remove.ts`, and
`cookies-import.ts`; the shared target, live-vs-disk, sweep, and corrupt-state
contract is canonical in `cookies-shared.ts`'s module header. Import/export
formats live in `core/shared/cookie-import.ts`; paste/file acquisition in
`core/shared/cookie-source.ts`.

Structured input: optional `remove`/`forget`/`import`/`export` payload slots
distinguish an omitted slot (`args[0] === undefined`) from a presented token
(`args[0] === ""`) — the latter is data (write error, non-file refusal, or
no-match notice) and never opens a picker or paste dialog. Cookie payload slots
have no completion suppliers.

| subcommand          | live jar                 | disk                 | refuses                                     |
| ------------------- | ------------------------ | -------------------- | ------------------------------------------- |
| `list`              | own session on target    | labelled fallback    | —                                           |
| `clear --confirm`   | swept, then replaced     | replaced, not merged | —                                           |
| `remove` / `forget` | swept through the filter | filtered write       | multi-match without a picker, corrupt state |
| `import`            | synced best-effort       | written last         | corrupt state, none-mode                    |
| `export`            | read                     | read                 | existing file, none-mode                    |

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
  unconditional (even the packaged default renders), the active/parked record
  baseline participates in resolution, `_session-*` never renders, and a refused
  target renders `none 👻`. The **state** component is the
  `sessionManager.getStatus({ profiles: false })` body with the per-profile
  grouping and bracket tag suppressed while counts and crash text remain.
- The dot is green in learn mode, accent otherwise.

(The `search` slot is owned by `pi-lean-search` — see that package's
`AGENTS.md`.)

## Backends (`backends/` vs `core/`)

- `backends/` — plugin implementations (`<name>/index.ts` or `<name>/bridge.py`)
  plus shared backend implementation directories (`playwright-base/`,
  `python-base/`, `python-adapter/`). `core/` — framework: plugin API, registry,
  config loader, router. `core/shared/` — used by both. Plugins and the router
  import `../../core/plugin-api.js` and `../../core/shared/*.js`.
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
- **`browser.init` RPC (protocol version 2).** After the `ping` handshake
  `backends/python-adapter/adapter.ts` sends one `browser.init` with
  `{config, protocolVersion: 2}` and requires `{ok: true, protocolVersion: 2}`;
  the bridge stores `self._plugin_config` and subclasses read
  `self.plugin_config.get("launch", {})`. The bridge rejects a wrong/missing
  protocol version or Python Playwright older than 1.64.1 with `PROTOCOL_ERROR`
  (`-32004`) before any browser work; until a successful init it accepts only
  `ping`, `browser.init`, `shutdown`, and EOF. A bridge that does not recognize
  `browser.init` fails with "bridge too old" (`-32601`), and the adapter kills
  the process on any handshake failure; it is re-sent after crash-recovery
  restarts.
- **`PYTHONPATH` injection.** `buildPythonPath()` in
  `backends/python-adapter/launch.ts` **appends** the package's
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
`firefox-py` keep the shipped behavior. The internal `_settle_budget_ms` tunable
and nav-settle timings take their defaults from the shared TS↔Python parity file
`core/shared/browser-data.json`; `_url_stability_settle` is a Python-only opt-in
quirk.

`browser.describeQuirks` reports only the 8 flags whose defaults live in
`core/shared/browser-data.json`; Python `_QUIRK_FLAGS`/class attributes derive
from that shared schema (pinned by
`backends/python-base/tests/test_browser_data.py`). The test-only
`describeQuirksOf()` helper in `__tests__/helpers/python-adapter-fixtures.ts`
normalizes the descriptor for the contributed-backend quirks suite; there is no
product-facing adapter method.

**Camoufox is the shipped, tested template**:
`contributed/camoufox-py/bridge.py` (repo only, not in the npm tarball) plus
`pin.json` pinning package, binary and playwright, with
`_check_pinned_version()` warning on drift at bridge start. It injects its
fingerprint at browser launch (`camoufox.AsyncNewBrowser`,
`main_world_eval=True`), so plain `browser.new_context()` is correct — do not
reintroduce a `NewContext`/context-factory path. `headless='virtual'` needs the
`xvfb` system package on Linux; true headless (the template's default) does not.
The bridge floor is Python Playwright `>=1.64.1`; the contributed Camoufox venv
keeps its exact `playwright==1.64.1` pin for binary compatibility.

## Engine parity notes

- **ARIA trees.** Playwright Firefox (Juggler) and Chromium (CDP) serialize the
  same YAML format, so `core/shared/accessibility-tree.ts` parses both — but the
  engines report different role sets and props for the same DOM. Contract tests
  therefore assert thresholds (`elementCount > 0`), never exact equality. The
  TypeScript parser and its Python mirror
  (`backends/python-base/pi_browser_bridge/accessibility.py`) are an identical
  single-pass algorithm — change both. A divergence that matters gets documented
  here rather than papered over.
- **User-Agent drift.** Both Node and Python Firefox probe the real UA at lazy
  init and cache it; the Python Firefox bridge keeps `rv:135.0` as a fallback
  when the probe fails. Update it in `backends/firefox-py/bridge.py` if the
  fallback drifts with Firefox releases.
- **`hasLiveContext` differs by family.** Node answers from in-process entry
  presence (a closed page with a surviving context is still live, since its next
  save can write the jar); Python answers at process level (entry plus live
  process). A cross-process page-liveness check would need an RPC, which the
  probe contract forbids. The observable difference: the Python family treats
  the narrow "context died, process alive" window as a verified-alive refusal,
  where Node takes the disk path.

## Testing

The monorepo file owns the split principle. Portal structural tests are mocked
unit tests in `__tests__/`, plus `ship-manifest.test.ts` at the package root;
per-backend contract tests auto-skip without their engine.
`run-contributed-suites.test.ts` runs the shared contract, persistence, parity
and quirks suites (builders in `__tests__/helpers/`) against every discovered
`user-backends/` backend, gated by `CONTRIB_RUN=1`; `firefox-remote.test.ts`
carries a live-container smoke test gated by `FIREFOX_REMOTE_ENDPOINT`. Python
bridge tests under `backends/python-base/tests/` (`npm run test:py-bridge`) are
async-await based without pytest-asyncio (via a `run_async` helper), share fake
Playwright objects in `tests/fakes.py`, include the Camoufox template contract,
and include live `test_live_async_bridge.py` cancellation/disconnect tests that
auto-skip without a browser (Chromium-only; Firefox/Camoufox quirk paths are
covered by the fake and contract suites). The adapter test mock
(`__tests__/helpers/mock-python-bridge.py`) subclasses the real
`PlaywrightBridge` over those fakes so adapter tests exercise real protocol
dispatch. The `playwright-floor` CI job runs the live tests against
`playwright==1.64.1`; the `miniwob` job runs them against the workspace lock
(1.65.x) and runs the shipped `-py` contract and persistence suites
(`chromium-py.test.ts`, `firefox-py.test.ts`,
`chromium-firefox-py-persistence.test.ts`).

## Limits, invariants and debt

- **Console capture.** Both `-py` backends inherit the 500-entry console ring
  and dialog auto-dismissal from `PlaywrightBridge._setup_page_session()`, which
  delegates to `page_session.setup_page_session()`. Every Python backend must
  subclass `PlaywrightBridge` to get session setup and RPC dispatch.
- **Python async bridge (protocol v2).** `PlaywrightBridge` runs every
  Playwright call on one `asyncio` loop via `async_playwright`; one daemon stdin
  reader thread posts parsed requests onto the loop, and transport writes use
  the stdout stream captured at import (with `sys.stdout` redirected to stderr).
  Requests for one task id run FIFO; different task ids run concurrently.
  `ping`, `browser.init`, `browser.cancel`, `browser.cleanup`, and
  `browser.describeQuirks` bypass the per-task gate (cleanup drains and cancels
  its task's in-flight requests first). `shutdown` is handled inline by the main
  loop and cancels outstanding requests before teardown. Python-side modules
  split by concern: `protocol_runtime.py` owns the JSON-RPC dispatch table,
  per-task execution gates, cancellation, cleanup, and shutdown; `transport.py`
  owns wire framing, request validation, and response/error builders;
  `playwright_base.py` owns session/context and browser operations,
  `browser_lifecycle.py` owns the browser process lifecycle state machine,
  `evaluate.py` owns evaluation/CSP read-only helpers, `page_session.py` owns
  per-page console/dialog capture, and `navigation_settle.py` owns navigation
  waiting/retry. Browser startup is single-flight and teardown is
  quiescence-gated; unexpected browser disconnects emit one id-less
  `browser.event` notification (`browserId`) and clear the bridge's session
  state. The adapter maps browser events and process exits to
  `reportPluginDisconnect` using its `origin`/`browserId` identity; the router's
  `handlePluginDisconnect` consumes and applies those reports against records by
  `contextKey`/origin. On the TypeScript side,
  `backends/python-adapter/jsonrpc-connection.ts` owns the subprocess, JSON-RPC
  transport (framing, pending requests/timers, stderr, exit/kill), and
  single-flight managed startup; `backends/python-adapter/handshake.ts` owns the
  browser handshake policy (`ping`/`browser.init` validation), `adapter.ts` owns
  `BrowserPlugin` orchestration, with plugin-local page/cache state in
  `backends/python-adapter/context-registry.ts`, wire result mappers in
  `backends/python-adapter/results.ts`, cancellation orchestration in
  `backends/python-adapter/cancellable-rpc.ts`, and spawn-spec/env assembly in
  `backends/python-adapter/launch.ts`. The handshake is injected into the
  connection as a callback so the transport stays protocol-agnostic.
- **Node/Python metadata and disconnect parity.** Both families return live
  snapshot `url`/`title` and classify snapshot failures as
  `page-closed`/`context-gone`; interaction results carry `newUrl`/`newTitle`;
  navigate carries the live-instance `origin`, and browser/bridge disconnects
  report through `reportPluginDisconnect` with contextKeys and origin. Plugins
  never write session records — the framework applies metadata and lifecycle
  state.
- **Python Playwright floor.** The bridge handshake requires
  `playwright>=1.64.1` (reads `playwright._repo_version.version_tuple`, falls
  back to `importlib.metadata`); older synchronous bridges are not supported.
- **`AbortSignal` on the Python bridge.** `navigate` wires the signal to
  `browser.cancel`, which returns `{cancelled: bool}` immediately and never
  spawns a process; the cancelled request's own response is the sole completion
  channel (a failed navigate result with `errorKind: "cancelled"` and
  `sessionLive`/`browserId` written after cleanup; non-navigate cancellations
  still return `-32003`). At the backend layer, cancelling a navigation leaves a
  pre-existing context alive and closes contexts created by the cancelled
  request. The router queue owns abort rollback: pre-existing target contexts
  survive, fresh targets are disposed, and the active pointer is deferred until
  validation. Non-navigation commands remain non-cancellable from the router
  layer.
- **Only `navigate` spawns the Python bridge for session work.** Every other
  session-scoped adapter call uses the live process directly and fails/no-ops
  without one (`snapshot` returns `context-gone`; `cleanup` clears local state;
  `exportStorageState` returns undefined). The test-only `describeQuirksOf()`
  helper also starts and handshakes the bridge to read `browser.describeQuirks`
  without launching a browser.
- **Role-based locators only.** Node builds locators with `buildLocator()`,
  Python with `build_locator_args()` + `page.get_by_role()` — always
  `getByRole()`/`get_by_role()`, with `.nth()` for duplicates, never XPath or
  CSS. `INTERACTIVE_ROLES` decides which roles get `@e` refs.
- **Screenshot.** JPEG at 80% quality, viewport constrained to 1280 px wide,
  returned as a data URI.
- **Truncation.** Snapshot limits and presentation live in
  `core/snapshot-output.ts`; fetch (`COMPACT_FETCH_LIMIT` in
  `core/fetch-backend.ts`, plain `fetch()` + `node-html-parser` + `turndown`)
  spills to `/tmp/pi-lean-portal/fetch-*.md`; `browser-inspect` is capped by
  default (`maxChars=0` for full, `query` for case-insensitive substring on
  text, href and src). A truncated snapshot is written whole to
  `/tmp/pi-lean-portal/snapshot-*.txt` by `core/shared/snapshot-cache.ts`, last
  2 per context key, regardless of bot-detection status; I/O failure degrades to
  inline-only.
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
  `web-command.ts` is the only coupling to `pi-lean-search` (portal imports
  nothing from it), `refuseOnAllowlist` catches `AllowlistModeError` from
  `pi-tool-masking` **by `err.name`, never `instanceof`** (the shared registry
  may hand the toggle a different copy of the library), `/web learn` is off on a
  fresh session, and the agent never calls `web-learn` unprompted.
- **Command routing.** The `/web` tree is a `pi-input` spec
  (`core/web-spec.ts`): the handler map composes in `web-command.ts` over the
  package-root command modules, with completions in `core/web-completions.ts`.
  Parsing, help, refusals, and the case-strict policy belong to pi-input; this
  package owns handler copy, non-run route notifications (`renderRoute`; portal
  wording for `reserved` errors), and the use-time reserved-name check for
  programmatic/default callers.
- **Install errors.** Backends tag executable-missing failures
  `errorKind: "not-installed"` on `NavigateResult`; `tools/browser-navigate.ts`
  keeps the generic message and adds a `/web install` notify (`INSTALL_HINT` in
  `core/plugin-api.ts`). The install command takes combinable bool flags
  `--chromium` / `--firefox` (selected engines pass to one spawn in declared
  order; neither opens the dialog/manual path). Python backends never set the
  tag — their fix is a pip install.
- **Nav settle** (`core/shared/nav-settle.ts`). After click or press, a
  `framenavigated` listener plus a capped, error-swallowing `load`+`networkidle`
  wait runs before reading URL, title and snapshot; framework-agnostic via the
  `NavigationSettlePage` interface for testability.

## Debugging

`BROWSER_DEBUG=1` turns on structured `[browser]` stderr lines (navigate,
snapshot, click) in both `ChromiumPlugin` and the Python bridge:
`BROWSER_DEBUG=1 npx vitest run __tests__/chromium.test.ts`.
