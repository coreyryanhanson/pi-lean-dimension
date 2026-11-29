# Decision: CDP-Attach Remote Browser Backend (Container + noVNC Visual Browsing)

**Status:** Ephemeral plan doc — parked outside `docs/decisions/` on purpose:
not a decision record until implementation lands; distill what's permanent
into the shipped docs then. Spike passed 2026-11-28 (microVM, headed Playwright-managed
Chromium 156 over CDP): all five questions verified — per-context viewport
(1280×720 exact), storageState export/restore, `grantPermissions(["local-network-access"])`,
teardown disposes agent-created contexts and drops only the connection
while the browser process survives, and concurrent contexts +
click/evaluate/screenshot primitives. (The context clearing is the
per-task cleanup loop's doing, not `close()`'s — see delta 1.)
Implementation landed: `backends/chromium-remote/` plus the rebuilt
`mcr.microsoft.com/playwright` recipe, verified end-to-end live against
the container (Playwright 1.65.1 → Chromium 159.0.8154.6, honest
`Chromium;v=159` client hints, exact viewport/window geometry,
storageState round-trip, teardown survival). Note: at 159 the UA string
is the reduced `Chrome/159.0.0.0` form on *all* builds — the
apt-vs-managed UA divergence recorded below no longer holds; client
hints remain the differentiator.
Human-intervention half also verified live over noVNC (agent-side monitor
detected human mouse clicks on a shared default-context page; fresh attach
read a page the monitor was not watching). A follow-up spike the same day,
against the live container, closed the two remaining unknowns: UA-CH
fidelity (all client hints identical to the un-overridden browser; only a
*wrong* UA string diverges — the finding that drove delta 3 to drop UA
overriding entirely), and the delta-5 churn outcome (in-flight input
destroyed; storageState-captured cookies + localStorage survive). Implement
when scheduled.

## Problem

The shipped backends launch a headless browser that only the plugin can see.
Two needs fall outside that model:

1. **Visual browsing with human intervention.** Real workflows (AWS console
   configuration, quirky dashboard widgets, MFA prompts) want a human to watch
   the agent's screen live and grab the mouse/keyboard mid-run. A headless
   browser the plugin solely owns has no screen to watch.
2. **Host isolation.** Login state, cookies, and anything a page does lives in
   the host's browser profile today, and a headless browser runs as a host
   process. A disposable container isolates both: the browser process and its
   live state live outside the host. One boundary does not move with the
   container: the plugin's own profile machinery defaults to
   `browser.defaultProfile: "session"`, which writes each task context's
   storageState (cookies + localStorage) to host disk after the task — so
   at-rest isolation is a *mode*, not an unconditional property (see Config:
   it holds exactly when the backend runs with `profile: "none"`).

The prior decision in
[`miniwob-and-host-setup.md`](decisions/miniwob-and-host-setup.md) sacrificed the
"plugin-owns-browser, external client attaches" capability (**Mode A**),
with a reversal note: reintroduce attach "alongside a real consumer …
rather than reviving the orphaned framework." This plan is that consumer,
but the attach direction is reversed — there, the portal's browser served
an external client; here, the plugin attaches to a browser someone else
owns — so nothing orphaned is revived; only the reversal note's spirit
(attach returns when a real consumer exists) carries over.

## Design

### The piece we add: an attach backend, not a launch backend

`PlaywrightPluginBase` funnels all browser ownership through one hook:

```
protected abstract launchBrowser(): Promise<Browser>
```

Playwright can produce a `Browser` without launching anything:

```ts
chromium.connectOverCDP("http://127.0.0.1:9222")
```

Same type, same `newContext()` flow, same `disconnected` event. So the new
backend is a thin subclass — structurally identical to
`backends/chromium/index.ts` — that attaches to a browser someone else started:

```
backends/chromium-remote/index.ts   (new, ~80 lines)
```

Everything in the base (per-task contexts, element cache, session manager,
cleanup, snapshot/cookies/evaluate) works unchanged over a CDP connection.

### The piece the user runs: one container with a screen

A Chromium running **headed** under Xvfb with a minimal window manager
(openbox), with VNC exposed as a web page, and
its DevTools port pointed at the plugin. The browser is launched **by
Playwright, inside the container** — a small Node sidecar runs
`chromium.launchPersistentContext(DATA_DIR, { headless: false })` with the
DevTools port open, and the plugin attaches over CDP. That is not an
implementation detail: attaching to
a browser launched by hand cannot reproduce Playwright's curated argument
set, and that set is load-bearing here (delta 4 has the full rationale).

```text
┌─ container ──────────────────────────────────────────┐
│  Xvfb + openbox → sidecar: launchPersistentContext    │
│         → headed Chromium, CDP on 127.0.0.1:9300     │
│              ↑ socat bridge  ↓ VNC                   │
│        x11vnc ← noVNC (websockify)                   │
└──────────────┬───────────────────┬───────────────────┘
        127.0.0.1:9222         127.0.0.1:7900
         CDP (plugin)           noVNC (human)
```

- **9222** — CDP, consumed by `chromium-remote`. Chromium itself binds
  DevTools to loopback on 9300 only — headed Chromium ignores
  `--remote-debugging-address` — so a socat bridge exposes it as 9222. This
  is the shipped recipe's arrangement; the loopback bind is what makes the
  host-side publish rules meaningful.

- **7900** — noVNC web UI, consumed by the human: live pixel view, grab the
  mouse/keyboard at any moment (mid-action takeover, MFA entry), release, and
  the agent continues in the same session.

- **Display geometry** — the window size is not ours to control. On CDP
  attach Playwright derives "headed" from the browser's own UA (no
  `Headless` token), and on every `newContext()` that carries a viewport it
  calls `Browser.setWindowBounds` to resize the real window to
  viewport + platform chrome insets — Linux: 8×85 for task contexts, +46
  more for the persistent default context (verified against the pinned
  playwright-core: `_updateViewport` in `coreBundle.js`). So the sidecar's
  `--window-size` only governs the default-context window until the first
  viewport override; after that, the agent's task windows are 1288×805 and
  the default-context window 1288×851, regardless of `--window-size`. The
  agent's page itself still lays out at exactly 1280×720 — the
  `Emulation.setDeviceMetricsOverride` viewport is independent of the
  window — so the viewport-exact guarantee holds; what changes is only the
  window framing around it. The binding constraint is therefore a floor,
  not a match: Xvfb's `SCREEN_W/H` must be at least ~1290×855 (covering the
  larger persistent-context window), or the agent's window extends past the
  physical screen and the human's noVNC view clips the page. The recipe
  default 1600×1000 clears the floor with margin, which shows up as dead
  desktop margin around the agent's window in noVNC — accepted, cosmetic.
  No additional chrome compensation is layered on top: Playwright already
  performs it with its own constants, and duplicating them would be a
  second magic constant to drift. Those constants come from the pinned
  Playwright (the image tag), so they only move with a deliberate version
  bump — and if a bump ever changes them, the symptom is visible clipping
  or margin in noVNC, not silent breakage. Keeping `SCREEN_W/H` and the
  sidecar's `--window-size` on the same variables remains worthwhile for
  the initial default-context window, but it is not the operative rule —
  the floor is. One caveat: openbox frames the window with a title bar
  of its own, so re-confirm the floor once after the WM lands (same
  symptom if it drifts: visible clipping or margin in noVNC, never
  silent breakage). The task-context insets themselves were re-confirmed
  live against the container on 2026-11-28: a headed 1600×1000 Xvfb with
  a 1280×720 context override reported window bounds of exactly
  1288×805 via `Browser.getWindowForTarget`.

Both ports bind to loopback only. Nothing is exposed to the LAN; remote
use goes through an SSH tunnel, never an open port. Container flags:
`--shm-size` for `/dev/shm`, `--security-opt no-new-privileges:true`, default
seccomp, no `--privileged`. On the sandbox: the default container seccomp
profile blocks the user-namespace clone Chromium's sandbox needs, so the
shipped recipe runs unsandboxed by default — Playwright injects
`--no-sandbox` itself unless the sidecar passes `chromiumSandbox: true` —
and documents the hardened variant (`CHROMIUM_SANDBOX=1`, which the sidecar
maps to `chromiumSandbox: true`, plus a seccomp profile permitting user
namespaces) rather than hiding the tradeoff. The knob lives in the sidecar,
not in a launch-arg list: user `args` are appended after Playwright's
curated set and can only add flags, never remove one Playwright injects
itself.

The base image is `mcr.microsoft.com/playwright`, tagged at the plugin's
exact playwright version (e.g. `v1.65.1-noble`): the image already ships
Node, the `playwright` package, and the Playwright-matched browser builds,
so the sidecar launches the managed Chromium directly — no
`executablePath`, no apt Chromium — and browser build and Playwright
version agree by construction. The tag *is* the pin, and lockstep is
enforced the same way the plugin's own pin is — with one requirement the
existing check alone does not cover: the Dockerfile must carry the
version as `ARG PLAYWRIGHT_VERSION=` and interpolate it into the base
image (`FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble`),
so the tag and the grepped string are the same number by construction; a
literal tag beside a stale ENV line would pass today's
`playwright-pin.test.ts`, which greps only the `PLAYWRIGHT_VERSION=`
string and never reads the `FROM` line. Extend that test to also parse
the `FROM` tag and assert it resolves to the package version, and a
plugin playwright bump that leaves the image behind fails CI instead of
drifting silently. The Dockerfile's remaining work is exactly the display stack
(Xvfb, openbox, x11vnc + noVNC, websockify, socat, tini) plus the
non-root user — Node and the browser come with the base.

The apt route has a measured fingerprint cost on top: the live
Debian-packaged build exposes no `navigator.userAgentData` at all
(client hints absent entirely, likely the missing Google API keys) and
reduces its UA string to the frozen `Chrome/156.0.0.0` form, while the
Playwright-managed build reports honest `Chromium;v=156` brands and a
full version string — both observed live on 2026-11-28.

This replaces the landed Debian/apt-Chromium base, and the tradeoff is
accepted deliberately: launching apt Chromium would require
`executablePath`, a pairing Playwright does not support and the spike never
exercised (it ran a Playwright-managed build); apt Chromium also updates
independently of the plugin's pinned playwright, so drift would surface
only as unexplained runtime breakage with no test surface. The apt route's
advantages — per-layer auditability and the Debian-target match — are real
but bought with that silent risk; the Playwright image's external trust
(Microsoft prebuilt layers) is the accepted price of the matched pairing.
Selenium images are rejected (see Alternatives).

### Config

The backend is **not** in `parsePluginConfig`'s default fallback list
(`core/plugin-config.ts` hardcodes chromium/firefox/chromium-py/firefox-py);
it exists only when the user registers an entry, the same way user-installed
stealth backends do. That registration *is* the opt-in: it needs a running
container, so a user who has not set it up never has the backend registered
and it can never win `auto`. The entry rides the existing
`browser.plugins[]` path in settings.json:

```json
{
  "name": "chromium-remote",
  "dir": "chromium-remote",
  "enabled": true,
  "config": {
    "endpoint": "http://127.0.0.1:9222"
  }
}
```

`enabled: true` is part of the registration itself — `enabled` defaults to
`true` when the entry omits it (`core/plugin-config.ts`), so the explicit
flag is optional. A disabled entry is unreachable even via per-navigate
`strategy` (`resolveStrategy` rejects disabled plugins with "Plugin
'chromium-remote' is disabled"; `enabled: false` is a hard kill switch, not
a standby flag). Two consequences to document for users:

- A user-supplied `plugins` array **replaces** the default fallback wholesale
  (no merge), so the entry must also list any shipped backends the user
  still wants alongside `chromium-remote`.
- Becoming the `auto` default requires being the first enabled plugin in
  config order (`plugin-registry.ts` `getDefault()`): place the entry ahead
  of the shipped chromium, or disable shipped chromium. Otherwise reach it
  per navigate via `strategy: "chromium-remote"` (the parameter exists on
  browser-navigate only — web-fetch takes just `url`/`timeout` and never
  touches the plugin registry; interaction tools follow the session created
  at navigate time). There is no failover in `resolveStrategy`, so
an enabled but unreachable backend fails loudly with the delta-2 message
rather than silently falling through.

**Isolation mode.** The container isolates runtime state — the browser
  process and its live session data stay off the host — but the plugin's
  profile machinery writes task-context storageState to host disk
  (`~/.pi/agent/pi-lean-portal/browser-state/<profile>/storage-state.json`)
  whenever a profile is active, and `defaultProfile` defaults to `"session"`
  (`plugin-config.ts`). So under the default config, cookies collected in
  the container — including human-entered MFA logins — do land on host disk
  after each task. At-rest isolation holds exactly when the backend runs
  with `profile: "none"` (per navigate, or `browser.defaultProfile: "none"`);
  document `"none"` as this backend's isolation mode in the recipe README.

`init(config)` already receives the plugin's config object
(`index.ts` calls `plugin.init(config.config)`), so **no base-class change is
needed for config plumbing**: `chromium-remote` overrides `init` (calls `super.init()`, stores
`endpoint` in a field) and `launchBrowser()` reads it. The lazy-init order
means `init` runs before the first `launchBrowser()` in practice — `init`
is fire-and-forget, but its microtask completes long before the first
navigate. The
subclass must also validate `endpoint`: `parsePluginConfig` only checks that
`config` is an object (`core/plugin-config.ts`), so a plugin entry without
`endpoint` registers cleanly and would otherwise first surface as an opaque
`connectOverCDP(undefined)` TypeError at the first navigate. Delta 2 owns
the handling: the load-bearing `launchBrowser()` guard is the sole error
surface for a missing or unreachable endpoint — there is deliberately no
init-time log, because `init` runs for every registered entry whether or
not the user intends to use the backend yet, so a startup warning would
fire for users who have done nothing wrong, while the guard surfaces the
same condition readably at the first navigate that actually needs the
container.

### Behavioral deltas over CDP attach (each needs a deliberate choice)

1. **`cleanupAll()` semantics.** Over CDP, `browser.close()` does not clear
   agent-created contexts: Playwright builds a synthetic browser process
   whose `close()` only closes the WebSocket, and in-browser disposal happens
   solely through an explicit `BrowserContext.close()`. The desired outcome
   holds anyway, because the base's `cleanupAll()` closes every task's
   context *before* dropping the connection. The consequence to respect: on
   any path where the per-task loop does not run (process kill, `cleanup()`
   throwing mid-loop, agent crash), the agent's contexts and windows survive
   inside the container until the container exits — they are not "cleared on
   disconnect". The surviving browser process is still the desired behavior —
   the human's noVNC session outlives plugin shutdown — so do not "fix"
   cleanup into killing the browser. Document the real mechanism on the
   backend, and correct the shipped `docker/remote-browser/README.md`, which
   currently states the old "cleared on disconnect" wording.
2. **Error path.** The base's `_launchWithHint()` is private and wraps errors
   matching `/Executable doesn't exist|browserType\.launch/i` as
   `InstallError`. A CDP connect failure will not match that regex and
   passes through untouched, which is correct — but it means "cannot reach
   the browser" and needs its own message. The connect errors classify
   themselves, because `connectOverCDP` first fetches the DevTools HTTP
   discovery endpoint (`/json/version`) on the CDP port before opening the
   socket: `ECONNREFUSED` (nothing listening — container down or the port
   not published), `ETIMEDOUT` (host unroutable — the VM-facing
   publish/firewall case), `ECONNRESET` or an unparseable discovery response
   (something answers but it is not a DevTools endpoint). All of them map
   onto one message family — "start the browser container; see
   https://github.com/coreyryanhanson/pi-lean-dimension/tree/main/docker/remote-browser
   (or wait a few seconds for it to finish starting)" — keyed off a single
   classification regex (`/ECONNREFUSED|ETIMEDOUT|ECONNRESET|DevTools/i`) in
   the subclass's catch; do not split into per-cause messages. The URL form
   is deliberate: the backend ships in the npm tarball while the recipe
   stays repo-only, so a repo-relative path would be a broken pointer for
   npm users. The branch belongs in the subclass's `launchBrowser()`, not
   the base, and it serves both first attach and reconnect — a mid-session
   container death re-enters `launchBrowser()` (delta 6) and surfaces the
   same classified message. A missing
   `config.endpoint` fails even earlier and more opaquely:
   `connectOverCDP(undefined)` raises `TypeError: Cannot use 'in' operator to
   search for 'endpointURL' in undefined`, which matches neither regex. So
   `launchBrowser()` guards the configured endpoint first and throws a plain
   "chromium-remote: no endpoint configured — set browser.plugins[].config.endpoint"
   error, which passes through `_launchWithHint()` unchanged and surfaces as a
   readable tool error — the guard is the sole error surface (the Config
   section explains why there is no init-time log for the same condition).
3. **User agent: no override at all (and the other required members).**
   `chromium/index.ts` hardcodes a spoofed `Chrome/120` UA because headless
   has no honest fingerprint, and the base then forces that string onto
   every context — `userAgent` is set unconditionally in the base's
   `contextOptions`. An attached headed browser has an honest UA with
   matching client hints, and forcing any string over it is a bot tell:
   spike-measured, forcing `Chrome/120` onto the live 156 browser left
   `Sec-CH-UA`, `userAgentData.brands`, and `fullVersionList` honestly
   reporting 156 while `navigator.userAgent` said 120, a one-request diff.
   The right move is therefore not to override at all — which the existing
   abstract members cannot express (`userAgent` and `installHint` are
   abstract and must be implemented regardless). So the first of the plan's two
   `PlaywrightPluginBase` changes is a new opt-out flag,
   `overrideUserAgent` (default `true`, same shape as
   `localNetworkAccess`): when `false`, the base omits `userAgent` from
   `contextOptions` entirely, and the browser's own honest UA — every
   client hint consistent by construction, since one browser reports both —
   passes through untouched. Why omitting the option is a true no-op (do not
   state this as "Playwright skips the UA when the option is absent" — it
   does not): Playwright's `_updateUserAgent` always includes
   `userAgent` in the CDP emulation update (`options.userAgent || ""`), but
   the client-hint metadata is computed only when a UA option exists
   (`calculateUserAgentMetadata` returns `undefined` otherwise) — so an
   empty UA string with absent metadata overrides nothing, and the browser's
   own UA and hints reach the page unchanged. The subclass sets
   `overrideUserAgent = false`; the
   capture/probe/cache machinery (`captureUserAgent`, `_cachedUA`) stays
   exactly as shipped for the firefox backend and is never engaged here —
   no fallback UA to go stale, no cached value to outlive a container
   rebuild, nothing to reset on reconnect. The abstract `userAgent` getter
   still needs a concrete return for the compiler; it is dead code for this
   backend (never consulted while the override is off) and returns a
   placeholder string. The subclass also sets `localNetworkAccess = true`,
   mirroring `chromium/index.ts`: Chromium 138+ gates public → localhost
   fetches behind a per-context permission and the base default is `false`.
   Headed gating is unconfirmed — the shipped chromium comment ties the
   gate to headless — but the grant is a harmless no-op where nothing
   gates (the base wraps it in try/catch), so opt in unconditionally. And
   it provides a container-specific `installHint` ("start the browser
   container; see
   https://github.com/coreyryanhanson/pi-lean-dimension/tree/main/docker/remote-browser")
   instead of `INSTALL_HINT` — over CDP the `InstallError` path is
   unreachable (see delta 2), so the hint is dead weight, but the compiler
   requires it and a container-specific string keeps it honest if it ever
   surfaces. Like the delta-2 message, it uses the repo URL rather than a
   repo-relative path: the backend ships to npm users who do not have
   `docker/` on disk.
4. **Launch flags: the container launches the browser through Playwright.**
   The support boundary for this backend is "launched by Playwright" —
   attaching to a browser launched without Playwright's curated argument set
   risks broken Playwright functionality on connect (Playwright documents
   this explicitly). "Launched without Playwright" means a browser a human
   started by hand (a bare `chrome --remote-debugging-port` command); it is
   not the same as a user running Playwright's own launcher — a user's
   `chromium.launch({ args: ["--remote-debugging-port=…"] })` injects the
   full curated set by construction and sits inside the boundary (that is
   the no-container swap path, see Placement obligation 3). The set is ~40
   arguments, so relocating a few flags by
   hand does not satisfy the contract. The container therefore runs a small
   Node sidecar that launches the browser with Playwright itself
   (`chromium.launchPersistentContext(DATA_DIR, { headless: false })`,
   DevTools port open) and the plugin attaches over CDP: the curated set —
   including the throttling disables and `--enable-unsafe-swiftshader` —
   arrives by construction, reproducing the spike's launch conditions
   exactly, with no hand-maintained mirror of the argument list anywhere.
   The launch is persistent, not `launch()`, because the recipe's profile
   semantics must survive the sidecar conversion: Playwright's
   non-persistent `launch()` hard-rejects `--user-data-dir` in args ("Pass
   userDataDir parameter to 'browserType.launchPersistentContext(userDataDir,
   options)' instead of specifying '--user-data-dir' argument") and always
   creates a throwaway temp profile it wipes on close — the persistent form
   is the only Playwright launch that honors the container's `DATA_DIR`
   (`/data/profile`, the current direct launch's `--user-data-dir`). That
   keeps the persistent form necessary, but the profile semantics get an
   honest restatement rather than a carry-over. The persistent context the
   sidecar launches is the browser's *default* context, and `/data/profile`
   accumulates only its state — the sidecar's `about:blank` page and
   whatever the human does in the noVNC window. Agent contexts are never
   backed by the user-data-dir: over CDP, `browser.newContext()` creates an
   incognito context (`Target.createBrowserContext`), so nothing the agent
   creates — IndexedDB, service workers, HTTP-auth caches — ever reaches
   `/data/profile`, and it dies with the per-navigate context churn (delta
   5) regardless. The agent's persistence path is unchanged: storageState
   (cookies + localStorage) via the host-side profile machinery. The
   recipe's `browser-profile` volume therefore stays off (commented in
   `compose.yaml`, as landed): enabling it would persist only the human's
   default-context browsing while putting session material at rest in a
   host volume — the container is stateless by design, and agent-side
   IndexedDB persistence is a deferred follow-up (see Deferred), not a
   volume. The set is load-bearing twice over:
   it disables background-timer, occlusion, and renderer throttling — the
   human's noVNC window can overlap or cover the agent's (openbox lets the
   human move it aside, but nothing guarantees it did), so only the
   unthrottled renderer keeps nav-settle's
   `waitForTimeout`/`waitForFunction` settle windows honest — and it adds
   `--enable-unsafe-swiftshader`, which current Chromium requires for
   software WebGL (the bot-detection posture below counts on SwiftShader
   rendering). The sidecar's launch options stay minimal:
   `args: ["--remote-debugging-port=9300", "--window-size=${SCREEN_W},${SCREEN_H}"]`
   — the CDP port (Playwright's own launches use `--remote-debugging-pipe`,
   so the port is the sidecar's to open) plus the display-size match with
   the Xvfb screen (see the geometry bullet above) — and `chromiumSandbox:
   true` when `CHROMIUM_SANDBOX=1` is set. Nothing else: `--disable-dev-shm-usage` is
   already in the curated set, and user args are additive-only, so
   sandboxing is controlled through the `chromiumSandbox` option rather than
   flags — no launch arg can un-inject Playwright's own `--no-sandbox`.
   The persistent launch opens one `about:blank` page by itself (verified
   live: one page, one CDP page target), so the noVNC screen is never black
   and no workaround is needed — that preexisting page lives in the
   persistent default context the plugin merely observes over CDP, and
   `cleanupAll()` only closes session-tracked task pages, so it survives
   cleanup exactly like the delta-1 residue case. The `mcr.microsoft.com/playwright`
   base ships the sidecar's `playwright` package and the matching browser
   build together, so the pinned version is the image tag itself (see the
   base-image decision in Design and the Firefox section's lockstep pin). `localNetworkAccess` granting stays in the base — it is a
   context-level grant and works over CDP; the subclass only flips the
   opt-in flag (delta 3).
5. **Human takeover vs per-navigate context churn.** `getOrCreateContext`
   closes the task's page and context and creates fresh ones on every
   navigate. Under per-task contexts — the mode kept after the cut above —
   any navigate while a human is mid-interaction (e.g. typing an MFA code)
   destroys their window and input; what survives is exactly what a
   `storageState` handover captures — cookies and localStorage, nothing
   in-page (spiked 2026-11-28 against the live container: typed input gone
   after the context recreate, cookie and localStorage intact). Operational
   rule for now: the agent does not navigate while a human is
   mid-interaction — the operator says "done" first. Trust boundary, stated
   rather than implied: the takeover window is the agent's own page, and
   over CDP the agent's snapshot/evaluate/screenshot can read whatever the
   human types into it — MFA codes and passwords included. The flow assumes
   the human's input is meant for the agent to finish the task, not that it
   is private from the agent; anyone needing keystroke privacy from the
   agent should not use this backend for that step. The mouse/keyboard
   takeover evidence itself was gathered on a shared default-context page;
   the shared-context cut is revisited if churn proves unacceptable.
6. **Reconnect.** If the container restarts mid-session, the `disconnected`
   recovery path marks sessions crashed and re-runs `_launchWithHint()` on
   next navigate, which calls the overridable `launchBrowser()` — so the
   subclass's `launchBrowser()` must simply call `connectOverCDP` again. It
   never launches, so a stale-attach bug can only appear as a real-launch
   attempt; the delta-2 classified error family makes that a clear error if the
   container is still down.

   One base-class detail reconnect makes load-bearing: the base's
   `onDisconnected` handler (`playwright-plugin.ts`) nulls `_browser`
   unconditionally, with no identity guard. Container restarts make
   disconnects routine, so stale delivery is possible — an old browser's
   `disconnected` event arriving after a reconnect has already assigned a
   new browser to `_browser` (the old socket's error processing can lose
   the race against a fast `connectOverCDP` to a container that is back
   up) — and the stale handler would then null the live browser and mark
   its fresh sessions crashed. The fix is two lines in the base: capture
   the browser instance in the closure and bail when
   `this._browser !== captured`. This is the plan's second base-class
   change besides `overrideUserAgent` (delta 3).

   Unlike the UA machinery, there is nothing to reset on reconnect here:
   this backend overrides no UA (delta 3), so no cached value can outlive
   a container rebuild onto a newer Chromium.
7. **Version observability: log what you attach to.** The backend's
   contract is a CDP endpoint URL, so version awareness is
   observability-only — it never blocks attach or reconnect, and the
   plugin never verifies the pairing that is actually load-bearing,
   launcher-playwright ↔ browser-build, because it is matched by
   construction in every supported scenario (the image tag in the recipe
   container; the launcher's own install for a user-launched browser) — it
   only records what it sees. After a successful `connectOverCDP`, log
   `browser.version()` — one line, riding the CDP connection that exists
   regardless, an ops-visible record of what was attached to and the
   diagnostic for the accepted limit below. A cached first-seen major plus
   a reconnect drift warn was considered and cut: sessions are already
   marked crashed on disconnect and every attach logs its version, so
   drift is visible in the logs without new state — and without the
   stub-`Browser` test the warn would force. `Browser.version()` works
   over any Playwright transport, so the line ports to a future
   `firefox-remote` unchanged — and there the plugin-playwright ↔
   launcher-playwright comparison this design omits is enforced by the
   protocol itself: `connect()` hard-fails with a "Playwright version
   mismatch" error on any major.minor drift before a session can start.
   Over CDP no such handshake exists and none is wanted — CDP forgives the
   drift — so the accepted limit is that a grossly mismatched sidecar
   playwright surfaces as runtime oddities rather than a pointed warning;
   the attach log is the diagnostic.

### Deferred: shared-context mode

Originally planned so the agent could inherit sessions the human created
independently in the default context. Cut: sessions here are always
agent-initiated, so there is nothing to inherit — the MFA flow works
per-task (human completes the prompt in the agent's own noVNC window;
cookies land in the task context and persist via the normal profile
machinery), and pre-existing host-browser sessions are covered by the
existing cookie-import path. Cutting it removes the flag, the
default-context cleanup special-casing, and both cookie-store merge refusal
rules. Revisit not only if a consumer needs agent-visibility into sessions
made outside the agent, but also if per-navigate window churn (delta 5)
proves unacceptable for the takeover flow.

### Deferred: agent-side IndexedDB persistence (`storageState({ indexedDB: true })`)

The pinned Playwright can capture IndexedDB per-origin into the
storage-state snapshot and re-seed it via `newContext({ storageState })` —
the one Chromium-native store an agent task can keep across context churn
and container restarts without the volume. Deferred because it is a
shared-base change touching every shipped backend's saved profile shape
(this plan's only authorized base change is `overrideUserAgent`, delta 3),
it interacts with the storage-state size cap (fat IndexedDB → large host
files and save warnings), and restore-over-CDP is unspiked. Revisit when a
consumer needs IndexedDB-borne login state (e.g. Firebase-token auth) to
survive per-navigate churn. Fixing `core/shared/storage-state.ts`'s
docstring — which already claims IndexedDB coverage the code does not
implement — rides along whenever this lands.

### Bot-detection posture

Better than the shipped chromium backend (headless + spoofed UA) on the
classic tells — headed real Chromium, honest fingerprint, the host's IP
and real timezone (set `TZ` in the container; the IP is an advantage only
when the host is not datacenter-resident — this plan does not control where
the container runs) — but not strictly better: the CDP
attach itself is a detectable signal (automation heuristics key on
`Runtime.enable`/debugger-domain activity), so a site actively probing for
automation can see what the shipped backend hides. Residual tells: the build brands itself `Chromium;v=159` in
`userAgentData`/`Sec-CH-UA` while the UA string is the reduced `Chrome/159.0.0.0` form
— inherent to any non-Google-branded Chromium build and unreachable either
way; WebGL renders via SwiftShader in a GPU-less
container (some sites fingerprint software rendering; the required
`--enable-unsafe-swiftshader` comes from the sidecar's Playwright launch —
see delta 4); container Chromium may
need `--lang`/font setup to match the human's locale. No UA override runs
at all (delta 3), so the UA string and every client hint are the browser's
own by construction — the spike's wrong-UA probe showed a UA-vs-client-hint
divergence arises only when a UA string is forced, which this backend never
does. Do not add stealth
pluginry here — for AWS-class sites the honest headed browser suffices; sites
that need fingerprint management are the existing stealth-backend story
(Camoufox), and this backend composes with them rather than replacing them.

## Firefox variant: landed as `firefox-remote` + `Dockerfile.firefox`

The design below was executed as planned; this section records what the
approach was and points at the shipped artifacts. See
[`docs/firefox-remote-browser.md`](firefox-remote-browser.md) for the
implementation plan and the spike findings that closed the open questions.

**Landed artifacts:** the backend is `packages/pi-lean-portal/backends/firefox-remote/`
(unit tests `plugin-remote-attach-firefox.test.ts`, integration tests
`firefox-remote.test.ts` with the `_sharedBrowser` ownership guard), and the
recipe is `docker/remote-browser/Dockerfile.firefox` +
`sidecar-firefox.cjs` (compose service `remote-browser-firefox`, host ports
9223/7901). Engine-neutral recipe documentation lives in
`docker/remote-browser/README.md`.

The display/intervention stack (Xvfb + openbox + x11vnc + noVNC) is
browser-agnostic and was carried over unchanged. The attach protocol is not:
`connectOverCDP` is Chromium-only. The `firefox-remote` backend uses
Playwright's own connect protocol — `firefox.launchServer({ wsPath })` in
the container, `firefox.connect()` in the plugin. The three pinned
consequences all held:

1. The firefox container runs the Playwright npm package itself (the
   launchServer owns the browser) — the `mcr.microsoft.com/playwright` base
   image ships both.
2. The browser is Playwright's managed Firefox build — apt firefox-esr
   cannot speak the protocol.
3. Version coupling is hard: `connect()` requires the major.minor Playwright
   version on both ends to match and rejects mismatches with a hard
   "Playwright version mismatch" error (CDP forgives drift; this does not).
   Repo placement alone guarantees nothing here: the plugin's version comes
   from the lockfile while the image's is fixed at build time, and the two
   drift independently even at the same commit. The pin is exact
   (`"playwright": "1.65.1"`, no range — enforced by `playwright-pin.test.ts`,
   which asserts each Dockerfile individually), and the same base-image
   remedy as chromium applies — a
   `mcr.microsoft.com/playwright`-tagged image makes the image's playwright
   the tag itself — with the same ARG/FROM interpolation and pin-test
   coverage as chromium (see the base-image decision in Design); both are
   bumped in lockstep.

With the launch sidecar chosen for chromium (delta 4), both engines
converged on one container pattern: Playwright launches the browser inside
the image, the display stack is untouched, and only the attach protocol
differs (`connectOverCDP` vs `connect`). For Firefox the sidecar is not
merely the flag-sync solution — the connect protocol only exists between
two Playwright instances, so no launch path other than `launchServer` can
work at all.

The behavioral deltas landed as predicted: `firefox-remote` sets
`overrideUserAgent = false` (a headed Firefox's UA is honest — same
reasoning as delta 3) and keeps `localNetworkAccess = false` as the
Firefox-backend posture; `close()` over `connect()` keeps the same
clear-contexts-but-survive semantics (crash-path parity via the sidecar's
`_sharedBrowser: true`). One delta the plan did not predict: launchServer's
bind doubles as a Host-header/DNS-rebinding guard, so the firefox sidecar
binds `0.0.0.0` (container-internal, never published) instead of the
chromium sidecar's loopback — see the recipe README's security posture.
The shipped firefox backend's capture machinery is untouched. Never bridge
the gap with third-party Firefox↔CDP shims.

## Alternatives considered

- **Selenium `standalone-chromium` image.** Has VNC+noVNC+CDP out of the box,
  but routes CDP through the Grid's session-scoped endpoint and adds a
  WebDriver layer we do not need — the portal already speaks Playwright/CDP
  natively. Rejected.
- **Kasm Workspaces.** Polished streaming desktops, commercial-ish licensing,
  far more machinery than one browser. Rejected.
- **Firejail / host-native headed browser.** No new infrastructure, but
  isolates far weaker than a container (shared kernel namespaces with the
  host, cookies still host-resident), and the headed window fights the
  human's desktop. Rejected.
- **Full VM (QEMU).** Strongest isolation, heaviest footprint, and CDP
  networking adds friction. Container + throwaway state is the right
  effort/benefit trade for a browser task. Rejected for now.

## Test plan

1. **Spike (was the gate for everything else):** script `connectOverCDP`
   against a container Chromium; run production `contextOptions` (viewport,
   storageState, `grantPermissions(["local-network-access"])`); confirm
   navigate/snapshot/click/cookies behave; confirm the documented teardown
   semantics over CDP (per-task contexts disposed by the cleanup loop,
   connection dropped, browser process stays alive); record whether
   human-entered input in the task window survives a subsequent agent
   navigate (delta 5 — expected outcome: no; only storageState-captured
   cookies + localStorage survive, feeding the shared-context revisit).
   **Done 2026-11-28** — original pass bare-metal; the delta-5 churn record
   and the UA-CH fidelity + wrong-UA probes (delta 3, bot-detection
   posture) closed against the live container the same day. The delta-4
   sidecar pairing — `launchPersistentContext` with a user
   `--remote-debugging-port` alongside Playwright's injected
   `--remote-debugging-pipe` — was verified the same day with pinned
   playwright 1.65.1: both transports coexist on one browser (the DevTools
   HTTP server serves `/json/version` while the pipe is open), a second
   Playwright instance attaches over CDP and drives contexts concurrently
   with the launcher's pipe connection, detaching the CDP side leaves the
   browser alive (the pipe holds it) and closing the launcher kills it —
   so the container's browser dying with the sidecar is structural, and
   the one previously unspiked combination in this plan is closed.
   (Verification was headless/local — the pairing is transport-level,
   not display-level; the same run re-confirmed teardown semantics,
   exact 1280×720 viewport emulation with the window resized to
   1288×805 = viewport + Linux 8×85 insets, and storageState
   capture/restore over CDP.)
2. **Unit (structural CI):** narrow tests at the `connectOverCDP` boundary —
   mock the `playwright` import so `chromium.connectOverCDP` records its
   argument or rejects with `ECONNREFUSED`; assert the endpoint is stored in
   `init` and passed through, the delta-2 classification maps
   `ECONNREFUSED`/`ETIMEDOUT`/`ECONNRESET` onto the one "start the browser
   container" message family, the missing-endpoint guard throws the "no
   endpoint configured" error, and the statics hold (`overrideUserAgent = false`,
   container-specific `installHint`,
   `localNetworkAccess = true`). Delta 7's attach log is assertable here
   with a minimal stub whose `version()` returns a string — still no full
   fake `Browser`: the attach log records the stub's version. The
   base-class flow beyond the connect call is covered by item 3. File
   naming is split, not merely warned about: `test:ci` excludes
   `**/chromium*.test.ts`, so this unit file must avoid the prefix (e.g.
   `plugin-remote-attach.test.ts`) or it silently never runs in CI — while
   the item-3 integration file should do the opposite and be named
   `chromium-remote.test.ts`, so it inherits `chromium.test.ts`'s
   treatment (excluded from `test:ci`, runs under the full `npm test`
   behind the browser-absent skip gate) instead of smuggling a
   real-browser test into the no-browser CI job.
3. **Integration (real CDP, env-gated):** `runContractTests` with
   `realBrowser: true` plus `__tests__/helpers/persistence-suite.ts` against
   `chromium-remote` attached to a locally launched headless Playwright
   Chromium (`chromium.launch({ args: ["--remote-debugging-port=…"] })` in
   `beforeAll`) — no Docker, no display, no new dependencies; auto-skip when
   Playwright binaries are absent, matching the `chromium.test.ts` gate. This
   is the test most likely to expose launch-only-pref quirks over CDP. The
   headless test browser reports a `HeadlessChrome` UA, which passes
   through unoverridden (delta 3) — this exercises the no-override path,
   not headed realism. Skipped in
   structural CI (no browser binaries) — same tradeoff as the firefox tests.
4. **Container teardown (optional, env-gated):** the same integration suite
   pointed at the compose container, asserting no agent-created window
   survives teardown (the delta-1 residue case); skipped when Docker is
   absent. MiniWoB parity is not required for this backend.

## Open questions

- Should profile persistence (`storageState`) be allowed for this backend at
  all, or only `none`/`session` modes? Leaning: allowed — per-task contexts
  behave like any other backend.

## Cost estimate

The backend file is ~80 lines (`init` override to store the endpoint,
`launchBrowser` with endpoint guard + attach + the delta-2 classified error
family, the delta-7 `browser.version()` attach log,
`overrideUserAgent = false` and `localNetworkAccess = true`
flips, plus the two compiler-required abstract members — the placeholder
`userAgent` string and the container-specific `installHint` described in
delta 3) — but that figure is the backend alone, not the change: the full
work also carries the two base-class edits (the `overrideUserAgent`
conditional in `contextOptions`, delta 3, and the disconnect-handler
identity guard, delta 6) with their test additions, the env-gated
integration harness below, and the recipe conversion (the three
obligations under Placement). The container recipe under `docker/remote-browser/` is already landed
on this branch; the remaining recipe work is the three obligations listed
under Placement below (base-image swap + sidecar conversion + window
manager, delta-1 README wording, stale-claim reconciliation). Shipped-doc updates ride along: under user-added-only registration the
"four shipped backends" statements (the backends tables in
`packages/pi-lean-portal/README.md`, `packages/pi-lean-portal/AGENTS.md`,
and the root `AGENTS.md`, plus two more spots in the portal README — the
sample `/web status` block's `Plugins:` line and the "All four shipped
backends support screenshots" sentence — and the two
`packages/pi-lean-portal/contributed/` spots, `CHOOSING.md`'s backend
list and `README.md`'s "never in the default fallback list" bullet) stay
accurate, since chromium-remote is not in the default fallback list.
The sweep of the "four shipped backends" statements is therefore complete
with no edits to any of them. One adjacent statement does need an edit:
`AGENTS.md`'s browser launch-hook section states "there is **no
external-attach path**" — true for the shipped backends, false the moment
`chromium-remote` lands — so that sentence must be rewritten on landing
(point it at this backend and the miniwob decision's reversal note).
The remaining consistency obligation is the reverse direction:
`contributed/CHOOSING.md` and `contributed/README.md` are the existing
user-facing docs for the user-added registration mechanics this backend
rides on (replacing the default list wholesale, never in the fallback),
so the opt-in entry documentation should cross-reference them rather than
restate the mechanics. The only shipped-doc touch is that opt-in entry
write-up in the portal README's configuration section — and
`/web status` derives its browser line from engine-binary detection only
(`browser-status.ts`), so a chromium-remote-only setup prints "chromium ✗
(run /web install)" — note the misleading hint on the backend rather than
changing status code. **The router, tools, session manager, and other
backends are untouched; the only `PlaywrightPluginBase` changes are the
`overrideUserAgent` opt-out flag (delta 3) and the disconnect-handler
identity guard (delta 6) — both no-ops for shipped backends (default
`true` flag; the guard changes behavior only for late-delivered
disconnect events, and the override-off path is a two-line conditional in
the base's `contextOptions`).**

## Placement of the container recipe

`docker/remote-browser/` at the **repo top level**, sibling of `bench/` —
same tier and rationale as `bench/miniwob/`: tightly coupled to a portal
backend, but an environment artifact, not extension code. It must stay out of
the npm tarball (no packaging exclusions needed if it never enters the
workspace), and it is owned by the root `AGENTS.md`, not the portal one. The
shipped half is only `backends/chromium-remote/`, which ships in the npm
tarball by default — `packages/pi-lean-portal/package.json` includes
`backends/` wholesale, so shipping is the zero-work path and
`ship-manifest.test.ts` stays green with no `files` edit. Keeping it out
would be the option requiring work (a `!backends/chromium-remote/`
negation), and there is no reason for one: the backend has no native deps
and no stealth story, while `user-backends/` stays what it is — a
user-writable directory for hand-audited code, not a staging ground for
shipped backends. The extension never
auto-builds, auto-starts, or auto-downloads the container; the backend's
contract is a CDP endpoint URL and the recipe is a known-good reference, not
a requirement.

Unlike the backend, the recipe half is **already landed** on this branch
(`compose.yaml`, `Dockerfile.chromium`, `start.sh`, `README.md`) — with one
deliberate change pending: `Dockerfile.chromium` moves from the
Debian/apt-Chromium base to the pinned `mcr.microsoft.com/playwright` base
(base-image decision in Design), so the landed Dockerfile is the template
for the display stack and container hardening, not the final image. The
recipe is the
source of truth for the environment, and this doc defers to it where an
earlier draft diverged: DevTools is reachable as 9222 only through the socat
bridge from Chromium's loopback bind on 9300 (headed Chromium ignores
`--remote-debugging-address`), and the sandbox default is `--no-sandbox`
with the hardened override documented — both reflected above. The README
also carries recipe-only guidance this doc does not repeat (non-root browser
user, generated VNC password, VM-host publish/firewall rules). Three recipe
obligations remain open and belong to implementation:

1. Rebuild the recipe on the pinned `mcr.microsoft.com/playwright` base
   image (per the base-image decision in Design) and convert `start.sh`'s
   direct apt-Chromium launch to the delta-4 sidecar pattern — a persistent
   Playwright launch of the same `${DATA_DIR}` profile, which replaces the
   direct `--user-data-dir` flag and needs no separate home-page step (the
   sidecar's `CHROMIUM_SANDBOX` knob replaces the `SANDBOX_FLAGS` array,
   which cannot be set through `compose environment:` anyway and cannot
   un-inject Playwright's own `--no-sandbox`). The same conversion moves the
   socat spawn to after the existing CDP-ready wait — today socat listens
   before Chromium is up, so a booting container masquerades as a broken
   endpoint; after the reorder every not-yet-ready state is a clean
   `ECONNREFUSED` and the delta-2 classification stays truthful. After the
   conversion, verify end-to-end once against the built image: `curl
   http://127.0.0.1:9222/json/version` through the bridge, then
   `connectOverCDP` through it — the pipe+port pairing itself is verified
   (test plan item 1), but the headed, exact-pinned-build combination has
   only run headless and on the local cache build so far. The same
   conversion adds the window manager to the image and spawns openbox in
   `start.sh` before the sidecar: Xvfb alone manages pixels, not windows,
   so without a WM every Chromium window is an undecorated slab that
   cannot be moved, raised, or focused — the human's takeover then
   silently depends on the agent's window happening to be topmost by
   creation order, and with a second concurrent session the human could
   not reach the occluded window at all. openbox (a few MB, idle-cost
   near zero) restores real stacking, click/alt-tab focus, and title
   bars, making the takeover window reachable instead of lucky.
2. Fix the README's wording: the `browser.close()` claim per delta 1, and
   the `browser-profile` volume paragraph per delta 4 — the volume (which
   stays off) captures only the default context's state, the human's noVNC
   browsing; nothing agent-created ever reaches it, so its "state
   storageState cannot express" rationale holds for the default context
   alone.
3. Reconcile the recipe's stale claims: the README documents a
   `Dockerfile.firefox` and a `BROWSER`-variable `start.sh` dispatch that
   do not exist (delete the commented-out `remote-browser-firefox` block
   in `compose.yaml` — it is the source of those stale claims),
   and `compose.yaml` cites `docs/decisions/cdp-attach-remote-browser.md`,
   a path this doc was never parked at — point it at
   `docs/cdp-attach-remote-browser.md`. In the same pass, caveat the
   README's "any browser speaking CDP works": per delta 4, the support
   boundary is "any Playwright-launched browser" — a browser a human started
   by hand skips Playwright's curated argument set and is unsupported. Name
   the supported no-container swap path in one sentence: a user's own
   `chromium.launch({ args: ["--remote-debugging-port=…"] })` pointed at the
   configured endpoint needs no container at all, forgoing isolation and
   noVNC while keeping the curated argument set by construction — a
   supported configuration the delta-7 attach log treats like any other: log what
   attaches, nothing more.
