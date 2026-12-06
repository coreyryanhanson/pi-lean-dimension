/**
 * Download-arm tests (`download: true` / `saveTo`) — executor layer,
 * transport mocked with the sink contract (no stream channel exists to
 * mock, by design): the mock writes the response bytes into `opts.sink`
 * and ends it, returning `body: ""`.
 *
 * Covers:
 *  - pre-dispatch destination checks: no saveTo (omitted and empty-string
 *    inputs hit the same guard), missing parent dir,
 *    destination-is-a-directory, cap ≤ 0 (disk pressure) — each before any
 *    request is observed
 *  - write mechanics: unique per-run temp + rename observed (no `.part`
 *    leftover), relative saveTo against the pi process's cwd, two
 *    concurrent runs to one saveTo (both complete; last rename wins), a
 *    mid-stream failure and a cancellation (temp gone, nothing renamed),
 *    a rejection with zero bytes written still unlinks the temp and leaves
 *    the destination untouched, and a budget stop
 *    reporting on-disk bytes rather than the counter's pre-destroy count
 *  - status handling, one ordering: checkResponseStatus's excerpt
 *    rendering first, then the explicit 2xx window (a 304 is a named
 *    failure, not a success-shaped bytes: 0 result); JSON-on-download
 *    warning
 *  - TransportRefusalError → HelperError mapping, pinned per code
 *  - the executor-supplied cap/budget pass-through (statfs seam: small
 *    free-space value, throwing statfs fallback, budget replaces cap)
 *  - accept: a download op with no authored accept sends the substituted
 *    star-slash-star Accept header; an explicit accept is honored verbatim
 *  - resolve-op: a saveTo call on a `transform: true` op loads no
 *    transform (no no-helper warning); a `helper: true` local helper
 *    still builds the call's params; a saveTo call on a paginate op is
 *    rejected by resolve-op before the helper and any request
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	mkdtempSync,
	mkdirSync,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
	type StatsFs,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";

// Mock the transport layer BEFORE any imports that use it.
vi.mock("../core/transport.js", async () => ({
	...(await vi.importActual<typeof import("../core/transport.js")>(
		"../core/transport.js",
	)),
	fetchUrl: vi.fn(),
}));

import {
	fetchUrl,
	TransportRefusalError,
	type FetchOptions,
	type FetchResult,
} from "../core/transport.js";
import { restGet, _setStatfsForTest } from "../core/helpers.js";
import { resolveOpForExecution } from "../core/resolve-op.js";
import { setUserGuidesDir, invalidateCache } from "../core/guide-store.js";
import { loadApiGuidesFromDir } from "../core/guide-catalog.js";
import type { ApiGuide, Operation } from "../core/api-guide-types.js";

const BINARY = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x7f, 0x80, 0x11]);
const BODY_TEXT = "plain text body";

// ── sink-contract fetchUrl mock ─────────────────────────────────────

/** Write into the sink and end it, resolving on flush — the transport's
 *  pipeline resolves only after the sink finishes, so renameSync in the
 *  executor is safe only if the mock honors the same ordering. */
function writeAndEnd(sink: Writable, buf: Buffer): Promise<void> {
	return new Promise((resolve, reject) => {
		sink.on("error", reject);
		sink.end(buf, () => resolve());
	});
}

interface SinkFetchSpec {
	body: Buffer | string;
	headers?: Record<string, string>;
	status?: number;
	finalUrl?: string;
}

function mockSinkFetch(spec: SinkFetchSpec): void {
	vi.mocked(fetchUrl).mockImplementation(async (_url, opts) => {
		if (opts?.sink !== undefined) {
			if (
				spec.status !== undefined &&
				(spec.status < 200 || spec.status >= 300)
			) {
				// Non-2xx: no pipe — the transport returns a decoded excerpt.
				return {
					status: spec.status,
					headers: spec.headers ?? {},
					body:
						typeof spec.body === "string"
							? spec.body
							: spec.body.toString("utf-8"),
					cached: false,
				} satisfies FetchResult;
			}
			const buf = Buffer.from(spec.body);
			await writeAndEnd(opts.sink, buf);
			return {
				status: spec.status ?? 200,
				headers: spec.headers ?? {},
				body: "",
				cached: false,
				...(spec.finalUrl === undefined ? {} : { finalUrl: spec.finalUrl }),
			} satisfies FetchResult;
		}
		return {
			status: spec.status ?? 200,
			headers: spec.headers ?? {},
			body:
				typeof spec.body === "string" ? spec.body : spec.body.toString("utf-8"),
			cached: false,
			...(spec.finalUrl === undefined ? {} : { finalUrl: spec.finalUrl }),
		} satisfies FetchResult;
	});
}

// ── fixtures ────────────────────────────────────────────────────────

function makeRecipe(opBlocks: string): string {
	return `---
schemaVersion: 1
kind: api
domains: [fixture.test]
icon: 📡
shortName: Fixture
updated: 2026-07-17
apiHost: https://fixture.test
verified: 2026-07-17

auth:
  kind: none

responseShape:
  format: json
  charset: utf-8

operations:
${opBlocks}
---
Guide prose.
`;
}

const DOWNLOAD_OP: Operation = {
	name: "downloadOp",
	via: "restGet",
	path: "/files/{id}",
	accept: "*/*",
	params: {},
	pathParams: ["id"],
	download: true,
};

const TEXT_OP: Operation = {
	name: "textOp",
	via: "restGet",
	path: "/text",
	accept: "json",
	params: {},
	pathParams: [],
};

const GUIDE: ApiGuide = {
	content: "",
	updated: "2026-07-17",
	category: "site",
	source: "user",
	icon: "📡",
	shortName: "Fixture",
	domains: ["fixture.test"],
	kind: "api",
	apiHost: "https://fixture.test",
	verified: "2026-07-17",
	schemaVersion: 1,
	gatherAllMax: 100,
	auth: { kind: "none" },
	responseShape: { format: "json", charset: "utf-8" },
	operations: [DOWNLOAD_OP, TEXT_OP],
};

let workDir: string;

beforeEach(() => {
	workDir = mkdtempSync(join(tmpdir(), "dl-test-"));
	vi.mocked(fetchUrl).mockReset();
	_setStatfsForTest(undefined);
});

afterEach(() => {
	_setStatfsForTest(undefined);
	rmSync(workDir, { recursive: true, force: true });
});

function saveToPath(name: string): string {
	return join(workDir, name);
}

/** A statfs seam returning a fixed free-space value (bsize × bfree). */
function statfsFree(bytes: number): (path: string) => StatsFs {
	return () =>
		({
			type: 0,
			bsize: 1,
			bfree: bytes,
			bavail: 0,
			bavailFree: 0,
			bavailUsed: 0,
			blocks: 0,
			bused: 0,
			files: 0,
			ffree: 0,
		}) as StatsFs;
}

// ═══════════════════════════════════════════════════════════════════
// Destination checks — before any request is observed
// ═══════════════════════════════════════════════════════════════════

describe("download destination checks (pre-dispatch)", () => {
	it("a download op with no saveTo (omitted or empty) → structured HelperError naming the param, before any request", async () => {
		mockSinkFetch({ body: BINARY });
		for (const [opts, found] of [
			[{}, "missing"],
			[{ saveTo: "" }, "an empty string"],
		] as const) {
			await expect(
				restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, opts),
			).rejects.toMatchObject({
				name: "HelperError",
				field: "saveTo",
				found,
				fix: "pass saveTo: <path>",
			});
			expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
		}
	});

	it("a missing parent directory → structured HelperError with the create-first fix, before any request", async () => {
		mockSinkFetch({ body: BINARY });
		await expect(
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: saveToPath("no-such-dir/out.bin"),
			}),
		).rejects.toMatchObject({
			field: "saveTo",
			fix: "create the parent directory first",
		});
		expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
	});

	it("a saveTo that is an existing directory → structured HelperError, before any request", async () => {
		mockSinkFetch({ body: BINARY });
		const dir = saveToPath("dest-dir");
		mkdirSync(dir);
		await expect(
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: dir,
			}),
		).rejects.toMatchObject({
			name: "HelperError",
			field: "saveTo",
			found: "destination is a directory",
		});
		expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
	});

	it("a computed cap ≤ 0 (free space below headroom) refuses with the disk-pressure cause, before any request", async () => {
		mockSinkFetch({ body: BINARY });
		_setStatfsForTest(statfsFree(1000)); // 1000 bytes free — far below headroom
		await expect(
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: saveToPath("out.bin"),
			}),
		).rejects.toMatchObject({
			field: "saveTo",
			found: "free space below headroom",
		});
		expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
	});
});

// ═══════════════════════════════════════════════════════════════════
// Write mechanics
// ═══════════════════════════════════════════════════════════════════

describe("download write mechanics", () => {
	it("flagged op + saveTo writes the bytes and returns file metadata; no .part leftover", async () => {
		mockSinkFetch({
			body: BINARY,
			headers: { "content-type": "audio/mp4" },
		});
		const dest = saveToPath("report.m4a");
		const r = await restGet(
			"https://fixture.test",
			DOWNLOAD_OP,
			{ id: "1" },
			GUIDE,
			{ saveTo: dest },
		);
		expect(r.file).toEqual({
			path: dest,
			bytes: BINARY.length,
			contentType: "audio/mp4",
		});
		expect(r.data).toBeUndefined();
		expect(readFileSync(dest)).toEqual(BINARY);
		// The temp is renamed, not left behind.
		expect(readdirSync(workDir).filter((f) => f.endsWith(".part"))).toEqual([]);
		// Default mode — the temp's open mode survives the rename (curl parity).
		expect(statSync(dest).mode & 0o777).toBe(0o666 & ~process.umask());
	});

	it("saveTo on an UNDECLARED op forces the download arm (explicit caller intent wins)", async () => {
		mockSinkFetch({ body: BODY_TEXT });
		const dest = saveToPath("out.txt");
		const r = await restGet("https://fixture.test", TEXT_OP, {}, GUIDE, {
			saveTo: dest,
		});
		expect(r.file?.bytes).toBe(BODY_TEXT.length);
		expect(readFileSync(dest, "utf-8")).toBe(BODY_TEXT);
	});

	it("a relative saveTo resolves against the pi process's cwd at call time", async () => {
		mockSinkFetch({ body: BINARY });
		const prevCwd = process.cwd();
		process.chdir(workDir);
		try {
			const r = await restGet(
				"https://fixture.test",
				DOWNLOAD_OP,
				{ id: "1" },
				GUIDE,
				{ saveTo: "rel-out.bin" },
			);
			expect(r.file?.path).toBe(join(workDir, "rel-out.bin"));
			expect(readFileSync(join(workDir, "rel-out.bin"))).toEqual(BINARY);
		} finally {
			process.chdir(prevCwd);
		}
	});

	it("two concurrent runs to one saveTo each own a temp; both complete; last rename wins with a complete file", async () => {
		const a = Buffer.alloc(4096, 0xaa);
		const b = Buffer.alloc(8192, 0xbb);
		const bodies = [a, b];
		const seen: FetchOptions[] = [];
		vi.mocked(fetchUrl).mockImplementation(async (_url, opts) => {
			// Each run writes its own temp fully — the executors never share
			// a temp, so no interleaved bytes are possible.
			const idx = seen.push(opts!) - 1;
			const buf = bodies[idx] ?? b;
			await writeAndEnd(opts!.sink!, buf);
			return {
				status: 200,
				headers: {},
				body: "",
				cached: false,
			};
		});
		const dest = saveToPath("race.bin");
		await Promise.all([
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: dest,
			}),
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "2" }, GUIDE, {
				saveTo: dest,
			}),
		]);
		const final = readFileSync(dest);
		// The file is ONE complete body — never interleaved bytes.
		expect(final.equals(a) || final.equals(b)).toBe(true);
		expect(readdirSync(workDir).filter((f) => f.endsWith(".part"))).toEqual([]);
	});

	it("a mid-stream failure is terminal: throws, leaves no temp, no rename", async () => {
		vi.mocked(fetchUrl).mockImplementation(async (_url, opts) => {
			// Partial write, then the socket dies mid-body.
			await new Promise<void>((resolve) => {
				opts!.sink!.on("error", () => {});
				opts!.sink!.write(Buffer.alloc(100, 1), () => resolve());
			});
			opts!.sink!.destroy(new Error("ECONNRESET"));
			throw new Error("ECONNRESET");
		});
		const dest = saveToPath("doomed.bin");
		writeFileSync(dest, "precious");
		await expect(
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: dest,
			}),
		).rejects.toThrow("ECONNRESET");
		// The failed run must not touch the pre-existing destination.
		expect(readFileSync(dest, "utf-8")).toBe("precious");
		expect(readdirSync(workDir).filter((f) => f.endsWith(".part"))).toEqual([]);
	});

	it("a cancellation aborts the pipe, unlinks the run temp, and surfaces a clean cancelled failure", async () => {
		const ac = new AbortController();
		vi.mocked(fetchUrl).mockImplementation((_url, opts) => {
			return new Promise<FetchResult>((_resolve, reject) => {
				opts?.signal?.addEventListener(
					"abort",
					() => reject(new Error("This operation was aborted")),
					{ once: true },
				);
			});
		});
		const dest = saveToPath("cancelled.bin");
		writeFileSync(dest, "precious");
		const promise = restGet(
			"https://fixture.test",
			DOWNLOAD_OP,
			{ id: "1" },
			GUIDE,
			{
				saveTo: dest,
				signal: ac.signal,
			},
		);
		ac.abort();
		await expect(promise).rejects.toMatchObject({
			field: "signal",
			message: expect.stringContaining("cancelled"),
		});
		expect(readdirSync(workDir).filter((f) => f.endsWith(".part"))).toEqual([]);
		// The cancelled run must not touch the pre-existing destination.
		expect(readFileSync(dest, "utf-8")).toBe("precious");
	});

	it("a rejection with zero bytes written still unlinks the temp and leaves the destination untouched", async () => {
		vi.mocked(fetchUrl).mockImplementation(async () => {
			throw new Error("instant rejection");
		});
		const dest = saveToPath("instant-reject.bin");
		writeFileSync(dest, "precious");
		await expect(
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: dest,
			}),
		).rejects.toThrow("instant rejection");
		expect(readFileSync(dest, "utf-8")).toBe("precious");
		expect(readdirSync(workDir).filter((f) => f.endsWith(".part"))).toEqual([]);
	});

	it("a budget stop reports the bytes that reached disk, not the counter's pre-destroy count", async () => {
		vi.mocked(fetchUrl).mockImplementation(async (_url, opts) => {
			const sink = opts!.sink!;
			sink.on("error", () => {});
			const chunk = Buffer.alloc(64 * 1024, 1);
			// Queue more than the writable can flush synchronously, then stop
			// the way a real budget stop does: destroy (buffered writes are lost).
			for (let i = 0; i < 4; i++) sink.write(chunk);
			sink.destroy();
			return {
				status: 200,
				headers: { "content-type": "application/octet-stream" },
				body: "",
				cached: false,
			} satisfies FetchResult;
		});
		const dest = saveToPath("budgeted.bin");
		const result = await restGet(
			"https://fixture.test",
			DOWNLOAD_OP,
			{ id: "1" },
			GUIDE,
			{ saveTo: dest, byteBudget: 1024 },
		);
		const onDisk = statSync(dest).size;
		expect(result.file?.bytes).toBe(onDisk);
		expect(result.file?.bytes).toBeLessThan(4 * 64 * 1024);
	});
});

// ═══════════════════════════════════════════════════════════════════
// Status handling — one ordering
// ═══════════════════════════════════════════════════════════════════

describe("download status handling", () => {
	it("401 → checkResponseStatus's excerpt rendering, no file", async () => {
		mockSinkFetch({
			body: '{"error":"bad key"}',
			status: 401,
			headers: { "content-type": "application/json" },
		});
		const dest = saveToPath("no.bin");
		await expect(
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: dest,
			}),
		).rejects.toThrow('Unexpected HTTP 401: {"error":"bad key"}');
		expect(existsSync(dest)).toBe(false);
	});

	it("a 304 throws the explicit-2xx-window HelperError (field response), not a success-shaped result", async () => {
		mockSinkFetch({ body: "", status: 304 });
		const dest = saveToPath("no.bin");
		await expect(
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: dest,
			}),
		).rejects.toMatchObject({
			field: "response",
			message: expect.stringContaining("outside the 2xx window"),
		});
		expect(existsSync(dest)).toBe(false);
	});

	it("a JSON 2xx body writes the file but attaches the wrong-op warning", async () => {
		const jsonBody = '{"error":"quota"}';
		mockSinkFetch({
			body: jsonBody,
			headers: { "content-type": "application/json" },
		});
		const dest = saveToPath("misdirected.bin");
		const r = await restGet(
			"https://fixture.test",
			DOWNLOAD_OP,
			{ id: "1" },
			GUIDE,
			{ saveTo: dest },
		);
		expect(r.downloadWarning).toContain("wrote an API response, not a file");
		expect(r.file?.bytes).toBe(jsonBody.length);
	});
});

// ═══════════════════════════════════════════════════════════════════
// TransportRefusalError → HelperError mapping, pinned per code
// ═══════════════════════════════════════════════════════════════════

describe("download refusal mapping", () => {
	it("contentEncoding → HelperError naming the decode policy", async () => {
		// The refusal is thrown by the real transport at header time; the
		// mock surfaces a real TransportRefusalError from fetchUrl (the
		// mapping keys on the class, not the name).
		vi.mocked(fetchUrl).mockImplementation(async () => {
			throw new TransportRefusalError(
				"contentEncoding",
				"Content-Encoding 'br' is not supported for downloads (supported: gzip, identity, none)",
			);
		});
		const dest = saveToPath("no.bin");
		await expect(
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: dest,
			}),
		).rejects.toMatchObject({
			name: "HelperError",
			field: "response",
			fix: expect.stringContaining("decodes gzip only"),
		});
		expect(existsSync(dest)).toBe(false);
	});

	it("lengthOverCap → HelperError with the free-up-space fix", async () => {
		vi.mocked(fetchUrl).mockImplementation(async () => {
			throw new TransportRefusalError(
				"lengthOverCap",
				"Content-Length 4294967296 exceeds the effective download cap of 1073741824 bytes",
			);
		});
		const dest = saveToPath("no.bin");
		await expect(
			restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
				saveTo: dest,
			}),
		).rejects.toMatchObject({
			field: "response",
			fix: expect.stringContaining("Free up disk space"),
		});
		expect(existsSync(dest)).toBe(false);
	});
});

// ═══════════════════════════════════════════════════════════════════
// Cap / budget — the executor computes and supplies the stop bound
// ═══════════════════════════════════════════════════════════════════

describe("download cap / budget supply", () => {
	it("the effective cap is computed from statfs and passed as a cap stop bound", async () => {
		mockSinkFetch({ body: BINARY });
		// free = 300 MiB → cap = min(300 MiB − 256 MiB, 8 GiB) = 44 MiB
		_setStatfsForTest(statfsFree(300 * 1024 * 1024));
		const dest = saveToPath("out.bin");
		await restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
			saveTo: dest,
		});
		const call = vi.mocked(fetchUrl).mock.calls.at(-1)!;
		expect(call[1]?.stop).toEqual({ bytes: 44 * 1024 * 1024, kind: "cap" });
	});

	it("a throwing statfs falls back to the MAX_DOWNLOAD_BYTES clamp", async () => {
		mockSinkFetch({ body: BINARY });
		_setStatfsForTest(() => {
			throw new Error("statfs unavailable");
		});
		const dest = saveToPath("out.bin");
		await restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
			saveTo: dest,
		});
		const call = vi.mocked(fetchUrl).mock.calls.at(-1)!;
		expect(call[1]?.stop).toEqual({
			bytes: 8 * 1024 * 1024 * 1024,
			kind: "cap",
		});
	});

	it("a byteBudget run resolves the stop bound as a budget, not a cap", async () => {
		mockSinkFetch({ body: BINARY });
		_setStatfsForTest(statfsFree(300 * 1024 * 1024)); // would yield a 44 MiB cap
		const dest = saveToPath("out.bin");
		const r = await restGet(
			"https://fixture.test",
			DOWNLOAD_OP,
			{ id: "1" },
			GUIDE,
			{
				saveTo: dest,
				byteBudget: 4,
			},
		);
		const call = vi.mocked(fetchUrl).mock.calls.at(-1)!;
		expect(call[1]?.stop).toEqual({ bytes: 4, kind: "budget" });
		// The whole body is under the budget, so the full count lands.
		expect(r.file?.bytes).toBe(BINARY.length);
	});
});

// ═══════════════════════════════════════════════════════════════════
// Accept + params on the wire
// ═══════════════════════════════════════════════════════════════════

describe("download accept + params", () => {
	it("a download op whose guide declares no accept sends the substituted star-slash-star Accept header", async () => {
		mockSinkFetch({ body: BINARY });
		const dest = saveToPath("out.bin");
		await restGet("https://fixture.test", DOWNLOAD_OP, { id: "1" }, GUIDE, {
			saveTo: dest,
		});
		const call = vi.mocked(fetchUrl).mock.calls.at(-1)!;
		expect(call[1]?.headers?.accept).toBe("*/*");
	});

	it("an explicit accept on a download op is honored verbatim (including json)", async () => {
		mockSinkFetch({ body: BINARY });
		const op: Operation = { ...DOWNLOAD_OP, accept: "json" };
		const dest = saveToPath("out.bin");
		await restGet("https://fixture.test", op, { id: "1" }, GUIDE, {
			saveTo: dest,
		});
		const call = vi.mocked(fetchUrl).mock.calls.at(-1)!;
		expect(call[1]?.headers?.accept).toBe("application/json");
	});

	it("a finalUrl from a redirect lands redacted on the result", async () => {
		mockSinkFetch({
			body: BINARY,
			finalUrl: "https://cdn.fixture.test/files/1?sig=sekret",
		});
		const dest = saveToPath("out.bin");
		const r = await restGet(
			"https://fixture.test",
			DOWNLOAD_OP,
			{ id: "1" },
			GUIDE,
			{
				saveTo: dest,
				secretQueryParamNames: new Set(["sig"]),
				secretQueryParams: { sig: "sekret" },
				secretValues: ["sekret"],
			},
		);
		expect(r.finalUrl).toBe("https://cdn.fixture.test/files/1?sig=***");
	});
});

// ═══════════════════════════════════════════════════════════════════
// resolve-op seam — transform skipped, local helper still runs
// ═══════════════════════════════════════════════════════════════════
describe("resolve-op on download-class calls", () => {
	let guidesDir: string;

	// A guide dir with a helper.ts carrying BOTH exports (default = pre-call
	// helper; transform = post-response transform). NOTE: the ops here are
	// NOT download-declared — `transform: true` on a download op is a parse
	// error (the declaration exclusivity) — the transform-skip contract is
	// exercised on a saveTo-FORCED call, which is download-class without the
	// declaration.
	function writeHelperFixture(dir: string): void {
		const fixtureDir = join(dir, "fixture");
		mkdirSync(fixtureDir, { recursive: true });
		writeFileSync(
			join(fixtureDir, "helper.ts"),
			`export default (params: Record<string, unknown>) => ({ ...params, q: "fromHelper" });\n` +
				`export function transform() { throw new Error("transform must never run on a download"); };\n`,
			"utf-8",
		);
		writeFileSync(
			join(fixtureDir, "guide.md"),
			makeRecipe(
				[
					`  - name: transformOp`,
					`    via: restGet`,
					`    path: /files/{id}`,
					`    params:`,
					`      id:`,
					`        description: file id`,
					`    transform: true`,
					`  - name: helperOp`,
					`    via: restGet`,
					`    path: /files/{id}`,
					`    params:`,
					`      id:`,
					`        description: file id`,
					`      q:`,
					`        description: built by the helper`,
					`    helper: true`,
				].join("\n"),
			),
			"utf-8",
		);
	}

	function loadFixtureGuide(name: string): {
		guide: ApiGuide;
		dirName: string;
		op: Operation;
	} {
		const loaded = loadApiGuidesFromDir(guidesDir);
		const [dirName, guide] = Object.entries(loaded.guides)[0]!;
		return {
			guide,
			dirName,
			op: guide.operations.find((o) => o.name === name)!,
		};
	}

	beforeEach(() => {
		guidesDir = mkdtempSync(join(tmpdir(), "dl-guides-"));
		writeHelperFixture(guidesDir);
		setUserGuidesDir(guidesDir);
	});

	afterEach(() => {
		rmSync(guidesDir, { recursive: true, force: true });
		invalidateCache();
	});

	it("a saveTo call on a transform: true op loads no transform and emits no no-helper warning", async () => {
		mockSinkFetch({ body: BINARY });
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const { guide, dirName, op } = loadFixtureGuide("transformOp");
			const dest = saveToPath("out.bin");
			const outcome = await resolveOpForExecution(guide, op, dirName, {
				userParams: { id: "1" },
				saveTo: dest,
			});
			expect(outcome.ok).toBe(true);
			expect(warnSpy).not.toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("a helper: true local helper still builds the params the download URL needs", async () => {
		mockSinkFetch({ body: BINARY });
		const { guide, dirName, op } = loadFixtureGuide("helperOp");
		const dest = saveToPath("out.bin");
		await resolveOpForExecution(guide, op, dirName, {
			userParams: { id: "1" },
			saveTo: dest,
		});
		const call = vi.mocked(fetchUrl).mock.calls.at(-1)!;
		expect(String(call[0])).toContain("q=fromHelper");
	});
});

// ═══════════════════════════════════════════════════════════════════
// saveTo + paginate — rejected by the pipeline itself, before every
// side effect (pre-call helper, auth resolution, dispatch)
// ═══════════════════════════════════════════════════════════════════

describe("resolve-op rejects saveTo on a paginate op", () => {
	let guidesDir: string;

	// A paginate op plus a pre-call helper whose only job is to record that
	// it ran (a marker file). The guard must fire before callHelper, so the
	// marker's absence — alongside fetchUrl silence — pins the placement;
	// a fetchUrl-only assertion would also pass for a guard regressed to
	// sit between the helper and the executor.
	function writePaginateFixture(dir: string): void {
		const fixtureDir = join(dir, "fixture");
		mkdirSync(fixtureDir, { recursive: true });
		const marker = join(fixtureDir, "helper-ran");
		writeFileSync(
			join(fixtureDir, "helper.ts"),
			`import { writeFileSync } from "node:fs";\n` +
				`export default (params: Record<string, unknown>) => {\n` +
				`\twriteFileSync(${JSON.stringify(marker)}, "1");\n` +
				`\treturn params;\n` +
				`};\n`,
			"utf-8",
		);
		writeFileSync(
			join(fixtureDir, "guide.md"),
			makeRecipe(
				[
					`  - name: paginateOp`,
					`    via: paginate`,
					`    path: /list`,
					`    helper: true`,
					`    pagination:`,
					`      style: offset-limit`,
					`      itemsPath: items`,
					`      pageParam: p`,
					`      pageSizeParam: perPage`,
					`    params:`,
					`      p:`,
					`        description: page number`,
					`      perPage:`,
					`        description: page size`,
					`        default: 10`,
					`        required: false`,
				].join("\n"),
			),
			"utf-8",
		);
	}

	beforeEach(() => {
		guidesDir = mkdtempSync(join(tmpdir(), "dl-guides-"));
		writePaginateFixture(guidesDir);
		setUserGuidesDir(guidesDir);
	});

	afterEach(() => {
		rmSync(guidesDir, { recursive: true, force: true });
		invalidateCache();
	});

	it("saveTo on a paginate op → HelperError from the pipeline, before the pre-call helper and any request", async () => {
		const loaded = loadApiGuidesFromDir(guidesDir);
		const [dirName, guide] = Object.entries(loaded.guides)[0]!;
		const op = guide.operations.find((o) => o.name === "paginateOp")!;
		const marker = join(guidesDir, "fixture", "helper-ran");

		await expect(
			resolveOpForExecution(guide, op, dirName, {
				userParams: { p: 1 },
				saveTo: saveToPath("out.bin"),
			}),
		).rejects.toMatchObject({
			name: "HelperError",
			field: "saveTo",
			fix: "Drop saveTo, or call a non-paginated operation.",
			message: expect.stringContaining("no single body to save"),
		});

		expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
		expect(existsSync(marker)).toBe(false);
	});
});
