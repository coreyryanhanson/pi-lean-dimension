import { describe, it, expect } from "vitest";
import {
	contextKeyFor,
	encodeBackendName,
} from "../core/shared/context-key.js";

describe("context-key identity", () => {
	it("derives filename-safe keys from base id and backend name", () => {
		const key = contextKeyFor("browser-1", "chromium");
		expect(key).toBe("browser-1-6368726f6d69756d");
		expect(key).toMatch(/^[a-zA-Z0-9-]+$/);
	});

	it("encodes arbitrary UTF-8 backend names injectively", () => {
		expect(encodeBackendName("a/b")).not.toBe(encodeBackendName("a-b"));
		expect(contextKeyFor("browser-1", "camoufox-py")).not.toBe(
			contextKeyFor("browser-1", "camoufox_py"),
		);
		const unicode = contextKeyFor("browser-1", "浏览器");
		expect(unicode).toMatch(/^[a-zA-Z0-9-]+$/);
	});
});
