/**
 * Test helper: registers the real `/web` command on a mock pi and runs raw
 * lines through the production handler.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import browserToggle from "../../browser-toggle.js";
import { captureWebHandler, mockPi } from "./mock-pi.js";

export function registerWebForTest(pi: ExtensionAPI) {
	browserToggle(pi);
	return captureWebHandler(pi);
}

export async function runWebForTest(
	raw: string,
	ctx: ExtensionCommandContext,
	pi: ExtensionAPI = mockPi().pi,
): Promise<void> {
	await registerWebForTest(pi)(raw, ctx);
}
