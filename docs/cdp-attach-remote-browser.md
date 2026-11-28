# Decision: CDP-Attach Remote Browser Backend (Container + noVNC Visual Browsing)

**Status:** Proposed. Spike passed 2026-11-28 (microVM, headed Playwright-managed
Chromium 156 over CDP): all five questions verified — per-context viewport
(1280×720 exact), storageState export/restore, `grantPermissions(["local-network-access"])`,
`close()` clears connection-created contexts while the browser process
survives, and concurrent contexts + click/evaluate/screenshot primitives.
Human-intervention half also verified live over noVNC (agent-side monitor
detected human mouse clicks on a shared default-context page; fresh attach
read a page the monitor was not watching). Implement when scheduled.

## Problem

The shipped backends launch a headless browser that only the plugin can see.
Two needs fall outside that model:

1. **Visual browsing with human intervention.** Real workflows (AWS console
   configuration, quirky dashboard widgets, MFA prompts) want a human to watch
   the agent's screen live and grab the mouse/keyboard mid-run. A headless
   browser the plugin solely owns has no screen to watch.
2. **Host isolation.** Login state, cookies, and anything a page does lives in
   the host's browser profile today. A disposable container keeps that off the
   host entirely.

The prior decision in
[`miniwob-and-host-setup.md`](miniwob-and-host-setup.md) dropped a
host-owns-browser path ("Mode B") as YAGNI, noting it would be re-added
"alongside a real consumer that needs it." This is that consumer.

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

A Chromium running **headed** under Xvfb, with VNC exposed as a web page, and
its DevTools port pointed at the plugin:

```
┌─ container ────────────────────────────────────┐
│  Xvfb → Chromium (--remote-debugging-port=9222)│
│              ↑ CDP            ↓ VNC            │
│        x11vnc ← noVNC (websockify)             │
└──────────────┬─────────────────┬───────────────┘
        127.0.0.1:9222    127.0.0.1:7900
         CDP (plugin)      noVNC (human)
```

- **9222** — CDP, consumed by `chromium-remote`.
- **7900** — noVNC web UI, consumed by the human: live pixel view, grab the
  mouse/keyboard at any moment (mid-action takeover, MFA entry), release, and
  the agent continues in the same session.

Both ports bind to loopback only. Nothing is exposed to the LAN; remote use
goes through an SSH tunnel, never an open port. Container flags:
`--shm-size` for `/dev/shm`, `--security-opt no-new-privileges:true`, default
seccomp, no `--privileged`. Prefer running Chromium with its sandbox intact
inside the container rather than `--no-sandbox`.

Base image options, in preference order:

1. **Debian-based image built from this repo** (`chromium`, `xvfb`, `x11vnc`,
   `novnc` from apt) — auditable, matches the Debian target, ~30 lines of
   Dockerfile + a start script.
2. `mcr.microsoft.com/playwright` — already ships Xvfb and Playwright-matched
   browser builds; add x11vnc + noVNC. Less to maintain, more external trust.

Selenium images are rejected (see Alternatives).

### Config

Rides the existing plugin config path — `browser.plugins[]` in settings.json:

```json
{
  "name": "chromium-remote",
  "dir": "chromium-remote",
  "enabled": true,
  "config": {
    "endpoint": "http://127.0.0.1:9222",
    "sharedContext": false
  }
}
```

`init(config)` already receives the plugin's config object
(`index.ts` calls `plugin.init(config.config)`), so **no base-class change is
needed**: `chromium-remote` overrides `init` (calls `super.init()`, stores
`endpoint`/`sharedContext` in fields) and `launchBrowser()` reads those
fields. The lazy-init order already guarantees `init` runs before the first
`launchBrowser()`.

### Behavioral deltas over CDP attach (each needs a deliberate choice)

1. **`cleanupAll()` semantics.** On a `connectOverCDP` connection,
   `browser.close()` clears agent-created contexts and disconnects but leaves
   the container's browser process alive. This is the desired behavior — the
   human's noVNC session survives plugin shutdown. Do not "fix" it into
   killing the browser. Document it on the backend.
2. **Error path.** The base's `_launchWithHint()` is private and wraps errors
   matching `/Executable doesn't exist|browserType\.launch/i` as
   `InstallError`. A CDP `ECONNREFUSED` will not match that regex and passes
   through untouched, which is correct — but it means "container not running"
   and needs its own message ("start the browser container; see …"). The
   branch belongs in the subclass's `launchBrowser()`, not the base.
3. **User agent.** `chromium/index.ts` hardcodes a spoofed `Chrome/120` UA
   because headless has no honest fingerprint. An attached headed browser has
   a real one, and a spoofed UA disagreeing with the JS fingerprint is itself
   a bot tell. `chromium-remote` sets `captureUserAgent = true` and overrides
   nothing.
4. **Headed vs headless flags.** `--disable-gpu`, `--disable-dev-shm-usage`,
   `--no-sandbox` move into the container's Chromium invocation (they are
   launch-time args). `localNetworkAccess` granting stays in the base — it is
   a context-level grant and works over CDP.

### Shared-context mode (the MFA feature)

Normally the plugin creates isolated per-task contexts; the human's noVNC
login in the browser's default context is invisible to the agent. Add a
`sharedContext: true` mode that attaches new tasks to the **default context**
instead:

- Human logs into AWS (or anything with MFA) in the noVNC window.
- Agent works in that same logged-in session.
- Credentials never appear in agent context, transcripts, or logs.

Security note: this inverts the isolation between agent and human browsing —
the agent sees everything the human was doing in that profile. It must be
explicit opt-in per profile (respect the existing profile machinery; refuse
shared-context + persisted-profile combinations that would silently merge
cookie stores), and the docs say so plainly.

### Bot-detection posture

Strictly better than the shipped chromium backend (headless + spoofed UA):
headed real Chromium, honest fingerprint, home IP, real timezone (set `TZ` in
the container). Residual tells: WebGL renders via SwiftShader in a GPU-less
container (some sites fingerprint software rendering); container Chromium may
need `--lang`/font setup to match the human's locale. Do not add stealth
pluginry here — for AWS-class sites the honest headed browser suffices; sites
that need fingerprint management are the existing stealth-backend story
(Camoufox), and this backend composes with them rather than replacing them.

## Firefox variant: same display half, different attach protocol

The display/intervention stack (Xvfb + x11vnc + noVNC) is browser-agnostic.
The attach protocol is not: `connectOverCDP` is Chromium-only. A
`firefox-remote` backend would use Playwright's own connect protocol instead
— `firefox.launchServer({ wsPath })` in the container, `firefox.connect()` in
the plugin. Three consequences worth pinning:

1. The firefox container must run the Playwright npm package itself (the
   launchServer owns the browser), not an apt firefox.
2. The browser must be Playwright's managed Firefox build — apt firefox-esr
   cannot speak the protocol.
3. Version coupling is hard: the connect protocol is versioned with
   Playwright, so the image and the client's Playwright version must match
   exactly (CDP forgives drift; this does not). The image therefore stays in
   this repo and is built from the same commit as the backend — which the
   top-level placement above already guarantees.

Behavioral deltas are small: `captureUserAgent = true` and
`localNetworkAccess = false` are already the Firefox-backend posture;
`close()` over `connect()` keeps the same clear-contexts-but-survive
semantics. Never bridge the gap with third-party Firefox↔CDP shims.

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

1. **Spike (gate for everything else):** script `connectOverCDP` against a
   container Chromium; run production `contextOptions` (viewport, storageState,
   `grantPermissions(["local-network-access"])`); confirm navigate/snapshot/
   click/cookies behave; confirm the documented `browser.close()` semantics
   over CDP (clears connection-created contexts, disconnects, browser process
   stays alive). 20 minutes, no repo changes.
2. **Unit:** `chromium-remote` contract via the existing
   `helpers/plugin-contract.ts` with a mocked CDP connection (same shape as the
   chromium backend's tests).
3. **Persistence:** run `helpers/persistence-suite.ts` against
   `chromium-remote` + a live container — this is the test most likely to
   expose launch-only-pref quirks over CDP.
4. **Integration (optional, env-gated):** a compose-based test that spins the
   container, attaches, navigates, and tears down; skipped when Docker is
   absent. MiniWoB parity is not required for this backend.

## Open questions

- Does per-context `viewport` behave on a real headed window over CDP
  (Emulation overrides), or does the human's noVNC window show letterboxing?
  Settle in the spike.
- Should profile persistence (`storageState`) be allowed for this backend at
  all, or only `none`/`session` modes plus shared-context? Leaning: allowed,
  but shared-context + persisted-profile is refused.
- Reconnect behavior: if the container restarts mid-session, the
  `disconnected` recovery path marks sessions crashed and re-runs
  `_launchWithHint()` on next navigate, which calls the overridable
  `launchBrowser()` — so the subclass's `launchBrowser()` must simply call
  `connectOverCDP` again (it never launches, so a stale-attach bug can only
  appear as a real-launch attempt; the ECONNREFUSED branch makes it a clear
  error if the container is still down).
- Does `chromium-remote` ship in the npm tarball (it has no native deps —
  it can ship) or land as `user-backends/` material first?

## Cost estimate

One new backend file (~80 lines, self-contained: `init` override, `launchBrowser`
with attach + ECONNREFUSED branch, `captureUserAgent` flip), plus a
`compose.yaml` + Dockerfile under `docker/remote-browser/` (see Placement
below), and the test list above. **No changes to `PlaywrightPluginBase`, the router,
tools, session manager, or any other backend.**

## Placement of the container recipe

`docker/remote-browser/` at the **repo top level**, sibling of `bench/` —
same tier and rationale as `bench/miniwob/`: tightly coupled to a portal
backend, but an environment artifact, not extension code. It must stay out of
the npm tarball (no packaging exclusions needed if it never enters the
workspace), and it is owned by the root `AGENTS.md`, not the portal one. The
shipped half is only `backends/chromium-remote/`. The extension never
auto-builds, auto-starts, or auto-downloads the container; the backend's
contract is a CDP endpoint URL and the recipe is a known-good reference, not
a requirement.
