/**
 * Chromium Remote Plugin — attach backend over CDP.
 *
 * Thin subclass of PlaywrightPluginBase. Attaches to a browser someone else
 * started — normally the remote-browser container's Playwright sidecar — via
 * `chromium.connectOverCDP(endpoint)`. Never launches a browser itself.
 * All shared logic lives in backends/playwright-base/playwright-plugin.ts.
 *
 * Cleanup semantics over CDP: `browser.close()` only drops the connection;
 * the agent-created task contexts are disposed by the per-task cleanup loop
 * (cleanupAll/cleanup), and the browser process survives disconnect. On any
 * path where that loop does not run (process kill, agent crash), task
 * contexts and windows survive inside the container until it exits — that is
 * deliberate: the human's noVNC session outlives plugin shutdown.
 *
 * Registration is opt-in via `browser.plugins[]` in settings.json with
 * `dir: "chromium-remote"` and `config.endpoint` pointing at the CDP
 * endpoint (e.g. "http://127.0.0.1:9222"). The backend is never in the
 * default fallback list, so a user without a running container never
 * registers it.
 *
 * Status-bar note: the `/web status` "Browsers:" line reflects engine-binary
 * detection only (browser-status.ts → detectInstalledBrowsers), so a
 * chromium-remote-only setup shows `chromium ✗ … (run /web install)` —
 * misleading for this backend, which needs no local binary; the attach log
 * below is the real readiness signal.
 */

import { chromium } from "playwright";
import type { Browser } from "playwright";
import { PlaywrightPluginBase } from "../playwright-base/playwright-plugin.js";
import { DEFAULT_CAPABILITIES } from "../../core/plugin-api.js";

// Repo URL, not a repo-relative path: the backend ships in the npm tarball
// while the recipe stays repo-only, so a relative path would be a broken
// pointer for npm users.
const RECIPE_URL =
	"https://github.com/coreyryanhanson/pi-lean-dimension/tree/main/docker/remote-browser";

// CDP connect failures classify themselves — connectOverCDP probes the
// DevTools HTTP discovery endpoint before opening the socket, so
// ECONNREFUSED = nothing listening (container down / port not published),
// ETIMEDOUT = unroutable host (publish/firewall), ECONNRESET or an
// unparseable discovery response = something answers that is not a DevTools
// endpoint. All map onto one message family; do not split per cause.
const CONNECT_ERROR_RE = /ECONNREFUSED|ETIMEDOUT|ECONNRESET|DevTools/i;

export class ChromiumRemotePlugin extends PlaywrightPluginBase {
	readonly name = "chromium-remote";
	readonly capabilities = DEFAULT_CAPABILITIES;

	private _endpoint: string | undefined;

	// The attached headed browser has an honest UA with matching client
	// hints; forcing any string over it is a bot tell (navigator.userAgent
	// would diverge from the same browser's own Sec-CH-UA/userAgentData).
	protected readonly overrideUserAgent = false;

	// Harmless no-op where nothing gates (the base wraps the grant in
	// try/catch); mirrors the shipped chromium backend.
	protected readonly localNetworkAccess = true;

	// Compiler-required abstract member; dead code for this backend — the
	// base never consults it while overrideUserAgent is false.
	protected get userAgent(): string {
		return "";
	}

	// Over CDP the InstallError path is unreachable (connect failures do not
	// match the base's launch-error regex), so this hint is dead weight —
	// kept honest with a container-specific string in case it ever surfaces.
	protected get installHint(): string {
		return `Start the browser container; see ${RECIPE_URL}`;
	}

	override init(config?: Record<string, unknown>): Promise<void> {
		// parsePluginConfig only checks that `config` is an object, so a
		// missing/malformed endpoint must surface here — deliberately as the
		// launchBrowser() guard below rather than an init-time warning, since
		// init runs for every registered entry whether or not the user intends
		// to use this backend yet.
		const endpoint = config?.["endpoint"];
		this._endpoint =
			typeof endpoint === "string" && endpoint.length > 0
				? endpoint
				: undefined;
		return super.init(config);
	}

	protected async launchBrowser(): Promise<Browser> {
		if (!this._endpoint) {
			throw new Error(
				"chromium-remote: no endpoint configured — set browser.plugins[].config.endpoint",
			);
		}
		try {
			const browser = await chromium.connectOverCDP(this._endpoint);
			// Version observability: record what was attached to. Never blocks
			// attach or reconnect — over CDP no version pairing is enforced,
			// so this line is the diagnostic for a mismatched sidecar.
			// Gated like the base's _log: raw stderr writes garble the pi TUI
			// (the text lands mid-render and visually sticks inside the chat
			// input until the next full repaint).
			if (process.env.BROWSER_DEBUG === "1") {
				process.stderr.write(
					`[chromium-remote] attached to ${browser.version()} at ${this._endpoint}\n`,
				);
			}
			return browser;
		} catch (err: unknown) {
			if (err instanceof Error && CONNECT_ERROR_RE.test(err.message)) {
				throw new Error(
					`chromium-remote: cannot reach the browser container at ${this._endpoint} — start the browser container; see ${RECIPE_URL} (or wait a few seconds for it to finish starting)`,
				);
			}
			throw err;
		}
	}
}

export default ChromiumRemotePlugin;
