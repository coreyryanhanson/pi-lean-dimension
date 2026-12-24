/**
 * The `/web` command spec — pi-input-driven routing, help, and refusals.
 *
 * Every `/web` family routes through this spec: the root toggle/status/
 * install verbs, `profile`, and `cookies`. Bare `/web`, bare group input, and
 * unmatched root input fall to pi-input's own help and refusal routes.
 */

import { defineCommand, defineGroup, fixed, free } from "pi-input/command";
import { WEB_WORDS as W } from "./web-words.js";

/** The toggle rule's fixed options; the handler classifies the matched word
 *  through pi-input's `optionOf`. */
export const WEB_TOGGLE_OPTIONS = [
	fixed(W.on),
	fixed(W.off),
	fixed(W.learn),
] as const;

/** The profile name-mutator options, sharing the required `<name>` slot. */
export const WEB_MUTATE_OPTIONS = [
	fixed(W.create),
	fixed(W.clear),
	fixed(W.delete),
] as const;

/** The profile bulk-destructor options, sharing the `--confirm` flag. */
export const WEB_BULK_OPTIONS = [fixed(W.clearAll), fixed(W.prune)] as const;

/** The profile switch options: two mode words plus any named profile. */
export const WEB_SWITCH_OPTIONS = [
	fixed(W.none),
	fixed(W.session),
	free("name"),
] as const;

const CONFIRM_FLAG = {
	kind: "bool" as const,
	name: "confirm",
	description: "confirm without prompting",
};

const cookies = defineGroup({
	rules: [
		{
			id: "list",
			match: { kind: "words", word: W.list },
			summary: "List saved cookies",
		},
		{
			id: "clear",
			match: { kind: "words", word: W.clear },
			summary: "Clear stored cookies",
			flags: [CONFIRM_FLAG],
		},
		{
			id: "import",
			match: { kind: "words", word: W.import },
			slots: [{ kind: "word", name: "file", optional: true }],
			summary: "Import cookies",
		},
		{
			id: "export",
			match: { kind: "words", word: W.export },
			slots: [{ kind: "word", name: "file", optional: true }],
			summary: "Export cookies",
		},
		{
			id: "remove",
			match: { kind: "words", word: W.remove },
			slots: [{ kind: "word", name: "name", optional: true }],
			summary: "Remove one cookie",
			flags: [CONFIRM_FLAG],
		},
		{
			id: "forget",
			match: { kind: "words", word: W.forget },
			slots: [{ kind: "word", name: "domain", optional: true }],
			summary: "Forget a domain",
			flags: [CONFIRM_FLAG],
		},
	],
});

const profile = defineGroup({
	rules: [
		{
			id: "switch",
			match: { kind: "choice", options: WEB_SWITCH_OPTIONS },
			summary: "Switch to a profile",
		},
		{
			id: "list",
			match: { kind: "words", word: W.list },
			summary: "List saved profiles",
		},
		{
			id: "mutate",
			match: { kind: "choice", options: WEB_MUTATE_OPTIONS },
			slots: [{ kind: "word", name: "name" }],
			summary: "Manage a profile",
		},
		{
			id: "bulk",
			match: { kind: "choice", options: WEB_BULK_OPTIONS },
			summary: "Remove profiles in bulk",
			flags: [CONFIRM_FLAG],
		},
	],
});

export const webSpec = defineCommand({
	name: "web",
	rules: [
		{
			id: "toggle",
			match: { kind: "choice", options: WEB_TOGGLE_OPTIONS },
			summary: "Toggle browser state",
		},
		{
			id: "status",
			match: { kind: "words", word: W.status },
			summary: "Detailed status",
		},
		{
			id: "install",
			match: { kind: "words", word: W.install },
			summary: "Install browser builds",
			flags: [
				{
					kind: "bool",
					name: "chromium",
					description: "install the Chromium build",
				},
				{
					kind: "bool",
					name: "firefox",
					description: "install the Firefox build",
				},
			],
		},
		{
			id: "profile",
			match: { kind: "words", word: W.profile },
			sub: profile,
			summary: "Manage browser profiles",
		},
		{
			id: "cookies",
			match: { kind: "words", word: W.cookies },
			sub: cookies,
			summary: "Manage stored cookies",
		},
	],
});
