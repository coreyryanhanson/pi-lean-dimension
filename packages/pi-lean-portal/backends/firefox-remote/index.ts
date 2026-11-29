/**
 * Firefox Remote Plugin — attach backend over Playwright's connect protocol.
 *
 * Attaches to a browser someone else started — normally the remote-browser
 * container's Playwright sidecar — via `firefox.connect(endpoint)`. Never
 * launches a browser itself. Shared attach logic (endpoint parsing, error
 * classification, BROWSER_DEBUG attach log) lives in
 * backends/playwright-base/remote-attach.ts.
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
 * forgoing isolation and noVNC.
 *
 * No default context: nothing is ever exposed as a browser context at boot —
 * the noVNC "Agent not connected" notice is the sidecar's own page on the
 * sidecar's own connection, not a browser context, so it survives every
 * agent connect/disconnect. (In shared-browser mode the agent may see the
 * pre-existing boot context in `contexts()` on connect — inert, the base
 * never enumerates contexts, it only creates its own.)
 */

import { firefox } from "playwright";
import type { Browser } from "playwright";
import {
	CONNECT_TIMEOUT_MS,
	RemoteAttachPluginBase,
} from "../playwright-base/remote-attach.js";
import { DEFAULT_CAPABILITIES } from "../../core/plugin-api.js";

// Timeout = bounded connect gave up (see CONNECT_TIMEOUT_MS) — same family.
// Deliberately NOT matched: the connect protocol's version-mismatch refusal.
// A mismatch means the container is up, reachable, and healthy — its server
// inspected the client handshake and refused — so absorbing it would hand
// the user start-the-container advice for a container that is running; it
// propagates raw through the base's fall-through (CDP forgives version
// drift; connect does not — the hard-fail is the feature). Its message
// carries no "Timeout" substring, so the token cannot catch it.
const CONNECT_ERROR_RE = /ECONNREFUSED|ETIMEDOUT|ECONNRESET|Timeout/i;

export class FirefoxRemotePlugin extends RemoteAttachPluginBase {
	readonly name = "firefox-remote";
	readonly capabilities = { ...DEFAULT_CAPABILITIES, engine: "firefox" };

	protected override readonly connectErrorRe = CONNECT_ERROR_RE;

	protected async connect(endpoint: string): Promise<Browser> {
		// Unlike CDP, connect enforces a major.minor pairing with the remote
		// side — a mismatch fails hard upstream with Playwright's own version
		// box, so the base's attach log is the diagnostic for what actually
		// got paired on success.
		return firefox.connect(endpoint, { timeout: CONNECT_TIMEOUT_MS });
	}
}

export default FirefoxRemotePlugin;
