/**
 * `/api secrets` command tests — list, assisted entry, manual entry, headless
 * no-op, and the value-never-surfaces invariant.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mockCtx, notifyText } from "./test-utils.js";
import { runApiForTest } from "./api-command-adapter.js";
import {
	listDomains,
	listNames,
	readSecret,
	writeSecret,
	setSecretsDir,
} from "../core/secrets-store.js";
import {
	getUserGuidesDir,
	setUserGuidesDir,
	invalidateCache,
} from "../core/guide-store.js";

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "secrets-cmd-test-"));
	setSecretsDir(dir);
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("/api secrets — list", () => {
	it("reports (no secrets stored) with a --help pointer when empty", async () => {
		const ctx = mockCtx();
		await runApiForTest("secrets", ctx);
		const text = notifyText(ctx);
		expect(text).toContain("(no secrets stored)");
		expect(text).toContain("--help");
		// The store details stay out of the bare list.
		expect(text).not.toContain("/<domain>.json");
	});

	it("lists domains + names only, a single --help hint line, never values", async () => {
		writeSecret("d.example", "api_key", "super-secret-value");
		writeSecret("d.example", "other", "another-secret");

		const ctx = mockCtx();
		await runApiForTest("secrets", ctx);
		const text = notifyText(ctx);
		expect(text).toContain("d.example");
		expect(text).toContain("api_key");
		expect(text).not.toContain("super-secret-value");
		expect(text).not.toContain("another-secret");
		expect(text).toContain("--help");
	});
});

describe("/api secrets --help", () => {
	it("routes --help to the spec help page without prompting or writing", async () => {
		const ctx = mockCtx();
		await runApiForTest("secrets --help", ctx);
		const text = notifyText(ctx);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "info");
		expect(text).toContain("/api secrets");
		expect(text).toContain("pi-lean-host/secrets/<domain>.json");
		expect(ctx.ui.input).not.toHaveBeenCalled();
		expect(listDomains()).toEqual([]);
	});

	it("treats bare help as a domain payload", async () => {
		const ctx = mockCtx({ hasUI: false });
		await runApiForTest("secrets help", ctx);
		expect(notifyText(ctx)).toContain("Stored secrets for 'help'");
	});

	it("treats help in the name slot as a secret name", async () => {
		const ctx = mockCtx();
		ctx.ui.input.mockResolvedValueOnce("value-for-help");
		await runApiForTest("secrets d.example help", ctx);
		expect(readSecret("d.example", "help")).toBe("value-for-help");
	});
});

describe("/api secrets <domain> <secret> — manual entry", () => {
	it("prompts for a value and stores it; never emits the value", async () => {
		const ctx = mockCtx();
		ctx.ui.input.mockResolvedValueOnce("demo-key-abc");

		await runApiForTest("secrets d.example api_key", ctx);

		const promptTitle = ctx.ui.input.mock.calls[0]?.[0] as string;
		expect(promptTitle).toContain("d.example");
		expect(promptTitle).toContain("api_key");
		expect(readSecret("d.example", "api_key")).toBe("demo-key-abc");
		expect(notifyText(ctx)).toContain("Stored secret 'api_key'");
		expect(notifyText(ctx)).not.toContain("demo-key-abc");
	});

	it("aborts on cancel (undefined) without writing", async () => {
		const ctx = mockCtx();
		ctx.ui.input.mockResolvedValueOnce(undefined);
		await runApiForTest("secrets d.example k", ctx);
		expect(listNames("d.example")).toEqual([]);
	});

	it("aborts on empty value without writing", async () => {
		const ctx = mockCtx();
		ctx.ui.input.mockResolvedValueOnce("   ");
		await runApiForTest("secrets d.example k", ctx);
		expect(notifyText(ctx)).toContain("Aborted");
		expect(listNames("d.example")).toEqual([]);
	});

	it("headless — prints file-write instructions, does not prompt or hang", async () => {
		const ctx = mockCtx({ hasUI: false });
		await runApiForTest("secrets d.example k", ctx);
		expect(ctx.ui.input).not.toHaveBeenCalled();
		expect(notifyText(ctx)).toContain("d.example.json");
	});
});

describe("/api secrets <domain> — assisted entry", () => {
	it("shows the detail view then prompts name + value", async () => {
		const ctx = mockCtx();
		ctx.ui.input
			.mockResolvedValueOnce("api_key")
			.mockResolvedValueOnce("demo-key-xyz");

		await runApiForTest("secrets d.example", ctx);

		expect(readSecret("d.example", "api_key")).toBe("demo-key-xyz");
		const text = notifyText(ctx);
		expect(text).toContain("Secrets for 'd.example'");
		expect(text).not.toContain("demo-key-xyz");
	});

	it("rejects a reserved /api word as a free-form secret name before value entry", async () => {
		const ctx = mockCtx();
		ctx.ui.input.mockResolvedValueOnce("status");

		await runApiForTest("secrets d.example", ctx);

		expect(ctx.ui.input).toHaveBeenCalledTimes(1);
		expect(notifyText(ctx)).toContain("reserved by the /api command grammar");
		expect(listNames("d.example")).toEqual([]);
	});

	it("headless — shows stored names + instructions, never prompts", async () => {
		writeSecret("d.example", "k", "secret-42");

		const ctx = mockCtx({ hasUI: false });
		await runApiForTest("secrets d.example", ctx);
		expect(ctx.ui.input).not.toHaveBeenCalled();
		const text = notifyText(ctx);
		expect(text).toContain("k");
		expect(text).not.toContain("secret-42");
	});

	it("guide-aware: single declared secret name prompts its value directly", async () => {
		const savedGuidesDir = getUserGuidesDir();
		const guidesDir = mkdtempSync(join(tmpdir(), "secrets-cmd-guides-"));
		try {
			mkdirSync(join(guidesDir, "d-example"), { recursive: true });
			writeFileSync(
				join(guidesDir, "d-example", "guide.md"),
				`---
schemaVersion: 1
domains: [d.example]
apiHost: https://d.example
auth:
  kind: static-key
  secretRefs:
    x-cg-demo-api-key:
      secret: api_key
operations:
  - name: ping
    via: restGet
    path: /ping
    accept: json
---
body
`,
			);
			setUserGuidesDir(guidesDir);
			invalidateCache();

			const ctx = mockCtx();
			ctx.ui.input.mockResolvedValueOnce("demo-key-abc");
			await runApiForTest("secrets d.example", ctx);

			// Single declared name → exactly ONE prompt, for the value.
			expect(ctx.ui.input).toHaveBeenCalledTimes(1);
			const prompt = ctx.ui.input.mock.calls[0]?.[0] as string;
			expect(prompt).toContain("d.example");
			expect(prompt).toContain("api_key");
			expect(readSecret("d.example", "api_key")).toBe("demo-key-abc");
			const text = notifyText(ctx);
			expect(text).toContain("Declared (guide): api_key");
			expect(text).not.toContain("demo-key-abc");
		} finally {
			setUserGuidesDir(savedGuidesDir);
			invalidateCache();
			rmSync(guidesDir, { recursive: true, force: true });
		}
	});

	it("guide-declared ref prefix → prompt hints the raw token", async () => {
		const savedGuidesDir = getUserGuidesDir();
		const guidesDir = mkdtempSync(join(tmpdir(), "secrets-cmd-prefix-guides-"));
		try {
			mkdirSync(join(guidesDir, "d-example"), { recursive: true });
			writeFileSync(
				join(guidesDir, "d-example", "guide.md"),
				`---
schemaVersion: 1
domains: [d.example]
apiHost: https://d.example
auth:
  kind: static-key
  secretRefs:
    Authorization:
      secret: api_key
      prefix: "Bearer "
operations:
  - name: ping
    via: restGet
    path: /ping
    accept: json
---
body
`,
			);
			setUserGuidesDir(guidesDir);
			invalidateCache();

			const ctx = mockCtx();
			ctx.ui.input.mockResolvedValueOnce("ghp_rawtoken");
			await runApiForTest("secrets d.example", ctx);

			expect(ctx.ui.input).toHaveBeenCalledTimes(1);
			const prompt = ctx.ui.input.mock.calls[0]?.[0] as string;
			expect(prompt).toContain("raw token");
			expect(prompt).toContain("Bearer ");
			expect(readSecret("d.example", "api_key")).toBe("ghp_rawtoken");
		} finally {
			setUserGuidesDir(savedGuidesDir);
			invalidateCache();
			rmSync(guidesDir, { recursive: true, force: true });
		}
	});
});

describe("/api secrets <domain> <secret> --delete", () => {
	it("deletes a single secret without confirmation; value never resurfaces", async () => {
		writeSecret("d.example", "k", "secret-42");

		const ctx = mockCtx();
		await runApiForTest("secrets d.example k --delete", ctx);

		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(readSecret("d.example", "k")).toBeNull();
		const text = notifyText(ctx);
		expect(text).toContain("Deleted secret 'k'");
		expect(text).not.toContain("secret-42");
	});

	it("reports a missing name without deleting anything", async () => {
		writeSecret("d.example", "keep", "1");

		const ctx = mockCtx();
		await runApiForTest("secrets d.example nope --delete", ctx);
		expect(readSecret("d.example", "keep")).toBe("1");
		expect(notifyText(ctx)).toContain("No secret 'nope'");
	});

	it("prunes the domain file after deleting the last secret", async () => {
		writeSecret("d.example", "k", "1");
		await runApiForTest("secrets d.example k --delete", mockCtx());
		expect(listDomains()).toEqual([]);
	});

	it("headless works without prompting or hanging", async () => {
		writeSecret("d.example", "k", "1");
		const ctx = mockCtx({ hasUI: false });
		await runApiForTest("secrets d.example k --delete", ctx);
		expect(ctx.ui.input).not.toHaveBeenCalled();
		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(readSecret("d.example", "k")).toBeNull();
	});
});

describe("/api secrets <domain> --delete", () => {
	it("confirms, then deletes all secrets for a domain", async () => {
		writeSecret("d.example", "a", "1");
		writeSecret("d.example", "b", "2");

		const ctx = mockCtx();
		await runApiForTest("secrets d.example --delete", ctx);

		expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
		expect(readSecret("d.example", "a")).toBeNull();
		expect(readSecret("d.example", "b")).toBeNull();
		expect(notifyText(ctx)).toContain("Deleted all secrets for 'd.example'.");
	});

	it("aborts (nothing deleted) when the user declines the confirm", async () => {
		writeSecret("d.example", "a", "1");
		const ctx = mockCtx({
			ui: { confirm: vi.fn(async () => false), notify: vi.fn() },
		});

		await runApiForTest("secrets d.example --delete", ctx);
		expect(readSecret("d.example", "a")).toBe("1");
		expect(notifyText(ctx)).toContain("Cancelled");
	});

	it("headless deletes all without prompting or hanging", async () => {
		writeSecret("d.example", "a", "1");
		const ctx = mockCtx({ hasUI: false });
		await runApiForTest("secrets d.example --delete", ctx);
		expect(ctx.ui.confirm).not.toHaveBeenCalled();
		expect(readSecret("d.example", "a")).toBeNull();
	});

	it("reports when a domain has no secrets", async () => {
		const ctx = mockCtx();
		await runApiForTest("secrets empty.example --delete", ctx);
		expect(notifyText(ctx)).toContain("No secrets stored");
	});
});

describe("/api secrets --delete misuse", () => {
	it("bare --delete without a domain is a usage warning", async () => {
		const ctx = mockCtx();
		await runApiForTest("secrets --delete", ctx);
		expect(notifyText(ctx)).toContain("Usage");
	});
});
