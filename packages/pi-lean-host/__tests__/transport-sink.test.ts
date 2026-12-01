/**
 * Sink-mode transport tests (download transfers, `FetchOptions.sink`).
 *
 * Real-socket tests against a local server: sink mode is the transport's
 * second mode (collect mode stays byte-identical — proved by the existing
 * transport suite). The assertions here pin the mode's contract:
 *  - the body streams into the caller's writable (never collected), and the
 *    result carries the counted decompressed `bytes` with `body: ""`
 *  - redirect hops and 429-retry bodies are destroyed before the loop
 *    continues (the socket is released — observed via server-side socket
 *    closes on responses that never end, which only a destroy can cause)
 *  - the per-hop SSRF guard keeps its contract (guarded || hasAuth): a
 *    no-auth sink download follows a redirect to a private host exactly as
 *    undici's auto-redirect would; an auth-bearing one is blocked
 *  - the abort timer covers time-to-headers only in sink mode (a slow body
 *    must not die at the total timeout) while collect mode keeps
 *    whole-body timing
 *  - every cache arm is skipped (no read, no If-None-Match, no store)
 *  - non-2xx: no pipe — a capped excerpt is returned, decoded with the
 *    negotiated charset
 *  - the retry loop's try closes at headers: a mid-body failure surfaces
 *    with exactly one request observed (terminal), while a pre-body 429
 *    still retries
 *  - decode set: gzip/x-gzip decoded, identity/absent passed through,
 *    every other Content-Encoding refused at header time (non-transient —
 *    exactly one request, nothing written)
 */

import { describe, it, expect } from "vitest";
import { fetchUrl, TransportRefusalError } from "../core/transport.js";
import {
	createServer,
	type Server,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { Writable } from "node:stream";
import { gzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function listenAsync(server: Server): Promise<number> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (addr && typeof addr === "object") resolve(addr.port);
			else reject(new Error("no port"));
		});
	});
}

/** An in-memory sink: collects every chunk written into it. */
function makeMemSink(): { sink: Writable; data: () => Buffer } {
	const bufs: Buffer[] = [];
	const sink = new Writable({
		write(chunk, _enc, cb) {
			bufs.push(Buffer.from(chunk));
			cb();
		},
	});
	return { sink, data: () => Buffer.concat(bufs) };
}

interface SinkServer {
	port: number;
	url: (path: string) => string;
	requestCount: (path: string) => number;
	/** Count of server-side socket closes per path — a response whose body
	 *  the client destroys closes its socket; a leaked (never destroyed)
	 *  body keeps it open. */
	socketCloses: (path: string) => number;
	/** Per-request If-None-Match values seen on a path (undefined when the
	 *  request carried none). */
	ifNoneMatches: (path: string) => (string | undefined)[];
	stop: () => Promise<void>;
}

/**
 * Server with per-path request/socket-close tracking. `endless` routes
 * write headers + a little data and NEVER end — the only way the client
 * can release such a socket is destroying the body, so a close event on
 * that route proves the transport's destroy discipline.
 */
async function startSinkServer(
	handle: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<SinkServer> {
	const requests = new Map<string, number>();
	const closes = new Map<string, number>();
	const inms = new Map<string, (string | undefined)[]>();
	const server = createServer((req, res) => {
		const path = req.url ?? "/";
		requests.set(path, (requests.get(path) ?? 0) + 1);
		const list = inms.get(path) ?? [];
		list.push(req.headers["if-none-match"]);
		inms.set(path, list);
		res.socket?.on("close", () => {
			closes.set(path, (closes.get(path) ?? 0) + 1);
		});
		handle(req, res);
	});
	const port = await listenAsync(server);
	return {
		port,
		url: (p) => `http://127.0.0.1:${port}${p}`,
		requestCount: (p) => requests.get(p) ?? 0,
		socketCloses: (p) => closes.get(p) ?? 0,
		ifNoneMatches: (p) => inms.get(p) ?? [],
		stop: () =>
			new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve())),
			),
	};
}

describe("sink mode — basic pipe", () => {
	it("pipes the body into the sink and returns counted metadata", async () => {
		const payload = Buffer.alloc(50_000, 7);
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(payload);
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/file"), { sink });
			expect(r.status).toBe(200);
			expect(r.body).toBe("");
			expect(r.bytes).toBe(50_000);
			expect(r.cached).toBe(false);
			expect(r.finalUrl).toBeUndefined(); // no redirect → no finalUrl
			expect(data().equals(payload)).toBe(true);
		} finally {
			await srv.stop();
		}
	});

	it("surfaces finalUrl on a redirected download", async () => {
		const srv = await startSinkServer((req, res) => {
			if (req.url === "/start") {
				res.writeHead(302, { location: "/real" });
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end("filebytes");
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/start"), { sink });
			expect(r.status).toBe(200);
			expect(r.bytes).toBe(9);
			expect(data().toString()).toBe("filebytes");
			expect(r.finalUrl).toBe(srv.url("/real"));
		} finally {
			await srv.stop();
		}
	});
});

describe("sink mode — decode set (fail-closed)", () => {
	const payload = Buffer.from("decompressed-payload");

	it.each([
		["gzip", (b: Buffer) => gzipSync(b)],
		["x-gzip", (b: Buffer) => gzipSync(b)],
	])("decodes %s", async (enc, compress) => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"content-encoding": enc,
			});
			res.end(compress(payload));
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), { sink });
			expect(r.bytes).toBe(payload.length);
			expect(data()).toEqual(payload);
		} finally {
			await srv.stop();
		}
	});

	it.each(["identity", undefined])(
		"passes %s through unchanged",
		async (enc) => {
			const srv = await startSinkServer((_req, res) => {
				res.writeHead(200, {
					"content-type": "application/octet-stream",
					...(enc ? { "content-encoding": enc } : {}),
				});
				res.end(payload);
			});
			try {
				const { sink, data } = makeMemSink();
				const r = await fetchUrl(srv.url("/f"), { sink });
				expect(r.bytes).toBe(payload.length);
				expect(data()).toEqual(payload);
			} finally {
				await srv.stop();
			}
		},
	);

	it.each(["deflate", "br", "unknown-enc"])(
		"refuses Content-Encoding '%s' at header time — one request, nothing written",
		async (enc) => {
			let requests = 0;
			const srv = await startSinkServer((_req, res) => {
				requests++;
				res.writeHead(200, {
					"content-type": "application/octet-stream",
					"content-encoding": enc,
				});
				res.end(payload);
			});
			try {
				const { sink, data } = makeMemSink();
				await expect(
					fetchUrl(srv.url("/f"), { sink, maxRetries: 3 }),
				).rejects.toBeInstanceOf(TransportRefusalError);
				// Header-time refusal — no retry despite maxRetries, no bytes.
				expect(requests).toBe(1);
				expect(data().length).toBe(0);
			} finally {
				await srv.stop();
			}
		},
	);
});

describe("sink mode — redirect hop drain", () => {
	it("destroys every intermediate hop's body (endless hop bodies close only on destroy)", async () => {
		const srv = await startSinkServer((req, res) => {
			if (req.url === "/hop1") {
				res.writeHead(302, { location: "/hop2" });
				res.write("0".repeat(64));
				return; // never end — a leaked body keeps the socket open
			}
			if (req.url === "/hop2") {
				res.writeHead(302, { location: "/final" });
				res.write("0".repeat(64));
				return;
			}
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(Buffer.alloc(1000));
		});
		try {
			const { sink } = makeMemSink();
			const r = await fetchUrl(srv.url("/hop1"), { sink });
			expect(r.status).toBe(200);
			expect(r.bytes).toBe(1000);
			// Both endless hop bodies were destroyed — their sockets closed.
			await sleep(100);
			expect(srv.socketCloses("/hop1")).toBe(1);
			expect(srv.socketCloses("/hop2")).toBe(1);
		} finally {
			await srv.stop();
		}
	});

	it("destroys a 429 retry attempt's body before retrying (pre-body 429 still retries)", async () => {
		let n = 0;
		const srv = await startSinkServer((_req, res) => {
			n++;
			if (n === 1) {
				res.writeHead(429, { "content-type": "text/plain" });
				res.write("0".repeat(64));
				return; // never end
			}
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end("ok");
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), { sink });
			expect(r.status).toBe(200);
			expect(r.bytes).toBe(2);
			expect(data().toString()).toBe("ok");
			expect(srv.requestCount("/f")).toBe(2);
			await sleep(100);
			expect(srv.socketCloses("/f")).toBe(1); // the 429's endless body
		} finally {
			await srv.stop();
		}
	});
});

describe("sink mode — SSRF guard scoping", () => {
	it("a no-auth sink download follows a redirect to a private (loopback) host", async () => {
		// The test server IS loopback — a redirect target on it is a private
		// address. The guard must stay off for a credential-free download.
		const srv = await startSinkServer((req, res) => {
			if (req.url === "/redir") {
				res.writeHead(302, { location: "/private" });
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end("followed");
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/redir"), { sink });
			expect(r.status).toBe(200);
			expect(data().toString()).toBe("followed");
			expect(srv.requestCount("/private")).toBe(1);
		} finally {
			await srv.stop();
		}
	});

	it("an auth-bearing sink download through the same chain is SSRF-blocked, no retry", async () => {
		const srv = await startSinkServer((req, res) => {
			if (req.url === "/redir") {
				res.writeHead(302, { location: "/private" });
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end("followed");
		});
		try {
			const { sink } = makeMemSink();
			await expect(
				fetchUrl(srv.url("/redir"), {
					sink,
					headers: { "x-api-key": "k1" },
				}),
			).rejects.toThrow(/Redirect to blocked host/i);
			// Non-transient — exactly one request.
			expect(srv.requestCount("/redir")).toBe(1);
			expect(srv.requestCount("/private")).toBe(0);
		} finally {
			await srv.stop();
		}
	});
});

describe("sink mode — timeout split", () => {
	/** 200 headers immediately, then the body trickles in well past any
	 *  short total timeout. */
	async function startSlowBodyServer(): Promise<SinkServer> {
		return startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			let i = 0;
			const t = setInterval(() => {
				if (i++ >= 10 || res.destroyed) {
					clearInterval(t);
					res.end(Buffer.alloc(100));
					return;
				}
				res.write(Buffer.alloc(100));
			}, 150);
			res.socket?.on("close", () => clearInterval(t));
		});
	}

	it("sink mode: headers-only timeout — a slow body outlives the total timeout", async () => {
		const srv = await startSlowBodyServer();
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/slow"), { sink, timeout: 400 });
			expect(r.status).toBe(200);
			expect(r.bytes).toBe(1100);
			expect(data().length).toBe(1100);
		} finally {
			await srv.stop();
		}
	});

	it("collect mode: the total timeout still covers the whole body (unchanged)", async () => {
		const srv = await startSlowBodyServer();
		try {
			await expect(
				fetchUrl(srv.url("/slow"), { timeout: 400 }),
			).rejects.toThrow(/Request timeout/i);
		} finally {
			await srv.stop();
		}
	});
});

describe("sink mode — cache arms skipped", () => {
	it("no cache read, no If-None-Match, no store — even on a granted no-auth 2xx", async () => {
		const srv = await startSinkServer((req, res) => {
			res.writeHead(200, {
				"content-type": "application/octet-stream",
				"cache-control": "max-age=60",
				etag: '"dl"',
			});
			res.end(req.headers["if-none-match"] === undefined ? "one" : "two");
		});
		try {
			const { sink, data } = makeMemSink();
			const r1 = await fetchUrl(srv.url("/f"), { sink });
			expect(r1.bytes).toBe(3);
			expect(data().toString()).toBe("one");
			// A fresh writable per run — pipeline ends its destination on
			// completion (the executor's per-run file stream does the same).
			const second = makeMemSink();
			const r2 = await fetchUrl(srv.url("/f"), { sink: second.sink });
			expect(r2.bytes).toBe(3);
			expect(second.data().toString()).toBe("one");
			// A real second network request (no cache hit) carrying no
			// If-None-Match — nothing was stored by the first sink fetch.
			expect(srv.requestCount("/f")).toBe(2);
			expect(srv.ifNoneMatches("/f")).toEqual([undefined, undefined]);
			// And the sink responses seeded nothing: a third (collect) call must
			// hit the network again.
			const r3 = await fetchUrl(srv.url("/f"));
			expect(r3.cached).toBe(false);
			expect(srv.requestCount("/f")).toBe(3);
		} finally {
			await srv.stop();
		}
	});
});

describe("sink mode — non-2xx excerpt", () => {
	it("returns the capped, charset-decoded excerpt without piping (fallbackCharset honored)", async () => {
		// Latin-1 é (0xE9) with no charset parameter — the caller's
		// fallbackCharset decodes it.
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(401, { "content-type": "text/plain" });
			res.end(Buffer.from([0xe9]));
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), {
				sink,
				fallbackCharset: "iso-8859-1",
			});
			expect(r.status).toBe(401);
			expect(r.body).toBe("é");
			expect(r.bytes).toBeUndefined(); // no pipe happened
			expect(data().length).toBe(0);
		} finally {
			await srv.stop();
		}
	});

	it("decodes a gzip-encoded error body's excerpt", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(403, {
				"content-type": "application/json",
				"content-encoding": "gzip",
			});
			res.end(gzipSync(Buffer.from('{"error":"plan gated"}')));
		});
		try {
			const { sink } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), { sink });
			expect(r.status).toBe(403);
			expect(JSON.parse(r.body)).toEqual({ error: "plan gated" });
		} finally {
			await srv.stop();
		}
	});

	it("decodes a WIRE-truncated gzipped error body (> 8 KB wire) instead of rendering mojibake", async () => {
		// A poorly-compressible body so the WIRE gzip stream exceeds the
		// excerpt cap — the truncated stream makes sync inflate throw, which
		// used to fall back to rendering the raw gzip bytes.
		const noise = Buffer.from(randomBytes(600 * 1024)).toString("base64");
		const page = Buffer.from(
			JSON.stringify({ error: "upstream_failure", detail: noise }),
		);
		const gz = gzipSync(page);
		expect(gz.length).toBeGreaterThan(8 * 1024);
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(503, {
				"content-type": "application/json",
				"content-encoding": "gzip",
			});
			res.end(gz);
		});
		try {
			const { sink } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), { sink });
			expect(r.status).toBe(503);
			// The streaming decoder recovered the decompressed prefix, capped
			// at the excerpt budget — real text, no replacement chars.
			expect(r.body).toBe(page.toString("utf-8").slice(0, 8 * 1024));
		} finally {
			await srv.stop();
		}
	});

	it("a plain-text error body behind a wrong Content-Encoding still renders (raw fallback)", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(500, {
				"content-type": "text/plain",
				"content-encoding": "gzip", // server lies
			});
			res.end("backend exploded: disk full");
		});
		try {
			const { sink } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), { sink });
			expect(r.status).toBe(500);
			expect(r.body).toBe("backend exploded: disk full");
		} finally {
			await srv.stop();
		}
	});

	it("the excerpt budget caps DEcompressed output (small wire, large body)", async () => {
		// 2 MB of zeros gzips to a few KB of wire — fits the cap, but the
		// decompressed size must not reach memory unbounded.
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(500, {
				"content-type": "text/plain",
				"content-encoding": "gzip",
			});
			res.end(gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x61)));
		});
		try {
			const { sink } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), { sink });
			expect(r.status).toBe(500);
			expect(r.body.length).toBe(8 * 1024);
			expect(r.body).not.toContain("\uFFFD");
		} finally {
			await srv.stop();
		}
	});

	it("a valid EMPTY gzip error body decodes to an empty excerpt — success is not a fallback signal", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(500, {
				"content-type": "text/plain",
				"content-encoding": "gzip",
			});
			res.end(gzipSync(Buffer.alloc(0)));
		});
		try {
			const { sink } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), { sink });
			expect(r.status).toBe(500);
			expect(r.body).toBe("");
		} finally {
			await srv.stop();
		}
	});

	it("a spontaneous 304 and a terminal 3xx without Location return as non-2xx results — nothing piped", async () => {
		const srv = await startSinkServer((req, res) => {
			if (req.url === "/304") {
				res.writeHead(304);
				res.end();
				return;
			}
			if (req.url === "/no-loc") {
				res.writeHead(302, { "content-type": "text/plain" });
				res.end("lost");
				return;
			}
			res.writeHead(200);
			res.end("x");
		});
		try {
			const { sink, data } = makeMemSink();
			const r304 = await fetchUrl(srv.url("/304"), { sink });
			expect(r304.status).toBe(304);
			const r3xx = await fetchUrl(srv.url("/no-loc"), { sink });
			expect(r3xx.status).toBe(302);
			expect(r3xx.body).toBe("lost");
			expect(data().length).toBe(0); // neither touched the sink
		} finally {
			await srv.stop();
		}
	});
});

describe("abort signal (tool-call cancellation)", () => {
	it("collect mode: aborting mid-request rejects before the timeout and releases the socket", async () => {
		const srv = await startSinkServer(() => {
			// Never respond — without a signal this call would hang out its
			// full 30 s timeout.
		});
		try {
			const ac = new AbortController();
			const pending = fetchUrl(srv.url("/f"), { signal: ac.signal });
			setTimeout(() => ac.abort(), 50);
			const start = Date.now();
			await expect(pending).rejects.toThrow();
			expect(Date.now() - start).toBeLessThan(5_000); // not the timeout
			// undici released the socket — the server saw the connection close.
			await sleep(100);
			expect(srv.socketCloses("/f")).toBe(1);
		} finally {
			await srv.stop();
		}
	});

	it("sink mode: aborting mid-body rejects and releases the socket", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			let i = 0;
			const t = setInterval(() => {
				if (res.destroyed) {
					clearInterval(t);
					return;
				}
				if (i++ > 100) {
					clearInterval(t);
					res.end(Buffer.alloc(100));
					return;
				}
				res.write(Buffer.alloc(100));
			}, 100);
			res.socket?.on("close", () => clearInterval(t));
		});
		try {
			const { sink } = makeMemSink();
			const ac = new AbortController();
			const pending = fetchUrl(srv.url("/f"), { sink, signal: ac.signal });
			setTimeout(() => ac.abort(), 150); // mid-body
			await expect(pending).rejects.toThrow();
			await sleep(100);
			expect(srv.socketCloses("/f")).toBe(1);
		} finally {
			await srv.stop();
		}
	});

	it("an already-aborted signal rejects immediately, no request observed", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end("x");
		});
		try {
			const ac = new AbortController();
			ac.abort();
			const { sink } = makeMemSink();
			await expect(
				fetchUrl(srv.url("/f"), { sink, signal: ac.signal }),
			).rejects.toThrow();
			expect(srv.requestCount("/f")).toBe(0);
		} finally {
			await srv.stop();
		}
	});

	it("a cancel during a 429 backoff sleep is observed at the next attempt (sleep not preempted)", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(429, { "content-type": "text/plain" });
			res.end("slow down");
		});
		try {
			const ac = new AbortController();
			const pending = fetchUrl(srv.url("/f"), { signal: ac.signal });
			// Abort while the 1 s backoff sleep (attempt 0) is running.
			setTimeout(() => ac.abort(), 200);
			const start = Date.now();
			await expect(pending).rejects.toThrow();
			// The backoff sleep ran to completion (~1 s), then the next attempt
			// observed the abort immediately — no full second fetch.
			const elapsed = Date.now() - start;
			// The backoff sleep ran to completion (~1 s) before the next
			// attempt observed the abort.
			expect(elapsed).toBeGreaterThanOrEqual(900);
			// The sharp discriminator is the request count: the abort was
			// observed at the retry attempt (no full second fetch — a regression
			// here would run all 3 attempts to exhaustion instead of rejecting).
			expect(srv.requestCount("/f")).toBe(1);
			// Loose sanity bound only — machine-speed dependent, not load-bearing.
			expect(elapsed).toBeLessThan(10_000);
		} finally {
			await srv.stop();
		}
	});
});

describe("sink mode — terminal mid-body failure", () => {
	it("a mid-body socket reset surfaces with exactly one request observed", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.write(Buffer.alloc(1000));
			// Kill the connection mid-body — the pipe must fail terminally.
			setTimeout(() => res.socket?.destroy(), 50);
		});
		try {
			const { sink } = makeMemSink();
			await expect(
				fetchUrl(srv.url("/f"), { sink, maxRetries: 3 }),
			).rejects.toThrow();
			// The retry loop never re-entered — exactly one request.
			expect(srv.requestCount("/f")).toBe(1);
		} finally {
			await srv.stop();
		}
	});

	it("a sink write error (rejected write) surfaces terminally, exactly one request", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(Buffer.alloc(5000));
		});
		try {
			// A sink whose write callback always errors — the ENOSPC stand-in.
			const boom = new Writable({
				write(_chunk, _enc, cb) {
					cb(new Error("ENOSPC: simulated"));
				},
			});
			await expect(
				fetchUrl(srv.url("/f"), { sink: boom, maxRetries: 3 }),
			).rejects.toThrow(/ENOSPC/);
			expect(srv.requestCount("/f")).toBe(1);
		} finally {
			await srv.stop();
		}
	});
});

// ═══════════════════════════════════════════════════════════════════
// Stop bounds — the executor-supplied effective cap and the verify
// byte-budget. The counting Transform is the sole enforcement point on a
// compressed body; the Content-Length preflight (wire length = decompressed
// size, no Content-Encoding) refuses at header time before any byte flows.
// ═══════════════════════════════════════════════════════════════════

describe("sink mode — stop bounds (cap / budget / preflight)", () => {
	it("the counting Transform enforces a cap stop bound — BodyTooLargeError past the cap", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(Buffer.alloc(50_000, 7));
		});
		try {
			const { sink, data } = makeMemSink();
			await expect(
				fetchUrl(srv.url("/f"), { sink, stop: { bytes: 1000, kind: "cap" } }),
			).rejects.toMatchObject({ name: "BodyTooLargeError" });
			// Some bytes flowed before the stop — but never the whole body.
			expect(data().length).toBeLessThan(50_000);
		} finally {
			await srv.stop();
		}
	});

	it("a budget stop bound stops CLEANLY at the budget — a pass signal, never BodyTooLargeError", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(Buffer.alloc(50_000, 7));
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), {
				sink,
				stop: { bytes: 1000, kind: "budget" },
			});
			expect(r.status).toBe(200);
			expect(r.bytes).toBe(1000);
			expect(data().length).toBe(1000);
		} finally {
			await srv.stop();
		}
	});

	it("the Content-Length preflight refuses at header time (lengthOverCap), exactly one request, nothing written", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.setHeader("content-type", "application/octet-stream");
			res.setHeader("content-length", "50000");
			res.end(Buffer.alloc(50_000, 7));
		});
		try {
			const { sink, data } = makeMemSink();
			await expect(
				fetchUrl(srv.url("/f"), { sink, stop: { bytes: 1000, kind: "cap" } }),
			).rejects.toMatchObject({
				name: "TransportRefusalError",
				code: "lengthOverCap",
			});
			// Non-transient: no retry re-issued.
			expect(srv.requestCount("/f")).toBe(1);
			expect(data().length).toBe(0);
		} finally {
			await srv.stop();
		}
	});

	it("a budget run skips the preflight — a budgeted probe is intentionally partial", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.setHeader("content-type", "application/octet-stream");
			res.setHeader("content-length", "50000");
			res.end(Buffer.alloc(50_000, 7));
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), {
				sink,
				stop: { bytes: 1000, kind: "budget" },
			});
			expect(r.bytes).toBe(1000);
			expect(data().length).toBe(1000);
		} finally {
			await srv.stop();
		}
	});

	it("Content-Encoding: identity keeps the preflight — identity is the no-encoding value, so the wire length is the payload length", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.setHeader("content-type", "application/octet-stream");
			res.setHeader("content-encoding", "identity");
			res.setHeader("content-length", "50000");
			res.end(Buffer.alloc(50_000, 7));
		});
		try {
			const { sink, data } = makeMemSink();
			await expect(
				fetchUrl(srv.url("/f"), { sink, stop: { bytes: 1000, kind: "cap" } }),
			).rejects.toMatchObject({
				name: "TransportRefusalError",
				code: "lengthOverCap",
			});
			expect(srv.requestCount("/f")).toBe(1);
			expect(data().length).toBe(0);
		} finally {
			await srv.stop();
		}
	});

	it("the preflight is skipped when Content-Encoding is present — the counting Transform is the sole enforcement", async () => {
		const payload = Buffer.alloc(10_000, 7);
		const gz = gzipSync(payload);
		const srv = await startSinkServer((_req, res) => {
			res.setHeader("content-type", "application/octet-stream");
			res.setHeader("content-encoding", "gzip");
			res.setHeader("content-length", String(gz.length)); // > cap
			res.end(gz);
		});
		try {
			const { sink, data } = makeMemSink();
			// cap 500: the compressed Content-Length (≈ tens of bytes… here the
			// gz length) exceeds it, but the wire length is not the decompressed
			// size — no preflight; the Transform fires past the DEcompressed cap.
			await expect(
				fetchUrl(srv.url("/f"), { sink, stop: { bytes: 500, kind: "cap" } }),
			).rejects.toMatchObject({ name: "BodyTooLargeError" });
			expect(srv.requestCount("/f")).toBe(1);
			expect(data().length).toBeLessThan(10_000);
		} finally {
			await srv.stop();
		}
	});
});

describe("sink mode — stop-bound boundaries", () => {
	it("a body of EXACTLY cap bytes is legal — the transform matches the preflight's `>` comparison", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(Buffer.alloc(1000, 7));
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), {
				sink,
				stop: { bytes: 1000, kind: "cap" },
			});
			expect(r.bytes).toBe(1000);
			expect(data().length).toBe(1000);
		} finally {
			await srv.stop();
		}
	});

	it("a body smaller than the budget reports its real count, not the budget", async () => {
		const srv = await startSinkServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(Buffer.alloc(400, 7));
		});
		try {
			const { sink, data } = makeMemSink();
			const r = await fetchUrl(srv.url("/f"), {
				sink,
				stop: { bytes: 1000, kind: "budget" },
			});
			expect(r.bytes).toBe(400);
			expect(data().length).toBe(400);
		} finally {
			await srv.stop();
		}
	});
});
