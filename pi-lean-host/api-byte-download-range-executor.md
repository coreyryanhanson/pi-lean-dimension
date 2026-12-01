# Chunked Range Downloads (`via: rangeDownload`) — Deferred Executor Spec

> Complete spec for the chunked `Range` download executor, recorded but
> **unbuilt**. The plain streaming download arm (`download: true` + `saveTo`
> over `FetchOptions.sink`) shipped first and covers the full size range when
> a transfer completes — it has no resume, so a mid-stream failure (socket
> reset, `ENOSPC`) ends the run and costs a full restart. This spec is the
> resume-capable mode for providers the plain arm can't serve. It is the
> only survivor of `docs/design/api-byte-download.md` (v1 shipped; the rest
> of that doc described the built surface and was deleted).

## Trigger

**Deferred. Build nothing until one of these fires:**

- A real recipe's download endpoint **refuses a plain GET at a size the
  workload needs** and serves `Range` instead, **or**
- A needed download is **interrupted mid-body in practice at a size where a
  full restart is unacceptable** (the plain arm has no resume; on a server
  whose download responses carry no ETag, a resumed transfer leans on the
  stable-total invariant alone — see invariant 4 — not `If-Range`).

The motivating premise of the original design — providers refusing plain
GETs beyond a ~2 GB ceiling — was probed live against the motivating
provider (Google Drive, observed 2026-11-29) and is **false** there:
authenticated plain `GET …?alt=media` returned `200` with full
`Content-Length` on 34.9 GB and 42.9 GB files (streamed ~10.5 MB/s; no
`Content-Encoding`, no `ETag`), and ranged GETs answered `206` +
`Content-Range` when asked — `Range` works but is not required. The
internet-archive `/download/` datanodes, by contrast, serve `206` +
`Content-Range` on ranged GETs behind a real cross-domain redirect hop
(nginx-style strong ETag, `video/mpeg`, credential-free) — a generality
check for the loop against a server it wasn't shaped around.

## Declaration surface (ships with the executor, never before)

The authoring surface never parses a `via` the runtime has no executor for.
Until this build lands, `via: rangeDownload` keeps failing at parse with the
unchanged `"one of: restGet | paginate"` message — no guide can declare an
op the runtime cannot serve. When built, the schema lands **all together**:

- `VALID_VIA` gains `"rangeDownload"` (and the expected-string + tests that
  assert it update with it) — adding the enum value is a non-event under the
  bump rule, but it must land with the dispatch arm that serves it (an enum
  value alone would compile silently through the `if/else` dispatch and
  surface as `Unhandled executor 'rangeDownload'`).
- `RangeConfig` (`chunkSize`, optional, default 64 MiB) in
  `core/api-guide-types.ts`; `range` key + `RANGE_ALLOWLIST` in
  `core/parse-api-guide.ts` (the `PAGINATION_ALLOWLISTS` pattern).
- Placement rule: a `range:` block on an op whose `via` is not
  `rangeDownload` is a `ParseError` — the block's closed allowlist governs
  the keys *inside* the block, not where the block may appear (mirrors
  `download`-only-on-`restGet`).
- A `rangeDownload` op inherits the download-flag exclusivities: `parse`,
  `transform: true`, `errorPath`, and a dead `pagination` block are
  `ParseError`s (all dead on a download; the download executors skip them by
  declaration).
- The parser round-trip tripwire (union-of-ops key-set equality) gains the
  fixture op: `restGet` + `via: rangeDownload` + `range: {chunkSize: …}`.

```yaml
- name: filesDownload
  via: rangeDownload
  path: /files/{fileId}?alt=media
  range:
    chunkSize: 67108864   # optional, default 64 MiB per Range GET
```

## Loop mechanics

`GET` with `Range: bytes=N-(N+chunk-1)` → expect `206` +
`Content-Range: bytes N-M/total` → write to the run's unique `.part` temp
(positional writes under the truncate rule below) → advance `N` to the
**server's `M+1`** — a short chunk (`M <` the requested end) is legal, so
the loop trusts the server's `M`, never the requested end — until the final
chunk (`M` reaches `total-1`).

- A **first**-chunk `200` means the server ignored Range → fall back to the
  plain streaming download arm for the whole body — the fallback completes
  the **in-flight** `200` response through the plain arm's sink path (the
  same decompress/count/temp/rename flow; the in-flight body is already the
  whole entity), never a second request — a Range-ignoring server would
  otherwise transfer a multi-GB body twice. The fallback takes the plain
  arm's rules (gzip decoded; the plain arm's effective cap applies).
- A `200` on a **later** chunk is not the fallback — it means the entity
  changed under us (see `If-Range` below) → fail with a structured error;
  never append, and never a silent in-call restart — it doubles a multi-GB
  wall-clock with no signal, and the agent can re-call deliberately.
- A `416` (unsatisfiable range) is a structured error — with one legitimate
  exception: a **first**-chunk `416` whose `Content-Range` is the
  unsatisfied-range form `bytes */0` (RFC 9110; any `Range` on a 0-length
  entity is unsatisfiable) is a successful empty download — write the empty
  temp, rename, `bytes: 0`. Every other `416` stays a structured error.

Mechanics note (the shipped sink contract decides the first two cases): the
executor supplies the chunk's temp sink before the status is known, and the
transport pipes any 2xx body automatically — so the first-chunk-`200`
fallback is not a code path the executor routes: the in-flight body is
simply completed by that automatic pipe (never a second request), and a
later-chunk `200` is likewise fully piped before the executor sees the
status — the structured failure then deletes the temp (no append, no
second request; the entity body does transfer once before the failure).
The executor's status checks (`200`-vs-`206` and the invariants below)
therefore run against the already-piped chunk, after the pipe — never
before it.

### Five per-chunk invariants

Each violation is a structured error (`HelperError` with
`field: "response"`, the `checkResponseStatus` convention), never an
append. `AuthExpiredError` is the single other typed error.

1. **Numeric total** — every `Content-Range` must parse as
   `bytes N-M/total` with a *numeric* `total`. RFC 9110 §14.4 permits `*`
   (unknown complete-length), and a `*` removes both the loop's termination
   condition and any cap arithmetic — structured error naming the plain
   download arm as the fallback ("server does not report a complete length;
   rangeDownload unsupported").
2. **Offset agreement** — the 206's `Content-Range` start must equal the
   requested `N`. A mismatch is an off-by-one splice nothing downstream can
   detect.
3. **Progress** — the server's `M` must satisfy `N <= M < total`. A server
   answering `bytes 0-0/1000` forever is an infinite loop, not a download,
   and a `bytes 0-999/500` would otherwise terminate the loop immediately
   as a truncated "complete" file — both structured errors.
4. **Total stability** — the `total` reported by every chunk must equal
   chunk 1's. A change means the entity changed under us — the `If-Range`
   guard's weaker sibling, and the *only* corruption guard on servers that
   offer no (or only a weak) ETag — so it is treated like the late-`200`
   case: fail, never append.
5. **Byte-count agreement** — the number of bytes actually received for the
   chunk must equal `M - N + 1` before the loop advances; a short or long
   delivery is a structured error, never an append. Load-bearing because a
   `206` may legally use `Transfer-Encoding: chunked` (no
   `Content-Length`), where neither undici's content-length-mismatch
   enforcement nor chunked framing validation compares delivery against the
   advertised span — a short-but-clean chunk would otherwise leave a
   permanent hole when the loop advances to `M + 1`. The count comes free
   from the counting Transform already in the pipe (per-chunk
   received-vs-expected comparison, distinct from the run-wide effective-cap
   total). Belt-and-braces: a single end-of-run
   `bytesWritten === total` check is kept as a one-line companion that
   catches any arithmetic bug in the per-chunk comparison itself.

### `If-Range` — the mutability guard

Range offsets are only meaningful against one version of the file; a file
that changes between chunks would otherwise splice two versions into one
plausible-looking corrupt file (silent — the exact corruption class this
mode exists to prevent). The loop captures the first chunk's ETag and sends
`If-Range: <etag>` on every subsequent chunk — a mismatched validator makes
the server return `200` instead of `206`, converting silent corruption into
the detectable late-`200` error above. Only **strong** ETags qualify:
RFC 9110 §13.1.5 forbids weak validators (`W/"…"`) in `If-Range` (a weak
match cannot vouch for byte equality across ranges), and a server that
receives one may ignore the header and answer `206` anyway — the silent
splice again. So a weak ETag is treated exactly like an absent one: no
`If-Range` is sent, and the stable-total invariant (invariant 4) becomes
the only corruption check on such servers. Servers with no ETag at all
behave identically.

### No `Content-Encoding` in chunked mode

Range offsets refer to the entity bytes; if a server also compresses the
response, each `206` fragment is a slice of one compressed stream —
decoding fragments independently corrupts at every chunk seam. A
`Content-Encoding` header on a `206` chunk is a structured error (binary
media is already compressed; nothing real is lost) — detected by the
**executor**, not the transport: the shipped sink-mode decode is
fail-closed only for non-`{absent, identity, gzip, x-gzip}` encodings and
cannot distinguish a chunk from a whole-entity `200`, so a gzip-labeled
`206` chunk is decoded and piped into the temp before the executor sees
the header — the executor's check then fails the op and the temp is
deleted (no corruption persists; the error fires after the write, not
before). The first-chunk `200`
fallback is the ordered exception: it routes through the plain arm and
takes the plain arm's rules (gzip decoded), so a `200 + Content-Encoding:
gzip` chunk 1 falls under that path, not this one.

### Write discipline — truncate before every attempt

The loop owns the run temp's file descriptor and writes **positionally** —
never `O_APPEND`. It is the second writer feeding the transport's shared
decompress/count chain (the plain arm is the first — the shipped
`FetchOptions.sink` contract), and it must be: the transport is stateless
between calls, so an fd cannot live inside it — each chunk call carries its
own sink (the loop's fd, positioned by the truncate rule below) and the
transport pipes that chunk's body through the chain into it.

Before *every* chunk attempt, first or retry, the fd is `ftruncateSync`ed
to that chunk's start offset `N`. For a first attempt this is a no-op (the
file length already equals `N`: chunk 1's temp is fresh, and every later
chunk starts exactly where the confirmed bytes end, guaranteed by the
byte-count invariant); for a retry it is the splice killer — a chunk that
died mid-stream has already written its partial bytes into the run temp,
and retrying from the chunk's own offset would otherwise append a second
copy after the partial one: a splice in the middle of the file that every
per-chunk invariant passes, because the retried chunk's header arithmetic
is internally consistent. Truncating to `N` discards the partial bytes at
the fs level, and the retried chunk rewrites its whole span into a clean
window; the per-chunk counting Transform's total resets with each attempt.
One rule, no special cases — the same mental model as the plain arm's
"truncate on first write": the file's truth is always the confirmed offset.

### Per-chunk retry

Each chunk is an independent request, so a mid-chunk stream failure retries
*that chunk from its own offset* (bounded retries, same backoff policy as
the 429 path) — the natural resume the plain arm lacks (`If-Range` keeps
the retry honest), made safe by the truncate rule above. Only an
unrepairable chunk fails the op (the run's temp deleted).

### Auth mid-loop, auth-kind-aware — the refresh lives at the resolve-op seam

A multi-GB download can outlive a one-hour token, but the executor must not
refresh. The token→request-material mapping (the `Authorization` header,
the `paramStyle: query` token riding a rebuilt chunk URL, the resolved
`secretRefs` merge, and the updated `secretValues` set so the 401-body
scrub and URL redaction still cover the *new* value) is the module-private
`toAccessTokenResult` (`core/auth.ts`), reached only through
`resolveAccessToken` — `resolveOpForExecution` step 3 merely *calls* the
resolver and holds the result; it builds nothing. A refresh implemented
inside `core/helpers.ts` would be a second site building auth material —
the drift class the "one implementation, two call sites" rule exists to
prevent — and `forceRefreshToken` is the wrong instrument anyway: it
returns a raw `OAuthToken`, not request material, and throws for
`client_credentials` slots (no refresh token by construction).

So resolve-op's step 3 is extracted into a local `resolveAuth()` closure
(the auth-kind switch, including the fail-closed pre-checks; the
post-resolution footer keeps being computed after the closure runs), and on
a `401` mid-loop the `rangeDownload` executor throws a typed
`AuthExpiredError` carrying `{tempPath, offset}` — both required, because
the executor mints a fresh per-run temp on every invocation, so an offset
without the path would re-invoke into a new temp and silently restart from
zero while reporting a resume. The `resolveOpForExecution` call site —
which already holds `guide.auth` and `storeDomain` — catches it and re-runs
`resolveAuth()` once. No explicit force: the re-run's `resolveAccessToken`
self-heals through its normal path — the stored token is time-expired, so
the resolver refreshes under the slot lock, writes the store, and maps via
the private `toAccessTokenResult` (the package's single mapping site, never
exported); a `client_credentials` slot re-mints instead. For
`authorization_code` slots the shipped `authorizeParams` field is the
mint-time precondition (a consent that didn't request offline access holds
no refresh token, and self-heal then dies at the one-hour mark). The one
edge this accepts: a token the server rejects while not yet time-expired
comes back unchanged, the retry 401s again, and the second
`AuthExpiredError` propagates as the op failure — an honest failure, never
a corruption. The same honest failure covers a slot stored without
`expires_at` (`isTokenExpired` treats it as fresh, so the re-run neither
refreshes nor re-mints). Resolve-op then re-invokes the executor once,
resuming at the last confirmed offset in the carried temp (the truncate
rule keeps the retry chunk-safe). For `static-key` there is nothing to
refresh — a mid-loop `401` fails the op immediately (no retry cycle
burned). Secret values stay out of context throughout.

### Redirects, cache, and cancellation

- Every chunk rides the manual-redirect path **by construction** — sink
  mode forces the loop at the transport's dispatch condition
  (`|| opts.sink !== undefined`) — plus a belt-and-braces
  `guardRedirects: true` passed on every chunk call (defense in depth;
  under the loop's split it both selects the loop and turns on the per-hop
  SSRF check, auth stripped on cross-domain hops). Chunks skip the cache
  arms. Chunk URLs are op-derived, not server-supplied, so the SSRF story
  is unchanged.
- **Total cap**: the run-wide **effective download cap** (the plain arm's
  statfs-derived bound: `min(parent-dir free space − headroom,
  MAX_DOWNLOAD_BYTES)`) is enforced on the **executor's offset
  accumulator**, not on the per-chunk counting Transform — the Transform's
  counter resets with each attempt (the truncate rule), so a per-pipe
  counter could only ever fire inside one 64 MiB chunk, i.e. never. The
  executor refuses up front when chunk 1's `total` exceeds the effective
  cap and checks `nextOffset` against it before every subsequent chunk — a
  lying server answering a stable
`Content-Range: bytes 0-65535/999999999999` passes every loop invariant
and would otherwise write until the disk fills. Each chunk call still
passes the transport a per-call `byteCap` — the run-wide effective cap,
never the chunk size (a first-chunk `200` fallback larger than one chunk
must survive it) — which additionally bounds a single lying chunk; the
run-wide accounting stays on the accumulator. The cap never trusts the
server-reported `Content-Range` totals, which are attacker-controlled
  (the chunk-1 refusal treats a claimed oversized total exactly like an
  overrun — the transfer never starts). Destination is **required**:
  `saveTo` is mandatory on a `via: rangeDownload` call — a runtime
  `HelperError` naming the param when absent (a caller-param check, not
  schema).
- The call is long-lived by nature — a multi-GB download holds the tool
  call open for minutes; that is expected behavior, not a hang. Result
  metadata is the same `file` shape as the plain arm. Cancellation is
  honored throughout: the tool-call abort signal threads into every chunk
  call (the shipped `FetchOptions.signal` composition), so a cancelled
  transfer stops at the in-flight chunk and the executor's abort listener
  unlinks the run temp.

## `/api verify` arm

Verify proves the *loop*, not the transfer — the executor loop takes a
**first-chunk-only option** (an executor option the verify call site sets,
not schema): expect `206` + a well-formed `Content-Range`, record the total
as evidence, delete the partial temp file (in a `finally` — a first-chunk
`416` with `Content-Range: bytes */0` counts as pass with total `0` — a
legitimate empty file, not an empty-JSON failure). A `200` fallback (server
ignores Range) verifies through the plain download arm's byte-count budget
probe instead. Cheap, honest, and no multi-GB verify runs. Strict threshold
unchanged; no new skip category.

## Code touchpoints (when built)

| File | Change |
| --- | --- |
| `core/api-guide-types.ts` | `RangeConfig` (`chunkSize`) + `via: "rangeDownload"` enum value |
| `core/parse-api-guide.ts` | `range` block allowlist (`RANGE_ALLOWLIST`) + placement rule (`range` only on `via: rangeDownload`) + the two-direction allowlist↔parser tripwire; `VALID_VIA` gains `"rangeDownload"` and the `"one of: restGet \| paginate"` expected-string (and the tests asserting it) updates with it |
| `core/transport.ts` | the per-chunk count source comes free from the existing counting Transform — no new transport surface expected |
| `core/helpers.ts` | the `rangeDownload` executor loop: Range GETs → positional write per the truncate rule → advance, `If-Range` guard, 200-fallback/fail rules, per-chunk retry, mid-loop `401` → typed `AuthExpiredError` carrying `{tempPath, offset}` — the refresh lives at the resolve-op seam, not here; run-wide effective-cap enforcement on the executor's offset accumulator + the chunk-1 `total > cap` refusal |
| `core/resolve-op.ts` | the `rangeDownload` dispatch, the first-chunk-only verify option, and the `AuthExpiredError` arm — extract step 3's auth switch into a local `resolveAuth()` closure (footer ordering preserved) and catch the executor's typed `AuthExpiredError` once — re-run the closure, whose `resolveAccessToken` self-heals (time-expired token → refresh under the slot lock → the private `toAccessTokenResult` mapping; `client_credentials` → re-mint), then re-invoke at the carried `{tempPath, offset}` (no `forceRefreshToken` call, no new export from `core/auth.ts`; the refresh does not live in `core/helpers.ts`) |
| `tools/api-fetch.ts` | an explicit `rangeDownload` via arm before the final TypeScript guard, landing with the enum value it dispatches (until the schema admits `via: rangeDownload` the arm is unreachable; adding the enum value alone would compile silently through the `if/else` dispatch and surface as `Unhandled executor 'rangeDownload'`, which is why arm and value land together) |
| `core/verify-command.ts` | an explicit `rangeDownload` arm in `opLine` — its non-`restGet` branch casts the result to `PaginateResult`, so a `rangeDownload` outcome would compile silently and print a mislabeled `✓ … (paginate)` line without this arm |
| `__tests__/parse-api-guide.test.ts` | the `via: rangeDownload` + `range:` fixture op joins the union-of-ops tripwire |
| `AGENTS.md` | the "No mutations v1" line ("`via` accepts only `restGet` and `paginate`") updates when the enum value lands |

## Test list (when built — mocked transport, plus the real-socket harness for stream mechanics)

- Chunk advance + termination on the final `Content-Range` incl. **short
  chunks** (advance to server `M+1`, not the requested end).
- First-chunk `200` fallback completes the in-flight response through the
  plain arm's sink path (**exactly one request observed** — never a second
  GET); later-chunk `200` → structured failure, never append and never a
  silent restart.
- `If-Range` sent from chunk 2 onward; a weak (`W/`-prefixed) first-chunk
  ETag sends **no** `If-Range` on any chunk (treated as absent).
- `Content-Encoding` on a `206` chunk → structured error (a first-chunk
  `200`+gzip fallback takes the plain arm's gzip rules).
- A `416` → structured error except the first-chunk
  `Content-Range: bytes */0` empty-file success (empty temp written,
  renamed, `bytes: 0`).
- A `rangeDownload` call without `saveTo` → structured `HelperError` naming
  the param (destination is mandatory on this mode).
- A mid-chunk failure truncates the failed attempt's partial bytes away
  before retrying from that chunk's offset (the retried chunk lands
  byte-identical, never appended after the partial one).
- Mid-loop `401` → the executor throws `AuthExpiredError` carrying
  `{tempPath, offset}`, the resolve-op seam re-runs its `resolveAuth()`
  closure once and re-invokes resuming at the confirmed offset in the
  carried temp (for `oauth2` — the time-expired token refreshes through
  `resolveAccessToken`'s normal path, `client_credentials` re-mints; no
  `forceRefreshToken` call, no new export from `core/auth.ts`), immediate
  failure for `static-key`; a second `AuthExpiredError` propagates as the
  op failure — asserted at the resolve-op seam so the refreshed request
  material is provably built by the existing single mapping (no second
  `Authorization`-building site in `helpers.ts`).
- The five loop invariants: `Content-Range: bytes N-M/*` (unknown total) →
  structured error; a 206 whose `Content-Range` start ≠ the requested
  offset → structured error; a non-progressing chunk (`M < N`) → structured
  error — never an infinite loop; a chunk whose `M >= total` → structured
  error (a `bytes 0-999/500` would otherwise complete as a truncated file);
  a chunked-transfer-encoded 206 delivering fewer bytes than `M - N + 1` →
  structured error before the loop advances (no silent hole — undici's
  content-length enforcement cannot catch this); a changed `total` on a
  later chunk → structured failure, never append; an end-of-run
  `bytesWritten === total` mismatch → structured error.
- The effective cap enforced on the executor's offset accumulator: chunk 1
  `total` beyond the effective cap → refused before any transfer starts;
  `nextOffset` beyond it mid-run → structured error (a stable lying total
  like `bytes 0-65535/999999999999` passes every invariant and must still
  be bounded — the per-chunk Transform counter resets per attempt, so only
  the accumulator sees the whole run).
- The run temp is byte-correct across chunks (every attempt truncates to
  the chunk's start offset — a no-op on first attempts, the splice killer
  on retries).
- First-chunk-only verify option returns the `Content-Range` total without
  completing the loop.
