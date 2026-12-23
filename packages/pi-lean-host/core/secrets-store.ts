/**
 * Secrets store — per-domain secret name → value persistence.
 *
 * File backend: `<agent dir>/pi-lean-host/secrets/<domain>.json`, one flat
 * JSON object per domain keyed by secret name → value (matches the `secretName`
 * in the future `auth.secretRefs`/`auth.secretQueryRefs` schema fields).
 *
 * Security posture:
 * - Files are written 0600.
 * - The dir is created **lazily on write only**; reads/list never mkdir, so a
 *   read-only `$HOME` doesn't get a `secrets/` dir created under it.
 * - Listing surfaces names only, never values.
 *
 * The store is swappable (the `SecretStore` interface + `createFileStore`)
 * so the deferred OS-keychain backend is a drop-in without touching callers.
 */

import { join } from "node:path";
import { hostDir } from "./host-paths.js";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { assertSafeDomain } from "./path-template.js";
import { isUnaddressableSecretName } from "./api-vocabulary.js";
import { readJsonObject, writeJson0600 } from "./fs-0600.js";

/** A secret store: read/write/delete one name, list domain/name indexes. */
export interface SecretStore {
	read(domain: string, name: string): string | null;
	write(domain: string, name: string, value: string): void;
	delete(domain: string, name: string): void;
	deleteDomain(domain: string): void;
	listDomains(): string[];
	listNames(domain: string): string[];
}

/** Reject a secret name that isn't a clean JSON key. */
export function assertSafeSecretName(name: string): void {
	if (name.length === 0 || /[/\\\0]/.test(name)) {
		throw new Error(
			`Invalid secret name '${name}': must be a single name with no '/', '\\', or NUL.`,
		);
	}
}

/** Reject a secret name that cannot be addressed positionally by `/api secrets`. */
export function assertProvisionableSecretName(name: string): void {
	assertSafeSecretName(name);
	if (isUnaddressableSecretName(name)) {
		throw new Error(
			`Invalid secret name '${name}': reserved by the /api command grammar.`,
		);
	}
}

/** File-backed store rooted at `dir` (one `<domain>.json` per domain). */
export function createFileStore(dir: string): SecretStore {
	const domainPath = (domain: string): string => {
		assertSafeDomain(domain);
		return join(dir, `${domain}.json`);
	};

	// Read a domain file as a flat name→value map; corrupt entries (non-string
	// values) drop out at the `read` boundary. Never mkdirs.
	const readFile = (domain: string): Record<string, string> =>
		readJsonObject(domainPath(domain)) as Record<string, string>;

	return {
		read(domain, name) {
			const value = readFile(domain)[name];
			return typeof value === "string" ? value : null;
		},
		write(domain, name, value) {
			const p = domainPath(domain); // also asserts domain safety
			assertProvisionableSecretName(name);
			// Lazy mkdir on write only — never on read/list (writeJson0600 mkdirs).
			const file = readFile(domain);
			file[name] = value;
			writeJson0600(p, file);
		},
		delete(domain, name) {
			const p = domainPath(domain); // also asserts domain safety
			assertSafeSecretName(name);
			if (!existsSync(p)) return;
			const file = readFile(domain);
			if (!Object.hasOwn(file, name)) return;
			delete file[name];
			if (Object.keys(file).length === 0) {
				// Prune the empty file so the domain drops out of listDomains.
				rmSync(p, { force: true });
			} else {
				writeJson0600(p, file);
			}
		},
		deleteDomain(domain) {
			const p = domainPath(domain); // also asserts domain safety
			if (existsSync(p)) rmSync(p, { force: true });
		},
		listDomains() {
			if (!existsSync(dir)) return [];
			return readdirSync(dir)
				.filter((f) => f.endsWith(".json"))
				.map((f) => f.slice(0, -".json".length))
				.sort((a, b) => a.localeCompare(b));
		},
		listNames(domain) {
			return Object.keys(readFile(domain)).sort((a, b) => a.localeCompare(b));
		},
	};
}

// ═══════════════════════════════════════════════════════════════════
// Module singleton (default file backend) + override hooks
// ═══════════════════════════════════════════════════════════════════

let _dir: string | undefined;
let _store: SecretStore | undefined;

function activeDir(): string {
	return (_dir ??= hostDir("secrets"));
}

function store(): SecretStore {
	return (_store ??= createFileStore(activeDir()));
}

/** Resolve the active store's directory (file backend). */
export function getSecretsDir(): string {
	return activeDir();
}

/** Point the file backend at a different directory (test hook). */
export function setSecretsDir(dir: string): void {
	_dir = dir;
	_store = createFileStore(dir);
}

// Convenience API (delegates to the active store).
export function readSecret(domain: string, name: string): string | null {
	return store().read(domain, name);
}
export function writeSecret(domain: string, name: string, value: string): void {
	store().write(domain, name, value);
}
export function deleteSecret(domain: string, name: string): void {
	store().delete(domain, name);
}
export function deleteDomain(domain: string): void {
	store().deleteDomain(domain);
}
export function listDomains(): string[] {
	return store().listDomains();
}
export function listNames(domain: string): string[] {
	return store().listNames(domain);
}

/**
 * Suffix naming the *other* provisioned domains (names only) for a store-miss
 * note — " — provisioned domains: a, b" — or "" when none. Lets a miss tell
 * the authoring agent where the key actually lives without an `ls`.
 */
export function provisionedDomainsSuffix(domain: string): string {
	const others = listDomains().filter((d) => d !== domain);
	return others.length > 0
		? ` — provisioned domains: ${others.join(", ")}`
		: "";
}
