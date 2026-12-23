/**
 * `/api` argument-completion suppliers plus one wiring smoke through
 * `initApiToggle` and pi-input's completion walker.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompletionSlot } from "pi-input/command";
import initApiToggle, { resetToggleModuleState } from "../core/api-toggle.js";
import { apiCompletionSuppliers } from "../core/api-completions.js";
import {
	getUserGuidesDir,
	invalidateCache,
	setUserGuidesDir,
	_resetLoadWarningsForTest,
} from "../core/guide-store.js";
import {
	getSecretsDir,
	setSecretsDir,
	writeSecret,
} from "../core/secrets-store.js";
import { getOAuthDir, setOAuthDir, writeToken } from "../core/oauth-store.js";
import { resetDisabledHelpers } from "../core/local-helpers.js";
import { mockPi, resetToolMaskingGlobals } from "./test-utils.js";

interface RecipeOpts {
	domain: string;
	shortName: string;
	icon: string;
	auth?: string;
}

function recipe(opts: RecipeOpts): string {
	const lines = [
		"---",
		"kind: api",
		"schemaVersion: 1",
		"domains:",
		`  - ${opts.domain}`,
		`shortName: ${opts.shortName}`,
		`icon: ${opts.icon}`,
		`apiHost: https://${opts.domain}`,
		"auth:",
		opts.auth ?? "  kind: none",
		"responseShape:",
		"  format: json",
		"  charset: utf-8",
		"operations:",
		"  - name: getItem",
		"    via: restGet",
		"    path: /item",
		"    accept: json",
		"---",
	];
	return lines.join("\n") + "\n";
}

const STATIC_AUTH = [
	"  kind: static-key",
	"  secretRefs:",
	"    X-Api-Key:",
	"      secret: api_key",
].join("\n");

const OAUTH_AUTH = [
	"  kind: oauth2",
	"  grant: client_credentials",
	"  tokenUrl: https://issuer.test/token",
	"  clientId:",
	"    secret: client_id",
	"  clientSecret:",
	"    secret: client_secret",
].join("\n");

type Completer = (prefix: string) => Promise<unknown[] | null>;

const slot = (words: string[] = [], name = "domain"): CompletionSlot => ({
	position: words.length,
	words,
	flags: [],
	name,
});

const suppliers = apiCompletionSuppliers;

let tempRoot: string;
let guidesDir: string;
let savedGuidesDir: string;
let savedSecretsDir: string;
let savedOAuthDir: string;
let completer: Completer;

async function items(
	prefix: string,
): Promise<{ value: string; label: string }[]> {
	const result = await completer(prefix);
	return (result ?? []).map((item) => {
		const { value, label } = item as { value: string; label: string };
		return { value, label };
	});
}

beforeAll(() => {
	savedGuidesDir = getUserGuidesDir();
	savedSecretsDir = getSecretsDir();
	savedOAuthDir = getOAuthDir();

	tempRoot = mkdtempSync(join(tmpdir(), "host-api-completions-"));
	guidesDir = join(tempRoot, "guides");
	const secretsDir = join(tempRoot, "secrets");
	const oauthDir = join(tempRoot, "oauth");
	mkdirSync(guidesDir);
	mkdirSync(secretsDir);
	mkdirSync(oauthDir);

	const fixtures: { dir: string; content: string; helper?: boolean }[] = [
		{
			dir: "alpha",
			content: recipe({
				domain: "multi.test",
				shortName: "Alpha",
				icon: "🅰",
			}),
			helper: true,
		},
		{
			dir: "beta",
			content: recipe({
				domain: "multi.test",
				shortName: "Beta",
				icon: "🅱",
			}),
		},
		{
			dir: "single",
			content: recipe({
				domain: "single.test",
				shortName: "Single",
				icon: "✅",
				auth: STATIC_AUTH,
			}),
			helper: true,
		},
		{
			dir: "oauth",
			content: recipe({
				domain: "oauth.test",
				shortName: "Oauth",
				icon: "🔑",
				auth: OAUTH_AUTH,
			}),
		},
	];
	for (const f of fixtures) {
		const dir = join(guidesDir, f.dir);
		mkdirSync(dir);
		writeFileSync(join(dir, "guide.md"), f.content, "utf-8");
		if (f.helper) {
			writeFileSync(
				join(dir, "helper.ts"),
				"export default (params: unknown) => params;\n",
				"utf-8",
			);
		}
	}

	setUserGuidesDir(guidesDir);
	setSecretsDir(secretsDir);
	setOAuthDir(oauthDir);
	_resetLoadWarningsForTest();
	resetDisabledHelpers();
	resetToggleModuleState();
	resetToolMaskingGlobals();

	writeSecret("single.test", "api_key", "secret-value");
	writeSecret("single.test", "extra_key", "extra-value");
	writeSecret("oauth.test", "client_id", "oauth-client");
	writeSecret("zebra.test", "token", "zebra-value");
	writeToken("orphan.test", "client_credentials", "https://issuer.test/token", {
		accessToken: "T",
		expiresAt: 1893456000000,
	});

	const { pi } = mockPi(["api-guide", "api-fetch"]);
	initApiToggle(pi);
	const options = (pi.registerCommand as ReturnType<typeof vi.fn>).mock
		.calls[0]?.[1] as { getArgumentCompletions?: Completer } | undefined;
	if (typeof options?.getArgumentCompletions !== "function") {
		throw new Error("getArgumentCompletions was not wired on /api");
	}
	completer = options.getArgumentCompletions;
});

afterAll(() => {
	setUserGuidesDir(savedGuidesDir);
	setSecretsDir(savedSecretsDir);
	setOAuthDir(savedOAuthDir);
	resetToolMaskingGlobals();
	if (tempRoot !== undefined)
		rmSync(tempRoot, { recursive: true, force: true });
});

describe("/api completion suppliers", () => {
	it("helpers: sorted directories with prefix filtering", () => {
		expect(suppliers.helpers!("", slot())).toEqual(["alpha", "single"]);
		expect(suppliers.helpers!("si", slot())).toEqual(["single"]);
	});

	it("secrets: domains, then declared-plus-stored names per domain", () => {
		expect(suppliers.secrets!("", slot())).toEqual([
			"multi.test",
			"oauth.test",
			"single.test",
			"zebra.test",
		]);
		expect(suppliers.secrets!("sin", slot())).toEqual(["single.test"]);
		expect(suppliers.secrets!("", slot(["single.test"], "secret"))).toEqual([
			"api_key",
			"extra_key",
		]);
		expect(suppliers.secrets!("ex", slot(["single.test"], "secret"))).toEqual([
			"extra_key",
		]);
		expect(suppliers.secrets!("", slot(["zebra.test"], "secret"))).toEqual([
			"token",
		]);
		expect(suppliers.secrets!("", slot(["missing.test"], "secret"))).toEqual(
			[],
		);
	});

	it("verify and delete complete guide domains only", () => {
		const domains = ["multi.test", "oauth.test", "single.test"];
		expect(suppliers.verify!("", slot())).toEqual(domains);
		expect(suppliers.verify!("mul", slot())).toEqual(["multi.test"]);
		expect(suppliers.delete!("", slot())).toEqual(domains);
		expect(suppliers.delete!("sin", slot())).toEqual(["single.test"]);
	});

	it("oauth inventories follow the action: refresh/mint guide-only, status/revoke include orphans", () => {
		expect(suppliers["oauth/status"]!("", slot())).toEqual([
			"oauth.test",
			"orphan.test",
		]);
		expect(suppliers["oauth/revoke"]!("", slot())).toEqual([
			"oauth.test",
			"orphan.test",
		]);
		expect(suppliers["oauth/refresh"]!("", slot())).toEqual(["oauth.test"]);
		expect(suppliers["oauth/mint"]!("", slot())).toEqual(["oauth.test"]);
		expect(suppliers["oauth/mint"]!("orph", slot())).toEqual([]);
	});

	it("oauth init completes stored-secret domains without an oauth2 guide", () => {
		for (const path of [
			"oauth/init/wizard",
			"oauth/init/client_credentials",
			"oauth/init/authorization_code",
		] as const) {
			expect(suppliers[path]!("", slot())).toEqual([
				"single.test",
				"zebra.test",
			]);
			expect(suppliers[path]!("ze", slot())).toEqual(["zebra.test"]);
		}
	});

	it("wires the suppliers through initApiToggle's completion callback", async () => {
		const verifyValues = (await items("verify ")).map((i) => i.value);
		expect(verifyValues).toContain("verify multi.test ");
		expect(verifyValues).toContain("verify --help ");

		const refreshLabels = (await items("oauth refresh ")).map((i) => i.label);
		expect(refreshLabels).toContain("oauth.test");
		expect(refreshLabels).not.toContain("orphan.test");

		const initValues = (await items("oauth init client_credentials ")).map(
			(i) => i.value,
		);
		expect(initValues).toContain("oauth init client_credentials single.test ");
		expect(initValues).not.toContain(
			"oauth init client_credentials oauth.test ",
		);

		const secretValues = (await items("secrets single.test ")).map(
			(i) => i.value,
		);
		expect(secretValues).toContain("secrets single.test api_key ");
	});

	it("refreshes guide-domain completions after invalidateCache()", () => {
		expect(suppliers.verify!("", slot())).not.toContain("delta.test");
		const dir = join(guidesDir, "delta");
		mkdirSync(dir);
		writeFileSync(
			join(dir, "guide.md"),
			recipe({ domain: "delta.test", shortName: "Delta", icon: "D" }),
			"utf-8",
		);
		try {
			invalidateCache();
			expect(suppliers.verify!("", slot())).toContain("delta.test");
		} finally {
			rmSync(dir, { recursive: true, force: true });
			invalidateCache();
		}
	});
});
