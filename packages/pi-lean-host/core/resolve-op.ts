/**
 * resolveOpForExecution — the shared guide-resolution → helper-call →
 * transform-load → auth-resolution → executor-dispatch sequence used by both
 * `api-fetch` (single op) and `/api verify` (a loop over every op). One
 * implementation, two real call sites — a duplicated copy would drift and
 * ship a known second bug, so the sequence lives here.
 *
 * The caller owns everything around it: guide/op resolution (api-fetch by
 * op name across guides, verify by declared order), result formatting, and
 * error/skip rendering. This module only turns a (guide, op) into a
 * successful executor result or a structured non-run outcome.
 *
 * Throws `HelperError` / transport errors up to the caller (both call sites
 * catch); returns a non-`ok` result only for the conditions that are
 * *not* run failures: a session-disabled local helper (skip, not fail), a
 * fail-closed missing `requires` secret, and a fail-closed missing OAuth
 * token (both short-circuit before dispatch).
 */

import {
	HelperError,
	restGet,
	paginate,
	type RestGetResult,
	type PaginateResult,
	type PaginateOptions,
	type SecretAuthOpts,
} from "./helpers.js";
import { callHelper, loadTransform } from "./local-helpers.js";
import {
	pathScrubValues,
	resolveSecretHeaders,
	resolveSecretQueryParams,
	resolveSecretPathParams,
	missingRequiredSecrets,
	resolveAccessToken,
	authStatusLine,
	canonicalStoreDomain,
	OAuthTokenMissingError,
} from "./auth.js";
import {
	isDownloadClass,
	type ApiGuide,
	type ExecutorVia,
	type Operation,
} from "./api-guide-types.js";

// ═══════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════

export interface ResolveOpOptions {
	/** User-supplied params (pre-helper) — the role `userParams` plays in api-fetch. */
	userParams?: Record<string, unknown>;
	/** paginate: gather all items up to the guide's ceiling. */
	gatherAll?: boolean;
	/** Skip the transport cache read and suppress If-None-Match — force a
	 *  full network fetch for this op (forwarded to both executors). Nothing
	 *  sets it yet except `/api verify` (always fresh) and the api-fetch
	 *  `fresh` param. */
	fresh?: boolean;
	/** paginate: bypass the nextLink SSRF guard (test hook only). */
	skipSsrfGuard?: boolean;
	/** Caller's abort signal (tool-call cancellation), threaded to the
	 *  executors' fetches — a cancelled call aborts the in-flight request
	 *  instead of waiting out its timeout. */
	signal?: AbortSignal | undefined;
	/** Destination for a download-class call (a `download: true` op, or any
	 *  op called with saveTo — explicit caller intent wins). Forwarded to
	 *  the executor; a paginate op with saveTo is rejected by this function
	 *  before the pre-call helper and auth resolution (a walk has no single
	 *  body to save). */
	saveTo?: string | undefined;
	/** Byte-budget stop bound for the /api verify download probe — the
	 *  counting Transform stops cleanly at the budget instead of consulting
	 *  the cap. Executor input, not schema. */
	byteBudget?: number | undefined;
}

/** Store-injected auth opts, forwarded to the executor and reused by the
 *  caller for the output-channel audit (secret scrub). Field declarations
 *  live in helpers.ts (SecretAuthOpts) — the executor boundary is typed
 *  against the same interface, so a producer-side field can't be silently
 *  dropped. */
export type AuthOpts = SecretAuthOpts;

export type ResolveOpResult =
	| {
			ok: true;
			via: ExecutorVia;
			result: RestGetResult | PaginateResult;
			/** Metadata-only auth footer (names only) — undefined for no-auth guides. */
			authFooter?: string;
			/** Resolved auth opts — for the caller's output-channel audit. */
			authOpts: AuthOpts;
	  }
	| {
			ok: false;
			reason: "helper_disabled";
			/** Human-readable reason (the callHelper error message). */
			message: string;
	  }
	| {
			ok: false;
			reason: "auth_required_not_provisioned";
			/** The secret names a `requires` block wants but the store lacks. */
			missing: string[];
	  }
	| {
			ok: false;
			reason: "oauth_token_missing";
			/** Human-readable nudge (points at /api oauth <domain>). */
			message: string;
	  };

// ═══════════════════════════════════════════════════════════════════
// resolveOpForExecution
// ═══════════════════════════════════════════════════════════════════

/**
 * Resolve and execute one operation against its guide.
 *
 * @param guide          The matched ApiGuide.
 * @param op             The operation to execute.
 * @param helperDirName  The guide's directory name — the helper-routing key
 *                       for `callHelper` / `loadTransform` (diverges from the
 *                       routing `domain` in the multi-recipe case).
 * @param opts           Execution options (user params, gatherAll, …).
 */
export async function resolveOpForExecution(
	guide: ApiGuide,
	op: Operation,
	helperDirName: string,
	opts?: ResolveOpOptions,
): Promise<ResolveOpResult> {
	// Must precede the isDownloadClass gate — with saveTo set, the call is
	// download-class and a paginate walk would silently lose its transform.
	if (opts?.saveTo !== undefined && op.via === "paginate") {
		throw new HelperError(
			"saveTo",
			"saveTo cannot be combined with a paginated operation — a paginate walk has no single body to save",
			"a restGet operation",
			`via: ${op.via}`,
			"Drop saveTo, or call a non-paginated operation.",
		);
	}

	// The canonical secret-store key: `guide.domains[0]` (the plain browsable
	// domain), independent of the routing `domain` the caller was given.
	const storeDomain = canonicalStoreDomain(guide);
	const userParams = opts?.userParams ?? {};

	// 1. Pre-call helper (op.helper === true). A session-disabled helper is a
	//    skip, not a failure — the op is unverifiable this session, not broken.
	let executeParams = userParams;
	if (op.helper === true) {
		const helperResult = await callHelper(
			helperDirName,
			op.name,
			executeParams,
		);
		if (!helperResult.ok) {
			return {
				ok: false,
				reason: "helper_disabled",
				message: helperResult.error,
			};
		}
		executeParams = helperResult.params;
	}

	// 2. Post-response transform (op.transform === true). Loaded once before
	//    dispatch; the executor owns the invocation + its try/catch (a throw
	//    never escapes — it surfaces as a non-blocking transformWarning).
	//    Skipped on a download-class call: the download arm skips the
	//    transform by declaration (isDownloadClass) — loading it would only
	//    produce the no-helper warning for a transform that will never run.
	//    The local PRE-call helper (step 1) still runs: it builds the params
	//    the download URL needs.
	const downloadClass = isDownloadClass(op, opts?.saveTo);
	const transformFn =
		op.transform === true && !downloadClass
			? await loadTransform(helperDirName)
			: null;
	if (op.transform === true && transformFn === null && !downloadClass) {
		console.warn(
			`⚠ Transform declared but no helper.ts found for ${helperDirName}.`,
		);
	}

	// 3. Auth resolution — resolve store-injected headers/query params
	//    (static-key) or an OAuth2 access token (oauth2) up front so a
	//    missing required secret / unmintable token fails closed BEFORE any
	//    request. Values never leave this scope — only header/param and
	//    secret NAMES ever surface to the caller.
	let authOpts: AuthOpts = {};
	switch (guide.auth.kind) {
		case "none":
			break;
		case "static-key": {
			const headerRes = resolveSecretHeaders(guide.auth, storeDomain);
			const queryRes = resolveSecretQueryParams(guide.auth, storeDomain);
			const pathRes = resolveSecretPathParams(guide.auth, storeDomain);
			const missingRequired = missingRequiredSecrets(
				headerRes,
				queryRes,
				pathRes,
			);
			if (missingRequired.length > 0) {
				return {
					ok: false,
					reason: "auth_required_not_provisioned",
					missing: missingRequired,
				};
			}
			const headerValues = [
				...Object.values(headerRes.headers),
				...headerRes.rawHeaderValues,
			];
			const queryValues = Object.values(queryRes.queryParams);
			// Scrub set: raw + both hex-encoded forms (see pathScrubValues).
			// The URL channel's redaction (redactSecretPathValues) handles
			// the hex cases independently.
			authOpts = {
				...(Object.keys(headerRes.headers).length > 0
					? {
							authHeaders: headerRes.headers,
							secretHeaderNames: new Set(
								Object.keys(headerRes.headers).map((h) => h.toLowerCase()),
							),
						}
					: {}),
				...(Object.keys(queryRes.queryParams).length > 0
					? {
							secretQueryParams: queryRes.queryParams,
							secretQueryParamNames: new Set(Object.keys(queryRes.queryParams)),
						}
					: {}),
				...(Object.keys(pathRes.values).length > 0
					? { secretPathParams: pathRes.values }
					: {}),
				secretValues: [
					...headerValues,
					...queryValues,
					...pathScrubValues(pathRes.values),
				],
			};
			break;
		}
		case "oauth2": {
			try {
				authOpts = await resolveAccessToken(guide.auth, storeDomain);
			} catch (err) {
				if (err instanceof OAuthTokenMissingError) {
					return {
						ok: false,
						reason: "oauth_token_missing",
						message: err.message,
					};
				}
				throw err;
			}
			break;
		}
		default: {
			const _exhaustive: never = guide.auth;
			throw new Error(`Unhandled auth kind: ${_exhaustive}`);
		}
	}

	// Post-resolution footer: an oauth2 auto-mint inside the switch writes the
	// token store, so the footer must be computed AFTER resolution to report
	// the post-mint state (not the stale pre-mint "no token").
	const authFooter = authStatusLine(guide.auth, storeDomain);

	// 4. Execute via the declared executor.
	if (op.via === "restGet") {
		const result = await restGet(guide.apiHost, op, executeParams, guide, {
			...authOpts,
			transformFn: transformFn ?? undefined,
			dirName: helperDirName,
			...(opts?.fresh === undefined ? {} : { fresh: opts.fresh }),
			...(opts?.signal === undefined ? {} : { signal: opts.signal }),
			...(opts?.saveTo === undefined ? {} : { saveTo: opts.saveTo }),
			...(opts?.byteBudget === undefined
				? {}
				: { byteBudget: opts.byteBudget }),
		});
		return {
			ok: true,
			via: "restGet",
			result,
			...(authFooter ? { authFooter } : {}),
			authOpts,
		};
	}

	if (op.via === "paginate") {
		const paginateOpts: PaginateOptions = {
			...authOpts,
			...(opts?.skipSsrfGuard ? { skipSsrfGuard: true } : {}),
			...(opts?.gatherAll === undefined ? {} : { gatherAll: opts.gatherAll }),
			...(opts?.fresh === undefined ? {} : { fresh: opts.fresh }),
			...(opts?.signal === undefined ? {} : { signal: opts.signal }),
			transformFn: transformFn ?? undefined,
			dirName: helperDirName,
		};
		const result = await paginate(
			guide.apiHost,
			op,
			executeParams,
			guide,
			paginateOpts,
		);
		return {
			ok: true,
			via: "paginate",
			result,
			...(authFooter ? { authFooter } : {}),
			authOpts,
		};
	}

	// TypeScript guard — all ExecutorVia values handled above.
	throw new Error(`Unhandled executor '${op.via as string}'.`);
}
