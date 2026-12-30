/**
 * Versioned ping → browser.init handshake policy for the Python bridge.
 *
 * Validates the bridge protocol version and forwards the plugin config.
 *
 * @module handshake
 */

import { PROTOCOL } from "../../core/shared/browser-data.js";
import {
	PythonBridgeError,
	type JsonRpcHandshakeCall,
} from "./jsonrpc-connection.js";

const PING_TIMEOUT_MS = 10_000;

/** Bridge protocol version negotiated by `browser.init`. */
const BRIDGE_PROTOCOL_VERSION = PROTOCOL.version;

/** JSON-RPC error code returned for protocol/handshake incompatibilities. */
const PROTOCOL_ERROR = PROTOCOL.errorCodes.protocolError;

interface PythonBridgeHandshakeOptions {
	/** Plugin name used in protocol error messages. */
	name: string;
	/** Plugin config dict forwarded to the bridge via `browser.init`. */
	pluginInitConfig?: Record<string, unknown> | undefined;
}

function startupStageError(stage: string, err: unknown): Error {
	return new Error(
		`${stage} failed: ` + (err instanceof Error ? err.message : String(err)),
	);
}

/**
 * Perform the versioned `ping` → `browser.init` handshake against a freshly
 * spawned Python bridge.
 */
export async function runBridgeHandshake(
	call: JsonRpcHandshakeCall,
	options: PythonBridgeHandshakeOptions,
): Promise<void> {
	const { name, pluginInitConfig } = options;

	try {
		await call("ping", {}, PING_TIMEOUT_MS);
	} catch (err: unknown) {
		throw startupStageError("Ping handshake", err);
	}

	let initRaw: unknown;
	try {
		initRaw = await call(
			"browser.init",
			{
				config: pluginInitConfig ?? {},
				protocolVersion: BRIDGE_PROTOCOL_VERSION,
			},
			PING_TIMEOUT_MS,
		);
	} catch (err: unknown) {
		if (
			err instanceof PythonBridgeError &&
			err.code === PROTOCOL.errorCodes.methodNotFound
		) {
			throw startupStageError(
				"browser.init (bridge too old — upgrade pi-lean-portal)",
				err,
			);
		}
		if (err instanceof PythonBridgeError && err.code === PROTOCOL_ERROR) {
			throw startupStageError("browser.init compatibility", err);
		}
		throw startupStageError("browser.init handshake", err);
	}

	const initResult =
		initRaw && typeof initRaw === "object"
			? (initRaw as Record<string, unknown>)
			: null;
	if (
		!initResult ||
		initResult.ok !== true ||
		initResult.protocolVersion !== BRIDGE_PROTOCOL_VERSION
	) {
		const got = initResult?.protocolVersion;
		const gotLabel = got === undefined ? "missing" : JSON.stringify(got);
		const err = new PythonBridgeError({
			code: PROTOCOL_ERROR,
			message:
				`Bridge '${name}' does not speak protocol version ` +
				`${BRIDGE_PROTOCOL_VERSION} (reported ${gotLabel}). ` +
				`Update the bridge or pi-lean-portal.`,
		});
		throw startupStageError("browser.init compatibility", err);
	}
}
