#!/bin/bash
# Start the reference browser environment: Xvfb + headed Chromium (CDP) +
# x11vnc + noVNC. Ports bind inside the container; exposure is controlled by
# the host-side publish rules (compose.yaml / docker|podman run -p).
set -euo pipefail

SCREEN_W="${SCREEN_W:-1600}"
SCREEN_H="${SCREEN_H:-1000}"
CDP_PORT="${CDP_PORT:-9222}"
# Headed Chromium ignores --remote-debugging-address and binds DevTools to
# 127.0.0.1 only (verified: ss shows loopback bind with the flag set). So it
# gets an internal loopback port and socat exposes it on CDP_PORT.
CDP_INTERNAL_PORT="${CDP_INTERNAL_PORT:-9300}"
NOVNC_PORT="${NOVNC_PORT:-7900}"
TZ="${TZ:-UTC}"
LANG="${LANG:-en_US.UTF-8}"
export TZ LANG
# Chromium's --lang wants a dash form (en-US); LANG uses an underscore.
LANG_TAG="$(printf '%s' "${LANG%%.*}" | tr '_' '-')"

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

Xvfb ":${DISPLAY_NUM}" -screen 0 "${SCREEN_W}x${SCREEN_H}x24" -nolisten tcp &
XVFB_PID=$!

# Chromium listens on all container interfaces so the host can publish it;
# restricting reach is the publisher's job (-p 127.0.0.1:... or a bind IP).
# Chrome <138 gates public→localhost fetches; LNA is granted per context by
# the plugin, not here. Chromium's sandbox needs the user-namespace clone
# the default container seccomp profile blocks. Override with
# SANDBOX_FLAGS=() when running with a seccomp profile that permits user
# namespaces (see README.md).
SANDBOX_FLAGS=(--no-sandbox --disable-setuid-sandbox)
chromium \
	--user-data-dir="${DATA_DIR}" \
	--remote-debugging-port="${CDP_INTERNAL_PORT}" \
	--window-size="${SCREEN_W},${SCREEN_H}" \
	--lang="${LANG_TAG}" \
	--disable-dev-shm-usage \
	--no-first-run --no-default-browser-check \
	--disable-crash-reporter --disable-breakpad \
	"${SANDBOX_FLAGS[@]}" \
	about:blank &
CHROME_PID=$!

x11vnc -display ":${DISPLAY_NUM}" -rfbport 5900 -localhost \
	-passwd "${VNC_PASSWORD}" -forever -shared &
VNC_PID=$!

socat TCP-LISTEN:"${CDP_PORT}",fork,reuseaddr,bind=0.0.0.0 \
	TCP4:127.0.0.1:"${CDP_INTERNAL_PORT}" &
SOCAT_PID=$!

websockify --web /usr/share/novnc "${NOVNC_PORT}" localhost:5900 &
NOVNC_PID=$!

# Invoked only via the trap below — shellcheck cannot trace that call path.
# shellcheck disable=SC2317
cleanup() {
	kill "${NOVNC_PID}" "${SOCAT_PID}" "${VNC_PID}" "${CHROME_PID}" "${XVFB_PID}" 2>/dev/null || true
	wait 2>/dev/null || true
}
trap cleanup TERM INT

# Ready means chromium's CDP answers on its internal port (socat adds the
# externally reachable one as soon as it starts).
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
	echo "[start] CDP did not come up on ${CDP_INTERNAL_PORT} — chromium likely failed; check its output above" >&2
	exit 1
fi
echo "[start] ready — CDP on ${CDP_PORT}, noVNC on ${NOVNC_PORT}"

wait -n "${CHROME_PID}"
echo "[start] chromium exited — shutting down" >&2
exit 1
