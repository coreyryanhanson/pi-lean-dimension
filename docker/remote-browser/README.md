# remote-browser — reference environments for the remote backends

A headed browser (Chromium or Firefox) with its own virtual display, exposing
three channels:

- **The attach endpoint** — what the plugin's `chromium-remote` (CDP, port 9222)
  or `firefox-remote` (Playwright connect ws, port 9223) backend attaches to
- **noVNC** (host port 7900 chromium / 7901 firefox) — the browser's live
  screen, where a human can watch the agent work and grab the mouse/keyboard at
  any moment
- **The desktop** — openbox with a tint2 taskbar and forced centered placement:
  every task window is pinned to the middle of the display (windows stack there;
  the taskbar buttons or Alt+Tab reach older ones)

The browser is launched **by Playwright, inside the container**, by a small Node
sidecar (`sidecar.cjs` chromium, `sidecar-firefox.cjs` firefox). This README
keeps the user-facing contract; the _why_ behind every choice below — the
curated launch, the firefox bind, `_sharedBrowser`, the stateless profile, the
version pin — lives once, next to its code, in the sidecar, `compose.yaml`, and
`start.sh`/`Dockerfile` comments.

## The contract comes first

The remote backends require exactly one thing each: an endpoint URL
(`browser.plugins[].config.endpoint`) — an `http://` CDP URL for
`chromium-remote`, a `ws://…/firefox` connect URL for `firefox-remote`. **These
images are known-good recipes, not requirements.** The support boundary is _a
browser owned by a Playwright launch_: for chromium, any Playwright-launched
browser exposing `--remote-debugging-port` (a bare
`chrome --remote-debugging-port` started by hand skips the curated argument set
and is unsupported); for firefox, a `firefox.launchServer({ wsPath })` endpoint
specifically — connect does not speak to anything else. The no-container swap
paths: a user's own `chromium.launch({ args: ["--remote-debugging-port=…"] })`
or own `firefox.launchServer({ wsPath: …, _sharedBrowser: true })` pointed at
the configured endpoint needs no container at all — forgoing isolation and noVNC
while keeping the curated launch by construction. (Firefox's swap path must pass
`_sharedBrowser: true`: without it, launchServer wipes agent contexts when the
connection drops.)

These recipes are exercised manually; CI covers only the Playwright version
lockstep (`playwright-pin.test.ts`), not image builds or container boot.

## Run it

```sh
docker compose up -d remote-browser-chromium   # or: docker compose up -d remote-browser-firefox
```

Direct build: `docker build .` (chromium sidecar, the default) or
`docker build --build-arg SIDECAR=sidecar-firefox.cjs .` — podman works
identically (`podman compose`, `podman build`). The base image tag is the
playwright pin (`ARG PLAYWRIGHT_VERSION` in the `Dockerfile`), bumped only in
lockstep with the plugin's playwright dependency.

Then open noVNC (`http://127.0.0.1:7900/vnc.html` for chromium,
`http://127.0.0.1:7901/vnc.html` for firefox; password: the `VNC_PASSWORD` you
set, or the generated one printed in the container log), and point the backend
at the endpoint in settings.json:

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

- **The attach endpoint is an unauthenticated full-control channel** (CDP /
  connect ws) — treat it like a shell into the profile. Bind it to the interface
  facing the agent and nothing wider (see the comments in `compose.yaml`); never
  expose it to a LAN or the internet — reach it over SSH or a tunnel. The
  container's internal listener port is never published; host-side publish rules
  are the exposure control for both engines.
- **noVNC is password-protected** (never passwordless — a password is generated
  and printed when `VNC_PASSWORD` is unset) but not end-to-end encrypted; keep
  it on loopback and tunnel. The password reaches x11vnc through a read-once
  file, not the command line (`start.sh`).
- **Non-root browser user** with `no-new-privileges`.
- **Chromium's sandbox is disabled by default** (Firefox has no sandbox env
  knob): the default seccomp profile blocks the user-namespace clone the sandbox
  requires, and Playwright injects `--no-sandbox` itself — no launch arg can
  un-inject it. To run sandboxed: a seccomp profile permitting user-namespace
  `clone`/`unshare` plus `CHROMIUM_SANDBOX=1` (the sidecar maps it to
  `chromiumSandbox: true`).
- **Firefox's connect server binds `0.0.0.0`, deliberately** (a loopback bind
  would 403 VM-facing agents via the Host-header guard) — safe because the
  internal port is never published. Full story: `sidecar-firefox.cjs`.
- **Stateless by design; persistence lives agent-side** — agent contexts never
  touch `/data/profile` (the portal's storageState profile machinery is the
  store, covering even human-typed MFA logins). The `browser-profile` volume
  stays off by default: enabling it persists only default-context residue.
  Details: the volume comments in `compose.yaml`.
- **The boot page is a notice, not a workspace** — anything typed there is lost,
  and durable human input (e.g. MFA codes) belongs in the agent's task window.
  If the human navigates it away, the notice returns only on container restart.
- **Disconnect semantics** — graceful cleanup closes each task context before
  dropping the connection; on crash the agent's contexts survive inside the
  container until it exits (that is the point: your noVNC session outlives
  plugin shutdown). Mechanism: `_sharedBrowser: true` in `sidecar-firefox.cjs`.
- **Version coupling (firefox)** — the plugin's playwright major.minor must
  match the image's pin or `connect()` hard-fails (CDP forgives the drift;
  connect does not). Bump both in lockstep, enforced by
  `playwright-pin.test.ts`.

## VM-hosted agents

When the agent runs in a VM (Firecracker, QEMU, or anything else) and the
container runs on the host, publish the attach port on a host address the VM can
reach, keep noVNC on loopback, and allow the VM subnet through the host firewall
for those ports only:

```yaml
ports:
  - "127.0.0.1:7900:7900"
  - "<vm-facing-host-ip>:9222:9222" # chromium attach (CDP)
  # firefox service: same shape, its own host ports:
  # - "127.0.0.1:7901:7900"
  # - "<vm-facing-host-ip>:9223:9222"
```

The plugin's endpoint is then `http://<vm-facing-host-ip>:9222` (chromium) or
`ws://<vm-facing-host-ip>:9223/firefox` (firefox). Two rules of thumb:

- The publish address must be a **real host interface address**. Addresses that
  exist only inside a network namespace (common with tap/veth VM setups) cannot
  be bound by a host-side container — pick the host-side address your VM already
  uses to reach other host services.
- The firewall rule belongs with your VM's own startup/infrastructure
  configuration, scoped to the VM subnet only — never wider.

## Environment variables

Shared by both engines unless marked otherwise; each image bakes its own sidecar
selection, so the same `start.sh` serves both.

| Var                     | Default                | Purpose                                                                                                                                                                                                                                                             |
| ----------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VNC_PASSWORD`          | generated + printed    | x11vnc/noVNC password                                                                                                                                                                                                                                               |
| `SCREEN_W` / `SCREEN_H` | 1600×1000              | virtual display + initial window size (floor ≥ ~1290×855, a Chromium-derived inset figure — Chromium-only; Playwright resizes task windows to viewport + chrome insets itself)                                                                                      |
| `ATTACH_PORT`           | 9222                   | Externally reachable attach port (socat listener)                                                                                                                                                                                                                   |
| `ATTACH_INTERNAL_PORT`  | 9300                   | The sidecar's internal listener port, inside the container's netns only (chromium: DevTools loopback, since headed Chromium ignores `--remote-debugging-address`; firefox: the connect ws listener, per the bind note above); socat bridges either to `ATTACH_PORT` |
| `NOVNC_PORT`            | 7900                   | noVNC web port (container-internal)                                                                                                                                                                                                                                 |
| `SIDECAR`               | `sidecar.cjs`          | Sidecar script selection — baked into the image via build-arg (firefox: `sidecar-firefox.cjs`, frozen as `ENV SIDECAR`); unset means the chromium sidecar                                                                                                           |
| `WS_PATH`               | `/firefox`             | Firefox connect ws path (firefox sidecar only; keep in sync with the endpoint configured in settings.json)                                                                                                                                                          |
| `CHROMIUM_SANDBOX`      | unset (`--no-sandbox`) | Chromium-only: set to `1` to enable Chromium's sandbox (requires a seccomp profile permitting user namespaces)                                                                                                                                                      |
| `TZ`                    | UTC                    | set to your locale for honest timezone fingerprinting                                                                                                                                                                                                               |
| `LANG`                  | en_US.UTF-8            | container/browser locale                                                                                                                                                                                                                                            |
