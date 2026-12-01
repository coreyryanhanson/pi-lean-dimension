/**
 * HTTP transport layer — undici Agent with caching and retry.
 *
 * Provides `fetchUrl()` with:
 *  - ETag-based conditional requests (304 → cached body)
 *  - Grant-based caching: a response is stored only when the server granted
 *    freshness — a time grant (`Cache-Control: max-age`) or a validator grant
 *    (an ETag → revalidate-only; the body is stored and every repeat is a
 *    conditional GET, usually answered by a 304 with no body). No TTL is
 *    ever fabricated for header-less responses.
 *  - Retry-on-429 with exponential backoff + `Retry-After` support
 *  - Configurable timeout
 *  - Automatic charset decoding from Content-Type
 *  - Sink mode (`FetchOptions.sink`): stream the body to a caller-supplied
 *    Writable — manual redirect loop with hop-drain, cache arms skipped,
 *    abort timer scoped to time-to-headers
 *
 * Caching is per-URL, module-level (in-memory map). The cache is
 * transparent to callers; each URL is cached independently.
 *
 * Deliberately ignored cache directives (recorded so they aren't
 * re-investigated):
 *  - `Vary` — known limitation: the cache keys on URL + Accept + charset
 *    only; pre-existing, not widened into a fix here.
 *  - `s-maxage` — correctly ignored (private cache, RFC 7234 §1.3).
 *  - `must-revalidate` / `stale-while-revalidate` / `stale-if-error` —
 *    trivially satisfied: nothing is ever served stale.
 *  - `Age` / `Date` skew — a granted entry is served for its full `max-age`
 *    from store time even if `Age` says it arrived stale; pre-existing,
 *    unchanged in severity.
 *  - `Expires` — parsing deliberately not implemented (HTTP/1.0 legacy);
 *    under grant-based caching an Expires-only server is either
 *    revalidate-only (ETag present) or refetched every time (none).
 */

import { readFileSync } from "node:fs";
import { setTimeout as setTimeoutP } from "node:timers/promises";
import { request, Agent, interceptors, type Dispatcher } from "undici";
import {
	createGunzip,
	createInflate,
	createInflateRaw,
	gunzipSync,
	inflateRawSync,
	inflateSync,
} from "node:zlib";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ssrfGuard } from "./ssrf-guard.js";

// User-Agent version tracks the package version (no release-script edit needed).
// Falls back to "unknown" if package.json is unreadable — never fail transport init.
let HOST_UA_VERSION = "unknown";
try {
	HOST_UA_VERSION = (
		JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
		) as { version: string }
	).version;
} catch {
	// keep fallback
}

// ponytail: module-level composed agents; closed only on process exit.
// Add a close() in session_shutdown if leak-detection ever flags it.

/** One-shot flag so a 1-char path secret warns once, not per redacted URL. */
let warnedOneCharPathSecret = false;

/** Auto-follows up to 5 redirects. Used when redirect targets are trusted
 *  (agent-supplied URLs — the agent has bash, so guarding them is theater). */
const redirectAgent = new Agent().compose(
	interceptors.redirect({ maxRedirections: 5 }),
);

/** No auto-redirect. Used with `guardRedirects` so each redirect target is
 *  SSRF-checked before it is followed. See fetchUrl for the manual loop. */
const noRedirectAgent = new Agent();

const MAX_REDIRECTS = 5;

// ═══════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════

/** The single stop bound for a sink-mode transfer (see FetchOptions.stop). */
export interface StopBound {
	bytes: number;
	kind: "cap" | "budget";
}

export interface FetchOptions {
	/** Request timeout in ms (default: 30_000). */
	timeout?: number;
	/** Additional request headers. */
	headers?: Record<string, string>;
	/** Max retries on 429 (default: 2). */
	maxRetries?: number;
	/** Skip cache (force fresh fetch). */
	fresh?: boolean;
	/**
	 * Sink-mode signal: a caller-supplied writable the response body is piped
	 * into (download transfers — the executor layer opens the file and supplies
	 * the writable; the transport never sees a path or owns a file). Absent
	 * (collect mode, the default) = today's buffered behavior, byte for byte.
	 * In sink mode: the request rides the manual redirect loop (intermediate
	 * hop bodies are drained), the cache arms are all skipped, the abort timer
	 * covers time-to-headers only, and `body` is "" — nothing stream-like
	 * crosses this public boundary; every abandoned body is destroy()ed by
	 * the transport, the stream's sole owner.
	 */
	sink?: Writable;
	/** SSRF-check each redirect target before following it. Use it for
	 *  server-supplied URLs (paginate nextLink) — a malicious API can 302
	 *  to an internal host, and when auth headers ship the Authorization
	 *  header would attach to the redirect. Agent-supplied URLs don't need
	 *  this (the agent already has bash). Forced on automatically for any
	 *  auth-bearing request (hasAuth), so a keyed call is always guarded. */
	guardRedirects?: boolean;
	/**
	 * Lowercased header names whose values are secrets injected from the
	 * secrets store (kind: static-key). Stripped — along with `authorization`
	 * — on cross-domain redirect hops so a secret can't leak to another host.
	 * Only honored while the guarded-redirect path is active (forced for any
	 * auth-bearing request, so this always applies to keyed calls).
	 */
	secretHeaderNames?: Set<string>;
	/**
	 * Query-param names whose values are secrets injected from the secrets
	 * store (static-key `secretQueryRefs` or oauth2 `paramStyle: query`).
	 * Stripped from the URL on cross-domain redirect hops — a relative
	 * redirect preserves the original query, so a secret param would
	 * otherwise ride the hop to another host. Only honored while the
	 * guarded-redirect path is active (same condition as secretHeaderNames).
	 */
	secretQueryParamNames?: Set<string>;
	/**
	 * True when this request carries a store-injected query-param secret
	 * (kind: static-key). Broadens `hasAuth` to cover query-secret-only
	 * guides (header-secret callers never set this): the response becomes
	 * private (never cached / served from cache) and redirects are guarded.
	 */
	hasQuerySecret?: boolean;
	/**
	 * True when this request carries store-injected path-token secrets
	 * (kind: static-key `secretPathRefs`). Broadens `hasAuth` exactly like
	 * `hasQuerySecret` — a path-secret-only guide (Telegram-class: no secret
	 * header, no secret query param) must skip the cache and get guarded
	 * redirects.
	 */
	hasPathSecret?: boolean;
	/**
	 * Redaction closure applied to every cross-domain redirect hop URL before
	 * the next fetch: replaces store-injected path-token values (raw + both
	 * hex-encoded forms) with `***`. A path token rides mid-segment
	 * (`/bot<token>/getUpdates`), so a relative redirect would carry it to the
	 * other host — this is a value replacement, not a segment deletion (that
	 * would change the route). Built by the caller where the values are in
	 * scope; the transport stays value-agnostic (no raw secrets in its
	 * signature vocabulary). Only consulted on cross-domain hops — same-host
	 * Location echoes keep the token (resolve-against-hopUrl semantics).
	 */
	redactPathSecret?: (url: string) => string;
	/** Charset to decode the body with when the response's Content-Type
	 *  header omits one. Honors a guide's `responseShape.charset` for APIs
	 *  that serve e.g. ISO-8859-1 bytes without a charset parameter. An
	 *  explicit header charset always takes precedence. */
	fallbackCharset?: string;
	/** Caller's abort signal (tool-call cancellation). Composed with the
	 *  per-request timeout controller, so cancellation aborts connect,
	 *  redirect hops, the mid-body stream, and retry backoff alike —
	 *  undici releases the socket. Accepted in both modes. */
	signal?: AbortSignal;
	/** The run's single stop bound (sink mode; resolved by the executor).
	 *  A `cap` — the free-disk-derived download ceiling — destroys the pipe
	 *  with BodyTooLargeError past it, and a Content-Length preflight
	 *  refuses at header time (TransportRefusalError, code "lengthOverCap")
	 *  when the declared wire length already exceeds it — before any byte
	 *  is written; the preflight is skipped when Content-Encoding is
	 *  present (the wire length is then not the decompressed size — the
	 *  counting Transform remains the sole enforcement point). A `budget`
	 *  (the /api verify download probe) stops CLEANLY at `bytes` — a pass
	 *  signal, never BodyTooLargeError — and no preflight runs (a budgeted
	 *  probe is intentionally partial). Absent = no stop bound (collect
	 *  mode never consults one). */
	stop?: StopBound;
}

export interface FetchResult {
	status: number;
	headers: Record<string, string>;
	body: string;
	/** True when the result came from cache (no network request). */
	cached: boolean;
	/** Final URL after redirects — present only when at least one hop occurred. */
	finalUrl?: string;
}

// ═══════════════════════════════════════════════════════════════════
// Cache
// ═══════════════════════════════════════════════════════════════════

interface CacheEntry {
	body: string;
	/** ETag for conditional requests; absent when the upstream didn't send one. */
	etag?: string;
	expiresAt: number;
	/** The freshness grant (ms) currently in effect — stamped at store time
	 *  and re-stamped on every 304 refresh. A bare 304 (no grant of its own)
	 *  falls back to this value so a granted entry doesn't degrade to
	 *  revalidate-only when the 304 carries no max-age; because it is
	 *  re-stamped, a `no-cache` 304's 0 grant survives later bare 304s. */
	grantMs: number;
	/** Final URL of the request that populated the entry — preserved so a
	 *  cache-served response surfaces the same redirect the live fetch did. */
	finalUrl?: string;
}

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_CACHE_ENTRIES = 100; // ponytail: hard cap; evict soonest-expiring when exceeded
const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MB ceiling on a single response body

/** Module-level cache: cache-key → CacheEntry. */
const cache = new Map<string, CacheEntry>();

/** Module clock — overridden by tests for sleep-free TTL-expiry scenarios.
 *  Only the four cache-path call sites consult this (hit branch,
 *  evictCacheIfNeeded, 2xx store, 304 refresh); retry/backoff/timeout paths
 *  keep bare Date.now(). */
let _now: () => number = Date.now;

/** Test seam — swap the module clock used by the cache paths.
 *  Same `_…ForTest` convention as guide-store.ts's `_resetLoadWarningsForTest`. */
export function _setClockForTest(fn: () => number): void {
	_now = fn;
}

/**
 * Drop expired entries, then — if still over the cap — evict the
 * soonest-expiring entries. Called before every `cache.set`.
 */
function evictCacheIfNeeded(): void {
	if (cache.size < MAX_CACHE_ENTRIES) return;
	const now = _now();
	for (const [k, e] of cache) {
		if (e.expiresAt <= now) cache.delete(k);
	}
	if (cache.size >= MAX_CACHE_ENTRIES) {
		const sorted = [...cache.entries()].sort(
			(a, b) => a[1].expiresAt - b[1].expiresAt,
		);
		while (cache.size >= MAX_CACHE_ENTRIES && sorted.length > 0) {
			const next = sorted.shift();
			if (next) cache.delete(next[0]);
		}
	}
}

// ═══════════════════════════════════════════════════════════════════
// Internal helpers
// ═══════════════════════════════════════════════════════════════════

/**
 * Produce a cache key from URL and optional Accept header.
 *
 * Two requests for the same URL with different Accept values are cached
 * separately so that content-negotiated responses don't collide.
 * When no Accept header is present the plain URL is used as the key.
 */
function cacheKey(url: string, opts?: FetchOptions): string {
	const accept = opts?.headers?.accept;
	const cs = opts?.fallbackCharset ?? "";
	const suffix =
		(accept ? `\x00accept=${accept}` : "") + (cs ? `\x00cs=${cs}` : "");
	return suffix ? `${url}${suffix}` : url;
}

/**
 * Output-channel audit — URL channel: redact every secret query param's
 * value to `***` in a URL for surfacing. Returns the URL unchanged when no
 * secret param names are in play (so non-secret guides never get URL-
 * normalized by this). Defined here so the transport layer — the one place
 * that holds a raw request URL and may embed it in an error message — can
 * self-redact instead of relying on callers to remember. `helpers.ts`
 * uses it for the capture points it owns (result.url, urls[],
 * HelperError.url).
 */
export function redactSecretParams(
	url: string,
	secretParamNames?: Set<string>,
): string {
	if (!secretParamNames || secretParamNames.size === 0) return url;
	try {
		const u = new URL(url);
		for (const name of secretParamNames) {
			if (u.searchParams.has(name)) u.searchParams.set(name, "***");
		}
		return u.toString();
	} catch {
		return url;
	}
}

/**
 * Output-channel audit — path-token channel: redact store-injected path
 * token values from a URL for surfacing. Unlike `redactSecretParams` (query
 * params, name-keyed), a path token is embedded mid-segment
 * (`/bot<token>/getUpdates`), so this is a string replace of each resolved
 * value with `***` — raw, plus its `encodeURIComponent` form in BOTH hex
 * cases (uppercase `%3A` from `fillPathTemplate` and lowercase `%3a` echoes
 * from server-normalized URLs / error bodies). Deliberate asymmetry with
 * `scrubSecretValues` (do not unify): the URL channel skips 1-char values
 * because surfaced URLs are functional — a 1-char replace corrupts unrelated
 * path text (`/things/1234/x` → `/things/***234/x`) with negligible security
 * gain — while the body scrub takes any non-empty value (bodies are
 * informational and tolerate collateral corruption). String needles only,
 * never regex — same `$`-pattern pitfall `scrubSecretValues` avoids.
 */
export function redactSecretPathValues(
	url: string,
	secretPathValues?: string[],
): string {
	if (!secretPathValues || secretPathValues.length === 0) return url;
	let out = url;
	for (const v of secretPathValues) {
		if (v.length === 0) continue;
		if (v.length === 1) {
			// ponytail: once-per-session flag — a long /api verify run would
			// otherwise spam one warn per redacted URL; promote to a per-guide
			// (or surfaced-details) channel if the once-per-session miss matters.
			if (!warnedOneCharPathSecret) {
				warnedOneCharPathSecret = true;
				console.warn(
					"⚠ path secret is 1 character — redact-unfriendly for URL surfaces; skipping URL redaction (the body scrub still applies)",
				);
			}
			continue;
		}
		const enc = encodeURIComponent(v);
		const encLower = enc.replace(/%../g, (s) => s.toLowerCase());
		for (const needle of new Set([v, enc, encLower])) {
			out = out.split(needle).join("***");
		}
	}
	return out;
}

function parseHeaders(
	hdrs: Dispatcher.ResponseData["headers"],
): Record<string, string> {
	const out: Record<string, string> = {};
	if (hdrs && typeof hdrs === "object") {
		// undici returns headers as an object with lowercased keys.
		for (const [key, val] of Object.entries(hdrs)) {
			if (typeof val === "string") {
				out[key.toLowerCase()] = val;
			} else if (Array.isArray(val)) {
				// Repeated headers arrive as string[] — join like raw form.
				out[key.toLowerCase()] = val.join(", ");
			}
		}
	}
	return out;
}

async function collectBody(
	body: Dispatcher.ResponseData["body"],
): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of body) {
		total += chunk.length;
		if (total > MAX_BODY_BYTES) {
			const err = new Error(`Response body exceeded ${MAX_BODY_BYTES} bytes`);
			err.name = "BodyTooLargeError"; // non-transient in the fetch retry catch
			throw err;
		}
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

/**
 * Content-Encoding decompression — some servers (Open Food Facts' mod_deflate,
 * various OData stacks) gzip JSON responses even when the client does not
 * advertise `Accept-Encoding: gzip`. undici's raw `request()` does NOT
 * auto-decompress (unlike fetch()), so without this the raw gzip bytes reach
 * JSON.parse and the op fails with a confusing "Invalid JSON response".
 * Handled here — the single choke point every fetch (restGet, paginate,
 * nextLink hops, /api verify) flows through — not per call site.
 * ponytail: gzip + deflate only; br and multi-layer encodings pass through
 * untouched — add when a real guide needs them.
 */
function decompressBody(buf: Buffer, encoding: string | undefined): Buffer {
	const enc = encoding?.toLowerCase().trim();
	if (!enc) return buf;
	try {
		if (enc === "gzip" || enc === "x-gzip") return gunzipSync(buf);
		// "deflate" is ambiguous on the wire (zlib-wrapped vs raw) — try both.
		if (enc === "deflate") {
			try {
				return inflateSync(buf);
			} catch {
				return inflateRawSync(buf);
			}
		}
	} catch {
		// Un-decodable body (e.g. server lied about the encoding) — return the
		// raw bytes so the caller surfaces the parse error it would have anyway.
	}
	return buf;
}

/**
 * Header-time refusal in sink mode: a response the pipe must not start on
 * (unsupported Content-Encoding, or an over-cap Content-Length). Thrown
 * before any byte reaches the sink, past the retry catch — never retried
 * (a refusal re-evaluated from headers alone can never succeed). The
 * download executor catches it and maps it to a structured HelperError;
 * the transport itself never throws executor vocabulary.
 */
export class TransportRefusalError extends Error {
	code: "contentEncoding" | "lengthOverCap";
	constructor(
		code: "contentEncoding" | "lengthOverCap",
		message: string,
	) {
		super(message);
		this.name = "TransportRefusalError";
		this.code = code;
	}
}

/**
 * Pass-through byte counter for the decompress chain — `bytes` is the
 * DECOMPRESSED size (legitimately different from the wire's Content-Length
 * on a compressed transfer); the stop bound compares against it. The
 * download executor sizes the finished file with statSync instead.
 *
 * The `stop` bound's cap-vs-budget semantics are defined on FetchOptions.stop.
 */
class BudgetReachedError extends Error {
	constructor(public readonly bytes: number) {
		super(`byte budget reached (${bytes} bytes)`);
		this.name = "BudgetReachedError";
	}
}

class ByteCountingTransform extends Transform {
	bytes = 0;
	constructor(
		private readonly stop?: StopBound,
	) {
		super();
	}
	_transform(
		chunk: Buffer,
		_enc: BufferEncoding,
		cb: (err?: Error | null, data?: Buffer) => void,
	): void {
		const stop = this.stop;
		const total = this.bytes + chunk.length;
		if (stop !== undefined) {
			// Cap: a body of EXACTLY cap bytes is legal (the Content-Length
			// preflight uses the same `>` comparison) — only going past throws.
			if (stop.kind === "cap" && total > stop.bytes) {
				this.bytes = total;
				const err = new Error(
					`Download exceeded the effective cap of ${stop.bytes} bytes`,
				);
				err.name = "BodyTooLargeError";
				cb(err);
				return;
			}
			// Budget: forward only the slice that reaches the budget, then stop
			// cleanly — the count lands at exactly the budget whether the stream
			// ends naturally there (pipeline completes) or a further chunk
			// throws BudgetReachedError (resolved as a pass in pipeBodyToSink).
			if (stop.kind === "budget" && total >= stop.bytes) {
				const take = stop.bytes - this.bytes;
				this.bytes = stop.bytes;
				if (take > 0) {
					cb(null, chunk.subarray(0, take));
				} else {
					cb(new BudgetReachedError(stop.bytes));
				}
				return;
			}
		}
		this.bytes = total;
		cb(null, chunk);
	}
}

/** Capped prefix collected from an abandoned non-2xx body — the
 *  error-rendering excerpt (~8 KB, the error-body convention). */
const EXCERPT_BYTES = 8 * 1024;

/**
 * Destroy an abandoned response body. Undici's body emits UND_ERR_ABORTED
 * on the stream's error event when destroyed unconsumed — the destroy is
 * deliberate (the transport is the stream's sole owner), so the error
 * event is swallowed; an unhandled 'error' would crash the process.
 */
function destroyQuietly(
	stream: Dispatcher.ResponseData["body"] | undefined | null,
): void {
	if (!stream) return;
	stream.once("error", () => {});
	stream.destroy();
}

/**
 * Collect a bounded prefix of a response body, then destroy the stream —
 * the transport is the body's sole owner and never leaves it abandoned.
 * Used in sink mode for non-2xx responses: no pipe happens there, but the
 * checkResponseStatus excerpt must still work, so the prefix is decoded
 * by the caller with the negotiated charset.
 */
async function collectExcerpt(
	body: Dispatcher.ResponseData["body"],
	maxBytes: number = EXCERPT_BYTES,
): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for await (const chunk of body) {
			const buf = Buffer.from(chunk);
			chunks.push(buf);
			total += buf.length;
			if (total >= maxBytes) break;
		}
	} finally {
		destroyQuietly(body);
	}
	return Buffer.concat(chunks);
}

/**
 * Streaming decode of the truncated error excerpt. The excerpt is a WIRE
 * prefix (collectExcerpt), so a compressed body is an incomplete stream:
 * sync inflate throws on it and the raw bytes would render as mojibake —
 * exactly when the error body is too large to fit the cap, the server's
 * reason is lost. Streaming inflate recovers whatever the truncated input
 * yields up to the last complete deflate block; the budget counter bounds
 * the decompressed output (also capping a small-wire/large-body gzip
 * bomb). An error after partial output is a pass — the excerpt is what
 * reached the memory sink; zero output rethrows so the caller falls back
 * to the raw prefix (a plain-text body behind a wrong Content-Encoding
 * still renders its reason).
 */
async function inflateExcerpt(
	prefix: Buffer,
	make: () => Transform,
): Promise<Buffer> {
	const chunks: Buffer[] = [];
	const counter = new ByteCountingTransform({
		kind: "budget",
		bytes: EXCERPT_BYTES,
	});
	const sink = new Writable({
		write(chunk, _enc, cb) {
			chunks.push(chunk);
			cb();
		},
	});
	try {
		await pipeline(Readable.from([prefix]), make(), counter, sink);
	} catch (err) {
		if (chunks.length === 0) throw err;
	}
	return Buffer.concat(chunks);
}

/**
 * Decode the sink-mode error excerpt like decompressBody would a complete
 * body, tolerant of the truncation the excerpt cap introduces.
 */
async function decompressExcerpt(
	prefix: Buffer,
	encoding: string | undefined,
): Promise<Buffer> {
	const enc = encoding?.toLowerCase().trim();
	if (!enc || enc === "identity") return prefix;
	// Candidate decoders in decompressBody's sync order — deflate is
	// ambiguous on the wire (zlib-wrapped vs raw), so try both.
	let candidates: Array<() => Transform> = [];
	if (enc === "gzip" || enc === "x-gzip") {
		candidates = [createGunzip];
	} else if (enc === "deflate") {
		candidates = [createInflate, createInflateRaw];
	}
	for (const make of candidates) {
		try {
			// Success returns even when empty — a valid empty body is not a
			// fallback signal. Only a decoder that threw with zero output
			// falls through to the next candidate, then the raw prefix.
			return await inflateExcerpt(prefix, make);
		} catch {
			// next candidate, then the raw fallback
		}
	}
	return prefix;
}

/**
 * Sink-mode pipe: run the response body through the shared
 * decompress/count chain into the caller's writable. Decode policy
 * (fail-closed, sink-specific):
 * gzip/x-gzip via createGunzip, identity/absent as the no-ops they are —
 * any other Content-Encoding was already refused at header time by the
 * caller (the pipe has no parse step to fail loudly, so pass-through of
 * an undecodable body would be silent corruption).
 *
 * Called by fetchToSink outside its request try: a mid-body error (socket
 * reset, sink ENOSPC) surfaces past the retry catch and is terminal — the
 * stream is never re-issued into a partially written sink. pipeline()
 * destroys every stream in the chain on error, including the sink.
 */
async function pipeBodyToSink(
	bodyStream: Dispatcher.ResponseData["body"],
	headers: Record<string, string>,
	sink: Writable,
	stop?: StopBound,
): Promise<void> {
	const counter = new ByteCountingTransform(stop);
	try {
		const enc = headers["content-encoding"]?.toLowerCase().trim();
		const gunzip = enc === "gzip" || enc === "x-gzip" ? createGunzip() : null;
		if (gunzip) {
			await pipeline(bodyStream, gunzip, counter, sink);
		} else {
			await pipeline(bodyStream, counter, sink);
		}
	} catch (err) {
		// A budget stop is a pass, not a failure — the verify probe's evidence.
		if (err instanceof BudgetReachedError) return;
		throw err;
	}
}

/**
 * Charset for body decoding — the Content-Type parameter, else the
 * caller's fallback, else utf-8. Shared by the collect decode and the
 * sink-mode error-excerpt decode.
 */
function resolveCharset(
	headers: Record<string, string>,
	fallback?: string,
): string {
	const match = (headers["content-type"] ?? "").match(
		/charset\s*=\s*([^\s;]+)/i,
	);
	return match?.[1] ?? fallback ?? "utf-8";
}

function decodeBuffer(buf: Buffer, charset: string): string {
	const cs = charset.toLowerCase().replace(/[^a-z0-9_-]/g, "");
	if (cs === "utf-8" || cs === "utf8" || cs === "") {
		return buf.toString("utf-8");
	}
	try {
		const decoder = new TextDecoder(cs);
		return decoder.decode(buf);
	} catch {
		// Fallback to utf-8 if TextDecoder doesn't recognise the charset.
		return buf.toString("utf-8");
	}
}

function parseMaxAge(headers: Record<string, string>): number | null {
	const cc = headers["cache-control"];
	if (!cc) return null;
	const m = cc.match(/max-age=(\d+)/i);
	return m ? parseInt(m[1]!, 10) * 1000 : null;
}

/**
 * Effective freshness grant for a response, in ms — computed ONCE per
 * response; every cache consumer (store condition, entry expiry, 304
 * refresh) reads this single derivation, nothing re-derives from raw
 * headers.
 *
 *   no-cache  → 0  (revalidation required before reuse regardless of
 *                  freshness, RFC 7234 §5.2.2.4 — even with max-age > 0)
 *   otherwise → parseMaxAge(headers) ?? 0  (0 = no time grant; a
 *                  revalidate-only entry is born expired)
 *
 * `no-store` is NOT detected here — the store/refresh sites check it
 * explicitly, because a `no-store` response carrying an ETag (or max-age)
 * would otherwise satisfy the grant formula and get stored.
 */
function effectiveGrant(headers: Record<string, string>): number | null {
	const cc = headers["cache-control"];
	if (cc && /no-cache/i.test(cc)) return 0;
	return parseMaxAge(headers);
}

/**
 * Cache-store condition for a 2xx response: cache the entry only when the
 * response is not `no-store` AND (the effective grant is > 0 or an ETag
 * exists). Pass the grant already derived by the caller — the same
 * "compute once" rule the store/expiry/304 consumers follow.
 * `grantMs > 0` — not raw `parseMaxAge` — excludes dead entries
 * (`max-age=0` or `no-cache, max-age>0` with no ETag would be stored,
 * never served, never 304-refreshable); `no-cache` is not excluded from
 * storage outright because with an ETag it revalidates every use (RFC
 * 7234), consistent with the `no-cache, max-age=0` + ETag pair
 * (`parseMaxAge` returns 0, not null, for that pair).
 */
function shouldStore(
	headers: Record<string, string>,
	grantMs: number,
): boolean {
	if (/no-store/i.test(headers["cache-control"] ?? "")) return false;
	return grantMs > 0 || !!headers["etag"];
}

// A server-supplied Retry-After is honored up to this ceiling — waiting out
// a large ask (hours on a broken or hostile server) would blow the call's
// own timeout contract, since the timeout check runs only after the sleep.
const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Compute the delay before a retry. Prefers Retry-After: delay-seconds;
 * falls back to parsing an HTTP-date form. If the date is in the past
 * (clock skew / already-expired) or absent, uses exponential backoff —
 * never a negative or zero delay.
 */
export function waitForRetry(
	headers: Record<string, string>,
	attempt: number,
): number {
	const raw = headers["retry-after"];
	if (raw) {
		const secs = parseInt(raw, 10);
		if (!Number.isNaN(secs) && secs > 0) {
			return Math.min(secs * 1000, MAX_RETRY_AFTER_MS);
		}
		const dateMs = Date.parse(raw);
		if (!Number.isNaN(dateMs)) {
			const delta = dateMs - Date.now();
			if (delta > 0) return Math.min(delta, MAX_RETRY_AFTER_MS);
		}
	}
	// Exponential backoff: 1s, 2s, 4s, …
	return Math.min(1000 * 2 ** attempt, 30_000);
}

// Abortable: a cancelled call preempts its own backoff instead of waiting
// it out (timers/promises rejects with AbortError and clears the timer).
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
	setTimeoutP(ms, undefined, { signal });

/**
 * Shared retry-or-throw for both fetch modes' request-phase catch: sleeps
 * the exponential backoff and returns when the error is transient and
 * retries remain; rethrows otherwise. Timeouts/aborts, oversized bodies,
 * SSRF blocks, and header-time refusals are never transient — a re-issued
 * request cannot succeed.
 */
async function retryOrThrow(
	err: unknown,
	attempt: number,
	maxRetries: number,
	signal?: AbortSignal,
): Promise<void> {
	const e = err instanceof Error ? err : new Error(String(err));
	const transient =
		e.name !== "AbortError" &&
		e.name !== "BodyTooLargeError" &&
		e.name !== "SsrfBlockedError" &&
		e.name !== "TransportRefusalError" &&
		(e as NodeJS.ErrnoException).code !== "UND_ERR_ABORTED";
	if (attempt < maxRetries && transient) {
		await sleep(Math.min(1000 * 2 ** attempt, 30_000), signal);
		return;
	}
	throw e;
}

/**
 * One attempt's outcome for the shared retry driver: ask for another
 * attempt after `delayMs`, or hand back the final per-attempt result.
 */
type AttemptOutcome<T> =
	| { kind: "retry"; delayMs: number }
	| { kind: "done"; value: T };

/**
 * Shared retry driver for both fetch modes. Owns the attempt loop: the
 * total-timeout deadline check, the request-phase catch (`retryOrThrow`),
 * and the retry sleep (abortable — a cancelled call preempts its own
 * backoff). The callback performs one attempt's request phase and either
 * asks for a retry (mode-specific teardown happens there — sink destroys
 * its live stream before asking) or hands back the final outcome.
 * Everything a mode does after the request phase (decode, cache, pipe)
 * runs on the returned outcome, outside the driver's catch: those
 * failures are terminal — never re-issued (a mid-body write must not
 * resume into a partially written sink; a decode failure cannot be
 * fixed by fetching the same bytes again).
 */
async function runAttempts<T>(
	args: {
		startTime: number;
		timeout: number;
		maxRetries: number;
		signal?: AbortSignal | undefined;
	},
	attemptFn: (
		attempt: number,
		remainingMs: number,
	) => Promise<AttemptOutcome<T>>,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		const remaining = args.timeout - (Date.now() - args.startTime);
		if (remaining <= 0) throw new Error("Request timeout");
		let outcome: AttemptOutcome<T>;
		try {
			outcome = await attemptFn(attempt, remaining);
		} catch (err) {
			await retryOrThrow(err, attempt, args.maxRetries, args.signal);
			continue;
		}
		if (outcome.kind === "retry") {
			await sleep(outcome.delayMs, args.signal);
			continue;
		}
		return outcome.value;
	}
}

/**
 * One request outcome — a discriminated union. Collect mode carries the
 * buffered, still-compressed body; sink mode carries the undici body
 * stream, returned after headers (the caller pipes it into the sink or
 * destroys it; it is never left abandoned). Exactly one variant is ever
 * produced per request; the `kind` tag lets the compiler enforce which
 * fields exist in which mode.
 */
interface CollectOutcome {
	kind: "collect";
	status: number;
	headers: Record<string, string>;
	rawBody: Buffer;
	finalUrl: string;
}

interface SinkOutcome {
	kind: "sink";
	status: number;
	headers: Record<string, string>;
	bodyStream: Dispatcher.ResponseData["body"];
	finalUrl: string;
}

type RequestOutcome = CollectOutcome | SinkOutcome;

interface SingleGetArgs {
	url: string;
	headers: Record<string, string>;
	/** Milliseconds for this request's abort timer (time-to-headers scope). */
	timeoutMs: number;
	dispatcher: Dispatcher;
	/** Sink mode: return the live body stream un-collected, headers-only. */
	sinkMode?: boolean | undefined;
	signal?: AbortSignal | undefined;
}

/**
 * One GET request with its own abort timer. Returns status, parsed headers,
 * and — collect mode — the raw collected body, or — sink mode — the body
 * stream itself, returned immediately after headers (the abort timer is
 * cleared on return, so it covers time-to-headers only; a multi-minute
 * body transfer must not die at the total timeout — mid-body stalls are
 * undici's bodyTimeout, not this timer). Redirects are NOT followed here —
 * the caller decides whether to follow and guard them.
 */
async function requestOnce(args: SingleGetArgs): Promise<RequestOutcome> {
	if (args.timeoutMs <= 0) throw new Error("Request timeout");
	const ac = new AbortController();
	const timer = setTimeout(
		() => ac.abort(new Error("Request timeout")),
		args.timeoutMs,
	);
	// Compose the caller's cancellation signal with the timeout controller:
	// either aborting kills the request (connect, redirect hops, and the
	// mid-body stream alike — undici releases the socket).
	const abortSignal = args.signal
		? AbortSignal.any([ac.signal, args.signal])
		: ac.signal;
	try {
		const resp = await request(args.url, {
			method: "GET",
			headers: args.headers,
			signal: abortSignal,
			dispatcher: args.dispatcher,
		});
		// The redirect interceptor records the hop chain in context.history;
		// its last entry is where the response actually came from. No history
		// (no interceptor / no redirect) means the URL is unchanged.
		const history = (resp.context as { history?: URL[] } | null)?.history;
		const finalUrl = history?.at(-1) ? String(history.at(-1)) : args.url;
		if (args.sinkMode) {
			// Headers-only: hand the body stream back un-collected. The timer's
			// finally below runs on return — before the caller pipes — so the
			// total timeout never governs the body transfer.
			return {
				kind: "sink",
				status: resp.statusCode,
				headers: parseHeaders(resp.headers),
				bodyStream: resp.body,
				finalUrl,
			};
		}
		return {
			kind: "collect",
			status: resp.statusCode,
			headers: parseHeaders(resp.headers),
			rawBody: await collectBody(resp.body),
			finalUrl,
		};
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Mode-static wrappers over requestOnce: a call site's sinkMode decides the
 * outcome type, so callers never narrow the union at runtime (mirrors the
 * redirect loop's overloads).
 */
function singleGet(
	args: SingleGetArgs & { sinkMode: true },
): Promise<SinkOutcome>;
function singleGet(
	args: SingleGetArgs & { sinkMode?: false | undefined },
): Promise<CollectOutcome>;
async function singleGet(args: SingleGetArgs): Promise<RequestOutcome> {
	return requestOnce(args);
}

/** Host of a URL, or null when unparseable — treated as cross-domain (strip). */
function hostOf(url: string): string | null {
	try {
		return new URL(url).host;
	} catch {
		return null;
	}
}

/**
 * Drop store-injected secret headers (plus `authorization`) from a request
 * before it leaves the request's original host. Literal auth.headers (not in
 * secretHeaderNames) survive. Used on cross-domain redirect hops only.
 * Exported for the output-channel/SSRF structural tests (case c: cross-domain).
 */
export function stripSecretHeaders(
	headers: Record<string, string>,
	secretHeaderNames?: Set<string>,
): Record<string, string> {
	const drop = new Set<string>(["authorization"]);
	if (secretHeaderNames)
		for (const h of secretHeaderNames) drop.add(h.toLowerCase());
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) {
		if (drop.has(k.toLowerCase())) continue;
		out[k] = v;
	}
	return out;
}

/**
 * Remove secret query params from a URL (cross-domain redirect hops only).
 * A relative redirect (new URL("?x", current)) preserves the original query
 * string, so injected secrets would survive onto the next host.
 */
export function stripSecretQueryParams(
	url: string,
	secretQueryParamNames?: Set<string>,
): string {
	if (!secretQueryParamNames || secretQueryParamNames.size === 0) return url;
	// ponytail: URL() throws on malformed input; pass through unmodified —
	// requestOnce will surface the real fetch error anyway.
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return url;
	}
	let changed = false;
	for (const name of secretQueryParamNames) {
		if (u.searchParams.has(name)) {
			u.searchParams.delete(name);
			changed = true;
		}
	}
	return changed ? u.toString() : url;
}

interface RedirectLoopArgs {
	url: string;
	headers: Record<string, string>;
	/** Run start (epoch ms from Date.now()) — each hop's remaining timeout. */
	startTime: number;
	timeoutMs: number;
	guardHops: boolean;
	/** Sink mode: return the final hop's live body stream un-collected. */
	sinkMode?: boolean | undefined;
	signal?: AbortSignal | undefined;
	secretHeaderNames?: Set<string> | undefined;
	secretQueryParamNames?: Set<string> | undefined;
	redactPathSecret?: ((url: string) => string) | undefined;
}

/**
 * Follow redirects manually. GET-only, so method is preserved across
 * 301/302/303/307/308 trivially. Returns the final response; a redirect to
 * a blocked host throws before it is fetched — but only when `guardHops`
 * is set: the guard's contract scopes it to server-supplied URLs and
 * auth-bearing requests (`guardRedirects || hasAuth`). Sink mode forces
 * this loop for hop-drain discipline WITHOUT extending the guard — a
 * credential-free download may follow a redirect to a private host exactly
 * as undici's auto-redirect would have. Store-injected secrets are
 * stripped on cross-domain hops unconditionally (a no-op on the empty
 * secret sets a no-auth call carries) so a key can't attach to a different
 * host. In sink mode each abandoned redirect hop's body is destroyed
 * before the loop continues — undici holds the socket otherwise. The two
 * overloads keep mode-static call sites (sink vs collect) precisely typed
 * while the single union-returning implementation runs either mode.
 */
function getWithGuardedRedirects(
	args: RedirectLoopArgs & { sinkMode: true },
): Promise<SinkOutcome>;
function getWithGuardedRedirects(
	args: RedirectLoopArgs & { sinkMode?: false | undefined },
): Promise<CollectOutcome>;
async function getWithGuardedRedirects(
	args: RedirectLoopArgs,
): Promise<RequestOutcome> {
	const {
		url,
		headers: reqHeaders,
		startTime,
		timeoutMs,
		guardHops,
		sinkMode,
		signal,
		secretHeaderNames,
		secretQueryParamNames,
		redactPathSecret,
	} = args;
	let current = url;
	const originalHost = hostOf(url);
	for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
		// Strip store-injected secrets (and Authorization) once a hop leaves
		// the request's original host — a secret must never cross domains.
		// Query secrets need the same treatment: a relative redirect preserves
		// the original query string, so secret query params would ride the hop.
		// Path tokens ride mid-segment, so the hop URL additionally gets the
		// caller's redaction closure (value replace, never segment deletion).
		const crossDomain = hostOf(current) !== originalHost;
		const hopHeaders = crossDomain
			? stripSecretHeaders(reqHeaders, secretHeaderNames)
			: reqHeaders;
		let hopUrl = current;
		if (crossDomain) {
			hopUrl = stripSecretQueryParams(current, secretQueryParamNames);
			if (redactPathSecret) hopUrl = redactPathSecret(hopUrl);
		}
		const remaining = timeoutMs - (Date.now() - startTime);
		const res = await requestOnce({
			url: hopUrl,
			headers: hopHeaders,
			timeoutMs: remaining,
			dispatcher: noRedirectAgent,
			sinkMode,
			signal,
		});
		const isRedirect =
			res.status >= 300 && res.status < 400 && res.status !== 304;
		if (!isRedirect || hops === MAX_REDIRECTS) return res;
		const loc = res.headers["location"];
		if (!loc) return res; // redirect with no Location — return as-is
		// This hop's body is abandoned — destroy it before continuing; in sink
		// mode the stream would otherwise hold the socket (collect mode's
		// requestOnce already consumed it).
		if (res.kind === "sink") destroyQuietly(res.bodyStream);
		// Resolve against hopUrl, not current — a relative redirect inherits
		// the base's query string, and current still carries the secret params
		// that were just stripped for this hop's fetch.
		const next = new URL(loc, hopUrl).toString();
		if (guardHops) {
			const guard = ssrfGuard(next);
			if (!guard.ok) {
				// Security-control failure is not transient — don't retry.
				const err = new Error(`Redirect to blocked host: ${guard.reason}`);
				err.name = "SsrfBlockedError";
				throw err;
			}
		}
		current = next;
	}
	// Unreachable: the loop returns on the MAX_REDIRECTS hop.
	throw new Error("Too many redirects");
}

// ═══════════════════════════════════════════════════════════════════
// Public API
// ═══════════════════════════════════════════════════════════════════

/**
 * Fetch a URL with caching and retry-on-429.
 *
 * Cache behaviour (grant-based — no TTL is ever fabricated):
 *  - URLs are cached in a module-level `Map<string, CacheEntry>`.
 *  - A 2xx is stored only on an explicit server grant: a time grant
 *    (`Cache-Control: max-age=N`) or a validator grant (an ETag — stored
 *    with no stale window; every repeat sends `If-None-Match` and is
 *    revalidate-only). `no-store` is never stored; `no-cache` never
 *    serves from the fresh-hit branch (with an ETag it still revalidates).
 *  - When a cached entry has an `etag`, the conditional `If-None-Match`
 *    header is sent; a 304 refreshes the entry's expiry from the 304's
 *    own grant, falling back to the grant recorded at store time. A 304
 *    carrying `no-store` deletes the entry instead of refreshing it.
 *  - Header-less responses (no `Cache-Control`, no ETag) are never
 *    cached — every call hits the network.
 *  - `opts.fresh = true` skips the cache read and bypasses sending
 *    `If-None-Match` (server returns full response); a granted response
 *    fetched fresh is still stored (seeding the cache).
 *  - Requests carrying caller-specific headers (anything besides Accept,
 *    e.g. API keys) are never cached or served from cache — the response
 *    is private to that caller.
 *
 * Retry behaviour:
 *  - 429 responses are retried up to `opts.maxRetries` times.
 *  - Backoff: if `Retry-After` is present, wait that many seconds;
 *    otherwise exponential backoff (1s, 2s, 4s, capped at 30s).
 *  - Other 4xx/5xx status codes are returned as-is without retry.
 *
 * Network errors (DNS, connection refused, timeout) are thrown.
 *
 * Sink mode (`opts.sink` set) dispatches to `fetchToSink` instead: the
 * body streams into the caller-supplied writable — no cache interaction,
 * and a mid-body failure is terminal.
 */
export async function fetchUrl(
	url: string,
	opts?: FetchOptions,
): Promise<FetchResult> {
	if (opts?.sink) return fetchToSink(url, opts, opts.sink);
	return fetchCollect(url, opts);
}

/**
 * Shared request prologue for both fetch modes: auth classification, the
 * redirect-loop gate, cache key, and request headers (User-Agent default).
 * The cache lookups (fresh hit, If-None-Match) live in fetchCollect's own
 * body — sink mode has no cache interaction at all.
 */
function prepareRequest(
	url: string,
	opts?: FetchOptions,
): {
	hasAuth: boolean;
	guardHops: boolean;
	key: string;
	reqHeaders: Record<string, string>;
} {
	// Responses to requests carrying caller-specific headers (auth keys,
	// tokens, …) are private to that caller — never cache or reuse them.
	// Only the Accept header (content negotiation) is cache-shareable, and
	// it's already part of the cache key. Without this gate, the same URL
	// fetched with two different auth headers would collide on one cache
	// entry and the second caller would get the first caller's response.
	const hasAuthHeaders =
		!!opts?.headers &&
		Object.keys(opts.headers).some((h) => h.toLowerCase() !== "accept");
	// Broader hasAuth gate: header-secrets ∨ query-secrets ∨ path-secrets. A
	// query- or path-secret-only guide carries no non-accept header, so
	// hasAuthHeaders alone would miss it — hasQuerySecret/hasPathSecret close
	// those gaps. Every auth gate below keys on hasAuth: cache-skip,
	// If-None-Match, and the guarded-redirect force.
	const hasAuth =
		hasAuthHeaders ||
		(opts?.hasQuerySecret ?? false) ||
		(opts?.hasPathSecret ?? false);
	const reqHeaders: Record<string, string> = { ...opts?.headers };
	if (!reqHeaders["user-agent"]) {
		reqHeaders["user-agent"] =
			`pi-lean-host/${HOST_UA_VERSION} (+https://github.com/coreyryanhanson/pi-lean-dimension)`;
	}
	return {
		hasAuth,
		guardHops: (opts?.guardRedirects ?? false) || hasAuth,
		key: cacheKey(url, opts),
		reqHeaders,
	};
}

/**
 * Sink-mode fetch (download transfers): the caller supplied a writable, so
 * the request rides the manual redirect loop — hop-drain discipline is
 * enforceable only in code this module owns (undici's auto-redirect
 * interceptor follows hops invisibly, leaving intermediate bodies
 * undisposed). Forcing the loop is a DRAIN decision, not a guard decision:
 * the per-hop SSRF check keeps its own contract (server-supplied targets
 * and auth-bearing requests) — a credential-free download that redirects
 * to a private host follows it exactly as undici's auto-redirect would.
 * The cache arms are all skipped (a sink-mode response has no collected
 * body: nothing to store, nothing to serve).
 *
 * Everything after the request phase runs outside the retry driver's
 * catch (see runAttempts): a mid-body error (socket reset, sink ENOSPC,
 * any future stream error) is terminal — the stream is never re-issued
 * into a partially written sink.
 */
async function fetchToSink(
	url: string,
	opts: FetchOptions,
	sink: Writable,
): Promise<FetchResult> {
	const timeout = opts.timeout ?? DEFAULT_TIMEOUT;
	const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
	const { guardHops, reqHeaders } = prepareRequest(url, opts);
	const stop = opts.stop;
	const startTime = Date.now();

	const final = await runAttempts<SinkOutcome>(
		{ startTime, timeout, maxRetries, signal: opts.signal },
		async (attempt) => {
			const res = await getWithGuardedRedirects({
				url,
				headers: reqHeaders,
				startTime,
				timeoutMs: timeout,
				guardHops,
				sinkMode: true,
				signal: opts.signal,
				secretHeaderNames: opts.secretHeaderNames,
				secretQueryParamNames: opts.secretQueryParamNames,
				redactPathSecret: opts.redactPathSecret,
			});
			// 429 is pre-body (status known at headers): destroy the abandoned
			// attempt's body — undici holds the socket otherwise — then retry.
			if (res.status === 429 && attempt < maxRetries) {
				destroyQuietly(res.bodyStream);
				return { kind: "retry", delayMs: waitForRetry(res.headers, attempt) };
			}
			return { kind: "done", value: res };
		},
	);

	// Everything below runs once, on the final attempt's outcome, outside
	// the retry driver's catch — terminal by construction.
	// Explicit 2xx window — the transport's mechanical mirror of the
	// executor's status gate: pipe only on 2xx, so a 304 or a terminal
	// 3xx with no Location is never written to the sink.
	if (final.status >= 200 && final.status < 300) {
		// Header-time decode refusal — the pipe has no parse step to fail
		// loudly, so an undecodable body must never start flowing
		// (pass-through would be silent corruption: a br body written as
		// "the file", bytes reporting the wrong length). Thrown directly:
		// evaluated from headers alone, a retry can never succeed.
		const enc = final.headers["content-encoding"]?.toLowerCase().trim();
		if (enc && enc !== "identity" && enc !== "gzip" && enc !== "x-gzip") {
			destroyQuietly(final.bodyStream);
			throw new TransportRefusalError(
				"contentEncoding",
				`Content-Encoding '${enc}' is not supported for downloads (supported: gzip, identity, none)`,
			);
		}
		// Content-Length preflight — refuse an oversized cap run at header
		// time, before any byte is written (skip conditions per the
		// FetchOptions.stop contract: compressed bodies, budget runs).
		const clRaw = final.headers["content-length"];
		const clBytes = clRaw === undefined ? NaN : Number(clRaw);
		if (
			stop?.kind === "cap" &&
			(!enc || enc === "identity") &&
			clRaw !== undefined &&
			Number.isFinite(clBytes) &&
			clBytes > stop.bytes
		) {
			destroyQuietly(final.bodyStream);
			throw new TransportRefusalError(
				"lengthOverCap",
				`Content-Length ${clRaw} exceeds the effective download cap of ${stop.bytes} bytes`,
			);
		}
		await pipeBodyToSink(
			final.bodyStream,
			final.headers,
			sink,
			stop,
		);
		return {
			status: final.status,
			headers: final.headers,
			body: "",
			cached: false,
			...(final.finalUrl === url ? {} : { finalUrl: final.finalUrl }),
		};
	}
	// Non-2xx: no pipe — collect the capped error excerpt (decoded with
	// the negotiated charset so checkResponseStatus's rendering keeps its
	// reason) and return it. The excerpt is a bounded collect, so the
	// abandoned body never outlives this arm.
	const prefix = await collectExcerpt(final.bodyStream);
	const charset = resolveCharset(final.headers, opts.fallbackCharset);
	return {
		status: final.status,
		headers: final.headers,
		body: decodeBuffer(
			await decompressExcerpt(prefix, final.headers["content-encoding"]),
			charset,
		),
		cached: false,
		...(final.finalUrl === url ? {} : { finalUrl: final.finalUrl }),
	};
}

/**
 * Collect-mode fetch (the default): buffered body, grant-based cache, ETag
 * revalidation, 429 retry. See fetchUrl for the behaviour contract.
 */
async function fetchCollect(
	url: string,
	opts?: FetchOptions,
): Promise<FetchResult> {
	const timeout = opts?.timeout ?? DEFAULT_TIMEOUT;
	const maxRetries = opts?.maxRetries ?? DEFAULT_MAX_RETRIES;
	const { hasAuth, guardHops, key, reqHeaders } = prepareRequest(url, opts);

	// ── cache hit ───────────────────────────────────────────────
	// One cache read serves both arms (fresh hit and If-None-Match) — the
	// map can't change between them in this synchronous pass.
	const cachedEntry = !opts?.fresh && !hasAuth ? cache.get(key) : undefined;
	if (cachedEntry && _now() < cachedEntry.expiresAt) {
		return {
			status: 200,
			headers: {},
			body: cachedEntry.body,
			cached: true,
			...(cachedEntry.finalUrl === undefined
				? {}
				: { finalUrl: cachedEntry.finalUrl }),
		};
	}

	// The entry being revalidated, captured at If-None-Match time. The 304
	// arm reads this instead of re-fetching the map: a concurrent caller's
	// evictCacheIfNeeded can delete the (expired) entry while the conditional
	// GET is awaited, and re-reading would then find nothing and serve the
	// 304's empty body as the response.
	let revalidate: CacheEntry | undefined;

	if (cachedEntry?.etag) {
		reqHeaders["If-None-Match"] = cachedEntry.etag;
		revalidate = cachedEntry;
	}

	const startTime = Date.now();

	const final = await runAttempts<CollectOutcome>(
		{ startTime, timeout, maxRetries, signal: opts?.signal },
		async (attempt, remainingMs) => {
			const res = guardHops
				? await getWithGuardedRedirects({
						url,
						headers: reqHeaders,
						startTime,
						timeoutMs: timeout,
						guardHops,
						signal: opts?.signal,
						secretHeaderNames: opts?.secretHeaderNames,
						secretQueryParamNames: opts?.secretQueryParamNames,
						redactPathSecret: opts?.redactPathSecret,
					})
				: await singleGet({
						url,
						headers: reqHeaders,
						timeoutMs: remainingMs,
						dispatcher: redirectAgent,
						signal: opts?.signal,
					});

			if (res.status === 429 && attempt < maxRetries) {
				// The body is already buffered here; nothing to destroy — sink
				// mode is the arm that must tear down its live stream first.
				return { kind: "retry", delayMs: waitForRetry(res.headers, attempt) };
			}
			return { kind: "done", value: res };
		},
	);

	// Everything below runs once, on the final attempt's outcome, outside
	// the retry driver's catch — terminal by construction: decode and cache
	// failures cannot be fixed by re-issuing the request.
	const { status, headers: respHeaders, rawBody, finalUrl } = final;

	// ── 304 Not Modified ────────────────────────────────
	// Gated on !hasAuth like every other cache arm: a keyed request must
	// never be served a body cached by an unauthenticated caller, even
	// from a protocol-violating server that sends a spontaneous 304.
	// Also gated on !fresh for the same reason: a fresh request must not
	// receive a cached body, so an unsolicited 304 falls through to the
	// status check instead.
	if (status === 304 && !hasAuth && !opts?.fresh) {
		const entry = revalidate ?? cache.get(key);
		if (entry) {
			if (/no-store/i.test(respHeaders["cache-control"] ?? "")) {
				// A no-store revalidation result must not be stored.
				cache.delete(key);
			} else {
				// Refresh from the 304's own effective grant; fall back to the
				// grant currently recorded on the entry (a granted entry must
				// not degrade to revalidate-only when the 304 carries no
				// max-age), and re-stamp it so the newest grant sticks.
				const grant304 = effectiveGrant(respHeaders) ?? entry.grantMs;
				entry.grantMs = grant304;
				entry.expiresAt = _now() + grant304;
				// The entry object is mutated in place — cache.get returned the
				// live reference, so no re-set is needed.
			}
			return {
				status: 200,
				headers: respHeaders,
				body: entry.body,
				cached: true,
				...(finalUrl === url ? {} : { finalUrl }),
			};
		}
		// No cached entry → fall through to process body.
	}

	// ── decode & cache (2xx only) ───────────────────────
	const charset = resolveCharset(respHeaders, opts?.fallbackCharset);
	const body = decodeBuffer(
		decompressBody(rawBody, respHeaders["content-encoding"]),
		charset,
	);

	if (status >= 200 && status < 300 && !hasAuth) {
		const grantMs = effectiveGrant(respHeaders) ?? 0;
		if (shouldStore(respHeaders, grantMs)) {
			const entry: CacheEntry = {
				body,
				expiresAt: _now() + grantMs,
				grantMs,
			};
			const etag = respHeaders["etag"];
			if (etag) entry.etag = etag;
			if (finalUrl !== url) entry.finalUrl = finalUrl;
			evictCacheIfNeeded();
			cache.set(key, entry);
		}
	}

	return {
		status,
		headers: respHeaders,
		body,
		cached: false,
		...(finalUrl === url ? {} : { finalUrl }),
	};
}
