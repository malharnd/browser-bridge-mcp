import * as http from 'http';
import * as net from 'net';
import * as fs from 'fs';
import express from 'express';
import type { CDPManager } from './cdp';
import { exceptionToConsoleEntry, type CDPTab, type DownloadBehavior } from './cdp-tab';
import { Logger, tabHost, type TabHost } from './platform';
import { PROFILE_HEADER, decodeProfileHeader } from './chrome-profiles/header';
import { allowsAllExistingTabs, enforceTabAccess as runEnforceTabAccess } from './sharing';
import { cssClip, imageInfo, ImageInfo, PageView } from './capture';
import { CONSOLE_GROUPS, CONSOLE_LEVELS, ConsoleGroup, ConsoleLevel, consoleAtLevel, filterNetwork, groupConsole } from './log-filters';
import { centreOf, outsideView, whatIsAt } from './page-scripts';
import { decodePng, pixelAt } from './png';
import { leaseBusyError } from './clients';
import { EVAL_KEEP_MS, LateResults, waitFrom } from './late-results';
import { clampSteps, interpolate, keyDefinition, modifiersBitmask, SUPPORTED_KEY_NAMES, type Point } from './input';
import { FRAME_SCALE_NOTE, compensateForZoom, detectZoom, type MetricsProbe, type MetricsRequest } from './emulation';
import { waitForDocument } from './document-wait';
export { waitForDocument };

const DOWNLOAD_BEHAVIORS: ReadonlySet<DownloadBehavior> = new Set(['allow', 'allowAndName', 'deny', 'default']);

/**
 * Named cause + remedy for the degraded path, repeated verbatim in `/status`
 * and in every error raised while degraded. A silent fallback previously cost
 * an entire debugging session: pages the user opened never became attachable
 * and `browser_tab_open` failed with raw internal text, which read as
 * extension bugs rather than one missing flag.
 */
/**
 * The note `/press` adds for a key VS Code's integrated browser takes for its
 * own keybindings, or undefined. Chrome on its own runs the page's defaults,
 * so the standalone browser never gets one.
 */
export function forwardedKeyNote(kind: TabHost['kind'], key: string, modifiers: readonly string[]): string | undefined {
	if (kind !== 'vscode') return undefined;
	// VS Code's integrated browser (preload-browserView.ts) intercepts
	// trusted Escape, F-keys and most Ctrl/Cmd/Alt chords at window level:
	// preventDefault + forward to the workbench as a keybinding. Page
	// keydown listeners still run first, but browser-native defaults
	// (popover light-dismiss, <dialog> close on Escape, F5 reload) do
	// not. Say so, or a caller will conclude the key never arrived.
	const forwarded = key === 'Escape' || /^F\d+$/.test(key)
		|| modifiers.some(m => m === 'Control' || m === 'Meta' || m === 'Alt');
	return forwarded
		? 'VS Code forwards this key to its own keybindings after the page\'s keydown listeners run: browser-native defaults (popover/dialog close on Escape, F-key actions) do not fire in the integrated browser. Close a popover with browser_eval `el.hidePopover()` or `dialog.requestClose()` instead.'
		: undefined;
}

/** An error's message, never `String(err)`: that adds "Error: ", and the MCP layer adds its own. */
export function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** What `Runtime.evaluate` answers. */
interface EvalResult { result: { value?: unknown; description?: string }; exceptionDetails?: unknown }

/** A finished script's answer: its value, or what it threw. */
const evalAnswer = (r: EvalResult) => r.exceptionDetails ? { ok: false, error: evalErrorText(r) } : { ok: true, data: r.result.value };

/** A script that outlived the wait for it. An error, so that nobody takes it for the script's value. */
const stillRunning = (evalId: string, waitedMs: number, hint = '') => ({
	ok: false,
	evalId,
	error: `Still running after ${waitedMs / 1000} s. Do not send the script again: it would run a second time. Get its result with browser_eval {evalId: "${evalId}"} (over HTTP: POST /eval/result). `
		+ `It may run for ${EVAL_KEEP_MS / 60_000} minutes in all, and is lost if the tab closes or loads another page.${hint}`,
});

/**
 * The message for a `Runtime.evaluate` that threw. A rejected promise (with
 * `awaitPromise`) leaves `result` as an empty object and puts the error in
 * `exceptionDetails` only, so read it from there, the way console exceptions are.
 */
export function evalErrorText(result: { result?: { description?: string }; exceptionDetails?: unknown }): string {
	const text = exceptionToConsoleEntry({ exceptionDetails: result.exceptionDetails ?? {} }, 0).text;
	return text || result.result?.description || 'Evaluation error';
}

/**
 * Why a URL may not be opened in a Chrome profile, or undefined. Only web pages
 * are allowed: in the user's own signed-in profile, `file:` would let an agent
 * read local files, and Chrome's own pages (`chrome://settings` and the like,
 * `about:` aliases of them, extension and DevTools pages) can change the profile.
 * Text that is not a URL is left to Chrome, which refuses it on its own.
 */
export function profileUrlRefusal(raw: string): string | undefined {
	let url = String(raw).trim();
	let inner = url;
	while (/^view-source:/i.test(inner)) inner = inner.slice('view-source:'.length);
	let parsed: URL;
	try { parsed = new URL(inner); } catch { return undefined; }
	url = parsed.href;
	const scheme = parsed.protocol.toLowerCase();
	if (scheme === 'http:' || scheme === 'https:' || scheme === 'data:' || scheme === 'blob:') return undefined;
	if (scheme === 'about:' && (parsed.pathname === 'blank' || parsed.pathname === 'srcdoc')) return undefined;
	return `Refused: ${scheme.slice(0, -1)} pages cannot be opened in your Chrome profile. Local files and Chrome's own pages (settings, passwords, extensions) are off limits there, so only http(s) web pages are allowed.`;
}

/**
 * The failure `Page.navigate` reported while still resolving, or undefined.
 * `net::ERR_ABORTED` is left alone: a link that downloads a file, or a
 * navigation the page itself replaced, ends that way and is not a failure.
 * `answered` is the HTTP status, when the server did answer: an error status
 * with an empty body is what Chrome calls ERR_HTTP_RESPONSE_CODE_FAILURE.
 */
export function navigationFailure(result: unknown, answered?: { status: number; statusText?: string }): string | undefined {
	const errorText = (result as { errorText?: unknown } | undefined)?.errorText;
	if (typeof errorText !== 'string' || !errorText || errorText === 'net::ERR_ABORTED') return undefined;
	if (answered && answered.status >= 400) {
		return `Navigation failed: the server answered HTTP ${answered.status}${answered.statusText ? ` ${answered.statusText}` : ''}, with no page to show (${errorText})`;
	}
	return `Navigation failed: ${errorText}`;
}

/**
 * The HTTP status of a navigation's document, from the tab's network log: the
 * entry whose requestId is the navigation's loaderId (Chrome uses the same id
 * for both), or, without one (a tab just opened on the url), the latest
 * top-level document. The last hop of a redirect wins. Undefined when the
 * response is not in the log (yet), or the page did not come over HTTP.
 */
export function documentStatus(entries: ReadonlyArray<{ requestId: string; type?: string; target?: string; status?: number; statusText?: string }>, loaderId?: string): { status: number; statusText?: string } | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		const match = loaderId ? e.requestId === loaderId : e.type === 'Document' && !e.target;
		if (match && typeof e.status === 'number' && e.status > 0) return { status: e.status, ...(e.statusText ? { statusText: e.statusText } : {}) };
		if (match && !loaderId) return undefined;
	}
	return undefined;
}

/** What a navigation result gains from its document's status: the status, and a warning when it is an error page. */
export function statusFields(found: { status: number; statusText?: string } | undefined): { status?: number; warning?: string } {
	if (!found) return {};
	if (found.status < 400) return { status: found.status };
	return { status: found.status, warning: `The server answered HTTP ${found.status}${found.statusText ? ` ${found.statusText}` : ''}: the page shown is its error page, not the content asked for.` };
}

/** Where slice `slice` of a page starts: the browser cannot scroll the last one past the bottom. */
export function sliceTop(slice: number, viewportHeight: number, scrollHeight: number): number {
	return Math.max(0, Math.min(slice * viewportHeight, scrollHeight - viewportHeight));
}

/**
 * Resolves once the page has painted, or 1 s after its document arrived. Until
 * then (up to 500 ms on a page with nothing to show yet) Chrome throws input
 * away without an error, so a click sent straight after a navigation is lost.
 */
export const PAINTED_SCRIPT = `new Promise(done => {
	const arrived = performance.getEntriesByType('navigation')[0]?.responseStart ?? 0;
	const check = () => {
		if (performance.getEntriesByName('first-paint').length || performance.now() - arrived > 1000) done(0);
		else setTimeout(check, 20);
	};
	check();
})`;

/**
 * Make sure a tab is showing before input that only a showing tab receives.
 * Chrome holds touch input for a background tab until it is shown (the call
 * hangs), and applies a cleared device-metrics override only then. Returns
 * `visible` when it already was, `brought` after bringing it to the front of
 * its window, and `hidden` when it could not be (no `Page.bringToFront` here).
 */
export const BRING_TO_FRONT_TIMEOUT_MS = 5000;

export async function bringToFrontIfHidden(
	send: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
	{ timeoutMs = BRING_TO_FRONT_TIMEOUT_MS, pollMs = 50, retryMs = 1000 }: { timeoutMs?: number; pollMs?: number; retryMs?: number } = {},
): Promise<'visible' | 'brought' | 'hidden'> {
	const state = async () => {
		const r = await send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }) as { result?: { value?: unknown } };
		return r?.result?.value;
	};
	if (await state() !== 'hidden') return 'visible';
	try { await send('Page.bringToFront'); } catch { return 'hidden'; }
	// A live Chrome sometimes takes over 2 s to show the tab, or drops the
	// request (the user switched tabs meanwhile): ask again every retryMs.
	const deadline = Date.now() + timeoutMs;
	let nextAsk = Date.now() + retryMs;
	while (Date.now() < deadline) {
		if (await state() !== 'hidden') return 'brought';
		if (Date.now() >= nextAsk) {
			await send('Page.bringToFront').catch(() => {});
			nextAsk = Date.now() + retryMs;
		}
		await new Promise(resolve => setTimeout(resolve, pollMs));
	}
	return 'hidden';
}

/**
 * In-page probe for where a touch really lands. Chrome's touch adjustment snaps a
 * touch to a nearby control or text field (about 10 screen px; on a page shown
 * zoomed out, many more CSS px), so the element under the sent point may never
 * get it. Armed before the touch, read after.
 */
export function touchProbeArm(point?: { x: number; y: number }): string {
	const at = point ? `document.elementFromPoint(${Number(point.x)}, ${Number(point.y)})` : 'undefined';
	return `(() => { window.__bbmTouchTarget = undefined; window.__bbmTouchExpected = ${at}; window.addEventListener('pointerdown', e => { window.__bbmTouchTarget = e.target; }, { capture: true, once: true }); return true; })()`;
}
export function touchProbeRead(selector: string | undefined): string {
	return `(() => {
		const t = window.__bbmTouchTarget;
		const expected = window.__bbmTouchExpected;
		delete window.__bbmTouchTarget;
		delete window.__bbmTouchExpected;
		if (!(t instanceof Element)) return null;
		const nameOf = n => n.tagName.toLowerCase() + (n.id ? '#' + n.id : '');
		const sel = ${JSON.stringify(selector ?? null)};
		const el = sel ? document.querySelector(sel) : (expected instanceof Element ? expected : null);
		return { landedOn: nameOf(t), expected: el ? nameOf(el) : null, onTarget: el ? (el === t || el.contains(t)) : null };
	})()`;
}

/** The fields a touch result gains when Chrome moved the touch off the element asked for. */
export function touchLanding(selector: string | undefined, probe: unknown): { landedOn: string; warning: string } | undefined {
	const p = probe as { landedOn?: unknown; expected?: unknown; onTarget?: unknown } | null | undefined;
	if (!p || typeof p.landedOn !== 'string' || p.onTarget !== false) return undefined;
	// A selector names the element asked for; a bare point, the element that was under it.
	const asked = selector ?? (typeof p.expected === 'string' ? p.expected : undefined);
	if (!asked) return undefined;
	return {
		landedOn: p.landedOn,
		warning: `Chrome moved the touch from ${asked} to ${p.landedOn}: on a touch device Chrome snaps a touch to a nearby control or text field, and on a page shown zoomed out (no <meta name="viewport">) that reach covers more of the page. The page saw the touch on ${p.landedOn}, not on ${asked}.`,
	};
}

/** Why touch input cannot go to a tab that stays in the background. */
/**
 * Chrome counts a tab as not showing when it is a background tab, and also when
 * its window is minimized or covered by another window; a background program
 * cannot raise that window (Page.bringToFront switches tabs, but Windows keeps
 * the window where it is). Only the user can.
 */
export const HIDDEN_TOUCH_ERROR = 'Chrome says this tab is not showing: it is a background tab, or its window is minimized or covered by another window. Touch input (browser_emulate mobile:true) only reaches a tab that is showing, and the browser cannot raise a covered window by itself. Ask the user to bring the browser window to the front with this tab selected, then try again; or clear touch emulation with browser_emulate {reset:true} and use mouse input.';
export const HIDDEN_RESET_NOTE = 'This tab is not showing (a background tab, or its window is minimized or covered): Chrome restores its normal size when the tab is next shown.';
export const MINIMIZED_TOUCH_ERROR = 'The browser window with this tab is minimized, and Chrome holds touch input (browser_emulate mobile:true) until the window is shown again. Ask the user to restore the browser window, then try again; or clear touch emulation with browser_emulate {reset:true} and use mouse input.';

/**
 * How long a call that should be quick may run before the bridge asks whether
 * Chrome has stopped drawing its tab. Chrome holds screenshots, scrolling and
 * anything that waits for a frame while a tab is not showing, so such a call
 * would otherwise wait out the whole CDP timeout (30 s). Above the ~5 s a
 * minimized window takes to answer its first mouse move.
 */
export const STALL_CHECK_MS = 8000;

/** Why a call to a tab that is not showing stopped, and what to do about it. */
export function notShowingError(why: 'minimized' | 'hidden', waitedMs: number): string {
	const where = why === 'minimized'
		? 'its window is minimized'
		: 'the tab is not showing: it is a background tab, or its window is covered by another window or off-screen';
	return `Chrome has stopped drawing this tab, so nothing came back in ${Math.round(waitedMs / 1000)} s: ${where}. `
		+ 'While a tab is not showing, Chrome holds screenshots, scrolling, mouse input and anything that waits for the next frame. '
		+ 'Ask the user to bring the Chrome window to the front with this tab selected, then try again. '
		+ 'The call may still finish once the tab is shown, so check the page before repeating it. '
		+ 'Reading the page (browser_eval without waiting for a frame, browser_snapshot, browser_dom, browser_url) keeps working meanwhile.';
}

/** Added to a timed-out call's error when the tab turns out not to be showing. */
export function notShowingHint(why: 'minimized' | 'hidden'): string {
	return why === 'minimized'
		? ' The tab\'s window is minimized: Chrome holds anything that waits for a frame (requestAnimationFrame, screenshots) until it is shown. Ask the user to restore the window.'
		: ' The tab is not showing (a background tab, or its window is covered or off-screen): Chrome holds anything that waits for a frame (requestAnimationFrame, screenshots) until it is shown. Ask the user to bring the Chrome window to the front with this tab selected.';
}

/** `{x, y}` from a request body when both are finite numbers. */
export function pointFrom(body: { x?: unknown; y?: unknown } | undefined): { x: number; y: number } | undefined {
	const x = body?.x, y = body?.y;
	return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : undefined;
}

/** Why a request names no target, or more than one: undefined when it names exactly one of a selector, a snapshot's nodeId, and a point. */
export function targetError(selector: unknown, point: { x: number; y: number } | undefined, nodeId?: unknown): string | undefined {
	const given = [Boolean(selector), nodeId !== undefined && nodeId !== null && nodeId !== '', Boolean(point)].filter(Boolean).length;
	if (given > 1) return 'Pass only one of selector, nodeId, and x with y.';
	if (given === 0) return 'Missing target: pass selector, nodeId (from browser_snapshot), or x and y.';
	return undefined;
}

/** What a page under touch emulation does with input, for the result of `/emulate` with `mobile: true`. */
export const TOUCH_MODE_NOTE = 'Touch emulation is on (mobile: true): browser_click and browser_drag send touch input, as a phone would. There is no hover on a touch screen, so hover styles and tooltips do not show, and a touch held still selects text. Clear it with browser_emulate {reset:true} to get mouse input back.';

/** How long a touchStart may take before it counts as held by Chrome. */
export const TOUCH_START_TIMEOUT_MS = 3000;

export function touchHeldError(timeoutMs = TOUCH_START_TIMEOUT_MS): string {
	return `Chrome did not take the touch within ${timeoutMs / 1000} s: it holds touch input while a tab is not showing (its window is minimized or covered, or it is a background tab). The touch was cancelled, so it will not land later. Ask the user to bring the browser window to the front with this tab selected, then try again; or clear touch emulation with browser_emulate {reset:true} and use mouse input.`;
}

/**
 * Send a touchStart, giving up after `timeoutMs`. Chrome holds touch input for
 * a tab that is not showing until it is shown, and the call answers only then
 * (or never). If it does not answer in time, queue a touchCancel behind it:
 * when Chrome does deliver the held touch, the cancel follows at once, so no
 * finger is left down for the next tap to land in. True when it was taken.
 */
export async function startTouch(
	send: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
	point: { x: number; y: number },
	timeoutMs = TOUCH_START_TIMEOUT_MS,
): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const started = send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: point.x, y: point.y }] }).then(() => true as const);
	const late = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
	try {
		if (await Promise.race([started, late])) return true;
	} finally {
		clearTimeout(timer);
	}
	started.catch(() => {});
	send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => {});
	return false;
}

/** How the user stops the helper (standalone or Chrome profiles), as `tabHost().stopCommand` gives it. */
function helperStopCommand(): string {
	return tabHost().stopCommand ?? 'node "<repo>/dist/helper.mjs" --stop';
}

/** How the user lets the standalone browser's agents drive the tabs they opened themselves. */
function standaloneAllowAll(): string {
	return `"allowAllExistingTabs": true in ~/.browser-bridge-mcp/config.json (or BROWSER_MCP_ALLOW_ALL_EXISTING_TABS=1 in the MCP server's environment), then a restart of the helper (${helperStopCommand()}; the next call starts it again)`;
}

const DEGRADED_WARNING =
	'DEGRADED: the `browser` API proposal is declared but not granted, so the bridge is on the debug-session fallback. '
	+ 'Consequences: pages you did not open cannot be attached (even once shared in VS Code), browser_tab_open is unavailable, '
	+ 'and each bridge tab shows a debug toolbar. '
	+ 'Remedy: add "enable-proposed-api": ["malharnd.browser-bridge-mcp"] to argv.json (Preferences: Configure Runtime Arguments) '
	+ 'or launch with --enable-proposed-api malharnd.browser-bridge-mcp, then fully restart VS Code.';

/** Shape of the nodes CDP returns from `Accessibility.getFullAXTree`. */
interface RawAXNode {
	nodeId: string;
	/** The DOM node behind it; none for a node Chrome made up (a line of text, say). */
	backendDOMNodeId?: number;
	ignored?: boolean;
	role?: { value?: unknown };
	name?: { value?: unknown };
	value?: { value?: unknown };
	description?: { value?: unknown };
	childIds?: string[];
	properties?: Array<{ name: string; value?: { value?: unknown } }>;
}

/** Roles an agent can actually act on — the useful subset when `interactiveOnly`. */
const INTERACTIVE_ROLES = new Set([
	'button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option',
	'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider',
	'searchbox', 'spinbutton', 'treeitem',
]);

/**
 * Roles that never carry information of their own: `InlineTextBox` duplicates
 * the text of its parent `StaticText`, and `LineBreak` is pure layout.
 */
const NOISE_ROLES = new Set(['InlineTextBox', 'LineBreak']);

/** Properties worth keeping; the rest is mostly ARIA bookkeeping that bloats the payload. */
const KEPT_PROPERTIES = new Set(['checked', 'disabled', 'expanded', 'focused', 'level', 'pressed', 'required', 'selected']);

function axText(field?: { value?: unknown }): string | undefined {
	const value = field?.value;
	return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Like axText but keeps numbers too — a slider/spinbutton value arrives as a number. */
function axScalar(field?: { value?: unknown }): string | number | undefined {
	const value = field?.value;
	if (typeof value === 'string' && value !== '') return value;
	if (typeof value === 'number') return value;
	return undefined;
}

/** Restrict a flat AX node list to `rootId` and everything beneath it. */
export function descendantsOf(nodes: RawAXNode[], rootId: string): RawAXNode[] {
	const byId = new Map(nodes.map(node => [node.nodeId, node]));
	const out: RawAXNode[] = [];
	const seen = new Set<string>();
	const stack = [rootId];
	while (stack.length) {
		const id = stack.pop()!;
		if (seen.has(id)) continue;
		seen.add(id);
		const node = byId.get(id);
		if (!node) continue;
		out.push(node);
		// Push children reversed so the LIFO stack pops them in document order;
		// a straight push would emit each level's last child first.
		const kids = node.childIds ?? [];
		for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
	}
	return out;
}

/**
 * Collapse verbose AX nodes into a compact, agent-readable projection.
 *
 * The raw tree carries a `{value: {type, value}}` wrapper on every field plus a
 * long `properties` array, most of which an agent never reads. Dropping ignored
 * nodes (invisible to assistive tech anyway) and nameless structural nodes is
 * what turns a 291k-character dump into something usable.
 */
export function projectAXNodes(
	nodes: RawAXNode[],
	opts: { includeIgnored?: boolean; interactiveOnly?: boolean } = {},
): Array<Record<string, unknown>> {
	const out: Array<Record<string, unknown>> = [];
	for (const node of nodes) {
		if (node.ignored && !opts.includeIgnored) continue;

		const role = axText(node.role);
		const name = axText(node.name);
		if (role && NOISE_ROLES.has(role)) continue;
		if (opts.interactiveOnly && !(role && INTERACTIVE_ROLES.has(role))) continue;
		// Unnamed nodes only earn their place if they are actionable: an unnamed
		// button still matters (and flags an a11y gap), but the sea of unnamed
		// `generic` wrappers a component framework emits is pure noise — and is
		// most of what makes a raw SPA tree six figures of characters.
		// Ignored nodes are mostly unnamed, so the rule above would drop them
		// all again: when the caller asked for them, keep them, marked.
		const keepIgnored = node.ignored === true && opts.includeIgnored === true;
		if (!name && !(role && INTERACTIVE_ROLES.has(role)) && !keepIgnored) continue;

		// The DOM node's id, not the tree's own: it is what /click and the others take.
		const entry: Record<string, unknown> = node.backendDOMNodeId === undefined ? {} : { nodeId: String(node.backendDOMNodeId) };
		if (keepIgnored) entry.ignored = true;
		if (role) entry.role = role;
		if (name) entry.name = name;
		const value = axScalar(node.value);
		if (value !== undefined) entry.value = value;
		const description = axText(node.description);
		if (description) entry.description = description;

		for (const prop of node.properties ?? []) {
			if (!KEPT_PROPERTIES.has(prop.name)) continue;
			let propValue = prop.value?.value;
			// CDP sends tristate props (checked/pressed) as strings, not booleans.
			// Normalise so `checked:"false"` is dropped like a boolean false and a
			// consumer never reads the truthy string "false" as checked.
			if (propValue === 'true') propValue = true;
			else if (propValue === 'false') propValue = false;
			// Skip the defaults — `disabled: false` on every node is pure noise.
			if (propValue === false || propValue === undefined || propValue === '') continue;
			entry[prop.name] = propValue;
		}
		out.push(entry);
	}
	return out;
}

/** True for a Host header naming loopback (any port). Absent Host = HTTP/1.0 local tool. */
export function isLoopbackHost(host: string | undefined): boolean {
	if (host === undefined) return true;
	const name = host.startsWith('[')
		? host.slice(0, host.indexOf(']') + 1)
		: host.replace(/:\d+$/, '');
	return ['127.0.0.1', 'localhost', '[::1]'].includes(name.toLowerCase());
}

/**
 * True when a request comes from a web page and must be refused. Legit callers
 * (MCP server, curl, extension host) send a loopback Host and neither of the
 * browser-only headers.
 *  - `Origin`: sent on every cross-origin fetch and on every POST from a page.
 *  - non-loopback `Host`: a page whose hostname was rebound to loopback. To the
 *    browser those requests are same-origin, so nothing else gives them away.
 *  - `Sec-Fetch-Site`: covers what the two above miss, a cross-site GET without
 *    CORS (an `<img>` or a link aimed at the port) that has no Origin and a
 *    loopback Host. Only `none` passes: the user typed the URL themselves.
 */
export function isBrowserRequest(headers: { origin?: string; host?: string; secFetchSite?: string }): boolean {
	if (headers.origin !== undefined) return true;
	if (!isLoopbackHost(headers.host)) return true;
	return headers.secFetchSite !== undefined && headers.secFetchSite.toLowerCase() !== 'none';
}

/**
 * Decides, before routing, whether a request may go on: undefined lets it
 * through, a string refuses it with that message. Only the Chrome-profiles
 * helper sets one (to bind each client to one profile and to connect to
 * Chrome first); `profile` is the decoded `X-Bridge-Profile` header.
 */
export type ClientGate = (r: { clientId?: string; profile?: string; path: string }) => Promise<string | undefined>;

/** Never gated: a client must always be able to ask how things stand, say it is leaving, or stop the helper. */
const UNGATED_PATHS: ReadonlySet<string> = new Set(['/status', '/shutdown', '/client/release']);

export class BridgeServer {
	private app: express.Application;
	private server: http.Server | null = null;
	private cdp: CDPManager;
	private log: Logger;
	private ensureBrowser: ((url?: string, clientId?: string) => Promise<void>) | null = null;
	private requestObserver: ((r: { clientId?: string; clientPid?: number; path: string }) => void) | null = null;
	/** Only the standalone helper sets one; without it `/shutdown` is not a route. */
	private shutdownHandler: (() => void) | null = null;
	/** Only the Chrome-profiles helper sets these. */
	private clientGate: ClientGate | null = null;
	private statusExtra: ((clientId: string | undefined) => Record<string, unknown>) | null = null;
	private inFlight = 0;
	private emulatePath: 'emulation' | 'page' | 'unknown' = 'unknown';
	/** Set when listening on a unix socket / named pipe instead of a TCP port. */
	private socketPath: string | null = null;
	/** First workspace folder of the window this bridge belongs to. */
	private workspace: string;

	constructor(cdp: CDPManager, log: Logger, workspace = '') {
		this.cdp = cdp;
		this.log = log;
		this.workspace = workspace;
		this.app = express();
		// DNS-rebinding guard. Binding to 127.0.0.1 does not stop a web page
		// whose hostname was rebound to loopback: to the browser those requests
		// are same-origin. See `isBrowserRequest` for what gives a page away.
		// Runs before body parsing.
		this.app.use((req, res, next) => {
			if (isBrowserRequest({ origin: req.get('Origin'), host: req.get('Host'), secFetchSite: req.get('Sec-Fetch-Site') })) {
				res.status(403).json({ ok: false, error: 'Forbidden: browser-originated or non-loopback request' });
				return;
			}
			next();
		});
		// After the guard, so a page can never pass itself off as a live client.
		this.app.use((req, res, next) => {
			this.inFlight++;
			let done = false;
			const finish = () => { if (!done) { done = true; this.inFlight--; } };
			res.once('finish', finish);
			res.once('close', finish);
			if (this.requestObserver) {
				try {
					this.requestObserver({ clientId: this.clientIdFor(req), clientPid: this.clientPidFor(req), path: req.path });
				} catch (err) {
					this.log.appendLine(`[HTTP] Request observer failed: ${err}`);
				}
			}
			next();
		});
		// After the observer, so a refused client still counts as alive; before
		// any route, so nothing a refused request asks for runs. A gate that
		// throws refuses with its error's message, like a returned one.
		this.app.use((req, res, next) => {
			const gate = this.clientGate;
			if (!gate || UNGATED_PATHS.has(req.path)) { next(); return; }
			const refuse = (error: string) => res.json({ ok: false, reason: 'client_gate', error });
			const asked = { clientId: this.clientIdFor(req), profile: decodeProfileHeader(req.get(PROFILE_HEADER)), path: req.path };
			// Through a promise, so a gate that throws before returning one is refused the same way.
			Promise.resolve().then(() => gate(asked))
				.then(
					error => { if (typeof error === 'string') refuse(error); else next(); },
					err => refuse(err instanceof Error ? err.message : String(err)),
				);
		});
		this.app.use(express.json());
		this.setupRoutes();
	}

	setEnsureBrowser(fn: (url?: string, clientId?: string) => Promise<void>): void {
		this.ensureBrowser = fn;
	}

	/**
	 * Called for every request that passes the browser-origin guard, before
	 * routing (so `/client/release` too). The standalone helper uses it to
	 * know which MCP servers are still alive.
	 */
	setRequestObserver(fn: (r: { clientId?: string; clientPid?: number; path: string }) => void): void {
		this.requestObserver = fn;
	}

	/** Requests past the browser-origin guard that have not been answered yet (the profiles helper's idle disconnect waits for none). */
	get pendingRequests(): number {
		return this.inFlight;
	}

	/**
	 * Makes `POST /shutdown` a route, answered before `fn` runs. Only the
	 * standalone helper sets this, for `helper.mjs --stop`: on Windows a
	 * signal ends a process without running its handlers.
	 */
	setShutdownHandler(fn: () => void): void {
		this.shutdownHandler = fn;
	}

	/** See {@link ClientGate}. `/status`, `/shutdown` and `/client/release` are never gated. */
	setClientGate(gate: ClientGate): void {
		this.clientGate = gate;
	}

	/**
	 * Fields merged into `/status`'s data, last, so they win: the
	 * Chrome-profiles helper adds the requesting client's profile and the
	 * state of its connection to Chrome.
	 */
	setStatusExtra(fn: (clientId: string | undefined) => Record<string, unknown>): void {
		this.statusExtra = fn;
	}

	/**
	 * The `X-Bridge-Client` header a session's mcp-server.ts process sends on
	 * every request — its own random id, generated once at startup. Absent
	 * for curl, an older MCP build, or the VS Code language-model tools:
	 * those are "legacy" and keep today's global-pointer behaviour untouched
	 * (see `clients.ts`).
	 */
	private clientIdFor(req: express.Request): string | undefined {
		const header = req.get('X-Bridge-Client');
		const trimmed = header?.trim();
		return trimmed ? trimmed : undefined;
	}

	/** The `X-Bridge-Client-Pid` header: the MCP server's own process id, when it is a positive integer. */
	private clientPidFor(req: express.Request): number | undefined {
		const header = req.get('X-Bridge-Client-Pid')?.trim();
		if (!header || !/^\d+$/.test(header)) return undefined;
		const pid = Number(header);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	}

	/**
	 * Middleware that ensures at least one tab exists. If none exist, lazy-launches
	 * a browser. For `/navigate` (which has a URL), the launch navigates directly
	 * to the target; other endpoints get about:blank. Errors out if still no tab
	 * after the launch attempt.
	 */
	private requireAnyTab(lazyUrl?: (req: express.Request) => string | undefined): (req: express.Request, res: express.Response, next: express.NextFunction) => void {
		return (req, res, next) => {
			const run = async () => {
				// Enforce before creating or touching anything: /navigate is the
				// most impactful verb, so leaving it unguarded let a caller keep
				// driving a just-unshared tab simply by avoiding other endpoints.
				await this.enforceTabAccess().catch(() => undefined);
				// On a scoped bridge, the requesting client's own tabs: another client's neither stand in for nor block its first tab.
				const clientId = this.clientIdFor(req);
				if (this.cdp.tabCountFor(clientId) === 0 && this.ensureBrowser) {
					this.log.appendLine('[HTTP] No tabs, launching browser...');
					await this.ensureBrowser(lazyUrl?.(req), clientId);
				}
				if (this.cdp.stateFor(clientId) !== 'connected') {
					res.json({ ok: false, error: 'CDP not connected' });
					return;
				}
				next();
			};
			run().catch(err => {
				this.log.appendLine(`[HTTP] ensureBrowser error: ${err}`);
				// The standalone helper's launch errors name the browser and the cause; the agent cannot read its log.
				// The Chrome-profiles helper launches nothing: its errors already say what to do, so they go as they are.
				const kind = tabHost().kind;
				const message = err instanceof Error ? err.message : String(err);
				const cause = kind === 'standalone' ? `: ${message}` : '';
				res.json({ ok: false, error: kind === 'chrome-profile' ? message : `Failed to launch browser${cause}` });
			});
		};
	}

	/**
	 * Middleware for everything that is not an explicit "create a page" action.
	 *
	 * Reads must not mutate browser state. Lazy-launching from `/url`, `/dom`,
	 * `/snapshot` etc. minted a page, and — because there is no URL to launch
	 * at — dropped the user into VS Code's new-tab URL prompt, blocking a
	 * read on a human. Worse, cancelling that prompt still yielded a live
	 * `about:blank` tab indistinguishable from an accepted one, so an agent
	 * could read `about:blank` and confidently report it as the page state.
	 * Page creation now belongs to `/navigate` and `/tab/open` alone.
	 */
	private requireExistingTab(): (req: express.Request, res: express.Response, next: express.NextFunction) => void {
		return (req, res, next) => {
			this.enforceTabAccess()
				.catch(err => this.log.appendLine(`[Bridge] Tab access enforcement failed: ${err}`))
				.then(() => this.afterEnforcement(req, res, next));
		};
	}

	private afterEnforcement(req: express.Request, res: express.Response, next: express.NextFunction): void {
		{
			// On a scoped bridge, the requesting client's own count (see requireAnyTab).
			if (this.cdp.tabCountFor(this.clientIdFor(req)) === 0) {
				// "No attached page" is the wrong story when pages *are* open and
				// simply are not ours: an agent reports "nothing is open" while
				// the user looks straight at their page. This is the ordinary
				// case now that the bridge only drives tabs it opened, and it
				// short-circuits before `resolveTab` can explain a revocation —
				// so explain it here, where the caller actually lands.
				// The requesting client's count: in the Chrome-profiles helper, only its own profile's pages.
				const withheld = allowsAllExistingTabs() ? 0 : tabHost().userTabCount(this.clientIdFor(req));
				const revoked = this.revokedErrorFor(req);
				// A tabId the caller still holds (a tab since closed) is the real story.
				const askedTab = (req.query.tabId as string | undefined) ?? (req.body?.tabId as string | undefined);
				if (!revoked && askedTab) {
					res.json({ ok: false, reason: 'no_tab', error: 'No tab with that id. It was closed, or it is not one of this session\'s tabs: browser_tab_list shows the tabs you can use.' });
					return;
				}
				const kind = tabHost().kind;
				const where = kind === 'chrome-profile' ? 'in this Chrome profile' : `in the ${kind === 'standalone' ? 'standalone' : 'integrated'} browser`;
				res.json({
					ok: false,
					reason: revoked ? 'tab_revoked' : withheld > 0 ? 'no_drivable_page' : 'no_attached_page',
					error: revoked
						?? (withheld > 0
							? `No drivable page. ${withheld} page(s) are open ${where}, but the bridge only drives tabs it opened.`
							: 'No attached page. This is a read-only call, so the bridge did not create one.'),
					hint: withheld > 0
						// Both helpers are configured in config.json, not in VS Code's settings.
						? kind !== 'vscode'
							? `Open your own page with browser_navigate (url, no tabId) or browser_tab_open — same browser, same cookies, but a fresh load. To work in the user's existing pages instead, they must set ${standaloneAllowAll()}.`
							: 'Open your own page with browser_navigate (url, no tabId) or browser_tab_open — same browser, same cookies, but a fresh load. To work in the user\'s existing pages instead, they must enable browserBridgeMcp.allowAllExistingTabs.'
						: 'Call browser_navigate with a url and no tabId to create and attach a page, then retry. browser_tab_list shows attached tabs; browser_status reports capabilities.',
					// Name the cause here too: "no attached page" while degraded
					// usually means the page exists but is unattachable, which
					// is a very different situation from "no page open".
					...(tabHost().supportsMultiTab() ? {} : { degraded: true, warning: DEGRADED_WARNING }),
				});
				return;
			}
			if (this.cdp.state !== 'connected') {
				res.json({ ok: false, reason: 'not_connected', error: 'CDP not connected' });
				return;
			}
			next();
		};
	}

	/**
	 * Detach from every tab the bridge did not open, unless
	 * `browserBridgeMcp.allowAllExistingTabs` is on. Runs before tab-targeted
	 * work so a tab cannot be driven through a `tabId` captured earlier.
	 */
	private enforceTabAccess(): Promise<void> {
		// Delegates to the shared implementation so the language-model tools
		// honour the same access model (they previously bypassed it entirely).
		return runEnforceTabAccess(this.cdp);
	}

	/** Report the access model plainly, without overstating what it guarantees. */
	private tabAccessStatus(): Record<string, unknown> {
		if (tabHost().kind === 'chrome-profile') {
			// The user's own Chrome: the helper attaches to it and never closes it,
			// and a session never reaches past its own profile, whatever the setting.
			const stop = `stop the profiles helper (${helperStopCommand()}); stopping it does not close Chrome or any of its tabs`;
			return allowsAllExistingTabs()
				? {
					allowAllExistingTabs: true,
					mode: 'all-tabs',
					note: `allowAllExistingTabs is on: the bridge drives every tab in this session's Chrome profile, including ones you opened; tabs in other Chrome profiles are never reachable. To revoke access: close the tab, or set "allowAllExistingTabs": false in ~/.browser-bridge-mcp/config.json (and remove BROWSER_MCP_ALLOW_ALL_EXISTING_TABS from the MCP server's environment), then ${stop}.`,
				}
				: {
					allowAllExistingTabs: false,
					mode: 'bridge-owned-only',
					note: `Default: the bridge drives ONLY tabs it opened itself, in this session's Chrome profile; tabs in other Chrome profiles are never reachable. Tabs you opened are not attached and calls on their tabId fail; browser_tab_open / browser_navigate create bridge-owned tabs, so agents still work. To let agents drive the tabs you opened in this profile, set "allowAllExistingTabs": true in ~/.browser-bridge-mcp/config.json (or BROWSER_MCP_ALLOW_ALL_EXISTING_TABS=1 in the MCP server's environment), then ${stop}; the next call starts it again.`,
				};
		}
		if (tabHost().kind === 'standalone') {
			return allowsAllExistingTabs()
				? {
					allowAllExistingTabs: true,
					mode: 'all-tabs',
					note: `allowAllExistingTabs is on: the bridge drives every tab in the standalone browser, including ones you opened. To revoke access: close the tab, or set "allowAllExistingTabs": false in ~/.browser-bridge-mcp/config.json (and remove BROWSER_MCP_ALLOW_ALL_EXISTING_TABS from the MCP server's environment), then stop the helper (${helperStopCommand()}); stopping it also closes its browser.`,
				}
				: {
					allowAllExistingTabs: false,
					mode: 'bridge-owned-only',
					note: `Default: the bridge drives ONLY tabs it opened itself. Tabs you opened are detached and calls on their tabId fail; browser_tab_open / browser_navigate create bridge-owned tabs, so agents still work. To let agents drive tabs you opened, set ${standaloneAllowAll()}.`,
				};
		}
		if (!allowsAllExistingTabs()) {
			return {
				allowAllExistingTabs: false,
				mode: 'bridge-owned-only',
				note: 'Default: the bridge drives ONLY tabs it opened itself. Tabs you opened are detached and calls on their tabId fail; browser_tab_open / browser_navigate create bridge-owned tabs, so agents still work. Set browserBridgeMcp.allowAllExistingTabs to true to let agents drive tabs you opened.',
			};
		}
		return {
			allowAllExistingTabs: true,
			mode: 'all-tabs',
			note: 'browserBridgeMcp.allowAllExistingTabs is on: the bridge drives every browser tab in this window, including ones you opened. VS Code\'s share/unshare does NOT affect this — sharing is Copilot\'s consent gate for its own tools, and the proposed API exposes no sharing state here. To revoke access: close the tab, turn this setting off, or stop the bridge (Browser Bridge MCP: Stop).',
		};
	}

	/**
	 * Run enforcement, then the handler. For routes that take no
	 * tab-requiring middleware but still act on, close, or read from a
	 * specific tab — every one of those was a way around the guard.
	 */
	private guarded(
		handler: (req: express.Request, res: express.Response) => void | Promise<void>,
	): (req: express.Request, res: express.Response) => void {
		return (req, res) => {
			this.enforceTabAccess()
				.catch(err => this.log.appendLine(`[Bridge] Tab access enforcement failed: ${err}`))
				.then(() => handler(req, res))
				.catch(err => res.json({ ok: false, error: errorText(err) }));
		};
	}

	/**
	 * Explain a `tabId` the bridge has withdrawn, or undefined if this request
	 * named no tab or a tab that was never revoked. Shared by `resolveTab` and
	 * the no-tabs short-circuit, which an agent hits first when the revoked tab
	 * was the only one.
	 */
	private revokedErrorFor(req: express.Request): string | undefined {
		const tabId = (req.query.tabId as string | undefined) ?? (req.body?.tabId as string | undefined);
		const revoked = tabId ? this.cdp.revokedReason(tabId) : undefined;
		if (!revoked) return undefined;
		// Both helpers: config.json, not a VS Code setting.
		if (tabHost().kind !== 'vscode') {
			return `Tab ${tabId} is no longer accessible: ${revoked}. Work in your own tab (browser_tab_open, or browser_navigate with no tabId), or ask the user to set ${standaloneAllowAll()}.`;
		}
		return `Tab ${tabId} is no longer accessible: ${revoked}. Sharing the page in VS Code does not restore access — either work in your own tab (browser_tab_open, or browser_navigate with no tabId), or ask the user to enable browserBridgeMcp.allowAllExistingTabs.`;
	}

	/**
	 * Claim the right to drive `tab` for `clientId`: on the single-tab
	 * fallback path, refuses when another client's lease is live (isolation
	 * is impossible with one tab, so it is locked instead — see
	 * `clients.ts`); otherwise — or once claimed — assigns ownership (first
	 * header-bearing client to touch an unowned tab wins it) and records
	 * agent control (numbering/marking). Shared by every controlling route:
	 * middleware for most, called directly by `/navigate`, which special-cases
	 * its own tab resolution.
	 */
	private async claimControl(tab: CDPTab, clientId: string | undefined): Promise<{ ok: true } | { ok: false; error: string }> {
		if (clientId && !tabHost().supportsMultiTab()) {
			const claim = this.cdp.clients.claimLease(clientId);
			if (!claim.ok) return { ok: false, error: leaseBusyError(claim.since) };
		}
		this.cdp.claimTabForClient(tab, clientId);
		await this.cdp.noteAgentControl(tab).catch(err => this.log.appendLine(`[Bridge] Could not mark ${tab.tabId}: ${err}`));
		await tab.keepDrawing();
		return { ok: true };
	}

	/**
	 * Middleware for endpoints that can move the page: claims ownership/the
	 * fallback lease and records that an agent is working in the target tab,
	 * which is what numbers and marks it. Chained after the tab guards, so
	 * the tab is known to exist and be permitted. Deliberately not applied to
	 * reads — looking at a page is not working in it, a marker that appears
	 * from a screenshot would be noise, and reads must never be blocked by
	 * the fallback lease.
	 */
	private notesControl(): (req: express.Request, res: express.Response, next: express.NextFunction) => void {
		return (req, res, next) => {
			const { tab } = this.resolveTab(req);
			if (!tab) {
				// The handler's own resolveTab() reports the real error.
				next();
				return;
			}
			this.claimControl(tab, this.clientIdFor(req)).then(result => {
				if (!result.ok) { res.json({ ok: false, error: result.error }); return; }
				next();
			});
		};
	}

	/** What is on top at a viewport point ({@link whatIsAt}); nothing when the page cannot say. */
	private async elementAt(tab: CDPTab, x: number, y: number): Promise<{ at?: string; inside?: string; text?: string }> {
		try {
			const r = await tab.send('Runtime.evaluate', { expression: whatIsAt(x, y), returnByValue: true }) as { result?: { value?: { at: string; inside?: string; text?: string } | null } };
			return r.result?.value ?? {};
		} catch {
			return {};
		}
	}

	/** Why input at a viewport point would reach nothing, when it lies outside the visible page. Undefined when it is inside, or the page cannot say. */
	private async outsideError(tab: CDPTab, { x, y }: Point): Promise<string | undefined> {
		const r = await tab.send('Runtime.evaluate', { expression: outsideView(x, y), returnByValue: true }).catch(() => undefined) as { result?: { value?: unknown } } | undefined;
		const size = r?.result?.value;
		if (!Array.isArray(size)) return undefined;
		return `(${Math.round(x)}, ${Math.round(y)}) is outside the visible part of the page (${size[0]}×${size[1]} CSS px), so there is nothing there to reach and no input was sent. Scroll it into view, or take a new screenshot and read the position from that.`;
	}

	/** Scripts still running when the call that sent them stopped waiting. */
	private lateEvals = new LateResults<EvalResult>();

	/** The document each tab had when its last snapshot was taken: a nodeId means nothing in another one. */
	private snapshotDocuments = new WeakMap<CDPTab, string>();

	/** The id of a tab's current document; empty when the browser does not say. */
	private async documentId(tab: CDPTab): Promise<string> {
		const r = await tab.send('Page.getFrameTree').catch(() => undefined) as { frameTree?: { frame?: { loaderId?: string } } } | undefined;
		return r?.frameTree?.frame?.loaderId ?? '';
	}

	/**
	 * Run a function `(el, label)`, given as source, on the element a CSS
	 * selector or a snapshot's nodeId names, and return what it returns.
	 * Undefined when the page gave no answer (a selector that does not parse).
	 */
	private async onElement<T>(tab: CDPTab, target: string | { nodeId: unknown }, fn: string): Promise<(Partial<T> & { error?: string }) | undefined> {
		if (typeof target === 'string') {
			const label = JSON.stringify(target);
			const r = await tab.send('Runtime.evaluate', {
				expression: `(${fn})(document.querySelector(${label}), ${label})`,
				returnByValue: true,
				awaitPromise: true,
			}) as { result?: { value?: Partial<T> & { error?: string } } };
			return r.result?.value;
		}
		const fail = (error: string) => ({ error }) as Partial<T> & { error?: string };
		const id = String(target.nodeId);
		if (!/^\d+$/.test(id)) return fail(`"${id}" is not a nodeId: pass one from browser_snapshot.`);
		// Another document can have given the same number to another element.
		const taken = this.snapshotDocuments.get(tab);
		if (taken === undefined) return fail(`No snapshot of this tab has been taken, so nodeId ${id} names nothing yet. Call browser_snapshot first.`);
		if (taken !== await this.documentId(tab)) return fail(`This tab has since loaded another page, so nodeId ${id} no longer names anything. Call browser_snapshot again.`);
		const gone = `The element with nodeId ${id} is no longer in the page. Call browser_snapshot again.`;
		let objectId: string | undefined;
		try {
			const node = await tab.send('DOM.resolveNode', { backendNodeId: Number(id) }) as { object?: { objectId?: string } };
			objectId = node.object?.objectId;
		} catch {
			// No such node: said below.
		}
		if (!objectId) return fail(gone);
		try {
			const r = await tab.send('Runtime.callFunctionOn', {
				objectId,
				// A piece of text stands for the element it is in.
				functionDeclaration: `function() {
					const el = this.nodeType === 9 ? this.documentElement : this.nodeType === 1 ? this : this.parentElement || (this.parentNode && this.parentNode.host);
					if (!el || !el.isConnected) return { error: ${JSON.stringify(gone)} };
					return (${fn})(el, ${JSON.stringify(`nodeId ${id}`)});
				}`,
				returnByValue: true,
				awaitPromise: true,
			}) as { result?: { value?: Partial<T> & { error?: string } } };
			return r.result?.value;
		} finally {
			tab.send('Runtime.releaseObject', { objectId }).catch(() => undefined);
		}
	}

	/** The visible frames in a page, or in the part of it a selector names: `iframe#id (https://host)`. At most five. */
	private async framesIn(tab: CDPTab, selector: string | undefined): Promise<string[]> {
		const r = await tab.send('Runtime.evaluate', {
			expression: `(() => {
				const found = [];
				const walk = root => {
					if (root.matches && root.matches('iframe,frame')) { const b = root.getBoundingClientRect(); if (b.width > 1 && b.height > 1) found.push(root); }
					for (const el of root.querySelectorAll('*')) {
						if (el.matches('iframe,frame')) { const b = el.getBoundingClientRect(); if (b.width > 1 && b.height > 1) found.push(el); }
						if (el.shadowRoot) walk(el.shadowRoot);
					}
				};
				const root = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document'};
				if (root) walk(root);
				const name = f => { let host = ''; try { host = new URL(f.src, location.href).origin; } catch {} return f.tagName.toLowerCase() + (f.id ? '#' + f.id : '') + (host && host !== 'null' ? ' (' + host + ')' : ''); };
				return [...found.slice(0, 5).map(name), ...(found.length > 5 ? [(found.length - 5) + ' more'] : [])];
			})()`,
			returnByValue: true,
		}).catch(() => undefined) as { result?: { value?: string[] } } | undefined;
		return Array.isArray(r?.result?.value) ? r.result.value : [];
	}

	/** The page's size, scroll position and scales, for {@link cssClip}; undefined when the page does not answer. */
	private async pageView(tab: CDPTab): Promise<PageView | undefined> {
		try {
			const [page, layout] = await Promise.all([
				tab.send('Runtime.evaluate', { expression: '({ innerWidth, innerHeight, devicePixelRatio })', returnByValue: true }) as Promise<{ result?: { value?: { innerWidth: number; innerHeight: number; devicePixelRatio: number } } }>,
				tab.send('Page.getLayoutMetrics') as Promise<{ cssVisualViewport?: { pageX: number; pageY: number; scale: number; zoom?: number }; cssContentSize?: { width: number; height: number } }>,
			]);
			const value = page.result?.value;
			const viewport = layout.cssVisualViewport;
			const content = layout.cssContentSize;
			if (!value || !viewport || !content) return undefined;
			return {
				...value,
				zoom: viewport.zoom ?? 1,
				scale: viewport.scale,
				pageX: viewport.pageX,
				pageY: viewport.pageY,
				contentWidth: content.width,
				contentHeight: content.height,
			};
		} catch {
			return undefined;
		}
	}

	/** Capture the viewport or the whole page, at one image px per CSS px unless `deviceSize`. */
	private async capture(tab: CDPTab, { fullPage = false, deviceSize = false }: { fullPage?: boolean; deviceSize?: boolean } = {}): Promise<{ data: string; info?: ImageInfo }> {
		const view = await this.pageView(tab);
		const clip = deviceSize ? undefined : cssClip(view, fullPage);
		const { data } = await tab.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: fullPage, ...(clip ? { clip } : {}) }) as { data: string };
		return { data, info: imageInfo(data, view, fullPage) };
	}

	/** Middleware for reads that need the tab drawn (screenshots, colours); controlling calls get it from {@link claimControl}. */
	private keepsDrawn(): express.RequestHandler {
		return (req, _res, next) => {
			const { tab } = this.resolveTab(req);
			if (!tab) { next(); return; }
			tab.keepDrawing().then(() => next(), next);
		};
	}

	/** STALL_CHECK_MS; tests shorten it. */
	stallCheckMs = STALL_CHECK_MS;

	/**
	 * Middleware for calls that should answer quickly. If one has not answered
	 * after STALL_CHECK_MS and Chrome has stopped drawing its tab (minimized,
	 * background, covered), answer now with why, instead of letting it wait out
	 * the CDP timeout. Later writes by the handler are dropped. A call to a tab
	 * that is showing, or one the bridge cannot ask about, keeps waiting.
	 */
	private stallGuard(): express.RequestHandler {
		return (req, res, next) => {
			const { tab } = this.resolveTab(req);
			if (!tab) { next(); return; }
			const json = res.json.bind(res);
			res.json = (body?: unknown) => (res.headersSent ? res : json(body));
			const started = Date.now();
			const timer = setTimeout(() => {
				if (res.headersSent) return;
				this.notShowing(tab).then(why => {
					if (why && !res.headersSent) res.json({ ok: false, error: notShowingError(why, Date.now() - started) });
				}, () => undefined);
			}, this.stallCheckMs);
			res.on('close', () => clearTimeout(timer));
			next();
		};
	}

	/** Holds input back until the page takes it ({@link PAINTED_SCRIPT}). Best effort. */
	private untilPainted(): express.RequestHandler {
		return (req, _res, next) => {
			const { tab } = this.resolveTab(req);
			if (!tab) { next(); return; }
			tab.send('Runtime.evaluate', { expression: PAINTED_SCRIPT, awaitPromise: true, returnByValue: true }, { timeoutMs: 2000 })
				.then(() => next(), () => next());
		};
	}

	/**
	 * Whether Chrome has stopped drawing a tab: `minimized` from the browser
	 * itself (no page round trip, and reliable where visibilityState is not),
	 * else `hidden` from the page. Undefined when it is showing, the bridge
	 * keeps it drawn, or the page does not answer in time.
	 */
	private async notShowing(tab: CDPTab): Promise<'minimized' | 'hidden' | undefined> {
		// Showing or not, Chrome draws it: a slow call has another reason.
		if (tab.drawn) return undefined;
		if (await this.windowMinimized(tab)) return 'minimized';
		try {
			const r = await tab.send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }, { timeoutMs: 2000 }) as { result?: { value?: unknown } };
			return r?.result?.value === 'hidden' ? 'hidden' : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Whether the page has touch emulation on. Under it Chromium turns a mouse
	 * press into a touch that the mouse release never ends: the page sees a
	 * long press, VS Code opens its context menu, and the call hangs (issue
	 * #31). Asked of the page rather than tracked from `/emulate`, so it also
	 * holds after a reconnect, a half-failed `/emulate`, or emulation set
	 * outside the bridge. `(pointer: coarse)` rather than
	 * `maxTouchPoints`: a touchscreen laptop driven by a mouse reports
	 * touch points but a fine pointer, and its mouse input is not converted.
	 */
	private async touchEmulated(tab: CDPTab): Promise<boolean> {
		const result = await tab.send('Runtime.evaluate', {
			expression: `matchMedia('(pointer: coarse)').matches`,
			returnByValue: true,
		}) as { result: { value?: boolean } };
		return result.result.value === true;
	}

	/**
	 * Resolve the target tab for a request (query `?tabId=` or body `tabId`).
	 * A `tabId`-less request from a header-bearing client resolves through
	 * that client's own tabs, never the global pointer or another client's
	 * tab — see `CDPManager.getTab`.
	 */
	private resolveTab(req: express.Request): { tab?: CDPTab; error?: string } {
		const tabId = (req.query.tabId as string | undefined) ?? (req.body?.tabId as string | undefined);
		const clientId = this.clientIdFor(req);
		const tab = this.cdp.getTab(tabId, clientId);
		if (!tab) {
			// Distinguish "revoked" from "never existed": an agent holding a
			// tabId from before enforcement ran needs to know its access was
			// withdrawn, not that it mistyped an id.
			const revoked = this.revokedErrorFor(req);
			if (revoked) return { error: revoked };
			if (tabId) return { error: `No tab with id ${tabId}` };
			if (clientId) return { error: 'This session has no browser tab yet. browser_navigate with a url opens one, or pass a tabId from browser_tab_list.' };
			return { error: 'No active tab. Use browser_tab_open first.' };
		}
		return { tab };
	}

	/**
	 * Resolve a `/click`/`/drag` target — a CSS selector, a snapshot's
	 * `{nodeId}` or an explicit `{x, y}` — to a centre point in CSS px, viewport-relative (the coordinate
	 * space `Input.dispatchMouseEvent` and `document.elementFromPoint` both
	 * use). A selector is scrolled into view first only if it isn't already:
	 * an element already on screen keeps its position, so a drag anchored to
	 * it doesn't jump.
	 *
	 * Options: `zeroSizeHint` is appended to the "no layout box" error (`/click`
	 * uses it to point at `script:true`, which has no equivalent for `/drag`);
	 * `scroll: false` reads the current position without scrolling, for a
	 * second endpoint that must not move a first one already resolved;
	 * `checkCovered` also reports whether another element is on top at the
	 * centre point, in the same round trip.
	 */
	private async resolvePoint(
		tab: CDPTab,
		target: unknown,
		options: { zeroSizeHint?: string; scroll?: boolean; checkCovered?: boolean } = {},
	): Promise<(Point & { covered?: boolean; inViewport: boolean }) | { error: string }> {
		const byId = !!target && typeof target === 'object' && (target as { nodeId?: unknown }).nodeId !== undefined;
		if (target && typeof target === 'object' && !byId) {
			const x = Number((target as { x?: unknown }).x);
			const y = Number((target as { y?: unknown }).y);
			if (!Number.isFinite(x) || !Number.isFinite(y)) {
				return { error: `Invalid point ${JSON.stringify(target)}: x and y must be finite numbers.` };
			}
			return { x, y, inViewport: true };
		}
		if (!byId && (typeof target !== 'string' || !target)) {
			return { error: 'Expected a CSS selector string, {nodeId} or {x, y}' };
		}
		const val = await this.onElement<{ x: number; y: number; inViewport: boolean; covered?: boolean; zeroSize?: boolean }>(
			tab,
			target as string | { nodeId: unknown },
			centreOf({ scroll: options.scroll !== false, checkCovered: options.checkCovered === true }),
		);
		if (!val) return { error: `Failed to resolve ${byId ? `nodeId ${(target as { nodeId: unknown }).nodeId}` : `selector: ${target}`}` };
		if (val.error) return { error: val.error + (val.zeroSize ? options.zeroSizeHint ?? '' : '') };
		return { x: val.x!, y: val.y!, inViewport: val.inViewport === true, ...(val.covered !== undefined ? { covered: val.covered } : {}) };
	}

	/** Browser contexts whose download handling each client changed (key: client id, '' for none). */
	private downloadContexts = new Map<string, Set<string | undefined>>();

	private noteDownloadSetting(clientId: string | undefined, context: string | undefined, changed: boolean): void {
		const key = clientId ?? '';
		const set = this.downloadContexts.get(key) ?? new Set<string | undefined>();
		if (changed) set.add(context); else set.delete(context);
		if (set.size) this.downloadContexts.set(key, set); else this.downloadContexts.delete(key);
	}

	/** `behavior: "default"` from a client with no tab: reset, through the host, each context it changed. */
	private async resetDownloadsWithoutTab(clientId: string | undefined): Promise<{ ok: boolean; data?: unknown; error?: string }> {
		const contexts = this.downloadContexts.get(clientId ?? '');
		const done = { ok: true, data: { path: null, behavior: 'default' } };
		if (!contexts?.size) return { ...done, data: { ...done.data, note: 'This session has no tab, and changed no download setting that outlives its tabs: downloads already use the browser\'s own handling.' } };
		const host = tabHost();
		if (!host.resetDownloads) {
			// No browser-wide setting here: the page-level one went with its tabs.
			this.downloadContexts.delete(clientId ?? '');
			return done;
		}
		for (const context of [...contexts]) {
			if (await host.resetDownloads(context)) contexts.delete(context);
		}
		if (contexts.size) return { ok: false, error: 'Chrome did not take the reset. Open a tab with browser_navigate (url, no tabId), then call browser_download_set {behavior:"default"} again.' };
		this.downloadContexts.delete(clientId ?? '');
		return done;
	}

	/**
	 * Before touch input. A tab the bridge keeps drawn takes it as it is. For one
	 * it could not (VS Code's browser, or a Chrome that refused): refuse a
	 * minimized window (Chrome can still report its tab as visible, and would hold
	 * the touch), then bring a background tab forward.
	 */
	private async prepareTouch(tab: CDPTab): Promise<{ shown: 'visible' | 'brought' } | { error: string }> {
		if (tab.drawn) return { shown: 'visible' };
		if (await this.windowMinimized(tab)) return { error: MINIMIZED_TOUCH_ERROR };
		const shown = await bringToFrontIfHidden((method, params) => tab.send(method, params));
		if (shown === 'hidden') return { error: HIDDEN_TOUCH_ERROR };
		return { shown };
	}

	/**
	 * Wait until Chrome shows the page as it is now, before input at a point.
	 * Chrome picks the frame that gets the input from what it last drew, so right
	 * after a scroll (often the one that brought the target into view) the input
	 * goes to a frame from another site that was there before, not to the target.
	 * After a resize it goes by such a frame's old size, so /emulate waits too.
	 *
	 * Five animation frames: the page starts a frame well before an earlier one is
	 * drawn, but only a few can be on their way at once. After two, up to 7 in 100
	 * inputs still went astray; after three, 1 in 160. At most a second, for a tab
	 * that is not drawing. Best effort.
	 */
	private async settle(tab: CDPTab): Promise<void> {
		await tab.send('Runtime.evaluate', {
			expression: 'new Promise(r => { setTimeout(r, 1000); let n = 0; requestAnimationFrame(function next() { if (++n < 5) requestAnimationFrame(next); else r(); }); }).then(() => 0)',
			awaitPromise: true,
			returnByValue: true,
		}, { timeoutMs: 2000 }).catch(() => undefined);
	}

	/** Whether Chrome says the tab's window is minimized; false when it cannot say (the VS Code browser). */
	private async windowMinimized(tab: CDPTab): Promise<boolean> {
		const underlying = tab.browserTab;
		if (!underlying) return false;
		try {
			return await tabHost().windowState?.(underlying) === 'minimized';
		} catch {
			return false;
		}
	}

	/** Best effort: a page that blocks the probe only loses the landing report, never the touch. */
	private async armTouchProbe(tab: CDPTab, point?: { x: number; y: number }): Promise<void> {
		await tab.send('Runtime.evaluate', { expression: touchProbeArm(point), returnByValue: true }).catch(() => {});
	}

	private async readTouchProbe(tab: CDPTab, selector: string | undefined): Promise<{ landedOn?: string; warning?: string }> {
		try {
			const r = await tab.send('Runtime.evaluate', { expression: touchProbeRead(selector), returnByValue: true }) as { result?: { value?: unknown } };
			return touchLanding(selector, r.result?.value) ?? {};
		} catch {
			return {};
		}
	}

	/** Focus the element a selector or a nodeId names, or explain why not. Shared by `/type` and `/press`. */
	private async focusElement(tab: CDPTab, target: string | { nodeId: unknown }, { textField = false }: { textField?: boolean } = {}): Promise<{ error?: string }> {
		const result = await this.onElement<{ focused?: boolean }>(tab, target, `(el, label) => {
			if (!el) return { error: 'Element not found: ' + label };
			if (${textField}) {
				// Typed text goes to whatever has focus: refuse an element that cannot take it.
				const NOT_TEXT = ['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'color', 'range', 'hidden'];
				const tag = el.tagName.toLowerCase();
				const text = el.isContentEditable || tag === 'textarea' || (tag === 'input' && !NOT_TEXT.includes(el.type));
				if (!text) return { error: 'Cannot type into ' + label + ': it is ' + (/^[aeiou]/.test(tag) ? 'an' : 'a') + ' <' + tag + (tag === 'input' ? ' type=' + el.type : '') + '>, not a text field. Use an <input>, a <textarea> or an editable element.' };
				if (el.disabled) return { error: 'Cannot type into ' + label + ': it is disabled.' };
				if (el.readOnly) return { error: 'Cannot type into ' + label + ': it is read-only.' };
			}
			el.focus();
			return { focused: true };
		}`);
		return { error: result?.error };
	}

	private setupRoutes(): void {
		// Fallback-path lease upkeep for EVERY request, reads included: "refreshed
		// by ANY request it makes" only extends a lease this client already holds
		// (a no-op otherwise), so a read from a different session can never steal
		// or extend it — only a controlling call (claimControl, below) can claim
		// an unheld or expired one. No-op entirely once multi-tab is available.
		this.app.use((req, res, next) => {
			const clientId = this.clientIdFor(req);
			if (clientId && !tabHost().supportsMultiTab()) this.cdp.clients.touchLease(clientId);
			// What this client has not been told yet (a tab its page opened
			// joined its session) goes with its next answer, as `notice`.
			if (clientId) {
				const json = res.json.bind(res);
				res.json = (body?: unknown) => {
					if (body && typeof body === 'object' && !Array.isArray(body) && 'ok' in body && !res.headersSent) {
						const notices = this.cdp.clients.takeNotices(clientId);
						if (notices.length) return json({ ...body, notice: notices.join('\n') });
					}
					return json(body);
				};
			}
			next();
		});

		const existingTab = this.requireExistingTab();
		// In a Chrome profile (the user's own signed-in Chrome), only web pages.
		const profileUrlGuard: express.RequestHandler = (req, res, next) => {
			const url = req.body?.url;
			const refusal = tabHost().kind === 'chrome-profile' && typeof url === 'string' ? profileUrlRefusal(url) : undefined;
			if (refusal) { res.json({ ok: false, error: refusal }); return; }
			next();
		};
		const anyTabLazyNavigate = this.requireAnyTab(req => req.body?.url as string | undefined);
		// Endpoints that can move the page also claim the tab (number + marker).
		const controls = this.notesControl();
		// Calls that should answer quickly fail fast when Chrome stops drawing the tab.
		const quick = this.stallGuard();
		const drawn = this.keepsDrawn();
		const painted = this.untilPainted();

		// Health / diagnostic
		this.app.get('/status', async (req, res) => {
			// Report what this build can actually do *before* a tool has to find
			// out by failing.
			const proposedApi = tabHost().supportsMultiTab();
			const clientId = this.clientIdFor(req);
			// With a tab scope, every count is the client's own, and the
			// diagnostics that come from whichever tab is globally active (or
			// from every tab) are left out: they could be another client's.
			// /status is never gated, so a request with no client id is
			// nobody's: it gets no tab information at all.
			const scoped = this.cdp.hasTabScope;
			const anonymous = scoped && !clientId;
			const counts = scoped
				? anonymous
					? { tabCount: 0, consoleBufferSize: 0, networkBufferSize: 0 }
					: {
						tabCount: this.cdp.list(clientId).length,
						consoleBufferSize: this.cdp.scopedTabIds(clientId).reduce((n, id) => n + this.cdp.consoleForTab(id, clientId).length, 0),
						networkBufferSize: this.cdp.scopedTabIds(clientId).reduce((n, id) => n + this.cdp.networkForTab(id, clientId).length, 0),
					}
				: {
					tabCount: this.cdp.tabCount,
					pageSessionId: this.cdp.pageSessionId,
					children: this.cdp.children,
					consoleBufferSize: this.cdp.console.length,
					networkBufferSize: this.cdp.network.length,
					events: this.cdp.events,
				};
			res.json({
				ok: true,
				data: {
					cdp: this.cdp.state,
					server: true,
					// Which host is behind this bridge: VS Code's browser, or the
					// standalone helper's own Chrome/Edge window.
					backend: tabHost().kind,
					// Degradation used to be silent: the bridge fell back to the
					// debug-session path and every field still read "fine", so
					// agents diagnosed a misconfiguration as a pile of bugs.
					// Say it loudly, at the top level, in one obvious place.
					degraded: !proposedApi,
					...(proposedApi ? {} : { warning: DEGRADED_WARNING }),
					capabilities: {
						browserProposal: proposedApi,
						degraded: !proposedApi,
						tabOpen: proposedApi,
						attachExistingPages: proposedApi,
						multiTab: proposedApi,
						reason: proposedApi ? undefined : DEGRADED_WARNING,
					},
					// The bridge's access does not come from VS Code's sharing
					// model and cannot be revoked by it: `BrowserTab` exposes no
					// sharing state, so share/unshare is invisible here.
					tabAccess: this.tabAccessStatus(),
					// Which window answered. Several can run a bridge at once and
					// a caller picks one by working directory, so "who am I
					// driving" is not self-evident from anything else here.
					workspace: this.workspace || null,
					transport: this.cdp.transport,
					// The listening endpoint, so a user/agent can see whether the
					// bridge is on a socket or fell back to a TCP port (the `auto`
					// transport does that silently otherwise).
					endpoint: this.socketPath
						? { transport: 'socket', socketPath: this.socketPath }
						: { transport: 'tcp', port: this.port },
					// Scoped to the requesting client once it sends an `X-Bridge-Client`
					// header — the global pointer would leak another session's tab.
					activeTabId: anonymous ? null : this.cdp.activeTabIdFor(clientId),
					...counts,
					emulatePath: this.emulatePath,
					...this.statusExtra?.(clientId),
				},
			});
		});

		// Tab management
		this.app.get('/tabs', async (req, res) => {
			// Enforce first: a revoked tab must not be listed, because listing
			// it is how an agent re-acquires a tabId it should no longer have.
			await this.enforceTabAccess().catch(() => undefined);
			const clientId = this.clientIdFor(req);
			// Backfill titles the websocket path never populates, so tabs don't
			// come back as untitled. Best-effort and bounded to connected tabs.
			await Promise.all(
				this.cdp.list(clientId)
					.filter(info => !info.title && info.state === 'connected')
					.map(info => this.cdp.getTab(info.tabId, clientId)?.refreshTitle().catch(() => undefined)),
			);
			res.json({ ok: true, data: this.cdp.list(clientId) });
		});

		this.app.post('/tab/open', profileUrlGuard, async (req, res) => {
			try {
				const url = req.body.url;
				const makeActive = req.body.makeActive !== false;
				const beside = req.body.beside === true;
				if (!url) {
					res.json({ ok: false, error: 'Missing url' });
					return;
				}
				const tab = await this.cdp.openTab(url, makeActive, beside, this.clientIdFor(req), req.body.show === true);
				res.json({ ok: true, data: { tabId: tab.tabId, url: tab.url, title: tab.title, icon: tab.iconUri, ...statusFields(documentStatus(tab.network)) } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		this.app.post('/tab/close/:tabId', this.guarded(async (req, res) => {
			try {
				const tabId = String(req.params.tabId);
				// Closing the one fallback tab frees its lease, so it has to
				// respect that lease or it becomes the way around the lock.
				const clientId = this.clientIdFor(req);
				if (clientId && !tabHost().supportsMultiTab()) {
					const claim = this.cdp.clients.claimLease(clientId);
					if (!claim.ok) { res.json({ ok: false, error: leaseBusyError(claim.since) }); return; }
				}
				await this.cdp.closeTab(tabId, clientId);
				res.json({ ok: true, data: { closed: tabId } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		}));

		this.app.post('/tab/activate/:tabId', this.guarded((req, res) => {
			try {
				const tabId = String(req.params.tabId);
				this.cdp.activate(tabId, this.clientIdFor(req), req.body?.show === true);
				res.json({ ok: true, data: { active: tabId } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		}));

		// A session announcing it is gone (stdin closed / SIGINT / SIGTERM in
		// mcp-server.ts). Best-effort: frees its owned tabs and its fallback
		// lease immediately instead of waiting out the lease TTL. No tab guard —
		// there is nothing to enforce, just bookkeeping to drop.
		this.app.post('/client/release', (req, res) => {
			const clientId = this.clientIdFor(req);
			if (clientId) this.cdp.clients.release(clientId);
			res.json({ ok: true, data: { released: Boolean(clientId) } });
		});

		// The standalone helper's clean stop. Not a route unless a handler is
		// set: the VS Code bridge answers 404 here as it always has.
		this.app.post('/shutdown', (_req, res, next) => {
			const handler = this.shutdownHandler;
			if (!handler) { next(); return; }
			res.once('finish', handler);
			res.json({ ok: true, data: { shuttingDown: true } });
		});

		// Navigation
		this.app.post('/navigate', profileUrlGuard, anyTabLazyNavigate, async (req, res) => {
			try {
				const { url, tabId } = req.body;
				if (!url) {
					res.json({ ok: false, error: 'Missing url' });
					return;
				}
				const clientId = this.clientIdFor(req);
				// tabId-less navigate from a header-bearing client that resolves to
				// no tab of its own (tabs exist, but none is active for / owned by
				// this client — the ordinary case for a second session's first
				// call): open a fresh tab for it instead of hijacking whatever the
				// global pointer happens to be. Navigates straight to `url` so the
				// page doesn't load twice (about:blank, then this url).
				if (!tabId && clientId && tabHost().supportsMultiTab() && !this.cdp.getTab(undefined, clientId)) {
					const tab = await this.cdp.openTab(url, true, false, clientId);
					res.json({ ok: true, data: { tabId: tab.tabId, url: tab.url, title: tab.title, ...statusFields(documentStatus(tab.network)) } });
					return;
				}
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const claim = await this.claimControl(resolved.tab, clientId);
				if (!claim.ok) { res.json({ ok: false, error: claim.error }); return; }
				// tabId-less navigate sets this client's own active tab, same as
				// /tab/open with makeActive and /tab/activate.
				if (!tabId && clientId) this.cdp.setActiveForClient(resolved.tab.tabId, clientId);
				const result = await resolved.tab.send('Page.navigate', { url });
				// Chrome resolves Page.navigate for some refusals (an unsafe port, a
				// blocked scheme) and only says so in errorText: report it as a failure.
				const failed = navigationFailure(result, documentStatus(resolved.tab.network, (result as { loaderId?: string })?.loaderId));
				if (failed) { res.json({ ok: false, error: failed }); return; }
				// Answer once the new page has its DOM, so the caller's next read sees it.
				// A download ends the navigation without a new document.
				const navLoader = (result as { loaderId?: unknown; isDownload?: unknown })?.loaderId;
				if (typeof navLoader === 'string' && (result as { isDownload?: unknown }).isDownload !== true) {
					await waitForDocument((method, params) => resolved.tab!.send(method, params), navLoader);
				}
				// Settle the title before answering: on the websocket path nothing
				// else populates it, so a caller reading straight from the response
				// (or a follow-up /tabs) would report a real page as untitled.
				// refreshTitle swallows its own errors (returns the cached title), so
				// a mid-navigation read can't turn a successful navigation into ok:false.
				const title = await resolved.tab.refreshTitle();
				const loaderId = (result as { loaderId?: unknown })?.loaderId;
				const status = typeof loaderId === 'string' ? statusFields(documentStatus(resolved.tab.network, loaderId)) : {};
				res.json({ ok: true, data: { ...(result as object), tabId: resolved.tab.tabId, url: resolved.tab.url, title, ...status } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Eval
		this.app.post('/eval', existingTab, controls, async (req, res) => {
			try {
				const { expression } = req.body;
				if (!expression) {
					res.json({ ok: false, error: 'Missing expression' });
					return;
				}
				const wait = waitFrom(req.body.timeoutMs);
				if (wait.error !== undefined) { res.json({ ok: false, error: wait.error }); return; }
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const work = resolved.tab.send('Runtime.evaluate', {
					expression,
					returnByValue: true,
					awaitPromise: true,
				}, { timeoutMs: EVAL_KEEP_MS }) as Promise<EvalResult>;
				// Chrome slows a background tab down once the bridge lets go of it, a
				// minute after the last call: hold on for as long as the script runs.
				const { tab } = resolved;
				const hold = setInterval(() => { if (tab.drawn) tab.keepDrawing().catch(() => undefined); }, tab.drawLingerMs / 2);
				hold.unref();
				const letGo = () => clearInterval(hold);
				work.then(letGo, letGo);
				const outcome = await this.lateEvals.wait(work, wait.ms, this.clientIdFor(req));
				if (outcome.done) { res.json(evalAnswer(outcome.value)); return; }
				const why = await this.notShowing(resolved.tab);
				res.json(stillRunning(outcome.id, wait.ms, why ? notShowingHint(why) : ''));
			} catch (err) {
				// A page that is not showing never runs requestAnimationFrame, so an
				// expression that waits for a frame times out: say why.
				const tab = /timed out/.test(errorText(err)) ? this.resolveTab(req).tab : undefined;
				const why = tab ? await this.notShowing(tab) : undefined;
				res.json({ ok: false, error: errorText(err) + (why ? notShowingHint(why) : '') });
			}
		});

		// The result of a script that outlived its call. No tab guard: the script
		// was sent already, and only the session that sent it gets the answer.
		this.app.post('/eval/result', async (req, res) => {
			try {
				const wait = waitFrom(req.body.timeoutMs);
				if (wait.error !== undefined) { res.json({ ok: false, error: wait.error }); return; }
				const evalId = String(req.body.evalId ?? '');
				if (!evalId) { res.json({ ok: false, error: 'Missing evalId' }); return; }
				const outcome = await this.lateEvals.collect(evalId, wait.ms, this.clientIdFor(req));
				if (!outcome) {
					res.json({ ok: false, error: `No result is kept under ${evalId}: it was collected already, is more than ${EVAL_KEEP_MS / 60_000} minutes old, or belongs to another session. The script did run, so check the page before you send it again.` });
					return;
				}
				res.json(outcome.done ? evalAnswer(outcome.value) : stillRunning(outcome.id, wait.ms));
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Click. Real mouse input by default (Input.dispatchMouseEvent: move,
		// press, release) so pointer capture and popover light-dismiss actually
		// fire — a scripted `el.click()` triggers neither, which is what issue
		// #21 reported. `script:true` restores the old `el.click()` behaviour
		// for elements with no on-screen size, or ones deliberately hidden
		// behind another element the caller wants to click through anyway.
		this.app.post('/click', existingTab, quick, controls, painted, async (req, res) => {
			try {
				const { selector, nodeId, script, button = 'left' } = req.body;
				const point = pointFrom(req.body);
				const pick = targetError(selector, point, nodeId);
				if (pick) { res.json({ ok: false, error: pick }); return; }
				const element: string | { nodeId: unknown } | undefined = selector ? String(selector) : point ? undefined : { nodeId };
				if (script && !element) {
					res.json({ ok: false, error: 'script:true calls el.click() on an element, so it needs a selector or a nodeId, not x and y.' });
					return;
				}
				if (button !== 'left' && button !== 'right') {
					res.json({ ok: false, error: `Unsupported button: ${button}` });
					return;
				}
				if (script && button !== 'left') {
					res.json({ ok: false, error: 'script:true calls el.click(), which cannot right-click.' });
					return;
				}
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const tab = resolved.tab;
				const touch = !script && await this.touchEmulated(tab);
				if (touch && button === 'right') {
					res.json({ ok: false, error: 'button:"right" is unavailable under touch emulation (browser_emulate mobile:true): input is touch, which has no right button. Clear it with browser_emulate {reset:true} first.' });
					return;
				}

				if (script) {
					const val = await this.onElement<{ clicked: boolean }>(tab, element!, `(el, label) => { if (!el) return { error: 'Element not found: ' + label }; el.click(); return { clicked: true }; }`);
					if (val?.error) {
						res.json({ ok: false, error: val.error });
						return;
					}
					res.json({ ok: true, data: { ...val, method: 'script' } });
					return;
				}

				// `covered`: a real click lands on whatever is on top at (x, y),
				// same as a user's would — this isn't "wrong", but a caller who
				// expected their selector's element to receive it needs to know
				// something else was in the way. Checked *before* the click:
				// afterwards the DOM may have changed (popover opened, overlay
				// toggled) or the page may be navigating, and an evaluate in a
				// torn-down context would turn a successful click into a failure.
				const at = await this.resolvePoint(tab, element ?? point, { zeroSizeHint: ' Pass script:true to click via JS instead.', checkCovered: Boolean(element) });
				if ('error' in at) { res.json({ ok: false, error: at.error }); return; }
				const { x, y } = at;
				await this.settle(tab);
				const outside = await this.outsideError(tab, at);
				if (outside) { res.json({ ok: false, error: outside }); return; }
				// Say what is there, so a click on the wrong thing shows. A frame from
				// another site is its <iframe>, which tells the caller the input went in.
				const under = await this.elementAt(tab, x, y);

				// Under touch emulation a mouse press would hang (see
				// touchEmulated); a tap is what a mobile page expects anyway.
				if (touch) {
					// Chrome holds touch input for a tab that is not showing, so
					// the call would hang: bring the tab forward first.
					const ready = await this.prepareTouch(tab);
					if ('error' in ready) { res.json({ ok: false, error: ready.error }); return; }
					const shown = ready.shown;
					await this.armTouchProbe(tab, selector ? undefined : { x, y });
					if (!await startTouch((method, params) => tab.send(method, params), { x, y })) { res.json({ ok: false, error: touchHeldError() }); return; }
					await tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
					const landing = await this.readTouchProbe(tab, selector);
					res.json({ ok: true, data: { clicked: true, x, y, method: 'touch', covered: at.covered === true, ...under, ...(shown === 'brought' ? { broughtToFront: true } : {}), ...landing } });
					return;
				}

				// `buttons: 1` on the press: pointer-capture libraries gate on
				// `event.buttons & 1` in pointerdown before calling
				// setPointerCapture, and CDP defaults it to 0.
				await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
				// CDP's `buttons` bitmask: 1 is left, 2 is right.
				await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'right' ? 2 : 1, clickCount: 1 });
				await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 });

				res.json({ ok: true, data: { clicked: true, x, y, method: 'input', covered: at.covered === true, ...under } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Hover: move the mouse there with no button down, so hover styles,
		// tooltips and hover menus show. A drag holds the button the whole way,
		// which selects text instead.
		this.app.post('/hover', existingTab, quick, controls, painted, async (req, res) => {
			try {
				const { selector, nodeId } = req.body;
				const point = pointFrom(req.body);
				const pick = targetError(selector, point, nodeId);
				if (pick) { res.json({ ok: false, error: pick }); return; }
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const tab = resolved.tab;
				if (await this.touchEmulated(tab)) {
					res.json({ ok: false, error: 'There is no hover under touch emulation (browser_emulate mobile:true): input is touch, as on a phone, and a touch screen has no pointer resting on the page. Clear it with browser_emulate {reset:true} to hover with the mouse.' });
					return;
				}
				const at = await this.resolvePoint(tab, selector || point || { nodeId }, { checkCovered: !point });
				if ('error' in at) { res.json({ ok: false, error: at.error }); return; }
				const { x, y } = at;
				await this.settle(tab);
				const outside = await this.outsideError(tab, at);
				if (outside) { res.json({ ok: false, error: outside }); return; }
				await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
				const under = await this.elementAt(tab, x, y);
				res.json({ ok: true, data: { hovered: true, x, y, covered: at.covered === true, ...under } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Drag. Real mouse input the whole way: press at `from`, move through
		// interpolated points with the button held (`buttons: 1`), release at
		// `to`. Because the button is genuinely down for every intermediate
		// move, this drives pointer-capture-based drag interactions (sliders,
		// sortable lists, resize handles) that a synthetic dragstart/drop
		// sequence — or a scripted value assignment — never triggers.
		this.app.post('/drag', existingTab, quick, controls, painted, async (req, res) => {
			try {
				const { from, to } = req.body;
				if (from === undefined || from === null || to === undefined || to === null) {
					res.json({ ok: false, error: 'Missing from or to' });
					return;
				}
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const tab = resolved.tab;

				const steps = clampSteps(req.body.steps);

				// Resolving a selector may scroll it into view, which moves every
				// coordinate already computed. So: bring `to` on screen, then
				// `from` (the press must land exactly), then re-read `to` without
				// scrolling. If `to` no longer fits, both ends cannot be on screen
				// at once and a mouse drag cannot reach it — say so rather than
				// release at a point the page never saw.
				const toFirst = await this.resolvePoint(tab, to);
				if ('error' in toFirst) { res.json({ ok: false, error: toFirst.error }); return; }
				const fromPoint = await this.resolvePoint(tab, from);
				if ('error' in fromPoint) { res.json({ ok: false, error: fromPoint.error }); return; }
				const toPoint = await this.resolvePoint(tab, to, { scroll: false });
				if ('error' in toPoint) { res.json({ ok: false, error: toPoint.error }); return; }
				if (!toPoint.inViewport) {
					res.json({ ok: false, error: 'from and to do not fit in the viewport together, so a mouse drag cannot connect them. Enlarge the viewport with /emulate, or drag in shorter hops.' });
					return;
				}

				await this.settle(tab);
				// Only where it starts: a held mouse can be dragged past the edge.
				const outside = await this.outsideError(tab, fromPoint);
				if (outside) { res.json({ ok: false, error: outside }); return; }

				// Same reason as /click: under touch emulation only touch input
				// can be released, so drag with a finger. If a move fails
				// (navigation, tab closing), cancel the touch rather than leave
				// it down for the next call to land in.
				if (await this.touchEmulated(tab)) {
					// Same as /click: a background tab never receives the touch.
					const ready = await this.prepareTouch(tab);
					if ('error' in ready) { res.json({ ok: false, error: ready.error }); return; }
					const shown = ready.shown;
					await this.armTouchProbe(tab, typeof from === 'string' ? undefined : fromPoint);
					if (!await startTouch((method, params) => tab.send(method, params), fromPoint)) { res.json({ ok: false, error: touchHeldError() }); return; }
					try {
						for (const point of interpolate(fromPoint, toPoint, steps)) {
							await tab.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: point.x, y: point.y }] });
						}
					} catch (err) {
						await tab.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => {});
						throw err;
					}
					await tab.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
					const landing = await this.readTouchProbe(tab, typeof from === 'string' ? from : undefined);
					res.json({ ok: true, data: { dragged: true, from: { x: fromPoint.x, y: fromPoint.y }, to: { x: toPoint.x, y: toPoint.y }, steps, method: 'touch', ...(shown === 'brought' ? { broughtToFront: true } : {}), ...landing } });
					return;
				}

				await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fromPoint.x, y: fromPoint.y, button: 'none' });
				await tab.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fromPoint.x, y: fromPoint.y, button: 'left', buttons: 1, clickCount: 1 });
				for (const point of interpolate(fromPoint, toPoint, steps)) {
					await tab.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'left', buttons: 1 });
				}
				await tab.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: toPoint.x, y: toPoint.y, button: 'left' });

				res.json({ ok: true, data: { dragged: true, from: { x: fromPoint.x, y: fromPoint.y }, to: { x: toPoint.x, y: toPoint.y }, steps } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Press a key via real keyboard input. `/type`'s `submit` already does
		// this for Enter; this generalises it to Escape (closing a popover/
		// dialog — issue #21), arrow keys, and anything else a page listens
		// for on keydown/keyup that `Input.insertText` (used for typing text)
		// never dispatches at all.
		this.app.post('/press', existingTab, quick, controls, painted, async (req, res) => {
			try {
				const { key, selector, nodeId } = req.body;
				if (selector && nodeId !== undefined) { res.json({ ok: false, error: 'Pass only one of selector and nodeId.' }); return; }
				if (!key) {
					res.json({ ok: false, error: 'Missing key' });
					return;
				}
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const tab = resolved.tab;

				// Validate before focusing: a bad key name must not leave the page
				// with a moved focus (and whatever that opened) and then error out.
				const def = keyDefinition(String(key));
				if (!def) {
					res.json({ ok: false, error: `Unknown key "${key}". Supported names: ${SUPPORTED_KEY_NAMES.join(', ')}. Any single printable character also works.` });
					return;
				}
				if (selector || nodeId !== undefined) {
					const focus = await this.focusElement(tab, selector ? String(selector) : { nodeId });
					if (focus.error) { res.json({ ok: false, error: focus.error }); return; }
				}

				const modifierList: string[] = Array.isArray(req.body.modifiers) ? req.body.modifiers : [];
				const modifierBits = modifiersBitmask(modifierList);
				// Control/Meta held means this is a shortcut (Ctrl+A, Cmd+K, ...),
				// not text entry — sending `text` alongside those modifiers would
				// make the page think the literal character was typed too.
				const includeText = def.text !== undefined && !modifierList.includes('Control') && !modifierList.includes('Meta');

				const base = {
					key: def.key,
					code: def.code,
					windowsVirtualKeyCode: def.windowsVirtualKeyCode,
					nativeVirtualKeyCode: def.nativeVirtualKeyCode,
					modifiers: modifierBits,
				};
				await tab.send('Input.dispatchKeyEvent', {
					type: 'keyDown',
					...base,
					...(includeText ? { text: def.text, unmodifiedText: def.unmodifiedText } : {}),
				});
				await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });

				const note = forwardedKeyNote(tabHost().kind, def.key, modifierList);
				res.json({ ok: true, data: { pressed: key, modifiers: modifierList, ...(note ? { note } : {}) } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Type
		this.app.post('/type', existingTab, quick, controls, painted, async (req, res) => {
			try {
				const { selector, nodeId, text, submit, clear } = req.body;
				if (selector && nodeId !== undefined) { res.json({ ok: false, error: 'Pass only one of selector and nodeId.' }); return; }
				if (typeof text !== 'string') {
					res.json({ ok: false, error: 'Missing text' });
					return;
				}
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				if (!selector && nodeId === undefined) {
					// Into whatever has focus, as a keyboard would: the way into a
					// field inside a frame from another site, after clicking it.
					const focused = await resolved.tab.send('Runtime.evaluate', {
						expression: `(() => { const el = document.activeElement; if (!el || el === document.body || el === document.documentElement) return null; return el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''); })()`,
						returnByValue: true,
					}) as { result?: { value?: string | null } };
					const into = focused.result?.value;
					if (!into) {
						res.json({ ok: false, error: 'Nothing has focus to type into. Click the field first (browser_click with a selector, or with x and y for a field inside a frame from another site), or pass selector.' });
						return;
					}
					// Select-all as an editing command, so it works in whatever
					// frame has focus and on every platform.
					if (clear) {
						await resolved.tab.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, commands: ['selectAll'] });
						await resolved.tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
					}
					await resolved.tab.send('Input.insertText', { text });
					if (submit) {
						const { text: enterText, unmodifiedText, ...enterKey } = keyDefinition('Enter')!;
						await resolved.tab.send('Input.dispatchKeyEvent', { type: 'keyDown', text: enterText, unmodifiedText, ...enterKey });
						await resolved.tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enterKey });
					}
					res.json({ ok: true, data: { typed: text.length, submitted: Boolean(submit), cleared: Boolean(clear), into } });
					return;
				}
				const focus = await this.focusElement(resolved.tab, selector ? String(selector) : { nodeId }, { textField: true });
				if (focus.error) { res.json({ ok: false, error: focus.error }); return; }
				if (!clear) {
					// Focus can leave the caret at the start (a textarea, an editable
					// element): put it at the end, so the text is added after what is there.
					await resolved.tab.send('Runtime.evaluate', {
						expression: `(() => { const el = document.activeElement; if (!el) return; if (el.isContentEditable) { const r = document.createRange(); r.selectNodeContents(el); r.collapse(false); const s = document.getSelection(); s.removeAllRanges(); s.addRange(r); return; } try { const n = el.value.length; el.setSelectionRange(n, n); } catch { /* a field type without a caret (email, number) */ } })()`,
						returnByValue: true,
					});
				}
				if (clear) {
					// Select what is there, so the typed text replaces it.
					await resolved.tab.send('Runtime.evaluate', {
						expression: `(() => { const el = document.activeElement; if (!el) return; if (typeof el.select === 'function') el.select(); else if (el.isContentEditable) document.getSelection().selectAllChildren(el); })()`,
						returnByValue: true,
					});
				}
				await resolved.tab.send('Input.insertText', { text });
				if (submit) {
					const { text: enterText, unmodifiedText, ...enterKey } = keyDefinition('Enter')!;
					await resolved.tab.send('Input.dispatchKeyEvent', { type: 'keyDown', text: enterText, unmodifiedText, ...enterKey });
					await resolved.tab.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enterKey });
				}
				res.json({ ok: true, data: { typed: text.length, submitted: Boolean(submit), cleared: Boolean(clear) } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Scroll
		this.app.post('/scroll', existingTab, quick, controls, painted, async (req, res) => {
			try {
				const deltaX = Number(req.body.deltaX) || 0;
				const deltaY = Number(req.body.deltaY) || 0;
				const { selector } = req.body;
				const point = pointFrom(req.body);
				const modifiers = modifiersBitmask(Array.isArray(req.body.modifiers) ? req.body.modifiers : []);
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				if (modifiers && !point) { res.json({ ok: false, error: 'modifiers go with x and y: only a mouse wheel turn at a point can carry held keys.' }); return; }
				if (point) {
					if (selector) { res.json({ ok: false, error: 'Pass selector or x and y, not both.' }); return; }
					// A real wheel turn at the point scrolls whatever is under it,
					// a frame from another site included, which no script here can reach.
					await this.settle(resolved.tab);
					const outside = await this.outsideError(resolved.tab, point);
					if (outside) { res.json({ ok: false, error: outside }); return; }
					await resolved.tab.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX, deltaY, modifiers });
					const under = await this.elementAt(resolved.tab, point.x, point.y);
					res.json({ ok: true, data: { wheel: true, x: point.x, y: point.y, ...under, note: 'Sent as a mouse wheel turn at that point: it scrolls whatever is under it. The bridge cannot read the position back from there, so check with a screenshot.' } });
					return;
				}
				// `behavior: 'instant'` overrides a page's CSS smooth scrolling, so
				// the position can be read back at once: `scrolled` says whether
				// anything moved, not just that the call was made.
				const target = selector ? `document.querySelector(${JSON.stringify(selector)})` : 'document.scrollingElement || document.documentElement';
				const result = await resolved.tab.send('Runtime.evaluate', {
					expression: `(() => {
						const el = ${target};
						if (!el) return null;
						const sx = el.scrollLeft, sy = el.scrollTop;
						(${selector ? 'el' : 'window'}).scrollBy({ left: ${deltaX}, top: ${deltaY}, behavior: 'instant' });
						return { dx: el.scrollLeft - sx, dy: el.scrollTop - sy };
					})()`,
					returnByValue: true,
				}) as { result?: { value?: { dx: number; dy: number } | null } };
				const moved = result.result?.value;
				if (!moved) {
					if (selector) { res.json({ ok: false, error: `Element not found: ${selector}` }); return; }
					res.json({ ok: true, data: { scrolled: true } });
					return;
				}
				const scrolled = moved.dx !== 0 || moved.dy !== 0;
				res.json({ ok: true, data: { scrolled, moved: { x: moved.dx, y: moved.dy }, ...(scrolled ? {} : { note: `Nothing moved: ${selector ?? 'the page'} cannot scroll further that way (or has nothing to scroll).` }) } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Screenshot. `fullPage=true` captures the whole scrollable page
		// (`captureBeyondViewport`); default is viewport-only. `waitMs`
		// sleeps before the capture — needed when the page is mid-CSS-
		// transition (theme flip, view swap), where `className` changes
		// synchronously but paint lags by the transition duration.
		// Numeric colour sampling. In-page readback of a WebGL canvas returns
		// black unless the context was created with `preserveDrawingBuffer`,
		// because the drawing buffer is cleared once the frame is composited.
		// A screenshot captures the composited output instead, so sampling it
		// server-side gives a real value — and an assertable number rather than
		// an image the caller has to look at.
		this.app.post('/pixel', existingTab, quick, drawn, async (req, res) => {
			try {
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const tab = resolved.tab;

				const points: Array<{ x: number; y: number; from?: string }> = [];
				if (Array.isArray(req.body?.points)) {
					for (const raw of req.body.points) {
						const x = Number(raw?.x);
						const y = Number(raw?.y);
						// NaN/Infinity would reach Page.captureScreenshot as a clip
						// value and fail obscurely inside CDP; reject it here.
						if (!Number.isFinite(x) || !Number.isFinite(y)) {
							res.json({ ok: false, error: `Invalid point ${JSON.stringify(raw)}: x and y must be finite numbers.` });
							return;
						}
						points.push({ x, y });
					}
				}

				// Reject empty input before sleeping, so a misuse doesn't wait waitMs first.
				if (!points.length && !req.body?.selector) { res.json({ ok: false, error: 'Provide `selector`, or `points` as [{x, y}] in page coordinates.' }); return; }
				if (points.length > 32) { res.json({ ok: false, error: 'At most 32 points per call.' }); return; }

				// Wait BEFORE measuring: waitMs exists for mid-transition pages, so
				// the selector's coordinates must be read from settled layout.
				const waitMs = Math.min(10000, Math.max(0, Number(req.body?.waitMs) || 0));
				if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));

				// A selector is usually what the caller actually means: sample the
				// centre of this element. Page coordinates, so scroll is included.
				if (req.body?.selector) {
					const probe = await tab.send('Runtime.evaluate', {
						expression: `(() => {
							const el = document.querySelector(${JSON.stringify(req.body.selector)});
							if (!el) return null;
							const r = el.getBoundingClientRect();
							if (!r.width || !r.height) return { empty: true };
							return { x: r.left + window.scrollX + r.width / 2, y: r.top + window.scrollY + r.height / 2 };
						})()`,
						returnByValue: true,
					}) as { result?: { value?: { x: number; y: number; empty?: boolean } | null } };
					const value = probe?.result?.value;
					if (!value) { res.json({ ok: false, error: `No element matches selector: ${req.body.selector}` }); return; }
					if (value.empty) { res.json({ ok: false, error: `Element has zero size: ${req.body.selector}` }); return; }
					if (!Number.isFinite(value.x) || !Number.isFinite(value.y)) { res.json({ ok: false, error: `Element has non-finite coordinates: ${req.body.selector}` }); return; }
					points.push({ x: value.x, y: value.y, from: req.body.selector });
				}

				// Re-check after the selector push so `points` + selector can't exceed the cap.
				if (points.length > 32) { res.json({ ok: false, error: 'At most 32 points per call.' }); return; }

				// Chrome still answers for a point outside the page, with the colour
				// of the browser's background: flag those rather than pass it off
				// as page content.
				const sizeProbe = await tab.send('Runtime.evaluate', {
					expression: `(() => { const d = document.documentElement, b = document.body; return { w: Math.max(d.scrollWidth, b ? b.scrollWidth : 0), h: Math.max(d.scrollHeight, b ? b.scrollHeight : 0) }; })()`,
					returnByValue: true,
				}).catch(() => undefined) as { result?: { value?: { w: number; h: number } } } | undefined;
				const page = sizeProbe?.result?.value;
				const outside = (p: { x: number; y: number }) => !!page && (p.x < 0 || p.y < 0 || p.x >= page.w || p.y >= page.h);

				// A clip is in px of the zoomed page, not in CSS px.
				const zoom = (await this.pageView(tab))?.zoom ?? 1;

				const samples = [];
				for (const point of points) {
					// captureBeyondViewport so a page-coordinate clip outside the
					// current viewport is honoured (matches /screenshot); without it
					// a scrolled element samples the wrong pixel.
					const shot = await tab.send('Page.captureScreenshot', {
						format: 'png',
						captureBeyondViewport: true,
						clip: { x: point.x * zoom, y: point.y * zoom, width: 1, height: 1, scale: 1 },
					}) as { data: string };
					const image = decodePng(Buffer.from(shot.data, 'base64'));
					// Sample the image centre: with deviceScaleFactor>1 the 1 CSS-px
					// clip decodes to N*N device pixels, and the corner (0,0) is an
					// edge subpixel.
					const cx = (image.width - 1) / 2;
					const cy = (image.height - 1) / 2;
					samples.push({ ...pixelAt(image, cx, cy), x: point.x, y: point.y, ...(point.from ? { selector: point.from } : {}), ...(outside(point) ? { outsidePage: true } : {}) });
				}
				const off = points.filter(outside);
				res.json({
					ok: true,
					data: {
						samples,
						note: points.length > 1
							? 'Each point is captured separately, so an animating page may return values from different frames.'
							: undefined,
						warning: off.length && page
							? `${off.map(p => `(${p.x}, ${p.y})`).join(', ')} ${off.length === 1 ? 'is' : 'are'} outside the page (${page.w}×${page.h} CSS px): the colour there is the browser's background, not page content.`
							: undefined,
					},
				});
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		this.app.get('/screenshot', existingTab, quick, drawn, async (req, res) => {
			try {
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const fullPage = req.query.fullPage === 'true';
				const waitMs = Math.min(10000, Math.max(0, Number(req.query.waitMs) || 0));
				if (waitMs > 0) {
					await new Promise(resolve => setTimeout(resolve, waitMs));
				}
				const { data, info } = await this.capture(resolved.tab, { fullPage, deviceSize: req.query.scale === 'device' });
				res.json({ ok: true, data, ...(info ? { image: info } : {}) });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Emulate device metrics + (when mobile) touch + optional UA.
		// Sticky until cleared with `{reset:true}` — leaking emulation
		// between tool calls is a frequent "why does my screenshot look
		// wrong" source. `mobile:true` also flips touch on so
		// `(hover:none)` / `(pointer:coarse)` media queries fire;
		// without that, mobile sites render their desktop fallback even
		// at iPhone dimensions.
		//
		// Two-path strategy: try the modern `Emulation.setDeviceMetrics-
		// Override` first, then verify it stuck by checking
		// `window.innerWidth`. If VS Code's `BrowserTab` surface silently
		// drops the Emulation width/height (which it has historically
		// done — only `mobile` survives the filter), fall back to the
		// deprecated `Page.setDeviceMetricsOverride`. The Page.* path
		// isn't filtered today but is gone from upstream Chromium, so
		// preferring Emulation.* makes the bridge forward-compatible
		// with whichever side gets fixed first. `/status` exposes which
		// path won most recently for debugging. `Emulation.clearDevice-
		// MetricsOverride` clears either override, so reset is one call.
		this.app.post('/emulate', existingTab, quick, controls, async (req, res) => {
			try {
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const tab = resolved.tab;
				const { reset, width, height, deviceScaleFactor, mobile, userAgent, colorScheme } = req.body;
				if (reset) {
					await tab.send('Emulation.clearDeviceMetricsOverride');
					await tab.send('Emulation.setTouchEmulationEnabled', { enabled: false });
					await tab.send('Emulation.setUserAgentOverride', { userAgent: '' });
					// Best-effort: older VS Code builds may not implement this CDP
					// method, and reset should still succeed for the metrics it does support.
					await tab.send('Emulation.setEmulatedMedia', { features: [] }).catch(() => {});
					// Chrome applies a cleared size override to a background tab only
					// once it is shown, so the page would keep the emulated size,
					// unless the bridge keeps the tab drawn.
					// A minimized window can still report its tab as visible.
					const shown = tab.drawn ? 'visible' : await this.windowMinimized(tab) ? 'hidden' : await bringToFrontIfHidden((method, params) => tab.send(method, params));
					await this.settle(tab);
					res.json({ ok: true, data: { reset: true, ...(shown === 'brought' ? { broughtToFront: true } : {}), ...(shown === 'hidden' ? { note: HIDDEN_RESET_NOTE } : {}) } });
					return;
				}

				const hasWidth = typeof width === 'number';
				const hasHeight = typeof height === 'number';
				if (hasWidth !== hasHeight) {
					res.json({ ok: false, error: 'width and height must be provided together' });
					return;
				}
				const hasColorScheme = colorScheme !== undefined && colorScheme !== null;
				if (!hasWidth && !hasColorScheme) {
					res.json({ ok: false, error: 'Missing width and height (or pass colorScheme, or {reset:true} to clear)' });
					return;
				}
				if (!hasWidth) {
					// These ride along with the metrics override; accepting them
					// here would silently drop them.
					const orphaned = ['deviceScaleFactor', 'mobile', 'userAgent'].filter(k => req.body[k] !== undefined);
					if (orphaned.length > 0) {
						res.json({ ok: false, error: `${orphaned.join(', ')} require width and height` });
						return;
					}
				}
				if (hasColorScheme && !['dark', 'light', 'none'].includes(colorScheme)) {
					res.json({ ok: false, error: `Invalid colorScheme "${colorScheme}". Expected one of: dark, light, none` });
					return;
				}

				const data: Record<string, unknown> = {};

				if (hasWidth) {
					const isMobile = mobile === true;
					const ownScale = typeof deviceScaleFactor !== 'number';
					const dpr = ownScale ? 1 : deviceScaleFactor;
					const requested: MetricsRequest = { width, height, deviceScaleFactor: dpr, mobile: isMobile };
					let params = requested;
					let zoom = 1;
					const probeMetrics = async (): Promise<MetricsProbe> => {
						const probe = await tab.send('Runtime.evaluate', {
							// In mobile mode innerWidth is the *layout* viewport (980 on a
							// page without <meta name=viewport>), not the emulated width.
							// The visual viewport scaled back to CSS px is the device
							// width in both modes, so use that when emulating mobile.
							expression: isMobile
								? '(() => { const vv = window.visualViewport; return { innerWidth: vv ? Math.round(vv.width * vv.scale) : window.innerWidth, devicePixelRatio: window.devicePixelRatio }; })()'
								: '({ innerWidth: window.innerWidth, devicePixelRatio: window.devicePixelRatio })',
							returnByValue: true,
						}) as { result: { value: MetricsProbe } };
						return probe.result.value;
					};

					const notes: string[] = [];
					let pageScale = dpr;
					let path: 'emulation' | 'page' = 'emulation';
					// A frame from another site is laid out by the display's own scale
					// (see FRAME_SCALE_NOTE): read that before overriding it.
					let displayScale: number | undefined;
					if (!ownScale && tab.children.some(c => c.type === 'iframe')) {
						displayScale = await tab.send('Emulation.setDeviceMetricsOverride', { ...params, deviceScaleFactor: 0 })
							.then(probeMetrics).then(p => p.devicePixelRatio, () => undefined);
					}
					try {
						await tab.send('Emulation.setDeviceMetricsOverride', { ...params });
					} catch {
						path = 'page';
					}
					if (path === 'emulation') {
						let probe = await probeMetrics();
						// Under browser/window zoom the override is applied in device
						// pixels (issue #22: 1440 requested, 1152 = 1440/1.25 seen).
						// The zoom factor is recoverable from the probe, so re-apply
						// scaled metrics instead of concluding the width was dropped.
						const detected = detectZoom(requested, probe);
						if (detected !== undefined) {
							zoom = detected;
							params = compensateForZoom(requested, zoom);
							await tab.send('Emulation.setDeviceMetricsOverride', { ...params });
							probe = await probeMetrics();
						}
						if (probe.innerWidth !== width) {
							path = 'page';
						} else if (ownScale) {
							// No scale asked for: 0 leaves it to the display, the only
							// one a frame from another site is laid out right under.
							// Applied last because zoom is read off a known scale.
							await tab.send('Emulation.setDeviceMetricsOverride', { ...params, deviceScaleFactor: 0 });
							const own = await probeMetrics();
							if (own.innerWidth === width) pageScale = Math.round(own.devicePixelRatio * 1000) / 1000;
							else await tab.send('Emulation.setDeviceMetricsOverride', { ...params });
						} else if (displayScale !== undefined && Math.abs(displayScale - probe.devicePixelRatio) > 0.01) {
							notes.push(FRAME_SCALE_NOTE);
						}
					}
					if (path === 'page') {
						await tab.send('Page.setDeviceMetricsOverride', { ...params });
					}
					this.emulatePath = path;

					await tab.send('Emulation.setTouchEmulationEnabled', { enabled: isMobile });
					if (typeof userAgent === 'string' && userAgent.length > 0) {
						await tab.send('Emulation.setUserAgentOverride', { userAgent });
					}
					await this.settle(tab);
					Object.assign(data, { width, height, deviceScaleFactor: pageScale, mobile: isMobile, userAgent: userAgent ?? null, path });
					if (isMobile) notes.push(TOUCH_MODE_NOTE);
					if (notes.length) data.note = notes.join(' ');
					if (zoom !== 1) data.zoom = zoom;
				}

				if (hasColorScheme) {
					const features = colorScheme === 'none' ? [] : [{ name: 'prefers-color-scheme', value: colorScheme }];
					data.colorScheme = colorScheme;
					try {
						await tab.send('Emulation.setEmulatedMedia', { features });
					} catch (err) {
						// The transport may refuse the method outright; the metrics
						// half of this call still succeeded, so report rather than fail.
						Object.assign(data, { colorSchemeApplied: false, colorSchemeError: String(err) });
						res.json({ ok: true, data });
						return;
					}
					// VS Code's BrowserTab CDP surface has silently dropped
					// Emulation.* params before (see the width/height dance above) —
					// probe rather than trust the call succeeded. `none` restores
					// the OS scheme, which we can't know, so there is nothing to
					// verify against and no `colorSchemeApplied` for it.
					if (colorScheme !== 'none') {
						const probe = await tab.send('Runtime.evaluate', {
							expression: `matchMedia('(prefers-color-scheme: dark)').matches`,
							returnByValue: true,
						}) as { result: { value: boolean } };
						data.colorSchemeApplied = Boolean(probe.result.value) === (colorScheme === 'dark');
					}
				}

				res.json({ ok: true, data });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Scroll-and-capture one viewport-height slice. Returns metadata
		// always, image only when `slice` is provided. Designed for AI
		// consumers of tall pages: Chromium's single-PNG axis cap
		// (~16384 px) makes `fullPage` capture fail on huge docs, and
		// compressing a 60k-px-tall image to thumbnail loses the detail
		// the model needs anyway. The AI-friendlier flow is (1) call
		// with no slice to learn the page shape, (2) request specific
		// slices by index. `slice: 0` is the top, `slice: -1` is the
		// last (Pythonic negative indexing). Out-of-range clamps.
		// Pair with `browser_emulate` first to anchor the viewport at a
		// real desktop/mobile size — slicing the editor pane's natural
		// width gives meaningless results.
		this.app.get('/screenshot-slice', existingTab, quick, drawn, async (req, res) => {
			try {
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const dims = await resolved.tab.send('Runtime.evaluate', {
					expression: '({scrollHeight: document.documentElement.scrollHeight, viewportHeight: window.innerHeight})',
					returnByValue: true,
				}) as { result: { value: { scrollHeight: number; viewportHeight: number } } };
				const { scrollHeight, viewportHeight } = dims.result.value;
				const totalSlices = Math.max(1, Math.ceil(scrollHeight / viewportHeight));

				const sliceParam = req.query.slice;
				if (sliceParam === undefined || sliceParam === '') {
					res.json({ ok: true, data: { totalSlices, scrollHeight, viewportHeight, slice: null } });
					return;
				}
				const rawSlice = Number(sliceParam);
				if (!Number.isFinite(rawSlice)) {
					res.json({ ok: false, error: 'slice must be an integer (negative counts from end)' });
					return;
				}
				let slice = Math.trunc(rawSlice);
				if (slice < 0) slice = totalSlices + slice;
				slice = Math.max(0, Math.min(totalSlices - 1, slice));

				const prev = await resolved.tab.send('Runtime.evaluate', {
					expression: '({x: window.scrollX, y: window.scrollY})',
					returnByValue: true,
				}) as { result: { value: { x: number; y: number } } };
				const { x: prevX, y: prevY } = prev.result.value;

				const targetY = sliceTop(slice, viewportHeight, scrollHeight);
				try {
					await resolved.tab.send('Runtime.evaluate', {
						expression: `window.scrollTo(0, ${targetY}); new Promise(r => setTimeout(r, 200))`,
						returnByValue: true,
						awaitPromise: true,
					});
					const { data, info } = await this.capture(resolved.tab);
					res.json({ ok: true, data: { totalSlices, scrollHeight, viewportHeight, slice, top: targetY, image: data, ...(info ? { scale: info.scale } : {}) } });
				} finally {
					await resolved.tab.send('Runtime.evaluate', {
						expression: `window.scrollTo(${prevX}, ${prevY})`,
						returnByValue: true,
					}).catch(() => {});
				}
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Markdown extraction. Pure-JS DOM walker injected into the page;
		// no Readability/Turndown, no deps. Maps headings → `#`, links →
		// `[text](url)`, code/pre → backtick markup, lists → `-` / `1.`,
		// blockquotes → `>`. Skips script/style/svg/iframe/button.
		//
		// Two non-obvious refinements over a naive walker, both forced by
		// real-world docs sites (Apple Developer in particular):
		//
		//  1. *Link-text trim.* Apple's HTML often contains `<a> View </a>`
		//     with whitespace inside the anchor. A naive walker emits
		//     `[ View ](...)`, which renders with literal brackets-with-
		//     spaces in most markdown viewers. Trimming the inner text
		//     before bracketing produces clean `[View](...)`.
		//
		//  2. *Inline-sibling separator.* When a parent contains adjacent
		//     inline elements with no whitespace between them in the
		//     source — Apple's platform availability is the canonical
		//     case: `<span>iOS 13.0+</span><span>iPadOS 13.0+</span>` —
		//     concatenating their text gives the run-on "iOS 13.0+iPadOS
		//     13.0+". When walking children, if two adjacent kids are
		//     both inline elements and the join would mash non-whitespace
		//     against non-whitespace, insert a single space. A boundary
		//     character on either side (punctuation, whitespace) opts out
		//     so we don't break `<strong>word</strong>.`.
		this.app.get('/markdown', existingTab, quick, async (req, res) => {
			try {
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const asked = req.query.selector as string | undefined;
				if (asked) {
					// The walker falls back to <body> for a missing <main>; a selector
					// the caller named must match, or they get the whole page unawares.
					const found = await resolved.tab.send('Runtime.evaluate', {
						expression: `!!document.querySelector(${JSON.stringify(asked)})`,
						returnByValue: true,
					}) as { result?: { value?: unknown }; exceptionDetails?: unknown };
					if (found.exceptionDetails) { res.json({ ok: false, error: `Invalid selector: ${asked}` }); return; }
					if (found.result?.value !== true) { res.json({ ok: false, error: `No element matches selector: ${asked}` }); return; }
				}
				const selector = asked || 'main';
				const expression = `(() => {
					const root = document.querySelector(${JSON.stringify(selector)}) || document.body;
					const SKIP = new Set(['script','style','noscript','svg','iframe','button']);
					const INLINE = new Set(['span','a','strong','b','em','i','code','small','sub','sup','mark']);
					function walk(n) {
						if (n.nodeType === 3) return n.textContent.replace(/\\s+/g, ' ');
						if (n.nodeType !== 1) return '';
						const tag = n.tagName.toLowerCase();
						if (SKIP.has(tag)) return '';
						let kids = '';
						let prev = null;
						for (const c of n.childNodes) {
							const p = walk(c);
							if (!p) continue;
							if (kids && prev && prev.nodeType === 1 && INLINE.has(prev.tagName.toLowerCase())
									&& c.nodeType === 1 && INLINE.has(c.tagName.toLowerCase())) {
								const lc = kids[kids.length - 1], fc = p[0];
								if (/\\S/.test(lc) && /\\S/.test(fc)) kids += ' ';
							}
							kids += p;
							prev = c;
						}
						switch (tag) {
							case 'h1': return '\\n\\n# ' + kids.trim() + '\\n\\n';
							case 'h2': return '\\n\\n## ' + kids.trim() + '\\n\\n';
							case 'h3': return '\\n\\n### ' + kids.trim() + '\\n\\n';
							case 'h4': return '\\n\\n#### ' + kids.trim() + '\\n\\n';
							case 'h5': return '\\n\\n##### ' + kids.trim() + '\\n\\n';
							case 'h6': return '\\n\\n###### ' + kids.trim() + '\\n\\n';
							case 'p': return '\\n\\n' + kids.trim() + '\\n\\n';
							case 'br': return '\\n';
							case 'hr': return '\\n\\n---\\n\\n';
							case 'strong': case 'b': return '**' + kids + '**';
							case 'em': case 'i': return '*' + kids + '*';
							case 'code':
								if (n.parentElement && n.parentElement.tagName === 'PRE') return kids;
								return '\`' + kids + '\`';
							case 'pre': return '\\n\\n\`\`\`\\n' + n.textContent.trim() + '\\n\`\`\`\\n\\n';
							case 'a': { const h = n.getAttribute('href'); const t = kids.trim(); return h ? '[' + t + '](' + h + ')' : t; }
							case 'img': { const a = n.getAttribute('alt') || ''; const s = n.getAttribute('src') || ''; return s ? '![' + a + '](' + s + ')' : ''; }
							case 'li': { const ord = n.parentElement && n.parentElement.tagName === 'OL'; return (ord ? '1. ' : '- ') + kids.trim() + '\\n'; }
							case 'ul': case 'ol': return '\\n' + kids + '\\n';
							case 'blockquote': return '\\n' + kids.split('\\n').map(l => l ? '> ' + l : '').join('\\n') + '\\n\\n';
							default: return kids;
						}
					}
					return walk(root).replace(/\\n{3,}/g, '\\n\\n').replace(/[ \\t]+$/gm, '').trim();
				})()`;
				const result = await resolved.tab.send('Runtime.evaluate', {
					expression,
					returnByValue: true,
				}) as { result: { value?: string; description?: string }; exceptionDetails?: unknown };
				if (result.exceptionDetails) {
					res.json({ ok: false, error: result.result.description ?? 'Markdown extraction failed' });
					return;
				}
				res.json({ ok: true, data: result.result.value ?? '' });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Accessibility snapshot
		this.app.get('/snapshot', existingTab, quick, async (req, res) => {
			try {
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				// A real SPA produces a six-figure-character full AX tree, which
				// blows the model's token ceiling and costs a round trip. Prune
				// and project by default; `full=true` restores the raw dump.
				const full = req.query.full === 'true';
				const includeIgnored = req.query.includeIgnored === 'true';
				const interactiveOnly = req.query.interactiveOnly === 'true';
				const selector = req.query.selector as string | undefined;
				// Explicit parse: a non-numeric or non-positive limit falls back to
				// the default (not silently to 1500 via `|| `), and an upper cap
				// keeps a huge value from defeating the point of the projection.
				const rawLimit = Number(req.query.limit);
				const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 5000) : 1500;

				let rootId: string | undefined;
				let scopedNodes: RawAXNode[] = [];
				if (selector) {
					const doc = await resolved.tab.send('DOM.getDocument', { depth: -1 }) as { root: { nodeId: number } };
					const found = await resolved.tab.send('DOM.querySelector', {
						nodeId: doc.root.nodeId,
						selector,
					}) as { nodeId: number };
					if (!found?.nodeId) {
						res.json({ ok: false, error: `No element matches selector: ${selector}` });
						return;
					}
					const partial = await resolved.tab.send('Accessibility.getPartialAXTree', {
						nodeId: found.nodeId,
						fetchRelatives: false,
					}) as { nodes: RawAXNode[] };
					scopedNodes = partial.nodes ?? [];
					rootId = scopedNodes[0]?.nodeId;
					// The element exists in the DOM but has no accessibility node
					// (display:none, aria-hidden). Fail rather than silently fall
					// through to the whole-page tree the caller didn't ask for.
					if (!rootId) {
						res.json({ ok: false, error: `Selector matched an element with no accessibility node: ${selector}` });
						return;
					}
				}

				// Before the tree: were the page to load another in between, its nodeIds would be refused, not mistaken.
				this.snapshotDocuments.set(resolved.tab, await this.documentId(resolved.tab));
				const tree = await resolved.tab.send('Accessibility.getFullAXTree') as { nodes: RawAXNode[] };
				let nodes = tree.nodes ?? [];

				if (rootId) nodes = descendantsOf(nodes, rootId);
				// Chrome leaves an ignored subtree (aria-hidden, say) out of the
				// full tree: fall back to the element's own node, not an empty answer.
				const rootIgnored = !!rootId && nodes.length === 0;
				if (rootIgnored) nodes = scopedNodes.slice(0, 1);
				const notes: string[] = [];
				if (rootIgnored && scopedNodes[0]?.ignored) {
					notes.push(`${selector} is ignored by the accessibility tree (aria-hidden, hidden, or presentational), so assistive tech does not see it${includeIgnored ? '' : '; pass includeIgnored to see its node'}.`);
				}
				if (full) {
					res.json({ ok: true, data: nodes });
					return;
				}

				const projected = projectAXNodes(nodes, { includeIgnored, interactiveOnly });
				const truncated = projected.length > limit;
				if (truncated) notes.push(`Showing ${limit} of ${projected.length} nodes. Narrow with selector=, or raise limit=. For specific values prefer /eval.`);
				const frames = await this.framesIn(resolved.tab, selector);
				if (frames.length) notes.push(`What is inside ${frames.join(', ')} is not in this snapshot: it covers this document, not the frames in it. Reach a frame with browser_screenshot and x and y, or open its address in a tab of its own.`);
				res.json({
					ok: true,
					data: {
						nodes: projected.slice(0, limit),
						totalMatched: projected.length,
						totalRaw: nodes.length,
						truncated,
						...(notes.length ? { note: notes.join(' ') } : {}),
					},
				});
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// DOM
		this.app.get('/dom', existingTab, quick, async (req, res) => {
			try {
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const result = await resolved.tab.send('Runtime.evaluate', {
					expression: 'document.documentElement.outerHTML',
					returnByValue: true,
				}) as { result: { value?: string } };
				res.json({ ok: true, data: result.result.value });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Console — filter by tabId when provided, aggregated over the caller's
		// own tabs otherwise (every tab for a legacy caller)
		this.app.get('/console', this.guarded((req, res) => {
			const limit = parseInt(req.query.limit as string) || 50;
			const tabId = req.query.tabId as string | undefined;
			const clientId = this.clientIdFor(req);
			if (tabId && !this.cdp.hasTab(tabId, clientId)) { res.json({ ok: false, error: `No tab with id ${tabId}` }); return; }
			const entries = tabId
				? this.cdp.consoleForTab(tabId, clientId)
				: this.cdp.scopedTabIds(clientId).flatMap(id => this.cdp.consoleForTab(id, clientId)).sort((a, b) => a.timestamp - b.timestamp);
			const level = req.query.level as ConsoleLevel | undefined;
			const group = (req.query.group ?? 'none') as ConsoleGroup;
			if (level && !CONSOLE_LEVELS.includes(level)) { res.json({ ok: false, error: `Unknown level "${level}": use ${CONSOLE_LEVELS.join(', ')}.` }); return; }
			if (!CONSOLE_GROUPS.includes(group)) { res.json({ ok: false, error: `Unknown group "${group}": use ${CONSOLE_GROUPS.join(', ')}.` }); return; }
			res.json({ ok: true, data: groupConsole(consoleAtLevel(entries, level), group).slice(-limit) });
		}));

		// Network — same scoping as console
		this.app.get('/network', this.guarded((req, res) => {
			const limit = parseInt(req.query.limit as string) || 50;
			const tabId = req.query.tabId as string | undefined;
			const text = (name: string) => (typeof req.query[name] === 'string' ? req.query[name] as string : undefined);
			const clientId = this.clientIdFor(req);
			if (tabId && !this.cdp.hasTab(tabId, clientId)) { res.json({ ok: false, error: `No tab with id ${tabId}` }); return; }
			const entries = tabId
				? this.cdp.networkForTab(tabId, clientId)
				: this.cdp.scopedTabIds(clientId).flatMap(id => this.cdp.networkForTab(id, clientId)).sort((a, b) => a.timestamp - b.timestamp);
			const found = filterNetwork(entries, { filter: text('filter'), failed: req.query.failed === 'true', status: text('status'), type: text('type'), method: text('method') });
			if (found.error !== undefined) { res.json({ ok: false, error: found.error }); return; }
			res.json({ ok: true, data: found.entries.slice(-limit) });
		}));

		this.app.post('/network/clear', this.guarded((req, res) => {
			const tabId = req.query.tabId as string | undefined;
			const clientId = this.clientIdFor(req);
			if (tabId && !this.cdp.hasTab(tabId, clientId)) { res.json({ ok: false, error: `No tab with id ${tabId}` }); return; }
			if (tabId || !clientId) {
				this.cdp.clearNetwork(tabId, clientId);
				res.json({ ok: true, data: { cleared: tabId ?? 'all' } });
				return;
			}
			// A session's tabId-less clear wipes only its own tabs' logs.
			const ids = this.cdp.scopedTabIds(clientId);
			for (const id of ids) this.cdp.clearNetwork(id, clientId);
			res.json({ ok: true, data: { cleared: ids } });
		}));

		// Download behavior. Replaces the native save dialog with a configured
		// directory so an agent can download files headless. Path scoping to
		// the workspace happens in the MCP layer (browser_download_set);
		// callers hitting this endpoint directly (curl, scripts) pass an
		// absolute path and own the consequences.
		// `default` must work with no tab left: a browser-wide download setting
		// outlives the tabs it was made through, and would keep redirecting the
		// user's own downloads.
		const downloadDefaultWithoutTab = (req: express.Request, res: express.Response, next: express.NextFunction) => {
			const clientId = this.clientIdFor(req);
			if (req.body?.behavior !== 'default' || req.body?.tabId || this.cdp.tabCountFor(clientId) > 0) { next(); return; }
			this.resetDownloadsWithoutTab(clientId).then(r => res.json(r), err => res.json({ ok: false, error: errorText(err) }));
		};
		this.app.post('/download/set', downloadDefaultWithoutTab, existingTab, controls, async (req, res) => {
			try {
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const downloadPath = req.body.path as string | undefined;
				const behavior = (req.body.behavior as string | undefined) ?? 'allow';
				if (!DOWNLOAD_BEHAVIORS.has(behavior as DownloadBehavior)) {
					res.json({ ok: false, error: `Invalid behavior "${behavior}". Expected one of: allow, allowAndName, deny, default` });
					return;
				}
				if (behavior === 'allow' || behavior === 'allowAndName') {
					if (!downloadPath) {
						res.json({ ok: false, error: 'path is required for behavior allow/allowAndName' });
						return;
					}
					await fs.promises.mkdir(downloadPath, { recursive: true });
				}
				await resolved.tab.setDownloadBehavior(downloadPath ?? '', behavior as DownloadBehavior);
				this.noteDownloadSetting(this.clientIdFor(req), resolved.tab.browserTab?.browserContextId, behavior !== 'default');
				res.json({ ok: true, data: { path: (behavior === 'allow' || behavior === 'allowAndName') ? downloadPath : null, behavior } });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		this.app.get('/downloads', this.guarded((req, res) => {
			const limit = parseInt(req.query.limit as string) || 20;
			const tabId = req.query.tabId as string | undefined;
			const clientId = this.clientIdFor(req);
			if (tabId && !this.cdp.hasTab(tabId, clientId)) { res.json({ ok: false, error: `No tab with id ${tabId}` }); return; }
			const entries = tabId
				? this.cdp.downloadsForTab(tabId, clientId)
				: this.cdp.scopedTabIds(clientId).flatMap(id => this.cdp.downloadsForTab(id, clientId)).sort((a, b) => a.startedAt - b.startedAt);
			res.json({ ok: true, data: entries.slice(-limit) });
		}));

		// URL
		this.app.get('/url', existingTab, quick, async (req, res) => {
			try {
				const resolved = this.resolveTab(req);
				if (!resolved.tab) { res.json({ ok: false, error: resolved.error }); return; }
				const result = await resolved.tab.send('Runtime.evaluate', {
					expression: 'window.location.href',
					returnByValue: true,
				}) as { result: { value?: string } };
				res.json({ ok: true, data: result.result.value });
			} catch (err) {
				res.json({ ok: false, error: errorText(err) });
			}
		});

		// Global error handler
		this.app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
			this.log.appendLine(`[HTTP] Unhandled error: ${err.message}`);
			res.status(500).json({ ok: false, error: 'Internal server error' });
		});
	}

	get port(): number | null {
		const addr = this.server?.address();
		return addr && typeof addr === 'object' ? addr.port : null;
	}

	/**
	 * Listen on a unix socket (POSIX) or named pipe (Windows) instead of a TCP
	 * port. Nothing is bound to a network interface, so there is no port to
	 * scan and no chance of colliding with another service; access control
	 * becomes filesystem permissions (0600) rather than "we bound to loopback".
	 *
	 * Viable because the MCP server and the extension host must already share a
	 * filesystem — instance discovery is a file under `~`. Where that holds
	 * (VS Code local, WSL remote, dev containers) the pipe works; where it does
	 * not, discovery never worked either and the caller falls back to TCP.
	 */
	async startOnSocket(socketPath: string): Promise<string> {
		// A crashed extension host leaves the socket file behind, and bind()
		// fails on an existing path. Only remove it if nothing is listening.
		if (process.platform !== 'win32' && fs.existsSync(socketPath)) {
			const live = await this.probeSocket(socketPath);
			if (live) throw new Error(`Socket already in use: ${socketPath}`);
			try { fs.unlinkSync(socketPath); } catch { /* raced with another cleanup */ }
		}
		await new Promise<void>((resolve, reject) => {
			const server = this.app.listen(socketPath);
			server.once('listening', () => {
				this.server = server;
				resolve();
			});
			server.once('error', err => { server.close(); reject(err); });
		});
		// The owner-only parent directory is the primary guard (there is an
		// unavoidable window between bind and chmod). But a *swallowed* chmod
		// failure previously left a world-reachable /eval with no signal: verify
		// the socket really is owner-only, and on failure tear down and throw so
		// `auto` falls back to TCP and `socket` errors loudly rather than serving
		// arbitrary JS execution to other local users. Named pipes have no mode.
		if (process.platform !== 'win32') {
			try {
				fs.chmodSync(socketPath, 0o600);
				const mode = fs.statSync(socketPath).mode & 0o777;
				if (mode & 0o077) throw new Error(`socket is group/world-accessible (mode ${mode.toString(8)})`);
			} catch (err) {
				try { this.server?.close(); } catch { /* ignore */ }
				try { fs.unlinkSync(socketPath); } catch { /* ignore */ }
				this.server = null;
				throw new Error(`Refusing to serve on an unsecured socket ${socketPath}: ${err instanceof Error ? err.message : err}`);
			}
		}
		this.socketPath = socketPath;
		this.log.appendLine(`[HTTP] Server listening on ${socketPath} (no TCP port)`);
		return socketPath;
	}

	/** True when something is actively accepting on this socket path. */
	private probeSocket(socketPath: string): Promise<boolean> {
		return new Promise(resolve => {
			const socket = net.connect(socketPath);
			const timer = setTimeout(() => done(false), 500);
			const done = (live: boolean) => { clearTimeout(timer); socket.destroy(); resolve(live); };
			socket.once('connect', () => done(true));
			socket.once('error', () => done(false));
		});
	}

	async start(preferredPort: number, maxRetries = 20): Promise<number> {
		for (let attempt = 0; attempt < maxRetries; attempt++) {
			const port = preferredPort + attempt;
			try {
				await this.listen(port);
				return port;
			} catch (err: unknown) {
				if (err && typeof err === 'object' && 'code' in err && (err as { code: string }).code === 'EADDRINUSE') {
					this.log.appendLine(`[HTTP] Port ${port} in use, trying next...`);
					continue;
				}
				throw err;
			}
		}
		throw new Error(`No free port found after ${maxRetries} attempts starting from ${preferredPort}`);
	}

	private listen(port: number): Promise<void> {
		return new Promise((resolve, reject) => {
			const server = this.app.listen(port, '127.0.0.1');
			server.once('listening', () => {
				this.server = server;
				this.log.appendLine(`[HTTP] Server listening on http://127.0.0.1:${port}`);
				resolve();
			});
			server.once('error', (err) => {
				server.close();
				reject(err);
			});
		});
	}

	stop(): Promise<void> {
		return new Promise((resolve) => {
			if (this.server) {
				this.server.closeAllConnections();
				this.server.close(() => resolve());
				this.server = null;
			} else {
				resolve();
			}
		});
	}
}
