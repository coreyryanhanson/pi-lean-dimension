/**
 * `/api bootstrap oauth <domain> <spec>` — the inject-and-exit orchestration
 * command of the agent-driven OAuth2 bootstrap. Mocked pi + ctx, mirroring
 * __tests__/api-toggle.test.ts idioms. Covers exact sendUserMessage args
 * (deliverAs "followUp", brief contains domain + spec + tool name + stop-and-ask
 * line), provisioned secret names with parent-domain normalization, quoted
 * multi-word specs, learn auto-enable when off (+ notify only when actually
 * flipped), focus-guard refusal, and headless refusal.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	setSecretsDir,
	getSecretsDir,
	writeSecret,
} from "../core/secrets-store.js";
import initApiToggle, { resetToggleModuleState } from "../core/api-toggle.js";
import {
	captureApiHandler,
	focusAllowlistCtx,
	mockCtx,
	mockPi,
	notifyText,
	resetToolMaskingGlobals,
} from "./test-utils.js";

let tmpSecrets = "";
let savedSecretsDir = "";

beforeEach(() => {
	resetToggleModuleState();
	resetToolMaskingGlobals();
	// Point the secrets store at a temp dir so the provisioned-secrets brief
	// injection never reads the developer's real store.
	savedSecretsDir = getSecretsDir();
	tmpSecrets = mkdtempSync(join(tmpdir(), "host-bootstrap-secrets-"));
	setSecretsDir(tmpSecrets);
});

afterEach(() => {
	rmSync(tmpSecrets, { recursive: true, force: true });
	setSecretsDir(savedSecretsDir);
});

// ─── Fixtures ────────────────────────────────────────────────────

async function runBootstrap(
	args: string,
	initialTools?: string[],
	ctxOverrides?: Record<string, unknown>,
) {
	const { pi, sendUserMessage, setActiveTools } = mockPi(initialTools);
	initApiToggle(pi);
	const ctx = mockCtx(ctxOverrides);
	await captureApiHandler(pi)(`bootstrap ${args}`, ctx);
	return { pi, ctx, sendUserMessage, setActiveTools };
}

// ==================================================================
// Headless refusal
// ==================================================================

describe("bootstrap — headless refusal", () => {
	it("refuses to inject when !ctx.hasUI", async () => {
		const { ctx, sendUserMessage } = await runBootstrap(
			"oauth osm.invalid https://docs.example",
			[], // learn off — headless check fires before the learn flip too
			{ hasUI: false },
		);
		expect(notifyText(ctx)).toContain("requires an interactive session");
		expect(sendUserMessage).not.toHaveBeenCalled();
	});
});

describe("bootstrap — invalid input", () => {
	it("rejects an unsafe domain before enabling learn or injecting", async () => {
		const { ctx, sendUserMessage, setActiveTools } = await runBootstrap(
			"oauth ../../etc https://docs.example",
			[],
		);
		expect(notifyText(ctx)).toContain("Invalid domain");
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(setActiveTools).not.toHaveBeenCalled();
	});

	it("rejects an empty spec without enabling learn or injecting", async () => {
		const { ctx, sendUserMessage, setActiveTools } = await runBootstrap(
			'oauth example.org ""',
			[],
		);
		expect(notifyText(ctx)).toContain("Missing <spec>");
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(setActiveTools).not.toHaveBeenCalled();
	});
});

// ==================================================================
// Happy path — exact sendUserMessage args
// ==================================================================

describe("bootstrap — inject-and-exit", () => {
	it("injects the brief with deliverAs followUp, containing domain + spec + tool name + stop-and-ask line", async () => {
		const { ctx, sendUserMessage } = await runBootstrap(
			"oauth example.org https://docs.example.org/oauth",
		);
		expect(sendUserMessage).toHaveBeenCalledTimes(1);
		const [brief, opts] = (sendUserMessage as ReturnType<typeof vi.fn>).mock
			.calls[0]!;
		expect(opts).toEqual({ deliverAs: "followUp" });
		const text = String(brief);
		expect(text).toContain("example.org");
		expect(text).toContain("https://docs.example.org/oauth");
		expect(text).toContain("`oauth-mint`");
		expect(text).toContain("stop and ask");
		expect(text).toContain("/api secrets example.org <secret>");
		// Empty store → no provisioned-secrets note.
		expect(text).not.toContain("Provisioned secret names");
		// No learn flip → no flip notify.
		expect(notifyText(ctx)).not.toContain("Learn mode enabled");
	});

	it("quote-strips a quoted multi-word spec into one payload value", async () => {
		const { sendUserMessage } = await runBootstrap(
			'oauth example.org "https://docs.example.org/my docs"',
		);
		const text = String(
			(sendUserMessage as ReturnType<typeof vi.fn>).mock.calls[0]![0],
		);
		expect(text).toContain("https://docs.example.org/my docs");
	});

	it("injects provisioned secret NAMES (never values) into the brief, parent-domain normalized", async () => {
		writeSecret("example.org", "app_id", "real-id-value");
		writeSecret("example.org", "app_secret", "hunter2");
		const { sendUserMessage } = await runBootstrap(
			"oauth api.example.org https://docs.example.org/oauth",
		);
		const text = String(
			(sendUserMessage as ReturnType<typeof vi.fn>).mock.calls[0]![0],
		);
		expect(text).toContain("Provisioned secret names for this domain");
		expect(text).toContain("`app_id`");
		expect(text).toContain("`app_secret`");
		// Values never enter the transcript.
		expect(text).not.toContain("hunter2");
		expect(text).not.toContain("real-id-value");
	});

	it("auto-enables learn when off, notifies the flip only then, and still injects", async () => {
		const { ctx, sendUserMessage, setActiveTools } = await runBootstrap(
			"oauth osm.invalid https://docs.example",
			[], // learn off
		);
		expect(notifyText(ctx)).toContain("Learn mode enabled");
		expect(sendUserMessage).toHaveBeenCalledTimes(1);
		// enableLearn cascades api on — the masking library receives the new
		// active-tool set including every learn-tool name.
		const enabled = (setActiveTools as ReturnType<typeof vi.fn>).mock.calls.at(
			-1,
		)![0] as string[];
		expect(enabled).toEqual(
			expect.arrayContaining(["api-learn", "oauth-mint"]),
		);
	});

	it("focus-mode holding + learn off → loud fail, no injection, no toolset write", async () => {
		const { pi, sendUserMessage, setActiveTools } = mockPi([]);
		initApiToggle(pi);
		const ctx = focusAllowlistCtx(["pi-lean-dimension.api"]);
		await captureApiHandler(pi)(
			"bootstrap oauth osm.invalid https://docs",
			ctx,
		);
		expect(notifyText(ctx)).toContain("Focus mode (allowlist)");
		// Refusal must not be followed by the flip notify.
		expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(setActiveTools).not.toHaveBeenCalled();
	});

	it("focus-mode holding + learn already on → proceeds (flip is the only guarded actuation)", async () => {
		const { pi, sendUserMessage, setActiveTools } = mockPi(); // learn on
		initApiToggle(pi);
		const ctx = focusAllowlistCtx(["pi-lean-dimension.api"]);
		await captureApiHandler(pi)(
			"bootstrap oauth osm.invalid https://docs",
			ctx,
		);
		expect(sendUserMessage).toHaveBeenCalledTimes(1);
		expect(setActiveTools).not.toHaveBeenCalled();
	});
});
