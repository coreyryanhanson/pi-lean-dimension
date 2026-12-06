/**
 * browser-scroll tool definition.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import * as router from "../core/router.js";
import { contentText, executeInteractionTool } from "./utils.js";

export const browserScrollTool = defineTool({
	name: "browser-scroll",
	label: "Scroll Page",
	description:
		"Scroll the page up or down by approximately one viewport height.",
	parameters: Type.Object({
		direction: Type.Union(
			["up", "down"].map((v) => Type.Literal(v)),
			{
				description: "Scroll direction",
			},
		),
	}),

	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		const { direction } = params as { direction: "up" | "down" };
		return executeInteractionTool(
			ctx,
			"Scroll",
			(tid) => router.scroll(tid, direction),
			(result) => ({
				message: `Scrolled ${direction}`,
				details: { direction, elementCount: result.elementCount },
			}),
		);
	},

	renderCall(args, theme, _context) {
		return new Text(
			`${theme.fg("toolTitle", theme.bold("browser-scroll"))} ${theme.fg("dim", args.direction)}`,
			0,
			0,
		);
	},

	renderResult(result, _options, theme, _context) {
		const d = result.details as Record<string, unknown> | undefined;
		if (d?.error)
			return new Text(
				theme.fg("error", contentText(result, "Scroll failed")),
				0,
				0,
			);
		const ec = d?.elementCount as number | undefined;
		return new Text(
			theme.fg(
				"dim",
				`↕ ${d?.direction || "?"}${ec === undefined ? "" : ` · ${ec} elements`}`,
			),
			0,
			0,
		);
	},
});
