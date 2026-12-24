/**
 * Browser Cookies management — the `/web cookies` leaf handler map.
 *
 * Each flow lives in its own module: read/list/export (`cookies-read.ts`),
 * clear (`cookies-clear.ts`), curated removal (`cookies-remove.ts`), and
 * import (`cookies-import.ts`). Shared target resolution and live-vs-disk
 * dispatch live in `cookies-shared.ts`.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	type CommandPaths,
	type HandlerInput,
	type Handlers,
} from "pi-input/command";
import type { webSpec } from "./core/web-spec.js";
import { clearCookies } from "./cookies-clear.js";
import { importCookies } from "./cookies-import.js";
import { exportCookies, listCookies } from "./cookies-read.js";
import { curateCookies } from "./cookies-remove.js";

type CookiePath = Extract<CommandPaths<typeof webSpec>, `cookies/${string}`>;

/** The `/web cookies` leaf handlers, keyed by spec path. */
export const cookieHandlers = {
	"cookies/list": async (ctx: ExtensionCommandContext) => {
		await listCookies(ctx);
	},

	"cookies/clear": async (
		ctx: ExtensionCommandContext,
		input: HandlerInput<"cookies/clear">,
	) => {
		await clearCookies(ctx, input.flags.get("confirm") === true);
	},

	"cookies/remove": async (
		ctx: ExtensionCommandContext,
		input: HandlerInput<"cookies/remove">,
	) => {
		await curateCookies(
			ctx,
			"remove",
			input.args[0],
			input.flags.get("confirm") === true,
		);
	},

	"cookies/forget": async (
		ctx: ExtensionCommandContext,
		input: HandlerInput<"cookies/forget">,
	) => {
		await curateCookies(
			ctx,
			"forget",
			input.args[0],
			input.flags.get("confirm") === true,
		);
	},

	"cookies/export": async (
		ctx: ExtensionCommandContext,
		input: HandlerInput<"cookies/export">,
	) => {
		await exportCookies(ctx, input.args[0]);
	},

	"cookies/import": async (
		ctx: ExtensionCommandContext,
		input: HandlerInput<"cookies/import">,
	) => {
		await importCookies(ctx, input.args[0]);
	},
} satisfies Pick<Handlers<typeof webSpec, ExtensionCommandContext>, CookiePath>;
