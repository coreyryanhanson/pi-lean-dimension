/**
 * Pure wire-result parsers and mappers for the Python bridge adapter.
 *
 * Validates and normalizes the wire fields consumed structurally here
 * (navigate/snapshot/interaction and simple-op results, element caches, and
 * navigate liveness) without touching session state. Opaque values such as
 * `evaluate.result` pass through as-is.
 */

import type { AriaCachedNode } from "../../core/shared/accessibility-tree.js";
import type {
	ConsoleMessagesResult,
	Cookie,
	CookieResult,
	DialogEvent,
	EvaluateResult,
	InteractionResult,
	NavigateResult,
	ResultBase,
	ScreenshotResult,
	SnapshotResult,
} from "../../core/plugin-api.js";

export interface RawResultBase {
	success?: unknown;
	error?: unknown;
}

export interface RawNavigateResult extends RawResultBase {
	url?: unknown;
	title?: unknown;
	snapshot?: unknown;
	elementCount?: unknown;
	botDetected?: unknown;
	errorKind?: unknown;
	dialogEvents?: unknown;
}

/** Full wire payload for browser.navigate (result fields plus liveness/cache). */
export interface RawNavigateEnvelope extends RawNavigateResult {
	browserId?: unknown;
	sessionLive?: unknown;
	elements?: unknown;
}

export interface RawSnapshotResult extends RawResultBase {
	snapshot?: unknown;
	elementCount?: unknown;
	dialogEvents?: unknown;
	url?: unknown;
	title?: unknown;
	errorKind?: unknown;
}

export interface RawSnapshotEnvelope extends RawSnapshotResult {
	elements?: unknown;
}

export interface RawInteractionResult extends RawResultBase {
	newUrl?: unknown;
	newTitle?: unknown;
	snapshot?: unknown;
	elementCount?: unknown;
	dialogEvents?: unknown;
}

export interface RawInteractionEnvelope extends RawInteractionResult {
	elements?: unknown;
}

export interface RawScreenshotResult extends RawResultBase {
	dataUri?: unknown;
}

export interface RawConsoleMessagesResult extends RawResultBase {
	messages?: unknown;
}

export interface RawEvaluateResult extends RawResultBase {
	result?: unknown;
}

export interface RawCookieResult extends RawResultBase {
	cookies?: unknown;
}

export interface RawStorageStateResult extends RawResultBase {
	cookies?: unknown;
	origins?: unknown;
}

export interface StorageStateResult extends ResultBase {
	cookies: Record<string, unknown>[];
	origins: Record<string, unknown>[];
}

export interface ParsedNavigateLiveness {
	browserId: string | undefined;
	sessionLive: boolean;
}

const NAVIGATE_ERROR_KINDS = [
	"not-installed",
	"cancelled",
	"context-gone",
] as const;
const SNAPSHOT_ERROR_KINDS = ["page-closed", "context-gone"] as const;

function parseErrorKind<T extends string>(
	value: unknown,
	allowed: readonly T[],
): T | undefined {
	if (typeof value !== "string") return undefined;
	return allowed.find((kind) => kind === value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

function asBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function toRawRecord(value: unknown): Record<string, unknown> {
	return isPlainRecord(value) ? value : {};
}

function parseCookie(value: unknown): Cookie | null {
	if (!isPlainRecord(value)) return null;
	const name = asString(value.name);
	const cookieValue = asString(value.value);
	if (name === undefined || cookieValue === undefined) return null;

	const cookie: Cookie = { name, value: cookieValue };
	const domain = asString(value.domain);
	if (domain !== undefined) cookie.domain = domain;
	const path = asString(value.path);
	if (path !== undefined) cookie.path = path;
	const expires = asNumber(value.expires);
	if (expires !== undefined) cookie.expires = expires;
	const httpOnly = asBoolean(value.httpOnly);
	if (httpOnly !== undefined) cookie.httpOnly = httpOnly;
	const secure = asBoolean(value.secure);
	if (secure !== undefined) cookie.secure = secure;
	if (
		value.sameSite === "Strict" ||
		value.sameSite === "Lax" ||
		value.sameSite === "None"
	) {
		cookie.sameSite = value.sameSite;
	}
	return cookie;
}

function parseArray<T>(
	value: unknown,
	parse: (item: unknown) => T | null,
): T[] {
	if (!Array.isArray(value)) return [];
	const items: T[] = [];
	for (const item of value) {
		const parsed = parse(item);
		if (parsed !== null) items.push(parsed);
	}
	return items;
}

type ConsoleMessage = ConsoleMessagesResult["messages"][number];

function parseConsoleMessage(value: unknown): ConsoleMessage | null {
	if (!isPlainRecord(value)) return null;
	const type = asString(value.type);
	const text = asString(value.text);
	return type === undefined || text === undefined ? null : { type, text };
}

function parseStorageCookie(value: unknown): Record<string, unknown> | null {
	if (!isPlainRecord(value)) return null;
	if (
		typeof value.name !== "string" ||
		typeof value.value !== "string" ||
		typeof value.domain !== "string" ||
		typeof value.path !== "string"
	) {
		return null;
	}
	return value;
}

function parseStorageOrigin(value: unknown): Record<string, unknown> | null {
	if (!isPlainRecord(value)) return null;
	if (typeof value.origin !== "string" || !Array.isArray(value.localStorage)) {
		return null;
	}
	const localStorage = value.localStorage.filter(
		(entry): entry is Record<string, unknown> =>
			isPlainRecord(entry) &&
			typeof entry.name === "string" &&
			typeof entry.value === "string",
	);
	return { ...value, localStorage };
}

/**
 * Parse a bridge `elements` payload into an element-cache map. Returns null
 * when the payload is absent or not a plain object (the cache is left
 * untouched); otherwise skips malformed entries and normalizes valid fields.
 */
export function parseElementCache(
	value: unknown,
): Map<string, AriaCachedNode> | null {
	if (!isPlainRecord(value)) return null;

	const cache = new Map<string, AriaCachedNode>();
	for (const [ref, entry] of Object.entries(value)) {
		if (!isPlainRecord(entry)) continue;
		const node = entry;
		const role = asString(node.role);
		if (!role) continue;
		const parentRef = asString(node.parentRef);
		const cachedNode: AriaCachedNode = {
			ref,
			role,
			name: asString(node.name) ?? "",
			props: asStringArray(node.props),
			depth: asNumber(node.depth) ?? 0,
			raw: asString(node.raw) ?? "",
			occurrenceIndex: asNumber(node.occurrenceIndex) ?? 0,
			...(parentRef ? { parentRef } : {}),
		};
		cache.set(ref, cachedNode);
	}
	return cache;
}

export function parseNavigateLiveness(
	raw: RawNavigateEnvelope,
): ParsedNavigateLiveness {
	const browserId = asString(raw.browserId);
	return {
		browserId:
			browserId !== undefined && browserId.length > 0 ? browserId : undefined,
		sessionLive: asBoolean(raw.sessionLive) ?? false,
	};
}

function asDialogEvents(value: unknown): DialogEvent[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const events: DialogEvent[] = [];
	for (const item of value) {
		if (!isPlainRecord(item)) continue;
		if (typeof item.type !== "string" || typeof item.message !== "string") {
			continue;
		}
		const event: DialogEvent = { type: item.type, message: item.message };
		if (item.handledAs === "accepted" || item.handledAs === "dismissed") {
			event.handledAs = item.handledAs;
		}
		events.push(event);
	}
	return events;
}

export function mapResultBase(raw: RawResultBase): ResultBase {
	const result: ResultBase = { success: asBoolean(raw.success) ?? false };
	const error = asString(raw.error);
	if (error !== undefined) result.error = error;
	return result;
}

export function mapScreenshotResult(
	raw: RawScreenshotResult,
): ScreenshotResult {
	return {
		...mapResultBase(raw),
		dataUri: asString(raw.dataUri) ?? "",
	};
}

export function mapConsoleMessagesResult(
	raw: RawConsoleMessagesResult,
): ConsoleMessagesResult {
	return {
		...mapResultBase(raw),
		messages: parseArray(raw.messages, parseConsoleMessage),
	};
}

export function mapEvaluateResult(raw: RawEvaluateResult): EvaluateResult {
	return {
		...mapResultBase(raw),
		result: raw.result,
	};
}

export function mapCookieResult(raw: RawCookieResult): CookieResult {
	return {
		...mapResultBase(raw),
		cookies: parseArray(raw.cookies, parseCookie),
	};
}

export function mapStorageStateResult(
	raw: RawStorageStateResult,
): StorageStateResult {
	return {
		...mapResultBase(raw),
		cookies: parseArray(raw.cookies, parseStorageCookie),
		origins: parseArray(raw.origins, parseStorageOrigin),
	};
}

export function mapNavigateResult(
	raw: RawNavigateResult,
	fallbackUrl: string,
	origin: string | undefined,
): NavigateResult {
	const result: NavigateResult = {
		...mapResultBase(raw),
		url: asString(raw.url) ?? fallbackUrl,
		title: asString(raw.title) ?? "",
		snapshot: asString(raw.snapshot) ?? "",
		elementCount: asNumber(raw.elementCount) ?? 0,
	};
	if (origin !== undefined) result.origin = origin;
	if (asBoolean(raw.botDetected)) result.botDetected = true;
	const errorKind = parseErrorKind(raw.errorKind, NAVIGATE_ERROR_KINDS);
	if (errorKind !== undefined) result.errorKind = errorKind;
	const dialogEvents = asDialogEvents(raw.dialogEvents);
	if (dialogEvents !== undefined) result.dialogEvents = dialogEvents;
	return result;
}

export function mapSnapshotResult(raw: RawSnapshotResult): SnapshotResult {
	const result: SnapshotResult = {
		...mapResultBase(raw),
		snapshot: asString(raw.snapshot) ?? "",
		elementCount: asNumber(raw.elementCount) ?? 0,
		dialogEvents: asDialogEvents(raw.dialogEvents) ?? [],
	};
	const url = asString(raw.url);
	if (url !== undefined) result.url = url;
	const title = asString(raw.title);
	if (title !== undefined) result.title = title;
	const errorKind = parseErrorKind(raw.errorKind, SNAPSHOT_ERROR_KINDS);
	if (errorKind !== undefined) result.errorKind = errorKind;
	return result;
}

export function mapInteractionResult(
	raw: RawInteractionResult,
): InteractionResult {
	const result: InteractionResult = mapResultBase(raw);
	const newUrl = asString(raw.newUrl);
	if (newUrl !== undefined) result.newUrl = newUrl;
	const newTitle = asString(raw.newTitle);
	if (newTitle !== undefined) result.newTitle = newTitle;
	const snapshot = asString(raw.snapshot);
	if (snapshot !== undefined) result.snapshot = snapshot;
	const elementCount = asNumber(raw.elementCount);
	if (elementCount !== undefined) result.elementCount = elementCount;
	const dialogEvents = asDialogEvents(raw.dialogEvents);
	if (dialogEvents !== undefined) result.dialogEvents = dialogEvents;
	return result;
}
