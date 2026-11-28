# remote-browser — reference environment for `chromium-remote`

A headed Chromium with its own virtual display, exposing two channels:

- **CDP** (port 9222) — what the plugin's `chromium-remote` backend attaches to
- **noVNC** (port 7900) — a web page showing the browser's live screen, where
  a human can watch the agent work and grab the mouse/keyboard at any moment

## The contract comes first

The `chromium-remote` backend requires exactly one thing: a CDP endpoint URL
(`browser.plugins[].config.endpoint`). **This image is a known-good recipe,
not a requirement.** Any browser speaking CDP works — a bare-metal Xvfb+VNC
stack (the spike ran exactly that), a VM, a remote workstation. This recipe
exists because the flag and isolation details below are easy to get wrong and
expensive to re-derive.

## Run it

```sh
docker compose up -d          # or: podman compose up -d (rootless works)
```

Both browser variants build from sibling Dockerfiles — `Dockerfile.chromium`
(default in compose) and `Dockerfile.firefox` — sharing the `start.sh`
entrypoint, which dispatches on the `BROWSER` environment variable. Direct
builds need the flag: `podman build -f Dockerfile.chromium .`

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
- The container runs Chromium as a **non-root user** with `no-new-privileges`.
- **Chromium's sandbox is disabled** in this image: the default container
  seccomp profile blocks the user-namespace clone the sandbox requires. To
  run sandboxed, supply a seccomp profile that permits `clone`/`unshare` for
  user namespaces and set `SANDBOX_FLAGS=()` in `start.sh`. The tradeoff is
  documented rather than hidden.
- **Stateless by default; persistence lives agent-side.** Sessions are
  agent-initiated, and the portal's profile mechanism (storageState:
  cookies + localStorage) is the primary and inspectable store — it covers
  even human-typed MFA logins performed during an agent session. The
  container itself keeps no state unless you opt into the
  `browser-profile` volume (commented in `compose.yaml`), which exists only
  for state storageState cannot express (HTTP auth caches, IndexedDB,
  service workers) at the cost of session material at rest in a host
  volume. The spike-verified `browser.close()` semantics mean agent
  contexts are cleared on disconnect while your noVNC session stays alive
  either way.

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
| `SCREEN_W` / `SCREEN_H` | 1600×1000 | virtual display + window size |
| `CDP_PORT` | 9222 | Externally reachable CDP port (socat listener) |
| `CDP_INTERNAL_PORT` | 9300 | Chromium's DevTools port — loopback inside the container (headed Chromium ignores `--remote-debugging-address`; socat bridges to `CDP_PORT`) |
| `NOVNC_PORT` | 7900 | noVNC web port (container-internal) |
| `TZ` | UTC | set to your locale for honest timezone fingerprinting |
| `LANG` | en_US.UTF-8 | browser locale (`--lang` derives from it) |
