/**
 * Tests for the Chrome-profiles feature's pieces that need no browser.
 *
 * Same style as `tests/standalone.mjs`: plain script, each module bundled with esbuild.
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

/** Bundle several modules as one, so they share module state. */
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

/** One request to a bridge on a socket: the parsed JSON answer, or `{ status, text }` when it is not JSON. */
function request(socketPath, method, urlPath, body, headers = {}) {
	return new Promise((resolve, reject) => {
		const payload = body ? JSON.stringify(body) : undefined;
		const all = { ...headers, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) };
		const req = http.request({ socketPath, path: urlPath, method, headers: all, timeout: 15000 }, res => {
			let text = '';
			res.setEncoding('utf-8');
			res.on('data', chunk => { text += chunk; });
			res.on('end', () => { try { resolve(JSON.parse(text)); } catch { resolve({ status: res.statusCode, text }); } });
		});
		req.on('timeout', () => req.destroy(new Error(`no response to ${method} ${urlPath} within 15s`)));
		req.on('error', reject);
		req.end(payload);
	});
}

/** A bare browser-level CDP client of the test's own, over WebSocket. Each call gives up after 10 s. */
function cdpClient(url) {
	const WebSocket = createRequire(import.meta.url)('ws');
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { perMessageDeflate: false });
		let nextId = 0;
		const pending = new Map();
		ws.on('message', data => {
			const msg = JSON.parse(data.toString());
			const p = typeof msg.id === 'number' && pending.get(msg.id);
			if (!p) return;
			pending.delete(msg.id);
			if (msg.error) p.reject(new Error(msg.error.message));
			else p.resolve(msg.result ?? {});
		});
		ws.on('error', reject);
		ws.on('open', () => resolve({
			send(method, params = {}, sessionId) {
				const id = ++nextId;
				return new Promise((res, rej) => {
					const timer = setTimeout(() => { pending.delete(id); rej(new Error(`${method}: no answer in 10s`)); }, 10000);
					pending.set(id, { resolve: r => { clearTimeout(timer); res(r); }, reject: e => { clearTimeout(timer); rej(e); } });
					ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
				});
			},
			close: () => ws.close(),
		}));
	});
}

/** A page to aim at: marks and buttons at known places, two buttons with one name, one under another element, one in a shadow root, and some console and network traffic. */
const MARKS = `<!doctype html><title>Marks</title><style>body{margin:0;width:2000px;height:3000px}body>*{position:absolute}.m{width:20px;height:20px}</style>
	<div class="m" style="left:400px;top:200px;background:#f00"></div><div class="m" style="left:1900px;top:2900px;background:#00f"></div>
	<button style="left:460px;top:20px;width:100px;height:30px" onclick="hits.push('open')"><span>Open</span> preview</button>
	<button style="left:564px;top:20px;width:130px;height:30px" onclick="hits.push('stop')">Stop live preview</button>
	<button style="left:20px;top:100px" onclick="hits.push('row1')">Edit</button><button style="left:20px;top:140px" onclick="hits.push('row2')">Edit</button>
	<button style="left:20px;top:2000px" onclick="hits.push('far')">Far down</button>
	<label style="left:20px;top:180px">Your name <input></label>
	<button id="under" style="left:20px;top:220px;width:120px;height:30px">Under</button><div id="over" style="left:20px;top:220px;width:120px;height:30px;background:#eee">Cookie notice</div>
	<div id="host" style="left:20px;top:260px"></div>
	<iframe id="f" src="http://localhost:PORT/inner" style="left:20px;top:320px;width:200px;height:60px"></iframe>
	<script>window.hits = []; host.attachShadow({ mode: 'open' }).innerHTML = '<button>In shadow</button>'; host.shadowRoot.firstChild.onclick = () => hits.push('shadow');
	for (const n of [1, 2, 3]) console.warn('[Demo warn]: row ' + n); console.log('plain'); console.log('plain'); console.error('broken');
	fetch('/api', { method: 'POST' }).catch(() => 0); fetch('/drop').catch(() => 0); fetch('/ok').catch(() => 0);</script>`;

/**
 * A headful browser on a temp user-data dir with two profiles open, for the
 * live Chrome-profiles sections. `Local State` is pre-seeded with the names
 * `Acme Energy` (Profile 1), `Globex` (Profile 2) and `Closed Co` (Profile 3,
 * never opened); the browser starts in Profile 1 at `<base>/p1`, then a second
 * run hands `<base>/p2` in Profile 2 to it. `--remote-debugging-port=0` on a
 * non-default dir writes `DevToolsActivePort` and asks for no Allow.
 *
 * `zoom` is Profile 1's default page zoom (1.1 for 110%), `scale` the display's (1.5 for 150%).
 *
 * Pages: `/busy` spins for 8 s; `/framed` holds `/app` in a frame from another
 * site (localhost, not 127.0.0.1) and keeps what it reports in `got`; anything else is a small page titled by its path.
 * Returns null after printing SKIP when there is no browser or it cannot get
 * two profiles with two distinct names in time. `stop()` kills only the pid
 * this started, waits for it, and removes the temp dir.
 */
async function launchProfileChrome(label, { zoom, scale } = {}) {
	const { findBrowser } = await load('src/standalone/browser-path.ts');
	const { readProfiles } = await load('src/chrome-profiles/chrome-data.ts');
	const found = findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
	if (!found) {
		console.log(`  SKIP ${label}: no Chrome/Edge found`);
		return null;
	}
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-chrome-'));
	const seeded = JSON.stringify({ profile: { info_cache: {
		'Profile 1': { name: 'Acme Energy' }, 'Profile 2': { name: 'Globex' }, 'Profile 3': { name: 'Closed Co' },
	} } });
	fs.writeFileSync(path.join(dir, 'Local State'), seeded);
	if (zoom) {
		fs.mkdirSync(path.join(dir, 'Profile 1'));
		fs.writeFileSync(path.join(dir, 'Profile 1', 'Preferences'), JSON.stringify({ partition: { default_zoom_level: { x: Math.log(zoom) / Math.log(1.2) } } }));
	}
	const pages = http.createServer((req, res) => {
		res.setHeader('Content-Type', 'text/html');
		if (req.url === '/framed') res.end(`<title>framed</title><style>body{margin:0}</style><iframe id="f" src="http://localhost:${pages.address().port}/app" style="position:absolute;left:0;top:60px;width:calc(100vw - 100px);height:300px;border:0"></iframe>
			<script>window.got = []; addEventListener('message', e => got.push(e.data)); addEventListener('click', () => got.push({ type: 'top' }), true);</script>`);
		else if (req.url === '/app') res.end(`<style>body{margin:0;height:3000px}#r{position:absolute;right:0;top:0;width:60px;height:40px}</style><button id="r">R</button>
			<script>const tell = e => parent.postMessage({ type: e.type, id: e.target.id, ctrl: e.ctrlKey, width: innerWidth }, '*');
			for (const t of ['click', 'wheel', 'mousemove', 'touchstart']) addEventListener(t, tell, { capture: true, passive: true }); tell({ type: 'ready', target: {} });</script>`);
		else if (req.url === '/marks') res.end(MARKS.replaceAll('PORT', pages.address().port));
		else if (req.url === '/inner') res.end('<button>Inside</button>');
		else if (req.url === '/empty404') { res.statusCode = 404; res.end(); }
		else if (req.url === '/page404') { res.statusCode = 404; res.end('<title>nope</title>nope'); }
		else if (req.url === '/api') { res.statusCode = 400; res.end('{}'); }
		else if (req.url === '/drop') req.socket.destroy();
		else if (req.url === '/busy') res.end('<title>busy</title><script>const end = Date.now() + 8000; while (Date.now() < end) {}</script>');
		else res.end(`<title>${req.url}</title>${req.url}`);
	});
	await new Promise(resolve => pages.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${pages.address().port}`;
	const flags = [
		`--user-data-dir=${dir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
		'--window-position=-2400,-2400', '--window-size=900,700',
		// Off screen, Chrome would report every tab of the window hidden: this keeps
		// document.visibilityState telling which tab is in front of its window.
		'--disable-backgrounding-occluded-windows',
		...(scale ? [`--force-device-scale-factor=${scale}`] : []),
	];
	const portFile = path.join(dir, 'DevToolsActivePort');
	let browser;
	let gone;
	let exited;
	/** Start the browser in Profile 1 at `<base>/p1`. */
	const start = () => {
		browser = spawn(found.path, [...flags, '--profile-directory=Profile 1', `${base}/p1`], { stdio: 'ignore' });
		gone = false;
		const child = browser;
		exited = new Promise(resolve => child.once('exit', () => { gone = true; resolve(); }));
		child.on('error', () => { gone = true; });
	};
	start();
	/** Wait for the browser to write `DevToolsActivePort`, then connect the test's own client to it. False on timeout. */
	const connectClient = async () => {
		if (!await waitFor(() => fs.existsSync(portFile) && fs.readFileSync(portFile, 'utf8').includes('/devtools/browser/'), 15000)) return false;
		const [port, wsPath] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/).map(s => s.trim());
		tc = await cdpClient(`ws://127.0.0.1:${port}${wsPath}`);
		return true;
	};
	let tc = null;
	const fx = {
		dir, base, pid: browser.pid, name1: null, name2: null,
		/**
		 * After {@link kill}: start the browser again on the same dir, in Profile 1
		 * at `<base>/p1`, and wait until it serves DevTools and that page. False if it does not in time.
		 */
		async relaunch() {
			fs.rmSync(portFile, { force: true });
			start();
			fx.pid = browser.pid;
			if (!await connectClient()) return false;
			for (const deadline = Date.now() + 15000; Date.now() < deadline; await sleep(200)) {
				if (await fx.contextAt('/p1')) return true;
			}
			return false;
		},
		/**
		 * The profile folder of a target's context, read from chrome://version in a
		 * throwaway tab the test opens itself, from a responsive page of the user's
		 * in that context (`<base>/<path>` with no query, not /busy), never with the
		 * code under test. `closed(probeTargetId)` is awaited after the probe tab is closed.
		 */
		async folderOf(targetId, closed = async () => undefined) {
			const context = (await fx.pages()).find(t => t.targetId === targetId)?.browserContextId;
			if (!context) return 'no such target';
			const anchor = (await fx.pagesIn(context)).find(t => t.url.startsWith(base) && !t.url.endsWith('/busy') && !t.url.includes('?'));
			if (!anchor) return 'no anchor';
			const probe = `about:blank#probe-${Math.random().toString(16).slice(2)}`;
			const { sessionId } = await fx.send('Target.attachToTarget', { targetId: anchor.targetId, flatten: true });
			await fx.send('Runtime.evaluate', { expression: `window.open(${JSON.stringify(probe)}, '_blank', 'noopener'); 0`, userGesture: true }, sessionId);
			await fx.send('Target.detachFromTarget', { sessionId });
			let target;
			for (const deadline = Date.now() + 5000; !target && Date.now() < deadline; await sleep(100)) {
				target = (await fx.pages()).find(t => t.url === probe);
			}
			if (!target) return 'no probe tab';
			try {
				const s = (await fx.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
				await fx.send('Page.navigate', { url: 'chrome://version' }, s);
				for (const deadline = Date.now() + 5000; Date.now() < deadline; await sleep(100)) {
					const r = await fx.send('Runtime.evaluate', { expression: "document.getElementById('profile_path')?.textContent ?? ''", returnByValue: true }, s).catch(() => null);
					const text = r?.result?.value;
					if (text) return text.trim().split(/[\\/]+/).filter(Boolean).at(-1);
				}
				return 'no profile path';
			} finally {
				await fx.send('Target.closeTarget', { targetId: target.targetId }).catch(() => undefined);
				await closed(target.targetId);
			}
		},
		/** Another run of the browser on the same dir: it hands its url to the running one and exits. `extra` flags go with it (`--incognito`). */
		async handOff(profileDir, url, extra = []) {
			const p = spawn(found.path, [...flags, `--profile-directory=${profileDir}`, ...extra, url], { stdio: 'ignore' });
			await Promise.race([new Promise(resolve => p.once('exit', resolve)), sleep(15000)]);
		},
		send: (method, params, sessionId) => tc.send(method, params, sessionId),
		/**
		 * Bring the user's page at `<base><pathname>` to the front, as a user clicking
		 * into that profile's window would: Chrome then treats that profile as current.
		 */
		async focus(pathname) {
			const tab = (await fx.pages()).find(t => t.url === `${base}${pathname}`);
			if (!tab) throw new Error(`no page at ${pathname}`);
			await tc.send('Target.activateTarget', { targetId: tab.targetId });
			await sleep(500);
		},
		async pages() {
			return (await tc.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
		},
		async pagesIn(context) {
			return (await fx.pages()).filter(t => t.browserContextId === context);
		},
		/** The context of the page at `<base><pathname>`. */
		async contextAt(pathname) {
			return (await fx.pages()).find(t => t.url === `${base}${pathname}`)?.browserContextId;
		},
		/** Kill the browser this fixture started (only that pid) and wait for it to exit. */
		async kill() {
			try { tc?.close(); } catch { /* already closed */ }
			if (!gone && browser.pid > 0) {
				try { process.kill(browser.pid); } catch { /* already gone */ }
				await Promise.race([exited, sleep(10000)]);
				if (process.platform !== 'win32') {
					let lock = null;
					try { lock = fs.readlinkSync(path.join(dir, 'SingletonLock')); } catch { /* none */ }
					if (lock) console.log(`  (after kill: SingletonLock still → ${lock}, browser exited: ${gone})`);
				}
			}
		},
		async stop() {
			await fx.kill();
			pages.closeAllConnections?.();
			await new Promise(resolve => pages.close(resolve));
			await sleep(300);
			// Chrome's helper processes can outlive the main pid and hold the folder for a while on Windows:
			// a leftover temp folder is not a test failure.
			try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); }
			catch (err) { console.log(`  (could not remove ${dir}: ${err.code})`); }
		},
	};
	const skip = async reason => {
		console.log(`  SKIP ${label}: ${reason}`);
		await fx.stop();
		return null;
	};
	try {
		if (!await connectClient()) return await skip('the browser wrote no DevToolsActivePort in 15s');
		await fx.handOff('Profile 2', `${base}/p2`);
		let two = false;
		for (const deadline = Date.now() + 20000; !two && Date.now() < deadline; await sleep(200)) {
			const [c1, c2] = [await fx.contextAt('/p1'), await fx.contextAt('/p2')];
			two = !!c1 && !!c2 && c1 !== c2;
		}
		if (!two) return await skip('no second profile context within 20s');
		// Chrome rewrites Local State soon after start; read the names it kept, not the ones written above.
		await waitFor(() => fs.readFileSync(path.join(dir, 'Local State'), 'utf8') !== seeded, 20000);
		const names = readProfiles(dir);
		fx.name1 = names.find(p => p.folder === 'Profile 1')?.name ?? null;
		fx.name2 = names.find(p => p.folder === 'Profile 2')?.name ?? null;
		if (!fx.name1 || !fx.name2 || fx.name1 === fx.name2) return await skip('Local State does not name the two profiles apart');
		return fx;
	} catch (err) {
		return await skip(`fixture failed: ${err.message}`);
	}
}

// ---------------------------------------------------------------- config, paths, Chrome's files
{
	section("chrome-profiles config, paths and Chrome's files");
	const { readChromeProfilesConfig } = await load('src/chrome-profiles/config.ts');
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-home-'));
	eq('no config.json: off, no folders', readChromeProfilesConfig(home), { enabled: false, folders: {} });
	fs.writeFileSync(path.join(home, 'config.json'), '{ not json');
	eq('malformed config.json: off', readChromeProfilesConfig(home), { enabled: false, folders: {} });
	fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ chromeProfiles: { enabled: 'yes', folders: { 'C:\\a': 'Acme', 'C:\\b': 7 } } }));
	eq('enabled must be true; non-string folder values dropped', readChromeProfilesConfig(home), { enabled: false, folders: { 'C:\\a': 'Acme' } });
	fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ chromeProfiles: { enabled: true } }));
	eq('enabled true, no folders', readChromeProfilesConfig(home), { enabled: true, folders: {} });
	fs.rmSync(home, { recursive: true, force: true });

	const d = await load('src/chrome-profiles/chrome-data.ts');
	eq('win32 user data', d.chromeUserDataDir({ LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\U'), 'C:\\L\\Google\\Chrome\\User Data');
	eq('win32 user data without LOCALAPPDATA', d.chromeUserDataDir({}, 'win32', 'C:\\U'), 'C:\\U\\AppData\\Local\\Google\\Chrome\\User Data');
	eq('darwin user data', d.chromeUserDataDir({}, 'darwin', '/Users/u'), '/Users/u/Library/Application Support/Google/Chrome');
	eq('linux user data', d.chromeUserDataDir({}, 'linux', '/home/u'), '/home/u/.config/google-chrome');
	eq('test override wins', d.chromeUserDataDir({ BROWSER_MCP_CHROME_USER_DATA: '/tmp/x' }, 'win32', 'C:\\U'), '/tmp/x');
	const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-ud-'));
	eq('no Local State: no profiles', d.readProfiles(ud), []);
	fs.writeFileSync(path.join(ud, 'Local State'), JSON.stringify({ profile: { info_cache: { 'Profile 1': { name: 'Acme Energy' }, 'Profile 2': { name: 7 }, Default: { name: 'Your Chrome' } } } }));
	eq('Local State names, unnamed entries skipped', d.readProfiles(ud).sort((a, b) => a.folder.localeCompare(b.folder)), [{ folder: 'Default', name: 'Your Chrome' }, { folder: 'Profile 1', name: 'Acme Energy' }]);
	fs.rmSync(ud, { recursive: true, force: true });
	eq('port file', d.parseDevToolsActivePort('9222\n/devtools/browser/abc\n'), { port: 9222, path: '/devtools/browser/abc' });
	eq('port file, CRLF', d.parseDevToolsActivePort('9222\r\n/devtools/browser/abc'), { port: 9222, path: '/devtools/browser/abc' });
	eq('port file, bad port', d.parseDevToolsActivePort('0\n/devtools/browser/abc'), null);
	eq('port file, bad path', d.parseDevToolsActivePort('9222\n/json'), null);
	eq('profile path, windows', d.profileFolderFromPath('C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data\\Profile 16'), 'Profile 16');
	eq('profile path, posix', d.profileFolderFromPath('/home/u/.config/google-chrome/Default'), 'Default');
	eq('profile path, empty', d.profileFolderFromPath('  '), null);
	const err = code => Object.assign(new Error(code), { code });
	const winFs = openErr => ({ openSync: () => { if (openErr) throw err(openErr); return 3; }, closeSync() {}, readlinkSync() { throw err('ENOENT'); } });
	eq('win32: lockfile held → running', ['EBUSY', 'EPERM'].map(c => d.chromeRunning('C:\\ud', 'win32', winFs(c))), [true, true]);
	eq('win32: no lockfile → not running', d.chromeRunning('C:\\ud', 'win32', winFs('ENOENT')), false);
	eq('win32: lockfile opens → not running', d.chromeRunning('C:\\ud', 'win32', winFs(null)), false);
	eq('win32: any other error counts as running', d.chromeRunning('C:\\ud', 'win32', winFs('EIO')), true);
	const posixFs = link => ({ openSync() { throw err('ENOENT'); }, closeSync() {}, readlinkSync: () => { if (link instanceof Error) throw link; if (link == null) throw err('ENOENT'); return link; } });
	const probe = (...alivePids) => ({ alive: pid => alivePids.includes(pid), hostname: () => 'mac' });
	eq('posix: lock naming a live pid here → running', d.chromeRunning('/ud', 'linux', posixFs('mac-42'), probe(42)), true);
	eq('posix: lock naming a dead pid here (killed Chrome) → not running', d.chromeRunning('/ud', 'darwin', posixFs('mac-42'), probe()), false);
	eq('posix: hostname with dashes', d.chromeRunning('/ud', 'linux', posixFs('my-mac.local-7'), { alive: () => false, hostname: () => 'my-mac.local' }), false);
	eq('posix: lock from another machine → trusted as running', d.chromeRunning('/ud', 'linux', posixFs('other-42'), probe()), true);
	eq('posix: odd lock target → trusted as running', d.chromeRunning('/ud', 'linux', posixFs('weird'), probe()), true);
	eq('posix: none → not running', d.chromeRunning('/ud', 'linux', posixFs(null), probe(42)), false);
	eq('posix: not a symlink → not running', d.chromeRunning('/ud', 'linux', posixFs(err('EINVAL')), probe(42)), false);
	const { paths } = await load('src/standalone/paths.ts');
	eq('profiles helper.json', paths('/h').profilesHelperJson, path.join('/h', 'chrome-profiles', 'helper.json'));
	eq('profiles helper.lock', paths('/h').profilesHelperLock, path.join('/h', 'chrome-profiles', 'helper.lock'));
	eq('profiles dir', paths('/h').profilesDir, path.join('/h', 'chrome-profiles'));
	eq('profiles numbers', paths('/h').profilesNumbers, path.join('/h', 'chrome-profiles', 'numbers.json'));
	eq('profiles log', paths('/h').profilesLog, path.join('/h', 'logs', 'chrome-profiles.log'));

	const sp = await load('src/socket-path.ts');
	const fixed = sp.socketPathFor('chrome-profiles', '/h');
	if (process.platform === 'win32') {
		const a = sp.profilesSocketPath('/h');
		eq('profiles socket (win32): random pipe under the fixed name', a.startsWith(fixed + '-'), true);
		eq('profiles socket (win32): differs between calls', a === sp.profilesSocketPath('/h'), false);
	} else {
		eq('profiles socket (posix): fixed path', sp.profilesSocketPath('/h'), fixed);
	}
}

// ---------------------------------------------------------------- which profile a session gets
{
	section('matchProfile');
	const { matchProfile, normaliseProfileName } = await load('src/chrome-profiles/match.ts');
	const win = { path: path.win32, caseInsensitive: true, realpath: () => { throw new Error('ENOENT'); } };
	const profiles = [
		{ folder: 'Profile 1', name: 'Acme Energy' }, { folder: 'Profile 2', name: 'Globex' },
		{ folder: 'Profile 3', name: 'AWS' }, { folder: 'Profile 4', name: 'Work' },
	];
	const on = { enabled: true, folders: {} };
	const m = (sessionFolder, extra = {}) => matchProfile({ env: {}, sessionFolder, osHome: 'C:\\Users\\u', config: on, profiles, rules: win, ...extra });
	eq('client folder by name', m('C:\\Users\\u\\Desktop\\Clients\\acme_energy\\repos\\x'), { kind: 'match', profile: 'Acme Energy', folder: 'Profile 1', why: "folder segment 'acme_energy'" });
	eq('shallowest wins over a deep generic name', m('C:\\Users\\u\\Clients\\Acme Energy\\infra\\aws').profile, 'Acme Energy');
	eq('outside the home folder: no name match', m('D:\\work\\Acme Energy'), { kind: 'none' });
	eq('the home folder\'s own segments never count', matchProfile({ env: {}, sessionFolder: 'C:\\Users\\Work\\proj', osHome: 'C:\\Users\\Work', config: on, profiles, rules: win }), { kind: 'none' });
	eq('disabled: no folder rules', m('C:\\Users\\u\\Globex', { config: { enabled: false, folders: {} } }), { kind: 'none' });
	eq('longest folders entry wins', m('C:\\Users\\u\\a\\b\\c', { config: { enabled: true, folders: { 'C:\\Users\\u\\a': 'Globex', 'c:\\users\\u\\a\\b': 'AWS' } } }).profile, 'AWS');
	eq('folders entry beats a name match', m('C:\\Users\\u\\Globex', { config: { enabled: true, folders: { 'C:\\Users\\u\\Globex': 'Work' } } }).why, '"folders" entry for C:\\Users\\u\\Globex');
	eq('folders entry naming no profile is an error', m('C:\\Users\\u\\a', { config: { enabled: true, folders: { 'C:\\Users\\u\\a': 'Nope' } } }),
		{ kind: 'error', error: "The \"folders\" entry for C:\\Users\\u\\a names 'Nope', but Chrome has no profile by that name." });
	eq('env wins, even when disabled', m('C:\\Users\\u\\Globex', { env: { BROWSER_MCP_PROFILE: 'Work' }, config: { enabled: false, folders: {} } }).profile, 'Work');
	eq('env is trimmed', m('C:\\x', { env: { BROWSER_MCP_PROFILE: '  Work ' } }).profile, 'Work');
	eq('env naming no profile is an error', m('C:\\x', { env: { BROWSER_MCP_PROFILE: 'Nope' } }),
		{ kind: 'error', error: "BROWSER_MCP_PROFILE names 'Nope', but Chrome has no profile by that name." });
	eq('blank env is ignored', m('C:\\x', { env: { BROWSER_MCP_PROFILE: '  ' } }), { kind: 'none' });
	const twins = [...profiles, { folder: 'Profile 9', name: 'GLOBEX' }];
	eq('two profiles with one normalised name: error naming both', m('C:\\Users\\u\\globex', { profiles: twins }).error,
		"The folder segment 'globex' matches more than one Chrome profile (Globex, GLOBEX). Add a \"folders\" entry under \"chromeProfiles\" in ~/.browser-bridge-mcp/config.json to pick one.");
	eq('a profile with an empty normalised name never matches', m('C:\\Users\\u\\--', { profiles: [{ folder: 'P', name: '!!!' }] }), { kind: 'none' });
	eq('non-ASCII names normalise', normaliseProfileName("Café 'Ops' 2"), 'caféops2');

	// M7: macOS hands out folder names decomposed (NFD): `e` + a combining accent.
	eq('a decomposed name normalises like the composed one', normaliseProfileName('Cafe\u0301 Ops'), normaliseProfileName('Café Ops'));
	eq('a decomposed folder segment matches a composed profile name',
		m('C:\\Users\\u\\Cafe\u0301 Ops\\x', { profiles: [...profiles, { folder: 'Profile 5', name: 'Café Ops' }] }).profile, 'Café Ops');

	// M5: two profiles with the same display name are ambiguous wherever a name picks one.
	const sameName = [...profiles, { folder: 'Profile 8', name: 'Globex' }];
	eq('BROWSER_MCP_PROFILE naming two profiles: error saying what to do',
		m('C:\\x', { env: { BROWSER_MCP_PROFILE: 'Globex' }, profiles: sameName }),
		{ kind: 'error', error: "BROWSER_MCP_PROFILE names 'Globex', but Chrome has more than one profile by that name. Rename one of them in Chrome, then ask again." });
	eq('a "folders" entry naming two profiles: error saying what to do',
		m('C:\\Users\\u\\a', { config: { enabled: true, folders: { 'C:\\Users\\u\\a': 'Globex' } }, profiles: sameName }),
		{ kind: 'error', error: "The \"folders\" entry for C:\\Users\\u\\a in ~/.browser-bridge-mcp/config.json names 'Globex', but Chrome has more than one profile by that name. Rename one of them in Chrome, then ask again." });

	// M11: "folders" keys starting with ~ are under the home folder; relative keys match nothing.
	eq('a "folders" key starting with ~\\ is under the home folder',
		m('C:\\Users\\u\\Clients\\a\\x', { config: { enabled: true, folders: { '~\\Clients\\a': 'Globex' } } }),
		{ kind: 'match', profile: 'Globex', folder: 'Profile 2', why: '"folders" entry for ~\\Clients\\a' });
	eq('a "folders" key starting with ~/ too', m('C:\\Users\\u\\Clients\\a', { config: { enabled: true, folders: { '~/Clients/a': 'Globex' } } }).profile, 'Globex');
	eq('a "folders" key of just ~ is the home folder', m('C:\\Users\\u\\q', { config: { enabled: true, folders: { '~': 'Work' } } }).profile, 'Work');
	eq('a relative "folders" key matches nothing, wherever the server runs',
		m(path.resolve('q'), { osHome: 'C:\\Elsewhere', config: { enabled: true, folders: { q: 'Globex', '.': 'Work' } } }), { kind: 'none' });

	// I3: the name walk counts only segments below the home folder, compared the way containsPath compares.
	const mac = { path: path.posix, caseInsensitive: true, realpath: () => { throw new Error('ENOENT'); } };
	const withUser = [...profiles, { folder: 'Profile 6', name: 'Sam' }];
	eq('home spelled in another case: the home folder\'s own segments never count',
		matchProfile({ env: {}, sessionFolder: '/users/sam/proj', osHome: '/Users/Sam', config: on, profiles: withUser, rules: mac }), { kind: 'none' });
	eq('home spelled in another case: a segment below it still matches',
		matchProfile({ env: {}, sessionFolder: '/users/sam/Globex/x', osHome: '/Users/Sam', config: on, profiles: withUser, rules: mac }).profile, 'Globex');
	{
		// A home reached through a junction (a symlink on POSIX): realpaths agree, the spelled paths do not.
		const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cp-home-')));
		try {
			fs.mkdirSync(path.join(tmp, 'real', 'Sam', 'proj'), { recursive: true });
			fs.mkdirSync(path.join(tmp, 'real', 'Sam', 'Globex', 'x'), { recursive: true });
			fs.symlinkSync(path.join(tmp, 'real'), path.join(tmp, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
			const linkedHome = path.join(tmp, 'link', 'Sam');
			eq('a linked home: the home folder\'s own segments never count',
				matchProfile({ env: {}, sessionFolder: path.join(tmp, 'real', 'Sam', 'proj'), osHome: linkedHome, config: on, profiles: withUser }), { kind: 'none' });
			eq('a linked home: a segment below it still matches',
				matchProfile({ env: {}, sessionFolder: path.join(tmp, 'real', 'Sam', 'Globex', 'x'), osHome: linkedHome, config: on, profiles: withUser }),
				{ kind: 'match', profile: 'Globex', folder: 'Profile 2', why: "folder segment 'Globex'" });
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}
	const { pathBelow } = await load('src/instances.ts');
	eq('pathBelow: outside is null', pathBelow('/a/b', '/a/c', { ...mac, caseInsensitive: false }), null);
	eq('pathBelow: the folder itself is empty', pathBelow('/a/b', '/a/b', mac), '');
	eq('pathBelow: below, in the inner path\'s own spelling', pathBelow('/A/b', '/a/B/Cd/e', mac), 'Cd/e');
}

// ---------------------------------------------------------------- the connection to Chrome
{
	section('ChromeConnection');
	const { ChromeConnection, MESSAGES } = await loadTogether(`export * from './src/chrome-profiles/connection';`);
	const { WebSocketServer } = createRequire(import.meta.url)('ws');
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-conn-'));
	const log = { appendLine() {} };
	const servers = [];
	const conns = [];

	const startServer = verifyClient => new Promise(resolve => {
		const server = { handshakes: 0, sockets: new Set() };
		const wss = new WebSocketServer({
			port: 0, host: '127.0.0.1', path: '/devtools/browser/test',
			verifyClient: (info, cb) => { server.handshakes++; verifyClient ? verifyClient(info, cb) : cb(true); },
		}, () => { server.port = wss.address().port; resolve(server); });
		wss.on('connection', ws => {
			server.sockets.add(ws);
			ws.on('message', data => {
				const msg = JSON.parse(data.toString());
				if (msg.method === 'Target.setDiscoverTargets') ws.send(JSON.stringify({ id: msg.id, result: {} }));
			});
		});
		server.wss = wss;
		servers.push(server);
	});
	const writePort = port => fs.writeFileSync(path.join(tmp, 'DevToolsActivePort'), `${port}\n/devtools/browser/test`);
	const clearPort = () => fs.rmSync(path.join(tmp, 'DevToolsActivePort'), { force: true });
	const conn = (o = {}) => {
		const c = new ChromeConnection({ userDataDir: tmp, log, running: () => true, callWaitMs: 300, allowWaitMs: 5000, ...o });
		conns.push(c);
		return c;
	};
	const fail = async c => {
		try { await c.ensure(); } catch (err) { return [err.message, c.state]; }
		return ['no error', c.state];
	};

	clearPort();
	eq('not running', await fail(conn({ running: () => false })), [MESSAGES.notRunning, 'Chrome not running']);
	eq('no DevToolsActivePort', await fail(conn()), [MESSAGES.off, 'remote debugging off']);
	fs.writeFileSync(path.join(tmp, 'DevToolsActivePort'), 'garbage');
	eq('unparseable DevToolsActivePort', await fail(conn()), [MESSAGES.off, 'remote debugging off']);

	const probe = await startServer();
	const closedPort = probe.port;
	await new Promise(r => probe.wss.close(r));
	writePort(closedPort);
	eq('refused', await fail(conn()), [MESSAGES.off, 'remote debugging off']);

	const slow = await startServer((info, cb) => setTimeout(() => cb(true), 1500));
	writePort(slow.port);
	const c = conn({ callWaitMs: 300 });
	eq('Allow pending: the call fails fast with the Allow message', await fail(c), [MESSAGES.allow, 'waiting for Allow']);
	await sleep(1600);
	eq('the next call gets the connection Allow opened', [typeof (await c.ensure()).send, c.state, c.browserKey], ['function', 'connected', '/devtools/browser/test']);
	eq('one handshake for both calls', slow.handshakes, 1);
	eq('connected ensure returns the same mux', (await c.ensure()) === (await c.ensure()), true);

	const denying = await startServer((info, cb) => cb(false, 403));
	writePort(denying.port);
	const d = conn();
	eq('denied', await fail(d), [MESSAGES.denied, 'not allowed']);
	eq('browserKey is null before any success', d.browserKey, null);

	// An attempt that fails after the caller gave up: no unhandled rejection, state shows it.
	let unhandled = 0;
	const onUnhandled = () => { unhandled++; };
	process.on('unhandledRejection', onUnhandled);
	const slowDeny = await startServer((info, cb) => setTimeout(() => cb(false, 403), 800));
	writePort(slowDeny.port);
	const e = conn({ callWaitMs: 200 });
	eq('late denial: caller gets the Allow message first', await fail(e), [MESSAGES.allow, 'waiting for Allow']);
	await sleep(1000);
	eq('late denial: state reflects it, nothing unhandled', [e.state, unhandled], ['not allowed', 0]);
	eq('a failed attempt is followed by a new one', await fail(e), [MESSAGES.allow, 'waiting for Allow']);
	await sleep(1000);
	process.off('unhandledRejection', onUnhandled);

	const good = await startServer();
	writePort(good.port);
	const c2 = conn();
	let closedFired = false;
	c2.onClosed(() => { closedFired = true; });
	const mux = await c2.ensure();
	const pendingCall = mux.send('Target.getTargets').then(() => 'resolved', err => err.message);
	for (const ws of good.sockets) ws.terminate();
	eq('a pending call rejects when the socket drops', await pendingCall, 'Browser pipe closed');
	await waitFor(() => closedFired, 2000);
	eq('a dropped socket fires onClosed and reads disconnected', [closedFired, c2.state], [true, 'disconnected']);
	eq('browserKey survives the drop', c2.browserKey, '/devtools/browser/test');
	eq('and the next call reconnects', [typeof (await c2.ensure()).send, c2.state], ['function', 'connected']);

	await c2.close();
	eq('close() reads disconnected', c2.state, 'disconnected');

	for (const x of conns) await x.close();
	for (const s of servers) { for (const ws of s.sockets) ws.terminate(); await new Promise(r => s.wss.close(r)); }
	fs.rmSync(tmp, { recursive: true, force: true });
}

// ---------------------------------------------------------------- the profile header
{
	section('X-Bridge-Profile header');
	const h = await load('src/chrome-profiles/header.ts');
	eq('header name', h.PROFILE_HEADER, 'X-Bridge-Profile');
	eq('non-ASCII letters and quotes round-trip', h.decodeProfileHeader(h.encodeProfileHeader("Café 'Ops'")), "Café 'Ops'");
	eq('the encoded form is printable ASCII (a valid header value)', /^[\x21-\x7e]+$/.test(h.encodeProfileHeader("Café 'Ops'")), true);
	eq('malformed: undefined', h.decodeProfileHeader('%E0%A4%A'), undefined);
	eq('blank: undefined', h.decodeProfileHeader('  '), undefined);
	eq('missing: undefined', h.decodeProfileHeader(undefined), undefined);
}

// ---------------------------------------------------------------- client → profile bindings
{
	section('ProfileBindings');
	const { ProfileBindings } = await load('src/chrome-profiles/bindings.ts');
	const b = new ProfileBindings();
	const unbound = 'This helper serves only MCP sessions bound to a Chrome profile.';
	eq('a binds to its profile', b.bind('a', "Café 'Ops'"), { ok: true, profile: "Café 'Ops'" });
	eq('the same profile again: ok', b.bind('a', "Café 'Ops'"), { ok: true, profile: "Café 'Ops'" });
	eq('profileOf names it exactly', b.profileOf('a'), "Café 'Ops'");
	eq('another profile is refused, naming both',
		b.bind('a', 'Globex'),
		{ ok: false, error: "This session is bound to the Chrome profile 'Café 'Ops'' and cannot use 'Globex'. Restart the session to work in another profile." });
	eq('the refusal leaves the binding as it was', b.profileOf('a'), "Café 'Ops'");
	eq('no profile header: refused', b.bind('x', undefined), { ok: false, error: unbound });
	eq('no client id: refused', b.bind(undefined, 'Globex'), { ok: false, error: unbound });
	eq('a refused bind binds nothing', b.profileOf('x'), undefined);
	b.release('a');
	eq('released: unbound', b.profileOf('a'), undefined);
	eq('released: a binds to another profile', b.bind('a', 'Globex'), { ok: true, profile: 'Globex' });
}

// ---------------------------------------------------------------- tabs untracked but still open in Chrome
{
	section('TabMemory (tabs the profiles helper stopped tracking)');
	const { TabMemory } = await load('src/chrome-profiles/profiles-helper.ts');
	const floors = [];
	const owned = { tabId: 'tab-a', targetId: 'T1', number: 1, clientId: 'a' };
	let m = new TabMemory(f => floors.push(f));
	eq('idle: the owned tab waits to be taken back', m.idle('K1', [owned], [{ targetId: 'T1', number: 1 }, { targetId: 'U1', number: 3 }]), 1);
	eq('idle: another numbered tab (allow-all) keeps its number reserved; the owned one does not', floors.at(-1), 3);
	// Finding 1: an Allow clicked after the call gave up connects with nothing tracked; its idle disconnect keeps the list.
	eq('a second idle with nothing tracked keeps the waiting tabs', m.idle('K1', [], []), 1);
	eq('and they are taken back after the next connection', m.takeBack('K1'), { tabs: [owned], forgotten: 0 });
	eq('taken back once', m.takeBack('K1'), { tabs: [], forgotten: 0 });
	m.idle('K1', [owned], []);
	eq('another Chrome run: the waiting tabs are gone', m.idle('K2', [], []), 0);
	m.idle('K1', [owned], []);
	eq('taking back in another Chrome run forgets them', m.takeBack('K2'), { tabs: [], forgotten: 1 });

	// Finding 2(b): a drop with Chrome still running leaves the tabs open; their numbers stay reserved.
	floors.length = 0;
	m = new TabMemory(f => floors.push(f));
	m.closing('T2', 4);
	m.closing('T3', null);
	m.dropped(true);
	eq('drop, Chrome still running: the closed-reported tabs keep their numbers', [floors.at(-1), m.numbersFor('K', [])], [4, { T2: 4 }]);
	m = new TabMemory(f => floors.push(f));
	floors.length = 0;
	m.closing('T5', 7);
	m.dropped(false);
	eq('drop, Chrome gone: nothing reserved', [floors, m.numbersFor('K', [])], [[], {}]);
	m.closing('T6', 9);
	await sleep(0);
	m.dropped(true);
	eq('a tab closed in an earlier task is not part of a later drop', m.numbersFor('K', []), {});
	m.idle('K', [owned], []);
	m.dropped(true);
	eq('a drop with Chrome running reserves the numbers of tabs waiting to be taken back', [m.numbersFor('K', []), m.takeBack('K')], [{ T1: 1 }, { tabs: [], forgotten: 0 }]);

	m = new TabMemory(() => undefined);
	m.reserve('L1', 5);
	m.idle('K', [owned], []);
	eq('numbersFor: reserved, waiting (same run) and tracked', m.numbersFor('K', [{ targetId: 'T9', number: 6 }]), { L1: 5, T1: 1, T9: 6 });
	eq('numbersFor another run leaves out the waiting tabs', m.numbersFor('K2', []), { L1: 5 });
}

// ---------------------------------------------------------------- the client gate, with a stand-in host
{
	section('client gate and status extra (stand-in host)');
	const core = await loadTogether(`
		export { BridgeServer } from './src/http-server';
		export { CDPManager } from './src/cdp';
		export { setTabHost, setSettings } from './src/platform';
		export { socketPathFor, ensureSocketsDir } from './src/socket-path';
		export { encodeProfileHeader } from './src/chrome-profiles/header';
	`);
	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gate-'));
	const log = { appendLine() {} };
	core.setSettings({ tabIndicator: () => 'number', tabIndicatorMarker: () => '●', allowAllExistingTabs: () => false });
	core.setTabHost({ kind: 'chrome-profile', supportsMultiTab: () => true, userTabCount: () => 0, openTab: async () => { throw new Error('not in this test'); } });
	const cdp = new core.CDPManager(log);
	const server = new core.BridgeServer(cdp, log);
	await core.ensureSocketsDir(home);
	const socketPath = core.socketPathFor(`gate-${process.pid}`, home);
	await server.startOnSocket(socketPath);
	const call = (client, method, urlPath, body, headers = {}) =>
		request(socketPath, method, urlPath, body, { ...(client ? { 'X-Bridge-Client': client } : {}), ...headers });
	try {
		const plain = (await call('a', 'GET', '/status')).data;
		eq('no scope: /status keeps its diagnostics', ['pageSessionId', 'children', 'events'].map(k => k in plain), [true, true, true]);

		const observed = [];
		server.setRequestObserver(r => observed.push(r.path));
		const seen = [];
		server.setClientGate(async r => { seen.push(r); return r.profile === "Café 'Ops'" ? undefined : 'wrong profile'; });
		eq('refused: reason and error', await call('a', 'GET', '/tabs'), { ok: false, reason: 'client_gate', error: 'wrong profile' });
		eq('the gate sees client, profile and path', [seen.at(-1).clientId, seen.at(-1).profile, seen.at(-1).path], ['a', undefined, '/tabs']);
		eq('a refused request is still observed (the client is alive)', observed.at(-1), '/tabs');
		const encoded = { 'X-Bridge-Profile': core.encodeProfileHeader("Café 'Ops'") };
		eq('an encoded non-ASCII profile passes', (await call('a', 'GET', '/tabs', undefined, encoded)).ok, true);
		eq('and reaches the gate decoded', seen.at(-1).profile, "Café 'Ops'");
		eq('a malformed header is refused', (await call('a', 'GET', '/tabs', undefined, { 'X-Bridge-Profile': '%E0%A4%A' })).reason, 'client_gate');
		eq('and reaches the gate as no profile', seen.at(-1).profile, undefined);
		eq('a route with a body is gated too', (await call('a', 'POST', '/navigate', { url: 'about:blank' })).reason, 'client_gate');

		const asked = seen.length;
		server.setShutdownHandler(() => undefined);
		eq('/status is never gated', (await call('a', 'GET', '/status')).ok, true);
		eq('/client/release is never gated', (await call('a', 'POST', '/client/release')).ok, true);
		eq('/shutdown is never gated', (await call('a', 'POST', '/shutdown')).ok, true);
		eq('the gate is not asked about them', seen.length, asked);

		server.setClientGate(async () => { throw new Error('Turn it on, then ask again.'); });
		eq('a gate that throws answers with its message', await call('a', 'GET', '/tabs'), { ok: false, reason: 'client_gate', error: 'Turn it on, then ask again.' });

		server.setStatusExtra(id => ({ profile: id ?? null, backend: 'extra wins' }));
		cdp.setTabScope(() => false);
		const scoped = (await call('a', 'GET', '/status')).data;
		eq('status extra is merged, last', [scoped.profile, scoped.backend], ['a', 'extra wins']);
		eq('with a scope: no diagnostics from other clients\' tabs', ['pageSessionId', 'children', 'events'].map(k => k in scoped), [false, false, false]);
		eq('with a scope: the client\'s own counts', [scoped.tabCount, scoped.consoleBufferSize, scoped.networkBufferSize], [0, 0, 0]);
	} finally {
		await server.stop();
		fs.rmSync(home, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- a placed tab that fails its claim, with a scripted Chrome
{
	section('ProfileHost: a placed tab that fails its claim (fake Chrome)');
	const core = await loadTogether(`
		export { ProfileHost, PLACEMENT_REFUSED, openWindowMessage, HIDDEN_IGNORED, chromeTooOldMessage } from './src/chrome-profiles/profile-host';
		export { PipeMux } from './src/standalone/pipe-mux';
		export { Emitter } from './src/platform';
	`);
	const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-claim-'));
	fs.writeFileSync(path.join(ud, 'Local State'), JSON.stringify({ profile: { info_cache: { 'Profile 1': { name: 'Acme' } } } }));
	/**
	 * Two user tabs (A1, A2) in one context. Identification uses a hidden tab
	 * (H1), whose `chrome://version` names Profile 1; every placement's tab
	 * carries `bad` (another context, or an opener that can reach it).
	 * `opts.product` is what Browser.getVersion says; `opts.hiddenShown` makes
	 * the hidden tab come with a window, as from a Chrome that ignores `hidden`.
	 */
	const fakeChrome = (bad, opts = {}) => {
		const messages = new core.Emitter();
		const closes = new core.Emitter();
		const targets = new Map([
			['A1', { targetId: 'A1', type: 'page', url: 'http://x/1', title: '', browserContextId: 'CTX-A' }],
			['A2', { targetId: 'A2', type: 'page', url: 'http://x/2', title: '', browserContextId: 'CTX-A' }],
		]);
		const fake = { anchorsTried: [], closed: [], hidden: [] };
		let placements = 0;
		const emit = msg => setImmediate(() => messages.fire(msg));
		const answer = (msg, result) => emit({ id: msg.id, result });
		const pipe = {
			onMessage: messages.event,
			onClose: closes.event,
			send(msg) {
				const p = msg.params ?? {};
				switch (msg.method) {
					case 'Target.getTargets': return answer(msg, { targetInfos: [...targets.values()] });
					case 'Browser.getVersion': return answer(msg, { product: opts.product ?? 'Chrome/159.0.8154.59' });
					case 'Target.createTarget': {
						fake.hidden.push({ ...p });
						const targetId = `H${fake.hidden.length}`;
						const info = { targetId, type: 'other', url: p.url, title: '', browserContextId: p.browserContextId };
						targets.set(targetId, info);
						emit({ method: 'Target.targetCreated', params: { targetInfo: info } });
						return answer(msg, { targetId });
					}
					case 'Target.attachToTarget':
						if (p.targetId.startsWith('A')) fake.anchorsTried.push(p.targetId);
						return answer(msg, { sessionId: `S-${p.targetId}` });
					case 'Page.getFrameTree': return answer(msg, { frameTree: { frame: { id: 'F' } } });
					case 'Page.createIsolatedWorld': return answer(msg, { executionContextId: 7 });
					case 'Runtime.evaluate': {
						if (p.expression.includes('profile_path')) return answer(msg, { result: { value: 'C:\\ud\\Profile 1' } });
						const nonce = /about:blank#(bbm-[0-9a-f]+)/.exec(p.expression)?.[1];
						if (!nonce) return answer(msg, {});
						placements++;
						const targetId = `N${placements}`;
						const info = {
							targetId, type: 'page', url: `about:blank#${nonce}`, title: '', openerId: msg.sessionId.slice(2),
							canAccessOpener: false, browserContextId: 'CTX-A', ...bad,
						};
						targets.set(targetId, info);
						emit({ method: 'Target.targetCreated', params: { targetInfo: info } });
						return answer(msg, { result: { value: 'behind' } });
					}
					case 'Target.closeTarget':
						fake.closed.push(p.targetId);
						targets.delete(p.targetId);
						answer(msg, { success: true });
						return emit({ method: 'Target.targetDestroyed', params: { targetId: p.targetId } });
					case 'Browser.getWindowForTarget':
						if (p.targetId.startsWith('H') && !opts.hiddenShown) return emit({ id: msg.id, error: { message: 'Browser window not found' } });
						return answer(msg, { windowId: 1 });
					default: return answer(msg, {});
				}
			},
		};
		const mux = new core.PipeMux(pipe);
		fake.connection = {
			state: 'connected', browserKey: '/devtools/browser/fake',
			ensure: async () => mux, close: async () => undefined, onClosed: () => ({ dispose() {} }),
		};
		return fake;
	};
	for (const [how, bad] of [['in another profile', { browserContextId: 'CTX-B' }], ['reachable from its opener', { canAccessOpener: true }]]) {
		const fake = fakeChrome(bad);
		const host = new core.ProfileHost({ userDataDir: ud, log: { appendLine() {} }, profileOf: () => 'Acme', allowAllExistingTabs: () => false, connection: fake.connection });
		const err = await host.openTab('about:blank', { makeActive: true, beside: false, clientId: 'a' }).then(() => 'opened', e => e.message);
		eq(`tab ${how}: the call fails, saying what to do`, err, core.PLACEMENT_REFUSED);
		eq(`tab ${how}: identification used one hidden chrome://version tab, closed; then the placed tab was closed`,
			[fake.hidden, fake.closed], [[{ url: 'chrome://version', browserContextId: 'CTX-A', hidden: true, background: true }], ['H1', 'N1']]);
		eq(`tab ${how}: identification tried no anchor, and no further anchor was tried after the refusal`, fake.anchorsTried, ['A1']);
		eq(`tab ${how}: the context is still known`, host.boundContext('a'), 'CTX-A');
	}
	{
		const fake = fakeChrome({}, { product: 'Chrome/137.0.7151.55' });
		const host = new core.ProfileHost({ userDataDir: ud, log: { appendLine() {} }, profileOf: () => 'Acme', allowAllExistingTabs: () => false, connection: fake.connection });
		const err = await host.openTab('about:blank', { makeActive: true, beside: false, clientId: 'a' }).then(() => 'opened', e => e.message);
		eq('a Chrome too old for hidden tabs: the call fails, saying to update, and no tab of any kind is opened',
			[err, fake.hidden.length, fake.anchorsTried], [core.chromeTooOldMessage('Chrome/137.0.7151.55'), 0, []]);
	}
	{
		const fake = fakeChrome({}, { hiddenShown: true });
		const host = new core.ProfileHost({ userDataDir: ud, log: { appendLine() {} }, profileOf: () => 'Acme', allowAllExistingTabs: () => false, connection: fake.connection });
		const open = () => host.openTab('about:blank', { makeActive: true, beside: false, clientId: 'a' }).then(() => 'opened', e => e.message);
		const err = await open();
		eq('a hidden tab that has a window: closed at once, the call fails, no anchor is tried', [err, fake.closed, fake.anchorsTried], [core.HIDDEN_IGNORED, ['H1'], []]);
		eq('and identification is not tried again in this Chrome run', [await open(), fake.hidden.length], [core.HIDDEN_IGNORED, 1]);
	}
	fs.rmSync(ud, { recursive: true, force: true });
}

// ---------------------------------------------------------------- anchors that give up, a second context of one profile, with a scripted Chrome
{
	section('ProfileHost: anchors that give up, a second context of one profile (fake Chrome)');
	const core = await loadTogether(`
		export { ProfileHost, openWindowMessage } from './src/chrome-profiles/profile-host';
		export { PipeMux } from './src/standalone/pipe-mux';
		export { Emitter } from './src/platform';
	`);
	const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-anchors-'));
	const localState = cache => fs.writeFileSync(path.join(ud, 'Local State'), JSON.stringify({ profile: { info_cache: cache } }));
	/**
	 * User tabs as given (`{ id, ctx, how, url? }`): `how` is 'ok' (the placement script
	 * opens a tab in the anchor's context), 'refuse' (attaching fails at once) or
	 * 'mute' (attached, but the script never answers). `chrome://version` in a
	 * context names `folders[ctx]`.
	 */
	const fakeChrome = (users, folders) => {
		const messages = new core.Emitter();
		const closes = new core.Emitter();
		const targets = new Map(users.map(u => [u.id, { targetId: u.id, type: 'page', url: u.url ?? `http://x/${u.id}`, title: '', browserContextId: u.ctx }]));
		const how = new Map(users.map(u => [u.id, u.how]));
		const fake = { anchorsTried: [], placed: 0, activated: [], backgroundAsked: [], identified: [] };
		const emit = msg => setImmediate(() => messages.fire(msg));
		const answer = (msg, result) => emit({ id: msg.id, result });
		const pipe = {
			onMessage: messages.event,
			onClose: closes.event,
			send(msg) {
				const p = msg.params ?? {};
				const target = msg.sessionId ? targets.get(msg.sessionId.slice(2)) : undefined;
				switch (msg.method) {
					case 'Target.getTargets': return answer(msg, { targetInfos: [...targets.values()] });
					case 'Browser.getVersion': return answer(msg, { product: 'Chrome/159.0.8154.59' });
					case 'Target.createTarget': {
						if (!p.hidden) return emit({ id: msg.id, error: { message: 'not in this test' } });
						fake.identified.push(p.browserContextId);
						const info = { targetId: `H${fake.identified.length}`, type: 'other', url: p.url, title: '', browserContextId: p.browserContextId };
						targets.set(info.targetId, info);
						return answer(msg, { targetId: info.targetId });
					}
					// An anchor attempt is an attach that goes on to placement (Page.getFrameTree),
					// or one Chrome refuses; a background open's visibility check attaches too.
					case 'Target.attachToTarget':
						if (how.get(p.targetId) === 'refuse') {
							fake.anchorsTried.push(p.targetId);
							return emit({ id: msg.id, error: { message: 'No target with given id found' } });
						}
						return answer(msg, { sessionId: `S-${p.targetId}` });
					case 'Page.getFrameTree':
						if (target && how.has(target.targetId)) fake.anchorsTried.push(target.targetId);
						return answer(msg, { frameTree: { frame: { id: 'F' } } });
					case 'Page.createIsolatedWorld': return answer(msg, { executionContextId: 7 });
					case 'Runtime.evaluate': {
						if (p.expression.includes('profile_path')) return answer(msg, { result: { value: `C:\\ud\\${folders[target.browserContextId]}` } });
						const nonce = /about:blank#(bbm-[0-9a-f]+)/.exec(p.expression)?.[1];
						if (!nonce) return answer(msg, {});
						fake.backgroundAsked.push(/if \(true\)/.test(p.expression));
						if (how.get(target.targetId) === 'mute') return undefined;
						const info = {
							targetId: `P${++fake.placed}`, type: 'page', url: `about:blank#${nonce}`, title: '', openerId: target.targetId,
							canAccessOpener: false, browserContextId: target.browserContextId,
						};
						targets.set(info.targetId, info);
						emit({ method: 'Target.targetCreated', params: { targetInfo: info } });
						return answer(msg, { result: { value: 'behind' } });
					}
					case 'Target.closeTarget':
						targets.delete(p.targetId);
						answer(msg, { success: true });
						return emit({ method: 'Target.targetDestroyed', params: { targetId: p.targetId } });
					case 'Browser.getWindowForTarget':
						if (p.targetId.startsWith('H')) return emit({ id: msg.id, error: { message: 'Browser window not found' } });
						return answer(msg, { windowId: 1 });
					case 'Target.activateTarget': fake.activated.push(p.targetId); return answer(msg, {});
					default: return answer(msg, {});
				}
			},
		};
		const mux = new core.PipeMux(pipe);
		fake.connection = {
			state: 'connected', browserKey: '/devtools/browser/fake',
			ensure: async () => mux, close: async () => undefined, onClosed: () => ({ dispose() {} }),
		};
		return fake;
	};
	const hostOn = (fake, profiles) => new core.ProfileHost({ userDataDir: ud, log: { appendLine() {} }, profileOf: id => profiles[id], allowAllExistingTabs: () => false, connection: fake.connection });
	const open = (host, clientId) => host.openTab('about:blank', { makeActive: true, beside: false, clientId }).then(t => t.targetId, e => e.message);

	// M4: an anchor that gave up is tried last for the rest of the connection, and one call gives up on at most two.
	localState({ 'Profile 1': { name: 'Acme' } });
	{
		const fake = fakeChrome([{ id: 'A1', ctx: 'CTX-A', how: 'refuse' }, { id: 'A2', ctx: 'CTX-A', how: 'mute' }, { id: 'A3', ctx: 'CTX-A', how: 'ok' }], { 'CTX-A': 'Profile 1' });
		const host = hostOn(fake, { a: 'Acme' });
		const t0 = Date.now();
		const first = await open(host, 'a');
		eq('two anchors give up: the call stops there, saying what to do', [first, fake.anchorsTried], [core.openWindowMessage('Acme'), ['A1', 'A2']]);
		eq('and well inside the request timeout', Date.now() - t0 < 8000, true);
		fake.anchorsTried.length = 0;
		const t1 = Date.now();
		const second = await open(host, 'a');
		eq('the next call tries the anchors that gave up last: the open comes from A3',
			[typeof second === 'string' && second.startsWith('P'), fake.anchorsTried], [true, ['A3']]);
		eq('identification needed no anchor: one hidden tab, in the first call only', fake.identified, ['CTX-A']);
		eq('and is quick', Date.now() - t1 < 2000, true);
	}

	// A profile whose window holds only a New Tab page has no anchor: the message says a web page is needed, not just "open the window".
	localState({ 'Profile 23': { name: 'Initech' } });
	{
		const fake = fakeChrome([{ id: 'N1', ctx: 'CTX-D', how: 'ok', url: 'chrome://new-tab-page/' }], { 'CTX-D': 'Profile 23' });
		const host = hostOn(fake, { a: 'Initech' });
		eq('only a New Tab page: identified without it, no anchor is tried, and the message asks for a web page in that window',
			[await open(host, 'a'), fake.anchorsTried, host.boundContext('a')],
			['Open the Initech window in Chrome with a web page loaded in it (a New Tab page is not enough) and click into it, then ask again.', [], 'CTX-D']);
	}

	// Without `show`, an open (makeActive or not) asks the anchor for a background tab, so whichever tab is in front stays there: nothing is activated.
	localState({ 'Profile 1': { name: 'Acme' } });
	{
		const fake = fakeChrome([{ id: 'A1', ctx: 'CTX-A', how: 'ok' }, { id: 'V1', ctx: 'CTX-A', how: 'ok' }], { 'CTX-A': 'Profile 1' });
		const host = hostOn(fake, { a: 'Acme' });
		await open(host, 'a');
		fake.activated.length = 0;
		fake.backgroundAsked.length = 0;
		const placed = await open(host, 'a');
		eq('a background open asks for a background tab and activates nothing', [placed.startsWith('P'), fake.backgroundAsked, fake.activated], [true, [true], []]);
		fake.activated.length = 0;
		fake.backgroundAsked.length = 0;
		const front = await host.openTab('about:blank', { makeActive: false, beside: false, clientId: 'a', show: true });
		eq('a foreground open uses window.open and activates only the new tab', [fake.backgroundAsked, fake.activated], [[false], [front.targetId]]);
	}

	// M6: a second context of a profile (its incognito window) never takes over the profile's known context.
	localState({ 'Profile 1': { name: 'Acme' }, 'Profile 2': { name: 'Globex' } });
	{
		const fake = fakeChrome([{ id: 'A1', ctx: 'CTX-A', how: 'ok' }, { id: 'I1', ctx: 'CTX-I', how: 'ok' }], { 'CTX-A': 'Profile 1', 'CTX-I': 'Profile 1' });
		const host = hostOn(fake, { a: 'Acme', b: 'Globex' });
		await open(host, 'a');
		eq('a\'s profile is the context identified first', host.boundContext('a'), 'CTX-A');
		eq('a profile that is not open: identification reaches the incognito context and fails', await open(host, 'b'), core.openWindowMessage('Globex'));
		eq('the incognito context did not take over a\'s profile', host.boundContext('a'), 'CTX-A');
		const placedBefore = fake.placed;
		fake.anchorsTried.length = 0;
		eq('a\'s next tab opens from its own context', [await open(host, 'a').then(id => id.startsWith('P')), fake.anchorsTried.every(id => id !== 'I1')], [true, true]);
		await open(host, 'b');
		eq('the incognito context is not identified again, nor used as an anchor',
			[fake.identified.filter(c => c === 'CTX-I').length, fake.anchorsTried.filter(id => id === 'I1').length], [1, 0]);
		eq('one placement for a\'s tab, none for b', fake.placed - placedBefore, 1);
	}

	// M5: two profiles with the same name, in the helper too.
	localState({ 'Profile 1': { name: 'Acme' }, 'Profile 2': { name: 'Acme' } });
	{
		const fake = fakeChrome([{ id: 'A1', ctx: 'CTX-A', how: 'ok' }], { 'CTX-A': 'Profile 1' });
		const host = hostOn(fake, { a: 'Acme' });
		eq('a name two profiles share: the call fails, saying what to do', await open(host, 'a'),
			"Chrome has more than one profile named 'Acme'. Rename one of them in Chrome, then ask again.");
	}
	fs.rmSync(ud, { recursive: true, force: true });
}

// ---------------------------------------------------------------- scope, gate and restore through a real browser
{
	section('core scope and gate over HTTP (live)');
	const { findBrowser } = await load('src/standalone/browser-path.ts');
	const found = findBrowser(process.env, process.platform, fs.existsSync, process.env.LOCALAPPDATA);
	if (!found) {
		console.log('  SKIP core scope and gate: no Chrome/Edge found');
	} else {
		const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-core-'));
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-core-home-'));
		const logs = [];
		const log = { appendLine: l => logs.push(l) };
		// A page that logs to the console, so another client's tab has logs a leak would show.
		const pages = http.createServer((req, res) => {
			res.setHeader('Content-Type', 'text/html');
			res.end(`<title>${req.url}</title><script>console.log('from ${req.url}')</script>`);
		});
		await new Promise(resolve => pages.listen(0, '127.0.0.1', resolve));
		const base = `http://127.0.0.1:${pages.address().port}`;
		let host;
		let cdp;
		let server;
		try {
			const core = await loadTogether(`
				export { BridgeServer } from './src/http-server';
				export { CDPManager } from './src/cdp';
				export { setSettings, setTabHost } from './src/platform';
				export { ChromeHost } from './src/standalone/chrome-host';
				export { socketPathFor, ensureSocketsDir } from './src/socket-path';
			`);
			host = new core.ChromeHost({ profileDir: profile, executable: found.path, log, headless: true });
			core.setSettings({ tabIndicator: () => 'number', tabIndicatorMarker: () => '●', allowAllExistingTabs: () => false });
			core.setTabHost(host);
			cdp = new core.CDPManager(log);
			host.onTabCreated(t => { cdp.adoptBrowserTab(t).catch(() => undefined); });
			host.onTabClosed(t => cdp.untrackBrowserTab(t));
			host.onTabChanged(t => cdp.notifyBrowserTabState(t));
			cdp.setTabScope((tab, clientId) => cdp.clients.owner(tab.tabId) === clientId);
			server = new core.BridgeServer(cdp, log);
			await core.ensureSocketsDir(home);
			const socketPath = core.socketPathFor(`core-${process.pid}`, home);
			await server.startOnSocket(socketPath);
			const call = (client, method, urlPath, body, headers = {}) => request(socketPath, method, urlPath, body, { 'X-Bridge-Client': client, ...headers });
			const get = (client, urlPath) => call(client, 'GET', urlPath);
			await host.ensureRunning();

			const ta = (await call('a', 'POST', '/tab/open', { url: 'about:blank' })).data?.tabId;
			const tb = (await call('b', 'POST', '/tab/open', { url: `${base}/b` })).data?.tabId;
			eq('b\'s tab has console and network entries of its own',
				await waitFor(() => cdp.consoleForTab(tb).length > 0 && cdp.networkForTab(tb).length > 0, 5000), true);

			const swapId = (req, id) => JSON.parse(JSON.stringify(req).replaceAll(tb, id));
			const normaliseId = answer => JSON.parse(JSON.stringify(answer).replace(/tab-[0-9a-f]{8}/g, 'tab-<id>'));
			eq('a lists only its tab', (await get('a', '/tabs')).data.map(t => t.tabId), [ta]);
			for (const [what, req] of [
				['url', ['GET', `/url?tabId=${tb}`]], ['console', ['GET', `/console?tabId=${tb}`]],
				['network', ['GET', `/network?tabId=${tb}`]], ['downloads', ['GET', `/downloads?tabId=${tb}`]],
				['eval', ['POST', '/eval', { tabId: tb, expression: '1 + 1' }]],
				['activate', ['POST', `/tab/activate/${tb}`]], ['close', ['POST', `/tab/close/${tb}`]],
				['navigate', ['POST', '/navigate', { tabId: tb, url: 'about:blank' }]],
			]) {
				const theirs = await call('a', ...req);
				const missing = await call('a', ...swapId(req, 'tab-00000000'));
				eq(`${what}: another client's tab answers like a missing one`, normaliseId(theirs), normaliseId(missing));
			}
			await call('a', 'POST', `/network/clear?tabId=${tb}`);
			eq('a cannot clear b\'s network log', cdp.networkForTab(tb).length > 0, true);
			eq('b\'s tab is still open, and b sees only it', (await get('b', '/tabs')).data.map(t => t.tabId), [tb]);
			eq('b\'s tab is still at its page', (await call('b', 'POST', '/eval', { tabId: tb, expression: 'location.pathname' })).data, '/b');
			const statusA = (await get('a', '/status')).data;
			eq('status counts only a\'s tabs', statusA.tabCount, 1);
			eq('status buffers are only a\'s', [statusA.consoleBufferSize, statusA.networkBufferSize], [0, 0]);
			eq('status names no other client\'s tab', statusA.activeTabId, ta);

			// gate refusing everything but its exempt paths
			server.setClientGate(async r => r.profile === 'P' ? undefined : 'wrong profile');
			eq('gated', (await call('a', 'GET', '/tabs')).error, 'wrong profile');
			eq('profile header passes', (await call('a', 'GET', '/tabs', undefined, { 'X-Bridge-Profile': 'P' })).ok, true);
			eq('/status is never gated', (await call('a', 'GET', '/status')).ok, true);

			// restore and floor (cdp directly)
			const snap = cdp.snapshotOwned();
			eq('snapshot names target, number and owner',
				snap.map(s => [s.tabId === ta || s.tabId === tb, typeof s.targetId, s.number !== null, s.clientId]).sort(),
				[[true, 'string', true, 'a'], [true, 'string', true, 'b']]);
			eq('snapshot marks each client\'s own active tab', snap.filter(s => s.active).map(s => s.tabId).sort(), [ta, tb].sort());
			const before = cdp.list('a')[0];
			const underlying = cdp.getTab(ta).browserTab;
			cdp.untrackBrowserTab(underlying);
			eq('untracked: a has no tab, and no active tab', [cdp.list('a').length, cdp.clients.activeTabId('a')], [0, null]);
			await cdp.adoptBrowserTab(underlying, snap.find(s => s.tabId === ta)?.active === true, true, 'a', { tabId: ta, number: before.number });
			eq('restore keeps id, number and owner', [cdp.list('a').map(t => [t.tabId, t.number]), cdp.clients.owner(ta)], [[[ta, before.number]], 'a']);
			eq('and it is a\'s active tab again, as before the disconnect', cdp.clients.activeTabId('a'), ta);
			eq('the restored tab drives', (await call('a', 'POST', '/eval', { tabId: ta, expression: '6 * 7' }, { 'X-Bridge-Profile': 'P' })).data, 42);
			cdp.setNumberFloor(10);
			eq('a new tab numbers above the floor', (await cdp.openTab('about:blank', true, false, 'c')).displayNumber, 11);

			// M8: on a scoped bridge, "no tab yet" and "connected" are the requesting client's own, not the bridge's.
			const asD = { 'X-Bridge-Profile': 'P' };
			const readD = await call('d', 'GET', '/url', undefined, asD);
			eq('a read from a client with no tab in its scope: no attached page, whatever other clients have', [readD.ok, readD.reason], [false, 'no_attached_page']);
			const ensured = [];
			server.setEnsureBrowser(async (_url, clientId) => { ensured.push(clientId); await cdp.openTab('about:blank', true, false, clientId); });
			const navD = await call('d', 'POST', '/navigate', { url: `${base}/d` }, asD);
			eq('a client\'s first navigate reaches ensureBrowser, whatever other clients have', [navD.ok, ensured], [true, ['d']]);
		} catch (err) {
			failures++;
			console.log(`  FAIL core scope live: ${err.stack ?? err}\n    ${logs.slice(-8).join('\n    ')}`);
		} finally {
			if (server) await server.stop();
			if (cdp) await cdp.dispose();
			const pid = host?.browserPid ?? null;
			try { await host?.shutdown(); } catch (err) { console.log(`  shutdown failed: ${err.message}`); }
			// Only if shutdown did not see it exit: an exited pid may already belong to someone else.
			if (host?.running && pid !== null && pid > 0) { try { process.kill(pid); } catch { /* already gone */ } }
			pages.closeAllConnections?.();
			await new Promise(resolve => pages.close(resolve));
			await sleep(500);
			for (const dir of [profile, home]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
		}
	}
}

// ---------------------------------------------------------------- the profile tab host, against a real two-profile browser
{
	section('ProfileHost (live, temp Chrome with two profiles)');
	const fx = await launchProfileChrome('ProfileHost');
	if (fx) {
		const logs = [];
		const log = { appendLine: l => logs.push(l) };
		let cdp;
		let host;
		try {
			const core = await loadTogether(`
				export { CDPManager } from './src/cdp';
				export { setSettings, setTabHost } from './src/platform';
				export { ProfileHost, ANCHOR_TIMEOUT_MS, openWindowMessage, clickIntoMessage } from './src/chrome-profiles/profile-host';
				export { PLACEMENT_TIMEOUT_MS } from './src/standalone/placement';
				export { chromeRunning, profileFolderFromPath, readProfiles } from './src/chrome-profiles/chrome-data';
			`);
			const { name1, name2, base } = fx;
			const profiles = { a: name1, b: name2, c: 'Nobody', d: 'Closed Co' };
			// Wired as the profiles helper wires it.
			let allowAll = false;
			host = new core.ProfileHost({ userDataDir: fx.dir, log, profileOf: id => profiles[id], allowAllExistingTabs: () => allowAll });
			core.setSettings({ tabIndicator: () => 'number', tabIndicatorMarker: () => '●', allowAllExistingTabs: () => false });
			core.setTabHost(host);
			cdp = new core.CDPManager(log);
			const created = [];
			host.onTabCreated(t => { created.push(t); cdp.adoptBrowserTab(t).catch(() => undefined); });
			host.onTabClosed(t => cdp.untrackBrowserTab(t));
			host.onTabChanged(t => cdp.notifyBrowserTabState(t));
			cdp.setTabScope((tab, id) => { const ctx = host.boundContext(id); return ctx !== undefined && host.contextOf(tab.browserTab) === ctx; });

			const ctx1 = await fx.contextAt('/p1');
			const ctx2 = await fx.contextAt('/p2');
			const targetOf = tab => tab.browserTab.targetId;
			const windowOf = async targetId => (await fx.send('Browser.getWindowForTarget', { targetId })).windowId;
			const userTabIn = async (context, pathname) => (await fx.pagesIn(context)).find(t => t.url === `${base}${pathname}`);
			const pageCountIn = async folder => (await fx.pagesIn(folder === 'Profile 1' ? ctx1 : ctx2)).length;
			/** The profile folder of a tab's context (see the fixture's `folderOf`), once the host has seen the probe tab go. */
			const profileFolderOf = tab => fx.folderOf(targetOf(tab), id => waitFor(() => !host.hasTarget(id), 5000));

			eq('chromeRunning sees the test Chrome', core.chromeRunning(fx.dir, process.platform), true);
			const p2Before = await pageCountIn('Profile 2');
			const p1Before = await pageCountIn('Profile 1');
			// Never a flash: a profile that is not Chrome's current one is not looked into at all.
			await fx.focus('/p2');
			const notCurrent = await host.prepareClient('a').then(() => 'identified', e => e.message);
			eq('a profile that is not current: the call asks to click into its window', notCurrent, core.clickIntoMessage(name1));
			eq('and no tab was opened in either profile', [await pageCountIn('Profile 1'), await pageCountIn('Profile 2')], [p1Before, p2Before]);
			await host.prepareClient('b');
			eq('the current profile is identified, with no tab in sight', [host.boundContext('b'), await pageCountIn('Profile 1'), await pageCountIn('Profile 2')], [ctx2, p1Before, p2Before]);
			await fx.focus('/p1');
			await host.prepareClient('a');
			eq('after the user clicks into a\'s window, a\'s profile is identified too', host.boundContext('a'), ctx1);
			const [ta, tb] = await Promise.all([cdp.openTab('about:blank', true, false, 'a'), cdp.openTab('about:blank', true, false, 'b')]);
			eq('concurrent opens land in their own profiles', [await profileFolderOf(ta), await profileFolderOf(tb)], ['Profile 1', 'Profile 2']);
			eq('a\'s context is known and differs from b\'s', [!!host.boundContext('a'), host.boundContext('a') !== host.boundContext('b')], [true, true]);
			eq('the bound contexts are the profiles\' own', [host.boundContext('a'), host.boundContext('b')], [ctx1, ctx2]);
			eq('a placed tab is a tab of its anchor\'s window', await windowOf(targetOf(ta)) === await windowOf((await userTabIn(ctx1, '/p1')).targetId), true);
			eq('placed tabs are not announced', created.length, 0);
			eq('user tabs are not counted as the agent\'s', host.userTabCount('a'), 1);
			eq('the scope shows each client only its own tab', [cdp.list('a').map(t => t.tabId), cdp.list('b').map(t => t.tabId)], [[ta.tabId], [tb.tabId]]);

			// I1: download settings never reach Chrome's default context (another profile's, possibly the user's own downloads).
			const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-dl-'));
			try {
				const browserCalls = [];
				for (const tab of [ta, tb]) {
					const send = tab.send.bind(tab);
					tab.send = (method, params, opts) => {
						if (method === 'Browser.setDownloadBehavior') browserCalls.push({ tab: tab.tabId, browserContextId: params?.browserContextId });
						return send(method, params, opts);
					};
				}
				for (const behavior of ['allow', 'allowAndName', 'deny', 'default', 'allow']) {
					await ta.setDownloadBehavior(downloads, behavior);
					await tb.setDownloadBehavior(downloads, behavior);
				}
				eq('download settings: every browser-level call names the tab\'s own profile context',
					[browserCalls.length, browserCalls.every(c => c.browserContextId === (c.tab === ta.tabId ? ctx1 : ctx2))], [10, true]);
				const download = (tab, name) => tab.send('Runtime.evaluate', {
					expression: `(() => { const l = document.createElement('a'); l.href = 'data:text/plain,hi'; l.download = '${name}'; document.body.appendChild(l); l.click(); })()`,
					userGesture: true,
				});
				const downloaded = tab => cdp.downloadsForTab(tab.tabId).map(d => d.suggestedFilename);
				await download(ta, 'from-a.txt');
				await download(tb, 'from-b.txt');
				eq('download capture: each profile\'s tab records its own download',
					[await waitFor(() => downloaded(ta).includes('from-a.txt'), 5000), await waitFor(() => downloaded(tb).includes('from-b.txt'), 5000)], [true, true]);
				eq('download capture: the files land where asked',
					await waitFor(() => ['from-a.txt', 'from-b.txt'].every(f => fs.existsSync(path.join(downloads, f))), 5000), true);
				for (const tab of [ta, tb]) await tab.setDownloadBehavior('', 'default');
			} finally {
				fs.rmSync(downloads, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
			}

			// busy anchor: make the only user tab in Profile 1 /busy, close a's tab, open again
			const p1 = await userTabIn(ctx1, '/p1');
			const s1 = (await fx.send('Target.attachToTarget', { targetId: p1.targetId, flatten: true })).sessionId;
			await fx.send('Page.navigate', { url: `${base}/busy` }, s1).catch(() => undefined);
			await fx.send('Target.detachFromTarget', { sessionId: s1 }).catch(() => undefined);
			await sleep(500);
			const taTarget = targetOf(ta);
			await cdp.closeTab(ta.tabId, 'a');
			await waitFor(() => !host.hasTarget(taTarget), 5000);
			const t0 = Date.now();
			const err = await cdp.openTab('about:blank', true, false, 'a').then(() => 'opened', e => e.message);
			const took = Date.now() - t0;
			eq('an unresponsive anchor fails within its budget with the open-window message',
				[err, took < core.ANCHOR_TIMEOUT_MS + core.PLACEMENT_TIMEOUT_MS + 1500], [core.openWindowMessage(name1), true]);
			// with a second, responsive user tab in Profile 1 the same open succeeds
			await fx.handOff('Profile 1', `${base}/p1b`);
			let p1b;
			for (const deadline = Date.now() + 10000; !p1b && Date.now() < deadline; await sleep(100)) p1b = await userTabIn(ctx1, '/p1b');
			eq('the second Profile 1 tab is up', !!p1b, true);
			const second = await cdp.openTab('about:blank', true, false, 'a');
			eq('the next anchor is tried', await profileFolderOf(second), 'Profile 1');
			// A foreground open (window.open) records its anchor as the opener; a background one (a link click) does not.
			const third = await cdp.openTab('about:blank', true, false, 'a', true);
			eq('the client\'s own placed tab is the first anchor', third.browserTab.openerId, targetOf(second));
			eq('a tab placed from a placed tab is not announced either', created.length, 0);
			const thirdTarget = targetOf(third);
			await cdp.closeTab(third.tabId, 'a');
			await waitFor(() => !host.hasTarget(thirdTarget), 5000);
			eq('identification left no extra tab behind', await pageCountIn('Profile 2'), p2Before + 1);

			// A background open whose anchor (the client's own tab) is hidden leaves the user's tab in front.
			const visibilityOf = async targetId => {
				const { sessionId } = await fx.send('Target.attachToTarget', { targetId, flatten: true });
				try { return (await fx.send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }, sessionId)).result.value; }
				finally { await fx.send('Target.detachFromTarget', { sessionId }).catch(() => undefined); }
			};
			const settles = async (targetId, want) => {
				for (const deadline = Date.now() + 3000; Date.now() < deadline; await sleep(100)) if (await visibilityOf(targetId) === want) return want;
				return visibilityOf(targetId);
			};
			await fx.send('Target.activateTarget', { targetId: p1b.targetId });
			eq('the user\'s tab is in front before the background open', await settles(p1b.targetId, 'visible'), 'visible');
			const fourth = await cdp.openTab('about:blank', true, false, 'a');
			// A tab the bridge keeps drawn says it is visible wherever it is: let go of it before asking.
			await fourth.stopDrawing();
			eq('a background open from a hidden anchor leaves the user\'s tab in front',
				[await windowOf(targetOf(fourth)) === await windowOf(p1b.targetId), await settles(p1b.targetId, 'visible'), await settles(targetOf(fourth), 'hidden')],
				[true, 'visible', 'hidden']);
			const fourthTarget = targetOf(fourth);
			await cdp.closeTab(fourth.tabId, 'a');
			await waitFor(() => !host.hasTarget(fourthTarget), 5000);

			eq('a profile Chrome does not have',
				await host.openTab('about:blank', { makeActive: true, beside: false, clientId: 'c' }).then(() => 'opened', e => e.message),
				"Chrome has no profile named 'Nobody'.");
			if (core.readProfiles(fx.dir).some(p => p.folder === 'Profile 3' && p.name === 'Closed Co')) {
				// M6: an incognito window of Profile 1 is a context of its own, whose chrome://version names Profile 1 too.
				await fx.handOff('Profile 1', `${base}/inc`, ['--incognito']);
				let inc;
				for (const deadline = Date.now() + 10000; !inc && Date.now() < deadline; await sleep(100)) inc = (await fx.pages()).find(t => t.url === `${base}/inc`);
				eq('the incognito window is a context of its own', !!inc && inc.browserContextId !== ctx1 && inc.browserContextId !== ctx2, true);
				// Chrome opens no hidden tab in an incognito window, even one in front: it is never looked into, so it
				// can never pass for the profile's own. A profile that is not open could be behind it: the call asks to click into it.
				await fx.focus('/inc');
				eq('a profile that is not open, with an incognito window in front: the call asks to open or click into it',
					await host.openTab('about:blank', { makeActive: true, beside: false, clientId: 'd' }).then(() => 'opened', e => e.message),
					core.clickIntoMessage('Closed Co'));
				eq('the incognito window did not take over a\'s profile', host.boundContext('a'), ctx1);
				const afterInc = await cdp.openTab('about:blank', false, false, 'a');
				eq('a\'s next tab opens in the profile\'s own window, not the incognito one', host.contextOf(afterInc.browserTab), ctx1);
				const afterIncTarget = targetOf(afterInc);
				await cdp.closeTab(afterInc.tabId, 'a');
				await waitFor(() => !host.hasTarget(afterIncTarget), 5000);
				if (inc) await fx.send('Target.closeTarget', { targetId: inc.targetId }).catch(() => undefined);
			} else {
				console.log('  SKIP a profile that is not open: Local State no longer lists Profile 3');
			}
			eq('no client id', await host.openTab('about:blank', { makeActive: true, beside: false }).then(() => 'opened', e => e.message),
				'A Chrome profile session needs a client id.');
			eq('a client with no profile', await host.openTab('about:blank', { makeActive: true, beside: false, clientId: 'z' }).then(() => 'opened', e => e.message),
				'This session is not bound to a Chrome profile.');

			// allowAllExistingTabs: the user's tabs in the bound context only, each once.
			allowAll = true;
			await host.prepareClient('b');
			eq('prepareClient announces the user\'s tabs in b\'s profile only', created.map(t => [host.contextOf(t) === ctx2, t.url]), [[true, `${base}/p2`]]);
			await host.prepareClient('b');
			eq('each once', created.length, 1);
			allowAll = false;

			// Idle disconnect, as the profiles helper does it: untrack, disconnect, reconnect, restore.
			let drops = 0;
			host.onDisconnected(() => { drops++; });
			const secondTarget = targetOf(second);
			const secondUnderlying = second.browserTab;
			const secondNumber = cdp.list('a').find(t => t.tabId === second.tabId)?.number;
			for (const t of cdp.list()) cdp.untrackBrowserTab(cdp.getTab(t.tabId).browserTab);
			const before = created.length;
			await host.disconnect();
			eq('disconnect: disconnected, nothing announced or dropped', [host.connection, host.hasTarget(secondTarget), drops], ['disconnected', false, 0]);
			eq('a tab of a closed connection never reconnects', await secondUnderlying.startCDPSession().then(() => 'session', e => e.message), `Tab ${secondTarget} is closed`);
			await host.ensureConnected();
			eq('reconnected to the same Chrome: contexts still known', [host.connection, host.boundContext('a'), host.boundContext('b')], ['connected', ctx1, ctx2]);
			const [restored] = host.restoreOwned([secondTarget, 'no-such-target']);
			eq('restoreOwned returns the tabs still there', [restored?.targetId, host.contextOf(restored)], [secondTarget, ctx1]);
			const back = await cdp.adoptBrowserTab(restored, false, true, 'a', { tabId: second.tabId, number: secondNumber });
			eq('the restored tab drives again', await back.send('Runtime.evaluate', { expression: '6 * 7', returnByValue: true }).then(r => r.result.value), 42);
			eq('restoring announced nothing', created.length, before);
			eq('a restored tab is not a user tab', host.userTabCount('a'), 2);

			// Finding 3 of the spec, recorded rather than asserted: which contexts accept createTarget here.
			for (const [folder, context] of [['Profile 1', ctx1], ['Profile 2', ctx2]]) {
				const r = await fx.send('Target.createTarget', { url: 'about:blank', browserContextId: context, background: true })
					.then(x => x, e => ({ error: e.message }));
				console.log(`  finding 3: Target.createTarget in ${folder}'s context: ${r.targetId ? 'succeeds' : `fails (${r.error.replace(/[0-9A-F]{32}/, '<id>')})`}`);
				if (r.targetId) await fx.send('Target.closeTarget', { targetId: r.targetId }).catch(() => undefined);
			}

			// Chrome quits: a drop.
			const closedTabs = [];
			host.onTabClosed(t => closedTabs.push(t));
			await fx.kill();
			eq('Chrome quitting is a drop', await waitFor(() => drops === 1, 5000), true);
			eq('the registry is cleared and every tab reported closed', [host.hasTarget(secondTarget), closedTabs.includes(restored), host.connection], [false, true, 'disconnected']);
			eq('the manager no longer tracks the tab', await waitFor(() => !cdp.getTab(second.tabId), 5000), true);
			eq('a call now says Chrome is not running', await cdp.openTab('about:blank', true, false, 'a').then(() => 'opened', e => e.message),
				'Chrome is not running. Open Chrome and the client\'s profile window, then ask again.');
		} catch (err) {
			failures++;
			console.log(`  FAIL ProfileHost live: ${err.stack ?? err}\n    ${logs.slice(-10).join('\n    ')}`);
		} finally {
			if (cdp) await cdp.dispose();
			if (host) await host.disconnect().catch(() => undefined);
			await fx.stop();
		}
	}
}

// ---------------------------------------------------------------- the profiles helper process, against a real two-profile browser
{
	section('agent tabs behind, minimized and zoomed, with a frame from another site (live)');
	const fx = await launchProfileChrome('hidden and zoomed tabs', { zoom: 1.1, scale: 1.5 });
	if (fx) {
		const logs = [];
		const log = { appendLine: l => logs.push(l) };
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-hidden-home-'));
		let cdp;
		let host;
		let server;
		try {
			const core = await loadTogether(`
				export { BridgeServer } from './src/http-server';
				export { CDPManager } from './src/cdp';
				export { decodePng } from './src/png';
				export { setSettings, setTabHost } from './src/platform';
				export { ProfileHost } from './src/chrome-profiles/profile-host';
				export { socketPathFor, ensureSocketsDir } from './src/socket-path';
			`);
			host = new core.ProfileHost({ userDataDir: fx.dir, log, profileOf: () => fx.name1, allowAllExistingTabs: () => false });
			core.setSettings({ tabIndicator: () => 'number', tabIndicatorMarker: () => '●', allowAllExistingTabs: () => false });
			core.setTabHost(host);
			cdp = new core.CDPManager(log);
			host.onTabClosed(t => cdp.untrackBrowserTab(t));
			server = new core.BridgeServer(cdp, log);
			await core.ensureSocketsDir(home);
			const socketPath = core.socketPathFor(`hidden-${process.pid}`, home);
			await server.startOnSocket(socketPath);
			await fx.focus('/p1');
			await host.prepareClient('a');
			const tab = await cdp.openTab(`${fx.base}/framed`, true, false, 'a');
			const call = (method, urlPath, body) => request(socketPath, method, urlPath, body, { 'X-Bridge-Client': 'a' });
			const page = async expression => (await call('POST', '/eval', { tabId: tab.tabId, expression })).data;
			/** Send one call; what it answered, whether that took under 5 s, and the first event of `type` the frame then reports. */
			const act = async (type, urlPath, body) => {
				await page('got.length = 0');
				const t0 = Date.now();
				const answer = await call('POST', urlPath, { tabId: tab.tabId, ...body });
				const quick = Date.now() - t0 < 5000;
				let event;
				for (const deadline = Date.now() + 3000; !event && Date.now() < deadline; await sleep(50)) event = await page(`got.find(m => m.type === ${JSON.stringify(type)})`);
				return { error: answer.error, quick, event, data: answer.data };
			};
			const png = async () => {
				const t0 = Date.now();
				const shot = await call('GET', `/screenshot?tabId=${tab.tabId}`);
				if (!shot.ok) return shot.error ?? shot;
				const bytes = Buffer.from(shot.data, 'base64');
				return { quick: Date.now() - t0 < 5000, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
			};
			for (const deadline = Date.now() + 5000; !(await page('got.length')) && Date.now() < deadline;) await sleep(100);
			const natural = await page('({ w: innerWidth, dpr: devicePixelRatio })');
			const display = natural.dpr / 1.1;

			const sized = await call('POST', '/emulate', { tabId: tab.tabId, width: 1280, height: 900 });
			eq('zoomed to 110%: the size asked for, at the display\'s own scale', [sized.data?.width, await page('innerWidth'), sized.data?.zoom?.toFixed(2), sized.data?.deviceScaleFactor?.toFixed(2), sized.data?.note],
				[1280, 1280, '1.10', natural.dpr.toFixed(2), undefined]);
			const right = await act('click', '/click', { x: 1150, y: 80 });
			eq('the frame is as wide as its box, and a click at its right edge hits the button there', [right.error, right.event?.width, right.event?.id], [undefined, 1180, 'r']);
			const other = await call('POST', '/emulate', { tabId: tab.tabId, width: 1280, height: 900, deviceScaleFactor: display === 2 ? 3 : 2 });
			eq('another scale on a page with such a frame: says what it does to the frame', [other.ok, /frame from another site/.test(other.data?.note ?? '')], [true, true]);
			await call('POST', '/emulate', { tabId: tab.tabId, reset: true });

			const ctrl = await act('wheel', '/scroll', { x: 100, y: 200, deltaY: 100, modifiers: ['Control'] });
			await sleep(300);
			eq('Ctrl+wheel reaches the frame with Ctrl held, and does not zoom the browser', [ctrl.error, ctrl.event?.ctrl, await page('devicePixelRatio')], [undefined, true, natural.dpr]);
			const plain = await act('wheel', '/scroll', { x: 100, y: 200, deltaY: 100 });
			eq('without modifiers no key is held', [plain.error, plain.event?.ctrl], [undefined, false]);
			eq('modifiers without a point are refused', /modifiers go with x and y/.test((await call('POST', '/scroll', { tabId: tab.tabId, deltaY: 1, modifiers: ['Control'] })).error ?? ''), true);

			// This page paints no text of its own, so Chrome throws input away for its first half second.
			await call('POST', '/navigate', { tabId: tab.tabId, url: `${fx.base}/framed` });
			const early = await call('POST', '/click', { tabId: tab.tabId, x: 50, y: 30 });
			await sleep(200);
			eq('a click sent straight after a navigation is not lost', [early.ok, await page('got.some(m => m.type === "top")')], [true, true]);

			// Aiming: what a screenshot shows at x, y is what a click at x, y hits, whatever the zoom and the display's scale.
			const shoot = async (query = '') => {
				const shot = await call('GET', `/screenshot?tabId=${tab.tabId}${query}`);
				if (!shot.ok) throw new Error(`screenshot: ${shot.error}`);
				const image = core.decodePng(Buffer.from(shot.data, 'base64'));
				/** The middle of the pixels of one colour, or null. A display's colour profile shifts them a little. */
				const find = want => {
					let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
					for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
						const o = (y * image.width + x) * image.channels;
						if (want.every((v, i) => (v ? image.data[o + i] > 190 : image.data[o + i] < 70))) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
					}
					return x1 < 0 ? null : [(x0 + x1 + 1) / 2, (y0 + y1 + 1) / 2];
				};
				return { info: shot.image, size: [image.width, image.height], red: find([1, 0, 0]), blue: find([0, 0, 1]) };
			};
			const near = (a, b, by = 1.5) => !!a && a.every((v, i) => Math.abs(v - b[i]) <= by);
			const marks = await call('POST', '/navigate', { tabId: tab.tabId, url: `${fx.base}/marks` });
			await sleep(700);
			const inner = await page('[innerWidth, innerHeight]');
			const seen = await shoot();
			eq('screenshot: as many pixels as the page has CSS px, and the mark where the page has it', [seen.size, near(seen.red, [410, 210]), seen.info?.scale, seen.info?.cssWidth], [inner, true, 1, inner[0]]);
			const device = await shoot('&scale=device');
			eq('scale=device: every pixel of the display, and the ratio with it', [device.size[0] > inner[0] * 1.6, near(device.red.map(v => v / device.info.scale), [410, 210])], [true, true]);
			const whole = await shoot('&fullPage=true');
			eq('fullPage: the whole page, not cut off by the zoom', [near(whole.size, [2000, 3000], 2), near(whole.red, [410, 210], 2), near(whole.blue, [1910, 2910], 2.5), whole.info?.scrollY], [true, true, true, 0]);
			await page('scrollTo(0, 100)');
			await sleep(200);
			eq('scrolled: positions are the viewport\'s', near((await shoot()).red, [410, 110]), true);
			await page('scrollTo(0, 0)');
			const slice = await call('GET', `/screenshot-slice?tabId=${tab.tabId}&slice=0`);
			eq('a slice is sized the same way', slice.data?.image ? [Buffer.from(slice.data.image, 'base64').readUInt32BE(16), slice.data.scale] : slice, [inner[0], 1]);
			const colour = await call('POST', '/pixel', { tabId: tab.tabId, points: [{ x: 410, y: 210 }] });
			eq('pixel: the colour at that place on the page', [colour.data?.samples?.[0]?.r > 190, colour.data?.samples?.[0]?.g < 70], [true, true]);

			// What was hit.
			const hits = async () => page('hits.splice(0)');
			const spot = await call('POST', '/click', { tabId: tab.tabId, x: 480, y: 35 });
			eq('a click at a point says what it hit: the element, the control around it, its text', [spot.data?.at, spot.data?.inside, spot.data?.text, await hits()], ['span', 'button', 'Open preview', ['open']]);
			const wrong = await call('POST', '/click', { tabId: tab.tabId, x: 580, y: 35 });
			eq('so hitting the wrong one shows', [wrong.data?.at, wrong.data?.text, await hits()], ['button', 'Stop live preview', ['stop']]);
			const off = { x: inner[0] + 20, y: 35 };
			const missed = [
				await call('POST', '/click', { tabId: tab.tabId, ...off }),
				await call('POST', '/hover', { tabId: tab.tabId, ...off }),
				await call('POST', '/scroll', { tabId: tab.tabId, ...off, deltaY: 100 }),
				await call('POST', '/drag', { tabId: tab.tabId, from: off, to: { x: 40, y: 300 } }),
				await call('POST', '/click', { tabId: tab.tabId, x: 40, y: -5 }),
			];
			eq('a point outside the visible page is refused, with its size: click, hover, wheel, where a drag starts, above the top',
				[missed.map(r => r.ok === false && r.error.includes(`outside the visible part of the page (${inner.join('×')} CSS px)`)), await hits(), await page('scrollY')], [[true, true, true, true, true], [], 0]);
			const past = await call('POST', '/drag', { tabId: tab.tabId, from: { x: 40, y: 300 }, to: off });
			eq('a drag may still end past the edge', [past.ok, past.data?.dragged], [true, true]);
			const covered = await call('POST', '/click', { tabId: tab.tabId, selector: '#under' });
			eq('a click on a covered element says what got it instead', [covered.data?.covered, covered.data?.at, covered.data?.text], [true, 'div#over', 'Cookie notice']);
			const shadow = await call('POST', '/hover', { tabId: tab.tabId, x: 40, y: 270 });
			eq('inside an open shadow root too', [shadow.data?.at, shadow.data?.text], ['button', 'In shadow']);

			// By nodeId, as the snapshot lists it.
			const snap = async query => (await call('GET', `/snapshot?tabId=${tab.tabId}${query ?? ''}`)).data;
			const tree = await snap();
			const idOf = (name, nth = 0, role = 'button') => tree.nodes.filter(n => n.role === role && n.name === name)[nth]?.nodeId;
			const second = await call('POST', '/click', { tabId: tab.tabId, nodeId: idOf('Edit', 1) });
			eq('click by nodeId: the second of two buttons with one name', [second.error, second.data?.text, second.data?.covered, await hits()], [undefined, 'Edit', false, ['row2']]);
			const far = await call('POST', '/click', { tabId: tab.tabId, nodeId: Number(idOf('Far down')) });
			eq('one below the fold is scrolled to; a number does as well', [far.error, await hits()], [undefined, ['far']]);
			await page('scrollTo(0, 0)');
			const sh = await call('POST', '/click', { tabId: tab.tabId, nodeId: idOf('In shadow') });
			eq('one in a shadow root, which no selector reaches, and it is not taken for covered', [sh.error, sh.data?.covered, await hits()], [undefined, false, ['shadow']]);
			const js = await call('POST', '/click', { tabId: tab.tabId, nodeId: idOf('Under'), script: true });
			eq('script: true takes a nodeId too', [js.error, js.data?.method], [undefined, 'script']);
			const field = await call('POST', '/type', { tabId: tab.tabId, nodeId: idOf('Your name', 0, 'textbox'), text: 'Ann' });
			eq('type by nodeId', [field.error, await page('document.querySelector("input").value')], [undefined, 'Ann']);
			eq('hover, press and drag take one as well', [
				(await call('POST', '/hover', { tabId: tab.tabId, nodeId: idOf('Edit') })).data?.text,
				(await call('POST', '/press', { tabId: tab.tabId, nodeId: idOf('Edit'), key: 'Enter' })).error,
				(await call('POST', '/drag', { tabId: tab.tabId, from: { nodeId: idOf('Edit') }, to: { x: 300, y: 300 } })).error, await hits(),
			], ['Edit', undefined, undefined, ['row1']]);
			const gone = idOf('Edit');
			await page('document.querySelectorAll("button").forEach(b => b.textContent === "Edit" && b.remove())');
			eq('an element that has left the page: says so', /no longer in the page/.test((await call('POST', '/click', { tabId: tab.tabId, nodeId: gone })).error ?? ''), true);
			eq('something that is not a nodeId', /from browser_snapshot/.test((await call('POST', '/click', { tabId: tab.tabId, nodeId: 'abc' })).error ?? ''), true);
			eq('the snapshot names a frame it cannot show', [tree.nodes.some(n => n.name === 'Inside'), /iframe#f/.test(tree.note ?? ''), /not in this snapshot/.test(tree.note ?? '')], [false, true, true]);
			eq('but not for a part of the page without one', (await snap('&selector=label')).note, undefined);

			// Titles, console and network.
			eq('the page\'s own title, without the tab number the user sees', [await page('document.title'), marks.data?.title, await page('document.querySelector("title").textContent')], ['Marks', 'Marks', '(1) Marks']);
			await page('document.title = "Renamed"');
			eq('also after the page renames itself', [await page('document.title'), await page('document.querySelector("title").textContent')], ['Renamed', '(1) Renamed']);
			const logOf = async query => (await call('GET', `/console?tabId=${tab.tabId}${query}`)).data?.filter(e => /Demo warn|plain|broken/.test(e.text));
			eq('console: at a level, and grouped', [(await logOf('&level=error')).map(e => e.text), (await logOf('&level=warning&group=similar')).map(e => [e.text, e.count ?? 1]), (await logOf('&group=exact')).find(e => e.text === 'plain')?.count],
				[['broken'], [['[Demo warn]: row 3', 3], ['broken', 1]], 2]);
			eq('console: a wrong level is refused', /error, warning, info/.test((await call('GET', `/console?tabId=${tab.tabId}&level=loud`)).error ?? ''), true);
			const failedOf = async query => (await call('GET', `/network?tabId=${tab.tabId}${query}`)).data?.map(e => [new URL(e.url).pathname, e.status ?? e.failed]);
			for (const deadline = Date.now() + 5000; !(await failedOf('&failed=true')).some(e => e[0] === '/drop') && Date.now() < deadline;) await sleep(100);
			const failedNow = (await failedOf('&failed=true')).filter(e => e[0] !== '/favicon.ico').sort();
			eq('network: only what failed', [failedNow[0], failedNow[1]?.[0], /^net::/.test(failedNow[1]?.[1] ?? ''), failedNow.length], [['/api', 400], '/drop', true, 2]);
			eq('network: by method and status', [await failedOf('&method=POST'), await failedOf('&status=4xx&filter=/api')], [[['/api', 400]], [['/api', 400]]]);

			// Error pages.
			eq('a 404 with no page says so', (await call('POST', '/navigate', { tabId: tab.tabId, url: `${fx.base}/empty404` })).error, 'Navigation failed: the server answered HTTP 404 Not Found, with no page to show (net::ERR_HTTP_RESPONSE_CODE_FAILURE)');
			const page404 = await call('POST', '/navigate', { tabId: tab.tabId, url: `${fx.base}/page404` });
			eq('one with its own page still opens, with its status', [page404.ok, page404.data?.status], [true, 404]);
			eq('a nodeId from the page before is refused, whatever has that id now', /has since loaded another page/.test((await call('POST', '/click', { tabId: tab.tabId, nodeId: idOf('In shadow') })).error ?? ''), true);
			const opened = await call('POST', '/tab/open', { url: `${fx.base}/page404` });
			eq('tab_open gives the status too', opened.data?.status, 404);
			if (opened.data?.tabId) await call('POST', `/tab/close/${opened.data.tabId}`);
			await call('POST', '/navigate', { tabId: tab.tabId, url: `${fx.base}/framed` });
			await sleep(500);

			const { windowId } = await fx.send('Browser.getWindowForTarget', { targetId: tab.browserTab.targetId });
			const user = (await fx.pages()).find(t => t.url === `${fx.base}/p1`);
			const userSees = async () => {
				const { sessionId } = await fx.send('Target.attachToTarget', { targetId: user.targetId, flatten: true });
				try { return (await fx.send('Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }, sessionId)).result.value; }
				finally { await fx.send('Target.detachFromTarget', { sessionId }).catch(() => undefined); }
			};
			const windowState = async () => (await fx.send('Browser.getWindowBounds', { windowId })).bounds.windowState;
			const works = async where => {
				const click = await act('click', '/click', { x: 100, y: 200 });
				eq(`${where}: a click lands in the frame at once`, [click.error, click.quick, !!click.event], [undefined, true, true]);
				const hover = await act('mousemove', '/hover', { x: 120, y: 220 });
				eq(`${where}: so does a hover`, [hover.error, hover.quick, !!hover.event], [undefined, true, true]);
				const wheel = await act('wheel', '/scroll', { x: 100, y: 200, deltaY: 100 });
				eq(`${where}: and a wheel turn`, [wheel.error, wheel.quick, !!wheel.event], [undefined, true, true]);
				const px = natural.w;
				const first = await png();
				eq(`${where}: a screenshot`, [first.quick, Math.abs(first.width - px) <= 2], [true, true]);
				const phone = await call('POST', '/emulate', { tabId: tab.tabId, width: 390, height: 700, mobile: true });
				const small = await png();
				eq(`${where}: a phone size, and a screenshot of it`, [phone.error, small.quick, small.width === await page('innerWidth')], [undefined, true, true]);
				const tap = await act('touchstart', '/click', { x: 100, y: 200 });
				eq(`${where}: a tap, without bringing the tab forward`, [tap.error, tap.quick, !!tap.event, tap.data?.broughtToFront], [undefined, true, true, undefined]);
				const reset = await call('POST', '/emulate', { tabId: tab.tabId, reset: true });
				await sleep(500);
				eq(`${where}: a reset takes effect there`, [reset.data, await page('innerWidth')], [{ reset: true }, natural.w]);
			};
			await fx.send('Target.activateTarget', { targetId: user.targetId });
			await sleep(1000);
			await works('behind the user\'s tab');
			eq('and the user\'s tab is still the one in front', await userSees(), 'visible');
			await fx.send('Target.activateTarget', { targetId: tab.browserTab.targetId });
			await fx.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
			await sleep(1500);
			if (await windowState() === 'minimized') {
				await works('minimized');
				eq('and the window is still minimized', await windowState(), 'minimized');
			} else {
				console.log('  SKIP minimized window: this desktop does not minimize it');
			}
		} catch (err) {
			failures++;
			console.log(`  FAIL hidden and zoomed tabs live: ${err.stack ?? err}\n    ${logs.slice(-8).join('\n    ')}`);
		} finally {
			if (server) await server.stop();
			if (cdp) await cdp.dispose();
			await host?.shutdown?.();
			await fx.stop();
			fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
		}
	}
}

{
	section('profiles helper process (live)');
	const HELPER = 'dist/helper.mjs';
	const fx = fs.existsSync(HELPER) ? await launchProfileChrome('profiles helper process') : null;
	if (!fs.existsSync(HELPER)) console.log('  SKIP profiles helper process: run npm run compile first');
	if (fx) {
		const { execFile } = await import('child_process');
		const { MESSAGES } = await load('src/chrome-profiles/connection.ts');
		const { chromeRunning } = await load('src/chrome-profiles/chrome-data.ts');
		const { encodeProfileHeader } = await load('src/chrome-profiles/header.ts');
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-helper-'));
		const env = {
			...process.env, BROWSER_MCP_HOME: home, BROWSER_MCP_CHROME_USER_DATA: fx.dir,
			BROWSER_MCP_PROFILES_IDLE_MS: '3000', BROWSER_MCP_EXIT_CHECK_MS: '500', BROWSER_MCP_EXIT_GRACE_MS: '2000',
			BROWSER_MCP_ALLOW_ALL_EXISTING_TABS: '0',
		};
		const helperJson = path.join(home, 'chrome-profiles', 'helper.json');
		const numbersFile = path.join(home, 'chrome-profiles', 'numbers.json');
		const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; } };
		const alive = pid => {
			if (!Number.isInteger(pid) || pid <= 0) return false;
			try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
		};
		const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o?.[k]]));
		/** Helpers this test started; only these are ever stopped or killed. */
		const helpers = [];
		const running = child => child.exitCode === null && child.signalCode === null;
		const startHelper = async () => {
			const child = spawn(process.execPath, [HELPER, '--chrome-profiles'], { env, stdio: 'ignore', windowsHide: true });
			helpers.push(child);
			await waitFor(() => readJson(helperJson)?.pid === child.pid, 10000);
			return { child, info: readJson(helperJson) };
		};
		const stopExit = () => new Promise(resolve => {
			execFile(process.execPath, [HELPER, '--chrome-profiles', '--stop'], { env, timeout: 30000 }, err => resolve(err ? (err.code ?? 'timed out') : 0));
		});
		let socketPath;
		const call = (who, method, urlPath, body) => request(socketPath, method, urlPath, body, {
			...(who.client ? { 'X-Bridge-Client': who.client, 'X-Bridge-Client-Pid': String(process.pid) } : {}),
			...(who.profile ? { 'X-Bridge-Profile': encodeProfileHeader(who.profile) } : {}),
		});
		const helperLog = () => { try { return fs.readFileSync(path.join(home, 'logs', 'chrome-profiles.log'), 'utf-8').trim().split('\n').slice(-12).join('\n    '); } catch { return '(no chrome-profiles.log)'; } };
		const targetAt = async url => (await fx.pages()).find(t => t.url === url)?.targetId;
		try {
			const { name1, name2, base } = fx;
			const A = { client: 'a', profile: name1 };
			const B = { client: 'b', profile: name2 };
			const E = { client: 'e', profile: "Café 'Ops'" };
			const userTargets = (await fx.pages()).map(t => t.targetId);
			const userTabUrls = async () => (await fx.pages()).filter(t => userTargets.includes(t.targetId)).map(t => [t.targetId, t.url]).sort();
			const userTabUrlsBefore = await userTabUrls();

			const first = await startHelper();
			const { info } = first;
			socketPath = info?.socketPath;
			eq('registered without a browser pid', [typeof info?.pid, info ? 'browserPid' in info : null, info?.kind], ['number', false, 'chrome-profiles']);
			eq('the lock names no browser either', 'browserPid' in (readJson(path.join(home, 'chrome-profiles', 'helper.lock')) ?? {}), false);
			eq('it logs to <home>/logs/chrome-profiles.log', fs.existsSync(path.join(home, 'logs', 'chrome-profiles.log')), true);
			eq('status before any call: not connected, no Allow asked', (await call(A, 'GET', '/status')).data?.connection, 'disconnected');
			const lock = await load('src/standalone/lock.ts');
			eq('the probe sees the running profiles helper', await lock.realSystem.probe(socketPath, 'chrome-profile'), 'helper');
			eq('and not as the standalone helper', await lock.realSystem.probe(socketPath), 'absent');

			await fx.focus('/p1'); // the user clicks into a's window: Chrome's current profile
			const navA = await call(A, 'POST', '/navigate', { url: `${base}/p1?agent` });
			const targetA = await targetAt(`${base}/p1?agent`);
			eq('a navigates in its profile', [navA.ok, await fx.folderOf(targetA)], [true, 'Profile 1']);
			eq('b cannot see a\'s tab', (await call(B, 'GET', '/tabs')).data?.length, 0);
			// b has no tab of its own yet, so either way it hears that (M8): a's tab id tells it nothing.
			const theirs = await call(B, 'GET', `/url?tabId=${navA.data?.tabId}`);
			const missing = await call(B, 'GET', '/url?tabId=tab-00000000');
			eq('b cannot read it by id: the same answer as for a tab that does not exist', [theirs.ok, theirs.error, theirs.reason], [false, missing.error, missing.reason]);
			eq('a session cannot switch profile', (await call({ ...A, profile: name2 }, 'GET', '/tabs')).error,
				`This session is bound to the Chrome profile '${name1}' and cannot use '${name2}'. Restart the session to work in another profile.`);
			eq('no profile header: refused', (await call({ client: 'x' }, 'GET', '/tabs')).error, 'This helper serves only MCP sessions bound to a Chrome profile.');
			eq('no client id: refused', (await call({ profile: name1 }, 'GET', '/tabs')).error, 'This helper serves only MCP sessions bound to a Chrome profile.');
			eq('status names profile and connection', pick((await call(A, 'GET', '/status')).data, ['backend', 'profile', 'connection']), { backend: 'chrome-profile', profile: name1, connection: 'connected' });
			// R6: /status is never gated, so without a client id it says nothing about anyone's tabs.
			eq('status with no client id: no tab information',
				pick((await call({}, 'GET', '/status')).data, ['backend', 'profile', 'tabCount', 'activeTabId', 'consoleBufferSize', 'networkBufferSize']),
				{ backend: 'chrome-profile', profile: null, tabCount: 0, activeTabId: null, consoleBufferSize: 0, networkBufferSize: 0 });
			// A non-ASCII, quoted profile name binds and displays exactly.
			eq('a profile named with non-ASCII letters and quotes binds', (await call(E, 'GET', '/tabs')).ok, true);
			eq('and status shows it exactly', (await call(E, 'GET', '/status')).data?.profile, "Café 'Ops'");
			eq('and the refusal names it exactly', (await call({ ...E, profile: name1 }, 'GET', '/tabs')).error,
				`This session is bound to the Chrome profile 'Café 'Ops'' and cannot use '${name1}'. Restart the session to work in another profile.`);
			// b's first tab, while a already has one (the global tab count is not b's).
			await fx.focus('/p2');
			const navB = await call(B, 'POST', '/navigate', { url: `${base}/p2?agent` });
			eq('b\'s first navigate opens b\'s own tab, in b\'s profile', [navB.ok, navB.data?.tabId !== navA.data?.tabId, await fx.folderOf(await targetAt(`${base}/p2?agent`))], [true, true, 'Profile 2']);
			const listA = (await call(A, 'GET', '/tabs')).data ?? [];
			const listB = (await call(B, 'GET', '/tabs')).data ?? [];
			eq('each lists only its own tab', [listA.map(t => t.tabId), listB.map(t => t.tabId)], [[navA.data?.tabId], [navB.data?.tabId]]);
			const numberBefore = listA[0]?.number;
			const numberB = listB[0]?.number;

			await sleep(4000); // idle disconnect
			eq('idle: disconnected', (await call(A, 'GET', '/status')).data?.connection, 'disconnected');
			const back = await call(A, 'GET', '/tabs');
			eq('after the idle reconnect a still has its tab, same id and number', back.data?.map(t => [t.tabId, t.number]), [[navA.data?.tabId, numberBefore]]);
			eq('and b its own', (await call(B, 'GET', '/tabs')).data?.map(t => [t.tabId, t.number]), [[navB.data?.tabId, numberB]]);
			eq('the restored tab drives again', (await call(A, 'POST', '/eval', { expression: '6 * 7' })).data, 42);
			eq('the user\'s tabs were never touched', await userTabUrls(), userTabUrlsBefore);

			// Chrome quits mid-session (the fixture's own pid only).
			await fx.kill();
			for (const deadline = Date.now() + 5000; Date.now() < deadline; await sleep(100)) {
				if ((await call(A, 'GET', '/status')).data?.connection !== 'connected') break;
			}
			const t0 = Date.now();
			const after = await call(A, 'GET', '/tabs');
			eq('Chrome gone: a fast, actionable error', [after.error, Date.now() - t0 < 3000], [MESSAGES.notRunning, true]);
			eq('status says so', (await call(A, 'GET', '/status')).data?.connection, 'Chrome not running');
			eq('the fixture browser is back', await fx.relaunch(), true);
			const navR = await call(A, 'POST', '/navigate', { url: `${base}/p1` });
			eq('reconnects after Chrome is back', navR.ok || navR.error, true);
			const leftoverNumber = (await call(A, 'GET', '/tabs')).data?.find(t => t.tabId === navR.data?.tabId)?.number;
			eq('the new tab has a number', typeof leftoverNumber, 'number');

			eq('--stop ends it and leaves Chrome running', [await stopExit(), alive(first.child.pid), chromeRunning(fx.dir, process.platform)], [0, false, true]);
			const numbers = readJson(numbersFile);
			eq('the numbers file names this Chrome', numbers?.browser?.startsWith('/devtools/browser/'), true);
			eq('and the number of the tab left open', Object.values(numbers?.numbers ?? {}).includes(leftoverNumber), true);
			eq('--stop removed helper.json', fs.existsSync(helperJson), false);

			// A second helper; a fresh client in the same profile opens a tab.
			const second = await startHelper();
			socketPath = second.info?.socketPath;
			eq('a second helper registers', typeof socketPath, 'string');
			const C = { client: 'c', profile: name1 };
			const navC = await call(C, 'POST', '/navigate', { url: `${base}/p1?c` });
			const listC = (await call(C, 'GET', '/tabs')).data ?? [];
			const newTab = listC.find(t => t.tabId === navC.data?.tabId);
			eq('a new helper numbers above the leftover agent tab', [navC.ok, newTab?.number > leftoverNumber], [true, true]);
			eq('and the leftover tab is now the user\'s: not listed', [listC.some(t => t.tabId === navR.data?.tabId), listC.length], [false, 1]);

			// Every client gone: the helper exits on its own after the grace.
			eq('release', (await call(C, 'POST', '/client/release')).ok, true);
			eq('no live client: the helper exits after the grace', await waitFor(() => !running(second.child), 10000), true);
			eq('and removed helper.json', fs.existsSync(helperJson), false);
			eq('Chrome is still running', chromeRunning(fx.dir, process.platform), true);

			// allowAllExistingTabs: the gate prepares each client; a profile it cannot prepare never takes the helper down.
			env.BROWSER_MCP_ALLOW_ALL_EXISTING_TABS = '1';
			const third = await startHelper();
			socketPath = third.info?.socketPath;
			const G = { client: 'g', profile: 'Nobody' };
			eq('allow-all: a client bound to a profile Chrome does not have is answered', (await call(G, 'GET', '/tabs')).ok, true);
			eq('and the helper is still running', [running(third.child), (await call(G, 'GET', '/status')).ok], [true, true]);
			const D = { client: 'd', profile: name1 };
			let listD = [];
			for (const deadline = Date.now() + 20000; Date.now() < deadline; await sleep(200)) {
				listD = (await call(D, 'GET', '/tabs')).data ?? [];
				if (listD.some(t => t.url === `${base}/p1` && t.state === 'connected')) break;
			}
			eq('allow-all: the user\'s tabs in the client\'s profile are listed', listD.some(t => t.url === `${base}/p1`), true);
			eq('only tabs of the test\'s own pages', listD.every(t => t.url.startsWith(base)), true);
			// An agent acts on the user's tab: it gets a number, which it keeps in its title across an idle disconnect.
			const userTab = listD.find(t => t.url === `${base}/p1` && t.state === 'connected');
			const evalD = await call(D, 'POST', '/eval', { expression: '1 + 1', tabId: userTab?.tabId });
			const userNumber = (await call(D, 'GET', '/tabs')).data?.find(t => t.tabId === userTab?.tabId)?.number;
			eq('allow-all: acting on a user tab numbers it', [evalD.data, typeof userNumber], [2, 'number']);
			await sleep(4000); // idle disconnect
			eq('allow-all: idle disconnected', (await call(D, 'GET', '/status')).data?.connection, 'disconnected');
			// The reconnect announces the user's tabs again; a call that needs a tab waits until one is connected
			// (the bridge's CDP state is global), so wait for them as a user's next call would after a moment.
			for (const deadline = Date.now() + 20000; Date.now() < deadline; await sleep(200)) {
				const tabs = (await call(D, 'GET', '/tabs')).data ?? [];
				if (tabs.length && tabs.every(t => t.state === 'connected')) break;
			}
			const navD = await call(D, 'POST', '/navigate', { url: `${base}/p1?d` });
			const numberD = (await call(D, 'GET', '/tabs')).data?.find(t => t.tabId === navD.data?.tabId)?.number;
			eq('after the idle reconnect a new tab never takes the user tab\'s number', [navD.ok, numberD > userNumber], [true, true]);
			eq('--stop the third', await stopExit(), 0);
			eq('the user tab\'s number is in the numbers file', Object.values(readJson(numbersFile)?.numbers ?? {}).includes(userNumber), true);
		} catch (err) {
			failures++;
			console.log(`  FAIL profiles helper live: ${err.stack ?? err}\n    ${helperLog()}`);
		} finally {
			for (const child of helpers) {
				if (!running(child)) continue;
				await stopExit();
				if (running(child)) child.kill();
			}
			await fx.stop();
			await sleep(300);
			fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
		}
	}
}

// ---------------------------------------------------------------- the MCP server, routing a client session to its profile
{
	section('MCP server routes a client session to its profile (live)');
	const SERVER = path.resolve('dist/mcp-server.mjs');
	const HELPER = path.resolve('dist/helper.mjs');
	if (!fs.existsSync(SERVER) || !fs.existsSync(HELPER)) console.log('  SKIP MCP routing: run npm run compile first');
	const fx = fs.existsSync(SERVER) && fs.existsSync(HELPER) ? await launchProfileChrome('MCP routing') : null;
	if (fx) {
		const { execFile } = await import('child_process');
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-mcp-'));
		const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-project-'));
		const baseEnv = { ...process.env, BROWSER_MCP_HOME: home, BROWSER_MCP_CHROME_USER_DATA: fx.dir, BROWSER_MCP_ALLOW_ALL_EXISTING_TABS: '0' };
		for (const key of ['BROWSER_BRIDGE_SOCKET', 'BROWSER_BRIDGE_PORT', 'BROWSER_MCP_MODE', 'BROWSER_MCP_PROFILE']) delete baseEnv[key];
		const helperJson = path.join(home, 'chrome-profiles', 'helper.json');
		const helperPidsSeen = new Set();
		const noteHelper = () => {
			try { const pid = JSON.parse(fs.readFileSync(helperJson, 'utf-8')).pid; if (pid) helperPidsSeen.add(pid); } catch { /* not registered yet */ }
		};
		/** An MCP app over stdio (as in tests/standalone.mjs): `initialize`, then `tools/call`. */
		const mcpClient = env => {
			const child = spawn(process.execPath, [SERVER], { env, cwd: project, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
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
					if (message.method) continue;
					pending.get(message.id)?.(message);
				}
			});
			const exited = new Promise(resolve => child.on('exit', resolve));
			const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
			const request = (method, params, ms = 60000) => new Promise((resolve, reject) => {
				const id = nextId++;
				const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method}: no response in ${ms / 1000}s; stderr: ${stderr.slice(-500)}`)); }, ms);
				pending.set(id, message => {
					clearTimeout(timer);
					pending.delete(id);
					if (message.error) reject(new Error(`${method}: ${message.error.message ?? JSON.stringify(message.error)}`));
					else resolve(message.result);
				});
				send({ id, method, params });
			});
			const ready = request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'profiles-test', version: '0' } })
				.then(() => send({ method: 'notifications/initialized' }));
			return {
				/** The tool's content blocks, `{ content, isError }`. */
				async call(name, args = {}) {
					await ready;
					const result = await request('tools/call', { name, arguments: args });
					noteHelper();
					return result;
				},
				async close() {
					if (child.exitCode !== null || child.signalCode !== null) return;
					child.stdin.end();
					await Promise.race([exited, sleep(5000)]);
					if (child.exitCode === null && child.signalCode === null) child.kill();
				},
			};
		};
		const text = r => r.content.map(c => c.text ?? '').join('\n');
		const body = r => JSON.parse(r.content[r.content.length - 1].text);
		const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o?.[k]]));
		const clients = [];
		try {
			const { name1, name2, base } = fx;
			const a = mcpClient({ ...baseEnv, BROWSER_MCP_PROFILE: name1 });
			const b = mcpClient({ ...baseEnv, BROWSER_MCP_PROFILE: name2 });
			clients.push(a, b);
			await fx.focus('/p1'); // the user clicks into each profile's window before its first use
			const navA = await a.call('browser_navigate', { url: `${base}/p1?mcp` });
			await fx.focus('/p2');
			const navB = await b.call('browser_navigate', { url: `${base}/p2?mcp` });
			eq('first result carries the profile note', text(navA).startsWith(`Bridge note: Working in your Chrome profile '${name1}'`), true);
			eq('and so does the other session\'s, for its own profile', text(navB).startsWith(`Bridge note: Working in your Chrome profile '${name2}'`), true);
			const navA2 = await a.call('browser_navigate', { url: `${base}/p1?mcp2` });
			eq('only once', navA2.content.some(c => c.text.startsWith('Bridge note: Working')), false);
			eq('and the second navigate worked', navA2.isError === true, false);
			const tabsA = body(await a.call('browser_tab_list'));
			const tabsB = body(await b.call('browser_tab_list'));
			eq('each lists only its own tab', [tabsA.length, tabsB.length, tabsA[0]?.tabId !== tabsB[0]?.tabId], [1, 1, true]);
			// Chrome does not draw a tab behind another one (unlike the standalone
			// browser, this one runs without --disable-renderer-backgrounding): a
			// screenshot of it fails fast and says why, instead of a 30 s timeout.
			const behind = body(await a.call('browser_tab_open', { url: `${base}/p1?behind`, makeActive: false }));
			const shotStart = Date.now();
			const hiddenShot = await a.call('browser_screenshot', { tabId: behind.tabId });
			const shotMs = Date.now() - shotStart;
			if (hiddenShot.isError) {
				eq('screenshot of a tab Chrome is not drawing: fails fast and says why',
					[shotMs < 15000, /stopped drawing this tab/.test(text(hiddenShot)), /bring the Chrome window to the front/.test(text(hiddenShot))], [true, true, true]);
			} else {
				console.log(`    (this Chrome drew the background tab; screenshot took ${shotMs} ms)`);
				eq('screenshot of a background tab that Chrome still draws answers quickly', shotMs < 15000, true);
			}
			await a.call('browser_tab_close', { tabId: behind.tabId });
			const statusA = body(await a.call('browser_status'));
			eq('status', pick(statusA, ['backend', 'connection']), { backend: 'chrome-profile', connection: 'connected' });
			eq('status says why', statusA.profile, { name: name1, why: 'BROWSER_MCP_PROFILE' });
			eq('one profiles helper serves both', helperPidsSeen.size, 1);
			// A profile Chrome does not have fails the call and contacts nothing.
			const ghost = mcpClient({ ...baseEnv, BROWSER_MCP_PROFILE: 'Nobody Here' });
			clients.push(ghost);
			const failed = await ghost.call('browser_tab_list');
			eq('an unknown profile fails the call, naming it', [failed.isError, text(failed)], [true, "Error: BROWSER_MCP_PROFILE names 'Nobody Here', but Chrome has no profile by that name."]);
		} catch (err) {
			failures++;
			console.log(`  FAIL MCP routing live: ${err.stack ?? err}`);
		} finally {
			for (const c of clients) await c.close();
			// The profiles helper these servers started: only via --stop against this test's own home.
			await new Promise(resolve => execFile(process.execPath, [HELPER, '--chrome-profiles', '--stop'], { env: baseEnv, timeout: 30000 }, () => resolve()));
			await fx.stop();
			await sleep(300);
			for (const dir of [home, project]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
		}
	}
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) {
	console.log(`${failures} FAILED`);
	process.exit(1);
}
