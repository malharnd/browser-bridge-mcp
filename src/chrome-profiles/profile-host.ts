import { BrowserTabLike, CDPSessionLike, Emitter, Event, Logger, TabHost } from '../platform';
import { MuxChannel, PipeMux } from '../standalone/pipe-mux';
import { PLACEMENT_TIMEOUT_MS, PlacementClaims, runPlacement, withTimeout } from '../standalone/placement';
import { profileFolderFromPath, readProfiles } from './chrome-data';
import { ChromeConnection, ConnectionState } from './connection';
import { defaultFocusSource, FocusSource, tabOfWindow } from './focus-keeper';

interface TargetInfo {
	targetId: string;
	type: string;
	url: string;
	title: string;
	openerId?: string;
	/** False when the tab was opened with no reference back to its opener (`noopener`), and the opener got none to it. */
	canAccessOpener?: boolean;
	/** One per open Chrome profile. */
	browserContextId?: string;
}

/** How long one anchor tab gets to run the placement script (attach, isolated world, `window.open`) before the next is tried. A background tab may be asleep or busy. */
export const ANCHOR_TIMEOUT_MS = 3000;
/**
 * How many anchors one call may give up on (no answer in time, or no tab):
 * each can cost {@link ANCHOR_TIMEOUT_MS} plus `PLACEMENT_TIMEOUT_MS`, and the
 * whole call has to finish inside the MCP server's 30 s request timeout.
 */
export const MAX_ANCHOR_GIVE_UPS = 2;
/** How long identification waits for `chrome://version` to show the profile path. */
const PROFILE_PATH_MS = 3000;
/**
 * The oldest Chrome whose `Target.createTarget` knows `hidden` (protocol
 * r1449749 has it, r1425554 not). Chrome ignores parameters it does not know,
 * so an older one would open a visible tab instead. The remote-debugging
 * switch the helper connects through needs 144 anyway.
 */
export const MIN_CHROME_FOR_HIDDEN = 144;
/** As `ChromeHost`: a title change is pushed only when target info is next asked for. */
const TARGET_REFRESH_MS = 1000;

/** A tab an agent's page opened this soon after the agent's input is put down to that input, and the keyboard given back. */
const OPENED_BY_INPUT_MS = 1000;
/** Input in quick succession (typing) shares one look at who has the keyboard. */
const SAME_LOOK_MS = 100;
/** Input waits this long at most for that look, which normally takes a few milliseconds. */
const LOOK_FIRST_MS = 200;
/** CDP messages that let a page open a tab: real input, and a script run as a user gesture. */
function mayOpenTab(message: unknown): boolean {
	const { method, params } = message as { method?: string; params?: { type?: string; userGesture?: boolean } };
	if (method === 'Input.dispatchMouseEvent') return params?.type === 'mousePressed' || params?.type === 'mouseReleased';
	if (method === 'Input.dispatchKeyEvent' || method === 'Input.dispatchTouchEvent') return true;
	return method === 'Runtime.evaluate' && params?.userGesture === true;
}

const NEEDS_CLIENT = 'A Chrome profile session needs a client id.';
const NOT_BOUND = 'This session is not bound to a Chrome profile.';
const CLOSED = 'The connection to Chrome closed. Ask again.';
/** A placed tab failed its claim (another profile, or its opener can reach it): it was closed and the call stops there. */
export const PLACEMENT_REFUSED = 'Chrome opened the new tab somewhere other than asked (another profile, or still reachable from the page that opened it), so it was closed. Ask again.';

/**
 * No anchor in the profile's context gave a tab: the window is not open, holds
 * no web page (a New Tab or other chrome:// page is no anchor), or its pages are asleep.
 */
export function openWindowMessage(profile: string): string {
	return `Open the ${profile} window in Chrome with a web page loaded in it (a New Tab page is not enough) and click into it, then ask again.`;
}

const noSuchProfile = (profile: string) => `Chrome has no profile named '${profile}'.`;
const sharedName = (profile: string) => `Chrome has more than one profile named '${profile}'. Rename one of them in Chrome, then ask again.`;
/** Identification needs hidden tabs, which this Chrome lacks: the helper never opens a visible tab to find out a profile. */
export function chromeTooOldMessage(product: string): string {
	return `This Chrome (${product || 'unknown version'}) is too old: finding the profile's window needs Chrome ${MIN_CHROME_FOR_HIDDEN} or newer. Update Chrome, then ask again.`;
}
/**
 * The profile is not the one Chrome treats as current (the window used last),
 * and Chrome opens a hidden tab only there: the helper never looks in another
 * profile with a visible tab instead.
 */
export function clickIntoMessage(profile: string): string {
	return `Click into the ${profile} window in Chrome once (open it first if it is closed), then ask again. `
		+ 'Chrome only lets the bridge look at the window you used last, and the bridge never opens tabs in your other profiles to find it.';
}
/** `identifyContext`'s answer for a context Chrome would not open a hidden tab in (not its current window). */
const NOT_CURRENT = Symbol('not current');
/** A tab asked to be hidden turned up in a window: Chrome ignored the request. */
export const HIDDEN_IGNORED = 'Chrome showed a tab that was asked to stay hidden, so the bridge stopped looking for the profile\'s window rather than open tabs in your windows. Update Chrome, then ask again.';

/** What one call has left to spend on anchors that give up. */
interface AnchorBudget {
	giveUps: number;
}
const newBudget = (): AnchorBudget => ({ giveUps: MAX_ANCHOR_GIVE_UPS });
const isWeb = (url: string) => /^https?:/i.test(url);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** One page target in the user's Chrome. The host keeps exactly one per targetId per connection, since CDPManager matches tabs by identity. */
export class ProfileTab implements BrowserTabLike {
	readonly targetId: string;
	url: string;
	title: string;
	windowId?: number;
	readonly browserContextId: string;
	canAccessOpener?: boolean;
	readonly openerId?: string;

	constructor(
		info: TargetInfo,
		private readonly channel: (tab: ProfileTab) => Promise<CDPSessionLike>,
		private readonly closeTarget: (tab: ProfileTab) => Promise<void>,
	) {
		this.targetId = info.targetId;
		this.url = info.url;
		this.title = info.title;
		this.browserContextId = info.browserContextId ?? '';
		this.canAccessOpener = info.canAccessOpener;
		this.openerId = info.openerId;
	}

	/** A channel on the current connection. Never (re)connects: with no connection, or the tab gone, it throws `Tab <targetId> is closed`. */
	startCDPSession(): Promise<CDPSessionLike> {
		return this.channel(this);
	}

	/** `Target.closeTarget` while connected; otherwise nothing. Only CDPManager calls this, on an agent's explicit request. */
	close(): Promise<void> {
		return this.closeTarget(this);
	}
}

export interface ProfileHostOptions {
	userDataDir: string;
	log: Logger;
	/** The profile name a client is bound to. */
	profileOf: (clientId: string) => string | undefined;
	allowAllExistingTabs: () => boolean;
	connection?: ChromeConnection;
	stopCommand?: string;
	/** Who has the keyboard (tests pass their own); undefined where it cannot be read. */
	focus?: FocusSource;
}

/**
 * The profiles helper's tab host: the user's own running Chrome, reached over
 * one browser-level connection ({@link ChromeConnection}) that sees every open
 * profile. Each open profile is one browser context; this host never launches,
 * quits or closes anything of the user's.
 *
 * Every page target is a {@link ProfileTab}; its CDP session is a
 * {@link PipeMux} channel. Only two kinds of tab are announced through
 * `onTabCreated` (and so adopted by CDPManager): tabs opened from a tab the
 * host placed, and, with `allowAllExistingTabs`, the user's tabs in a context
 * {@link prepareClient} bound. User tabs in other contexts are never attached to.
 *
 * Tabs are placed with `window.open` from an existing tab (the anchor) of the
 * right context, as `ChromeHost` places them in a window: `Target.createTarget`
 * lands in whichever profile Chrome last focused, never reliably the one asked
 * for. A context's profile is learned from a hidden tab (`Target.createTarget`
 * with `hidden`: no window, never on the tab strip) at `chrome://version`,
 * whose profile path names the folder; the answer is kept per Chrome run.
 * Chrome opens one only in the profile it treats as current (the window used
 * last), so a profile is identified once the user has used its window. The
 * host never opens a visible tab just to look and close it again.
 */
export class ProfileHost implements TabHost {
	readonly kind = 'chrome-profile' as const;

	private readonly created = new Emitter<BrowserTabLike>();
	private readonly closed = new Emitter<BrowserTabLike>();
	private readonly changed = new Emitter<BrowserTabLike>();
	private readonly disconnected = new Emitter<void>();
	/** Tabs opened from a placed tab, and (see {@link prepareClient}) the user's tabs in a bound context. */
	readonly onTabCreated = this.created.event;
	readonly onTabClosed = this.closed.event;
	/** A tab's url or title changed. */
	readonly onTabChanged = this.changed.event;
	/** The connection dropped (Chrome quit, the switch was turned off). Not fired by {@link disconnect}. */
	readonly onDisconnected: Event<void> = this.disconnected.event;

	private readonly chrome: ChromeConnection;
	/** The connection the registry below belongs to; null while disconnected. */
	private mux: PipeMux | null = null;
	/** Seeding the registry from `Target.getTargets`, shared by concurrent {@link ensureConnected} calls. */
	private ready: Promise<void> | null = null;
	/** Live page targets. */
	private readonly tabs = new Map<string, ProfileTab>();
	/** Targets the host placed (handed out, nonce tabs) or took back with {@link restoreOwned}. */
	private readonly placed = new Set<string>();
	/** Placed tabs that serve as anchors: for which client (null: restored), and in what order. */
	private readonly placedFor = new Map<string, { clientId: string | null; seq: number }>();
	private seq = 0;
	/** Targets opened from a placed tab (window.open, target=_blank), which CDPManager adopts as bridge-owned. */
	private readonly agentOpened = new Set<string>();
	/** Targets the host asked Chrome to close, or is about to: never anchors. */
	private readonly closing = new Set<string>();
	/** User tabs announced by {@link prepareClient}, with their url then: announced again only once it changes. */
	private readonly announcedAt = new Map<string, string>();
	private readonly channels = new Map<string, Set<MuxChannel>>();
	/**
	 * While any placement runs, page targets that appear wait in `held`: a
	 * window.open tab shows its nonce only after `targetCreated`, and until then
	 * it looks like a tab an agent's tab opened (or, from a user anchor, a user tab).
	 */
	private opening = 0;
	private held: ProfileTab[] = [];
	/** window.open placements waiting for their tab, and nonces whose placement gave up (a tab that turns up with one late is closed). */
	private readonly claims = new PlacementClaims<ProfileTab>();
	private refreshTimer: ReturnType<typeof setInterval> | null = null;
	private refreshing = false;
	/** Context → profile folder, for the Chrome run named by `foldersKey`: context ids outlive an idle reconnect to the same Chrome. */
	private readonly folders = new Map<string, string>();
	private foldersKey: string | null = null;
	/** Display name → folder, from the last read of `Local State`. A name two profiles share is in neither map entry: it is in {@link sharedNames}. */
	private readonly folderByName = new Map<string, string>();
	private readonly sharedNames = new Set<string>();
	/**
	 * Contexts identified as a profile whose own context was already known and
	 * open (an incognito window of the profile: chrome://version names the
	 * profile's folder there too). Never mapped, never identified again in this Chrome run.
	 */
	private readonly shadowContexts = new Set<string>();
	/** Anchors that gave up (no answer in time, or no tab): tried after every other anchor, for the rest of the connection or until their page changes. */
	private readonly slowAnchors = new Set<string>();
	/** One identification pass at a time, across all clients: two would race the cache. */
	private identifying: Promise<unknown> = Promise.resolve();
	/** For the Chrome run named by `foldersKey`: null until checked, else why hidden tabs cannot be used ('' when they can). */
	private hiddenRefusal: string | null = null;
	/** Serialises one client's opens; different clients' run side by side. */
	private readonly lanes = new Map<string, Promise<unknown>>();
	private readonly focus: FocusSource | undefined;
	/** Chrome's own pid, to tell its windows from another program's with a like title. */
	private chromePid: number | null = null;
	/** The tab that had the keyboard at the agent's last input. */
	private lastInput: { at: number; focused: Promise<ProfileTab | undefined>; looked: Promise<void> } | null = null;

	constructor(private readonly o: ProfileHostOptions) {
		this.focus = 'focus' in o ? o.focus : defaultFocusSource(o.log);
		this.chrome = o.connection ?? new ChromeConnection({ userDataDir: o.userDataDir, log: o.log });
		this.chrome.onClosed(() => {
			// A superseded socket can close while a newer connection is up: not a drop.
			if (this.chrome.state === 'connected' || !this.mux) return;
			o.log.appendLine('[profiles] the connection to Chrome dropped');
			this.reset(true);
			this.disconnected.fire();
		});
	}

	get stopCommand(): string | undefined {
		return this.o.stopCommand;
	}

	get connection(): ConnectionState {
		return this.chrome.state;
	}

	/** One per Chrome run (the browser's WebSocket path); kept after a disconnect. */
	get browserKey(): string | null {
		return this.chrome.browserKey;
	}

	supportsMultiTab(): true {
		return true;
	}

	/** Page targets in the client's bound context that the host did not place and no placed tab opened; 0 when the context is not known. */
	userTabCount(clientId?: string): number {
		const context = clientId === undefined ? undefined : this.boundContext(clientId);
		if (context === undefined) return 0;
		let count = 0;
		for (const tab of this.tabs.values()) {
			if (tab.browserContextId === context && !this.placed.has(tab.targetId) && !this.agentOpened.has(tab.targetId)) count++;
		}
		return count;
	}

	/** Connect (or reuse the connection) and have the registry seeded. Throws the {@link ChromeConnection} messages. */
	async ensureConnected(): Promise<void> {
		const mux = await this.chrome.ensure();
		if (mux !== this.mux) {
			if (this.mux) this.reset(true);
			this.attach(mux);
		}
		await this.ready;
	}

	/**
	 * Close the connection, so Chrome's "being controlled" bar goes away, and
	 * forget this connection's tabs. Unlike a drop it fires neither
	 * `onTabClosed` nor `onDisconnected`: the caller (the profiles helper's idle
	 * disconnect) untracks the tabs itself first, and remembers them to restore
	 * after the next connection. Context → folder answers are kept for that.
	 */
	async disconnect(): Promise<void> {
		this.reset(false);
		await this.chrome.close();
	}

	/** The context of the client's profile, once known (identified, or a tab placed there). */
	boundContext(clientId: string): string | undefined {
		const profile = this.o.profileOf(clientId);
		if (!profile) return undefined;
		const folder = this.folderByName.get(profile) ?? this.readFolder(profile);
		if (!folder) return undefined;
		for (const [context, f] of this.folders) {
			if (f === folder) return context;
		}
		return undefined;
	}

	/** The context of a tab of this connection; undefined for anything else, so a scope built on it fails closed. */
	contextOf(tab: BrowserTabLike | null | undefined): string | undefined {
		const own = tab?.targetId ? this.tabs.get(tab.targetId) : undefined;
		return own && own === tab ? own.browserContextId : undefined;
	}

	hasTarget(targetId: string): boolean {
		return this.tabs.has(targetId);
	}

	/**
	 * Identify the client's context. With `allowAllExistingTabs`, also announce
	 * the user's page tabs in it, each once per connection: a tab whose adoption
	 * failed (asleep, unresponsive) is announced again only after its url changes.
	 */
	async prepareClient(clientId: string): Promise<void> {
		const profile = this.o.profileOf(clientId);
		if (!profile) throw new Error(NOT_BOUND);
		const folder = this.folderOrThrow(profile);
		await this.ensureConnected();
		const context = await this.contextFor(profile, folder);
		if (!this.o.allowAllExistingTabs()) return;
		for (const tab of [...this.tabs.values()]) {
			const id = tab.targetId;
			if (tab.browserContextId !== context || this.placed.has(id) || this.agentOpened.has(id) || this.closing.has(id)) continue;
			// Possibly a placement's tab that has not shown its nonce yet.
			if (this.held.includes(tab)) continue;
			if (this.announcedAt.get(id) === tab.url) continue;
			this.announcedAt.set(id, tab.url);
			this.announce(tab);
		}
	}

	/** Mark targets still present as host-placed (after a reconnect) and return them, not announced. */
	restoreOwned(targetIds: string[]): ProfileTab[] {
		const restored: ProfileTab[] = [];
		for (const id of targetIds) {
			const tab = this.tabs.get(id);
			if (!tab) continue;
			this.placed.add(id);
			this.placedFor.set(id, { clientId: null, seq: ++this.seq });
			this.agentOpened.delete(id);
			this.announcedAt.delete(id);
			restored.push(tab);
		}
		return restored;
	}

	/**
	 * Open a blank tab in the window of the client's profile. The tab always
	 * starts at about:blank, whatever `url` says: CDPManager navigates it once
	 * its CDP session is up. `beside` has no meaning outside VS Code. Opens for
	 * one client run one at a time; different clients' run side by side.
	 */
	openTab(_url: string, opts: { makeActive: boolean; beside: boolean; clientId?: string; show?: boolean }): Promise<BrowserTabLike> {
		const clientId = opts.clientId;
		if (!clientId) return Promise.reject(new Error(NEEDS_CLIENT));
		const profile = this.o.profileOf(clientId);
		if (!profile) return Promise.reject(new Error(NOT_BOUND));
		const previous = this.lanes.get(clientId) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(() => this.openTabNow(clientId, profile, opts.show === true));
		this.lanes.set(clientId, run);
		run.finally(() => { if (this.lanes.get(clientId) === run) this.lanes.delete(clientId); }).catch(() => undefined);
		return run;
	}

	async activateTab(tab: BrowserTabLike): Promise<void> {
		if (!this.mux || !tab.targetId) return;
		await this.mux.send('Target.activateTarget', { targetId: tab.targetId });
	}

	async windowState(tab: BrowserTabLike): Promise<string | undefined> {
		if (!this.mux || !tab.targetId) return undefined;
		const r = await this.mux.send<{ bounds?: { windowState?: string } }>('Browser.getWindowForTarget', { targetId: tab.targetId }).catch(() => undefined);
		return r?.bounds?.windowState;
	}

	/**
	 * Only with a context: without one Chrome would apply it to the last-focused
	 * profile, maybe another client's. A tab without one made no browser-wide
	 * setting (only a page-level one, gone with the tab): nothing to reset.
	 */
	async resetDownloads(browserContextId: string | undefined): Promise<boolean> {
		if (!browserContextId) return true;
		if (!this.mux) return false;
		return this.mux.send('Browser.setDownloadBehavior', { behavior: 'default', browserContextId }).then(() => true, () => false);
	}

	private async openTabNow(clientId: string, profile: string, show: boolean): Promise<ProfileTab> {
		const folder = this.folderOrThrow(profile);
		await this.ensureConnected();
		const mux = this.mux;
		if (!mux) throw new Error(CLOSED);
		const context = await this.contextFor(profile, folder);
		const tab = await this.placeIn(mux, context, clientId, show, newBudget());
		if (this.mux !== mux) throw new Error(CLOSED);
		if (!tab) throw new Error(openWindowMessage(profile));
		this.learn(context, folder);
		if (show) await this.activateTab(tab).catch(() => undefined);
		const windowId = await this.windowOf(mux, tab.targetId);
		if (windowId !== null) tab.windowId = windowId;
		return tab;
	}

	/** The profile's folder by its display name, re-reading `Local State`. */
	private readFolder(profile: string): string | undefined {
		const profiles = readProfiles(this.o.userDataDir);
		this.folderByName.clear();
		this.sharedNames.clear();
		for (const p of profiles) {
			if (this.folderByName.has(p.name) || this.sharedNames.has(p.name)) {
				this.folderByName.delete(p.name);
				this.sharedNames.add(p.name);
			} else {
				this.folderByName.set(p.name, p.folder);
			}
		}
		return this.folderByName.get(profile);
	}

	/** {@link readFolder}, throwing what to do when there is no single profile by that name. */
	private folderOrThrow(profile: string): string {
		const folder = this.readFolder(profile);
		if (folder) return folder;
		throw new Error(this.sharedNames.has(profile) ? sharedName(profile) : noSuchProfile(profile));
	}

	/** Whether any page target is in `context`. */
	private hasPages(context: string): boolean {
		for (const tab of this.tabs.values()) {
			if (tab.browserContextId === context) return true;
		}
		return false;
	}

	/**
	 * Map `context` to `folder`. A profile closed and opened again comes back as
	 * a new context, which replaces the old one; but a known context that still
	 * has pages is the profile's own, and a second context naming the same
	 * folder (its incognito window) never takes it over. False then.
	 */
	private learn(context: string, folder: string): boolean {
		for (const [c, f] of this.folders) {
			if (f !== folder || c === context) continue;
			if (this.hasPages(c)) {
				this.shadowContexts.add(context);
				return false;
			}
			this.folders.delete(c);
		}
		this.folders.set(context, folder);
		return true;
	}

	/** A known context of `folder` that still has a page; contexts without one cannot be placed in. */
	private liveContextOf(folder: string): string | undefined {
		for (const [context, f] of this.folders) {
			if (f !== folder) continue;
			for (const tab of this.tabs.values()) {
				if (tab.browserContextId === context) return context;
			}
		}
		return undefined;
	}

	private contextFor(profile: string, folder: string): Promise<string> {
		const known = this.liveContextOf(folder);
		if (known) return Promise.resolve(known);
		const run = this.identifying.catch(() => undefined).then(() => this.identify(profile, folder));
		this.identifying = run;
		return run;
	}

	/** Identify unknown contexts in `Target.getTargets` order until one is `folder`'s. Runs under the {@link identifying} lock. */
	private async identify(profile: string, folder: string): Promise<string> {
		// Another client's pass may have found it while this one waited.
		const known = this.liveContextOf(folder);
		if (known) return known;
		const mux = this.mux;
		if (!mux) throw new Error(CLOSED);
		await this.checkHiddenTabs(mux);
		const { targetInfos } = await mux.send<{ targetInfos: TargetInfo[] }>('Target.getTargets')
			.catch(() => { throw new Error(CLOSED); });
		const unknown = new Set<string>();
		for (const info of targetInfos) {
			const context = info.browserContextId;
			if (info.type === 'page' && context && !this.folders.has(context) && !this.shadowContexts.has(context)) unknown.add(context);
		}
		let notCurrent = false;
		for (const context of unknown) {
			if (this.mux !== mux) throw new Error(CLOSED);
			const found = await this.identifyContext(mux, context);
			if (found === NOT_CURRENT) {
				notCurrent = true;
				continue;
			}
			if (!found) continue;
			if (!this.learn(context, found)) {
				this.o.log.appendLine(`[profiles] a second context of ${found} (an incognito window?); keeping the profile's own`);
				continue;
			}
			this.o.log.appendLine(`[profiles] identified a context as ${found}`);
			if (found === folder) return context;
		}
		if (this.mux !== mux) throw new Error(CLOSED);
		// A context Chrome would not look into may be the profile's: the user can make it current.
		throw new Error(notCurrent ? clickIntoMessage(profile) : openWindowMessage(profile));
	}

	/**
	 * Throw unless this Chrome can open hidden tabs: one too old to know `hidden`
	 * would ignore it and show the tab. Checked once per Chrome run.
	 */
	private async checkHiddenTabs(mux: PipeMux): Promise<void> {
		if (this.hiddenRefusal === null) {
			const { product = '' } = await mux.send<{ product?: string }>('Browser.getVersion').catch(() => { throw new Error(CLOSED); });
			const major = Number(/\/(\d+)\./.exec(product)?.[1]);
			this.hiddenRefusal = major >= MIN_CHROME_FOR_HIDDEN ? '' : chromeTooOldMessage(product);
			if (this.hiddenRefusal) this.o.log.appendLine(`[profiles] ${product || 'this Chrome'} cannot open hidden tabs; not identifying profiles`);
		}
		if (this.hiddenRefusal) throw new Error(this.hiddenRefusal);
	}

	/**
	 * Read `context`'s profile folder from `chrome://version` in a hidden tab
	 * (no window, not on the tab strip), then close it. {@link NOT_CURRENT}
	 * when Chrome opens none there (not its current window; nothing is
	 * created), null when reading fails. A hidden tab that turns out to have a
	 * window means Chrome ignored `hidden`: it is closed at once and
	 * identification stops for this Chrome run.
	 */
	private async identifyContext(mux: PipeMux, context: string): Promise<string | typeof NOT_CURRENT | null> {
		let targetId: string | undefined;
		let sessionId: string | undefined;
		try {
			return await withTimeout((async () => {
				const created = await mux.send<{ targetId: string }>('Target.createTarget', {
					url: 'chrome://version', browserContextId: context, hidden: true, background: true,
				}).catch(() => null);
				if (!created) {
					this.o.log.appendLine('[profiles] Chrome opens no hidden tab in a context that is not its current window; not looking into it');
					return NOT_CURRENT;
				}
				targetId = created.targetId;
				const shown = await mux.send('Browser.getWindowForTarget', { targetId }).then(() => true, () => false);
				if (shown) {
					this.hiddenRefusal = HIDDEN_IGNORED;
					this.o.log.appendLine('[profiles] a hidden tab had a window: Chrome ignored hidden; not identifying profiles');
					throw new Error(HIDDEN_IGNORED);
				}
				({ sessionId } = await mux.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true }));
				const deadline = Date.now() + PROFILE_PATH_MS;
				for (;;) {
					const r = await mux.send<{ result?: { value?: unknown } }>('Runtime.evaluate', {
						expression: "document.getElementById('profile_path')?.textContent ?? ''",
						returnByValue: true,
					}, sessionId).catch(() => null);
					const text = r?.result?.value;
					if (typeof text === 'string' && text.trim()) return profileFolderFromPath(text);
					if (Date.now() >= deadline) throw new Error('chrome://version showed no profile path in time');
					await sleep(100);
				}
			})(), PROFILE_PATH_MS + ANCHOR_TIMEOUT_MS, 'no profile path');
		} catch (err) {
			if ((err as Error).message === HIDDEN_IGNORED) throw err;
			this.o.log.appendLine(`[profiles] could not identify a context: ${(err as Error).message}`);
			return null;
		} finally {
			if (sessionId) mux.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
			if (targetId && this.mux === mux) mux.send('Target.closeTarget', { targetId }).catch(() => undefined);
		}
	}

	/**
	 * Anchors in `context`, in order: tabs placed for this client (newest
	 * first), other placed tabs, then the user's http(s) pages; anchors that
	 * gave up before come after all of those.
	 */
	private anchorsIn(context: string, clientId: string | null): ProfileTab[] {
		const inContext = [...this.tabs.values()].filter(t => t.browserContextId === context && !this.closing.has(t.targetId));
		const seqOf = (t: ProfileTab) => this.placedFor.get(t.targetId)?.seq ?? 0;
		const placed = inContext.filter(t => this.placedFor.has(t.targetId)).sort((x, y) => seqOf(y) - seqOf(x));
		const mine = clientId === null ? [] : placed.filter(t => this.placedFor.get(t.targetId)?.clientId === clientId);
		const others = placed.filter(t => !mine.includes(t));
		const users = inContext.filter(t => !this.placed.has(t.targetId) && isWeb(t.url));
		const ordered = [...mine, ...others, ...users];
		return [...ordered.filter(t => !this.slowAnchors.has(t.targetId)), ...ordered.filter(t => this.slowAnchors.has(t.targetId))];
	}

	/**
	 * Try each anchor in turn; null when none produced a tab. An anchor that
	 * does not run the placement script within {@link ANCHOR_TIMEOUT_MS} (asleep
	 * or busy), is sandboxed, or gives no tab within `PLACEMENT_TIMEOUT_MS` is
	 * skipped. One that gave up (all but sandboxed) is remembered, and the call
	 * stops after `budget` such anchors, so it ends well inside the MCP
	 * request timeout. A tab that carries the nonce but fails the claim (not
	 * `about:blank#<nonce>`, its opener can reach it, or another context) is
	 * closed and throws {@link PLACEMENT_REFUSED}: trying more anchors would
	 * only repeat it.
	 *
	 * Unless `show`, it asks the anchor for a background tab, so the tab in front
	 * of the window stays there. Chrome still activates the anchor's window, so
	 * the tab that had the keyboard gets it back at once. Should the anchor fall
	 * back to window.open (not an HTML page), which brings the new tab to the
	 * front, the anchor is put back in front if it was there.
	 */
	private async placeIn(mux: PipeMux, context: string, clientId: string | null, show: boolean, budget: AnchorBudget): Promise<ProfileTab | null> {
		const anchors = this.anchorsIn(context, clientId);
		this.opening++;
		try {
			for (const anchor of anchors) {
				if (this.mux !== mux || budget.giveUps <= 0) return null;
				if (this.tabs.get(anchor.targetId) !== anchor || this.closing.has(anchor.targetId)) continue;
				const focused = show ? undefined : await this.focusedTab(mux);
				const { tab, outcome, refused } = await runPlacement(mux, this.claims, anchor.targetId, {
					anchorMs: ANCHOR_TIMEOUT_MS,
					claimMs: PLACEMENT_TIMEOUT_MS,
					accept: t => t.browserContextId === context,
					background: !show,
					onClaimed: () => this.giveBack(focused),
				});
				if (refused) throw new Error(PLACEMENT_REFUSED);
				if (tab) {
					this.slowAnchors.delete(anchor.targetId);
					if (!show && !focused && outcome === 'front') await this.activateTab(anchor).catch(() => undefined);
					this.placedFor.set(tab.targetId, { clientId, seq: ++this.seq });
					return tab;
				}
				if (outcome !== 'sandboxed' && this.tabs.get(anchor.targetId) === anchor) {
					this.slowAnchors.add(anchor.targetId);
					budget.giveUps--;
				}
				this.o.log.appendLine(outcome === 'sandboxed'
					? '[profiles] an anchor page is sandboxed, and a tab opened from it would be too; skipping it'
					: '[profiles] an anchor tab gave no usable tab in time (asleep or busy?); skipping it');
			}
			return null;
		} finally {
			this.opening--;
			this.releaseHeld();
		}
	}

	/** The tab the user is typing in, or could be: the one showing in Chrome's active window. Undefined when Chrome is not the active program. */
	private async focusedTab(mux: PipeMux): Promise<ProfileTab | undefined> {
		if (!this.focus) return undefined;
		// Titles are pushed late: ask for them, in step with the window's.
		const [active] = await Promise.all([this.focus.read(), this.readTargets(mux)]);
		if (!active || this.mux !== mux || (this.chromePid !== null && active.pid !== this.chromePid)) return undefined;
		return tabOfWindow(active.title, this.tabs.values());
	}

	/** Activate the tab that had the keyboard. It already shows in its window, so nothing else changes. */
	private giveBack(tab: ProfileTab | undefined): void {
		if (!tab || this.tabs.get(tab.targetId) !== tab || this.closing.has(tab.targetId)) return;
		this.activateTab(tab).catch(() => undefined);
	}

	/**
	 * Look who has the keyboard before the agent's input, and resolve once that
	 * is known: a tab the input opens takes the keyboard within milliseconds,
	 * and a look that ends after that finds the new tab instead of the user's.
	 */
	private noteInput(mux: PipeMux): Promise<void> | undefined {
		if (!this.focus) return undefined;
		const now = Date.now();
		if (!this.lastInput || now - this.lastInput.at >= SAME_LOOK_MS) {
			const focused = this.focusedTab(mux).catch(() => undefined);
			let timer: NodeJS.Timeout | undefined;
			const tooLong = new Promise<void>(resolve => { timer = setTimeout(resolve, LOOK_FIRST_MS); });
			const looked = Promise.race([focused.then(() => undefined), tooLong]).finally(() => clearTimeout(timer));
			this.lastInput = { at: now, focused, looked };
		}
		return this.lastInput.looked;
	}

	/**
	 * A page of the agent's opened `tab`, which took the front of its window and
	 * the keyboard. Give the keyboard back if the agent's own input did it, but
	 * not when the user was in the very page that opened it: they are watching
	 * that page, or clicked there themselves.
	 */
	private giveBackAfterInput(tab: ProfileTab): void {
		const input = this.lastInput;
		if (!input || Date.now() - input.at > OPENED_BY_INPUT_MS) return;
		input.focused.then(focused => { if (focused?.targetId !== tab.openerId) this.giveBack(focused); }, () => undefined);
	}

	private windowOf(mux: PipeMux, targetId: string): Promise<number | null> {
		return mux.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId })
			.then(r => r.windowId, () => null);
	}

	private attach(mux: PipeMux): void {
		if (this.chrome.browserKey !== this.foldersKey) {
			// Another Chrome run: its context ids are new, and it may be another version.
			this.folders.clear();
			this.shadowContexts.clear();
			this.hiddenRefusal = null;
			this.foldersKey = this.chrome.browserKey;
		}
		this.mux = mux;
		mux.onRootEvent(e => { if (this.mux === mux) this.onRootEvent(e.method, e.params); });
		// The connection asked for target discovery before this listener existed, so seed from the list.
		this.ready = mux.send<{ targetInfos: TargetInfo[] }>('Target.getTargets').then(({ targetInfos }) => {
			if (this.mux !== mux) throw new Error(CLOSED);
			for (const info of targetInfos) this.onTargetCreated(info);
		}, () => { throw new Error(CLOSED); });
		if (this.focus) {
			this.focus.start();
			mux.send<{ processInfo: Array<{ type: string; id: number }> }>('SystemInfo.getProcessInfo')
				.then(({ processInfo }) => { if (this.mux === mux) this.chromePid = processInfo.find(p => p.type === 'browser')?.id ?? null; })
				.catch(() => undefined);
		}
		this.refreshTimer = setInterval(() => this.refreshTargets(mux), TARGET_REFRESH_MS);
		this.refreshTimer.unref();
	}

	/** Forget everything that belongs to the connection; on a drop, tell CDPManager every tab is gone. */
	private reset(fireClosed: boolean): void {
		this.mux = null;
		this.ready = null;
		if (this.refreshTimer) clearInterval(this.refreshTimer);
		this.refreshTimer = null;
		this.focus?.stop();
		this.chromePid = null;
		this.lastInput = null;
		const tabs = [...this.tabs.values()];
		this.tabs.clear();
		this.placed.clear();
		this.placedFor.clear();
		this.agentOpened.clear();
		this.closing.clear();
		this.announcedAt.clear();
		this.slowAnchors.clear();
		this.held = [];
		this.claims.clear();
		for (const set of this.channels.values()) {
			for (const ch of set) ch.close().catch(() => undefined);
		}
		this.channels.clear();
		// Every tab, like a targetDestroyed would: CDPManager ignores those it does not track.
		if (fireClosed) for (const tab of tabs) this.closed.fire(tab);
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
		if (info.openerId && (this.placed.has(info.openerId) || this.agentOpened.has(info.openerId))) {
			this.agentOpened.add(info.targetId);
		}
		this.matchClaims(tab);
		if (this.placed.has(tab.targetId)) return;
		if (this.agentOpened.has(tab.targetId)) this.giveBackAfterInput(tab);
		if (this.opening > 0) {
			this.held.push(tab);
			return;
		}
		if (this.agentOpened.has(tab.targetId)) this.announce(tab);
	}

	private onTargetInfoChanged(info: TargetInfo): void {
		const tab = this.tabs.get(info.targetId);
		if (!tab) return;
		tab.canAccessOpener = info.canAccessOpener;
		if (tab.url === info.url && tab.title === info.title) return;
		// A page that moved on is awake: an anchor like any other again.
		if (tab.url !== info.url) this.slowAnchors.delete(tab.targetId);
		tab.url = info.url;
		tab.title = info.title;
		this.matchClaims(tab);
		this.changed.fire(tab);
	}

	private refreshTargets(mux: PipeMux): void {
		if (this.refreshing || this.tabs.size === 0 || this.mux !== mux) return;
		this.refreshing = true;
		this.readTargets(mux).finally(() => { this.refreshing = false; });
	}

	private readTargets(mux: PipeMux): Promise<void> {
		return mux.send<{ targetInfos: TargetInfo[] }>('Target.getTargets')
			.then(({ targetInfos }) => {
				if (this.mux !== mux) return;
				for (const info of targetInfos) {
					if (info.type === 'page') this.onTargetInfoChanged(info);
				}
			})
			.catch(() => undefined);
	}

	private onTargetDestroyed(targetId: string): void {
		const tab = this.tabs.get(targetId);
		if (!tab) return;
		this.tabs.delete(targetId);
		this.placed.delete(targetId);
		this.placedFor.delete(targetId);
		this.agentOpened.delete(targetId);
		this.closing.delete(targetId);
		this.announcedAt.delete(targetId);
		this.slowAnchors.delete(targetId);
		this.held = this.held.filter(t => t !== tab);
		this.closed.fire(tab);
		for (const ch of this.channels.get(targetId) ?? []) ch.close().catch(() => undefined);
		this.channels.delete(targetId);
	}

	private track(info: TargetInfo): ProfileTab {
		const tab = new ProfileTab(info, t => this.openChannel(t), t => this.closeTarget(t));
		this.tabs.set(info.targetId, tab);
		return tab;
	}

	private announce(tab: ProfileTab): void {
		const mux = this.mux;
		if (mux) this.windowOf(mux, tab.targetId).then(w => { if (w !== null) tab.windowId = w; });
		this.created.fire(tab);
	}

	private matchClaims(tab: ProfileTab): void {
		const seen = this.claims.match(tab);
		if (seen === 'none') return;
		this.placed.add(tab.targetId);
		this.agentOpened.delete(tab.targetId);
		if (seen === 'refused') {
			// Something other than the host's own call opened this, or it is in another profile: not a tab to hand an agent.
			this.o.log.appendLine('[profiles] closing a tab that carried a placement nonce but was not opened as asked');
			this.closeTarget(tab).catch(() => undefined);
		} else if (seen === 'late') {
			this.closeTarget(tab).catch(() => undefined);
		}
	}

	/** Once no placement runs: announce the held tabs that a placed tab opened. The user's are left for {@link prepareClient}. */
	private releaseHeld(): void {
		if (this.opening > 0) return;
		const held = this.held;
		this.held = [];
		for (const tab of held) {
			if (this.tabs.get(tab.targetId) === tab && !this.placed.has(tab.targetId) && this.agentOpened.has(tab.targetId)) this.announce(tab);
		}
	}

	private async openChannel(tab: ProfileTab): Promise<CDPSessionLike> {
		// Never (re)connects: a background reconnect would ask the user to click Allow.
		const mux = this.mux;
		if (!mux || this.chrome.state !== 'connected' || this.tabs.get(tab.targetId) !== tab) throw new Error(`Tab ${tab.targetId} is closed`);
		const ch = mux.channel();
		let open = this.channels.get(tab.targetId);
		if (!open) this.channels.set(tab.targetId, open = new Set());
		const set = open;
		set.add(ch);
		ch.onDidClose(() => set.delete(ch));
		// While input waits for the look, everything after it waits too, so messages keep their order.
		let looking: Promise<void> | undefined;
		return {
			onDidReceiveMessage: ch.onDidReceiveMessage,
			onDidClose: ch.onDidClose,
			close: () => ch.close(),
			sendMessage: async message => {
				if (mayOpenTab(message)) {
					const earlier = looking;
					const look = this.noteInput(mux);
					looking = earlier ? earlier.then(() => look) : look;
				}
				if (looking) await looking;
				return ch.sendMessage(message);
			},
		};
	}

	private async closeTarget(tab: ProfileTab): Promise<void> {
		const mux = this.mux;
		if (!mux || this.tabs.get(tab.targetId) !== tab) return;
		this.closing.add(tab.targetId);
		await mux.send('Target.closeTarget', { targetId: tab.targetId });
	}
}
