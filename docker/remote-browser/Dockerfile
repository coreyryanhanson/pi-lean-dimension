# Reference environment for the `chromium-remote` and `firefox-remote`
# backends: a headed, Playwright-managed browser with its own virtual
# display, exposed over CDP (chromium) or a `launchServer` connect ws endpoint
# (firefox) for the plugin, and noVNC for a human to watch and intervene. The
# backend's contract is an attach endpoint to a browser launched by
# Playwright; this image is a known-good recipe, not a requirement.
#
# The engine is a build-time choice baked into the image: `--build-arg
# SIDECAR=sidecar-firefox.cjs` selects the firefox sidecar (default
# `sidecar.cjs` = chromium), and the baked `ENV SIDECAR` keeps the image
# self-describing under plain `docker run` without compose-provided
# environment.
#
# The version pin is the base-image tag itself: the ARG feeds FROM, so the
# tag and the PLAYWRIGHT_VERSION string the pin test greps are the same
# number by construction. Bump it only in lockstep with the plugin's
# playwright dependency (enforced by playwright-pin.test.ts) — the pin is
# doubly load-bearing for firefox, because connect() hard-fails on
# major.minor drift where CDP forgave it.
ARG PLAYWRIGHT_VERSION=1.65.1
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble

# Re-declare so the pins are usable inside the build stage (pre-FROM ARGs
# only feed FROM interpolation).
ARG PLAYWRIGHT_VERSION
ARG SIDECAR=sidecar.cjs

# Display stack + VNC + the attach bridge. Node and the Playwright-matched
# browser build come with the base image; the sidecar launches the managed
# browser directly (no executablePath, no apt browser, so browser build and
# Playwright version agree by construction). The sidecar's playwright
# package is installed into its own directory at the pinned version rather
# than relying on the image's global npm layout, with a require check so a
# broken pairing fails the build instead of the first boot.
RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
		openbox \
		xvfb \
		x11vnc \
		novnc \
		websockify \
		socat \
		tini \
		tint2 \
	&& rm -rf /var/lib/apt/lists/* \
# Forced centered placement for browser windows only. The default rc.xml
# already ships <center>yes</center>, but Smart placement centers windows in
# the free area — so once the boot notice occupies the middle of the screen,
# task windows drift around the leftover space. Matched by WM_CLASS, read
# with xwininfo against the pinned playwright build: the Firefox task window
# reports ("Navigator" "firefox-default") — the instance is the stable field
# across Mozilla builds (stable/Nightly/playwright) while the class varies
# — so the rule matches name="Navigator"; Chromium's class is "Chromium". A
# class="*" rule would also grab the tint2 panel, which openbox placement
# rules do match. The grep fails the build if the default rc.xml's
# applications section disappears.
	&& sed -i 's|</applications>|  <application name="Navigator"><position force="yes"><x>center</x><y>center</y></position></application>\n  <application class="Chromium"><position force="yes"><x>center</x><y>center</y></position></application>\n</applications>|' /etc/xdg/openbox/rc.xml \
	&& grep -q '<application name="Navigator"><position force="yes"><x>center</x>' /etc/xdg/openbox/rc.xml \
# Same build-time verify for the taskbar: tint2 falls back to the package's
# system config; if a future base image stops shipping it, fail the build
# rather than the first boot.
	&& test -f /etc/xdg/tint2/tint2rc \
	&& mkdir -p /opt/sidecar \
	&& PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --prefix /opt/sidecar --no-save "playwright@${PLAYWRIGHT_VERSION}" \
	&& node -e "require('/opt/sidecar/node_modules/playwright')"

# Non-root browser user. Chromium runs with its sandbox disabled by default
# here (containers block user namespaces under the default seccomp profile);
# the sidecar re-enables it when CHROMIUM_SANDBOX=1 — see README.md for the
# hardened variant that pairs it with a permissive seccomp profile.
# /data/profile only accumulates the browser's default context (the sidecar's
# boot.html notice page and whatever the human does in the noVNC window); the
# firefox launchServer path has no persistent context at all, so agent-owned
# state never touches /data — profile persistence is plugin-owned
# (per-profile storageState).
RUN useradd --create-home --shell /usr/sbin/nologin browser \
	&& mkdir -p /data/profile \
	&& chown -R browser:browser /data

ENV LANG=en_US.UTF-8
ENV SIDECAR=${SIDECAR}

COPY start.sh /usr/local/bin/start.sh
COPY ${SIDECAR} /opt/sidecar/
COPY boot.html /opt/sidecar/boot.html
RUN chmod +x /usr/local/bin/start.sh

# 9222: the plugin's control channel — CDP for chromium, the connect ws
# endpoint for firefox. 7900: noVNC web UI (consumed by the human). Both are
# published with host-side binding restrictions — the container listening on
# 0.0.0.0 internally is not what exposes them.
EXPOSE 9222 7900
VOLUME /data

USER browser
WORKDIR /home/browser
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start.sh"]
