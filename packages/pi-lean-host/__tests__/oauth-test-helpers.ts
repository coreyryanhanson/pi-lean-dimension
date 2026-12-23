/**
 * Shared scaffolding for `/api oauth` command tests: temp store dirs, the UI
 * context mock, and the raw-input invocation wrapper.
 */

import { vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { setOAuthDir } from "../core/oauth-store.js";
import { setSecretsDir } from "../core/secrets-store.js";
import { runApiForTest } from "./api-command-adapter.js";

export const TOKEN_URL = "https://token.example.com/oauth/token";

/** Point the secrets/OAuth stores at fresh temp dirs; returns an afterAll cleanup. */
export function setupOAuthTestDirs(prefix: string): () => void {
	const tmpSecrets = mkdtempSync(join(tmpdir(), `${prefix}-secrets-`));
	const tmpOAuth = mkdtempSync(join(tmpdir(), `${prefix}-tokens-`));
	setSecretsDir(tmpSecrets);
	setOAuthDir(tmpOAuth);
	return () => {
		vi.unstubAllGlobals();
		rmSync(tmpSecrets, { recursive: true, force: true });
		rmSync(tmpOAuth, { recursive: true, force: true });
	};
}

export async function runOauth(
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	await runApiForTest(args.trim() ? `oauth ${args}` : "oauth", ctx);
}

export function makeCtx(opts: { hasUI?: boolean } = {}): {
	ctx: ExtensionCommandContext;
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
	} as unknown as ExtensionCommandContext;
	const out = () => notify.mock.calls.map((c) => String(c[0])).join("\n");
	return { ctx, out, inputs, selects };
}
