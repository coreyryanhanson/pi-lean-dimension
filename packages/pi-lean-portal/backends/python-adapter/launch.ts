/**
 * Launch specification assembly for the Python bridge subprocess.
 *
 * Owns the Python-specific environment and argument policy so the JSON-RPC
 * transport stays generic over `JsonRpcConnectionSpawnSpec`.
 *
 * @module launch
 */

import { delimiter as pathDelimiter, join } from "node:path";

import { DEFAULT_BACKENDS_ROOT } from "../../core/plugin-config.js";
import type { JsonRpcConnectionSpawnSpec } from "./jsonrpc-connection.js";

export interface PythonLaunchConfig {
	/** Absolute path to the Python bridge script. */
	bridgeScript: string;
	/** Python interpreter path (default: "python3"). */
	pythonPath?: string;
	/** Additional arguments to pass to the Python process. */
	pythonArgs?: readonly string[];
}

/**
 * Build the `PYTHONPATH` env value for the spawned bridge process.
 *
 * Appends the package's `backends/python-base/` directory (home of the
 * shared `pi_browser_bridge` Python library) to any existing `PYTHONPATH`
 * so user-installed stealth backends running in their own venvs can import
 * `pi_browser_bridge` without a separate pip install. Appended (not
 * prepended) so a user's own `PYTHONPATH` entries keep precedence.
 */
export function buildPythonPath(existing: string | undefined): string {
	const pythonBaseDir = join(DEFAULT_BACKENDS_ROOT, "python-base");
	return existing ? existing + pathDelimiter + pythonBaseDir : pythonBaseDir;
}

/** Assemble the spawn command, arguments, and environment for the bridge. */
export function buildPythonLaunchSpec(
	config: PythonLaunchConfig,
	baseEnv: NodeJS.ProcessEnv = process.env,
): JsonRpcConnectionSpawnSpec {
	return {
		command: config.pythonPath ?? "python3",
		args: [config.bridgeScript, ...(config.pythonArgs ?? [])],
		env: {
			...baseEnv,
			PYTHONUNBUFFERED: "1",
			PYTHONIOENCODING: "utf-8",
			PYTHONPATH: buildPythonPath(baseEnv.PYTHONPATH),
		},
	};
}
