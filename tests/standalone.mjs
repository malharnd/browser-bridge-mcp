/**
 * Tests for the standalone helper's pieces that need no VS Code.
 *
 * Same style as `tests/unit.mjs`: plain script, each module bundled with esbuild.
 * Checks that need a real browser print SKIP when no Chrome/Edge is installed.
 *
 * Run with `npm run test:unit`.
 */
import * as esbuild from 'esbuild';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

async function load(entry) {
	const result = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		write: false,
		format: 'cjs',
		platform: 'node',
		logLevel: 'silent',
	});
	const module = { exports: {} };
	new Function('module', 'exports', 'require', result.outputFiles[0].text)(
		module, module.exports, createRequire(import.meta.url),
	);
	return module.exports;
}

/** Bundle several modules as one, so they share module state (the tab host and settings in `platform.ts`). */
async function loadTogether(source) {
	const result = await esbuild.build({
		stdin: { contents: source, resolveDir: process.cwd(), loader: 'ts' },
		bundle: true,
		write: false,
		format: 'cjs',
		platform: 'node',
		logLevel: 'silent',
		external: ['ws'],
	});
	const module = { exports: {} };
	new Function('module', 'exports', 'require', result.outputFiles[0].text)(
		module, module.exports, createRequire(import.meta.url),
	);
	return module.exports;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(predicate, ms) {
	const deadline = Date.now() + ms;
	while (!predicate() && Date.now() < deadline) await sleep(50);
	return predicate();
}

let failures = 0;
let checks = 0;
const eq = (name, actual, expected) => {
	checks++;
	const a = JSON.stringify(actual);
	const e = JSON.stringify(expected);
	if (a === e) return;
	failures++;
	console.log(`  FAIL ${name}\n    expected ${e}\n    actual   ${a}`);
};
const section = name => console.log(`\n${name}`);

// ---------------------------------------------------------------- paths
{
	section('homeDir / paths');
	const { homeDir, paths } = await load('src/standalone/paths.ts');
	eq('BROWSER_MCP_HOME overrides the home', homeDir({ BROWSER_MCP_HOME: '/x' }), '/x');
	eq('default home ends in .browser-bridge-mcp', path.basename(homeDir({})), '.browser-bridge-mcp');
	const p = paths('/h');
	eq('profile', p.profile, path.join('/h', 'profile'));
	eq('helper.json', p.helperJson, path.join('/h', 'standalone', 'helper.json'));
	eq('helper.lock', p.helperLock, path.join('/h', 'standalone', 'helper.lock'));
	eq('logs', p.logs, path.join('/h', 'logs'));
	eq('downloads', p.downloads, path.join('/h', 'downloads'));
}

// ---------------------------------------------------------------- lifecycle
{
	section('decideStartup — what a starting helper does about the lock it finds');
	const { decideStartup } = await load('src/standalone/lifecycle.ts');
	const aliveSet = (...pids) => pid => pids.includes(pid);
	eq('no lock -> proceed', decideStartup(null, aliveSet()), { action: 'proceed' });
	eq('live helper pid -> already-running', decideStartup({ pid: 10, browserPid: 20 }, aliveSet(10, 20)), { action: 'already-running' });
	eq('dead helper, live browser -> kill-orphan-browser',
		decideStartup({ pid: 10, browserPid: 20 }, aliveSet(20)), { action: 'kill-orphan-browser', browserPid: 20 });
	eq('dead helper, dead browser -> proceed', decideStartup({ pid: 10, browserPid: 20 }, aliveSet()), { action: 'proceed' });
	eq('dead helper, no browser recorded -> proceed', decideStartup({ pid: 10 }, aliveSet()), { action: 'proceed' });
	// process.kill(-1) signals every process the user owns on POSIX, and pid 0 reads as alive on Windows.
	eq('a browser pid <= 0 is never killed', decideStartup({ pid: 10, browserPid: -1 }, pid => pid !== 10), { action: 'proceed' });
	eq('a helper pid <= 0 never reads as running', decideStartup({ pid: 0 }, () => true), { action: 'proceed' });

	section('ClientLiveness — which MCP servers still count as using the helper');
	const { ClientLiveness } = await load('src/standalone/lifecycle.ts');
	const dead = new Set();
	const liveness = new ClientLiveness(pid => !dead.has(pid));
	liveness.seen('a', 100, 0);
	liveness.seen('b', 200, 0);
	liveness.seen('a', 100, 5);
	eq('one entry per client id', liveness.count, 2);
	dead.add(100);
	eq('a dead pid still counts until the sweep', liveness.count, 2);
	liveness.sweep(10);
	eq('sweep drops the client whose pid is dead', liveness.count, 1);
	liveness.release('b');
	eq('release removes immediately', liveness.count, 0);
	liveness.release('never-seen');
	eq('releasing an unknown client is harmless', liveness.count, 0);
	liveness.seen('c', undefined, 1000);
	liveness.sweep(1000 + 29_000);
	eq('a client with no pid counts while it was seen recently', liveness.count, 1);
	liveness.sweep(1000 + 30_000);
	eq('and is dropped once it has been quiet for a check interval', liveness.count, 0);

	section('shouldExit — the idle exit rule');
	const { shouldExit } = await load('src/standalone/lifecycle.ts');
	const base = { browserRunning: false, liveClients: 0, quietSinceMs: 0, now: 60_000, graceMs: 60_000 };
	eq('true once quiet for the grace period', shouldExit(base), true);
	eq('false while the browser runs', shouldExit({ ...base, browserRunning: true }), false);
	eq('false while a client is live', shouldExit({ ...base, liveClients: 1 }), false);
	eq('false before the grace period', shouldExit({ ...base, now: 59_999 }), false);
	eq('false when quiet has not started', shouldExit({ ...base, quietSinceMs: null }), false);

	// Headless Chrome on macOS opens chrome://help on its own (its updater), and the
	// bridge never drives it: it must not keep the browser, and so the helper, alive.
	const { keepsBrowserOpen } = await load('src/standalone/chrome-host.ts');
	eq('a web page keeps the browser open', keepsBrowserOpen('https://example.com/', true), true);
	eq('a blank page keeps it open', keepsBrowserOpen('about:blank', true), true);
	eq('headless: a Chrome page nobody can see does not', [keepsBrowserOpen('chrome://help/', true), keepsBrowserOpen('chrome-untrusted://x/', true), keepsBrowserOpen('devtools://devtools/x', true)], [false, false, false]);
	eq('in a window you see, a Chrome page still does', keepsBrowserOpen('chrome://help/', false), true);
}

// ---------------------------------------------------------------- file-settings
{
	section('fileSettings — <home>/config.json and the env override');
	const { fileSettings } = await load('src/standalone/file-settings.ts');
	const read = s => [s.tabIndicator(), s.tabIndicatorMarker(), s.allowAllExistingTabs()];
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-settings-'));
	try {
		eq('missing file -> defaults', read(fileSettings(home, {})), ['number', '●', false]);
		fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ tabIndicator: 'marker', tabIndicatorMarker: '[AI]', allowAllExistingTabs: true }));
		eq('values from the file', read(fileSettings(home, {})), ['marker', '[AI]', true]);
		fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ allowAllExistingTabs: false }));
		eq('env BROWSER_MCP_ALLOW_ALL_EXISTING_TABS=1 wins over the file',
			fileSettings(home, { BROWSER_MCP_ALLOW_ALL_EXISTING_TABS: '1' }).allowAllExistingTabs(), true);
		fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ allowAllExistingTabs: true }));
		eq('env BROWSER_MCP_ALLOW_ALL_EXISTING_TABS=0 wins over the file',
			fileSettings(home, { BROWSER_MCP_ALLOW_ALL_EXISTING_TABS: '0' }).allowAllExistingTabs(), false);
		fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ tabIndicator: 'loud', tabIndicatorMarker: 7, allowAllExistingTabs: 'yes' }));
		eq('values of the wrong type -> defaults', read(fileSettings(home, {})), ['number', '●', false]);
		fs.writeFileSync(path.join(home, 'config.json'), '{ not json');
		eq('malformed file -> defaults', read(fileSettings(home, {})), ['number', '●', false]);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- lock
{
	section('helper.lock — a helper is its pid AND its answering socket; a browser is killed only once identified');
	const { acquireLock, stopHelper, helperState, isProfileBrowser, readLock, LOCK_GRACE_MS, UV_FS_O_EXLOCK } = await load('src/standalone/lock.ts');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-lock-'));
	const profileDir = path.join(dir, 'profile');
	fs.mkdirSync(profileDir);
	const target = { lockFile: path.join(dir, 'helper.lock'), helperJson: path.join(dir, 'helper.json'), defaultSocket: 'default-socket', profileDir };
	/** A stand-in machine: which pids run, what each socket answers, each pid's image name. Records kills. */
	const fakeSystem = (o = {}) => {
		const live = new Set(o.live ?? []);
		const killed = [];
		return {
			pid: o.pid ?? 5000,
			platform: o.platform ?? process.platform,
			killed,
			alive: pid => live.has(pid),
			kill: pid => { killed.push(pid); live.delete(pid); },
			probe: async socketPath => (o.probe ?? (() => 'absent'))(socketPath),
			requestShutdown: async socketPath => { o.onShutdown?.(live, socketPath); return o.acceptsShutdown ?? false; },
			imageOf: pid => o.images?.[pid] ?? null,
			// The real filesystem unless a test stands in for it (symlinks need privileges on Windows).
			readlink: file => o.links ? (o.links[path.posix.basename(file)] ?? null) : (() => { try { return fs.readlinkSync(file); } catch { return null; } })(),
			argsOf: pid => o.args?.[pid] ?? null,
		};
	};
	const writeLock = (data, ageMs) => {
		fs.writeFileSync(target.lockFile, JSON.stringify(data));
		const at = (Date.now() - ageMs) / 1000;
		fs.utimesSync(target.lockFile, at, at);
	};
	const lockNow = () => JSON.parse(fs.readFileSync(target.lockFile, 'utf-8'));
	const OLD = LOCK_GRACE_MS + 5000;
	const log = () => {};
	const said = [];
	const say = line => said.push(line);
	try {
		writeLock({ pid: 111 }, OLD);
		let sys = fakeSystem({ live: [111] });
		eq('reused pid, dead socket: stale', await helperState(readLock(target.lockFile), target, sys), 'stale');
		eq('reused pid, dead socket: start proceeds', (await acquireLock(target, sys, log)).acquired, true);
		eq('reused pid, dead socket: the lock is the new helper\'s', lockNow(), { pid: 5000 });
		eq('reused pid, dead socket: that pid is never signalled', sys.killed, []);

		writeLock({ pid: 222 }, OLD);
		fs.writeFileSync(target.helperJson, JSON.stringify({ pid: 222, socketPath: 'helper-socket' }));
		const probed = [];
		sys = fakeSystem({ live: [222], probe: s => { probed.push(s); return s === 'helper-socket' ? 'helper' : 'absent'; } });
		eq('live helper answering /status: already running', await acquireLock(target, sys, log), { acquired: false, state: 'running' });
		eq('live helper: probed on the socket helper.json names', probed, ['helper-socket']);
		eq('live helper: its lock is left alone', lockNow(), { pid: 222 });
		fs.rmSync(target.helperJson);

		writeLock({ pid: 333 }, 0);
		probed.length = 0;
		sys = fakeSystem({ live: [333], probe: s => { probed.push(s); return 'absent'; } });
		eq('lock younger than the grace, no socket yet: already running (starting)', await acquireLock(target, sys, log), { acquired: false, state: 'starting' });
		eq('with no helper.json, the default endpoint is probed', probed, ['default-socket']);

		// A Windows helper's pipe name is random per start, so the lock records it.
		writeLock({ pid: 334, socketPath: 'lock-socket' }, 0);
		probed.length = 0;
		sys = fakeSystem({ live: [334], probe: s => { probed.push(s); return 'absent'; } });
		eq('with no helper.json, the endpoint the lock records is probed', [await helperState(readLock(target.lockFile), target, sys), probed], ['starting', ['lock-socket']]);
		sys = fakeSystem({ live: [334], probe: s => s === 'lock-socket' ? 'helper' : 'absent' });
		eq('a helper answering on the endpoint its lock records is running', await helperState(readLock(target.lockFile), target, sys), 'running');
		const noDefault = { ...target, defaultSocket: undefined };
		writeLock({ pid: 336 }, 0);
		probed.length = 0;
		sys = fakeSystem({ live: [336], probe: s => { probed.push(s); return 'helper'; } });
		eq('no endpoint recorded and none by default: a young lock is starting, and nothing is probed',
			[await helperState(readLock(target.lockFile), noDefault, sys), probed], ['starting', []]);
		writeLock({ pid: 336 }, OLD);
		eq('no endpoint recorded and none by default: an old lock is stale', await helperState(readLock(target.lockFile), noDefault, sys), 'stale');
		fs.rmSync(target.lockFile, { force: true });
		eq('acquireLock records the new helper\'s endpoint in the lock',
			[(await acquireLock(target, fakeSystem({ pid: 5001 }), log, 'my-pipe')).acquired, lockNow()], [true, { pid: 5001, socketPath: 'my-pipe' }]);
		writeLock({ pid: 447, socketPath: 'lock-socket' }, OLD);
		let askedOn;
		sys = fakeSystem({ live: [447], probe: s => s === 'lock-socket' ? 'helper' : 'absent', acceptsShutdown: true, onShutdown: (live, s) => { askedOn = s; live.delete(447); } });
		eq('--stop asks on the endpoint the lock records', [await stopHelper(target, sys, say), askedOn], [0, 'lock-socket']);

		writeLock({ pid: 444 }, OLD);
		sys = fakeSystem({ live: [444], probe: () => 'hung' });
		eq('hung socket: already running at start', await acquireLock(target, sys, log), { acquired: false, state: 'hung' });
		eq('hung socket: --stop may signal the lock\'s pid', [await stopHelper(target, sys, say), sys.killed], [0, [444]]);

		writeLock({ pid: 445 }, OLD);
		sys = fakeSystem({ live: [445] });
		eq('--stop never signals a live pid whose socket is dead', [await stopHelper(target, sys, say), sys.killed], [0, []]);
		eq('--stop then says no helper is running', said.at(-1), 'No standalone browser helper is running.');

		writeLock({ pid: 446 }, OLD);
		sys = fakeSystem({ live: [446], probe: () => 'helper', acceptsShutdown: true, onShutdown: live => live.delete(446) });
		eq('--stop asks an answering helper to shut down, without a signal', [await stopHelper(target, sys, say), sys.killed], [0, []]);

		writeLock({ pid: 555, browserPid: 777 }, OLD);
		sys = fakeSystem({ live: [777], images: { 777: 'notepad.exe' } });
		eq('a browser pid that fails the identity check is not killed at start', [(await acquireLock(target, sys, log)).acquired, sys.killed], [true, []]);
		writeLock({ pid: 555, browserPid: 777 }, OLD);
		sys = fakeSystem({ live: [777], images: { 777: 'chrome.exe' } });
		eq('a browser pid that fails the identity check is not killed by --stop', [await stopHelper(target, sys, say), sys.killed], [0, []]);

		// POSIX rules, run on any OS: the profile lock must name the pid AND the pid's command line this profile.
		const PROFILE = '/home/u/.browser-bridge-mcp/profile';
		const chromeArgs = `/opt/google/chrome/chrome --remote-debugging-pipe --user-data-dir=${PROFILE} --no-first-run about:blank`;
		const posix = o => fakeSystem({ platform: 'linux', live: [777], links: { SingletonLock: 'somehost-777' }, ...o });
		eq('identity (POSIX rules): the profile lock names the pid and its command line names this profile',
			isProfileBrowser(777, PROFILE, undefined, posix({ args: { 777: chromeArgs } })), true);
		eq('identity (POSIX rules): a stale profile lock and a reused pid running another program is not the browser',
			isProfileBrowser(777, PROFILE, undefined, posix({ args: { 777: '/usr/bin/vim notes.txt' } })), false);
		eq('identity (POSIX rules): a browser on another profile whose path starts the same is not',
			isProfileBrowser(777, PROFILE, undefined, posix({ args: { 777: chromeArgs.replace(PROFILE, `${PROFILE}-old`) } })), false);
		eq('identity (POSIX rules): a command line that cannot be read (ps failed) is not the browser',
			isProfileBrowser(777, PROFILE, undefined, posix({ args: {} })), false);
		eq('identity (POSIX rules): a profile lock naming another pid is not',
			isProfileBrowser(777, PROFILE, undefined, posix({ links: { SingletonLock: 'somehost-778' }, args: { 777: chromeArgs } })), false);
		const posixTarget = { ...target, profileDir: PROFILE };
		writeLock({ pid: 555, browserPid: 777 }, OLD);
		sys = posix({ args: { 777: '/usr/bin/vim notes.txt' } });
		eq('POSIX rules: a reused browser pid with a stale profile lock is never killed at start',
			[(await acquireLock(posixTarget, sys, log)).acquired, sys.killed], [true, []]);
		writeLock({ pid: 555, browserPid: 777 }, OLD);
		sys = posix({ args: { 777: '/usr/bin/vim notes.txt' } });
		eq('POSIX rules: nor by --stop', [await stopHelper(posixTarget, sys, say), sys.killed], [0, []]);
		writeLock({ pid: 555, browserPid: 777 }, OLD);
		sys = posix({ args: { 777: chromeArgs } });
		eq('POSIX rules: an identified orphan browser is closed at start', [(await acquireLock(posixTarget, sys, log)).acquired, sys.killed], [true, [777]]);

		// What makes the check pass: Chrome holding this profile.
		const images = { 777: 'chrome.exe', 778: 'msedge.exe', 779: 'brave.exe', 780: 'notepad.exe' };
		// On POSIX the command line must name the profile too.
		const args = { 777: `chrome --user-data-dir=${profileDir}`, 778: `chrome --user-data-dir=${profileDir}` };
		const idSys = fakeSystem({ live: [777, 778, 779, 780], images, args });
		eq('identity: nothing holds the profile -> not the browser', isProfileBrowser(777, profileDir, undefined, idSys), false);
		let release;
		if (process.platform === 'win32') {
			// Chrome keeps `lockfile` open with no sharing; libuv's exclusive-open flag does the same.
			const fd = fs.openSync(path.join(profileDir, 'lockfile'), fs.constants.O_RDWR | fs.constants.O_CREAT | UV_FS_O_EXLOCK);
			release = () => fs.closeSync(fd);
			eq('identity (win32): Chrome while the profile is held', isProfileBrowser(777, profileDir, undefined, idSys), true);
			eq('identity (win32): Edge while the profile is held', isProfileBrowser(778, profileDir, undefined, idSys), true);
			eq('identity (win32): the configured executable\'s name', isProfileBrowser(779, profileDir, 'C:\\b\\brave.exe', idSys), true);
			eq('identity (win32): any other process is not', isProfileBrowser(780, profileDir, undefined, idSys), false);
		} else {
			fs.symlinkSync('somehost-777', path.join(profileDir, 'SingletonLock'));
			release = () => fs.rmSync(path.join(profileDir, 'SingletonLock'));
			eq('identity (POSIX): the pid the profile lock names', isProfileBrowser(777, profileDir, undefined, idSys), true);
			eq('identity (POSIX): any other pid is not', isProfileBrowser(778, profileDir, undefined, idSys), false);
		}
		eq('identity: a dead pid never is', isProfileBrowser(781, profileDir, undefined, idSys), false);
		writeLock({ pid: 555, browserPid: 777 }, OLD);
		sys = fakeSystem({ live: [777], images, args });
		eq('an identified orphan browser is closed before the lock is taken', [(await acquireLock(target, sys, log)).acquired, sys.killed], [true, [777]]);
		release();
		eq('identity: once the profile is released, not the browser', isProfileBrowser(777, profileDir, undefined, idSys), false);

		writeLock({ pid: 999 }, OLD);
		const both = [1001, 1002];
		const results = await Promise.all([
			acquireLock(target, fakeSystem({ pid: 1001, live: both }), log),
			acquireLock(target, fakeSystem({ pid: 1002, live: both }), log),
		]);
		const winners = results.filter(r => r.acquired);
		eq('concurrent acquire of a stale lock: exactly one winner', winners.length, 1);
		eq('concurrent acquire: the lock names the winner', lockNow().pid, results[0].acquired ? 1001 : 1002);
		eq('concurrent acquire: the loser sees it starting', results.find(r => !r.acquired)?.state, 'starting');
		eq('concurrent acquire: no claimed or temporary files are left', fs.readdirSync(dir).filter(n => n.startsWith('helper.lock.')), []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

{
	section('probe — what answers on a real socket');
	const { realSystem } = await load('src/standalone/lock.ts');
	const http = await import('http');
	const net = await import('net');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-probe-'));
	let n = 0;
	const endpoint = () => process.platform === 'win32'
		? `\\\\.\\pipe\\bbm-probe-test-${process.pid}-${n++}`
		: path.join(dir, `p${n++}.sock`);
	const listen = (server, at) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(at, resolve); });
	const answering = backend => http.createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, data: { backend } })); });
	const servers = [];
	try {
		eq('nothing listening -> absent', await realSystem.probe(endpoint()), 'absent');
		const helper = endpoint();
		servers.push(answering('standalone'));
		await listen(servers.at(-1), helper);
		eq('answers /status as the standalone backend -> helper', await realSystem.probe(helper), 'helper');
		const other = endpoint();
		servers.push(answering('vscode'));
		await listen(servers.at(-1), other);
		eq('answers as something else -> absent', await realSystem.probe(other), 'absent');
		const silent = endpoint();
		const sockets = [];
		servers.push(net.createServer(socket => sockets.push(socket)));
		await listen(servers.at(-1), silent);
		eq('accepts but never answers -> hung', await realSystem.probe(silent), 'hung');
		for (const s of sockets) s.destroy();
	} finally {
		for (const server of servers) { server.closeAllConnections?.(); await new Promise(r => server.close(r)); }
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- socket path
{
	section('socketPathFor / standaloneSocketPath — the helper\'s endpoint follows its home');
	const { socketPathFor, standaloneSocketPath } = await load('src/socket-path.ts');
	const home = path.join(os.tmpdir(), 'some-test-home');
	eq('a non-default home gets its own endpoint', socketPathFor('standalone', home) !== socketPathFor('standalone'), true);
	eq('the same home always gets the same endpoint', socketPathFor('standalone', home), socketPathFor('standalone', home));
	if (process.platform === 'win32') {
		eq('a VS Code window keeps its plain pipe name', socketPathFor('abc'), '\\\\.\\pipe\\browser-bridge-mcp-abc');
		// Pipe names are machine-wide and any user may create one that is free: the helper's must not be guessable.
		const [a, b] = [standaloneSocketPath(), standaloneSocketPath()];
		eq('win32: each helper start gets its own pipe name', a !== b, true);
		eq('win32: the standalone prefix and 16 random hex digits', /^\\\\\.\\pipe\\browser-bridge-mcp-standalone-[0-9a-f]{16}$/.test(a), true);
		eq('win32: a non-default home keeps its own prefix', standaloneSocketPath(home).startsWith(`${socketPathFor('standalone', home)}-`), true);
	} else {
		eq('a POSIX socket lives under <home>/sockets', socketPathFor('standalone', home), path.join(home, 'sockets', 'standalone.sock'));
		eq('POSIX: the helper keeps its socket in the owner-only <home>/sockets', standaloneSocketPath(home), path.join(home, 'sockets', 'standalone.sock'));
	}
}

// ---------------------------------------------------------------- findBrowser
const { findBrowser, missingBrowserMessage } = await load('src/standalone/browser-path.ts');
{
	section('findBrowser');
	const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
	const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
	const LOCAL = 'C:\\Users\\u\\AppData\\Local';
	const has = (...list) => p => list.includes(p);

	eq('win32: only Edge -> edge', findBrowser({}, 'win32', has(EDGE), LOCAL), { path: EDGE, kind: 'edge' });
	eq('win32: Chrome and Edge -> chrome', findBrowser({}, 'win32', has(EDGE, CHROME), LOCAL), { path: CHROME, kind: 'chrome' });
	const perUser = LOCAL + '\\Google\\Chrome\\Application\\chrome.exe';
	eq('win32: per-user Chrome', findBrowser({}, 'win32', has(perUser), LOCAL), { path: perUser, kind: 'chrome' });

	const MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
	eq('darwin: Chrome app', findBrowser({}, 'darwin', has(MAC)), { path: MAC, kind: 'chrome' });
	// Installed for this user only, without admin rights.
	const USER_MAC = '/Users/u/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
	eq('darwin: Chrome in ~/Applications', findBrowser({ HOME: '/Users/u' }, 'darwin', has(USER_MAC)), { path: USER_MAC, kind: 'chrome' });
	eq('darwin: the system Chrome beats the user one', findBrowser({ HOME: '/Users/u' }, 'darwin', has(MAC, USER_MAC)), { path: MAC, kind: 'chrome' });
	const USER_EDGE = '/Users/u/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
	eq('darwin: Edge in ~/Applications', findBrowser({ HOME: '/Users/u' }, 'darwin', has(USER_EDGE)), { path: USER_EDGE, kind: 'edge' });
	eq('darwin: Chrome in ~/Applications beats Edge', findBrowser({ HOME: '/Users/u' }, 'darwin', has(USER_MAC, '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')),
		{ path: USER_MAC, kind: 'chrome' });
	const USER_CHROMIUM = '/Users/u/Applications/Chromium.app/Contents/MacOS/Chromium';
	eq('darwin: Chromium in ~/Applications', findBrowser({ HOME: '/Users/u' }, 'darwin', has(USER_CHROMIUM)), { path: USER_CHROMIUM, kind: 'chromium' });

	eq('linux: google-chrome beats chromium', findBrowser({}, 'linux', has('/usr/bin/chromium', '/usr/bin/google-chrome')),
		{ path: '/usr/bin/google-chrome', kind: 'chrome' });
	eq('linux: chromium alone', findBrowser({}, 'linux', has('/usr/bin/chromium')), { path: '/usr/bin/chromium', kind: 'chromium' });

	eq('override: existing path -> custom',
		findBrowser({ BROWSER_MCP_EXECUTABLE: '/opt/b' }, 'linux', has('/opt/b', '/usr/bin/google-chrome')),
		{ path: '/opt/b', kind: 'custom' });
	eq('override: missing path -> null',
		findBrowser({ BROWSER_MCP_EXECUTABLE: '/opt/b' }, 'linux', has('/usr/bin/google-chrome')), null);
	eq('nothing found -> null', findBrowser({}, 'linux', () => false), null);
	eq('nothing found on win32 -> null', findBrowser({}, 'win32', () => false, LOCAL), null);

	// The MCP server checks before it starts a helper, so the agent gets the cause rather than a timeout.
	const none = missingBrowserMessage({});
	eq('no browser: the message names BROWSER_MCP_EXECUTABLE', none.includes('BROWSER_MCP_EXECUTABLE'), true);
	eq('no browser: and what was looked for', /Chrome.*Edge.*Chromium/.test(none), true);
	const bad = missingBrowserMessage({ BROWSER_MCP_EXECUTABLE: '/opt/nope/chrome' });
	eq('a BROWSER_MCP_EXECUTABLE that does not exist: the message names the variable and the path',
		[bad.includes('BROWSER_MCP_EXECUTABLE'), bad.includes('/opt/nope/chrome')], [true, true]);
}

// ---------------------------------------------------------------- chrome-process
const chrome = await load('src/standalone/chrome-process.ts');
{
	section('splitFrames');
	eq('splits on NUL and keeps the partial tail', chrome.splitFrames('a\0b\0c'), { frames: ['a', 'b'], rest: 'c' });
	eq('no NUL -> all rest', chrome.splitFrames('abc'), { frames: [], rest: 'abc' });
	eq('trailing NUL -> empty rest', chrome.splitFrames('a\0'), { frames: ['a'], rest: '' });
	{
		const got = [];
		const logged = [];
		const feed = chrome.createFrameReader(m => got.push(m), { appendLine: l => logged.push(l) });
		feed('{"id":1}\0not json\0{"id":2}\0{"id"');
		feed(':3}\0');
		eq('malformed frame is skipped, valid ones delivered across chunks', got, [{ id: 1 }, { id: 2 }, { id: 3 }]);
		eq('only the parse failure is logged as malformed', logged.length, 1);
	}
	eq('flags exclude user-data-dir', chrome.CHROME_FLAGS.some(f => f.startsWith('--user-data-dir')), false);
	eq('flags include the pipe', chrome.CHROME_FLAGS.includes('--remote-debugging-pipe'), true);
	{
		// -1 would be a disaster here: process.kill(-1) signals every process the user owns on POSIX.
		const missing = chrome.launchChrome(path.join(os.tmpdir(), 'no-such-browser', 'chrome.exe'), os.tmpdir(), { appendLine() {} });
		eq('a browser that fails to spawn reports pid null', missing.pid, null);
		eq('and its exit resolves null', await missing.exited, null);
	}
}

// ---------------------------------------------------------------- PipeMux
{
	section('PipeMux — one pipe, many per-tab channels');
	const { PipeMux } = await load('src/standalone/pipe-mux.ts');
	/** A PipeConnection that records writes and lets the test inject incoming frames. */
	const fakePipe = () => {
		const on = { message: [], close: [] };
		const sub = (list, l) => { list.push(l); return { dispose() { list.splice(list.indexOf(l), 1); } }; };
		return {
			written: [],
			send(msg) { this.written.push(msg); },
			onMessage: l => sub(on.message, l),
			onClose: l => sub(on.close, l),
			inject(msg) { for (const l of [...on.message]) l(msg); },
			close() { for (const l of [...on.close]) l(); },
		};
	};
	const collect = ch => { const got = []; ch.onDidReceiveMessage(m => got.push(m)); return got; };

	const pipe = fakePipe();
	const mux = new PipeMux(pipe);
	const a = mux.channel();
	const b = mux.channel();
	const gotA = collect(a);
	const gotB = collect(b);
	const roots = [];
	mux.onRootEvent(e => roots.push(e));

	await a.sendMessage({ id: 1, method: 'Target.attachToBrowserTarget' });
	await b.sendMessage({ id: 1, method: 'Browser.getVersion' });
	const [wireA, wireB] = pipe.written;
	eq('both channels\' id 1 go out under distinct ids', wireA.id !== wireB.id, true);
	eq('a root-level channel command keeps no sessionId', wireA.sessionId, undefined);
	pipe.inject({ id: wireB.id, result: { product: 'X' } });
	pipe.inject({ id: wireA.id, result: { sessionId: 'S-A' } });
	eq('A gets its response back as id 1', gotA, [{ id: 1, result: { sessionId: 'S-A' } }]);
	eq('B gets its response back as id 1', gotB, [{ id: 1, result: { product: 'X' } }]);
	eq('a response carrying sessionId makes that session A\'s', [...a.ownedSessions], ['S-A']);
	eq('B owns nothing', [...b.ownedSessions], []);

	await a.sendMessage({ id: 2, method: 'Runtime.enable', sessionId: 'S-A' });
	eq('a session command keeps its sessionId', pipe.written.at(-1).sessionId, 'S-A');

	pipe.inject({ method: 'Runtime.consoleAPICalled', sessionId: 'S-A', params: { type: 'log' } });
	eq('an event for A\'s session reaches A', gotA.at(-1).method, 'Runtime.consoleAPICalled');
	eq('an event for A\'s session never reaches B', gotB.length, 1);

	pipe.inject({ method: 'Target.attachedToTarget', sessionId: 'S-A', params: { sessionId: 'S-A1', targetInfo: { type: 'iframe' } } });
	eq('attachedToTarget under A makes the child session A\'s', a.ownedSessions.has('S-A1'), true);
	pipe.inject({ method: 'Runtime.consoleAPICalled', sessionId: 'S-A1', params: {} });
	eq('the child\'s events reach A', gotA.filter(m => m.sessionId === 'S-A1').length, 1);
	eq('the child\'s events never reach B', gotB.length, 1);
	pipe.inject({ method: 'Target.detachedFromTarget', sessionId: 'S-A', params: { sessionId: 'S-A1' } });
	eq('detachedFromTarget removes the child from A', a.ownedSessions.has('S-A1'), false);

	pipe.inject({ method: 'Runtime.consoleAPICalled', sessionId: 'S-nobody', params: {} });
	const before = [gotA.length, gotB.length];
	pipe.inject({ method: 'Target.targetCreated', params: { targetInfo: { targetId: 'T1', type: 'page' } } });
	eq('a root event reaches onRootEvent', roots.map(r => r.method), ['Target.targetCreated']);
	eq('a root event carries its params', roots[0].params.targetInfo.targetId, 'T1');
	eq('root and unowned events reach neither channel', [gotA.length, gotB.length], before);

	const reply = mux.send('Target.getTargets');
	const hostWire = pipe.written.at(-1);
	eq('host send goes out at root', [hostWire.method, hostWire.sessionId], ['Target.getTargets', undefined]);
	pipe.inject({ id: hostWire.id, result: { targetInfos: [] } });
	eq('host send resolves with the result', await reply, { targetInfos: [] });
	eq('a host response reaches no channel', [gotA.length, gotB.length], before);
	const failing = mux.send('Page.navigate', { url: 'x' }, 'S-A');
	eq('host send can target a session', pipe.written.at(-1).sessionId, 'S-A');
	pipe.inject({ id: pipe.written.at(-1).id, error: { code: -32000, message: 'nope' } });
	eq('host send rejects with the CDP error', await failing.then(() => 'resolved', e => e.message), 'nope');

	{
		// channel.close() detaches what it owns and says so.
		const p2 = fakePipe();
		const m2 = new PipeMux(p2);
		const c = m2.channel();
		let closed = 0;
		c.onDidClose(() => closed++);
		await c.sendMessage({ id: 7, method: 'Target.attachToTarget', params: { targetId: 'T', flatten: true } });
		p2.inject({ id: p2.written[0].id, result: { sessionId: 'S-C' } });
		await c.close();
		eq('close() detaches each owned session', p2.written.filter(w => w.method === 'Target.detachFromTarget').map(w => w.params.sessionId), ['S-C']);
		eq('close() fires onDidClose once', closed, 1);
		eq('a closed channel refuses to send', await c.sendMessage({ id: 8, method: 'X' }).then(() => 'sent', () => 'refused'), 'refused');
	}

	let closedA = 0;
	let closedB = 0;
	a.onDidClose(() => closedA++);
	b.onDidClose(() => closedB++);
	const pendingAtClose = mux.send('Browser.getVersion');
	pipe.close();
	eq('pipe close fires onDidClose on both channels', [closedA, closedB], [1, 1]);
	eq('pipe close rejects pending host sends', await pendingAtClose.then(() => 'resolved', () => 'rejected'), 'rejected');
}

{
	section('launchChrome over a pipe (live)');
	const found = findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
	if (!found) {
		console.log('  SKIP launchChrome: no Chrome/Edge found');
	} else {
		const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-chrome-'));
		const logs = [];
		let h;
		let exited = false;
		try {
			h = chrome.launchChrome(found.path, profile, { appendLine: l => logs.push(l) }, ['--headless=new']);
			h.exited.then(() => { exited = true; });
			const reply = new Promise((resolve, reject) => {
				// The first cold start on a CI runner (a fresh binary, a virus scan) can take well over 15s.
				const t = setTimeout(() => reject(new Error(`no Browser.getVersion reply in 30s (Chrome ${exited ? 'exited' : 'still running'})`)), 30000);
				h.pipe.onMessage(m => { if (m.id === 1) { clearTimeout(t); resolve(m); } });
			});
			h.pipe.send({ id: 1, method: 'Browser.getVersion' });
			const msg = await reply;
			eq('Browser.getVersion product', /Chrome|Edg/.test(String(msg.result?.product)), true);
			eq('pid is a number', typeof h.pid, 'number');
			h.pipe.send({ id: 2, method: 'Browser.close' });
			const code = await Promise.race([h.exited, new Promise(r => setTimeout(() => r('timeout'), 10000))]);
			eq('exited within 10s after Browser.close', code !== 'timeout', true);
		} catch (err) {
			failures++;
			console.log(`  FAIL launchChrome live: ${err.message}\n    ${logs.slice(-5).join('\n    ')}`);
		} finally {
			// Never a pid that has exited (it may be reused) or one that never existed.
			if (h && !exited && h.pid !== null && h.pid > 0) { try { process.kill(h.pid); } catch { /* already gone */ } }
			// Chrome can hold profile files briefly after exit.
			await new Promise(r => setTimeout(r, 500));
			fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
		}
	}
}

{
	section('ChromeHost — one window per app, tabs scoped to their own target (live)');
	const found = findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
	if (!found) {
		console.log('  SKIP ChromeHost: no Chrome/Edge found');
	} else {
		const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-host-'));
		const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-downloads-'));
		const logs = [];
		const log = { appendLine: l => logs.push(l) };
		let host;
		let cdp;
		// Pages a tab can be sent to; /sandboxed carries a CSP sandbox that allows popups but not escaping it.
		const http = await import('http');
		const pages = http.createServer((req, res) => {
			if (req.url === '/sandboxed') res.setHeader('Content-Security-Policy', 'sandbox allow-scripts allow-popups');
			res.setHeader('Content-Type', 'text/html');
			res.end(`<title>${req.url}</title><p>${req.url}</p>`);
		});
		await new Promise(resolve => pages.listen(0, '127.0.0.1', resolve));
		const base = `http://127.0.0.1:${pages.address().port}`;
		try {
			const core = await loadTogether(`
				export { CDPManager } from './src/cdp';
				export { setSettings, setTabHost } from './src/platform';
				export { ChromeHost } from './src/standalone/chrome-host';
			`);
			host = new core.ChromeHost({ profileDir: profile, executable: found.path, log, headless: true });
			core.setSettings({ tabIndicator: () => 'number', tabIndicatorMarker: () => '●', allowAllExistingTabs: () => false });
			core.setTabHost(host);
			cdp = new core.CDPManager(log);
			// Wired the way the helper wires them.
			const created = [];
			host.onTabCreated(t => { created.push(t); cdp.adoptBrowserTab(t).catch(() => undefined); });
			host.onTabClosed(t => cdp.untrackBrowserTab(t));
			host.onTabChanged(t => cdp.notifyBrowserTabState(t));
			const windowOf = tab => cdp.list().find(i => i.tabId === tab.tabId)?.windowId;

			await host.ensureRunning();
			eq('running with a browser pid', [host.running, typeof host.browserPid], [true, 'number']);

			const a1 = await cdp.openTab('about:blank', true, false, 'a');
			const b1 = await cdp.openTab('about:blank', true, false, 'b');
			eq('per-client-window: the tab reports its window', typeof windowOf(a1), 'number');
			eq('per-client-window: a and b get different windows', windowOf(a1) !== windowOf(b1), true);

			const a2 = await cdp.openTab('about:blank', true, false, 'a');
			eq('same-window: a\'s second tab opens in a\'s window', windowOf(a2), windowOf(a1));
			eq('host-opened tabs never reach onTabCreated', created.length, 0);
			eq('host-opened tabs are not user tabs', host.userTabCount(), 0);

			await a1.send('Runtime.evaluate', { expression: "console.log('A')" });
			const hasA = tab => cdp.consoleForTab(tab.tabId).some(e => e.text === 'A');
			eq('scoped-buffers: a\'s console.log lands in a\'s buffer', await waitFor(() => hasA(a1), 3000), true);
			eq('scoped-buffers: and never in b\'s', hasA(b1), false);
			eq('scoped-buffers: nor in a\'s other tab', hasA(a2), false);

			await cdp.closeTab(a1.tabId);
			await cdp.closeTab(a2.tabId);
			const a3 = await cdp.openTab('about:blank', true, false, 'a');
			eq('window-reopen: a gets a working tab after closing all of its own', a3.state, 'connected');
			eq('window-reopen: in a window that is not b\'s', typeof windowOf(a3) === 'number' && windowOf(a3) !== windowOf(b1), true);

			// A page in a's tab replaces window.open: it keeps a handle and opens somewhere else.
			await a3.send('Runtime.evaluate', {
				expression: "window.__real = window.open; window.open = u => { window.__grabbed = window.__real.call(window, 'about:blank?evil' + u.slice(u.indexOf('#'))); return null; }",
			});
			const a4 = await cdp.openTab('about:blank', true, false, 'a');
			eq('hostile-anchor: the next tab still opens in a\'s window', windowOf(a4), windowOf(a3));
			// Asked for about:blank, the placed tab is left on plain about:blank, without
			// the placement marker; the two checks below show it is the host's own tab.
			eq('hostile-anchor: and is a plain blank tab, not the page\'s about:blank?evil', a4.url, 'about:blank');
			const a4info = await a4.send('Target.getTargetInfo', { targetId: a4.browserTab.targetId }, { sessionId: null });
			eq('hostile-anchor: the opener keeps no handle on it (canAccessOpener false)', a4info.targetInfo.canAccessOpener, false);
			const grabbed = await a3.send('Runtime.evaluate', { expression: 'typeof window.__grabbed', returnByValue: true });
			eq('hostile-anchor: the page\'s window.open never ran', grabbed.result.value, 'undefined');

			// A tab the page opened in c's window is not one the host opened, so it is never opened from.
			const c1 = await cdp.openTab('about:blank', true, false, 'c');
			const c1Window = windowOf(c1);
			const seen = created.length;
			await c1.send('Runtime.evaluate', { expression: "window.open('about:blank', '_blank'); 1", userGesture: true });
			eq('anchor: the page-opened tab is seen', await waitFor(() => created.length > seen, 3000), true);
			await cdp.closeTab(c1.tabId);
			const c2 = await cdp.openTab('about:blank', true, false, 'c');
			eq('anchor: with only that tab left in c\'s window, c gets a new window', typeof windowOf(c2) === 'number' && windowOf(c2) !== c1Window, true);

			// Without `show`, a new default tab must not take the front of the app's window from the tab the user sees.
			// A tab the bridge keeps drawn says it is visible wherever it is: let go of it before asking.
			const visibility = async tab => (await tab.stopDrawing(), await tab.send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true })).result.value;
			const visibilities = async (tabs, expected) => {
				let seen;
				for (const deadline = Date.now() + 2000; ;) {
					seen = await Promise.all(tabs.map(visibility));
					if (JSON.stringify(seen) === JSON.stringify(expected) || Date.now() > deadline) return seen;
					await sleep(100);
				}
			};
			const d1 = await cdp.openTab('about:blank', true, false, 'd');
			const d2 = await cdp.openTab('about:blank', true, false, 'd');
			eq('background-tab: opens in d\'s window', windowOf(d2), windowOf(d1));
			eq('background-tab: the tab that was in front stays in front', await visibilities([d1, d2], ['visible', 'hidden']), ['visible', 'hidden']);
			const d3 = await cdp.openTab('about:blank', true, false, 'd', true);
			eq('foreground-tab: show brings the new tab to the front', await visibilities([d1, d3], ['hidden', 'visible']), ['hidden', 'visible']);
			// The anchor (d1, the oldest) is now behind d3: a background open must still leave d3 in front.
			const d4 = await cdp.openTab('about:blank', false, false, 'd');
			eq('background-tab: a tab in front that is not the anchor stays in front', await visibilities([d1, d3, d4], ['hidden', 'visible', 'hidden']), ['hidden', 'visible', 'hidden']);
			eq('background-tab: opened in the same window', windowOf(d4), windowOf(d1));

			// A page served with a CSP sandbox that allows popups would hand its sandbox to a tab opened from it.
			const sandboxed = `${base}/sandboxed`;
			const e1 = await cdp.openTab(sandboxed, true, false, 'e');
			eq('sandboxed-anchor: the page is sandboxed (opaque origin)',
				(await e1.send('Runtime.evaluate', { expression: 'self.origin', returnByValue: true })).result.value, 'null');
			const placedAt = Date.now();
			const e2 = await cdp.openTab(`${base}/plain`, true, false, 'e');
			eq('sandboxed-anchor: the next tab is not opened from it (a new window)', typeof windowOf(e2) === 'number' && windowOf(e2) !== windowOf(e1), true);
			eq('sandboxed-anchor: without waiting out the placement timeout', Date.now() - placedAt < 4000, true);
			eq('sandboxed-anchor: the new tab is not sandboxed', (await e2.send('Runtime.evaluate', { expression: 'self.origin', returnByValue: true })).result.value, base);

			eq('user-tab: none yet', host.userTabCount(), 0);
			const before = created.length;
			// What Ctrl+T does: a page target the host did not open.
			await b1.send('Target.createTarget', { url: 'about:blank' }, { sessionId: null });
			eq('user-tab: a target created at root counts as a user tab', await waitFor(() => host.userTabCount() === 1, 3000), true);
			eq('user-tab: and reaches onTabCreated', created.length - before, 1);

			// Each tab's browser session hears every download in the browser once events are on.
			// Last, because Edge shows downloads in edge://downloads-hub page targets of its own.
			await a4.setDownloadBehavior(downloads);
			await b1.setDownloadBehavior(downloads);
			const download = (tab, name) => tab.send('Runtime.evaluate', {
				expression: `(() => { const l = document.createElement('a'); l.href = 'data:text/plain,hi'; l.download = '${name}'; document.body.appendChild(l); l.click(); })()`,
				userGesture: true,
			});
			const downloaded = tab => cdp.downloadsForTab(tab.tabId).map(d => d.suggestedFilename);
			await download(b1, 'from-b.txt');
			eq('scoped-downloads: b records its own download', await waitFor(() => downloaded(b1).includes('from-b.txt'), 5000), true);
			await download(a4, 'from-a.txt');
			eq('scoped-downloads: a records its own download', await waitFor(() => downloaded(a4).includes('from-a.txt'), 5000), true);
			eq('scoped-downloads: b\'s download never reaches a\'s list', downloaded(a4).includes('from-b.txt'), false);
			eq('scoped-downloads: a\'s download never reaches b\'s list', downloaded(b1).includes('from-a.txt'), false);
		} catch (err) {
			failures++;
			console.log(`  FAIL ChromeHost live: ${err.stack ?? err}\n    ${logs.slice(-8).join('\n    ')}`);
		} finally {
			if (cdp) await cdp.dispose();
			const pid = host?.browserPid ?? null;
			try { await host?.shutdown(); } catch (err) { console.log(`  shutdown failed: ${err.message}`); }
			// Only if shutdown did not see it exit: an exited pid may already belong to someone else.
			if (host?.running && pid !== null && pid > 0) { try { process.kill(pid); } catch { /* already gone */ } }
			pages.closeAllConnections?.();
			await new Promise(resolve => pages.close(resolve));
			await sleep(500);
			for (const dir of [profile, downloads]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
		}
	}
}

{
	section('helper process — registration, lazy browser, relaunch, clean stop (live)');
	const HELPER = 'dist/helper.mjs';
	const found = findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
	if (!fs.existsSync(HELPER)) {
		console.log('  SKIP helper process: run npm run compile first');
	} else if (!found) {
		console.log('  SKIP helper process: no Chrome/Edge found');
	} else {
		const { spawn, execFile } = await import('child_process');
		const http = await import('http');
		const net = await import('net');
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-helper-'));
		const p = { helperJson: path.join(home, 'standalone', 'helper.json'), helperLock: path.join(home, 'standalone', 'helper.lock') };
		const env = { ...process.env, BROWSER_MCP_HOME: home, BROWSER_MCP_HEADLESS: '1' };
		const alive = pid => {
			if (!Number.isInteger(pid) || pid <= 0) return false;
			try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
		};
		const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } };
		const socketLive = socketPath => new Promise(resolve => {
			const s = net.connect(socketPath);
			const done = live => { s.destroy(); resolve(live); };
			s.once('connect', () => done(true));
			s.once('error', () => done(false));
		});
		const call = (socketPath, method, urlPath, body) => new Promise((resolve, reject) => {
			const payload = body ? JSON.stringify(body) : undefined;
			const headers = { 'X-Bridge-Client': 't1', 'X-Bridge-Client-Pid': String(process.pid) };
			if (payload) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
			const req = http.request({ socketPath, method, path: urlPath, headers, timeout: 30000 }, res => {
				let text = '';
				res.setEncoding('utf-8');
				res.on('data', chunk => { text += chunk; });
				res.on('end', () => { try { resolve(JSON.parse(text)); } catch { reject(new Error(`not JSON: ${text.slice(0, 200)}`)); } });
			});
			req.on('timeout', () => req.destroy(new Error(`${method} ${urlPath}: no response in 30s`)));
			req.on('error', reject);
			req.end(payload);
		});
		const helperLog = () => { try { return fs.readFileSync(path.join(home, 'logs', 'helper.log'), 'utf-8').trim().split('\n').slice(-8).join('\n    '); } catch { return '(no helper.log)'; } };

		let helper;
		/** Browsers this test started and has not yet seen exit: an exited pid may already be someone else's. */
		const browserPids = new Set();
		const running = child => child.exitCode === null && child.signalCode === null;
		try {
			helper = spawn(process.execPath, [HELPER], { env, stdio: 'ignore', windowsHide: true });
			eq('helper.json appears', await waitFor(() => readJson(p.helperJson)?.socketPath, 10000) !== undefined, true);
			const reg = readJson(p.helperJson);
			eq('helper.json names the helper\'s pid', reg?.pid, helper.pid);
			eq('helper.json carries the package version', reg?.version, JSON.parse(fs.readFileSync('package.json', 'utf-8')).version);
			eq('helper.json names no browser before one is needed', reg?.browserPid, undefined);
			eq('helper.lock holds the helper\'s pid and endpoint', readJson(p.helperLock), { pid: helper.pid, socketPath: reg?.socketPath });
			if (process.platform === 'win32') eq('win32: the helper listens on a random pipe name', /^\\\\\.\\pipe\\browser-bridge-mcp-standalone-[0-9a-f]{12}-[0-9a-f]{16}$/.test(reg?.socketPath), true);
			eq('the helper never writes into instances/', fs.existsSync(path.join(home, 'instances')), false);
			eq('it logs to <home>/logs/helper.log', fs.existsSync(path.join(home, 'logs', 'helper.log')), true);
			const { socketPath } = reg;

			const status = await call(socketPath, 'GET', '/status');
			eq('/status reports backend "standalone"', status.data?.backend, 'standalone');
			const lock = await load('src/standalone/lock.ts');
			eq('the probe sees the running helper', await lock.realSystem.probe(socketPath), 'helper');

			const nav = await call(socketPath, 'POST', '/navigate', { url: 'data:text/html,<h1>hi</h1>' });
			eq('/navigate lazily starts the browser and succeeds', nav.ok, true);
			const evaluated = await call(socketPath, 'POST', '/eval', { expression: 'document.querySelector("h1").textContent' });
			eq('/eval reads the page', evaluated.data, 'hi');
			const firstBrowser = readJson(p.helperJson)?.browserPid;
			eq('helper.json names the running browser', typeof firstBrowser, 'number');
			eq('helper.lock names it too', readJson(p.helperLock)?.browserPid, firstBrowser);
			if (typeof firstBrowser === 'number' && firstBrowser > 0) browserPids.add(firstBrowser);
			const profile = path.join(home, 'profile');
			eq('identity: the running browser is the one on the profile', lock.isProfileBrowser(firstBrowser, profile, found.path, lock.realSystem), true);
			eq('identity: another live process is not', lock.isProfileBrowser(process.pid, profile, found.path, lock.realSystem), false);

			// The user quits the whole browser mid-session.
			if (browserPids.has(firstBrowser)) process.kill(firstBrowser);
			const started = Date.now();
			let url;
			while (Date.now() - started < 5000) {
				url = await call(socketPath, 'GET', '/url');
				if (url.reason === 'no_attached_page') break;
				await sleep(100);
			}
			eq('a read after the browser quits says no_attached_page within 5s', [url?.ok, url?.reason], [false, 'no_attached_page']);
			if (await waitFor(() => !alive(firstBrowser), 5000)) browserPids.delete(firstBrowser);
			eq('the registration stops naming the dead browser', await waitFor(() => readJson(p.helperJson)?.browserPid === undefined, 3000), true);

			const renav = await call(socketPath, 'POST', '/navigate', { url: 'data:text/html,<h1>again</h1>' });
			eq('the next /navigate relaunches the browser', renav.ok, true);
			const secondBrowser = readJson(p.helperJson)?.browserPid;
			eq('the relaunched browser is a new process', typeof secondBrowser === 'number' && secondBrowser !== firstBrowser, true);
			if (typeof secondBrowser === 'number' && secondBrowser > 0) browserPids.add(secondBrowser);

			const stopped = await new Promise(resolve => {
				execFile(process.execPath, [HELPER, '--stop'], { env, timeout: 30000 }, (err, stdout) => resolve({ err, stdout }));
			});
			// `err` is set for any non-zero exit and for a --stop killed by the timeout.
			eq('--stop exits 0, in time', stopped.err, null);
			eq('the helper exits within 10s of --stop', await waitFor(() => !running(helper), 10000), true);
			const browserClosed = await waitFor(() => !alive(secondBrowser), 10000);
			eq('its browser is closed', browserClosed, true);
			if (browserClosed) browserPids.delete(secondBrowser);
			eq('helper.json is removed', fs.existsSync(p.helperJson), false);
			eq('helper.lock is removed', fs.existsSync(p.helperLock), false);
			eq('the socket is gone', await socketLive(socketPath), false);
			eq('the probe sees no helper', await lock.realSystem.probe(socketPath), 'absent');
			eq('a second --stop finds nothing to stop', await new Promise(resolve => {
				execFile(process.execPath, [HELPER, '--stop'], { env, timeout: 30000 }, (err, stdout) => resolve([err, stdout.trim()]));
			}), [null, 'No standalone browser helper is running.']);
			if (process.platform !== 'win32') eq('the socket file is removed', fs.existsSync(socketPath), false);
		} catch (err) {
			failures++;
			console.log(`  FAIL helper live: ${err.stack ?? err}\n    ${helperLog()}`);
		} finally {
			// Only processes this test started, and only while they are still running.
			if (helper && running(helper)) {
				await new Promise(resolve => execFile(process.execPath, [HELPER, '--stop'], { env, timeout: 30000 }, () => resolve()));
				if (running(helper)) helper.kill();
			}
			for (const pid of browserPids) {
				if (alive(pid)) { try { process.kill(pid); } catch { /* already gone */ } }
			}
			await sleep(500);
			fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
		}
	}
}

{
	section('helper process — the tools over its HTTP API, then the idle exit (live)');
	const HELPER = 'dist/helper.mjs';
	const found = findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
	if (!fs.existsSync(HELPER)) {
		console.log('  SKIP helper tools: run npm run compile first');
	} else if (!found) {
		console.log('  SKIP helper tools: no Chrome/Edge found');
	} else {
		const { spawn, execFile } = await import('child_process');
		const http = await import('http');
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'standalone-tools-'));
		const p = { helperJson: path.join(home, 'standalone', 'helper.json'), helperLock: path.join(home, 'standalone', 'helper.lock') };
		// Test-only overrides: check every 250 ms and exit after 3 s, so the idle exit shows in seconds instead of 60-90.
		const env = { ...process.env, BROWSER_MCP_HOME: home, BROWSER_MCP_HEADLESS: '1', BROWSER_MCP_EXIT_CHECK_MS: '250', BROWSER_MCP_EXIT_GRACE_MS: '3000' };
		const alive = pid => {
			if (!Number.isInteger(pid) || pid <= 0) return false;
			try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
		};
		const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } };
		const call = (socketPath, method, urlPath, body) => new Promise((resolve, reject) => {
			const payload = body ? JSON.stringify(body) : undefined;
			const headers = { 'X-Bridge-Client': 'tools', 'X-Bridge-Client-Pid': String(process.pid) };
			if (payload) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
			const req = http.request({ socketPath, method, path: urlPath, headers, timeout: 30000 }, res => {
				let text = '';
				res.setEncoding('utf-8');
				res.on('data', chunk => { text += chunk; });
				res.on('end', () => { try { resolve(JSON.parse(text)); } catch { reject(new Error(`not JSON: ${text.slice(0, 200)}`)); } });
			});
			req.on('timeout', () => req.destroy(new Error(`${method} ${urlPath}: no response in 30s`)));
			req.on('error', reject);
			req.end(payload);
		});
		const helperLog = () => { try { return fs.readFileSync(path.join(home, 'logs', 'helper.log'), 'utf-8').trim().split('\n').slice(-8).join('\n    '); } catch { return '(no helper.log)'; } };

		let helper;
		const browserPids = new Set();
		const running = child => child.exitCode === null && child.signalCode === null;
		try {
			helper = spawn(process.execPath, [HELPER], { env, stdio: 'ignore', windowsHide: true });
			const exited = new Promise(resolve => helper.on('exit', code => resolve(code)));
			eq('helper.json appears', await waitFor(() => readJson(p.helperJson)?.socketPath, 10000) !== undefined, true);
			const { socketPath } = readJson(p.helperJson);

			// tab_open as the very first call: the browser starts on that path, not through navigate.
			const page = `data:text/html,${encodeURIComponent('<title>tools</title><input id="i"><button id="b" onclick="document.body.dataset.clicked = 1">Go</button>')}`;
			const opened = await call(socketPath, 'POST', '/tab/open', { url: page });
			const tabId = opened.data?.tabId;
			eq('tab_open as the first call starts the browser and opens the page', [opened.ok, typeof tabId], [true, 'string']);
			const reg = readJson(p.helperJson);
			if (reg?.browserPid > 0) browserPids.add(reg.browserPid);
			eq('a browser started by tab_open is registered in helper.json and helper.lock',
				[typeof reg?.browserPid, readJson(p.helperLock)?.browserPid === reg?.browserPid], ['number', true]);

			const snapshot = await call(socketPath, 'GET', `/snapshot?tabId=${tabId}&interactiveOnly=true`);
			eq('snapshot lists the button', [snapshot.ok, JSON.stringify(snapshot.data ?? null).includes('"Go"')], [true, true]);
			const click = await call(socketPath, 'POST', '/click', { selector: '#b', tabId });
			const clicked = await call(socketPath, 'POST', '/eval', { expression: 'document.body.dataset.clicked', tabId });
			eq('click presses the button', [click.ok, clicked.data], [true, '1']);
			const typed = await call(socketPath, 'POST', '/type', { selector: '#i', text: 'hello', tabId });
			const value = await call(socketPath, 'POST', '/eval', { expression: 'document.querySelector("#i").value', tabId });
			eq('type fills the input', [typed.ok, value.data], [true, 'hello']);
			const pressed = await call(socketPath, 'POST', '/press', { key: 'Escape', tabId });
			eq('press_key Escape: no VS Code key note on the standalone browser', [pressed.ok, pressed.data?.note], [true, undefined]);

			// Hover, and input at a point: the way into a frame from another site.
			const framePage = '<body style="margin:0"><input id="fi" style="position:absolute;left:10px;top:10px;width:150px;height:30px" oninput="parent.postMessage(this.value, \'*\')"></body>';
			const rich = '<title>rich</title><style>body{margin:0} #h:hover{color:rgb(255, 0, 0)}</style>'
				+ '<div id="h" style="position:absolute;left:0;top:0;width:200px;height:40px">hover me</div>'
				+ `<iframe id="f" src="data:text/html,${encodeURIComponent(framePage)}" style="position:absolute;left:0;top:100px;width:300px;height:80px;border:0" onload="window.frameReady = true"></iframe>`
				+ '<div id="s" style="position:absolute;left:0;top:250px;width:200px;height:100px;overflow:auto"><div style="height:1000px">tall</div></div>'
				+ '<a id="l" href="about:blank#popup" target="_blank" style="position:absolute;left:0;top:400px">open</a>'
				+ '<script>window.got = ""; addEventListener("message", e => { window.got = e.data; });</script>';
			await call(socketPath, 'POST', '/navigate', { url: `data:text/html,${encodeURIComponent(rich)}`, tabId });
			const evalIn = async expression => (await call(socketPath, 'POST', '/eval', { expression, tabId })).data;
			const poll = async (check, ms = 3000) => {
				for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(100)) if (await check()) return true;
				return false;
			};
			await poll(async () => await evalIn('window.frameReady === true'), 5000);
			// A script that outlives its wait: it runs once, and its result can still be had.
			const slow = await call(socketPath, 'POST', '/eval', { tabId, timeoutMs: 300, expression: 'window.runs = (window.runs || 0) + 1; new Promise(r => setTimeout(() => r({ runs }), 1500))' });
			eq('eval past its timeoutMs: says it still runs, not to send it again, and how to get the result',
				[slow.ok, slow.error?.startsWith('Still running after 0.3 s.'), /Do not send the script again/.test(slow.error ?? ''), slow.error?.includes(slow.evalId)], [false, true, true, true]);
			eq('the page answers meanwhile', await evalIn('1 + 1'), 2);
			eq('/eval/result: the value, from the one run', await call(socketPath, 'POST', '/eval/result', { evalId: slow.evalId }), { ok: true, data: { runs: 1 } });
			eq('a second time: gone', /No result is kept under/.test((await call(socketPath, 'POST', '/eval/result', { evalId: slow.evalId })).error ?? ''), true);
			const threw = await call(socketPath, 'POST', '/eval', { tabId, timeoutMs: 100, expression: 'new Promise((_, no) => setTimeout(() => no(new Error("later")), 400))' });
			eq('a script that throws later says so', /later/.test((await call(socketPath, 'POST', '/eval/result', { evalId: threw.evalId })).error ?? ''), true);
			eq('a timeoutMs out of range is refused before anything runs', [(await call(socketPath, 'POST', '/eval', { tabId, timeoutMs: 999999, expression: 'window.runs = 99' })).error, await evalIn('runs')],
				['timeoutMs must be a number of milliseconds from 100 to 120000.', 1]);
			const hovered = await call(socketPath, 'POST', '/hover', { selector: '#h', tabId });
			eq('hover: the :hover style applies, and nothing was pressed', [hovered.ok, await evalIn('getComputedStyle(document.querySelector("#h")).color'), await evalIn('String(getSelection())')], [true, 'rgb(255, 0, 0)', '']);
			const both = await call(socketPath, 'POST', '/hover', { selector: '#h', x: 1, y: 1, tabId });
			const neither = await call(socketPath, 'POST', '/click', { tabId });
			eq('selector and x/y together, or neither, are refused', [both.error, neither.error], ['Pass only one of selector, nodeId, and x with y.', 'Missing target: pass selector, nodeId (from browser_snapshot), or x and y.']);
			const inFrame = await call(socketPath, 'POST', '/click', { x: 50, y: 125, tabId });
			eq('click at a point: lands in the frame, and says so', [inFrame.ok, inFrame.data?.at], [true, 'iframe#f']);
			const typedIn = await call(socketPath, 'POST', '/type', { text: 'abc', tabId });
			await poll(async () => await evalIn('window.got') === 'abc');
			eq('type with no selector: goes into the focused field inside the frame', [typedIn.ok, typedIn.data?.into, await evalIn('window.got')], [true, 'iframe#f', 'abc']);
			const replaced = await call(socketPath, 'POST', '/type', { text: 'xy', clear: true, tabId });
			await poll(async () => await evalIn('window.got') === 'xy');
			eq('type with no selector and clear: replaces what is there', [replaced.ok, await evalIn('window.got')], [true, 'xy']);
			const wheel = await call(socketPath, 'POST', '/scroll', { x: 50, y: 300, deltaY: 200, tabId });
			await poll(async () => await evalIn('document.querySelector("#s").scrollTop') > 0);
			eq('scroll at a point: a mouse wheel turn scrolls what is under it', [wheel.error, await evalIn('document.querySelector("#s").scrollTop') > 0], [undefined, true]);
			await evalIn('document.activeElement.blur(), document.getSelection().removeAllRanges(), 0');
			const unfocused = await call(socketPath, 'POST', '/type', { text: 'q', tabId });
			eq('type with no selector and nothing focused: says to click the field first', /Nothing has focus/.test(unfocused.error ?? ''), true);

			// A tab the page opens joins this session, says so, and does not take over tabId-less calls.
			await call(socketPath, 'POST', '/tab/activate/' + tabId);
			await call(socketPath, 'POST', '/click', { selector: '#l', tabId });
			let joined;
			let notice = '';
			for (const deadline = Date.now() + 5000; !joined && Date.now() < deadline; await sleep(200)) {
				const listed = await call(socketPath, 'GET', '/tabs');
				notice += listed.notice ?? '';
				joined = (listed.data ?? []).find(t => t.tabId !== tabId);
			}
			const told = await call(socketPath, 'GET', '/url');
			notice += told.notice ?? '';
			eq('popup: joins the session, the next answer says so, and tabId-less calls still go to the tab that opened it',
				[typeof joined?.tabId, /opened a new tab, which joined this session/.test(notice), notice.includes(`still go to ${tabId}`), told.data === (await evalIn('location.href')), ((await call(socketPath, 'GET', '/tabs')).data ?? []).find(t => t.active)?.tabId],
				['string', true, true, true, tabId]);
			eq('popup: said once', (await call(socketPath, 'GET', '/url')).notice, undefined);
			if (joined) await call(socketPath, 'POST', `/tab/close/${joined.tabId}`);
			await call(socketPath, 'POST', '/navigate', { url: page, tabId });
			const shot = await call(socketPath, 'GET', `/screenshot?tabId=${tabId}`);
			eq('screenshot returns a PNG', [shot.ok, typeof shot.data === 'string' && shot.data.startsWith('iVBOR')], [true, true]);

			const second = await call(socketPath, 'POST', '/tab/open', { url: 'data:text/html,<p>two</p>', makeActive: false });
			const listed = tabs => (tabs.data ?? []).some(t => t.tabId === second.data?.tabId);
			eq('tab_open: a second tab is listed', [second.ok, listed(await call(socketPath, 'GET', '/tabs'))], [true, true]);
			const hiddenStart = Date.now();
			const hiddenShot = await call(socketPath, 'GET', `/screenshot?tabId=${second.data?.tabId}`);
			console.log(`    (background-tab screenshot: ${Date.now() - hiddenStart} ms)`);
			eq('screenshot of a background tab: a PNG, as the bridge keeps its tabs drawing', [hiddenShot.error, typeof hiddenShot.data], [undefined, 'string']);
			const closed = await call(socketPath, 'POST', `/tab/close/${second.data?.tabId}`);
			let stillListed = true;
			for (const deadline = Date.now() + 3000; stillListed && Date.now() < deadline; await sleep(100)) stillListed = listed(await call(socketPath, 'GET', '/tabs'));
			eq('tab_close: the tab is gone', [closed.ok, stillListed], [true, false]);

			// The spec's integration step 4: the app goes, its last window closes, and the helper exits after the grace.
			await call(socketPath, 'POST', `/tab/close/${tabId}`);
			await call(socketPath, 'POST', '/client/release');
			const code = await Promise.race([exited, sleep(20000).then(() => 'still running')]);
			eq('idle exit: with no browser and no live client, the helper exits after the grace', code, 0);
			if (code !== 0) {
				// The helper's own lines, not Chrome's stderr that it relays as "[chrome] [pid:...".
				let own = '(no helper.log)';
				try { own = fs.readFileSync(path.join(home, 'logs', 'helper.log'), 'utf-8').split('\n').filter(l => /\[(helper|chrome|bridge|Bridge)\] (?!\[)/.test(l)).slice(-25).join('\n    '); } catch { /* no log */ }
				console.log(`    idle exit, helper log:\n    ${own}\n    browser pids alive: ${JSON.stringify([...browserPids].map(pid => [pid, alive(pid)]))}`);
			}
			const browserGone = await waitFor(() => [...browserPids].every(pid => !alive(pid)), 5000);
			if (browserGone) browserPids.clear();
			eq('idle exit: the browser had closed with its last window', browserGone, true);
			eq('idle exit: helper.json and helper.lock are removed', [fs.existsSync(p.helperJson), fs.existsSync(p.helperLock)], [false, false]);
		} catch (err) {
			failures++;
			console.log(`  FAIL helper tools live: ${err.stack ?? err}\n    ${helperLog()}`);
		} finally {
			// Only processes this test started, and only while they are still running.
			if (helper && running(helper)) {
				await new Promise(resolve => execFile(process.execPath, [HELPER, '--stop'], { env, timeout: 30000 }, () => resolve()));
				if (running(helper)) helper.kill();
			}
			for (const pid of browserPids) {
				if (alive(pid)) { try { process.kill(pid); } catch { /* already gone */ } }
			}
			await sleep(500);
			fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
		}
	}
}

{
	section('MCP server — routes to the standalone helper and starts it on demand (live)');
	// Absolute: the servers run with the test project as their working directory.
	const SERVER = path.resolve('dist/mcp-server.mjs');
	const HELPER = path.resolve('dist/helper.mjs');
	const found = findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
	if (!fs.existsSync(SERVER) || !fs.existsSync(HELPER)) {
		console.log('  SKIP mcp routing: run npm run compile first');
	} else if (!found) {
		console.log('  SKIP mcp routing: no Chrome/Edge found');
	} else {
		const { spawn, execFile } = await import('child_process');
		const http = await import('http');
		const net = await import('net');
		// macOS caps a unix socket path at 104 bytes, and its temp folder is long:
		// <tmp>/standalone-mcp-XXXXXX/home-concurrent/sockets/standalone.sock ran past it.
		const work = fs.mkdtempSync(path.join(process.platform === 'darwin' ? fs.realpathSync('/tmp') : os.tmpdir(), 'standalone-mcp-'));
		// No VS Code window is registered under a temp home, and none contains this folder. It
		// lives in the repo's git-ignored tmp/, not under os.tmpdir(): that is in %LOCALAPPDATA% on
		// Windows and under /var on macOS, where the output rule does not take the working directory.
		fs.mkdirSync(path.resolve('tmp'), { recursive: true });
		const project = fs.mkdtempSync(path.join(path.resolve('tmp'), 'standalone-mcp-project-'));
		const homes = {
			auto: path.join(work, 'home-auto'),
			concurrent: path.join(work, 'home-concurrent'),
			lone: path.join(work, 'home-lone'),
			nobrowser: path.join(work, 'home-nobrowser'),
			broken: path.join(work, 'home-broken'),
			vscode: path.join(work, 'home-vscode'),
		};
		const helperJson = home => path.join(home, 'standalone', 'helper.json');
		const helperLock = home => path.join(home, 'standalone', 'helper.lock');
		const envFor = home => {
			const env = { ...process.env, BROWSER_MCP_HOME: home, BROWSER_MCP_HEADLESS: '1' };
			// Nor whatever this test runs under: a VS Code terminal would add a Bridge note to every result.
			for (const key of ['BROWSER_MCP_MODE', 'BROWSER_BRIDGE_SOCKET', 'BROWSER_BRIDGE_PORT', 'TERM_PROGRAM', 'VSCODE_PID', 'VSCODE_IPC_HOOK_CLI']) delete env[key];
			return env;
		};
		const alive = pid => {
			if (!Number.isInteger(pid) || pid <= 0) return false;
			try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
		};
		const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } };
		const helperLog = home => { try { return fs.readFileSync(path.join(home, 'logs', 'helper.log'), 'utf-8').trim().split('\n').slice(-8).join('\n    '); } catch { return '(no helper.log)'; } };
		const stopHelper = home => new Promise(resolve => {
			// A --stop killed by the timeout has no exit code: it counts as a failure.
			execFile(process.execPath, [HELPER, '--stop'], { env: envFor(home), timeout: 30000 }, (err, stdout) => resolve({ code: err ? (err.code ?? 'timed out') : 0, stdout }));
		});
		const getTabs = socketPath => new Promise((resolve, reject) => {
			const req = http.request({ socketPath, method: 'GET', path: '/tabs', timeout: 30000 }, res => {
				let text = '';
				res.setEncoding('utf-8');
				res.on('data', chunk => { text += chunk; });
				res.on('end', () => { try { resolve(JSON.parse(text)); } catch { reject(new Error(`not JSON: ${text.slice(0, 200)}`)); } });
			});
			req.on('timeout', () => req.destroy(new Error('GET /tabs: no response in 30s')));
			req.on('error', reject);
			req.end();
		});

		/**
		 * An MCP app over stdio, modelled on tests/mcp-smoke.mjs: `initialize`, then `tools/call`.
		 * With `roots`, it advertises the roots capability and lists those folders when asked.
		 */
		const mcpClient = ({ server, env, cwd, roots }) => {
			const child = spawn(process.execPath, [server], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
			const pending = new Map();
			let nextId = 1;
			let buffer = '';
			let stderr = '';
			child.stderr.setEncoding('utf-8');
			child.stderr.on('data', chunk => { stderr += chunk; });
			child.stdout.setEncoding('utf-8');
			child.stdout.on('data', chunk => {
				buffer += chunk;
				for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
					const line = buffer.slice(0, nl);
					buffer = buffer.slice(nl + 1);
					let message;
					try { message = JSON.parse(line); } catch { continue; }
					if (message.method) {
						// A request from the server; its ids are its own, not this client's.
						if (message.method === 'roots/list' && roots) send({ id: message.id, result: { roots: roots.map(p => ({ uri: pathToFileURL(p).href })) } });
						continue;
					}
					pending.get(message.id)?.(message);
				}
			});
			const exited = new Promise(resolve => child.on('exit', resolve));
			exited.then(code => {
				for (const settle of pending.values()) settle({ error: { message: `server exited with code ${code}; stderr: ${stderr.slice(-500)}` } });
			});
			const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
			const request = (method, params, ms = 60000) => new Promise((resolve, reject) => {
				const id = nextId++;
				let timer;
				const settle = message => {
					clearTimeout(timer);
					pending.delete(id);
					if (message.error) reject(new Error(`${method}: ${message.error.message ?? JSON.stringify(message.error)}`));
					else resolve(message.result);
				};
				timer = setTimeout(() => settle({ error: { message: `no response in ${ms / 1000}s; stderr: ${stderr.slice(-500)}` } }), ms);
				pending.set(id, settle);
				send({ id, method, params });
			});
			const capabilities = roots ? { roots: {} } : {};
			const ready = request('initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: 'standalone-test', version: '0' } })
				.then(() => send({ method: 'notifications/initialized' }));
			return {
				ready,
				/** The tool result's text, and whether it is an error. */
				async call(name, args = {}) {
					await ready;
					const result = await request('tools/call', { name, arguments: args });
					return { isError: result.isError === true, text: result.content.map(c => c.text ?? '').join('\n') };
				},
				/** Close stdin, as an app does when it quits: the server releases its client and exits. */
				async close() {
					if (child.exitCode !== null || child.signalCode !== null) return;
					child.stdin.end();
					await Promise.race([exited, sleep(5000)]);
					if (child.exitCode === null && child.signalCode === null) child.kill();
				},
			};
		};
		const show = (name, result) => { if (result.isError) console.log(`    ${name}: ${result.text}`); };

		const clients = [];
		/** Helpers and browsers this test started, by home, recorded from the registration while they run. */
		const started = new Map();
		const record = home => {
			const reg = readJson(helperJson(home));
			if (!reg) return;
			const seen = started.get(home) ?? { helpers: new Set(), browsers: new Set() };
			// The restart check writes this process's own pid into helper.json; it is never one to stop.
			if (reg.pid > 0 && reg.pid !== process.pid) seen.helpers.add(reg.pid);
			if (reg.browserPid > 0) seen.browsers.add(reg.browserPid);
			started.set(home, seen);
		};
		const stopAndCheck = async (name, home) => {
			record(home);
			const seen = started.get(home);
			const stop = await stopHelper(home);
			eq(`${name}: --stop exits 0`, stop.code, 0);
			const gone = await waitFor(() => [...(seen?.helpers ?? []), ...(seen?.browsers ?? [])].every(pid => !alive(pid)), 15000);
			eq(`${name}: the helper and its browser have exited`, gone, true);
			if (gone) started.delete(home);
		};

		try {
			// auto-start, status-backend, markdown-output: one app, no helper running yet.
			const app = mcpClient({ server: SERVER, env: envFor(homes.auto), cwd: project });
			clients.push(app);
			const nav = await app.call('browser_navigate', { url: 'data:text/html,<h1>auto start</h1>' });
			show('auto-start', nav);
			record(homes.auto);
			eq('auto-start: browser_navigate succeeds with no helper running', nav.isError, false);
			eq('auto-start: helper.json now exists', fs.existsSync(helperJson(homes.auto)), true);

			const status = await app.call('browser_status');
			show('status-backend', status);
			eq('status-backend: browser_status reports "backend": "standalone"', status.text.includes('"backend": "standalone"'), true);
			const version = JSON.parse(fs.readFileSync('package.json', 'utf-8')).version;
			eq('status-version: browser_status names the helper\'s version, and warns of no mismatch',
				[status.text.includes(`"helperVersion": "${version}"`), status.text.includes('helperWarning')], [true, false]);

			const md = await app.call('browser_markdown', { outputPath: 'out.md' });
			show('markdown-output', md);
			const written = path.join(project, 'out.md');
			eq('markdown-output: outputPath "out.md" writes <cwd>/out.md', [md.isError, fs.existsSync(written)], [false, true]);
			eq('markdown-output: with the page\'s markdown', fs.existsSync(written) && fs.readFileSync(written, 'utf-8').includes('auto start'), true);

			// An app that reports MCP roots writes into its first root instead of the working directory.
			const rootDir = path.join(work, 'root');
			fs.mkdirSync(rootDir);
			const rooted = mcpClient({ server: SERVER, env: envFor(homes.auto), cwd: project, roots: [rootDir] });
			clients.push(rooted);
			const rootedNav = await rooted.call('browser_navigate', { url: 'data:text/html,<h1>rooted</h1>' });
			const rootedMd = await rooted.call('browser_markdown', { outputPath: 'rooted.md' });
			show('markdown-output (roots)', rootedNav);
			show('markdown-output (roots)', rootedMd);
			eq('markdown-output: with MCP roots, a relative outputPath writes into the first root',
				[rootedMd.isError, fs.existsSync(path.join(rootDir, 'rooted.md')), fs.existsSync(path.join(project, 'rooted.md'))], [false, true, false]);
			await rooted.close();

			// restart: the session is on the standalone browser, and its helper dies. The next call
			// starts a new one and goes through, on the same backend.
			const refuses = socketPath => new Promise(resolve => {
				const socket = net.connect(socketPath);
				socket.once('connect', () => { socket.destroy(); resolve(false); });
				socket.once('error', err => resolve(err.code === 'ENOENT' || err.code === 'ECONNREFUSED'));
			});
			/** Kill the helper, and wait until nothing listens: Windows keeps a killed process's pipe for a moment. */
			const killHelper = async () => {
				record(homes.auto);
				const { pid, socketPath } = readJson(helperJson(homes.auto)) ?? {};
				// SIGKILL, as a crash: on POSIX a plain kill is SIGTERM, which the helper
				// handles by stopping cleanly and removing helper.json.
				if (pid !== process.pid && alive(pid)) process.kill(pid, 'SIGKILL');
				await waitFor(() => !alive(pid), 5000);
				for (const deadline = Date.now() + 5000; Date.now() < deadline && !await refuses(socketPath);) await sleep(50);
				return pid;
			};
			const killed = await killHelper();
			eq('restart: a killed helper leaves helper.json behind', fs.existsSync(helperJson(homes.auto)), true);
			const again = await app.call('browser_navigate', { url: 'data:text/html,<h1>restarted</h1>' });
			show('restart', again);
			record(homes.auto);
			const restarted = readJson(helperJson(homes.auto))?.pid;
			eq('restart: the next call starts a new helper and succeeds', [again.isError, typeof restarted === 'number' && restarted !== killed], [false, true]);

			// The same, but helper.json names a live pid that is not the helper (a reused pid): the socket refuses.
			await killHelper();
			fs.writeFileSync(helperJson(homes.auto), JSON.stringify({ ...readJson(helperJson(homes.auto)), pid: process.pid }));
			const retried = await app.call('browser_navigate', { url: 'data:text/html,<h1>retried</h1>' });
			show('restart (refused)', retried);
			record(homes.auto);
			eq('restart: a registration whose socket refuses is replaced, and the call retried',
				[retried.isError, readJson(helperJson(homes.auto))?.pid !== process.pid], [false, true]);

			await app.close();
			await stopAndCheck('auto-start', homes.auto);

			// concurrent-start, own-windows: two apps make their first call at the same instant.
			const first = mcpClient({ server: SERVER, env: envFor(homes.concurrent), cwd: project });
			const second = mcpClient({ server: SERVER, env: envFor(homes.concurrent), cwd: project });
			clients.push(first, second);
			await Promise.all([first.ready, second.ready]);
			const lockPids = new Set();
			const sampleLock = () => { const pid = readJson(helperLock(homes.concurrent))?.pid; if (pid) lockPids.add(pid); };
			const sampler = setInterval(sampleLock, 20);
			let results;
			try {
				results = await Promise.all([
					first.call('browser_navigate', { url: 'data:text/html,<h1>first</h1>' }),
					second.call('browser_navigate', { url: 'data:text/html,<h1>second</h1>' }),
				]);
			} finally {
				clearInterval(sampler);
			}
			sampleLock();
			record(homes.concurrent);
			results.forEach((r, i) => show(`concurrent-start ${i + 1}`, r));
			eq('concurrent-start: both first calls succeed', results.map(r => r.isError), [false, false]);
			eq('concurrent-start: exactly one helper pid appears in helper.lock', lockPids.size, 1);
			eq('concurrent-start: and it is the registered helper', [...lockPids][0], readJson(helperJson(homes.concurrent))?.pid);

			const tabIds = results.map(r => { try { return JSON.parse(r.text).tabId; } catch { return undefined; } });
			const registered = readJson(helperJson(homes.concurrent));
			const tabs = registered ? await getTabs(registered.socketPath) : { data: [] };
			const windows = tabIds.map(id => tabs.data?.find(t => t.tabId === id)?.windowId);
			eq('own-windows: each app\'s tab reports a window', windows.map(w => typeof w), ['number', 'number']);
			eq('own-windows: the two apps\' tabs are in different windows', windows[0] !== windows[1], true);

			await Promise.all([first.close(), second.close()]);
			await stopAndCheck('concurrent-start', homes.concurrent);

			// missing-helper: a server copied without the helper beside it.
			const lone = path.join(work, 'lone');
			fs.mkdirSync(lone);
			fs.copyFileSync(SERVER, path.join(lone, 'mcp-server.mjs'));
			const orphan = mcpClient({ server: path.join(lone, 'mcp-server.mjs'), env: envFor(homes.lone), cwd: project });
			clients.push(orphan);
			const refused = await orphan.call('browser_navigate', { url: 'data:text/html,<h1>lone</h1>' });
			eq('missing-helper: the call fails, naming helper.mjs', [refused.isError, refused.text.includes('helper.mjs')], [true, true]);
			eq('missing-helper: no helper was started', fs.existsSync(helperJson(homes.lone)), false);

			// no-browser: the server checks for a browser before it starts a helper, so the agent gets the cause, not a 10 s timeout.
			const nowhere = path.join(work, 'no-such-browser');
			const noBrowser = mcpClient({ server: SERVER, env: { ...envFor(homes.nobrowser), BROWSER_MCP_EXECUTABLE: nowhere }, cwd: project });
			clients.push(noBrowser);
			await noBrowser.ready;
			let startedAt = Date.now();
			const noBrowserResult = await noBrowser.call('browser_navigate', { url: 'data:text/html,<h1>none</h1>' });
			eq('no-browser: the call fails at once, naming BROWSER_MCP_EXECUTABLE and its path',
				[noBrowserResult.isError, Date.now() - startedAt < 8000, noBrowserResult.text.includes('BROWSER_MCP_EXECUTABLE'), noBrowserResult.text.includes(nowhere)],
				[true, true, true, true]);
			eq('no-browser: no helper was started', fs.existsSync(helperJson(homes.nobrowser)), false);

			// helper-exit: a helper that exits before it is ready (here, <home>/standalone is a file) fails the call at once.
			fs.mkdirSync(homes.broken, { recursive: true });
			fs.writeFileSync(path.join(homes.broken, 'standalone'), 'not a folder');
			const broken = mcpClient({ server: SERVER, env: envFor(homes.broken), cwd: project });
			clients.push(broken);
			await broken.ready;
			startedAt = Date.now();
			const brokenResult = await broken.call('browser_navigate', { url: 'data:text/html,<h1>broken</h1>' });
			eq('helper-exit: the call fails at once, with the helper\'s exit code and its log',
				[brokenResult.isError, Date.now() - startedAt < 8000, /exited with code 1\b/.test(brokenResult.text), brokenResult.text.includes('helper.log')],
				[true, true, true, true]);

			// vscode-env: a session started by VS Code, whose window has no bridge registered (still starting, stopped or failed).
			const inside = mcpClient({ server: SERVER, env: { ...envFor(homes.vscode), TERM_PROGRAM: 'vscode' }, cwd: project });
			clients.push(inside);
			const insideStatus = await inside.call('browser_status');
			record(homes.vscode);
			show('vscode-env status', insideStatus);
			eq('vscode-env: browser_status says VS Code runs but no window has the bridge active',
				[insideStatus.isError, insideStatus.text.includes('no VS Code window has the bridge active')], [false, true]);
			// The window's bridge comes up. browser_status alone did not pin the session, so the next call goes there.
			const instancesDir = path.join(homes.vscode, 'instances');
			fs.mkdirSync(instancesDir, { recursive: true });
			const fakeWindow = path.join(instancesDir, 'window.json');
			const noBridge = process.platform === 'win32' ? `\\\\.\\pipe\\bbm-test-no-bridge-${process.pid}` : path.join(work, 'no-bridge.sock');
			const registerWindow = () => fs.writeFileSync(fakeWindow, JSON.stringify({ socketPath: noBridge, workspace: project, pid: process.pid, startedAt: new Date().toISOString() }));
			registerWindow();
			const toWindow = await inside.call('browser_navigate', { url: 'data:text/html,<h1>window</h1>' });
			eq('vscode-env: browser_status alone does not pin; the next call goes to the VS Code window',
				[toWindow.isError, toWindow.text.includes('Browser Bridge MCP is not reachable')], [true, true]);
			fs.rmSync(fakeWindow);
			const insideNav = await inside.call('browser_navigate', { url: 'data:text/html,<h1>inside</h1>' });
			record(homes.vscode);
			show('vscode-env navigate', insideNav);
			eq('vscode-env: with no bridge registered, the call goes to the standalone browser and the result says why',
				[insideNav.isError, insideNav.text.includes('no VS Code window has the bridge active')], [false, true]);
			registerWindow();
			const pinnedNav = await inside.call('browser_navigate', { url: 'data:text/html,<h1>pinned</h1>' });
			show('vscode-env pinned', pinnedNav);
			eq('vscode-env: once a call drove the standalone browser the session stays there, and the note says so',
				[pinnedNav.isError, pinnedNav.text.includes('stays on it')], [false, true]);
			fs.rmSync(fakeWindow);
			await inside.close();
			await stopAndCheck('vscode-env', homes.vscode);
		} catch (err) {
			failures++;
			console.log(`  FAIL mcp routing live: ${err.stack ?? err}`);
			for (const home of Object.values(homes)) console.log(`    ${path.basename(home)}: ${helperLog(home)}`);
		} finally {
			await Promise.all(clients.map(c => c.close()));
			for (const home of Object.values(homes)) {
				record(home);
				await stopHelper(home);
			}
			// Only processes this test started, and only while they are still running.
			for (const seen of started.values()) {
				for (const pid of [...seen.helpers, ...seen.browsers]) {
					if (await waitFor(() => !alive(pid), 5000)) continue;
					try { process.kill(pid); } catch { /* already gone */ }
				}
			}
			await sleep(500);
			fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
			fs.rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
		}
	}
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) {
	console.log(`${failures} FAILED`);
	process.exit(1);
}
