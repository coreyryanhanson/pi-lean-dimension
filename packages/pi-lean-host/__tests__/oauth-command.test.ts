/**
 * /api oauth — guide-less token-slot and verb-routing tests.
 *
 * Mocked stores; covers:
 *  - Bare listing and slot-aware status/revoke on orphaned token slots.
 *  - --guide/--grant refusals and multi-slot disambiguation.
 *  - Slot-scoped revoke clearing token + pending flow and pruning empty domains.
 *  - Routing outcomes for `--code` and domain-less status/bare oauth.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	readToken,
	readPendingFlow,
	writeToken,
	writePendingFlow,
	listTokenDomains,
	listSlots,
	getOAuthDir,
} from "../core/oauth-store.js";
import {
	TOKEN_URL,
	makeCtx,
	runOauth,
	setupOAuthTestDirs,
} from "./oauth-test-helpers.js";

let cleanup: (() => void) | undefined;

beforeAll(() => {
	cleanup = setupOAuthTestDirs("host-oauthcmd");
});

afterAll(() => {
	cleanup?.();
});

// ═══════════════════════════════════════════════════════════════
// token slots: multi-grant listing, orphan-slot arms, prune
// ═══════════════════════════════════════════════════════════════

describe("oauth — slot-aware guide-less paths", () => {
	const ORPHAN = "slots.invalid"; // no guide claims this domain
	const CC = "client_credentials";
	const AC = "authorization_code";

	it("bare listing renders one row per slot (domain · grant · issuer)", async () => {
		writeToken(ORPHAN, CC, TOKEN_URL, { accessToken: "APP" });
		writeToken(ORPHAN, AC, TOKEN_URL, { accessToken: "USER" });
		const m = makeCtx();
		await runOauth("", m.ctx);
		expect(m.out()).toContain(`${ORPHAN} · ${CC}`);
		expect(m.out()).toContain(`${ORPHAN} · ${AC}`);
		expect(m.out()).toContain(TOKEN_URL);
	});

	it("domain-less status with --grant/--guide warns and does not list", async () => {
		for (const args of [
			"status --grant=client_credentials",
			"status --guide=anything",
		]) {
			const m = makeCtx();
			await runOauth(args, m.ctx);
			expect(m.ctx.ui.notify).toHaveBeenCalledWith(
				expect.any(String),
				"warning",
			);
			expect(m.out()).not.toContain("token store");
		}
	});

	it("guide-less status/revoke warn on --guide= instead of ignoring it", async () => {
		const domain = "guideignore.invalid";
		writeToken(domain, CC, TOKEN_URL, { accessToken: "KEEP" });
		for (const line of [
			`status ${domain} --guide=alpha`,
			`revoke ${domain} --guide=alpha`,
		]) {
			const m = makeCtx();
			await runOauth(line, m.ctx);
			expect(m.ctx.ui.notify).toHaveBeenCalledWith(
				expect.stringContaining("--guide= applies only to guide-backed calls"),
				"warning",
			);
			expect(readToken(domain, CC, TOKEN_URL)?.accessToken).toBe("KEEP");
		}
	});

	it("guide-less status with 2+ slots and no qualifier lists + refuses to guess", async () => {
		const m = makeCtx();
		await runOauth(`status ${ORPHAN}`, m.ctx);
		expect(m.out()).toContain("2 slots");
		expect(m.out()).toContain("client_credentials"); // the listing
		expect(m.out()).toContain("authorization_code");
	});

	it("guide-less status with a grant qualifier reports that slot", async () => {
		const m = makeCtx();
		await runOauth(`status ${ORPHAN} --grant=authorization_code`, m.ctx);
		expect(m.out()).toContain("slot authorization_code");
		expect(m.out()).toContain("State: valid");
	});

	it("guide-less status with exactly one slot reports it without a qualifier", async () => {
		const domain = "single.invalid";
		writeToken(domain, CC, TOKEN_URL, {
			accessToken: "T",
			expiresAt: Date.now() + 3_600_000,
		});
		const m = makeCtx();
		await runOauth(`status ${domain}`, m.ctx);
		expect(m.out()).toContain("no guide");
		expect(m.out()).toContain("State: valid");
	});

	it("guide-less single-slot status accepts a matching grant qualifier", async () => {
		const domain = "single-match.invalid";
		writeToken(domain, CC, TOKEN_URL, {
			accessToken: "T",
			expiresAt: Date.now() + 3_600_000,
		});
		const m = makeCtx();
		await runOauth(`status ${domain} --grant=${CC}`, m.ctx);
		expect(m.out()).toContain("no guide");
		expect(m.out()).toContain(`slot ${CC}`);
		expect(m.out()).toContain("State: valid");
	});

	it("guide-less single-slot revoke rejects a mismatched grant qualifier without deleting", async () => {
		const domain = "single-mismatch.invalid";
		writeToken(domain, CC, TOKEN_URL, { accessToken: "KEEP" });
		const m = makeCtx();
		await runOauth(`revoke ${domain} --grant=${AC}`, m.ctx);
		expect(m.out()).toContain(`no '${AC}' slot`);
		expect(readToken(domain, CC, TOKEN_URL)?.accessToken).toBe("KEEP");
	});

	it("guide-less revoke with no token says so (no guide error)", async () => {
		const m = makeCtx();
		await runOauth("revoke never-provisioned.invalid", m.ctx);
		expect(m.out()).toContain("no token");
		expect(m.out()).not.toContain("No API guide");
	});

	it("guide-less revoke with an unknown qualifier says so", async () => {
		const m = makeCtx();
		await runOauth(`revoke ${ORPHAN} --grant=bogus_grant`, m.ctx);
		expect(m.out()).toContain("Unknown grant qualifier");
	});

	it("guide-less revoke deletes the token slot AND its pending entry; last-slot delete prunes the domain file", async () => {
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
		await runOauth(`revoke ${domain}`, m.ctx);
		expect(m.out()).toContain("cleared locally");
		expect(readToken(domain, AC, TOKEN_URL)).toBeNull();
		expect(readPendingFlow(domain, AC, TOKEN_URL)).toBeNull();
		// The domain's last slot was deleted — the file is pruned, so the
		// domain drops out of listTokenDomains (secrets-store empty-file rule).
		expect(listTokenDomains()).not.toContain(domain);
	});

	it("guide-less revoke with 2+ slots deletes only the qualified slot", async () => {
		const domain = "multislot.invalid";
		writeToken(domain, CC, TOKEN_URL, { accessToken: "APP" });
		writeToken(domain, AC, TOKEN_URL, { accessToken: "USER" });
		const m = makeCtx();
		await runOauth(`revoke ${domain} --grant=client_credentials`, m.ctx);
		expect(readToken(domain, CC, TOKEN_URL)).toBeNull();
		expect(readToken(domain, AC, TOKEN_URL)?.accessToken).toBe("USER");
		expect(listSlots(domain)).toHaveLength(1);
	});

	it("guide-less revoke ignores an UNSTAMPED record (store validation filters it, nothing to revoke)", async () => {
		const domain = "unstamped.invalid";
		// Raw hand-written slot-keyed record with no grant/tokenUrl stamp.
		// The store's read validation filters it, so the orphan arm sees zero
		// slots: revoke is a no-op and the domain file is untouched.
		mkdirSync(getOAuthDir(), { recursive: true });
		writeFileSync(
			join(getOAuthDir(), `${domain}.json`),
			JSON.stringify({
				client_credentials__0123456789abcdef: { accessToken: "LEGACY" },
			}),
		);
		const m = makeCtx();
		await runOauth(`revoke ${domain}`, m.ctx);
		expect(m.out()).toContain("no token.");
		expect(listSlots(domain)).toHaveLength(0);
	});
});

describe("oauth verb routing outcomes", () => {
	it("--code routes to the mint handler (no guide → warning, not router error)", async () => {
		const m = makeCtx();
		await runOauth("missing.test --code=abc", m.ctx);
		expect(m.ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "warning");
	});

	it("status with no domain lists the token store; bare oauth does the same", async () => {
		writeToken("list.invalid", "client_credentials", TOKEN_URL, {
			accessToken: "LISTED",
		});
		for (const line of ["", "status"]) {
			const m = makeCtx();
			await runOauth(line, m.ctx);
			expect(m.ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "info");
			expect(m.out()).toContain("list.invalid");
		}
	});
});
