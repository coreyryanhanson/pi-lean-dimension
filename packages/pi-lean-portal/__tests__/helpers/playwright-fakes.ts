import { EventEmitter } from "node:events";
import type { Browser, BrowserContext, Page } from "playwright";
import { PlaywrightPluginBase } from "../../backends/playwright-base/playwright-plugin.js";
import { DEFAULT_CAPABILITIES, INSTALL_HINT } from "../../core/plugin-api.js";

export type FakePage = EventEmitter & {
	closed: boolean;
	closeCalls: number;
	gotoCalls: number;
	timeouts: number[];
	url(): string;
	goto(
		url: string,
		options?: { timeout?: number; signal?: AbortSignal },
	): Promise<void>;
	waitForTimeout(ms: number): Promise<void>;
	waitForFunction(
		script: string,
		options?: { timeout?: number; signal?: AbortSignal },
	): Promise<boolean>;
	evaluate(expression: string): Promise<string>;
	title(): Promise<string>;
	ariaSnapshot(options?: { signal?: AbortSignal }): Promise<string>;
	isClosed(): boolean;
	close(): Promise<void>;
};

export type FakeContext = EventEmitter & {
	closed: boolean;
	newPage(): Promise<Page>;
	close(): Promise<void>;
};

export type FakeBrowser = EventEmitter & {
	contexts: FakeContext[];
	newContext(): Promise<BrowserContext>;
	newPage(): Promise<Page>;
	close(): Promise<void>;
};

type PageHook = ((page: FakePage) => void) | undefined;

function makeFakePage(): FakePage {
	const page = new EventEmitter() as unknown as FakePage;
	page.closed = false;
	page.closeCalls = 0;
	page.gotoCalls = 0;
	page.timeouts = [];
	page.url = () => "https://example.com/";
	page.goto = async (_url, opts) => {
		page.gotoCalls++;
		page.timeouts.push(opts?.timeout ?? -1);
	};
	page.waitForTimeout = async () => {};
	page.waitForFunction = async () => true;
	page.evaluate = async () => "";
	page.title = async () => "Example";
	page.ariaSnapshot = async () => '- heading "Example"';
	page.isClosed = () => page.closed;
	page.close = async () => {
		page.closeCalls++;
		page.closed = true;
	};
	return page;
}

function makeFakeContext(
	options: {
		configurePage?: PageHook;
		onPage?: PageHook;
	} = {},
): FakeContext {
	const context = new EventEmitter() as unknown as FakeContext;
	context.closed = false;
	context.newPage = async () => {
		const page = makeFakePage();
		options.configurePage?.(page);
		options.onPage?.(page);
		return page as unknown as Page;
	};
	context.close = async () => {
		context.closed = true;
	};
	return context;
}

export function makeFakeBrowser(
	options: {
		configurePage?: PageHook;
		onPage?: PageHook;
		emitDisconnectOnClose?: boolean | undefined;
	} = {},
): FakeBrowser {
	const browser = new EventEmitter() as unknown as FakeBrowser;
	browser.contexts = [];
	browser.newContext = async () => {
		const context = makeFakeContext({
			configurePage: options.configurePage,
			onPage: options.onPage,
		});
		browser.contexts.push(context);
		return context as unknown as BrowserContext;
	};
	browser.newPage = async () => {
		const page = makeFakePage();
		options.configurePage?.(page);
		options.onPage?.(page);
		return page as unknown as Page;
	};
	browser.close = async () => {
		if (options.emitDisconnectOnClose) browser.emit("disconnected");
	};
	return browser;
}

export interface TestPluginOptions {
	name?: string | undefined;
	userAgent?: string | undefined;
	installHint?: string | undefined;
	captureUserAgent?: boolean | undefined;
	launchBrowser: () => Promise<Browser | FakeBrowser>;
}

export function makeTestPlugin(
	options: TestPluginOptions,
): PlaywrightPluginBase {
	class TestPlugin extends PlaywrightPluginBase {
		readonly name = options.name ?? "test-plugin";
		readonly capabilities = DEFAULT_CAPABILITIES;
		protected readonly captureUserAgent: boolean =
			options.captureUserAgent ?? false;

		protected get userAgent(): string | undefined {
			return options.userAgent;
		}

		protected get installHint(): string {
			return options.installHint ?? INSTALL_HINT;
		}

		protected launchBrowser(): Promise<Browser> {
			return options.launchBrowser() as Promise<Browser>;
		}
	}
	return new TestPlugin();
}
