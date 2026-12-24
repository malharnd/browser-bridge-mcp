/**
 * Which window's bridge a call goes to.
 *
 * Every VS Code window is registered as a JSON file in `~/.browser-bridge-mcp/instances/`
 * describing where its bridge listens and which workspace it has open. The MCP
 * server runs outside all of them, so it has to work out which one the caller
 * meant. Normally a caller that is started by a window's extension host, means that window.
 * A CLI client usually means the window that has the client's project open.
 *
 * When no window matches, the call goes to the standalone helper instead: a
 * background process that drives its own Chrome or Edge window, registered in
 * `<home>/standalone/helper.json` rather than in `instances/`.
 *
 * Split out of mcp-server.ts so the selection rules can be unit-tested: that
 * module opens a stdio transport on import.
 */
import { execFile } from 'child_process';
import type { ExecFileException } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { homeDir, paths } from './standalone/paths';
import type { ProfileMatch } from './chrome-profiles/match';

// Follows `BROWSER_MCP_HOME`, so a test's MCP server never routes to a real VS Code window.
export const INSTANCES_DIR = path.join(homeDir(), 'instances');

export interface Instance {
	/** Present when the bridge listens on TCP. */
	port?: number;
	/** Present when the bridge listens on a unix socket / named pipe (preferred). */
	socketPath?: string;
	workspace: string;
	pid: number;
	startedAt: string;
}

export interface Endpoint {
	socketPath?: string;
	port?: number;
}

/** The standalone helper, as its `helper.json` describes it. */
export interface StandaloneInfo {
	socketPath: string;
	pid: number;
	version?: string;
}

/**
 * How the target was chosen. `fallback` is the one worth reporting: nothing
 * matched the caller's directory, so we picked a window on age alone.
 * `standalone` is the standalone helper's browser, not a VS Code window;
 * `chrome-profile` is the user's own Chrome profile, through the profiles helper.
 */
export type MatchKind = 'env' | 'process' | 'cwd' | 'fallback' | 'default' | 'standalone' | 'chrome-profile';

/**
 * Why a call went to the standalone browser: `BROWSER_MCP_MODE=standalone`,
 * the session's earlier calls went there although a VS Code window is now its
 * own (`pinned`), or no VS Code window is the session's own (`no-match`).
 */
export type StandaloneReason = 'mode' | 'pinned' | 'no-match';

export interface Resolution {
	/** Endpoints to try, in order. */
	endpoints: Endpoint[];
	match: MatchKind;
	/** The window we aimed at, when one is known. */
	instance: Instance | null;
	/** Live bridges found, whichever we picked — the ambiguity measure. */
	liveCount: number;
	cwd: string;
	/** Which browser the call goes to: a VS Code window's, the standalone helper's, or a Chrome profile's. */
	backend: 'vscode' | 'standalone' | 'chrome-profile';
	/** The helper (standalone or profiles) is not running: start it, then resolve again. `endpoints` is empty. */
	needsHelperStart: boolean;
	/** On the standalone backend: why the call goes there. */
	reason?: StandaloneReason;
	/** On the standalone backend: this session runs inside VS Code (see {@link runsUnderVscode}). */
	underVscode?: boolean;
	/** On the chrome-profile backend: the profile this session is bound to, and how it was picked. */
	profile?: { name: string; why: string };
	/** On the chrome-profile backend: the session names a profile that cannot be used. The call fails with this and contacts nothing. */
	profileError?: string;
	/** Set once a request has actually succeeded against one of the endpoints. */
	used?: Endpoint;
}

function isProcessAlive(pid: number): boolean {
	// 0 and negative pids address process groups, which "exist" whatever the file said.
	if (!(pid > 0)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Every registered instance whose extension host is still running. */
export function readInstances(dir: string = INSTANCES_DIR, alive: (pid: number) => boolean = isProcessAlive): Instance[] {
	const instances: Instance[] = [];
	try {
		for (const file of fs.readdirSync(dir)) {
			if (!file.endsWith('.json')) continue;
			try {
				const data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf-8')) as Instance;
				if (!alive(data.pid)) continue; // window is gone; its file has not been swept yet
				// Unvalidated JSON: a non-string workspace would throw in every path
				// call downstream. Keep the bridge reachable, as a window without one.
				if (typeof data.workspace !== 'string') data.workspace = '';
				instances.push(data);
			} catch {
				// Skip corrupt files
			}
		}
	} catch {
		// instances dir doesn't exist yet
	}
	return instances;
}

/**
 * The running standalone helper, or null. `helper.json` outlives a helper that
 * was killed, so it counts only while its pid is alive. Even then the pid may
 * have been reused; the caller finds that out when the socket refuses.
 */
export function readStandalone(home: string, alive: (pid: number) => boolean = isProcessAlive): StandaloneInfo | null {
	return readHelperJson(paths(home).helperJson, alive);
}

/** The running profiles helper, or null: the same rules as {@link readStandalone}, on its own `helper.json`. */
export function readProfilesHelper(home: string, alive: (pid: number) => boolean = isProcessAlive): StandaloneInfo | null {
	return readHelperJson(paths(home).profilesHelperJson, alive);
}

function readHelperJson(file: string, alive: (pid: number) => boolean): StandaloneInfo | null {
	try {
		const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<StandaloneInfo>;
		if (typeof data.socketPath !== 'string' || !data.socketPath) return null;
		if (typeof data.pid !== 'number' || !alive(data.pid)) return null;
		return { socketPath: data.socketPath, pid: data.pid, ...(typeof data.version === 'string' ? { version: data.version } : {}) };
	} catch {
		// Not started yet, or unreadable.
		return null;
	}
}

/**
 * How paths compare on this host. A parameter rather than a module constant so
 * the tests can run the Windows rules (drive letters, `\`, folded case) on any
 * OS instead of only on the one CI happens to use.
 */
export interface PathRules {
	path: path.PlatformPath;
	/** Windows and (default) macOS filesystems are case-insensitive; Linux is not. A guess — so window selection only. */
	caseInsensitive: boolean;
	/** Follow symlinks; throws when the path does not exist. */
	realpath: (p: string) => string;
}

export const NATIVE: PathRules = {
	path,
	caseInsensitive: process.platform === 'win32' || process.platform === 'darwin',
	realpath: p => fs.realpathSync.native(p),
};

/**
 * Walks a process table upward from `start`, and returns each PID on the way with
 * its creation time in ms since the epoch, when the table has one. The table
 * has one `pid ppid [created]` line per process. The walk stops at any of these:
 * - PID 1
 * - PID missing from the table
 * - PID that was already seen
 * - parent created after its child (Windows keeps a parent PID after the parent exits, so that PID can belong to an unrelated, newer process.)
 */
export function parentChain(table: string, start: number): Map<number, number | undefined> {
	const procs = new Map<number, { ppid: number; created?: number }>();
	for (const line of table.split('\n')) {
		const [pid, ppid, created] = line.trim().split(/\s+/).map(Number);
		if (Number.isInteger(pid) && Number.isInteger(ppid)) procs.set(pid, { ppid, created: Number.isFinite(created) ? created : undefined });
	}
	const chain = new Map<number, number | undefined>();
	for (let pid = start; pid > 1 && !chain.has(pid);) {
		const proc = procs.get(pid);
		if (!proc) break;
		chain.set(pid, proc.created);
		const parent = procs.get(proc.ppid);
		if (proc.created !== undefined && parent?.created !== undefined && parent.created > proc.created) break;
		pid = proc.ppid;
	}
	return chain;
}

/** Converts a `ps` elapsed time (`[[dd-]hh:]mm:ss`) to ms. */
export function elapsedMs(etime: string): number {
	const [days, clock] = etime.includes('-') ? etime.split('-') : ['0', etime];
	const seconds = clock.split(':').map(Number).reduce((total, part) => total * 60 + part, 0);
	return (Number(days) * 86_400 + seconds) * 1000;
}

// One line per process: PID, parent PID, and, when Windows reports one, the creation time in ms since the epoch.
const WINDOWS_PROCESS_TABLE = 'Get-CimInstance Win32_Process | ForEach-Object { '
	+ 'if ($_.CreationDate) { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" } '
	+ 'else { "$($_.ProcessId) $($_.ParentProcessId)" } }';

const execFileAsync = promisify(execFile);

/** Runs a command without blocking the server, and returns its stdout. */
async function run(file: string, args: string[], timeout: number): Promise<string> {
	const running = execFileAsync(file, args, { encoding: 'utf-8', timeout, windowsHide: true });
	// `execFile` leaves stdin open, and PowerShell can wait for it to close.
	running.child.stdin?.end();
	return (await running).stdout;
}

async function readAncestors(): Promise<ReadonlyMap<number, number | undefined>> {
	// Taken before the read, because the PID changes if the parent exits in the meantime.
	const parent = process.ppid;
	try {
		let table: string;
		if (process.platform === 'win32') {
			table = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_TABLE], 10_000);
		} else {
			const now = Date.now();
			table = (await run('ps', ['-A', '-o', 'pid=,ppid=,etime='], 2000))
				.split('\n')
				.map(line => {
					const [pid, ppid, etime] = line.trim().split(/\s+/);
					return etime ? `${pid} ${ppid} ${now - elapsedMs(etime)}` : line;
				})
				.join('\n');
		}
		return parentChain(table, parent);
	} catch (err) {
		// `killed` is set on a timeout, which the message does not mention.
		const { killed, message } = err as ExecFileException;
		// Stdout carries the MCP protocol, so the reason goes to stderr, which MCP clients log.
		console.error(`Could not read the process table, so routing falls back to the working directory: ${killed ? 'timed out' : message}`);
		return new Map();
	}
}

let ancestorCache: Promise<ReadonlyMap<number, number | undefined>> | undefined;

/**
 * Reads the process table once and walks it upward from this process's parent.
 * Uses Powershell for Windows; otherwise `ps`. The first call starts the read,
 * and every call returns the same promise, which never rejects.
 * @returns Each ancestor's PID with its creation time, as {@linkcode parentChain} does. Empty if the process table cannot be read.
 */
export function ancestors(): Promise<ReadonlyMap<number, number | undefined>> {
	// The chain only changes when a parent exits, and that ends this session anyway.
	return ancestorCache ??= readAncestors();
}

/** Newest `startedAt` first. */
const newestFirst = (a: Instance, b: Instance) => (b.startedAt ?? '').localeCompare(a.startedAt ?? '');

/**
 * Real path of `p`, or — for a file not written yet — of its deepest existing
 * ancestor with the rest re-appended, so `/tmp/new.md` still becomes
 * `/private/tmp/new.md` on macOS.
 */
function realpathOfExisting(p: string, rules: PathRules): string {
	const rest: string[] = [];
	for (let cur = p; ;) {
		try {
			return rules.path.join(rules.realpath(cur), ...rest);
		} catch {
			const parent = rules.path.dirname(cur);
			if (parent === cur) return p; // nothing exists, not even the root
			rest.unshift(rules.path.basename(cur));
			cur = parent;
		}
	}
}

/**
 * Canonical form for matching only — never written back or displayed. `cwd` is
 * the filesystem's real path, while VS Code stores `uri.fsPath`, which
 * lowercases the Windows drive letter — never meaningful, so it is always
 * uppercased. Resolve separators/`..` and, with `follow`, symlinks. Any other
 * case is preserved; selectInstance folds it as a fallback.
 */
function comparablePath(p: string, rules: PathRules, follow = true): string {
	let out = rules.path.resolve(p);
	if (follow) out = realpathOfExisting(out, rules);
	return rules.path.sep === '\\' ? out.replace(/^[a-z](?=:)/, c => c.toUpperCase()) : out;
}

/** True when `ws` is `target` itself or a parent of it, on a path boundary. */
function onPathBoundary(target: string, ws: string, sep: string): boolean {
	// A root (`/`, `C:\`) keeps its separator, so it is already the prefix.
	return target === ws || target.startsWith(ws.endsWith(sep) ? ws : ws + sep);
}

/**
 * Whether `target` lies inside `workspace` — the outputPath / download-path
 * scope check — so a path built from the caller's cwd is not rejected for a
 * drive letter's case or a symlinked workspace. Accepted when inside either as
 * given or with symlinks resolved. Unlike window selection, this never guesses
 * at case beyond the drive letter: a wrong guess here would write outside the
 * workspace on a case-sensitive volume, not merely pick the wrong window. A
 * case variant of an *existing* folder on a case-insensitive volume still
 * passes, because realpath returns its on-disk spelling — same folder, so
 * that is correct; only components that do not exist yet are compared as-is.
 */
export function isInsideWorkspace(target: string, workspace: string, rules: PathRules = NATIVE): boolean {
	return [false, true].some(follow =>
		onPathBoundary(comparablePath(target, rules, follow), comparablePath(workspace, rules, follow), rules.path.sep));
}

/**
 * Whether `inner` is `outer` itself or lies inside it, on a path boundary —
 * the comparison selectInstance makes: exact first, then (on a case-insensitive
 * host) with case folded. Symlinks are followed where the path exists.
 */
export function containsPath(outer: string, inner: string, rules: PathRules = NATIVE): boolean {
	const sep = rules.path.sep;
	const o = comparablePath(outer, rules);
	const i = comparablePath(inner, rules);
	if (onPathBoundary(i, o, sep)) return true;
	return rules.caseInsensitive && onPathBoundary(i.toLowerCase(), o.toLowerCase(), sep);
}

/**
 * The part of `inner` below `outer`, compared as {@link containsPath} compares
 * (symlinks followed, case folded on a case-insensitive host): `''` for
 * `outer` itself, null when `inner` is not inside it. Never starts with `..`:
 * a symlinked or differently-cased `outer` cannot make it reach above `outer`.
 */
export function pathBelow(outer: string, inner: string, rules: PathRules = NATIVE): string | null {
	const sep = rules.path.sep;
	const o = comparablePath(outer, rules);
	const i = comparablePath(inner, rules);
	let rest: string;
	if (onPathBoundary(i, o, sep)) {
		rest = i.slice(o.length);
	} else if (rules.caseInsensitive && onPathBoundary(i.toLowerCase(), o.toLowerCase(), sep)) {
		// Keep the inner path's own spelling, unless folding changed a length.
		rest = o.toLowerCase().length === o.length && i.toLowerCase().length === i.length ? i.slice(o.length) : i.toLowerCase().slice(o.length);
	} else {
		return null;
	}
	const parts = rest.split(sep).filter(Boolean);
	if (parts[0] === '..' || rules.path.isAbsolute(rest.replace(/^[\\/]+/, ''))) return null;
	return parts.join(sep);
}

/**
 * Pick the window a caller in `cwd` most likely means: the deepest registered
 * workspace containing it. Failing that, the most recently started window —
 * which is what makes a session started outside any open workspace work at
 * all, and what quietly drives an unrelated browser when several are open.
 * The `match` is returned so callers can say which of the two happened.
 */
export function selectInstance(instances: Instance[], cwd: string, rules: PathRules = NATIVE): { instance: Instance | null; match: 'cwd' | 'fallback' | 'default' } {
	const target = comparablePath(cwd, rules);
	// Deepest workspace first so a nested one wins; newest first breaks a tie so
	// two windows on the same workspace resolve identically per call, instead of
	// following readdir order. Instance files are unvalidated JSON: a non-string
	// workspace is skipped rather than allowed to throw out of every call.
	const ranked = instances
		.filter(i => typeof i.workspace === 'string' && i.workspace)
		.map(i => ({ inst: i, ws: comparablePath(i.workspace, rules) }))
		.sort((a, b) => (b.ws.length - a.ws.length) || newestFirst(a.inst, b.inst));
	// Exact match first (deepest, then newest). Folding case is a fallback, so a
	// case-sensitive volume whose directories differ only by case is not forced
	// into a case-insensitive false positive while an exact match exists.
	// Match on a path boundary: /foo/bar must not match /foo/bar-baz.
	for (const fold of rules.caseInsensitive ? [false, true] : [false]) {
		const t = fold ? target.toLowerCase() : target;
		for (const { inst, ws } of ranked) {
			if (onPathBoundary(t, fold ? ws.toLowerCase() : ws, rules.path.sep)) return { instance: inst, match: 'cwd' };
		}
	}
	const byAge = [...instances].sort(newestFirst);
	if (byAge.length > 0) return { instance: byAge[0], match: 'fallback' };
	return { instance: null, match: 'default' };
}

/** Rejects an instance file left over from an earlier process with the same PID. */
function writtenAfterStart(instance: Instance, created: number | undefined): boolean {
	// An unknown creation time passes. Using 2s of slack to cover the 1s resolution of `ps`.
	return created === undefined || Date.parse(instance.startedAt) >= created - 2000;
}

type Backend = Resolution['backend'];

/** `BROWSER_MCP_MODE`, when it names a backend. */
function forcedBackend(value: string | undefined): Backend | null {
	const mode = value?.trim().toLowerCase();
	return mode === 'standalone' || mode === 'vscode' ? mode : null;
}

/**
 * Whether this MCP server runs inside VS Code: started by its extension host
 * (`VSCODE_PID`, `VSCODE_IPC_HOOK_CLI`) or from its terminal (`TERM_PROGRAM`).
 * Forks of VS Code set the same variables.
 */
export function runsUnderVscode(env: Record<string, string | undefined>): boolean {
	return env.TERM_PROGRAM === 'vscode' || !!env.VSCODE_PID || !!env.VSCODE_IPC_HOOK_CLI;
}

/**
 * Whether a successful request to `urlPath` pins the session to its browser.
 * `/status` alone does not: an agent checking the bridge first must not keep
 * a session on the standalone browser while a VS Code window is starting.
 */
export function pinsSession(urlPath: string): boolean {
	return urlPath.split('?')[0] !== '/status';
}

/**
 * The profile target: the profiles helper's endpoint (or none yet, when it has
 * to be started first), or a `profileError` with no endpoint at all.
 */
function profileTarget(
	chromeProfile: { match: ProfileMatch; helper: StandaloneInfo | null },
	instances: Instance[],
	cwd: string,
	underVscode: boolean,
): Resolution {
	const { match, helper } = chromeProfile;
	const base = { match: 'chrome-profile', instance: null, liveCount: instances.length, cwd, backend: 'chrome-profile', underVscode } as const;
	if (match.kind === 'error') return { ...base, endpoints: [], needsHelperStart: false, profileError: match.error };
	if (match.kind === 'match') {
		return { ...base, endpoints: helper ? [{ socketPath: helper.socketPath }] : [], needsHelperStart: !helper, profile: { name: match.profile, why: match.why } };
	}
	throw new Error('profileTarget needs a profile match');
}

/** The standalone helper's endpoint, or none yet when it has to be started first. */
function standaloneTarget(
	standalone: StandaloneInfo | null | undefined,
	instances: Instance[],
	cwd: string,
	reason: StandaloneReason,
	underVscode: boolean,
): Resolution {
	return {
		endpoints: standalone ? [{ socketPath: standalone.socketPath }] : [],
		match: 'standalone',
		instance: null,
		liveCount: instances.length,
		cwd,
		backend: 'standalone',
		needsHelperStart: !standalone,
		reason,
		underVscode,
	};
}

/**
 * Resolve how to reach the bridge, and record how that choice was made.
 * The target is chosen in this order:
 * 1. an endpoint pinned via `BROWSER_BRIDGE_SOCKET` / `BROWSER_BRIDGE_PORT`;
 *    except that the pin the extension hands VS Code-hosted clients (marked
 *    `BROWSER_BRIDGE_PIN_SOURCE=vscode`) gives way to 2b, and to a session
 *    already on its profile, unless `BROWSER_MCP_MODE` is set
 * 2. the backend `BROWSER_MCP_MODE` names, or else the one this session already
 *    used (`opts.pinned`): `standalone` goes to the helper; `vscode` keeps the
 *    VS Code rules, 3, 4, 6 and 7; `chrome-profile` goes to the profile
 *    (`opts.chromeProfile`)
 * 2b. an unpinned session whose `opts.chromeProfile.match` names a profile goes
 *    to that profile's helper (or carries the `profileError`), before any window
 * 3. the window whose extension host started this server
 * 4. the window whose workspace contains `cwd`
 * 5. the standalone helper, which `opts.standalone` describes when it runs
 *
 * And on the `vscode` backend, in place of 5:
 * 6. the newest window
 * 7. the default port
 *
 * A caller that passes no `opts` predates the standalone helper, so it gets the
 * VS Code rules unless `BROWSER_MCP_MODE` says otherwise.
 *
 * A unix socket / named pipe is preferred (no listening port at all); TCP
 * remains for instances that could not create one, and for the explicit
 * BROWSER_BRIDGE_PORT override.
 *
 * Re-resolved on every call. Caching was unsafe: VS Code windows shift ports
 * and socket paths on reload, so a cached endpoint can silently route calls to
 * the wrong workspace's bridge. Reading the instances dir costs ~1ms.
 */
export function resolveTarget(
	env: Record<string, string | undefined>,
	cwd: string,
	instances: Instance[],
	ancestors: ReadonlyMap<number, number | undefined> = new Map(),
	defaultPort = 3788,
	opts?: { standalone?: StandaloneInfo | null; pinned?: Backend | null; underVscode?: boolean; chromeProfile?: { match: ProfileMatch; helper: StandaloneInfo | null } },
): Resolution {
	const onVscode = { liveCount: instances.length, cwd, backend: 'vscode', needsHelperStart: false } as const;
	const forced = forcedBackend(env.BROWSER_MCP_MODE);
	const chromeProfile = opts?.chromeProfile;
	// The extension's own pin (VS Code's MCP registry) names the window, not a choice the user made:
	// a client's profile wins over it, as it wins over the window that has the client's repo open.
	const profileBeatsPin = env.BROWSER_BRIDGE_PIN_SOURCE === 'vscode' && !forced && (
		opts?.pinned === 'chrome-profile' || (!opts?.pinned && !!chromeProfile && chromeProfile.match.kind !== 'none'));
	// 1. Env override takes priority (VS Code-hosted clients, manual config,
	// cross-boundary setups where the MCP server and extension host do not
	// share a filesystem). Socket first, matching the socket-preferred policy
	// everywhere else. The instance is looked up anyway: it names the window,
	// and workspace-scoped paths must resolve against the window we talk to.
	const envSocket = profileBeatsPin ? undefined : env.BROWSER_BRIDGE_SOCKET;
	if (envSocket) {
		const pinned = instances.find(i => i.socketPath === envSocket) ?? null;
		return { endpoints: [{ socketPath: envSocket }], match: 'env', instance: pinned, ...onVscode };
	}
	const envPort = Number(env.BROWSER_BRIDGE_PORT);
	if (!profileBeatsPin && env.BROWSER_BRIDGE_PORT && Number.isFinite(envPort) && envPort > 0) {
		const pinned = instances.find(i => i.port === envPort) ?? null;
		return { endpoints: [{ port: envPort }], match: 'env', instance: pinned, ...onVscode };
	}

	// 2. A backend the environment forces, else the one this session stuck to.
	const backend = forced ?? (opts ? opts.pinned ?? null : 'vscode');
	const underVscode = opts?.underVscode ?? false;
	if (forced === 'standalone') return standaloneTarget(opts?.standalone, instances, cwd, 'mode', underVscode);
	// A client session goes to its Chrome profile before any window. A session pinned
	// elsewhere does not switch, and a forced backend (above) wins.
	if (!forced && opts?.pinned === 'chrome-profile') {
		// The session never leaves its profile: with no usable match it fails, never goes to another browser.
		const usable = chromeProfile && chromeProfile.match.kind !== 'none' ? chromeProfile : null;
		return profileTarget(usable ?? { match: { kind: 'error', error: 'This session was working in a Chrome profile, but that profile can no longer be determined. Restart the session to pick a browser again.' }, helper: null }, instances, cwd, underVscode);
	}
	if (!forced && chromeProfile && chromeProfile.match.kind !== 'none' && !opts?.pinned) {
		return profileTarget(chromeProfile, instances, cwd, underVscode);
	}

	// 3. The window whose extension host started this server.
	const own = instances
		.filter(i => ancestors.has(i.pid) && writtenAfterStart(i, ancestors.get(i.pid)))
		.sort(newestFirst)[0];
	// 4. The window whose workspace contains `cwd`; 6. else the newest window.
	const { instance, match }: { instance: Instance | null; match: MatchKind } = own
		? { instance: own, match: 'process' }
		: selectInstance(instances, cwd);
	const ownWindow = match !== 'fallback' && match !== 'default';
	// A pinned session stays on the standalone browser. It is the pin that keeps
	// it off VS Code's only when a window is the session's own; otherwise no window would be.
	if (backend === 'standalone') {
		return standaloneTarget(opts?.standalone, instances, cwd, ownWindow ? 'pinned' : 'no-match', underVscode);
	}
	// 5. No window is the caller's own: the standalone browser, unless this session is on VS Code.
	if (backend !== 'vscode' && !ownWindow) {
		return standaloneTarget(opts?.standalone, instances, cwd, 'no-match', underVscode);
	}
	if (instance) {
		// A discovered instance is authoritative: try exactly what it published
		// and let a failure surface. Appending the default port here would let a
		// transient socket error silently reroute to whatever listens on 3788,
		// which in a multi-window setup is a *different workspace's* bridge.
		// Driving the wrong window without knowing is worse than failing.
		const endpoints: Endpoint[] = [];
		if (instance.socketPath) endpoints.push({ socketPath: instance.socketPath });
		if (instance.port) endpoints.push({ port: instance.port });
		if (endpoints.length) return { endpoints, match, instance, ...onVscode };
	}
	// 7. Nothing discovered: fall back to the lowest port the extension binds, which
	// also covers the version-skew case where an older extension is on TCP and
	// never wrote a socket path.
	return { endpoints: [{ port: defaultPort }], match: 'default', instance: null, ...onVscode };
}

/** Human-readable form of an endpoint, for status output. */
export function describeEndpoint(endpoint: Endpoint | undefined): string | null {
	if (!endpoint) return null;
	if (endpoint.socketPath) return endpoint.socketPath;
	return endpoint.port != null ? `127.0.0.1:${endpoint.port}` : null;
}

/**
 * The line an agent needs when a call landed in a window the user is not
 * looking at. Only fires when the choice was actually ambiguous: with a single
 * bridge running, the age fallback is the normal case for a session started
 * outside a workspace, not an accident worth narrating.
 */
export function foreignWindowNote(resolution: Resolution | null): string | null {
	if (!resolution || resolution.match !== 'fallback') return null;
	if (resolution.liveCount < 2 || !resolution.instance) return null;
	return `Bridge note: no VS Code window is registered for this session's directory (${resolution.cwd}), `
		+ `so the call went to the window for ${resolution.instance.workspace} — the most recently started of `
		+ `${resolution.liveCount} windows running the bridge. Any tab it opens is in that window, not the one `
		+ `the user is looking at. Say so instead of reporting a plain success. Opening ${resolution.cwd} in a `
		+ `VS Code window with the extension active routes later calls there.`;
}

const NOT_PLAIN_SUCCESS = 'Say so instead of reporting a plain success.';

/**
 * The line an agent needs when a call went to the standalone browser while
 * the user may be expecting VS Code's: VS Code windows run the bridge, or this
 * session runs inside VS Code, whose bridge has not registered. Worded by why
 * the call went there. Outside VS Code with no window running a bridge, the
 * standalone browser is the only browser, and there is nothing to explain.
 */
export function standaloneNote(resolution: Resolution | null): string | null {
	if (!resolution || resolution.backend !== 'standalone') return null;
	if (resolution.liveCount === 0 && !resolution.underVscode) return null;
	const instead = 'instead of VS Code\'s built-in browser.';
	if (resolution.reason === 'mode') {
		return `Bridge note: BROWSER_MCP_MODE=standalone is set, so the call went to the standalone browser window ${instead} ${NOT_PLAIN_SUCCESS}`;
	}
	if (resolution.liveCount === 0) {
		return 'Bridge note: this session runs inside VS Code, but no VS Code window has the bridge active (it may still be starting, or be stopped or failed), '
			+ `so the call went to the standalone browser window ${instead} ${NOT_PLAIN_SUCCESS} `
			+ 'Once a call has driven the standalone browser, this session stays on it; restart the session after the bridge is running to use VS Code\'s browser.';
	}
	if (resolution.reason === 'pinned') {
		return 'Bridge note: this session\'s first call went to the standalone browser window, and the session stays on it rather than switching browsers mid-task, '
			+ `so this call went there too ${instead} ${NOT_PLAIN_SUCCESS} Restarting the session lets it use VS Code's browser.`;
	}
	return `Bridge note: no VS Code window is registered for this session's directory (${resolution.cwd}), `
		+ `so the call went to the standalone browser window ${instead} ${NOT_PLAIN_SUCCESS}`;
}

/**
 * The line an agent needs when a call went to the user's Chrome profile: which
 * profile, and why that one. Shown once per session, on the first success.
 */
export function profileNote(resolution: Resolution | null): string | null {
	if (!resolution || resolution.backend !== 'chrome-profile' || !resolution.profile) return null;
	const { name, why } = resolution.profile;
	return `Bridge note: Working in your Chrome profile '${name}' (tabs open in that window). Picked by ${why}. `
		+ 'If that is the wrong profile, add a "folders" entry under "chromeProfiles" in ~/.browser-bridge-mcp/config.json.';
}

/**
 * After the profiles helper was started (or restarted) for a call that
 * resolved to a Chrome profile, the call is resolved again. It goes ahead only
 * if it still goes to the same profile, now with an endpoint: a chrome-profile
 * call is never routed elsewhere. The message to fail with, or null.
 */
export function profileRecheck(first: Resolution, again: Resolution): string | null {
	if (again.profileError) return again.profileError;
	if (again.backend !== 'chrome-profile' || again.profile?.name !== first.profile?.name || again.endpoints.length === 0) {
		return 'The Chrome profile for this session could not be settled while the profiles helper started (Chrome\'s profiles or the config changed). Ask again.';
	}
	return null;
}

/**
 * A chrome-profile call that failed in transport. One that ran past the
 * request timeout is Chrome being slow (an asleep or busy tab), not a broken
 * helper. The call may still take effect, so never say to just send it again:
 * a click or a script would happen twice.
 */
export function profilesHelperFailure(detail: string, timedOut: boolean, logPath: string, stopCommand: string, timeoutMs: number): string {
	if (timedOut) {
		return `Chrome took longer than ${timeoutMs / 1000} s to answer (a tab in the profile may be asleep or busy). The call may still finish in Chrome, but its answer is lost: check where the page stands before you repeat it.`;
	}
	return `the Chrome profiles helper is not reachable (${detail}). See ${logPath}. If it keeps failing, stop it with ${stopCommand} (Chrome stays open); the next call starts a new one.`;
}

/**
 * What `browser_status` says when the running helper is another build than
 * this MCP server: it keeps serving the old code until it exits. Null when
 * they match, or the helper does not say.
 */
export function helperVersionWarning(serverVersion: string, helperVersion: string | undefined, stopCommand: string): string | null {
	if (!helperVersion || helperVersion === serverVersion) return null;
	return `The standalone helper that is running is version ${helperVersion}, but this MCP server is version ${serverVersion}. `
		+ `The helper keeps running the old build until it exits: stop it with ${stopCommand}, and the next call starts the current one. `
		+ 'Stopping it closes its browser window.';
}
