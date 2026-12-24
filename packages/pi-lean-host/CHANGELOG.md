# Changelog

## [Unreleased]

## [0.9.0] - 2026-12-24

### New Features

- **Tab completion across `/api`** — typing the command now completes its
  subcommands, verbs, flags, and context-aware names as you type, instead of
  requiring the whole invocation from memory.

### Breaking Changes

- **`/api` grammar follows the shared command layer** — flags take
  `--flag=value` (quote the whole token when a value contains spaces).
  Subcommand words, verbs, and grants are reserved tree-wide, so a matching
  domain is unaddressable; use `--guide=` / `--grant=` instead, and reserved
  words are rejected as secret names. Missing slots, extra words, and
  no-argument misfires refuse. `help` is payload everywhere, while `--help`
  renders help at every tier and outranks payload words, arity, missing slots,
  and flags.
- **`/api oauth` is verb-based** — boolean action flags (`--status`,
  `--refresh`, `--revoke`) and positional selector overloads are replaced by
  `status [<domain>]`, `refresh <domain>`, `revoke <domain>`, `<domain>` (mint),
  or bare `/api oauth`. `--guide=` selects a guide on guide-backed arms;
  `--grant=` only on guide-less `status`/`revoke`. `init` drops `--grant` and
  `--authorize-url` inference: headless callers use a grant leaf
  (`/api oauth init client_credentials|authorization_code <domain> [flags]`),
  while `/api oauth init <domain>` stays the wizard. `--redirect-uri` and
  `--code` are mutually exclusive.

### Added

- **Command completion.** `/api` completes its whole vocabulary — subcommands,
  verbs, flags, and `--help` — plus enumerable word slots from live state:
  helper names for `helpers`, guide domains for `verify`/`delete`, domains then
  secret names for `secrets`, and OAuth2 guide, token-store, or secrets domains
  for the `oauth` arms. The `bootstrap` `<spec>` slot offers no completions.

### Changed

- **The `/api` command surface now runs on
  [`pi-input`](https://github.com/coreyryanhanson/pi-input)** (new regular
  runtime dependency), which owns tokenization, dispatch, completion, help, and
  usage. Help is spec-derived; bare `/api` and `/api bootstrap` print only help,
  with toggle/learn status under `/api status`; refusals come from the router at
  `error` level with `See: <command> --help.` pointers.
- **Data paths follow the pi agent dir** (`--agent-dir` / `PI_CODING_AGENT_DIR`
  relocate secrets, OAuth tokens, and user guides). Data under the default
  `~/.pi/agent/pi-lean-host/` is not migrated — move the directory to keep it.
- **Subcommand keywords and flags are case-sensitive** (`/api ON` refuses).
  Payloads (domains, secret names) remain case-sensitive. No-argument
  subcommands (`on`, `off`, `learn`, `status`) reject trailing tokens.
- **`oauth-mint` cancellation** points at `/api oauth init <domain>` instead of
  a serialized headless command; headless `/api oauth init` teaches the
  same-flags two-call completion.

### Fixed

- **`/api delete <malformed-dir> --guide=<shortName>`** refuses instead of
  ignoring the selector and deleting the whole directory.
- **`/api verify`** reports a missing OAuth2 token once across the op loop
  instead of once per operation.
- **`/api oauth init`** validates auth methods and authorize-params with leaf
  help before provisioning, and its no-pending-flow hint points at the start
  command rather than the wrong entry path.

## [0.8.0] - 2026-12-06

### New Features

- **Byte downloads** — a guide flags a `restGet` op `download: true` and the
  caller passes `saveTo` to stream the response body straight to disk, bounded
  by free disk space rather than RAM; auth resolves through the normal machinery
  so secrets never enter agent context, and the result is metadata only
  (`file: {path, bytes, contentType}`).

### Added

- **First-class byte downloads (`download: true` + `saveTo`)** — a guide flags a
  `restGet` op `download: true` (exclusive with the JSON-shaped surfaces), the
  caller passes `saveTo` (honored on any op; caller intent wins), and the body
  streams straight to disk, bounded by free disk space rather than RAM. Auth
  resolves through the normal machinery, so secrets never enter agent context. A
  failed or cancelled transfer never touches a pre-existing destination, only
  2xx bodies are written, and oversized compressed error bodies render their
  reason. Results are metadata only (`file: {path, bytes, contentType}`);
  `/api verify` proves download ops with a bounded byte-budget probe.
- **OAuth2 `authorizeParams`** — new optional `OAuth2Auth.authorizeParams` map
  (authorization_code-only) spread into the authorize URL after the built-ins,
  for providers that gate refresh tokens behind consent flags (Google's
  `access_type=offline` + `prompt=consent`); without it such slots mint but
  never refresh. Supplied on the guide or at mint time (`oauth-mint` param,
  `/api oauth init --authorize-params` flag + wizard prompt).

### Changed

- **The OAuth authorize URL is now printed in full** — the paste prompt
  previously showed only `origin + path` with the full URL in the OSC 8
  hyperlink target, which terminals like kitty (ctrl-click opens the target)
  can't surface. Both the notify banner and paste-dialog title now show the
  complete URL as text; the OSC 8 hyperlink remains as a self-targeting bonus,
  and the wrap warning now applies everywhere.

### Fixed

- **429 backoff honors the call's timeout contract** — a server-supplied
  `Retry-After` is now clamped at 60s (previously a broken or hostile server
  could demand an hours-long wait that silently blew the call's own timeout),
  and tool-call cancellation preempts the backoff sleep instead of waiting it
  out.

## [0.7.2] - 2026-10-07

### Changed

- Raised the `pi-tool-masking` floor from `^2.0.1` to `^2.1.0`. No code changes;
  no behavior change.

## [0.7.0] - 2026-10-05

### Changed

- **`pi-tool-masking` 2.0.1 migration** — migrated to pi-tool-masking 2.0.1's
  intent-delta toggle gate; same-value toggle repeats become silent no-ops in
  the library. Focus-mode refusals now surface as the friendly "Focus mode
  (allowlist) is active" notify; `/api` command behavior is otherwise unchanged.
  **Ships in the same release window as `pi-tool-masking` 2.0.1**.

## [0.6.0] - 2026-09-16

### Added

- **OAuth paste-prompt recovery** — Esc at the auth-code paste prompt no longer
  discards the flow. It now opens a recovery input: Enter repastes into the
  untouched pending flow, typing a corrected redirect URI restarts the
  authorization (fresh PKCE/state/authorize URL) with every wizard answer
  preserved, and Esc still aborts to the `--code` nudge. Fixes the dead end
  where a wrong redirect URI (never registered at the provider, so no code was
  ever issued) cost the whole wizard redo.

### Changed

- **Organization header on all tool-channel disambiguation menus** — when a
  domain is claimed by multiple guides sharing one `organization:`, the
  `api-learn` and `api-scaffold` menus now show the `(organization: X)` header
  like `api-guide`'s menu already did, giving the agent the same ownership
  signal when picking between sibling recipes. Shared menu/error rendering
  extracted to one helper (no other behavior change).

## [0.5.0] - 2026-09-11

### Added

- **First public release** — the declarative REST API client package.
- **Declarative REST API client** — recipe-based access to REST APIs. A guide is
  one markdown file with YAML frontmatter (`guide.md`) declaring an API's host,
  endpoints, auth, pagination, and response shape; a fixed executor runs the
  declared operation so an API encoded once is reusable forever, not re-derived
  each session. Guides live at
  `~/.pi/agent/pi-lean-host/api-guides/<slug(shortName)>/`: only files placed
  there execute. Ships 7 tools (`api-guide`, `api-fetch`, `api-learn`,
  `api-probe`, `api-scaffold`, `api-store`, `oauth-mint`) and the `/api`
  command. GET-read only: no mutation helper. Declares `pi-lean-portal` as an
  **optional peer dependency** (host-only installs are valid).
- **`/api` toggle, an independent peer of `/web`** — three states (`on`,
  `learn`, `off`); the authoring tools are gated behind `learn`; starts **on**.
  The two toggles compose freely (e.g. `/api on` + `/web off` = pure api-only
  context for batch structured-data pulls), each with its own status-bar glyph.
  Subcommands: `verify` (live-runs a guide's ops and stamps `verified` on
  success, strict threshold, `--force` for human-attested), `delete`, `oauth`,
  `bootstrap`, `secrets`, `helpers`, `status`. State persists via
  `pi-tool-masking`; actuating subcommands are refused while a focus mode is
  active. Persist keys: `toolset-state:pi-lean-dimension.api` / `.api-learn`
  (overridable via the `toolsetDefaults` settings block).
- **Authoring loop** — `api-learn` stages a working copy to `/tmp/pi-lean-host/`
  for template creation and fetched-recipe editing, then mirror-saves a staged
  directory back (deletion-safety gate refuses unconfirmed sibling wipes).
  `api-probe` fetches an exploratory path, summarizes the JSON shape, and emits
  a draft operation block (it suggests, never writes). `api-scaffold` bootstraps
  a starter `verify.json` (sentinel-filled) and/or `helper.ts` stub into the
  same staging dir. `/api verify` runs the ops against the live API.
- **Auth and secrets** — `auth.kind` is a
  `NoneAuth | StaticKeyAuth | OAuth2Auth` union with nested `SecretRef`s
  (`{ secret, prefix?, optional? }`). Secrets persist per-domain at
  `~/.pi/agent/pi-lean-host/secrets/<domain>.json` (mode `0600`), provisioned
  transcript-safely via `/api secrets` (names only, never values). Values are
  resolved and injected in code: they never enter agent context, and are
  scrubbed from error bodies and surfaced headers, with query-param secrets
  redacted on every surfaced URL. OAuth2 covers `client_credentials`
  (auto-mint/refresh) and a headless paste-based auth-code flow; `oauth-mint` is
  the human-in-the-loop mint tool and `api-store` a read-only view of both
  credential stores (metadata only).
- **Execution** — six pagination styles (`offset-limit`, `page`, `nextLink`,
  `cursor`, `resumptionToken`, `tokenBag`) with a `gatherAll` exhaustion walk
  under a per-op ceiling; op-level `errorPath` envelopes fail
  present-only-on-error 200 bodies; `helper.ts` files reshape params pre-call
  (`helper: true`) and a per-op built-in transform runs post-parse
  (`transform: true`; distinct mechanisms, each under a load/call guard). The
  shared transport caches only on an explicit server freshness grant
  (`Cache-Control: max-age` or ETag/304; never a fabricated TTL), and the SSRF
  guard blocks loopback/private/metadata targets on server-supplied pagination
  URLs. The guide schema is closed (unknown keys are parse errors) and
  `schemaVersion`-stamped; a truncated `api-fetch` result spills the full JSON
  to disk for the session.
- **Multi-recipe domains** — a domain may claim multiple guides; `api-guide`
  disambiguates and `api-fetch` resolves ops by name across all matches. Bundled
  `api-guides/` are repo-only test fixtures, not recipes to copy: the
  comprehensive recipe library lives in the separate `Caritas` repo.
