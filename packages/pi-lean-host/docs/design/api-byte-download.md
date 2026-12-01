# First-Class Byte Downloads (`download: true`, `saveTo`, `rangeDownload`)

> Design for delivering **binary/large file bodies to disk** through the
> `api-fetch` pipeline instead of into the agent's context window. Motivated by
> the live `gdrive` case: the guide declared `filesDownload` / `filesExport`
> as best it could (`accept: text` + `parse: { format: text }` — there was no
> better way to say "this op returns bytes"), and the executor still mangled
> the body or aborted at the size cap — so the agent rationally fell back to
> `bash curl`, reading the OAuth token store behind the plugin's back and
> bypassing the SSRF guard, secret scrubbing, and refresh machinery.

> **Scope note (read before judging size):** multi-gigabyte single-file
> downloads are an **immediate production requirement**, not a hypothetical.
> The 13 MB M4A below was a fresh-chat verification that byte download is
> impossible end-to-end — a probe, not the use case. The real workload
> includes multi-gigabyte files. An earlier draft of this
> design gated a chunked `Range` executor on the premise that providers
> refuse plain GETs above a ~2 GB ceiling; **a live probe has since settled
> that premise, and it is false for the motivating provider** (observed
> 2026-11-29): an authenticated plain `GET …?alt=media` against Drive
> returned `200` with the full `Content-Length` on files of 34.9 GB and
> 42.9 GB (streamed ~10.5 MB/s under probe; no `Content-Encoding`, no `ETag`
> on the download responses), and a ranged GET against the same files
> returned `206` + a well-formed `Content-Range` — `Range` works when asked,
> but is not required. The chunked `Range` executor therefore stays
> **unbuilt**: it is recorded below as a complete spec, deferred behind a
> named trigger — a real recipe's download endpoint refuses a plain GET at
> a size the workload needs and serves `Range` instead, or a needed
> download is interrupted mid-body in practice at a size where a full
> restart is unacceptable — see the Deferred list). v1 is Layers 1+2 — the
> plain streaming download arm — which covers the full stated size range
> **when a transfer completes**: the plain arm has **no resume**, so a
> mid-stream failure (socket reset, `ENOSPC`) ends the run and costs a
> full restart (~68 minutes at the probe's 10.5 MB/s for a 42.9 GB file).

## Problem

`api-fetch` was built as a JSON/text API client. Three compounding limits make
byte endpoints unworkable today:

1. **Charset decode mangles binary.** Every body flows through a UTF-8
   (or guide-charset) decode path — an `audio/mp4` blob becomes unrecoverable
   garbage before anything downstream can help. Sub-cap binaries hit this.
2. **`MAX_BODY_BYTES = 10 MB`** (`core/transport.ts`, enforced in
   `collectBody`) aborts the fetch with `BodyTooLargeError` once the ceiling
   is crossed — and the error is non-transient, so it never retries. The
   13 MB M4A verification died here, before the decode — and production
   targets are three orders of magnitude larger.
3. **The response surface is context-shaped**: inline truncation at
   `INLINE_LIMIT`, then disk spill as JSON with a "grep for fields" hint.
   None of that framing makes sense for a file the agent needs *on disk*, not
   in context.

Meanwhile the auth design (correctly) keeps token values out of agent context,
so the agent cannot auth a `curl` without reading the 0600 token store itself
— a workaround, not a feature.

## Goal

Downloads are a **first-class, guide-declared capability**. A guide says which
ops return bytes (`download: true`); the caller says where the bytes go
(`saveTo`). The
agent fetches a file in one `api-fetch` call with auth resolved by the
existing `resolve-op` machinery (secrets never enter context) and gets back
only metadata: where the file is and how big it is. Sizes span kilobyte
exports to multi-GB files — streamed to disk, memory O(chunk), so file size
is bounded by disk, not RAM. (A chunked `Range` executor for providers the
plain arm can't serve is recorded below as a deferred spec, not a v1
stage — see the scope note.) And because the
capability is guide-declared, it is a **guide-driven axis** — exercisable by
the synthetic axis set and pinnable by the `axis-coverage` tripwire, like
every other axis.

## Design — three layers, in order of authority (v1 ships Layers 1+2; the chunked `Range` executor is a recorded deferred spec, not a stage — see the scope note; Layer 3 is recorded as a deferred target shape)

### Layer 1 — Declaration: `download: true` and `via: rangeDownload`

A new optional op key: `download: true` declares "this op returns a byte
stream, not data." Additive schema change — a new key in `OP_ALLOWLIST`
(`core/parse-api-guide.ts`). **No `schemaVersion` bump**: per the bump rule,
adding an optional field is a non-event. The allowlist-tripwire, however,
cannot absorb the new keys as a one-op edit and is restructured in the same
commit: its round-trip fixture carries every op-block key on a *single*
`paginate` op, which the new rules make impossible (`download` is illegal on
a paginate op and mutually exclusive with `parse` / `transform` /
`errorPath`), so the key-set-equality assertion would be unsatisfiable by
any one op. Coverage becomes **union-of-ops equality** — the sorted union
of the fixture's ops' keys must **equal** `OP_ALLOWLIST` — and the fixture
gains the op the new key requires (a `restGet` op carrying `download: true`),
with the landed assertions extended to it. The `via: rangeDownload` surface — the
`range` key, the `VALID_VIA` value, `RANGE_ALLOWLIST`, its tripwire fixture
op — stays **unbuilt with the executor** (see the chunked section's Schema
bullet): the authoring surface never parses a `via` the runtime has no
executor for, so a `rangeDownload` declaration fails at parse with the
existing `"one of: restGet | paginate"` message, not at dispatch, until the
deferred trigger revives the executor and its schema in the same change. All three drift directions survive intact: a
new allowlist key without a fixture value fails coverage; a dropped key
fails the fixture's own parse (unknown key); a key the parser stops reading
fails the landed assertions. Equality deliberately does not pin fixture
minimality — an extra fixture key is already a closed-schema parse error —
and the fixture's block comment is rewritten for the union semantics so a
future implementer doesn't "fix" the restructured assertion by deleting it.

Parser-enforced shape (fail-fast, closed-schema style):

- `download: true` is legal **only on `restGet` ops** — a `paginate` walk has
  no single body to save, and a `rangeDownload` op would be download-class
  by its `via` alone (see the recorded chunked spec below; its schema is
  deferred with the executor).
- Mutually exclusive with `parse`, `transform: true`, and `errorPath` — all
  JSON-shaped surfaces the download executor skips by declaration; declaring
  them together is a contradiction, so it's a `ParseError`. A `pagination`
  block is dead on a download-class op (no walk exists to configure) and
  joins the exclusivity set, as does `gatherAllMax` (paginate machinery the
  parser reads for any op today — no `via` check — so it is equally dead
  here) — the closed-schema rule makes dead declarations parse errors.
  (Pre-existing tolerance for those keys on plain `restGet` ops stays out of
  scope: the download rule only refuses newly dead combinations.)
- `accept` stays meaningful (header intent) and needs no special value — the
  old `accept: text` download idiom is an invalid media type that happened to
  work; declared download ops declare the real type. A download op whose
  guide declares **no** `accept` sends `Accept: */*`, and the substitution is
  a **parser** rule: the parser defaults every op's `accept` to `"json"`
  (`application/json` on the wire), which destroys the omitted-vs-declared
  distinction before the executor could ever see it (`Operation.accept` is a
  required field, so the executor cannot tell an omitted `accept` from an
  explicit `json` — and the heuristic "treat `json` as omitted on download
  ops" would silently override a deliberate declaration). So the substitution
  happens at the parser's existing default site, where `acceptRaw ===
  undefined` is still known — which pins a parse-order requirement the
  implementation must respect: `download` is read before the accept block
  (or the substitution reads `o["download"]` directly at that site), since
  once the default is applied the distinction is gone. A `download: true`
  op with no authored `accept`
  gets `accept = "*/*"` (which `expandAccept` passes through unchanged —
  `accept` is a free-form string, so no type change and no executor change).
  An explicit `accept` on a download op is honored verbatim, and `*/*` is
  itself a legal explicit value — a content-negotiating binary endpoint that
  406s on `application/json` would otherwise fail on a guide written exactly
  as this paragraph once instructed.

Executor semantics: a flagged `restGet` routes through the download arm —
skip `parseResponse` / `errorPath` / `transform` (skipped **by
declaration**, not by sniffing), return file metadata. Status handling
has one ordering, owned by the Transport section's "Status-gated write"
bullet and restated here only to pin it: `checkResponseStatus` runs
first (its richer 4xx/5xx rendering — the scrubbed 500-char excerpt, the
403 plan-gating classifier — would be silently defeated on the
401/403 paths if the window ran first), then the explicit 2xx window
throws for every status it still holds. No silent no-op transforms: the flag replaces the machinery, so
there is nothing to load and ignore. Destination: **required** — a
download-class call without `saveTo` fails before dispatch with a structured
`HelperError` naming the param (`fix: "pass saveTo: <path>"`); no bytes are
transferred, no file is invented. There is no spill-root divert and no
auto-filled default: a file landing at a path the agent never chose is the
surprising-success class this design refuses to produce, and routing the
divert through `core/response-spill.ts`'s lifecycle would expose the
transfer to eviction and `session_shutdown` cleanup — the same hazard that
already forces `saveTo` on `rangeDownload`. One companion guard on the declared arm: a 2xx
whose content-type is JSON-ish attaches a warning ("response is
application/json — wrote an API response, not a file; check the op/params")
— closes the wrong-op trap (a 200 JSON error body written as if it were the
file).

### Layer 2 — Destination: the per-call `saveTo` tool parameter

`saveTo: string` on `api-fetch` — the absolute path (or relative to the pi
process's `process.cwd()`, resolved at call time) to write the body to. It
works on **any download-class call** — a `download: true` `restGet` or (in
the recorded spec) a `via: rangeDownload` op: the flag (or via) is the
guide's word,
`saveTo` is the caller's, and explicit caller intent always wins (e.g. an
undeclared op the agent knows serves bytes, or a re-call to redirect the
output). Stated flatly: **`saveTo` present ⇒
the download arm runs and `parse` / `transform` / `errorPath` are skipped
for that call, declared or not** — the JSON-on-download warning applies
there too.

- **Stripped like `fresh`**: accepted top-level *and* nested in `params`,
  deleted from the forwarded map before dispatch — so it can never ride a
  `passthrough` op's query string or reach a local helper's params record.
- **Combo rules**: `saveTo` + `paginate` → explicit error (no single body to
  save). `saveTo` + `gatherAll` needs no new rule — `gatherAll` is paginate
  machinery, and the paginate rejection already covers it. Missing
  `saveTo` on a download-class call is likewise a structured error before
  dispatch (Layer 1's mandatory-destination rule — both arms, one check).
- **Write mechanics — the executor layer owns the file; the transport never
  writes.** `saveTo` is **not** a `FetchOptions` field, and neither is a
  file path: the transport stays a pure request/response layer. The
  executor opens the run temp and hands the transport a writable over it as
  the **`sink`** (`FetchOptions.sink?: Writable`) — the transport pipes the
  body through its own shared decompress/count chain into that sink and
  returns the counted decompressed `bytes` with its result. File ownership
  — temp naming, truncation, rename, abort-unlink — lives entirely in the
  executor layer above it (`core/helpers.ts`). There are exactly **two
  writers** feeding that one chain, and no third: the plain download arm
  (v1; per-request lifecycle: temp → rename) and the `rangeDownload` loop
  (deferred with the executor; per-chunk sinks over one fd — see the
  chunked section's write discipline). The body is streamed to a **unique per-run temp** —
  `${saveTo}.${pid}.${counter}.part` — opened **`w` (truncate) on the first
  write of every run** (never append-mode at start), then `renameSync`ed
  (atomic, same directory) onto `saveTo` on stream end. The unique name and
  the truncate make both splice paths structurally impossible: a run killed
  mid-transfer leaves an orphaned temp — harmless garbage, never re-entered
  by a later run, which gets its own name and starts from zero (a
  *cancelled* run is not killed: the threaded abort signal unlinks the
  run's temp before rethrowing — see the transport section's Cancellation
  bullet — so the orphan class shrinks to process death, which nothing
  in-process can clean) — and two
  concurrent runs to one `saveTo` each own a temp, so both may complete and
  the last rename wins with a complete file (no interleaved bytes, either
  caller's success report is accurate). A failed or interrupted transfer
  never destroys a pre-existing file at the target path. Overwrite of an
  existing file is allowed and documented; a missing parent directory is a
  structured `HelperError` with `fix: "create the parent directory first"`
  (not a raw `ENOENT` through the generic unexpected branch), checked
  **before dispatch** — a destination error thrown after headers arrive
  would leave a live response body undrained, and the executor holds no
  stream it could drain: the pre-dispatch destination checks (bad
  `saveTo`, missing `saveTo` on `rangeDownload`) precede the request, and
  every abandoned body after that point — a header-time `Content-Encoding`
  refusal, a mid-pipe error — is `destroy()`ed by the transport, which is
  the stream's sole owner.
- **Trust posture**: agent-supplied path, agent has `bash` — same posture as
  agent-supplied `restGet` URLs (unguarded).
- **Result is metadata only**: `{ file: { path, bytes, contentType },
  finalUrl (redacted), url (redacted), headers }`, where the `file` object
  is surfaced at `details.file` (the rest as ordinary result fields; the
  executor reads `contentType` from `headers["content-type"]` — `FetchResult`
  gains no duplicate field); `data`
  stays undefined (no consumer for a polymorphic `RestGetResult.data`). Rendered output is one line:
  `📥 wrote 13,682,441 bytes → /tmp/report.m4a (audio/mp4)`. `bytes` is the
  decompressed size; `headers["content-length"]` is the on-wire length — they
  legitimately disagree on a compressed download. `finalUrl` is surfaced
  because a download often lands after a redirect (Drive →
  `*.googleusercontent.com`); it passes both redaction channels
  (`redactSecretParams` + `redactSecretPathValues`). At the tool layer the
  download result rides the existing `via: "restGet"` arm, which branches on
  `r.file` **before** `formatResult`: the file-present side renders the one
  line and builds `details` reusing the existing `scrubSecretHeaders(r.headers,
  …)` call, and no separate download branch is added that could rebuild
  `details.headers` unscrubbed. The branch reuses the arm's existing tail —
  the auth footer and the gatherAll-ignored warning still append after it
  (the cache-served line is unreachable on a download: sink mode skips the
  cache arms) — so the eight-state auth footer survives on download results. A download result must never reach
  `formatResult` with `data: undefined` — `JSON.stringify(undefined)` is not
  a string, and `formatJsonSnippet` throws on `json.length` — so the branch,
  not a nil-guard, is the crash fix.
- **Content-Disposition is out of scope**: the caller supplies the path;
  filename derivation is not needed.

### Transport aspects of the download arm (streaming from v1)

The download arm streams the response body to disk as it arrives — memory is
O(chunk), never O(file), so file size is bounded by disk, not RAM. GB-scale
downloads are the point of the feature, not a deferred upgrade.

- **One request path, one mode signal — `FetchOptions.sink?: Writable`.**
  The transport has two request functions, not one: `singleGet` and the
  manual redirect loop `getWithGuardedRedirects`, which drives `singleGet`
  per hop and returns the final response. Every sink-mode request rides
  the manual loop — the dispatch condition becomes `useLoop =
  guardRedirects || hasAuth || opts.sink !== undefined` — because the hop-drain
  discipline is enforceable only in code the transport owns: undici's
  auto-redirect interceptor (`redirectAgent`) follows hops inside undici,
  invisible to `fetchUrl`, so a download on that path could not drain
  intermediate bodies (and that behavior is unpinned third-party
  internals). Forcing the loop is a **drain** decision, not a guard
  decision: the loop's two concerns are split, so the guard cannot ride
  along by accident. Inside the loop, secret-stripping stays
  unconditional (harmless no-op on the empty secret sets a no-auth call
  carries) while the per-hop `ssrfGuard(next)` check runs only when
  `guardRedirects || hasAuth` — the guard's own contract scopes it to
  server-supplied URLs and auth-bearing requests, where a redirect could
  leak credentials into an internal host. Extending it to agent-supplied
  no-auth downloads would be a side effect of loop placement, not a
  decision: a download whose redirect target resolves to a private or
  loopback address (a self-hosted artifact server, a corp-internal CDN,
  a local fixture behind a redirector) would die with a non-retriable
  `SsrfBlockedError` the agent-has-bash posture never produced — the
  contradiction "Redirects unchanged" exists to prevent. The mode must
  still be threaded into **both** request
  functions — the loop calls `singleGet` per hop, and collect mode keeps
  bare `singleGet` unchanged for non-download callers. `sink` is the
  transport-visible mode signal — named for what the caller supplies, and
  carrying no caller vocabulary (no `saveTo`/`download` naming crosses the
  transport boundary; the sink is a writable, never a path): the executor
  supplies it from `(op.download === true || op.via ===
  "rangeDownload" || saveTo present)`, and the agent-facing tool params
  never surface it. In **collect mode** (absent — the default, every
  existing caller: inline `restGet`, `paginate`, nextLink hops,
  `/api verify`, `api-probe`) `singleGet` still awaits `collectBody`
  inside its own timer scope and `fetchUrl` decodes exactly as today —
  **byte-for-byte today's behavior**. In **sink mode** `singleGet`
  returns immediately after headers with the undici body stream alongside
  status/headers; the manual loop returns the *final* hop's stream —
  each intermediate redirect hop's body and each 429-retry attempt's body
  is dumped/destroyed before the loop continues, or undici holds the
  socket (connection exhaustion on a redirect-heavy multi-chunk loop) —
  and `fetchUrl` then pipes that stream through the shared
  decompress/count chain into `opts.sink` — **after the loop has exited,
  outside its `try`** (the placement that makes mid-body failure
  terminal; see the retry-contract bullet) — resolving only when the pipe
  completes and returning the counted decompressed bytes as
  `FetchResult.bytes?: number` — optional, present only in sink mode, so
  collect mode's result shape is unchanged (`body: ""`). Nothing stream-like crosses the transport's
  public boundary — there is no `FetchResult.stream` field, so no caller
  ever manages a stream lifecycle. **`destroy()`
  discipline — single-owner by construction:** the stream never leaves
  the transport, so every abandoned body — non-2xx excerpt collection,
  the 429 retry path, redirect hops, any error between headers and
  pipe — is `destroy()`ed by the transport that created it; the executor
  has no stream to forget. No parallel request function to drift: the "one
  implementation" rule survives by making the mode a parameter of the one
  request path, not a second request path. The mode-parameterization
  lands as its **own zero-behavior-change commit before any download
  surface rides on it** — the collect-mode path is provably unchanged
  (every test file mocking `fetchUrl` — they all spread
  `vi.importActual` — and `api-probe`'s direct `res.body` read need zero
  edits), and the existing transport suite plus the
  hop-drain and timeout assertions below are the proof. Staging after it:
  Layer 1 + Layer 2's plain arm + `/api verify` land as one step
  (`authorizeParams` lands before it — see that section's Staging note).
  The
  `rangeDownload` executor and its schema surface (`VALID_VIA` value,
  `range` key, `RANGE_ALLOWLIST`, the tripwire fixture op — see the chunked
  section's Schema bullet) are **deferred, not staged** — the live probe
  settled the gate's question in the plain arm's favor, so nothing of the
  chunked mode lands now: the authoring surface never parses a `via` the
  runtime cannot serve, and a future trigger-driven build adds the executor
  without stranding what landed before (the chunked spec has no live >2 GB
  coverage; the caritas `internet-archive` consumer is its generality check
  when that build happens). The transport
  gains **no file-writing surface** — the `sink` is a writable the
  executor opened, never a path; no temp naming, no rename: the download
  writers live in the executor layer
  (Layer 2's write mechanics), so the request path keeps one shape for
  every consumer.
- **Streaming decompression** — one choke point, two decode policies,
  stated as the split it is: the inline
  consumer (bounded by `MAX_BODY_BYTES`) buffers the raw stream and keeps
  today's sync mapping byte-for-byte (`inflateSync` → `inflateRawSync`
  try/fallback; br and unknown encodings pass through — safe there,
  because a wrong body fails loudly at the JSON/XML parse step; the
  `parse: { format: text }` idiom is the raw-passthrough exception — the
  hole Layer 3 names); the download arm decodes exactly
  `{absent, identity, gzip, x-gzip}` — `gzip`/`x-gzip` via
  `createGunzip()` in the pipe, `identity`/absent as the no-ops they
  are (collect mode already treats `x-gzip` as gzip and `identity` as
  pass-through, so the download arm must not diverge on the same
  bytes) — and fails closed on every other
  `Content-Encoding` (`deflate`, `br`, unknown): a header-time
  `TransportRefusalError` (`code: "contentEncoding"` — the
  transport-throws / executor-maps split is owned by the cap bullet)
  before any byte reaches disk. Pass-through is not an
  option on the download arm: it has no parse step to fail loudly, so a
  pass-through write is silent corruption (a br body written as "the
  file", `bytes` reporting the compressed length). This is the same
  fail-closed-to-non-gzip posture the chunked mode already applies
  ("binary media is already compressed; nothing real is lost") extended
  to the plain arm — the `deflate` ambiguity has no streaming fallback
  (a wrong guess fails after bytes are already on disk), and buffering a
  multi-GB body to retry would defeat O(chunk).
- **The cap is a counting Transform enforcing a free-disk bound, not a
  fixed number.** After the decompressor, a Transform counts bytes and
  `destroy()`es with `BodyTooLargeError` past the run's **effective
  cap**, computed by the executor before dispatch (statfs needs the
  destination) as
  `min(statfs free space of the saveTo parent directory − a fixed
  headroom margin, MAX_DOWNLOAD_BYTES)`. Ownership follows the sink
  split: the executor computes and supplies the cap; the transport —
  the only party that sees headers before the pipe — enforces the
  header-time refusals (the `Content-Encoding` check and the
  Content-Length preflight below) by throwing the transport's own
  typed `TransportRefusalError` (`code: "contentEncoding" | "lengthOverCap"`,
  the offending header facts as detail), which the download arm catches
  and maps to a structured `HelperError`. The transport never throws
  `HelperError` itself: importing it would create a
  `transport → helpers → transport` cycle that drags the executor graph
  (`fast-xml-parser`, `auth` → `oauth-store`) into the transport module
  and its unit test, and authoring agent-facing `fix:` text is executor
  vocabulary the boundary rule already forbids. The mapping lives in the
  one download arm `restGet` shares with `/api verify`, so both call
  sites render the same `HelperError`. The name joins `fetchUrl`'s
  non-transient deny-list (alongside `BodyTooLargeError` and
  `SsrfBlockedError`): the refusals throw at header time, still inside
  the loop's `try`, so an unlisted name would retry a refusal that can
  never succeed. The disk bound is primary: a
  transfer is bounded by the filesystem that must hold it, not by a
  constant that goes stale as file sizes grow — in sink mode the
  collect-mode wire cap no longer exists, so a ratio-derived constant
  has nothing left to be a ratio of (the earlier draft's "~16 GB, below
  gzip-bomb expansion" sizing is retired with that cap).
  `MAX_DOWNLOAD_BYTES` survives only as the clamp for filesystems whose
  free-space report cannot be trusted (overlayfs and some container
  stacks over-report) — set above the documented workload, never the
  operative bound on a healthy filesystem. A `statfs` failure falls back
  to the same constant, and a computed cap of ≤ 0 (free space already
  below the headroom) is an intended refusal whose `HelperError` states
  the cause — free disk space below headroom — so it reads as disk
  pressure, not a framework bug; the effective cap is
  computed once per run, and the counter's total is still the `bytes`
  metadata. Stated honestly: a gzip bomb can now write until free
  space is exhausted — the bound is the resource itself, which is the
  same ceiling a legitimate maximum-size transfer faces. If the disk
  genuinely fills mid-run (a concurrent writer consumed the headroom),
  the write fails with `ENOSPC` and takes the ordinary mid-stream
  failure path (terminal, run temp deleted) — no special handling.
- **The Content-Length preflight turns cap failures into header-time
  refusals.** When `Content-Length` is present, `Content-Encoding` is
  not (so the wire length is the decompressed size), and the value
  exceeds the effective cap, the request is refused at header time — a transport-thrown
  `TransportRefusalError` (`code: "lengthOverCap"`), mapped by the
  download arm into a structured `HelperError` (see the cap bullet's
  ownership note for why the transport cannot throw `HelperError`
  itself) — before any byte is written. An oversized target is refused
  instantly with the mapped error's fix (free up space / fetch a smaller
  file — executor-authored text, since the transport has no `saveTo`
  context), never discovered only after tens of gigabytes are
  already on disk. With `Content-Encoding` present the preflight is
  skipped (the wire length is then not the decompressed size); the
  counting Transform remains the sole enforcement point. A **byte-budget
  run also skips the preflight and does not consult the cap at all** — the
  budget replaces the cap as the counting Transform's stop bound for that
  run. The cap is a full-transfer bound; a budgeted call is intentionally
  partial, so comparing the full file's declared size against it at header
  time would refuse before the probe streamed a byte — and verify counts
  any `HelperError` as a failure (`failed++`, no stamp), the
  permanently-unstamped-download-guide class the verify section rules out.
  The invariant is stated here and in the verify section: **a budgeted
  call's operative bound is the budget; the cap exists only for unbounded
  transfers.**
- **Cache arms all skipped** in sink mode: read, If-None-Match capture,
  304, and 2xx store — each now gated on one added condition,
  `!opts.sink` (alongside the existing `!hasAuth` and `!fresh` gates).
  One signal, not three: a sink-mode response has no collected inline
  body, so there is nothing to store and nothing to serve on a later hit
  — storage is structurally impossible, which supersedes the
  `fresh` + `noStore` + `status !== 206` backstop scheme an earlier draft
  of this design carried. One residual observation keeps it honest: a
  *missed* sink on a future chunked request fails loudly, not
  silently — the inline `MAX_BODY_BYTES` cap aborts a 64 MiB chunk as
  `BodyTooLargeError`, and a `Range`-bearing 206 could never be stored
  regardless (a non-`accept` header trips the `hasAuth` store gate).
  Gating the If-None-Match capture matters: an
  unguarded capture would send it on a re-download of a previously-fetched
  URL, take the 304, and write a **0-byte file** — the silent-corruption
  class this design exists to kill.
- **Timeout semantics split.** Today's `AbortController` timer wraps the
  entire request *including* body consumption — a multi-minute transfer must
  not die at the total timeout. The download arm arms the abort timer for
  time-to-headers only; mid-body stalls are governed by `bodyTimeout`
  (idle-between-chunks) — **pinned explicitly** on the shared agents (they
  are constructed bare today, so the stall guard silently rides undici's
  default, which has drifted across majors; the pin is a **verify-first
  step, not an assumed number** — read the installed undici's `Agent`
  default at implementation time (the dependency is `^8.0.0`; the value is
  believed stable across majors but must be confirmed against the installed
  copy) and set that observed number — same value as today, zero behavior
  change — so the guard is a declared contract, not a version-dependent
  accident). Headers-only
  timing falls out of
  the sink mode by construction — `singleGet`'s timer
  `finally { clearTimeout }` runs when the request function returns, which
  in sink mode is *after headers, before `fetchUrl` begins piping into
  the sink* — but it is asserted, not assumed: piping inside `singleGet`
  (inside its timer scope, instead of after it returns) would silently
  reinstate the whole-body timeout, and collect mode must keep awaiting
  `collectBody` inside the timer scope so inline's total-body timing
  survives unchanged.
- **Cancellation — the tool-call abort signal rides the request path.**
  Today `api-fetch` discards the signal pi hands `execute`
  (`tools/api-fetch.ts`'s `_signal`) and `FetchOptions` has no signal field
  — harmless while bodies are bounded by the 10 MB cap, fatal once a
  transfer can outlive its caller's interest. The signal is threaded
  end-to-end: `FetchOptions.signal?: AbortSignal`; `singleGet` composes it
  with its own timeout controller (`AbortSignal.any` — Node 22) and passes
  the combined signal to undici's `request`, so cancellation aborts
  connect, redirect hops, and the mid-body stream alike (undici releases
  the socket; nothing waits out `bodyTimeout`); `resolveOpForExecution`
  threads it through `ResolveOpOptions`, and the download arm's executor
  adds one abort listener of its own: on abort it unlinks the run's temp
  and rethrows abort as a clean "cancelled" failure, never a generic
  unexpected error. The signal is accepted in both modes — in collect mode
  a cancelled call was previously uncancellable for up to its 30 s timeout,
  and aborting it early is the same non-transient failure class — but the
  mode-parameterization commit that precedes the download surface stays
  zero-change: signal threading is its own change, not part of that
  refactor. A cancel during a 429 backoff sleep is observed at the next
  attempt (the sleep itself is not preempted — bounded by the backoff
  ceiling).
- **Status-gated write, on an explicit 2xx window**: `statusCode` arrives
  with the headers, before any piping. The gate is an explicit
  `status >= 200 && status < 300` applied in the executor's download arm
  (the write side lives there — see Layer 2; the transport's mechanical
  mirror of the same window — pipe only on 2xx, collect the capped
  excerpt otherwise — is evaluated where the pipe decision lives) — **not**
  `checkResponseStatus`, which rejects only `status >= 400`, so a 304
  (reachable on a no-auth URL, where the cache capture is skipped and the
  request goes out) or a terminal 3xx with no `Location` would pass it and
  be written to disk as a "successful" file. The explicit window mirrors
  the cache's 2xx-store condition; `checkResponseStatus` still runs
  afterwards for 4xx/5xx error rendering. On 2xx → the transport pipes
  the body through the shared decompress/count chain into the sink the
  executor supplied (the writable over the run's unique `.part` temp) →
  `renameSync` on completion. On anything else
  → a structured failure, in two layers: `checkResponseStatus` runs first
  (its richer 4xx/5xx rendering — the scrubbed 500-char excerpt, the 403
  plan-gating classifier; the transport itself collects the non-2xx body as
  a capped (~8 KB) prefix decoded with the negotiated charset (default
  utf-8 — the inline decode path's rule) into `FetchResult.body` so that
  excerpt still works — an undecoded-`""` excerpt would render
  `Unexpected HTTP 401: ` with no reason), then the 2xx window throws a
  structured `HelperError` (`field: "response"`, the chunked-invariants
  convention) for every status it still holds — a 304 or a terminal 3xx
  with no `Location` passes `checkResponseStatus`'s `< 400` gate silently,
  so the window is what turns it into a named failure instead of a
  success-shaped result (`bytes: 0`, a path that was never written) — the
  silent-failure class this design exists to kill. No file is ever written
  outside the window; error and redirect pages never touch disk.
- **Redirects unchanged; the retry contract is scoped to request
  establishment.** Redirects ride the existing manual-redirect path (auth
  headers stripped cross-domain hop-by-hop; in sink mode the loop is
  forced at the dispatch condition, so credential-free redirecting
  downloads — the internet-archive case — get the same hop-drain
  discipline as auth-bearing ones). The loop's per-hop SSRF check stays
  scoped exactly as today — `guardRedirects || hasAuth`, i.e. server-supplied
  targets and auth-bearing requests — so a credential-free download that
  redirects to a private-address host follows it exactly as undici's
  auto-redirect would today, never a non-retriable `SsrfBlockedError`
  the unguarded posture never produced; 429 retry stays status-based
  and pre-body. Mid-body failure is terminal **by construction**, not by
  error classification — and the construction must be stated, because the
  loop as it stands would defeat it: `fetchUrl`'s retry `try` currently
  wraps the entire response handling (body collection and decode sit
  where `collectBody`/`decodeBuffer` do, inside the `try`), and its
  `catch` classifies everything outside the deny-list (`AbortError`,
  `BodyTooLargeError`, `SsrfBlockedError`, `UND_ERR_ABORTED`) as
  `transient` — correct for collect mode, where a re-collect into a fresh
  buffer is side-effect-free, but a pipe error is not: a mid-body
  socket reset (`ECONNRESET`, `UND_ERR_SOCKET`) caught there would
  re-issue the whole request into the same partially-written sink with no
  truncate between attempts — a spliced file renamed as success. So in
  sink mode the retry loop's `try` **closes at headers**: the loop
  resolves with the final hop's status/headers/body-stream and exits
  before any byte flows, and `fetchUrl` pipes the stream through the
  decompress/count chain **after the loop, outside its `try`** — where a
  mid-body reset, a sink `ENOSPC`, and the verify budget-stop signal all
  surface past the `catch` and are terminal without enumeration (the
  deny-list's `BodyTooLargeError` entry is dead in sink mode anyway — the
  counting Transform fires in the pipe, after the loop has exited).
  The executor owns the rest of the invariant: **once body streaming has
  begun, any error is terminal — finish or fail, never silently re-run.**
  No error-name tag: the property covers every future stream-error class
  automatically, where a blacklist must remember each one. Pre-body
  failures (connect, TLS, status/headers, 429) remain retriable exactly
  as today. A mid-stream failure ends the run (the run's temp deleted, agent
  re-calls) — resume-from-offset belongs to the recorded chunked spec
  below. Token expiry is harmless to the in-flight stream by construction —
  authorization is validated when the request is established (design
  assumption; a multi-GB transfer at real-world throughput routinely
  outlives the one-hour token lifetime, and the probe's refresh showed the
  slot self-heals without re-consent) — so the only rule the plain arm
  needs is on the re-issue path: the agent's re-call after a mid-stream
  failure re-runs resolve-op's auth resolution, and `resolveAccessToken`'s
  lazy refresh renews the expired token before the retry is issued; any
  future in-call re-issue (the chunked spec's per-chunk retry) obeys the
  same rule — freshly resolved auth material, never the headers captured
  for the failed attempt.

### Mint-time refresh availability: `authorizeParams` (v1)

Standalone from the deferred chunked spec — first motivated as that mode's
mid-loop self-heal precondition, but the failure it fixes exists today,
downloads or not: an `authorization_code` slot whose consent did not request
offline access holds no refresh token, and the resolver falls to
`OAuthTokenMissingError` the first time the one-hour access token expires
(`core/auth.ts`'s unlocked resolution path; the `twitch-user` re-mint path
is `client_credentials`-only and does not generalize) — a Google-class
provider silently issues no refresh token unless the consent asked for one.

The fix is a new additive `OAuth2Auth` field,
`authorizeParams?: Record<string, string>` — legal only on
`authorization_code`, spread into the authorize URL by `buildAuthorizeUrl`
(`core/oauth-flow.ts`) after the built-ins — so the gdrive guide declares
`{ access_type: offline, prompt: consent }`, the one-time consent stores a
refresh token, and every later expiry self-heals through
`resolveAccessToken`'s normal lazy refresh. Adding an optional field is a
non-event under the bump rule.

**Every mint path must carry it — the field is useless if it exists only on
guides.** There are four mint paths; the guide-less ones build a *synthetic*
`OAuth2Auth` from agent-supplied fields via `buildSyntheticOAuth2Auth`
(`core/auth.ts`) — the `oauth-mint` tool (the documented endpoint of
`/api bootstrap oauth`) and `/api oauth init` (flags grammar and wizard).
(`api-probe`'s mint arm carries no surface: it hard-codes
`grant: "client_credentials"` and refuses mint fields alongside any
non-cc grant, so the `authorization_code`-only `authorizeParams` can never
apply there — an omission recorded as a decision.) `SyntheticOAuth2Fields`
gains the same optional `authorizeParams` field,
`buildSyntheticOAuth2Auth` copies it into the built auth, and each surface
adds the corresponding input: an `oauth-mint` tool param and an
`--authorize-params` flag in the init grammar (comma-separated `k=v` pairs;
threaded through `initFlagsFromFields` and offered by the wizard's
authorization_code prompt). The agent proposes
the values from its research — the same trust class as `scopes` (non-secret
URL parameters); the human consents in their own browser either way, so no
new prompt class is created. Without this threading, a mint through the
documented bootstrap loop produces exactly the non-refreshable slot the
field exists to prevent.

**Shared invariants, not per-surface copies** — the bootstrap surfaces
bypass the guide parser, so parser-local enforcement would not cover them:

- `authorization_code`-only gating joins `oauth2GrantIssue` — the shared
  grant-invariant predicate the parser and `buildSyntheticOAuth2Auth` both
  already consume (extend its issue codes and both callers' message maps,
  the established two-caller pattern).
- The built-in-collision check lives in `core/api-guide-types.ts`, beside
  `oauth2GrantIssue` — the same home that predicate uses for the same
  reason (a grant invariant shared by the guide parser and the synthetic
  builder must sit in the leaf module both already import; putting it in
  `oauth-flow.ts` would give the startup-loaded parser a
  `parse-api-guide → oauth-flow → auth → oauth-store + pi-tui` edge,
  inverting the documented import direction). The built-in set
  (`response_type`, `client_id`, `redirect_uri`, `scope`, `state`,
  `code_challenge`, `code_challenge_method`) is exported as a shared
  constant alongside the predicate, so the two callers cannot drift — and
  it is reserved **unconditionally**: `scope` is a conditional built-in at
  the URL builder (set only when the auth declares `scopes`), so a
  collision rule keyed on "parameters it sets" would admit
  `authorizeParams: {scope: …}` on a scope-less guide and silently set a
  wire scope the granted-scope bookkeeping never records. A key
  colliding with any built-in throws before the URL is built, so the
  spread can never silently override a security-bearing built-in on any
  path. `buildAuthorizeUrl` calls the predicate at mint time (the one site
  every mint path passes through); the parser's `validateOAuth2Auth` calls
  it at authoring time, so a colliding guide fails at parse/save —
  fail-fast — rather than at first mint; one predicate, two call sites,
  one module graph.
- Values must be strings on both surfaces (the parser rejects non-string
  values as `ParseError`; `buildSyntheticOAuth2Auth` throws).

**Staging**: `authorizeParams` lands as its own change — the first and
smallest step of this design, before the transport mode-parameterization —
because it is independently valuable, fixes a live failure, and unblocks
the caritas gdrive verify story even if the transport work slips.

### Chunked transport: the `via: rangeDownload` executor mode (recorded spec — deferred, not v1)

**Deferred.** The motivating premise — servers refusing plain GETs beyond a
size threshold — was probed live and is false for the motivating provider
(see the scope note: Drive served plain authenticated GETs with `200` + full
`Content-Length` on 34.9 GB and 42.9 GB files, and ranged GETs returned `206`
+ `Content-Range` when asked). Nothing below is built until the trigger
fires — a real recipe's download endpoint refuses a plain GET at a size the
workload needs and serves `Range` instead, or a needed download is
interrupted mid-body in practice at a size where a full restart is
unacceptable (see the Deferred list). On such a
provider, plain GETs are refused beyond a size threshold and the rest is
served only via chunked `Range` requests. That is a
multi-request execution mode, so it gets its own `via` value (the `paginate`
precedent: the via is the dispatch selector; adding an enum value is a
non-event under the bump rule):

```yaml
- name: filesDownload
  via: rangeDownload
  path: /files/{fileId}?alt=media
  range:
    chunkSize: 67108864   # optional, default 64 MiB per Range GET
```

- **Loop mechanics**: `GET` with `Range: bytes=N-(N+chunk-1)` → expect `206`
  + `Content-Range: N-M/total` → write to the run's unique `.part` temp
  (positional writes under the truncate rule below) → advance `N` to
  the **server's `M+1`** — a short chunk (`M <` the requested end) is legal,
  so the loop trusts the server's `M`, never the requested end — until the
  final chunk (`M` reaches `total-1`). A **first**-chunk `200` means the
  server ignored Range → fall back to the plain streaming download arm for
  the whole body — the fallback completes the **in-flight** `200` response
  through the plain arm's sink path (the same decompress/count/temp/rename
  flow; the in-flight body is already the whole entity), never a second
  request — a Range-ignoring server would otherwise transfer a multi-GB
  body twice. A `200` on a **later**
  chunk is not the fallback — it means the entity changed under us (see
  `If-Range` below) → fail with a structured error; never append, and
  never a silent in-call restart — it doubles a multi-GB wall-clock with
  no signal, and the agent can re-call deliberately. A
  `416` (unsatisfiable range) is a structured error — with one legitimate
  exception: a **first**-chunk `416` whose `Content-Range` is the
  unsatisfied-range form `bytes */0` (RFC 9110; any `Range` on a 0-length
  entity is unsatisfiable) is a successful empty download — write the
  empty temp, rename, `bytes: 0`. Every other `416` stays a structured
  error.

  Five per-chunk invariants keep the loop from manufacturing the
  silent-corruption class it exists to prevent — each violation is a
  structured error, never an append (every "structured error" in this
  section is a `HelperError` with `field: "response"`, the
  `checkResponseStatus` convention; `AuthExpiredError` is the single
  other typed error):

  1. **Numeric total** — every `Content-Range` must parse as
     `bytes N-M/total` with a *numeric* `total`. RFC 9110 §14.4 permits
     `*` (unknown complete-length), and a `*` removes both the loop's
     termination condition and any cap arithmetic — structured error
     naming the plain download arm as the fallback ("server does not
     report a complete length; rangeDownload unsupported").
  2. **Offset agreement** — the 206's `Content-Range` start must equal the
     requested `N`. A mismatch is an off-by-one splice nothing downstream
     can detect.
  3. **Progress** — the server's `M` must satisfy `N <= M < total`. A server
     answering `bytes 0-0/1000` forever is an infinite loop, not a
     download, and a `bytes 0-999/500` would otherwise terminate the loop
     immediately as a truncated "complete" file — both structured errors.
  4. **Total stability** — the `total` reported by every chunk must equal
     chunk 1's. A change means the entity changed under us — the
     `If-Range` guard's weaker sibling, and the *only* corruption guard on
     servers that offer no (or only a weak) ETag — so it is treated like
     the late-`200` case: fail, never append.
  5. **Byte-count agreement** — the number of bytes actually received for
     the chunk must equal `M - N + 1` before the loop advances; a short or
     long delivery is a structured error, never an append. Load-bearing
     because a `206` may legally use `Transfer-Encoding: chunked` (no
     `Content-Length`), where neither undici's content-length-mismatch
     enforcement nor chunked framing validation compares delivery against
     the advertised span — a short-but-clean chunk would otherwise leave a
     permanent hole when the loop advances to `M + 1`. The count comes free
     from the counting Transform already in the pipe (per-chunk
     received-vs-expected comparison, distinct from the run-wide
     effective-cap total — see the transport section's cap bullet).
     Belt-and-braces: a single end-of-run
     `bytesWritten === total` check is kept as a one-line companion that
     catches any arithmetic bug in the per-chunk comparison itself.
- **`If-Range` — the mutability guard.** Range offsets are only meaningful
  against one version of the file; a file that changes between chunks would
  otherwise splice two versions into one plausible-looking corrupt file
  (silent — the exact corruption class this feature exists to prevent). The
  loop captures the first chunk's ETag and sends `If-Range: <etag>` on every
  subsequent chunk — a mismatched validator makes the server return `200`
  instead of `206`, converting silent corruption into the detectable
  late-`200` error above. Only **strong** ETags qualify: RFC 9110 §13.1.5
  forbids weak validators (`W/"…"`) in `If-Range` (a weak match cannot vouch
  for byte equality across ranges), and a server that receives one may
  ignore the header and answer `206` anyway — the silent splice again. So a
  weak ETag is treated exactly like an absent one: no `If-Range` is sent,
  and the stable-total invariant above becomes the only corruption check on
  such servers. Servers with no ETag at all behave identically.
- **No `Content-Encoding` in chunked mode.** Range offsets refer to the
  entity bytes; if a server also compresses the response, each `206`
  fragment is a slice of one compressed stream — decoding fragments
  independently corrupts at every chunk seam. A `Content-Encoding` header on
  a `206` chunk is a structured error (binary media is already
  compressed; nothing real is lost). The first-chunk `200` fallback is the
  ordered exception: it routes through the plain arm and takes the plain
  arm's rules (gzip decoded), so a `200 + Content-Encoding: gzip` chunk 1
  falls under that path, not this one.
- **Write discipline — truncate before every attempt**: the loop owns the
  run temp's file descriptor and writes **positionally** — never `O_APPEND`.
  It is the second writer feeding the transport's shared decompress/count
  chain (the plain arm is the first — see Layer 2's write mechanics), and
  it must be: the transport is stateless between calls, so an fd cannot
  live inside it — each chunk call carries its own sink (the loop's fd,
  positioned by the truncate rule below) and the transport pipes that
  chunk's body through the chain into it.
  Before *every* chunk attempt, first or retry, the fd is `ftruncateSync`ed
  to that chunk's start offset `N`. For a first attempt this is a no-op
  (the file length already equals `N`: chunk 1's temp is fresh, and every
  later chunk starts exactly where the confirmed bytes end, guaranteed by
  the byte-count invariant); for a retry it is the splice killer — a chunk
  that died mid-stream has already written its partial bytes into the run
  temp, and retrying from the chunk's own offset would otherwise append a
  second copy after the partial one: a splice in the middle of the file
  that every per-chunk invariant passes, because the retried chunk's
  header arithmetic is internally consistent. Truncating to `N` discards
  the partial bytes at the fs level, and the retried chunk rewrites its
  whole span into a clean window; the per-chunk counting Transform's total
  resets with each attempt. One rule, no special cases — the same mental
  model as the plain arm's "truncate on first write": the file's truth is
  always the confirmed offset.
- **Per-chunk retry**: each chunk is an independent request, so a
  mid-chunk stream failure retries *that chunk from its own offset*
  (bounded retries, same backoff policy as the 429 path) — the natural
  resume the plain arm lacks (`If-Range` keeps the retry honest), made
  safe by the truncate rule above. Only an unrepairable chunk fails the
  op (the run's temp deleted).
- **Auth mid-loop, auth-kind-aware — the refresh lives at the resolve-op
  seam, not in the executor**: a multi-GB download can outlive a one-hour
  token, but the executor must not refresh. The token→request-material
  mapping (the `Authorization` header, the `paramStyle: query` token
  riding a rebuilt chunk URL, the resolved `secretRefs` merge, and the
  updated `secretValues` set so the 401-body scrub and URL redaction
  still cover the *new* value) is the module-private `toAccessTokenResult`
  (`core/auth.ts`), reached only through `resolveAccessToken` —
  `resolveOpForExecution` step 3 merely *calls* the resolver and holds
  the result; it builds nothing. A refresh implemented inside
  `core/helpers.ts` would be a second site building auth material — the
  drift class the "one implementation, two call sites" rule exists to
  prevent — and `forceRefreshToken` is the wrong instrument anyway: it
  returns a raw `OAuthToken`, not request material, and throws for
  `client_credentials` slots (no refresh token by construction). So
  resolve-op's step 3 is extracted into a local `resolveAuth()` closure
  (the auth-kind switch, including the fail-closed pre-checks; the
  post-resolution footer keeps being computed after the closure runs),
  and on a `401` mid-loop the `rangeDownload` executor throws a typed
  `AuthExpiredError` carrying `{tempPath, offset}` — both required,
  because the executor mints a fresh per-run temp on every invocation, so
  an offset without the path would re-invoke into a new temp and silently
  restart from zero while reporting a resume. The
  `resolveOpForExecution` call site — which already holds `guide.auth`
  and `storeDomain` — catches it and re-runs `resolveAuth()` once. No
  explicit force: the re-run's `resolveAccessToken` self-heals through
  its normal path — the stored token is time-expired, so the resolver
  refreshes under the slot lock, writes the store, and maps via the
  private `toAccessTokenResult` (the package's single mapping site,
  never exported); a `client_credentials` slot re-mints instead. For
  `authorization_code` this self-heal depends on the mint-time precondition
  the `authorizeParams` field supplies — a **v1 addition on its own** (see
  the section above), not part of this deferred mode: the failure it fixes
  (an `authorization_code` slot with no refresh token dies at the one-hour
  mark with `OAuthTokenMissingError`) exists today, downloads or not. The one
  edge this accepts: a token the server rejects while not yet
  time-expired comes back unchanged, the retry 401s again, and the
  second `AuthExpiredError` propagates as the op failure — an honest
  failure, never a corruption. The same honest failure covers a slot
  stored without `expires_at` (`isTokenExpired` treats it as fresh, so
  the re-run neither refreshes nor re-mints). Resolve-op then re-invokes the executor
  once, resuming at the last confirmed offset in the carried temp (the
  truncate rule keeps the retry chunk-safe). For `static-key` there is
  nothing to refresh — a mid-loop `401` fails the op immediately (no
  retry cycle burned). Secret values stay out of context throughout.
- **Every chunk rides the manual-redirect path — by construction, with a
  belt-and-braces flag**: sink mode forces the manual loop at the
  transport's dispatch condition (`|| opts.sink !== undefined` — see the
  mode-signal bullet), so no chunk can land on bare `singleGet` regardless
  of how
  header semantics are ever reclassified; the executor still passes
  `guardRedirects: true` on every chunk call as defense in depth — under
  the loop's split that both selects the loop and turns on the per-hop
  SSRF check (auth
  stripped on cross-domain hops). Chunks also skip the cache arms. Chunk
  URLs are op-derived, not server-supplied, so the SSRF story is
  unchanged.
- **Total cap**: the run-wide **effective download cap** (the plain arm's
  statfs-derived bound — see the transport section's cap bullet) is enforced
  on the **executor's offset accumulator**, not on the per-chunk counting
  Transform — the Transform's counter resets with each attempt (the truncate
  rule above), so a per-pipe counter could only ever fire inside one 64 MiB
  chunk, i.e. never. The executor refuses up front when chunk 1's `total`
  exceeds the effective cap and checks `nextOffset` against it before every
  subsequent chunk — a lying server answering a stable
  `Content-Range: bytes 0-65535/999999999999` passes every loop invariant and
  would otherwise write until the disk fills. The cap never trusts the
  server-reported `Content-Range` totals, which are attacker-controlled (the
  chunk-1 refusal treats a claimed oversized total exactly like an overrun —
  the transfer never starts). Destination is
  **required**: `saveTo` is mandatory on a `via: rangeDownload` call — a
  runtime `HelperError` naming the param when absent (a caller-param
  check, not schema). This is the same pre-dispatch destination rule the plain arm applies
  (Layer 1) — a multi-GB run with no caller-chosen destination has no
  sensible default home.
- **The call is long-lived by nature** — a multi-GB download holds the tool
  call open for minutes; that is expected behavior, not a hang. Result
  metadata is the same `file` shape. Cancellation is honored throughout:
  the tool-call abort signal threads into every chunk call (same
  `FetchOptions.signal` composition as the plain arm — see the transport
  section's Cancellation bullet), so a cancelled transfer stops at the
  in-flight chunk and the executor's abort listener unlinks the run temp.
- **Schema**: `range` is a new via-specific config block with its own closed
  allowlist (the `PAGINATION_ALLOWLISTS` pattern), validated fail-fast like
  every other authored surface. A `rangeDownload` op inherits the same
  exclusivities as the flag — `parse`, `transform: true`, `errorPath`, and a
  dead `pagination` block are `ParseError`s on it (all dead on a download;
  the download executors skip them by declaration). Because `OP_ALLOWLIST` is flat, `range` itself needs a
  sibling placement rule: a `range:` block on an op whose `via` is not
  `rangeDownload` is a `ParseError` (mirroring `download`-only-on-`restGet`)
  — the block's closed allowlist governs the keys *inside* the block, not
  where the block may appear. Staging: this entire schema surface
  (`VALID_VIA`'s new value, the `range` key, `RANGE_ALLOWLIST`, the tripwire
  fixture op) ships **with the executor if it is ever built** (deferred —
  see the section banner) — the parser keeps rejecting `rangeDownload` with
  the unchanged `"one of: restGet | paginate"` message until then, so no
  guide can declare an op the runtime cannot serve.

### Layer 3 — Safety net: the inline sniff for undeclared ops (deferred — target shape, not v1)

**Deferred.** The sniff belongs to no stage — the shipped surface is
declaration and destination; an undeclared op behaves exactly as today (binary under
the cap inlines mangled, over the cap aborts with `BodyTooLargeError`)
except that `saveTo` now gives the agent a one-call escape. Cut, not tightened, because the residual it covers is narrow and
the authoring loop already catches most of it: a JSON-declared byte op
fails `/api verify` loudly (`parseResponse` throws on binary), so the only
shapes where runtime sniffing adds value are the legacy
`parse: { format: text }` idiom (a raw passthrough that passes verify while
wrong — the pre-feature gdrive wording) and post-verify server drift — and
a silent divert hides drift where a warning would surface it. The byte
writer the sniff would reuse already ships in v1 (the plain download arm's
write chain), so a future build adds detection only — its divert writes to
a generated host-temp path, not a spill registry. Trigger: recorded in the
Deferred list below.

Target shape, recorded so a future build starts from the analysis rather
than from scratch:

- **Detection** — any one firing: content-type deny-list (`image/`,
  `audio/`, `video/`, `font/`, `application/octet-stream`,
  `application/pdf`, `application/zip`, `application/gzip`; absent/unknown
  passes — textual exotics like `application/ld+json` must keep inlining,
  so an allowlist would break working text APIs); a NUL-byte scan; a
  lossy-decode probe (`body.includes("\uFFFD")` — the decode output, where
  mangling is actually produced; a declared lossless `responseShape.charset`
  never fires it). The deny-list is the only high-precision signal; the
  body probes are where false positives live.
- **Divert** — the body is written via the plain arm's byte-writer to a
  generated host-temp path, returning the file-metadata shape plus a
  `note` ("binary content — saved to `<path>`; pass `saveTo: <path>` to
  choose the destination"). The divert writes
  **bytes, not the decoded string** — by the time `FetchResult.body:
  string` exists, `decodeBuffer` has already lossily replaced every byte
  invalid in the response charset with U+FFFD (a one-way door:
  `Buffer.from(body, "utf-8")` recovers mangled garbage, not the file) —
  which requires a new transport channel, `FetchResult.rawBody?: Buffer`:
  the **decompressed, pre-decode** buffer, split out of the existing decode
  expression (`decompressBody(collectBody(...))`, `core/transport.ts`)
  into `const decompressed = decompressBody(...); const body =
  decodeBuffer(decompressed, charset)` — collect mode already decompresses
  unconditionally, so it is retention, not new work, with no second
  decompression pass. The bound is the *wire* cap (`collectBody` enforces
  `MAX_BODY_BYTES` on compressed bytes), so the decompressed size inherits
  the gzip-expansion exposure the decoded `body: string` already carries;
  worst-case per-response retention roughly doubles. Not to be confused
  with the internal request functions' compressed `rawBody` return — rename
  the internal field (e.g. `wireBody`) or pin the distinction in both doc
  comments: wiring the wrong one scans gzip bytes for NULs and spills
  compressed bytes into the divert path. `rawBody` itself never enters the
  agent's context.
- **Edges** — cache hits carry no `rawBody` (`cached: true` returns the
  stored decoded string), so the sniff never fires on a hit; a
  `transform: true` op's sniff hit skips the transform with a warning
  ("binary content diverted; transform not applied") — never a silent
  no-op.
- **Known asymmetry** — a false negative preserves today's behavior; a
  false positive changes a working guide's behavior (JSON served under a
  mislabelled `application/octet-stream` is diverted, `parse` skipped).
  A future build should start from the deny-list-only + warning variant
  (header-only detection — no `rawBody` channel, no behavior change on a
  hit) and earn the full divert empirically.

### `/api verify`

Because the capability is declared, verify has a real mechanism — the
original design's "download op verifies by writing to a temp path and
reporting bytes," now implementable:

- A `download: true` op: verify supplies a fresh temp path under the host
  temp dir and sets the **byte-budget probe input** (an executor input the
  verify call site passes, not schema — the plain arm's mirror of the
  `rangeDownload` op's first-chunk-only option): the counting Transform,
  given the budget, stops **cleanly** once the
  budget is reached — a typed budget-reached
  signal, never `BodyTooLargeError` (that stays the effective cap's error,
  and the cap is not consulted on a budgeted run: the budget supersedes
  both the Content-Length preflight and the cap as this run's stop bound —
  see the transport section's preflight bullet) —
  verify records the byte count as the pass evidence, then deletes the temp
  file — the delete runs in a `finally`, so a mid-probe failure leaves
  nothing behind. No lifecycle dependency, nothing left behind, and no full transfer
  regardless of file size: bounded bytes per verify run, and a body over the
  download cap never makes a downloadable op permanently unverifiable.
  `bytes > 0` on a 2xx = pass (a budget-reached stop is pass evidence by
  construction); a stream that ends before the budget records its real
  count (same rule, smaller number); a 0-byte 2xx = failure naming the
  empty body.
- A `rangeDownload` op **(deferred with the executor)**: verify proves the
  *loop*, not the transfer — the
  executor loop takes a **first-chunk-only option** (an executor option the
  verify call site sets, not schema): expect `206` + a well-formed
  `Content-Range`, record the total as evidence, delete the partial temp
  file (in a `finally` — same rule; a first-chunk `416` with `Content-Range: bytes */0` counts as pass
  with total `0` — a legitimate empty file, not an empty-JSON failure). A `200` fallback (server ignores Range) verifies through the plain
  download arm's byte count instead. Cheap, honest, and no multi-GB verify
  runs.
- Strict threshold unchanged; **no new skip category** — the failure mode
  that motivated one (guard-as-error → permanently unstamped download guides)
  cannot occur because verify never runs an unbounded transfer: the budget
  probe proves the download without ever reaching the cap — and because a
  budgeted run skips the Content-Length preflight entirely, a target file
  larger than free disk space (or the `MAX_DOWNLOAD_BYTES` clamp) is still
  verifiable.

### What deliberately does NOT change

- **Auth, SSRF, redaction** — the full `resolveOpForExecution` sequence runs
  unchanged (its one *future* addition is the recorded chunked mode's
  `AuthExpiredError` catch-and-refresh arm — deferred with that executor);
  downloads ride the same manual-redirect loop for hop draining and
  cross-domain secret-stripping, with the loop's per-hop SSRF check
  scoped exactly as today — server-supplied targets and auth-bearing
  requests only (`guardRedirects || hasAuth`), never newly extended to
  agent-supplied no-auth downloads by sink mode itself; every surfaced
  URL keeps both redaction channels; the 401 excerpt keeps its secret
  scrub.
- **The no-mutations / GET-only posture** — `saveTo` writes a *local* file;
  it does not touch the HTTP write gate. (Recorded here because someone will
  cite that deferred item against this feature otherwise.)
- **Host-only boundary / portal projection** — no portal imports; the
  recipe-stripped `projectToGuide()` projection is unaffected.
- **`api-probe`** — still inline-only (mangles binary, dies at 10 MB).
  Explicitly deferred below; probe is the tool an agent reaches for first on
  an unknown endpoint, so the gap is named, not silent.

## Axis fixture (host's synthetic set)

A **15th synthetic axis guide**, `api-guides/google-drive/` — a compressed
twin of the real Google Drive v3 API, carrying the **download axis** the
way `dnb` carries the error envelope. Its justification is stated plainly,
because justifications are load-bearing when the axis set is later
audited: this is the only provider whose byte-download shape is
**probe-verified end-to-end** — the scope note's live probe confirmed the
exact wire behavior the fixture declares (`200` + full `Content-Length`
on 34.9/42.9 GB plain GETs, no `Content-Encoding`, no `ETag`, ranged GETs
answering `206`) — and the guide doubles as the **caritas authoring
template**, the pre-validated form of the `google-drive-v3` port the
follow-up ships in its step 2, exercising the production combination no
existing fixture can carry (`oauth2 authorization_code` +
`authorizeParams` + `download: true` + manual-redirect hop-drain + the
verify budget probe). The cheaper alternative was considered and rejected
— see the axis-set note below.

- `auth: oauth2 authorization_code` (real gdrive shape; the grant is already
  carried by `twitch-user`, so no new auth axis), store domain
  `drive.google.com`, declaring `authorizeParams` (`access_type: offline`,
  `prompt: consent`) so the minted slot holds a refresh token — the
  mint-time precondition for expiry self-heal.
- the guide carries `schemaVersion: 1` — the schema-version hard parse
  gate routes an absent/stale stamp to malformed, so an unversioned
  fixture would fail `all-guides-parse`.
- `filesDownload` and `filesExport` as `restGet` ops with `download: true`
  — the live probe showed the provider serves multi-GB plain GETs, so the
  plain arm handles any size and no chunked op is declared (a chunked-axis
  fixture op joins only if the deferred executor is ever built).
- Co-located mocked-transport test proving, through the real loader +
  executor — its `fetchUrl` mock honors the sink contract (writes the
  response bytes into `opts.sink`, returns `body: ""` with the counted
  `bytes` — no stream channel exists to mock, by design): flagged op + `saveTo` → file written, metadata result;
  flagged op without `saveTo` → structured `HelperError` naming the param;
  a sibling text op on the same guide stays inline.
- `__tests__/axis-coverage.test.ts` updated in the same commit: 15 guides,
  plus the new tripwire assertion (`download` axis: `allOps.some(o =>
  o.download === true)`) — now a legitimate
  guide-driven assertion — and an `authorizeParams` assertion pinning the
  gdrive fixture's declared field (nothing else fails if a later edit
  drops it).

Axis-set note: archive.org's download op is **caritas-only, not a 16th host
fixture** — its `/download/` datanodes serve `206` + `Content-Range` on
ranged GETs, which makes it the generality check for the deferred chunked
executor when a trigger revives it, not new axis coverage today. Its
broader value is live-server diversity (different ETag format, real
cross-domain redirects, credential-free), which only the caritas tier can
provide; adversarial range-loop cases (short chunks, ETag-mismatch 200,
mid-loop 401) would live in the owning fixture's co-located test as mocked
cases if that build happens. A second host download fixture becomes
justified only when the download surface grows a new *declarable* variation
— a new axis, hence a new trigger. The cheaper alternative for carrying
the plain download axis — flagging `download: true` on an existing
fixture's `restGet` op — was considered and rejected: the only factually
grounded candidate is `telegram-bot`, whose real
`/file/bot<token>/<file_path>` endpoint exercises the ≤ 20 MB static-key
shape, not the production `oauth2` combination the axis exists to
certify — a tripwire satisfied by it would be green while the multi-GB
authenticated workload is untested by construction. (`twitch` was also
considered and rejected on reality grounds: the Helix API serves only
JSON metadata for videos and clips — VOD/clip media lives behind
undocumented endpoints no Helix token authorizes — so a `download: true`
op there would have no real provider fact behind it.) **`telegram-bot`
is recorded as the pre-vetted host** for that second fixture if a trigger
ever fires; verify first that `fillPathTemplate` handles a `{file_path}`
token whose value contains `/`.

## Caritas follow-up (the real consumer)

Sequencing is fixed by caritas's own rules — it consumes `pi-lean-host` from
npm as a pinned version, and a devDep bump is a deliberate reviewed PR:

1. Implement + test + **publish** this surface in host.
2. Port `google-drive-v3` into caritas declaring `download: true` on
   `filesExport` and `filesDownload` (replacing the
   `accept: text` + `parse: text` workaround idiom), with the `verified:`
   stamp the caritas repo owns.
3. Bump the pinned devDep in a reviewed PR.
4. Deferred with the executor: add `downloadItemFile`
   (`via: rangeDownload`, `/download/{identifier}/{fileName}`) to the
   existing caritas `internet-archive` recipe — the **generality check for
   the Range loop**, against a server we didn't shape the executor around
   (nginx-style strong ETag for the `If-Range` guard, `206`/`Content-Range`
   on a real cross-domain redirect hop, `video/mpeg` content type,
   credential-free). Probe evidence: `/download/` 302s to a
   `*.ca.archive.org` datanode, which serves `206` + `Content-Range` on a
   ranged GET. It lands only when the deferred trigger fires and the
   executor is built.
5. Nightly live tier (`HOST_INTEGRATION=1`) exercises the download ops
   against real `audio/mp4` / `application/pdf` content types — byte
   accounting validated against real server headers.
   Prerequisites: provisioned `gdrive_client_id` / `gdrive_client_secret`,
   one-time `/api oauth gdrive` consent minted with the guide's
   `authorizeParams` (`access_type=offline`, `prompt=consent` — Google
   issues a refresh token only then; the stored slot then survives past one
   hour through `resolveAccessToken`'s normal lazy refresh), and a small
   fixture file owned by the test account as the download target.

## Code touchpoints

**Staging order, one line:** `authorizeParams` → transport
mode-parameterization (zero-behavior-change) → abort-signal threading →
Layer 1 + Layer 2 + `/api verify` + fixture + docs. The chunked
`rangeDownload` executor and its schema surface sit outside this order
(deferred — see the Deferred list).

| File | Change |
| --- | --- |
| `core/api-guide-types.ts` | `Operation.download?: boolean`; `OAuth2Auth.authorizeParams?: Record<string, string>` (authorization_code-only; mint-time refresh-token availability — v1); the `authorizeParams` built-in-collision predicate + the exported built-in-key constant, beside `oauth2GrantIssue` (shared by `buildAuthorizeUrl` and `validateOAuth2Auth` — the leaf home keeps the parser's import graph unchanged); `RangeConfig` (`chunkSize`) + `via: "rangeDownload"` enum value (**deferred with the executor**) |
| `core/parse-api-guide.ts` | `download` in `OP_ALLOWLIST`; parse validations (restGet-only, exclusive with `parse`/`transform`/`errorPath`, a dead `pagination` block); the `accept` substitution (a `download: true` op with no authored `accept` defaults to `"*/*"` instead of `"json"` — at the parser's default site, where omitted-vs-declared is still known; an explicit `accept` is honored verbatim); `authorizeParams` in `AUTH_ALLOWLISTS` + validations (authorization_code-only, string values, built-in-key collisions rejected via the shared `api-guide-types.ts` predicate — no new import edge). Deferred (with the executor): `range` block allowlist (`RANGE_ALLOWLIST`, the `PAGINATION_ALLOWLISTS` pattern) + placement rule (`range` only on `via: rangeDownload`) + the two-direction allowlist↔parser tripwire the closed-schema invariant requires; `VALID_VIA` gains `"rangeDownload"` and the `"one of: restGet \| paginate"` expected-string (and the tests asserting it) updates with it |
| `core/oauth-flow.ts` | `buildAuthorizeUrl` spreads `authorizeParams` into the authorize URL after the built-ins (`searchParams.set` preserves the base URL's query) and calls the shared collision predicate from `api-guide-types.ts` before building — a colliding key throws first, on every mint path that passes through here (the parser calls the same predicate at authoring time) |
| `__tests__/parse-api-guide.test.ts` | round-trip tripwire restructured to union-of-ops equality coverage (the sorted union of the fixture's ops' keys must equal `OP_ALLOWLIST`): a new fixture op (`restGet` + `download: true`) with the landed assertions extended to it, block comment rewritten for union semantics; the `via: rangeDownload` + `range:` fixture op joins only if the deferred executor's schema ever lands |
| `core/transport.ts` | `FetchOptions.sink?: Writable` (the mode signal — collect vs sink; a caller-supplied writable, never a path — `saveTo` is deliberately **not** a `FetchOptions` field: the transport stays a pure request/response layer, no file surface); `FetchOptions.signal?: AbortSignal` composed with the timeout controller in `singleGet` (`AbortSignal.any`) and passed to undici's `request` — cancellation aborts connect, redirect hops, and the mid-body stream alike, in both modes; the mode threaded into **both** request functions — `singleGet` and `getWithGuardedRedirects` — so collect mode stays byte-identical (collection inside the timer scope) and sink mode's `singleGet` returns after headers (redirect-hop and 429-retry bodies dumped/destroyed); the dispatch condition gains an `opts.sink` term so every sink-mode request rides the manual redirect loop (undici's auto-redirect interceptor cannot drain hops) — and the loop's per-hop `ssrfGuard` check becomes a conditional flag (true when `guardRedirects` or `hasAuth`, evaluated inside the loop) so forcing the loop for sink mode never silently extends the SSRF guard to agent-supplied no-auth downloads: drain and secret-stripping stay unconditional loop behavior, the guard stays scoped to its contract; all four cache arms gated on `!opts.sink` (replacing the `fresh` + `noStore` + 206-backstop scheme); the shared streaming decompress + counting Transform chain lives here as the one choke point both download writers feed through their sinks (fail-closed decode — `gzip`/`x-gzip` via `createGunzip`, `identity`/absent as the no-ops they are, any other `Content-Encoding` a header-time `TransportRefusalError` (`code: "contentEncoding" \| "lengthOverCap"` — the transport's own typed refusal error, defined here and joined to the non-transient deny-list; the download arm maps it to `HelperError`, so no `helpers.ts` import crosses this boundary), pre-body; the counting Transform enforces the executor-supplied effective cap (free-disk-derived — see the transport section's cap bullet) or, when a byte budget is present, the budget itself — a budgeted run skips the Content-Length preflight and does not consult the cap (see the preflight bullet) — and provides the per-chunk count source for the deferred chunked loop); in sink mode `fetchUrl` pipes the final hop's stream through that chain into the sink **after the retry loop has exited, outside its `try`** (the mid-body-terminality placement — a pipe error caught inside the loop's `catch` would be classified `transient` and re-issued into the partially-written sink) and resolves on completion, returning the counted bytes as `FetchResult.bytes?: number` — optional, present only in sink mode, so collect mode's result shape is unchanged (`body: ""`; nothing stream-like crosses the public boundary — every abandoned body is `destroy()`ed by the transport, the stream's sole owner); abort-for-headers-only timeout in sink mode (timer cleared at headers, before the pipe); non-2xx capped excerpt decoded with the negotiated charset (default utf-8 — parity with the inline decode path), `finalUrl` return — no `contentType` field: the download executor derives it from `headers["content-type"]`. The mode-parameterization lands as its own zero-behavior-change commit first (collect-mode path provably unchanged) |
| `core/helpers.ts` | owns the download write layer: opens the run temp and supplies it as the transport's `sink`, then renames on completion — file ownership (temp naming, truncate, rename, abort-unlink) is entirely here, and exactly **two writers** feed the transport's one chain: the plain download arm (per-request temp → rename; abort listener — signal fired → unlink the run temp and rethrow a clean cancelled failure) and the `rangeDownload` loop (**deferred with the executor**; one fd across chunks, per-chunk sinks positioned by truncate-to-N, rename at loop end); the verify byte-budget rides into the chain as a clean-stop input (the counting Transform stops at the budget — a pass signal distinct from the `BodyTooLargeError` effective-cap error). `restGet`: flag routing (skip parse/errorPath/transform by declaration), `saveTo` handling (missing on a download-class call → structured `HelperError` before dispatch — no request observed), JSON-on-download warning, the `TransportRefusalError` → `HelperError` mapping site (one catch in the download arm covering both refusal codes, shared by `api-fetch` and `/api verify`), `RestGetResult` fields — `file?`, `finalUrl?` (the post-redirect final URL, redacted at build through both channels), and a dedicated download-warning field (reusing `transformWarning` would render "⚠ Transform failed:" over a non-transform warning); **`rangeDownload` executor loop** (**deferred with the executor**; Range GETs → positional write per the truncate rule → advance, `If-Range` guard, 200-fallback/fail rules, per-chunk retry, mid-loop `401` → typed `AuthExpiredError` carrying `{tempPath, offset}` — the refresh lives at the resolve-op seam, not here; run-wide effective-cap enforcement on the executor's offset accumulator + the chunk-1 `total > cap` refusal — see the chunked section's Total cap bullet) |
| `core/resolve-op.ts` | thread `saveTo`, the byte-budget verify probe option for `download: true`, and the tool-call abort signal through `ResolveOpOptions`; the post-response transform load (and its no-helper warning) is skipped when the transform will not run — a download-class call or a `saveTo`-overridden call — while the local pre-call helper (`callHelper`, `op.helper === true`) keeps running on download calls (it builds the params the download URL needs; only the post-response transform is skipped); deferred with the executor: the `rangeDownload` dispatch, the first-chunk-only verify option, and the `AuthExpiredError` arm — extract step 3's auth switch into a local `resolveAuth()` closure (footer ordering preserved) and catch the executor's typed `AuthExpiredError` once — re-run the closure, whose `resolveAccessToken` self-heals (time-expired token → refresh under the slot lock → the private `toAccessTokenResult` mapping; `client_credentials` → re-mint), then re-invoke at the carried `{tempPath, offset}` (no `forceRefreshToken` call, no new export from `core/auth.ts`; the refresh does not live in `core/helpers.ts`) |
| `tools/api-fetch.ts` | top-level + nested `saveTo` param (stripped like `fresh`), combo rejection, one-line rendering, `details.file`; the pi abort signal (`_signal`, discarded today) wired into `resolveOpForExecution`; the `via: "restGet"` arm branches on `r.file` before `formatResult` — the file-present side renders the one line and reuses the existing `scrubSecretHeaders` call for `details.headers` (a download result reaching `formatResult` throws on `JSON.stringify(undefined)`); the tool description states that a relative `saveTo` resolves against the pi process's `process.cwd()` at call time (not the agent's own notion of cwd) and that a successful download **overwrites** an existing file at `saveTo` (the `.part`-temp + rename makes a failed run harmless — not a successful one); an explicit `rangeDownload` via arm before the final TypeScript guard (**deferred with the executor**, landing with the enum value it dispatches — until the schema admits `via: rangeDownload` the arm is unreachable; adding the enum value alone would compile silently through the `if/else` dispatch and surface as `Unhandled executor 'rangeDownload'`, which is why arm and value land together) |
| `core/auth.ts` | `SyntheticOAuth2Fields` + `buildSyntheticOAuth2Auth` gain `authorizeParams`, copied into the built auth — covering the three guide-less mint paths; `authorization_code`-only gating joins `oauth2GrantIssue` (extend the issue codes + both callers' message maps) |
| `tools/oauth-mint.ts` | an `authorizeParams` tool param, forwarded into the synthetic auth |
| `core/oauth-command.ts` | an `--authorize-params` flag in the init grammar (+ `initFlagsFromFields` + the wizard's authorization_code prompt), forwarded into the synthetic auth |
| `tools/api-probe.ts` | **no change** — the mint arm is `client_credentials`-only (it hard-codes the grant and refuses mint fields alongside any non-cc grant), so the `authorization_code`-only `authorizeParams` has no surface here; recorded so the omission reads as a decision, not an oversight |
| `tools/api-guide.ts` | `renderGuideDetail` prints a `download:` / `range:` line for download-class ops, stating that the op requires `saveTo` (today it surfaces only `via:` — an agent reading `api-guide` cannot learn an op writes a file or needs `saveTo`) |
| `core/verify-command.ts` | flagged-op temp-download verification (budget-probe write → bytes → delete — bounded bytes per run, no full transfer); `opLine` renders the observed bytes as the download op's pass evidence (e.g. `✓ filesDownload — 13,682,441 bytes (restGet)`); an explicit `rangeDownload` arm in `opLine` (**deferred with the executor** — unreachable until the schema admits `via: rangeDownload`) — its non-`restGet` branch casts the result to `PaginateResult`, so a `rangeDownload` outcome would compile silently and print a mislabeled `✓ … (paginate)` line |
| `api-guides/google-drive/` | new 15th synthetic axis guide + co-located mocked-transport test (the download axis via the plain arm) |
| `__tests__/axis-coverage.test.ts` | 15-guide pin (the `toBe(14)` count assertion and the `toEqual([...AXIS_DIRS].sort())` name equality, plus the header comment's "seventeen guide-driven axes" → eighteen) + `download` axis assertion + an `authorizeParams` assertion pinning the gdrive fixture's declared field |
| `AGENTS.md` | files-list bullets (transport behaviors, verify skip taxonomy stays two categories), deferred list, axis-set count; the "No mutations v1" line ("`via` accepts only `restGet` and `paginate`") stays as-is until the deferred executor lands; the static-key auth bullet's oauth2 sentence notes `authorizeParams` (mint-time refresh-token availability for authorization_code providers that gate it); the closed-schema bullet's allowlist-tripwire sentence ("asserts each allowlist **equals** the keys the parser actually reads, both directions") needs **no edit** — union-of-ops equality keeps "equals" literally true (the union of the round-trip fixture's ops' keys equals the allowlist), so the restructure changes the test, not the ground-truth sentence; the transport bullet's pipeline description gains the `FetchOptions.sink` exception — a caller-supplied writable destination; no stream, file path, or `saveTo` vocabulary crosses the boundary (the bullet's current text — UA, charset, decompression, 429-retry, grant-based cache — never states the layer's purity, so the edit adds the exception rather than replacing a quoted phrase) |
| `CHANGELOG.md` (repo root) | `Unreleased / Added` entry — every feature in this repo lands one |

## Deferred (named triggers, don't build speculatively)

- **The chunked `Range` executor (`via: rangeDownload`)** — fully specified
  above (loop mechanics, five invariants, `If-Range`, write discipline,
  per-chunk retry, mid-loop auth refresh). Two triggers, either firing: a
  real recipe's download endpoint refuses a plain GET at a size the
  workload needs and serves `Range` instead — or a needed download is
  interrupted mid-body in practice at a size where a full restart is
  unacceptable (the plain arm has no resume; on a server whose download
  responses carry no ETag — Drive, per the probe — the resumed transfer
  leans on the stable-total invariant alone, not `If-Range`). Its schema
  surface (`VALID_VIA` value, `range` key,
  `RANGE_ALLOWLIST`, the tripwire fixture op), the `api-fetch`/`opLine`
  dispatch arms, the resolve-op `AuthExpiredError` arm, and its tests land
  together with it; until then a `rangeDownload` declaration keeps failing
  at parse.
- **`paginate` + `saveTo`** (save every page's file) — trigger: a real recipe
  walks a list of downloadable items; that's the agent's loop, not the
  executor's.
- **`api-probe` download support** — probe stays inline-only. Trigger: an
  authoring loop needs to probe a byte endpoint.
- **Layer 3 — the inline sniff** (target shape above) — deferred, not
  built. Trigger: a legacy-idiom (`accept: text` + `parse: { format: text
  }`) or already-verified guide serves binary under 10 MB in practice —
  the residual the authoring loop can't catch, since a JSON-declared byte
  op already fails `/api verify` loudly and the remaining cases are the
  text-idiom hole and post-verify drift.
- **Download decode matrix (`deflate` header-sniff, `br` via
  `createBrotliDecompress`)** — the download arm decodes exactly
  `{absent, identity, gzip, x-gzip}` and
  fails closed on every other `Content-Encoding`. Trigger: a real recipe's
  download endpoint serves `deflate` or `br`.

## Test plan (no external endpoints — mocked transport, plus the existing localhost server harness where stream mechanics need a real socket)

- `transport`: the zero-behavior-change mode-parameterization refactor is
  proved before the download surface: collect-mode responses
  byte-identical to the buffered implementation (incl. the inline
  `deflate` inflate/inflateRaw fallback preserved); each abandoned
  redirect-hop body and each 429-retry body is drained/destroyed in
  sink mode (connection released — no socket leak across a
  redirect-heavy loop), asserted on a **no-auth** redirect chain too —
  sink mode forces the manual loop, so the drain guarantee never rests
  on undici's auto-redirect interceptor; the SSRF scoping split is
  asserted both ways — a no-auth sink-mode download whose redirect chain
  reaches a private/loopback address follows it without
  `SsrfBlockedError` (the guard flag stays off; the drain loop is not
  the guard), while an auth-bearing sink-mode download through the same
  chain still throws `SsrfBlockedError`; abort timer armed for headers only in sink mode
  (no mid-body total-timeout kill) and covering the whole body in collect
  mode (unchanged); an abort signal fired mid-request releases the socket
  in both modes (collect-mode cancellation is observed at the in-flight
  request, not at the timeout); sink-mode requests skip the cache arms via
  the `sink` option — no read, no `If-None-Match` sent on a re-download, no
  304 handling, and no store even on a no-auth 2xx (nothing is collected
  to store); every abandoned body (redirect hop, 429 retry, non-2xx
  excerpt, any error between headers and pipe) is `destroy()`ed by the
  transport; a non-2xx body still decodes as
  the capped (~8 KB) scrubbed excerpt for error rendering, decoded with
  the negotiated charset (default utf-8); in sink mode
  the loop's `try` closes at headers — a mid-body `ECONNRESET`/
  `UND_ERR_SOCKET`, a sink `ENOSPC`, and the verify budget-stop signal
  each surface with **exactly one request observed** (the retry loop
  never re-enters; asserted on the real-socket harness, since
  executor-layer mocks stub `fetchUrl`) while a pre-body 429 still
  retries.
- download-arm writer (executor layer, supplying the run temp as the
  transport's `sink` and renaming on completion — the decompress/count
  chain it feeds lives in the transport): writes decompressed
  bytes to `saveTo` (unique per-run temp + rename observed — not the
  literal `saveTo + ".part"` name); the effective cap is enforced by the
  counting Transform — statfs mocked to a small free-space value →
  `BodyTooLargeError` past the effective cap with the run's temp deleted;
  statfs over-reporting is clamped by `MAX_DOWNLOAD_BYTES`, a throwing
  `statfs` falls back to it, and a computed cap ≤ 0 refuses with the
  disk-pressure `HelperError`; the
  Content-Length preflight (no `Content-Encoding`) refuses at header time
  with the download arm mapping a header-time `TransportRefusalError`
  (`lengthOverCap`) to a structured `HelperError` (fix text asserted)
  and no file on disk, and is skipped when
  `Content-Encoding` is present **or when a byte budget is present** (a
  declared `Content-Length` beyond the cap with a budget set → the probe
  runs and the Transform stops at the budget, never a header-time refusal
  — both directions pinned: with a budget the Transform's stop bound is
  the budget, without one it is the cap); a mid-write `ENOSPC` surfaces as the
  terminal mid-stream failure (temp deleted); mid-stream failure is terminal and
  leaves no temp behind — while a pre-body 429 still retries (the
  exactly-one-request proof of terminality lives in the transport bullet
  below, against the real socket — executor-layer mocks stub `fetchUrl`
  and cannot see the retry loop); an abort mid-body destroys
  the pipeline, unlinks the run temp, and surfaces a clean cancelled
  failure (no rename observed; the pre-existing target file survives); a
  cancel during a 429 backoff sleep is observed at the next attempt (the
  sleep is not preempted); a **pre-existing stale
  temp at the same path is truncated, not appended to** (the
  stale-splice killer); two concurrent runs to the same `saveTo` do not
  interleave (each owns its temp; both complete; last rename wins with a
  complete file); a **304** and a **terminal 3xx with no `Location`**
  throw a structured `HelperError` (`field: "response"`) and write no file
  — asserted as the error itself, not merely as an absent file (the
  explicit 2xx window's fallback arm; `checkResponseStatus`'s `< 400`
  gate passes them silently, so skipping the write alone would fall
  through to a success-shaped `bytes: 0` result); `Content-Encoding` on a download: `deflate`, `br`, and unknown
  values throw `TransportRefusalError` (`contentEncoding`) at header time —
  mapped by the download arm to a structured `HelperError` — before any byte is
  written (no file on disk) while `gzip`, `x-gzip`, `identity`, and absent decode (the decode
  set enumerated, both directions pinned); a download arm whose guide declares no `accept` sends
  `Accept: */*` on the wire while an **explicit** `accept` (including `json`)
  is honored verbatim — both directions pinned, since the substitution lives
  in the parser and a heuristic that treated `json` as omitted on download
  ops would pass the first assertion while overriding author intent
  (write-failure leaves the
  pre-existing target file intact; a declared download op without `saveTo` → structured `HelperError`
  naming the param, asserted **before any request is observed** (the
  pre-dispatch destination check).
- `helpers`/`resolve-op` — `download: true`: flagged op skips
  parse/transform/errorPath, metadata result, `details.file` shape;
  `saveTo` on an undeclared op works; 401 → clean error, no file;
  JSON-body-on-declared-download warning; a `saveTo` call on a
  `transform: true` op loads no transform and emits no no-helper warning
  (the transform will not run) while a `helper: true` local helper still
  builds the call's params; the refusal mapping pinned per
  code (`lengthOverCap` and `contentEncoding` each → its `HelperError`
  with the expected `fix`), so a future refusal code added to the
  transport cannot silently skip the mapping.
- `helpers` — `rangeDownload` loop (**deferred with the executor** — this
  bullet's list is the recorded spec's test list for that future change;
  only its final item, the plain arm's byte-budget probe, stays in v1):
  chunk advance + termination on the
  final `Content-Range` incl. **short chunks** (advance to server `M+1`, not
  the requested end); first-chunk `200` fallback completes the in-flight
  response through the plain arm's sink path (exactly one request
  observed — never a second GET);
  **later-chunk `200` → structured failure, never append and never a
  silent restart**; `If-Range` sent from chunk
  2 onward; a weak (`W/`-prefixed) first-chunk ETag sends **no** `If-Range`
  on any chunk (treated as absent); `Content-Encoding` on a `206` chunk → structured error (a first-chunk `200`+gzip fallback takes the plain arm's gzip rules); a `416` → structured
  error except the first-chunk `Content-Range: bytes */0` empty-file
  success (empty temp written, renamed, `bytes: 0`); a `rangeDownload` call without `saveTo` → structured
  `HelperError` naming the param (destination is mandatory on this mode);
  a mid-chunk failure truncates the failed attempt's
  partial bytes away before retrying from that chunk's offset (the
  retried chunk lands byte-identical, never appended after the partial
  one);
  mid-loop `401` → the executor throws `AuthExpiredError` carrying
  `{tempPath, offset}`, the resolve-op seam re-runs its `resolveAuth()`
  closure once and re-invokes resuming at the confirmed offset in the
  carried temp (for `oauth2` — the time-expired token refreshes through
  `resolveAccessToken`'s normal path, `client_credentials` re-mints; no
  `forceRefreshToken` call, no new export from `core/auth.ts`), immediate
  failure for `static-key`; a second `AuthExpiredError` propagates as the
  op failure — asserted at the resolve-op seam so the refreshed request
  material is provably built by the existing single mapping (no second
  `Authorization`-building site in `helpers.ts`); the five loop invariants: `Content-Range: bytes N-M/*`
  (unknown total) → structured error, a 206 whose `Content-Range` start ≠
  the requested offset → structured error, a non-progressing chunk
  (`M < N`) → structured error — never an infinite loop — a chunk whose
  `M >= total` → structured error (a `bytes 0-999/500` would otherwise
  complete as a truncated file), a chunked-transfer-encoded 206 delivering
  fewer bytes than `M - N + 1` → structured error before the loop advances
  (no silent hole — undici's content-length enforcement cannot catch this),
  and a changed `total` on a later chunk → structured failure, never append;
  an end-of-run `bytesWritten === total` mismatch → structured error; the
  effective cap (the plain arm's statfs-derived bound) enforced on the
  executor's offset accumulator: chunk 1 `total` beyond the effective cap →
  refused before any transfer starts, `nextOffset` beyond it mid-run →
  structured error (a stable lying total like
  `bytes 0-65535/999999999999` passes every invariant and must still be
  bounded — the per-chunk Transform counter resets per attempt, so only the
  accumulator sees the whole run); the run
  temp is byte-correct
  across chunks (every attempt truncates to the chunk's start offset — a
  no-op on first attempts, the splice killer on retries);
  first-chunk-only verify option returns the `Content-Range`
  total without completing the loop; the plain arm's byte-budget probe
  stops cleanly at the budget (a pass signal, never surfaced as
  `BodyTooLargeError`).
- `tools`: `saveTo` accepted and stripped in both positions (and never
  reaches a `passthrough` query string or a helper's params), `paginate`
  combo rejection, the missing-`saveTo` destination error surfaced with
  its `fix:` hint, one-line render; a relative `saveTo` resolves against
  the pi process's `process.cwd()` (asserted, not just documented);
  `finalUrl` on a redirected download is redacted through both channels
  (the Drive → `*.googleusercontent.com` shape); the `r.file` branch renders the one
  line without touching `formatResult` (asserted — a download result in the
  JSON path would throw), and `details.headers` passes through
  `scrubSecretHeaders` (a header echoing a known secret value is dropped).
- `verify-command`: flagged op → budget-probe temp file written, bytes
  recorded, file deleted; budget reached → pass on the probe evidence with
  the observed bounded bytes (no full transfer); a stream ending before the
  budget records its real count; 0-byte 2xx → failure; no leftover temp
  files; the probe stop is a distinct signal from the `BodyTooLargeError`
  effective-cap error; a target whose declared `Content-Length` exceeds the
  effective cap (statfs mocked low / the clamp) still verifies — the
  budgeted run skips the Content-Length preflight, the probe stops at the
  budget, and the op stamps (no permanent unstamp); the byte count renders
  in the `✓` line (opLine's
  pass evidence for a download op); strict threshold intact. (The `rangeDownload` first-chunk
  probe test is deferred with the executor.)
- `parse-api-guide`: `download` accepts/rejects per the rules above (incl. a
  dead `pagination` block or `gatherAllMax` on a download-class op →
  `ParseError`; a
  non-boolean `download` value → `ParseError`); the `accept`
  substitution (a `download: true` op with no authored `accept` parses to
  `accept: "*/*"` — not the `"json"` default; an explicit `accept` on a
  download op is preserved verbatim);
  `authorizeParams`
  accepts/rejects per the rules above (authorization_code-only, string
  values, built-in-key collisions → `ParseError`) and its `AUTH_ALLOWLISTS`
  key joins the existing two-direction allowlist↔parser tripwire; the
  round-trip tripwire restructured to union-of-ops equality — the sorted
  union of the fixture's ops' keys must equal `OP_ALLOWLIST` (a new
  `restGet` op
  carrying `download` lands with Layer 1+2; the
  `rangeDownload`-carrying-`range` op joins only if the deferred executor's
  schema ever lands), landed assertions extended accordingly, all three
  drift directions still failing (new key without a fixture value; dropped
  key; a key the parser stops reading); a `via: rangeDownload` op →
  `ParseError` with the unchanged `"one of: restGet | paginate"`
  expected-string (the executor is deferred; the deferred `range`-block
  tests join its schema if that build happens).
- `oauth-flow` + synthetic mints: the authorize URL carries declared
  `authorizeParams` alongside the built-ins (built-in values unchanged; the
  gdrive pair `access_type=offline` + `prompt=consent` lands verbatim); a
  built-in-colliding key is rejected by the shared `api-guide-types.ts`
  predicate at both call sites — a `ParseError` at parse time and a throw
  in `buildAuthorizeUrl` on every mint path;
  `oauth-mint` / `oauth-command init` accept and forward `authorizeParams`
  (synthetic auth builds with it; `client_credentials` with extras → the
  `oauth2GrantIssue` error message on each surface; the init flag grammar
  round-trips through `initFlagsFromFields`); probe's mint arm surfaces no
  `authorizeParams` param (cc-only arm — asserted absent, so the omission
  cannot silently regress in).
- Axis fixture: `google-drive` guide parses cleanly; co-located
  mocked-transport tests as described above; `axis-coverage` pins 15 guides
  and the download axis.
