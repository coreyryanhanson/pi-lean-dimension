/**
 * Remote-attach base — shared abstract class for attach backends that
 * connect to a browser someone else started (normally the remote-browser
 * container's Playwright sidecar) instead of launching one. Subclasses are
 * thin: name, capabilities, the connect call, and the engine's connect-error
 * classification. See chromium-remote/ and firefox-remote/.
 *
 * Registration is opt-in via `browser.plugins[]` with `config.endpoint`;
 * attach backends are never in the default fallback list, so a user without
 * a running container never registers one.
 */

import type { Browser } from "playwright";
import {
	DEFAULT_CAPABILITIES,
	type PluginCapabilities,
} from "../../core/plugin-api.js";
import { PlaywrightPluginBase } from "./playwright-plugin.js";

// Attach backends need no local engine binary — /web status reads this to
// suppress the (otherwise misleading) run-/web-install hint.
export const REMOTE_ATTACH_CAPABILITIES: PluginCapabilities = {
	...DEFAULT_CAPABILITIES,
	attach: true,
};

// Bounded connect: Playwright's own defaults are asymmetric (30s for CDP,
// none at all for the connect protocol), so a firewall-dropped endpoint
// would stall a navigate for 30s — or hang until the kernel gives up. The
// resulting TimeoutError folds into the connect-error family via the leaf
// regexes.
export const CONNECT_TIMEOUT_MS = 15_000;

// Repo URL, not a repo-relative path: the backend ships in the npm tarball
// while the recipe stays repo-only, so a relative path would be a broken
// pointer for npm users.
const REMOTE_RECIPE_URL =
	"https://github.com/coreyryanhanson/pi-lean-dimension/tree/main/docker/remote-browser";

export abstract class RemoteAttachPluginBase extends PlaywrightPluginBase {
	// The attached headed browser has an honest UA with matching client
	// hints; forcing any string over it is a bot tell (navigator.userAgent
	// would diverge from the same browser's own Sec-CH-UA/userAgentData).
	protected readonly overrideUserAgent = false;

	protected _endpoint: string | undefined;

	// Compiler-required abstract member; dead code for this family — the
	// base never consults it while overrideUserAgent is false.
	protected get userAgent(): string {
		return "";
	}

	// The InstallError path is unreachable for attach (connect failures do
	// not match the base's launch-error regex), so this hint is dead weight —
	// kept honest with a container-specific string in case it ever surfaces.
	protected get installHint(): string {
		return `Start the browser container; see ${REMOTE_RECIPE_URL}`;
	}

	/**
	 * Connect failures classify themselves on the socket-error family.
	 * ECONNREFUSED = nothing listening (container down / port not published),
	 * ETIMEDOUT = unroutable host (publish/firewall), ECONNRESET = the socket
	 * was torn down mid-handshake. All map onto one message family; do not
	 * split per cause.
	 */
	protected abstract readonly connectErrorRe: RegExp;

	/** Attach to the remote endpoint. */
	protected abstract connect(endpoint: string): Promise<Browser>;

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
				`${this.name}: no endpoint configured — set browser.plugins[].config.endpoint`,
			);
		}
		try {
			const browser = await this.connect(this._endpoint);
			// Version observability: record what was attached to. Never blocks
			// attach or reconnect — this line is the diagnostic for a mismatched
			// sidecar. Gated like the base's _log: raw stderr writes garble the
			// pi TUI (the text lands mid-render and visually sticks inside the
			// chat input until the next full repaint).
			if (process.env.BROWSER_DEBUG === "1") {
				process.stderr.write(
					`[${this.name}] attached to ${browser.version()} at ${this._endpoint}\n`,
				);
			}
			return browser;
		} catch (err: unknown) {
			if (err instanceof Error && this.connectErrorRe.test(err.message)) {
				throw new Error(
					`${this.name}: cannot reach the browser container at ${this._endpoint} — start the browser container; see ${REMOTE_RECIPE_URL} (or wait a few seconds for it to finish starting)`,
				);
			}
			throw err;
		}
	}
}
