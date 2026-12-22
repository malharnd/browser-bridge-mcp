/**
 * The standalone browser helper (`dist/helper.mjs`): takes VS Code's place
 * behind the HTTP bridge, so any MCP app can drive a Chrome or Edge window
 * without VS Code.
 *
 *   node dist/helper.mjs               run in the background (the MCP server starts it)
 *   node dist/helper.mjs --foreground  also log to stdout
 *   node dist/helper.mjs --stop        stop the running helper and its browser
 *   node dist/helper.mjs --chrome-profiles [--foreground | --stop]
 *                                      the same for the Chrome profiles helper, which
 *                                      works in the user's own running Chrome and
 *                                      never closes it (see chrome-profiles/profiles-helper.ts)
 *
 * State lives under `homeDir()`: `standalone/helper.lock` (who runs, and its
 * browser), `standalone/helper.json` (how to reach it), `logs/helper.log`, and
 * the browser profile. It never writes into `instances/`, so an MCP server that
 * predates the helper can never mistake it for a VS Code window.
 *
 * Nothing reachable from here may import `vscode`: the bundle has no externals.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CDPManager } from '../cdp';
import { profilesLockTarget, runProfilesHelper } from '../chrome-profiles/profiles-helper';
import { BridgeServer } from '../http-server';
import { setSettings, setTabHost } from '../platform';
import { ensureSocketsDir, socketPathFor, standaloneSocketPath } from '../socket-path';
import { findBrowser, missingBrowserMessage } from './browser-path';
import { ChromeHost } from './chrome-host';
import { fileSettings } from './file-settings';
import { createLog, ensurePrivateDir, msFromEnv } from './helper-common';
import { ClientLiveness, shouldExit } from './lifecycle';
import { acquireLock, LockTarget, realSystem, removeIfOurs, stopHelper, writeAtomic } from './lock';
import { homeDir, paths } from './paths';

declare const __PKG_VERSION__: string;

/** How often client pids are checked and the exit rule applied. `BROWSER_MCP_EXIT_CHECK_MS` is a test-only override. */
const EXIT_CHECK_MS = msFromEnv('BROWSER_MCP_EXIT_CHECK_MS', 30_000);
/** How long the helper waits, with no browser and no live client, before it exits. `BROWSER_MCP_EXIT_GRACE_MS` is a test-only override. */
const EXIT_GRACE_MS = msFromEnv('BROWSER_MCP_EXIT_GRACE_MS', 60_000);

type Paths = ReturnType<typeof paths>;

/** The lock files of `home`, and what identifies the browser on its profile. */
function lockTarget(home: string, p: Paths): LockTarget {
	const browser = findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
	return {
		lockFile: p.helperLock,
		helperJson: p.helperJson,
		// A Windows helper's pipe name is random, so only what it recorded can be asked.
		defaultSocket: process.platform === 'win32' ? undefined : socketPathFor('standalone', home),
		profileDir: p.profile,
		executable: browser?.path,
	};
}

async function run(home: string, p: Paths, foreground: boolean): Promise<void> {
	ensurePrivateDir(home);
	ensurePrivateDir(p.logs);
	const log = createLog(path.join(p.logs, 'helper.log'), foreground);
	log.appendLine(`[helper] starting: pid ${process.pid}, version ${__PKG_VERSION__}, home ${home}`);
	try {
		ensurePrivateDir(p.standaloneDir);
	} catch (err) {
		log.appendLine(`[helper] could not create ${p.standaloneDir}: ${err}`);
		process.exitCode = 1;
		return;
	}

	const target = lockTarget(home, p);
	const executable = target.executable;
	if (!executable) {
		log.appendLine(`[helper] ${missingBrowserMessage(process.env)}`);
		process.exitCode = 1;
		return;
	}
	// Chosen before the lock is taken, so the lock can say where to ask.
	const endpoint = standaloneSocketPath(home);
	const lock = await acquireLock(target, realSystem, line => log.appendLine(line), endpoint);
	if (!lock.acquired) {
		log.appendLine(`[helper] another helper holds the lock (${lock.state}); exiting`);
		return;
	}

	// Before any core code runs: cdp.ts and http-server.ts read both through platform.ts.
	const config = fileSettings(home, process.env);
	setSettings(config);
	log.appendLine(`[helper] settings: tabIndicator=${config.tabIndicator()}, allowAllExistingTabs=${config.allowAllExistingTabs()}`);
	const host = new ChromeHost({
		profileDir: p.profile,
		executable,
		log,
		headless: process.env.BROWSER_MCP_HEADLESS === '1',
		stopCommand: `node "${path.resolve(process.argv[1])}" --stop`,
	});
	setTabHost(host);

	const cdp = new CDPManager(log);
	const server = new BridgeServer(cdp, log, '');
	const liveness = new ClientLiveness(realSystem.alive);
	const startedAt = new Date().toISOString();
	let socketPath = '';
	let stopping: Promise<void> | null = null;

	/** Rewrite the lock and `helper.json`, naming the browser only while it runs. */
	const register = (): void => {
		const browserPid = host.browserPid;
		const withBrowser = host.running && browserPid !== null && browserPid > 0 ? { browserPid } : {};
		try {
			writeAtomic(p.helperLock, JSON.stringify({ pid: process.pid, socketPath: endpoint, ...withBrowser }));
			writeAtomic(p.helperJson, JSON.stringify({ socketPath, pid: process.pid, ...withBrowser, startedAt, version: __PKG_VERSION__ }, null, 2));
		} catch (err) {
			log.appendLine(`[helper] could not write the registration: ${err}`);
		}
	};

	server.setRequestObserver(({ clientId, clientPid, path: route }) => {
		if (!clientId) return;
		if (route === '/client/release') liveness.release(clientId);
		else liveness.seen(clientId, clientPid, Date.now());
	});

	// The browser starts on the first call that needs a tab, and again after the user quits it.
	// One launch per client at a time, so its concurrent first calls share one tab.
	const launching = new Map<string | undefined, Promise<void>>();
	server.setEnsureBrowser((_url, clientId) => {
		const pending = launching.get(clientId);
		if (pending) return pending;
		const launch = (async () => {
			if (stopping) throw new Error('The helper is shutting down');
			await host.ensureRunning();
			// A launch that finishes during shutdown must not open a tab in the browser shutdown is closing.
			if (stopping) throw new Error('The helper is shutting down');
			await cdp.openTab('about:blank', true, false, clientId);
		})().finally(() => launching.delete(clientId));
		launching.set(clientId, launch);
		return launch;
	});

	host.onTabCreated(tab => {
		cdp.adoptBrowserTab(tab).catch(err => log.appendLine(`[helper] adoptBrowserTab failed: ${err}`));
	});
	host.onTabClosed(tab => cdp.untrackBrowserTab(tab));
	host.onTabChanged(tab => cdp.notifyBrowserTabState(tab));
	// Every launch is recorded, whichever call started it (a first `/tab/open` starts the browser itself).
	// One that finishes during shutdown is not: shutdown is closing it.
	host.onBrowserStarted(() => { if (!stopping) register(); });
	// Its pid may soon be someone else's: a lock still naming it would have the next helper kill that process.
	host.onBrowserExited(() => { if (!stopping) register(); });

	let quietSince: number | null = null;
	const exitTimer = setInterval(() => {
		liveness.sweep();
		const now = Date.now();
		const quiet = !host.running && liveness.count === 0;
		quietSince = quiet ? (quietSince ?? now) : null;
		if (shouldExit({ browserRunning: host.running, liveClients: liveness.count, quietSinceMs: quietSince, now, graceMs: EXIT_GRACE_MS })) {
			stop(`no browser and no live client for ${EXIT_GRACE_MS / 1000}s`);
		}
	}, EXIT_CHECK_MS);

	const shutdown = (reason: string): Promise<void> => {
		if (stopping) return stopping;
		stopping = (async () => {
			log.appendLine(`[helper] shutting down (${reason})`);
			clearInterval(exitTimer);
			// First, so no request can relaunch the browser while it closes.
			await server.stop().catch(err => log.appendLine(`[helper] server stop failed: ${err}`));
			await host.shutdown().catch(err => log.appendLine(`[helper] browser shutdown failed: ${err}`));
			await cdp.dispose().catch(err => log.appendLine(`[helper] cdp dispose failed: ${err}`));
			// The unix socket is gone already: closing the server unlinks it. It is not
			// removed by path here, which could delete a newer helper's socket.
			removeIfOurs(p.helperJson);
			removeIfOurs(p.helperLock);
			log.appendLine('[helper] stopped');
		})();
		return stopping;
	};
	const stop = (reason: string, code = 0): void => {
		shutdown(reason).finally(() => process.exit(code));
	};

	// `--stop` arrives here: on Windows a signal ends the process without running a handler.
	server.setShutdownHandler(() => stop('stop request'));
	const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
	if (process.platform === 'win32') signals.push('SIGBREAK');
	for (const signal of signals) process.on(signal, () => stop(signal));
	// The core was written for the extension host, where a stray rejection is logged, not fatal.
	process.on('unhandledRejection', err => log.appendLine(`[helper] unhandled rejection: ${err instanceof Error ? err.stack : err}`));
	process.on('uncaughtException', err => {
		log.appendLine(`[helper] uncaught exception: ${err.stack ?? err}`);
		stop('uncaught exception', 1);
	});

	try {
		await ensureSocketsDir(home);
		socketPath = await server.startOnSocket(endpoint);
	} catch (err) {
		log.appendLine(`[helper] could not listen: ${err}`);
		stop('could not listen', 1);
		return;
	}
	register();
	log.appendLine(`[helper] ready on ${socketPath}`);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const home = homeDir();
	const p = paths(home);
	if (args.includes('--chrome-profiles')) {
		if (args.includes('--stop')) {
			process.exitCode = await stopHelper(profilesLockTarget(home), realSystem, line => console.log(line), 'Chrome profiles helper');
			return;
		}
		await runProfilesHelper(home, args.includes('--foreground'));
		return;
	}
	if (args.includes('--stop')) {
		process.exitCode = await stopHelper(lockTarget(home, p), realSystem, line => console.log(line));
		return;
	}
	await run(home, p, args.includes('--foreground'));
}

main().catch(err => {
	console.error(err);
	process.exit(1);
});
