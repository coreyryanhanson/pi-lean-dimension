/**
 * API guide recipe schema types — the richer `ApiGuide extends Guide` shape.
 *
 * The projection slice (Guide) lives in guide-loader.ts; this file owns the
 * recipe slice (apiHost, operations, auth, pagination, responseShape) that
 * host consumes internally and never crosses to portal.
 */

import type { Guide } from "./guide-loader.js";

// ═══════════════════════════════════════════════════════════════════
// Constants
// ═══════════════════════════════════════════════════════════════════

/**
 * Global fallback ceiling for `gatherAll` when a guide declares no
 * `gatherAllMax`. Prevents self-DoS against a 100k-item paginator.
 * ponytail: tune per-domain when a real guide hits the ceiling.
 */
export const GATHER_ALL_MAX_FALLBACK = 1000;

/** A download-class call: a declared `download: true` op, or any call with
 *  `saveTo` (explicit caller intent wins — saveTo present ⇒ the download
 *  arm runs and parse/errorPath/transform are skipped for this call).
 *  The one definition used by both resolve-op (transform-load gate) and
 *  the executor (arm dispatch). */
export function isDownloadClass(
	op: Operation,
	saveTo?: string | undefined,
): boolean {
	return op.download === true || saveTo !== undefined;
}

/**
 * The schema version of the guide recipe format. Enforced by the hard gate:
 * a guide whose schemaVersion is stale (< current) fails to parse and routes
 * to malformed (see __tests__/schema-version.test.ts). Absent frontmatter
 * defaults to the semantic 0, so an unversioned guide is treated as pre-v1
 * and refused. Bumped to 1 at the v1 auth-type reshape (0.5.0) — a breaking
 * TS-type + YAML-shape change to `AuthConfig`, not a parse-behavior break.
 */
export const GUIDE_SCHEMA_VERSION = 1 as const;

/** Auth strategies recognized by the schema (the seam). v1 realizes `none`, `static-key`, and `oauth2`. */
export const KNOWN_AUTH_KINDS: ReadonlySet<string> = new Set([
	"none",
	"static-key",
	"oauth2",
]);

export type AuthKind = "none" | "static-key" | "oauth2";

/**
 * A single secret reference — self-contained. Availability is a property of
 * THIS ref (default: required, fail-closed when absent), not a separate
 * roster. `prefix` folds the old top-level `headerPrefixes` inline. Shared by
 * `StaticKeyAuth` and `OAuth2Auth` with the SAME semantics (map key = request
 * header name).
 */
export interface SecretRef {
	/** Store name (provisioned via /api secrets <domain>). */
	secret: string;
	/** Prefix prepended to the stored value at resolution time (e.g. "Bearer "). */
	prefix?: string;
	/** Default false — absent → fail-closed before the request. */
	optional?: boolean;
}

export interface NoneAuth {
	kind: "none";
	/** Extra headers merged into every request (e.g. `X-Api-Key: DEMO_KEY`). */
	headers?: Record<string, string>;
}

export interface StaticKeyAuth {
	kind: "static-key";
	/** Extra headers merged into every request (e.g. `X-Api-Key: DEMO_KEY`). */
	headers?: Record<string, string>;
	/**
	 * Maps request header name → secret ref. Values are injected at fetch
	 * time from the secrets store; the value never enters agent context.
	 */
	secretRefs?: Record<string, SecretRef>;
	/**
	 * Maps query param name → secret ref. Values are injected below the
	 * agent-supplied params map at fetch time (never into it) and redacted
	 * from every surfaced URL. A param name colliding with any operation's
	 * `params` map is a parse error — the agent must not be able to supply a
	 * secretly-injected param.
	 */
	secretQueryRefs?: Record<string, SecretRef>;
	/**
	 * Maps path-token name → secret ref, for APIs that key every method
	 * through the URL path (Telegram-class: `/bot<token>/getUpdates`). Values
	 * fill `{name}` in every operation's path from the secrets store, below
	 * the agent params map, and are redacted from every surfaced URL.
	 * Required-only (parse rejects `optional` — an absent path token fails
	 * closed before the request) and never prefixed (path injection is the
	 * raw value). Parse rejects names the agent could supply or that no op
	 * path uses.
	 */
	secretPathRefs?: Record<string, SecretRef>;
}

export const OAUTH2_GRANTS = [
	"client_credentials",
	"authorization_code",
] as const;
export type OAuth2Grant = (typeof OAUTH2_GRANTS)[number];
/** Boundary decoder: input is unvalidated (guide YAML / CLI flag). */
export function isOAuth2Grant(v: unknown): v is OAuth2Grant {
	return (OAUTH2_GRANTS as readonly unknown[]).includes(v);
}
export type OAuth2ParamStyle = "bearer-header" | "query";
export const OAUTH2_TOKEN_ENDPOINT_AUTH_METHODS = [
	"client_secret_basic",
	"client_secret_post",
	"none",
] as const;
export type OAuth2TokenEndpointAuthMethod =
	(typeof OAUTH2_TOKEN_ENDPOINT_AUTH_METHODS)[number];
export function isOAuth2TokenEndpointAuthMethod(
	v: unknown,
): v is OAuth2TokenEndpointAuthMethod {
	return (OAUTH2_TOKEN_ENDPOINT_AUTH_METHODS as readonly unknown[]).includes(v);
}

/** Why a set of OAuth2 grant fields violates the grant invariants. */
export interface OAuth2GrantIssue {
	code:
		| "noneWithSecret"
		| "ccRequiresSecret"
		| "ccRejectsAuthorizeUrl"
		| "acRequiresAuthorizeUrl"
		| "authorizeParamsOnCc";
}

/**
 * The single statement of the OAuth2 grant-semantics invariants — shared by
 * the guide parser (`validateOAuth2Auth`) and the synthetic-auth builder
 * (`buildSyntheticOAuth2Auth`) so a new grant or invariant edit lands in one
 * place. Enum membership and URL/ref shape stay caller-side (each has its
 * own richer error style); this encodes only the cross-field grant rules.
 * Returns the first violation (precedence: noneWithSecret, then grant rules).
 */
export function oauth2GrantIssue(fields: {
	grant: OAuth2Grant;
	hasClientSecret: boolean;
	authorizeUrl?: string | undefined;
	tokenEndpointAuthMethod?: OAuth2TokenEndpointAuthMethod | undefined;
	authorizeParams?: Record<string, string> | undefined;
}): OAuth2GrantIssue | null {
	const {
		grant,
		hasClientSecret,
		authorizeUrl,
		tokenEndpointAuthMethod,
		authorizeParams,
	} = fields;
	// tokenEndpointAuthMethod: none sends no client credentials (PKCE public
	// clients) — a declared clientSecret alongside it is a contradiction.
	if (tokenEndpointAuthMethod === "none" && hasClientSecret) {
		return { code: "noneWithSecret" };
	}
	if (grant === "client_credentials") {
		if (!hasClientSecret) return { code: "ccRequiresSecret" };
		if (authorizeUrl !== undefined) return { code: "ccRejectsAuthorizeUrl" };
		if (authorizeParams !== undefined)
			return { code: "authorizeParamsOnCc" };
	} else if (authorizeUrl === undefined) {
		return { code: "acRequiresAuthorizeUrl" };
	}
	return null;
}

/**
 * Authorize-URL parameters `buildAuthorizeUrl` sets itself — reserved
 * unconditionally. `scope` is a conditional built-in at the URL builder (set
 * only when the auth declares `scopes`), so a collision rule keyed on
 * "parameters it sets" would admit an `authorizeParams: { scope: … }`
 * override on a scope-less guide and silently set a wire scope the
 * granted-scope bookkeeping never records — hence the unconditional
 * reservation. Shared by the guide parser (authoring-time rejection) and
 * `buildAuthorizeUrl` (mint-time throw on every mint path).
 */
export const OAUTH2_AUTHORIZE_URL_BUILTINS = [
	"response_type",
	"client_id",
	"redirect_uri",
	"scope",
	"state",
	"code_challenge",
	"code_challenge_method",
] as const;

/** The first `authorizeParams` key colliding with a built-in, or null. */
export function authorizeParamsBuiltInCollision(
	authorizeParams: Record<string, string>,
): string | null {
	for (const key of OAUTH2_AUTHORIZE_URL_BUILTINS) {
		if (key in authorizeParams) return key;
	}
	return null;
}

export interface OAuth2Auth {
	kind: "oauth2";
	grant: OAuth2Grant;
	/** Token endpoint (POST — the only non-GET host makes, auth plumbing). */
	tokenUrl: string;
	/**
	 * Client auth at the token endpoint is exactly two named scalars plus a
	 * placement method (`tokenEndpointAuthMethod`) — never an open-ended form
	 * map. Client authentication happens at the token endpoint; request-header
	 * decoration is uniformly `secretRefs` (same semantics as static-key).
	 * Store-resolved values appear ONLY as `SecretRef.secret` — a shippable
	 * recipe bakes in no per-user credentials (each user registers their own
	 * app → own quota, provisioned via /api secrets <domain>).
	 */
	clientId: SecretRef;
	/**
	 * Parser-required for `client_credentials`; absent for `authorization_code`
	 * (PKCE public clients have no secret) — enforced in `validateOAuth2Auth`.
	 */
	clientSecret?: SecretRef;
	/**
	 * Request header name → ref — SAME semantics as static-key (merged
	 * alongside the Bearer token, stripped on cross-domain redirect hops,
	 * scrubbed from output). E.g. Twitch's `Client-Id`. Values resolve from
	 * the secrets store — per-user, never shipped in the guide.
	 */
	secretRefs?: Record<string, SecretRef>;
	/** Static scope list declared in the guide — no runtime picker. */
	scopes?: string[];
	/** Default bearer-header. `query` sends `?access_token=…` (RFC 6750 §2.3). */
	paramStyle?: OAuth2ParamStyle;
	/** How the client authenticates at the token endpoint. Default client_secret_post. */
	tokenEndpointAuthMethod?: OAuth2TokenEndpointAuthMethod;
	/** auth-code only (parser-enforced present iff grant === "authorization_code"). */
	authorizeUrl?: string;
	/**
	 * Extra authorize-URL query parameters (authorization_code-only). Exists
	 * for mint-time refresh-token availability: Google-class providers issue
	 * no refresh token unless the consent requested one (access_type=offline,
	 * prompt=consent). Spread into the authorize URL AFTER the built-ins;
	 * keys colliding with a built-in are rejected (shared predicate).
	 */
	authorizeParams?: Record<string, string>;
	/** Optional revocation endpoint. */
	revokeUrl?: string;
}

export type AuthConfig = NoneAuth | StaticKeyAuth | OAuth2Auth;

// Reserved seam — request-derived credentials (HMAC / SigV4 / digest).
// Binance SIGNED GETs, AWS SigV4, RFC 7616 digest, and OAuth 1.0 (e.g. the
// HathiTrust Data API's HMAC-SHA1-signed read GETs) all require a credential
// COMPUTED FROM a secret plus request context — provably inexpressible with
// `SecretRef`, which is verbatim-plus-prefix only. When a real recipe
// targets one, it lands as a new auth `kind` (or a `derive`-family field on
// `SecretRef`) and will require auth resolution to see method + final URL;
// `resolve-op.ts` step 3 must not assume auth is URL-independent, and must
// not entrench the auth-before-URL ordering further. New enum values are
// non-events under the bump rule, so waiting is free — do not build this
// speculatively.

// Reserved seam — OAuth2 slot key (`tokenKey?: string` on OAuth2Auth, NOT in
// the schema). The slot key is (storeDomain, grant, tokenUrl); scopes and
// clientId are deliberately excluded because same-issuer tokens are shared by
// design. The accepted consequence: sibling guides on one domain with the
// same grant + tokenUrl but different scopes/clientId collapse into one slot
// (first mint wins; refresh never re-sends scopes). Trigger to add it: a bug
// report of the form "wrong scope / sibling guide gets the other guide's
// token" on one domain + same grant. The fix is then `tokenKey` (slot becomes
// `<grant>__<hash>__<tokenKey>`) — additive, non-breaking, tokens re-mint on
// first use. Do not re-litigate the slot-key design; see AGENTS.md.

// ═══════════════════════════════════════════════════════════════════
// Pagination
// ═══════════════════════════════════════════════════════════════════

// Reserved seam — Link-header pagination (GitHub/GitLab/Shopify: the next
// page rides the `Link: <…>; rel="next"` response header; the body never
// contains it). When it lands, the shape is: `PaginationStyle +=
// "linkHeader"` plus a sibling field `linkRel?: string` (default "next"),
// the resolved URL followed through the existing nextLink SSRF-guard path
// (the URL is server-supplied from a header — equally attacker-controllable
// — so the guard MUST key off the new style). Totals-in-header, if wanted,
// is a separate additive `totalCountHeader?: string`. Never overload
// `nextLinkPath` with magic values like "header:Link" — re-meaning an
// existing field is a schema break.

export type PaginationStyle =
	| "offset-limit"
	| "nextLink"
	| "cursor"
	| "page"
	| "resumptionToken"
	| "tokenBag";

export interface PaginationConfig {
	style: PaginationStyle;
	/** JSON path to the items array in each page body. Required for all styles. */
	itemsPath: string;
	/** offset-limit: the row-offset param name; page: the page-number param name. */
	pageParam?: string;
	/** offset-limit / page / cursor: the page-size param name (cursor: optional). */
	pageSizeParam?: string;
	/** offset-limit / page: requested page size; cursor: optional terminal fallback — omitted if nothing resolves. */
	pageSize?: number;
	/**
	 * offset-limit / page: the seed value for the page param — where this
	 * API's index starts (e.g. `base: 1` for 1-based offset APIs). Used only
	 * as the pagination seed; the seed precedence is caller value → `base` →
	 * the param `default` → the style fallback (0 for offset-limit, 1 for
	 * page). Accepted but never read by the non-seeding styles.
	 */
	base?: number;
	/** nextLink: JSON path to the next-page URL. */
	nextLinkPath?: string;
	/** cursor: the cursor query param name. */
	cursorParam?: string;
	/** cursor: JSON path to the next cursor in the body. */
	cursorPath?: string;
	/** resumptionToken: the query param name to echo the opaque token into. */
	tokenParam?: string;
	/** resumptionToken: JSON path to the next token string in the body. */
	tokenPath?: string;
	/**
	 * Style-agnostic JSON path to the server's reported total count, surfaced
	 * as `serverTotal` in PaginateResult / the api-fetch footer. Guides whose
	 * APIs expose a total opt in; guides that don't simply omit it. The first
	 * page that resolves a number wins — earlier pages that miss don't lock it
	 * unset, later pages can still supply it. Supersedes the old resumptionToken-only
	 * `completeListSizePath` (removed pre-release, not aliased).
	 */
	totalCountPath?: string;
	/**
	 * Style-agnostic JSON path to a boolean/numeric "more pages" flag.
	 * Resolved per page after
	 * items are collected: a RESOLVED falsy value (`false`/`0`/`""`/`null`)
	 * stops the walk cleanly; `undefined` (field absent, or the path missed)
	 * never stops — pre-existing exhaustion semantics apply. Plain truthiness,
	 * no string coercion: `"false"` advances (documented contract). Absent →
	 * semantics identical to a guide without the field.
	 */
	hasMorePath?: string;
	/** tokenBag: response keys read from each page and merged into the next request's query params. */
	continuationParams?: string[];
}

// ═══════════════════════════════════════════════════════════════════
// Response shape
// ═══════════════════════════════════════════════════════════════════

export type ResponseFormat = "json" | "xml" | "text";
/** Response charset: "utf-8" (default) or any IANA charset name (e.g. "iso-8859-1"). Used by the transport as a fallback when the response's Content-Type header omits a charset; an explicit header charset always wins. */
export type ResponseCharset = string;

export interface ResponseShape {
	format: ResponseFormat;
	charset: ResponseCharset;
}

// ═══════════════════════════════════════════════════════════════════
// Operations
// ═══════════════════════════════════════════════════════════════════

export type ExecutorVia = "restGet" | "paginate";
export type AcceptType = string;

/** Multi-value query-param serialization styles (`listStyle`). */
export const LIST_STYLES = ["comma", "repeat", "bracket"] as const;
export type ListStyle = (typeof LIST_STYLES)[number];
/** Boundary decoder: input is unvalidated (guide YAML). */
export function isListStyle(v: unknown): v is ListStyle {
	return (LIST_STYLES as readonly unknown[]).includes(v);
}

export interface QueryParamSpec {
	required?: boolean;
	default?: unknown;
	/** Human-readable hint surfaced to the model via api-guide (format, semantics). */
	description?: string;
	/**
	 * Multi-value serialization style. Absent = single-valued (today's
	 * behavior; an array value is a runtime error). `comma` joins the array
	 * with `,` (one pair), `repeat` fans out one pair per element under the
	 * declared name, `bracket` fans out with the wire key dressed `+ "[]"`
	 * (`id[]=a&id[]=b`). Scalar values ignore it entirely. Parser-validated;
	 * the runtime serializer enforces the same rules.
	 */
	listStyle?: ListStyle;
}

export type DateParamFormat = "iso8601" | "yyyymmdd" | "yyyy-mm-dd";

export interface Operation {
	name: string;
	via: ExecutorVia;
	/** Relative path; `{token}` = inferred path param. */
	path: string;
	/** Request-side Accept header (json|xml|any media-type string). */
	accept: AcceptType;
	/** Query params; path params are inferred from `{token}` in `path`. */
	params: Record<string, QueryParamSpec>;
	/** Path-param names inferred from `{token}` tokens in `path`. */
	pathParams: string[];
	/**
	 * Docs-only descriptions for path-param tokens, declared as
	 * `params.<token>.description` in the recipe. Never sent as query params —
	 * the token is filled from `{token}` in `path` at call time. Surfaced to
	 * the model via api-guide only.
	 */
	pathParamDocs?: Record<string, string>;
	/**
	 * At-least-one-of constraint: at least one of these param names must be
	 * supplied. Members may not be `required: true` nor carry a `default`
	 * (both parser-enforced) — a default would fire alongside a
	 * caller-supplied sibling and a `required` flag would defeat the group.
	 * Semantics are at-least-one-of with all supplied members sent — members
	 * may combine freely (Twitch `/helix/users` accepts `id` AND `login`
	 * together); they are NOT mutually exclusive. One group per op (v1); a
	 * multi-group upgrade lands only as a new sibling key
	 * (`requiresAnyOfGroups?: string[][]`, AND semantics over groups, each
	 * group at-least-one-of) — never as a union on this field, which would
	 * re-mean it.
	 */
	requiresAnyOf?: string[];
	/**
	 * Whether this operation uses the domain's local helper (coarse, pre-call).
	 * A `true` value means call `<guidesDir>/<domain>/helper.ts` for this op.
	 */
	helper?: boolean;
	/**
	 * Whether this operation post-processes the parsed response with the
	 * domain's local helper `transform` export (post-response). A `true`
	 * value means call `<guidesDir>/<domain>/helper.ts`'s named `transform`.
	 *
	 * Frozen contract: on `via: paginate` the transform is PER-ITEM, by
	 * documented contract in both executors and the escape-valve doc. A
	 * whole-envelope transform (e.g. an OpenAlex `{meta, results}` page) must
	 * land as a NEW field (`transformPage?: boolean`) — never by changing
	 * what `transform` receives on paginate ops, which would be a
	 * behavior-level re-meaning no published guide could take back cheaply.
	 */
	transform?: boolean;
	/** Op-level responseShape override. */
	parse?: ResponseShape;
	/**
	 * JSON path to a present-only-on-error envelope element inside a 200 body.
	 * After `parseResponse`, a resolution that is anything other than
	 * `undefined` fails the call with a structured HelperError — presence is
	 * the signal (`!== undefined`, not truthiness: `null`/`""`/`0`/`false`
	 * all count as present). Declared-absent is the API's not-an-error signal.
	 * Parse-time guards: non-empty string, tokenizeable, non-empty
	 * tokenization, and an effective response shape that is not `text`.
	 */
	errorPath?: string;
	/** Op-level pagination override (for `via: paginate`). */
	pagination?: PaginationConfig;
	/** Param names → target date format. Applied in buildQueryParams before serialization. */
	dateParams?: Record<string, DateParamFormat>;
	/** Op-level gatherAll ceiling override. */
	gatherAllMax?: number;
	/**
	 * Forward caller-supplied params not declared in `params` onto the query
	 * string as-is. For APIs with an open param surface (Infogami
	 * `/query.json`, CKAN, OAI-PMH) where the caller supplies type-specific
	 * keys at query time. Default false: closed contract — extras are
	 * dropped so the agent gets a predictable request, not a silent miss.
	 */
	passthrough?: boolean;
	/**
	 * Declares "this op returns a byte stream, not data." Legal only on
	 * `restGet` ops and mutually exclusive with `parse`, `transform: true`,
	 * `errorPath`, an op-level `pagination` block, and `gatherAllMax` (all
	 * parser-enforced) — the download executor skips that machinery by
	 * declaration. A flagged op routes through the download arm: the body is
	 * streamed to the caller's `saveTo` path and the result is file metadata
	 * (`file: { path, bytes, contentType }`), never an inline body.
	 */
	download?: boolean;
}

// ═══════════════════════════════════════════════════════════════════
// ApiGuide
// ═══════════════════════════════════════════════════════════════════

/**
 * Full API guide — recipe slice + projection slice. Host owns this type;
 * portal never imports it. The projection (`projectToGuide`) strips the
 * recipe fields and hands portal a plain `Guide`.
 */
export interface ApiGuide extends Guide {
	kind: "api";
	/**
	 * Recipe schema version (enforced by the hard gate — see
	 * GUIDE_SCHEMA_VERSION). Parsed from frontmatter `schemaVersion:`; an
	 * absent/malformed value parses as the floor 0, which the gate refuses
	 * as stale.
	 */
	schemaVersion?: number;
	/** Execution root: scheme + host + base path; version prefix lives here. */
	apiHost: string;
	/** Drift signal; defaulted not enforced. */
	verified: string;
	/** Optional canonical API documentation URL; surfaced to the model in api-guide. */
	docs?: string;
	/**
	 * Optional org identity across guides (catalog grouping + disambiguation).
	 * Routing-independent — never enters api-guide/api-fetch resolution (both
	 * route on `domains:`). Convention: the org's primary registrable domain.
	 * Not projected to portal (Guide has no such field).
	 */
	organization?: string;
	/**
	 * Optional one-line summary of what the API is for. Primary signal in the
	 * multi-guide disambiguation menu. Parser rejects newlines (structural);
	 * the ≤200-char cap is enforced on the api-learn write path only.
	 * Not projected to portal (Guide has no such field).
	 */
	description?: string;
	/** Per-guide gatherAll ceiling; falls back to GATHER_ALL_MAX_FALLBACK. */
	gatherAllMax: number;
	auth: AuthConfig;
	/** Top-level pagination default; operations may override. */
	pagination?: PaginationConfig;
	/** Top-level responseShape default; operations may override. */
	responseShape: ResponseShape;
	operations: Operation[];
}

// ═══════════════════════════════════════════════════════════════════
// Parse error + result
// ═══════════════════════════════════════════════════════════════════

export interface ParseError {
	/** On-disk path (load-time) or omitted (write-time). */
	file?: string;
	/** Dotted path to the failing field, e.g. "operations[1].path". */
	field: string;
	/** One-line shape description. */
	expected: string;
	/** What was actually there. */
	found: string;
	/** The failing block verbatim, for context. */
	snippet?: string;
	/** The minimal correction, when the validator can suggest one. */
	fix?: string;
}

export type ParseApiGuideResult =
	| { ok: true; guide: ApiGuide }
	| { ok: false; error: ParseError };

export interface ParseApiGuideOptions {
	/** On-disk path (load-time) — included in ParseError.file. */
	file?: string;
	/** Filename without extension — used for the shortName default. */
	filename?: string;
}

export interface MalformedGuide {
	file: string;
	filename: string;
	error: ParseError;
}

export interface LoadedApiGuides {
	guides: Record<string, ApiGuide>;
	malformed: MalformedGuide[];
}

/**
 * Warning channel for load-time diagnostics — `ctx.ui.notify` when the
 * caller has a UI context, else `console.warn`. The loader defaults to
 * `console.warn` so pure call sites (and tests) stay unchanged; the
 * `session_start` handler passes `ctx.ui.notify` so the schema-gate banner
 * and per-guide warnings render through the Text component (wraps long
 * lines, honors newlines) instead of raw stderr (truncates + merges with
 * the status bar).
 */
export type NotifyFn = (
	message: string,
	type?: "info" | "warning" | "error",
) => void;

// `Guide` (the projection-slice base type) is imported above and extended by
// `ApiGuide`; consumers import it directly from ./guide-loader.js when needed.
