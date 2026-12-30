import { beforeAll, afterAll } from "vitest";
import { PythonPluginAdapter } from "../backends/python-adapter/adapter.js";
import { createPyBackendTestHarness } from "./helpers/create-py-backend-harness.js";
import { startCookiePersistenceServer } from "./helpers/test-server.js";
import { runPersistenceSuite } from "./helpers/persistence-suite.js";

let serverUrl: string;
let stopServer: () => Promise<void>;

beforeAll(async () => {
	const server = await startCookiePersistenceServer();
	serverUrl = server.url;
	stopServer = server.stop;
});

afterAll(async () => {
	await stopServer();
});

for (const name of ["chromium-py", "firefox-py"] as const) {
	const { bridgeScript, pythonPath, describeIfAvailable } =
		createPyBackendTestHarness(name);
	runPersistenceSuite(describeIfAvailable, {
		name,
		getServerUrl: () => serverUrl,
		createPlugin: async () => {
			const plugin = new PythonPluginAdapter(`${name}-persist`, {
				bridgeScript,
				pythonPath,
			});
			await plugin.init();
			return plugin;
		},
	});
}
