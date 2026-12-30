/**
 * Plugin-local context state for the Python bridge adapter:
 * live page metadata, element caches, and recent browser-disconnect ids.
 *
 * Keys are context keys; callers translate conversation ids to context keys
 * before reaching the plugin.
 */

import type { AriaCachedNode } from "../../core/shared/accessibility-tree.js";

export interface PageEntry {
	browserId: string;
	origin: string;
}

export class BridgeContextRegistry {
	private readonly _pages = new Map<string, PageEntry>();
	private readonly _elementCaches = new Map<
		string,
		Map<string, AriaCachedNode>
	>();
	private readonly _disconnectedBrowserIds = new Set<string>();
	private _disconnectedGeneration: number | null = null;

	private _syncDisconnectedGeneration(generation: number): void {
		if (this._disconnectedGeneration !== generation) {
			this._disconnectedBrowserIds.clear();
			this._disconnectedGeneration = generation;
		}
	}

	contextKeys(): string[] {
		return [...this._pages.keys()];
	}

	getPage(contextKey: string): PageEntry | undefined {
		return this._pages.get(contextKey);
	}

	hasPage(contextKey: string): boolean {
		return this._pages.has(contextKey);
	}

	registerPage(contextKey: string, entry: PageEntry): void {
		this._pages.set(contextKey, entry);
	}

	dropContext(contextKey: string): void {
		this._pages.delete(contextKey);
		this._elementCaches.delete(contextKey);
	}

	takeAll(): Array<[string, PageEntry]> {
		const entries = [...this._pages.entries()];
		this._pages.clear();
		this._elementCaches.clear();
		return entries;
	}

	getElementCache(contextKey: string): Map<string, AriaCachedNode> | null {
		return this._elementCaches.get(contextKey) ?? null;
	}

	setElementCache(
		contextKey: string,
		cache: Map<string, AriaCachedNode>,
	): void {
		if (cache.size > 0) this._elementCaches.set(contextKey, cache);
		else this._elementCaches.delete(contextKey);
	}

	markBrowserDisconnected(
		browserId: string,
		generation: number,
		remember: boolean,
	): Array<[string, PageEntry]> {
		this._syncDisconnectedGeneration(generation);
		if (remember) this._disconnectedBrowserIds.add(browserId);
		const matched: Array<[string, PageEntry]> = [];
		for (const [contextKey, entry] of this._pages) {
			if (entry.browserId !== browserId) continue;
			matched.push([contextKey, entry]);
			this._pages.delete(contextKey);
			this._elementCaches.delete(contextKey);
		}
		return matched;
	}

	isBrowserDisconnected(browserId: string, generation: number): boolean {
		this._syncDisconnectedGeneration(generation);
		return this._disconnectedBrowserIds.has(browserId);
	}

	clearDisconnectedBrowserIds(): void {
		this._disconnectedBrowserIds.clear();
	}
}
