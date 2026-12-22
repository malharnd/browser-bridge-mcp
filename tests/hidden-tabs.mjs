/**
 * The browser tools on an agent's tab that is not showing: a background tab, a
 * tab in a window that is covered (here: off-screen, which Chrome treats the
 * same), and one in a minimized window. Live, in a temp Chrome started the way
 * a user's is, so without `--disable-backgrounding-occluded-windows`.
 *
 * What the page logged decides, not what the call answered. Each state counts
 * only once the page is seen to get no frames; a system where Chrome keeps
 * drawing there (no window manager, no occlusion tracking) skips it.
 *
 * Run with `npm run test:unit`.
 */
import * as esbuild from 'esbuild';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const nodeRequire = createRequire(import.meta.url);
const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { BridgeServer } from './src/http-server';
			export { CDPManager } from './src/cdp';
			export { CDPTab } from './src/cdp-tab';
			export { setSettings, setTabHost, Emitter } from './src/platform';
			export { ProfileHost } from './src/chrome-profiles/profile-host';
			export { findBrowser } from './src/standalone/browser-path';
			export { socketPathFor, ensureSocketsDir } from './src/socket-path';
			export { decodePng } from './src/png';
		`,
		resolveDir: process.cwd(), loader: 'ts',
	},
	bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'silent', external: ['ws'],
});
const module = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(module, module.exports, nodeRequire);
const core = module.exports;
const WebSocket = nodeRequire('ws');

const sleep = ms => new Promise(r => setTimeout(r, ms));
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

/** A page (and the frame in it, from another site) that logs the real input it gets. */
const LOGGER = `window.__log = []; window.__frames = 0;
	(function tick() { window.__frames++; requestAnimationFrame(tick); })();
	for (const t of ['mousedown', 'mouseup', 'mousemove', 'click', 'keydown', 'touchstart', 'touchmove', 'touchend'])
		document.addEventListener(t, e => { if (e.isTrusted) window.__log.push({ t, id: e.target.id, held: e.buttons === 1 }); }, { capture: true, passive: true });`;
const html = (title, inner) => `<!doctype html><meta name="viewport" content="width=device-width"><title>${title}</title>
	<style>body{margin:0}#b,#i{position:absolute;left:20px;width:160px;height:40px}#b{top:20px}#i{top:80px}#d{position:absolute;left:220px;top:20px;width:150px;height:120px;touch-action:none;background:#ccc}iframe{position:absolute;left:20px;top:160px;width:300px;height:160px;border:0}#tall{height:4000px}</style>
	<button id="b">b</button><input id="i"><div id="d"></div>${inner}<div id="tall"></div><script>${LOGGER}</script>`;

/** A bare CDP client of the test's own; `evaluate` reads the page behind the bridge's back. */
async function cdpClient(url) {
	const ws = new WebSocket(url, { perMessageDeflate: false });
	await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
	let nextId = 0;
	const pending = new Map();
	const children = new Map();
	ws.on('message', data => {
		const msg = JSON.parse(data.toString());
		if (msg.method === 'Target.attachedToTarget' && msg.sessionId) children.set(msg.sessionId, msg.params.sessionId);
		const p = pending.get(msg.id);
		if (!p) return;
		pending.delete(msg.id);
		clearTimeout(p.timer);
		if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
	});
	const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
		const id = ++nextId;
		const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method}: no answer in 10s`)); }, 10000);
		pending.set(id, { resolve, reject, timer });
		ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
	});
	const evaluate = async (sessionId, expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value;
	return {
		send, evaluate, close: () => ws.close(),
		/** A session on a page, and one on the frame from another site in it. */
		async attach(targetId) {
			const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
			await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
			for (let i = 0; i < 50 && !children.has(sessionId); i++) await sleep(50);
			return { page: sessionId, frame: children.get(sessionId) };
		},
	};
}

section('keepDrawing leaves a VS Code tab alone');
{
	const sent = [];
	const messages = new core.Emitter();
	const closed = new core.Emitter();
	core.setTabHost({ kind: 'vscode', supportsMultiTab: () => true, userTabCount: () => 0, openTab: async () => { throw new Error('not in this test'); } });
	const tab = new core.CDPTab('tab-vscode', { appendLine() {} });
	await tab.connectToBrowserTab({
		url: 'about:blank', title: '', close: async () => undefined,
		startCDPSession: async () => ({
			onDidReceiveMessage: messages.event, onDidClose: closed.event, close: async () => undefined,
			async sendMessage(m) {
				sent.push(m.method);
				const result = m.method === 'Target.getTargets' ? { targetInfos: [{ targetId: 'T', type: 'page' }] } : /attachTo/.test(m.method) ? { sessionId: `s-${m.method}` } : {};
				setImmediate(() => messages.fire({ id: m.id, result }));
			},
		}),
	});
	eq('it says it did nothing, and sent nothing', [await tab.keepDrawing?.(), sent.filter(m => /FocusEmulation|Screencast/.test(m))], [false, []]);
	tab.dispose();
}

section('the tools on a tab that is not showing (live, temp Chrome without the occlusion flag)');
const found = core.findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
if (!found) {
	console.log('  SKIP: no Chrome/Edge found');
} else {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-chrome-'));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-home-'));
	const logs = [];
	const log = { appendLine: l => logs.push(l) };
	const site = http.createServer((req, res) => {
		res.setHeader('Content-Type', 'text/html');
		if (req.url === '/frame') res.end(html('frame', ''));
		else if (req.url === '/user') res.end(html('user', ''));
		else res.end(html('agent', `<iframe src="http://localhost:${site.address().port}/frame"></iframe>`));
	});
	await new Promise(resolve => site.listen(0, resolve));
	const base = `http://127.0.0.1:${site.address().port}`;
	const chrome = spawn(found.path, [
		`--user-data-dir=${dir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
		'--window-position=-2400,-2400', '--window-size=900,700', `${base}/user`,
	], { stdio: 'ignore' });
	let gone = false;
	const exited = new Promise(resolve => { chrome.once('exit', () => { gone = true; resolve(); }); chrome.once('error', () => { gone = true; resolve(); }); });
	let cdp, host, server, own;
	try {
		const portFile = path.join(dir, 'DevToolsActivePort');
		const ready = () => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').includes('/devtools/browser/');
		for (let i = 0; i < 150 && !gone && !ready(); i++) await sleep(100);
		if (!ready()) {
			console.log('  SKIP: the browser wrote no DevToolsActivePort in 15s');
		} else {
			const [port, wsPath] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/).map(s => s.trim());
			own = await cdpClient(`ws://127.0.0.1:${port}${wsPath}`);
			const localState = path.join(dir, 'Local State');
			const profileName = () => { try { return JSON.parse(fs.readFileSync(localState, 'utf8')).profile?.info_cache?.Default?.name; } catch { return undefined; } };
			for (let i = 0; i < 150 && !profileName(); i++) await sleep(100);

			host = new core.ProfileHost({ userDataDir: dir, log, profileOf: profileName, allowAllExistingTabs: () => false });
			core.setSettings({ tabIndicator: () => 'off', tabIndicatorMarker: () => '●', allowAllExistingTabs: () => false });
			core.setTabHost(host);
			cdp = new core.CDPManager(log);
			host.onTabClosed(t => cdp.untrackBrowserTab(t));
			host.onTabChanged(t => cdp.notifyBrowserTabState(t));
			server = new core.BridgeServer(cdp, log);
			server.stallCheckMs = 2500;
			await core.ensureSocketsDir(home);
			const socketPath = core.socketPathFor(`hidden-${process.pid}`, home);
			await server.startOnSocket(socketPath);
			const call = (method, urlPath, body) => new Promise((resolve, reject) => {
				const payload = body ? JSON.stringify(body) : '';
				const req = http.request({ socketPath, path: urlPath, method, headers: { 'X-Bridge-Client': 'a', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 35000 }, res => {
					let text = '';
					res.setEncoding('utf-8');
					res.on('data', chunk => { text += chunk; });
					res.on('end', () => { try { resolve(JSON.parse(text)); } catch { reject(new Error(`not JSON: ${text.slice(0, 200)}`)); } });
				});
				req.on('timeout', () => req.destroy(new Error(`no response to ${urlPath} in 35s`)));
				req.on('error', reject);
				req.end(payload);
			});
			await host.ensureConnected();
			const windowId = async targetId => (await own.send('Browser.getWindowForTarget', { targetId })).windowId;

			/** Frames the page got in `ms`. */
			const framesIn = async (session, ms) => {
				const before = await own.evaluate(session, '__frames');
				await sleep(ms);
				return await own.evaluate(session, '__frames') - before;
			};
			/** Chrome takes a moment to notice a window went away: wait until the page gets no frames. */
			const stopsDrawing = async session => {
				for (let i = 0; i < 25; i++) if (await framesIn(session, 200) === 0) return true;
				return false;
			};

			const states = [
				{ name: 'background tab', active: false },
				{ name: 'covered window', active: true },
				{ name: 'minimized window', active: true, minimize: true },
			];
			const user = (await own.send('Target.getTargets')).targetInfos.find(t => t.url === `${base}/user`).targetId;
			const move = bounds => windowId(user).then(id => own.send('Browser.setWindowBounds', { windowId: id, bounds }));
			for (const state of states) {
				// A tab opened in a window that is already hidden starts out drawn. The usual case is a
				// window hidden later, so have a thin strip of it on screen while the tab opens.
				if (state.active) {
					await move({ left: -860, top: 40 });
					await sleep(1500);
				}
				const opened = await call('POST', '/tab/open', { url: `${base}/agent`, show: state.active });
				const tabId = opened.data?.tabId;
				eq(`${state.name}: the tab opens`, [opened.ok, opened.error], [true, undefined]);
				if (!tabId) continue;
				const tab = cdp.getTab(tabId, 'a');
				const targetId = tab.browserTab.targetId;
				const s = await own.attach(targetId);
				const win = await windowId(targetId);
				if (state.active) await move(state.minimize ? { windowState: 'minimized' } : { left: -2400, top: -2400 });
				// Opening the tab may have it drawn already: let go, to see the state Chrome itself keeps it in.
				await tab.stopDrawing?.();
				if (!await stopsDrawing(s.page)) {
					console.log(`  SKIP ${state.name}: Chrome keeps drawing it on this system`);
					await call('POST', `/tab/close/${tabId}`);
					continue;
				}
				const events = async (session = s.page) => JSON.parse(await own.evaluate(session, 'JSON.stringify(__log.splice(0))'));
				const got = (list, t, id) => list.some(e => e.t === t && (id === undefined || e.id === id));
				const post = (route, body) => call('POST', route, { tabId, ...body });
				const check = (what, answer, seen) => eq(`${state.name}: ${what}`, { ok: answer.ok, ...(answer.ok ? {} : { error: answer.error }), seen }, { ok: true, seen: true });

				// White to black: a display's colour profile shifts other colours in the capture.
				await own.evaluate(s.page, `document.body.style.background = '#000'; 0`);
				const shot = await call('GET', `/screenshot?tabId=${tabId}`);
				let colour;
				if (shot.ok) {
					const png = core.decodePng(Buffer.from(shot.data, 'base64'));
					const at = (30 * png.width + Math.floor(png.width * 0.8)) * png.channels;
					colour = [...png.data.subarray(at, at + 3)];
				}
				check('a screenshot shows the page as it is now', shot, colour?.every(v => v < 20));

				const frame = await post('/eval', { expression: 'new Promise(r => requestAnimationFrame(() => r("frame")))' });
				check('an eval that waits for a frame gets one', frame, frame.data === 'frame');

				const click = await post('/click', { selector: '#b' });
				check('a click lands', click, got(await events(), 'click', 'b'));

				const type = await post('/type', { selector: '#i', text: 'hello' });
				check('typing lands', type, await own.evaluate(s.page, `document.getElementById('i').value`) === 'hello');

				await events();
				const press = await post('/press', { key: 'Escape' });
				check('a key press lands', press, got(await events(), 'keydown'));

				const started = Date.now();
				const drag = await post('/drag', { from: { x: 240, y: 40 }, to: { x: 350, y: 120 }, steps: 8 });
				const moved = await events();
				check('a mouse drag lands, held all the way', drag, got(moved, 'mousedown', 'd') && moved.some(e => e.t === 'mousemove' && e.held) && got(moved, 'mouseup'));
				eq(`${state.name}: and is not slowed to a move a second`, Date.now() - started < 3000, true);

				const inFrame = await post('/click', { x: 80, y: 260 });
				check('a click lands in a frame from another site', inFrame, got(await events(s.frame), 'click', 'i'));
				const typed = await post('/type', { text: 'abc' });
				check('typing lands in that frame', typed, await own.evaluate(s.frame, `document.getElementById('i').value`) === 'abc');

				const wheel = await post('/scroll', { x: 500, y: 300, deltaX: 0, deltaY: 300 });
				let scrolled = 0;
				for (let i = 0; i < 20 && !scrolled; i++) { scrolled = await own.evaluate(s.page, 'scrollY'); if (!scrolled) await sleep(50); }
				check('a wheel turn scrolls', wheel, scrolled > 0);
				await own.evaluate(s.page, 'scrollTo({ top: 0, behavior: "instant" }); __log.length = 0; 0');

				const natural = await own.evaluate(s.page, 'innerWidth');
				const phone = await post('/emulate', { width: 390, height: 700, mobile: true });
				check('phone emulation applies', phone, await own.evaluate(s.page, 'innerWidth') === 390);
				const tap = await post('/click', { selector: '#b' });
				let touches = [];
				for (let i = 0; i < 20 && !got(touches, 'click', 'b'); i++) { touches.push(...await events()); await sleep(50); }
				check('a tap lands', tap, got(touches, 'touchstart', 'b') && got(touches, 'touchend', 'b') && got(touches, 'click', 'b'));
				eq(`${state.name}: without bringing the tab to the front`, tap.data?.broughtToFront, undefined);
				const swipe = await post('/drag', { from: { x: 240, y: 40 }, to: { x: 350, y: 120 }, steps: 5 });
				touches = await events();
				check('a touch drag lands', swipe, got(touches, 'touchstart', 'd') && got(touches, 'touchmove', 'd') && got(touches, 'touchend', 'd'));
				const reset = await post('/emulate', { reset: true });
				let width = 0;
				for (let i = 0; i < 20 && width !== natural; i++) { width = await own.evaluate(s.page, 'innerWidth'); if (width !== natural) await sleep(50); }
				check('a reset takes effect at once', reset, width === natural);
				eq(`${state.name}: with nothing brought to the front and no note`, [reset.data?.broughtToFront, reset.data?.note], [undefined, undefined]);

				if (state === states[0]) {
					// Scrolled down, the frame from another site is where the button lands once the call
					// scrolls it back: input sent before Chrome drew that would go to the frame.
					const landings = async () => {
						const seen = { button: 0, frame: 0 };
						for (let i = 0; i < 25; i++) {
							await own.evaluate(s.page, 'scrollTo({ top: 140, behavior: "instant" }); new Promise(r => setTimeout(r, 120))');
							await own.evaluate(s.frame, '__log.length = 0; 0');
							await events();
							await post('/click', { selector: '#b' });
							await sleep(80);
							if (got(await events(), 'click', 'b')) seen.button++;
							if ((await events(s.frame)).some(e => ['mousedown', 'touchstart'].includes(e.t))) seen.frame++;
						}
						return seen;
					};
					eq('a click that first scrolls lands on its element, not on what was there before', await landings(), { button: 25, frame: 0 });
					await post('/emulate', { width: 600, height: 500, mobile: true });
					eq('and so does a tap', await landings(), { button: 25, frame: 0 });
					await post('/emulate', { reset: true });
				}

				// Let go: Chrome stops drawing it again, so nothing raised, restored or switched to it.
				tab.drawLingerMs = 100;
				await post('/eval', { expression: '1' });
				await sleep(400);
				eq(`${state.name}: once idle, the tab is not drawn any more`, await stopsDrawing(s.page), true);
				if (state.minimize) {
					eq('minimized window: it was not restored', (await own.send('Browser.getWindowBounds', { windowId: win })).bounds.windowState, 'minimized');
				}
				tab.drawLingerMs = 60000;
				await post('/eval', { expression: '1' });
				if (state === states[0]) {
					eq('it is drawn while in use', await framesIn(s.page, 500) > 5, true);
					await post('/navigate', { url: `${base.replace('127.0.0.1', 'localhost')}/user` });
					eq('and still after a navigation to another site', await framesIn((await own.attach(targetId)).page, 500) > 5, true);
				}
				if (state !== states.at(-1)) await call('POST', `/tab/close/${tabId}`);
				else {
					// The bridge going away takes the drawing with it.
					await server.stop();
					server = undefined;
					await cdp.dispose();
					cdp = undefined;
					eq('once the bridge lets go of the tab, Chrome stops drawing it', await stopsDrawing(s.page), true);
				}
			}
		}
	} catch (err) {
		failures++;
		console.log(`  FAIL hidden tabs: ${err.stack ?? err}\n    ${logs.slice(-8).join('\n    ')}`);
	} finally {
		if (server) await server.stop();
		if (cdp) await cdp.dispose();
		await host?.disconnect().catch(() => undefined);
		own?.close();
		// Only the browser this test started.
		if (!gone && chrome.pid) { try { process.kill(chrome.pid); } catch { /* already gone */ } }
		await Promise.race([exited, sleep(10000)]);
		site.closeAllConnections();
		await new Promise(resolve => site.close(resolve));
		await sleep(500);
		for (const d of [dir, home]) {
			try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }); } catch (err) { console.log(`  (could not remove ${d}: ${err.code})`); }
		}
	}
}

console.log(failures ? `\n${failures} of ${checks} checks failed` : `\n${checks} checks passed`);
process.exit(failures ? 1 : 0);
