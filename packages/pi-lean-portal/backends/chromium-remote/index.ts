/**
 * Chromium Remote Plugin — attach backend over CDP.
 *
 * Attaches to a browser someone else started — normally the remote-browser
 * container's Playwright sidecar — via `chromium.connectOverCDP(endpoint)`.
 * Never launches a browser itself. Shared attach logic (endpoint parsing,
 * error classification, BROWSER_DEBUG attach log) lives in
 * backends/playwright-base/remote-attach.ts.
 *
 * Cleanup semantics over CDP: `browser.close()` only drops the connection;
 * the agent-created task contexts are disposed by the per-task cleanup loop
 * (cleanupAll/cleanup), and the browser process survives disconnect. On any
 * path where that loop does not run (process kill, agent crash), task
 * contexts and windows survive inside the container until it exits — that is
 * deliberate: the human's noVNC session outlives plugin shutdown.
 */

import { chromium } from "playwright";
import type { Browser } from "playwright";
import {
	CONNECT_TIMEOUT_MS,
	RemoteAttachPluginBase,
} from "../playwright-base/remote-attach.js";
import { DEFAULT_CAPABILITIES } from "../../core/plugin-api.js";

// CDP connect failures carry one extra cause beyond the socket family:
// connectOverCDP probes the DevTools HTTP discovery endpoint before opening
// the socket, so ECONNRESET or an unparseable discovery response = something
// answers that is not a DevTools endpoint. Timeout = bounded connect gave up
// (see CONNECT_TIMEOUT_MS) — same family.
const CONNECT_ERROR_RE = /ECONNREFUSED|ETIMEDOUT|ECONNRESET|DevTools|Timeout/i;

export class ChromiumRemotePlugin extends RemoteAttachPluginBase {
	readonly name = "chromium-remote";
	readonly capabilities = DEFAULT_CAPABILITIES;

	// Grant the Chrome-138+ local network access gate (the base wraps the
	// grant in try/catch).
	protected override readonly localNetworkAccess = true;

	protected override readonly connectErrorRe = CONNECT_ERROR_RE;

	protected async connect(endpoint: string): Promise<Browser> {
		// Over CDP no version pairing is enforced, so the base's attach log is
		// the diagnostic for a mismatched sidecar.
		return chromium.connectOverCDP(endpoint, { timeout: CONNECT_TIMEOUT_MS });
	}
}

export default ChromiumRemotePlugin;
