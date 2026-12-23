# AGENTS.md — pi-lean-host (package)

> Declarative HTTP API client leaf of the [pi-lean-dimension](../../AGENTS.md)
> monorepo.
>
> Suite overview and TypeScript quirks (nodenext `.js` imports,
> `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `isolatedModules`,
> `moduleDetection: force`) live in [`../../AGENTS.md`](../../AGENTS.md). Design
> docs:
> [`docs/design/api-helper-escape-valve.md`](docs/design/api-helper-escape-valve.md)
> (built-in vs local-helper classification),
> [`docs/authoring.md`](docs/authoring.md),
> [`docs/migration-v1.md`](docs/migration-v1.md).

## What this package is

Registers the host tools, the `/api` command, and the `api` status bar glyph
(`● api` when on, colored by learn state; `○ api` when off).

**`on` toolset:** `api-guide` (catalog browse; multi-recipe disambiguation menu
and `guide` selector) and `api-fetch` (dispatch via `core/resolve-op.ts`, incl.
the `saveTo` download param).

**`learn`-gated tools** (`ToolsetSpec` masking plus a runtime
`isApiLearnEnabled()` re-check — two layers):

- `api-learn` — stages a guide (fresh template or fetch-recipe) to
  `/tmp/pi-lean-host/<slug(shortName)>/`; a save call
  (`api-learn({ domain, dir })`) then **mirror-saves** every staged file to
  `<agent dir>/pi-lean-host/api-guides/<slug(shortName)>/` — `domain` is
  cosmetic on save, the target is self-keyed by `shortName`. Refuses an
  unconfirmed sibling wipe (`confirmDeletions`, undescribed by design) and a
  `helper`/`transform` guide with no staged `helper.ts` (self-contained
  validation — no `core/local-helpers.ts` export).
- `api-probe` — shape discovery; never writes a guide.
- `api-scaffold` — starter `verify.json` (`"__FILL_ME__"` sentinels) /
  `helper.ts` stub, staging dir only; additive merge; ≥1 of `verify`/`helper`.
- `api-store` — both stores in one call: a bare call shows orphans via the
  minting seam (`resolveProvisionedParentDomain` + `hostnameOf`); with a domain,
  provisioned-vs-declared gaps + `TokenSlotMeta`. Read-only. Redaction sits at
  the collection boundary: `accessToken`/`refreshToken` are absent from the
  objects, so they cannot leak into text **or** `details` (test-enforced).
- `oauth-mint` — prompts (token URL confirmed first; the human is the trust
  root), scopes checklist, paste prompt, then `mintAuthCodeToken` /
  `resolveAccessToken`. A cancel points at the interactive
  `/api oauth init <domain>` wizard (a re-call starts a fresh authorization).

**`/api` subcommands:**
`on|off|learn|status|helpers|secrets|verify|delete|oauth|bootstrap`.

The guide short-name selector stays case-insensitive and the guide-domain lookup
stays exact (`guide-catalog.ts`, `guide-store.ts`).

Command routing, help and refusals are spec-driven (`core/api-spec.ts`). Flag
values use the `--flag=value` form only (space-separated values are refused;
quote the whole token when a value contains spaces), and the spec vocabulary
(`on`, `off`, `learn`, `status`, `helpers`, `secrets`, `verify`, `delete`,
`oauth`, `bootstrap`, `init`, `refresh`, `revoke`, `client_credentials`,
`authorization_code`) is tree-wide reserved — a positional domain matching one
refuses as `reserved` (selectors go through `--guide=` / `--grant=`), and
reserved words and `--`-prefixed flag tokens are rejected as secret names at
provisioning and guide-parse boundaries so every stored secret stays
addressable.

- `verify <domain> [--guide=<shortName>] [--force]` — runs every runnable op
  against the live API and stamps `verified: today` into frontmatter **only when
  all runnable ops pass** (skips ≠ failures; transform failures are
  non-blocking). A `requiresAnyOf` op with >1 supplied member **fans out** — one
  run per member, isolating that member (non-group params carried on every run),
  all runs must pass for the op to count. `--force` stamps with no HTTP
  (human-attested). An opt-in param sidecar
  `<agent dir>/pi-lean-host/api-guides/<dirName>/verify.json`
  (`{ "<opName>": { "<param>": "<value>" } }`) supplies inputs for ops with
  unsatisfiable params (path `{token}` unless store-filled via `secretPathRefs`,
  or a required query param with no default). Runs in `on` mode — not
  learn-gated, not focus-guarded (writes no toolset state). Shares the
  guide→helper→transform→auth→dispatch sequence with `api-fetch` via
  `core/resolve-op.ts`; don't duplicate it.
- `delete <domain> [--guide=<shortName>]` — `rm -rf`s a guide directory **and**
  `invalidateCache()`s the guide store so the next `api-guide`/`api-fetch`
  doesn't see a ghost. Whole domain = interactive confirm; single guide (by
  shortName) = no confirm. Always available, not focus-guarded. The agent has
  **no** delete surface: `api-learn`'s collision/malformed errors route here.
- `bootstrap oauth <domain> <spec>` — the router requires both word slots
  (`missing` refusal when short; a spec with spaces must be quoted), then
  auto-enables learn when off (`ctx.ui.notify`s the flip; loud abort when the
  focus-mode guard blocks the enable), composes the research brief and injects
  it via `pi.sendUserMessage(brief, { deliverAs: "followUp" })`, then exits. Its
  entire output is that one message — it never fetches the spec, mints, or
  supervises. Refuses headless (the downstream `oauth-mint` prompts need
  `ctx.hasUI`).
- `secrets [domain [secret]]` — the per-domain secrets store
  (`<agent dir>/pi-lean-host/secrets/<domain>.json`, 0600,
  lazy-mkdir-on-write-only). Names only, never values; headless invocation
  prints direct-file-write instructions; `--help` shows usage and the store
  path. Assisted `<domain>` entry is guide-aware: one declared secret prompts
  for the value, several show a picker, and the detail view surfaces
  declared-vs-stored gaps. `<domain> <secret>` is the manual escape valve (warns
  when the name isn't a declared secret). `--delete` removes all secrets for a
  domain (interactive confirm) or a single name (no confirm).
- `oauth` — verbs: `status [<domain>]`, `refresh <domain>`, `revoke <domain>`,
  `<domain>` (mint), `init <domain>` (guide-less wizard) or
  `init client_credentials|authorization_code <domain>` (guide-less headless
  leaves), and bare `/api oauth` (lists token-store domains; `status` without a
  domain does the same). `--guide=<shortName>` picks a guide on every
  guide-backed leaf; `--grant=<qualifier>` is an optional selector on guide-less
  `status`/`revoke` (needed to disambiguate when the domain has 2+ slots), while
  guide-backed calls derive the grant from the guide. `revoke` hits the guide's
  `revokeUrl` when declared, then clears the store either way — an orphaned slot
  has no guide, so that clear is local-only. Shares `oauth-store.ts` +
  `oauth-flow.ts` with `oauth-mint`.
- `helpers`, `status` — read-only inventory and state.

`pi-lean-portal` is an **optional peer dependency**; host-only installs are
valid. When co-installed, host registers a recipe-stripped `projectToGuide()`
projection with portal's guide provider registry (runtime feature-detect, no
static portal import) for the navigation footer.

## Developer commands

There is no host-specific CI script; tests run via the monorepo vitest config
(`packages/*/**/*.test.ts`). Run from the **monorepo root**:

```bash
npm test                                              # all workspace tests, incl. host
npm run test:ci                                       # excludes chromium/firefox/bench; keeps host
npx vitest run packages/pi-lean-host                  # this package only
npx vitest run packages/pi-lean-host/__tests__/tools.test.ts   # one file
```

Host CI is **structural only** — fast, deterministic, no browser, no network,
mocked transport throughout. The `api-guides/<domain>/` co-located tests are
always-on (no env gate). Live-endpoint recipe tests are **not** hosted here;
they live in the [`caritas`](https://github.com/coreyryanhanson/caritas) repo,
gated by its own `HOST_INTEGRATION=1`.

## Toggle states & focus-mode guard

Three states, mirroring portal's browser toggle:

- **on** — `api-guide` + `api-fetch` enabled (`api-learn`, `api-probe`,
  `api-scaffold`, `api-store`, `oauth-mint` off)
- **learn** — on + every learn-gated authoring tool
- **off** — every tool disabled

Starts **on**. Defaults are overridable through the `toolsetDefaults` settings
tier read by `pi-tool-masking`. The `ToolsetSpec`s live in `core/api-toggle.ts`:

- `pi-lean-dimension.api` → `api-guide` + `api-fetch`, persistKey
  `toolset-state:pi-lean-dimension.api` (default `true`).
- `pi-lean-dimension.api-learn` → the learn-gated tools, persistKey
  `toolset-state:pi-lean-dimension.api-learn` (default `false`),
  `requires: ["pi-lean-dimension.api"]` — enabling learn cascades api on;
  disabling api cascades learn off.

There is no `host.*` settings block; credentials live in the per-domain secrets
store, not `settings.json`.

**Focus-mode guard:** actuating subcommands (`on`/`off`/`learn`) are refused
while `pi-tool-masking` holds allowlist focus — the library throws
`AllowlistModeError` before any write, and `refuseOnAllowlist` in
`core/api-command.ts` catches it **by `err.name`, never `instanceof`** (the
shared registry may hand the toggle a different library copy), rendering a
single warning per command. Subcommands that never actuate a toolset (`status`,
`helpers`, `secrets`, `oauth`, `verify`, `delete`) stay unguarded — several of
them write non-toolset state (the secrets/token store, `verified` stamps, guide
directories); `bootstrap` is guarded only when it flips learn (scoped inside its
handler).

## Key architectural properties

- **Host-only boundary**: zero static imports from `pi-lean-portal` or
  `pi-lean-search` (`__tests__/host-only-boundary.test.ts` enforces it). Portal
  integration is the runtime feature-detect above, re-attempted on
  `session_start` in case host loads before portal.
- **One parser, two call sites**: `parseApiGuide()` validates before write
  (`api-learn`) and before use (loader). Don't add a second parser.
- **Pinned parsing idioms** (`__tests__/pinned-idioms.test.ts` pins them as
  contract): XML `@_` attributes, `#text`, and namespace-prefix stripping
  against a canonical Atom sample, plus the top-level-array `itemsPath: "$"`
  idiom. Breaking one is a regression, not a refactor.
- **Closed schema (key allowlists)**: every authored surface rejects unknown
  keys with a `ParseError` naming the key + the valid set —
  `PAGINATION_ALLOWLISTS` (per style, mirrors `AUTH_ALLOWLISTS`),
  `OP_ALLOWLIST`, `GUIDE_ALLOWLIST`, `RESPONSE_SHAPE_ALLOWLIST`, all in
  `core/parse-api-guide.ts`. A tripwire test asserts each allowlist **equals**
  the keys the parser actually reads (both directions), so a new field must be
  added to its surface's allowlist in the same commit. Declared-then-dead fields
  are parse errors too: `dateParams` naming a path token (normalization runs
  only in query assembly), and on paginate ops a query-injected secret colliding
  with an effective pagination wire name
  (`pageParam`/`pageSizeParam`/`cursorParam`/`tokenParam`, tokenBag continuation
  keys, oauth2 `paramStyle: query` `access_token`) — the secret spreads last in
  `{ ...pageParams, ...secretParams }`, so pagination silently never advances.
- **No mutations v1**: `via` accepts only `restGet` and `paginate`.
- **Error envelopes (`errorPath`)**: schema and the `!== undefined` presence
  contract live in `docs/authoring.md` §"Error envelopes". The implementation
  trap is placement: one shared `checkErrorEnvelope` (`core/helpers.ts`), called
  in `restGet` post-parse pre-transform and as the **first statement after
  `parseResponse`** in the `paginate` loop — error pages often miss `itemsPath`,
  and a later check exits the walk silently with `items: []`. Don't add a second
  check or a value comparison.
- **Two distinct transform mechanisms** — do not conflate. `transform: true`
  runs the named `transform(data, ctx)` export post-response (`restGet`) or per
  item (`paginate`, where failures go to a `failedItems` group, dropping
  nothing); a throw is caught per call, so the op is never disabled. A local
  user helper (`core/local-helpers.ts`) is **pre-call**: `helper: true` loads
  `helper.ts` beside the guide and receives/returns the param map before
  templating. One helper per guide, routed by directory name
  (`slug(shortName)`), not the routing domain; a load failure or throw disables
  it for the session. Contracts in `docs/authoring.md` §"Local user helpers".
- **Guide folder identity**: a guide lives at `api-guides/<dirName>/guide.md`
  where **`dirName` must equal `slug(shortName)`**, never the routing `domain`.
  A divergent folder name — or an illegal/unslugable `shortName` (empty or
  all-symbol) — routes the guide to **malformed** and it never loads.
  `api-learn`'s save derives the target from the guide's own `shortName`
  (self-correcting), but an agent hand-writing a guide that names the folder
  after the domain watches it vanish silently. `assertSafeDomain`
  (`path-template.ts`) rejects domains that could escape the guides dir via path
  traversal; a `slug()` throw is caught and routed to malformed.
- **Multi-recipe domains**: a domain may claim several guides, each in its own
  directory (e.g. `internet-archive` + `wayback-availability`, both claiming
  `archive.org`). `buildDomainMap` is multi-valued (`Record<string, string[]>`);
  `api-fetch` resolves the operation by name across all matching guides (helper
  still routed by directory name); `api-guide` shows a disambiguation menu and
  accepts a `guide` selector. `organization:` (catalog grouping) and
  `description:` (disambiguation summary) are recipe-slice only.
- **Transport cache** (`core/transport.ts`): a 2xx is stored only on an explicit
  server grant (`Cache-Control: max-age`, or an ETag validator) — never a
  fabricated TTL; `no-store` is never stored, `no-cache` is revalidate-only. The
  read / revalidate / 304 arms are gated on `!hasAuth` and `!fresh` (a fresh
  fetch still seeds the store), so an auth-bearing or fresh call never serves or
  refreshes from cache. Collect mode handles UA/charset, gzip/deflate response
  decompression, and 429 retry (Retry-After HTTP-date or exponential backoff).
- **SSRF guard** (`core/ssrf-guard.ts`): blocks loopback, private RFC1918
  ranges, and cloud metadata endpoints on **server-supplied** `nextLink` URLs in
  `paginate` only. Agent-supplied `restGet` URLs are **not** guarded (the agent
  has bash).
- **Static-key auth** (`core/auth.ts` + schema): ref shapes, prefix/optional
  semantics, and the parse-enforced collision rules live in `docs/authoring.md`
  §"Static-key auth in the guide". The implementation seams:
  - **Parser-enforced invariants**: the oauth2 `authorizeParams` reservation is
    a single shared predicate, re-checked by `buildAuthorizeUrl` at mint time,
    so a minted URL cannot bypass the parse-time rejection.
  - **Injection**: `resolveSecretHeaders()` / `resolveSecretQueryParams()` /
    `resolveSecretPathParams()` inject in code, so the value never enters agent
    context; a missing required secret fails closed before the request.
    Path-secret-only guides trip the transport's `hasAuth` gate.
  - **Store key is decoupled from routing domain**:
    `canonicalStoreDomain(guide) = guide.domains[0]`, applied at the `api-fetch`
    call site — so `/api secrets github.com` feeds a guide whether the agent
    routed it as `github.com` or an api-subdomain alias.
  - **Auth forces the SSRF-checked redirect path**: `hasAuth` (any non-accept
    header ∨ injected query secret) sends the call through the transport's
    guarded-redirect path, so auth-bearing calls are SSRF-checked hop-by-hop and
    store-injected headers + `Authorization` are stripped on **cross-domain**
    redirect hops (literal `auth.headers` survive).
  - **Output-channel audit** (don't regress): query-param secrets are injected
    **below** the agent params map (never into it) and redacted to `?param=***`
    on every surfaced URL (`result.url`, `PaginateResult.urls` incl. `nextUrl`,
    `HelperError.url`); 401 bodies and `details.headers` are scrubbed on
    auth-bearing `restGet`. `authStatusLine()` renders metadata-only states on
    both `api-guide` and `api-fetch`.
  - **`api-probe` store resolution** (no `guide` object): `hostnameOf(apiHost)`,
    falling back to the longest provisioned parent domain (`pro-api.example.dev`
    → `example.dev`), overridable via a `domain` param. Probe never fails closed
    — a store miss fetches unauthenticated with a prescriptive note. Its inline
    `auth` block accepts the injection fields (`secretRefs` / `secretQueryRefs`
    / `headerPrefixes` / `useTokenStore`) plus client-credentials mint-on-demand
    (`tokenUrl` + `clientId`[, `clientSecret`, `scopes`,
    `tokenEndpointAuthMethod`]) for a guide-less authoring loop, reusing
    `resolveAccessToken`'s cache/refresh/lock machinery; with
    `useTokenStore: true` an absent/expired token is a nudge, not a failure, and
    with mint fields present the miss mints instead. Interactive sessions
    confirm the token URL once (same trust root as `oauth-mint`); headless mints
    directly.
  - **Deferred by design** (don't add): mutations / a write gate (`via` is
    `restGet`/`paginate` only, transport GET-only); cookie-login; an OS-keychain
    at-rest backend (additive store-backend upgrade, daemon-gated on headless so
    the `0600` file stays the honest default). No `scopes` schema — read-only is
    enforced structurally; scoping is behavioral (provision read-only keys).
- **Byte downloads (`download: true` + `saveTo`)**: schema, exclusivity, and
  `saveTo` semantics in `docs/authoring.md` §"Byte downloads". The traps are the
  boundary and the executor: the transport sees only
  `FetchOptions.sink?: Writable` — no stream, path, or `saveTo` vocabulary
  crosses it — and the file belongs to `downloadRestGet` (`core/helpers.ts`):
  destination checks, an exclusive `<saveTo>.<pid>.<n>.<rand>.part` temp,
  `renameSync` on completion, abort-unlink, so a failed transfer never destroys
  a pre-existing file. Sink mode forces the manual redirect loop, skips every
  cache arm, arms the abort timer for time-to-headers only, and pipes the final
  hop **after the retry loop's `try` closes** — mid-body failure is terminal,
  never retried into a partial sink. Decode is fail-closed:
  `{absent, identity, gzip, x-gzip}` decode, anything else a header-time
  `TransportRefusalError`. The cap is the executor's statfs-derived free-disk
  bound clamped by `MAX_DOWNLOAD_BYTES`. Status gate is an explicit 2xx window
  (a 304 is a named failure, not a 0-byte file); the result is metadata only
  (`file: {path, bytes, contentType}`, redacted `finalUrl`); `/api verify`
  proves a download op with a byte-budget probe — no skip category added.
- **Response spill** (`core/response-spill.ts`): a truncated `api-fetch` spills
  the full JSON to disk (a per-session cap, oldest evicted; `cleanupAllSpill()`
  on `session_shutdown`).

## Files

`index.ts` resets module singletons (`resetToggleModuleState`,
`resetDisabledHelpers`) on every invocation so `/resume` re-loads are idempotent
— pi reuses the cached extension factory and re-invokes it with the same
module-level state.

- `core/` — parser (`parse-api-guide.ts`, `api-guide-types.ts`); catalog +
  loader (`guide-catalog.ts`, `guide-loader.ts`, `guide-store.ts`) — the
  dependency is one-directional, catalog imports parser, never the reverse;
  `resolve-op.ts` (the shared dispatch sequence); executors (`helpers.ts`,
  `local-helpers.ts`, `path-template.ts`) — the parser must never import the
  executor module, which is why `tokenizeJsonPath` lives in `path-template.ts`;
  transport (`transport.ts`, `ssrf-guard.ts`, `status-hint.ts`,
  `response-spill.ts`); auth (`auth.ts`, `secrets-store.ts`, `oauth-store.ts`,
  `oauth-flow.ts`) — `oauth-store.ts` stays free of any `auth.ts` import, and
  both stores sit behind a swappable `SecretStore` / `TokenStore` interface over
  the 0600 file backend; path resolution (`host-paths.ts`) — the single resolver
  every store's directory root goes through; `fs-0600.ts` (the shared 0600 JSON
  writer); `/api` command spec, flag names, reserved vocabulary, completion
  suppliers, and handler composition (`api-spec.ts`, `api-flags.ts`,
  `api-vocabulary.ts`, `api-completions.ts`, `api-command.ts`) — `pi-input` is
  the single source for `/api` routing, help, and refusals, so don't add a
  second hand-rolled parser or help block; `/api` subcommand handlers
  (`*-command.ts`, `oauth-init.ts`, `api-toggle.ts`, `select-picker.ts`,
  `guide-picker.ts`); shared command-boundary validation (`command-args.ts`) and
  init flag parsing (`oauth-init-flags.ts`); `portal-projection.ts`,
  `staging.ts`.
- `tools/` — one file per tool, plus `utils.ts`.
- `__tests__/` — structural tests, no network, mocked transport (`fixtures/`
  holds `axis/`, `mediawiki/`, `oai/`).

## api-guides/ — synthetic axis guides (framework fixtures)

`api-guides/<domain>/` holds the **synthetic axis-guide set** — minimal coverage
fixtures that keep every guide-driven framework axis exercised inside host. They
are **framework fixtures, not real recipes**: no `verified:` date, no live
endpoints, and the co-located tests run against mocked transport (always-on, no
env gate). That is what keeps host green by construction. Like all of
`api-guides/`, they are excluded from the npm tarball (repo-only).

Membership is pinned by `__tests__/axis-coverage.test.ts` — its matrix carries
the guide count and the auth kinds (`none` + `static-key` + `oauth2`), so
removing an axis guide or dropping an axis-exercising op fails it. Co-located
mocked-transport tests exist only for axes **not** consolidated into
`__tests__/axis-units.test.ts`: local-helper, transform, static-key-auth,
multi-recipe-domains, resumptionToken, tokenBag, dotted-key
(`frost-sensorthings`), numeric-cursor (`wikidata-search`), derived-id
negative-index cursor (`inaturalist`), boolean hasMorePath (`stripe`),
error-envelope (`dnb`), download (`google-drive`), path-secret-auth
(`telegram-bot`), oauth2 (`twitch` + `twitch-user`, the shared-store-domain
sibling pair for client_credentials and authorization_code).

Each axis guide is a compressed twin of a live-verified caritas recipe, grounded
in real provider facts but never fetched live. For the comprehensive library
(real endpoints, live tests, per-recipe `verified:`-date drift disclaimer) see
the [`caritas`](https://github.com/coreyryanhanson/caritas) repo. The inline
`api-learn({domain, new: true})` placeholder skeleton (a fail-closed starter —
only `domains` real, other fields `<placeholder>`) stays in host as a
self-contained authoring aid.

### Guide schema versioning

`core/api-guide-types.ts` exports `GUIDE_SCHEMA_VERSION` — read it there, never
from a copy. `schemaVersion` is **breaking-change detection**: `api-learn`
stamps it on save (stamp-before-validate, so a hand-written recipe without the
line still saves), absent-on-read defaults to `0` (the floor, not current), and
a stale guide (`< current`, including absent/malformed → `0`) **fails to parse
and routes to malformed**. The refusal's `fix` names the on-disk path (or "this
guide" on bare parses), the current version, and `docs/migration-v1.md` (shipped
in the npm tarball); the loader emits a one-time banner framing the stale-schema
warnings before the first one. Forward-stamped guides (`> current`) still parse.
Upgrade path: the agent hand-fix loop (re-stamp + apply the migration doc's
breaking changes, then `/reload`) or `/api delete` + re-author. Stale guides
can't be re-saved over — the overwrite guard parses the existing file and
refuses.

v1's headline is the auth reshape: `AuthConfig` is the
`NoneAuth | StaticKeyAuth | OAuth2Auth` union with nested `SecretRef` entries
(`{ secret, prefix?, optional? }`) — top-level `requires` / `optional` /
`headerPrefixes` are gone. Details in `docs/migration-v1.md`; don't re-introduce
the old top-level shape.

**Reserved seam (do not re-litigate slot-key design):** `tokenKey?: string` on
`OAuth2Auth` — NOT in the schema. The slot key is
`(storeDomain, grant, tokenUrl)`; `scopes`/`clientId` are deliberately excluded
because same-issuer tokens are shared by design (the full consequence chain +
the mint-time overwrite warning live in the `api-guide-types.ts` seam note).
**Trigger to add `tokenKey`:** a bug report of "wrong scope / sibling guide gets
the other guide's token" on one domain + same grant → slot becomes
`<grant>__<hash>__<tokenKey>`; additive, non-breaking, tokens re-mint on first
use. Per-op grant override stays out — an op needing a different grant belongs
in a sibling guide.

**Reserved-seam watch items** — recognized shapes to act on with the named
additive fix instead of re-deriving; none buildable speculatively. Where a seam
note exists in code (`api-guide-types.ts`, `local-helpers.ts`) it's the fuller
record.

- **Request-derived credentials** (HMAC/SigV4/digest-signed GETs — Binance, AWS,
  OAuth 1.0/HathiTrust-class): trigger = a caritas recipe targets a signed GET →
  new auth `kind`.
- **Link-header pagination** (GitHub/GitLab/Shopify `Link:` rel=next): trigger =
  a recipe paginates by header → `linkHeader` style through the existing
  nextLink SSRF guard; never a magic value on `nextLinkPath`.
- **Local-helper return contract**: richer pre-call control (headers, path) = a
  new named export (e.g. `buildRequest`), never reserved wrapper keys on the
  return shape.
- **`tokenBag` response-key ≠ request-param name**: trigger = a live API where
  the token read key differs from the param it's echoed into → redesign
  `continuationParams` into a map; reshaping the existing `string[]` breaks.
- **Per-op auth (`Operation.auth?`)**: trigger = a real mixed-auth need a
  sibling-guide split + `optional` refs can't serve → additive `auth?: string`
  per op; never a map-of-profiles (`auths: {name: …}`).
- **Optional path segments**: trigger = variable path depth without op
  duplication → additive `optionalPathParams?: string[]`.
- **Per-op `host?` override** (regional hosts): additive; multi-recipe domains +
  version-prefixed op `path` cover the existing cases.

**Bump rule (post-v1):** don't bump unless a guide that used to parse now fails
to parse. An added optional field, a new enum value, or a relaxed constraint is
a non-event; removing/renaming a field, deleting a `via`/`pagination.style`
value, or changing a parse-enforced constraint's meaning bumps. **A breaking
TS-type or YAML-shape change to `AuthConfig` bumps even when parse behavior
relaxes** (the v1 union refactor is the precedent). Each v2+ bump is one
CHANGELOG line.
