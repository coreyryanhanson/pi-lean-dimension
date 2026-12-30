import { afterEach, describe, expect, it, vi } from "vitest";
import {
	registerPluginDisconnectHandler,
	reportPluginDisconnect,
} from "../core/plugin-api.js";

afterEach(() => {
	registerPluginDisconnectHandler(null);
});

describe("plugin disconnect sink", () => {
	it("is a no-op until the framework registers a handler", () => {
		expect(() =>
			reportPluginDisconnect({
				pluginName: "chromium",
				contextKeys: ["t1"],
				origin: "origin-1",
			}),
		).not.toThrow();
	});

	it("forwards a report synchronously and stops after the handler is cleared", () => {
		const handler = vi.fn();
		registerPluginDisconnectHandler(handler);
		const report = {
			pluginName: "chromium",
			contextKeys: ["t1", "t2"],
			origin: "origin-1",
		};
		reportPluginDisconnect(report);
		expect(handler).toHaveBeenCalledTimes(1);
		expect(handler).toHaveBeenCalledWith(report);

		registerPluginDisconnectHandler(null);
		reportPluginDisconnect(report);
		expect(handler).toHaveBeenCalledTimes(1);
	});
});
