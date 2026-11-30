#!/bin/bash
# Start the reference browser environment: Xvfb + openbox + headed browser
# (launched by the engine's Playwright sidecar, exposed over CDP or the
# connect ws endpoint) + x11vnc + noVNC. Ports bind inside the container;
# exposure is controlled by the host-side publish rules (compose.yaml /
# docker|podman run -p).
set -euo pipefail

SCREEN_W="${SCREEN_W:-1600}"
SCREEN_H="${SCREEN_H:-1000}"
ATTACH_PORT="${ATTACH_PORT:-9222}"
# The internal listener is unreachable from outside the container's netns —
# socat exposes it on ATTACH_PORT. (chromium: Playwright's DevTools
# binds 127.0.0.1; firefox: launchServer binds 0.0.0.0, because its loopback
# Host-header guard would refuse VM-facing clients — see sidecar-firefox.cjs.)
ATTACH_INTERNAL_PORT="${ATTACH_INTERNAL_PORT:-9300}"
# Sidecar selection: each image bakes its own SIDECAR env (sidecar-firefox.cjs
# in the firefox image); unset means the chromium sidecar, so the landed
# chromium container behaves exactly as before.
SIDECAR="${SIDECAR:-sidecar.cjs}"
NOVNC_PORT="${NOVNC_PORT:-7900}"
TZ="${TZ:-UTC}"
LANG="${LANG:-en_US.UTF-8}"
export TZ LANG

# VNC password: generated and printed when not provided, so the VNC layer is
# never accidentally passwordless.
if [ -z "${VNC_PASSWORD:-}" ]; then
	VNC_PASSWORD="$(head -c 24 /dev/urandom | base64 | tr -d '/+=' | head -c 16)"
	echo "[start] VNC_PASSWORD not set — generated: ${VNC_PASSWORD}"
fi

# The password is handed to x11vnc through a read-once file instead of
# -passwd: a command-line argument is world-readable via /proc/<pid>/cmdline.
# The rm: prefix makes x11vnc delete the file after its first read.
VNC_PWFILE="$(mktemp)"
printf '%s\n' "${VNC_PASSWORD}" > "${VNC_PWFILE}"

DATA_DIR="${DATA_DIR:-/data/profile}"
mkdir -p "${DATA_DIR}"

DISPLAY_NUM=99
export "DISPLAY=:${DISPLAY_NUM}"

Xvfb ":${DISPLAY_NUM}" -screen 0 "${SCREEN_W}x${SCREEN_H}x24" -nolisten tcp &
XVFB_PID=$!

# A window manager gives real window stacking, focus, and title bars; the
# human's takeover must be reachable, not lucky by creation order (with two
# concurrent sessions an undecorated occluded window is unreachable).
openbox &
OPENBOX_PID=$!

# Taskbar so the noVNC human can see and switch between task windows by
# clicking buttons instead of knowing openbox keys (Alt+Tab still works).
tint2 &
TINT2_PID=$!

# The sidecar (with its own pinned playwright install under /opt/sidecar)
# launches the browser via Playwright — chromium: persistent context on
# DATA_DIR with DevTools on the internal loopback port; firefox: launchServer
# with the connect ws endpoint on it — and stays alive for as long as the
# browser does. Chromium's sandbox needs the user-namespace clone the default
# container seccomp profile blocks; the chromium sidecar enables the sandbox
# only under CHROMIUM_SANDBOX=1 (see README.md).
node "/opt/sidecar/${SIDECAR}" &
CHROME_PID=$!

x11vnc -display ":${DISPLAY_NUM}" -rfbport 5900 -localhost \
	-passwdfile "rm:${VNC_PWFILE}" -forever -shared &
VNC_PID=$!

# Invoked only via the trap below — shellcheck cannot trace that call path.
# shellcheck disable=SC2317,SC2329
cleanup() {
	kill "${NOVNC_PID}" "${SOCAT_PID}" "${VNC_PID}" "${CHROME_PID}" "${OPENBOX_PID}" "${TINT2_PID}" "${XVFB_PID}" 2>/dev/null || true
	rm -f "${VNC_PWFILE}"
	wait 2>/dev/null || true
}
# SOCAT_PID/NOVNC_PID are assigned only after the readiness loop below; init
# them so a TERM during boot cannot hit set -u inside the trap.
SOCAT_PID=""
NOVNC_PID=""
trap cleanup TERM INT

# Ready means the sidecar's browser answers on its internal port (the ws
# connect endpoint for firefox, CDP for chromium). socat starts only after
# this wait: before the browser is up, the published port stays a clean
# ECONNREFUSED instead of masquerading as a broken endpoint.
ATTACH_READY=0
for _ in $(seq 1 30); do
	if exec 3<>/dev/tcp/127.0.0.1/"${ATTACH_INTERNAL_PORT}" 2>/dev/null; then
		exec 3>&- 3<&- || true
		ATTACH_READY=1
		break
	fi
	sleep 1
done
if [ "${ATTACH_READY}" -ne 1 ]; then
	echo "[start] the sidecar's attach endpoint did not come up on ${ATTACH_INTERNAL_PORT} — the browser likely failed to launch; check sidecar output above" >&2
	exit 1
fi

socat TCP-LISTEN:"${ATTACH_PORT}",fork,reuseaddr,bind=0.0.0.0 \
	TCP4:127.0.0.1:"${ATTACH_INTERNAL_PORT}" &
SOCAT_PID=$!

websockify --web /usr/share/novnc "${NOVNC_PORT}" localhost:5900 &
NOVNC_PID=$!

echo "[start] ready — attach endpoint on ${ATTACH_PORT}, noVNC on ${NOVNC_PORT}"

wait -n "${CHROME_PID}"
echo "[start] browser exited — shutting down" >&2
exit 1
