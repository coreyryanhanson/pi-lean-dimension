# Reference environment for the `chromium-remote` backend: a headed Chromium
# with its own virtual display, exposed over CDP (for the plugin) and noVNC
# (for a human to watch and intervene). The backend's contract is any CDP
# endpoint; this image is a known-good recipe, not a requirement.
FROM debian:trixie-slim

RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		chromium \
		xvfb \
		x11vnc \
		novnc \
		websockify \
		tini \
	&& rm -rf /var/lib/apt/lists/*

# Non-root browser user. Chromium runs with its own sandbox disabled by
# default here (containers block user namespaces under the default seccomp
# profile); see README.md for the hardened variant that enables it.
RUN useradd --create-home --shell /usr/sbin/nologin browser \
	&& mkdir -p /data/profile \
	&& chown -R browser:browser /data

ENV LANG=en_US.UTF-8

COPY start.sh /usr/local/bin/start.sh
RUN chmod +x /usr/local/bin/start.sh

# 9222: CDP (consumed by the plugin). 7900: noVNC web UI (consumed by the
# human). Both are published with host-side binding restrictions — the
# container listening on 0.0.0.0 internally is not what exposes them.
EXPOSE 9222 7900
VOLUME /data

USER browser
WORKDIR /home/browser
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start.sh"]
