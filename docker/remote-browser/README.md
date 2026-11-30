# remote-browser — reference environments for the remote backends

A headed browser (Chromium or Firefox) with its own virtual display, exposing
three channels:

- **The attach endpoint** — what the plugin's `chromium-remote` (CDP, port
  9222) or `firefox-remote` (Playwright connect ws, port 9223) backend
  attaches to
- **noVNC** (port 7900; host port 7901 for the firefox service) — a web page
  showing the browser's live screen, where
  a human can watch the agent work and grab the mouse/keyboard at any moment
- **The desktop** — openbox with a tint2 taskbar (window buttons along the
  bottom of the screen) and forced centered placement: every new task window
  is pinned to the middle of the display (windows stack there — the taskbar
  buttons or Alt+Tab are how you reach older ones)

The browser is launched **by Playwright, inside the container**, by a small
Node sidecar:

- `sidecar.cjs` (chromium) runs
  `chromium.launchPersistentContext(DATA_DIR, { headless: false })` with
  DevTools open on a loopback port (bridged to 9222 by socat).
- `sidecar-firefox.cjs` runs `firefox.launchServer({ wsPath: "/firefox" })`
  headed under the same display; its listener is bridged by the same socat
  step. launchServer is the only possible launch path for Firefox — the
  connect protocol only exists between two Playwright instances, and an apt
  Firefox cannot speak it.

That is not an implementation detail. Attaching to a browser launched by hand
cannot reproduce Playwright's curated launch settings, and they are
load-bearing: for Chromium, the throttling disables keep the agent's settle
windows honest while the human's noVNC window overlaps or covers the agent's,
and `--enable-unsafe-swiftshader` provides the software WebGL the fingerprint
posture counts on; for Firefox, the launch itself is what makes the connect
protocol exist at all.

## The contract comes first

The remote backends require exactly one thing each: an endpoint URL
(`browser.plugins[].config.endpoint`) — an `http://` CDP URL for
`chromium-remote`, a `ws://…/firefox` connect URL for `firefox-remote`.
**These images are known-good recipes, not requirements.** The support
boundary is *a browser owned by a Playwright launch*: for chromium, any
Playwright-launched browser exposing `--remote-debugging-port` (a bare
`chrome --remote-debugging-port` started by hand skips the curated argument
set and is unsupported); for firefox, a `firefox.launchServer({ wsPath })`
endpoint specifically — connect does not speak to anything else. The
no-container swap paths: a user's own
`chromium.launch({ args: ["--remote-debugging-port=…"] })` or own
`firefox.launchServer({ wsPath: …, _sharedBrowser: true })` pointed at the
configured endpoint needs no container at all — forgoing isolation and noVNC
while keeping the curated launch by construction. (Firefox's swap path must
pass `_sharedBrowser: true`: without it, launchServer wipes agent contexts
when the connection drops.)

These recipes are exercised manually; CI covers only the Playwright version
lockstep (`playwright-pin.test.ts`), not image builds or container boot.

## Run it

```sh
docker compose up -d remote-browser-chromium   # or: podman compose up -d …
docker compose up -d remote-browser-firefox
```

Direct build: `podman build .` (chromium sidecar, the default) or
`podman build --build-arg SIDECAR=sidecar-firefox.cjs .` — the base image tag
is the playwright pin (`ARG PLAYWRIGHT_VERSION`), bumped only in lockstep
with the plugin's playwright dependency. For firefox that pin is doubly
load-bearing, because `connect()` hard-fails on major.minor drift where CDP
forgave it.

Then open noVNC (`http://127.0.0.1:7900/vnc.html` for chromium,
`http://127.0.0.1:7901/vnc.html` for firefox; password: the `VNC_PASSWORD`
you set, or the generated one printed in the container log), and point the
backend at the endpoint in settings.json:

```json
{
  "browser": {
    "plugins": [
      {
        "name": "chromium-remote",
        "dir": "chromium-remote",
        "enabled": true,
        "config": { "endpoint": "http://127.0.0.1:9222" }
      },
      {
        "name": "firefox-remote",
        "dir": "firefox-remote",
        "enabled": true,
        "config": { "endpoint": "ws://127.0.0.1:9223/firefox" }
      }
    ]
  }
}
```

This directory is **not part of the npm tarball** and the extension never
builds, starts, or downloads the container for you.

## Security posture

- **The attach endpoint is an unauthenticated full-control channel** (CDP for
  chromium, the connect ws endpoint for firefox) — treat it like a shell into
  the profile. Bind it to the interface facing the agent and nothing wider
  (see the comments in `compose.yaml`). Never expose it to a LAN or the
  internet; reach it over SSH or a tunnel from other devices. The container's
  internal listener port is never published; host-side publish rules are the
  exposure control for both engines.
- **noVNC is password-protected** (never passwordless — a password is
  generated and printed when `VNC_PASSWORD` is unset), but it is not
  end-to-end encrypted; keep it on loopback and tunnel. The password is
  handed to x11vnc through a read-once file, not the command line, so it is
  not readable from another process's argv.
- The container runs the browser as a **non-root user** with
  `no-new-privileges`.
- **Chromium's sandbox is disabled** in this image (Chromium-specific —
  Firefox has no sandbox env knob): the default container seccomp profile
  blocks the user-namespace clone the sandbox requires, so Playwright
  injects `--no-sandbox` itself. To run sandboxed, supply a seccomp profile
  that permits `clone`/`unshare` for user namespaces and set
  `CHROMIUM_SANDBOX=1`, which the sidecar maps to `chromiumSandbox: true` —
  no launch arg can un-inject Playwright's own `--no-sandbox`, so the knob is
  an option, not a flag. The tradeoff is documented rather than hidden.
- **Firefox's connect server binds `0.0.0.0`, not loopback** — deliberate,
  unlike every other listener here: `launchServer`'s bind is also its
  DNS-rebinding guard, and a loopback host option makes the server reject
  every client whose `Host` header is not localhost/`127.0.0.1` — which
  includes an agent connecting via a real host IP (the VM-facing publish
  path above). A non-loopback bind disables that guard
  (documented: "Pass an explicit address (e.g. 0.0.0.0) to accept
  connections from the network"). This is safe in this recipe because the
  bound port is container-internal and never published — socat plus the
  host-side publish rules remain the exposure control, as for chromium.
- **Stateless by design; persistence lives agent-side.** Agent contexts never
  touch `/data/profile` — everything the agent creates dies with the
  per-task context churn, and the portal's profile mechanism (storageState:
  cookies + localStorage) is the primary and inspectable store — it covers
  even human-typed MFA logins performed during an agent session. What
  `/data/profile` can accumulate differs by engine: chromium's default
  context (the sidecar's `boot.html` notice page and whatever the human does
  in the noVNC window); for firefox, nothing — there is no default context on
  the launchServer path, the container keeps no cookie store of its own, and
  the boot notice lives on the sidecar's own connection, outside any profile.
  This is why the `browser-profile` volume stays off by default: enabling it
  persists only that default-context residue while putting session material
  at rest in a host volume.
- **The boot page is a notice, not a workspace.** The sidecar navigates its
  boot page to `boot.html` ("Agent not connected — anything you do in this
  window will be lost"). If the human navigates the window elsewhere, the
  notice does not come back until the container restarts, and nothing typed
  in that window ever reaches the agent's storageState — durable human input
  belongs in the agent's task window (see the stateless bullet above).
  On firefox the notice is the sidecar's own page (it survives every agent
  connect/disconnect) and shows until the agent's first navigate creates the
  task window — the human intervenes in that task window, not in the notice.
- **Disconnect semantics:** the graceful path is identical on both engines —
  the plugin's per-task cleanup loop closes each task's context explicitly
  *before* dropping the connection. If that loop does not run (process kill,
  crash), the agent's contexts and windows survive inside the container until
  the container exits — over CDP the browser keeps them; over connect the
  firefox sidecar launches with `_sharedBrowser: true`, which makes the
  server leave the agent's contexts untracked instead of wiping them when the
  connection drops. The container is the trust boundary for that survival,
  and profile cookies live only in plugin-managed storageState, never in the
  container. The surviving browser is the desired behavior: your noVNC
  session outlives plugin shutdown.
- **Version coupling (firefox):** `connect()` requires the plugin's
  playwright major.minor to match the image's and hard-fails on drift (CDP
  forgave it; connect does not). The error is self-explanatory — it names
  both versions and the remedy — but users on stale plugin installs against a
  freshly rebuilt image will hit it. Bump the plugin's playwright dependency
  and the image tag in lockstep.

## VM-hosted agents

When the agent runs in a VM (Firecracker, QEMU, or anything else) and the
container runs on the host, publish the attach port on a host address the VM
can reach, keep noVNC on loopback, and allow the VM subnet through the host
firewall for those ports only:

```yaml
    ports:
      - "127.0.0.1:7900:7900"
      - "<vm-facing-host-ip>:9222:9222"   # chromium attach (CDP)
      # firefox service: same shape, its own host ports:
      # - "127.0.0.1:7901:7900"
      # - "<vm-facing-host-ip>:9223:9222"
```

The plugin's endpoint is then `http://<vm-facing-host-ip>:9222` (chromium) or
`ws://<vm-facing-host-ip>:9223/firefox` (firefox). Two rules of thumb:

- The publish address must be a **real host interface address**. Addresses
  that exist only inside a network namespace (common with tap/veth VM
  setups) cannot be bound by a host-side container — pick the host-side
  address your VM already uses to reach other host services.
- The firewall rule belongs with your VM's own startup/infrastructure
  configuration, scoped to the VM subnet only — never wider.

## Environment variables

Shared by both engines unless marked otherwise; each image bakes its own
sidecar selection, so the same `start.sh` serves both.

| Var | Default | Purpose |
| --- | --- | --- |
| `VNC_PASSWORD` | generated + printed | x11vnc/noVNC password |
| `SCREEN_W` / `SCREEN_H` | 1600×1000 | virtual display + initial window size (the floor that matters is ≥ ~1290×855 — a Chromium-derived inset figure, Chromium-only; Playwright resizes task windows to viewport + chrome insets itself, and Firefox's own chrome insets differ) |
| `ATTACH_PORT` | 9222 | Externally reachable attach port (socat listener) |
| `ATTACH_INTERNAL_PORT` | 9300 | The sidecar's internal listener port — inside the container's network namespace only (chromium: DevTools loopback, since headed Chromium ignores `--remote-debugging-address`; firefox: the connect ws listener, bound `0.0.0.0` for the Host-header guard reason above — socat bridges either to `ATTACH_PORT`) |
| `NOVNC_PORT` | 7900 | noVNC web port (container-internal) |
| `SIDECAR` | `sidecar.cjs` | Sidecar script selection — normally baked into the image (build-arg `SIDECAR=sidecar-firefox.cjs` for firefox, frozen as `ENV SIDECAR`); unset means the chromium sidecar |
| `WS_PATH` | `/firefox` | Firefox connect ws path (firefox sidecar only; keep in sync with the endpoint configured in settings.json) |
| `CHROMIUM_SANDBOX` | unset (`--no-sandbox`) | Chromium-only: set to `1` to enable Chromium's sandbox (requires a seccomp profile permitting user namespaces) |
| `TZ` | UTC | set to your locale for honest timezone fingerprinting |
| `LANG` | en_US.UTF-8 | container/browser locale |
