/**
 * Test-only thin adapter: routes a raw `/api …` argument line through the
 * production spec and handler map, so family tests keep raw-input shape
 * without duplicating dispatch.
 */

import type {
	ExtensionAPI,
	ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { createApiHandlers, dispatchApiCommand } from "../core/api-command.js";

export async function runApiForTest(
	raw: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const handlers = createApiHandlers({
		pi: {} as ExtensionAPI,
		apiToolset: { enable: () => [], disable: () => [], isEnabled: () => false },
		learnToolset: {
			enable: () => [],
			disable: () => [],
			isEnabled: () => false,
		},
		learnToolNames: "learn tools",
	});
	await dispatchApiCommand(handlers, raw, ctx);
}
