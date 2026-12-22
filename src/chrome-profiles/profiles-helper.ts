/**
 * The Chrome profiles helper (`helper.mjs --chrome-profiles`): serves MCP
 * sessions bound to the user's own Chrome profiles, over one connection to
 * the Chrome the user is already running.
 *
 * Unlike the standalone helper it starts no browser and never closes,
 * quits, navigates or reloads anything of the user's: on idle or exit it only
 * closes its own connection (so Chrome's "being controlled" bar goes away),
 * and the tabs it opened stay open. Every request must name its session
 * (`X-Bridge-Client`) and that session's profile (`X-Bridge-Profile`); a
 * session sees only tabs in its own profile.
 *
 * State lives under `<home>/chrome-profiles/`: `helper.lock`, `helper.json`
 * (`kind: 'chrome-profiles'`, never a browser pid) and `numbers.json` (the tab
 * numbers it left in that Chrome, so the next helper does not repeat them).
 * The log is `<home>/logs/chrome-profiles.log`.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CDPManager, OwnedTab } from '../cdp';
import { BridgeServer } from '../http-server';
import { setSettings, setTabHost } from '../platform';
import { ensureSocketsDir, profilesSocketPath, socketPathFor } from '../socket-path';
import { fileSettings } from '../standalone/file-settings';
import { createLog, ensurePrivateDir, msFromEnv } from '../standalone/helper-common';
import { ClientLiveness, shouldExit } from '../standalone/lifecycle';
import { acquireLock, LockTarget, realSystem, removeIfOurs, writeAtomic } from '../standalone/lock';
import { paths } from '../standalone/paths';
import { ProfileBindings } from './bindings';
import { chromeRunning, chromeUserDataDir } from './chrome-data';
import { ProfileHost } from './profile-host';

declare const __PKG_VERSION__: string;

/** How often client pids are checked, and the idle and exit rules applied. `BROWSER_MCP_EXIT_CHECK_MS` is a test-only override. */
const EXIT_CHECK_MS = msFromEnv('BROWSER_MCP_EXIT_CHECK_MS', 30_000);
/** How long the helper waits with no live client before it exits. `BROWSER_MCP_EXIT_GRACE_MS` is a test-only override. */
const EXIT_GRACE_MS = msFromEnv('BROWSER_MCP_EXIT_GRACE_MS', 60_000);
/** How long the connection to Chrome stays open with no request. `BROWSER_MCP_PROFILES_IDLE_MS` is a test-only override. */
const IDLE_MS = msFromEnv('BROWSER_MCP_PROFILES_IDLE_MS', 600_000);

const SHUTTING_DOWN = 'The Chrome profiles helper is shutting down. Ask again.';

/** The profiles helper's lock files. No browser lives in its directory, and it names no executable: it never closes a browser. */
export function profilesLockTarget(home: string): LockTarget {
	const p = paths(home);
	return {
		lockFile: p.profilesHelperLock,
		helperJson: p.profilesHelperJson,
		// A Windows helper's pipe name is random, so only what it recorded can be asked.
		defaultSocket: process.platform === 'win32' ? undefined : socketPathFor('chrome-profiles', home),
		profileDir: p.profilesDir,
		backend: 'chrome-profile',
	};
}

/** `numbers.json`: the numbered tabs a helper left open in one Chrome run (`browser`, its DevTools path). */
interface NumbersFile { browser: string; numbers: Record<string, number> }

function readNumbers(file: string): NumbersFile | null {
	try {
		const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<NumbersFile>;
		if (typeof data.browser !== 'string' || !data.numbers || typeof data.numbers !== 'object') return null;
		const numbers: Record<string, number> = {};
		for (const [targetId, n] of Object.entries(data.numbers)) {
			if (Number.isInteger(n) && n > 0) numbers[targetId] = n;
		}
		return { browser: data.browser, numbers };
	} catch {
		return null;
	}
}

/** A tab with a number: its target in Chrome, and the number its title shows. */
export interface NumberedTab { targetId: string; number: number }

/**
 * Tabs the helper stopped tracking but that stay open in Chrome. Their titles
 * keep their `(N)` (untracking never removes it), so their numbers must not be
 * handed out again: every number recorded here raises the floor.
 *  - The idle disconnect remembers the bridge-owned tabs, to take back after
 *    the next connection to the same Chrome run, and reserves every other
 *    numbered tab's number (an allowAllExistingTabs tab the agent acted on).
 *  - A drop with Chrome still running (remote debugging turned off) leaves the
 *    tabs open too: their numbers are reserved, though they are not taken back.
 *  - A tab that could not be taken back, and an earlier helper's tabs, likewise.
 */
export class TabMemory {
	private remembered: { key: string | null; tabs: OwnedTab[] } | null = null;
	/** Numbers of tabs open in Chrome but not tracked, by target. */
	private readonly leftovers = new Map<string, number>();
	/** Numbered tabs reported closed in the current task: a drop reports every tab, then the drop itself. */
	private readonly justClosed = new Map<string, number>();

	constructor(private readonly setFloor: (floor: number) => void) {}

	/**
	 * The idle disconnect untracked `owned` (bridge-owned) and `numbered` (every
	 * tracked tab with a number). The owned tabs join any still waiting from the
	 * same Chrome run (an Allow clicked after the call gave up connects with
	 * nothing tracked, and its idle disconnect must not wipe them). Returns how
	 * many tabs wait to be taken back.
	 */
	idle(key: string | null, owned: OwnedTab[], numbered: NumberedTab[]): number {
		const ownedIds = new Set(owned.map(t => t.tabId));
		const waiting = this.remembered && this.remembered.key === key ? this.remembered.tabs.filter(t => !ownedIds.has(t.tabId)) : [];
		this.remembered = { key, tabs: [...waiting, ...owned] };
		const toTakeBack = new Set(this.remembered.tabs.map(t => t.targetId));
		for (const t of numbered) if (!toTakeBack.has(t.targetId)) this.leftovers.set(t.targetId, t.number);
		this.raiseFloor();
		return this.remembered.tabs.length;
	}

	/** After a new connection: the remembered tabs if `key` is the Chrome run they were in (else they are gone). Forgets them either way. */
	takeBack(key: string | null): { tabs: OwnedTab[]; forgotten: number } {
		const r = this.remembered;
		this.remembered = null;
		if (!r) return { tabs: [], forgotten: 0 };
		return r.key === key ? { tabs: r.tabs, forgotten: 0 } : { tabs: [], forgotten: r.tabs.length };
	}

	/** The host reported a tracked tab closed; kept for {@link dropped} until the current task ends. */
	closing(targetId: string, number: number | null): void {
		if (number === null) return;
		if (this.justClosed.size === 0) queueMicrotask(() => this.justClosed.clear());
		this.justClosed.set(targetId, number);
	}

	/** The connection dropped. With Chrome still running, the tabs it reported closed are still open: their numbers stay reserved. */
	dropped(chromeStillRunning: boolean): void {
		if (chromeStillRunning) {
			for (const [targetId, n] of this.justClosed) this.leftovers.set(targetId, n);
			for (const t of this.remembered?.tabs ?? []) if (t.number !== null) this.leftovers.set(t.targetId, t.number);
			this.raiseFloor();
		}
		this.justClosed.clear();
		this.remembered = null;
	}

	/** A tab left open with its number (an earlier helper's, or one that could not be taken back). */
	reserve(targetId: string, number: number): void {
		this.leftovers.set(targetId, number);
		this.raiseFloor();
	}

	/** What `numbers.json` records for Chrome run `key`: the reserved numbers, the tabs waiting to be taken back, and `tracked`. */
	numbersFor(key: string, tracked: NumberedTab[]): Record<string, number> {
		const numbers: Record<string, number> = {};
		for (const [targetId, n] of this.leftovers) numbers[targetId] = n;
		if (this.remembered?.key === key) {
			for (const t of this.remembered.tabs) if (t.number !== null) numbers[t.targetId] = t.number;
		}
		for (const t of tracked) numbers[t.targetId] = t.number;
		return numbers;
	}

	private raiseFloor(): void {
		this.setFloor(Math.max(0, ...this.leftovers.values()));
	}
}

export async function runProfilesHelper(home: string, foreground: boolean): Promise<void> {
	const p = paths(home);
	ensurePrivateDir(home);
	ensurePrivateDir(p.logs);
	const log = createLog(p.profilesLog, foreground);
	const say = (line: string): void => log.appendLine(line);
	say(`[profiles] starting: pid ${process.pid}, version ${__PKG_VERSION__}, home ${home}`);
	try {
		ensurePrivateDir(p.profilesDir);
	} catch (err) {
		say(`[profiles] could not create ${p.profilesDir}: ${err}`);
		process.exitCode = 1;
		return;
	}

	// Chosen before the lock is taken, so the lock can say where to ask.
	const endpoint = profilesSocketPath(home);
	const lock = await acquireLock(profilesLockTarget(home), realSystem, say, endpoint);
	if (!lock.acquired) {
		say(`[profiles] another profiles helper holds the lock (${lock.state}); exiting`);
		return;
	}

	// Before any core code runs: cdp.ts and http-server.ts read both through platform.ts.
	const config = fileSettings(home, process.env);
	setSettings(config);
	const userDataDir = chromeUserDataDir(process.env, process.platform, os.homedir());
	say(`[profiles] settings: tabIndicator=${config.tabIndicator()}, allowAllExistingTabs=${config.allowAllExistingTabs()}`);

	const bindings = new ProfileBindings();
	const host = new ProfileHost({
		userDataDir,
		log,
		profileOf: id => bindings.profileOf(id),
		allowAllExistingTabs: () => config.allowAllExistingTabs(),
		stopCommand: `node "${path.resolve(process.argv[1])}" --chrome-profiles --stop`,
	});
	setTabHost(host);

	const cdp = new CDPManager(log);
	// The lock: a client sees only tabs in its own profile's context, and nothing before that context is known.
	cdp.setTabScope((tab, id) => {
		const ctx = host.boundContext(id);
		return ctx !== undefined && host.contextOf(tab.browserTab) === ctx;
	});
	const server = new BridgeServer(cdp, log, '');
	const liveness = new ClientLiveness(realSystem.alive);
	const startedAt = new Date().toISOString();
	let stopping: Promise<void> | null = null;

	const memory = new TabMemory(floor => cdp.setNumberFloor(floor));
	let floorRead = false;
	/** What runs once after each new connection: the number floor (first connection only), then the remembered tabs. Null until connected. */
	let connected: Promise<void> | null = null;

	/** Every tracked tab with a number, by target. */
	const numberedTabs = (): NumberedTab[] => cdp.list().flatMap(info => {
		const targetId = cdp.getTab(info.tabId)?.browserTab?.targetId;
		return targetId && info.number !== null ? [{ targetId, number: info.number }] : [];
	});

	/** On the first connection: an earlier helper's numbers, if they are for this Chrome run, for the tabs still open. */
	const readFloor = (): void => {
		if (floorRead) return;
		floorRead = true;
		const saved = readNumbers(p.profilesNumbers);
		if (!saved || saved.browser !== host.browserKey) return;
		const open = Object.entries(saved.numbers).filter(([targetId]) => host.hasTarget(targetId));
		for (const [targetId, n] of open) memory.reserve(targetId, n);
		if (open.length) say(`[profiles] ${open.length} numbered tab(s) from an earlier helper are still open; numbering above them`);
	};

	const restoreRemembered = async (): Promise<void> => {
		const { tabs, forgotten } = memory.takeBack(host.browserKey);
		if (forgotten) say(`[profiles] this is not the Chrome run the ${forgotten} remembered tab(s) were in: forgetting them`);
		if (tabs.length === 0) return;
		let restored = 0;
		for (const owned of tabs) {
			const [tab] = host.restoreOwned([owned.targetId]);
			if (!tab) continue;
			try {
				// Back as its client's active tab if it was one, so that client's
				// tabId-less calls keep going where they went before the disconnect.
				await cdp.adoptBrowserTab(tab, owned.active === true, true, owned.clientId, { tabId: owned.tabId, number: owned.number });
				restored++;
			} catch (err) {
				say(`[profiles] could not take back ${owned.tabId}: ${err instanceof Error ? err.message : err}`);
				// It stays open with its number in the title.
				if (owned.number !== null) memory.reserve(owned.targetId, owned.number);
			}
		}
		say(`[profiles] took back ${restored} of ${tabs.length} tab(s) after reconnecting`);
	};

	const afterConnect = (): Promise<void> => {
		connected ??= (async () => {
			readFloor();
			await restoreRemembered();
		})();
		return connected;
	};

	host.onTabCreated(tab => {
		cdp.adoptBrowserTab(tab).catch(err => say(`[profiles] adoptBrowserTab failed: ${err}`));
	});
	host.onTabClosed(tab => {
		// Its number, in case this is a drop with Chrome still running and the tab is in fact still open.
		const tracked = cdp.list().find(info => cdp.getTab(info.tabId)?.browserTab === tab);
		if (tab.targetId) memory.closing(tab.targetId, tracked?.number ?? null);
		cdp.untrackBrowserTab(tab);
	});
	host.onTabChanged(tab => cdp.notifyBrowserTabState(tab));
	// Chrome quit, or the switch was turned off (onTabClosed has untracked every tab). Nothing is taken back
	// after either, but with Chrome still running the tabs are still open, and their numbers stay reserved.
	host.onDisconnected(() => {
		const stillRunning = chromeRunning(userDataDir, process.platform);
		memory.dropped(stillRunning);
		connected = null;
		say(`[profiles] the connection to Chrome dropped${stillRunning ? ' (Chrome is still running: its numbered tabs keep their numbers)' : ''}`);
	});

	/** Close the connection after a quiet spell, remembering this connection's tabs to take back after the next one. Closes no tab. */
	const idleDisconnect = (): void => {
		const waiting = memory.idle(host.browserKey, cdp.snapshotOwned(), numberedTabs());
		for (const info of cdp.list()) {
			const browserTab = cdp.getTab(info.tabId)?.browserTab;
			if (browserTab) cdp.untrackBrowserTab(browserTab);
		}
		connected = null;
		say(`[profiles] no request for ${Math.round(IDLE_MS / 1000)}s: disconnecting from Chrome (${waiting} tab(s) to take back)`);
		host.disconnect().catch(err => say(`[profiles] disconnect failed: ${err}`));
	};

	/** The numbered tabs this helper leaves open in Chrome, for the next helper. Only once it has connected to a Chrome. */
	const writeNumbers = (): void => {
		const key = host.browserKey;
		if (!key) return;
		const numbers = memory.numbersFor(key, numberedTabs());
		try {
			writeAtomic(p.profilesNumbers, JSON.stringify({ browser: key, numbers }, null, 2));
		} catch (err) {
			say(`[profiles] could not write ${p.profilesNumbers}: ${err}`);
		}
	};

	let lastRequest = Date.now();
	server.setRequestObserver(({ clientId, clientPid, path: route }) => {
		lastRequest = Date.now();
		if (!clientId) return;
		if (route === '/client/release') {
			liveness.release(clientId);
			bindings.release(clientId);
		} else {
			liveness.seen(clientId, clientPid, Date.now());
		}
	});

	// Before routing: bind the session to its profile, connect to Chrome, and after a
	// (re)connection take back the remembered tabs. Its errors say what to do next.
	server.setClientGate(async ({ clientId, profile }) => {
		const bound = bindings.bind(clientId, profile);
		if (!bound.ok) return bound.error;
		if (stopping) return SHUTTING_DOWN;
		await host.ensureConnected();
		await afterConnect();
		// The binding above accepted it, so the client id is set.
		if (config.allowAllExistingTabs()) {
			// An unknown or closed profile, or a refused placement: the call itself goes on and says so.
			await host.prepareClient(clientId as string).catch(err => say(`[profiles] prepareClient: ${err instanceof Error ? err.message : err}`));
		}
		return undefined;
	});

	// A client's first call that needs a tab opens one in its profile's window. One at a time per client.
	const opening = new Map<string | undefined, Promise<void>>();
	server.setEnsureBrowser((_url, clientId) => {
		const pending = opening.get(clientId);
		if (pending) return pending;
		const open = cdp.openTab('about:blank', true, false, clientId)
			.then(() => undefined)
			.finally(() => opening.delete(clientId));
		opening.set(clientId, open);
		return open;
	});

	server.setStatusExtra(id => ({ connection: host.connection, profile: (id && bindings.profileOf(id)) ?? null }));

	let quietSince: number | null = null;
	const timer = setInterval(() => {
		const now = Date.now();
		liveness.sweep(now);
		// A call still running is activity: the connection never closes under it.
		if (server.pendingRequests > 0) lastRequest = now;
		else if (!stopping && host.connection === 'connected' && now - lastRequest >= IDLE_MS) idleDisconnect();
		// No browser of its own to wait for: it exits once every session has been gone for the grace.
		quietSince = liveness.count === 0 ? (quietSince ?? now) : null;
		if (shouldExit({ browserRunning: false, liveClients: liveness.count, quietSinceMs: quietSince, now, graceMs: EXIT_GRACE_MS })) {
			stop(`no live client for ${EXIT_GRACE_MS / 1000}s`);
		}
	}, EXIT_CHECK_MS);

	const shutdown = (reason: string): Promise<void> => {
		if (stopping) return stopping;
		stopping = (async () => {
			say(`[profiles] shutting down (${reason})`);
			clearInterval(timer);
			await server.stop().catch(err => say(`[profiles] server stop failed: ${err}`));
			writeNumbers();
			// Never a tab: only this helper's own sessions and its connection close.
			await cdp.dispose().catch(err => say(`[profiles] cdp dispose failed: ${err}`));
			await host.disconnect().catch(err => say(`[profiles] disconnect failed: ${err}`));
			removeIfOurs(p.profilesHelperJson);
			removeIfOurs(p.profilesHelperLock);
			say('[profiles] stopped');
		})();
		return stopping;
	};
	const stop = (reason: string, code = 0): void => {
		shutdown(reason).finally(() => process.exit(code));
	};

	// `--chrome-profiles --stop` arrives here: on Windows a signal ends the process without running a handler.
	server.setShutdownHandler(() => stop('stop request'));
	const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
	if (process.platform === 'win32') signals.push('SIGBREAK');
	for (const signal of signals) process.on(signal, () => stop(signal));
	// The core was written for the extension host, where a stray rejection is logged, not fatal.
	process.on('unhandledRejection', err => say(`[profiles] unhandled rejection: ${err instanceof Error ? err.stack : err}`));
	process.on('uncaughtException', err => {
		say(`[profiles] uncaught exception: ${err.stack ?? err}`);
		stop('uncaught exception', 1);
	});

	let socketPath: string;
	try {
		await ensureSocketsDir(home);
		socketPath = await server.startOnSocket(endpoint);
	} catch (err) {
		say(`[profiles] could not listen: ${err}`);
		stop('could not listen', 1);
		return;
	}
	try {
		writeAtomic(p.profilesHelperJson, JSON.stringify({ socketPath, pid: process.pid, startedAt, version: __PKG_VERSION__, kind: 'chrome-profiles' }, null, 2));
	} catch (err) {
		say(`[profiles] could not write the registration: ${err}`);
	}
	say(`[profiles] ready on ${socketPath}`);
}
