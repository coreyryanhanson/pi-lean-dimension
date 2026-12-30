/**
 * Wire mapping and result normalization for the Python bridge adapter.
 */

import { describe, it, expect } from "vitest";

import {
	mapConsoleMessagesResult,
	mapCookieResult,
	mapEvaluateResult,
	mapInteractionResult,
	mapNavigateResult,
	mapResultBase,
	mapScreenshotResult,
	mapSnapshotResult,
	mapStorageStateResult,
	parseElementCache,
	parseNavigateLiveness,
	toRawRecord,
} from "../backends/python-adapter/results.js";

// ═════════════════════════════════════════════════════════════════════
//  mapInteractionResult (pure wire mapper)
// ═════════════════════════════════════════════════════════════════════

describe("mapInteractionResult", () => {
	it.each([
		{ label: "absent", raw: {}, success: false },
		{
			label: "null",
			raw: {
				success: true,
				newUrl: null,
				newTitle: null,
				snapshot: null,
				elementCount: null,
				error: null,
			},
			success: true,
		},
	])("omits $label optional fields", ({ raw, success }) => {
		const result = mapInteractionResult(raw);
		expect(result.success).toBe(success);
		expect(result.newUrl).toBeUndefined();
		expect(result.newTitle).toBeUndefined();
		expect(result.snapshot).toBeUndefined();
		expect(result.elementCount).toBeUndefined();
		expect(result.error).toBeUndefined();
	});

	it("maps all optional fields when present", () => {
		const result = mapInteractionResult({
			success: true,
			newUrl: "https://example.com/next",
			newTitle: "Next Page",
			snapshot: "- @e1 [link] Hello",
			elementCount: 5,
			error: "something went wrong",
		});
		expect(result.success).toBe(true);
		expect(result.newUrl).toBe("https://example.com/next");
		expect(result.newTitle).toBe("Next Page");
		expect(result.snapshot).toBe("- @e1 [link] Hello");
		expect(result.elementCount).toBe(5);
		expect(result.error).toBe("something went wrong");
	});

	it("drops malformed fields and only trusts boolean success", () => {
		const result = mapInteractionResult({
			success: "false",
			newUrl: 42,
			newTitle: null,
			snapshot: [],
			elementCount: Number.NaN,
			dialogEvents: "bad",
			error: 7,
		});
		expect(result).toEqual({ success: false });
	});
});

describe("navigate and snapshot wire mappers", () => {
	it("normalizes malformed navigate fields and dialog events", () => {
		const result = mapNavigateResult(
			{
				success: "true",
				url: 42,
				title: [],
				snapshot: {},
				elementCount: "5",
				botDetected: 1,
				error: 7,
				errorKind: "cancelled",
				dialogEvents: [
					{ type: "alert", message: "hi", handledAs: "accepted" },
					{ type: 1, message: "bad" },
				],
			},
			"https://fallback.example/",
			"origin-1",
		);
		expect(result).toEqual({
			success: false,
			url: "https://fallback.example/",
			title: "",
			snapshot: "",
			elementCount: 0,
			origin: "origin-1",
			errorKind: "cancelled",
			dialogEvents: [{ type: "alert", message: "hi", handledAs: "accepted" }],
		});
	});

	it("normalizes malformed snapshot fields", () => {
		const result = mapSnapshotResult({
			success: true,
			snapshot: 5,
			elementCount: Number.NaN,
			dialogEvents: "bad",
			url: 3,
			title: false,
			error: [],
		});
		expect(result).toEqual({
			success: true,
			snapshot: "",
			elementCount: 0,
			dialogEvents: [],
		});
	});
});

describe("parseElementCache", () => {
	it("returns null when the payload is absent or not a plain object", () => {
		expect(parseElementCache(undefined)).toBeNull();
		expect(parseElementCache(null)).toBeNull();
		expect(parseElementCache("bad")).toBeNull();
		expect(parseElementCache([])).toBeNull();
	});

	it("skips malformed entries and normalizes valid node fields", () => {
		const cache = parseElementCache({
			e1: {
				role: "link",
				name: "Example",
				props: ["a", 1, null],
				depth: 2,
				raw: '- link "Example"',
				occurrenceIndex: 1,
				parentRef: "e0",
			},
			e2: null,
			e3: "bad",
			e4: [],
			e5: { role: 5 },
			e6: { name: "no-role" },
			e7: {
				role: "button",
				depth: "deep",
				occurrenceIndex: Number.NaN,
				parentRef: 42,
			},
		});
		expect(cache).not.toBeNull();
		expect([...cache!.keys()]).toEqual(["e1", "e7"]);
		expect(cache!.get("e1")).toEqual({
			ref: "e1",
			role: "link",
			name: "Example",
			props: ["a"],
			depth: 2,
			raw: '- link "Example"',
			occurrenceIndex: 1,
			parentRef: "e0",
		});
		expect(cache!.get("e7")).toEqual({
			ref: "e7",
			role: "button",
			name: "",
			props: [],
			depth: 0,
			raw: "",
			occurrenceIndex: 0,
		});
	});

	it("returns an empty map for an empty object", () => {
		expect(parseElementCache({})?.size).toBe(0);
	});
});

describe("parseNavigateLiveness", () => {
	it("accepts a non-empty string browserId and strict boolean sessionLive", () => {
		expect(
			parseNavigateLiveness({ browserId: "b-1", sessionLive: true }),
		).toEqual({ browserId: "b-1", sessionLive: true });

		const malformed = parseNavigateLiveness({
			browserId: "",
			sessionLive: "true",
		});
		expect(malformed.browserId).toBeUndefined();
		expect(malformed.sessionLive).toBe(false);

		const wrongTypes = parseNavigateLiveness({
			browserId: 7,
			sessionLive: null,
		});
		expect(wrongTypes.browserId).toBeUndefined();
		expect(wrongTypes.sessionLive).toBe(false);
	});
});

describe("simple result mappers", () => {
	it("strict-parses success and error fields on base results", () => {
		expect(mapResultBase({ success: "true", error: 7 })).toEqual({
			success: false,
		});
		expect(mapResultBase({ success: true, error: "boom" })).toEqual({
			success: true,
			error: "boom",
		});
	});

	it("normalizes malformed screenshot fields", () => {
		expect(
			mapScreenshotResult({ success: true, dataUri: 42, error: [] }),
		).toEqual({ success: true, dataUri: "" });
		expect(
			mapScreenshotResult({
				success: "false",
				dataUri: "data:image/jpeg;base64,ok",
				error: "failed",
			}),
		).toEqual({
			success: false,
			dataUri: "data:image/jpeg;base64,ok",
			error: "failed",
		});
	});

	it("filters malformed console messages and rejects non-arrays", () => {
		expect(
			mapConsoleMessagesResult({
				success: true,
				messages: [
					{ type: "log", text: "ok" },
					{ type: 1, text: "bad" },
					{ type: "warn", text: 2 },
					"not-an-object",
					null,
					{ type: "error", text: "boom" },
				],
			}),
		).toEqual({
			success: true,
			messages: [
				{ type: "log", text: "ok" },
				{ type: "error", text: "boom" },
			],
		});
		expect(
			mapConsoleMessagesResult({ success: true, messages: "bad" }),
		).toEqual({ success: true, messages: [] });
	});

	it("passes evaluate result through while normalizing success/error", () => {
		const opaque = { nested: [1, 2, 3] };
		expect(mapEvaluateResult({ success: true, result: opaque })).toEqual({
			success: true,
			result: opaque,
		});
		expect(
			mapEvaluateResult({ success: 1, result: "x", error: "nope" }),
		).toEqual({ success: false, result: "x", error: "nope" });
	});

	it("normalizes cookie arrays and skips malformed entries", () => {
		expect(
			mapCookieResult({
				success: true,
				cookies: [
					{
						name: "consent",
						value: "accepted",
						domain: ".example.com",
						path: "/",
						expires: 99,
						httpOnly: false,
						secure: true,
						sameSite: "Lax",
					},
					{ name: "missing-value" },
					{ name: 2, value: "bad-name" },
					{ name: "bad-", value: "fields", sameSite: "Other" },
					null,
					"not-an-object",
				],
			}),
		).toEqual({
			success: true,
			cookies: [
				{
					name: "consent",
					value: "accepted",
					domain: ".example.com",
					path: "/",
					expires: 99,
					httpOnly: false,
					secure: true,
					sameSite: "Lax",
				},
				{ name: "bad-", value: "fields" },
			],
		});
		expect(mapCookieResult({ success: true, cookies: "bad" })).toEqual({
			success: true,
			cookies: [],
		});
	});

	it("normalizes storage state arrays and drops malformed entries", () => {
		const cookie = {
			name: "consent",
			value: "accepted",
			domain: ".example.com",
			path: "/",
			expires: 9,
			httpOnly: false,
			secure: false,
			sameSite: "Lax",
		};
		const origin = {
			origin: "https://example.com",
			localStorage: [
				{ name: "pref", value: "dark" },
				{ name: 1, value: "bad" },
				"not-an-object",
			],
		};
		expect(
			mapStorageStateResult({
				success: true,
				cookies: [cookie, { name: "missing-domain" }, null],
				origins: [origin, { origin: 42 }, "bad"],
			}),
		).toEqual({
			success: true,
			cookies: [cookie],
			origins: [
				{
					origin: "https://example.com",
					localStorage: [{ name: "pref", value: "dark" }],
				},
			],
		});
		expect(
			mapStorageStateResult({ success: true, cookies: "bad", origins: {} }),
		).toEqual({ success: true, cookies: [], origins: [] });
	});

	it("normalizes non-object raw RPC results to an empty record", () => {
		expect(toRawRecord(null)).toEqual({});
		expect(toRawRecord([])).toEqual({});
		expect(toRawRecord("bad")).toEqual({});
		const value = { success: true };
		expect(toRawRecord(value)).toBe(value);
	});
});
