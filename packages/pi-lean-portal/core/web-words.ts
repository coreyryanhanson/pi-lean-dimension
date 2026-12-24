/**
 * Neutral `/web` command vocabulary shared by the `pi-input` spec and
 * profile-name validation. Plain strings only — no `pi-input` import — so
 * shared persistence and backend modules never depend on the command layer.
 */

export const WEB_WORDS = {
	on: "on",
	off: "off",
	learn: "learn",
	status: "status",
	install: "install",
	profile: "profile",
	cookies: "cookies",
	list: "list",
	clear: "clear",
	import: "import",
	export: "export",
	remove: "remove",
	forget: "forget",
	none: "none",
	session: "session",
	create: "create",
	delete: "delete",
	clearAll: "clear-all",
	prune: "prune",
} as const;

/** The tree-wide reserved word set (every selector/fixed choice word). */
export const WEB_RESERVED_WORDS: ReadonlySet<string> = new Set(
	Object.values(WEB_WORDS),
);
