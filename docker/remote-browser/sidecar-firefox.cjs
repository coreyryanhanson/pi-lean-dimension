// Launches the image's managed Firefox headed under Xvfb, exposed over
// Playwright's connect protocol. launchServer is the only possible launch
// path: the connect protocol only exists between two Playwright instances,
// and apt firefox cannot speak it. The fixed wsPath keeps the endpoint
// stable and curl-checkable (the GUID default would force plugin-side
// discovery via /json); the guessable path is acceptable — publish rules
// are the exposure control.
const { firefox } = require("playwright");

// No persistent context exists on the launchServer path (no userDataDir
// option), so DATA_DIR is unused in the firefox container — the Dockerfile
// keeps /data/profile only for parity with the chromium image. Profile
// persistence is deliberately plugin-owned: every agent context is a fresh
// newContext carrying per-profile storageState, so the container keeps no
// cookie store of its own and there is no second source of truth to bleed.
// No window-size args: -width/-height makes Firefox open its own startup
// window — an agent-blind, throwaway surface nobody should browse. The
// human's target is the agent's task window, created at the agent's first
// navigate; until then the human sees the boot notice this sidecar opens on
// its own connection below.
// CDP_INTERNAL_PORT is start.sh's existing name — one name for the
// internal ws port across both engines, so the socat bridge target and
// this listener can never drift apart.
const wsPort = Number(process.env.CDP_INTERNAL_PORT || "9300");
const wsPath = process.env.WS_PATH || "/firefox";

(async () => {
	try {
		const server = await firefox.launchServer({
			headless: false,
			// Explicit IPv4 wildcard bind (0.0.0.0 is the IPv4 family — socat's
			// TCP4:127.0.0.1 target and start.sh's /dev/tcp readiness probe stay
			// IPv4). Two reasons not to bind loopback here, unlike the chromium
			// sidecar whose DevTools server does its own loopback bind:
			// (1) launchServer's bind is also its DNS-rebinding guard — a
			// loopback host option makes the server 403 every client whose
			// Host header is not localhost/127.0.0.1/[::1], so an agent
			// connecting via a real host IP (the VM-facing publish) is refused;
			// a non-loopback host option disables the guard (documented:
			// "Pass an explicit address (e.g. 0.0.0.0) to accept connections
			// from the network"). (2) The internal port is inside the
			// container's netns and never published — socat plus the host-side
			// publish rules are the exposure control, same as the chromium
			// image, whose socat listener also binds 0.0.0.0.
			host: "0.0.0.0",
			port: wsPort,
			wsPath,
			// Ownership parity with the CDP path: without this the server
			// treats the connection as owning every context the agent
			// creates and wipes them — pages included — the moment the
			// connection drops, so an agent crash blanks the noVNC desktop.
			// With it, contexts survive disconnect exactly as over CDP,
			// while browser.close() stays connection-only (ignoreStopAndKill
			// holds in both modes). Underscore option = pinned-1.65.1
			// internal surface, verified at build time and pinned by the
			// integration suite; the connect version-gate fences drift
			// regardless.
			_sharedBrowser: true,
		});
		// launchServer emits "close" when the browser process dies — exit
		// non-zero so start.sh's wait -n tears the container down with it,
		// as the chromium sidecar does via context.on("close").
		server.on("close", (code, signal) => {
			console.error(`[sidecar] browser exited (${code ?? signal}) — shutting down`);
			process.exit(1);
		});
		// Boot notice on the sidecar's own connection: it survives every
		// agent connect/disconnect — disconnect cleanup only closes
		// contexts tracked by the dying connection, and this one never
		// dies before the container does. Best-effort, like the chromium
		// sidecar's boot-page goto: a missing boot.html still leaves a
		// bootable container (empty desktop fallback).
		// Explicit loopback URL rather than server.wsEndpoint(): the latter
		// embeds the bind address (ws://0.0.0.0:…), which only connects as
		// loopback thanks to a Linux quirk; 127.0.0.1 says what we mean.
		const boot = await firefox.connect(`ws://127.0.0.1:${wsPort}${wsPath}`)
			.catch(() => null);
		if (boot) {
			// Consume the fresh profile's first window before opening the
			// notice: the first window a juggler Firefox opens is born taller
			// than its final size, so the WM's forced centering (Dockerfile
			// openbox rule) parks it high once the window shrinks to final
			// size — and the agent's first task window would inherit the
			// same offset. The throwaway closes immediately — at most a
			// brief flash at container boot, before anyone is watching.
			await boot.newPage().then((warm) => warm.close()).catch(() => {});
			await boot.newPage()
				.then((page) => page.goto("file:///opt/sidecar/boot.html"))
				.catch(() => {});
		}
	} catch (err) {
		console.error(`[sidecar] launch failed: ${err?.stack || err}`);
		process.exit(1);
	}
})();
