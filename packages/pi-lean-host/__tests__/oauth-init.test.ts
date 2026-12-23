/**
 * /api oauth init — headless, interactive, and flag-parsing tests.
 *
 * Mocked transport; covers the init command's axes:
 *  - Headless flags, client_credentials: mint + stamp under the
 *    parent-normalized store domain, with the domains[0] ordering note.
 *  - Headless flags, authorization_code: start persists the pending flow and
 *    teaches the init-owned completion; the two-call `init … --code=<paste>`
 *    completes it. (State-mismatch/survival semantics are proven once at the
 *    flow layer — __tests__/oauth-flow.test.ts "--code accepts the full
 *    redirect URL and validates the state".)
 *  - Store-name rule: unprovisioned client-id nudges /api secrets, no fetch.
 *  - Interactive wizard (mocked ctx.ui): both grants, store-NAME pickers
 *    (values never offered), omit-secret → public PKCE client (method none),
 *    redirect-URI prompt (typed override + Esc cancel), no-secrets abort,
 *    cancel.
 *  - --authorize-params propagation and init flag parsing.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import {
	fieldsFromInitFlags,
	parseAuthorizeParamsFlag,
} from "../core/oauth-init-flags.js";
import { route } from "pi-input/command";
import { apiCommand } from "../core/api-spec.js";
import { REDIRECT_URI } from "../core/oauth-flow.js";
import { readToken, readPendingFlow, writeToken } from "../core/oauth-store.js";
import { writeSecret } from "../core/secrets-store.js";
import { stubTokenEndpoint, tokenResponse } from "./test-utils.js";
import {
	TOKEN_URL,
	makeCtx,
	runOauth,
	setupOAuthTestDirs,
} from "./oauth-test-helpers.js";

const AUTHORIZE_URL = "https://auth.example.com/oauth/authorize";
const OMIT = "(omit — PKCE public client)";

let cleanup: (() => void) | undefined;

beforeAll(() => {
	cleanup = setupOAuthTestDirs("host-oauthinit");
});

afterAll(() => {
	cleanup?.();
});

// ═══════════════════════════════════════════════════════════════
// Headless flags — client_credentials
// ═══════════════════════════════════════════════════════════════

describe("oauth init — headless flags, client_credentials", () => {
	it("mints and stamps under the parent-normalized store domain, with the ordering note", async () => {
		// Secrets live under the api-subdomain's parent — normalization must
		// land the token where a guide keyed `ccprov.invalid` will look.
		writeSecret("ccprov.invalid", "client_id", "MY_CLIENT");
		writeSecret("ccprov.invalid", "client_secret", "S3CRET");
		const fetchMock = stubTokenEndpoint((_url, init) => {
			expect(String(init.body)).toContain("grant_type=client_credentials");
			expect(String(init.body)).toContain("client_id=MY_CLIENT");
			expect(String(init.body)).toContain("client_secret=S3CRET");
			return tokenResponse({ access_token: "CC", expires_in: 3600 });
		});
		const m = makeCtx();
		await runOauth(
			`init client_credentials api.ccprov.invalid --token-url=${TOKEN_URL} --client-id=client_id --client-secret=client_secret`,
			m.ctx,
		);
		expect(m.out()).toContain("provisioned via /api oauth init");
		expect(m.out()).toContain("domains[0]"); // normalization note
		expect(
			readToken("ccprov.invalid", "client_credentials", TOKEN_URL)?.accessToken,
		).toBe("CC");
		expect(
			readToken("api.ccprov.invalid", "client_credentials", TOKEN_URL),
		).toBeNull();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("warns before overwriting an existing same-slot token; the mint proceeds", async () => {
		writeSecret("ccow.invalid", "client_id", "MY_CLIENT");
		writeSecret("ccow.invalid", "client_secret", "S3CRET");
		writeToken("ccow.invalid", "client_credentials", TOKEN_URL, {
			accessToken: "PRIOR",
			scope: "old-scope",
		});
		stubTokenEndpoint(() =>
			tokenResponse({ access_token: "CC", expires_in: 3600 }),
		);
		const m = makeCtx();
		await runOauth(
			`init client_credentials ccow.invalid --token-url=${TOKEN_URL} --client-id=client_id --client-secret=client_secret`,
			m.ctx,
		);
		expect(m.out()).toContain("Overwriting an existing token");
		expect(m.out()).toContain("previous scope: old-scope");
		expect(
			readToken("ccow.invalid", "client_credentials", TOKEN_URL)?.accessToken,
		).toBe("CC");
	});

	it("cc without --client-secret fails closed (parser invariant)", async () => {
		const fetchMock = stubTokenEndpoint(() =>
			tokenResponse({ access_token: "X" }),
		);
		const m = makeCtx();
		await runOauth(
			`init client_credentials ccnosecret.invalid --token-url=${TOKEN_URL} --client-id=client_id`,
			m.ctx,
		);
		expect(m.out()).toContain("client secret");
		expect(
			readToken("ccnosecret.invalid", "client_credentials", TOKEN_URL),
		).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("invalid --token-endpoint-auth-method fails closed (no silent none)", async () => {
		writeSecret("badmethod.invalid", "client_id", "MY_CLIENT");
		writeSecret("badmethod.invalid", "client_secret", "S3CRET");
		const fetchMock = stubTokenEndpoint(() =>
			tokenResponse({ access_token: "X" }),
		);
		const m = makeCtx();
		await runOauth(
			`init client_credentials badmethod.invalid --token-url=${TOKEN_URL} --client-id=client_id --client-secret=client_secret --token-endpoint-auth-method=bogus`,
			m.ctx,
		);
		expect(m.out()).toContain("token endpoint auth method must be");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("bad --token-url fails closed", async () => {
		const m = makeCtx();
		await runOauth(
			`init client_credentials bad.invalid --token-url=notaurl --client-id=x --client-secret=y`,
			m.ctx,
		);
		expect(m.out()).toContain("token URL must be an http(s) URL");
	});

	it("--scopes parses the comma list into the token request", async () => {
		writeSecret("ccscopes.invalid", "client_id", "MY_CLIENT");
		writeSecret("ccscopes.invalid", "client_secret", "S3CRET");
		const fetchMock = stubTokenEndpoint((_url, init) => {
			expect(String(init.body)).toContain("scope=read+profile");
			return tokenResponse({ access_token: "SCOPED", expires_in: 3600 });
		});
		await runOauth(
			"init client_credentials ccscopes.invalid --token-url=" +
				TOKEN_URL +
				" --client-id=client_id --client-secret=client_secret --scopes=read,profile",
			makeCtx().ctx,
		);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(
			readToken("ccscopes.invalid", "client_credentials", TOKEN_URL)
				?.accessToken,
		).toBe("SCOPED");
	});
});

// ═══════════════════════════════════════════════════════════════
// Headless flags — authorization_code (start + two-call --code completion)
// ═══════════════════════════════════════════════════════════════

describe("oauth init — headless flags, authorization_code", () => {
	it("start prints the authorize URL, persists the pending flow, and teaches the init-owned completion", async () => {
		writeSecret("acstart.invalid", "client_id", "MY_CLIENT");
		const m = makeCtx();
		await runOauth(
			`init authorization_code acstart.invalid --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id --scopes=read`,
			m.ctx,
		);
		const text = m.out();
		expect(text).toContain("127.0.0.1/callback");
		const url = text.match(/https?:\/\/\S*code_challenge=\S+/)?.[0];
		expect(url).toContain("client_id=MY_CLIENT");
		expect(url).toContain("redirect_uri=" + encodeURIComponent(REDIRECT_URI));
		// Pending flow persisted (verifier must survive for the exchange).
		expect(
			readPendingFlow("acstart.invalid", "authorization_code", TOKEN_URL),
		).not.toBeNull();
		// The hint teaches same-flags completion without re-serializing flags.
		expect(text).toContain(
			"Re-run this command with the same flags minus --redirect-uri, adding --code=<redirect-url-or-code>.",
		);
		expect(
			readToken("acstart.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("two-call completion: init … --code=<paste> exchanges with the persisted verifier", async () => {
		writeSecret("actwo.invalid", "client_id", "MY_CLIENT");
		stubTokenEndpoint(() =>
			tokenResponse({
				access_token: "TWOCALL",
				refresh_token: "RT",
				expires_in: 3600,
			}),
		);
		const start = makeCtx();
		await runOauth(
			`init authorization_code actwo.invalid --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id`,
			start.ctx,
		);
		const pending = readPendingFlow(
			"actwo.invalid",
			"authorization_code",
			TOKEN_URL,
		);
		expect(pending).not.toBeNull();

		// Full address-bar paste with state → completes and stamps.
		const m = makeCtx();
		await runOauth(
			`init authorization_code actwo.invalid --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id --code=${REDIRECT_URI}?code=GOOD&state=${pending?.state}`,
			m.ctx,
		);
		expect(m.out()).toContain("provisioned via /api oauth init");
		expect(
			readToken("actwo.invalid", "authorization_code", TOKEN_URL)?.accessToken,
		).toBe("TWOCALL");
		expect(
			readPendingFlow("actwo.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("completion warns before clobbering an existing same-slot token", async () => {
		writeSecret("acow.invalid", "client_id", "MY_CLIENT");
		writeToken("acow.invalid", "authorization_code", TOKEN_URL, {
			accessToken: "PRIOR",
			scope: "old-scope",
		});
		stubTokenEndpoint(() =>
			tokenResponse({
				access_token: "NEW",
				refresh_token: "RT",
				expires_in: 3600,
			}),
		);
		const start = makeCtx();
		await runOauth(
			`init authorization_code acow.invalid --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id`,
			start.ctx,
		);
		// The start warned too (its inline-completion path can clobber).
		expect(start.out()).toContain("Overwriting an existing token");
		const pending = readPendingFlow(
			"acow.invalid",
			"authorization_code",
			TOKEN_URL,
		);
		expect(pending).not.toBeNull();

		const m = makeCtx();
		await runOauth(
			`init authorization_code acow.invalid --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id --code=${REDIRECT_URI}?code=GOOD&state=${pending?.state}`,
			m.ctx,
		);
		expect(m.out()).toContain("Overwriting an existing token");
		expect(
			readToken("acow.invalid", "authorization_code", TOKEN_URL)?.accessToken,
		).toBe("NEW");
	});

	it("--redirect-uri override: authorize URL + pending record carry it; completion exchanges with the same URI", async () => {
		writeSecret("acruri.invalid", "client_id", "MY_CLIENT");
		const CUSTOM = "http://localhost:5173/callback";
		const seenBodies: string[] = [];
		stubTokenEndpoint((_url, init) => {
			seenBodies.push(String(init.body));
			return tokenResponse({
				access_token: "RURI",
				refresh_token: "RT",
				expires_in: 3600,
			});
		});
		const start = makeCtx();
		await runOauth(
			`init authorization_code acruri.invalid --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id --redirect-uri=${CUSTOM}`,
			start.ctx,
		);
		const startText = start.out();
		expect(startText).toContain(
			"redirect_uri=" + encodeURIComponent("http://localhost:5173/callback"),
		);
		// Completion reuses the pending flow's URI; the hint says to omit it.
		expect(startText).not.toContain(`--redirect-uri=${CUSTOM}`);
		expect(startText).toContain("minus --redirect-uri");
		const pending = readPendingFlow(
			"acruri.invalid",
			"authorization_code",
			TOKEN_URL,
		);
		expect(pending?.redirectUri).toBe("http://localhost:5173/callback");

		// Two-call completion: NO --redirect-uri re-supply — the pending record
		// carries the URI the authorize request used (RFC 6749 §4.1.3).
		const m = makeCtx();
		await runOauth(
			`init authorization_code acruri.invalid --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id --code=${REDIRECT_URI}?code=GOOD&state=${pending?.state}`,
			m.ctx,
		);
		expect(m.out()).toContain("provisioned via /api oauth init");
		expect(
			readToken("acruri.invalid", "authorization_code", TOKEN_URL)?.accessToken,
		).toBe("RURI");
		// The exchange sent the overridden URI, not the default convention.
		expect(
			seenBodies.some((b) =>
				b.includes("redirect_uri=" + encodeURIComponent(CUSTOM)),
			),
		).toBe(true);
	});
});

// ═══════════════════════════════════════════════════════════════
// Store-name rule + usage
// ═══════════════════════════════════════════════════════════════

describe("oauth init — store-name rule", () => {
	it("unprovisioned client-id nudges /api secrets, never fetches", async () => {
		const fetchMock = stubTokenEndpoint(() =>
			tokenResponse({ access_token: "X" }),
		);
		const m = makeCtx();
		await runOauth(
			`init client_credentials unprov.invalid --token-url=${TOKEN_URL} --client-id=client_id --client-secret=client_secret`,
			m.ctx,
		);
		expect(m.out()).toContain("/api secrets unprov.invalid <secret>");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("no flags + headless prints the spec-derived init help (grant leaves, no --grant)", async () => {
		const m = makeCtx();
		await runOauth("init usage.invalid", m.ctx);
		expect(m.out()).toContain("Interactive OAuth2 setup wizard");
		expect(m.out()).toContain("init client_credentials <domain>");
		expect(m.out()).toContain("init authorization_code <domain>");
		expect(m.out()).toContain("--token-url=<value>");
		expect(m.out()).not.toContain("--grant");
	});
});

// ═══════════════════════════════════════════════════════════════
// Interactive wizard (mocked ctx.ui)
// ═══════════════════════════════════════════════════════════════

describe("oauth init — interactive wizard", () => {
	it("client_credentials arm: prompts, picks store NAMES, mints inline", async () => {
		writeSecret("wzd.invalid", "client_id", "MY_CLIENT");
		writeSecret("wzd.invalid", "client_secret", "S3CRET");
		stubTokenEndpoint(() =>
			tokenResponse({ access_token: "WZD", expires_in: 3600 }),
		);
		const m = makeCtx({ hasUI: true });
		// grant, client-id, client-secret, auth method — cc list has no omit.
		m.selects.push(
			"client_credentials",
			"client_id",
			"client_secret",
			"client_secret_post",
		);
		m.inputs.push(TOKEN_URL);
		await runOauth("init wzd.invalid", m.ctx);
		expect(
			readToken("wzd.invalid", "client_credentials", TOKEN_URL)?.accessToken,
		).toBe("WZD");
		// The pickers offered provisioned NAMES, never values.
		const selectArgs = JSON.stringify(
			(m.ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls,
		);
		expect(selectArgs).not.toContain("S3CRET");
		expect(selectArgs).toContain("client_id");
	});

	it("grant leaf + TUI preselects the grant (skips the grant picker)", async () => {
		writeSecret("wzdleaf.invalid", "client_id", "MY_CLIENT");
		writeSecret("wzdleaf.invalid", "client_secret", "S3CRET");
		stubTokenEndpoint(() =>
			tokenResponse({ access_token: "WZDLEAF", expires_in: 3600 }),
		);
		const m = makeCtx({ hasUI: true });
		// No grant pick: client-id, client-secret, auth method only.
		m.selects.push("client_id", "client_secret", "client_secret_post");
		m.inputs.push(TOKEN_URL);
		await runOauth("init client_credentials wzdleaf.invalid", m.ctx);
		expect(
			readToken("wzdleaf.invalid", "client_credentials", TOKEN_URL)
				?.accessToken,
		).toBe("WZDLEAF");
	});

	it("auth-code with omitted secret → public PKCE client (method none), inline paste completes", async () => {
		writeSecret("wzda.invalid", "client_id", "MY_CLIENT");
		stubTokenEndpoint((_url, init) => {
			// Public PKCE client: no client_secret in the exchange body and no
			// Basic auth header.
			expect(String(init.body)).not.toContain("client_secret=");
			const headers = (init.headers ?? {}) as Record<string, string>;
			expect(headers["authorization"]).toBeUndefined();
			return tokenResponse({ access_token: "PUBLIC", expires_in: 3600 });
		});
		const m = makeCtx({ hasUI: true });
		// Destructure so the paste-prompt implementation can read the queue.
		const { inputs } = m;
		// grant (select) → redirect URI (empty = default) → tokenUrl,
		// authorizeUrl, scopes (empty), authorize-params (empty) + client-id /
		// client-secret (omit) picks — omitting the secret short-circuits the
		// method prompt.
		m.selects.push("authorization_code", "client_id", OMIT);
		m.inputs.push("", TOKEN_URL, AUTHORIZE_URL, "", "");
		// After the queue is exhausted the next input call is the paste prompt;
		// the pending flow (written before the prompt) holds the state.
		(m.ctx.ui.input as ReturnType<typeof vi.fn>).mockImplementation(
			async () => {
				const queued = inputs.shift();
				if (queued !== undefined) return queued;
				const pending = readPendingFlow(
					"wzda.invalid",
					"authorization_code",
					TOKEN_URL,
				);
				return `${REDIRECT_URI}?code=CB&state=${pending?.state}`;
			},
		);
		await runOauth("init wzda.invalid", m.ctx);
		expect(
			readToken("wzda.invalid", "authorization_code", TOKEN_URL)?.accessToken,
		).toBe("PUBLIC");
		expect(
			readPendingFlow("wzda.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("wizard --redirect-uri prompt: typed override reaches the pending record + exchange body; empty keeps the default", async () => {
		writeSecret("wzdr.invalid", "client_id", "MY_CLIENT");
		const CUSTOM = "http://localhost:5173/callback";
		const seenBodies: string[] = [];
		stubTokenEndpoint((_url, init) => {
			seenBodies.push(String(init.body));
			return tokenResponse({ access_token: "WZRURI", expires_in: 3600 });
		});
		const m = makeCtx({ hasUI: true });
		const { inputs } = m;
		// grant (select) → redirect URI (typed override) → tokenUrl,
		// authorizeUrl, scopes (empty), authorize-params (empty) + client-id /
		// client-secret (omit) picks.
		m.selects.push("authorization_code", "client_id", OMIT);
		m.inputs.push(CUSTOM, TOKEN_URL, AUTHORIZE_URL, "", "");
		(m.ctx.ui.input as ReturnType<typeof vi.fn>).mockImplementation(
			async () => {
				const queued = inputs.shift();
				if (queued !== undefined) return queued;
				const pending = readPendingFlow(
					"wzdr.invalid",
					"authorization_code",
					TOKEN_URL,
				);
				// The pending record carries the wizard-typed URI (feeds the exchange).
				expect(pending?.redirectUri).toBe(CUSTOM);
				return `${CUSTOM}?code=CB&state=${pending?.state}`;
			},
		);
		await runOauth("init wzdr.invalid", m.ctx);
		expect(
			readToken("wzdr.invalid", "authorization_code", TOKEN_URL)?.accessToken,
		).toBe("WZRURI");
		// The exchange sent the wizard-typed URI (RFC 6749 §4.1.3), not the default.
		expect(
			seenBodies.some((b) =>
				b.includes("redirect_uri=" + encodeURIComponent(CUSTOM)),
			),
		).toBe(true);
	});

	it("wizard redirect-URI prompt: Esc cancels, nothing provisioned", async () => {
		writeSecret("wzdc.invalid", "client_id", "MY_CLIENT");
		const m = makeCtx({ hasUI: true });
		// grant (select) → redirect prompt fires immediately and gets nothing
		// (Esc/dismiss) — nothing provisioned.
		m.selects.push("authorization_code");
		await runOauth("init wzdc.invalid", m.ctx);
		expect(m.out()).toContain("Cancelled");
		expect(
			readPendingFlow("wzdc.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
		expect(
			readToken("wzdc.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("wizard recovery: Esc at the paste re-enters the flow without re-asking the wizard", async () => {
		writeSecret("wzdp.invalid", "client_id", "MY_CLIENT");
		const m = makeCtx({ hasUI: true });
		const { inputs } = m;
		m.selects.push("authorization_code", "client_id", OMIT);
		m.inputs.push("", TOKEN_URL, AUTHORIZE_URL, "", "");
		let restarts = 0;
		(m.ctx.ui.input as ReturnType<typeof vi.fn>).mockImplementation(
			async (title: string) => {
				if (title.includes("Redirect URI — Enter to keep")) {
					restarts++;
					return undefined; // Esc at recovery → abort
				}
				return inputs.shift(); // wizard answers, then paste Esc
			},
		);
		await runOauth("init wzdp.invalid", m.ctx);
		// The flow cancel message proves the wizard completed once; re-entering
		// the wizard would have consumed prompts again and aborted earlier.
		expect(restarts).toBe(1);
		expect(m.out()).toContain("Cancelled. Re-run /api oauth init wzdp.invalid");
		expect(
			readPendingFlow("wzdp.invalid", "authorization_code", TOKEN_URL),
		).not.toBeNull();
		expect(
			readToken("wzdp.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("wizard with no provisioned secrets aborts with the /api secrets nudge", async () => {
		const m = makeCtx({ hasUI: true });
		m.selects.push("client_credentials");
		m.inputs.push(TOKEN_URL);
		await runOauth("init nosec.invalid", m.ctx);
		expect(m.out()).toContain("/api secrets nosec.invalid");
		expect(
			readToken("nosec.invalid", "client_credentials", TOKEN_URL),
		).toBeNull();
	});

	it("cancelling the grant picker provisions nothing", async () => {
		const m = makeCtx({ hasUI: true });
		(m.ctx.ui.select as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
			undefined,
		);
		await runOauth("init cancel.invalid", m.ctx);
		expect(m.out()).toContain("Cancelled");
		expect(
			readToken("cancel.invalid", "client_credentials", TOKEN_URL),
		).toBeNull();
	});
});

// ═══════════════════════════════════════════════════════════════
// --authorize-params — mint-time refresh-token availability
// ═══════════════════════════════════════════════════════════════

describe("oauth init — --authorize-params flag", () => {
	it("headless start: pairs reach the authorize URL (gdrive pair verbatim)", async () => {
		writeSecret("ap.invalid", "client_id", "MY_CLIENT");
		const m = makeCtx();
		await runOauth(
			`init authorization_code ap.invalid --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id --authorize-params=access_type=offline,prompt=consent`,
			m.ctx,
		);
		const url = m.out().match(/https?:\/\/\S*code_challenge=\S+/)?.[0] ?? "";
		expect(url).toContain("access_type=offline");
		expect(url).toContain("prompt=consent");
		expect(
			readPendingFlow("ap.invalid", "authorization_code", TOKEN_URL),
		).not.toBeNull();
	});

	it("malformed pairs notify with usage and provision nothing", async () => {
		writeSecret("apbad.invalid", "client_id", "MY_CLIENT");
		const m = makeCtx();
		await runOauth(
			`init authorization_code apbad.invalid --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id --authorize-params=access_type`,
			m.ctx,
		);
		expect(m.out()).toContain(
			"Authorize-URL parameters expect comma-separated k=v pairs",
		);
		expect(
			readPendingFlow("apbad.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
	});
});

describe("init flags — parsing", () => {
	it("parses --authorize-params k=v,k=v and rejects malformed pairs", () => {
		expect(
			parseAuthorizeParamsFlag("access_type=offline,prompt=consent"),
		).toEqual({ access_type: "offline", prompt: "consent" });
		expect(parseAuthorizeParamsFlag("access_type")).toBeUndefined();
	});

	it("fieldsFromInitFlags parses the declared authorization_code flags", () => {
		const fields = {
			grant: "authorization_code" as const,
			tokenUrl: TOKEN_URL,
			clientId: "client_id",
			clientSecret: "client_secret",
			authorizeUrl: AUTHORIZE_URL,
			scopes: ["read", "profile"],
			tokenEndpointAuthMethod: "client_secret_basic" as const,
			authorizeParams: { access_type: "offline", prompt: "consent" },
		};
		const routed = route(
			apiCommand,
			`oauth init authorization_code example.org --token-url=${TOKEN_URL} --authorize-url=${AUTHORIZE_URL} --client-id=client_id --client-secret=client_secret --scopes=read,profile --token-endpoint-auth-method=client_secret_basic --authorize-params=access_type=offline,prompt=consent`,
		);
		expect(routed).toMatchObject({
			kind: "run",
			path: "oauth/init/authorization_code",
		});
		if (routed.kind === "run") {
			expect(fieldsFromInitFlags("authorization_code", routed.flags)).toEqual({
				ok: true,
				fields,
			});
		}
	});
});
