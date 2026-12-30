/**
 * SessionManager unit tests — focused on the updateSessionByContextKey
 * contracts: skip-undefined (an explicit `undefined` must preserve the
 * existing field, not narrow it back to absent) and null-clear
 * (`profileName: null` deletes the field).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { sessionManager } from "../core/shared/session-manager.js";
import { contextKeyFor } from "../core/shared/context-key.js";
import { seedSession } from "./helpers/session-fixtures.js";

type Updates = Parameters<typeof sessionManager.updateSessionByContextKey>[1];

describe("SessionManager.updateSessionByContextKey — skip-undefined contract", () => {
	beforeEach(async () => {
		await sessionManager.removeAll();
	});

	it("preserves currentUrl when { currentUrl: undefined } is passed", () => {
		const record = seedSession("t1", "chromium");
		sessionManager.updateSessionByContextKey(record.contextKey, {
			currentUrl: "https://example.com",
		});
		expect(
			sessionManager.getSessionByContextKey(record.contextKey)?.currentUrl,
		).toBe("https://example.com");

		// Under exactOptionalPropertyTypes the typed API rejects an explicit
		// undefined, but a loosely-typed caller (spread/JSON/widened) can still
		// deliver one — the skip-undefined guard must preserve the field.
		sessionManager.updateSessionByContextKey(record.contextKey, {
			currentUrl: undefined,
		} as unknown as Updates);
		expect(
			sessionManager.getSessionByContextKey(record.contextKey)?.currentUrl,
		).toBe("https://example.com");
	});

	it("applies real values", () => {
		const record = seedSession("t1", "chromium");
		sessionManager.updateSessionByContextKey(record.contextKey, {
			currentTitle: "Hello",
			crashed: true,
		});
		const s = sessionManager.getSessionByContextKey(record.contextKey);
		expect(s?.currentTitle).toBe("Hello");
		expect(s?.crashed).toBe(true);
	});

	it("clears profileName when null is passed", () => {
		const record = seedSession("t1", "chromium");
		sessionManager.updateSessionByContextKey(record.contextKey, {
			profileName: "work",
		});
		expect(
			sessionManager.getSessionByContextKey(record.contextKey)?.profileName,
		).toBe("work");

		sessionManager.updateSessionByContextKey(record.contextKey, {
			profileName: null,
		});
		expect(
			sessionManager.getSessionByContextKey(record.contextKey),
		).not.toHaveProperty("profileName");
	});

	it("is a no-op for an unknown context key", () => {
		expect(() =>
			sessionManager.updateSessionByContextKey("nope", { currentUrl: "x" }),
		).not.toThrow();
	});
});

// ─── getStatus ───────────────────────────────────────────────────

/** Active session fixture. */
function addActive(
	profileName?: string,
	key = "browser-1",
	url = "https://example.com/",
) {
	const s = seedSession(key, "chromium");
	s.currentUrl = url;
	if (profileName !== undefined) s.profileName = profileName;
	return s;
}

/** Crashed-session fixture (no URL — crashed sessions are not active). */
function addCrashed(key: string): void {
	seedSession(key, "chromium").crashed = true;
}

describe("SessionManager.getStatus — default branch", () => {
	beforeEach(() => {
		sessionManager.removeAll();
	});

	it("idle with no sessions", () => {
		expect(sessionManager.getStatus()).toBe("idle");
	});

	it("crashed-only bodies count crashed sessions", () => {
		addCrashed("browser-1");
		addCrashed("browser-2");
		expect(sessionManager.getStatus()).toBe("2 crashed");
	});

	// Pin: the default call keeps its bracket tag — browser-status.test.ts
	// mocks getStatus, so nothing else catches the /web status line drifting.
	it("single active session keeps the bracketed profile tag", () => {
		addActive("work");
		expect(sessionManager.getStatus()).toBe("PW: example.com [work]");
	});

	it("single active session-profile renders the 📋 session badge", () => {
		addActive("_session-abc");
		expect(sessionManager.getStatus()).toBe("PW: example.com [📋 session]");
	});

	it("single active session without a profile carries no tag", () => {
		addActive();
		expect(sessionManager.getStatus()).toBe("PW: example.com");
	});

	it("a crashed sibling appends the crash count to the single-session body", () => {
		addActive("work");
		addCrashed("browser-2");
		expect(sessionManager.getStatus()).toBe(
			"PW: example.com [work] · 1 crashed",
		);
	});

	it("multiple sessions group by profile with counts", () => {
		addActive("work", "browser-1");
		addActive("work", "browser-2");
		addActive("shopping", "browser-3", "https://other.com/");
		expect(sessionManager.getStatus()).toBe("3 active (PW): work×2, shopping");
	});

	it("session profiles in the grouped list render as the 📋 session badge", () => {
		addActive("_session-abc", "browser-1");
		addActive("work", "browser-2", "https://other.com/");
		expect(sessionManager.getStatus()).toBe("2 active (PW): 📋 session, work");
	});

	it("multiple sessions with a crashed one append the crash count", () => {
		addActive("work", "browser-1");
		addActive("work", "browser-2", "https://other.com/");
		addCrashed("browser-3");
		expect(sessionManager.getStatus()).toBe(
			"2 active (PW): work×2 · 1 crashed",
		);
	});

	it("firefox sessions use the FF symbol", () => {
		const s = seedSession("browser-1", "firefox");
		s.currentUrl = "https://example.com/";
		expect(sessionManager.getStatus()).toBe("FF: example.com");
	});
});

describe("SessionManager.getStatus — profiles: false", () => {
	beforeEach(() => {
		sessionManager.removeAll();
	});

	it("multiple sessions drop the grouped profile list and its separator", () => {
		addActive("work", "browser-1");
		addActive("shopping", "browser-2", "https://other.com/");
		addCrashed("browser-3");
		expect(sessionManager.getStatus({ profiles: false })).toBe(
			"2 active (PW) · 1 crashed",
		);
	});
});

describe("SessionManager.getRunningSessions — liveness vs display predicate", () => {
	beforeEach(() => {
		sessionManager.removeAll();
	});

	it("includes a record whose first navigation has not resolved yet (no currentUrl)", () => {
		const record = seedSession("t1", "chromium");
		sessionManager.updateSessionByContextKey(record.contextKey, {
			profileName: "work",
		});
		expect(sessionManager.getRunningSessions().map((s) => s.taskId)).toEqual([
			"t1",
		]);
		// The display filter does not see it — that is the distinction.
		expect(sessionManager.getActiveSessions()).toEqual([]);
	});

	it("excludes crashed records", () => {
		const record = seedSession("t1", "chromium");
		sessionManager.updateSessionByContextKey(record.contextKey, {
			currentUrl: "https://example.com",
			crashed: true,
		});
		expect(sessionManager.getRunningSessions()).toEqual([]);
	});
});

// ─── Context identity and active/running views ───────────────────

describe("SessionManager context identity", () => {
	beforeEach(() => {
		sessionManager.removeAll();
	});

	it("stores records by contextKey while keeping the base taskId", () => {
		const record = seedSession("browser-1", "chromium");
		expect(record.taskId).toBe("browser-1");
		expect(record.contextKey).toBe(contextKeyFor("browser-1", "chromium"));
		expect(sessionManager.getActiveSession("browser-1")).toBe(record);
		expect(sessionManager.getSessionByContextKey(record.contextKey)).toBe(
			record,
		);
		expect(sessionManager.isActiveContextKey(record.contextKey)).toBe(true);
	});

	it("exposes active and running conversation views with parked records", () => {
		const first = seedSession("browser-1", "chromium");
		first.currentUrl = "https://first.example/";
		const second = seedSession("browser-1", "firefox");
		second.currentUrl = "https://second.example/";

		expect(sessionManager.getActiveSession("browser-1")).toBe(second);
		expect(
			sessionManager
				.getRunningSessions()
				.filter((s) => s.taskId === "browser-1"),
		).toEqual([first, second]);
		expect(sessionManager.getActiveSessions()).toEqual([second]);
		expect(sessionManager.isActiveContextKey(first.contextKey)).toBe(false);
		expect(sessionManager.isActiveContextKey(second.contextKey)).toBe(true);
	});

	it("lists records by piSessionId across parked and active records", () => {
		const parked = seedSession("browser-1", "chromium");
		sessionManager.updateSessionByContextKey(parked.contextKey, {
			piSessionId: "pi-1",
		});
		expect(sessionManager.getSessionsByPiSessionId("pi-1")).toEqual([parked]);
	});

	it("removing a parked record leaves the active conversation intact", () => {
		const parked = seedSession("browser-1", "chromium");
		const active = seedSession("browser-1", "firefox");

		sessionManager.removeSessionByContextKey(parked.contextKey);

		expect(
			sessionManager.getSessionByContextKey(parked.contextKey),
		).toBeUndefined();
		expect(sessionManager.getActiveSession("browser-1")).toBe(active);
	});
});
