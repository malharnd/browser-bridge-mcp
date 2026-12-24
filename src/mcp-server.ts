import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import * as z from 'zod';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import * as crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
	ancestors, describeEndpoint, foreignWindowNote, helperVersionWarning, isInsideWorkspace, pinsSession, profileNote, profileRecheck,
	profilesHelperFailure, readInstances, readProfilesHelper, readStandalone, resolveTarget, runsUnderVscode, standaloneNote,
} from './instances';
import { EVAL_WAIT_MS, MAX_EVAL_WAIT_MS, MIN_EVAL_WAIT_MS } from './late-results';
import type { Resolution, StandaloneInfo } from './instances';
import { defaultDownloadPath, outputRoot } from './output-root';
import { findBrowser, missingBrowserMessage } from './standalone/browser-path';
import { homeDir, paths } from './standalone/paths';
import { readChromeProfilesConfig } from './chrome-profiles/config';
import { chromeUserDataDir, readProfiles } from './chrome-profiles/chrome-data';
import { matchProfile } from './chrome-profiles/match';
import type { ProfileMatch } from './chrome-profiles/match';
import { encodeProfileHeader, PROFILE_HEADER } from './chrome-profiles/header';
import { enableProfiles, helpText, invocation, parseCli, profilesText } from './cli';
import { describeImage, type ImageInfo } from './capture';
import { CONSOLE_GROUPS, CONSOLE_LEVELS } from './log-filters';
import { toolAnnotations } from './tool-labels';

// Replaced at build time by esbuild's `define` (see esbuild.js). Keeps
// package.json as the single source of truth for the version string.
declare const __PKG_VERSION__: string;

/**
 * One id per MCP server process, generated once at startup and sent as
 * `X-Bridge-Client` on every bridge request. This is what lets the bridge
 * tell this Claude Code session's tabId-less calls apart from another
 * session's — without it, every session looks identical to the bridge and
 * they fight over one global "active tab" pointer (see `src/clients.ts` on
 * the extension side).
 */
const CLIENT_ID = 'client-' + crypto.randomBytes(6).toString('hex');

/**
 * Sent with `X-Bridge-Client`. The standalone helper keeps running while a
 * client's process is alive, and exits once none is and its browser is closed.
 */
const CLIENT_HEADERS = { 'X-Bridge-Client': CLIENT_ID, 'X-Bridge-Client-Pid': String(process.pid) };

/** Where the standalone helper keeps its state: `~/.browser-bridge-mcp`, or `BROWSER_MCP_HOME` in tests. */
const HOME = homeDir();

const HELPER_LOG = path.join(paths(HOME).logs, 'helper.log');

const PROFILES_LOG = paths(HOME).profilesLog;

/** This file: `dist/mcp-server.mjs` in the repo, or the npm package's copy of it. */
const SERVER_PATH = fileURLToPath(import.meta.url);

/** The standalone helper, beside this file in the build. */
const HELPER_PATH = path.join(path.dirname(SERVER_PATH), 'helper.mjs');

/** How the user runs this server from a shell: `npx -y <package>` for an npm install, else `node "<path>"`. */
const RUN = invocation(SERVER_PATH);

/** How the user stops the standalone helper; messages that send them there give it in full. */
const HELPER_STOP = `${RUN} --stop`;

/** How the user stops the profiles helper; Chrome stays open. */
const PROFILES_HELPER_STOP = `${RUN} --chrome-profiles --stop`;

/** This server runs inside VS Code (its terminal, or a VS Code extension started it), whether or not a window's bridge is registered. */
const UNDER_VSCODE = runsUnderVscode(process.env);

/**
 * The backend this session's first successful request went to, `/status`
 * aside (see `pinsSession`). Later calls stay on it: switching browsers
 * mid-session would quietly leave the agent's tabs, and the user's logins,
 * behind in the other one.
 */
let pinned: Resolution['backend'] | null = null;

/** The profile a session pinned to `chrome-profile` is bound to: it never changes profile. */
let pinnedProfile: { name: string; why: string } | null = null;

/** The folder this session works in, for matching a Chrome profile: the first MCP root, else the working directory. Fixed on first use. */
let sessionFolder: string | undefined;

/**
 * Which Chrome profile this session belongs to. Read on every call, so a config
 * edit applies to the next session's first call; a session already on a profile
 * keeps it.
 */
async function profileMatch(): Promise<ProfileMatch> {
	if (pinned === 'chrome-profile' && pinnedProfile) {
		return { kind: 'match', profile: pinnedProfile.name, folder: '', why: pinnedProfile.why };
	}
	const config = readChromeProfilesConfig(HOME);
	const named = (process.env.BROWSER_MCP_PROFILE ?? '').trim() !== '';
	if (!config.enabled && !named) return { kind: 'none' };
	if (!named) sessionFolder ??= (await clientRoots())[0] ?? process.cwd();
	return matchProfile({
		env: process.env,
		sessionFolder: sessionFolder ?? process.cwd(),
		osHome: os.homedir(),
		config,
		profiles: readProfiles(chromeUserDataDir(process.env, process.platform, os.homedir())),
	});
}

/**
 * Which browser this process talks to, and how that was decided. See
 * `instances.ts` — the rules live there so they can be unit-tested.
 */
async function resolveBridge(): Promise<Resolution> {
	// Awaited first, so that the instances are not outdated by the time they are used.
	const chain = await ancestors();
	const match = await profileMatch();
	return resolveTarget(process.env, process.cwd(), readInstances(), chain, undefined, {
		standalone: readStandalone(HOME), pinned, underVscode: UNDER_VSCODE, chromeProfile: { match, helper: readProfilesHelper(HOME) },
	});
}

/**
 * The resolution behind the most recent bridge request, so tool handlers can
 * report where a call actually went without re-reading the instances dir and
 * risking a different answer than the one the request used.
 */
let lastResolution: Resolution | null = null;

/** A failure whose message is the whole explanation, so `bridgeFetch` passes it on as it is. */
class SetupError extends Error {}

const HELPER_START_TIMEOUT_MS = 10_000;
const HELPER_POLL_MS = 200;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The starts in progress, so this session's concurrent calls share one each. */
let helperStart: Promise<void> | null = null;
let profilesHelperStart: Promise<void> | null = null;

/**
 * Spawn a helper (`helper.mjs`, beside this file) and wait for it to register.
 * Another app starting one at the same moment is fine: the helper's lock lets
 * only one run, and both see its registration. A helper that cannot run (or
 * exits before it registers) fails the call at once, with the cause, rather
 * than after the whole start wait.
 * @param o.read Reads the helper's registration.
 * @param o.precheck A setup failure to report before spawning, or null.
 * @param o.stale A registration whose socket refused the connection. Its pid is
 * alive but no longer the helper's, so only another pid counts as started.
 */
async function startDetachedHelper(o: {
	args: string[];
	read: () => StandaloneInfo | null;
	missing: string;
	failure: (what: string) => string;
	precheck?: () => string | null;
	stale: StandaloneInfo | null;
}): Promise<void> {
	if (!fs.existsSync(HELPER_PATH)) throw new SetupError(o.missing);
	const problem = o.precheck?.();
	if (problem) throw new SetupError(problem);
	// None of this server's stdio: stdout carries the MCP protocol. Nor its
	// working directory, which Windows would keep from being deleted.
	const child = spawn(process.execPath, [HELPER_PATH, ...o.args], { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir() });
	// Exit code 0 before registering is a helper that found another one running; keep waiting for that one.
	let failed: string | null = null;
	child.on('error', err => { failed = `could not be started (${err.message})`; });
	child.on('exit', (code, signal) => {
		if (code !== 0) failed = code === null ? `was ended by ${signal ?? 'a signal'}` : `exited with code ${code}`;
	});
	child.unref();
	const deadline = Date.now() + HELPER_START_TIMEOUT_MS;
	for (;;) {
		const info = o.read();
		if (info && info.pid !== o.stale?.pid) return;
		if (failed) throw new SetupError(o.failure(failed));
		if (Date.now() >= deadline) throw new Error(`it did not start within ${HELPER_START_TIMEOUT_MS / 1000} s`);
		await sleep(HELPER_POLL_MS);
	}
}

/** Start the standalone helper and wait for it to register in `helper.json`. */
function startHelper(stale: StandaloneInfo | null): Promise<void> {
	helperStart ??= startDetachedHelper({
		args: [],
		read: () => readStandalone(HOME),
		missing: `The standalone browser helper (helper.mjs) is not next to this MCP server (${path.dirname(HELPER_PATH)}). Point your app at the repo build: node "<repo>/dist/mcp-server.mjs".`,
		// The helper looks the same way, with the same environment, and would only log this.
		precheck: () => findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA)
			? null
			: `Could not start the standalone browser: ${missingBrowserMessage(process.env)} Set it in the "env" of this MCP server's entry in your app's MCP configuration.`,
		failure: what => `The standalone browser helper ${what} before it was ready. See ${HELPER_LOG}.`,
		stale,
	}).finally(() => { helperStart = null; });
	return helperStart;
}

/** Start the profiles helper (`--chrome-profiles`). No browser to look for: it drives the user's own, already-running Chrome. */
function startProfilesHelper(stale: StandaloneInfo | null): Promise<void> {
	profilesHelperStart ??= startDetachedHelper({
		args: ['--chrome-profiles'],
		read: () => readProfilesHelper(HOME),
		missing: `The Chrome profiles helper (helper.mjs) is not next to this MCP server (${path.dirname(HELPER_PATH)}). Point your app at the repo build: node "<repo>/dist/mcp-server.mjs".`,
		failure: what => `The Chrome profiles helper ${what} before it was ready. See ${PROFILES_LOG}.`,
		stale,
	}).finally(() => { profilesHelperStart = null; });
	return profilesHelperStart;
}

/**
 * Nothing took the request: no named pipe or socket file (ENOENT), a closed
 * port, or a pipe whose process has just died (EPIPE: Windows tears the pipe
 * down a moment after the process is gone, and the request could not be
 * written). Safe to retry, unlike a connection dropped after the request went out.
 */
function refused(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	return code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE';
}

/**
 * Node's `fetch` cannot address a unix socket without a custom undici
 * dispatcher, so go through `http.request`, which speaks both transports with
 * the same call shape.
 */
const REQUEST_TIMEOUT_MS = 30000;

/** A request that got no answer within {@link REQUEST_TIMEOUT_MS}. */
class RequestTimeout extends Error {}

/** The profiles helper serves only sessions bound to a profile: it says which, on every request. */
const profileHeaders = (profile: string | undefined): Record<string, string> => profile ? { [PROFILE_HEADER]: encodeProfileHeader(profile) } : {};

function requestOne(endpoint: { socketPath?: string; port?: number }, urlPath: string, method: string, body?: string, profile?: string, timeout = REQUEST_TIMEOUT_MS): Promise<string> {
	// Sent on every request, body or not: reads need it too, so the bridge can
	// tell this session's tabId-less GETs apart from another session's.
	const headers: http.OutgoingHttpHeaders = { ...CLIENT_HEADERS, ...profileHeaders(profile) };
	if (body) {
		headers['Content-Type'] = 'application/json';
		headers['Content-Length'] = Buffer.byteLength(body);
	}
	// A connection of its own (no keep-alive pool): on a Windows pipe, a pooled
	// connection to a bridge that has since died fails as `socket hang up`, as
	// if the request had been lost midway, instead of `ENOENT`, nothing listening.
	const options: http.RequestOptions = endpoint.socketPath
		? { socketPath: endpoint.socketPath, path: urlPath, method, timeout, headers, agent: false }
		: { host: '127.0.0.1', port: endpoint.port, path: urlPath, method, timeout, headers, agent: false };
	return new Promise((resolve, reject) => {
		const req = http.request(options, res => {
			let data = '';
			res.setEncoding('utf-8');
			res.on('data', chunk => data += chunk);
			res.on('error', reject); // response socket destroyed mid-body: don't hang
			res.on('end', () => {
				// Surface HTTP errors instead of feeding an error page to JSON.parse.
				const status = res.statusCode ?? 0;
				if (status >= 400) { reject(new Error(`bridge returned HTTP ${status}`)); return; }
				resolve(data);
			});
		});
		// A wedged listener that accepts but never responds must not hang forever.
		req.on('timeout', () => req.destroy(new RequestTimeout('bridge request timed out')));
		req.on('error', reject);
		if (body) req.write(body);
		req.end();
	});
}

/**
 * Try each of the target's endpoints in order; report the first success,
 * which also pins the session to its backend unless it was `/status`.
 */
async function sendTo(target: Resolution, urlPath: string, method: string, body?: string, timeout?: number): Promise<string> {
	let lastError: unknown;
	lastResolution = target;
	for (const endpoint of target.endpoints) {
		try {
			const response = await requestOne(endpoint, urlPath, method, body, target.profile?.name, timeout);
			lastResolution = { ...target, used: endpoint };
			if (pinsSession(urlPath)) {
				pinned = target.backend;
				if (target.profile) pinnedProfile = target.profile;
			}
			return response;
		} catch (err) {
			lastError = err;
		}
	}
	throw lastError ?? new Error('No reachable bridge endpoint');
}

/** Send to the resolved target, starting the standalone helper first when it is not running. */
async function httpRequest(urlPath: string, method: string, body?: string, timeout?: number): Promise<string> {
	let target = await resolveBridge();
	lastResolution = target;
	// A profile that cannot be used fails the call, whatever else could answer it.
	if (target.profileError) throw new SetupError(target.profileError);
	if (target.needsHelperStart) {
		const first = target;
		await (target.backend === 'chrome-profile' ? startProfilesHelper(null) : startHelper(null));
		target = await resolveBridge();
		// Still the same profile, now reachable: a chrome-profile call never goes to another browser.
		const moved = first.backend === 'chrome-profile' ? profileRecheck(first, target) : null;
		if (moved) throw new SetupError(moved);
	}
	try {
		return await sendTo(target, urlPath, method, body, timeout);
	} catch (err) {
		if (target.backend === 'chrome-profile' && refused(err)) {
			// A stale registration, as for the standalone helper: start one and retry once, on the same profile.
			await startProfilesHelper(readProfilesHelper(HOME));
			const retry = await resolveBridge();
			const moved = profileRecheck(target, retry);
			if (moved) throw new SetupError(moved);
			return await sendTo(retry, urlPath, method, body, timeout);
		}
		if (target.backend !== 'standalone' || !refused(err)) throw err;
		// `helper.json` named a live pid, but nothing listens: the helper was
		// killed and its pid reused, or it is exiting. Start one and retry once.
		// Still the standalone browser, so not a switch.
		await startHelper(readStandalone(HOME));
		return await sendTo(await resolveBridge(), urlPath, method, body, timeout);
	}
}

const BACKEND_NAMES: Record<Resolution['backend'], string> = { vscode: 'VS Code', standalone: 'standalone', 'chrome-profile': 'Chrome profile' };

async function bridgeFetch(urlPath: string, init?: { method?: string; body?: string; timeout?: number }): Promise<{ ok: boolean; data?: unknown; error?: string; image?: ImageInfo }> {
	// Before the request, which pins the session when it is the first to succeed.
	const stuckTo = pinned;
	try {
		const text = await httpRequest(urlPath, init?.method ?? 'GET', init?.body, init?.timeout);
		const parsed = JSON.parse(text) as { ok: boolean; data?: unknown; error?: string; image?: ImageInfo; notice?: unknown };
		if (typeof parsed.notice === 'string' && parsed.notice) pendingNotices.push(parsed.notice);
		return parsed;
	} catch (err) {
		if (err instanceof SetupError) return { ok: false, error: err.message };
		const detail = err instanceof Error ? err.message : String(err);
		// A helper that hangs keeps failing every call until it is stopped: say how.
		// Never VS Code or the standalone browser: say what is wrong with the profiles helper.
		if (lastResolution?.backend === 'chrome-profile') {
			return { ok: false, error: profilesHelperFailure(detail, err instanceof RequestTimeout, PROFILES_LOG, PROFILES_HELPER_STOP, init?.timeout ?? REQUEST_TIMEOUT_MS) };
		}
		const recover = `See ${HELPER_LOG}. If it keeps failing, stop the helper with ${HELPER_STOP} (this closes its browser window); the next call starts a new one.`;
		if (stuckTo) {
			const stuck = `The ${BACKEND_NAMES[stuckTo]} browser this session was using is no longer reachable (${detail}). This session stays on it rather than switching browsers silently; restart the session to pick a browser again.`;
			return { ok: false, error: stuckTo === 'standalone' ? `${stuck} ${recover}` : stuck };
		}
		if (lastResolution?.backend === 'standalone') {
			return { ok: false, error: `the standalone browser helper is not reachable (${detail}). ${recover}` };
		}
		return { ok: false, error: `Browser Bridge MCP is not reachable (${detail}). Make sure VS Code is running with the extension active.` };
	}
}

async function bridgePost(urlPath: string, body: Record<string, unknown>, timeout?: number) {
	return bridgeFetch(urlPath, { method: 'POST', body: JSON.stringify(body), timeout });
}

/**
 * What the bridge said this session had not been told yet (a tab its page
 * opened joined the session). Said at the top of the tool result it came
 * with, whatever the tool, error or not.
 */
const pendingNotices: string[] = [];

/** A note is a content block of its own, but some clients join the blocks: a blank line keeps it apart from the JSON after it. */
const asNote = (text: string) => `${text}\n\n`;

function withPendingNotices<R extends { content: unknown[] }>(result: R): R {
	if (pendingNotices.length === 0) return result;
	const notes = pendingNotices.splice(0).map(text => ({ type: 'text' as const, text: asNote(`Bridge note: ${text}`) }));
	return { ...result, content: [...notes, ...result.content] };
}

/** The profile note goes with the first successful result of the session, once. */
let profileNoteShown = false;

function toMcpResult(result: { ok: boolean; data?: unknown; error?: string }) {
	if (!result.ok) {
		return {
			content: [{ type: 'text' as const, text: `Error: ${result.error}` }],
			isError: true,
		};
	}
	const note = profileNoteShown ? null : profileNote(lastResolution);
	if (note) profileNoteShown = true;
	// `JSON.stringify(undefined)` returns undefined, not a string, and a content
	// block with `text: undefined` fails the client's result schema — the whole
	// call comes back as a protocol error instead of a result. `browser_eval` hits
	// this on any expression that evaluates to undefined, which is most of the
	// ones an agent runs for effect rather than value.
	const text = typeof result.data === 'string'
		? result.data
		: result.data === undefined ? 'undefined' : JSON.stringify(result.data, null, 2);
	return { content: [...(note ? [{ type: 'text' as const, text: asNote(note) }] : []), { type: 'text' as const, text }] };
}

interface McpToolResult {
	// The SDK's result type is open-ended (_meta, structuredContent, …); the
	// index signature keeps ours assignable to it.
	[key: string]: unknown;
	content: Array<{ type: 'text'; text: string }>;
	isError?: boolean;
}

/**
 * Prefix a result with the "this landed in another window" or "this landed in
 * the standalone browser" warning when it applies. Attached only to the calls
 * that put a page in front of someone — on every read it would be noise, and
 * the same information is in `browser_status` for anything that wants to
 * check deliberately.
 */
function withBridgeNote(result: McpToolResult): McpToolResult {
	if (result.isError) return result;
	const notes = [foreignWindowNote(lastResolution), standaloneNote(lastResolution)].filter(note => note !== null);
	if (notes.length === 0) return result;
	return { ...result, content: [...notes.map(text => ({ type: 'text' as const, text: asNote(text) })), ...result.content] };
}

/** How long a tool call waits for the MCP client to list its roots. */
const ROOTS_TIMEOUT_MS = 2000;

/**
 * The folders the MCP client says it works in, as paths. Asked only of a
 * client that advertised `roots`; a failure or a slow answer counts as none.
 */
async function clientRoots(): Promise<string[]> {
	if (!server.server.getClientCapabilities()?.roots) return [];
	try {
		const { roots } = await server.server.listRoots(undefined, { timeout: ROOTS_TIMEOUT_MS });
		return roots.flatMap(root => {
			if (!root.uri.startsWith('file:')) return [];
			try { return [fileURLToPath(root.uri)]; } catch { return []; }
		});
	} catch {
		return [];
	}
}

/**
 * The folders that bound workspace-scoped paths (downloads, markdown output);
 * relative paths resolve against the first. On VS Code that is the window's
 * workspace, by the same resolution the request itself uses, so a path can
 * never be scoped against a window other than the one being driven. The
 * standalone browser has no workspace: the client's roots stand in for it,
 * else `outputRoot`'s fallbacks. Empty when there is no workspace.
 */
async function outputFolders(): Promise<string[]> {
	const target = await resolveBridge();
	// Neither has a workspace of its own.
	if (target.backend !== 'vscode') {
		const roots = await clientRoots();
		return roots.length > 0 ? roots : [outputRoot({ roots, cwd: process.cwd(), home: HOME, osHome: os.homedir(), env: process.env, platform: process.platform })];
	}
	return target.instance?.workspace ? [target.instance.workspace] : [];
}

/**
 * `input` resolved against the output folders. Relative paths resolve against
 * the first; absolute paths must live inside one of them, allowing for
 * drive-letter case and symlinks (isInsideWorkspace). A symlink inside that
 * escapes it is still accepted — documented in the tool descriptions instead.
 * @param what How the error names the path.
 */
async function scopedPath(input: string, what: string, folders?: string[]): Promise<{ resolved: string } | { error: string }> {
	folders ??= await outputFolders();
	if (folders.length === 0) return { error: `${what} requires an open workspace folder` };
	const resolved = path.isAbsolute(input) ? path.resolve(input) : path.resolve(folders[0], input);
	if (!folders.some(folder => isInsideWorkspace(resolved, folder))) {
		return { error: `${what} must be inside the workspace (${folders.join(', ')}); got ${resolved}` };
	}
	return { resolved };
}

const SERVER_INSTRUCTIONS = `
This MCP controls a browser the user can see. Multiple tabs can be open at the same time. \`browser_status\` \`backend\` says which browser it is: \`"vscode"\` is the integrated browser inside VS Code, which the user sees in an editor tab; \`"standalone"\` is a separate Chrome or Edge window; \`"chrome-profile"\` is the user's own Chrome, in one of their profiles.

Each tab has a stable number in \`browser_tab_list\`'s \`number\` field. When the user says "reload browser 2" or "open that in tab 3", they mean the tab with that number. A tab gets its number the moment you act on it and shows it in the tab title (per the \`tabIndicator\` setting), so the user can see which tabs you have worked in. It keeps that number for as long as it stays open. Reading a page does not claim one.

If \`browser_status\` reports \`degraded: true\`, the bridge is on its fallback path and is missing capabilities — read its \`warning\`, and report that to the user rather than diagnosing individual tool failures as bugs.

When \`browser_status\` reports \`backend: "vscode"\`: each VS Code window runs its own bridge. This server targets the one whose workspace contains your working directory. When none does and \`BROWSER_MCP_MODE=vscode\` is set, it falls back to the most recently started window — so with several windows open, a tab can open in a window the user is not looking at. Results from \`browser_navigate\` and \`browser_tab_open\` carry a \`Bridge note:\` line when that happens, and \`browser_status\` \`bridge\` always names the window being driven. Pass that on instead of letting the user hunt for a tab that is not in their window.

When \`browser_status\` reports \`backend: "standalone"\`, the browser is a separate Chrome or Edge window that this server started, one window per app, with a saved login profile — a site the user signed in to once stays signed in. Calls go there when no VS Code window's workspace contains your working directory. If VS Code windows are open, or this session runs inside VS Code while none of its windows has the bridge active, results from \`browser_navigate\` and \`browser_tab_open\` carry a \`Bridge note:\` saying the call went to the standalone browser and why; pass that on, because the user may be looking for the tab in VS Code. A session stays on the browser its first call reached; \`browser_status\` alone does not count.

When \`browser_status\` reports \`backend: "chrome-profile"\`, tabs open in the user's own Chrome window for this client, already signed in to that client's accounts; \`profile\` says which profile and why. The session is locked to that profile: it cannot see or touch any other. Chrome may ask the user to click Allow before the first call works; the error says so, so pass it on and retry after they have. If a call says Chrome is closed, remote debugging is off, or the profile window is not open or has no web page in it, pass that on too and retry after the user has acted. Never suggest turning the lock off. \`connection\` in \`browser_status\` says where the link to Chrome stands.

By default you can only see and drive tabs this bridge opened — tabs the user opened themselves are detached and never appear in \`browser_tab_list\`. That is deliberate, not a fault: opening a page in the browser does not hand it to an agent. If the user asks you to look at a page they already have open, you have two honest answers: open it yourself with \`browser_tab_open\` / \`browser_navigate\` (same browser, same cookies and localhost routing, but a fresh load — so form input, scroll position and post-login state are not carried over), or tell them to turn on \`allowAllExistingTabs\` (\`browserBridgeMcp.allowAllExistingTabs\` in VS Code; \`allowAllExistingTabs\` in \`~/.browser-bridge-mcp/config.json\` for the standalone browser), after which their tabs become drivable. \`browser_status\` \`tabAccess\` reports which mode is active.

On the VS Code backend there are two very different setups, so check \`browser_status\` \`capabilities\` before planning (the standalone browser is always the first):
- **Proposed API granted** (\`capabilities.tabOpen: true\`) — full multi-tab. Open your own tab with \`browser_tab_open\` and pass its \`tabId\` everywhere.
- **Not granted** (the default for a normally-installed build) — \`browser_tab_open\` fails, and a browser the user opened themselves is attached only when \`allowAllExistingTabs\` is on. Otherwise the way to get a working tab is \`browser_navigate\` with **no** \`tabId\`: the bridge lazy-launches its own single tab and navigates it. This opens a separate page rather than taking over the user's, so it is not hijacking — but confirm with the user first if a page is already open, since the bridge tab is the only one you can drive.

Each session running this MCP server (one per Claude Code conversation) has its own notion of "the active tab": omitting \`tabId\` always targets a tab THIS session opened or last acted on, never another session's page. Pass an explicit \`tabId\` (from \`browser_tab_list\` or \`browser_tab_open\`) to reach any tab, including one another session is using — that is how a tab gets handed from one session to another. On \`backend: "chrome-profile"\` that is any tab in this session's own profile only: a tab of another profile reads as not found. On the debug-session fallback path (no proposed API — a single tab, shared) isolation is impossible, so that one tab is locked to whichever session is using it instead: a controlling call from a different session is refused until it frees up (that session ends, or 5 minutes idle). Reads are never blocked.

Pick the cheapest tool for the job:
- \`browser_eval\` with a small JS expression is the fastest way to read specific data (title, element text, form state, URL, computed values). Prefer this over dumping the whole DOM.
- \`browser_snapshot\` returns the accessibility tree — good for understanding page structure before clicking or typing. Pass a node\'s \`nodeId\` to \`browser_click\`, \`browser_type\` and the others to act on it.
- \`browser_dom\` returns the full outer HTML. Heavy; use only when you truly need the complete markup.
- \`browser_screenshot\` captures the page visually. Use only when visual verification actually matters — text-based tools are usually sufficient and much faster. A position in its image is the \`x\` and \`y\` for a click; after such a click, check \`text\` in the result, which says what it landed on.
- \`browser_console\` and \`browser_network\` are already buffered; pass \`tabId\` to filter to one tab, \`failed: true\` for the requests that went wrong, \`level: "error"\` for errors only. Each entry is timestamped and tagged with a \`target\` field when it originates from a web worker or iframe session.

A frame from another site (a cross-origin iframe) is out of reach of selectors and \`browser_eval\`, but real input reaches it: \`browser_click\` and \`browser_hover\` with \`x\` and \`y\` (from a screenshot), \`browser_type\` with no selector after clicking a field, \`browser_press_key\`, and \`browser_scroll\` with \`x\` and \`y\`. \`browser_console\` and \`browser_network\` include the frame\'s entries.

\`browser_navigate\` replaces the current page of the target tab. If you want the previous page to stay accessible, use \`browser_tab_open\` instead.

\`browser_tab_list\` shows the tabs this bridge drives.

A tab does not have to be showing. In the standalone browser and in the user\'s Chrome profile, screenshots, input and phone emulation work on your tabs in the background, and in a window that is covered or minimized, so do not ask the user to bring the window to the front. Your tabs open behind the user\'s, who may be typing in another one; pass \`show: true\` to \`browser_tab_open\` or \`browser_tab_activate\` only when they ask to see a page. While you use a tab the page believes it is visible and focused. Only if a call fails saying that Chrome has stopped drawing the tab (possible in VS Code\'s browser) does the user need to show it; reading the page (\`browser_eval\`, \`browser_snapshot\`, \`browser_dom\`) keeps working meanwhile.

Lazy-launch is the attach mechanism, not just a latency note: if no tab exists, \`browser_navigate\` (with no \`tabId\`) creates and connects one. That is how you go from "no tabs" to a drivable tab when \`browser_tab_open\` is unavailable — so an empty \`browser_tab_list\` does not mean the browser is unreachable. The first such call takes a few seconds longer while the browser starts.
`.trim();

const server = new McpServer({
	name: 'browser-bridge-mcp',
	version: __PKG_VERSION__,
}, {
	instructions: SERVER_INSTRUCTIONS,
});

// Every tool carries its title and hints, and its result the notices that came back with its requests.
const registerTool = server.tool.bind(server) as (...args: unknown[]) => { title?: string };
(server as unknown as { tool: (...args: unknown[]) => unknown }).tool = (...args: unknown[]) => {
	const handler = args[args.length - 1] as (...a: unknown[]) => Promise<{ content: unknown[] }>;
	args[args.length - 1] = async (...a: unknown[]) => withPendingNotices(await handler(...a));
	const annotations = toolAnnotations(args[0] as string);
	args.splice(-1, 0, annotations);
	const registered = registerTool(...args);
	registered.title = annotations.title;
	return registered;
};

const tabIdDescription = 'Optional browser tab id (e.g. "tab-ab12cd"). Omit to use THIS session\'s own active tab — each Claude Code session gets its own tabs, so omitting it never lands on another session\'s page. Pass an explicit tabId to reach any tab, including one another session opened (in a Chrome profile: any tab in this session\'s profile only). Use browser_tab_list to see tab ids.';

// Navigate
server.tool(
	'browser_navigate',
	'Navigate the target tab to a URL in the browser. Replaces the current page — use browser_tab_open to keep the previous page accessible. A navigation Chrome refuses (an unsafe port, an unreachable host) comes back as an error. In a Chrome profile only web pages open: file: URLs and Chrome\'s own pages (chrome://, about:settings, extensions) are refused.',
	{
		url: z.string().describe('The URL to navigate to'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ url, tabId }) => withBridgeNote(toMcpResult(await bridgePost('/navigate', { url, tabId }))),
);

// Eval
server.tool(
	'browser_eval',
	'Run a JS expression in the page and return its value. Fastest way to read specific data (title, element text, form values, etc.). Prefer this over browser_dom or browser_screenshot for most read tasks. WARNING: runs arbitrary code — do not pass untrusted input. Waits for a promise the expression returns, 30 s unless you give timeoutMs. A script that takes longer goes on in the page: the error then has an evalId, and calling again with only that evalId gets the result without running the script twice.',
	{
		expression: z.string().optional().describe('JavaScript expression to evaluate. Needed unless you pass evalId. Keep it small; return structured data for the AI to consume. NOTE: reading pixels back from a WebGL canvas (toDataURL/drawImage/readPixels) returns black unless the context set preserveDrawingBuffer — use browser_pixel for on-screen colours.'),
		timeoutMs: z.number().min(MIN_EVAL_WAIT_MS).max(MAX_EVAL_WAIT_MS).optional().describe('How long this call waits for the result, in ms: 100 to 120000, default 30000. For a script you know is slow. Your app may stop waiting for a tool sooner than that.'),
		evalId: z.string().optional().describe('Get the result of an earlier script that was still running, by the evalId its error gave. Pass it without expression.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ expression, timeoutMs, evalId, tabId }) => {
		if (!expression === !evalId) return toMcpResult({ ok: false, error: 'Pass either expression, to run a script, or evalId, to get the result of one still running.' });
		// Longer than the bridge itself waits, so that its answer, with the evalId, gets here.
		const timeout = (timeoutMs ?? EVAL_WAIT_MS) + 5000;
		return toMcpResult(evalId
			? await bridgePost('/eval/result', { evalId, timeoutMs }, timeout)
			: await bridgePost('/eval', { expression, timeoutMs, tabId }, timeout));
	},
);

// Click
server.tool(
	'browser_click',
	'Click an element by CSS selector or by its nodeId from browser_snapshot, using real mouse input by default (Input.dispatchMouseEvent: move, press, release) — this actually triggers pointer capture, popover light-dismiss, and other pointer-event-driven behavior that a scripted el.click() skips. Scrolls the element into view first. Returns { clicked, x, y, method, covered, at, inside?, text? }: `at` is the element the click landed on, `inside` the control around it, and `text` what that control says, so check them after a click by x and y. `covered: true` means another element was on top of the click point (a real click still hits it, same as a user\'s would). Pass `script: true` to fall back to the old el.click() behavior — an escape hatch for a zero-size element or one you deliberately want to click through an overlay. Under browser_emulate `mobile: true` the click is a touch tap instead (`method: "touch"`), and `button: "right"` is refused. In VS Code\'s integrated browser a touch on a background tab first brings it to the front (`broughtToFront: true`). Chrome also snaps a touch to a nearby control or text field; when that moves it off the element you named, the result has `landedOn` and a `warning`.',
	{
		selector: z.string().optional().describe('CSS selector of the element to click. Pass this, nodeId, or x and y.'),
		nodeId: z.union([z.string(), z.number()]).optional().describe('Click an element by the nodeId browser_snapshot gave it, instead of a selector: for one with no unique selector, or inside a shadow root. Good until the page loads another document.'),
		x: z.number().optional().describe('Click at this point instead of an element: x in CSS px from the left of the viewport. Use x and y for a spot inside a frame from another site (a cross-origin iframe), which selectors cannot reach: real input lands on whatever is on screen there. Take x and y from a browser_screenshot: a position in its image is x and y.'),
		y: z.number().optional().describe('With x: y in CSS px from the top of the viewport.'),
		script: z.boolean().optional().describe('Click via el.click() in JS instead of real mouse input. Use when the element has no on-screen layout box. Needs a selector or a nodeId.'),
		button: z.enum(['left', 'right']).optional().describe('Mouse button for real mouse input. Default left. Use right to open a context menu. Cannot be combined with script.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ selector, nodeId, x, y, script, button, tabId }) => toMcpResult(await bridgePost('/click', { selector, nodeId, x, y, script, button, tabId })),
);

// Hover
server.tool(
	'browser_hover',
	'Move the mouse onto an element or a point without pressing a button, so hover styles, tooltips and hover menus show (take a screenshot after). The pointer stays there until the next mouse action. Unlike browser_drag, nothing is pressed, so no text gets selected. Under browser_emulate mobile:true there is no hover (touch input), and the call says so.',
	{
		selector: z.string().optional().describe('CSS selector of the element to hover (scrolled into view first). Pass this, nodeId, or x and y.'),
		nodeId: z.union([z.string(), z.number()]).optional().describe('Hover an element by the nodeId browser_snapshot gave it, instead of a selector: for one with no unique selector, or inside a shadow root. Good until the page loads another document.'),
		x: z.number().optional().describe('Hover at this point instead: x in CSS px from the left of the viewport. Use x and y for a spot inside a frame from another site (a cross-origin iframe), which selectors cannot reach: real input lands on whatever is on screen there. Take x and y from a browser_screenshot: a position in its image is x and y.'),
		y: z.number().optional().describe('With x: y in CSS px from the top of the viewport.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ selector, nodeId, x, y, tabId }) => toMcpResult(await bridgePost('/hover', { selector, nodeId, x, y, tabId })),
);

// Drag
server.tool(
	'browser_drag',
	'Drag from one point/element to another using real mouse input: press at `from`, move through interpolated intermediate points with the button held, release at `to`. Because the button is genuinely held down across every move, this drives pointer-capture-based drag interactions (sliders, sortable lists, resize handles) that scripted events cannot. Under browser_emulate `mobile: true` it drags with touch input instead (`method: "touch"`); as on a phone, a touch drag on an element without `touch-action: none` may scroll the page instead. A touch drag that Chrome snapped onto another element (than the `from` selector, or than the element at the `from` point) reports `landedOn` and a `warning`. Returns { dragged, from: {x,y}, to: {x,y}, steps }.',
	{
		from: z.union([z.string(), z.object({ x: z.number(), y: z.number() }), z.object({ nodeId: z.union([z.string(), z.number()]) })]).describe('Drag start: a CSS selector (resolves to its centre, scrolled into view first), {nodeId} from browser_snapshot, or {x, y} in CSS px viewport coordinates.'),
		to: z.union([z.string(), z.object({ x: z.number(), y: z.number() }), z.object({ nodeId: z.union([z.string(), z.number()]) })]).describe('Drag end: a CSS selector (resolves to its centre), {nodeId} from browser_snapshot, or {x, y} in CSS px viewport coordinates.'),
		steps: z.number().int().min(1).max(100).optional().describe('Number of intermediate mouse-move steps between from and to. Default 10.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ from, to, steps, tabId }) => toMcpResult(await bridgePost('/drag', { from, to, steps, tabId })),
);

// Press key
server.tool(
	'browser_press_key',
	'Press a key via real keyboard input (Input.dispatchKeyEvent keyDown + keyUp) — for keys browser_type\'s `submit` shortcut does not cover, such as Escape (closing a popover/dialog) or arrow keys. Accepts Playwright-style key names (Escape, Enter, Tab, Backspace, Delete, ArrowUp/ArrowDown/ArrowLeft/ArrowRight, Home, End, PageUp, PageDown, Space, F1-F12) or any single printable character (a, A, 1, /). Pass `selector` to focus an element first. Limitation of VS Code\'s integrated browser (the `vscode` backend): VS Code intercepts Escape, F-keys and most Ctrl/Cmd/Alt chords after the page\'s keydown listeners have run, so page JS sees them but browser-native defaults do not fire — Escape does NOT light-dismiss a popover or close a <dialog> here. Use browser_eval with hidePopover() / requestClose() for that; the response carries a `note` when this applies.',
	{
		key: z.string().describe('Key name (e.g. Escape, Enter, ArrowUp, F5) or a single printable character.'),
		modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional().describe('Modifier keys held during the press.'),
		selector: z.string().optional().describe('CSS selector of an element to focus before pressing the key. Omit to send the key to whatever already has focus.'),
		nodeId: z.union([z.string(), z.number()]).optional().describe('Focus an element by the nodeId browser_snapshot gave it, instead of a selector: for one with no unique selector, or inside a shadow root. Good until the page loads another document.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ key, modifiers, selector, nodeId, tabId }) => toMcpResult(await bridgePost('/press', { key, modifiers, selector, nodeId, tabId })),
);

// Type
server.tool(
	'browser_type',
	'Type text into a text field (an <input>, a <textarea> or an editable element) by CSS selector. Adds to the end of any text already in the field; pass clear:true to replace it. A button, checkbox or other element that cannot take text is refused. Omit selector to type into whatever has focus, as a keyboard would: for a field inside a frame from another site (a cross-origin iframe), click it first with browser_click x and y, then type with no selector. The text then goes in at the caret.',
	{
		selector: z.string().optional().describe('CSS selector of the input element. Omit to type into whatever has focus.'),
		nodeId: z.union([z.string(), z.number()]).optional().describe('Type into an element by the nodeId browser_snapshot gave it, instead of a selector: for one with no unique selector, or inside a shadow root. Good until the page loads another document.'),
		text: z.string().describe('Text to type'),
		submit: z.boolean().optional().describe('Press Enter after typing (submits forms / search boxes in one call)'),
		clear: z.boolean().optional().describe('Replace the text already in the field instead of adding to it. Default false.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ selector, nodeId, text, submit, clear, tabId }) => toMcpResult(await bridgePost('/type', { selector, nodeId, text, submit, clear, tabId })),
);

// Scroll
server.tool(
	'browser_scroll',
	'Scroll the page or a specific element, and say whether it moved. Or pass x and y to turn the mouse wheel at that point instead: it scrolls whatever is under the pointer there, including a frame from another site (a cross-origin iframe) that a selector cannot reach. The bridge cannot read the position back then, so check with a screenshot. Add modifiers to hold keys during the turn: Control plus the wheel is how many maps zoom.',
	{
		deltaX: z.number().default(0).describe('Horizontal scroll amount in pixels'),
		deltaY: z.number().default(0).describe('Vertical scroll amount in pixels'),
		selector: z.string().optional().describe('CSS selector of element to scroll (default: window)'),
		x: z.number().optional().describe('Turn the mouse wheel at this point instead: x in CSS px from the left of the viewport. Not with selector.'),
		y: z.number().optional().describe('With x: y in CSS px from the top of the viewport.'),
		modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).optional().describe('Keys held during the wheel turn. Only with x and y.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ deltaX, deltaY, selector, x, y, modifiers, tabId }) => toMcpResult(await bridgePost('/scroll', { deltaX, deltaY, selector, x, y, modifiers, tabId })),
);

// Screenshot
server.tool(
	'browser_screenshot',
	'Capture the page as a PNG (returned as an image). Heavy — use only when visual verification matters. For reading data, browser_eval or browser_snapshot is faster. Pass fullPage:true to capture the whole scrollable page (useful for tall single-page sites or layout audits); default is viewport-only. Pass waitMs to sleep before the capture when the page has running CSS transitions (theme flips, view swaps) — 400–600ms covers most Tailwind transition-colors durations. The image has one pixel per CSS pixel of the page, whatever the page zoom and the display scale, so a position in it is the x and y for browser_click; the text after it gives its size.',
	{
		fullPage: z.boolean().optional().describe('Capture the entire scrollable page instead of just the viewport. Default false.'),
		waitMs: z.number().int().min(0).max(10000).optional().describe('Sleep this many milliseconds before capturing. Use when the page has running CSS transitions — className changes are synchronous but paint lags by the transition duration. Default 0.'),
		scale: z.enum(['css', 'device']).optional().describe('css (default): one image pixel per CSS pixel. device: every pixel of the display or emulated phone, for fine detail; positions in it must then be divided by the ratio given with the image.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ fullPage, waitMs, scale, tabId }) => {
		const params = new URLSearchParams();
		if (fullPage) params.set('fullPage', 'true');
		if (waitMs) params.set('waitMs', String(waitMs));
		if (scale) params.set('scale', scale);
		if (tabId) params.set('tabId', tabId);
		const qs = params.toString() ? `?${params}` : '';
		const result = await bridgeFetch(`/screenshot${qs}`);
		if (!result.ok) {
			return { content: [{ type: 'text' as const, text: `Error: ${result.error}` }], isError: true };
		}
		return {
			content: [{
				type: 'image' as const,
				data: result.data as string,
				mimeType: 'image/png',
			}, ...(result.image ? [{ type: 'text' as const, text: describeImage(result.image) }] : [])],
		};
	},
);

// Emulate
server.tool(
	'browser_emulate',
	'Override device metrics (width, height, deviceScaleFactor, mobile, optional userAgent) and/or `colorScheme` (prefers-color-scheme) on the target tab. width/height (required together) and colorScheme are independent — pass either, both, or neither with reset:true. Setting `mobile:true` also enables touch emulation so `(hover:none)` / `(pointer:coarse)` media queries fire — without that, mobile sites render their desktop fallback even at iPhone dimensions. Under `mobile:true` browser_click and browser_drag send touch input, so nothing hovers (hover styles and tooltips do not show) and a touch held still selects text; the result carries a `note` saying so. The size applies to the whole tab: an app shown inside an iframe gets only the part of it the host page gives the frame, so a host page with a side panel makes the frame narrower than the width asked for. Overrides persist on the tab until cleared with `{reset:true}` — call reset before tests that should see the natural viewport/scheme, otherwise prior emulation will leak. When colorScheme is passed, the response includes `colorSchemeApplied`: VS Code\'s BrowserTab CDP surface has silently dropped Emulation.* params before, so this tells you whether it actually took rather than just echoing back what was requested.',
	{
		width: z.number().int().positive().optional().describe('Viewport width in CSS pixels. Must be provided together with height.'),
		height: z.number().int().positive().optional().describe('Viewport height in CSS pixels. Must be provided together with width.'),
		deviceScaleFactor: z.number().positive().optional().describe('Device pixel ratio (e.g. 2 for Retina, 3 for iPhone Pro). Leave it out unless you need a certain ratio: the display\'s own is then used, and the result says which. On a page with a frame from another site, any other ratio makes Chrome draw that frame at the wrong size.'),
		mobile: z.boolean().optional().describe('Emulate a mobile device (enables touch + mobile media queries). Default false.'),
		userAgent: z.string().optional().describe('Override the User-Agent string. Recommended when emulating mobile so server-side UA sniffing matches.'),
		colorScheme: z.enum(['dark', 'light', 'none']).optional().describe('Emulate prefers-color-scheme. `none` clears the override without touching viewport emulation.'),
		reset: z.boolean().optional().describe('Clear all emulation overrides (metrics and color scheme) on this tab. Pass alone — other fields are ignored.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ width, height, deviceScaleFactor, mobile, userAgent, colorScheme, reset, tabId }) => {
		return toMcpResult(await bridgePost('/emulate', { width, height, deviceScaleFactor, mobile, userAgent, colorScheme, reset, tabId }));
	},
);

// Screenshot slice
server.tool(
	'browser_screenshot_slice',
	'Capture one viewport-height slice of a long page, plus page metadata. Designed for AI consumers of tall pages where a single full-page PNG either fails (Chromium caps single-image axes at ~16384 px) or compresses to an unreadable thumbnail. Call with no `slice` first to learn the shape (returns `totalSlices`, `scrollHeight`, `viewportHeight`, no image), then request specific slices by index. `slice: 0` is the top (header), `slice: -1` is the last slice (footer); negative indices count from the end. Out-of-range indices clamp. Pair with `browser_emulate` first to anchor the viewport at a real desktop/mobile size — slicing the editor pane\'s natural width gives meaningless results. Scroll position is restored after capture, so the tool is stateless from the page\'s perspective.',
	{
		slice: z.number().int().optional().describe('0-indexed slice to capture. Negative counts from the end (-1 = last, -2 = second-to-last). Omit to get metadata only.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ slice, tabId }) => {
		const params = new URLSearchParams();
		if (typeof slice === 'number') params.set('slice', String(slice));
		if (tabId) params.set('tabId', tabId);
		const qs = params.toString() ? `?${params}` : '';
		const result = await bridgeFetch(`/screenshot-slice${qs}`);
		if (!result.ok) {
			return { content: [{ type: 'text' as const, text: `Error: ${result.error}` }], isError: true };
		}
		const data = result.data as { totalSlices: number; scrollHeight: number; viewportHeight: number; slice: number | null; top?: number; image?: string };
		// The last slice cannot scroll past the bottom, so it may start above slice × viewport.
		const top = data.slice === null ? 0 : data.top ?? data.slice * data.viewportHeight;
		const summary = data.slice === null
			? `Page has ${data.totalSlices} slice(s) — scrollHeight ${data.scrollHeight}px, viewport ${data.viewportHeight}px. Pass slice:0 for the top, slice:-1 for the footer.`
			: `Slice ${data.slice} of ${data.totalSlices} (y=${top}–${Math.min(top + data.viewportHeight, data.scrollHeight)}px of ${data.scrollHeight}px total).`;
		const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
			{ type: 'text' as const, text: summary },
		];
		if (data.image) {
			content.push({ type: 'image' as const, data: data.image, mimeType: 'image/png' });
		}
		return { content };
	},
);

// Markdown
server.tool(
	'browser_markdown',
	'Extract page content as markdown. Walks the DOM in-page (~80 lines of pure JS, no Readability/Turndown, no deps). Headings → `#`, links → `[text](url)`, code → backticks, pre → fenced blocks, lists → `-` / `1.`, blockquotes → `>`, images → `![alt](src)`. By default scopes to `<main>` if present, else `<body>`; pass `selector` to scope elsewhere. Useful for letting an agent read a doc page without dumping the entire DOM (browser_dom is much heavier). Lightweight extractor, not Turndown — output may include layout artifacts on heavily designed sites; for those use browser_dom + your own post-processing. Pass `outputPath` to write the markdown to disk and return only `Saved N bytes to <path>` — the path is scoped to the open workspace folder (relative paths resolve against it; absolute paths must live inside it). On the standalone browser, which has no workspace, the folder is the app\'s first MCP root, else the server\'s working directory when it looks like a project (not the home directory, a filesystem root, a dot-folder in home, or a system or app folder such as Windows, Program Files, AppData, /usr, /opt, /var, /Applications or ~/Library), else ~/.browser-bridge-mcp/downloads. Useful for bulk archival where the body would otherwise flow through the agent\'s context.',
	{
		selector: z.string().optional().describe('CSS selector to scope extraction to (e.g. "article", "#content"). Default: "main" if present, else body.'),
		outputPath: z.string().optional().describe('Path (absolute or workspace-relative) to write the markdown to. Resolved against the open workspace folder (on the standalone browser, the folder this tool\'s description names); the resolved path must live inside it. Parent directories are created if missing; existing files are overwritten. When set, the tool returns a short "Saved N bytes to <path>" confirmation instead of the markdown body — keeps the content out of the agent\'s context for archival jobs. A path counts as inside when it is inside either as given or with symlinks resolved, so a symlink inside the workspace that points out of it is still written through; don\'t use in workspaces with hostile symlinks.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ selector, outputPath, tabId }) => {
		const params = new URLSearchParams();
		if (selector) params.set('selector', selector);
		if (tabId) params.set('tabId', tabId);
		const qs = params.toString() ? `?${params}` : '';
		const result = await bridgeFetch(`/markdown${qs}`);
		if (!result.ok) {
			return { content: [{ type: 'text' as const, text: `Error: ${result.error}` }], isError: true };
		}
		// An empty result reads as a failure; say why it is empty instead.
		const empty = typeof result.data === 'string' && result.data.trim() === '';
		const emptyNote = `No text to convert${selector ? ` in ${selector}` : ''}: form fields, buttons, and images without alt text are left out. Try browser_snapshot for controls, or browser_eval for field values.`;
		if (outputPath === undefined && empty) {
			return { content: [{ type: 'text' as const, text: emptyNote }] };
		}
		if (outputPath !== undefined) {
			const scoped = await scopedPath(outputPath, 'outputPath');
			if ('error' in scoped) {
				return { content: [{ type: 'text' as const, text: `Error: ${scoped.error}` }], isError: true };
			}
			const resolved = scoped.resolved;
			const body = typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2);
			try {
				await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
				await fs.promises.writeFile(resolved, body, 'utf8');
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return { content: [{ type: 'text' as const, text: `Error: failed to write ${resolved}: ${message}` }], isError: true };
			}
			return { content: [{ type: 'text' as const, text: `Saved ${Buffer.byteLength(body, 'utf8')} bytes to ${resolved}${empty ? `. ${emptyNote}` : ''}` }] };
		}
		return toMcpResult(result);
	},
);

// Pixel sampling
server.tool(
	'browser_pixel',
	'Read the actual on-screen colour at a point, as numbers. Use this instead of browser_eval + canvas readback: a WebGL canvas created without `preserveDrawingBuffer` has its drawing buffer cleared after compositing, so toDataURL/drawImage/readPixels return solid black regardless of what is displayed. This samples the composited screenshot instead, so it sees what the user sees. Prefer it over browser_screenshot when you want to assert a colour rather than look at one. Returns { samples: [{ hex, r, g, b, a, x, y }] }.',
	{
		selector: z.string().optional().describe('CSS selector; samples the centre of this element. Usually what you want.'),
		points: z.array(z.object({ x: z.number(), y: z.number() })).optional().describe('Explicit page coordinates (CSS pixels, including scroll offset).'),
		waitMs: z.number().optional().describe('Delay before sampling, for in-flight CSS transitions.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ selector, points, waitMs, tabId }) => toMcpResult(await bridgePost('/pixel', { selector, points, waitMs, tabId })),
);

// Snapshot (accessibility tree)
server.tool(
	'browser_snapshot',
	'Return the accessibility tree of the page as a compact, pruned projection: ignored and nameless nodes are dropped and each node is flattened to { nodeId, role, name, value?, ... }. Good for understanding page structure before clicking or typing. NOTE: on a real app page even the pruned tree can be large — scope it with `selector`, or use `interactiveOnly` when you just need the clickable/typeable elements. To read one specific value, browser_eval is far cheaper than a snapshot. Pass a node\'s nodeId to browser_click, browser_hover, browser_type, browser_press_key or browser_drag to act on it. The content of iframes is not included; `note` names the ones left out. Returns { nodes, totalMatched, totalRaw, truncated, note? }.',
	{
		tabId: z.string().optional().describe(tabIdDescription),
		selector: z.string().optional().describe('CSS selector to scope the tree to. Strongly recommended on app pages — returns only this element and its descendants.'),
		interactiveOnly: z.boolean().optional().describe('Only return actionable roles (button, link, textbox, checkbox, tab, …). Best first call when you intend to click or type.'),
		limit: z.number().optional().describe('Max nodes to return (default 1500). Response reports `truncated` and `totalMatched` when it caps.'),
		includeIgnored: z.boolean().optional().describe('Include nodes marked ignored by the accessibility tree. Off by default; they are invisible to assistive tech and mostly noise.'),
		full: z.boolean().optional().describe('Return the raw unpruned CDP AX nodes instead. Very large — only when the compact projection is genuinely insufficient.'),
	},
	async ({ tabId, selector, interactiveOnly, limit, includeIgnored, full }) => {
		const params = new URLSearchParams();
		if (tabId) params.set('tabId', tabId);
		if (selector) params.set('selector', selector);
		if (interactiveOnly) params.set('interactiveOnly', 'true');
		if (limit !== undefined) params.set('limit', String(limit));
		if (includeIgnored) params.set('includeIgnored', 'true');
		if (full) params.set('full', 'true');
		const qs = params.toString();
		return toMcpResult(await bridgeFetch(`/snapshot${qs ? `?${qs}` : ''}`));
	},
);

// DOM
server.tool(
	'browser_dom',
	'Return the full outer HTML of the page. Heavy — only use when you truly need complete markup. For reading specific data, browser_eval is much faster.',
	{ tabId: z.string().optional().describe(tabIdDescription) },
	async ({ tabId }) => {
		const qs = tabId ? `?tabId=${encodeURIComponent(tabId)}` : '';
		return toMcpResult(await bridgeFetch(`/dom${qs}`));
	},
);

// Console
server.tool(
	'browser_console',
	'Read recent console output (last 200 per tab). Each entry has type, text, timestamp, tabId, and optional target (worker/iframe/service_worker). Uncaught exceptions appear as entries with type: "exception" (text carries the message and stack trace when available). Omit tabId to aggregate across this session\'s own tabs.',
	{
		limit: z.number().int().min(1).max(200).default(50).describe('Max entries to return'),
		level: z.enum(CONSOLE_LEVELS).optional().describe('Only entries this serious or more: error (with uncaught exceptions and failed asserts), warning, info, debug. Default: all.'),
		group: z.enum(CONSOLE_GROUPS).default('exact').describe('Merge repeats into the latest one, with `count` and `firstTimestamp`. exact (default): identical entries. similar: also those whose first line differs only in numbers, such as one framework warning per component. none: every entry.'),
		tabId: z.string().optional().describe('Filter to one tab. Omit to aggregate across this session\'s own tabs.'),
	},
	async ({ limit, level, group, tabId }) => {
		const params = new URLSearchParams({ limit: String(limit), group });
		if (level) params.set('level', level);
		if (tabId) params.set('tabId', tabId);
		return toMcpResult(await bridgeFetch(`/console?${params}`));
	},
);

// Network
server.tool(
	'browser_network',
	'Read recent network requests (last 200 per tab). Each entry has requestId, method, url, status, type, timestamps, tabId, and optional target; one that got no answer has `failed` with Chrome\'s reason (and `canceled` when the page gave it up). Pass failed:true to find what went wrong on a page that loads many modules. Useful for diagnosing failed API calls or missing resources. Omit tabId to aggregate.',
	{
		limit: z.number().int().min(1).max(200).default(50).describe('Max entries to return'),
		filter: z.string().optional().describe('Filter URLs containing this string'),
		failed: z.boolean().optional().describe('Only requests that failed: HTTP 400 and up, or no answer at all. Not ones the page cancelled.'),
		status: z.string().optional().describe('Only this HTTP status: a code ("404") or a class ("4xx").'),
		type: z.string().optional().describe('Only this resource type, as in `type`: Fetch, XHR, Document, Script, Stylesheet, Image, WebSocket, …'),
		method: z.string().optional().describe('Only this HTTP method.'),
		tabId: z.string().optional().describe('Filter to one tab. Omit to aggregate across this session\'s own tabs.'),
	},
	async ({ limit, filter, failed, status, type, method, tabId }) => {
		const params = new URLSearchParams({ limit: String(limit) });
		if (filter) params.set('filter', filter);
		if (failed) params.set('failed', 'true');
		if (status) params.set('status', status);
		if (type) params.set('type', type);
		if (method) params.set('method', method);
		if (tabId) params.set('tabId', tabId);
		return toMcpResult(await bridgeFetch(`/network?${params}`));
	},
);

// Network clear
server.tool(
	'browser_network_clear',
	'Clear the buffered network request log',
	{ tabId: z.string().optional().describe('Clear one tab only. Omit to clear this session\'s own tabs.') },
	async ({ tabId }) => {
		const qs = tabId ? `?tabId=${encodeURIComponent(tabId)}` : '';
		return toMcpResult(await bridgeFetch(`/network/clear${qs}`, { method: 'POST' }));
	},
);

// Download behavior
server.tool(
	'browser_download_set',
	'Configure where the browser saves downloads, bypassing the native save dialog. Default path is `tmp/downloads` (relative to the open workspace folder; on the standalone browser, to the folder browser_markdown\'s outputPath uses, or that folder itself when it is ~/.browser-bridge-mcp/downloads); call this before triggering a download (click, navigation to a file URL) so the file lands somewhere predictable. Path is scoped to the workspace: relative paths resolve against it; absolute paths must live inside it. Behavior persists for the life of the browser session — pass `behavior:"default"` to restore the normal save dialog when you\'re done. Pair with `browser_downloads` to see file names and progress. Tip: add `tmp/` to .gitignore.',
	{
		path: z.string().optional().describe('Directory to save downloads to. Absolute or workspace-relative; resolved against the open workspace folder (on the standalone browser, the folder browser_markdown\'s outputPath uses); the resolved path must live inside it. Parent directories are created automatically. Default: `tmp/downloads` (on the standalone browser\'s ~/.browser-bridge-mcp/downloads fallback, that folder itself). Ignored when behavior is `deny` or `default`.'),
		behavior: z.enum(['allow', 'allowAndName', 'deny', 'default']).optional().describe('CDP setDownloadBehavior. `allow` (default) saves with the server-suggested filename — Chromium adds " (1)" on collision. `allowAndName` saves with the GUID; only useful if you specifically need to handle naming yourself via the events in browser_downloads. `deny` blocks downloads silently. `default` restores the native "ask where to save" dialog.'),
		tabId: z.string().optional().describe(tabIdDescription),
	},
	async ({ path: pathArg, behavior, tabId }) => {
		const effectiveBehavior = behavior ?? 'allow';
		let resolvedPath: string | undefined;
		if (effectiveBehavior === 'allow' || effectiveBehavior === 'allowAndName') {
			const folders = await outputFolders();
			const scoped = await scopedPath(pathArg ?? defaultDownloadPath(folders, HOME), 'download path', folders);
			if ('error' in scoped) {
				return { content: [{ type: 'text' as const, text: `Error: ${scoped.error}` }], isError: true };
			}
			resolvedPath = scoped.resolved;
		}
		return toMcpResult(await bridgePost('/download/set', { path: resolvedPath, behavior: effectiveBehavior, tabId }));
	},
);

// Downloads buffer
server.tool(
	'browser_downloads',
	'Read recent download events (last 50 per tab). Each entry: `{ guid, url, suggestedFilename, state, totalBytes?, receivedBytes?, downloadPath?, startedAt, updatedAt, tabId }`. State is `inProgress`, `completed`, or `canceled`; an entry can show `inProgress` with every byte received for a moment before Chrome reports it `completed`, so read again before using the file. After completion with behavior:"allow", the file lives at `<downloadPath>/<suggestedFilename>` (Chromium adds " (1)" suffix on collision; not observable from CDP). Events only flow after `browser_download_set` has been called.',
	{
		limit: z.number().int().min(1).max(50).default(20).describe('Max entries to return'),
		tabId: z.string().optional().describe('Filter to one tab. Omit to aggregate across this session\'s own tabs.'),
	},
	async ({ limit, tabId }) => {
		const params = new URLSearchParams({ limit: String(limit) });
		if (tabId) params.set('tabId', tabId);
		return toMcpResult(await bridgeFetch(`/downloads?${params}`));
	},
);

// URL
server.tool(
	'browser_url',
	'Get the current page URL',
	{ tabId: z.string().optional().describe(tabIdDescription) },
	async ({ tabId }) => {
		const qs = tabId ? `?tabId=${encodeURIComponent(tabId)}` : '';
		return toMcpResult(await bridgeFetch(`/url${qs}`));
	},
);

// Status
server.tool(
	'browser_status',
	'Check the bridge connection status and — importantly — what this build can actually do. Returns `degraded: true` plus a `warning` naming the cause and remedy when the `browser` API proposal is not granted; in that mode there is a single tab and browser_tab_open is unavailable. Also returns `tabAccess`, which says whether you may drive tabs the user opened (`allowAllExistingTabs`, off by default) — check it before telling a user why their page is not in browser_tab_list, `backend`, which says whether this is VS Code\'s integrated browser (`vscode`) or the standalone Chrome/Edge window (`standalone`), and `bridge`, which names the VS Code window you are actually driving (`workspace`, `matchedBy`, `cwd`, `windowsRunningBridge`) plus a `warning` when that window was picked by fallback rather than matched to your working directory. On the standalone browser it also returns `helperVersion`, and a `helperWarning` when the running helper is another build than this server. Worth calling first when anything behaves unexpectedly, rather than inferring capability from failures.',
	{},
	async () => {
		const result = await bridgeFetch('/status');
		if (!result.ok) return toMcpResult(result);
		const r = lastResolution;
		const data = result.data && typeof result.data === 'object' && !Array.isArray(result.data)
			? result.data as Record<string, unknown>
			: null;
		if (!data || !r) return toMcpResult(result);
		const note = foreignWindowNote(r) ?? standaloneNote(r);
		// An extension older than the standalone helper does not report one, and is VS Code.
		if (typeof data.backend !== 'string') data.backend = r.backend;
		// Which window answered, and how it was chosen. Without this, an agent
		// whose call went to another VS Code window has no way to find out —
		// every other field describes that window's browser and reads as fine.
		data.bridge = {
			workspace: (typeof data.workspace === 'string' ? data.workspace : null) ?? r.instance?.workspace ?? null,
			pid: r.instance?.pid ?? null,
			endpoint: describeEndpoint(r.used ?? r.endpoints[0]),
			matchedBy: r.match,
			cwd: r.cwd,
			windowsRunningBridge: r.liveCount,
			...(note ? { warning: note } : {}),
		};
		// Only this server knows why; the helper reports the bound name and `connection`.
		if (r.profile) data.profile = r.profile;
		if (r.backend === 'standalone') {
			// A helper started before a rebuild keeps serving the old code until it exits.
			const helperVersion = readStandalone(HOME)?.version ?? null;
			data.helperVersion = helperVersion;
			const helperWarning = helperVersionWarning(__PKG_VERSION__, helperVersion ?? undefined, HELPER_STOP);
			if (helperWarning) data.helperWarning = helperWarning;
		}
		return withBridgeNote(toMcpResult({ ...result, data }));
	},
);

// Tab management — requires proposed browser API on the extension side.
// On the fallback (debug-session) path, browser_tab_open returns an error;
// browser_tab_list still works (returns the single synthetic tab).

server.tool(
	'browser_tab_open',
	'Open a new browser tab at the given URL. Returns { tabId, url, title } — the tabId is the handle for subsequent tool calls. Use this when you want to keep the current page while opening another. On VS Code it REQUIRES VS Code launched with --enable-proposed-api malharnd.browser-bridge-mcp (the standalone browser always has it); check browser_status `capabilities.tabOpen` first, because in a normally-installed VS Code build this is unavailable and the fallback is browser_navigate with no tabId (which drives the bridge\'s own single tab).',
	{
		url: z.string().describe('Initial URL for the new tab'),
		makeActive: z.boolean().optional().default(true).describe('Make this tab the active (default) target for subsequent tool calls'),
		show: z.boolean().optional().describe('Standalone browser and Chrome profile: also bring the tab to the front of its window. It takes the user\'s view and typing cursor, so only when they asked to see it. Without it the tab opens behind and every tool works on it there. VS Code goes by makeActive instead.'),
		beside: z.boolean().optional().describe('Open in an editor group beside the current one instead of the current group. Useful when working alongside the user, but it does split their layout — leave off unless asked.'),
	},
	async ({ url, makeActive, show, beside }) => withBridgeNote(toMcpResult(await bridgePost('/tab/open', { url, makeActive, show, beside }))),
);

server.tool(
	'browser_tab_close',
	'Close a tab by id. The tab disappears from the browser.',
	{ tabId: z.string().describe('Tab id from browser_tab_list / browser_tab_open') },
	async ({ tabId }) => toMcpResult(await bridgePost(`/tab/close/${encodeURIComponent(tabId)}`, {})),
);

server.tool(
	'browser_tab_list',
	'List every tab under the bridge. Returns an array of { tabId, number, url, title, active, state, transport }. The `number` matches the "(N) " prefix shown in each tab title — if the user says "reload browser 2", find the entry with number=2 and use its tabId. A tab is numbered once you act on it, and keeps that number until it closes. `number` is null for a tab you have not acted on; refer to those by tabId or URL.',
	{},
	async () => withEmptyTabsNote(toMcpResult(await bridgeFetch('/tabs'))),
);

server.tool(
	'browser_tab_activate',
	'Set which tab receives tool calls that omit tabId. The tab the user sees does not change; pass show: true when they ask to see this one.',
	{
		tabId: z.string().describe('Tab id to activate'),
		show: z.boolean().optional().describe('Also bring the tab to the front of its window (not in VS Code, whose API cannot). It takes the user\'s view and typing cursor, so only when they asked to see it.'),
	},
	async ({ tabId, show }) => toMcpResult(await bridgePost(`/tab/activate/${encodeURIComponent(tabId)}`, { show })),
);

/** Said beside an empty tab list, which otherwise reads like a failure. */
const EMPTY_TABS_NOTE = 'No tabs yet: this lists only the tabs this bridge can drive (the ones it opened, plus the user\'s own only when allowAllExistingTabs is on), so an empty list is normal at the start of a session. Open one with browser_tab_open or browser_navigate.';

function withEmptyTabsNote(result: McpToolResult): McpToolResult {
	if (result.isError) return result;
	const last = result.content[result.content.length - 1];
	if (last?.type !== 'text' || last.text.trim() !== '[]') return result;
	return { ...result, content: [{ type: 'text' as const, text: EMPTY_TABS_NOTE }, ...result.content] };
}

/** Short timeout for the release-on-exit ping — never worth blocking process exit for. */
const RELEASE_TIMEOUT_MS = 1500;

/**
 * Best-effort tell the bridge this session is gone: frees any tabs it owns
 * for other sessions to claim, and — on the single-tab fallback path —
 * releases its lease immediately instead of making the next session wait
 * out the idle timeout. Never throws and never hangs: on any error, or past
 * the timeout, it just gives up — the bridge's own idle expiry is the
 * backstop if this never arrives (stdin/SIGKILL don't give a process a
 * chance to run exit handlers at all).
 */
function releaseClient(): Promise<void> {
	return new Promise(resolve => {
		let settled = false;
		const done = () => { if (!settled) { settled = true; resolve(); } };
		// Belt-and-braces: the socket-level timeout below should fire first,
		// but this guarantees exit is never blocked longer than that.
		// Must start before resolveBridge(), which can wait up to 10s for the process table.
		setTimeout(done, RELEASE_TIMEOUT_MS + 200);
		void (async () => {
			try {
				// The endpoint that last answered, not just the first candidate:
				// on a socket→TCP fallback the first one is the dead one.
				const endpoint = lastResolution?.used ?? (await resolveBridge()).endpoints[0];
				if (!endpoint) { done(); return; }
				const options: http.RequestOptions = endpoint.socketPath
					? { socketPath: endpoint.socketPath, path: '/client/release', method: 'POST', timeout: RELEASE_TIMEOUT_MS, headers: { ...CLIENT_HEADERS, ...profileHeaders(lastResolution?.profile?.name) } }
					: { host: '127.0.0.1', port: endpoint.port, path: '/client/release', method: 'POST', timeout: RELEASE_TIMEOUT_MS, headers: { ...CLIENT_HEADERS, ...profileHeaders(lastResolution?.profile?.name) } };
				const req = http.request(options, res => { res.resume(); res.on('end', done); res.on('error', done); });
				req.on('timeout', () => { req.destroy(); done(); });
				req.on('error', done);
				req.end();
			} catch {
				done();
			}
		})();
	});
}

let releasing = false;
async function releaseAndExit(code: number): Promise<void> {
	if (releasing) return;
	releasing = true;
	await releaseClient();
	process.exit(code);
}

process.stdin.on('close', () => { void releaseAndExit(0); });
process.on('SIGINT', () => { void releaseAndExit(0); });
process.on('SIGTERM', () => { void releaseAndExit(0); });

async function main() {
	// Starts reading the process table, so that the first tool call rarely has to wait for it.
	void ancestors();
	const transport = new StdioServerTransport();
	await server.connect(transport);
}

/** The setup flags (see `cli.ts`). Never reached by an MCP app, which runs the server with no arguments. */
function runCli(command: Exclude<ReturnType<typeof parseCli>, { kind: 'serve' }>): number {
	switch (command.kind) {
		case 'version':
			process.stdout.write(`${__PKG_VERSION__}\n`);
			return 0;
		case 'help':
			process.stdout.write(helpText(__PKG_VERSION__, RUN));
			return 0;
		case 'stop': {
			if (!fs.existsSync(HELPER_PATH)) {
				process.stderr.write(`The helper (helper.mjs) is not next to this server (${path.dirname(HELPER_PATH)}).\n`);
				return 1;
			}
			const args = command.profiles ? [HELPER_PATH, '--chrome-profiles', '--stop'] : [HELPER_PATH, '--stop'];
			return spawnSync(process.execPath, args, { stdio: 'inherit', windowsHide: true }).status ?? 1;
		}
		case 'profiles': {
			const userDataDir = chromeUserDataDir(process.env, process.platform, os.homedir());
			process.stdout.write(profilesText({
				profiles: readProfiles(userDataDir),
				userDataDir,
				enabled: readChromeProfilesConfig(HOME).enabled,
				configPath: path.join(HOME, 'config.json'),
				run: RUN,
			}));
			return 0;
		}
		case 'enable-profiles': {
			const result = enableProfiles(HOME);
			(result.ok ? process.stdout : process.stderr).write(result.message + '\n');
			return result.ok ? 0 : 1;
		}
		case 'error':
			process.stderr.write(command.message + '\n');
			return 2;
	}
}

const command = parseCli(process.argv.slice(2));
if (command.kind === 'serve') {
	main().catch((err) => {
		console.error('MCP server fatal error:', err);
		process.exit(1);
	});
} else {
	process.exitCode = runCli(command);
}
