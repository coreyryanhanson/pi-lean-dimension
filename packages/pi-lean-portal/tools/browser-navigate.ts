/**
 * browser-navigate tool definition.
 */

import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import * as router from "../core/router.js";
import { INSTALL_HINT } from "../core/plugin-api.js";
import { resolveApplicableGuides, formatGuideFooter } from "../core/guides.js";
import type { ApplicableGuide } from "../core/guides.js";
import { gatherProfileTiers } from "../core/profile-resolution.js";
import { taskId } from "../core/shared/task-id.js";
import { updateFooterStatus } from "../core/footer-status.js";
import { profileLine, renderExpandedText, contentText } from "./utils.js";

/**
 * Builder for the browser-navigate `strategy` parameter description, listing
 * the actually-configured plugin names so the agent doesn't second-guess
 * which strategies exist (matches what /web status reports).
 *
 * index.ts patches the tool schema with this at registration time; it lives
 * here so the wording stays next to the tool it describes.
 */
export function strategyDescription(
	enabled: string[],
	disabled: string[],
): string {
	const availList = enabled.length > 0 ? enabled.join(", ") : "(none)";
	const disabledClause =
		disabled.length > 0 ? ` Disabled: ${disabled.join(", ")}.` : "";
	return (
		`Backend strategy: "auto" (default) keeps the conversation's active backend when enabled, ` +
		`otherwise uses the first available plugin; specify a registered plugin name to switch. ` +
		`Available: ${availList}.${disabledClause} ` +
		`For stateless HTTP fetches, use web-fetch instead.`
	);
}

export const browserNavigateTool = defineTool({
	name: "browser-navigate",
	label: "Browse Web",
	description:
		"Navigate a browser to a URL and return the page as an accessibility tree with @e1, @e2 element references. " +
		"Omit the URL to resume the conversation's active or parked backend page without navigating. " +
		"Uses the configured browser plugin (default: Chromium). For stateless HTTP fetches without interactive elements, use web-fetch instead.",
	promptSnippet: "Fetch and read web pages in text form",
	promptGuidelines: [
		"Use browser-navigate when you need to interact with a web page using @e1/@e2 element references (click, type, scroll, etc.).",
		"If you just need the page content as Markdown without interactive elements, use web-fetch instead.",
		"Use @e1, @e2 references from the accessibility tree with browser-click and browser-type to interact with page elements.",
		"If snapshot or interaction returns 'No active session', navigate with a URL to establish a session.",
		"Omit url to resume an existing page (active or parked backend) without reloading; provide a URL to navigate or reload.",
		"If the snapshot is truncated, use browser-inspect role=... name=... to find specific elements, or read the cached snapshot file. Avoid browser-snapshot full=true unless you need the entire tree.",
		"When a 📖 guide footer appears in a browser-navigate result, call web-guide for each listed guide before interacting with the page (once each per conversation — skip guides you've already reviewed).",
	],
	parameters: Type.Object({
		url: Type.Optional(
			Type.String({
				description:
					"The URL to navigate to; omit to resume the existing page without navigating",
			}),
		),
		strategy: Type.Optional(
			Type.String({
				// Placeholder — index.ts overwrites this with strategyDescription()
				// (configured plugin names) before registerTool, so it never renders.
				description: 'Backend strategy: "auto" or a registered plugin name.',
			}),
		),
		timeout: Type.Optional(
			Type.Number({
				description: "Timeout in seconds (default: 30, max: 120)",
				minimum: 1,
				maximum: 120,
			}),
		),
		profile: Type.Optional(
			Type.String({
				description:
					"Profile mode: 'session' (default, persist for this conversation), " +
					"'none' (clean slate), or a named profile (e.g. 'shopping', 'work'). " +
					"Named profiles share cookies across subagents like browser tabs. " +
					"A named profile must already exist (the user creates one with " +
					"/web profile create <name>) — a nonexistent name is refused.",
			}),
		),
	}),

	async execute(_toolCallId, params, signal, _onUpdate, ctx) {
		const {
			url,
			strategy = "auto",
			timeout = 30,
			profile,
		} = params as {
			url?: string;
			strategy?: string;
			timeout?: number;
			profile?: string;
		};
		const tid = taskId(ctx);

		const navOptions: router.NavigateOptions = {
			strategy,
			timeout,
			taskId: tid,
		};
		if (signal) navOptions.signal = signal;
		// gatherProfileTiers is the one ambient read point: it snapshots the
		// explicit param alongside the conversation and settings defaults; the
		// resolver owns the precedence merge (core/profile-resolution.ts).
		navOptions.tiers = gatherProfileTiers(ctx, profile);

		const result = await router.navigate(url, navOptions);

		updateFooterStatus(ctx);

		if (!result.success) {
			// A profile-name refusal is a validation failure, not a site failure —
			// return the router's agent-actionable text as its own message.
			if (result.errorKind === "profile-refusal") {
				return {
					content: [{ type: "text", text: result.error ?? "unknown error" }],
					details: {
						error: true,
						errorKind: "profile-refusal",
						backendUsed: result.backendUsed,
						url: result.url,
					},
				};
			}
			// A missing browser executable is an environment problem, not a site
			// failure — tell the user how to fix it. Python backends report a
			// missing venv Playwright wheel with their own pip hint, which /web
			// install cannot fix, so they never set this tag.
			if (result.errorKind === "not-installed") {
				ctx?.ui?.notify(INSTALL_HINT, "warning");
			}

			const remainingLine = result.remainingBackend
				? `Active backend remains: ${result.remainingBackend}`
				: "No active session remains.";
			if (result.errorKind === "cancelled") {
				const cancelledLines = [
					result.error ?? "Navigation cancelled.",
					remainingLine,
				];
				return {
					content: [{ type: "text", text: cancelledLines.join("\n") }],
					details: {
						error: true,
						errorKind: "cancelled",
						backendUsed: result.backendUsed,
						url: result.url,
					},
				};
			}

			const failureLines = [
				`Failed to load page (${result.backendUsed}): ${result.error ?? "unknown error"}`,
				remainingLine,
			];
			return {
				content: [
					{
						type: "text",
						text: failureLines.join("\n"),
					},
				],
				details: {
					error: true,
					backendUsed: result.backendUsed,
					url: result.url,
				},
			};
		}

		const snapshot = result.snapshot;

		const screenshotLine = await router.captureScreenshotLine(tid);

		// ---- Web Guide footer ----
		const applicable = resolveApplicableGuides(
			result.url,
			result.dialogDetected ?? false,
			result.botDetectionWarning ?? false,
		);

		const lines: string[] = [];

		lines.push(
			result.resumed ? "Returned existing page without navigating." : "",
			`Title: ${result.title || "(no title)"}`,
			`URL: ${result.url}`,
			`Backend: ${result.backendUsed}`,
			result.elementCount === undefined
				? ""
				: `Interactive elements: ${result.elementCount}`,
			result.profileMode === undefined ? "" : profileLine(result),
			result.botDetectionWarning
				? "⚠ BOT DETECTION WARNING: This page appears to be protected by " +
						"anti-automation. The content below may be incomplete or show " +
						"a challenge page instead of the actual content."
				: "",
			screenshotLine,
			"",
			snapshot,
		);

		// Append guide footer after page content (only when guides apply)
		const guideFooter = formatGuideFooter(applicable);
		if (guideFooter) {
			lines.push("", guideFooter);
		}

		return {
			content: [{ type: "text", text: lines.filter(Boolean).join("\n") }],
			details: {
				title: result.title,
				url: result.url,
				backendUsed: result.backendUsed,
				elementCount: result.elementCount,
				profileMode: result.profileMode,
				profileName: result.profileName,
				...(applicable.length > 0 ? { guides: applicable } : {}),
			},
		};
	},

	renderCall(args, theme, _context) {
		const parts: string[] = [
			theme.fg("toolTitle", theme.bold("browser-navigate ")),
		];
		parts.push(theme.fg("accent", args.url ? `"${args.url}"` : "(resume)"));
		if (args.strategy && args.strategy !== "auto")
			parts.push(theme.fg("dim", `via ${args.strategy}`));
		return new Text(parts.join(" "), 0, 0);
	},

	renderResult(result, { expanded, isPartial }, theme, _context) {
		if (isPartial) return new Text(theme.fg("warning", "Navigating…"), 0, 0);
		const d = result.details as Record<string, unknown> | undefined;
		if (d?.error) {
			const prefix =
				d.errorKind === "profile-refusal"
					? "Refused"
					: d.errorKind === "cancelled"
						? "Cancelled"
						: "Failed";
			return new Text(
				theme.fg("error", `${prefix}: ${contentText(result, "?")}`),
				0,
				0,
			);
		}

		const title = (d?.title as string) || "(no title)";
		const backend = (d?.backendUsed as string) || "?";
		const url = (d?.url as string) || "";
		const ec = d?.elementCount as number | undefined;
		const pm = d?.profileMode as string | undefined;
		const pn = d?.profileName as string | undefined;
		let text = theme.fg("accent", theme.bold(`🌐 ${title}`));
		text += `\n${theme.fg("dim", url)}`;
		text += `\n${theme.fg("muted", `via ${backend}`)}`;
		if (ec !== undefined) text += ` · ${ec} elements`;
		if (pn) {
			const modeTag = pm === "session" ? "📋" : "👤";
			// Session names are internal (`_session-<id>`) — render the stable label
			const label = pm === "session" ? "session" : pn;
			text += ` ${theme.fg("dim", `${modeTag} ${label}`)}`;
		}

		// Guide badge line (dedicated line below via status)
		const guides = d?.guides as ApplicableGuide[] | undefined;
		if (guides && guides.length > 0) {
			const chips: string[] = [];
			for (const g of guides) {
				if (g.category === "site") {
					chips.push(`${g.icon} guide avail: ${g.shortName}`);
				} else {
					chips.push(`${g.icon} ${g.shortName}`);
				}
			}
			text += `\n${theme.fg("muted", chips.join("  "))}`;
		}

		const content = contentText(result);
		if (expanded) {
			text += "\n";
			text = renderExpandedText(text, theme, content, 500);
		} else {
			text += `\n${theme.fg("muted", `${content.length} chars (expand)`)}`;
		}
		return new Text(text, 0, 0);
	},
});
