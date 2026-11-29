# Plan: `firefox-remote` Backend + Firefox Container Recipe

**Status:** Implementation plan — sibling of
[`cdp-attach-remote-browser.md`](cdp-attach-remote-browser.md), which owns the
design this executes. That doc's "Firefox variant" section pre-decided the
approach; this plan turns it into work items and records the spike results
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
   a fixed `wsPath` gives a stable ws URL — without it the endpoint carries a
   random GUID path, so the recipe MUST pass `wsPath` (e.g. `/firefox`).
2. **`firefox.connect("ws://…/<wsPath>")` returns a normal `Browser`**
   (`version()` → `159.0`); `newContext({ viewport: 1280×720 })`, navigate,
   `evaluate`, and `storageState` all work over the connect transport. The
   page UA is the browser's own honest `Firefox/159.0` — the
   `overrideUserAgent = false` reasoning holds (no override anywhere).
3. **`close()` semantics match chromium-remote**: client `browser.close()`
   drops only the connection; reconnect to the same server succeeded (delta-6
   reconnect path verified).
4. **No default context — and the boot window was deliberately rejected.**
   `browser.contexts()` is empty at connect in both headless and headed
   modes: unlike chromium's persistent launch (whose startup page — the
   `boot.html` notice — is a real Playwright page in the default context,
   visible to the agent over CDP), no context is ever exposed over the
   connect protocol. Headed with
   `-width`/`-height` args, the managed Firefox opened its own startup
   "Nightly" window that survived the agent's connect (observed twice with
   args, zero times without) — but that window has no purpose: it is
   untracked (`contexts()` stays 0, agent-blind), runs on launchServer's
   throwaway temp profile (anything done there dies with the container),
   and the human's real intervention target is the agent's task window,
   which exists whenever the human is asked to intervene. The sidecar
   therefore passes no window-size args: the noVNC view is an empty desktop
   until the agent's first navigate — chromium instead shows its boot.html
   notice from boot — and nobody mistakes a throwaway surface for a
   place to work. (Chromium keeps a boot window — its persistent launch
   opens one regardless — and the landed recipe now navigates that page to
   `boot.html`, a static "Agent not connected / any navigation in this page
   will be lost" notice copied in by the Dockerfile. Firefox cannot mirror
   it: the launchServer path opens no window, a URL launch arg is ignored,
   the `-width`/`-height` quirk window cannot be navigated by the sidecar
   (no browser handle), and `firefoxUserPrefs` homepage settings do not
   produce one — all four routes tested headed under Xvfb — so firefox's
   noVNC view stays an empty desktop until the agent's first navigate.)
5. **Browser death propagates to the listener — but not necessarily to the
   node process.** Killing the server-side Firefox closed the ws listener
   (reconnect → `ECONNREFUSED`) while the hosting node process kept running.
   The chromium sidecar's `context.on("close") → process.exit(1)` pattern has
   no equivalent; the firefox sidecar needs an explicit liveness poll
   (periodic TCP probe of its own ws port → `process.exit(1)` when it stops
   answering) so `start.sh`'s `wait -n` teardown still fires. The listener
   half is verified; the poll itself is trivial but its headed behavior
   should be confirmed once against the built container.
6. **`launchServer` binds `[::1]` (IPv6 loopback) by default, not
   `127.0.0.1`** — connecting to `ws://127.0.0.1:…` got ECONNREFUSED while
   `ws://[::1]:…` worked. Recipe consequence: the socat bridge must forward
   to `TCP:[::1]:<internal port>`, and `start.sh`'s `/dev/tcp` readiness
   probe (which cannot take a literal IPv6 address) must be replaced by a
   readiness signal the
   sidecar writes itself (e.g. a ready file) or an IPv6-capable probe.
7. **Connect error text carries `ECONNREFUSED`** — the delta-2 classification
   regex family carries over; add `/version mismatch/i` for the protocol's
   own hard-fail (documented by Playwright, not directly testable here since
   only one playwright version is installed).

## Work items

### 1. Backend — `packages/pi-lean-portal/backends/firefox-remote/index.ts` (~90 lines)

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
- Error classification regex becomes
  `/ECONNREFUSED|ETIMEDOUT|ECONNRESET|version mismatch/i` — same one-message
  family ("cannot reach the browser container at …"), same recipe URL, plus
  the version-mismatch cause which the connect protocol itself raises (a
  feature: CDP forgives drift; connect does not — the hard-fail message
  should tell the user the plugin's playwright and the container's must
  match).
- Endpoint guard, attach log (`browser.version()` under `BROWSER_DEBUG=1`),
  placeholder `userAgent` getter, container-specific `installHint`: all
  unchanged from chromium-remote.
- Doc header: cleanup semantics (`close()` over connect keeps the
  clear-contexts-but-survive behavior — spike item 3), the no-default-context
  noVNC note (spike item 4), and the `/web status` browser-line note carry
  over.

No `PlaywrightPluginBase` changes — both base edits this backend needs
(`overrideUserAgent` opt-out, disconnect identity guard) landed with
chromium-remote. No registration/config changes — same opt-in
`browser.plugins[]` path, `dir: "firefox-remote"`, `config.endpoint` =
`ws://host:port/firefox`. Shipping is the zero-work path (`backends/` is
included wholesale; `ship-manifest.test.ts` untouched).

### 2. Unit tests — `packages/pi-lean-portal/__tests__/plugin-remote-attach-firefox.test.ts`

Port of `plugin-remote-attach.test.ts`. **Naming constraint is load-bearing:
the file must NOT start with `firefox`** — `test:ci` excludes
`**/firefox*.test.ts`, and a `firefox-*.test.ts` unit file would silently
never run in CI (the `plugin-remote-attach-firefox.test.ts` shape dodges the
glob). Mock `firefox.connect`; assert endpoint passthrough, the error-family
classification (including the version-mismatch cause), the missing-endpoint
guard, the statics (`overrideUserAgent = false`, `localNetworkAccess = false`,
container-specific `installHint`), and the attach log with a version-stub
Browser.

### 3. Integration tests — `packages/pi-lean-portal/__tests__/firefox-remote.test.ts`

Port of `chromium-remote.test.ts`: `runContractTests` with `realBrowser: true`
plus the persistence suite, against a locally launched
`firefox.launchServer({ headless: true })` in `beforeAll` (no Docker, no
display — spike-verified pairing). **This file name SHOULD start with
`firefox`** so it inherits `firefox.test.ts`'s treatment: excluded from
`test:ci`, runs under full `npm test` behind the browser-absent skip gate.
Headless reports a normal Firefox UA (no `Headless` token in Firefox), so the
no-override path is exercised realistically.

### 4. Container recipe — `docker/remote-browser/`

Three new/changed files beside the landed chromium set; the display stack is
browser-agnostic and untouched.

**`sidecar-firefox.cjs`** (~35 lines) — draft:

```js
// Launches the image's managed Firefox headed under Xvfb, exposed over
// Playwright's connect protocol. launchServer is the only possible launch
// path: the connect protocol only exists between two Playwright instances,
// and apt firefox cannot speak it. The fixed wsPath is load-bearing —
// without it the endpoint carries a random GUID path the plugin cannot know.
const { firefox } = require("playwright");
const net = require("net");

// No persistent context exists on the launchServer path (no userDataDir
// option), so DATA_DIR is unused in the firefox container — the Dockerfile
// keeps /data/profile only for parity with the chromium image.
// No window-size args: -width/-height makes Firefox open its own startup
// window (observed headed, spike item 4) — an agent-blind, throwaway
// surface nobody should browse. The human's target is the agent's task
// window, created at the agent's first navigate.
const wsPort = Number(process.env.WS_INTERNAL_PORT || "9300");
const wsPath = process.env.WS_PATH || "/firefox";
const readyFile = process.env.READY_FILE || "/tmp/sidecar-ready";

(async () => {
	try {
		const server = await firefox.launchServer({
			headless: false,
			port: wsPort,
			wsPath,
		});
		// launchServer binds [::1] by default (verified on 1.65.1) — start.sh's
		// readiness wait reads this file instead of probing a TCP port, so the
		// loopback family never has to agree between bash and playwright.
		require("fs").writeFileSync(readyFile, server.wsEndpoint());
		// Browser death closes the ws listener but does not exit this process
		// (verified: the endpoint went ECONNREFUSED while node kept running) —
		// poll our own port and exit so start.sh's wait -n tears the
		// container down when the browser dies.
		const poll = setInterval(() => {
			const probe = net.connect({ host: "::1", port: wsPort });
			probe.on("connect", () => probe.destroy());
			probe.on("error", () => {
				clearInterval(poll);
				console.error("[sidecar] browser exited — shutting down");
				process.exit(1);
			});
		}, 5000);
	} catch (err) {
		console.error(`[sidecar] launch failed: ${err?.stack || err}`);
		process.exit(1);
	}
})();
```

Open sub-question, one-line verify in the container: whether
`launchServer` accepts a `host: "127.0.0.1"` option on 1.65.1 (not in the
documented surface; if accepted, the socat target, the probe host below, and
the readiness note all simplify to IPv4). Until then the recipe targets
`[::1]` and the liveness poll probes `::1` to match the server bind family.
A second headed-only check rides the container verify: confirm the noVNC
desktop stays empty at boot with no sidecar args (spike item 4's decision —
no surprise startup window).

**`Dockerfile.firefox`** — copy of the landed `Dockerfile.chromium` with one
real delta (the sidecar filename in the COPY line; the apt list is condensed
cosmetically); everything else (ARG/FROM pin, display-stack apt list,
`/opt/sidecar`
playwright install with the require check, non-root `browser` user, EXPOSE,
tini entrypoint) is identical because the `mcr.microsoft.com/playwright` base
already ships the Playwright-matched Firefox build:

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

COPY start.sh /usr/local/bin/start.sh
COPY sidecar-firefox.cjs /opt/sidecar/sidecar-firefox.cjs
RUN chmod +x /usr/local/bin/start.sh

EXPOSE 9222 7900
VOLUME /data

USER browser
WORKDIR /home/browser
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start.sh"]
```

Consider extracting the shared RUN layers into a common base (`Dockerfile.common`
+ per-engine stage) only if the duplication bothers the maintainer — two
~25-line files is below the threshold where a third file pays for itself.

**`start.sh`** — generalize the landed script to take the engine sidecar as a
parameter (or add a `start-firefox.sh`; prefer one script + `SIDECAR`
env/arg). Three deltas from the chromium path:

1. Sidecar selection: `node /opt/sidecar/sidecar-firefox.cjs` for the firefox
   container (compose passes `SIDECAR=sidecar-firefox.cjs`).
2. Readiness: replace the `/dev/tcp/127.0.0.1/${CDP_INTERNAL_PORT}` wait with
   a wait on the sidecar's ready file (bash `/dev/tcp` cannot take a literal
   IPv6 address, and the server binds `[::1]` — spike item 6). Keep the same
   30s timeout and the
   same failure message. socat still spawns only after readiness, so a
   booting container stays a clean ECONNREFUSED.
3. socat target: `TCP:[::1]:${WS_INTERNAL_PORT}` instead of
   `TCP4:127.0.0.1:${CDP_INTERNAL_PORT}` (spike item 6). The published host
   side is unchanged — socat listens on `${CDP_PORT}` on all interfaces
   inside the container; host-side publish rules remain the exposure control.

**`compose.yaml`** — add a `remote-browser-firefox` service (build
`Dockerfile.firefox`, distinct host ports so both engines can run side by
side — e.g. CDP→`127.0.0.1:9223`, noVNC→`127.0.0.1:7901`, mapped to the
container's `9222`/`7900` so the one `start.sh` serves both), same
`shm_size`/`security_opt`/`restart` posture, and delete the stale
commented-out `remote-browser-firefox` block the chromium doc's
stale-claim obligation flagged (this service replaces it, now real).

### 5. Pin test — `__tests__/playwright-pin.test.ts`

Extend the existing file: add `Dockerfile.firefox` to the `recipeFiles` list
and loop the ARG/FROM assertion over both Dockerfiles (the regexes already
match either file's content). The image tag stays the pin for the container's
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
- **Recipe README** — firefox section: same security/port guidance; two
  firefox-specific notes: the noVNC view is an empty desktop until the
  agent's first navigate — deliberate (no persistent default context, no
  boot window; the human intervenes in the agent's task window — spike
  item 4), and the
  version-mismatch failure mode (`connect()` requires the plugin's playwright
  major.minor to match the image's — the error is clear but users on stale
  installs will hit it).
- **Root AGENTS.md** — nothing: remote backends are not in the default
  fallback list, so the "four shipped backends" statements stay accurate, and
  the docker/ pointer already covers the directory generically.

## Verification sequence (recipe half, needs a container host)

1. Build the image; `docker compose up remote-browser-firefox`.
2. Confirm the endpoint: `curl` the published port (a plain HTTP GET to the
   ws endpoint answers an upgrade error — presence, not protocol), then a
   host-side `firefox.connect()` from the repo.
3. Confirm headed behavior once: exact viewport emulation with the window
   sized by Firefox's own chrome insets (the chromium 8×85 Linux figure is
   Chromium-specific — `Browser.getWindowForTarget` is a CDP API and
   unavailable over the connect protocol, so observe the real window
   geometry on the display instead, e.g. `xdotool getwindowgeometry` against
   the agent window, and re-check the Xvfb `SCREEN_W/H` floor against it
   (the sidecar passes no window-size args, so there is no flag to
   verify — spike item 4), openbox window reachable/focusable
   from noVNC, storageState round-trip, teardown survival, and the sidecar
   liveness poll (kill the browser → container exits).
4. Re-run the integration suite pointed at the container (the
   chromium doc's optional env-gated item 4, firefox flavor).

## Explicitly out of scope

- No `PlaywrightPluginBase` changes, no router/tool changes, no
  registration-mechanics changes — the base and config paths are as landed
  for chromium-remote.
- No MiniWoB parity requirement (same as chromium-remote).
- No UA override, no stealth pluginry — fingerprint-managed Firefox remains
  the Camoufox story; this backend composes with it.
