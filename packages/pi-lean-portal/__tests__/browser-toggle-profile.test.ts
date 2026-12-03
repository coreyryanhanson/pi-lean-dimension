/**
 * Tests for the /web profile management commands.
 *
 * Covers:
 * - listProfiles() enumerates profile directories
 * - formatProfileList() formats correctly
 * - listProfiles() reports state sizes
 * - Command handler dispatch for profile sub-commands
 */

import { describe, it, expect, beforeEach, vi, type Mock } from "vitest";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Mock node:fs to control the filesystem for profile tests
vi.mock("node:fs", () => ({
	existsSync: vi.fn(),
	readFileSync: vi.fn(),
	readdirSync: vi.fn(),
	statSync: vi.fn(),
	mkdirSync: vi.fn(),
	rmSync: vi.fn(),
	writeFileSync: vi.fn(),
}));

import browserToggle from "../browser-toggle.js";
import { listProfiles, formatProfileList } from "../browser-profile.js";
import { captureWebHandler, mockCtx, mockPi } from "./helpers/mock-pi.js";

// The destructive-write lifecycle (sweep → disk write) talks to real
// plugins/sessions; mock it here — its own behavior is pinned in
// cookies-command.test.ts through browser-cookies.
vi.mock("../core/shared/live-jars.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../core/shared/live-jars.js")>();
	return {
		...actual,
		sweepLiveJarsOnProfile: vi.fn(async () => ({
			cleared: 0,
			failed: 0,
			unreachable: 0,
		})),
		clearProfileState: vi.fn(async () => ({
			sweep: { cleared: 0, failed: 0, unreachable: 0 },
			write: { status: "ok", removedCookies: 0, repairedCorrupt: false },
		})),
	};
});
import { clearProfileState, sweepLiveJarsOnProfile } from "../core/shared/live-jars.js";

// ─── Helpers ─────────────────────────────────────────────────────

/**
 * Register the /web command and capture its handler.
 */
function captureHandler(
	pi: ExtensionAPI,
): (args: string, ctx: any) => Promise<void> {
	browserToggle(pi);
	return captureWebHandler(pi);
}

beforeEach(() => {
	vi.clearAllMocks();
});

// ─── listProfiles ────────────────────────────────────────────────

describe("listProfiles()", () => {
	it("returns empty array when PROFILE_DIR does not exist", () => {
		(existsSync as Mock).mockReturnValue(false);
		expect(listProfiles()).toEqual([]);
	});

	it("enumerates profile directories with state info", () => {
		(existsSync as Mock).mockImplementation((path: string) => {
			// Profile state files: one exists, one doesn't
			if (path.includes("storage-state.json")) {
				return path.includes("default");
			}
			// PROFILE_DIR exists
			if (path.includes("browser-state")) return true;
			return false;
		});
		(readdirSync as Mock).mockReturnValue([
			{ name: "default", isDirectory: () => true },
			{ name: "shopping", isDirectory: () => true },
		]);
		(statSync as Mock).mockReturnValue({ size: 500 });

		const profiles = listProfiles();
		expect(profiles).toHaveLength(2);
		expect(profiles[0]!.name).toBe("default");
		expect(profiles[0]!.stateSize).toBe("500 B");
		expect(profiles[1]!.name).toBe("shopping");
		expect(profiles[1]!.stateSize).toBe("no state");
	});

	it("sorts profiles alphabetically", () => {
		(existsSync as Mock).mockImplementation((path: string) => {
			if (path.includes("browser-state")) return true;
			if (path.includes("storage-state.json")) return true;
			return false;
		});
		(readdirSync as Mock).mockReturnValue([
			{ name: "work", isDirectory: () => true },
			{ name: "default", isDirectory: () => true },
			{ name: "shopping", isDirectory: () => true },
		]);
		(statSync as Mock).mockReturnValue({ size: 100 });

		const profiles = listProfiles();
		expect(profiles.map((p: { name: string }) => p.name)).toEqual([
			"default",
			"shopping",
			"work",
		]);
	});

	it("renders '?' for a legacy dir whose name no longer sanitizes", () => {
		(existsSync as Mock).mockImplementation((path: string) =>
			path.includes("browser-state"),
		);
		(readdirSync as Mock).mockReturnValue([
			{ name: "my.profile", isDirectory: () => true },
			{ name: "none", isDirectory: () => true },
		]);

		const profiles = listProfiles();
		expect(profiles.map((p: { name: string; stateSize: string }) => p.stateSize)).toEqual([
			"?",
			"?",
		]);
	});
});

// ─── formatProfileList ───────────────────────────────────────────

describe("formatProfileList()", () => {
	it("returns 'No profiles found' for empty list", () => {
		expect(formatProfileList([])).toBe("No profiles found on disk.");
	});

	it("formats profiles with state sizes", () => {
		const formatted = formatProfileList([
			{ name: "default", stateSize: "1.2 KB" },
			{ name: "shopping", stateSize: "no state" },
			{ name: "work", stateSize: "3.0 MB" },
		]);
		expect(formatted).toContain("Profiles (3):");
		expect(formatted).toContain("default  (1.2 KB)");
		expect(formatted).toContain("shopping  (no state)");
		expect(formatted).toContain("work  (3.0 MB)");
	});

	it("aggregates session profiles into one summary line", () => {
		const formatted = formatProfileList([
			{ name: "_session-abc123", stateSize: "512 B", bytes: 512 },
			{ name: "_session-def456", stateSize: "1.0 KB", bytes: 1024 },
			{ name: "work", stateSize: "1.2 KB", bytes: 1229 },
		]);
		expect(formatted).toContain("Profiles (1 named + 2 session):");
		expect(formatted).toContain("work  (1.2 KB)");
		expect(formatted).toContain("session 📋  (2 conversations, 1.5 KB total)");
	});

	it("session summary without saved state shows count only", () => {
		const formatted = formatProfileList([
			{ name: "_session-abc123", stateSize: "no state" },
		]);
		expect(formatted).toContain("Profiles (0 named + 1 session):");
		expect(formatted).toContain("session 📋  (1 conversation, no state)");
	});
});

// ─── Command handler: /web profile ───────────────────────────────

describe("/web profile command handler", () => {
	it("handles 'profile' — lists profiles", async () => {
		const { pi } = mockPi(["web-fetch", "browser-navigate"]);
		const handler = captureHandler(pi);

		// Mock filesystem to return some profiles
		(existsSync as Mock).mockImplementation((path: string) => {
			if (path.includes("browser-state")) return true;
			if (path.includes("storage-state.json")) return true;
			return false;
		});
		(readdirSync as Mock).mockReturnValue([
			{ name: "default", isDirectory: () => true },
		]);
		(statSync as Mock).mockReturnValue({ size: 200 });

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("Profiles (1):"),
			"info",
		);
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("default"),
			"info",
		);
	});

	it("handles 'profile list' — same as 'profile'", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(false);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile list", ctx);

		expect(notify).toHaveBeenCalledWith("No profiles found on disk.", "info");
	});

	it("handles 'profile clear <name>' — deletes state", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		// State file exists
		(existsSync as Mock).mockReturnValue(true);
		// Also make readdirSync return something to avoid errors in listProfiles
		(readdirSync as Mock).mockReturnValue([]);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile clear default", ctx);

		expect(notify).toHaveBeenCalledWith(
			"Cleared profile 'default' state.",
			"info",
		);
	});

	it("handles 'profile clear <name>' with no state — shows message", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		// State file does NOT exist
		(existsSync as Mock).mockReturnValue(false);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile clear default", ctx);

		expect(notify).toHaveBeenCalledWith(
			"Profile 'default' has no saved state. Nothing to clear.",
			"info",
		);
	});

	it("handles 'profile clear' with no name — shows usage", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile clear", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("Usage: /web profile clear <name>"),
			"warning",
		);
	});

	it("handles 'profile clear' with an invalid name — notifies instead of throwing", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile clear my profile", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("Invalid profile name"),
			"warning",
		);
	});

	it("handles 'profile clear-all' — requires --confirm", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(true);
		(readdirSync as Mock).mockReturnValue([
			{ name: "default", isDirectory: () => true },
			{ name: "shopping", isDirectory: () => true },
			{ name: "work", isDirectory: () => true },
		]);
		(statSync as Mock).mockReturnValue({ size: 100 });

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile clear-all", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("clear-all --confirm"),
			"warning",
		);
	});

	it("handles 'profile clear-all --confirm' — clears named profiles only, not sessions", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(true);
		(readdirSync as Mock).mockReturnValue([
			{ name: "default", isDirectory: () => true },
			{ name: "shopping", isDirectory: () => true },
			{ name: "_session-abc123", isDirectory: () => true },
		]);
		(statSync as Mock).mockReturnValue({ size: 100 });

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile clear-all --confirm", ctx);

		// Session profiles are GC'd by prune, not bulk-cleared
		expect(notify).toHaveBeenCalledWith("Cleared 2 profile(s).", "info");
	});

	it("handles nonexistent profile name — suggests create", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(false);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile unknown", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("does not exist"),
			"warning",
		);
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("Create it first with /web profile create"),
			"warning",
		);
	});

	it("handles 'profile delete' with no name — shows usage", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile delete", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("Usage: /web profile delete <name>"),
			"warning",
		);
		expect(rmSync as Mock).not.toHaveBeenCalled();
	});

	it("handles 'profile delete <name>' — removes the directory", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(true);
		(readdirSync as Mock).mockReturnValue([
			{ name: "shopping", isDirectory: () => true },
		]);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile delete shopping", ctx);

		expect(rmSync as Mock).toHaveBeenCalledWith(
			expect.stringContaining("shopping"),
			{ recursive: true, force: true },
		);
		// No live sessions swept — plain info message, no residual warning.
		expect(notify).toHaveBeenCalledWith("Deleted profile 'shopping'.", "info");
	});

	it("handles 'profile delete <name>' with no directory — nothing to delete", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(false);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile delete shopping", ctx);

		expect(notify).toHaveBeenCalledWith(
			"Profile 'shopping' does not exist. Nothing to delete.",
			"info",
		);
		expect(rmSync as Mock).not.toHaveBeenCalled();
	});

	it("handles 'profile delete _session-*' — refuses, points at prune", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(true);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile delete _session-abc123", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("/web profile prune"),
			"warning",
		);
		expect(rmSync as Mock).not.toHaveBeenCalled();
	});

	it("handles 'profile create _session-*' — refuses, points at profile=session", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile create _session-abc123", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining('Use profile="session" instead.'),
			"warning",
		);
		expect(mkdirSync as Mock).not.toHaveBeenCalled();
	});

	it("handles 'profile delete <reserved>' — invalid name", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile delete session", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("reserved profile name"),
			"warning",
		);
		expect(rmSync as Mock).not.toHaveBeenCalled();
	});

	it("handles 'profile delete <name>' matching the conversation default — resets to 'session'", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(true);
		(readdirSync as Mock).mockReturnValue([
			{ name: "shopping", isDirectory: () => true },
		]);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		// Set the conversation default first via the switch subcommand.
		// mockCtx supplies the full ui shape the setter's repaint needs.
		await handler("profile shopping", ctx);
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("Default profile set to 'shopping'"),
			"info",
		);

		// The delete's reset also fires the setter → repaint.
		await handler("profile delete shopping", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("Conversation default reset to 'session'"),
			"info",
		);
		expect(pi.appendEntry as unknown as Mock).toHaveBeenCalledWith(
			"portal-conversation-state",
			expect.objectContaining({ defaultProfile: "session" }),
		);
	});

	it("handles 'profile delete <name>' — warns when removal fails", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(true);
		(readdirSync as Mock).mockReturnValue([
			{ name: "shopping", isDirectory: () => true },
		]);
		(rmSync as Mock).mockImplementationOnce(() => {
			throw new Error("EBUSY: resource busy");
		});

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile delete shopping", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("Failed to delete profile 'shopping'"),
			"warning",
		);
		expect(notify).not.toHaveBeenCalledWith(
			expect.stringContaining("Deleted profile 'shopping'."),
			"info",
		);
	});

	it("handles 'profile delete <name>' not matching the conversation default — no reset", async () => {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);

		(existsSync as Mock).mockReturnValue(true);
		(readdirSync as Mock).mockReturnValue([
			{ name: "shopping", isDirectory: () => true },
			{ name: "work", isDirectory: () => true },
		]);

		const ctx = mockCtx();
		const notify = ctx.ui.notify;
		await handler("profile shopping", ctx);
		await handler("profile delete work", ctx);

		expect(notify).toHaveBeenCalledWith(
			"Deleted profile 'work'.",
			"info",
		);
		// Only the switch persisted once; no 'session' reset entry.
		const entries = (pi.appendEntry as unknown as Mock).mock.calls.map(
			(call) => (call[1] as { defaultProfile?: string }).defaultProfile,
		);
		expect(entries).not.toContain("session");
	});
});

// ─── Sweep-before-destructive-write (profile commands) ───────────

describe("sweep before destructive profile writes", () => {
	function destructiveSetup(): {
		ctx: any;
		notify: ReturnType<typeof vi.fn>;
		handler: (args: string, ctx: any) => Promise<void>;
	} {
		const { pi } = mockPi(["web-fetch"]);
		const handler = captureHandler(pi);
		(existsSync as Mock).mockReturnValue(true);
		(readdirSync as Mock).mockReturnValue([
			{ name: "shopping", isDirectory: () => true },
		]);
		const ctx = mockCtx();
		return { ctx, notify: ctx.ui.notify, handler };
	}

	it("profile clear targets the whole saved state and warns about localStorage", async () => {
		const { ctx, notify, handler } = destructiveSetup();
		vi.mocked(clearProfileState).mockResolvedValueOnce({
			sweep: { cleared: 1, failed: 0, unreachable: 0 },
			write: { status: "ok", removedCookies: 0, repairedCorrupt: false },
		});

		await handler("profile clear shopping", ctx);

		// "all" mode: the saved state file is unlinked, localStorage on disk
		// included (the sweep-vs-write ordering is the helper's own contract,
		// pinned in cookies-command.test.ts).
		expect(clearProfileState).toHaveBeenCalledWith("shopping", {
			mode: "all",
		});
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("Swept cookies from 1 live session jar(s)"),
			"warning",
		);
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("still hold localStorage"),
			"warning",
		);
	});

	it("profile clear with no live sessions stays clean — no warning, info severity", async () => {
		const { ctx, notify, handler } = destructiveSetup();

		await handler("profile clear shopping", ctx);

		expect(notify).toHaveBeenCalledWith(
			"Cleared profile 'shopping' state.",
			"info",
		);
	});

	it("profile clear reports jars the sweep could not clear", async () => {
		const { ctx, notify, handler } = destructiveSetup();
		vi.mocked(clearProfileState).mockResolvedValueOnce({
			sweep: { cleared: 0, failed: 2, unreachable: 0 },
			write: { status: "ok", removedCookies: 0, repairedCorrupt: false },
		});

		await handler("profile clear shopping", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining(
				"2 live session jar(s) could not be swept",
			),
			"warning",
		);
	});

	it("profile clear reports unreachable sessions neutrally — no failure framing, no ⚠ severity", async () => {
		const { ctx, notify, handler } = destructiveSetup();
		vi.mocked(clearProfileState).mockResolvedValueOnce({
			sweep: { cleared: 0, failed: 0, unreachable: 1 },
			write: { status: "ok", removedCookies: 0, repairedCorrupt: false },
		});

		await handler("profile clear shopping", ctx);

		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("could not be reached"),
			"info",
		);
	});

	it("profile clear reports a failed disk write instead of claiming success", async () => {
		const { ctx, notify, handler } = destructiveSetup();
		vi.mocked(clearProfileState).mockResolvedValueOnce({
			sweep: { cleared: 0, failed: 0, unreachable: 0 },
			write: { status: "error", error: "simulated unlink failure" },
		});

		await handler("profile clear shopping", ctx);

		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining(
				"Failed to clear profile 'shopping' state: simulated unlink failure",
			),
			"warning",
		);
		expect(notify).toHaveBeenCalledWith(
			expect.stringContaining("saved state on disk remains"),
			"warning",
		);
	});

	it("profile delete inherits the sweep and drops the manual-switch plea", async () => {
		const { ctx, notify, handler } = destructiveSetup();
		(sweepLiveJarsOnProfile as Mock).mockResolvedValueOnce({
			cleared: 1,
			failed: 0,
		});

		await handler("profile delete shopping", ctx);

		expect(sweepLiveJarsOnProfile).toHaveBeenCalledWith("shopping");
		const message = (notify as Mock).mock.calls.find(
			(call) => typeof call[0] === "string" && call[0].startsWith("Deleted"),
		)?.[0] as string;
		expect(message).toContain("Swept cookies from 1 live session jar(s)");
		expect(message).not.toContain("Existing sessions using it");
		expect(notify).toHaveBeenCalledWith(expect.anything(), "warning");
	});

	it("profile delete with swept sessions warns the directory will be recreated", async () => {
		const { ctx, notify, handler } = destructiveSetup();
		(sweepLiveJarsOnProfile as Mock).mockResolvedValueOnce({
			cleared: 1,
			failed: 0,
		});

		await handler("profile delete shopping", ctx);

		const message = (notify as Mock).mock.calls.find(
			(call) => typeof call[0] === "string" && call[0].startsWith("Deleted"),
		)?.[0] as string;
		expect(message).toContain("will recreate the directory on their next save");
		expect(notify).toHaveBeenCalledWith(expect.anything(), "warning");
	});

	it("profile delete with no live sessions keeps the plain info message", async () => {
		const { ctx, notify, handler } = destructiveSetup();

		await handler("profile delete shopping", ctx);

		expect(notify).toHaveBeenCalledWith(
			"Deleted profile 'shopping'.",
			"info",
		);
	});
});
