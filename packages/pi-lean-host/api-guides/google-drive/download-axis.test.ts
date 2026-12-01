/**
 * google-drive synthetic axis guide — the download axis, mocked transport.
 *
 * Covers the `download` axis guide-driven, through the real loader +
 * executor:
 *  - the parsed-guide shape (oauth2 authorization_code + the declared
 *    `authorizeParams` pair — the mint-time refresh-token precondition);
 *  - `download: true` + `saveTo` → the body streams to the caller's file
 *    and the result is metadata (`file.path/bytes/contentType`);
 *  - a flagged op without `saveTo` → structured `HelperError` naming the
 *    param, before any request;
 *  - a sibling text op on the same guide stays inline — the download flag
 *    is per-op, not per-guide;
 *  - the download ops' omitted-`accept` parses to the star-slash-star
 *    substitution while the text op keeps its declared accept.
 *
 * The transport mock honors the sink contract (no stream channel exists
 * to mock, by design): it writes the response bytes into `opts.sink`,
 * ends it, and returns `body: ""` with the counted `bytes`.
 *
 * Executor/cap/terminality mechanics are owned by `__tests__/download.test.ts`
 * and `__tests__/transport-sink.test.ts`; this file proves the fixture
 * exercises them through the real loader. No live endpoint.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import type { ApiGuide, OAuth2Auth } from "../../core/api-guide-types.js";

// Mock the transport layer BEFORE any imports that use it.
vi.mock("../../core/transport.js", async () => ({
	...(await vi.importActual<typeof import("../../core/transport.js")>(
		"../../core/transport.js",
	)),
	fetchUrl: vi.fn(),
}));

import { fetchUrl, type FetchResult } from "../../core/transport.js";
import { resolveOpForExecution } from "../../core/resolve-op.js";
import { setOAuthDir, writeToken } from "../../core/oauth-store.js";
import { stageGuides, findOp } from "../../__tests__/test-utils.js";
import type { RestGetResult } from "../../core/helpers.js";

const TT = "https://oauth2.googleapis.com/token";
const STORE_DOMAIN = "drive.google.com"; // canonicalStoreDomain = domains[0]
const BYTES = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x7f, 0x80, 0x11]);

let tmpBase: string;

/** Stage on-disk guides into a tmp guides dir and load them. */
async function setupRecipes(
	dirs: string[],
): Promise<{ guides: Record<string, ApiGuide> }> {
	// The test lives in api-guides/google-drive/; sibling guide dirs resolve
	// from the api-guides/ root.
	return stageGuides(tmpBase, new URL("../", import.meta.url), dirs);
}

/** Sink-contract fetchUrl mock: write the body into the sink, end it, and
 *  return the counted bytes with `body: ""` (the collect-mode shape is
 *  unused on download calls but kept honest for the sibling text op). */
function mockSinkFetch(
	spec:
		| { mode: "binary"; headers?: Record<string, string>; finalUrl?: string }
		| { mode: "text"; body: string; headers?: Record<string, string> },
): void {
	vi.mocked(fetchUrl).mockImplementation(async (_url, opts) => {
		if (spec.mode === "text") {
			return {
				status: 200,
				headers: spec.headers ?? {},
				body: spec.body,
				cached: false,
			} satisfies FetchResult;
		}
		const sink = opts?.sink as Writable | undefined;
		if (sink === undefined) {
			throw new Error("download call reached fetchUrl without a sink");
		}
		await new Promise<void>((resolve, reject) => {
			sink.on("error", reject);
			sink.end(BYTES, () => resolve());
		});
		return {
			status: 200,
			headers: spec.headers ?? { "content-type": "audio/mp4" },
			body: "",
			cached: false,
			bytes: BYTES.length,
			...(spec.finalUrl === undefined ? {} : { finalUrl: spec.finalUrl }),
		} satisfies FetchResult;
	});
}

beforeAll(() => {
	tmpBase = mkdtempSync(join(tmpdir(), "pi-host-gdrive-axis-"));
	setOAuthDir(join(tmpBase, "oauth"));
});
beforeEach(() => {
	vi.mocked(fetchUrl).mockClear();
});
afterAll(() => {
	rmSync(tmpBase, { recursive: true, force: true });
});

describe("google-drive download axis (mocked transport)", () => {
	it("parses as authorization_code with the declared authorizeParams pair", async () => {
		const { guides } = await setupRecipes(["google-drive"]);
		const guide = guides["google-drive"]!;
		const auth = guide.auth as OAuth2Auth;
		expect(auth.grant).toBe("authorization_code");
		expect(auth.authorizeUrl).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(auth.tokenUrl).toBe(TT);
		// The mint-time refresh-token precondition, declared verbatim.
		expect(auth.authorizeParams).toEqual({
			access_type: "offline",
			prompt: "consent",
		});
	});

	it("parses the download ops with the omitted-accept substitution; the sibling text op stays declared", async () => {
		const { guides } = await setupRecipes(["google-drive"]);
		const guide = guides["google-drive"]!;
		const download = findOp(guide, "filesDownload");
		const exportOp = findOp(guide, "filesExport");
		const metadata = findOp(guide, "filesMetadata");
		expect(download.download).toBe(true);
		expect(exportOp.download).toBe(true);
		// No authored accept on a download op → the parser substitutes */*
		// (application/json on a binary endpoint can 406).
		expect(download.accept).toBe("*/*");
		expect(exportOp.accept).toBe("*/*");
		// The sibling text op is not download-class and keeps its declared accept.
		expect(metadata.download).toBeUndefined();
		expect(metadata.accept).toBe("json");
	});

	it("filesDownload + saveTo → file written, metadata result under the slot's Bearer", async () => {
		mockSinkFetch({ mode: "binary" });
		writeToken(STORE_DOMAIN, "authorization_code", TT, {
			accessToken: "GDRIVE-1",
			refreshToken: "RT-1",
			expiresAt: Date.now() + 300_000, // well beyond the 60s skew
		});

		const { guides } = await setupRecipes(["google-drive"]);
		const guide = guides["google-drive"]!;
		const saveTo = join(tmpBase, "report.m4a");

		const outcome = await resolveOpForExecution(
			guide,
			findOp(guide, "filesDownload"),
			"google-drive",
			{ userParams: { fileId: "fid1" }, saveTo },
		);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok || outcome.via !== "restGet") {
			expect.unreachable("expected a restGet outcome");
		}
		const result = outcome.result as RestGetResult;
		// Metadata only — data stays undefined on a download result.
		expect(result.data).toBeUndefined();
		expect(result.file).toEqual({
			path: saveTo,
			bytes: BYTES.length,
			contentType: "audio/mp4",
		});
		// The wire request: alt=media (defaulted query param), the substituted
		// Accept, and the slot's token — no secret in any surfaced copy.
		const call = vi.mocked(fetchUrl).mock.calls.at(-1)!;
		expect(String(call[0])).toBe(
			"https://www.googleapis.com/drive/v3/files/fid1?alt=media",
		);
		const opts = call[1] as {
			headers?: Record<string, string>;
			sink?: unknown;
		};
		expect(opts.headers?.accept).toBe("*/*");
		expect(opts.headers?.authorization).toBe("Bearer GDRIVE-1");
		expect(opts.sink).toBeDefined();
		// The bytes actually reached the caller's file.
		expect(readFileSync(saveTo)).toEqual(BYTES);
	});

	it("a flagged download op without saveTo → structured HelperError naming the param, before any request", async () => {
		mockSinkFetch({ mode: "binary" });

		const { guides } = await setupRecipes(["google-drive"]);
		const guide = guides["google-drive"]!;

		await expect(
			resolveOpForExecution(
				guide,
				findOp(guide, "filesDownload"),
				"google-drive",
				{ userParams: { fileId: "fid1" } },
			),
		).rejects.toMatchObject({
			name: "HelperError",
			field: "saveTo",
			fix: "pass saveTo: <path>",
		});
		expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
	});

	it("the sibling text op stays inline (JSON result, no file)", async () => {
		mockSinkFetch({
			mode: "text",
			body: JSON.stringify({ id: "fid1", name: "report.m4a", mimeType: "audio/mp4" }),
			headers: { "content-type": "application/json" },
		});
		writeToken(STORE_DOMAIN, "authorization_code", TT, {
			accessToken: "GDRIVE-1",
			refreshToken: "RT-1",
			expiresAt: Date.now() + 300_000,
		});

		const { guides } = await setupRecipes(["google-drive"]);
		const guide = guides["google-drive"]!;

		const outcome = await resolveOpForExecution(
			guide,
			findOp(guide, "filesMetadata"),
			"google-drive",
			{ userParams: { fileId: "fid1" } },
		);
		expect(outcome.ok).toBe(true);
		if (!outcome.ok || outcome.via !== "restGet") {
			expect.unreachable("expected a restGet outcome");
		}
		const text = outcome.result as RestGetResult;
		expect(text.file).toBeUndefined();
		expect(text.data).toEqual({
			id: "fid1",
			name: "report.m4a",
			mimeType: "audio/mp4",
		});
		const call = vi.mocked(fetchUrl).mock.calls.at(-1)!;
		// No alt=media on the metadata read; Accept stays the declared json.
		expect(String(call[0])).toBe("https://www.googleapis.com/drive/v3/files/fid1");
		const opts = call[1] as { headers?: Record<string, string> };
		expect(opts.headers?.accept).toBe("application/json");
	});
});
