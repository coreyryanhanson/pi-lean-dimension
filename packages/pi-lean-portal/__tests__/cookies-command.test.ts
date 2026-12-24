/**
 * Tests for /web cookies subcommands: dispatch, target resolution, and
 * flow behavior through the production /web spec.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
	rmSync,
	writeFileSync,
	readFileSync,
	existsSync,
	mkdirSync,
} from "node:fs";
import { join } from "node:path";
import { MAX_COOKIE_IMPORT_MB } from "../core/shared/cookie-import.js";
import { unreachableJarNotice } from "../cookie-render.js";

// Mutable config-tier default so the none-vs-config-default precedence is
// testable (the real loadFullConfig serves a global cache). No cache exists
// behind the mock, so no invalidateConfigCache wiring is needed — provided
// for safety if a future teardown calls it.
const mockConfig = vi.hoisted(() => ({
	defaultProfile: "session",
	maxStorageStateSize: 10 * 1024 * 1024,
}));

vi.mock("../core/plugin-config.js", () => ({
	loadFullConfig: () => ({
		browser: mockConfig,
		plugins: { plugins: [], errors: [] },
	}),
	invalidateConfigCache: vi.fn(),
}));

// Wrap the storage-state entry points the import flow uses so tests can
// queue one-shot overrides while every other export stays real.
vi.mock("../core/shared/storage-state.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../core/shared/storage-state.js")>();
	return {
		...actual,
		probeStorageState: vi.fn(
			(name: string) =>
				actual.probeStorageState(name) as ReturnType<
					typeof actual.probeStorageState
				>,
		),
		readProfileState: vi.fn(
			(name: string) =>
				actual.readProfileState(name) as ReturnType<
					typeof actual.readProfileState
				>,
		),
		saveStorageState: vi.fn(
			(...args: Parameters<typeof actual.saveStorageState>) =>
				actual.saveStorageState(...args),
		),
		removeSavedCookies: vi.fn(
			(...args: Parameters<typeof actual.removeSavedCookies>) =>
				actual.removeSavedCookies(...args),
		),
	};
});

// `~/` expansion pin: point homedir() at the worker's temp dir (the parent
// of the isolated profile tree) so the test asserts against a known path.
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return {
		...actual,
		homedir: () =>
			process.env.PI_PORTAL_PROFILE_DIR!.replace(/\/browser-state$/, ""),
	};
});

import { setConversationDefaultProfile } from "../core/shared/portal-state.js";
import { mockCtx } from "./helpers/mock-pi.js";
import { runWebForTest } from "./helpers/web-command-adapter.js";
import { uniqueName } from "./helpers/setup-temp-dir.js";
import {
	profileFilePath,
	probeStorageState,
	readProfileState,
	removeSavedCookies,
	saveStorageState,
} from "../core/shared/storage-state.js";
import { cookieKey } from "../core/shared/cookie.js";
import { pluginRegistry } from "../core/plugin-registry.js";
import { sessionManager } from "../core/shared/session-manager.js";
import { MockPlugin, makeConfig } from "./helpers/mock-plugin.js";
import type { ResultBase } from "../core/plugin-api.js";
import {
	addLiveSession,
	allNotifies,
	findCookie,
	jarCookie,
	lastNotify,
	ownTid,
	readState,
	savedCookie,
	saveCookie,
	saveCookies,
	withProbe,
} from "./helpers/cookie-fixtures.js";

/** Set the conversation default in portal-state (which the handler reads
 * directly), then dispatch through the production spec. Every call names its
 * default explicitly, so tests stay order-independent. */
async function runCookiesSubcommand(
	kw: string,
	ctx: ReturnType<typeof mockCtx>,
	conversationDefaultProfile: string | undefined,
): Promise<void> {
	setConversationDefaultProfile(conversationDefaultProfile);
	await runWebForTest(`cookies ${kw}`, ctx);
}

// Shared isolation for every describe: module state, the on-disk profile
// tree, and the mutable config tier reset before each test — a new
// describe cannot silently skip isolation.
beforeEach(() => {
	vi.clearAllMocks();
	rmSync(process.env.PI_PORTAL_PROFILE_DIR!, { recursive: true, force: true });
	sessionManager.removeAll();
	pluginRegistry.clear();
	// Reset the mutable config tier — tests below mutate it.
	mockConfig.defaultProfile = "session";
});

afterEach(() => {
	// Portal state is module-global — clear it so a default cannot leak
	// between tests.
	setConversationDefaultProfile(undefined);
});

// ─── /web cookies import ─────────────────────────────────────────

// Worker temp dir (mocked homedir target): parent of the isolated profile tree.
const HOMEDIR = process.env.PI_PORTAL_PROFILE_DIR!.replace(
	/\/browser-state$/,
	"",
);

/** Write a cookies fixture into the worker temp dir, return its path. */
function writeFixture(content: string, name = uniqueName("cookies")): string {
	// The worker temp dir is not pre-created; the fixture's parent must exist.
	mkdirSync(HOMEDIR, { recursive: true });
	const p = join(HOMEDIR, name);
	writeFileSync(p, content);
	return p;
}

/** A minimal valid Netscape line (domain\tTRUE\t/\tTRUE\t<expires>\t<name>\t<value>). */
function nsLine(
	domain: string,
	name: string,
	value: string,
	opts: {
		sub?: boolean;
		secure?: boolean;
		expires?: number;
		path?: string;
		httpOnly?: boolean;
	} = {},
): string {
	const prefix = opts.httpOnly ? "#HttpOnly_" : "";
	return `${prefix}${domain}\t${opts.sub === false ? "FALSE" : "TRUE"}\t${opts.path ?? "/"}\t${opts.secure === false ? "FALSE" : "TRUE"}\t${opts.expires ?? 1999999999}\t${name}\t${value}`;
}

// ── Target-resolution policy (shared by list and clear) ──

/** The policy decisions of `resolveCookieTarget` + `liveDispatch` that both
 * `list` and `clear` must honor identically. Each case is written once here
 * with the subcommand plugged in; what a subcommand adds (which plugin
 * method must stay untouched, the disk/message effect of the disk path) is
 * asserted under `sub`. Must be called from inside a describe so `getPlugin`
 * resolves that describe's registered plugin. */
function describeTargetPolicy(
	sub: "list" | "clear",
	getPlugin: () => MockPlugin,
): void {
	const kw = sub === "list" ? "list" : "clear --confirm";
	const untouched = sub === "list" ? "getCookies" : "clearCookies";

	it("a live session on another profile is untouched — the target's saved state is used instead", async () => {
		const live = addLiveSession(uniqueName("shopping"));
		const work = uniqueName("work");
		saveCookie(work, "work-sid", "disk-value");
		const ctx = mockCtx();
		await runCookiesSubcommand(kw, ctx, work);
		// The mismatched session's jar was never read/cleared.
		expect(live.calls.get(untouched)).toBeUndefined();
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`${sub === "list" ? "Saved" : "Cleared"} cookies for profile '${work}'`,
		);
		if (sub === "list") {
			expect(msg).toContain("work-sid");
			expect(msg).toContain("disk-value");
		} else {
			expect(msg).not.toContain("Live jar cleared.");
			expect(readState(work).cookies).toHaveLength(0);
		}
	});

	it("default configuration with a live session the agent opened on a named profile: the session target takes the disk path under the 📋 session label", async () => {
		// Settings default "session" → target _session-test-session-id; the
		// agent's explicit-profile session never overrides it.
		const live = addLiveSession(uniqueName("shopping"));
		const sessionProfile = "_session-test-session-id";
		saveCookie(sessionProfile, "session-sid");
		const ctx = mockCtx();
		await runCookiesSubcommand(kw, ctx, undefined);
		expect(live.calls.get(untouched)).toBeUndefined();
		const msg = lastNotify(ctx);
		expect(msg).toContain("cookies for profile '📋 session'");
		if (sub === "list") {
			expect(msg).toContain("session-sid");
		} else {
			expect(msg).toContain("1 saved cookie(s) removed from disk");
			expect(readState(sessionProfile).cookies).toHaveLength(0);
		}
	});

	it("a none target with no live session refuses, naming none and the remedy", async () => {
		addLiveSession(undefined); // none-mode record, but crashed → not live
		sessionManager.getSession("browser-1")!.crashed = true;
		const ctx = mockCtx();
		await runCookiesSubcommand(kw, ctx, "none");
		const msg = lastNotify(ctx);
		expect(msg).toContain("'none' (no persistence)");
		expect(msg).toContain("/web profile session");
		expect(getPlugin().calls.get(untouched)).toBeUndefined();
	});

	it("an unresolvable pi session id degrades the session target to the none refusal with the handler-emitted degrade notice", async () => {
		const ctx = mockCtx({
			sessionManager: { getSessionId: () => undefined },
		});
		await runCookiesSubcommand(kw, ctx, "session");
		const msg = lastNotify(ctx);
		// The resolver's console.warn is stderr-only; this line is the
		// handler's own notice.
		expect(msg).toContain("degraded to none");
		expect(msg).toContain("/web profile <name>");
		expect(msg).toContain("'none' (no persistence)");
	});
}

describe("/web cookies import", () => {
	let plugin: MockPlugin;

	beforeEach(() => {
		plugin = new MockPlugin("mock");
		pluginRegistry.register(plugin, makeConfig({ name: "mock" }));
	});

	// ── I/O ──

	it("expands a leading ~/ against the mocked homedir", async () => {
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		expect(p.startsWith(join(HOMEDIR, "cookies"))).toBe(true);
		const arg = `~/${p.slice(HOMEDIR.length + 1)}`;
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${arg}`, ctx, uniqueName("p"));
		// The import succeeded — the resolved path was the one read.
		expect(lastNotify(ctx)).toContain("Imported 1 cookie(s)");
		// File mode never opens the paste dialog.
		expect(ctx.ui.editor).not.toHaveBeenCalled();
	});

	it("resolves relative paths against ctx.cwd", async () => {
		writeFixture(`${nsLine("example.com", "sid", "v1")}\n`, "rel-cookies.txt");
		const ctx = mockCtx({ cwd: HOMEDIR });
		await runCookiesSubcommand("import rel-cookies.txt", ctx, uniqueName("p"));
		expect(lastNotify(ctx)).toContain("Imported 1 cookie(s)");
	});

	it("refuses a file over the 10 MB import limit and writes nothing", async () => {
		const p = join(HOMEDIR, uniqueName("big"));
		writeFileSync(p, "#".repeat(11 * 1024 * 1024));
		const profile = uniqueName("p");
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("import limit");
		expect(existsSync(profileFilePath(profile))).toBe(false);
	});

	it("refuses a missing file without writing", async () => {
		const profile = uniqueName("p");
		const ctx = mockCtx();
		await runCookiesSubcommand(
			"import /tmp/does-not-exist-cookies.txt",
			ctx,
			profile,
		);
		expect(lastNotify(ctx)).toContain("Failed to read");
		expect(existsSync(profileFilePath(profile))).toBe(false);
	});

	it("refuses a non-regular file (e.g. a directory) without reading", async () => {
		const dir = join(HOMEDIR, uniqueName("dir"));
		mkdirSync(dir, { recursive: true });
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${dir}`, ctx, uniqueName("p"));
		expect(lastNotify(ctx)).toContain("not a regular file");
	});

	it("bare import under a non-TUI mode falls through to the usage text and writes nothing", async () => {
		const ctx = mockCtx({ mode: "rpc" });
		await runCookiesSubcommand("import", ctx, "p");
		expect(lastNotify(ctx)).toContain("Usage: /web cookies import [<file>]");
		// The paste dialog is TUI-only — the hint must still surface here.
		expect(lastNotify(ctx)).toContain("paste dialog");
		expect(lastNotify(ctx)).toContain("Nothing was written.");
		expect(ctx.ui.editor).not.toHaveBeenCalled();
		expect(existsSync(profileFilePath("p"))).toBe(false);
	});

	it("a quoted path with spaces imports cleanly", async () => {
		const p = writeFixture(
			`${nsLine("example.com", "sid", "v1")}\n`,
			"with space.txt",
		);
		const profile = uniqueName("p");
		const ctx = mockCtx();
		await runCookiesSubcommand(`import "${p}"`, ctx, profile);
		expect(lastNotify(ctx)).toContain("Imported 1 cookie(s)");
	});

	it("a quoted empty path is present data — refuses as a non-file in TUI and non-TUI, never opens the paste dialog", async () => {
		const cwd = join(HOMEDIR, uniqueName("cwd-empty-import"));
		mkdirSync(cwd, { recursive: true });
		for (const mode of ["tui", "rpc"] as const) {
			const profile = uniqueName("p");
			const ctx = mockCtx({ mode, cwd });
			await runCookiesSubcommand('import ""', ctx, profile);
			expect(lastNotify(ctx)).toContain("not a regular file");
			expect(ctx.ui.editor).not.toHaveBeenCalled();
			expect(existsSync(profileFilePath(profile))).toBe(false);
		}
	});

	// ── Profile resolution ──

	it("a missing default-resolved named profile materializes at persist time", async () => {
		const profile = uniqueName("p");
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("Imported 1 cookie(s)");
		expect(existsSync(profileFilePath(profile))).toBe(true);
	});

	it("a session-profile target lazy-creates through saveStorageState", async () => {
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, "session");
		expect(lastNotify(ctx)).toContain("'📋 session'");
		expect(existsSync(profileFilePath("_session-test-session-id"))).toBe(true);
	});

	it("a truthy-but-invalid session id refuses via the sessionProfileName guard", async () => {
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx({
			sessionManager: { getSessionId: () => "bad id" },
		});
		await runCookiesSubcommand(`import ${p}`, ctx, "session");
		expect(lastNotify(ctx)).toContain("Cannot resolve the session profile");
	});

	it("conversation default 'none' refuses instead of falling through to the config default", async () => {
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		mockConfig.defaultProfile = uniqueName("cfg");
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, "none");
		expect(lastNotify(ctx)).toContain("'none' (no persistence)");
		expect(existsSync(profileFilePath(mockConfig.defaultProfile))).toBe(false);
	});

	it("a none target refuses even while a none-mode live session runs", async () => {
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		addLiveSession(undefined);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, "none");
		expect(lastNotify(ctx)).toContain("'none' (no persistence)");
	});

	it("a live session's profile never overrides the target — import persists to the conversation default and leaves the mismatched session untouched", async () => {
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const shopping = uniqueName("shopping");
		// browser-1 = taskId(ctx) for "test-session-id"; no piSessionId recorded
		// (lastNav-restored sessions are created without one) but profileName set.
		const live = addLiveSession(shopping);
		const target = uniqueName("work");
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, target);
		expect(lastNotify(ctx)).toContain(`'${target}'`);
		expect(existsSync(profileFilePath(target))).toBe(true);
		// No sync: the running session is on a different profile.
		expect(lastNotify(ctx)).not.toContain("Synced");
		expect(live.calls.get("getCookies")).toBeUndefined();
		expect(live.calls.get("addCookies")).toBeUndefined();
		expect(existsSync(profileFilePath(shopping))).toBe(false);
	});

	it("the settings default resolves the target when no conversation default is set", async () => {
		const profile = uniqueName("cfg");
		mockConfig.defaultProfile = profile;
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, undefined);
		expect(lastNotify(ctx)).toContain(`'${profile}'`);
		expect(existsSync(profileFilePath(profile))).toBe(true);
	});

	it("the settings default 'session' resolves to the conversation's own session jar, never a literal 'session' profile", async () => {
		mockConfig.defaultProfile = "session";
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, undefined);
		expect(lastNotify(ctx)).toContain("'📋 session'");
		expect(existsSync(profileFilePath("_session-test-session-id"))).toBe(true);
		// The reserved mode word itself can never name a profile dir.
		expect(
			existsSync(join(process.env.PI_PORTAL_PROFILE_DIR!, "session")),
		).toBe(false);
	});

	it("a missing pi session id refuses the session-mode target — cookies are never dropped silently", async () => {
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx({
			sessionManager: { getSessionId: () => undefined },
		});
		await runCookiesSubcommand(`import ${p}`, ctx, "session");
		expect(lastNotify(ctx)).toContain("Cannot resolve the session profile");
		expect(existsSync(profileFilePath("_session-test-session-id"))).toBe(false);
	});

	// ── Parse / write behavior ──

	it("an unparseable file (zero importable cookies) aborts and writes nothing", async () => {
		const p = writeFixture("not a cookies file\nanother garbage line\n");
		const profile = uniqueName("p");
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("No importable cookies");
		expect(lastNotify(ctx)).toContain("skipped 2 malformed line(s)");
		expect(existsSync(profileFilePath(profile))).toBe(false);
	});

	it("an all-expired file aborts and writes nothing", async () => {
		const p = writeFixture(
			`${nsLine("example.com", "sid", "v1", { expires: 1000 })}\n`,
		);
		const profile = uniqueName("p");
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("No importable cookies");
		expect(lastNotify(ctx)).toContain("1 expired");
		expect(existsSync(profileFilePath(profile))).toBe(false);
	});

	it("one skipped line still writes the valid cookies; the notify reads as success-with-warnings", async () => {
		const p = writeFixture(
			`${nsLine("example.com", "sid", "v1")}\nbroken line without tabs\n`,
		);
		const profile = uniqueName("p");
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("Imported 1 cookie(s)");
		expect(msg).toContain("line 2: field-count");
		expect(readState(profile).cookies).toHaveLength(1);
	});

	it("written cookies carry the full StoredCookie shape (sameSite Lax, httpOnly false); pre-existing cookies and origins survive", async () => {
		const profile = uniqueName("p");
		saveStorageState(profile, {
			cookies: [
				{
					name: "pre",
					value: "old",
					domain: "other.com",
					path: "/",
					expires: 1999999999,
					httpOnly: true,
					secure: true,
					sameSite: "Strict",
				},
			],
			origins: [{ origin: "https://other.com", localStorage: [] }],
		});
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		const state = readState(profile);
		const sid = findCookie(state, "sid")!;
		expect(sid.sameSite).toBe("Lax");
		expect(sid.httpOnly).toBe(false);
		// Pre-existing cookie and origins survive the merge.
		expect(findCookie(state, "pre")).toMatchObject({
			httpOnly: true,
			sameSite: "Strict",
		});
		expect(state.origins).toHaveLength(1);
	});

	it("importing the same file twice keeps one cookie per key (merge, not duplicate)", async () => {
		const profile = uniqueName("p");
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		const state = readState(profile);
		expect(state.cookies).toHaveLength(1);
		const keys = state.cookies.map((c) => `${c.name}|${c.domain}|${c.path}`);
		expect(new Set(keys).size).toBe(keys.length);
	});

	it("the notify never contains cookie names or values (counts only)", async () => {
		const p = writeFixture(
			`${nsLine("example.com", "secret-session-id-value", "super-secret-value")}\nbroken line\n`,
		);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, uniqueName("p"));
		const all = allNotifies(ctx);
		expect(all).not.toContain("secret-session-id-value");
		expect(all).not.toContain("super-secret-value");
	});

	// ── Security lift (disk path) ──
	// Semantics are pinned exhaustively in cookie-import.test.ts; the tests
	// here pin only the cross-layer composition the unit suite can't reach.

	it("a dot-differing import writes two cookies with the lift applied across the dot", async () => {
		const profile = uniqueName("p");
		saveStorageState(profile, {
			cookies: [
				{
					name: "sid",
					value: "old",
					domain: "example.com",
					path: "/",
					expires: 1999999999,
					httpOnly: true,
					secure: true,
					sameSite: "Strict",
				},
			],
			origins: [],
		});
		// Dotted line, marker-less — identity stays dot-aware (two cookies) but
		// the lift matches across the dot.
		const p = writeFixture(
			`${nsLine(".example.com", "sid", "new", { secure: false })}\n`,
		);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		const state = readState(profile);
		expect(state.cookies).toHaveLength(2);
		const dotted = state.cookies.find((c) => c.domain === ".example.com")!;
		expect(dotted.name).toBe("sid");
		expect(dotted.value).toBe("new");
		expect(dotted.httpOnly).toBe(true);
		expect(dotted.secure).toBe(true);
		expect(dotted.sameSite).toBe("Strict");
	});

	it("a __Host- line with secure FALSE colliding with an existing secure __Host- cookie survives the post-lift gate; a fresh insecure one is rejected", async () => {
		const profile = uniqueName("p");
		saveStorageState(profile, {
			cookies: [
				{
					name: "__Host-a",
					value: "old",
					domain: "example.com",
					path: "/",
					expires: 1999999999,
					httpOnly: true,
					secure: true,
					sameSite: "Strict",
				},
			],
			origins: [],
		});
		const p = writeFixture(
			`${nsLine("example.com", "__Host-a", "new", { secure: false, sub: false })}\n` +
				`${nsLine("other.com", "__Secure-b", "x", { secure: false, sub: false })}\n`,
		);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		const state = readState(profile);
		const host = findCookie(state, "__Host-a")!;
		expect(host.value).toBe("new"); // repaired: lifted secure:true passed the gate
		expect(state.cookies.find((c) => c.name === "__Secure-b")).toBeUndefined();
		const msg = lastNotify(ctx);
		expect(msg).toContain("Imported 1 cookie(s)");
		expect(msg).toContain(
			"__Host-/__Secure- prefix without Secure (the lift could not repair it)",
		);
	});

	// ── Live-session sync ──

	it("a synced colliding cookie carries the file's value with the live cookie's security attributes", async () => {
		const profile = uniqueName("shopping");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [
			{
				name: "sid",
				value: "live-old",
				domain: "example.com",
				path: "/",
				expires: 1999999999,
				httpOnly: true,
				secure: true,
				sameSite: "None",
			},
		];
		// Marker-less import: the live jar must supply the lift.
		const p = writeFixture(
			`${nsLine("example.com", "sid", "file-new", { secure: false })}\n`,
		);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		const pushes = live.calls.get("addCookies") as unknown as Array<
			[string, Array<Record<string, unknown>>]
		>;
		expect(pushes).toHaveLength(1);
		const pushed = pushes[0]![1].find((c) => c.name === "sid")!;
		// File-wins values, lifted security attributes.
		expect(pushed.value).toBe("file-new");
		expect(pushed.httpOnly).toBe(true);
		expect(pushed.secure).toBe(true);
		expect(pushed.sameSite).toBe("None");
		expect(lastNotify(ctx)).toContain(
			"Imported values replaced 1 existing/live cookie(s)",
		);
	});

	it("a collision present in two live jars and on disk counts once", async () => {
		const profile = uniqueName("shopping");
		for (const key of ["browser-1", "browser-2"]) {
			const live = addLiveSession(profile, key);
			live.cookieResult.cookies = [
				{
					name: "sid",
					value: "live-old",
					domain: "example.com",
					path: "/",
					expires: 1999999999,
					httpOnly: true,
					secure: true,
					sameSite: "None",
				},
			];
		}
		// The same incoming cookie is lifted against both jars and the disk
		// merge — the count must stay distinct-cookie, not per-lift.
		const p = writeFixture(
			`${nsLine("example.com", "sid", "file-new", { secure: false })}\n`,
		);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("replaced 1 existing/live cookie(s)");
	});

	it("a throwing addCookies aborts only that session; the second is still synced and the notify is a warning", async () => {
		const profile = uniqueName("shopping");
		const first = addLiveSession(profile);
		first.shouldThrow.add("addCookies");
		const second = addLiveSession(profile, "browser-2");
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(second.calls.get("addCookies")).toBeDefined();
		const msg = lastNotify(ctx);
		expect(msg).toContain("Synced 1 live session(s)");
		expect(msg).toContain("could not be synced");
	});

	it("a sync target whose first navigation has not resolved yet (no currentUrl) is still synced", async () => {
		const profile = uniqueName("shopping");
		const live = addLiveSession(profile, "browser-1", { preNav: true });
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(live.calls.get("addCookies")).toBeDefined();
		expect(lastNotify(ctx)).toContain("Synced 1 live session(s)");
	});

	it("a sync target the probe verifies dead is skipped — no pull, no push, no sync-failure warning", async () => {
		const profile = uniqueName("shopping");
		const live = addLiveSession(profile);
		withProbe(live, false);
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		// A probe-dead bridge holds no jar: calling through it would respawn
		// the bridge only to fail.
		expect(live.calls.get("getCookies")).toBeUndefined();
		expect(live.calls.get("addCookies")).toBeUndefined();
		expect(lastNotify(ctx)).not.toContain("could not be synced");
		// The disk persist is the complete action.
		expect(readState(profile).cookies).toHaveLength(1);
	});

	it("a sync target whose plugin is unregistered is reported as unreachable, not a sync failure", async () => {
		const profile = uniqueName("shopping");
		const live = addLiveSession(profile);
		pluginRegistry.clear();
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		// An unregistered plugin holds no reachable jar, and a jar this process
		// cannot call cannot save again — neutral, not a sync failure.
		expect(live.calls.get("getCookies")).toBeUndefined();
		const msg = lastNotify(ctx);
		expect(msg).toContain(unreachableJarNotice(1));
		expect(msg).not.toContain("could not be synced");
		expect(msg).not.toContain("live session(s) skipped");
	});

	it("addCookies fires before saveStorageState (sync-first ordering)", async () => {
		const profile = uniqueName("shopping");
		const live = addLiveSession(profile);
		const order: string[] = [];
		const origAdd = live.addCookies.bind(live);
		(live as unknown as { addCookies: unknown }).addCookies = async (
			...args: unknown[]
		) => {
			order.push("addCookies");
			return origAdd(
				...(args as unknown as Parameters<typeof live.addCookies>),
			);
		};
		vi.mocked(saveStorageState).mockImplementationOnce(() => {
			order.push("saveStorageState");
			return true;
		});
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		await runCookiesSubcommand(`import ${p}`, mockCtx(), profile);
		expect(order).toEqual(["addCookies", "saveStorageState"]);
	});

	it("a failed save after a successful sync notifies with the recovery framing", async () => {
		const profile = uniqueName("shopping");
		const live = addLiveSession(profile);
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		vi.mocked(saveStorageState).mockReturnValueOnce(false);
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(live.calls.get("addCookies")).toBeDefined();
		expect(lastNotify(ctx)).toContain("Failed to save imported cookies");
		expect(lastNotify(ctx)).toContain("hold the imported cookies");
	});

	it("a corrupt pre-existing storage-state.json refuses at the preflight — before any sync", async () => {
		const profile = uniqueName("p");
		mkdirSync(join(process.env.PI_PORTAL_PROFILE_DIR!, profile), {
			recursive: true,
		});
		writeFileSync(profileFilePath(profile), "{not json");
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("unreadable");
		expect(plugin.calls.get("getCookies")).toBeUndefined();
		expect(plugin.calls.get("addCookies")).toBeUndefined();
	});

	it("a parseable-but-shape-invalid state file (cookies not an array) gets the same refusal", async () => {
		const profile = uniqueName("p");
		mkdirSync(join(process.env.PI_PORTAL_PROFILE_DIR!, profile), {
			recursive: true,
		});
		writeFileSync(
			profileFilePath(profile),
			JSON.stringify({ cookies: "nope", origins: [] }),
		);
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("unreadable");
	});

	it("state turning unreadable between preflight and persist refuses before any write (plain failure when nothing synced)", async () => {
		const profile = uniqueName("p");
		saveStorageState(profile, {
			cookies: [],
			origins: [],
		});
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		// Call 1 (preflight probe): ok. Call 2 (persist-time read): corrupt.
		vi.mocked(probeStorageState).mockReturnValueOnce("ok");
		vi.mocked(readProfileState).mockReturnValueOnce({ status: "corrupt" });
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("turned unreadable");
		expect(msg).not.toContain("hold the imported cookies");
		expect(msg).toContain("Nothing was written");
		// Nothing written — the on-disk file still holds the empty state.
		expect(readState(profile).cookies).toHaveLength(0);
	});

	it("state turning unreadable between preflight and persist with a synced session uses the recoverable framing", async () => {
		const profile = uniqueName("shopping");
		saveStorageState(profile, { cookies: [], origins: [] });
		const live = addLiveSession(profile);
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		vi.mocked(probeStorageState).mockReturnValueOnce("ok");
		vi.mocked(readProfileState).mockReturnValueOnce({ status: "corrupt" });
		const ctx = mockCtx();
		await runCookiesSubcommand(`import ${p}`, ctx, profile);
		expect(live.calls.get("addCookies")).toBeDefined();
		expect(lastNotify(ctx)).toContain("hold the imported cookies");
		// The sessions were mutated — "nothing was written" would be a lie.
		expect(lastNotify(ctx)).not.toContain("Nothing was written");
	});

	it("import honors the conversation default set via /web profile", async () => {
		const profile = uniqueName("p");
		await runWebForTest(`profile create ${profile}`, mockCtx());
		await runWebForTest(`profile ${profile}`, mockCtx());
		const p = writeFixture(`${nsLine("example.com", "sid", "v1")}\n`);
		const ctx = mockCtx();
		await runWebForTest(`cookies import ${p}`, ctx);
		expect(lastNotify(ctx)).toContain(
			`Imported 1 cookie(s) into profile '${profile}'`,
		);
		expect(existsSync(profileFilePath(profile))).toBe(true);
	});

	// ── Paste mode (bare import, TUI) ──
	// The mockCtx ui.editor default resolves undefined (= cancel); paste tests
	// replace it with a one-shot resolver. The mock stands in for
	// Editor.submitValue() — expandPasteMarkers(text).trim() — so hand it the
	// post-trim text where a test pins the trim's effect.

	/** Context whose paste dialog submits `pasted` (or rejects with `error`). */
	function pasteCtx(pasted?: string, error?: Error) {
		const ctx = mockCtx();
		ctx.ui.editor = vi.fn(async () => {
			if (error) throw error;
			return pasted;
		});
		return ctx;
	}

	it("bare IMPORT (mis-cased) is refused without opening the paste dialog", async () => {
		const ctx = mockCtx();
		await runCookiesSubcommand("IMPORT", ctx, "p");
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "error");
		expect(ctx.ui.editor).not.toHaveBeenCalled();
	});

	it("a cancelled editor writes nothing and notifies nothing", async () => {
		const profile = uniqueName("p");
		const ctx = mockCtx(); // default editor resolves undefined = cancel
		await runCookiesSubcommand("import", ctx, profile);
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		expect(existsSync(profileFilePath(profile))).toBe(false);
	});

	it("a bare Enter ('') refuses with 'Nothing pasted.' — never the file-mode usage text", async () => {
		const profile = uniqueName("p");
		const ctx = pasteCtx("");
		await runCookiesSubcommand("import", ctx, profile);
		expect(lastNotify(ctx)).toBe("Nothing pasted. Nothing was written.");
		expect(existsSync(profileFilePath(profile))).toBe(false);
	});

	it("tabs pre-expanded to 4 spaces preprocess to tabs and parse identically to file mode (exact name/value round-trip)", async () => {
		const profile = uniqueName("paste");
		const fileProfile = uniqueName("file");
		const lines = [
			nsLine("example.com", "sid", "v1"),
			nsLine("other.com", "tok", "secret-value"),
		];
		const ctx = pasteCtx(
			`${lines.map((l) => l.replace(/\t/g, "    ")).join("\n")}\n`,
		);
		await runCookiesSubcommand("import", ctx, profile);
		expect(lastNotify(ctx)).toContain("Imported 2 cookie(s)");
		// The equivalent file-mode import must parse to the identical cookies.
		await runCookiesSubcommand(
			`import ${writeFixture(`${lines.join("\n")}\n`)}`,
			mockCtx(),
			fileProfile,
		);
		const pick = (cookies: Array<Record<string, unknown>>) =>
			cookies.map((c) => ({
				name: c.name,
				value: c.value,
				domain: c.domain,
				path: c.path,
			}));
		expect(pick(readState(profile).cookies)).toEqual(
			pick(readState(fileProfile).cookies),
		);
		expect(pick(readState(profile).cookies)).toContainEqual({
			name: "tok",
			value: "secret-value",
			domain: ".other.com",
			path: "/",
		});
	});

	it("a final line ending in an empty value arrives 6-field after the editor trim and is skipped — the import proceeds with the rest", async () => {
		const profile = uniqueName("p");
		// The submit .trim() eats the final line's trailing delimiter, leaving 6 fields.
		const pasted =
			`${nsLine("example.com", "sid", "v1").replace(/\t/g, "    ")}\n` +
			nsLine("other.com", "s2", "").replace(/\t/g, "    ").trimEnd();
		const ctx = pasteCtx(pasted);
		await runCookiesSubcommand("import", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("Imported 1 cookie(s)");
		expect(msg).toContain("line 2: field-count");
		const state = readState(profile);
		expect(findCookie(state, "sid")).toMatchObject({ value: "v1" });
		expect(findCookie(state, "s2")).toBeUndefined();
	});

	it("a garbage paste names 'the pasted text' as the source, not ''", async () => {
		const ctx = pasteCtx("not a cookies file\nanother garbage line\n");
		await runCookiesSubcommand("import", ctx, uniqueName("p"));
		const msg = lastNotify(ctx);
		expect(msg).toContain("No importable cookies in the pasted text");
		expect(msg).not.toContain("''");
	});

	it("an ambiguous space run refuses pre-parse with the fixed copy", async () => {
		const profile = uniqueName("p");
		// 5-space run, L % 4 ≠ 0 — indistinguishable from 'real spaces + a tab'.
		const ctx = pasteCtx(`a     b\n`);
		await runCookiesSubcommand("import", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("ambiguous space runs");
		expect(msg).toContain("Nothing was written.");
		expect(existsSync(profileFilePath(profile))).toBe(false);
	});

	it("a paste over MAX_COOKIE_IMPORT_BYTES refuses with the shared import-limit copy", async () => {
		const profile = uniqueName("p");
		const ctx = pasteCtx("#".repeat(11 * 1024 * 1024));
		await runCookiesSubcommand("import", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`Refusing to import the pasted text: it exceeds the ${MAX_COOKIE_IMPORT_MB} MB import limit.`,
		);
		expect(msg).toContain("Nothing was written.");
		expect(existsSync(profileFilePath(profile))).toBe(false);
	});

	it("a rejected editor() routes through refuse() — 'Nothing was written.' guaranteed", async () => {
		const profile = uniqueName("p");
		const ctx = pasteCtx(undefined, new Error("no tty"));
		await runCookiesSubcommand("import", ctx, profile);
		expect(lastNotify(ctx)).toContain(
			"Failed to open the paste dialog: no tty.",
		);
		expect(lastNotify(ctx)).toContain("Nothing was written.");
		expect(existsSync(profileFilePath(profile))).toBe(false);
	});
});

// ─── /web cookies list (target dispatch) ─────────────────────────

describe("/web cookies list", () => {
	let plugin: MockPlugin;

	beforeEach(() => {
		plugin = new MockPlugin("mock");
		pluginRegistry.register(plugin, makeConfig({ name: "mock" }));
	});

	// ── Saved-state (disk) path ──

	it("with no browser open, lists the target's saved cookies under the saved-state label and never launches a browser", async () => {
		const profile = uniqueName("work");
		saveCookie(profile, "sid", "disk-value");
		const ctx = mockCtx();
		await runCookiesSubcommand("list", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(`Saved cookies for profile '${profile}'`);
		expect(msg).toContain("read from disk");
		expect(msg).toContain("may be stale");
		expect(msg).toContain("sid");
		expect(msg).toContain("disk-value");
		// No browser launch, by construction: no session, no plugin call.
		expect(plugin.calls.get("navigate")).toBeUndefined();
		expect(plugin.calls.get("getCookies")).toBeUndefined();
	});

	it("a missing saved-state file lists as empty", async () => {
		const profile = uniqueName("work");
		const ctx = mockCtx();
		await runCookiesSubcommand("list", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(`Saved cookies for profile '${profile}'`);
		expect(msg).toContain("No saved cookies.");
	});

	it("a corrupt saved-state file warns and shows nothing", async () => {
		const profile = uniqueName("work");
		mkdirSync(join(process.env.PI_PORTAL_PROFILE_DIR!, profile), {
			recursive: true,
		});
		writeFileSync(profileFilePath(profile), "{not json");
		const ctx = mockCtx();
		await runCookiesSubcommand("list", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("unreadable");
		expect(msg).not.toContain("sid=");
	});

	it("a crashed same-profile session takes the disk path and is named in the label", async () => {
		const profile = uniqueName("work");
		saveCookie(profile);
		addLiveSession(profile);
		sessionManager.getSession("browser-1")!.crashed = true;
		const ctx = mockCtx();
		await runCookiesSubcommand("list", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("read from disk");
		expect(msg).toContain("has crashed");
		expect(plugin.calls.get("getCookies")).toBeUndefined();
	});

	describeTargetPolicy("list", () => plugin);

	// ── Live path ──

	it("a live session on the target profile lists the live jar without the saved-state label", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [
			{
				name: "live-sid",
				value: "jar-value",
				domain: ".example.com",
				path: "/",
			},
		];
		const ctx = mockCtx();
		await runCookiesSubcommand("list", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`Live cookies for profile '${profile}' — 1 cookie(s):`,
		);
		expect(msg).toContain("live-sid");
		expect(msg).toContain("jar-value");
		// Live-jar reads render without the saved-state label.
		expect(msg).not.toContain("read from disk");
		expect(live.calls.get("getCookies")).toBeDefined();
	});

	it("a live session on the target profile with an empty jar names the profile in the empty message", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [];
		const ctx = mockCtx();
		await runCookiesSubcommand("list", ctx, profile);
		expect(lastNotify(ctx)).toContain(
			`No live cookies for profile '${profile}'.`,
		);
	});

	it("a probe answering true keeps the live path; a probe answering false vetoes it before any live call", async () => {
		const profile = uniqueName("work");
		const liveTrue = addLiveSession(profile, "browser-1");
		withProbe(liveTrue, true);
		liveTrue.cookieResult.cookies = [
			{ name: "probe-live", value: "v", domain: ".example.com", path: "/" },
		];
		const ctx = mockCtx();
		await runCookiesSubcommand("list", ctx, profile);
		expect(liveTrue.calls.get("getCookies")).toBeDefined();
		expect(lastNotify(ctx)).toContain("probe-live");

		// Same record shape, but the probe answers false: verified-dead
		// before any call — straight to the disk path.
		sessionManager.removeAll();
		pluginRegistry.clear();
		const liveFalse = new MockPlugin("mock-false");
		pluginRegistry.register(liveFalse, makeConfig({ name: "mock-false" }));
		withProbe(liveFalse, false);
		const dead = sessionManager.createSession("browser-1", "mock-false");
		dead.currentUrl = "https://example.com/";
		dead.profileName = profile;
		const ctx2 = mockCtx();
		await runCookiesSubcommand("list", ctx2, profile);
		expect(liveFalse.calls.get("getCookies")).toBeUndefined();
		expect(lastNotify(ctx2)).toContain("read from disk");
	});

	it.each([
		["a throwing live call", "throw"] as const,
		["a failed live result (success: false)", "fail"] as const,
		["a session record whose plugin is unregistered", "unregistered"] as const,
	])(
		"%s degrades to the labeled saved state — no refusal",
		async (_label, mode) => {
			const profile = uniqueName("work");
			const live = addLiveSession(profile);
			if (mode === "throw") {
				live.shouldThrow.add("getCookies");
			} else if (mode === "fail") {
				live.cookieResult = { success: false, cookies: [], error: "boom" };
			} else {
				pluginRegistry.clear();
			}
			saveCookie(profile, "disk-sid", "disk-value");
			const ctx = mockCtx();
			await runCookiesSubcommand("list", ctx, profile);
			if (mode === "throw") {
				expect(live.calls.get("getCookies")).toBeDefined();
			}
			const msg = lastNotify(ctx);
			expect(msg).toContain("read from disk");
			if (mode === "throw") {
				expect(msg).toContain("disk-sid");
				expect(msg).toContain("disk-value");
			}
		},
	);

	// ── None target ──

	it("a none target serves a live none-mode session's ephemeral jar", async () => {
		const live = addLiveSession(undefined);
		live.cookieResult.cookies = [
			{ name: "ephemeral", value: "v", domain: ".example.com", path: "/" },
		];
		const ctx = mockCtx();
		await runCookiesSubcommand("list", ctx, "none");
		const msg = lastNotify(ctx);
		expect(msg).toContain("Found 1 cookie(s):");
		expect(msg).toContain("ephemeral");
		expect(msg).not.toContain("read from disk");
	});

	// ── Unresolvable-session degrade (fallback-none policy) ──

	it("a degraded none target still serves a live none-mode session's ephemeral jar, prefixed with the degrade notice", async () => {
		const live = addLiveSession(undefined, "browser-default");
		live.cookieResult.cookies = [
			{ name: "eph", value: "v", domain: ".example.com", path: "/" },
		];
		const ctx = mockCtx({
			sessionManager: { getSessionId: () => undefined },
		});
		await runCookiesSubcommand("list", ctx, "session");
		const msg = lastNotify(ctx);
		expect(msg).toContain("degraded to none");
		expect(msg).toContain("eph");
		expect(live.calls.get("getCookies")).toBeDefined();
	});
});

describe("/web cookies export", () => {
	let plugin: MockPlugin;

	beforeEach(() => {
		plugin = new MockPlugin("mock");
		pluginRegistry.register(plugin, makeConfig({ name: "mock" }));
	});

	it("writes the target's saved cookies to a new file as a parseable cookies.txt", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [
			savedCookie("disk-sid", ".example.com", "/", "disk-value"),
		]);
		const out = join(process.env.PI_PORTAL_PROFILE_DIR!, "export-test.txt");
		const ctx = mockCtx();
		await runCookiesSubcommand(`export ${out}`, ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`Exported 1 cookie(s) from saved cookies for profile '${profile}'`,
		);
		// No browser launch, by construction: no session, no plugin call.
		expect(plugin.calls.get("navigate")).toBeUndefined();
		expect(plugin.calls.get("getCookies")).toBeUndefined();
		const text = readFileSync(out, "utf-8");
		expect(text).toContain("# Netscape HTTP Cookie File");
		expect(text).toContain(
			".example.com\tTRUE\t/\tFALSE\t1999999999\tdisk-sid\tdisk-value",
		);
		// The written file re-imports cleanly.
		await runCookiesSubcommand(`import ${out}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("Imported 1 cookie(s)");
	});

	it("without a file argument, renders the cookies.txt text for copy-out", async () => {
		const profile = uniqueName("work");
		saveCookie(profile, "sid", "disk-value");
		const ctx = mockCtx();
		await runCookiesSubcommand("export", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			"Netscape cookies.txt export of saved cookies for profile",
		);
		expect(msg).toContain("# Netscape HTTP Cookie File");
		expect(msg).toContain(
			"example.com\tFALSE\t/\tFALSE\t1999999999\tsid\tdisk-value",
		);
	});

	it("a quoted path with spaces exports cleanly", async () => {
		const profile = uniqueName("work");
		saveCookie(profile, "sid", "disk-value");
		mkdirSync(HOMEDIR, { recursive: true });
		const out = join(HOMEDIR, `${uniqueName("export")} with space.txt`);
		const ctx = mockCtx();
		await runCookiesSubcommand(`export "${out}"`, ctx, profile);
		expect(lastNotify(ctx)).toContain("Exported 1 cookie(s)");
		expect(readFileSync(out, "utf-8")).toContain("\tsid\tdisk-value");
	});

	it("a quoted empty path is present data — fails the write and writes nothing in TUI and non-TUI", async () => {
		const profile = uniqueName("work");
		saveCookie(profile, "sid", "disk-value");
		const cwd = join(HOMEDIR, uniqueName("cwd-empty-export"));
		mkdirSync(cwd, { recursive: true });
		for (const mode of ["tui", "rpc"] as const) {
			const ctx = mockCtx({ mode, cwd });
			await runCookiesSubcommand('export ""', ctx, profile);
			expect(lastNotify(ctx)).toContain("Nothing was written.");
			expect(lastNotify(ctx)).not.toContain("Exported");
			const calls = ctx.ui.notify.mock.calls as unknown as Array<
				[string, string]
			>;
			expect(calls[calls.length - 1]?.[1]).toBe("warning");
		}
	});

	it("a live session on the target profile exports the live jar", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [
			jarCookie("live-sid", ".example.com", "/", "jar-value"),
		];
		const out = join(process.env.PI_PORTAL_PROFILE_DIR!, "export-live.txt");
		// The export target dir must already exist — export never mkdirs.
		mkdirSync(process.env.PI_PORTAL_PROFILE_DIR!, { recursive: true });
		const ctx = mockCtx();
		await runCookiesSubcommand(`export ${out}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("live cookies for profile");
		expect(live.calls.get("getCookies")).toBeDefined();
		expect(readFileSync(out, "utf-8")).toContain("\tlive-sid\tjar-value");
	});

	it("a none target serves a live none-mode session's ephemeral jar without persisting", async () => {
		const live = addLiveSession(undefined);
		live.cookieResult.cookies = [
			jarCookie("ephemeral", ".example.com", "/", "v"),
		];
		const out = join(process.env.PI_PORTAL_PROFILE_DIR!, "export-none.txt");
		mkdirSync(process.env.PI_PORTAL_PROFILE_DIR!, { recursive: true });
		const ctx = mockCtx();
		await runCookiesSubcommand(`export ${out}`, ctx, "none");
		expect(lastNotify(ctx)).toContain("the live session's cookies");
		expect(readFileSync(out, "utf-8")).toContain("\tephemeral\tv");
		// Export only reads — the profile tree stays untouched.
		expect(existsSync(join(process.env.PI_PORTAL_PROFILE_DIR!, "none"))).toBe(
			false,
		);
	});

	it("a degraded none target exports the live none-mode jar with the degrade notice, in both forms", async () => {
		const live = addLiveSession(undefined, "browser-default");
		live.cookieResult.cookies = [
			{ name: "eph", value: "v", domain: ".example.com", path: "/" },
		];
		const ctx = mockCtx({
			sessionManager: { getSessionId: () => undefined },
		});
		await runCookiesSubcommand("export", ctx, "session");
		expect(lastNotify(ctx)).toContain("degraded to none");
		expect(lastNotify(ctx)).toContain("eph");
		// The file form carries the notice too. Export never mkdirs — create
		// the target directory the way a real profile would exist.
		const out = join(process.env.PI_PORTAL_PROFILE_DIR!, "export-degraded.txt");
		mkdirSync(process.env.PI_PORTAL_PROFILE_DIR!, { recursive: true });
		await runCookiesSubcommand(`export ${out}`, ctx, "session");
		expect(lastNotify(ctx)).toContain("degraded to none");
		expect(readFileSync(out, "utf-8")).toContain("\teph\tv");
	});

	it("a none target without a live session refuses", async () => {
		const ctx = mockCtx();
		await runCookiesSubcommand("export", ctx, "none");
		expect(lastNotify(ctx)).toContain("no saved state to export from");
	});

	it("refuses to overwrite an existing file", async () => {
		const profile = uniqueName("work");
		saveCookie(profile, "sid", "disk-value");
		const out = join(process.env.PI_PORTAL_PROFILE_DIR!, "exists.txt");
		writeFileSync(out, "keep me");
		const ctx = mockCtx();
		await runCookiesSubcommand(`export ${out}`, ctx, profile);
		expect(lastNotify(ctx)).toContain("Refusing to overwrite");
		expect(readFileSync(out, "utf-8")).toBe("keep me");
	});

	it("escalates the notify severity when cookies cannot be represented", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [{ name: "bare", value: "v" }];
		const ctx = mockCtx();
		await runCookiesSubcommand("export", ctx, profile);
		const calls = ctx.ui.notify.mock.calls as unknown as Array<
			[string, string]
		>;
		const [msg, severity] = calls[calls.length - 1]!;
		expect(msg).toContain(
			"could not be represented in cookies.txt and were omitted",
		);
		// The ⚠ for omitted cookies escalates the notify severity.
		expect(severity).toBe("warning");
	});

	it("a corrupt saved-state file warns and exports nothing", async () => {
		const profile = uniqueName("work");
		mkdirSync(join(process.env.PI_PORTAL_PROFILE_DIR!, profile), {
			recursive: true,
		});
		writeFileSync(profileFilePath(profile), "{not json");
		const ctx = mockCtx();
		await runCookiesSubcommand("export", ctx, profile);
		expect(lastNotify(ctx)).toContain("unreadable");
	});
});

describe("/web cookies clear", () => {
	let plugin: MockPlugin;

	beforeEach(() => {
		plugin = new MockPlugin("mock");
		pluginRegistry.register(plugin, makeConfig({ name: "mock" }));
	});

	/** A storage-state fixture with one cookie and one localStorage origin. */
	function saveStateWithOrigin(profile: string, name = "saved"): void {
		saveStorageState(profile, {
			cookies: [
				{
					name,
					value: "v",
					domain: "example.com",
					path: "/",
					expires: 1999999999,
					httpOnly: false,
					secure: false,
					sameSite: "Lax",
				},
			],
			origins: [
				{
					origin: "https://example.com",
					localStorage: [{ name: "ls-key", value: "ls-value" }],
				},
			],
		});
	}

	// ── Disk path ──

	it("with no browser open, empties the saved cookie set on disk, keeps localStorage, and never launches a browser", async () => {
		const profile = uniqueName("work");
		saveStateWithOrigin(profile, "old-sid");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(`Cleared cookies for profile '${profile}'`);
		expect(msg).toContain("1 saved cookie(s) removed from disk");
		// Replacement write, not a union merge: the old cookie is gone.
		expect(readState(profile).cookies).toHaveLength(0);
		// Local storage survives the emptying.
		expect(readState(profile).origins).toHaveLength(1);
		// No browser launch, by construction: no session, no plugin call.
		expect(plugin.calls.get("navigate")).toBeUndefined();
		expect(plugin.calls.get("getCookies")).toBeUndefined();
		expect(plugin.calls.get("clearCookies")).toBeUndefined();
	});

	it("a missing saved-state file is a reported no-op — nothing written, no profile directory recreated, sweep still runs", async () => {
		const profile = uniqueName("work");
		const foreign = addLiveSession(profile, "browser-foreign");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(`Cleared cookies for profile '${profile}'`);
		expect(msg).toContain("No saved state on disk — nothing written.");
		// The no-op must not re-materialize the profile directory.
		expect(existsSync(join(process.env.PI_PORTAL_PROFILE_DIR!, profile))).toBe(
			false,
		);
		// The sweep still ran and is reported.
		expect(foreign.calls.get("clearCookies")).toBeDefined();
		expect(msg).toContain("Cleared 1 other live session(s)");
	});

	it("a corrupt saved state (unparseable) is repaired with a valid empty state", async () => {
		const profile = uniqueName("work");
		mkdirSync(join(process.env.PI_PORTAL_PROFILE_DIR!, profile), {
			recursive: true,
		});
		writeFileSync(profileFilePath(profile), "{not json");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		expect(lastNotify(ctx)).toContain("replaced with a valid empty state");
		expect(readState(profile).cookies).toHaveLength(0);
		expect(readState(profile).origins).toHaveLength(0);
	});

	it("a corrupt saved state (cookies not an array) is repaired instead of failing inside the merge", async () => {
		const profile = uniqueName("work");
		mkdirSync(join(process.env.PI_PORTAL_PROFILE_DIR!, profile), {
			recursive: true,
		});
		writeFileSync(
			profileFilePath(profile),
			JSON.stringify({
				cookies: "nope",
				origins: [
					{
						origin: "https://example.com",
						localStorage: [{ name: "k", value: "v" }],
					},
				],
			}),
		);
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		expect(lastNotify(ctx)).toContain("replaced with a valid empty state");
		expect(readState(profile).cookies).toHaveLength(0);
		// The readable origins survive the repair.
		expect(readState(profile).origins).toHaveLength(1);
	});

	it("a failed replacement write is a reported failure — never a success with a count", async () => {
		const profile = uniqueName("work");
		saveCookie(profile);
		vi.mocked(removeSavedCookies).mockReturnValueOnce({
			status: "error",
			error: "disk full",
		});
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("Failed to clear saved cookies");
		expect(msg).toContain(`'${profile}'`);
		expect(msg).toContain("disk full");
		// The live jars are already empty while disk still holds the old
		// cookies — the message says the next save may restore them.
		expect(msg).toContain("still holds the old cookies");
		expect(msg).not.toContain("Cleared cookies for profile");
	});

	// ── Live path ──

	it("a live session on the target has its jar cleared and the saved state replaced in the same action", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		saveStateWithOrigin(profile, "old-sid");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(live.calls.get("clearCookies")).toEqual([[ownTid(), undefined]]);
		expect(msg).toContain(`Cleared cookies for profile '${profile}'`);
		expect(msg).toContain("Live jar cleared.");
		// The replacement write emptied the saved cookie set...
		expect(readState(profile).cookies).toHaveLength(0);
		// ...kept local storage...
		expect(readState(profile).origins).toHaveLength(1);
		// ...and a subsequent save from the cleared jar cannot resurrect it.
		saveStorageState(profile, { cookies: [], origins: [] });
		expect(readState(profile).cookies).toHaveLength(0);
	});

	describeTargetPolicy("clear", () => plugin);

	// ── Failure classification ──

	it("a failed live clear on a context the probe verifies dead proceeds to the disk path with no warning", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		withProbe(
			live,
			(() => {
				let calls = 0;
				return () => ++calls === 1; // alive at dispatch, dead after the failure
			})(),
		);
		live.shouldThrow.add("clearCookies");
		saveCookie(profile, "disk-sid");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		// A dead context saves nothing — the disk write is the complete action.
		expect(msg).toContain(`Cleared cookies for profile '${profile}'`);
		expect(msg).not.toContain("Nothing was modified");
		expect(msg).not.toContain("could not be cleared");
		expect(readState(profile).cookies).toHaveLength(0);
	});

	it("a failed live clear on a context the probe verifies alive refuses with nothing modified — no sweep, no disk write", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		withProbe(live, true);
		live.shouldThrow.add("clearCookies");
		saveCookie(profile, "disk-sid");
		const foreign = addLiveSession(profile, "browser-foreign");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("Failed to clear cookies");
		expect(msg).toContain("Nothing was modified");
		// The refusal precedes the sweep and the disk write.
		expect(foreign.calls.get("clearCookies")).toBeUndefined();
		expect(readState(profile).cookies).toHaveLength(1);
	});

	// ── Live sweep ──

	it("the sweep clears a foreign conversation's matching live jar before the disk write", async () => {
		const profile = uniqueName("work");
		addLiveSession(profile); // own session, live path
		const foreign = addLiveSession(profile, "browser-foreign");
		saveCookie(profile, "disk-sid");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		expect(foreign.calls.get("clearCookies")).toBeDefined();
		const msg = lastNotify(ctx);
		expect(msg).toContain("Cleared 1 other live session(s)");
		expect(readState(profile).cookies).toHaveLength(0);
	});

	it("the sweep reaches a profiled session whose first navigation has not resolved yet (no currentUrl)", async () => {
		const profile = uniqueName("work");
		addLiveSession(uniqueName("other")); // own session, off the target
		const foreign = addLiveSession(profile, "browser-foreign", {
			preNav: true,
		});
		saveCookie(profile, "disk-sid");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		expect(foreign.calls.get("clearCookies")).toBeDefined();
		expect(readState(profile).cookies).toHaveLength(0);
	});

	it("a sweep member whose clear fails is skipped with the stale-jar warning while the disk write still lands", async () => {
		const profile = uniqueName("work");
		addLiveSession(profile);
		const foreign = addLiveSession(profile, "browser-foreign");
		foreign.shouldThrow.add("clearCookies");
		saveCookie(profile, "disk-sid");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("1 other live session(s) could not be cleared");
		expect(msg).toContain("next save may restore cookies");
		expect(readState(profile).cookies).toHaveLength(0);
	});

	it("a sweep member the probe verifies dead is skipped silently — no clear call, no stale-jar warning", async () => {
		const profile = uniqueName("work");
		addLiveSession(uniqueName("other")); // own session, off the target
		const foreign = addLiveSession(profile, "browser-foreign");
		withProbe(foreign, false);
		saveCookie(profile, "disk-sid");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		// A probe-dead bridge holds no jar to revive — skipped, not failed.
		expect(foreign.calls.get("clearCookies")).toBeUndefined();
		expect(lastNotify(ctx)).not.toContain("could not be cleared");
		expect(readState(profile).cookies).toHaveLength(0);
	});

	it("a sweep member whose plugin is unregistered is reported as unreachable, not a sweep failure", async () => {
		const profile = uniqueName("work");
		addLiveSession(profile); // own session, live path
		// A record whose plugin name resolves to nothing — the gate's
		// `unreachable` outcome.
		const ghost = sessionManager.createSession("browser-ghost", "ghost-plugin");
		ghost.currentUrl = "https://example.com/";
		ghost.profileName = profile;
		saveCookie(profile, "disk-sid");
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, profile);
		// A jar this process cannot call cannot save again — neutral, no ⚠.
		const msg = lastNotify(ctx);
		expect(msg).toContain(unreachableJarNotice(1));
		expect(msg).not.toContain("could not be cleared");
		expect(msg).not.toContain("next save may restore");
		expect(readState(profile).cookies).toHaveLength(0);
	});

	// ── None target ──

	it("a none target with no live session refuses at the pre-confirm warning", async () => {
		const ctx = mockCtx();
		await runCookiesSubcommand("clear", ctx, "none");
		const msg = lastNotify(ctx);
		expect(msg).toContain("Profile mode is 'none'");
		expect(msg).toContain("/web profile session");
		expect(msg).not.toContain("This will clear ALL cookies");
	});

	it("a degraded session target refuses at the pre-confirm warning with the degrade notice", async () => {
		const ctx = mockCtx({
			sessionManager: { getSessionId: () => undefined },
		});
		await runCookiesSubcommand("clear", ctx, "session");
		const msg = lastNotify(ctx);
		expect(msg).toContain("degraded to none");
		expect(msg).toContain("Profile mode is 'none'");
		expect(msg).not.toContain("This will clear ALL cookies");
	});

	it("a none target with a live none-mode session warns before clearing", async () => {
		addLiveSession(undefined);
		const ctx = mockCtx();
		await runCookiesSubcommand("clear", ctx, "none");
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			"This will clear ALL cookies for the current session",
		);
		expect(msg).toContain("clear --confirm");
	});

	it("a none target clears a live none-mode session's ephemeral jar and persists nothing", async () => {
		const live = addLiveSession(undefined);
		const ctx = mockCtx();
		await runCookiesSubcommand("clear --confirm", ctx, "none");
		const msg = lastNotify(ctx);
		expect(live.calls.get("clearCookies")).toBeDefined();
		expect(msg).toContain("profile 'none'");
		expect(msg).toContain("nothing is persisted");
	});
});

/** A ctx whose ui.custom mounts the curation picker and captures it:
 * `captured.done(ids)` resolves the dialog (ids = commit, undefined =
 * cancel); `captured.widget` is the mounted picker wrapper — its `render`
 * reflects the live filter and row pool (undefined until the factory
 * runs). The promise stays pending until the test resolves it. */
function pickerCtx(): {
	ctx: ReturnType<typeof mockCtx>;
	captured: {
		done: (v: string[] | undefined) => void;
		widget: { render(width: number): string[] } | undefined;
	};
} {
	const ctx = mockCtx();
	const captured: {
		done: (v: string[] | undefined) => void;
		widget: { render(width: number): string[] } | undefined;
	} = {
		done: () => {},
		widget: undefined,
	};
	ctx.ui.custom = vi.fn(
		(
			factory: (
				tui: unknown,
				theme: unknown,
				kb: unknown,
				done: (v: string[] | undefined) => void,
			) => unknown,
		) =>
			new Promise<string[] | undefined>((resolve) => {
				captured.widget = factory(
					{ requestRender() {} },
					{ fg: (_c: string, t: string) => t },
					{},
					(v) => resolve(v),
				) as { render(width: number): string[] };
				captured.done = (v) => resolve(v);
			}),
	);
	return { ctx, captured };
}

describe("/web cookies remove", () => {
	it("with no browser open, removes the matched cookie from the saved store and keeps the rest — never launching a browser", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [savedCookie("sid"), savedCookie("other")]);
		const plugin = new MockPlugin("mock");
		pluginRegistry.register(plugin, makeConfig({ name: "mock" }));
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`Removed 1 cookie(s) named 'sid' for profile '${profile}'`,
		);
		expect(msg).toContain("1 saved cookie(s) removed from disk");
		expect(msg).toContain("Names: sid");
		// The subset survived; localStorage is untouched by the filtered write.
		expect(readState(profile).cookies.map((c) => c.name)).toEqual(["other"]);
		// No browser launch, by construction: no session, no plugin call.
		expect(plugin.calls.get("navigate")).toBeUndefined();
		expect(plugin.calls.get("getCookies")).toBeUndefined();
		expect(plugin.calls.get("clearCookies")).toBeUndefined();
	});

	it("without --confirm it refuses naming the match count and the remedy, removing nothing", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [savedCookie("sid"), savedCookie("other")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("requires confirmation — 1 matching cookie(s)");
		expect(msg).toContain("Run /web cookies remove sid --confirm");
		expect(msg).toContain("Nothing was removed");
		expect(readState(profile).cookies).toHaveLength(2);
	});

	it("name matching is case-sensitive — an all-caps name matches nothing", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [savedCookie("sid")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("remove SID --confirm", ctx, profile);
		expect(lastNotify(ctx)).toContain(
			`No matching cookies were removed for profile '${profile}'`,
		);
		expect(readState(profile).cookies).toHaveLength(1);
	});

	describe("subcommand case-strictness", () => {
		it("a mis-cased --CONFIRM flag is refused and removes nothing", async () => {
			const profile = uniqueName("work");
			saveCookies(profile, [savedCookie("X")]);
			const ctx = mockCtx();
			await runCookiesSubcommand("remove X --CONFIRM", ctx, profile);
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "error");
			expect(readState(profile).cookies).toHaveLength(1);
		});

		it("positive control: exact-case 'remove X --confirm' removes the cookie", async () => {
			const profile = uniqueName("work");
			saveCookies(profile, [savedCookie("X")]);
			const ctx = mockCtx();
			await runCookiesSubcommand("remove X --confirm", ctx, profile);
			expect(lastNotify(ctx)).toContain("Removed 1 cookie(s) named 'X'");
			expect(readState(profile).cookies).toHaveLength(0);
		});
	});

	it("a multi-match remove refuses listing the matching domains and removes nothing — with or without --confirm (non-TUI)", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [
			savedCookie("sid", "example.com"),
			savedCookie("sid", "api.example.com"),
			savedCookie("other"),
		]);
		const ctx = mockCtx({ mode: "rpc" });
		await runCookiesSubcommand("remove sid", ctx, profile);
		let msg = lastNotify(ctx);
		expect(msg).toContain("2 cookie(s) named 'sid'");
		expect(msg).toContain("example.com, api.example.com");
		expect(msg).toContain("Nothing was removed");
		expect(readState(profile).cookies).toHaveLength(3);

		// --confirm does not bypass the disambiguation refusal.
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		msg = lastNotify(ctx);
		expect(msg).toContain("Nothing was removed");
		expect(readState(profile).cookies).toHaveLength(3);
	});

	it("a multi-match remove opens the pre-filtered picker in the TUI and removes only the checked subset", async () => {
		const profile = uniqueName("work");
		const keep = savedCookie("sid", "example.com");
		const drop = savedCookie("sid", "api.example.com");
		saveCookies(profile, [keep, drop, savedCookie("other")]);
		const { ctx, captured } = pickerCtx();
		const pending = runCookiesSubcommand("remove sid --confirm", ctx, profile);
		await vi.waitFor(() => expect(ctx.ui.custom).toHaveBeenCalled());
		// Opened pre-filtered to the matches — the visible rows are the
		// name-match set, not the whole jar.
		const screen = (captured.widget?.render(200) ?? []).join("\n");
		expect(screen).toContain("/ sid");
		expect(screen).toContain("example.com");
		expect(screen).toContain("api.example.com");
		expect(screen).not.toContain("other");
		// The checked subset — not the whole name-match set — is what gets
		// removed.
		captured.done([
			cookieKey({ name: "sid", domain: "api.example.com", path: "/" }),
		]);
		await pending;
		expect(lastNotify(ctx)).toContain("Removed 1 cookie(s) for profile");
		const names = readState(profile).cookies.map(
			(c) => `${c.name}@${c.domain}`,
		);
		expect(names).toEqual(["sid@example.com", "other@example.com"]);
	});

	it("the no-argument form opens the cookie picker in the TUI and removes the checked subset", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [savedCookie("sid"), savedCookie("other")]);
		const { ctx, captured } = pickerCtx();
		const pending = runCookiesSubcommand("remove", ctx, profile);
		await vi.waitFor(() => expect(ctx.ui.custom).toHaveBeenCalled());
		captured.done([
			cookieKey({ name: "sid", domain: "example.com", path: "/" }),
		]);
		await pending;
		expect(lastNotify(ctx)).toContain("Removed 1 cookie(s) for profile");
		expect(readState(profile).cookies.map((c) => c.name)).toEqual(["other"]);
	});

	it("cancelling the picker removes nothing and stays silent", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [savedCookie("sid")]);
		const { ctx, captured } = pickerCtx();
		const pending = runCookiesSubcommand("remove", ctx, profile);
		await vi.waitFor(() => expect(ctx.ui.custom).toHaveBeenCalled());
		captured.done(undefined);
		await pending;
		expect(ctx.ui.notify).not.toHaveBeenCalled();
		expect(readState(profile).cookies).toHaveLength(1);
	});

	it("the no-argument form with an empty view notifies instead of opening a picker", async () => {
		const profile = uniqueName("work");
		const { ctx } = pickerCtx();
		await runCookiesSubcommand("remove", ctx, profile);
		expect(ctx.ui.custom).not.toHaveBeenCalled();
		expect(lastNotify(ctx)).toContain("No cookies to curate for profile");
	});

	it("a none target curates the ephemeral jar in both forms — nothing is persisted", async () => {
		const live = addLiveSession(undefined);
		// Argument form: the name filter reaches the fan-out as the exact triple.
		const ctx = mockCtx();
		await runCookiesSubcommand("remove mock --confirm", ctx, "none");
		expect(live.calls.get("clearCookies")).toEqual([
			[ownTid(), { name: "mock", domain: ".example.com", path: "/" }],
		]);
		const msg = lastNotify(ctx);
		expect(msg).toContain("Removed 1 cookie(s) from the live session's jar");
		expect(msg).toContain("profile 'none' — nothing is persisted");

		// Picker form: the checked subset — not the whole jar — is what goes.
		const { ctx: pickCtx, captured } = pickerCtx();
		const pending = runCookiesSubcommand("remove", pickCtx, "none");
		await vi.waitFor(() => expect(pickCtx.ui.custom).toHaveBeenCalled());
		// The mock jar's fixed cookie: name 'mock' on .example.com.
		captured.done([
			cookieKey({ name: "mock", domain: ".example.com", path: "/" }),
		]);
		await pending;
		expect(live.calls.get("clearCookies")).toEqual([
			[ownTid(), { name: "mock", domain: ".example.com", path: "/" }],
			// The picker form fans out over the same exact triple.
			[ownTid(), { name: "mock", domain: ".example.com", path: "/" }],
		]);
		const pickMsg = lastNotify(pickCtx);
		expect(pickMsg).toContain(
			"Removed 1 cookie(s) from the live session's jar",
		);
		expect(pickMsg).toContain("profile 'none' — nothing is persisted");
	});

	it("a none target with no live session refuses both forms, naming none and the remedy", async () => {
		const { ctx } = pickerCtx();
		await runCookiesSubcommand("remove", ctx, "none");
		expect(ctx.ui.custom).not.toHaveBeenCalled();
		expect(lastNotify(ctx)).toContain("there is no saved state to remove");
		const argCtx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", argCtx, "none");
		expect(lastNotify(argCtx)).toContain("there is no saved state to remove");
	});

	it("the corrupt preflight refuses before any jar is touched and names the repair remedy", async () => {
		const profile = uniqueName("work");
		mkdirSync(join(process.env.PI_PORTAL_PROFILE_DIR!, profile), {
			recursive: true,
		});
		writeFileSync(profileFilePath(profile), "{not json");
		const live = addLiveSession(profile);
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("is corrupt");
		expect(msg).toContain("/web cookies clear --confirm");
		expect(msg).toContain("nothing was removed");
		// The refusal precedes any jar call.
		expect(live.calls.get("getCookies")).toBeUndefined();
		expect(live.calls.get("clearCookies")).toBeUndefined();
		expect(readFileSync(profileFilePath(profile), "utf-8")).toBe("{not json");
	});

	it("the own jar's match is removed by exact triple and the saved store is updated in the same action", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [
			{ name: "sid", value: "secret-value", domain: ".example.com", path: "/" },
			jarCookie("other"),
		];
		saveCookies(profile, [
			savedCookie("sid", ".example.com"),
			savedCookie("other"),
		]);
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		// The fan-out call is the exact triple, never a whole-jar or
		// name-only clear.
		expect(live.calls.get("clearCookies")).toEqual([
			[ownTid(), { name: "sid", domain: ".example.com", path: "/" }],
		]);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`Removed 1 cookie(s) named 'sid' for profile '${profile}'`,
		);
		expect(msg).toContain("Removed 1 matched cookie(s) from the live jar.");
		expect(msg).toContain("1 saved cookie(s) removed from disk");
		// Names may appear; values never do.
		expect(msg).toContain("Names: sid");
		expect(msg).not.toContain("secret-value");
		expect(readState(profile).cookies.map((c) => c.name)).toEqual(["other"]);
	});

	it("completion counts consume the sweep's per-session outcomes: own jar + other sessions, with the disk removal on its own line", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [jarCookie("sid"), jarCookie("other")];
		const foreign = addLiveSession(profile, "browser-foreign");
		foreign.cookieResult.cookies = [jarCookie("sid"), jarCookie("x")];
		saveCookies(profile, [savedCookie("sid"), savedCookie("y")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		// Headline = own view (1 jar) + other sessions (1 swept).
		expect(msg).toContain(
			`Removed 2 cookie(s) named 'sid' for profile '${profile}'`,
		);
		expect(msg).toContain("Removed 1 matched cookie(s) from the live jar.");
		expect(msg).toContain("1 saved cookie(s) removed from disk");
		expect(msg).toContain(
			"Session browser-foreign: removed 1 matched cookie(s).",
		);
		expect(foreign.calls.get("clearCookies")).toEqual([
			["browser-foreign", { name: "sid", domain: "example.com", path: "/" }],
		]);
		expect(readState(profile).cookies.map((c) => c.name)).toEqual(["y"]);
	});

	it("a session that flips away before any removal still reports the disk removal in the headline", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [jarCookie("sid")];
		const realGetCookies = live.getCookies.bind(live);
		let getCookiesCalls = 0;
		live.getCookies = vi.fn(async (tid: string, urls?: string[]) => {
			const result = await realGetCookies(tid, urls);
			// Flip away at the fan-out's enumeration (the second read) —
			// before any removal call, so the fan-out yields no outcome.
			if (++getCookiesCalls === 2) {
				sessionManager.getSession(ownTid())!.profileName =
					uniqueName("elsewhere");
			}
			return result;
		});
		saveCookies(profile, [savedCookie("sid")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		// The disk write is the whole truth — headline and detail agree.
		expect(msg).toContain(
			`Removed 1 cookie(s) named 'sid' for profile '${profile}'`,
		);
		expect(msg).toContain("1 saved cookie(s) removed from disk");
		expect(msg).not.toContain("No matching cookies were removed");
	});

	it("a sweep session with zero matches renders no line — the removal still counts elsewhere", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [jarCookie("sid")];
		addLiveSession(profile, "browser-foreign"); // default jar matches nothing
		saveCookies(profile, [savedCookie("sid")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`Removed 1 cookie(s) named 'sid' for profile '${profile}'`,
		);
		expect(msg).not.toContain("removed 0 matched cookie(s)");
		expect(msg).not.toContain("browser-foreign: removed");
	});

	it("a partial sweep outcome escalates to a warning with the stale-jar line", async () => {
		const profile = uniqueName("work");
		addLiveSession(uniqueName("other")); // own session, off the target
		const foreign = addLiveSession(profile, "browser-foreign");
		foreign.cookieResult.cookies = [
			jarCookie("sid", "a.com"),
			jarCookie("sid", "b.com"),
		];
		let clearCalls = 0;
		foreign.clearCookies = vi.fn(async (): Promise<ResultBase> => ({
			success: ++clearCalls !== 2,
		}));
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		const calls = ctx.ui.notify.mock.calls as unknown as Array<
			[string, string]
		>;
		const [msg, severity] = calls[calls.length - 1]!;
		expect(severity).toBe("warning");
		expect(msg).toContain(
			"⚠ Session browser-foreign: removed 1 of 2 matched cookie(s) — its next save may restore the removed cookies.",
		);
	});

	it("a sweep member whose plugin is unregistered gets the neutral unreachable notice, not a stale-jar warning", async () => {
		const profile = uniqueName("work");
		addLiveSession(profile); // own session, live path
		const ghost = sessionManager.createSession("browser-ghost", "ghost-plugin");
		ghost.currentUrl = "https://example.com/";
		ghost.profileName = profile;
		saveCookies(profile, [savedCookie("sid")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(unreachableJarNotice(1));
		expect(msg).not.toContain("⚠");
		expect(msg).not.toContain("next save may restore");
	});

	// The shipped backends report read failure as success:false rather
	// than throwing — both shapes must classify identically.
	it.each(["by throwing", "as success:false (no throw)"])(
		"a failed live read %s refuses with nothing modified",
		async (how) => {
			const profile = uniqueName("work");
			const live = addLiveSession(profile);
			withProbe(live, true);
			if (how === "by throwing") live.shouldThrow.add("getCookies");
			else live.cookieResult = { success: false, cookies: [], error: "boom" };
			saveCookies(profile, [savedCookie("sid")]);
			const ctx = mockCtx();
			await runCookiesSubcommand("remove sid --confirm", ctx, profile);
			const msg = lastNotify(ctx);
			expect(msg).toContain("Failed to read cookies");
			expect(msg).toContain("Nothing was modified");
			// No removal anywhere — the unreadable jar's matches must not be
			// treated as absent.
			expect(live.calls.get("clearCookies")).toBeUndefined();
			expect(readState(profile).cookies).toHaveLength(1);
		},
	);

	it("a failed live read the probe verifies dead takes the disk path", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		withProbe(
			live,
			(() => {
				let calls = 0;
				return () => ++calls === 1; // alive at dispatch, dead after the failed read
			})(),
		);
		live.shouldThrow.add("getCookies");
		saveCookies(profile, [savedCookie("sid")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("remove sid --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`Removed 1 cookie(s) named 'sid' for profile '${profile}'`,
		);
		expect(msg).toContain("1 saved cookie(s) removed from disk");
		// No live-jar line — the dead session's jar supplied nothing.
		expect(msg).not.toContain("from the live jar");
		expect(readState(profile).cookies).toHaveLength(0);
	});

	it("the no-argument form refuses with the usage line in non-TUI modes", async () => {
		const ctx = mockCtx({ mode: "rpc" });
		await runCookiesSubcommand("remove", ctx, undefined);
		expect(lastNotify(ctx)).toContain(
			"Usage: /web cookies remove <name> [--confirm]",
		);
		await runCookiesSubcommand("remove --confirm", ctx, undefined);
		expect(lastNotify(ctx)).toContain(
			"Usage: /web cookies remove <name> [--confirm]",
		);
	});

	it("a quoted empty name is present data — filters for '' instead of opening the picker or usage warning", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [savedCookie("sid")]);
		for (const mode of ["tui", "rpc"] as const) {
			const ctx = mockCtx({ mode });
			await runCookiesSubcommand('remove ""', ctx, profile);
			expect(ctx.ui.custom).not.toHaveBeenCalled();
			expect(lastNotify(ctx)).toContain("No cookies named ''");
			expect(lastNotify(ctx)).not.toContain("Usage:");
			expect(readState(profile).cookies).toHaveLength(1);
		}
	});
});

describe("/web cookies forget", () => {
	it("dot-blind matching removes the domain and its dot-variant but never sibling subdomains", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [
			savedCookie("a", "example.com"),
			savedCookie("b", ".example.com"),
			savedCookie("c", "api.example.com"),
			savedCookie("d", "other.com"),
		]);
		const ctx = mockCtx();
		await runCookiesSubcommand("forget example.com --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`Removed 2 cookie(s) with domain 'example.com' for profile '${profile}'`,
		);
		expect(readState(profile).cookies.map((c) => c.name)).toEqual(["c", "d"]);
	});

	it("a leading-dot input normalizes into the same bucket", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [savedCookie("a", ".example.com")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("forget .example.com --confirm", ctx, profile);
		expect(lastNotify(ctx)).toContain(
			"Removed 1 cookie(s) with domain 'example.com'",
		);
		expect(readState(profile).cookies).toHaveLength(0);
	});

	it("without --confirm it refuses naming the match count and the remedy", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [
			savedCookie("a", "example.com"),
			savedCookie("b", ".example.com"),
			savedCookie("c", "api.example.com"),
		]);
		const ctx = mockCtx();
		await runCookiesSubcommand("forget example.com", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain("requires confirmation — 2 matching cookie(s)");
		expect(msg).toContain("Run /web cookies forget example.com --confirm");
		expect(msg).toContain("Nothing was removed");
		expect(readState(profile).cookies).toHaveLength(3);
	});

	it("on the live path the fan-out preserves each jar cookie's own domain string and the sweep reaches other sessions", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [
			jarCookie("a"),
			jarCookie("b", ".example.com"),
			jarCookie("c", "api.example.com"),
		];
		const foreign = addLiveSession(profile, "browser-foreign");
		foreign.cookieResult.cookies = [jarCookie("f", ".example.com")];
		saveCookies(profile, [
			savedCookie("s1"),
			savedCookie("s2", ".example.com"),
			savedCookie("s3", "api.example.com"),
		]);
		const ctx = mockCtx();
		await runCookiesSubcommand("forget example.com --confirm", ctx, profile);
		// Own jar: the two dot-variant matches, each with its own domain
		// string; the subdomain cookie is never touched.
		expect(live.calls.get("clearCookies")).toEqual([
			[ownTid(), { name: "a", domain: "example.com", path: "/" }],
			[ownTid(), { name: "b", domain: ".example.com", path: "/" }],
		]);
		expect(foreign.calls.get("clearCookies")).toEqual([
			["browser-foreign", { name: "f", domain: ".example.com", path: "/" }],
		]);
		const msg = lastNotify(ctx);
		// Headline = own view (2 jar) + other sessions (1 swept).
		expect(msg).toContain(
			`Removed 3 cookie(s) with domain 'example.com' for profile '${profile}'`,
		);
		expect(msg).toContain("Removed 2 matched cookie(s) from the live jar.");
		expect(msg).toContain("2 saved cookie(s) removed from disk");
		expect(readState(profile).cookies.map((c) => c.name)).toEqual(["s3"]);
	});

	it("a mid-batch failure the probe verifies alive aborts and skips the saved-store write", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [
			jarCookie("a", "example.com"),
			jarCookie("b", "example.com", "/sub"),
		];
		let clearCalls = 0;
		live.clearCookies = vi.fn(async (): Promise<ResultBase> => ({
			success: ++clearCalls !== 2,
		}));
		saveCookies(profile, [savedCookie("sid", "example.com")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("forget example.com --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			`Removed 1 of 2 matched cookie(s) from the live jar for profile '${profile}' before the removal failed`,
		);
		expect(msg).toContain("Nothing was written to disk");
		expect(msg).toContain("the next save or reload may restore them");
		// The saved store keeps its matches — the partial removal is not
		// persisted as if complete.
		expect(readState(profile).cookies).toHaveLength(1);
	});

	it("a mid-batch failure the probe verifies dead proceeds to the disk path", async () => {
		const profile = uniqueName("work");
		const live = addLiveSession(profile);
		live.cookieResult.cookies = [
			jarCookie("a", "example.com"),
			jarCookie("b", "example.com", "/sub"),
		];
		let clearCalls = 0;
		live.clearCookies = vi.fn(async (): Promise<ResultBase> => ({
			success: ++clearCalls !== 2,
		}));
		withProbe(
			live,
			(() => {
				let calls = 0;
				return () => ++calls === 1; // alive at dispatch, dead after the failure
			})(),
		);
		saveCookies(profile, [savedCookie("sid", "example.com")]);
		const ctx = mockCtx();
		await runCookiesSubcommand("forget example.com --confirm", ctx, profile);
		const msg = lastNotify(ctx);
		expect(msg).toContain(
			"Removed 1 of 2 matched cookie(s) from the live jar before the session died",
		);
		expect(msg).toContain("1 saved cookie(s) removed from disk");
		// A dead context saves nothing — the disk write is the complete action.
		expect(readState(profile).cookies).toHaveLength(0);
	});

	it("the no-argument form refuses with the usage line in non-TUI modes", async () => {
		const ctx = mockCtx({ mode: "rpc" });
		await runCookiesSubcommand("forget", ctx, undefined);
		expect(lastNotify(ctx)).toContain(
			"Usage: /web cookies forget <domain> [--confirm]",
		);
	});

	it("a quoted empty domain is present data — filters for '' instead of opening the picker or usage warning", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [savedCookie("sid")]);
		for (const mode of ["tui", "rpc"] as const) {
			const ctx = mockCtx({ mode });
			await runCookiesSubcommand('forget ""', ctx, profile);
			expect(ctx.ui.custom).not.toHaveBeenCalled();
			expect(lastNotify(ctx)).toContain("No cookies with domain ''");
			expect(lastNotify(ctx)).not.toContain("Usage:");
			expect(readState(profile).cookies).toHaveLength(1);
		}
	});

	it("the no-argument form opens the domain picker in the TUI and forgets the checked domains dot-blind", async () => {
		const profile = uniqueName("work");
		saveCookies(profile, [
			savedCookie("a", "example.com"),
			savedCookie("b", ".example.com"),
			savedCookie("c", "api.example.com"),
		]);
		const { ctx, captured } = pickerCtx();
		const pending = runCookiesSubcommand("forget", ctx, profile);
		await vi.waitFor(() => expect(ctx.ui.custom).toHaveBeenCalled());
		// One normalized domain bucket removes both dot-variants; the
		// subdomain never cascades.
		captured.done(["example.com"]);
		await pending;
		const msg = lastNotify(ctx);
		expect(msg).toContain("Removed 2 cookie(s) for profile");
		expect(msg).toContain("Domains: example.com");
		expect(readState(profile).cookies.map((c) => c.domain)).toEqual([
			"api.example.com",
		]);
	});

	it("an unknown subcommand is refused as unknown input", async () => {
		const ctx = mockCtx();
		await runCookiesSubcommand("bogus", ctx, undefined);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "error");
	});
});

describe("/web cookies --confirm placement", () => {
	it.each([
		["clear", "", (p: string) => `Cleared cookies for profile '${p}'`],
		["remove", "sid", () => "Removed 1 cookie(s) named 'sid'"],
		[
			"forget",
			"example.com",
			() => "Removed 1 cookie(s) with domain 'example.com'",
		],
	] as const)(
		"%s accepts --confirm in any structured-head slot",
		async (verb, payload, notice) => {
			const arg = payload ? ` ${payload}` : "";
			// clear has no payload, so its after-verb and after-payload slots are the same line.
			const lines = new Set([
				`--confirm ${verb}${arg}`,
				`${verb} --confirm${arg}`,
				`${verb}${arg} --confirm`,
			]);
			for (const line of lines) {
				const profile = uniqueName("work");
				saveCookies(profile, [savedCookie("sid", "example.com")]);
				const ctx = mockCtx();
				await runCookiesSubcommand(line, ctx, profile);
				expect(lastNotify(ctx)).toContain(notice(profile));
				expect(readState(profile).cookies).toHaveLength(0);
			}
		},
	);
});
