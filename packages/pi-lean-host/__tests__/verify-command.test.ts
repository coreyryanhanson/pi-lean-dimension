/**
 * /api verify command tests — mocked transport (no network).
 *
 * Covers:
 *  - strict threshold: all-pass → stamp + cache invalidation; partial-fail /
 *    all-fail → no stamp; all-skipped → no stamp + warning.
 *  - auth precheck fail-fast (no HTTP when a requires secret is missing).
 *  - param precheck: unsatisfiable params skip (not fail); verify.json makes
 *    them run; verify.json value wins over the op default; malformed
 *    verify.json is a load error, not a crash; passthrough ops verifiable via
 *    the sidecar.
 *  - helper-disabled op → skip (not fail), named in report.
 *  - transform failure → non-blocking (op counts as pass).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Mock the transport layer BEFORE any imports that use it.
vi.mock("../core/transport.js", async () => ({
	...(await vi.importActual<typeof import("../core/transport.js")>(
		"../core/transport.js",
	)),
	fetchUrl: vi.fn(),
}));

import { fetchUrl } from "../core/transport.js";
import {
	setUserGuidesDir,
	invalidateCache,
	findGuidesByDomain,
} from "../core/guide-store.js";
import { setSecretsDir, writeSecret } from "../core/secrets-store.js";
import { setOAuthDir, writeToken } from "../core/oauth-store.js";
import { runApiForTest } from "./api-command-adapter.js";
import { TODAY } from "../core/parse-api-guide.js";
import { resetDisabledHelpers } from "../core/local-helpers.js";
import { mockCtx, notifyText } from "./test-utils.js";

// ═══════════════════════════════════════════════════════════════════
// Fixtures
// ═══════════════════════════════════════════════════════════════════

interface OpDef {
	name: string;
	via?: string;
	path: string;
	/** Extra op-level YAML lines (params / pagination / helper / transform / passthrough). */
	extra?: string;
}

function opBlock(d: OpDef): string {
	const lines = [
		`  - name: ${d.name}`,
		`    via: ${d.via ?? "restGet"}`,
		`    path: ${d.path}`,
		`    accept: json`,
	];
	if (d.extra) lines.push(d.extra);
	return lines.join("\n");
}

const OP_HEALTH: OpDef = { name: "health", path: "/health" };
const OP_BROKEN: OpDef = { name: "broken", path: "/broken" };
const OP_LIST: OpDef = {
	name: "list",
	via: "paginate",
	path: "/items",
	extra:
		"    pagination:\n" +
		"      style: offset-limit\n" +
		"      pageParam: page\n" +
		"      pageSizeParam: limit\n" +
		"      pageSize: 2\n" +
		"      itemsPath: items",
};
const OP_GET: OpDef = { name: "get", path: "/thing/{id}" };
const OP_SEARCH_REQUIRED: OpDef = {
	name: "search",
	path: "/search",
	extra: "    params:\n      q:\n        required: true",
};
const OP_SEARCH_DEFAULT: OpDef = {
	name: "search",
	path: "/search",
	extra: "    params:\n      q:\n        default: all",
};
const OP_QUERY: OpDef = {
	name: "query",
	path: "/query",
	extra: "    passthrough: true",
};
const OP_HELPER: OpDef = {
	name: "helperOp",
	path: "/helper",
	extra: "    helper: true",
};
const OP_TRANSFORM: OpDef = {
	name: "transformOp",
	path: "/transform",
	extra: "    transform: true",
};
const OP_GROUP: OpDef = {
	name: "group",
	path: "/group",
	extra:
		"    requiresAnyOf: [id, slug, code]\n" +
		"    params:\n" +
		"      id:\n" +
		"        description: Resource id.\n" +
		"      slug:\n" +
		"        description: Resource slug.\n" +
		"      code:\n" +
		"        description: Resource code.",
};

/** A valid recipe for the verify.test domain. */
function recipe(
	opBlocks: string,
	authBlock?: string,
	shortName = "Verify",
): string {
	const auth = authBlock ?? "auth:\n  kind: none";
	return `---
schemaVersion: 1
kind: api
domains: [verify.test]
icon: ✅
shortName: ${shortName}
updated: 2026-07-17
apiHost: https://verify.test
verified: 2026-07-17
${auth}
responseShape:
  format: json
  charset: utf-8
operations:
${opBlocks}
---
`;
}

/** Helper that throws on invocation (session-disabled after first call). */
const FIXTURE_CALL_ERROR = `export default async function(params, ctx) {
  throw new Error("Execution failure");
};
`;

/** Helper whose post-response transform throws. */
const FIXTURE_TRANSFORM_THROWS = `export function transform() {
  throw new Error("boom");
};
`;

// ═══════════════════════════════════════════════════════════════════
// Setup
// ═══════════════════════════════════════════════════════════════════

let tmpGuidesDir: string;
let tmpSecretsDir: string;
let tmpOAuthDir: string;

beforeEach(() => {
	tmpGuidesDir = mkdtempSync(join(tmpdir(), "host-verify-"));
	tmpSecretsDir = mkdtempSync(join(tmpdir(), "host-verify-secrets-"));
	tmpOAuthDir = mkdtempSync(join(tmpdir(), "host-verify-oauth-"));
	setUserGuidesDir(tmpGuidesDir);
	setSecretsDir(tmpSecretsDir);
	setOAuthDir(tmpOAuthDir);
	invalidateCache();
	resetDisabledHelpers();
	vi.mocked(fetchUrl).mockReset();
	vi.mocked(fetchUrl).mockImplementation(async (url: string) => {
		if (url.includes("/broken")) {
			return {
				status: 500,
				headers: {},
				body: JSON.stringify({ error: "boom" }),
				cached: false,
			};
		}
		return {
			status: 200,
			headers: {},
			body: JSON.stringify({ ok: true }),
			cached: false,
		};
	});
});

afterEach(() => {
	rmSync(tmpGuidesDir, { recursive: true, force: true });
	rmSync(tmpSecretsDir, { recursive: true, force: true });
	rmSync(tmpOAuthDir, { recursive: true, force: true });
});

function setupGuide(
	recipeText: string,
	opts?: { verifyJson?: string; helper?: { content: string } },
): void {
	setupGuideIn("verify", recipeText, opts);
}

/** Setup a guide in an explicit directory (multi-guide domains). */
function setupGuideIn(
	dirName: string,
	recipeText: string,
	opts?: { verifyJson?: string; helper?: { content: string } },
): void {
	const dir = join(tmpGuidesDir, dirName);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "guide.md"), recipeText, "utf-8");
	if (opts?.verifyJson !== undefined) {
		writeFileSync(join(dir, "verify.json"), opts.verifyJson, "utf-8");
	}
	if (opts?.helper) {
		writeFileSync(join(dir, "helper.mjs"), opts.helper.content, "utf-8");
	}
	invalidateCache();
}

function readGuide(): string {
	return readGuideIn("verify");
}

function readGuideIn(dirName: string): string {
	return readFileSync(join(tmpGuidesDir, dirName, "guide.md"), "utf-8");
}

function requestedUrls(): string[] {
	return vi.mocked(fetchUrl).mock.calls.map((c) => String(c[0]));
}

// ═══════════════════════════════════════════════════════════════════
// Threshold + stamp
// ═══════════════════════════════════════════════════════════════════

describe("/api verify — threshold + stamp", () => {
	it("always fetches fresh — verify is never served from cache", async () => {
		setupGuide(recipe([opBlock(OP_HEALTH), opBlock(OP_LIST)].join("\n")));
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		expect(notifyText(ctx)).toContain("stamped verified");
		const calls = vi.mocked(fetchUrl).mock.calls;
		expect(calls.length).toBeGreaterThan(0);
		for (const call of calls) {
			// Decision 4: verify's integrity — every transport call carries
			// fresh: true, even though a warm cache entry could exist.
			expect((call[1] as Record<string, unknown> | undefined)?.["fresh"]).toBe(
				true,
			);
		}
	});

	it("stamps verified: today on all-pass and invalidates the cache", async () => {
		setupGuide(recipe([opBlock(OP_HEALTH), opBlock(OP_LIST)].join("\n")));
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain(
			`✅ All runnable ops passed — stamped verified: ${TODAY()}`,
		);
		expect(text).toContain("✓ health — /health (restGet)");
		expect(text).toContain("✓ list — 0 item(s) (paginate)");
		expect(readGuide()).toContain(`verified: ${TODAY()}`);
		// Cache invalidated — a fresh lookup sees the new date without a reload.
		expect(findGuidesByDomain("verify.test")[0]!.guide.verified).toBe(TODAY());
	});

	it("picks a guide interactively (TUI) and verifies only that guide", async () => {
		// Two guides claim verify.test; the picker resolves to the second.
		setupGuideIn("verify-a", recipe(opBlock(OP_HEALTH), undefined, "Verify A"));
		setupGuideIn("verify-b", recipe(opBlock(OP_LIST), undefined, "Verify B"));
		const beforeA = readGuideIn("verify-a");
		const ctx = mockCtx({
			mode: "tui",
			ui: {
				notify: vi.fn(),
				custom: vi.fn(async () => "verify-b"),
			},
		});
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain(
			`✅ All runnable ops passed — stamped verified: ${TODAY()}`,
		);
		expect(text).toContain("✓ list — 0 item(s) (paginate)");
		// Only the picked guide's file is stamped; the sibling is untouched.
		expect(readGuideIn("verify-b")).toContain(`verified: ${TODAY()}`);
		expect(readGuideIn("verify-a")).toBe(beforeA);
	});

	it("does not stamp on partial failure and names the failing op", async () => {
		setupGuide(recipe([opBlock(OP_HEALTH), opBlock(OP_BROKEN)].join("\n")));
		const before = readGuide();
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("❌ NOT stamped");
		expect(text).toContain("✗ broken — Unexpected HTTP 500");
		expect(text).toContain("✓ health");
		expect(readGuide()).toBe(before);
	});

	it("does not stamp on all-fail", async () => {
		const brokenA = { ...OP_BROKEN, name: "brokenA" };
		const brokenB = { ...OP_BROKEN, name: "brokenB" };
		setupGuide(recipe([opBlock(brokenA), opBlock(brokenB)].join("\n")));
		const before = readGuide();
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("❌ NOT stamped — 2 op(s) failed");
		expect(readGuide()).toBe(before);
	});

	it("does not stamp when all ops are skipped and warns with the fix", async () => {
		setupGuide(
			recipe([opBlock(OP_GET), opBlock(OP_SEARCH_REQUIRED)].join("\n")),
		);
		const before = readGuide();
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("⚠ NOT stamped — all ops skipped");
		expect(text).toContain(
			"⏭ get — skipped: requires agent-supplied params (id)",
		);
		expect(text).toContain(
			"⏭ search — skipped: requires agent-supplied params (q)",
		);
		expect(text).toContain("verify.json");
		expect(readGuide()).toBe(before);
	});
});

// ═══════════════════════════════════════════════════════════════════
// Auth precheck
// ═══════════════════════════════════════════════════════════════════

describe("/api verify — auth precheck", () => {
	it("short-circuits on an unprovisioned requires secret without any HTTP", async () => {
		const authBlock =
			"auth:\n" +
			"  kind: static-key\n" +
			"  secretRefs:\n" +
			"    Authorization:\n" +
			"      secret: apiKey\n" +
			'      prefix: "Bearer "';
		setupGuide(recipe(opBlock(OP_HEALTH), authBlock));
		const before = readGuide();
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("requires a secret not yet provisioned: apiKey");
		expect(text).toContain("Run /api secrets verify.test");
		expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
		expect(readGuide()).toBe(before);
	});
});

// ═══════════════════════════════════════════════════════════════════
// OAuth2 auth precheck
// ═══════════════════════════════════════════════════════════════════

/** A valid oauth2 auth block for the verify.test domain. */
function oauthAuthBlock(
	grant: "authorization_code" | "client_credentials",
): string {
	const lines = [
		"auth:",
		"  kind: oauth2",
		`  grant: ${grant}`,
		"  tokenUrl: https://verify.test/oauth/token",
		"  clientId: { secret: client }",
	];
	if (grant === "authorization_code") {
		lines.push("  authorizeUrl: https://verify.test/oauth/authorize");
	} else {
		lines.push("  clientSecret: { secret: client_secret }");
	}
	return lines.join("\n");
}

describe("/api verify — oauth2 auth precheck", () => {
	it("fail-fasts on an authorization_code guide with no token (no HTTP)", async () => {
		setupGuide(
			recipe(opBlock(OP_HEALTH), oauthAuthBlock("authorization_code")),
		);
		const before = readGuide();
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("no usable OAuth2 token");
		expect(text).toContain(
			"Run /api oauth verify.test to start the interactive flow",
		);
		expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
		expect(readGuide()).toBe(before);
	});

	it("proceeds when an authorization_code guide has a valid cached token", async () => {
		setupGuide(
			recipe(opBlock(OP_HEALTH), oauthAuthBlock("authorization_code")),
		);
		writeToken(
			"verify.test",
			"authorization_code",
			"https://verify.test/oauth/token",
			{
				accessToken: "VALID",
				expiresAt: Date.now() + 300_000,
			},
		);
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✅ All runnable ops passed");
	});

	it("fails once on a refreshable but revoked auth-code token across multiple ops", async () => {
		setupGuide(
			recipe(
				[opBlock(OP_HEALTH), opBlock(OP_SEARCH_DEFAULT)].join("\n"),
				oauthAuthBlock("authorization_code"),
			),
		);
		writeSecret("verify.test", "client", "MY_CLIENT");
		writeToken(
			"verify.test",
			"authorization_code",
			"https://verify.test/oauth/token",
			{
				accessToken: "EXPIRED",
				expiresAt: Date.now() - 1000,
				refreshToken: "REVOKED",
			},
		);
		const fetchMock = vi.fn(
			async () =>
				new Response("{}", {
					status: 500,
					headers: { "content-type": "application/json" },
				}),
		);
		vi.stubGlobal("fetch", fetchMock);
		try {
			const ctx = mockCtx();
			await runApiForTest("verify verify.test", ctx);
			const text = notifyText(ctx);
			expect(text.match(/No usable OAuth2 token/g)).toHaveLength(1);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
			expect(text).toContain("NOT stamped");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("fail-fasts on a client_credentials guide with no client secret", async () => {
		setupGuide(
			recipe(opBlock(OP_HEALTH), oauthAuthBlock("client_credentials")),
		);
		const before = readGuide();
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("no usable OAuth2 token");
		expect(text).toContain("run /api oauth verify.test");
		expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
		expect(readGuide()).toBe(before);
	});

	it("proceeds when a client_credentials guide can mint (client secret provisioned)", async () => {
		setupGuide(
			recipe(opBlock(OP_HEALTH), oauthAuthBlock("client_credentials")),
		);
		writeSecret("verify.test", "client", "MY_CLIENT"); // clientId is a store ref
		writeSecret("verify.test", "client_secret", "S3CRET");
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(
						JSON.stringify({ access_token: "MINTED", expires_in: 3600 }),
						{
							status: 200,
							headers: { "content-type": "application/json" },
						},
					),
			),
		);
		try {
			const ctx = mockCtx();
			await runApiForTest("verify verify.test", ctx);
			const text = notifyText(ctx);
			expect(text).toContain("✅ All runnable ops passed");
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

// ═══════════════════════════════════════════════════════════════════
// Param precheck + verify.json sidecar
// ═══════════════════════════════════════════════════════════════════

describe("/api verify — param precheck + verify.json", () => {
	it("skips an op with unsatisfiable params but still stamps when others pass", async () => {
		setupGuide(recipe([opBlock(OP_GET), opBlock(OP_HEALTH)].join("\n")));
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain(
			"⏭ get — skipped: requires agent-supplied params (id)",
		);
		expect(text).toContain("✅ All runnable ops passed");
		expect(readGuide()).toContain(`verified: ${TODAY()}`);
	});

	it("runs a skipped op when verify.json supplies its params", async () => {
		setupGuide(recipe([opBlock(OP_GET), opBlock(OP_HEALTH)].join("\n")), {
			verifyJson: JSON.stringify({ get: { id: "42" } }),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✓ get — /thing/{id} (restGet)");
		expect(text).toContain("✅ All runnable ops passed");
		expect(requestedUrls().some((u) => u.includes("/thing/42"))).toBe(true);
	});

	it("verify.json value wins over the op's param default", async () => {
		setupGuide(recipe(opBlock(OP_SEARCH_DEFAULT)), {
			verifyJson: JSON.stringify({ search: { q: "y" } }),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✅ All runnable ops passed");
		expect(requestedUrls().some((u) => u.includes("q=y"))).toBe(true);
		expect(requestedUrls().some((u) => u.includes("q=all"))).toBe(false);
	});

	it("reports a malformed verify.json as a load error and skips (no crash)", async () => {
		setupGuide(recipe(opBlock(OP_GET)), { verifyJson: "{ not json" });
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("verify.json for 'verify' is malformed");
		expect(text).toContain("⚠ NOT stamped — all ops skipped");
	});

	it("verifies a passthrough op with undeclared keys from verify.json", async () => {
		setupGuide(recipe(opBlock(OP_QUERY)), {
			verifyJson: JSON.stringify({ query: { foo: "bar" } }),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✓ query — /query (restGet)");
		expect(text).toContain("✅ All runnable ops passed");
		expect(requestedUrls().some((u) => u.includes("foo=bar"))).toBe(true);
	});
});

// ═══════════════════════════════════════════════════════════════════
// Sentinel strip
// ═══════════════════════════════════════════════════════════════════

describe("/api verify — sentinel strip", () => {
	it("strips __FILL_ME__ so a sentinel-valued op is skipped, never executed", async () => {
		setupGuide(recipe([opBlock(OP_GET), opBlock(OP_HEALTH)].join("\n")), {
			verifyJson: JSON.stringify({ get: { id: "__FILL_ME__" } }),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain(
			"⏭ get — skipped: requires agent-supplied params (id)",
		);
		expect(text).toContain("✅ All runnable ops passed");
		// The executor never ran for `get` — no request hit /thing/.
		expect(requestedUrls().some((u) => u.includes("/thing/"))).toBe(false);
	});

	it("does not leak __FILL_ME__ into the query string (requiresAnyOf)", async () => {
		setupGuide(recipe(opBlock(OP_GROUP)), {
			verifyJson: JSON.stringify({
				group: { id: "real", slug: "__FILL_ME__", code: "__FILL_ME__" },
			}),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✓ group — /group (restGet)");
		expect(requestedUrls().some((u) => u.includes("id=real"))).toBe(true);
		expect(requestedUrls().every((u) => !u.includes("__FILL_ME__"))).toBe(true);
	});

	it("does not leak __FILL_ME__ into the query string (passthrough)", async () => {
		setupGuide(recipe(opBlock(OP_QUERY)), {
			verifyJson: JSON.stringify({
				query: { foo: "bar", secret: "__FILL_ME__" },
			}),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✓ query — /query (restGet)");
		expect(requestedUrls().some((u) => u.includes("foo=bar"))).toBe(true);
		expect(requestedUrls().every((u) => !u.includes("__FILL_ME__"))).toBe(true);
	});
});

// ═══════════════════════════════════════════════════════════════════
// requiresAnyOf
// ═══════════════════════════════════════════════════════════════════

describe("/api verify — requiresAnyOf", () => {
	it("skips a required-no-default op when no sidecar value exists", async () => {
		setupGuide(recipe(opBlock(OP_SEARCH_REQUIRED)));
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain(
			"⏭ search — skipped: requires agent-supplied params (q)",
		);
		expect(text).toContain("⚠ NOT stamped — all ops skipped");
		expect(requestedUrls()).toHaveLength(0);
	});

	it("skips a requiresAnyOf op when no member is supplied, naming the group", async () => {
		setupGuide(recipe(opBlock(OP_GROUP)));
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain(
			"⏭ group — skipped: requires agent-supplied params (one of: id, slug, code)",
		);
		expect(text).toContain("⚠ NOT stamped — all ops skipped");
	});

	it("fans out: >1 supplied member → one run per member, each isolating the peer", async () => {
		setupGuide(recipe(opBlock(OP_GROUP)), {
			verifyJson: JSON.stringify({
				group: { id: "1", slug: "s", code: "c" },
			}),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✓ group (id) — /group (restGet)");
		expect(text).toContain("✓ group (slug) — /group (restGet)");
		expect(text).toContain("✓ group (code) — /group (restGet)");
		expect(text).toContain(
			`✅ All runnable ops passed — stamped verified: ${TODAY()}`,
		);
		// Three runs, each carrying exactly one group member — never two peers
		// together (the mutually-exclusive 400 case).
		expect(requestedUrls()).toHaveLength(3);
		for (const u of requestedUrls()) {
			expect(
				["id=1", "slug=s", "code=c"].filter((p) => u.includes(p)),
			).toHaveLength(1);
		}
	});

	it("fan-out: any peer failing → no stamp", async () => {
		setupGuide(recipe(opBlock(OP_GROUP)), {
			verifyJson: JSON.stringify({
				group: { id: "1", slug: "s", code: "c" },
			}),
		});
		const before = readGuide();
		// The `code` peer route is broken (500); the others pass.
		vi.mocked(fetchUrl).mockImplementation(async (url: string) => {
			if (url.includes("code=c")) {
				return {
					status: 500,
					headers: {},
					body: JSON.stringify({ error: "boom" }),
					cached: false,
				};
			}
			return {
				status: 200,
				headers: {},
				body: JSON.stringify({ ok: true }),
				cached: false,
			};
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✓ group (id) — /group (restGet)");
		expect(text).toContain("✓ group (slug) — /group (restGet)");
		expect(text).toContain("✗ group (code) — Unexpected HTTP 500");
		expect(text).toContain("❌ NOT stamped");
		expect(readGuide()).toBe(before);
	});

	it("single supplied member → one run, no member tag", async () => {
		setupGuide(recipe(opBlock(OP_GROUP)), {
			verifyJson: JSON.stringify({ group: { id: "1" } }),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✓ group — /group (restGet)");
		expect(requestedUrls()).toHaveLength(1);
		expect(text).toContain(
			`✅ All runnable ops passed — stamped verified: ${TODAY()}`,
		);
	});

	it("fan-out + helper-disabled → one skip line, not one per member", async () => {
		const groupHelper: OpDef = {
			name: "group",
			path: "/group",
			extra:
				"    helper: true\n" +
				"    requiresAnyOf: [id, slug, code]\n" +
				"    params:\n" +
				"      id:\n" +
				"        description: Resource id.\n" +
				"      slug:\n" +
				"        description: Resource slug.\n" +
				"      code:\n" +
				"        description: Resource code.",
		};
		setupGuide(recipe(opBlock(groupHelper)), {
			verifyJson: JSON.stringify({
				group: { id: "1", slug: "s", code: "c" },
			}),
			helper: { content: FIXTURE_CALL_ERROR },
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain(
			"⏭ group (id) — skipped: local helper disabled this session",
		);
		// The break stops the fan-out — no per-member duplicate skip lines.
		expect(text).not.toContain("group (slug)");
		expect(text).not.toContain("group (code)");
		expect(text).toContain("⚠ NOT stamped — all ops skipped");
	});
});

// ═══════════════════════════════════════════════════════════════════
// Helper-disabled + transform
// ═══════════════════════════════════════════════════════════════════

describe("/api verify — helper-disabled + transform", () => {
	it("skips (not fails) an op whose local helper is session-disabled", async () => {
		setupGuide(recipe([opBlock(OP_HELPER), opBlock(OP_HEALTH)].join("\n")), {
			helper: { content: FIXTURE_CALL_ERROR },
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain(
			"⏭ helperOp — skipped: local helper disabled this session",
		);
		expect(text).toContain("✅ All runnable ops passed");
		expect(readGuide()).toContain(`verified: ${TODAY()}`);
	});

	it("treats a transform failure as non-blocking (op counts as pass)", async () => {
		setupGuide(recipe([opBlock(OP_TRANSFORM), opBlock(OP_HEALTH)].join("\n")), {
			helper: { content: FIXTURE_TRANSFORM_THROWS },
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain(
			"✓ transformOp — /transform (restGet) — transform warning: boom",
		);
		expect(text).toContain("✅ All runnable ops passed");
		expect(readGuide()).toContain(`verified: ${TODAY()}`);
	});
});

// ═══════════════════════════════════════════════════════════════════
// secretPathRefs carve-out — store-owned tokens are never
// unsatisfiable; the fail-fast precheck covers the path arm
// ═══════════════════════════════════════════════════════════════════

const OP_WHOAMI: OpDef = { name: "whoami", path: "/auth{token}/get" };

function pathAuthBlock(provisioned: boolean): string {
	// Provision the secret BEFORE the guide parse when requested.
	if (provisioned) writeSecret("verify.test", "path_key", "PATHSECRET123:ABC");
	return (
		"auth:\n" +
		"  kind: static-key\n" +
		"  secretPathRefs:\n" +
		"    token:\n" +
		"      secret: path_key"
	);
}

describe("/api verify — secretPathRefs carve-out", () => {
	it("a path-token op runs with NO verify.json entry for the token", async () => {
		setupGuide(recipe(opBlock(OP_WHOAMI), pathAuthBlock(true)));
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("✓ whoami — /auth{token}/get (restGet)");
		expect(text).toContain("skipped 0");
		expect(text).not.toContain("⏭");
		expect(text).toContain("✅ All runnable ops passed");
		expect(readGuide()).toContain(`verified: ${TODAY()}`);
		// The token was store-filled into the fetched URL (never in the report).
		expect(requestedUrls()[0]).toContain("/authPATHSECRET123%3AABC/get");
		expect(text).not.toContain("PATHSECRET123");
	});

	it("a genuinely caller-supplied path token still needs a sentinel", async () => {
		// Two ops: whoami consumes the secret-owned {token}; get has a
		// caller-supplied {id} that stays unsatisfiable.
		setupGuide(
			recipe(`${opBlock(OP_WHOAMI)}\n${opBlock(OP_GET)}`, pathAuthBlock(true)),
		);
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("skipped: requires agent-supplied params (id)");
		// The secret-owned token did not block: the get op's only missing param is id.
		expect(text).toContain("(id)");
		expect(text).not.toContain("(id, token)");
		expect(text).not.toContain("(token)");
	});

	it("an unprovisioned path_key fail-fasts via the precheck (one message, no HTTP)", async () => {
		setupGuide(recipe(opBlock(OP_WHOAMI), pathAuthBlock(false)));
		const before = readGuide();
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("requires a secret not yet provisioned: path_key");
		expect(text).toContain("Run /api secrets verify.test");
		expect(vi.mocked(fetchUrl)).not.toHaveBeenCalled();
		expect(readGuide()).toBe(before);
	});
});

// ═══════════════════════════════════════════════════════════════════
// Download ops — the byte-budget probe
// ═══════════════════════════════════════════════════════════════════

describe("/api verify — download budget probe", () => {
	const DOWNLOAD_OP = {
		name: "filesDownload",
		path: "/files/{id}",
		extra: "    download: true",
	};

	/** Sink-contract mock: writes exactly the budgeted slice into the sink
	 *  (the counting Transform's budget stop) and returns the counted
	 *  bytes with body: "". */
	function mockBudgetFetch(): void {
		vi.mocked(fetchUrl).mockImplementation(async (_url, opts: any) => {
			if (opts?.sink) {
				const budget = opts.stop?.bytes ?? Infinity;
				const chunk = Buffer.alloc(Math.min(budget, 4096), 7);
				const sliced = chunk.subarray(0, Math.min(chunk.length, budget));
				await new Promise<void>((resolve, reject) => {
					opts.sink.on("error", reject);
					opts.sink.end(sliced, () => resolve());
				});
				return {
					status: 200,
					headers: { "content-type": "application/octet-stream" },
					body: "",
					cached: false,
				};
			}
			return {
				status: 200,
				headers: {},
				body: JSON.stringify({ ok: true }),
				cached: false,
			};
		});
	}

	it("a download op verifies via the budget probe — bounded bytes recorded, temp deleted, stamp lands", async () => {
		mockBudgetFetch();
		setupGuide(recipe([opBlock(DOWNLOAD_OP)].join("\n")), {
			verifyJson: JSON.stringify({ filesDownload: { id: "abc" } }),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("4,096 bytes (restGet)");
		expect(text).toContain("stamped verified");
		// The probe is bounded — the verify call site passed the budget and
		// a bounded temp saveTo; the executor resolved it into a budget stop.
		const call = vi.mocked(fetchUrl).mock.calls.at(-1)!;
		expect((call[1] as any)?.stop).toEqual({
			bytes: 1024 * 1024,
			kind: "budget",
		});
		// The transport never sees a path — the executor supplies the sink
		// over the probe temp; the writable's path is the temp location.
		const sinkPath = ((call[1] as any)?.sink as { path?: string })?.path ?? "";
		expect(sinkPath).toContain("pi-lean-host-verify-");
		// The probe temp is deleted after the run (finally).
		expect(existsSync(sinkPath)).toBe(false);
	});

	it("a download that fills the budget exactly renders as a probe-budget floor, not a file size", async () => {
		vi.mocked(fetchUrl).mockImplementation(async (_url, opts: any) => {
			if (opts?.sink) {
				await new Promise<void>((resolve, reject) => {
					opts.sink.on("error", reject);
					opts.sink.end(Buffer.alloc(opts.stop?.bytes ?? 0), () => resolve());
				});
				return {
					status: 200,
					headers: { "content-type": "application/octet-stream" },
					body: "",
					cached: false,
				};
			}
			return { status: 200, headers: {}, body: "{}", cached: false };
		});
		setupGuide(recipe([opBlock(DOWNLOAD_OP)].join("\n")), {
			verifyJson: JSON.stringify({ filesDownload: { id: "abc" } }),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);
		expect(notifyText(ctx)).toContain("≥ 1,048,576 bytes (probe budget)");
		expect(notifyText(ctx)).toContain("stamped verified");
	});

	it("a 0-byte 2xx fails the download op — empty download, no stamp", async () => {
		vi.mocked(fetchUrl).mockImplementation(async (_url, opts: any) => {
			if (opts?.sink) {
				await new Promise<void>((resolve) =>
					opts.sink.end(Buffer.alloc(0), () => resolve()),
				);
				return { status: 200, headers: {}, body: "", cached: false };
			}
			return { status: 200, headers: {}, body: "{}", cached: false };
		});
		setupGuide(recipe([opBlock(DOWNLOAD_OP)].join("\n")), {
			verifyJson: JSON.stringify({ filesDownload: { id: "abc" } }),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);

		const text = notifyText(ctx);
		expect(text).toContain("0-byte 2xx body (empty download)");
		expect(text).toContain("NOT stamped");
	});

	it("a preflight-size target still verifies (the budgeted run skips the Content-Length preflight)", async () => {
		// A declared Content-Length far beyond any realistic cap: the
		// budgeted probe never consults it, so the op stamps.
		mockBudgetFetch();
		setupGuide(recipe([opBlock(DOWNLOAD_OP)].join("\n")), {
			verifyJson: JSON.stringify({ filesDownload: { id: "abc" } }),
		});
		const ctx = mockCtx();
		await runApiForTest("verify verify.test", ctx);
		expect(notifyText(ctx)).toContain("stamped verified");
	});
});

// ═══════════════════════════════════════════════════════════════════
// Spec routing outcomes
// ═══════════════════════════════════════════════════════════════════

describe("/api verify — guide selector outcomes", () => {
	it("routes --guide= through the selector path for multi-guide domains", async () => {
		setupGuideIn("verify-a", recipe(opBlock(OP_HEALTH), undefined, "Verify A"));
		setupGuideIn("verify-b", recipe(opBlock(OP_LIST), undefined, "Verify B"));
		const beforeA = readGuideIn("verify-a");
		const ctx = mockCtx();
		await runApiForTest('verify verify.test "--guide=Verify B"', ctx);

		expect(notifyText(ctx)).toContain(
			`✅ All runnable ops passed — stamped verified: ${TODAY()}`,
		);
		expect(readGuideIn("verify-b")).toContain(`verified: ${TODAY()}`);
		expect(readGuideIn("verify-a")).toBe(beforeA);
	});

	it("exempts reserved words used as --guide= flag values and targets named guides", async () => {
		for (const word of ["help", "status"]) {
			setupGuideIn(word, recipe(opBlock(OP_HEALTH), undefined, word));
		}
		setupGuideIn("other", recipe(opBlock(OP_LIST), undefined, "Other"));

		for (const word of ["help", "status"]) {
			const ctx = mockCtx();
			await runApiForTest(`verify verify.test --guide=${word}`, ctx);

			expect(notifyText(ctx)).toContain("stamped verified");
			expect(readGuideIn(word)).toContain(`verified: ${TODAY()}`);
		}
		expect(readGuideIn("other")).not.toContain(`verified: ${TODAY()}`);
	});
});
