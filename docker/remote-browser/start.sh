#!/bin/bash
# Start the reference browser environment: Xvfb + openbox + headed Chromium
# (launched by the Playwright sidecar, exposed over CDP) + x11vnc + noVNC.
# Ports bind inside the container; exposure is controlled by the host-side
# publish rules (compose.yaml / docker|podman run -p).
set -euo pipefail

SCREEN_W="${SCREEN_W:-1600}"
SCREEN_H="${SCREEN_H:-1000}"
CDP_PORT="${CDP_PORT:-9222}"
# Headed Chromium ignores --remote-debugging-address and binds DevTools to
# 127.0.0.1 only (verified: ss shows loopback bind with the flag set). So the
# sidecar opens an internal loopback port and socat exposes it on CDP_PORT.
CDP_INTERNAL_PORT="${CDP_INTERNAL_PORT:-9300}"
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

DATA_DIR="${DATA_DIR:-/data/profile}"
mkdir -p "${DATA_DIR}"

DISPLAY_NUM=99
export "DISPLAY=:${DISPLAY_NUM}"

# The sidecar requires the base image's globally installed playwright
# package; NODE_PATH makes it resolvable from /usr/local/bin.
NODE_PATH="$(npm root -g)"
export NODE_PATH

Xvfb ":${DISPLAY_NUM}" -screen 0 "${SCREEN_W}x${SCREEN_H}x24" -nolisten tcp &
XVFB_PID=$!

# A window manager gives real window stacking, focus, and title bars; the
# human's takeover must be reachable, not lucky by creation order (with two
# concurrent sessions an undecorated occluded window is unreachable).
openbox &
OPENBOX_PID=$!

# The sidecar launches Chromium via Playwright (persistent context on
# DATA_DIR, DevTools on the internal loopback port) and stays alive for as
# long as the browser does. Chromium's sandbox needs the user-namespace
# clone the default container seccomp profile blocks; the sidecar enables
# the sandbox only under CHROMIUM_SANDBOX=1 (see README.md).
node /usr/local/bin/sidecar.cjs &
CHROME_PID=$!

x11vnc -display ":${DISPLAY_NUM}" -rfbport 5900 -localhost \
	-passwd "${VNC_PASSWORD}" -forever -shared &
VNC_PID=$!

# Invoked only via the trap below — shellcheck cannot trace that call path.
# shellcheck disable=SC2317,SC2329
cleanup() {
	kill "${NOVNC_PID}" "${SOCAT_PID}" "${VNC_PID}" "${CHROME_PID}" "${OPENBOX_PID}" "${XVFB_PID}" 2>/dev/null || true
	wait 2>/dev/null || true
}
trap cleanup TERM INT

# Ready means the sidecar's Chromium answers CDP on its internal port. socat
# starts only after this wait: before Chromium is up, the published port
# stays a clean ECONNREFUSED instead of masquerading as a broken endpoint.
CDP_READY=0
for _ in $(seq 1 30); do
	if exec 3<>/dev/tcp/127.0.0.1/"${CDP_INTERNAL_PORT}" 2>/dev/null; then
		exec 3>&- 3<&- || true
		CDP_READY=1
		break
	fi
	sleep 1
done
if [ "${CDP_READY}" -ne 1 ]; then
	echo "[start] CDP did not come up on ${CDP_INTERNAL_PORT} — the browser likely failed to launch; check sidecar output above" >&2
	exit 1
fi

socat TCP-LISTEN:"${CDP_PORT}",fork,reuseaddr,bind=0.0.0.0 \
	TCP4:127.0.0.1:"${CDP_INTERNAL_PORT}" &
SOCAT_PID=$!

websockify --web /usr/share/novnc "${NOVNC_PORT}" localhost:5900 &
NOVNC_PID=$!

echo "[start] ready — CDP on ${CDP_PORT}, noVNC on ${NOVNC_PORT}"

wait -n "${CHROME_PID}"
echo "[start] browser exited — shutting down" >&2
exit 1
