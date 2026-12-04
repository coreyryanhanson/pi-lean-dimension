# AGENTS.md — pi-lean-portal (package)

> Portal package of the [pi-lean-dimension](../../AGENTS.md) monorepo.
>
> **This file is additive only.** It covers portal internals not obvious from
> the monorepo overview. For the suite overview, install matrix, full
> directory layout, dev commands (`npm test`, `npm run test:ci`, release
> scripts), registered tools/commands summary, toggle-state persistence,
> testing split principle + summary table, MiniWoB integration, CI pipeline,
> and TypeScript quirks, see [`../../AGENTS.md`](../../AGENTS.md).
>
> Entry point: `index.ts` — imports & registers tool definitions + lifecycle,
> calls `initBrowserToggle(pi)`.

## `BrowserPlugin` interface (`core/plugin-api.ts`)

19 methods (18 required + 1 optional):

```
init?(config)       — optional, called once at startup
cleanupAll()        — shutdown all
hasLiveContext(taskId) — sync probe: live context in this plugin's process state
navigate            — main navigation
snapshot            — accessibility tree
click, type, scroll, goBack, press
screenshot          — JPEG data URI
getConsoleMessages, clearConsole
evaluate            — JS eval in page
getElementCache     — for browser-inspect
cleanup(taskId)     — teardown one session
getCookies, addCookies, clearCookies  — cookie operations
```

The 12 registered tools map to 12 tool-facing plugin methods. The cookie methods (`getCookies`, `addCookies`, `clearCookies`) are command-handler-facing — `/web cookies` calls them on the owning plugin directly, never through the router (whose session resolution can launch a browser); profile persistence flows through the shared `persistSessionState()` helper in `core/shared/storage-state.ts`. Element cache access (`getElementCache`) is used internally by `browser-inspect`. The lifecycle methods (`init`, `cleanupAll`) are framework-facing. Total interface: 19 methods (18 required + 1 optional).

Capabilities (`PluginCapabilities`) advertise quirks. The router checks them at dispatch time.

## Status Bar (`browser` slot)

Portal manages the `browser` status bar slot via a single renderer, `updateFooterStatus` in `core/footer-status.ts` (also invoked from `browser-toggle.ts` on toolset change/restore events and from the `/web profile` conversation-default setter):

- `○ web off` — browser tools disabled (no profile component)
- `● <profile component> <state component>` — browser tools enabled:
  - **Profile component** (rendered dim): the resolved target profile via the shared `resolveProfileTarget` (`core/profile-resolution.ts` — the same resolution navigate and the cookie commands use). Renders as the literal `session 📋` / `none 👻` / `<name> 👤` (named values truncated to 24 characters with `…`); the glyph trails the token as the divider between the two components. Presence is unconditional — even the packaged default renders. Session records are never consulted, and `_session-*` internals never render; a refused target (invalid or foreign `_session-*` name, or a `session` target whose pi session id is unresolvable) renders as `none 👻`, since the next command would act on nothing.
  - **State component**: the profile-free `sessionManager.getStatus({ profiles: false })` body — `idle`, `N crashed`, `PW: example.com` (plugin symbol + domain, no profile tag), or `2 active (PW)` / `2 crashed` multi-session forms; the single-session bracket tag and the multi-session per-profile grouping are suppressed while counts/crash text are kept.
- The dot is success/green when learn mode is enabled, accent/blue otherwise

(The `search` slot is owned by `pi-lean-search`; see that package's `AGENTS.md`.)

## Browser launch hook

The shipped backends launch their browser directly and drive
their own page — there is no post-launch hook for third-party subclasses (see
[`docs/decisions/miniwob-and-host-setup.md`](../../docs/decisions/miniwob-and-host-setup.md)).
External attach exists as two opt-in backends: `chromium-remote`
(`backends/chromium-remote/`, CDP) and `firefox-remote`
(`backends/firefox-remote/`, Playwright connect — CDP is Chromium-only),
sharing attach logic in `backends/playwright-base/remote-attach.ts`; they
normally target the visual-browsing container under `docker/remote-browser/`
(repo-only recipes, not shipped). The plugin is always the client — it
attaches to a browser someone else started; the portal never serves its own
browser to an external client. Registration is opt-in via
`browser.plugins[]` with `config.endpoint` (see the portal README's
configuration section).

## Stealth backends (user-managed)

Stealth backends are **user-installed plugins** that drive
patched/fingerprint-managed browser binaries (e.g. Camoufox) for sites
that block the shipped Chromium/Firefox. They are never shipped in the
npm tarball and the extension never downloads or executes them
automatically — there is no plugin marketplace. For the install flow
and the choosing decision, see
[`contributed/README.md`](contributed/README.md) and
[`contributed/CHOOSING.md`](contributed/CHOOSING.md).

### Deployment: user-writable data tree, not the npm tarball

Stealth backends live under the user-writable data tree:

```
~/.pi/agent/pi-lean-portal/
├── web-guides/              (existing)
├── browser-state/           (existing)
└── user-backends/           ← stealth backends go here
    └── camoufox-py/
        ├── bridge.py        (user copies from contributed/)
        └── .venv/           (user-created: engine pip pkg + playwright)
```

This is **trusted user code** — the user wrote or audited the bridge,
created the venv, and fetched the binary. The extension spawns it as a
subprocess; it never auto-downloads stealth backends. `user-backends/`
is a **different tree from any in-repo test fixtures** (which live
gitignored under `bench/miniwob/fixtures/` for the evaluation
harness). The `~/.pi/agent/pi-lean-portal/user-backends/` tree is what
the pi agent's production `detectPluginType` reads at runtime.

Stealth backends are **never in the default fallback list**. When
`browser.plugins` is absent, only the two launch backends
(`chromium`, `firefox`) are loaded — the `-py` parity backends and the
remote-attach backends are opt-in via `browser.plugins[]`. A
fresh install must not emit validation errors for plugins the user
never asked for. Tested in `__tests__/plugin-config-browser.test.ts`.

### Plugin config entries

`browser.plugins` (in `~/.pi/agent/settings.json`, merged with `.pi/settings.json`) is an array of `{name, dir, enabled, config}`. `dir` maps to `backends/<dir>/`; the entry point is auto-detected (`index.ts` = Node, `bridge.py` = Python). Default config: chromium + firefox enabled; everything else (`-py` parity, remote-attach, stealth) is opt-in.

### Discovery: multi-root, absolute short-circuit

`detectPluginType(dir, roots)` (in `core/plugin-config.ts`) resolves
`dir` in order:

1. **Absolute path** — used directly (dev/power-user escape hatch).
2. **`DEFAULT_BACKEND_ROOTS[0]`** = package `backends/` (shipped
   backends).
3. **`DEFAULT_BACKEND_ROOTS[1]`** = `USER_BACKENDS_DIR` (user stealth).

First root with an unambiguous entry point (`index.ts` XOR `bridge.py`)
wins. Missing from all roots throws an error naming every root
searched. Tested in `__tests__/plugin-loading.test.ts`.

The `pythonPath` in `config` must be **absolute** — a relative
`pythonPath` is not resolved against `USER_BACKENDS_DIR` (that nicety
is intentionally out of scope). Point it at
`<user-backends>/<name>-py/.venv/bin/python`.

### Config channel: `browser.init` RPC

After the `ping` handshake, `python-adapter.ts` sends a single
`browser.init` RPC with `{ config: <user config dict> }`. The bridge
stores it as `self._plugin_config`; subclasses read
`self.plugin_config.get("launch", {})`. A bridge that does not
recognize `browser.init` rejects with a "bridge too old" message so
upgrades fail loudly. Re-sent after crash-recovery restarts. Tested in
`__tests__/python-adapter.test.ts` ("browser.init RPC").

### Importability: `PYTHONPATH` injection

`python-adapter.ts` `_buildPythonPath()` appends the package's
`backends/python-base/` to any existing `PYTHONPATH` in the spawn env,
so a user bridge in its own venv can
`from pi_browser_bridge.playwright_base import PlaywrightBridge`
without a `pip install` of `pi-browser-bridge` (which is not on PyPI).
Append (not prepend) so the editable install in `python-base/.venv`
keeps precedence for the shipped `chromium-py` / `firefox-py` bridges.
Tested in `__tests__/python-adapter.test.ts` ("PYTHONPATH injection").

### Quirks schema (`PlaywrightBridge` class attrs)

The contract for a stealth backend is a set of class attributes on
`PlaywrightBridge` in
`backends/python-base/pi_browser_bridge/playwright_base.py`. Set them
as class attributes on your subclass:

| Flag | Default | Effect when set |
|------|---------|-----------------|
| `_fingerprint_managed_context` | `False` | `create_browser_context()` skips hardcoded `viewport`/`user_agent`; lets the fingerprint package set them. |
| `_eval_prefix` | `""` | Prepended to every `page.evaluate` expression in `do_evaluate` (e.g. Camoufox's `"mw:"` routes writes to the main world). |
| `_scroll_via_wheel` | `False` | `do_scroll` uses `page.mouse.wheel` instead of `page.evaluate("window.scrollBy")`. Binary-dependent: legacy Camoufox (``135.0.1-beta.24``) needed `True`; ``152.0.4-beta.27``/``.28`` needed `False` (wheel no-op'd); on ``159.0-beta.43`` **both** paths work, so it is a preference — Camoufox keeps the default `False`. |
| `_skip_default_viewport` | `False` | Skips Playwright's `Browser.setDefaultViewport` CDP call. The Camoufox `isMobile` rejection this existed for is fixed in ``159.0-beta.43`` — kept for other/legacy stealth engines. |
| `_skip_networkidle` | `False` | Nav-settle uses `load` instead of `networkidle` (older patched binaries didn't fire `networkidle` reliably / could deadlock; fixed in Camoufox ``159.0-beta.43`` — kept for other/legacy engines). |
| `_wrap_mw_eval_in_eval` | `False` | `do_evaluate` rewrites the expression as `eval(<JSON-string of expression>)` before prepending `_eval_prefix`, so multi-statement scripts survive main-world wrappers that only accept a single expression (legacy Camoufox binaries up to ``152.0.4-beta.28``). A harmless no-op where `mw:` scripts evaluate verbatim, so the Camoufox bridge keeps it set defensively. |
| `_retry_context_destroyed` | `False` | `do_evaluate` recovers one transient ``Execution context was destroyed`` error — a challenge-page settle-navigate that destroys the eval context between snapshot and the next eval — with `wait_for_load_state("load")` + a 100 ms settle beat + one retry. Camoufox sets it (the race still exists on ``159.0-beta.43``). |
| `_settle_budget_ms` | `400` | Poll budget (ms) for `_wait_for_navigation_settle` when no `framenavigated` event fires. Stealth backends with high Juggler event latency (e.g. Camoufox) override to 2000. |
| `_url_stability_settle` | `False` | When True, the no-nav poll confirms URL is stable at a new value for 150 ms before exiting, rather than a fixed budget. |
| `_csp_safe_readonly_via_init_script` | `False` | `do_evaluate(read_only=True)` (the EXTRACTOR_SCRIPT) reads its JSON result from a `<meta id="__pi-extract">` tag that `create_browser_context` registers as a `context.add_init_script` (isolated world, CSP-free) at `DOMContentLoaded`, instead of `page.evaluate`. For patched-Firefox stealth binaries that route `page.evaluate` through `eval()` in the page's main world (CSP-subject) — Camoufox is NOT affected (its binary keeps Juggler's CSP-free isolated-world). The adapter plumbs the script via the `browser.init` config key `readOnlyExtractorScript`. Stale across SPA route changes (no new load) — fine for navigate→inspect. |

All flags default off → `chromium-py` / `firefox-py` behavior is
bit-identical to a pre-stealth install. Camoufox injects the
fingerprint at **browser launch** via `camoufox.NewBrowser`,
so standard `browser.new_context()` with
`_fingerprint_managed_context = True` is correct — do not
re-attempt `NewContext`.

The `browser.describeQuirks` RPC reports a subset of these flags; its
response is built from the `_QUIRK_FLAGS` registry in
`playwright_base.py` — a new descriptor-visible flag is registered
there and mirrored in the TypeScript `QuirksDescriptor` normalizer
(`python-adapter.ts`).

### Camoufox: the shipped example template

Camoufox is the **shipped, tested template** — a reference `bridge.py`
lives at `contributed/camoufox-py/` (source repo only; **not in the
npm tarball** because `docs/` is excluded from `package.json` `files`).
Pointer:
`packages/pi-lean-portal/contributed/camoufox-py/bridge.py`.
Generic test suites (contract + persistence + MiniWoB parity + quirks
introspection) run via the discovery runner at
`__tests__/run-contributed-suites.test.ts`, which auto-discovers
any `<name>-py/` user backend at runtime — there is no per-backend
contract file for Camoufox. Backend-specific behavioural tests
(beyond the quirks flags) are optional hand-authored files under
`__tests__/contributed/<name>-py/`

## Router (`core/router.ts`)

All tool calls dispatch through the router. Key responsibilities:

- **Strategy resolution**: `PluginRegistry.resolveStrategy("auto")` → first enabled plugin; `"<name>"` → named plugin
- **Session lifecycle**: per-taskId sessions created on first navigate, cleaned up on shutdown. Sessions survive `/reload`, `/resume`, `/fork` via `lastNav` recovery.
- **Compact truncation**: `< 2800 chars` raw → cut at ~2500; `> 8000 chars` → preserve top ~2000
- **Bot-detection**: when `botDetected && elementCount < 5`, navigate fails hard. Full (untruncated) content passes through for human judgment.
- **All interaction results have fingerprint appended**: `\nfingerprint:XXXXX` for DOM-change detection
- **Auto-recovery**: crashed sessions are detected and re-navigated to the last URL
- **Stale @e ref handling**: if a session was just auto-created, interaction tools return a fresh snapshot instead of performing the action
- **Profile-aware session creation and persistence**:
  - On `navigate()`, the router loads the profile's saved state from disk and passes it as `options.storageState` to the plugin (save/re-navigate semantics and the Chromium in-memory fallback are described in "Profile & Cookie persistence" below).
  - The router also loads storage state in `requireInteractiveSession()` when restoring from `lastNav.profileName`.
  - **Profile existence enforcement** (named-profile branch of `navigate`): the router calls `resolveNavigateProfile` in `core/profile-resolution.ts`, which resolves the tiers (`profile` explicit tool param > `conversationDefault` (from `/web profile <name>`) > the settings default (`browser.defaultProfile`)) and the profile mode in one step (`resolveProfileTarget`, pure — the tiers are assembled by `gatherProfileTiers`, the one module-state read point shared by navigate, the cookie commands, and the footer). The missing-name policy is derived: an explicit `profile` is `"agent"` and a default is `"conversation"`. A nonexistent agent-typed name fails with a `navFailure` tagged `errorKind: "profile-refusal"` — agent-typed names are never lazy-created (typo protection; the refusal text is `formatProfileRefusal`: existing names capped at 10, the `/web profile create <name>` remedy, and a labelled `profile="session"`/`"none"` fallback last). Defaults are materialized on first use (mkdir failure → warn + fall back to `session`/`none` per `piSessionId`). An explicit `_session-*` name is refused unless it is exactly the conversation's own (`sessionProfileName(piSessionId)`) — foreign `_session-*` names would adopt another conversation's cookies. All user-facing paths refuse session names: name-taking `/web profile` subcommands (via `sanitizeOrNotify`) and a settings `browser.defaultProfile` naming one (rejected at config load with a warning; falls back to `session`). What creates or keeps a profile directory is described in the "Profile & Cookie persistence" section below.

## Profile & Cookie persistence

- **Storage state** is persisted to `~/.pi/agent/pi-lean-portal/browser-state/<profile-name>/storage-state.json` via `core/shared/storage-state.ts`. The `PI_PORTAL_PROFILE_DIR` env var relocates that entire profile tree (used for test isolation); overriding it in production orphans existing saved state.
- **Save-before-renavigate**: both Chromium and Python plugins call `_persistState()` before closing/reusing a context with a persistent profile, so cookies set during a session (e.g. consent dialogs, login) survive `browser-navigate` re-calls, crash recovery, `/reload`, and `/resume`. Saves are keyed to the profile that created the context — the router passes `profile` in the navigate options and both backends record it on their per-task entry — not to the live session record. On a profile or backend switch the router retires the old context (persist-then-close via `cleanup()` on the plugin that owns it) *before* flipping the session, so the old context's cookies land in their own profile and the new profile's state loads into a fresh context. **In-memory fallback** (Chromium): `_persistState()` returns the raw state it just saved; on a re-navigate whose target is the context's owning profile, the plugin prefers that just-saved state over the router's pre-navigate disk read (falling back to the preload if the save failed), so cookies survive the very next re-navigate even when no disk copy existed before.
- **Atomic writes + best-effort concurrency** (`storage-state.ts`): `saveStorageState()` writes a temp file then renames atomically, preventing half-write races. Concurrent writers merge at the cookie level (`name+domain+path` key) and localStorage level (`origin+name` key), so two agents sharing a named profile usually merge cleanly — but the merge is best-effort: a save whose read raced another writer's rename can still drop that writer's non-overlapping cookies or lower its freshly-raised `httpOnly`/`secure` attributes (the import path's lift closes the in-process window only — a concurrent process can still race it).
- **Session profiles** (`profile="session"`, the default) are scoped to one pi conversation under `_session-<piSessionId>`. **Named profiles** (`profile="shopping"`, `profile="work"`) are shared across conversations and agents. Conversation-scoped default set via `/web profile <name>` (or `/web profile none` / `/web profile session`), survives `/reload`/`/resume`.
- **Profile dirs are the existence marker**: a named-profile dir is created only deliberately — `/web profile create <name>`, first use of a settings/conversation default (materialized via `ensureProfileDir()`), or session-profile save time — and `deleteStorageState()` (backing `/web profile clear`) keeps the directory, so an on-disk named-profile dir implies deliberate creation. The existence check is `profileExists(name)` in `core/shared/storage-state.ts`, which matches exact directory names via `listNamedProfiles()` — acceptance agrees with `/web profile list`, and a case-only mismatch like `Shopping` for `shopping` is refused on any filesystem; symlinked profile dirs are likewise invisible/refused.
- **Profile removal is explicit**: `/web profile delete <name>` (full dir + saved state; refuses `_session-*`; resets a matching conversation default to `"session"`), `/web profile clear <name>` / `clear-all --confirm` (saved state only, directory kept), or `pruneStaleSessionProfiles()` (session GC, its own direct `rmSync`). `prune` does not sweep: a session profile with a live session is not stale by definition.
- **Destructive profile writes sweep first**: the destructive profile writes sweep live jars on the profile before touching disk, via `clearProfileState(profileName, { mode })` in `core/live-jars.ts` — the one shared sweep-then-write lifecycle (`cookies clear --confirm` passes `mode: "cookies"`, keeping origins/localStorage on disk; `profile clear`/`clear-all` pass `mode: "all"`, unlinking the saved state file). The cookie commands' own-session dispatch stays handler-side; the helper owns ordering and the write result, and handlers render failures instead of claiming success. The sweep warns that swept sessions still hold localStorage, which their next save restores (shortcut: no localStorage clearing exists on `BrowserPlugin` yet). A session whose plugin is no longer registered is `unreachable`, not failed: its jar cannot be called and so cannot save again, meaning it can neither revive a clear nor clobber an import — reported neutrally via the shared `unreachableJarNotice`, never as a ⚠. The lifecycle also takes an optional command-layer `filter` over a cookie's `name`/`domain`/`path` and an `onCorrupt: "repair" | "refuse"` policy (default `repair`, so the `clear` paths repair corrupt state in place; the curated `remove`/`forget` removals pass both — in refuse mode a corrupt write is reported, never repaired).
- **Navigate refusal**: `tools/browser-navigate.ts` renders `errorKind: "profile-refusal"` results as their own message — not under the generic `Failed to load page:` prefix.
- **Install-error tagging**: backends tag executable-missing failures with `errorKind: "not-installed"` (on `NavigateResult`); `tools/browser-navigate.ts` keeps the generic failure message but additionally fires a `/web install` notify. Python backends never set the tag (their missing-wheel hint is a pip fix `/web install` cannot perform). The hint string is the shared `INSTALL_HINT` constant in `core/plugin-api.ts`.
- **Cookie operations** (`getCookies`, `addCookies`, `clearCookies`) delegate to the browser plugin's Playwright `context.cookies()` / `context.clearCookies()`. Every `/web cookies` subcommand targets the **resolved profile** — conversation default > settings default (`browser.defaultProfile`), the same resolution a default-driven navigate uses, with no live-session tier: the running session's profile never overrides the target.
- **Live-vs-disk dispatch**: `list`/`clear` act on the live jar only when this conversation's own session record holds a running, non-crashed context whose `profileName` matches the target and whose plugin is still registered and passes the synchronous `hasLiveContext(taskId)` probe (a plain field read on both Node and Python backends; no RPC, so it cannot respawn a dead bridge or launch a browser); otherwise they act on the target's saved state on disk, labeled as such. All live calls go straight to the owning plugin — never through the router, whose `requireInteractiveSession` would auto-create and navigate — so a cookie command cannot launch a browser by construction. `list` reads the saved state with a profile-naming staleness label (missing file lists empty, corrupt warns and shows nothing) and its live failures degrade to the labeled saved state with no classification.
- **`clear --confirm`** empties the target's cookie set wherever it lives and **persists**: the saved cookie set is replaced, not union-merged (`removeSavedCookies` in `core/shared/storage-state.ts`; revival rationale in `clearSavedCookies`), and every *other* running session's jar on the target is swept before the disk write — other conversations' included, best-effort. Sweep and import sync share the `forEachLiveSession`/`stillOnProfile` traversal in `core/live-jars.ts`, which visits *running* sessions (`getRunningSessions()`, not the display filter — a record whose first navigation has not resolved yet is still reached) and skips a session the `hasLiveContext` probe verifies dead (a probe-dead bridge holds no jar; calling through it would respawn the bridge only to fail). A clear live-call failure is classified by re-running the probe: verified-dead → disk path, verified-alive → refusal with nothing modified. A corrupt saved state is overwritten with a valid empty state (the clear is the repair — `import` and the curated `remove`/`forget` refuse over corrupt state instead); a missing saved-state file is a reported no-op that does not re-materialize the profile directory.
- **`remove` / `forget` curate the target's cookies** (`browser-cookies.ts`, with the curation policy in `cookie-curate.ts` and the `cookie-picker.ts` TUI component):
  - **Argument forms**: `remove <name> --confirm` removes the single case-sensitive name match (a multi-match refuses toward the TUI picker); `forget <domain> --confirm` removes every dot-blind domain match (`example.com` and `.example.com` are one bucket; subdomains never cascade) — refusals name the match count and the remedy.
  - **Picker**: a multi-match `remove` disambiguates through the TUI picker (opened pre-filtered to the matches; the checked subset — membership over `cookieKey()` triples — is what gets removed, never the whole name-match set); non-TUI modes refuse listing the matching domains. The no-argument forms open purpose-built multi-select pickers (`CookiePickerComponent` via `ctx.ui.custom`, modeled on the /tbox group editor rather than pi-tui's `SelectList`, whose `setFilter` is prefix-only and resets the selection: fuzzy filter over the row's match fields, Esc clears a non-empty filter first, Ctrl+A/Ctrl+X over the filtered rows) ending in an always-visible commit row that is the operation's confirmation — a picker operation never also demands `--confirm`.
  - **Read source & corrupt policy**: picker rows come from the same pre-dialog read `list` uses (live jar, else saved store; a failed live read re-runs the liveness probe — verified-alive refuses, verified-dead proceeds on the saved store). Removals run through the shared destructive-write lifecycle with the command-layer filter and `onCorrupt: "refuse"`: the corrupt preflight fires before any jar is touched or a picker opens, and `clear` remains the only repairer.
  - **Sweep outcomes**: the sweep's per-session outcomes distinguish `removed`/`partial`/`failed` — `partial`/`failed` escalate the completion to a ⚠ stale-jar warning while `unreachable` sessions get the neutral notice; a verified-alive own-jar mid-batch failure aborts with the saved-store write skipped (partial report), verified-dead proceeds to disk.
- **`/web cookies export [file]`** (`serializeCookiesTxt` in `core/shared/cookie-import.ts`, the inverse of the parser) writes the target's cookies as a Netscape cookies.txt file — the same read path as `list` (`readCookieView`: live jar when this conversation's own session runs on the target, else the saved state on disk, with the none-mode live jar served and the none-mode refusal otherwise). Without a file argument the text renders in a notify block for copy-out; with one, the path follows import's rules (`~/` expansion, session-cwd-relative) and an existing file is refused — export never overwrites and never mkdirs. `sameSite` has no field in the format and is dropped; cookies the format cannot represent (no domain, control characters, expiry past the engine cap) are omitted and counted in the output. Export only reads — nothing is persisted to the profile.
- **`/web cookies import [file]`** (Netscape cookies.txt, `core/shared/cookie-import.ts`) syncs matching live sessions through the plugin directly and persists through `saveStorageState` last, so the import's write is the final one; the sync is best-effort and re-checks each session's `profileName` after every await. Imported cookies never lower an existing `httpOnly`/`secure` on collision (`liftSecurityAttributes`, dot-blind lift key); the lift is import-scoped by design — backend saves stay jar-authoritative — and an unreadable `storage-state.json` refuses the import instead of being overwritten. Paste mode (no file argument) is TUI-only with the same warn-and-import policy and is lossy at the editor boundary — trailing spaces are stripped by the editor's submit trim, so file mode is the exact path for such values; a large paste (over 10 lines or over 1000 chars) renders as an atomic `[paste #N +M lines]` / `[paste #N M chars]` marker (the submit expands it), the Ctrl+G external-editor path passes the marker through, and a dialog disposed by `resetExtensionUI()` (`/reload`, session invalidation) leaves the handler's `editor()` promise pending until session end (upstream pi-tui behaviors, documented not worked around).
- **Output naming & none-mode**: cookie-command output names the profile it acted on through `getProfileLabel` (`📋 session`, never the raw `_session-*` name) and never adds a mismatch warning for a live session on another profile — the navigate output's `Profile:` line (which names the profile that navigate placed the session on) and `/web status` are the visibility channels for that divergence; the status bar names the target only. None-mode targets: `import` refuses; `list`/`clear` serve a live none-mode session's ephemeral jar with nothing persisted and refuse otherwise — as do `remove`/`forget` in both the argument and picker forms (acting on the jar; no lifecycle call, nothing persisted). A failed live none-mode call on a verified-alive context reports the failure instead of the refusal (the same `liveFailureNotice` the named path uses); verified-dead falls through to the refusal.

For the in-memory fallback, re-navigate semantics, and the Chromium vs Python context-reuse difference, see **Known Constraints & Debt** below.

## Guides (`core/guides.ts`)

4 builtin pattern guides (`bot-detection`, `cookie-consent`, `pagination`, `search`). Site guides are user-authored — place a `.md` file with YAML frontmatter in `~/.pi/agent/pi-lean-portal/web-guides/` — and auto-register via their `domains` field. Caches invalidate on `web-learn` calls. Guides surface via an applicable-guide footer and badge; all matching guides are shown together — within a category, `kind:"api"` guides order before `kind:"web"` (host-first: API access is cheaper/lower-context than browsing), but both always surface with no suppression.

**Peer-package guide providers (portal-owned receiving contract).** `index.ts` exposes `globalThis.__piLeanPortalRegisterGuideProvider` = `registerGuideProvider` (from `core/guides.ts`). A co-installed peer (currently `pi-lean-host`) calls it once at load to register a provider that returns a fresh `Record<string, Guide>` snapshot on every `getGuideContent()` call. Provider output merges **below** user guides and **above** builtins; a throwing provider is skipped so one bad peer can't block the store. Peer guides carry `kind: "web" | "api"` (omitted = `web`) — the field is a presentation/ordering hint only; **no recipe-structured data crosses the boundary** (`apiHost`/`operations`/`pagination`/`auth` are stripped on the peer's side before it ever reaches portal). api-kind peer guides are namespaced under the key `api:<shortName>` so a same-named user web guide can't collide with them (a domain may have both a web guide and one or more api guides, all discoverable). In `formatGuideFooter`, api-kind guides route to the peer's tool — `api-guide({domain, guide})` — instead of `web-guide`; the `domain` field on `ApplicableGuide` is the guide's declared domain (so routing resolves by exact domain, not the navigated `www.` hostname). Portal never imports the peer; the projection is a runtime feature-detect from the peer's side. See `packages/pi-lean-host/AGENTS.md` for the sending-side projection.

**Domain matching.** `resolveApplicableGuides` matches a guide's declared domain against the exact hostname **or any subdomain of it** (`example.com` covers `www.example.com`), so a guide that lists only the apex still surfaces on subdomain navigations. A domain may match multiple guides (web + api); `sortApplicableGuides` dedups by name and applies the host-first ordering above.

## Key Tools

| Tool | Use Case | State | Speed |
|------|----------|-------|-------|
| `web-fetch` | Static page → Markdown, no JS needed | Stateless | Fast |
| `browser-navigate` | Interactive page → accessibility tree with @e refs | Stateful session | Slower |
| `browser-inspect` | Element queries + text extraction with @e ref annotations | Stateful session | Fast (sync cache) |
| `web-guide` | Get navigation guidance for a site or pattern | Stateless | Instant |
| `web-learn` | Save or update navigation guidance for a site | Stateless | Instant |

`web-fetch` uses plain `fetch()` + `node-html-parser` + `turndown`. Returns ~4000 chars inline, spills to temp file when larger. (`web-search` is owned by `pi-lean-search` — see that package's `AGENTS.md`.)

## Engine Parity Note

Playwright Firefox (Juggler) and Playwright Chromium (CDP) serialize ARIA trees in the **same YAML format**, so the shared parser in `core/shared/accessibility-tree.ts` works identically for both. The two engines may report **different role sets and props** for the same DOM. The contract test suite uses threshold assertions (`elementCount > 0`) rather than exact equality, so this should pass without false positives. If any fixture shows a meaningful divergence, document it here rather than papering over it.

**User-Agent drift (Python backends):** The Node Firefox backend dynamically probes the browser's UA at lazy init (probe-then-cache). The Python Firefox backend uses a hardcoded fallback UA string (`rv:135.0`). This string will drift as Firefox releases newer versions. If you use the Python Firefox backend for UA-sensitive sites, update the hardcoded UA string in `backends/firefox-py/bridge.py` to match the installed Firefox version.

**`hasLiveContext` probe semantics differ by family:** the Node backends answer from in-process entry presence (`_pages.has(taskId)` — an entry whose page closed but whose context survives counts as live, since its next save can still write the jar), while the Python adapter answers at process level (`_pages.has && _process !== null` — a bridge whose page died but whose process lives takes the live path). A synchronous cross-process page-liveness check would need an RPC, which the probe contract forbids; the observable difference is that the Python family classifies the narrow "context died, process alive" window as a verified-alive refusal where Node takes the disk path.

## `backends/` vs `core/` Boundaries

- `backends/` — plugin-specific implementations (Node or Python)
- `core/` — framework: plugin API, registry, config loader, router, shared utilities
- `core/shared/` — utilities used by both framework and plugins
- Plugins import from `../../core/plugin-api.js` and `../../core/shared/*.js`
- The router imports from `../../core/plugin-api.js` and `../../core/shared/*.js`
- `browser-cookies.ts`, `browser-profile.ts`, `browser-status.ts` live at the portal package root and import from `core/` — they're command handlers, not plugins (the cookies curation policy — `cookie-curate.ts`, which also renders its gate refusals, the curated sweep's per-session outcome lines, and the shared live-failure notice — the picker TUI component, `cookie-picker.ts`, and the cookie-command rendering, `cookie-render.ts`, live alongside for the same reason; the import/export source acquisition — paste dialog, file read, `resolveInputPath` — lives in `core/shared/cookie-source.ts`, next to the parser it feeds). `browser-install.ts` is also a package-root command handler, but imports only node builtins and peer packages (playwright resolution happens at call time via `createRequire`).

## Testing (portal detail)

The monorepo root owns the test split principle and the summary counts table; this section is the per-file detail for tests that live in this package.

**Portal structural (40 files; `ship-manifest` lives at the package root, the rest in `__tests__/`):** router-dispatch, browser-toggle, browser-toggle-profile, browser-install, browser-navigate, install-error-tag, browser-status, session-manager, browser-data, plugin-registry, plugin-contract, plugin-config-browser, plugin-startup-serialization, python-adapter, fetch-backend, footer-status, accessibility-tree, plugin-loading, snapshot-cache, browser-inspect, web-guides, guide-providers, router-session, settings-reader, storage-state, storage-state-remove, nav-settle, probe-user-backend, profile-refusal-format, profile-resolution, cookie-import, cookie-curate, cookie-render, cookie-picker, cookies-command, live-jars, ship-manifest, playwright-pin, playwright-disconnect-guard, plugin-remote-attach

**Python bridge unit tests (7 files, pytest):** test_accessibility, test_bot_detection, test_transport, test_browser_data, test_py_bridges, test_playwright_base_quirks (the stealth-quirk flags: `_fingerprint_managed_context`, `_skip_default_viewport`, `_scroll_via_wheel`, `_eval_prefix`), test_camoufox_bridge_contract (loads the shipped `contributed/camoufox-py/bridge.py` template and pins its quirk-flag contract — catches a template that silently stops declaring a flag the binary still needs)

**Portal per-backend contract tests (10 files):** chromium (auto-skip), chromium-py (auto-skip), chromium-py-persistence (auto-skip), chromium-remote (auto-skip; real CDP attach to a locally launched browser), cookie-persistence (auto-skip), firefox (auto-skip), firefox-py (auto-skip), firefox-py-persistence (auto-skip), firefox-remote (auto-skip; real connect attach to a locally launched `firefox.launchServer`, with a live-container smoke test gated by `FIREFOX_REMOTE_ENDPOINT`), run-contributed-suites (auto-skip; discovers every user-managed stealth backend under `user-backends/` and runs the shared contract + persistence + parity + quirks suites against each, gated by `CONTRIB_RUN=1`)

**Shared test utilities** (`__tests__/helpers/`):

- `plugin-contract.ts` — `runContractTests(name, factory, opts?)` validates any BrowserPlugin
- `mock-plugin.ts` — MockPlugin for structural contract validation
- `mock-pi.ts` — `mockCtx()` ExtensionContext stub + `captureWebHandler()` for command-handler tests
- `cookie-fixtures.ts` — shared cookie-command/live-jars fixtures: live-session registration, saved-state and mock-jar cookie shapes, probe config, notify capture
- `test-server.ts` — `startTestServer()` returns a local HTTP server for integration tests
- `mock-python-bridge.py` — Python bridge stub used by python-adapter tests

## Known Constraints & Debt

- **Console capture in Python backends** — Both `chromium-py` and `firefox-py` inherit console capture (500-entry ring buffer) and dialog auto-dismissal from `PlaywrightBridge._setup_page_session()` in `python-base`. All Python browser backends must subclass `PlaywrightBridge` to get session setup and JSON-RPC dispatch.
- **AbortSignal not supported on Python bridge** — the router passes `signal` through unconditionally (no capability check). The Python adapter accepts and silently ignores the signal.
- **Sessions are per taskId** — mapped to `browser-NNN` keys via `_sessionKeys`/`_sessionCounter` in `core/shared/task-id.ts`. Created on first navigate, cleaned up on `session_shutdown`.
- **Python bridge reuses BrowserContexts across navigations** — `ensure_session()` returns the existing session on re-navigate (unlike the TS Chromium plugin which creates a fresh context per navigate). This means in-process cookies survive re-navigation without explicit save, but also means `storageState` from the router is ignored on re-navigate (the context already exists). The Python adapter's `_persistState()` saves current cookies to disk before the navigate RPC for cross-process persistence. Reuse only happens within one profile: the router retires the old context on a profile or backend switch, so a new profile always starts from its own saved state.
- **`_persistState()` helper in both backends** — both `PlaywrightPluginBase._persistState` (direct `context.storageState()` call) and `PythonPluginAdapter._persistState` (JSON-RPC `browser.getStorageState` retrieval) delegate to the shared `persistSessionState()` helper in `core/shared/storage-state.ts`, which owns the `session?.persistState` gate, the `saveStorageState()` call, and the warn-and-swallow error path; the save target is the explicit `profileName` argument (the context's owning profile), not `session.profileName`. Called both from `cleanup()` and — on re-navigate — from `getOrCreateContext()` (Chromium) or `navigate()` (Python) before the old context is closed/reused.
- **Role-based locators only**: never XPath/CSS — always `getByRole()` via `buildLocator()` with positional `.nth()` for duplicates. The `INTERACTIVE_ROLES` set defines which roles get @e refs.
- **Screenshot**: JPEG 80% quality, viewport constrained to 1280px wide, returns data URI.
- **Accessibility tree parser is single-pass, no-cap**: both TypeScript (`core/shared/accessibility-tree.ts`) and Python (`backends/python-base/pi_browser_bridge/accessibility.py`) use an identical single-pass algorithm — every interactive element gets an @e ref, no dialog prioritization, no element cap. Full ARIA trees beyond truncation are cached to disk via `snapshot-cache.ts`.
- **Bot detection has three tiers**: checked against page title (challenge phrases), body text (challenge phrases + CDN patterns), and raw HTML (CAPTCHA widget embed codes). Both the TypeScript (`core/shared/bot-detection.ts`) and Python (`python-base/pi_browser_bridge/bot_detection.py`) backends share the same HTML-level signal set.
- **Compact truncation everywhere**: snapshots truncated at ~2500 chars (with `\nfingerprint:XXXXX`), fetch content at ~4000 chars with temp file spill to `/tmp/pi-lean-portal/fetch-*.md`.
- **Snapshot Disk Cache** (`core/shared/snapshot-cache.ts`): when truncated, full tree written to `/tmp/pi-lean-portal/snapshot-*.txt`. Last 2 files per task. Cached regardless of bot-detection status — the full inline content still passes through on bot pages for human judgment, with the cache file available as a recovery file for the agent. I/O failures degrade gracefully to inline-only.
- **`browser-inspect`** (`core/shared/dom-extractor.ts`): runs inline JS via `page.evaluate()`. Requires `getElementCache()` on the plugin. Text output truncated at ~2500 chars by default; pass `maxChars=0` for full. Keyword filtering via `query` parameter (case-insensitive substring on text, href, src).
- **`parentRef` on `AriaCachedNode`**: enables `subtree=...` queries in `browser-inspect`. Set by the depth-based parent stack in `parseSnapshot()`'s single pass — it is the nearest *interactive* ancestor, only recorded when that ancestor is at the immediately enclosing level. Informational wrappers (`main`, `region`, `group`, `complementary`) get no `@e` ref, so they create a gap and the wrapped element's `parentRef` is `undefined`.
- **`dialogDetected` is resolved from element cache**: computed from the parsed `ElementCache` via `Array.some()` matching `role="dialog"` or `role="alertdialog"`. Not affected by snapshot truncation (unlike the old string-scan approach).
- **Guide staleness**: no builtin site guides shipped — entirely user-authored via `~/.pi/agent/pi-lean-portal/web-guides/*.md`. User `.md` files override builtins by name collision (the file name minus `.md` becomes the guide key; a user `bot-detection.md` shadows the builtin `bot-detection` pattern). Guides carry `updated` date and `currentDate` timestamp in output.
- **Search co-activation**: `/web on|off|learn` each issue one `toggleBatch`
  naming the ids that subcommand needs (`on`: web + search + web-learn;
  `learn`: web-learn + search, web cascades on; `off`: web + search,
  web-learn cascades off) — search (when `pi-lean-search` is installed and
  its toolset registered) is dragged along unconditionally, even when web
  itself hasn't drifted. The search id is a string constant
  (`SEARCH_TOOLSET_ID` in `browser-toggle.ts`); batch ops for unregistered
  toolsets are filtered via masking's `getRegisteredToolsets()`. Non-`/web`
  paths (`/tbox`, groups, focus, restore) apply only to the toolsets they
  name.
- **Learn mode toggle**: `/web learn` enables `web-learn` tool; `/web on` removes it. Agent never calls `web-learn` unprompted. Default is off on fresh sessions.
- **Focus-mode guard**: `/web on`/`off`/`learn` are refused while
  `pi-tool-masking` holds allowlist focus — the library throws
  `AllowlistModeError` before any write, and `refuseOnAllowlist` in
  `browser-toggle.ts` catches it **by `err.name`, never `instanceof`**
  (the shared registry may hand the toggle a different library copy),
  rendering a single warning per command. Non-actuating subcommands (no
  toolset state: `status`, `profile`, `cookies`, `install`, bare `/web`)
  stay unguarded.
- **Navigation settle** (`core/shared/nav-settle.ts`): after click or press, detects page navigation via a `framenavigated` listener and waits for `load + networkidle` (capped, errors swallowed) before reading URL/title/snapshot. Framework-agnostic via a lightweight `NavigationSettlePage` interface for testability.
- **Stealth backends are user-managed, not shipped** — they live under `~/.pi/agent/pi-lean-portal/user-backends/`, are never in the npm tarball, and the extension never auto-downloads them. The user-side install burden is real: a per-engine venv, a ~100 MB patched-binary fetch, and an explicit `settings.json` entry with an **absolute** `pythonPath`. See `contributed/README.md` for the install flow.
- **Fingerprint-managed context** — a stealth backend sets `_fingerprint_managed_context = True` so `create_browser_context()` skips the hardcoded `viewport`/`user_agent` and lets the fingerprint package set them. Camoufox injects the fingerprint at **browser launch** via `camoufox.NewBrowser`, so standard `browser.new_context()` is correct (a `_context_factory` / `NewContext` path was attempted and dropped — the standard `browser.new_context()` path is the supported one).
- **Camoufox `mw:` prefix + `main_world_eval`** — Camoufox sets `_eval_prefix = "mw:"` so `do_evaluate` writes route to the main world (isolated-world stealth otherwise blocks them), and forwards `main_world_eval=True` to `NewBrowser`. Contract tests assert `do_evaluate("() => 1 + 1")` returns `2`.
- **`isMobile` / `_skip_default_viewport` binary quirk** — Camoufox binaries up to ``152.0.4-beta.28`` rejected the `isMobile` prop in Playwright's `Browser.setDefaultViewport` CDP call, so the template set `_skip_default_viewport = True`. Fixed in binary ``159.0-beta.43`` — the current template no longer sets the flag. The flag itself stays in `playwright_base.py` for other/legacy stealth engines.
- **`_wrap_mw_eval_in_eval` main-world statement support** — Camoufox binaries up to ``152.0.4-beta.28`` wrapped every `mw:`-prefixed script in their main-world eval path as `(() => { let _s = (${script}); ... })()`, making any *statement* a `SyntaxError` that surfaced as `"Execution context was destroyed…"`. The template keeps the flag set defensively: the wrap is a no-op where the binary evaluates `mw:` scripts verbatim (``159.0-beta.43`` does) and keeps multi-statement `mw:` scripts working on stealth engines with the single-expression wrapper. The flag stays in `playwright_base.py` as an opt-in quirk mechanism for any backend that needs it.
- **`xvfb` for `headless='virtual'`** — on Linux, Camoufox's `headless='virtual'` mode needs the `xvfb` system package; true headless (`headless=True`, the template's default) works without it.
- **`BROWSER_DEBUG=1`** — enables structured `[browser]` log lines on stderr (navigate, snapshot, click). Checked in both ChromiumPlugin and the Python bridge.

## Debugging

```bash
BROWSER_DEBUG=1 npx vitest run __tests__/chromium.test.ts
```
