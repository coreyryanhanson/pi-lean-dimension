/**
 * /api oauth init <domain> — guide-less OAuth2 bootstrap tests.
 *
 * Mocked transport; covers the init command's axes:
 *  - Headless flags, client_credentials: mint + stamp under the
 *    parent-normalized store domain, with the domains[0] ordering note.
 *  - Headless flags, authorization_code: start persists the pending flow and
 *    teaches the init-owned completion; the two-call `init … --code <paste>`
 *    completes it. (State-mismatch/survival semantics are proven once at the
 *    flow layer — __tests__/oauth-flow.test.ts "--code accepts the full
 *    redirect URL and validates the state".)
 *  - Store-name rule: unprovisioned client-id nudges /api secrets, no fetch.
 *  - Interactive wizard (mocked ctx.ui): both grants, store-NAME pickers
 *    (values never offered), omit-secret → public PKCE client (method none),
 *    redirect-URI prompt (typed override + Esc cancel), no-secrets abort,
 *    cancel.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { rmSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	handleOauthSubcommand,
	initFlagsFromFields,
	parseAuthorizeParamsFlag,
} from "../core/oauth-command.js";
import { REDIRECT_URI } from "../core/oauth-flow.js";
import {
	readToken,
	readPendingFlow,
	writeToken,
	writePendingFlow,
	listTokenDomains,
	listSlots,
	setOAuthDir,
	getOAuthDir,
} from "../core/oauth-store.js";
import { writeSecret, setSecretsDir } from "../core/secrets-store.js";
import { stubTokenEndpoint, tokenResponse } from "./test-utils.js";

const TOKEN_URL = "https://token.example.com/oauth/token";
const AUTHORIZE_URL = "https://auth.example.com/oauth/authorize";
const OMIT = "(omit — PKCE public client)";

let tmpSecrets: string;
let tmpOAuth: string;

beforeAll(() => {
	tmpSecrets = mkdtempSync(join(tmpdir(), "host-oauthcmd-secrets-"));
	tmpOAuth = mkdtempSync(join(tmpdir(), "host-oauthcmd-tokens-"));
	setSecretsDir(tmpSecrets);
	setOAuthDir(tmpOAuth);
});

afterAll(() => {
	vi.unstubAllGlobals();
	rmSync(tmpSecrets, { recursive: true, force: true });
	rmSync(tmpOAuth, { recursive: true, force: true });
});

function makeCtx(opts: { hasUI?: boolean } = {}): {
	ctx: Parameters<typeof handleOauthSubcommand>[1];
	out: () => string;
	selects: string[];
	inputs: string[];
} {
	const notify = vi.fn();
	const inputs: string[] = [];
	const selects: string[] = [];
	const ctx = {
		hasUI: opts.hasUI ?? false,
		ui: {
			notify,
			input: vi.fn(async () => inputs.shift()),
			select: vi.fn(async () => selects.shift()),
		},
	} as unknown as Parameters<typeof handleOauthSubcommand>[1];
	const out = () => notify.mock.calls.map((c) => String(c[0])).join("\n");
	return { ctx, out, inputs, selects };
}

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
		await handleOauthSubcommand(
			`init api.ccprov.invalid --grant client_credentials --token-url ${TOKEN_URL} --client-id client_id --client-secret client_secret`,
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
		await handleOauthSubcommand(
			`init ccow.invalid --grant client_credentials --token-url ${TOKEN_URL} --client-id client_id --client-secret client_secret`,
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
		await handleOauthSubcommand(
			`init ccnosecret.invalid --grant client_credentials --token-url ${TOKEN_URL} --client-id client_id`,
			m.ctx,
		);
		expect(m.out()).toContain("--client-secret");
		expect(
			readToken("ccnosecret.invalid", "client_credentials", TOKEN_URL),
		).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("--code / --redirect-uri on a client_credentials mint refuse loudly (no silent ignore)", async () => {
		writeSecret("ccflags.invalid", "client_id", "MY_CLIENT");
		writeSecret("ccflags.invalid", "client_secret", "S3CRET");
		const fetchMock = stubTokenEndpoint(() =>
			tokenResponse({ access_token: "X" }),
		);
		const base = `--grant client_credentials --token-url ${TOKEN_URL} --client-id client_id --client-secret client_secret`;
		const m = makeCtx();
		await handleOauthSubcommand(
			`init ccflags.invalid ${base} --code SOME_CODE`,
			m.ctx,
		);
		expect(m.out()).toContain("apply only to the authorization_code grant");
		expect(
			readToken("ccflags.invalid", "client_credentials", TOKEN_URL),
		).toBeNull();
		expect(fetchMock).not.toHaveBeenCalled();

		const m2 = makeCtx();
		await handleOauthSubcommand(
			`init ccflags.invalid ${base} --redirect-uri https://app.invalid/cb`,
			m2.ctx,
		);
		expect(m2.out()).toContain("apply only to the authorization_code grant");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("invalid --token-endpoint-auth-method fails closed (no silent none)", async () => {
		writeSecret("badmethod.invalid", "client_id", "MY_CLIENT");
		writeSecret("badmethod.invalid", "client_secret", "S3CRET");
		const fetchMock = stubTokenEndpoint(() =>
			tokenResponse({ access_token: "X" }),
		);
		const m = makeCtx();
		await handleOauthSubcommand(
			`init badmethod.invalid --grant client_credentials --token-url ${TOKEN_URL} --client-id client_id --client-secret client_secret --token-endpoint-auth-method bogus`,
			m.ctx,
		);
		expect(m.out()).toContain("--token-endpoint-auth-method must be");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("dangling flag at end of args reports the missing value", async () => {
		const m = makeCtx();
		await handleOauthSubcommand("init dangle.invalid --token-url", m.ctx);
		expect(m.out()).toContain("'--token-url' is missing its value");
	});

	it("bad --token-url and unknown flags fail closed with usage", async () => {
		const m = makeCtx();
		await handleOauthSubcommand(
			`init bad.invalid --grant client_credentials --token-url notaurl --client-id x --client-secret y`,
			m.ctx,
		);
		expect(m.out()).toContain("--token-url must be an http(s) URL");
		const m2 = makeCtx();
		await handleOauthSubcommand("init bad2.invalid --frobnicate x", m2.ctx);
		expect(m2.out()).toContain("Unknown flag '--frobnicate'");
	});

	it("--scopes parses the comma list into the token request", async () => {
		writeSecret("ccscopes.invalid", "client_id", "MY_CLIENT");
		writeSecret("ccscopes.invalid", "client_secret", "S3CRET");
		const fetchMock = stubTokenEndpoint((_url, init) => {
			expect(String(init.body)).toContain("scope=read+profile");
			return tokenResponse({ access_token: "SCOPED", expires_in: 3600 });
		});
		await handleOauthSubcommand(
			"init ccscopes.invalid --grant client_credentials --token-url " +
				TOKEN_URL +
				" --client-id client_id --client-secret client_secret --scopes read,profile",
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
		// --grant omitted → inferred from --authorize-url.
		await handleOauthSubcommand(
			`init acstart.invalid --token-url ${TOKEN_URL} --authorize-url ${AUTHORIZE_URL} --client-id client_id`,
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
		// The plain command's --code is NOT the completion path here — init owns it.
		expect(text).toContain("/api oauth init");
		expect(text).toContain("--code <redirect-url-or-code>");
		expect(
			readToken("acstart.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("two-call completion: init … --code <paste> exchanges with the persisted verifier", async () => {
		writeSecret("actwo.invalid", "client_id", "MY_CLIENT");
		stubTokenEndpoint(() =>
			tokenResponse({
				access_token: "TWOCALL",
				refresh_token: "RT",
				expires_in: 3600,
			}),
		);
		const start = makeCtx();
		await handleOauthSubcommand(
			`init actwo.invalid --token-url ${TOKEN_URL} --authorize-url ${AUTHORIZE_URL} --client-id client_id`,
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
		await handleOauthSubcommand(
			`init actwo.invalid --token-url ${TOKEN_URL} --authorize-url ${AUTHORIZE_URL} --client-id client_id --code ${REDIRECT_URI}?code=GOOD&state=${pending?.state}`,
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
		await handleOauthSubcommand(
			`init acow.invalid --token-url ${TOKEN_URL} --authorize-url ${AUTHORIZE_URL} --client-id client_id`,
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
		await handleOauthSubcommand(
			`init acow.invalid --token-url ${TOKEN_URL} --authorize-url ${AUTHORIZE_URL} --client-id client_id --code ${REDIRECT_URI}?code=GOOD&state=${pending?.state}`,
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
		await handleOauthSubcommand(
			`init acruri.invalid --token-url ${TOKEN_URL} --authorize-url ${AUTHORIZE_URL} --client-id client_id --redirect-uri ${CUSTOM}`,
			start.ctx,
		);
		const startText = start.out();
		expect(startText).toContain(
			"redirect_uri=" + encodeURIComponent("http://localhost:5173/callback"),
		);
		const pending = readPendingFlow(
			"acruri.invalid",
			"authorization_code",
			TOKEN_URL,
		);
		expect(pending?.redirectUri).toBe("http://localhost:5173/callback");

		// Two-call completion: NO --redirect-uri re-supply — the pending record
		// carries the URI the authorize request used (RFC 6749 §4.1.3).
		const m = makeCtx();
		await handleOauthSubcommand(
			`init acruri.invalid --token-url ${TOKEN_URL} --authorize-url ${AUTHORIZE_URL} --client-id client_id --code ${REDIRECT_URI}?code=GOOD&state=${pending?.state}`,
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
		await handleOauthSubcommand(
			`init unprov.invalid --grant client_credentials --token-url ${TOKEN_URL} --client-id client_id --client-secret client_secret`,
			m.ctx,
		);
		expect(m.out()).toContain("/api secrets unprov.invalid <name>");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("no flags + headless prints the init usage", async () => {
		const m = makeCtx();
		await handleOauthSubcommand("init usage.invalid", m.ctx);
		expect(m.out()).toContain("guide-less OAuth2 bootstrap");
		expect(m.out()).toContain("--grant");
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
		await handleOauthSubcommand("init wzd.invalid", m.ctx);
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
		await handleOauthSubcommand("init wzda.invalid", m.ctx);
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
		await handleOauthSubcommand("init wzdr.invalid", m.ctx);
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

	it("wizard paste Esc → recovery input: a typed corrected URI restarts in-flow — the eight wizard answers are not re-asked", async () => {
		writeSecret("wzdr2.invalid", "client_id", "MY_CLIENT");
		const CUSTOM = "http://localhost:5173/callback";
		const seenBodies: string[] = [];
		stubTokenEndpoint((_url, init) => {
			seenBodies.push(String(init.body));
			return tokenResponse({ access_token: "WZDR2", expires_in: 3600 });
		});
		const m = makeCtx({ hasUI: true });
		const { inputs } = m;
		// grant (select) → redirect URI (default) → tokenUrl, authorizeUrl,
		// scopes (empty), authorize-params (empty) + client-id / client-secret
		// (omit) — eight answers.
		m.selects.push("authorization_code", "client_id", OMIT);
		m.inputs.push("", TOKEN_URL, AUTHORIZE_URL, "", "");
		let pasteCalls = 0;
		let recoveryCalls = 0;
		(m.ctx.ui.input as ReturnType<typeof vi.fn>).mockImplementation(
			async (title: string) => {
				const queued = inputs.shift();
				if (queued !== undefined) return queued; // the wizard answers
				if (title.includes("Redirect URI — Enter to keep")) {
					recoveryCalls++;
					return CUSTOM; // corrected URI → in-flow restart
				}
				pasteCalls++;
				const pending = readPendingFlow(
					"wzdr2.invalid",
					"authorization_code",
					TOKEN_URL,
				);
				if (pasteCalls === 1) return undefined; // Esc at the first paste
				return `${CUSTOM}?code=CB&state=${pending?.state}`;
			},
		);
		await handleOauthSubcommand("init wzdr2.invalid", m.ctx);
		// The mint completed with the corrected URI.
		expect(
			readToken("wzdr2.invalid", "authorization_code", TOKEN_URL)?.accessToken,
		).toBe("WZDR2");
		expect(
			seenBodies.some((b) =>
				b.includes(`redirect_uri=${encodeURIComponent(CUSTOM)}`),
			),
		).toBe(true);
		// Only the paste was re-asked (Esc at paste → recovery → paste);
		// the wizard's 3 selects + 5 inputs were never repeated.
		expect(recoveryCalls).toBe(1);
		expect(pasteCalls).toBe(2);
		expect(
			(m.ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls,
		).toHaveLength(3);
		expect(
			(m.ctx.ui.input as ReturnType<typeof vi.fn>).mock.calls,
		).toHaveLength(
			8, // 5 wizard + 2 pastes + 1 recovery
		);
	});

	it("wizard redirect-URI prompt: Esc cancels, nothing provisioned", async () => {
		writeSecret("wzdc.invalid", "client_id", "MY_CLIENT");
		const m = makeCtx({ hasUI: true });
		// grant (select) → redirect prompt fires immediately and gets nothing
		// (Esc/dismiss) — nothing provisioned.
		m.selects.push("authorization_code");
		await handleOauthSubcommand("init wzdc.invalid", m.ctx);
		expect(m.out()).toContain("Cancelled");
		expect(
			readPendingFlow("wzdc.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
		expect(
			readToken("wzdc.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("wizard paste cancel: after Esc at the paste and Esc at the recovery input, the wizard cancel message still prints with all seven answers intact", async () => {
		writeSecret("wzdp.invalid", "client_id", "MY_CLIENT");
		const m = makeCtx({ hasUI: true });
		const { inputs } = m;
		// grant (select) → redirect URI (empty = default) → tokenUrl,
		// authorizeUrl, scopes (empty), authorize-params (empty) + client-id /
		// client-secret (omit) — the eight wizard answers. The queue is then
		// exhausted, so the paste prompt gets undefined (Esc) and so does the
		// recovery input.
		m.selects.push("authorization_code", "client_id", OMIT);
		m.inputs.push("", TOKEN_URL, AUTHORIZE_URL, "", "");
		let restarts = 0;
		(m.ctx.ui.input as ReturnType<typeof vi.fn>).mockImplementation(
			async (title: string) => {
				if (title.includes("Redirect URI — Enter to keep")) {
					restarts++;
					return undefined; // Esc at recovery → abort
				}
				return inputs.shift(); // wizard answers, then paste Esc (undefined)
			},
		);
		await handleOauthSubcommand("init wzdp.invalid", m.ctx);
		// The wizard's answers were consumed before the paste — the restart
		// lives inside the flow, so nothing was re-asked after the Esc.
		expect(
			(m.ctx.ui.select as ReturnType<typeof vi.fn>).mock.calls,
		).toHaveLength(3);
		expect(inputs).toHaveLength(0);
		expect(restarts).toBe(1);
		// Prompt count: 5 wizard inputs + the paste + the recovery input = 7.
		expect(
			(m.ctx.ui.input as ReturnType<typeof vi.fn>).mock.calls,
		).toHaveLength(7);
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
		await handleOauthSubcommand("init nosec.invalid", m.ctx);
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
		await handleOauthSubcommand("init cancel.invalid", m.ctx);
		expect(m.out()).toContain("Cancelled");
		expect(
			readToken("cancel.invalid", "client_credentials", TOKEN_URL),
		).toBeNull();
	});
});

// ═══════════════════════════════════════════════════════════════
// token slots: multi-grant listing, orphan-slot arms, prune
// ═══════════════════════════════════════════════════════════════

describe("handleOauthSubcommand — slot-aware guide-less paths", () => {
	const ORPHAN = "slots.invalid"; // no guide claims this domain
	const CC = "client_credentials";
	const AC = "authorization_code";

	it("bare listing renders one row per slot (domain · grant · issuer)", async () => {
		writeToken(ORPHAN, CC, TOKEN_URL, { accessToken: "APP" });
		writeToken(ORPHAN, AC, TOKEN_URL, { accessToken: "USER" });
		const m = makeCtx();
		await handleOauthSubcommand("", m.ctx);
		expect(m.out()).toContain(`${ORPHAN} · ${CC}`);
		expect(m.out()).toContain(`${ORPHAN} · ${AC}`);
		expect(m.out()).toContain(TOKEN_URL);
	});

	it("flags without a domain are a usage error, never a silent no-op", async () => {
		// An unacknowledged --code paste would strand a live auth-code flow.
		for (const args of [
			"--status",
			"--refresh",
			"--revoke",
			"--code SOME_CODE",
		]) {
			const m = makeCtx();
			await handleOauthSubcommand(args, m.ctx);
			expect(m.out()).toContain("Missing <domain>");
			expect(m.out()).not.toContain("token store");
		}
	});

	it("guide-less --status with 2+ slots and no qualifier lists + refuses to guess", async () => {
		const m = makeCtx();
		await handleOauthSubcommand(`${ORPHAN} --status`, m.ctx);
		expect(m.out()).toContain("2 slots");
		expect(m.out()).toContain("client_credentials"); // the listing
		expect(m.out()).toContain("authorization_code");
	});

	it("guide-less --status with a grant qualifier reports that slot", async () => {
		const m = makeCtx();
		await handleOauthSubcommand(`${ORPHAN} authorization_code --status`, m.ctx);
		expect(m.out()).toContain("slot authorization_code");
		expect(m.out()).toContain("State: valid");
	});

	it("guide-less --status with exactly one slot reports it without a qualifier", async () => {
		const domain = "single.invalid";
		writeToken(domain, CC, TOKEN_URL, {
			accessToken: "T",
			expiresAt: Date.now() + 3_600_000,
		});
		const m = makeCtx();
		await handleOauthSubcommand(`${domain} --status`, m.ctx);
		expect(m.out()).toContain("no guide");
		expect(m.out()).toContain("State: valid");
	});

	it("guide-less --revoke with no token says so (no guide error)", async () => {
		const m = makeCtx();
		await handleOauthSubcommand("never-provisioned.invalid --revoke", m.ctx);
		expect(m.out()).toContain("no token");
		expect(m.out()).not.toContain("No API guide");
	});

	it("guide-less --revoke with an unknown qualifier says so", async () => {
		const m = makeCtx();
		await handleOauthSubcommand(`${ORPHAN} bogus_grant --revoke`, m.ctx);
		expect(m.out()).toContain("Unknown grant qualifier");
	});

	it("guide-less --revoke deletes the token slot AND its pending entry; last-slot delete prunes the domain file", async () => {
		const domain = "prune.invalid";
		writeToken(domain, AC, TOKEN_URL, {
			accessToken: "T",
			expiresAt: Date.now() + 3_600_000,
		});
		writePendingFlow(domain, AC, TOKEN_URL, {
			verifier: "v",
			state: "s",
			redirectUri: "http://127.0.0.1/callback",
		});
		const m = makeCtx();
		await handleOauthSubcommand(`${domain} --revoke`, m.ctx);
		expect(m.out()).toContain("cleared locally");
		expect(readToken(domain, AC, TOKEN_URL)).toBeNull();
		expect(readPendingFlow(domain, AC, TOKEN_URL)).toBeNull();
		// The domain's last slot was deleted — the file is pruned, so the
		// domain drops out of listTokenDomains (secrets-store empty-file rule).
		expect(listTokenDomains()).not.toContain(domain);
	});

	it("guide-less --revoke with 2+ slots deletes only the qualified slot", async () => {
		const domain = "multislot.invalid";
		writeToken(domain, CC, TOKEN_URL, { accessToken: "APP" });
		writeToken(domain, AC, TOKEN_URL, { accessToken: "USER" });
		const m = makeCtx();
		await handleOauthSubcommand(`${domain} client_credentials --revoke`, m.ctx);
		expect(readToken(domain, CC, TOKEN_URL)).toBeNull();
		expect(readToken(domain, AC, TOKEN_URL)?.accessToken).toBe("USER");
		expect(listSlots(domain)).toHaveLength(1);
	});

	it("guide-less --revoke ignores an UNSTAMPED record (store validation filters it, nothing to revoke)", async () => {
		const domain = "unstamped.invalid";
		// Raw hand-written slot-keyed record with no grant/tokenUrl stamp —
		// the pre-release write shape that can no longer occur (every write
		// stamps). The store's read validation filters it, so the orphan arm
		// sees zero slots: revoke is a no-op and the domain file is untouched.
		mkdirSync(getOAuthDir(), { recursive: true });
		writeFileSync(
			join(getOAuthDir(), `${domain}.json`),
			JSON.stringify({
				client_credentials__0123456789abcdef: { accessToken: "LEGACY" },
			}),
		);
		const m = makeCtx();
		await handleOauthSubcommand(`${domain} --revoke`, m.ctx);
		expect(m.out()).toContain("no token.");
		expect(listSlots(domain)).toHaveLength(0);
	});
});

// ═══════════════════════════════════════════════════════════════
// --authorize-params — mint-time refresh-token availability
// ═══════════════════════════════════════════════════════════════

describe("oauth init — --authorize-params flag", () => {
	it("headless start: pairs reach the authorize URL (gdrive pair verbatim)", async () => {
		writeSecret("ap.invalid", "client_id", "MY_CLIENT");
		const m = makeCtx();
		await handleOauthSubcommand(
			`init ap.invalid --token-url ${TOKEN_URL} --authorize-url ${AUTHORIZE_URL} --client-id client_id --authorize-params access_type=offline,prompt=consent`,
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
		await handleOauthSubcommand(
			`init apbad.invalid --token-url ${TOKEN_URL} --authorize-url ${AUTHORIZE_URL} --client-id client_id --authorize-params access_type`,
			m.ctx,
		);
		expect(m.out()).toContain(
			"--authorize-params expects comma-separated k=v pairs",
		);
		expect(
			readPendingFlow("apbad.invalid", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("on client_credentials the shared grant invariant refuses it", async () => {
		writeSecret("apcc.invalid", "client_id", "MY_CLIENT");
		writeSecret("apcc.invalid", "client_secret", "S3CRET");
		stubTokenEndpoint(() => tokenResponse({ access_token: "X" }));
		const m = makeCtx();
		await handleOauthSubcommand(
			`init apcc.invalid --token-url ${TOKEN_URL} --client-id client_id --client-secret client_secret --authorize-params access_type=offline`,
			m.ctx,
		);
		expect(m.out()).toContain("--authorize-params is authorization_code-only");
		expect(
			readToken("apcc.invalid", "client_credentials", TOKEN_URL),
		).toBeNull();
	});
});

describe("initFlagsFromFields — authorizeParams round-trip", () => {
	it("serializes --authorize-params k=v,k=v; the flag parser restores it", () => {
		const fields = {
			grant: "authorization_code" as const,
			tokenUrl: TOKEN_URL,
			clientId: "client_id",
			authorizeParams: { access_type: "offline", prompt: "consent" },
		};
		const flags = initFlagsFromFields(fields);
		const ap = flags.find((f) => f.startsWith("--authorize-params"));
		expect(ap).toBe("--authorize-params access_type=offline,prompt=consent");
		expect(
			parseAuthorizeParamsFlag(ap!.slice("--authorize-params ".length)),
		).toEqual(fields.authorizeParams);
	});
});
