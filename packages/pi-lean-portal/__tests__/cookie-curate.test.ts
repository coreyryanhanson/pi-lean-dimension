/**
 * Unit tests for cookie-curate.ts — the pure, context-free half of the
 * curated-removal flow: argument splitting, match predicates, the
 * pre-removal gate, the readability cap, and the per-session sweep
 * outcome rendering. No ExtensionContext, no browser, no disk.
 */

import { describe, it, expect } from "vitest";
import {
	splitConfirm,
	nameFilter,
	domainFilter,
	cappedList,
	curateGate,
	sweepOutcomeLines,
	liveFailureNotice,
} from "../cookie-curate.js";
import type { Cookie } from "../core/plugin-api.js";
import type { SweepSessionOutcome } from "../core/live-jars.js";

const cookie = (name: string, domain?: string, path?: string): Cookie =>
	domain === undefined || path === undefined
		? { name, value: "v" }
		: { name, value: "v", domain, path };

describe("splitConfirm", () => {
	it("splits the argument from a trailing --confirm", () => {
		expect(splitConfirm("session-id --confirm")).toEqual({
			arg: "session-id",
			confirm: true,
		});
	});
	it("treats a bare --confirm as the flag, not a name", () => {
		expect(splitConfirm("--confirm")).toEqual({ arg: "", confirm: true });
	});
	it("keeps the argument without the flag", () => {
		expect(splitConfirm("session-id")).toEqual({
			arg: "session-id",
			confirm: false,
		});
	});
	it("treats a mis-cased flag as part of the argument; only exact '--confirm' splits", () => {
		expect(splitConfirm("Session-ID --CONFIRM")).toEqual({
			arg: "Session-ID --CONFIRM",
			confirm: false,
		});
		expect(splitConfirm("Session-ID --confirm")).toEqual({
			arg: "Session-ID",
			confirm: true,
		});
	});
});

describe("nameFilter", () => {
	it("matches the exact case-sensitive name", () => {
		const f = nameFilter("sid");
		expect(f({ name: "sid", domain: "example.com", path: "/" })).toBe(true);
		expect(f({ name: "SID", domain: "example.com", path: "/" })).toBe(false);
		expect(f({ name: "sid2" })).toBe(false);
	});
	it("matches a cookie without domain/path (the fan-out skips it)", () => {
		expect(nameFilter("sid")({ name: "sid" })).toBe(true);
	});
});

describe("domainFilter", () => {
	it("is dot-blind: matches both dot variants of the domain", () => {
		const f = domainFilter("example.com");
		expect(f(cookie("c", "example.com", "/"))).toBe(true);
		expect(f(cookie("c", ".example.com", "/"))).toBe(true);
	});
	it("never cascades to subdomains", () => {
		expect(
			domainFilter("example.com")(cookie("c", "api.example.com", "/")),
		).toBe(false);
		expect(
			domainFilter("api.example.com")(cookie("c", "example.com", "/")),
		).toBe(false);
	});
	it("accepts the dot-prefixed input form as the same bucket", () => {
		expect(domainFilter(".example.com")(cookie("c", "example.com", "/"))).toBe(
			true,
		);
	});
	it("is case-insensitive", () => {
		expect(domainFilter("Example.com")(cookie("c", ".EXAMPLE.COM", "/"))).toBe(
			true,
		);
	});
	it("refuses cookies without a domain (never matchable exactly)", () => {
		expect(domainFilter("example.com")({ name: "c" })).toBe(false);
	});
});

describe("cappedList", () => {
	it("joins with commas below the cap", () => {
		expect(cappedList(["a", "b"])).toBe("a, b");
	});
	it("truncates at 10 and reports the remainder", () => {
		const items = Array.from({ length: 12 }, (_, i) => `c${i + 1}`);
		const shown = cappedList(items);
		expect(shown).toContain("c10");
		expect(shown).not.toContain("c11");
		expect(shown).toContain("…and 2 more");
	});
	it("reports zero remainder at exactly the cap", () => {
		const items = Array.from({ length: 10 }, (_, i) => `c${i + 1}`);
		expect(cappedList(items)).not.toContain("…and");
	});
});

describe("curateGate", () => {
	const base = { verb: "remove" as const, arg: "sid", phrase: "profile 'x'" };
	it("proceeds on a confirmed single match", () => {
		const matched = [cookie("sid", "example.com", "/")];
		expect(curateGate({ ...base, confirm: true, matched })).toBeNull();
	});
	it("reports no matches as an informational no-op", () => {
		const gate = curateGate({ ...base, confirm: false, matched: [] });
		expect(gate?.severity).toBe("info");
		expect(gate?.msg).toContain("No cookies");
	});
	it("refuses an unconfirmed match with the remedy", () => {
		const matched = [cookie("sid", "example.com", "/")];
		const gate = curateGate({ ...base, confirm: false, matched });
		expect(gate?.severity).toBe("warning");
		expect(gate?.msg).toContain("--confirm");
	});
	it("a multi-match remove precedes the --confirm refusal — the picker is what is missing", () => {
		const matched = [
			cookie("sid", "example.com", "/"),
			cookie("sid", "other.com", "/"),
		];
		const gate = curateGate({ ...base, confirm: false, matched });
		expect(gate?.msg).toContain("pick them in the TUI");
		expect(gate?.msg).not.toContain("--confirm");
	});
	it("a multi-match forget still takes the --confirm refusal", () => {
		const matched = [
			cookie("c", "example.com", "/"),
			cookie("c2", ".example.com", "/"),
		];
		const gate = curateGate({
			verb: "forget",
			arg: "example.com",
			phrase: "profile 'x'",
			confirm: false,
			matched,
		});
		expect(gate?.msg).toContain("--confirm");
	});
});

describe("sweepOutcomeLines", () => {
	it("stays quiet about a removed session with zero matches", () => {
		const outcome: SweepSessionOutcome = {
			taskId: "browser-1",
			status: "removed",
			total: 0,
			removed: 0,
		};
		expect(sweepOutcomeLines([outcome])).toEqual([]);
	});
	it("renders a plain removal line", () => {
		const outcome: SweepSessionOutcome = {
			taskId: "browser-1",
			status: "removed",
			total: 2,
			removed: 2,
		};
		const lines = sweepOutcomeLines([outcome]);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("removed 2 matched");
		expect(lines[0]).not.toContain("⚠");
	});
	it("warns on partial and failed outcomes", () => {
		const partial: SweepSessionOutcome = {
			taskId: "browser-1",
			status: "partial",
			total: 3,
			removed: 1,
		};
		const failed: SweepSessionOutcome = {
			taskId: "browser-2",
			status: "failed",
			total: 2,
			removed: 0,
		};
		const lines = sweepOutcomeLines([partial, failed]);
		expect(lines).toHaveLength(2);
		for (const line of lines) {
			expect(line).toContain("⚠");
			expect(line).toContain("may restore");
		}
	});
	it("warns that matches may survive when a jar could not be read", () => {
		const outcome: SweepSessionOutcome = {
			taskId: "browser-3",
			status: "failed",
			total: 0,
			removed: 0,
		};
		const lines = sweepOutcomeLines([outcome]);
		expect(lines[0]).toContain("⚠");
		expect(lines[0]).toContain("could not be read");
	});
});

describe("liveFailureNotice", () => {
	it("reports the failure with the recovery remedy and nothing modified", () => {
		const msg = liveFailureNotice(
			"clear",
			"the live session's cookies",
			"boom",
		);
		expect(msg).toContain("Failed to clear the live session's cookies: boom.");
		expect(msg).toContain("Nothing was modified");
		expect(msg).toContain("re-navigate");
	});
});
