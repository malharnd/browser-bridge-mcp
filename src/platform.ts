/**
 * The seam between the CDP core and whatever hosts it.
 *
 * Nothing here may import `vscode`: the VS Code extension supplies one
 * implementation (`vscode-host.ts`) and the standalone helper another, and the
 * core (`cdp-tab.ts`, `cdp.ts`, `http-server.ts`, `sharing.ts`) talks only to
 * these interfaces.
 */

export interface Disposable { dispose(): void }

export type Event<T> = (listener: (e: T) => void) => Disposable;

/** Minimal event emitter with the subset of `vscode.EventEmitter` the core uses. */
export class Emitter<T> {
	private listeners: Array<(e: T) => void> = [];

	readonly event: Event<T> = listener => {
		this.listeners.push(listener);
		return {
			dispose: () => {
				const i = this.listeners.indexOf(listener);
				if (i >= 0) this.listeners.splice(i, 1);
			},
		};
	};

	fire(e: T): void {
		// Like vscode.EventEmitter: one bad listener must not stop the rest or reach the firer.
		for (const listener of [...this.listeners]) {
			try { listener(e); } catch (err) { console.error('[platform] event listener threw:', err); }
		}
	}

	dispose(): void {
		this.listeners = [];
	}
}

export function disposableFrom(...items: Disposable[]): Disposable {
	return {
		dispose() {
			for (const item of items) {
				try { item.dispose(); } catch { /* best effort */ }
			}
		},
	};
}

export interface Logger { appendLine(line: string): void }

export interface BridgeSettings {
	tabIndicator(): 'off' | 'marker' | 'number';
	/** Raw value; cdp.ts keeps its own trim/space normalisation. */
	tabIndicatorMarker(): string;
	allowAllExistingTabs(): boolean;
}

const DEFAULT_SETTINGS: BridgeSettings = {
	tabIndicator: () => 'number',
	tabIndicatorMarker: () => '●',
	allowAllExistingTabs: () => false,
};

let currentSettings: BridgeSettings = DEFAULT_SETTINGS;

export function setSettings(s: BridgeSettings): void {
	currentSettings = s;
}

export function settings(): BridgeSettings {
	return currentSettings;
}

export interface CDPSessionLike {
	readonly onDidReceiveMessage: Event<unknown>;
	readonly onDidClose: Event<void>;
	sendMessage(message: unknown): Promise<void>;
	close(): Promise<void>;
}

export interface BrowserTabLike {
	readonly url: string;
	readonly title: string;
	readonly icon?: unknown;
	/** Set by hosts whose CDP channel can see other tabs; CDPTab then pins to this target. */
	readonly targetId?: string;
	/** Browser window holding the tab, when the host knows it; surfaced in CDPManager.list() as TabInfo.windowId. */
	readonly windowId?: number;
	/** Chrome's browser context (one per profile) holding the tab, when the host knows it. */
	readonly browserContextId?: string;
	startCDPSession(): Promise<CDPSessionLike>;
	close(): Promise<void>;
}

export interface TabHost {
	readonly kind: 'vscode' | 'standalone' | 'chrome-profile';
	/** Was `hasProposedBrowserApi()`. */
	supportsMultiTab(): boolean;
	/**
	 * Was `openBrowserTabCount()`. Pages open that the bridge does not drive.
	 * `clientId` is the requesting client, for hosts whose clients each see a
	 * different part of the browser (one Chrome profile each); others ignore it.
	 */
	userTabCount(clientId?: string): number;
	/**
	 * `show` brings the tab to the front of its window. The helpers open it
	 * behind without it, so the user keeps their tab and their cursor; VS Code
	 * goes by `makeActive`, as it always has.
	 */
	openTab(url: string, opts: { makeActive: boolean; beside: boolean; clientId?: string; show?: boolean }): Promise<BrowserTabLike>;
	activateTab?(tab: BrowserTabLike): Promise<void>;
	/**
	 * The helpers only: the state of the window the tab is in, as Chrome reports
	 * it (`normal`, `minimized`, `maximized`, `fullscreen`), or undefined when it
	 * cannot say. Unlike `document.visibilityState`, Chrome reports a minimized
	 * window here reliably.
	 */
	windowState?(tab: BrowserTabLike): Promise<string | undefined>;
	/**
	 * The helpers only: put downloads back to Chrome's own handling in a browser
	 * context (undefined: the browser's default one), for a client that has no
	 * tab left to do it through. False when it could not.
	 */
	resetDownloads?(browserContextId: string | undefined): Promise<boolean>;
	stopDebugSession?(session: unknown): Promise<void>;
	/** The helpers only (standalone, Chrome profiles): the command that stops it, for messages that tell the user how. */
	readonly stopCommand?: string;
}

let currentTabHost: TabHost | undefined;

export function setTabHost(h: TabHost): void {
	currentTabHost = h;
}

export function tabHost(): TabHost {
	if (!currentTabHost) throw new Error('No tab host registered');
	return currentTabHost;
}
