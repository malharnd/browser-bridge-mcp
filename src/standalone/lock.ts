/**
 * `helper.lock` and `helper.json`: who runs, how to reach it, and which
 * browser it started.
 *
 * A lock goes stale whenever a helper exits without its handler running (Task
 * Manager, `taskkill /F`, a Windows shutdown), and pids are reused, sometimes
 * within seconds on Windows. So a live pid proves nothing on its own:
 *  - A helper counts as running only if its pid is alive and its socket
 *    answers `GET /status` as its backend (`LockTarget.backend`). A socket that accepts
 *    but does not answer is a hung helper. A missing socket is a stale lock,
 *    except just after the lock was written, before the helper listens. The
 *    socket is the one `helper.json` or the lock records: a Windows helper's
 *    pipe name is random per start.
 *  - A browser is closed only if it is the browser on this profile: Chrome's
 *    profile lock names its pid and the pid's command line names this profile
 *    (POSIX), or Chrome holds the profile's `lockfile` and the pid is a Chrome
 *    or Edge process (Windows).
 *
 * Everything that touches other processes goes through {@link LockSystem}, so
 * tests can stand in for it. Nothing here runs on import.
 */
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { decideStartup, LockData } from './lifecycle';

/** How long after the lock is written a helper may still be getting ready to listen. */
export const LOCK_GRACE_MS = 15_000;
/** How long a helper has to answer `GET /status`. */
const PROBE_TIMEOUT_MS = 2_000;
const SHUTDOWN_REQUEST_TIMEOUT_MS = 5_000;
const ORPHAN_EXIT_WAIT_MS = 5_000;
/** ChromeHost.shutdown waits up to 10 s for Browser.close and 5 s more after a kill. */
const STOP_EXIT_WAIT_MS = 16_000;
/** libuv's UV_FS_O_EXLOCK: open with no sharing, which Node does not export. Windows only. */
export const UV_FS_O_EXLOCK = 0x10000000;

/** What answers on a helper's socket: the helper asked for, nothing (or something else), or something that accepts and never replies. */
export type Probe = 'helper' | 'absent' | 'hung';

/** The `backend` a helper's `GET /status` reports: the standalone browser helper's, or the Chrome profiles helper's. */
export type HelperBackend = 'standalone' | 'chrome-profile';

/** The lock's helper, judged from its pid, its socket and the lock's age. */
export type HelperState = 'none' | 'stale' | 'starting' | 'running' | 'hung';

export interface LockSystem {
	/** The pid this process writes into the lock; a test can act as several helpers. */
	readonly pid: number;
	/** Whose rules identify a browser: Windows' or POSIX's. A test can run either on any OS. */
	readonly platform: NodeJS.Platform;
	alive(pid: number): boolean;
	kill(pid: number): void;
	/** Whether a helper reporting `backend` (default `standalone`) answers on `socketPath`. */
	probe(socketPath: string, backend?: HelperBackend): Promise<Probe>;
	/** `POST /shutdown`; true once the helper has accepted it. */
	requestShutdown(socketPath: string): Promise<boolean>;
	/** The executable name of a running pid (Windows), or null. */
	imageOf(pid: number): string | null;
	/** A running pid's command line, its arguments joined by spaces (POSIX), or null when it cannot be read. */
	argsOf(pid: number): string | null;
	/** Where a symlink points, or null when it is not one or cannot be read. */
	readlink(file: string): string | null;
}

/** One helper home's files, and what is needed to recognise its browser. */
export interface LockTarget {
	lockFile: string;
	helperJson: string;
	/**
	 * The endpoint of a lock that records none and has no `helper.json` yet.
	 * POSIX only, where the socket path is fixed; a Windows helper's pipe name
	 * is random, so there is nothing to fall back on.
	 */
	defaultSocket?: string;
	profileDir: string;
	/** The configured browser, whose name also counts as a browser process name. */
	executable?: string;
	/** What the helper's `/status` reports as its backend; `standalone` when omitted. */
	backend?: HelperBackend;
}

export interface LockView {
	raw: string;
	/** Null when the content is unreadable, or the lock predates this boot. */
	lock: LockData | null;
	mtimeMs: number;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const realPid = (pid: unknown): pid is number => typeof pid === 'number' && Number.isInteger(pid) && pid > 0;

export function readLock(file: string): LockView | null {
	let raw: string;
	let mtimeMs: number;
	try {
		raw = fs.readFileSync(file, 'utf-8');
		mtimeMs = fs.statSync(file).mtimeMs;
	} catch {
		return null;
	}
	let lock: LockData | null = null;
	try {
		// Pids from before this boot may now be anyone's.
		const bootedAt = Date.now() - os.uptime() * 1000;
		const data = JSON.parse(raw) as Partial<LockData>;
		if (mtimeMs >= bootedAt && typeof data.pid === 'number') {
			lock = { pid: data.pid };
			if (typeof data.browserPid === 'number') lock.browserPid = data.browserPid;
			if (typeof data.socketPath === 'string' && data.socketPath) lock.socketPath = data.socketPath;
		}
	} catch {
		// Unreadable: judged by its age alone.
	}
	return { raw, lock, mtimeMs };
}

/** Replace `file` in one step, so a reader never sees it half-written. */
export function writeAtomic(file: string, content: string, pid: number = process.pid): void {
	const tmp = `${file}.${pid}.tmp`;
	fs.writeFileSync(tmp, content);
	try {
		fs.renameSync(tmp, file);
	} catch (err) {
		fs.rmSync(tmp, { force: true });
		throw err;
	}
}

/**
 * Create `file` with `content`; false if it already exists. A hard link makes
 * it appear complete, so a helper starting at the same instant never reads it
 * empty. Where links are unsupported, an exclusive create.
 */
export function createExclusive(file: string, content: string, pid: number = process.pid): boolean {
	const exists = (err: unknown) => (err as NodeJS.ErrnoException).code === 'EEXIST';
	const tmp = `${file}.${pid}.tmp`;
	fs.writeFileSync(tmp, content);
	try {
		fs.linkSync(tmp, file);
		return true;
	} catch (err) {
		if (exists(err)) return false;
	} finally {
		fs.rmSync(tmp, { force: true });
	}
	try {
		fs.writeFileSync(file, content, { flag: 'wx' });
		return true;
	} catch (err) {
		if (exists(err)) return false;
		throw err;
	}
}

/** Remove a lock or registration only while it still names `pid`. */
export function removeIfOurs(file: string, pid: number = process.pid): void {
	try {
		const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as { pid?: unknown };
		if (data.pid === pid) fs.rmSync(file, { force: true });
	} catch {
		// Gone or unreadable: not ours to remove.
	}
}

/**
 * Remove a stale lock whose content was `raw` when it was judged. The rename
 * is atomic, so of several helpers only one takes it; if what it took has
 * changed since (another helper's fresh lock), it goes back.
 */
function claimStale(file: string, raw: string, pid: number): void {
	const claimed = `${file}.${pid}.${crypto.randomBytes(4).toString('hex')}.stale`;
	try {
		fs.renameSync(file, claimed);
	} catch {
		return; // Another helper took it first, or it is gone.
	}
	let taken: string | null = null;
	try { taken = fs.readFileSync(claimed, 'utf-8'); } catch { /* treated as changed */ }
	if (taken !== raw) {
		try { fs.linkSync(claimed, file); } catch { /* a newer lock is already in place */ }
	}
	fs.rmSync(claimed, { force: true });
}

/**
 * The lock's helper's endpoint: what `helper.json` names for its pid, else
 * what the lock records, else the default (POSIX). Undefined when none is known.
 */
function socketFor(t: LockTarget, lock: LockData): string | undefined {
	try {
		const data = JSON.parse(fs.readFileSync(t.helperJson, 'utf-8')) as { pid?: unknown; socketPath?: unknown };
		if (data.pid === lock.pid && typeof data.socketPath === 'string') return data.socketPath;
	} catch {
		// Not registered (yet).
	}
	return lock.socketPath ?? t.defaultSocket;
}

export async function helperState(view: LockView | null, t: LockTarget, sys: LockSystem): Promise<HelperState> {
	if (!view) return 'none';
	const young = Math.abs(Date.now() - view.mtimeMs) < LOCK_GRACE_MS;
	if (!view.lock) return young ? 'starting' : 'stale';
	if (!realPid(view.lock.pid) || !sys.alive(view.lock.pid)) return 'stale';
	const socket = socketFor(t, view.lock);
	// With no endpoint to ask, the lock's age alone decides.
	const probe = socket === undefined ? 'absent' : await sys.probe(socket, t.backend);
	if (probe === 'helper') return 'running';
	if (probe === 'hung') return 'hung';
	return young ? 'starting' : 'stale';
}

/** Whether a command line carries `--user-data-dir=<profileDir>` as a whole argument, not as the start of a longer path. */
function namesProfile(args: string | null, profileDir: string): boolean {
	if (!args) return false;
	const flag = `--user-data-dir=${profileDir}`;
	for (let at = args.indexOf(flag); at !== -1; at = args.indexOf(flag, at + 1)) {
		const before = at === 0 ? ' ' : args[at - 1];
		const after = args[at + flag.length] ?? ' ';
		if (/\s/.test(before) && /\s/.test(after)) return true;
	}
	return false;
}

/** Whether a Chrome/Edge holding `profileDir` is running as `pid`. False whenever it cannot be shown. */
export function isProfileBrowser(pid: number, profileDir: string, executable: string | undefined, sys: Pick<LockSystem, 'platform' | 'alive' | 'imageOf' | 'argsOf' | 'readlink'>): boolean {
	if (!realPid(pid) || !sys.alive(pid)) return false;
	if (sys.platform !== 'win32') {
		// Chrome's profile lock is a symlink to `<hostname>-<pid>`. It outlives a
		// browser that was killed, and by then the pid may be anyone's, so the
		// process must also be one started on this profile.
		const locked = sys.readlink(path.posix.join(profileDir, 'SingletonLock'))?.endsWith(`-${pid}`) ?? false;
		return locked && namesProfile(sys.argsOf(pid), profileDir);
	}
	// Chrome holds `lockfile` open with no sharing while it runs on the profile.
	try {
		fs.closeSync(fs.openSync(path.join(profileDir, 'lockfile'), 'r+'));
		return false;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== 'EBUSY' && code !== 'EPERM') return false;
	}
	const image = sys.imageOf(pid)?.toLowerCase();
	const names = ['chrome.exe', 'msedge.exe', ...(executable ? [path.win32.basename(executable).toLowerCase()] : [])];
	return image !== undefined && names.includes(image);
}

export async function waitForExit(pid: number, ms: number, alive: (pid: number) => boolean): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (alive(pid)) {
		if (Date.now() >= deadline) return false;
		await sleep(100);
	}
	return true;
}

/**
 * Take `helper.lock` for `sys.pid`, recording `socketPath` (the endpoint it
 * will listen on), or report the helper that holds it. A stale lock whose
 * browser is verifiably still running on the profile has that browser closed
 * first: it holds the profile, and cannot be reattached over a pipe. One that
 * cannot be verified is left alone (Chrome on a pipe exits by itself once its
 * helper is gone).
 */
export async function acquireLock(
	t: LockTarget,
	sys: LockSystem,
	log: (line: string) => void,
	socketPath?: string,
): Promise<{ acquired: true } | { acquired: false; state: HelperState }> {
	const mine = JSON.stringify({ pid: sys.pid, ...(socketPath ? { socketPath } : {}) });
	let state: HelperState = 'none';
	for (let attempt = 0; attempt < 5; attempt++) {
		if (createExclusive(t.lockFile, mine, sys.pid)) return { acquired: true };
		const view = readLock(t.lockFile);
		if (!view) continue;
		state = await helperState(view, t, sys);
		if (state === 'running' || state === 'hung' || state === 'starting') return { acquired: false, state };
		if (view.lock) {
			const lock = view.lock;
			const decision = decideStartup(lock, pid => pid === lock.browserPid && isProfileBrowser(pid, t.profileDir, t.executable, sys));
			if (decision.action === 'kill-orphan-browser') {
				log(`[helper] a previous helper died and left its browser running on the profile (pid ${decision.browserPid}); closing it`);
				sys.kill(decision.browserPid);
				if (!await waitForExit(decision.browserPid, ORPHAN_EXIT_WAIT_MS, sys.alive)) {
					log(`[helper] the orphaned browser (pid ${decision.browserPid}) is still running after ${ORPHAN_EXIT_WAIT_MS / 1000}s`);
				}
			} else if (lock.browserPid !== undefined && sys.alive(lock.browserPid)) {
				log(`[helper] the stale lock names browser pid ${lock.browserPid}, which is running but is not the browser on this profile; leaving it alone`);
			}
		}
		claimStale(t.lockFile, view.raw, sys.pid);
	}
	log('[helper] could not take the lock after 5 attempts');
	return { acquired: false, state };
}

/**
 * `--stop`: ask the helper to shut down over its socket and wait for it to
 * exit. The lock's pid is signalled only when its socket accepts but does not
 * answer (a hung helper); any other pid may by now be someone else's. Returns
 * the process exit code.
 */
export async function stopHelper(t: LockTarget, sys: LockSystem, say: (line: string) => void, name = 'standalone browser helper'): Promise<number> {
	let view = readLock(t.lockFile);
	let state = await helperState(view, t, sys);
	const deadline = Date.now() + LOCK_GRACE_MS;
	while (state === 'starting' && Date.now() < deadline) {
		await sleep(250);
		view = readLock(t.lockFile);
		state = await helperState(view, t, sys);
	}
	const lock = view?.lock;
	const pid = lock?.pid;
	// Running means the probe got an answer, so the endpoint is known.
	const socketPath = lock ? socketFor(t, lock) : undefined;

	if (state === 'running' && pid !== undefined && socketPath !== undefined) {
		if (await sys.requestShutdown(socketPath) && await waitForExit(pid, STOP_EXIT_WAIT_MS, sys.alive)) {
			say(`Stopped the ${name} (pid ${pid}).`);
			return 0;
		}
		if (await sys.probe(socketPath, t.backend) !== 'hung') {
			say(`The helper (pid ${pid}) did not stop, and no longer answers as the helper, so it is not signalled.`);
			return 1;
		}
		state = 'hung';
	}

	if (state === 'hung' && pid !== undefined) {
		say(`The helper (pid ${pid}) accepts connections but does not answer; ending it.`);
		sys.kill(pid);
		if (await waitForExit(pid, ORPHAN_EXIT_WAIT_MS, sys.alive)) {
			say(`Stopped the ${name} (pid ${pid}).`);
			return 0;
		}
		say(`The helper (pid ${pid}) is still running.`);
		return 1;
	}

	const browserPid = view?.lock?.browserPid;
	if (browserPid !== undefined && isProfileBrowser(browserPid, t.profileDir, t.executable, sys)) {
		say(`The helper is not running, but the browser it started is (pid ${browserPid}); closing it.`);
		sys.kill(browserPid);
		return await waitForExit(browserPid, ORPHAN_EXIT_WAIT_MS, sys.alive) ? 0 : 1;
	}
	say(`No ${name} is running.`);
	return 0;
}

/** GET /status over `socketPath`, classified: `helper` only when it reports `backend`. */
function probeSocket(socketPath: string, backend: HelperBackend = 'standalone'): Promise<Probe> {
	return new Promise(resolve => {
		let settled = false;
		const settle = (p: Probe) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			req.destroy();
			resolve(p);
		};
		const timer = setTimeout(() => settle('hung'), PROBE_TIMEOUT_MS);
		const req = http.get({ socketPath, path: '/status' }, res => {
			let body = '';
			res.setEncoding('utf-8');
			res.on('data', chunk => { body += chunk; });
			res.on('end', () => {
				try {
					settle((JSON.parse(body) as { data?: { backend?: unknown } }).data?.backend === backend ? 'helper' : 'absent');
				} catch {
					settle('absent');
				}
			});
			res.on('error', () => settle('absent'));
		});
		// ENOENT or ECONNREFUSED: nothing listens. Anything else is not a working helper either.
		req.on('error', () => settle('absent'));
	});
}

function postShutdown(socketPath: string): Promise<boolean> {
	return new Promise(resolve => {
		const req = http.request({ socketPath, path: '/shutdown', method: 'POST', timeout: SHUTDOWN_REQUEST_TIMEOUT_MS }, res => {
			let body = '';
			res.setEncoding('utf-8');
			res.on('data', chunk => { body += chunk; });
			res.on('end', () => {
				try { resolve((JSON.parse(body) as { ok?: unknown }).ok === true); } catch { resolve(false); }
			});
			res.on('error', () => resolve(false));
		});
		req.on('timeout', () => req.destroy(new Error('timeout')));
		req.on('error', () => resolve(false));
		req.end();
	});
}

/** `tasklist`'s image name for a pid, or null when nothing runs as it. */
function windowsImageOf(pid: number): string | null {
	if (process.platform !== 'win32' || !realPid(pid)) return null;
	try {
		const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf-8', windowsHide: true, timeout: 5000 });
		const match = /^"([^"]+)","(\d+)"/m.exec(out);
		return match && Number(match[2]) === pid ? match[1] : null;
	} catch {
		return null;
	}
}

/** A pid's command line on POSIX: `/proc` on Linux, else `ps`. Null when it cannot be read. */
function posixArgsOf(pid: number): string | null {
	if (process.platform === 'win32' || !realPid(pid)) return null;
	if (process.platform === 'linux') {
		// NUL-separated, or one space-separated string once Chrome has rewritten its process title.
		try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').replace(/\0/g, ' ').trim() || null; } catch { /* no procfs: ps */ }
	}
	try {
		// `-ww`: never cut the line to a terminal's width. Fails when no process has the pid.
		return execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf-8', timeout: 5000 }).trim() || null;
	} catch {
		return null;
	}
}

/** This process's view of the machine. */
export const realSystem: LockSystem = {
	pid: process.pid,
	platform: process.platform,
	alive(pid) {
		if (!realPid(pid)) return false;
		try {
			process.kill(pid, 0);
			return true;
		} catch (err) {
			// It exists, but belongs to someone this process may not signal.
			return (err as NodeJS.ErrnoException).code === 'EPERM';
		}
	},
	kill(pid) {
		// Only a real pid: on POSIX `process.kill(-1)` signals every process the user owns.
		if (!realPid(pid)) return;
		try { process.kill(pid); } catch { /* already gone */ }
	},
	probe: probeSocket,
	requestShutdown: postShutdown,
	imageOf: windowsImageOf,
	argsOf: posixArgsOf,
	readlink(file) {
		try { return fs.readlinkSync(file); } catch { return null; }
	},
};
