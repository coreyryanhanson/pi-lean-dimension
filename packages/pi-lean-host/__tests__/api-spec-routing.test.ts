/**
 * `/api` spec routing contract: one table for router-owned refusals, help
 * routes, and payload/flag exemptions.
 */

import { describe, it, expect } from "vitest";
import { reservedLiterals, route } from "pi-input/command";
import { apiCommand } from "../core/api-spec.js";
import { RESERVED_API_WORDS } from "../core/api-vocabulary.js";

describe("/api spec routing — refusals", () => {
	const refusals: Array<[string, string]> = [
		["delete", "missing"],
		["delete multi.example beta", "arity"],
		["delete multi.example --bogus", "unknown-flag"],
		["delete secrets", "reserved"],
		["delete single.test help", "arity"],
		["verify", "missing"],
		["verify verify.test extra", "arity"],
		["verify verify.test alpha", "arity"],
		["verify verify.test --bogus", "unknown-flag"],
		["verify secrets", "reserved"],
		["secrets d.example api_key extra", "arity"],
		["secrets d.example --bogus", "unknown-flag"],
		["secrets status", "reserved"],
		["helpers static.test extra", "arity"],
		["helpers --bogus", "unknown-flag"],
		["helpers status", "reserved"],
		["on please", "arity"],
		["bogus", "unknown-input"],
		["bogus extra", "unknown-input"],
		["--bogus", "unknown-flag"],
		["bootstrap recipes", "unknown-input"],
		["bootstrap OAUTH", "unknown-input"],
		["bootstrap status", "unknown-input"],
		["bootstrap oauth", "missing"],
		["bootstrap oauth api.example.org", "missing"],
		["bootstrap oauth api.example.org https://docs.example extra", "arity"],
		["oauth init client_credentials", "missing"],
		["oauth init authorization_code", "missing"],
		["oauth init client_credentials init.test extra", "arity"],
		["oauth init init.test extra", "arity"],
		["oauth refresh", "missing"],
		["oauth revoke", "missing"],
		["oauth oauth.test extra", "arity"],
		["oauth --status", "unknown-flag"],
		["oauth --refresh", "unknown-flag"],
		["oauth --revoke", "unknown-flag"],
		["oauth --code=SOME_CODE", "unknown-flag"],
		["oauth orphan.test --status", "unknown-flag"],
		["oauth refresh missing.test --grant=client_credentials", "unknown-flag"],
		["oauth missing.test --grant=client_credentials", "unknown-flag"],
		[
			"oauth missing.test --guide=alpha --grant=client_credentials",
			"unknown-flag",
		],
		["oauth init missing.test --guide=alpha", "unknown-flag"],
		[
			"oauth init client_credentials missing.test --grant=client_credentials",
			"unknown-flag",
		],
		["oauth init client_credentials cc.test --code=SOME_CODE", "unknown-flag"],
		[
			"oauth init client_credentials cc.test --redirect-uri=https://app.test/cb",
			"unknown-flag",
		],
		["oauth init authorization_code dangle.test --token-url", "missing-value"],
		[
			"oauth init authorization_code missing.test --grant=authorization_code",
			"unknown-flag",
		],
		[
			"oauth oauth.test --code=abc --redirect-uri=http://127.0.0.1/cb",
			"exclusive",
		],
		[
			"oauth init authorization_code both.test --code=abc --redirect-uri=http://127.0.0.1/cb",
			"exclusive",
		],
		[
			"oauth init client_credentials apcc.invalid --token-url=https://token.test --client-id=client_id --client-secret=client_secret --authorize-params=access_type=offline",
			"unknown-flag",
		],
	];

	for (const [line, reason] of refusals) {
		it(`${line} → ${reason}`, () => {
			expect(route(apiCommand, line)).toMatchObject({
				kind: "error",
				level: "error",
				reason,
			});
		});
	}
});

describe("/api spec routing — reserved vocabulary", () => {
	it("matches pi-input's reserved literals", () => {
		expect([...RESERVED_API_WORDS].sort()).toEqual(
			[...reservedLiterals(apiCommand)].sort(),
		);
	});
});

describe("/api spec routing — help", () => {
	const helpRoutes: Array<[string, string]> = [
		["--help", ""],
		['"--help"', ""],
		["--help extra", ""],
		["bogus --help", ""],
		["on --help", "toggle"],
		["off --help", "toggle"],
		["learn --help", "toggle"],
		["status --help", "status"],
		["helpers --help", "helpers"],
		["helpers static.test --help", "helpers"],
		["secrets --help", "secrets"],
		["secrets --delete --help", "secrets"],
		["verify --help", "verify"],
		["verify verify.test --help", "verify"],
		['verify verify.test "--help"', "verify"],
		["delete --help", "delete"],
		["delete single.test --help", "delete"],
		["oauth --help", "oauth"],
		["oauth status --help", "oauth/status"],
		["oauth refresh --help", "oauth/refresh"],
		["oauth revoke --help", "oauth/revoke"],
		["oauth init", "oauth/init"],
		["oauth init --help", "oauth/init"],
		["oauth init init.test --help", "oauth/init/wizard"],
		[
			"oauth init client_credentials init.test --help",
			"oauth/init/client_credentials",
		],
		[
			"oauth init authorization_code init.test --help",
			"oauth/init/authorization_code",
		],
		["oauth missing.test --help", "oauth/mint"],
		["bootstrap", "bootstrap"],
		["bootstrap --help", "bootstrap"],
		["bootstrap oauth --help", "bootstrap/oauth"],
		["bootstrap oauth example.org --help", "bootstrap/oauth"],
	];

	for (const [line, path] of helpRoutes) {
		it(`${line} → help at ${path || "root"}`, () => {
			expect(route(apiCommand, line)).toMatchObject({
				kind: "help",
				level: "info",
				path,
			});
		});
	}
});

describe("/api spec routing — payload and allowed flags", () => {
	it("treats positional help as payload in every slot", () => {
		expect(route(apiCommand, "delete help")).toMatchObject({
			kind: "run",
			path: "delete",
			args: ["help"],
		});
		expect(route(apiCommand, "verify help")).toMatchObject({
			kind: "run",
			path: "verify",
			args: ["help"],
		});
		expect(route(apiCommand, "secrets help")).toMatchObject({
			kind: "run",
			path: "secrets",
			args: ["help"],
		});
		expect(route(apiCommand, "secrets d.example help")).toMatchObject({
			kind: "run",
			path: "secrets",
			args: ["d.example", "help"],
		});
		expect(route(apiCommand, "oauth help")).toMatchObject({
			kind: "run",
			path: "oauth/mint",
			args: ["help"],
		});
	});

	it("routes authorization-code start and completion flags separately on both leaves", () => {
		for (const line of [
			"oauth oauth.test --redirect-uri=http://127.0.0.1/cb",
			"oauth oauth.test --code=abc",
			"oauth init authorization_code init.test --redirect-uri=http://127.0.0.1/cb",
			"oauth init authorization_code init.test --code=abc",
		]) {
			expect(route(apiCommand, line)).toMatchObject({ kind: "run" });
		}
	});

	it("runs bare /api oauth status without a domain", () => {
		expect(route(apiCommand, "oauth status")).toMatchObject({
			kind: "run",
			path: "oauth/status",
			args: [],
		});
	});
});
