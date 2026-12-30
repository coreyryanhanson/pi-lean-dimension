/**
 * Context-key identity — maps a conversation's base task id plus a backend
 * name to the unique, filename-safe key that identifies one live browser
 * context (active or parked).
 *
 * `contextKey = baseTaskId + "-" + hex(backendName)`. Encoding the backend
 * name as lowercase UTF-8 hex is injective and yields only `[0-9a-f]`, so
 * distinct backends can never collide and keys stay safe for snapshot/cache
 * filenames.
 *
 * @module context-key
 */

/** Encode a backend name injectively into filename-safe lowercase hex. */
export function encodeBackendName(backendName: string): string {
	return Buffer.from(backendName, "utf8").toString("hex");
}

/** Build the context key for a conversation on a given backend. */
export function contextKeyFor(baseTaskId: string, backendName: string): string {
	return `${baseTaskId}-${encodeBackendName(backendName)}`;
}
