/**
 * Firefox Remote Plugin — attach backend over Playwright's connect protocol.
 *
 * Thin subclass of PlaywrightPluginBase. Attaches to a browser someone else
 * started — normally the remote-browser container's Playwright sidecar — via
 * `firefox.connect(endpoint)`. Never launches a browser itself. All shared
 * logic lives in backends/playwright-base/playwright-plugin.ts.
 *
 * Cleanup semantics over the connect protocol: the graceful path is identical
 * to the CDP path (the per-task cleanup loop closes the task contexts, then
 * `browser.close()` only drops the connection). The crash path matches CDP
 * too because the sidecar launches with the launchServer `_sharedBrowser`
 * option: agent contexts and windows survive a dropped connection until the
 * container exits — the container is the trust boundary for that survival.
 * A sidecar without that flag would wipe the agent's contexts (pages
 * included) the moment the connection drops.
 *
 * Profile isolation: every agent context is a fresh `newContext` carrying
 * per-profile `storageState` — the plugin's first-class persistence layer is
 * the sole cookie authority, and the container keeps no cookie store of its
 * own.
 *
 * Swap path: the contract is any `firefox.launchServer({ wsPath })` endpoint,
 * so a user's own local launch is a supported no-container configuration —
 * forgoing isolation and noVNC (mirroring the chromium README's sentence).
 *
 * No default context: nothing is ever exposed as a browser context at boot —
 * the noVNC "Agent not connected" notice is the sidecar's own page on the
 * sidecar's own connection, not a browser context, so it survives every
 * agent connect/disconnect. (In shared-browser mode the agent may see the
 * pre-existing boot context in `contexts()` on connect — inert, the base
 * never enumerates contexts, it only creates its own.)
 *
 * Registration is opt-in via `browser.plugins[]` in settings.json with
 * `dir: "firefox-remote"` and `config.endpoint` pointing at the connect
 * endpoint (e.g. "ws://127.0.0.1:9223/firefox"). The backend is never in the
 * default fallback list, so a user without a running container never
 * registers it.
 *
 * Status-bar note: the `/web status` "Browsers:" line reflects engine-binary
 * detection only (browser-status.ts → detectInstalledBrowsers), so a
 * firefox-remote-only setup shows `firefox ✗ … (run /web install)` —
 * misleading for this backend, which needs no local binary; the attach log
 * below is the real readiness signal.
 */

import { firefox } from "playwright";
import type { Browser } from "playwright";
import { PlaywrightPluginBase } from "../playwright-base/playwright-plugin.js";
import { DEFAULT_CAPABILITIES } from "../../core/plugin-api.js";

// Repo URL, not a repo-relative path: the backend ships in the npm tarball
// while the recipe stays repo-only, so a relative path would be a broken
// pointer for npm users.
const RECIPE_URL =
	"https://github.com/coreyryanhanson/pi-lean-dimension/tree/main/docker/remote-browser";

// Connect failures classify themselves on the socket-error family —
// ECONNREFUSED = nothing listening (container down / port not published),
// ETIMEDOUT = unroutable host (publish/firewall), ECONNRESET = the socket
// was torn down mid-handshake. All map onto one message family. Unlike CDP
// there is no discovery probe, so no "something else answered" alternation —
// a non-ws endpoint surfaces as a raw Playwright error, which is
// self-describing. Deliberately NOT matched: the connect protocol's
// version-mismatch refusal. A mismatch means the container is up, reachable,
// and healthy — its server inspected the client handshake and refused —
// so absorbing it would hand the user start-the-container advice for a
// container that is running; it propagates raw through the fall-through
// below (CDP forgives version drift; connect does not — the hard-fail is
// the feature).
const CONNECT_ERROR_RE = /ECONNREFUSED|ETIMEDOUT|ECONNRESET/i;

export class FirefoxRemotePlugin extends PlaywrightPluginBase {
	readonly name = "firefox-remote";
	readonly capabilities = { ...DEFAULT_CAPABILITIES, engine: "firefox" };

	private _endpoint: string | undefined;

	// The attached headed browser has an honest UA (headless Firefox reports
	// a normal UA too — no Headless token); forcing any string over it is a
	// bot tell (navigator.userAgent would no longer be the browser's own).
	protected readonly overrideUserAgent = false;

	// Firefox posture: the Chrome-138+ local-network gate this mirrors does
	// not exist in Firefox, and the base wraps the grant in try/catch.
	protected readonly localNetworkAccess = false;

	// Compiler-required abstract member; dead code for this backend — the
	// base never consults it while overrideUserAgent is false.
	protected get userAgent(): string {
		return "";
	}

	// Over connect the InstallError path is unreachable (connect failures do
	// not match the base's launch-error regex), so this hint is dead weight —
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
				"firefox-remote: no endpoint configured — set browser.plugins[].config.endpoint",
			);
		}
		try {
			const browser = await firefox.connect(this._endpoint);
			// Version observability: record what was attached to. Never blocks
			// attach or reconnect. Unlike CDP, connect does enforce a
			// major.minor pairing with the remote side — a mismatch fails hard
			// upstream with Playwright's own version box — so this line is the
			// diagnostic for what actually got paired on success.
			// Gated like the base's _log: raw stderr writes garble the pi TUI
			// (the text lands mid-render and visually sticks inside the chat
			// input until the next full repaint).
			if (process.env.BROWSER_DEBUG === "1") {
				process.stderr.write(
					`[firefox-remote] attached to ${browser.version()} at ${this._endpoint}\n`,
				);
			}
			return browser;
		} catch (err: unknown) {
			if (err instanceof Error && CONNECT_ERROR_RE.test(err.message)) {
				throw new Error(
					`firefox-remote: cannot reach the browser container at ${this._endpoint} — start the browser container; see ${RECIPE_URL} (or wait a few seconds for it to finish starting)`,
				);
			}
			// Version mismatch and every other hard-fail propagate raw — no
			// `cause` chaining, so Playwright's version box (both version
			// numbers plus the sync remedy) reaches the user intact.
			throw err;
		}
	}
}

export default FirefoxRemotePlugin;
