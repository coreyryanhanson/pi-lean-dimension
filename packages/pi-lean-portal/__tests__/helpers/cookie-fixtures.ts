/**
 * Shared fixtures for the cookie-command and live-jars test suites: mock
 * plugin/session registration, on-disk saved-state helpers, and mock-jar
 * cookie shapes. Each test file keeps its own profile-tree teardown; the
 * fixtures here are stateless apart from the plugin-name counter.
 */

import { readFileSync } from "node:fs";
import { vi } from "vitest";
import { pluginRegistry } from "../../core/plugin-registry.js";
import { sessionManager } from "../../core/shared/session-manager.js";
import {
	profileFilePath,
	saveStorageState,
} from "../../core/shared/storage-state.js";
import { taskId } from "../../core/shared/task-id.js";
import { MockPlugin, makeConfig } from "./mock-plugin.js";
import { seedSession } from "./session-fixtures.js";
import { mockCtx } from "./mock-pi.js";

type Ctx = ReturnType<typeof mockCtx>;

let pluginCounter = 0;

/** Register a mock plugin and create an active live session. Pass
 *  `{ preNav: true }` for a profiled record whose first navigation has not
 *  resolved yet — no `currentUrl`, invisible to the display filter. */
export function addLiveSession(
	profileName: string | undefined,
	taskKey = "browser-1",
	opts: { preNav?: boolean } = {},
): MockPlugin {
	const plugin = new MockPlugin(`mock-${++pluginCounter}`);
	pluginRegistry.register(plugin, makeConfig({ name: plugin.name }));
	const s = seedSession(taskKey, plugin.name);
	if (!opts.preNav) s.currentUrl = "https://example.com/";
	if (profileName !== undefined) s.profileName = profileName;
	// A live session record corresponds to a context entry on the plugin —
	// what hasLiveContext probes.
	plugin.liveTaskIds.add(s.contextKey);
	return plugin;
}

/** Read the saved storage-state.json for a profile. */
export function readState(profileName: string): {
	cookies: Array<Record<string, unknown>>;
	origins: unknown[];
} {
	return JSON.parse(readFileSync(profileFilePath(profileName), "utf-8"));
}

/** Cookie lookup by name (assumes unique names in the fixture). */
export function findCookie(
	state: ReturnType<typeof readState>,
	name: string,
): Record<string, unknown> | undefined {
	return state.cookies.find((c) => c.name === name);
}

/** A full StoredCookie-shaped fixture cookie for the saved store. */
export function savedCookie(
	name: string,
	domain = "example.com",
	path = "/",
	value = "saved-v",
) {
	return {
		name,
		value,
		domain,
		path,
		expires: 1999999999,
		httpOnly: false,
		secure: false,
		sameSite: "Lax" as const,
	};
}

/** Save a batch of cookies into a profile's on-disk state. */
export function saveCookies(
	profile: string,
	cookies: ReturnType<typeof savedCookie>[],
): void {
	saveStorageState(profile, { cookies, origins: [] });
}

/** Save one cookie into a profile's on-disk state (creates the profile). */
export function saveCookie(profile: string, name = "saved", value = "v"): void {
	saveCookies(profile, [savedCookie(name, "example.com", "/", value)]);
}

/** A jar-cookie fixture (the mock's getCookies shape). */
export function jarCookie(
	name: string,
	domain = "example.com",
	path = "/",
	value = "v",
) {
	return { name, value, domain, path };
}

/** Configure the mock's liveness probe. `live` is a fixed answer, or a
 * zero-arg function for multi-call sequences (dispatch asks once, failure
 * classification asks again). */
export function withProbe(
	plugin: MockPlugin,
	live: boolean | (() => boolean),
): void {
	plugin.hasLiveContext = typeof live === "function" ? vi.fn(live) : () => live;
}

/** Last notify message dispatched to the mock UI. */
export function lastNotify(ctx: Ctx): string {
	const calls = ctx.ui.notify.mock.calls as unknown as Array<[string, string]>;
	return calls[calls.length - 1]?.[0] ?? "";
}

/** All notify messages. */
export function allNotifies(ctx: Ctx): string {
	return (ctx.ui.notify.mock.calls as unknown as Array<[string, string]>)
		.map((c) => c[0])
		.join("\n");
}

/** The own session's taskId for the default mock pi session id. */
export function ownTid(): string {
	return taskId({ sessionManager: { getSessionId: () => "test-session-id" } });
}

/** The own session's plugin-facing context key for the default mock session. */
export function ownContextKey(): string {
	const record = sessionManager.getActiveSession(ownTid());
	if (!record) throw new Error("own session not created");
	return record.contextKey;
}
