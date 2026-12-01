# AGENTS.md — pi-lean-host (package)

> Declarative HTTP API client leaf of the
> [pi-lean-dimension](../../AGENTS.md) monorepo.
>
> For the suite overview and TypeScript quirks (nodenext `.js` imports,
> `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `isolatedModules`,
> `moduleDetection: force`), see [`../../AGENTS.md`](../../AGENTS.md). For the
> design docs, see [`docs/design/api-helper-escape-valve.md`](docs/design/api-helper-escape-valve.md).
>

## What this package is

- Registers **7 tools**: `api-guide`, `api-fetch`, `api-learn`, `api-probe`,
  `api-scaffold`, `api-store`, `oauth-mint`. `api-probe` is the shape-discovery tool for the
  authoring loop (fetch an exploratory path, summarize the JSON shape, emit a draft
  YAML op block); it never writes the guide. `api-scaffold` is the
  learn-gated bootstrap tool: it writes a starter `verify.json` (with
  `"__FILL_ME__"` sentinels for every unsatisfiable param) and/or a
  commented-out `helper.ts` stub into the `/tmp/pi-lean-host/<slug(shortName)>/`
  staging dir — never the guides dir. Refuse-to-overwrite on existing staged
  siblings; `verify.json` merge is additive (real values preserved, sentinels
  added for newly-unsatisfiable params); at least one of `verify`/`helper`
  must be `true`. `oauth-mint` is the human-in-the-loop mint of the
  agent-driven OAuth2 bootstrap (learn-gated): the agent supplies researched
  params (grant/tokenUrl/authorizeUrl, scopes as `{name, description}` pairs,
  client credentials as **store NAMES**); the tool validates fail-closed,
  prechecks store names, then prompts the human — token-URL confirm first
  (human is the trust root for the secret-bearing endpoint), ✓/○ scopes
  checklist, paste prompt (redirect URL never enters the transcript) — and
  mints/stamps via the existing `mintAuthCodeToken` / `resolveAccessToken`
  machinery. Any cancel throws the two-call `/api oauth init <domain> …
  --code` escape-hatch hint built from the tool's own params. No discovery,
  no guide authoring, no secret provisioning. `api-store` is the
  learn-gated read-only inspection of **both credential stores in one call**
  (replaced `api-probe`'s former `listSecrets` arm — probe is back to pure
  shape discovery): bare call → orphan view (unscoped secret domains +
  token domains with no guide, via the same store-domain seam as minting —
  `resolveProvisionedParentDomain` + `hostnameOf` in `core/auth.ts`);
  with `domain`/`apiHost` → combined per-domain report: provisioned vs
  declared vs gap secret names, token slots rendered from `TokenSlotMeta`
  (issuer, granted scope with an "(assumed)" RFC 6749 §5.1 fallback to the
  requested scopes, expiry, refreshable), and declared-slot gaps ("guide
  declares X via `tokenUrl`: no token minted" — the pointer to `oauth-mint`
  that replaces a trial-and-error 401). Strictly read-only — no
  mint/refresh/revoke surface; those stay human-typed (`/api oauth`) or
  human-consented (`oauth-mint`). Redaction at the collection boundary:
  `accessToken`/`refreshToken` are physically absent from the metadata
  objects, so they can't leak into rendered text **or** structured
  `details` (test-enforced against `details`). Two-layer learn gate, same
  as probe's former `listSecrets` arm: ToolsetSpec masking + runtime
  `isApiLearnEnabled()` re-check.
- Registers the **`/api`** command with
  `on|off|learn|status|helpers|secrets|verify|delete|oauth|bootstrap` subcommands — an
  independent peer toggle that composes freely with portal's `/web`
  (additive-on / filter-off semantics).
  - `/api verify <domain> [guide] [--force]` runs every runnable op of a
    guide against its live API and stamps `verified: today` into the guide's
    frontmatter **only when all runnable ops pass** (skips ≠ failures;
    transform failures are non-blocking). A `requiresAnyOf` op with >1
    supplied member **fans out** — one run per member, isolating that member
    (non-group params carried on every run), so mutually-exclusive peers
    never ride the same request; all runs must pass for the op to count.
    `--force` stamps without any HTTP
    (human-attested escape valve). Strict threshold: any partial/all-fail →
    no stamp. Opt-in params sidecar
    `~/.pi/agent/pi-lean-host/api-guides/<dirName>/verify.json`
    (`{ "<opName>": { "<param>": "<value>" } }`) supplies inputs for ops
    with unsatisfiable params (path `{token}` unless store-filled via
    `secretPathRefs` / required query with no
    default). Runs in **on** mode, not learn-gated, and not refused by the
    focus-mode guard (writes no toolset state). Shares the
    guide-resolution → helper → transform → auth → dispatch sequence with
    `api-fetch` via `core/resolve-op.ts` — one implementation, two call
    sites (don't duplicate it).
  - `/api delete <domain> [guide]` `rm -rf`s a guide directory **and**
    `invalidateCache()`s the per-session guide-store so the next
    `api-guide`/`api-fetch` doesn't see a ghost guide — the load-bearing
    reason this beats `bash rm`. Whole-domain = interactive confirm;
    single-guide (by shortName) = no confirm. Also always-available /
    not focus-guarded. The agent has **no** delete surface: `api-learn`'s
    collision/malformed errors tell it to ask the human to run this.
  - `/api bootstrap oauth <domain> <spec>` — the agent-driven OAuth2
  bootstrap trigger:
  validates args (`<domain> <spec>`, both required, domain first; `oauth` is
  the only mode — an explicit dispatch arm, no registry), auto-enables learn
  when off (`ctx.ui.notify`s the flip; loud fail when the focus-mode guard
  blocks the enable — the command aborts and learn stays off),
  composes the research brief, injects it via
  `pi.sendUserMessage(brief, { deliverAs: "followUp" })`, and exits
  (inject-and-exit — its entire output is one message). Refuses headless
  (the downstream `oauth-mint` prompts need `ctx.hasUI`). The command never
  fetches the spec, mints, or supervises the agent.
  - `/api secrets [domain [name]]` lists/provisions/deletes the per-domain
  secrets store (`core/secrets-store.ts`,
  `~/.pi/agent/pi-lean-host/secrets/<domain>.json`, 0600,
  lazy-mkdir-on-write-only). Names only, never values; headless
  invocation prints direct-file-write instructions; `--help` shows full
  usage + storage format (the bare list shows a one-line hint instead).
  `<domain>` assisted entry is guide-aware: a registered static-key guide
  declaring one secret name prompts its value directly, multiple show a
  picker, and the detail view surfaces declared-vs-stored gaps; `<domain>
  <name>` is the manual escape valve (warns when the name isn't a declared
  secret). `--delete` removes all secrets for a `<domain>` (interactive confirm) or
  a single `<domain> <name>` (no confirm).
  - `/api helpers`, `/api status`, and bare `/api` are read-only — the
    focus-mode guard does not apply to any of them, nor to `secrets`,
    `verify`, or `delete`. `bootstrap` is guarded only when it flips learn
    (scoped inside the handler; learn-already-on proceeds unguarded).
- Manages the **`api` status bar glyph**, shown as `● api` when `/api` is on
  (colored by learn state) and `○ api` when off.
- Declares `pi-lean-portal` as an **optional peer dependency**. Host-only
  installs are valid. When co-installed, host registers a recipe-stripped
  `projectToGuide()` projection with portal's guide provider registry
  (runtime feature-detect — no static portal import) for surfacing in the
  navigation footer.

## Developer commands

There is no host-specific CI script; tests run via the monorepo vitest config
(`packages/*/**/*.test.ts`). Run from the **monorepo root**:

```bash
npm test                                              # all workspace tests, incl. host
npm run test:ci                                       # excludes chromium/firefox/bench; keeps host
npx vitest run packages/pi-lean-host                  # this package only
npx vitest run packages/pi-lean-host/__tests__/tools.test.ts   # one file
```

Host CI is **structural only** — fast, deterministic, no browser, no network.
Host's `api-guides/<domain>/` co-located tests are mocked-transport and
always-on (no env gate). Live-endpoint recipe tests are **not** hosted here;
they live in the [`caritas`](https://github.com/coreyryanhanson/caritas) repo, gated by its own `HOST_INTEGRATION=1`.

## Toggle states & focus-mode guard

`/api` has three states, mirroring portal's browser toggle:

- **on** — `api-guide` + `api-fetch` enabled (`api-learn` + `api-probe` +
  `api-scaffold` + `api-store` + `oauth-mint` off)
- **learn** — on + `api-learn` + `api-probe` + `api-scaffold` + `api-store` +
  `oauth-mint` (authoring mode)
- **off** — all seven disabled

Starts **on**. Defaults are overridable via the `toolsetDefaults` settings tier
read by `pi-tool-masking`. The two `ToolsetSpec`s (defined in `core/api-toggle.ts`):

- `pi-lean-dimension.api` → `api-guide` + `api-fetch`, persistKey
  `toolset-state:pi-lean-dimension.api` (default `true`).
- `pi-lean-dimension.api-learn` → `api-learn` + `api-probe` + `api-scaffold` +
  `api-store` + `oauth-mint`,
  persistKey `toolset-state:pi-lean-dimension.api-learn` (default `false`),
  `requires: ["pi-lean-dimension.api"]` — enabling learn cascades api on;
  disabling api cascades learn off. There is no `host.*` settings block;
credentials live in the per-domain secrets store, not `settings.json`.

**Focus-mode guard:** actuating subcommands (`on`/`off`/`learn`) are refused
while `pi-tool-masking` holds allowlist focus — the library throws
`AllowlistModeError` before any write, and `refuseOnAllowlist` in
`core/api-toggle.ts` catches it **by `err.name`, never `instanceof`**
(the shared registry may hand the toggle a different library copy),
rendering a single warning per command. Read-only subcommands (`status`,
`helpers`, bare `/api`) stay unguarded.

## Key architectural properties

- **Host-only boundary**: zero static imports from `pi-lean-portal` or
  `pi-lean-search`. Enforced by `__tests__/host-only-boundary.test.ts`.
  Portal integration is a runtime feature-detect (`registerPortalProjection()`),
  re-attempted on `session_start` in case host loads before portal.
- **One parser, two call sites**: `parseApiGuide()` validates before write
  (`api-learn`) and before use (loader). Don't add a second parser.
- **Closed schema (key allowlists)**: the schema is closed — every authored
  surface rejects unknown keys with a `ParseError` naming the key + the
  valid set: `PAGINATION_ALLOWLISTS` (per-style, mirrors `AUTH_ALLOWLISTS`),
  `OP_ALLOWLIST`, `GUIDE_ALLOWLIST`, and `RESPONSE_SHAPE_ALLOWLIST`
  (all in `core/parse-api-guide.ts`). A tripwire test asserts each allowlist
  **equals** the keys the parser actually reads (both directions); any
  future field must be added to its surface's allowlist in the same commit.
  Dead declarations are also parse errors: `dateParams` naming a path token
  (normalization runs only in query assembly; `fillPathTemplate` fills path
  tokens raw) and, on paginate ops, a query-injected secret name colliding
  with an effective pagination wire name (`pageParam`/`pageSizeParam`/
  `cursorParam`/`tokenParam`/tokenBag continuation keys, or oauth2
  `paramStyle: query` `access_token`) — the secret spreads last in
  `{ ...pageParams, ...secretParams }`, so pagination silently never
  advances.
- **No mutations v1**: `via` accepts only `restGet` and `paginate`.
- **Error envelopes (`errorPath`)**: op-level optional field naming a path that,
when it resolves to anything other than `undefined` in the parsed 200 body,
fails the page with a structured `HelperError` (message capped, secret-scrubbed,
redacted URL attached). Presence test is `!== undefined`, **not** truthiness —
`null`/`""`/`0`/`false` all fire (opposite of `hasMorePath`); declared-absent is
the not-an-error signal. Honored by both executors via one shared
`checkErrorEnvelope` (`core/helpers.ts`): in `restGet` post-parse pre-transform;
in the `paginate` loop as the **first statement after `parseResponse`** — before
`totalCountPath` extraction and both exhaustion breaks, because error pages often
miss `itemsPath` entirely and a later-placed check exits the walk silently with
`items: []`. The parser rejects every declared-then-dead variant as `ParseError`:
non-string/empty, non-tokenizeable, root (`$`/`.`), and effective response shape
(`parse` override ?? guide-level `responseShape`) `format: "text"`. Presence-only
by design — no value comparison; that's a recorded watch item, don't add it
speculatively.
- **Two distinct transform mechanisms** — do not conflate:
  - **Built-in post-response transform** (gated): an op declares `transform: true`
    to run a named `transform(data, ctx)` export from its `helper.ts` after
    `parseResponse` (`restGet`) or per-item (`paginate`). Graceful by contract —
    a throw is caught per-call and the agent gets the raw data with a warning,
    never a disabled op (`paginate` routes failed items to a `failedItems`
    group; no item dropped). Cannot inspect response headers.
  - **Local user helpers** (`core/local-helpers.ts`): a **pre-call** transform.
    User-authored `helper.ts` lives alongside its guide at
    `~/.pi/agent/pi-lean-host/api-guides/<slug(shortName)>/helper.ts`, loaded on demand
    via dynamic `import()` when an op sets `helper: true`. It receives the
    agent-supplied params and returns the params the executor uses for URL
    templating / query assembly. One helper per guide (routed by the guide's
    directory name, `slug(shortName)` — not the routing domain) is the v1
    contract. A
    load failure or execution throw disables the helper for the rest of the
    session. See `api-helper-escape-valve.md` for the built-in vs local-helper
    classification.
- **Guide folder identity (`slug(shortName)`)**: a
  guide lives at `api-guides/<dirName>/guide.md` where **`dirName` must equal
  `slug(shortName)`**, never the routing `domain`. A divergent folder name — or
  an illegal/unslugable `shortName` (empty or all-symbol) — routes the guide to
  **malformed** and it never loads (enforced in the loader, `parse-api-guide.ts`).
  `api-learn`'s save derives the write target from the guide's own `shortName`
  (self-correcting), but an agent hand-writing a guide must not name the folder
  after the domain or it silently vanishes. `assertSafeDomain` (`path-template.ts`)
  rejects domains that could escape the guides dir via path traversal. A `slug()`
  throw is caught and routed to malformed, never escaped.
- **Multi-recipe domains**: a domain may claim multiple guides (each in its own
  directory, e.g. `internet-archive` + `wayback-availability`, both claiming
  `archive.org`). `buildDomainMap` is
  multi-valued (`Record<string, string[]>`); `api-fetch` resolves the operation
  by name across all matching guides (helper routed by **directory name**, not
  the routing `domain`); `api-guide` shows a disambiguation menu and accepts a
  `guide` selector. Optional `organization:` (catalog grouping) and
  `description:` (disambiguation summary) fields are recipe-slice only.
- **SSRF guard** (`core/ssrf-guard.ts`): blocks loopback, private RFC1918
  ranges, and cloud metadata endpoints on **server-supplied** `nextLink` URLs
  in `paginate` only. Agent-supplied `restGet` URLs are **not** guarded (the
  agent has bash).
- **Static-key auth** (`core/auth.ts` + schema): `auth.kind: static-key`
  realizes `secretRefs` (nested `Record<headerName, SecretRef>` where each
  `SecretRef` is `{ secret, prefix?, optional? }` — store holds the raw
  credential; the ref declares the scheme prefix e.g. `Authorization:
  "Bearer "`, applied at resolution time, and its own availability),
  `secretQueryRefs` (`Record<paramName, SecretRef>`), `secretPathRefs`
  (`Record<pathToken, SecretRef>` — store-backed path-token injection for
  Telegram-class APIs; required-only: parse rejects `prefix`/`optional`/
  non-`\w` names and any D1 collision — in-params, declared-but-unused,
  cross-map shared key with `secretQueryRefs`), plus literal `headers`.
  - **Parser-enforced invariants**: every `secretRefs` value targets a name
    the secrets store would accept; a `secretQueryRefs` param colliding with
    any op's `params` map is an error (as is, on paginate ops only, a
    colliding effective pagination wire name — the guide-level D1 check is
    not extended, so restGet-only guides stay legal); `secretPathRefs`
    collisions and required-only violations are parse errors (see above). (`oauth2`
    parses — see the `GUIDE_SCHEMA_VERSION` section below;
    `validateOAuth2Auth` enforces its grant invariants.) The oauth2 block also
    carries `authorizeParams` (authorization_code-only extra authorize-URL
    parameters — mint-time refresh-token availability; built-in-colliding keys
    are parse errors via a shared predicate `buildAuthorizeUrl` re-checks at
    mint time). The same D1 class
    guards oauth2 `paramStyle: query`: an op (restGet or paginate) declaring
    `access_token` in its `params` map is a parse error on `auth.paramStyle` —
    the injected token spreads last in `{ ...query, ...secretParams }` and
    would silently overwrite the agent's value. Scoped to `paramStyle: query`;
    with the default `bearer-header` the token rides the Authorization header
    and a legit `access_token` query param stays legal. Undeclared caller
    `access_token` on a `passthrough` op is also legal (the passthrough branch
    skips injected secret names).
  - **Injection**: `api-fetch` resolves store secrets via
    `resolveSecretHeaders()` / `resolveSecretQueryParams()` /
    `resolveSecretPathParams()` and injects them in code — the value never
    enters agent context. A missing required secret **fails closed before
    the request** (path refs are always required — an absent token leaves
    `{name}` unfilled); `optional` absent proceeds unauthenticated.
    Path-secret values are dropped from agent-supplied params and never
    leak into the query string or surfaced `params` (D2), every surfaced
    URL is redacted (raw + encoded forms, D3), and path-secret-only guides
    trip the transport's `hasAuth` gate (D4).
  - **Store key is decoupled from routing domain**: `canonicalStoreDomain(guide)
    = guide.domains[0]` (`core/auth.ts`), applied at the `api-fetch` call
    site — so `/api secrets github.com` feeds a guide whether the agent
    routed it as `github.com` or an api-subdomain alias.
  - **`api-probe` store resolution** (no `guide` object): defaults to
    `hostnameOf(apiHost)`, falling back to the longest provisioned parent
    domain (`pro-api.example.dev` → `example.dev`) before
    declaring a secret missing; overridable via an agent-visible `domain`
    param. Store-miss fetches unauthenticated with a prescriptive note
    (names provisioned domains + "pass domain: <one>") — never fail-closed.
  - **Auth forces the SSRF-checked redirect path**: `hasAuth` (any non-accept
    header ∨ injected query secret) sends the call through the transport's
    guarded-redirect path, so auth-bearing calls are SSRF-checked hop-by-hop
    and store-injected headers + `Authorization` are stripped on
    **cross-domain** redirect hops (literal `auth.headers` survive).
  - **Output-channel audit** (don't regress): known secret values are
    scrubbed from 401 error bodies (`checkResponseStatus`) and from
    `details.headers` on auth-bearing `restGet`; query-param secrets are
    injected **below** the agent params map (never into it) and redacted to
    `?param=***` on every surfaced URL (`result.url`, `PaginateResult.urls`
    incl. server-supplied `nextUrl`, and the URL stored on `HelperError.url`).
    Shared `authStatusLine()` footer renders eight metadata-only states on
    both `api-guide` and `api-fetch` — five static-key (no-auth / ok /
    nudge-provision / ok-optional / optional-not-provisioned) plus the
    oauth2 states (no token → nudge `/api oauth` / token expired[, refreshable]
    / ok).
  - **`api-probe` extras**: inline `auth` block (injection fields:
    `secretRefs` / `secretQueryRefs` / `headerPrefixes` / `useTokenStore`, plus
    client-credentials mint-on-demand fields `tokenUrl` + `clientId` [+
    `clientSecret`, `scopes`, `tokenEndpointAuthMethod`] for bootstrapping a
    guide-less authoring loop — the mint stamps the token store and reuses
    `resolveAccessToken`'s cache/refresh/lock machinery) for probing
    auth-gated endpoints; `useTokenStore: true` reads the cached
    OAuth2 access token for the resolved domain from the token store and
    injects `Authorization: Bearer <token>` (absent/expired → a note nudging
    `/api oauth <domain>`, call proceeds unauthenticated — never fail-closed;
    with mint fields present, the miss mints instead of nudging;
    interactive sessions confirm the token URL once before the mint (same
    trust root as `oauth-mint` — decline → probe proceeds unauthenticated;
    headless mints directly, the agent-has-bash posture covers it)).
    Probe is pure shape discovery — for the pre-probe "what credentials
    exist" check, the agent calls `api-store` (learn-gated, both stores).
  - **`api-store`** (learn-gated): read-only combined report over both
    stores — bare call → orphan view (unscoped secret domains + guideless
    token domains, via `resolveProvisionedParentDomain` in `core/auth.ts` —
    the same store-domain seam minting uses); per-domain → provisioned/
    declared/gap secret names + token slots (`TokenSlotMeta`: issuer, scope
    with "(assumed)" fallback, expiry, refreshable) + declared-slot gaps
    ("no token minted" → `oauth-mint`). Metadata only — token/secret values
    never reach the render boundary.
  - **Deferred by design** (don't add): general mutations /
    write gate stay out (transport is GET-only); cookie-login (jar +
    `api-login`) is deferred in full; an OS-keychain at-rest backend
    (`@napi-rs/keyring`) is an additive store-backend upgrade, daemon-gated
    on headless so the `0600` file stays the honest default. No `scopes`
    schema — read-only is enforced structurally (only GET
    `restGet`/`paginate`), scoping is behavioral (provision read-only keys).
- **Byte downloads (`download: true` + `saveTo`)**: a guide flags a `restGet`
  op `download: true` (restGet-only; exclusive with `parse`/`transform`/
  `errorPath`/dead `pagination`/`gatherAllMax`; a download op with no authored
  `accept` parses to `"*/*"` at the parser's default site); the caller passes
  `saveTo` (also honored on any undeclared op — explicit caller intent wins;
  stripped top-level and nested like `fresh`, `paginate`+`saveTo` is an
  explicit error). The executor (`downloadRestGet`, `core/helpers.ts`) owns
  the file: pre-dispatch destination checks, unique per-run
  `<saveTo>.<pid>.<n>.part` temp opened truncate, `renameSync` on completion,
  abort-unlink; a failed transfer never destroys a pre-existing file. The
  transport stays a pure request/response layer: `FetchOptions.sink?: Writable`
  is the only download surface it sees — no stream, file path, or `saveTo`
  vocabulary crosses the boundary. Sink mode forces the manual redirect loop
  (hop-drain discipline; the per-hop SSRF check stays scoped to
  `guardRedirects || hasAuth`), skips all four cache arms (`!opts.sink`),
  arms the abort timer for time-to-headers only (`FetchOptions.signal`,
  threaded end-to-end, composed via `AbortSignal.any`), and pipes the final
  hop's body through the shared decompress/count chain **after the retry
  loop's `try` closes** — mid-body failure is terminal by construction, never
  retried into a partially-written sink. Decode is fail-closed:
  `{absent, identity, gzip, x-gzip}` decode, anything else a header-time
  `TransportRefusalError` (`contentEncoding` | `lengthOverCap`) mapped to a
  structured `HelperError` in the download arm. The cap is the executor's
  statfs-derived free-disk bound (clamped by `MAX_DOWNLOAD_BYTES`; a budget
  replaces both cap and Content-Length preflight on a budgeted run). Result
  is metadata only (`file: {path, bytes, contentType}`, redacted `finalUrl`);
  the status gate is an explicit 2xx window (a 304/terminal-3xx is a named
  failure, not a 0-byte file). `/api verify` proves a download op with a
  byte-budget probe (bounded bytes → count → temp deleted in `finally`) —
  no skip category added.
  - **Deferred by design (named triggers)**: the chunked `via: rangeDownload`
    executor + its schema surface (`range` block, `RANGE_ALLOWLIST`) — a
    full spec lives in `docs/design/api-byte-download.md`, trigger: a real
    recipe's endpoint refuses plain GETs at a needed size and serves `Range`,
    or a mid-body interruption at an unacceptable restart size;
    `paginate` + `saveTo`; `api-probe` download support (probe stays
    inline-only); the Layer 3 inline binary sniff; a `deflate`/`br` download
    decode matrix.
- **Response spill** (`core/response-spill.ts`): when `api-fetch` truncates,
  the full JSON is spilled to disk (max 8 files/session, oldest evicted;
  `cleanupAllSpill()` on `session_shutdown`).

## Files

- `index.ts` — entry. Resets module singletons (`resetToggleModuleState`,
  `resetDisabledHelpers`) on every invocation so `/resume` re-loads are
  idempotent — pi reuses the cached extension factory and re-invokes this
  function with the same module-level state.
- `core/` — `api-guide-types.ts` (recipe schema types, `ParseError`,
  `GATHER_ALL_MAX_FALLBACK`), `parse-api-guide.ts` (the parser +
  `stampFrontmatterField()` + `isStaleSchema()`), `guide-catalog.ts`
  (directory loader `loadApiGuidesFromDir()` + `formatApiGuideCatalog()` +
  `projectToGuide()` + the disambiguation helpers — split out of the parser
  file; the dependency is one-directional: catalog imports parser, never
  the reverse),
  `guide-loader.ts` + `guide-store.ts` (multi-valued domain map,
  `findGuidesByDomain` returns `{ guide, dirName }[]`, `invalidateCache()`),
  `resolve-op.ts` (shared guide→helper→transform→auth→dispatch sequence for
  `api-fetch` + `/api verify` — one implementation, two call sites; threads
  `saveTo`, the verify byte-budget, and the tool-call abort signal; skips the
  post-response transform load on a download-class call while the pre-call
  local helper still runs),
  `guide-picker.ts` (TUI `SelectList` for N-guide `/api verify` + `/api delete`,
  headless falls back to text menu), `helpers.ts` (built-in executor helpers
  + the plain download arm `downloadRestGet` — run temp as the transport's
  `sink`, rename on completion, `TransportRefusalError` → `HelperError`
  mapping shared by `api-fetch` and `/api verify`),
  `local-helpers.ts` (user helper loader), `helpers-command.ts` (`/api helpers`),
  `fs-0600.ts` (shared 0600 JSON writer — `secrets-store.ts` + `oauth-store.ts`),
  `secrets-store.ts` (per-domain secrets store — swappable `SecretStore`
  interface, 0600 file backend, lazy-mkdir-on-write-only, single-key +
  whole-domain delete), `secrets-command.ts` (`/api secrets`),
  `verify-command.ts` (`/api verify` — strict-threshold live verify +
  `verified:` stamp, `--force`, `verify.json` sidecar; download ops verify
  via a bounded byte-budget probe — temp write → bytes → delete in `finally`,
  no full transfer, no new skip category),
  `verify-stamp` logic lives in `parse-api-guide.ts` (`stampFrontmatterField`),
  `delete-command.ts` (`/api delete` — `rm -rf` + `invalidateCache()`),
  `auth.ts` (static-key secret resolution — headers, query params, and
  path tokens via `resolveSecretPathParams` — + shared auth-status footer +
  OAuth2 token resolution: `resolveAccessToken` mint/refresh + per-slot
  lock + skew buffer, `exchangeAuthCode`, `forceRefreshToken`,
  `hasUsableTokenPath`, `revokeAccessToken`), `oauth-store.ts` (per-domain,
  slot-keyed token store — slots `(domain, grant, tokenUrl)` via `slotKey`,
  one `<domain>.json` holding `Record<slot, OAuthToken>` — + pending
  auth-code flow (slot-keyed `<domain>.pending.json`) — 0600 file backend,
  swappable `TokenStore` interface, kept free of any `auth.ts` import),
  `oauth-command.ts` (`/api oauth` — init / mint / `--status` / `--refresh` /
  `--revoke` / `--code <code>` / bare per-slot listing; `--status` +
  `--revoke` also work guide-less on orphaned slots (grant qualifier
  disambiguates 2+ slot domains) — local-only clear, no `revokeUrl`), `oauth-flow.ts` (headless paste-based
  auth-code + PKCE dance: PKCE pair gen, `buildAuthorizeUrl`,
  `parsePastedRedirect` (full redirect URL / bare code, state check,
  `?error=` surfacing), Esc-at-paste recovery input (repaste / corrected-URI
  restart / abort), `mintAuthCodeToken` orchestration, the
  `http://127.0.0.1/callback` redirect convention (RFC 8252 §7.3) —
  host-only, no portal import, no listener, no inbound network surface),
  `transport.ts` (shared fetch pipeline: UA, charset, gzip/deflate
  response decompression, 429-retry, grant-based cache — a 2xx is stored
  only on an explicit server grant (`Cache-Control: max-age` time grant
  or an ETag validator grant; no fabricated TTL fallback), `no-store`
  never stored, `no-cache` revalidate-only, read/revalidate/304 arms
  gated on `!hasAuth` and `!fresh` (fresh still seeds the store) —
  the sanctioned way to reach even WAF'd hosts; plus the sink-mode
  exception: `FetchOptions.sink` (a caller-supplied writable destination —
  no stream, file path, or `saveTo` vocabulary crosses the boundary) and
  `FetchOptions.signal` thread through the same request path, collect mode
  unchanged), `path-template.ts` (path
  templating + the exported `tokenizeJsonPath`, shared by the parser and the
  executor — the parser must never import the executor module),
  `ssrf-guard.ts`, `status-hint.ts` (shared 403 classifier — `serverMessage`
  extracts the server's reason, `isPlanGated` flags plan/subscription
  limitations; one implementation used by both `api-probe` and
  `api-fetch`/`/api verify`), `response-spill.ts`, `api-toggle.ts` (`/api` toggle —
  dispatches all 10 subcommands, incl. the `bootstrap` inject-and-exit arm:
  brief composition + `sendUserMessage` followUp + learn flip + notify),
  `select-picker.ts` (two-column picker + the ✓/○ checklist multi-select),
  `portal-projection.ts`,
  `staging.ts` (shared /tmp staging root for api-learn + api-scaffold drafts).
- `tools/` — `api-guide.ts`, `api-fetch.ts` (incl. the `saveTo` download
  param — top-level + nested, stripped like `fresh`; one-line file render,
  `details.file`; the pi abort signal wired through), `api-learn.ts` (directory-level
  staged-file authoring: `{domain, new: true}` → fresh template; fetch-recipe
  stages `guide.md` + present `helper.ts`/`verify.json` siblings to
  `/tmp/pi-lean-host/<slug(shortName)>/`; save takes a `dir` (staged dir path)
  plus an undescribed `confirmDeletions`, reads every staged file and
  **mirror-saves** it to `~/.pi/agent/pi-lean-host/api-guides/<slug(shortName)>/`
  — the `domain` arg is cosmetic on save, the target is self-keyed by the
  guide's `shortName`. A deletion-safety gate refuses unconfirmed sibling
  wipes (staged sibling absent → doomed; `confirmDeletions: true` re-call
  proceeds); save-time guide↔helper validation refuses a guide declaring
  `helper: true` / `transform: true` without a loadable staged `helper.ts`
  (self-contained, no `core/local-helpers.ts` export)), `api-scaffold.ts`
  (see above), `oauth-mint.ts` (the learn-gated human-in-the-loop mint:
  fail-closed validation → store-name precheck → token-URL confirm → scopes
  checklist → paste prompt → mint/stamp; cancel throws the two-call
  `init … --code` escape-hatch hint), `api-store.ts` (the learn-gated
  read-only both-stores inspection — see the tool bullet above;
  `TokenSlotMeta`/`collectDomainReport`/`collectUnscoped`), `api-probe.ts`, `utils.ts`.
- `__tests__/` — framework structural tests (no network): `smoke`,
  `parse-api-guide`, `guide-catalog` (projectToGuide/slug/loader/catalog/
  frontmatter-stamp — split out of parse-api-guide), `all-guides-parse` (every bundled `guide.md` parses
  cleanly), `tools`, `api-learn-fetch-recipe` (fetch-recipe + entry-point
  split + N-guide disambiguation + file staging + the api-learn write-path
  tests moved out of tools), `helpers`, `local-helpers`,
  `api-toggle`, `api-scaffold`, `api-store` (bare orphan view, per-domain
  combined view, declared-slot gap, learn-gate refusal, redaction asserted
  against `details`, scope "(assumed)" fallback), `api-learn-multi-file` (multi-file staging,
  mirror-save, deletion gate, guide↔helper validation),
  `secrets-store`, `secrets-command`, `auth` (static-key schema/injection/
  output-channel audit/SSRF/footer structural tests), `oauth`
  (client_credentials mint/cache/refresh/scrub), `oauth-flow` (auth-code +
  PKCE: paste-parse (full URL with state / bare code / `?error=`),
  headless `--code` completion, interactive inline prompt, --refresh,
  paste-restart recovery input + title-routed doubles), `query-secrets`
  (query-param-secret injection, output-channel redaction, api-probe inline
  auth / probe inline-auth `domain` override), `portal-projection`, `render-result`,
  `pinned-idioms` (load-bearing parsing idioms pinned as contract: XML `@_`
  attributes / `#text` / namespace-prefix stripping against a canonical Atom
  sample, and the top-level-array `itemsPath: "$"` idiom),
  `response-spill`, `host-only-boundary`, `axis-units` (nextLink/XML/cursor/
  ETag/quoted-bracket-dotted-key/negative-index/numeric-coercion/hasMorePath
  via mocked transport; fixtures in `__tests__/fixtures/axis/`),
  `axis-coverage` (regression tripwire: the synthetic axis-guide set's union
  covers every guide-driven axis — removing an axis guide or dropping an
  axis-exercising op fails it), `schema-version` (hard parse gate on `schemaVersion` —
  stale/absent → malformed), `transform-{restget,paginate,render}`,
  `transport` (A3 Retry-After HTTP-date / exponential-backoff parsing +
  gzip/deflate response decompression — no recipe can reliably force a
  429, so the unit test is the proof — plus the grant-based cache suite:
  no-grant-not-stored matrix, `no-cache` stickiness, 304 grant
  refresh/no-store delete, eviction-race (arrival-order independent),
  fresh-seeding, and the auth/fresh 304-arm gates — and the fetchUrl
  fallbackCharset/guardRedirects suites moved out of helpers),
  `ssrf-guard` (ssrfGuard unit tests: IPv4-mapped-IPv6 bypass + baseline
  blocks — pure function, no server or fixtures),
  `path-secrets` (secretPathRefs executor + resolve-op contract: token
  fill + agent-param drop, query isolation, URL/error redaction, 401
  scrub, fail-closed on missing ref),
  `path-secrets-transport` (path-secret requests skip the cache read,
  write, and 304 arms),
  `transport-sink` (real-socket sink-mode + abort-signal suite: forced
  manual loop, hop/retry-body drain, SSRF-scoping split both ways,
  headers-only timer, cache-arm skips, post-loop terminality),
  `download` (executor-layer download arm: destination checks, temp/rename
  mechanics, status ordering, refusal mapping, cap/budget pass-through,
  accept substitution),
  `api-probe`, `verify-command` (mocked-transport: strict threshold, auth
  precheck, param precheck, `verify.json`, helper-disabled skip),
  `status-hint` (shared 403 classifier: server-message extraction +
  plan-gating detection),
  `verify-stamp` (frontmatter-isolated `verified:` edit, `--force`),
  `delete-command` (ghost-guide cache fix), `oauth-mint` (mocked ctx.ui:
  prompt-order guarantee, both grant arms, store-miss precheck before any
  prompt, cancel → `init … --code` hint, no token material in the success
  summary, checklist picker toggle/Done/Esc), `bootstrap-command`
  (exact `sendUserMessage` args, brief contents, learn flip + notify-only-on-flip,
  focus-guard fail, usage errors, headless refusal), `guide-picker` (TUI gate + row
  mapping), `oauth-command` (init wizard + headless flag grammar,
  `--redirect-uri`, guide-less `--status`/`--revoke`), `ship-manifest`
  (tarball coverage + asserts `api-guides/` is excluded from the npm
  tarball). Fixtures: `__tests__/fixtures/{axis,mediawiki,oai}/`.

## api-guides/ — synthetic axis guides (framework fixtures)

`api-guides/<domain>/` holds the **synthetic axis-guide set** — minimal
coverage fixtures that keep every guide-driven framework axis exercised
inside host. They are **framework fixtures, not real recipes**: no
`verified:` date, no live endpoints, and every co-located test runs against
**mocked transport** (always-on, no env gate). This is what lets host stay
"green by construction" — the framework is still proved without the real
recipe library. Like all of `api-guides/`, they're excluded from the npm
tarball (repo-only); the tests read them from disk.

The membership is set by the axis-set audit (its matrix is encoded in
`__tests__/axis-coverage.test.ts`). That test is the regression tripwire
that pins the set: the kept union must cover every axis and the guide count
must match (15 guides, auth kinds `none` + `static-key` + `oauth2`).
Co-located mocked-transport tests live only for
axes **not** consolidated into `__tests__/axis-units.test.ts` (local-helper,
transform, static-key-auth, multi-recipe-domains, resumptionToken, tokenBag,
path-secret-auth [`telegram-bot`], oauth2, dotted-key [`frost-sensorthings`], numeric-cursor
[`wikidata-search`], derived-id negative-index cursor [`inaturalist`],
boolean hasMorePath [`stripe`], error-envelope [`dnb`],
download [`google-drive`]). The `oauth2` axis is carried by the sibling pair `twitch`
(client_credentials — auto-mint, Bearer + `Client-Id` `secretRefs` merge,
no-refresh re-mint) + `twitch-user` (authorization_code — fail-closed
`oauth_token_missing`, multi-grant slot coexistence) on the shared
`twitch.tv` store domain: compressed twins of the live-verified caritas
recipes, grounded in real provider facts but never fetched live. The
`path-secret-auth` axis is carried by `telegram-bot` (store-backed
`secretPathRefs` on `telegram.org` — compressed twin of the caritas
Telegram recipe, same grounding). The `download` axis is carried by
`google-drive` (oauth2 authorization_code + `authorizeParams` +
`download: true` — the production combination, probe-verified against the
real Drive wire behavior; the caritas authoring template).
No `_shared/`, `WAF-NOTES.md`, or `CONTRIBUTING.md` remain here — those moved
to caritas along with the real recipes.

The inline `api-learn({domain, new: true})` placeholder skeleton (a
fail-closed starter template — only `domains` real, other fields `<placeholder>`)
stays in host as a self-contained authoring aid, separate from the full
reference recipes in caritas.

For the **comprehensive recipe library** (real endpoints, live tests, per-recipe
`verified:`-date drift disclaimer), see the
[`caritas`](https://github.com/coreyryanhanson/caritas) repo. It owns the drift
disclaimer; host ships only the synthetic axis fixtures.

### Guide schema versioning

`core/api-guide-types.ts` exports `GUIDE_SCHEMA_VERSION` (currently `1`).
`schemaVersion` is **breaking-change detection**: `api-learn` stamps it
on save (each guide records its authoring vintage — stamp-before-validate,
so a hand-written recipe without the line still saves), absent-on-read
defaults to `0` (the floor, not current), and a stale guide (`schemaVersion
< current`, including absent/malformed → floor `0`) **fails to parse and
routes to malformed**. The
refusal's `fix` names the on-disk path (or "this guide" on bare parses),
the current version, and the migration doc
(`docs/migration-v1.md`, shipped in the npm tarball); the loader emits a
one-time banner framing the stale-schema malformed warnings before the
first one. Forward-stamped guides (`> current`) still parse. Proved by
`__tests__/schema-version.test.ts`; the upgrade path is the agent hand-fix
loop (re-stamp + apply the migration doc's breaking changes, then
/reload) or `/api delete` + re-author — stale guides can't be re-saved
over (the overwrite guard parses the existing file and refuses).

**v1 (0.5.0) — the auth-type reshape:** `AuthConfig` became the
`NoneAuth | StaticKeyAuth | OAuth2Auth` discriminated union with nested
`SecretRef` entries (`{ secret, prefix?, optional? }`). The old top-level
`requires` / `optional` / `headerPrefixes` fields are gone — availability
and prefix now live on each ref. `oauth2` is realized (client_credentials
runtime + `/api oauth`; the auth-code flow is headless paste-based —
authorize URL printed, user consents in their own browser and pastes the
redirect URL back, `redirect_uri` is the `http://127.0.0.1/callback`
convention, RFC 8252 §7.3).

**Reserved seam (do not re-litigate slot-key design):** `tokenKey?: string`
on `OAuth2Auth` — NOT in the schema today. The slot key is
`(storeDomain, grant, tokenUrl)`; `scopes`/`clientId` are deliberately NOT
in the key because same-issuer tokens are shared by design (folding them in
would fragment legitimately shared tokens and orphan probe-minted slots).
The accepted consequence: two sibling guides on one domain with the same
grant + tokenUrl but different `scopes` (or two app registrations —
different `clientId`) collapse into one slot; whoever mints/refreshes first
wins, and refresh doesn't re-send scopes, so the token keeps the first
guide's scope. Mitigated by the mint-time overwrite warning
("overwriting existing token for this slot (previous scope: X)"). **When a
bug report of the form "wrong scope / sibling guide gets the other guide's
token" arrives on one domain + same grant, that is the trigger to add
`tokenKey`** — slot becomes `<grant>__<hash>__<tokenKey>`; additive,
non-breaking, zero file-layout change, tokens re-mint on first use. Likeliest
first consumer: a ROPC `/api login` (account-scoped tokens — a second user on
one instance is a second same-grant slot). Per-op grant override stays out
(an op needing a different grant belongs in a sibling guide).

**Reserved-seam watch items (recognized-trigger discipline):** recognized
shapes to act on with the named additive fix instead of re-deriving —
all doc-only, none buildable speculatively:

- **Request-derived credentials** (HMAC/SigV4/digest-signed GETs — Binance,
  AWS, OAuth 1.0/HathiTrust-class): trigger = a caritas recipe targets a
  signed GET. Lands as a new auth `kind` requiring auth resolution to see
  method + final URL (`resolve-op.ts` step 3 must not entrench
  auth-before-URL ordering further). Full seam note in
  `core/api-guide-types.ts`.
- **Link-header pagination** (GitHub/GitLab/Shopify `Link:` rel=next):
  frozen shape = new `linkHeader` style + `linkRel?: string` through the
  existing nextLink SSRF guard; never a magic value on `nextLinkPath`.
  Seam note in `core/api-guide-types.ts`.
- **Local-helper return contract**: the default export's return stays the
  params record; richer pre-call control (headers, path) = new named
  export (e.g. `buildRequest`), never reserved wrapper keys on the return
  shape. Seam note in `core/local-helpers.ts`.
- **`tokenBag` response-key ≠ request-param name**: trigger = a live API
  where the token read key differs from the param it's echoed into. Fix is
  the additive redesign of `continuationParams` into a map — a reshape of
  the existing `string[]` would break.
- **Per-op auth (`Operation.auth?`)**: trigger = a real mixed-auth need a
  sibling-guide split + `optional` refs can't serve. Pure additive field;
  never re-purpose `auth` into a map-of-profiles (`auths: {name: …}`).
- **Optional path segments**: trigger = variable path depth without op
  duplication. Additive escape `optionalPathParams?: string[]`; would
  otherwise reshape `pathParams: string[]`.
- **Per-op `host?` override** (regional hosts): additive; multi-recipe
  domains + version-prefixed op `path` cover today's cases.

**Bump rule (post-v1):** do not bump unless a guide that used to parse now
fails to parse. Adding an optional field, a new enum value, or relaxing a
constraint is a non-event; removing/renaming a field, deleting a
`via`/`pagination.style` value, or changing a parse-enforced constraint's
meaning — those bump. **A breaking TS-type or YAML-shape change to
`AuthConfig` bumps even when parse behavior relaxes** (the v1 union refactor
is the precedent: it changed how every static-key guide authors its secrets
without changing what parses). Each v2+ bump is one CHANGELOG line.
