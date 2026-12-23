/**
 * `/api` command-boundary input validation: unsafe domains and secret names
 * are rejected with a warning before any prompt or store access.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockCtx, notifyText } from "./test-utils.js";
import { runApiForTest } from "./api-command-adapter.js";
import { setSecretsDir, listNames } from "../core/secrets-store.js";
import { setOAuthDir } from "../core/oauth-store.js";
import { setUserGuidesDir, invalidateCache } from "../core/guide-store.js";

let tmpSecrets = "";
let tmpOAuth = "";
let tmpGuides = "";

beforeAll(() => {
	tmpSecrets = mkdtempSync(join(tmpdir(), "host-guards-secrets-"));
	tmpOAuth = mkdtempSync(join(tmpdir(), "host-guards-oauth-"));
	tmpGuides = mkdtempSync(join(tmpdir(), "host-guards-guides-"));
	setSecretsDir(tmpSecrets);
	setOAuthDir(tmpOAuth);
	setUserGuidesDir(tmpGuides);
	invalidateCache();
});

afterAll(() => {
	rmSync(tmpSecrets, { recursive: true, force: true });
	rmSync(tmpOAuth, { recursive: true, force: true });
	rmSync(tmpGuides, { recursive: true, force: true });
});

function guardedCtx(): any {
	const ctx = mockCtx();
	ctx.ui.select = vi.fn(async () => undefined);
	return ctx;
}

describe("/api command-boundary input guards", () => {
	it.each([
		"secrets ../../etc",
		'secrets "" k',
		"oauth status ../../etc",
		'oauth revoke ""',
		"oauth init ../../etc",
		"oauth init client_credentials ../../etc --token-url=https://token.test --client-id=client_id",
		"verify ../../etc",
	])("rejects unsafe domain: %s", async (line) => {
		const ctx = guardedCtx();
		await expect(runApiForTest(line, ctx)).resolves.toBeUndefined();
		expect(notifyText(ctx)).toContain("Invalid domain");
		expect(ctx.ui.input).not.toHaveBeenCalled();
		expect(ctx.ui.select).not.toHaveBeenCalled();
	});

	it("rejects an unsafe secret name before prompting or writing", async () => {
		const ctx = guardedCtx();
		await expect(
			runApiForTest('secrets d.example "a/b"', ctx),
		).resolves.toBeUndefined();
		expect(notifyText(ctx)).toContain("Invalid secret name");
		expect(ctx.ui.input).not.toHaveBeenCalled();
		expect(listNames("d.example")).toEqual([]);
	});
});
