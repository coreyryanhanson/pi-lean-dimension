# remote-browser — reference environment for `chromium-remote`

A headed Chromium with its own virtual display, exposing two channels:

- **CDP** (port 9222) — what the plugin's `chromium-remote` backend attaches to
- **noVNC** (port 7900) — a web page showing the browser's live screen, where
  a human can watch the agent work and grab the mouse/keyboard at any moment

The browser is launched **by Playwright, inside the container**: a small Node
sidecar runs `chromium.launchPersistentContext(DATA_DIR, { headless: false })`
with DevTools open on a loopback port (bridged to 9222 by socat). That is not
an implementation detail — attaching to a browser launched by hand cannot
reproduce Playwright's curated argument set, and that set is load-bearing
(throttling disables keep the agent's settle windows honest while the human's
noVNC window overlaps or covers the agent's; `--enable-unsafe-swiftshader`
provides the software WebGL the fingerprint posture counts on).

## The contract comes first

The `chromium-remote` backend requires exactly one thing: a CDP endpoint URL
(`browser.plugins[].config.endpoint`). **This image is a known-good recipe,
not a requirement.** The support boundary is *any Playwright-launched
browser*: a browser a human started by hand (a bare
`chrome --remote-debugging-port` command) skips Playwright's curated argument
set and is unsupported. The no-container swap path: a user's own
`chromium.launch({ args: ["--remote-debugging-port=…"] })` pointed at the
configured endpoint needs no container at all — forgoing isolation and noVNC
while keeping the curated argument set by construction.

This recipe exists because the flag and isolation details below are easy to
get wrong and expensive to re-derive.

## Run it

```sh
docker compose up -d          # or: podman compose up -d (rootless works)
```

Direct build: `podman build -f Dockerfile.chromium .` — the base image tag is
the playwright pin (`ARG PLAYWRIGHT_VERSION`), bumped only in lockstep with
the plugin's playwright dependency.

Then open `http://127.0.0.1:7900/vnc.html` (noVNC password: the
`VNC_PASSWORD` you set, or the generated one printed in the container log),
and point the backend at `http://127.0.0.1:9222` in settings.json:

```json
{
  "name": "chromium-remote",
  "dir": "chromium-remote",
  "enabled": true,
  "config": { "endpoint": "http://127.0.0.1:9222" }
}
```

This directory is **not part of the npm tarball** and the extension never
builds, starts, or downloads the container for you.

## Security posture

- **CDP is an unauthenticated full-control channel** — treat it like a shell
  into the profile. Bind it to the interface facing the agent and nothing
  wider (see the comments in `compose.yaml`). Never expose it to a LAN or the
  internet; reach it over SSH or a tunnel from other devices.
- **noVNC is password-protected** (never passwordless — a password is
  generated and printed when `VNC_PASSWORD` is unset), but it is not
  end-to-end encrypted; keep it on loopback and tunnel.
- The container runs the browser as a **non-root user** with
  `no-new-privileges`.
- **Chromium's sandbox is disabled** in this image: the default container
  seccomp profile blocks the user-namespace clone the sandbox requires, so
  Playwright injects `--no-sandbox` itself. To run sandboxed, supply a
  seccomp profile that permits `clone`/`unshare` for user namespaces and set
  `CHROMIUM_SANDBOX=1`, which the sidecar maps to `chromiumSandbox: true` —
  no launch arg can un-inject Playwright's own `--no-sandbox`, so the knob is
  an option, not a flag. The tradeoff is documented rather than hidden.
- **Stateless by design; persistence lives agent-side.** Agent contexts are
  incognito over CDP and never touch `/data/profile` — everything the agent
  creates (IndexedDB, service workers, HTTP-auth caches included) dies with
  the per-navigate context churn, and the portal's profile mechanism
  (storageState: cookies + localStorage) is the primary and inspectable
  store — it covers even human-typed MFA logins performed during an agent
  session. `/data/profile` accumulates only the browser's default context
  (the sidecar's `boot.html` notice page and whatever the human does in
  the noVNC window), which is why the `browser-profile` volume stays off by
  default:
  enabling it persists only that default context while putting session
  material at rest in a host volume.
- **The boot page is a notice, not a workspace.** The sidecar navigates the
  default context's startup page to `boot.html` ("Agent not connected —
  anything you do in this window will be lost"). If the human navigates the
  window elsewhere, the notice does not come back until the container
  restarts, and nothing typed in that window ever reaches the agent's
  storageState — durable human input belongs in the agent's task window
  (see the stateless bullet above).
- **Disconnect semantics:** dropping the CDP connection does **not** clear
  the agent's contexts — the plugin's per-task cleanup loop closes each
  task's context explicitly *before* dropping the connection, and the
  browser process survives the disconnect either way (the sidecar's pipe
  transport holds it). If that loop does not run (process kill, crash), the
  agent's contexts and windows survive inside the container until the
  container exits. The surviving browser is the desired behavior: your
  noVNC session outlives plugin shutdown.

## VM-hosted agents

When the agent runs in a VM (Firecracker, QEMU, or anything else) and the
container runs on the host, publish CDP on a host address the VM can reach,
keep noVNC on loopback, and allow the VM subnet through the host firewall for
those ports only:

```yaml
    ports:
      - "127.0.0.1:7900:7900"
      - "<vm-facing-host-ip>:9222:9222"
```

The plugin's endpoint is then `http://<vm-facing-host-ip>:9222`. Two rules of
thumb:

- The publish address must be a **real host interface address**. Addresses
  that exist only inside a network namespace (common with tap/veth VM
  setups) cannot be bound by a host-side container — pick the host-side
  address your VM already uses to reach other host services.
- The firewall rule belongs with your VM's own startup/infrastructure
  configuration, scoped to the VM subnet only — never wider.

## Environment variables

| Var | Default | Purpose |
| --- | --- | --- |
| `VNC_PASSWORD` | generated + printed | x11vnc/noVNC password |
| `SCREEN_W` / `SCREEN_H` | 1600×1000 | virtual display + initial window size (the floor that matters is ≥ ~1290×855; Playwright resizes task windows to viewport + chrome insets itself) |
| `CDP_PORT` | 9222 | Externally reachable CDP port (socat listener) |
| `CDP_INTERNAL_PORT` | 9300 | The sidecar's DevTools port — loopback inside the container (headed Chromium ignores `--remote-debugging-address`; socat bridges to `CDP_PORT`) |
| `NOVNC_PORT` | 7900 | noVNC web port (container-internal) |
| `CHROMIUM_SANDBOX` | unset (`--no-sandbox`) | set to `1` to enable Chromium's sandbox (requires a seccomp profile permitting user namespaces) |
| `TZ` | UTC | set to your locale for honest timezone fingerprinting |
| `LANG` | en_US.UTF-8 | container/browser locale |
