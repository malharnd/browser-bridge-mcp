import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** One Chrome profile: its folder name on disk (`Profile 1`) and the name the user sees. */
export interface ProfileInfo {
	folder: string;
	name: string;
}

/**
 * Branded Chrome's user-data directory. `BROWSER_MCP_CHROME_USER_DATA` (a
 * test-only override) wins. Joins follow `platform`, not the host, so each
 * platform's rule can be checked anywhere.
 */
export function chromeUserDataDir(env: Record<string, string | undefined>, platform: NodeJS.Platform, osHome: string): string {
	if (env.BROWSER_MCP_CHROME_USER_DATA) return env.BROWSER_MCP_CHROME_USER_DATA;
	if (platform === 'win32') {
		const local = env.LOCALAPPDATA || path.win32.join(osHome, 'AppData', 'Local');
		return path.win32.join(local, 'Google', 'Chrome', 'User Data');
	}
	if (platform === 'darwin') return path.posix.join(osHome, 'Library', 'Application Support', 'Google', 'Chrome');
	return path.posix.join(osHome, '.config', 'google-chrome');
}

/** The profiles in `<userDataDir>/Local State` (`profile.info_cache`). Unnamed entries are skipped; a missing or malformed file gives none. */
export function readProfiles(userDataDir: string): ProfileInfo[] {
	try {
		const state: unknown = JSON.parse(fs.readFileSync(path.join(userDataDir, 'Local State'), 'utf-8'));
		const cache = (state as { profile?: { info_cache?: unknown } } | null)?.profile?.info_cache;
		if (!cache || typeof cache !== 'object') return [];
		const profiles: ProfileInfo[] = [];
		for (const [folder, info] of Object.entries(cache)) {
			const name = (info as { name?: unknown } | null)?.name;
			if (typeof name === 'string' && name) profiles.push({ folder, name });
		}
		return profiles;
	} catch {
		return [];
	}
}

/**
 * Parse `DevToolsActivePort`: line 1 is the port, line 2 the browser
 * WebSocket path (`/devtools/browser/<id>`). Anything else is not one.
 */
export function parseDevToolsActivePort(text: string): { port: number; path: string } | null {
	const [portLine, pathLine] = text.split(/\r?\n/);
	const port = Number(portLine?.trim());
	const wsPath = pathLine?.trim();
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
	if (!wsPath || !wsPath.startsWith('/devtools/browser/')) return null;
	return { port, path: wsPath };
}

/** What `chromeRunning` asks of the system on POSIX: whether a pid is alive, and this machine's name. */
export interface ProcessProbe {
	alive(pid: number): boolean;
	hostname(): string;
}

const realProbe: ProcessProbe = {
	alive(pid) {
		try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
	},
	hostname: () => os.hostname(),
};

/**
 * Whether Chrome is running on this user-data directory. Chrome holds
 * `<dir>\lockfile` open on Windows (so opening it fails unless Chrome is
 * gone) and keeps a `SingletonLock` symlink to `<hostname>-<pid>` on POSIX.
 * That symlink outlives a Chrome that was killed or crashed, so, as Chrome
 * itself does, a lock naming this machine and a pid that is gone is stale.
 */
export function chromeRunning(
	userDataDir: string,
	platform: NodeJS.Platform,
	fsLike: Pick<typeof fs, 'openSync' | 'closeSync' | 'readlinkSync'> = fs,
	probe: ProcessProbe = realProbe,
): boolean {
	if (platform === 'win32') {
		let fd: number;
		try {
			fd = fsLike.openSync(path.win32.join(userDataDir, 'lockfile'), 'r+');
		} catch (e) {
			// No file: Chrome is not running. Held (EBUSY/EPERM) or anything
			// unexpected: assume it is, rather than report a running Chrome as closed.
			return (e as NodeJS.ErrnoException).code !== 'ENOENT';
		}
		try { fsLike.closeSync(fd); } catch { /* nothing to do */ }
		return false;
	}
	let target: string;
	try {
		target = fsLike.readlinkSync(path.posix.join(userDataDir, 'SingletonLock'));
	} catch {
		return false; // no lock, or not a symlink
	}
	const m = /^(.+)-(\d+)$/.exec(target);
	// A lock that is not ours to judge (another machine, an odd target): trust it.
	if (!m || m[1] !== probe.hostname()) return true;
	return probe.alive(Number(m[2]));
}

/** The profile folder name from a profile path (`…\User Data\Profile 16` → `Profile 16`), or null for an empty one. */
export function profileFolderFromPath(p: string): string | null {
	const parts = p.trim().split(/[\\/]+/).filter(Boolean);
	return parts.length ? parts[parts.length - 1] : null;
}
