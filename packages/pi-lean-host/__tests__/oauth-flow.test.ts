/**
 * OAuth2 authorization-code + PKCE flow tests — mocked transport, headless
 * paste-based flow (no listener, no inbound network).
 *
 * Covers the headless-only flow:
 *  - PKCE pair generation + authorize-URL construction (redirect_uri is the
 *    http://127.0.0.1/callback convention).
 *  - parsePastedRedirect: bare code, full address-bar URL (state surfaced),
 *    host-less / bare-query inputs, provider `?error=` surfacing, no-code
 *    and empty-input failures.
 *  - exchangeAuthCode: the token POST body (code + verifier + redirect_uri).
 *  - mintAuthCodeToken orchestration: pending-flow + --code completion (bare
 *    code and full URL with state), state-mismatch rejection (pending flow
 *    survives), --code with no pending flow fail-closed, the refresh option
 *    via the stored refresh token.
 *
 * The token POST goes through global `fetch` (stubbed).
 */

import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	generatePkcePair,
	generateState,
	buildAuthorizeUrl,
	parsePastedRedirect,
	mintAuthCodeToken,
	REDIRECT_URI,
} from "../core/oauth-flow.js";
import { exchangeAuthCode, OAuthTokenMissingError } from "../core/auth.js";
import {
	readToken,
	writeToken,
	readPendingFlow,
	setOAuthDir,
	slotKey,
} from "../core/oauth-store.js";
import { writeJson0600 } from "../core/fs-0600.js";
import { writeSecret, setSecretsDir } from "../core/secrets-store.js";
import type { OAuth2Auth } from "../core/api-guide-types.js";
import { stubTokenEndpoint, tokenResponse } from "./test-utils.js";

const TOKEN_URL = "https://token.example.com/oauth/token";
const AUTHORIZE_URL = "https://api.example.com/oauth/authorize";

function makeAuthCodeAuth(overrides: Partial<OAuth2Auth> = {}): OAuth2Auth {
	return {
		kind: "oauth2",
		grant: "authorization_code",
		tokenUrl: TOKEN_URL,
		// Store-ref semantics — resolved per-user from the secrets store.
		clientId: { secret: "client_id" },
		// optional: true — tests below that don't provision the secret exercise
		// the PKCE public-client path; oauth.exchange provisions it and asserts
		// the confidential-client body.
		clientSecret: { secret: "client_secret", optional: true },
		authorizeUrl: AUTHORIZE_URL,
		...overrides,
	};
}

let tmpSecrets: string;
let tmpOAuth: string;

beforeAll(() => {
	tmpSecrets = mkdtempSync(join(tmpdir(), "host-oauthflow-secrets-"));
	tmpOAuth = mkdtempSync(join(tmpdir(), "host-oauthflow-tokens-"));
	setSecretsDir(tmpSecrets);
	setOAuthDir(tmpOAuth);
});

afterAll(() => {
	vi.unstubAllGlobals();
	rmSync(tmpSecrets, { recursive: true, force: true });
	rmSync(tmpOAuth, { recursive: true, force: true });
});

// ═══════════════════════════════════════════════════════════════════
// PKCE + authorize URL
// ═══════════════════════════════════════════════════════════════════

describe("PKCE pair + authorize URL", () => {
	it("generates a verifier and its S256 challenge", () => {
		const { verifier, challenge } = generatePkcePair();
		expect(verifier.length).toBeGreaterThan(40);
		// challenge = base64url(SHA-256(verifier)) — recompute to prove it.
		expect(challenge).toBe(
			createHash("sha256").update(verifier).digest("base64url"),
		);
	});

	it("builds the authorize URL with code + PKCE + state", () => {
		const auth = makeAuthCodeAuth({ scopes: ["read", "read:statuses"] });
		// clientId is a store NAME — the caller passes the resolved value.
		const url = new URL(
			buildAuthorizeUrl(auth, REDIRECT_URI, "CHALLENGE", "STATE", "MY_CLIENT"),
		);
		expect(url.origin + url.pathname).toBe(AUTHORIZE_URL);
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("client_id")).toBe("MY_CLIENT");
		expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
		expect(url.searchParams.get("scope")).toBe("read read:statuses");
		expect(url.searchParams.get("state")).toBe("STATE");
		expect(url.searchParams.get("code_challenge")).toBe("CHALLENGE");
		expect(url.searchParams.get("code_challenge_method")).toBe("S256");
	});

	it("spreads declared authorizeParams after the built-ins (gdrive pair verbatim; built-ins unchanged)", () => {
		const auth = makeAuthCodeAuth({
			scopes: ["read"],
			authorizeParams: { access_type: "offline", prompt: "consent" },
		});
		const url = new URL(
			buildAuthorizeUrl(auth, REDIRECT_URI, "CHALLENGE", "STATE", "MY_CLIENT"),
		);
		expect(url.searchParams.get("access_type")).toBe("offline");
		expect(url.searchParams.get("prompt")).toBe("consent");
		// Built-ins unchanged by the spread.
		expect(url.searchParams.get("response_type")).toBe("code");
		expect(url.searchParams.get("client_id")).toBe("MY_CLIENT");
		expect(url.searchParams.get("scope")).toBe("read");
		expect(url.searchParams.get("state")).toBe("STATE");
	});

	it("rejects an authorizeParams key colliding with a built-in (every mint path passes through here)", () => {
		for (const key of ["scope", "state", "redirect_uri"]) {
			const auth = makeAuthCodeAuth({ authorizeParams: { [key]: "override" } });
			expect(() =>
				buildAuthorizeUrl(
					auth,
					REDIRECT_URI,
					"CHALLENGE",
					"STATE",
					"MY_CLIENT",
				),
			).toThrow(new RegExp(`'${key}' collides with a built-in`));
		}
	});
});

// ═══════════════════════════════════════════════════════════════════
// parsePastedRedirect — the paste is the only completion input
// ═══════════════════════════════════════════════════════════════════

describe("parsePastedRedirect", () => {
	it("accepts the full redirect URL (documented default) with state", () => {
		const r = parsePastedRedirect(
			`http://127.0.0.1/callback?code=CB&state=${generateState()}`,
		);
		expect(r.code).toBe("CB");
		expect(r.state).toBeDefined();
	});

	it("accepts a host-less redirect URL", () => {
		const r = parsePastedRedirect("localhost/callback?code=CB&state=ST");
		expect(r.code).toBe("CB");
		expect(r.state).toBe("ST");
	});

	it("accepts a bare query string", () => {
		expect(parsePastedRedirect("code=CB&state=ST")).toEqual({
			code: "CB",
			state: "ST",
		});
	});

	it("accepts a bare code (state check skipped — pi never sees it)", () => {
		expect(parsePastedRedirect("CB-RAW-VALUE")).toEqual({
			code: "CB-RAW-VALUE",
		});
	});

	it("tolerates surrounding whitespace and other params", () => {
		const r = parsePastedRedirect(
			"  http://127.0.0.1/callback?foo=1&code=CB&bar=2&state=ST  ",
		);
		expect(r.code).toBe("CB");
		expect(r.state).toBe("ST");
	});

	it("surfaces the provider's error + description", () => {
		expect(() =>
			parsePastedRedirect(
				"http://127.0.0.1/callback?error=access_denied&error_description=User+cancelled",
			),
		).toThrow("access_denied — User cancelled");
	});

	it("treats a bare base64-padded code as a code, not a query", () => {
		expect(parsePastedRedirect("AQBBx9f-_2a==")).toEqual({
			code: "AQBBx9f-_2a==",
		});
	});

	it("rejects a query with no code", () => {
		expect(() => parsePastedRedirect("state=ST")).toThrow("no `code`");
	});

	it("rejects an empty paste", () => {
		expect(() => parsePastedRedirect("   ")).toThrow("empty");
	});
});

// ═══════════════════════════════════════════════════════════════════
// exchangeAuthCode — the token POST
// ═══════════════════════════════════════════════════════════════════

describe("exchangeAuthCode", () => {
	it("POSTs grant_type=authorization_code with code + verifier + redirect_uri", async () => {
		writeSecret("oauth.exchange", "client_id", "MY_CLIENT");
		writeSecret("oauth.exchange", "client_secret", "S3CRET");
		const auth = makeAuthCodeAuth();
		stubTokenEndpoint((url, init) => {
			expect(url).toBe(TOKEN_URL);
			const body = String(init.body);
			expect(body).toContain("grant_type=authorization_code");
			expect(body).toContain("code=THE-CODE");
			expect(body).toContain("code_verifier=VERIFIER");
			expect(body).toContain(
				"redirect_uri=" + encodeURIComponent(REDIRECT_URI),
			);
			expect(body).toContain("client_secret=S3CRET");
			return tokenResponse({
				access_token: "EXCHANGED",
				refresh_token: "RT",
				expires_in: 3600,
			});
		});

		const token = await exchangeAuthCode(
			auth,
			"oauth.exchange",
			"THE-CODE",
			REDIRECT_URI,
			"VERIFIER",
		);
		expect(token.accessToken).toBe("EXCHANGED");
		expect(token.refreshToken).toBe("RT");
	});
});

// ═══════════════════════════════════════════════════════════════════
// mintAuthCodeToken — orchestration
// ═══════════════════════════════════════════════════════════════════

describe("mintAuthCodeToken", () => {
	function headlessCtx() {
		return { hasUI: false, ui: { notify: vi.fn() } } as any;
	}

	it("headless: prints the URL with the redirect convention, persists the pending flow, and --code completes it", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.manual", "client_id", "MY_CLIENT");
		const ctx = headlessCtx();
		stubTokenEndpoint(() =>
			tokenResponse({
				access_token: "MANUAL",
				refresh_token: "RT",
				expires_in: 3600,
			}),
		);

		// The headless nudge teaches the --code completion path.
		await expect(
			mintAuthCodeToken(auth, "oauth.manual", ctx, {}),
		).rejects.toThrow(/--code/);
		// Pending flow persisted with the verifier that produced the challenge.
		const pending = readPendingFlow(
			"oauth.manual",
			"authorization_code",
			TOKEN_URL,
		);
		expect(pending).not.toBeNull();
		expect(pending?.redirectUri).toBe(REDIRECT_URI);
		const text = ctx.ui.notify.mock.calls
			.map((c: unknown[]) => c[0])
			.join("\n");
		expect(text).toContain("127.0.0.1/callback"); // registration convention
		const url = text.match(/https?:\/\/\S*code_challenge=\S+/)?.[0];
		expect(url).toContain("code_challenge=");
		expect(url).toContain("redirect_uri=" + encodeURIComponent(REDIRECT_URI));

		// --code completes with the persisted verifier and stamps the store.
		const token = await mintAuthCodeToken(auth, "oauth.manual", ctx, {
			code: "PASTED",
		});
		expect(token.accessToken).toBe("MANUAL");
		expect(
			readToken("oauth.manual", "authorization_code", TOKEN_URL)?.accessToken,
		).toBe("MANUAL");
		expect(
			readPendingFlow("oauth.manual", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("redirectUri override: authorize URL + pending record + exchange all carry the same value", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.ruri", "client_id", "MY_CLIENT");
		const CUSTOM = "http://localhost:5173/callback"; // Twitch-style spelling
		const seenBodies: string[] = [];
		stubTokenEndpoint((_url, init) => {
			seenBodies.push(String(init.body));
			return tokenResponse({
				access_token: "CUSTOM",
				refresh_token: "RT",
				expires_in: 3600,
			});
		});
		const ctx = headlessCtx();

		await expect(
			mintAuthCodeToken(auth, "oauth.ruri", ctx, {
				redirectUri: CUSTOM,
			}),
		).rejects.toThrow(/--code/);
		// Pending record remembers the override (the --code completion reads it).
		const pending = readPendingFlow(
			"oauth.ruri",
			"authorization_code",
			TOKEN_URL,
		);
		expect(pending?.redirectUri).toBe(CUSTOM);
		const text = ctx.ui.notify.mock.calls
			.map((c: unknown[]) => c[0])
			.join("\n");
		const url = text.match(/https?:\/\/\S*code_challenge=\S+/)?.[0];
		expect(url).toContain("redirect_uri=" + encodeURIComponent(CUSTOM));
		expect(url).not.toContain(encodeURIComponent(REDIRECT_URI));

		// --code completion: the pending record supplies the SAME URI (RFC 6749
		// §4.1.3) — no flag re-supply, and the default would be wrong here.
		const token = await mintAuthCodeToken(auth, "oauth.ruri", ctx, {
			code: "PASTED",
		});
		expect(token.accessToken).toBe("CUSTOM");
		expect(seenBodies[0]).toContain(
			"redirect_uri=" + encodeURIComponent(CUSTOM),
		);
		// The registration hint echoes the actual URI, not the const.
		expect(text).toContain(`'${CUSTOM}'`);
	});

	it("--code accepts the full redirect URL and validates the state", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.state", "client_id", "MY_CLIENT");
		stubTokenEndpoint(() =>
			tokenResponse({ access_token: "STATEFUL", expires_in: 3600 }),
		);
		await expect(
			mintAuthCodeToken(auth, "oauth.state", headlessCtx(), {}),
		).rejects.toBeInstanceOf(OAuthTokenMissingError);
		const pending = readPendingFlow(
			"oauth.state",
			"authorization_code",
			TOKEN_URL,
		);
		expect(pending).not.toBeNull();

		// Mismatched state → rejected, pending flow survives for a retry.
		const pasted = `http://127.0.0.1/callback?code=X&state=WRONG-${pending?.state}`;
		await expect(
			mintAuthCodeToken(auth, "oauth.state", headlessCtx(), { code: pasted }),
		).rejects.toThrow("state mismatch");
		expect(
			readPendingFlow("oauth.state", "authorization_code", TOKEN_URL),
		).not.toBeNull();

		// Matching state → completes.
		const good = `http://127.0.0.1/callback?code=GOOD&state=${pending?.state}`;
		const token = await mintAuthCodeToken(auth, "oauth.state", headlessCtx(), {
			code: good,
		});
		expect(token.accessToken).toBe("STATEFUL");
		expect(
			readToken("oauth.state", "authorization_code", TOKEN_URL)?.accessToken,
		).toBe("STATEFUL");
		expect(
			readPendingFlow("oauth.state", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("--code surfaces a provider ?error= paste", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.denied", "client_id", "MY_CLIENT");
		await expect(
			mintAuthCodeToken(auth, "oauth.denied", headlessCtx(), {}),
		).rejects.toBeInstanceOf(OAuthTokenMissingError);
		await expect(
			mintAuthCodeToken(auth, "oauth.denied", headlessCtx(), {
				code: "http://127.0.0.1/callback?error=access_denied&error_description=Nope",
			}),
		).rejects.toThrow("access_denied — Nope");
		// The pending flow survives a failed paste — the user can retry.
		expect(
			readPendingFlow("oauth.denied", "authorization_code", TOKEN_URL),
		).not.toBeNull();
	});

	it("--code with no pending flow fails closed", async () => {
		const auth = makeAuthCodeAuth();
		await expect(
			mintAuthCodeToken(auth, "oauth.nopending", headlessCtx(), {
				code: "X",
			}),
		).rejects.toBeInstanceOf(OAuthTokenMissingError);
	});

	it("a pending record missing `state` is rejected at read time (no flow, fail-closed)", () => {
		const auth = makeAuthCodeAuth();
		// Hand-corrupted file — the write path always emits full records; this
		// partial-entry shape is what isEntry must reject (readJsonMap drops it).
		writeJson0600(join(tmpOAuth, "oauth.partial.pending.json"), {
			[slotKey("authorization_code", TOKEN_URL)]: {
				verifier: "V",
				redirectUri: REDIRECT_URI,
			},
		});
		expect(
			readPendingFlow("oauth.partial", auth.grant, auth.tokenUrl),
		).toBeNull();
	});

	it("refresh: true forces a refresh via the stored refresh token (no re-consent)", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.force", "client_id", "MY_CLIENT");
		writeSecret("oauth.force", "client_secret", "S3CRET");
		writeToken("oauth.force", "authorization_code", TOKEN_URL, {
			accessToken: "OLD",
			refreshToken: "RT-1",
			expiresAt: Date.now() + 300_000, // still fresh — refresh is forced
		});
		stubTokenEndpoint((_url, init) => {
			expect(String(init.body)).toContain("grant_type=refresh_token");
			expect(String(init.body)).toContain("refresh_token=RT-1");
			return tokenResponse({
				access_token: "FRESH",
				refresh_token: "RT-2",
				expires_in: 3600,
			});
		});

		const token = await mintAuthCodeToken(auth, "oauth.force", headlessCtx(), {
			refresh: true,
		});
		expect(token.accessToken).toBe("FRESH");
		expect(
			readToken("oauth.force", "authorization_code", TOKEN_URL)?.refreshToken,
		).toBe("RT-2");
	});

	it("refresh: true keeps the old refresh token when the response omits one (RFC 6749 §6)", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.keep_rt", "client_id", "MY_CLIENT");
		writeSecret("oauth.keep_rt", "client_secret", "S3CRET");
		writeToken("oauth.keep_rt", "authorization_code", TOKEN_URL, {
			accessToken: "OLD",
			refreshToken: "RT-1",
			expiresAt: Date.now() + 300_000,
		});
		stubTokenEndpoint(() =>
			// No refresh_token in the response — the existing refresh token remains valid.
			tokenResponse({ access_token: "FRESH", expires_in: 3600 }),
		);

		const token = await mintAuthCodeToken(
			auth,
			"oauth.keep_rt",
			headlessCtx(),
			{
				refresh: true,
			},
		);
		expect(token.accessToken).toBe("FRESH");
		expect(
			readToken("oauth.keep_rt", "authorization_code", TOKEN_URL)?.refreshToken,
		).toBe("RT-1");
	});

	it("refresh: true with no refresh token falls through to a fresh authorize URL", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.norefresh", "client_id", "MY_CLIENT");
		const ctx = headlessCtx();
		await expect(
			mintAuthCodeToken(auth, "oauth.norefresh", ctx, { refresh: true }),
		).rejects.toBeInstanceOf(OAuthTokenMissingError);
		// Fell through to the authorize path → pending flow written.
		expect(
			readPendingFlow("oauth.norefresh", "authorization_code", TOKEN_URL),
		).not.toBeNull();
	});

	it("interactive (hasUI): prompts for the paste and completes inline", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.prompt", "client_id", "MY_CLIENT");
		stubTokenEndpoint(() =>
			tokenResponse({ access_token: "PROMPTED", expires_in: 3600 }),
		);
		let pending: ReturnType<typeof readPendingFlow>;
		const ctx = {
			hasUI: true,
			ui: {
				notify: vi.fn(),
				input: async () => {
					// The pending flow is written BEFORE the prompt so the paste
					// can be validated against the generated state.
					pending = readPendingFlow(
						"oauth.prompt",
						"authorization_code",
						TOKEN_URL,
					);
					return `http://127.0.0.1/callback?code=CB&state=${pending?.state}`;
				},
			},
		} as any;

		const token = await mintAuthCodeToken(auth, "oauth.prompt", ctx, {});
		expect(token.accessToken).toBe("PROMPTED");
		expect(
			readToken("oauth.prompt", "authorization_code", TOKEN_URL)?.accessToken,
		).toBe("PROMPTED");
		expect(
			readPendingFlow("oauth.prompt", "authorization_code", TOKEN_URL),
		).toBeNull();
	});

	it("interactive: a failed paste re-prompts instead of aborting; escape still cancels", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.retry", "client_id", "MY_CLIENT");
		stubTokenEndpoint(() =>
			tokenResponse({ access_token: "RETRIED", expires_in: 3600 }),
		);
		let pending: ReturnType<typeof readPendingFlow>;
		let pastes: (string | undefined)[];
		const input = vi.fn();
		const ctx = {
			hasUI: true,
			ui: {
				notify: vi.fn(),
				input: async () => {
					input();
					if (!pending) {
						pending = readPendingFlow(
							"oauth.retry",
							"authorization_code",
							TOKEN_URL,
						);
						pastes = [
							// 1st: wrong state → rejected, re-prompt
							`http://127.0.0.1/callback?code=BAD&state=WRONG`,
							// 2nd: correct → completes
							`http://127.0.0.1/callback?code=CB&state=${pending?.state}`,
						];
					}
					return pastes!.shift();
				},
			},
		} as any;

		const token = await mintAuthCodeToken(auth, "oauth.retry", ctx, {});
		expect(input).toHaveBeenCalledTimes(2);
		expect(token.accessToken).toBe("RETRIED");
		expect(
			readPendingFlow("oauth.retry", "authorization_code", TOKEN_URL),
		).toBeNull();
		const warned = ctx.ui.notify.mock.calls
			.map((c: unknown[]) => c[0] as string)
			.join("\n");
		expect(warned).toContain("state mismatch");
	});

	// The recovery input (opened by Esc at the paste) is routed by TITLE —
	// keying a double on pending-flow state would feed a synthetic paste into
	// it and mask the restart path instead of exercising it.
	const RECOVERY_TITLE = "Redirect URI — Enter to keep";

	it.each([
		["empty Enter", ""],
		// a prefilling client submits the default on plain Enter — same keep path
		["a re-typed identical URI", REDIRECT_URI],
	])(
		"recovery input: %s keeps the flow — paste re-prompts, pending unchanged, already-issued code stays valid",
		async (_label, keep) => {
			const auth = makeAuthCodeAuth();
			writeSecret("oauth.recovery", "client_id", "MY_CLIENT");
			stubTokenEndpoint(() =>
				tokenResponse({ access_token: "REPASTE", expires_in: 3600 }),
			);
			let firstState: string | undefined;
			let recoveryCalls = 0;
			const notify = vi.fn();
			const ctx = {
				hasUI: true,
				ui: {
					notify,
					input: async (title: string) => {
						if (title.includes(RECOVERY_TITLE)) {
							recoveryCalls++;
							// The current redirect URI is what's being kept or replaced.
							expect(title).toContain(REDIRECT_URI);
							return keep; // keep → paste again
						}
						const pending = readPendingFlow(
							"oauth.recovery",
							"authorization_code",
							TOKEN_URL,
						);
						if (!firstState) {
							firstState = pending?.state;
							return undefined; // Esc at the paste → recovery input
						}
						// Same verifier/state as the first paste — nothing was rewritten.
						expect(pending?.state).toBe(firstState);
						return `http://127.0.0.1/callback?code=CB&state=${pending?.state}`;
					},
				},
			} as any;

			const token = await mintAuthCodeToken(auth, "oauth.recovery", ctx, {});
			expect(token.accessToken).toBe("REPASTE");
			expect(recoveryCalls).toBe(1);
			// No second authorize-URL build — the keep re-prompts the paste only.
			expect(
				notify.mock.calls.filter((c: unknown[]) =>
					String(c[0]).includes("code_challenge"),
				),
			).toHaveLength(1);
		},
	);

	it("recovery input: a typed URI restarts the flow — regenerated pending, second authorize build, edited URI persisted", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.restart", "client_id", "MY_CLIENT");
		const CUSTOM = "http://localhost:5173/callback";
		const seenBodies: string[] = [];
		stubTokenEndpoint((_url, init) => {
			seenBodies.push(String(init.body));
			return tokenResponse({ access_token: "RESTARTED", expires_in: 3600 });
		});
		let firstState: string | undefined;
		const notify = vi.fn();
		const ctx = {
			hasUI: true,
			ui: {
				notify,
				input: async (title: string) => {
					if (title.includes(RECOVERY_TITLE)) {
						expect(title).toContain(REDIRECT_URI);
						return CUSTOM;
					}
					const pending = readPendingFlow(
						"oauth.restart",
						"authorization_code",
						TOKEN_URL,
					);
					if (!firstState) {
						firstState = pending?.state;
						return undefined; // Esc at the paste → recovery input
					}
					// Restart regenerated the pending flow and persisted the edit.
					expect(pending?.state).not.toBe(firstState);
					expect(pending?.redirectUri).toBe(CUSTOM);
					return `${CUSTOM}?code=CB&state=${pending?.state}`;
				},
			},
		} as any;

		const token = await mintAuthCodeToken(auth, "oauth.restart", ctx, {});
		expect(token.accessToken).toBe("RESTARTED");
		// Second authorize-URL build (the restart).
		expect(
			notify.mock.calls.filter((c: unknown[]) =>
				String(c[0]).includes("code_challenge"),
			),
		).toHaveLength(2);
		// The exchange used the edited URI (RFC 6749 §4.1.3).
		expect(seenBodies[0]).toContain(
			"redirect_uri=" + encodeURIComponent(CUSTOM),
		);
	});

	it("recovery input: Esc there falls through to the existing cancel path; the pending flow survives", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.recesc", "client_id", "MY_CLIENT");
		let recoveryCalls = 0;
		const ctx = {
			hasUI: true,
			ui: {
				notify: vi.fn(),
				input: async (title: string) => {
					if (title.includes(RECOVERY_TITLE)) recoveryCalls++;
					return undefined; // Esc at the paste, then Esc at recovery
				},
			},
		} as any;

		await expect(
			mintAuthCodeToken(auth, "oauth.recesc", ctx, {}),
		).rejects.toBeInstanceOf(OAuthTokenMissingError);
		// The aborted Esc was the recovery input's, not the paste's.
		expect(recoveryCalls).toBe(1);
		expect(
			readPendingFlow("oauth.recesc", "authorization_code", TOKEN_URL),
		).not.toBeNull();
	});

	it("recovery input: the failed-paste retry notify offers recovery options, not a plain cancel", async () => {
		const auth = makeAuthCodeAuth();
		writeSecret("oauth.reccopy", "client_id", "MY_CLIENT");
		let firstPaste = true;
		const ctx = {
			hasUI: true,
			ui: {
				notify: vi.fn(),
				input: async (title: string) => {
					if (title.includes(RECOVERY_TITLE)) return undefined; // Esc → abort
					if (firstPaste) {
						firstPaste = false;
						// A failed paste (wrong state) fires the retry notify.
						return "http://127.0.0.1/callback?code=CB&state=WRONG";
					}
					return undefined; // Esc at the second paste
				},
			},
		} as any;

		await expect(
			mintAuthCodeToken(auth, "oauth.reccopy", ctx, {}),
		).rejects.toBeInstanceOf(OAuthTokenMissingError);
		const warned = (ctx.ui.notify as ReturnType<typeof vi.fn>).mock.calls
			.map((c: unknown[]) => String(c[0]))
			.join("\n");
		expect(warned).toContain("escape for recovery options");
		expect(warned).not.toContain("escape to cancel");
	});

	it("pending flows are slot-isolated: two issuers on one domain don't consume each other's verifier", async () => {
		const TT2 = "https://other-issuer.example.com/oauth/token";
		const authA = makeAuthCodeAuth(); // tokenUrl = TOKEN_URL
		const authB = makeAuthCodeAuth({ tokenUrl: TT2 });
		writeSecret("oauth.slots", "client_id", "MY_CLIENT");
		// Start both flows on the same domain (different issuers → different
		// slots; both pending entries coexist in one <domain>.pending.json).
		await expect(
			mintAuthCodeToken(authA, "oauth.slots", headlessCtx(), {}),
		).rejects.toThrow(/--code/);
		await expect(
			mintAuthCodeToken(authB, "oauth.slots", headlessCtx(), {}),
		).rejects.toThrow(/--code/);
		expect(
			readPendingFlow("oauth.slots", "authorization_code", TOKEN_URL),
		).not.toBeNull();
		expect(
			readPendingFlow("oauth.slots", "authorization_code", TT2),
		).not.toBeNull();

		// Completing slot A with a valid paste consumes ONLY A's pending entry.
		const pendingA = readPendingFlow(
			"oauth.slots",
			"authorization_code",
			TOKEN_URL,
		);
		stubTokenEndpoint(() => tokenResponse({ access_token: "COMPLETED-A" }));
		const token = await mintAuthCodeToken(authA, "oauth.slots", headlessCtx(), {
			code: `code=CODE-A&state=${pendingA!.state}`,
		});
		expect(token.accessToken).toBe("COMPLETED-A");
		expect(
			readPendingFlow("oauth.slots", "authorization_code", TOKEN_URL),
		).toBeNull();
		// Slot B's pending flow (its verifier) survives untouched.
		expect(
			readPendingFlow("oauth.slots", "authorization_code", TT2),
		).not.toBeNull();
	});
});
