/**
 * The user keeps the cursor while an agent works: nothing the bridge does in
 * the agent's tab takes the keyboard from a text box the user is typing in, in
 * the same Chrome window or another one. Live, in a temp Chrome.
 *
 * The user's page is asked (`document.hasFocus()`, and every blur and focus it
 * saw), not the bridge. Who has the keyboard comes from the test's own source,
 * since the test browser is seldom the active program; the real Windows one is
 * tested on its own.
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
			export { setSettings, setTabHost } from './src/platform';
			export { ProfileHost } from './src/chrome-profiles/profile-host';
			export { tabOfWindow, WindowsFocusSource } from './src/chrome-profiles/focus-keeper';
			export { findBrowser } from './src/standalone/browser-path';
			export { socketPathFor, ensureSocketsDir } from './src/socket-path';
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

section('which tab a window title names');
{
	const tabs = ['Inbox', 'Inbox - Ann', 'Twice', 'Twice', '', 'Two\n  lines'].map((title, i) => ({ title, i }));
	const named = title => core.tabOfWindow(title, tabs)?.i;
	eq('the tab before the browser\'s name', named('Inbox - Google Chrome'), 0);
	eq('the longest title that fits', named('Inbox - Ann - Google Chrome'), 1);
	eq('with a profile name, another dash or a note after it', [named('Inbox - Google Chrome \u2013 Work'), named('Inbox \u2013 Google Chrome'), named('Inbox - Audio playing - Google Chrome')], [0, 0, 0]);
	eq('two tabs with that title: neither, the wrong one would switch the user\'s tab', named('Twice - Google Chrome'), undefined);
	eq('white space as the window shows it', named('Two lines - Google Chrome'), 5);
	eq('no such tab, a longer word, or no title', [named('Other - Google Chrome'), named('Inboxes - Google Chrome'), named('')], [undefined, undefined, undefined]);
}

if (process.platform === 'win32') {
	section('the active window on Windows');
	const logs = [];
	const source = new core.WindowsFocusSource({ appendLine: l => logs.push(l) });
	source.start();
	const reads = [];
	// Null while it starts, and where no window is active (a locked screen, a CI desktop).
	for (let i = 0; i < 3; i++) reads.push(await source.read());
	eq('it answers, with a pid and a title when a window is active', [reads.every(r => r === null || (r.pid > 0 && typeof r.title === 'string')), logs], [true, []]);
	const t0 = Date.now();
	await Promise.all([source.read(), source.read(), source.read()]);
	eq('quickly, once running', Date.now() - t0 < 500, true);
	source.stop();
	eq('stopped by the host: not reported as a failure', logs, []);

	// A process that never calls stop() still ends, and takes the reader with it.
	const file = path.join(os.tmpdir(), `focus-exit-${process.pid}.cjs`);
	fs.writeFileSync(file, `const module2 = { exports: {} };
		new Function('module', 'exports', 'require', ${JSON.stringify(bundle.outputFiles[0].text)})(module2, module2.exports, require('module').createRequire(${JSON.stringify(import.meta.url)}));
		const s = new module2.exports.WindowsFocusSource({ appendLine() {} });
		s.start(); s.read().then(() => console.log(s.child.pid));`);
	try {
		const child = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'inherit'] });
		let out = '';
		child.stdout.on('data', d => { out += d; });
		const code = await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(10000).then(() => 'still running')]);
		if (code === 'still running') child.kill();
		const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
		for (let i = 0; i < 50 && alive(Number(out)); i++) await sleep(100);
		eq('a process that uses it can still end, and it ends too', [code, Number(out) > 0, alive(Number(out))], [0, true, false]);
	} finally {
		fs.rmSync(file, { force: true });
	}
}

/** A bare CDP client of the test's own. */
async function cdpClient(url) {
	const ws = new WebSocket(url, { perMessageDeflate: false });
	await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
	let nextId = 0;
	const pending = new Map();
	ws.on('message', data => {
		const msg = JSON.parse(data.toString());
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
	return {
		send, close: () => ws.close(),
		evaluate: async (sessionId, expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value,
		attach: async targetId => (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId,
		pages: async () => (await send('Target.getTargets')).targetInfos.filter(t => t.type === 'page'),
	};
}

section('the user keeps typing while an agent works (live, temp Chrome)');
const found = core.findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
if (!found) {
	console.log('  SKIP: no Chrome/Edge found');
} else {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-chrome-'));
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-home-'));
	const logs = [];
	const log = { appendLine: l => logs.push(l) };
	const site = http.createServer((req, res) => {
		res.setHeader('Content-Type', 'text/html');
		res.end(`<!doctype html><title>${req.url.slice(1)}</title><style>#l{position:absolute;left:20px;top:80px;width:160px;height:40px;background:#ccc}</style>
			<input id="i"><a id="l" href="/popup" target="_blank" rel="opener">open</a>
			<script>window.seen = []; addEventListener('blur', () => seen.push(['blur', performance.now()])); addEventListener('focus', () => seen.push(['focus', performance.now()]));</script>`);
	});
	await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${site.address().port}`;
	const chrome = spawn(found.path, [
		`--user-data-dir=${dir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
		'--window-position=-2400,-2400', '--window-size=900,700', `${base}/same-window`,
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
			const profileName = () => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'Local State'), 'utf8')).profile?.info_cache?.Default?.name; } catch { return undefined; } };
			for (let i = 0; i < 150 && !profileName(); i++) await sleep(100);

			/** The pages someone could be typing in: name → { targetId, session }. */
			const watched = new Map();
			const chromePid = (await own.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser').id;
			let program = chromePid;
			let slowRead = 0;
			const focus = {
				start() {}, stop() {},
				async read() {
					await sleep(slowRead);
					for (const w of watched.values()) if (await own.evaluate(w.session, 'document.hasFocus()')) return { pid: program, title: `${await own.evaluate(w.session, 'document.title')} - Google Chrome` };
					return null;
				},
			};
			host = new core.ProfileHost({ userDataDir: dir, log, profileOf: profileName, allowAllExistingTabs: () => false, focus });
			core.setSettings({ tabIndicator: () => 'off', tabIndicatorMarker: () => '●', allowAllExistingTabs: () => false });
			core.setTabHost(host);
			cdp = new core.CDPManager(log);
			host.onTabCreated(t => cdp.adoptBrowserTab(t).catch(() => undefined));
			host.onTabClosed(t => cdp.untrackBrowserTab(t));
			host.onTabChanged(t => cdp.notifyBrowserTabState(t));
			server = new core.BridgeServer(cdp, log);
			await core.ensureSocketsDir(home);
			const socketPath = core.socketPathFor(`focus-${process.pid}`, home);
			await server.startOnSocket(socketPath);
			const callAs = (client, method, urlPath, body = {}) => new Promise((resolve, reject) => {
				const payload = JSON.stringify(body);
				const req = http.request({ socketPath, path: urlPath, method, headers: { 'X-Bridge-Client': client, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 35000 }, res => {
					let text = '';
					res.setEncoding('utf-8');
					res.on('data', chunk => { text += chunk; });
					res.on('end', () => { try { resolve(JSON.parse(text)); } catch { reject(new Error(`not JSON: ${text.slice(0, 200)}`)); } });
				});
				req.on('timeout', () => req.destroy(new Error(`no response to ${urlPath} in 35s`)));
				req.on('error', reject);
				req.end(payload);
			});
			const call = (...a) => callAs('a', ...a);
			await host.ensureConnected();

			const first = (await own.pages()).find(t => t.url === `${base}/same-window`).targetId;
			watched.set('the same window', { targetId: first, session: await own.attach(first) });
			const tabId = (await call('POST', '/tab/open', { url: `${base}/agent` })).data?.tabId;
			const agentTarget = cdp.getTab(tabId, 'a').browserTab.targetId;
			const { targetId: second } = await own.send('Target.createTarget', { url: `${base}/other-window`, newWindow: true });
			watched.set('another window', { targetId: second, session: await own.attach(second) });
			await sleep(500);
			const windowOf = async targetId => (await own.send('Browser.getWindowForTarget', { targetId })).windowId;
			eq('the agent\'s tab shares a window with the first page, not the second',
				[await windowOf(agentTarget) === await windowOf(first), await windowOf(agentTarget) === await windowOf(second)], [true, false]);
			const opened = async () => (await own.pages()).filter(t => ![first, second, agentTarget].includes(t.targetId));
			const tidy = async () => {
				for (const t of await opened()) await own.send('Target.closeTarget', { targetId: t.targetId }).catch(() => undefined);
				// A closing tab is listed a little longer, and would throw off the next count.
				for (let i = 0; i < 40 && (await opened()).length; i++) await sleep(25);
			};

			/** Click into the user's text box, run `act`, and say what the page noticed. */
			const whileTyping = async (w, act) => {
				await own.send('Target.activateTarget', { targetId: w.targetId });
				for (let i = 0; i < 20 && !await own.evaluate(w.session, 'document.hasFocus()'); i++) await sleep(50);
				await own.evaluate(w.session, `document.getElementById('i').focus(); seen.length = 0; 0`);
				const before = (await opened()).length;
				const answer = await act();
				await sleep(500);
				const seen = await own.evaluate(w.session, 'seen');
				const gaps = seen.flatMap(([what, at], i) => what === 'blur' ? [(seen[i + 1]?.[1] ?? Infinity) - at] : []);
				return {
					error: answer?.error, opened: (await opened()).length - before,
					typing: await own.evaluate(w.session, `document.hasFocus() && document.activeElement.id === 'i'`),
					longest: Math.max(0, ...gaps),
				};
			};
			const keeps = async (where, w, what, act, opens = 0) => {
				const r = await whileTyping(w, act);
				eq(`typing in ${where}: ${what} leaves the cursor there`, [r.error, r.opened, r.typing, r.longest < 500], [undefined, opens, true, true]);
				if (r.longest) longest = Math.max(longest, r.longest);
			};
			let longest = 0;

			await own.send('Target.activateTarget', { targetId: second });
			await sleep(500);
			if (!await own.evaluate(watched.get('another window').session, 'document.hasFocus()')) {
				console.log('  SKIP: no window of the test browser gets the keyboard on this system');
			} else {
				for (const [where, w] of watched) {
					await keeps(where, w, 'opening a tab', () => call('POST', '/tab/open', { url: `${base}/more`, makeActive: true }), 1);
					await tidy();
					let n = 0;
					await keeps(where, w, 'a session\'s first navigate, which opens its tab', () => callAs(`${where}-${++n}`, 'POST', '/navigate', { url: `${base}/fresh` }), 1);
					await tidy();
					await call('POST', `/tab/activate/${tabId}`);
					await keeps(where, w, 'making a tab the default', () => call('POST', `/tab/activate/${tabId}`));
					await keeps(where, w, 'navigating', () => call('POST', '/navigate', { tabId, url: `${base}/agent` }));
					await keeps(where, w, 'a click, typing, a key, a scroll and a screenshot', async () => {
						for (const [method, route, body] of [['POST', '/click', { tabId, selector: '#i' }], ['POST', '/type', { tabId, selector: '#i', text: 'agent' }],
							['POST', '/press', { tabId, key: 'Tab' }], ['POST', '/scroll', { tabId, deltaY: 10 }], ['GET', `/screenshot?tabId=${tabId}`]]) {
							const r = await call(method, route, body);
							if (!r.ok) return r;
						}
						return {};
					});
					await keeps(where, w, 'a click on a link that opens a tab', () => call('POST', '/click', { tabId, selector: '#l' }), 1);
					await tidy();
					// The new tab takes the keyboard within milliseconds of the click, so the look must be over before it.
					slowRead = 60;
					await keeps(where, w, 'the same click when finding out who is typing is slow', () => call('POST', '/click', { tabId, selector: '#l' }), 1);
					slowRead = 0;
					await tidy();
				}
				console.log(`  (longest time without the cursor: ${Math.round(longest)} ms)`);

				const other = watched.get('another window');
				const shown = await whileTyping(other, () => call('POST', `/tab/activate/${tabId}`, { show: true }));
				eq('show: true does bring the tab to the front', [shown.error, shown.typing], [undefined, false]);
				const front = await whileTyping(other, () => call('POST', '/tab/open', { url: `${base}/shown`, show: true }));
				eq('and so does opening with show: true', [front.error, front.opened, front.typing], [undefined, 1, false]);
				await tidy();

				// Another program's window with the same title is not the user's Chrome tab.
				program = chromePid + 1;
				const elsewhere = await whileTyping(other, () => call('POST', '/tab/open', { url: `${base}/more` }));
				eq('the active window is another program\'s: no tab is activated for it', [elsewhere.opened, elsewhere.typing], [1, false]);
				program = chromePid;
				await tidy();

				// The user is in the agent's own tab: a link clicked there shows what it opened, as in any browser.
				watched.set('the agent\'s tab', { targetId: agentTarget, session: await own.attach(agentTarget) });
				const mine = await whileTyping(watched.get('the agent\'s tab'), () => call('POST', '/click', { tabId, selector: '#l' }));
				const popup = (await opened())[0];
				eq('the user is watching the agent\'s tab: the tab its link opened stays in front',
					[mine.error, popup && await own.evaluate(await own.attach(popup.targetId), 'document.hasFocus()')], [undefined, true]);
			}
		}
	} catch (err) {
		failures++;
		console.log(`  FAIL keep focus: ${err.stack ?? err}\n    ${logs.slice(-8).join('\n    ')}`);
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
