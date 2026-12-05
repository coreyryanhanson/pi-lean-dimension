// Launches the image's managed Chromium headed under Xvfb with DevTools open
// on a loopback TCP port, so the plugin can attach over CDP while the
// sidecar's own pipe transport keeps the browser process alive. Launching
// through Playwright is load-bearing: it injects the full curated argument
// set (throttling disables, --enable-unsafe-swiftshader) that the attached
// plugin relies on, and user args are additive-only — they can never replace
// what Playwright injects.
const { chromium } = require("playwright");

const dataDir = process.env.DATA_DIR || "/data/profile";
const attachPort = process.env.ATTACH_INTERNAL_PORT || "9300";
const screenW = process.env.SCREEN_W || "1600";
const screenH = process.env.SCREEN_H || "1000";

(async () => {
	try {
		const context = await chromium.launchPersistentContext(dataDir, {
			headless: false,
			// Playwright injects --no-sandbox unless this is true, and no launch
			// arg can un-inject it — sandboxing is controlled through this
			// option, not flags (see README.md for the hardened variant).
			chromiumSandbox: process.env.CHROMIUM_SANDBOX === "1",
			args: [
				`--remote-debugging-port=${attachPort}`,
				`--window-size=${screenW},${screenH}`,
			],
		});
		// The persistent context is the browser's default context (its boot page
		// is what the noVNC human sees). Agent contexts are incognito over CDP
		// and never touch dataDir. When the browser dies, exit non-zero so
		// start.sh tears the container down with it.
		context.on("close", () => {
			console.error("[sidecar] browser exited — shutting down");
			process.exit(1);
		});
		// Replace the blank startup page with the boot notice (non-fatal if it
		// is missing — a custom sidecar without the file still boots).
		await context
			.pages()[0]
			?.goto("file:///opt/sidecar/boot.html")
			.catch(() => {});
	} catch (err) {
		console.error(`[sidecar] launch failed: ${err?.stack || err}`);
		process.exit(1);
	}
})();
