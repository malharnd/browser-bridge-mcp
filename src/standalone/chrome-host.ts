import { BrowserTabLike, CDPSessionLike, Emitter, Logger, TabHost } from '../platform';
import { launchChrome } from './chrome-process';
import { MuxChannel, PipeMux } from './pipe-mux';
import { PLACEMENT_TIMEOUT_MS, PlacementClaims, runPlacement, withTimeout } from './placement';

interface TargetInfo {
	targetId: string;
	type: string;
	url: string;
	title: string;
	openerId?: string;
	/** False when the tab was opened with no reference back to its opener (`noopener`), and the opener got none to it. */
	canAccessOpener?: boolean;
}

interface Running {
	/** Null when the process could not be spawned. */
	pid: number | null;
	mux: PipeMux;
	exited: Promise<number | null>;
	/** Set as soon as the exit is seen: from then on the pid may belong to another process. */
	gone: boolean;
}

/** Over a debugging pipe Chrome keeps running with no window left; close it once it has been windowless this long. */
const WINDOWLESS_CLOSE_MS = 2000;
/**
 * Chrome pushes `targetInfoChanged` when a url changes, but a title change only
 * when target info is next asked for (seen on Chrome and Edge 159), so the
 * host asks this often.
 */
const TARGET_REFRESH_MS = 1000;
const STARTUP_TIMEOUT_MS = 15000;
const SHUTDOWN_TIMEOUT_MS = 10000;

const isBlank = (url: string) => url === '' || url === 'about:blank';

/**
 * Whether an open page counts as a window that keeps the browser running. In a
 * headless browser nobody can see or use Chrome's own pages: headless Chrome
 * on macOS opens chrome://help by itself (its updater), and the bridge never
 * drives it, so it would keep the browser, and the helper, alive for good.
 */
export function keepsBrowserOpen(url: string, headless: boolean): boolean {
	return !(headless && /^(chrome|chrome-untrusted|chrome-search|devtools):/i.test(url));
}

/** Kill a browser whose exit has not been seen. Only a real pid: on POSIX `process.kill(-1)` signals every process the user owns. */
function kill(browser: Running): void {
	const pid = browser.pid;
	if (browser.gone || pid === null || pid <= 0) return;
	try { process.kill(pid); } catch { /* already gone */ }
}

/** One page target. The host keeps exactly one per targetId for its lifetime, since CDPManager matches tabs by identity. */
class ChromeTab implements BrowserTabLike {
	readonly targetId: string;
	url: string;
	title: string;
	windowId?: number;
	canAccessOpener?: boolean;

	constructor(
		info: TargetInfo,
		private readonly channel: (tab: ChromeTab) => Promise<CDPSessionLike>,
		private readonly closeTarget: (tab: ChromeTab) => Promise<void>,
	) {
		this.targetId = info.targetId;
		this.url = info.url;
		this.title = info.title;
		this.canAccessOpener = info.canAccessOpener;
	}

	startCDPSession(): Promise<CDPSessionLike> {
		return this.channel(this);
	}

	close(): Promise<void> {
		return this.closeTarget(this);
	}
}

/**
 * The standalone helper's tab host: Chrome or Edge over `--remote-debugging-pipe`,
 * one window per app.
 *
 * Every page target is a {@link ChromeTab}; its CDP session is a {@link PipeMux}
 * channel, and CDPTab pins to it by `targetId`. Tabs the host opens itself are
 * returned from `openTab` and never announced through `onTabCreated`, so an
 * agent's own tab is never adopted, even briefly, as a page the user opened.
 */
export class ChromeHost implements TabHost {
	readonly kind = 'standalone' as const;

	private readonly created = new Emitter<BrowserTabLike>();
	private readonly closed = new Emitter<BrowserTabLike>();
	private readonly changed = new Emitter<BrowserTabLike>();
	private readonly exited = new Emitter<void>();
	private readonly started = new Emitter<void>();
	/** Page targets the host did not open itself (Ctrl+T, a link opened in a new tab, a restored session). */
	readonly onTabCreated = this.created.event;
	readonly onTabClosed = this.closed.event;
	/** A tab's url or title changed. */
	readonly onTabChanged = this.changed.event;
	readonly onBrowserExited = this.exited.event;
	/** A browser launch finished, whichever call started it; `browserPid` names it. */
	readonly onBrowserStarted = this.started.event;

	private browser: Running | null = null;
	private starting: Promise<void> | null = null;
	/** True until Chrome has reported the window it opens at launch. */
	private startingUp = false;
	/** Live page targets. */
	private readonly tabs = new Map<string, ChromeTab>();
	/** Targets the host opened: returned from `openTab`, or the page Chrome starts with. */
	private readonly hostOpened = new Set<string>();
	/** Targets opened from an agent's tab (window.open, target=_blank), which CDPManager adopts as bridge-owned. */
	private readonly agentOpened = new Set<string>();
	/** Targets the host asked Chrome to close; `closeTarget` answers before `targetDestroyed` arrives. */
	private readonly closing = new Set<string>();
	/** The blank page Chrome starts with, kept for the first app that needs a window. */
	private spare: ChromeTab | null = null;
	/** Each app's window, keyed by client id; `null` for callers that send none. */
	private readonly windows = new Map<string | null, number>();
	/** Serialises opens per app, so two at once do not each open a window. */
	private readonly lanes = new Map<string | null, Promise<unknown>>();
	private readonly channels = new Map<string, Set<MuxChannel>>();
	/**
	 * While the host is opening a tab, page targets that appear wait in `held`
	 * until it is known which one is the host's: `targetCreated` arrives before
	 * `createTarget` answers, and a window.open tab shows its nonce only later.
	 */
	private opening = 0;
	private held: ChromeTab[] = [];
	/** window.open placements waiting for their tab, and nonces whose placement gave up (a tab that turns up with one late is closed). */
	private readonly claims = new PlacementClaims<ChromeTab>();
	private windowlessTimer: ReturnType<typeof setTimeout> | null = null;
	private refreshTimer: ReturnType<typeof setInterval> | null = null;
	private refreshing = false;

	constructor(private readonly opts: { profileDir: string; executable: string; log: Logger; headless?: boolean; stopCommand?: string }) {}

	get stopCommand(): string | undefined {
		return this.opts.stopCommand;
	}

	get running(): boolean {
		return this.browser !== null;
	}

	get browserPid(): number | null {
		return this.browser?.pid ?? null;
	}

	supportsMultiTab(): true {
		return true;
	}

	/** Page targets the host did not open and that were not opened from an agent's tab. Every client sees the same browser, so the client does not matter. */
	userTabCount(_clientId?: string): number {
		let count = 0;
		for (const id of this.tabs.keys()) {
			if (!this.hostOpened.has(id) && !this.agentOpened.has(id)) count++;
		}
		return count;
	}

	ensureRunning(): Promise<void> {
		if (this.starting) return this.starting;
		if (this.browser) return Promise.resolve();
		this.starting = this.start().finally(() => { this.starting = null; });
		return this.starting;
	}

	/** `Browser.close`, then wait for the process to exit; killed if it does not. */
	async shutdown(): Promise<void> {
		if (this.starting) await this.starting.catch(() => undefined);
		const browser = this.browser;
		if (!browser) return;
		browser.mux.send('Browser.close').catch(() => undefined);
		const exited = await withTimeout(browser.exited, SHUTDOWN_TIMEOUT_MS, 'no exit').then(() => true, () => false);
		if (exited || browser.pid === null) return;
		this.opts.log.appendLine(`[chrome] still running ${SHUTDOWN_TIMEOUT_MS / 1000}s after Browser.close; killing pid ${browser.pid}`);
		kill(browser);
		await withTimeout(browser.exited, 5000, 'no exit').catch(() => undefined);
	}

	/**
	 * Open a blank tab in the app's own window. The tab always starts at
	 * about:blank, whatever `url` says: CDPManager navigates it once its CDP
	 * session is up. `beside` has no meaning outside VS Code. It opens behind the
	 * tab in front unless `show`.
	 *
	 * Placement, keyed by `clientId`:
	 *  1. The app has a window with a live page in it: `window.open` from that
	 *     page, which Chrome puts in the same window (`Target.createTarget` has
	 *     no window parameter and lands elsewhere).
	 *  2. Otherwise, or if that tab does not appear in time: the blank window
	 *     Chrome started with, if no app has taken it, else a new window.
	 */
	openTab(_url: string, opts: { makeActive: boolean; beside: boolean; clientId?: string; show?: boolean }): Promise<BrowserTabLike> {
		const key = opts.clientId ?? null;
		const previous = this.lanes.get(key) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(() => this.openTabNow(key, opts.show === true));
		this.lanes.set(key, run);
		run.finally(() => { if (this.lanes.get(key) === run) this.lanes.delete(key); }).catch(() => undefined);
		return run;
	}

	async activateTab(tab: BrowserTabLike): Promise<void> {
		if (!this.browser || !tab.targetId) return;
		await this.browser.mux.send('Target.activateTarget', { targetId: tab.targetId });
	}

	async windowState(tab: BrowserTabLike): Promise<string | undefined> {
		if (!this.browser || !tab.targetId) return undefined;
		const r = await this.browser.mux.send<{ bounds?: { windowState?: string } }>('Browser.getWindowForTarget', { targetId: tab.targetId }).catch(() => undefined);
		return r?.bounds?.windowState;
	}

	async resetDownloads(browserContextId: string | undefined): Promise<boolean> {
		if (!this.browser) return false;
		const params: Record<string, unknown> = { behavior: 'default' };
		if (browserContextId) params.browserContextId = browserContextId;
		return this.browser.mux.send('Browser.setDownloadBehavior', params).then(() => true, () => false);
	}

	private async start(): Promise<void> {
		const { executable, profileDir, log, headless } = this.opts;
		log.appendLine(`[chrome] launching ${executable}${headless ? ' (headless)' : ''}`);
		const launched = launchChrome(executable, profileDir, log, headless ? ['--headless=new'] : []);
		const browser: Running = { pid: launched.pid, mux: new PipeMux(launched.pipe), exited: launched.exited, gone: false };
		this.browser = browser;
		this.startingUp = true;
		browser.mux.onRootEvent(e => { if (this.browser === browser) this.onRootEvent(e.method, e.params); });
		launched.exited.then(code => {
			browser.gone = true;
			this.onExit(browser, code);
		});
		try {
			// Chrome reports the targets it already has before it answers this.
			await withTimeout(browser.mux.send('Target.setDiscoverTargets', { discover: true }), STARTUP_TIMEOUT_MS,
				`no answer over the debugging pipe in ${STARTUP_TIMEOUT_MS / 1000}s`);
			const deadline = Date.now() + 3000;
			while (this.tabs.size === 0 && this.browser === browser && Date.now() < deadline) {
				await new Promise(resolve => setTimeout(resolve, 50));
			}
		} catch (err) {
			kill(browser);
			this.onExit(browser, null);
			throw new Error(`Could not start the browser (${executable}): ${err instanceof Error ? err.message : err}`);
		} finally {
			this.startingUp = false;
		}
		this.refreshTimer = setInterval(() => this.refreshTargets(browser), TARGET_REFRESH_MS);
		this.refreshTimer.unref();
		log.appendLine(`[chrome] running, pid ${browser.pid}`);
		this.started.fire();
	}

	private onExit(browser: Running, code: number | null): void {
		if (this.browser !== browser) return;
		this.browser = null;
		this.opts.log.appendLine(`[chrome] browser exited (code ${code})`);
		if (this.windowlessTimer) clearTimeout(this.windowlessTimer);
		this.windowlessTimer = null;
		if (this.refreshTimer) clearInterval(this.refreshTimer);
		this.refreshTimer = null;
		// Window ids restart with the next browser, so none of these carry over.
		this.tabs.clear();
		this.hostOpened.clear();
		this.agentOpened.clear();
		this.closing.clear();
		this.spare = null;
		this.windows.clear();
		this.channels.clear();
		this.held = [];
		this.claims.forgetAbandoned();
		// The mux has already closed every channel, which is how CDPManager drops its tabs.
		this.exited.fire();
	}

	private async openTabNow(key: string | null, show: boolean): Promise<ChromeTab> {
		await this.ensureRunning();
		const browser = this.browser;
		if (!browser) throw new Error('The browser exited while starting');
		this.opening++;
		try {
			const tab = await this.place(browser, key, show);
			const windowId = await this.windowOf(browser, tab.targetId);
			if (windowId !== null) {
				tab.windowId = windowId;
				this.windows.set(key, windowId);
			}
			return tab;
		} finally {
			this.opening--;
			this.releaseHeld();
		}
	}

	private async place(browser: Running, key: string | null, show: boolean): Promise<ChromeTab> {
		const windowId = this.windows.get(key);
		if (windowId !== undefined) {
			const tab = await this.openInWindow(browser, windowId, show);
			if (tab) {
				if (show) await this.activateTab(tab).catch(() => undefined);
				return tab;
			}
		}
		const spare = this.spare;
		if (spare && this.tabs.get(spare.targetId) === spare) {
			this.spare = null;
			if (show) await this.activateTab(spare).catch(() => undefined);
			return spare;
		}
		const { targetId } = await browser.mux.send<{ targetId: string }>('Target.createTarget', {
			url: 'about:blank',
			newWindow: true,
			background: !show,
		});
		this.hostOpened.add(targetId);
		const existing = this.tabs.get(targetId);
		if (existing) return existing;
		// The targetCreated event normally comes first; this covers it arriving late.
		const { targetInfo } = await browser.mux.send<{ targetInfo: TargetInfo }>('Target.getTargetInfo', { targetId });
		if (this.browser !== browser) throw new Error('The browser exited while opening a tab');
		return this.tabs.get(targetId) ?? this.track(targetInfo);
	}

	/**
	 * `window.open` from a page in `windowId`; null when there is no such page,
	 * the page is sandboxed, the tab does not appear in time, or what appears
	 * is not the tab asked for.
	 *
	 * The anchor may be showing any website, so its script is not trusted: the
	 * call runs in an isolated world, where the page cannot have replaced
	 * `window.open`, and the tab is accepted only if its url is exactly the one
	 * opened and its opener has no handle on it.
	 *
	 * A background open asks the anchor for a background tab, so whichever tab
	 * the user has in front stays there. Should the anchor fall back to
	 * window.open (not an HTML page), which brings the new tab to the front, the
	 * anchor is put back in front if it was there.
	 */
	private async openInWindow(browser: Running, windowId: number, show: boolean): Promise<ChromeTab | null> {
		const anchor = await this.pageInWindow(browser, windowId);
		if (!anchor) return null;
		const { tab, outcome } = await runPlacement(browser.mux, this.claims, anchor.targetId, { claimMs: PLACEMENT_TIMEOUT_MS, background: !show });
		if (outcome === 'sandboxed') {
			this.opts.log.appendLine(`[chrome] the page in window ${windowId} is sandboxed, and a tab opened from it would be too; opening a new window instead`);
		} else if (!tab) {
			this.opts.log.appendLine(`[chrome] no usable tab appeared in window ${windowId}; opening a new window instead`);
		} else if (!show && outcome === 'front') {
			await this.activateTab(anchor).catch(() => undefined);
		}
		return tab;
	}

	/**
	 * A live page in `windowId` to open from: only a tab the host opened, never
	 * one the user or a page opened. Window ids are re-read, since the user may
	 * have moved a tab.
	 */
	private async pageInWindow(browser: Running, windowId: number): Promise<ChromeTab | null> {
		const candidates = [...this.tabs.values()]
			.filter(t => this.hostOpened.has(t.targetId) && t !== this.spare && !this.closing.has(t.targetId))
			.filter(t => t.windowId === windowId || t.windowId === undefined);
		for (const tab of candidates) {
			const actual = await this.windowOf(browser, tab.targetId);
			if (actual === null) continue;
			tab.windowId = actual;
			if (actual === windowId) return tab;
		}
		return null;
	}

	private windowOf(browser: Running, targetId: string): Promise<number | null> {
		return browser.mux.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId })
			.then(r => r.windowId, () => null);
	}

	private onRootEvent(method: string, params: { targetInfo?: TargetInfo; targetId?: string }): void {
		switch (method) {
			case 'Target.targetCreated':
				if (params.targetInfo) this.onTargetCreated(params.targetInfo);
				break;
			case 'Target.targetInfoChanged':
				if (params.targetInfo) this.onTargetInfoChanged(params.targetInfo);
				break;
			case 'Target.targetDestroyed':
				if (params.targetId) this.onTargetDestroyed(params.targetId);
				break;
		}
	}

	private onTargetCreated(info: TargetInfo): void {
		if (info.type !== 'page' || this.tabs.has(info.targetId)) return;
		const tab = this.track(info);
		if (this.startingUp && !this.spare && isBlank(info.url) && !info.openerId) {
			// The window Chrome opens at launch: the host's, for the first app that needs one.
			this.spare = tab;
			this.hostOpened.add(info.targetId);
			return;
		}
		if (this.hostOpened.has(info.targetId)) return;
		if (info.openerId && (this.hostOpened.has(info.openerId) || this.agentOpened.has(info.openerId))) {
			this.agentOpened.add(info.targetId);
		}
		if (this.opening > 0) {
			this.held.push(tab);
			this.matchClaims(tab);
			return;
		}
		this.announce(tab);
	}

	private onTargetInfoChanged(info: TargetInfo): void {
		const tab = this.tabs.get(info.targetId);
		if (!tab) return;
		tab.canAccessOpener = info.canAccessOpener;
		if (tab.url === info.url && tab.title === info.title) return;
		tab.url = info.url;
		tab.title = info.title;
		if (tab === this.spare && !isBlank(tab.url)) {
			// Someone used the startup window before any app did, so it is theirs.
			this.spare = null;
			this.hostOpened.delete(tab.targetId);
			this.announce(tab);
		}
		this.matchClaims(tab);
		this.changed.fire(tab);
	}

	private refreshTargets(browser: Running): void {
		if (this.refreshing || this.tabs.size === 0 || this.browser !== browser) return;
		this.refreshing = true;
		browser.mux.send<{ targetInfos: TargetInfo[] }>('Target.getTargets')
			.then(({ targetInfos }) => {
				if (this.browser !== browser) return;
				for (const info of targetInfos) {
					if (info.type === 'page') this.onTargetInfoChanged(info);
				}
			})
			.catch(() => undefined)
			.finally(() => { this.refreshing = false; });
	}

	private onTargetDestroyed(targetId: string): void {
		const tab = this.tabs.get(targetId);
		if (!tab) return;
		this.tabs.delete(targetId);
		this.hostOpened.delete(targetId);
		this.agentOpened.delete(targetId);
		this.closing.delete(targetId);
		if (this.spare === tab) this.spare = null;
		this.held = this.held.filter(t => t !== tab);
		this.closed.fire(tab);
		for (const ch of this.channels.get(targetId) ?? []) ch.close().catch(() => undefined);
		this.channels.delete(targetId);
		if (!this.hasOpenWindow()) this.scheduleWindowlessClose();
	}

	private track(info: TargetInfo): ChromeTab {
		const tab = new ChromeTab(info, t => this.openChannel(t), t => this.closeTarget(t));
		this.tabs.set(info.targetId, tab);
		if (this.windowlessTimer && keepsBrowserOpen(info.url, this.opts.headless === true)) {
			clearTimeout(this.windowlessTimer);
			this.windowlessTimer = null;
		}
		return tab;
	}

	private announce(tab: ChromeTab): void {
		const browser = this.browser;
		if (browser) this.windowOf(browser, tab.targetId).then(w => { if (w !== null) tab.windowId = w; });
		this.created.fire(tab);
	}

	private matchClaims(tab: ChromeTab): void {
		const seen = this.claims.match(tab);
		if (seen === 'none') return;
		this.hostOpened.add(tab.targetId);
		if (seen === 'refused') {
			// Something other than the host's own call opened this: not a tab to hand an agent.
			this.opts.log.appendLine(`[chrome] closing a tab that carried a placement nonce but was not opened as asked (${tab.url})`);
			this.closeTarget(tab).catch(() => undefined);
		} else if (seen === 'late') {
			this.closeTarget(tab).catch(() => undefined);
		}
	}

	private releaseHeld(): void {
		if (this.opening > 0) return;
		const held = this.held;
		this.held = [];
		for (const tab of held) {
			if (this.tabs.get(tab.targetId) === tab && !this.hostOpened.has(tab.targetId)) this.announce(tab);
		}
	}

	/** Whether any open page keeps the browser running: one the bridge opened, or any other but Chrome's own pages when headless (see keepsBrowserOpen). */
	private hasOpenWindow(): boolean {
		for (const tab of this.tabs.values()) {
			if (this.hostOpened.has(tab.targetId) || this.agentOpened.has(tab.targetId)) return true;
			if (keepsBrowserOpen(tab.url, this.opts.headless === true)) return true;
		}
		return false;
	}

	private scheduleWindowlessClose(): void {
		const browser = this.browser;
		if (!browser || this.windowlessTimer) return;
		this.windowlessTimer = setTimeout(() => {
			this.windowlessTimer = null;
			if (this.browser !== browser || this.hasOpenWindow() || this.opening > 0) return;
			this.opts.log.appendLine('[chrome] every window is closed; closing the browser');
			browser.mux.send('Browser.close').catch(() => undefined);
		}, WINDOWLESS_CLOSE_MS);
		this.windowlessTimer.unref();
	}

	private async openChannel(tab: ChromeTab): Promise<CDPSessionLike> {
		const browser = this.browser;
		if (!browser || this.tabs.get(tab.targetId) !== tab) throw new Error(`Tab ${tab.targetId} is closed`);
		const ch = browser.mux.channel();
		let open = this.channels.get(tab.targetId);
		if (!open) this.channels.set(tab.targetId, open = new Set());
		const set = open;
		set.add(ch);
		ch.onDidClose(() => set.delete(ch));
		return ch;
	}

	private async closeTarget(tab: ChromeTab): Promise<void> {
		if (!this.browser || this.tabs.get(tab.targetId) !== tab) return;
		this.closing.add(tab.targetId);
		if (this.spare === tab) this.spare = null;
		await this.browser.mux.send('Target.closeTarget', { targetId: tab.targetId });
	}
}
