# Plan: `firefox-remote` Backend + Firefox Container Recipe

**Status:** Implemented — backend, tests, and recipe landed; see
`backends/firefox-remote/`, `__tests__/firefox-remote.test.ts`, and
`docker/remote-browser/Dockerfile.firefox`. Sibling of
[`cdp-attach-remote-browser.md`](cdp-attach-remote-browser.md), which owns the
design this executes. That doc's "Firefox variant" section pre-decided the
approach; this plan turned it into work items and records the spike results
that close its open questions.

**Spike passed 2026-11-28** (transport-level, headless, pinned playwright
1.65.1 — same methodology as the chromium spike): all launchServer/connect
questions verified. Details in "Spike findings" below. The headed/noVNC
display half remains a recipe-verification item (needs the built container;
this VM cannot run nested Docker).

## Goal

A `firefox-remote` backend + `docker/remote-browser/Dockerfile.firefox`
recipe, mirroring the landed chromium pair: the plugin attaches over
Playwright's own connect protocol (not CDP — that is Chromium-only) to a
headed, Playwright-launched Firefox in the same Xvfb + openbox + x11vnc +
noVNC container, for human-intervention visual browsing with a managed
Firefox fingerprint.

## Spike findings (2026-11-28, all on pinned 1.65.1)

1. **`firefox.launchServer({ headless, port, wsPath })` works on 1.65.1** and
   a fixed `wsPath` gives a stable ws URL. Without it the endpoint carries a
   random GUID path — but that path is discoverable, not unknowable:
   `firefox.connect()` accepts an `http://` endpoint and resolves the path
   via `GET /json` (`urlToWSEndpoint2`). A fixed `wsPath` (e.g. `/firefox`)
   is therefore the better tradeoff, not a hard requirement: the endpoint
   stays stable and curl-checkable, and the guessable path is acceptable
   because host-side publish rules remain the exposure control, exactly as
   for the CDP port.
2. **`firefox.connect("ws://…/<wsPath>")` returns a normal `Browser`**
   (`version()` → `159.0`); `newContext({ viewport: 1280×720 })`, navigate,
   `evaluate`, and `storageState` all work over the connect transport. The
   page UA is the browser's own honest `Firefox/159.0` — the
   `overrideUserAgent = false` reasoning holds (no override anywhere).
3. **`close()` semantics match chromium-remote — and the crash path needs one
   sidecar flag to keep matching.** Client `browser.close()` drops only the
   connection and reconnect to the same server succeeded (delta-6 reconnect
   path verified). But disconnect cleanup is not free parity: in default
   launchServer mode the server tracks every context the agent creates
   per-connection and closes them — pages included, reason "Global context
   cleanup (connection terminated)" — the moment the connection drops, so an
   agent crash would blank the noVNC desktop, the exact scenario the
   intervention design exists for. Over CDP nothing owns the agent's windows
   (the browser keeps them until it exits) — the behavior the chromium
   README promises. The remedy is source-verified on the pinned 1.65.1
   (`coreBundle.js`: `launchServer` reads `options._sharedBrowser` → mode
   `launchServerShared` → dispatcher `isolateContexts: false` → contexts
   untracked and un-wiped; `ignoreStopAndKill` holds in both modes, so
   `browser.close()` stays connection-only): the sidecar passes
   `_sharedBrowser: true` and the crash path matches CDP. Profile isolation
   is unaffected — the plugin creates every agent context as a fresh
   `newContext` with per-profile `storageState`, and cookie-jar isolation is
   a BrowserContext property independent of the ownership flag. The
   underscore option is internal surface: the container build verify (work
   item 4) and a connect-level test (work item 3) pin it against playwright
   drift, and the hard major.minor connect version-fail fences it regardless.
4. **No default context — the boot notice is produced by the sidecar, not
   by Firefox.**
   `browser.contexts()` is empty at connect in both headless and headed
   modes: unlike chromium's persistent launch (whose `boot.html` notice is
   a real page in the default context), no context is ever exposed over the
   connect protocol. Headed with `-width`/`-height` args, the managed
   Firefox opened its own startup "Nightly" window that survived the
   agent's connect (observed twice with args, zero times without) — but
   that window has no purpose: it is untracked (`contexts()` stays 0,
   agent-blind) and runs on launchServer's throwaway temp profile, while
   the human's real intervention target is the agent's task window, which
   exists whenever the human is asked to intervene. The sidecar therefore
   passes no window-size args. Four routes to a launch-time boot page were
   tested headed under Xvfb and all fail — the launchServer path opens no
   window, a URL launch arg is ignored, the `-width`/`-height` quirk
   window cannot be navigated by the sidecar (no browser handle), and
   `firefoxUserPrefs` homepage settings do not produce one. The fifth
   route works and is the one this plan takes: the sidecar connects to its
   own server (`server.wsEndpoint()`, handed back by `launchServer` — same
   container, same playwright build, the exact transport the spike
   verified) and opens `boot.html` on its own connection. The page is
   untouchable by agent lifecycle — disconnect cleanup only closes
   contexts tracked by the dying connection (spike item 3), and the
   sidecar's connection never dies before the container does — and a page
   shows on the Xvfb display regardless of which context owns it. In
   shared mode the agent will see the boot context in `contexts()` on
   connect (the dispatcher broadcasts pre-existing contexts) — the same
   shape chromium-remote already lives with over CDP, and inert: the base
   plugin never enumerates `contexts()`, it only creates and navigates its
   own fresh contexts. The landed `boot.html` copy is engine-neutral
   as-is ("Anything you do in this window … will be lost when the
   container exits … enter prompts in that window, not this one" is
   exactly true for a sidecar-owned page on the throwaway temp profile),
   so `Dockerfile.firefox` restores the chromium `COPY boot.html` line
   verbatim.
5. **Browser death propagates to the listener — but not necessarily to the
   node process.** Killing the server-side Firefox closed the ws listener
   (reconnect → `ECONNREFUSED`) while the hosting node process kept running.
   The spike initially read "node kept running" as "no death signal exists",
   but the signal does exist — nobody was listening for it. On 1.65.1
   `launchServer` wires the browser process's exit to a documented
   `BrowserServer` event (`browser.options.browserProcess.onclose` →
   `server.close()` → `browserServer.emit("close", exitCode, signal)`,
   `coreBundle.js` / `types.d.ts` "BrowserServer.on('close')"), which fires
   exactly when the Firefox child dies — the same moment chromium's
   `context.on("close")` fires. The sidecar therefore mirrors the chromium
   pattern with `server.on("close") → process.exit(1)`, and `start.sh`'s
   `wait -n` teardown fires unchanged. The event wiring is verified in the
   installed playwright-core source; confirm once in the built container
   that killing the browser fires it and tears the container down.
6. **`launchServer` binds one loopback family, and the family is a
   documented option, not a protocol property.** Without `host`, the
   default `localhost` resolution landed on `[::1]` in the spike container
   — connecting to `ws://127.0.0.1:…` got ECONNREFUSED while
   `ws://[::1]:…` worked. On the pinned 1.65.1 `host` is documented
   launchServer surface ("Host to use for the web socket… defaults to
   `localhost`") and is forwarded straight to `server.listen(port, host)`;
   passing `host: "127.0.0.1"` binds IPv4 (verified live: the listener came
   up on `127.0.0.1:<port>`). Recipe consequence: the sidecar pins the
   IPv4 family, so the endpoint is IPv4 and the chromium recipe's
   socat target (`TCP4:127.0.0.1:<internal port>`) and
   `/dev/tcp/127.0.0.1` readiness probe carry over unchanged — no IPv6
   handling anywhere in the firefox recipe.
   **Post-implementation correction (batch 3, live container):** the landed
   sidecar binds `host: "0.0.0.0"` instead of loopback — `launchServer`'s
   bind is also its Host-header/DNS-rebinding guard, and a loopback host
   option makes the server 403 every client whose Host header is not
   localhost/`127.0.0.1`, which includes an agent connecting via a real
   host IP. The IPv4-family goal stands (0.0.0.0 is the IPv4 family); see
   the landed `sidecar-firefox.cjs` comment and the recipe README's
   security posture for the full reasoning.
7. **Connect error text carries `ECONNREFUSED`** — the delta-2 reachability
   classification carries over. The connect protocol's own hard-fail is the
   version-mismatch refusal (documented by Playwright, not directly
   testable here since only one playwright version is installed): the
   server generates an ASCII box naming both versions and the remedy
   ("keep your local Playwright version in sync with the remote service
   version", `coreBundle.js` `userAgentVersionMatchesErrorMessage`) and
   sends it to the client. That error must NOT be absorbed into the
   reachability family — see work item 1.

## Work items

### 1. Backend �� `packages/pi-lean-portal/backends/firefox-remote/index.ts` (~130 lines)

Near-mechanical port of `backends/chromium-remote/index.ts` (121 lines; that
file is the template — copy its header-doc structure and adapt). Differences
from chromium-remote:

- `firefox.connect(this._endpoint)` instead of `chromium.connectOverCDP`.
- `overrideUserAgent = false` — same reasoning as delta 3 (headed Firefox's
  UA is honest; forcing any string is a bot tell).
- `localNetworkAccess = false` — the firefox-backend posture (the Chrome-138+
  local-network gate does not exist in Firefox).
- `capabilities.engine: "firefox"` (mirror `FIREFOX_CAPABILITIES` from
  `backends/firefox/index.ts`).
- Error classification regex keeps the reachability family
  `/ECONNREFUSED|ETIMEDOUT|ECONNRESET/i` — same one-message family ("cannot
  reach the browser container at …"), same recipe URL. Unlike
  chromium-remote there is no `DevTools` alternation: CDP's "something
  that is not the endpoint answered" class has no ws analogue, so a 4xx
  upgrade rejection surfaces as a raw Playwright error (acceptable — it
  is self-describing). It deliberately does
  NOT absorb `version mismatch`: a mismatch means the container is running,
  reachable, and healthy — its server inspected the client handshake and
  refused. The catch's replacement error carries no `cause` (the
  chromium-remote pattern), so absorbing the cause would destroy
  Playwright's box (both version numbers plus the sync remedy) and hand the
  user "start the browser container" advice for a container that is up —
  the exact stale-install case (plugin from npm weeks ago, fresh image)
  this failure mode produces. Let the mismatch propagate untouched through
  the existing `throw err` fall-through; it is the one connect failure
  where the raw Playwright error is the best message. (CDP forgives drift;
  connect does not — the hard-fail itself is the feature.)
- Endpoint guard, attach log (`browser.version()` under `BROWSER_DEBUG=1`),
  placeholder `userAgent` getter, container-specific `installHint`: same
  structure as chromium-remote with firefox-remote branding — guard and
  reachability messages read `firefox-remote: …`, the attach log reads
  `[firefox-remote] attached to …`, and `installHint` points at the same
  (engine-neutral) recipe URL.
- Doc header: cleanup semantics — not the chromium wording verbatim. State:
  the graceful path is identical (per-task cleanup loop closes contexts,
  then `browser.close()` drops the connection); the crash path matches CDP
  because the sidecar passes `_sharedBrowser: true` (spike item 3) — agent
  contexts and windows survive a dropped connection until the container
  exits, and the container is the trust boundary for that survival. One
  sentence on profile isolation: every agent context is a fresh `newContext`
  with per-profile `storageState` — the plugin's first-class persistence
  layer is the sole cookie authority, and the container keeps no cookie
  store of its own. One sentence on the swap path: the contract is any
  `firefox.launchServer({ wsPath })` endpoint — a user's own local launch
  is a supported no-container configuration, forgoing isolation and noVNC
  (mirroring the chromium README's sentence). Also carry over the
  no-default-context note with its
  noVNC consequence — the boot notice is the sidecar's own page, not a
  browser context (spike item 4) — and the `/web status` browser-line note.

No `PlaywrightPluginBase` changes — both base edits this backend needs
(`overrideUserAgent` opt-out, disconnect identity guard) landed with
chromium-remote. No registration/config changes — same opt-in
`browser.plugins[]` path, `dir: "firefox-remote"`, `config.endpoint` =
`ws://host:port/firefox`. Shipping is the zero-work path (`backends/` is
included wholesale; `ship-manifest.test.ts` untouched).

Recorded alternative, rejected: one generic `playwright-remote` backend
that sniffs `http://` (CDP) vs `ws://` (connect). Two thin backends win
because `capabilities.engine` is static contract surface and `strategy:`
selects by name.

### 2. Unit tests — `packages/pi-lean-portal/__tests__/plugin-remote-attach-firefox.test.ts`

Port of `plugin-remote-attach.test.ts`. **Naming constraint is load-bearing:
the file must NOT start with `firefox`** — `test:ci` excludes
`**/firefox*.test.ts`, and a `firefox-*.test.ts` unit file would silently
never run in CI (the `plugin-remote-attach-firefox.test.ts` shape dodges the
glob). Mock `firefox.connect`; assert endpoint passthrough, the reachability-family
classification, that a `version mismatch` error propagates raw (not
absorbed into the "cannot reach" message), the missing-endpoint
guard, the statics (`overrideUserAgent = false`, `localNetworkAccess = false`,
container-specific `installHint`), and the attach log with a version-stub
Browser.

### 3. Integration tests — `packages/pi-lean-portal/__tests__/firefox-remote.test.ts`

Port of `chromium-remote.test.ts`: `runContractTests` with `realBrowser: true`
plus the persistence suite, against a locally launched
`firefox.launchServer({ headless: true, _sharedBrowser: true })` in
`beforeAll` (no Docker, no display — spike-verified pairing; the same flag
the sidecar passes). **This file name SHOULD start with
`firefox`** so it inherits `firefox.test.ts`'s treatment: excluded from
`test:ci`, runs under full `npm test` behind the browser-absent skip gate.
Headless reports a normal Firefox UA (no `Headless` token in Firefox), so the
no-override path is exercised realistically.

**Teardown is not mechanical — add it explicitly.** The chromium port gets its
teardown for free because it launches the browser itself and `afterAll` closes
that `Browser` (`chromium-remote.test.ts:40-42`); killing a browser it owns
is unambiguous. The firefox test instead owns a `BrowserServer` from
`launchServer`, and the one close the plugin performs (`cleanupAll` →
`browser.close()`) is by design inert over connect (`ignoreStopAndKill: true`
in the server dispatcher — the no-op that keeps the container alive is the
same mechanism in both engines), so nothing in the suite ends the Firefox
child. A live `BrowserServer` holds a listening ws socket plus the spawned
Firefox process, so vitest finishes the tests and then hangs forever draining
an event loop that never empties. `afterAll` must therefore close the server:
`server.close()` (graceful — it is `browserProcess.close()`, which fires the
same `onclose` → emit path the sidecar's death handler rides) or `kill()` for
a forced equivalent; a dead browser makes the call inert, so a mid-suite
crash is safe. Do not substitute `server._disconnectForTest()` (private, and
closing only the ws server leaves the child — and the hang — alive), and do
not reach for a vitest force-exit knob (orphans the browser, masks future
leaks). The right call lives with the owner of the resource, exactly as in
the chromium file.

The endpoint must be taken from `server.wsEndpoint()` rather than a
module-scope constant: the chromium test pins `LOCAL_ENDPOINT` because
`--remote-debugging-port` makes the CDP URL deterministic, but the ws URL
exists only after `beforeAll` launches the server. Pinning `port` and
`wsPath` in the `launchServer` call restores determinism if a constant is
preferred; the getter is the robust form either way — and plugins must
already receive the endpoint per construction (`createPlugin(endpoint)`), so
this is an indirection, not a redesign.

The suite also pins the ownership semantics the recipe depends on: create
two contexts with distinct storage states, drop the client connection,
reconnect, and assert both contexts survived with their storage state
intact — a container-free guard that catches playwright drift of the
underscore flag.

### 4. Container recipe — `docker/remote-browser/`

Two new files and two changed files beside the landed chromium set; the
display stack is browser-agnostic and untouched.

**`sidecar-firefox.cjs`** (~30 lines) — draft:

```js
// Launches the image's managed Firefox headed under Xvfb, exposed over
// Playwright's connect protocol. launchServer is the only possible launch
// path: the connect protocol only exists between two Playwright instances,
// and apt firefox cannot speak it. The fixed wsPath keeps the endpoint
// stable and curl-checkable (the GUID default would force plugin-side
// discovery via /json); the guessable path is acceptable — publish rules
// are the exposure control.
const { firefox } = require("playwright");

// No persistent context exists on the launchServer path (no userDataDir
// option), so DATA_DIR is unused in the firefox container — the Dockerfile
// keeps /data/profile only for parity with the chromium image. Profile
// persistence is deliberately plugin-owned: every agent context is a fresh
// newContext carrying per-profile storageState, so the container keeps no
// cookie store of its own and there is no second source of truth to bleed.
// No window-size args: -width/-height makes Firefox open its own startup
// window (observed headed, spike item 4) — an agent-blind, throwaway
// surface nobody should browse. The human's target is the agent's task
// window, created at the agent's first navigate; until then the human
// sees the boot notice this sidecar opens on its own connection below.
// CDP_INTERNAL_PORT is start.sh's existing name — one name for the
// internal ws port across both engines, so the socat bridge target and
// this listener can never drift apart.
const wsPort = Number(process.env.CDP_INTERNAL_PORT || "9300");
const wsPath = process.env.WS_PATH || "/firefox";

(async () => {
	try {
		const server = await firefox.launchServer({
			headless: false,
			// Explicit IPv4 loopback: without `host`, the default `localhost`
			// resolution landed on [::1] in the spike container, which would
			// force IPv6 handling into socat and start.sh. With it, the
			// endpoint, the socat target, and start.sh's /dev/tcp readiness
			// probe share one family, exactly as in the chromium image.
			host: "127.0.0.1",
			port: wsPort,
			wsPath,
			// Ownership parity with the CDP path (spike item 3): without this
			// the server treats the connection as owning every context the
			// agent creates and wipes them — pages included — the moment the
			// connection drops, so an agent crash blanks the noVNC desktop.
			// With it, contexts survive disconnect exactly as over CDP, while
			// browser.close() stays connection-only (ignoreStopAndKill holds
			// in both modes). Underscore option = pinned-1.65.1 internal
			// surface, verified at build time and pinned by the integration
			// suite; the connect version-gate fences drift regardless.
			_sharedBrowser: true,
		});
		// launchServer emits "close" when the browser process dies (verified
		// in the installed playwright-core source: browserProcess.onclose →
		// server.close() → emit("close")) — exit non-zero so start.sh's
		// wait -n tears the container down with it, as the chromium sidecar
		// does via context.on("close").
		server.on("close", (code, signal) => {
			console.error(`[sidecar] browser exited (${code ?? signal}) — shutting down`);
			process.exit(1);
		});
		// Boot notice on the sidecar's own connection (spike item 4): it
		// survives every agent connect/disconnect — disconnect cleanup only
		// closes contexts tracked by the dying connection, and this one
		// never dies before the container does. Best-effort, like the
		// chromium sidecar's boot-page goto: a missing boot.html still
		// leaves a bootable container (empty desktop fallback).
		await firefox.connect(server.wsEndpoint())
			.then((boot) => boot.newPage())
			.then((page) => page.goto("file:///opt/sidecar/boot.html"))
			.catch(() => {});
	} catch (err) {
		console.error(`[sidecar] launch failed: ${err?.stack || err}`);
		process.exit(1);
	}
})();
```

One one-line verify rides the container build: confirm `host: "127.0.0.1"`
still binds IPv4 inside the image — the option is documented surface on
1.65.1 and passed the live check outside Docker, but it routes through the
launch-params validator, which is regenerated per protocol version, and the
recipe's IPv4 posture depends on it. A second headed-only check rides the
same verify: confirm the boot notice is visible at boot (the sidecar's
own page — spike item 4) and no surprise startup window appears (the
sidecar still passes no window-size args).

**`Dockerfile.firefox`** — copy of the landed `Dockerfile.chromium` with
two real deltas: the sidecar COPY line and a baked `ENV SIDECAR` (the
`COPY boot.html` line carries over — the sidecar navigates it on its own
connection, spike item 4; the apt list is condensed cosmetically);
everything else (ARG/FROM pin, display-stack apt
list, `/opt/sidecar` playwright install with the require check, non-root
`browser` user, EXPOSE, tini entrypoint) is identical because the
`mcr.microsoft.com/playwright` base already ships the Playwright-matched
Firefox build. The baked env is the engine dispatch: each image carries its
own sidecar selection, so the image is self-describing and boots correctly
under plain `docker run` without compose-provided environment:

```dockerfile
ARG PLAYWRIGHT_VERSION=1.65.1
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble
ARG PLAYWRIGHT_VERSION

RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		openbox xvfb x11vnc novnc websockify socat tini \
	&& rm -rf /var/lib/apt/lists/* \
	&& mkdir -p /opt/sidecar \
	&& PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --prefix /opt/sidecar --no-save "playwright@${PLAYWRIGHT_VERSION}" \
	&& node -e "require('/opt/sidecar/node_modules/playwright')"

RUN useradd --create-home --shell /usr/sbin/nologin browser \
	&& mkdir -p /data/profile \
	&& chown -R browser:browser /data

ENV LANG=en_US.UTF-8

ENV SIDECAR=sidecar-firefox.cjs

COPY start.sh /usr/local/bin/start.sh
COPY sidecar-firefox.cjs /opt/sidecar/sidecar-firefox.cjs
COPY boot.html /opt/sidecar/boot.html
RUN chmod +x /usr/local/bin/start.sh

EXPOSE 9222 7900
VOLUME /data

USER browser
WORKDIR /home/browser
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start.sh"]
```

Consider extracting the shared RUN layers into a common base (`Dockerfile.common`
+ per-engine stage) only if the duplication bothers the maintainer — two
~62-line files whose shared content is ~15 lines is below the threshold
where a third file pays for itself.

**`start.sh`** — one behavioral delta from the chromium path, and it is
selection only: read the sidecar filename from the environment with the
chromium sidecar as the default (`SIDECAR="${SIDECAR:-sidecar.cjs}"`, then
`node "/opt/sidecar/${SIDECAR}"`). In the same pass, generalize the
script's Chromium-specific comment blocks and its readiness failure
message ("the sidecar's Chromium answers CDP", "CDP did not come up" → the
ws endpoint) so the one shared script stays honest for both engines;
variable names like `CHROME_PID` stay as-is (functional, not claims). The
internal port stays
`CDP_INTERNAL_PORT` for both engines — the sidecar reads the same name
(default 9300), so the socat bridge target and the ws listener share one
variable and cannot drift apart. The firefox image bakes
`ENV SIDECAR=sidecar-firefox.cjs`, so the landed chromium container's
behavior is unchanged (unset env → today's script) and the firefox image
needs no compose-provided environment to boot. Deliberately not chosen: a
`SIDECAR` value passed per-service from compose (splits the selection across
three places — script, image, compose — and leaves the image unable to boot
itself under plain `docker run`), and a per-engine entrypoint script
(duplicates 90 lines for a one-line difference).

Everything else carries over unchanged because the sidecar pins the bind
family (`host: "127.0.0.1"` — spike item 6): the
`/dev/tcp/127.0.0.1/${CDP_INTERNAL_PORT}` readiness wait keeps its 30s
timeout (its failure message generalized as above), socat keeps
`TCP4:127.0.0.1:${CDP_INTERNAL_PORT}` and still spawns only after
readiness (a booting container stays a clean ECONNREFUSED), and the
published host side is unchanged — socat listens on `${CDP_PORT}` on all
interfaces inside the container; host-side publish rules remain the
exposure control.

**`compose.yaml`** — add a `remote-browser-firefox` service (build
`Dockerfile.firefox`, distinct host ports so both engines can run side by
side — e.g. connect���`127.0.0.1:9223`, noVNC→`127.0.0.1:7901`, mapped to the
container's `9222`/`7900` so the one `start.sh` serves both), same
`shm_size`/`security_opt`/`restart` posture, same environment block minus
`CHROMIUM_SANDBOX` (Chromium-only) — the shared `start.sh` consumes the
same env knobs (`SCREEN_W/H`, `TZ`, `LANG`) for both engines, and the
sidecar selection travels inside the image.

### 5. Pin test — `__tests__/playwright-pin.test.ts`

Extend the existing file with per-file assertions. Adding
`Dockerfile.firefox` to the `recipeFiles` list alone is inert — the
version-match test takes the first `PLAYWRIGHT_VERSION` match in the
joined text, so per-file drift would hide behind its neighbour; loop both
the version-match and the ARG/FROM assertions over each Dockerfile (the
regexes already match either file's content). The image tag stays the pin for the container's
playwright — and for firefox that pin is doubly load-bearing, because
`connect()` hard-fails on major.minor drift where CDP forgave it.

### 6. Docs

- **Portal README** — configuration section: a `firefox-remote` entry example
  beside the `chromium-remote` one (`endpoint: "ws://127.0.0.1:9223/firefox"`
  — note the ws scheme and path vs chromium's http URL), cross-referencing
  `contributed/CHOOSING.md` / `contributed/README.md` for the registration
  mechanics rather than restating them.
- **Portal AGENTS.md** — the launch-hook paragraph's `chromium-remote`
  sentence gains `firefox-remote` as the second attach backend.
- **Recipe README** — not an additive firefox section: the landed page is
  Chromium-framed throughout and must be made engine-neutral in place.
  Concretely: retitle the page and opening paragraph engine-neutral; add
  `Dockerfile.firefox` to the direct-build line; add `SIDECAR` and `WS_PATH`
  rows to the env table; mark the `CHROMIUM_SANDBOX` sandbox bullet and the
  `SCREEN_W/H` "floor ≥ ~1290×855" parenthetical Chromium-only (Firefox has
  neither a sandbox env knob nor a chromium-derived inset figure — verify
  Firefox's floor at container-verification step 3); and restate the support
  boundary as "a browser owned by Playwright `launchServer`" — narrower than
  the current "any Playwright-launched browser" wording, which is CDP-true
  but false over connect (the connect protocol only exists between two
  Playwright instances). Name the supported no-container swap path in one
  sentence: a user's own `firefox.launchServer({ wsPath: … })` pointed at
  the configured endpoint needs no container at all — forgoing isolation
  and noVNC (the same sentence the chromium README states for CDP). The
  security/port guidance carries over, plus the
  three firefox-specific notes: the noVNC view shows the sidecar's `boot.html`
  "Agent not connected" notice until the agent's first navigate (the page
  lives on the sidecar's own connection, so it survives every agent
  lifecycle; the human intervenes in the agent's task window — spike
  item 4); the crash-path cleanup semantics (agent contexts and windows
  survive a dropped connection — the sidecar launches with
  `_sharedBrowser: true`, matching CDP; the container is the trust boundary
  for that survival, and profile cookies live only in plugin-managed
  storageState, never in the container); and the
  version-mismatch failure mode (`connect()` requires the plugin's playwright
  major.minor to match the image's — the error is clear but users on stale
  installs will hit it).
- **Root AGENTS.md** — nothing: remote backends are not in the default
  fallback list, so the "four shipped backends" statements stay accurate, and
  the docker/ pointer already covers the directory generically.
- **Design doc** — flip `docs/cdp-attach-remote-browser.md`'s "Firefox
  variant" section from future tense to pointers at the landed
  `backends/firefox-remote/` + `Dockerfile.firefox` (that doc's own
  lifecycle says to distill what's permanent into shipped docs when
  implementation lands).

## Verification sequence (recipe half, needs a container host)

1. Build the image; `docker compose up remote-browser-firefox`.
2. Confirm the endpoint: `curl -s http://127.0.0.1:9223/json` must answer
   `{"wsEndpointPath":"/firefox"}` — a plain HTTP GET to the ws endpoint
   itself answers `200 Running` on 1.65.1 (the upgrade refusal only comes
   from a non-ws client), so the `/json` probe is the one that confirms both
   presence and the `wsPath` wiring the config URL depends on. Then a
   host-side `firefox.connect()` from the repo.
3. Confirm headed behavior once: exact viewport emulation with the window
   sized by Firefox's own chrome insets (the chromium 8×85 Linux figure is
   Chromium-specific — `Browser.getWindowForTarget` is a CDP API and
   unavailable over the connect protocol, so observe the real window
   geometry on the display instead, e.g. `xdotool getwindowgeometry` against
   the agent window, and re-check the Xvfb `SCREEN_W/H` floor against it
   (the sidecar passes no window-size args, so there is no flag to
   verify — spike item 4), openbox window reachable/focusable
   from noVNC, storageState round-trip, teardown survival, agent-connection
   kill → the task windows survive on the display with their storage state
   intact (shared-browser parity, spike item 3), and the
   sidecar's `close` handler (kill the browser → container exits).
4. Re-run the integration suite pointed at the container (the
   chromium doc's optional env-gated item 4, firefox flavor).

## Explicitly out of scope

- No `PlaywrightPluginBase` changes, no router/tool changes, no
  registration-mechanics changes — the base and config paths are as landed
  for chromium-remote.
- No MiniWoB parity requirement (same as chromium-remote).
- No UA override, no stealth pluginry — fingerprint-managed Firefox remains
  the Camoufox story.
