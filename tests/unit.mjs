/**
 * Unit tests for the pure functions that parse or transform untrusted input.
 *
 * These four are the ones that fail *silently* — a mis-implemented PNG
 * un-filter or AX filter returns plausible-looking data rather than throwing,
 * so a caller confidently reports the wrong answer. Everything else in the
 * extension needs a live browser and is covered by manual testing.
 *
 * Run with `npm run test:unit`. No test framework: the modules import `vscode`,
 * which only exists inside the extension host, so each is bundled with esbuild
 * against a stub. That is also why this is a plain script rather than
 * `vscode-test` — none of this needs an extension host.
 */
import * as esbuild from 'esbuild';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import zlib from 'zlib';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const VSCODE_STUB = `
	export const workspace = { getConfiguration: () => ({ get: (_k, d) => d }) };
	export const window = {};
	export const lm = {};
	export const debug = {};
	export class CancellationTokenSource { constructor() { this.token = {}; } cancel() {} dispose() {} }
	export class EventEmitter { constructor() { this.event = () => ({ dispose() {} }); } fire() {} dispose() {} }
`;

const stubVscode = {
	name: 'stub-vscode',
	setup(build) {
		build.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'stub' }));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: VSCODE_STUB, loader: 'js' }));
	},
};

async function load(entry) {
	const result = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		write: false,
		format: 'cjs',
		platform: 'node',
		logLevel: 'silent',
		external: ['express', 'ws'],
		plugins: [stubVscode],
	});
	const module = { exports: {} };
	new Function('module', 'exports', 'require', result.outputFiles[0].text)(
		module, module.exports, createRequire(import.meta.url),
	);
	return module.exports;
}

/** Bundle several modules as one (against the stub), so they share module state such as the tab host in `platform.ts`. */
async function loadTogether(source) {
	const result = await esbuild.build({
		stdin: { contents: source, resolveDir: process.cwd(), loader: 'ts' },
		bundle: true,
		write: false,
		format: 'cjs',
		platform: 'node',
		logLevel: 'silent',
		external: ['express', 'ws'],
		plugins: [stubVscode],
	});
	const module = { exports: {} };
	new Function('module', 'exports', 'require', result.outputFiles[0].text)(
		module, module.exports, createRequire(import.meta.url),
	);
	return module.exports;
}

/** Bundle an entry with no `vscode` stub, so any runtime `vscode` import fails the build. */
async function loadNoVscode(entry) {
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		write: false,
		format: 'cjs',
		platform: 'node',
		logLevel: 'silent',
		external: ['express', 'ws'],
	});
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
const throws = (name, fn) => {
	checks++;
	try { fn(); failures++; console.log(`  FAIL ${name} (expected a throw)`); } catch { /* expected */ }
};
const section = name => console.log(`\n${name}`);

// ---------------------------------------------------------------- cdp-tab
{
	section('stripComposedLabel — BrowserTab.title is an editor label, not document.title');
	const { stripComposedLabel: strip } = await load('src/cdp-tab.ts');

	eq('strips the origin suffix', strip('Google (https://www.google.com/)', 'https://www.google.com/?gws_rd=ssl'), 'Google');
	eq('handles a query on the tab url', strip('Search - Microsoft Bing (https://www.bing.com/)', 'https://www.bing.com/?toWww=1'), 'Search - Microsoft Bing');
	eq('keeps parentheses inside the title', strip('Profit (Q3) (https://x.com/)', 'https://x.com/a'), 'Profit (Q3)');
	// The guard that matters: only strip when the suffix really is this page.
	eq('leaves a foreign url alone', strip('Foo (https://evil.com)', 'https://good.com/'), 'Foo (https://evil.com)');
	eq('leaves a real parenthetical alone', strip('Rust (programming language)', 'https://en.wikipedia.org/wiki/Rust'), 'Rust (programming language)');
	eq('passes through an unsuffixed title', strip('Plain Title', 'https://x.com/'), 'Plain Title');
	eq('needs a url to compare against', strip('Google (https://www.google.com/)', ''), 'Google (https://www.google.com/)');
	eq('handles about:blank', strip('Untitled (about:blank)', 'about:blank'), 'Untitled');
	// Regressions the origin-only compare got wrong: a same-origin real path,
	// and two distinct opaque-origin (file:) urls that both compared as "null".
	eq('keeps a same-origin url with a real path', strip('Careers (https://x.com/jobs)', 'https://x.com/home'), 'Careers (https://x.com/jobs)');
	eq('keeps a foreign file url on a file page', strip('Report (file:///b.html)', 'file:///a.html'), 'Report (file:///b.html)');
	// Tolerates a non-normalized composed origin (explicit default port).
	eq('tolerates a default port in the composed origin', strip('Local (http://localhost:80/)', 'http://localhost/app'), 'Local');
}

// -------------------------------------------------------------------- cdp-tab: exceptions
{
	section('exceptionToConsoleEntry — Runtime.exceptionThrown -> ConsoleEntry, issue #21');
	const { exceptionToConsoleEntry } = await load('src/cdp-tab.ts');

	eq('prefers the description (message + stack)', exceptionToConsoleEntry({
		exceptionDetails: {
			text: 'Uncaught',
			url: 'https://example.com/app.js',
			lineNumber: 12,
			columnNumber: 4,
			exception: { description: 'TypeError: x is not a function\n    at app.js:12:4' },
		},
	}, 1000), {
		type: 'exception',
		text: 'TypeError: x is not a function\n    at app.js:12:4',
		timestamp: 1000,
		url: 'https://example.com/app.js',
		lineNumber: 12,
		columnNumber: 4,
	});

	// `throw "a string"` has no `.description` — falls back to text + value.
	eq('falls back to text + thrown value when there is no description', exceptionToConsoleEntry({
		exceptionDetails: { text: 'Uncaught', exception: { value: 'boom' } },
	}, 2000), { type: 'exception', text: 'Uncaught boom', timestamp: 2000 });

	// No exception object at all (e.g. a rejected promise with no value).
	eq('falls back to bare text with nothing else present', exceptionToConsoleEntry({
		exceptionDetails: { text: 'Uncaught (in promise)' },
	}, 3000), { type: 'exception', text: 'Uncaught (in promise)', timestamp: 3000 });

	eq('tolerates a missing exceptionDetails entirely', exceptionToConsoleEntry({}, 4000), { type: 'exception', text: '', timestamp: 4000 });

	// `throw { code: 42 }`: description is just the class name, which alone says less than `text`.
	eq('a thrown plain object keeps the Uncaught marker', exceptionToConsoleEntry({
		exceptionDetails: { text: 'Uncaught', exception: { className: 'Object', description: 'Object' } },
	}, 5000), { type: 'exception', text: 'Uncaught Object', timestamp: 5000 });
}

// ------------------------------------------------------------------------ input
{
	section('input — key names, modifiers, drag interpolation for real pointer/keyboard events (issue #21)');
	const { keyDefinition, modifiersBitmask, interpolate, clampSteps, SUPPORTED_KEY_NAMES } = await load('src/input.ts');

	eq('Escape has no text (not a printable insert)', keyDefinition('Escape'), { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
	eq('Enter inserts \\r, matching /type\'s submit', keyDefinition('Enter'), { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
	eq('F5 maps to the right vk', keyDefinition('F5'), { key: 'F5', code: 'F5', windowsVirtualKeyCode: 116, nativeVirtualKeyCode: 116 });
	eq('a lowercase letter', keyDefinition('a'), { key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, text: 'a', unmodifiedText: 'a' });
	eq('an uppercase letter shares the physical key with lowercase', keyDefinition('A'), { key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, text: 'A', unmodifiedText: 'A' });
	eq('a digit', keyDefinition('1'), { key: '1', code: 'Digit1', windowsVirtualKeyCode: 49, nativeVirtualKeyCode: 49, text: '1', unmodifiedText: '1' });
	eq('punctuation gets the real Windows VK, not the character code', keyDefinition('/'), { key: '/', code: 'Slash', windowsVirtualKeyCode: 191, nativeVirtualKeyCode: 191, text: '/', unmodifiedText: '/' });
	eq('a shifted symbol shares the physical key with its base', keyDefinition('?'), { key: '?', code: 'Slash', windowsVirtualKeyCode: 191, nativeVirtualKeyCode: 191, text: '?', unmodifiedText: '?' });
	eq('a shifted digit sits on the digit key', keyDefinition('@'), { key: '@', code: 'Digit2', windowsVirtualKeyCode: 50, nativeVirtualKeyCode: 50, text: '@', unmodifiedText: '@' });
	eq('an unmapped printable character sends no VK rather than a wrong one', keyDefinition('€'), { key: '€', code: '', windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0, text: '€', unmodifiedText: '€' });
	eq('the Space name reports the DOM key value, a literal space', keyDefinition('Space'), { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' });
	eq('Space is named, not the punctuation fallback', keyDefinition(' '), { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32, text: ' ', unmodifiedText: ' ' });
	eq('unknown multi-character name is rejected', keyDefinition('Fooble'), undefined);
	eq('every supported name actually resolves', SUPPORTED_KEY_NAMES.every(name => keyDefinition(name) !== undefined), true);

	eq('no modifiers is zero', modifiersBitmask([]), 0);
	eq('no modifiers argument at all', modifiersBitmask(), 0);
	eq('single modifier', modifiersBitmask(['Shift']), 8);
	eq('combined modifiers OR together', modifiersBitmask(['Control', 'Alt']), 3);
	eq('all four', modifiersBitmask(['Alt', 'Control', 'Meta', 'Shift']), 15);
	eq('an unknown modifier name contributes nothing', modifiersBitmask(['NotAModifier']), 0);

	eq('one step is just the endpoint', interpolate({ x: 0, y: 0 }, { x: 100, y: 0 }, 1), [{ x: 100, y: 0 }]);
	const four = interpolate({ x: 0, y: 0 }, { x: 100, y: 200 }, 4);
	eq('N steps produces N points', four.length, 4);
	eq('the last point is exactly `to`, not an approximation', four[3], { x: 100, y: 200 });
	eq('the first point is partway, not `from` itself', four[0], { x: 25, y: 50 });
	eq('clampSteps: absent means the default', clampSteps(undefined), 10);
	eq('clampSteps: garbage means the default', clampSteps('lots'), 10);
	eq('clampSteps: below the minimum clamps to 1', clampSteps(0), 1);
	eq('clampSteps: above the maximum clamps to 100', clampSteps(500), 100);
	eq('clampSteps: fractions truncate', clampSteps(7.9), 7);
}

// -------------------------------------------------------------------- emulation
{
	section('emulation — zoom compensation for /emulate, issue #22');
	const { detectZoom, compensateForZoom } = await load('src/emulation.ts');
	const req = { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };

	eq('the reported numbers: 1152 px and DPR 1.25 mean 125% zoom', detectZoom(req, { innerWidth: 1152, devicePixelRatio: 1.25 }), 1.25);
	eq('an exact match is not zoom', detectZoom(req, { innerWidth: 1440, devicePixelRatio: 1 }), undefined);
	eq('a dropped width (natural viewport, DPR unchanged) is not zoom', detectZoom(req, { innerWidth: 901, devicePixelRatio: 1 }), undefined);
	eq('DPR and width must agree before anything is scaled', detectZoom(req, { innerWidth: 1152, devicePixelRatio: 2 }), undefined);
	eq('a requested DPR other than 1 is factored out', detectZoom({ width: 1440, deviceScaleFactor: 2 }, { innerWidth: 1152, devicePixelRatio: 2.5 }), 1.25);
	eq('a degenerate probe is ignored', detectZoom(req, { innerWidth: 0, devicePixelRatio: 0 }), undefined);

	eq('compensation is what the reporter found by hand: 1800×1125 at DPR 0.8', compensateForZoom(req, 1.25), { width: 1800, height: 1125, deviceScaleFactor: 0.8, mobile: false });
	eq('non-integer products are rounded, CDP wants integers', compensateForZoom({ width: 1000, height: 700, deviceScaleFactor: 1, mobile: true }, 1.1), { width: 1100, height: 770, deviceScaleFactor: 1 / 1.1, mobile: true });
}

// -------------------------------------------------------------------- cdp
{
	section('compactIcon — an inlined favicon dwarfs every other field in a tab listing');
	const { compactIcon } = await load('src/cdp.ts');

	// Theme-icon ids and ordinary URLs are already short: pass them through.
	eq('keeps a theme icon id', compactIcon('globe'), 'globe');
	eq('keeps a favicon URL', compactIcon('https://example.com/favicon.ico'), 'https://example.com/favicon.ico');
	eq('keeps undefined', compactIcon(undefined), undefined);
	// A short data URI is harmless; only the long ones are the problem.
	eq('keeps a short data URI', compactIcon('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');

	const long = 'data:image/vnd.microsoft.icon;base64,' + 'A'.repeat(9000);
	eq('drops the payload of an inlined favicon', compactIcon(long), 'data:image/vnd.microsoft.icon');
	// The shape VS Code actually hands back: the separators are percent-encoded,
	// so matching only literal `;` and `,` found neither and kept the whole blob.
	const encoded = 'data:image/vnd.microsoft.icon%3Bbase64%2C' + 'A'.repeat(9000);
	eq('percent-encoded separators', compactIcon(encoded), 'data:image/vnd.microsoft.icon');
	eq('lowercase percent-encoding', compactIcon('data:image/png%3bbase64%2c' + 'A'.repeat(9000)), 'data:image/png');
	eq('without a media type', compactIcon('data:;base64,' + 'A'.repeat(9000)), 'data:');
	eq('no semicolon, only a comma', compactIcon('data:image/png,' + 'A'.repeat(9000)), 'data:image/png');
	// A non-data URI that is somehow enormous still gets bounded.
	eq('bounds a huge non-data value', compactIcon('https://x.com/' + 'a'.repeat(9000)).length, 256);
}

// ------------------------------------------------------------ http-server
{
	section('projectAXNodes — a raw SPA tree is six figures of characters');
	const { projectAXNodes: project, descendantsOf } = await load('src/http-server.ts');
	const v = value => ({ value });

	const nodes = [
		{ nodeId: 'ax1', backendDOMNodeId: 1, role: v('RootWebArea'), name: v('PrintStream'), childIds: ['ax2', 'ax3'] },
		{ nodeId: 'ax2', backendDOMNodeId: 2, role: v('button'), name: v('Save'), properties: [
			{ name: 'disabled', value: v(false) }, { name: 'focused', value: v(true) }, { name: 'live', value: v('polite') },
		] },
		{ nodeId: 'ax3', backendDOMNodeId: 3, role: v('generic'), name: v(''), childIds: ['ax4'] },
		{ nodeId: 'ax4', backendDOMNodeId: 4, role: v('textbox'), name: v('Search'), value: v('abc') },
		{ nodeId: 'ax5', backendDOMNodeId: 5, role: v('StaticText'), name: v('hidden'), ignored: true },
		{ nodeId: 'ax6', backendDOMNodeId: 6, role: v('button'), name: v('') },
		{ nodeId: 'ax7', backendDOMNodeId: 7, role: v('InlineTextBox'), name: v('duplicate of parent') },
	];

	eq('drops ignored, unnamed generics and duplicate roles', project(nodes).map(n => n.nodeId), ['1', '2', '4', '6']);
	eq('flattens the value wrappers', project(nodes)[2], { nodeId: '4', role: 'textbox', name: 'Search', value: 'abc' });
	eq('keeps informative properties, drops defaults', project(nodes)[1], { nodeId: '2', role: 'button', name: 'Save', focused: true });
	// An unnamed button is still actionable (and an a11y bug worth surfacing).
	eq('keeps unnamed actionable nodes', project(nodes)[3], { nodeId: '6', role: 'button' });
	eq('interactiveOnly keeps only actionable roles', project(nodes, { interactiveOnly: true }).map(n => n.role), ['button', 'textbox', 'button']);
	eq('includeIgnored restores them', project(nodes, { includeIgnored: true }).map(n => n.nodeId), ['1', '2', '4', '5', '6']);

	// Ignored nodes are mostly unnamed: includeIgnored must not let the unnamed rule drop them again.
	eq('includeIgnored keeps unnamed ignored nodes, marked', project([{ nodeId: 'ax8', backendDOMNodeId: 8, role: v('generic'), name: v(''), ignored: true }], { includeIgnored: true }), [{ nodeId: '8', ignored: true, role: 'generic' }]);

	eq('descendantsOf includes root and children', descendantsOf(nodes, 'ax3').map(n => n.nodeId), ['ax3', 'ax4']);
	eq('descendantsOf tolerates an unknown root', descendantsOf(nodes, 'nope'), []);
	eq('descendantsOf survives a cyclic tree', descendantsOf([{ nodeId: 'a', childIds: ['b'] }, { nodeId: 'b', childIds: ['a'] }], 'a').map(n => n.nodeId), ['a', 'b']);
	// Siblings must come back in document order, not reversed by the LIFO stack.
	const ordered = [{ nodeId: 'r', childIds: ['a', 'b', 'c'] }, { nodeId: 'a' }, { nodeId: 'b' }, { nodeId: 'c' }];
	eq('descendantsOf preserves sibling order', descendantsOf(ordered, 'r').map(n => n.nodeId), ['r', 'a', 'b', 'c']);

	// Tristate props arrive as strings; "false" must drop like a boolean false,
	// "true" must normalise to a boolean, and a numeric value must survive.
	const tri = [
		{ nodeId: 'c1', backendDOMNodeId: 31, role: v('checkbox'), name: v('A'), properties: [{ name: 'checked', value: v('false') }] },
		{ nodeId: 'c2', backendDOMNodeId: 32, role: v('checkbox'), name: v('B'), properties: [{ name: 'checked', value: v('true') }] },
		{ nodeId: 'c3', backendDOMNodeId: 33, role: v('checkbox'), name: v('C'), properties: [{ name: 'checked', value: v('mixed') }] },
		{ nodeId: 's1', backendDOMNodeId: 34, role: v('slider'), name: v('Vol'), value: v(42) },
	];
	eq('a node with no DOM node behind it has no id to click by', project([{ nodeId: '5', role: v('button'), name: v('X') }]), [{ role: 'button', name: 'X' }]);
	eq('drops tristate "false"', project(tri)[0], { nodeId: '31', role: 'checkbox', name: 'A' });
	eq('normalises tristate "true" to boolean', project(tri)[1], { nodeId: '32', role: 'checkbox', name: 'B', checked: true });
	eq('keeps tristate "mixed"', project(tri)[2], { nodeId: '33', role: 'checkbox', name: 'C', checked: 'mixed' });
	eq('keeps a numeric value', project(tri)[3], { nodeId: '34', role: 'slider', name: 'Vol', value: 42 });

	// The point of the exercise: framework wrappers must collapse to nothing.
	const spa = [];
	for (let i = 0; i < 1000; i++) spa.push({ nodeId: `g${i}`, role: v('generic'), name: v('') });
	for (let i = 0; i < 20; i++) spa.push({ nodeId: `b${i}`, role: v('button'), name: v(`Action ${i}`) });
	eq('only meaningful nodes survive', project(spa).length, 20);
}

// ---------------------------------------------------------- http-server: host
{
	section('isLoopbackHost — DNS-rebinding guard on the HTTP API');
	const { isLoopbackHost } = await load('src/http-server.ts');

	eq('127.0.0.1 with port', isLoopbackHost('127.0.0.1:3788'), true);
	eq('localhost without port (unix-socket clients send this)', isLoopbackHost('localhost'), true);
	eq('localhost is case-insensitive', isLoopbackHost('LocalHost:3788'), true);
	eq('IPv6 loopback', isLoopbackHost('[::1]:3788'), true);
	eq('absent Host (HTTP/1.0)', isLoopbackHost(undefined), true);
	// A rebound page sends its own hostname, whatever IP it resolved to.
	eq('a foreign host is refused', isLoopbackHost('evil.com:3788'), false);
	eq('a loopback-prefixed host is refused', isLoopbackHost('127.0.0.1.evil.com'), false);
	eq('a localhost-prefixed host is refused', isLoopbackHost('localhost.evil.com:3788'), false);
	eq('another IPv6 address is refused', isLoopbackHost('[::2]:3788'), false);
	eq('an empty Host is refused', isLoopbackHost(''), false);
}

{
	section('isBrowserRequest — which requests the HTTP API refuses');
	const { isBrowserRequest } = await load('src/http-server.ts');
	const host = '127.0.0.1:3788';

	// What the real clients send (measured: http.request over TCP and over the socket).
	eq('MCP server over TCP passes', isBrowserRequest({ host }), false);
	eq('MCP server over the unix socket passes', isBrowserRequest({ host: 'localhost' }), false);
	eq('a URL the user typed in a browser passes', isBrowserRequest({ host, secFetchSite: 'none' }), false);

	eq('any Origin is refused', isBrowserRequest({ host, origin: 'https://evil.com' }), true);
	eq('an opaque Origin is refused', isBrowserRequest({ host, origin: 'null' }), true);
	eq('a rebound Host is refused', isBrowserRequest({ host: 'evil.com:3788' }), true);
	// The gap Origin + Host leave open: <img src="http://127.0.0.1:3788/...">.
	eq('a cross-site GET without Origin is refused', isBrowserRequest({ host, secFetchSite: 'cross-site' }), true);
	eq('a same-site GET (a localhost dev page) is refused', isBrowserRequest({ host, secFetchSite: 'same-site' }), true);
	eq('same-origin is refused too: the bridge serves no pages', isBrowserRequest({ host, secFetchSite: 'same-origin' }), true);
}

// -------------------------------------------------------------------- png
{
	section('decodePng — a wrong un-filter yields plausible but wrong colours');
	const { decodePng, pixelAt } = await load('src/png.ts');

	// Encode by hand so the test does not depend on an encoder we also wrote.
	const table = (() => {
		const t = [];
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
			t[n] = c >>> 0;
		}
		return t;
	})();
	const crc32 = buf => {
		let x = 0xFFFFFFFF;
		for (const b of buf) x = table[(x ^ b) & 0xFF] ^ (x >>> 8);
		return (x ^ 0xFFFFFFFF) >>> 0;
	};
	const chunk = (type, data) => {
		const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
		const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
		const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
		return Buffer.concat([len, body, crc]);
	};
	const makePng = (w, h, pixels, filterRow) => {
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
		ihdr[8] = 8;  // bit depth
		ihdr[9] = 6;  // RGBA
		const rows = [];
		for (let y = 0; y < h; y++) {
			const raw = Buffer.alloc(w * 4);
			for (let x = 0; x < w; x++) {
				const p = pixels[y * w + x];
				for (let c = 0; c < 4; c++) raw[x * 4 + c] = p[c];
			}
			rows.push(filterRow(raw, y, pixels, w));
		}
		return Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk('IHDR', ihdr),
			chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
			chunk('IEND', Buffer.alloc(0)),
		]);
	};

	const pixels = [[255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [18, 52, 86, 128]];
	const none = raw => Buffer.concat([Buffer.from([0]), raw]);
	const image = decodePng(makePng(2, 2, pixels, none));

	eq('reads the header', [image.width, image.height, image.channels], [2, 2, 4]);
	eq('red', pixelAt(image, 0, 0), { r: 255, g: 0, b: 0, a: 255, hex: '#ff0000' });
	eq('green', pixelAt(image, 1, 0), { r: 0, g: 255, b: 0, a: 255, hex: '#00ff00' });
	eq('blue', pixelAt(image, 0, 1), { r: 0, g: 0, b: 255, a: 255, hex: '#0000ff' });
	eq('alpha and zero-padded hex', pixelAt(image, 1, 1), { r: 18, g: 52, b: 86, a: 128, hex: '#123456' });
	eq('clamps out-of-range coordinates', pixelAt(image, 99, 99), { r: 18, g: 52, b: 86, a: 128, hex: '#123456' });

	// Chromium picks filters per scanline, so the un-filters must all agree.
	const sub = makePng(2, 2, pixels, raw => {
		const out = Buffer.from(raw);
		for (let i = raw.length - 1; i >= 4; i--) out[i] = (raw[i] - raw[i - 4]) & 0xff;
		return Buffer.concat([Buffer.from([1]), out]);
	});
	eq('filter 1 (Sub)', pixelAt(decodePng(sub), 1, 1), { r: 18, g: 52, b: 86, a: 128, hex: '#123456' });

	const up = makePng(2, 2, pixels, (raw, y, px, w) => {
		if (y === 0) return Buffer.concat([Buffer.from([0]), raw]);
		const prev = Buffer.alloc(w * 4);
		for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) prev[x * 4 + c] = px[x][c];
		const out = Buffer.alloc(raw.length);
		for (let i = 0; i < raw.length; i++) out[i] = (raw[i] - prev[i]) & 0xff;
		return Buffer.concat([Buffer.from([2]), out]);
	});
	eq('filter 2 (Up)', pixelAt(decodePng(up), 0, 1), { r: 0, g: 0, b: 255, a: 255, hex: '#0000ff' });

	// Average and Paeth are what Chromium emits most; a single-row image keeps
	// the previous row zero so the encoder just inverts the decoder's maths.
	const row2 = [[10, 20, 30, 40], [200, 100, 50, 255]];
	const avg = makePng(2, 1, row2, raw => {
		const out = Buffer.from(raw);
		for (let i = 0; i < raw.length; i++) { const left = i >= 4 ? raw[i - 4] : 0; out[i] = (raw[i] - (left >> 1)) & 0xff; }
		return Buffer.concat([Buffer.from([3]), out]);
	});
	eq('filter 3 (Average)', pixelAt(decodePng(avg), 1, 0), { r: 200, g: 100, b: 50, a: 255, hex: '#c86432' });

	const pae = makePng(2, 1, row2, raw => {
		const out = Buffer.from(raw);
		for (let i = 4; i < raw.length; i++) out[i] = (raw[i] - raw[i - 4]) & 0xff;
		return Buffer.concat([Buffer.from([4]), out]);
	});
	eq('filter 4 (Paeth)', pixelAt(decodePng(pae), 1, 0), { r: 200, g: 100, b: 50, a: 255, hex: '#c86432' });

	// RGB (colour type 2, 3 channels): alpha must default to 255.
	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const rgbIhdr = Buffer.alloc(13); rgbIhdr.writeUInt32BE(1, 0); rgbIhdr.writeUInt32BE(1, 4); rgbIhdr[8] = 8; rgbIhdr[9] = 2;
	const rgbPng = Buffer.concat([sig, chunk('IHDR', rgbIhdr), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 10, 20, 30]))), chunk('IEND', Buffer.alloc(0))]);
	eq('RGB colour type defaults alpha to 255', pixelAt(decodePng(rgbPng), 0, 0), { r: 10, g: 20, b: 30, a: 255, hex: '#0a141e' });

	// A stream that inflates short must throw, not silently zero-fill.
	const shortIhdr = Buffer.alloc(13); shortIhdr.writeUInt32BE(2, 0); shortIhdr.writeUInt32BE(2, 4); shortIhdr[8] = 8; shortIhdr[9] = 6;
	const shortPng = Buffer.concat([sig, chunk('IHDR', shortIhdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(9))), chunk('IEND', Buffer.alloc(0))]);
	throws('rejects truncated image data', () => decodePng(shortPng));

	// A crafted oversized header must be rejected before allocating gigabytes.
	const bigIhdr = Buffer.alloc(13); bigIhdr.writeUInt32BE(40000, 0); bigIhdr.writeUInt32BE(40000, 4); bigIhdr[8] = 8; bigIhdr[9] = 6;
	const bigPng = Buffer.concat([sig, chunk('IHDR', bigIhdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(4))), chunk('IEND', Buffer.alloc(0))]);
	throws('rejects an oversized header', () => decodePng(bigPng));

	throws('rejects a non-PNG', () => decodePng(Buffer.from('definitely not a png')));
}

// -------------------------------------------------------------- instances
{
	section('instance selection — which VS Code window a call is routed to');
	const { selectInstance, isInsideWorkspace, resolveTarget, foreignWindowNote, readInstances, parentChain, elapsedMs, readStandalone, standaloneNote } = await load('src/instances.ts');
	const inst = (workspace, extra = {}) => ({ workspace, pid: 1, startedAt: '2026-01-01T00:00:00.000Z', port: 3788, ...extra });

	const natrium = inst('/Users/x/src/electrolyte-natrium', { port: 3792, startedAt: '2026-08-18T10:01:00.000Z' });
	const energica = inst('/Users/x/src/energica-tool', { port: 3789, startedAt: '2026-08-17T17:03:53.000Z' });
	const src = inst('/Users/x/src', { port: 3790, startedAt: '2026-08-14T19:36:00.000Z' });
	const magnesium = inst('/Users/x/src/electrolyte-magnesium', { port: 3788, startedAt: '2026-08-17T14:03:29.000Z' });

	eq('exact workspace match', selectInstance([energica, natrium], '/Users/x/src/electrolyte-natrium').match, 'cwd');
	eq('cwd inside the workspace', selectInstance([energica, natrium], '/Users/x/src/electrolyte-natrium/app/models').instance.port, 3792);
	// The bug this whole block exists for: no window is registered for the
	// caller's directory, so an unrelated window gets driven.
	eq('no match falls back to the newest', selectInstance([magnesium, energica], '/Users/x/src/electrolyte-natrium').instance.port, 3789);
	eq('and says it fell back', selectInstance([magnesium, energica], '/Users/x/other').match, 'fallback');
	eq('deepest workspace wins over a parent', selectInstance([src, natrium], '/Users/x/src/electrolyte-natrium').instance.port, 3792);
	// A sibling directory sharing a prefix is not inside the workspace.
	eq('matches on a path boundary', selectInstance([natrium], '/Users/x/src/electrolyte-natrium-old').match, 'fallback');
	eq('nothing registered at all', selectInstance([], '/Users/x/src').instance, null);

	// Path rules are injected so Windows and case-sensitive POSIX both run on
	// every host. `realpath` is a fake symlink table; anything else "does not exist".
	const noFs = p => { throw new Error(`ENOENT ${p}`); };
	const win = { path: path.win32, caseInsensitive: true, realpath: noFs };
	const posixCs = { path: path.posix, caseInsensitive: false, realpath: noFs };
	// Existing paths → their real path; `/link/app` and `/tmp` are symlinks.
	const disk = { '/': '/', '/link/app': '/real/app', '/real/app': '/real/app', '/tmp/proj': '/private/tmp/proj', '/private/tmp/proj': '/private/tmp/proj' };
	const posixLinked = { path: path.posix, caseInsensitive: false, realpath: p => { if (disk[p]) return disk[p]; throw new Error('ENOENT'); } };
	const macLike = { ...posixLinked, caseInsensitive: true };

	// The bug PR #24 addresses: VS Code stores `uri.fsPath`, which lowercases
	// the Windows drive letter, while a shell's cwd uppercases it.
	eq('a drive-letter case difference matches on Windows',
		selectInstance([inst('d:\\Projects\\app', { port: 3795 })], 'D:\\Projects\\app\\src', win).match, 'cwd');
	eq('but not on a case-sensitive volume',
		selectInstance([inst('/x/Foo', { port: 3795 })], '/x/foo', posixCs).match, 'fallback');
	// Exact match must win before folding, so a case-sensitive volume's two
	// directories that differ only by case stay distinct.
	eq('an exact-case match beats a folded one',
		selectInstance([inst('D:\\x\\Foo', { port: 3801, startedAt: '2026-01-02T00:00:00.000Z' }),
			inst('D:\\x\\foo', { port: 3802, startedAt: '2026-01-01T00:00:00.000Z' })], 'D:\\x\\foo', win).instance.port, 3802);
	eq('a drive-root workspace contains its subfolders',
		selectInstance([inst('C:\\', { port: 3796 })], 'C:\\work', win).match, 'cwd');
	eq('a POSIX root workspace contains its subfolders',
		selectInstance([inst('/', { port: 3796 })], '/Users/x', posixCs).match, 'cwd');
	eq('a workspace opened through a symlink matches the real cwd',
		selectInstance([inst('/link/app', { port: 3797 })], '/real/app/src', posixLinked).match, 'cwd');
	eq('a non-string workspace is skipped, not thrown on',
		selectInstance([inst({}, { port: 3798 }), inst('/x/app', { port: 3799 })], '/x/app', posixCs).instance.port, 3799);

	// isInsideWorkspace: the outputPath / download-path scope check.
	eq('outputPath with the other drive-letter case is inside',
		isInsideWorkspace('D:\\Projects\\app\\tmp\\out.md', 'd:\\Projects\\app', win), true);
	eq('a prefix-sharing sibling is outside',
		isInsideWorkspace('d:\\Projects\\app-old\\out.md', 'd:\\Projects\\app', win), false);
	eq('case is not folded on a case-sensitive volume',
		isInsideWorkspace('/x/APP/out.md', '/x/app', posixCs), false);
	eq('a new file under a symlinked workspace, as given',
		isInsideWorkspace('/link/app/tmp/new.md', '/link/app', posixLinked), true);
	eq('a new file under a symlinked workspace, by its real path',
		isInsideWorkspace('/real/app/tmp/new.md', '/link/app', posixLinked), true);
	eq('a new file through a symlinked parent of a real-path workspace',
		isInsideWorkspace('/tmp/proj/out.md', '/private/tmp/proj', posixLinked), true);
	eq('.. cannot escape the workspace',
		isInsideWorkspace('/x/app/../secret', '/x/app', posixCs), false);
	// Folding is a guess (a macOS volume can be case-sensitive), fine for picking
	// a window but not for a write scope: only the drive letter is folded. That
	// holds for components that do not exist yet; an existing folder is matched
	// by its real path, which on a case-insensitive volume carries the on-disk
	// case (fs.realpathSync.native on NTFS) — same folder, so it passes.
	eq('scope check does not fold case of a new path even on a case-insensitive host',
		isInsideWorkspace('/real/APP/out.md', '/real/app', macLike), false);
	eq('nor beyond the drive letter on Windows when the folder does not exist',
		isInsideWorkspace('D:\\Projects\\APP\\out.md', 'd:\\Projects\\app', win), false);
	const ntfs = { ...win, realpath: p => { if (/^d:\\projects\\app$/i.test(p)) return 'D:\\Projects\\app'; throw new Error('ENOENT'); } };
	eq('an existing case-variant folder on Windows matches by its real path',
		isInsideWorkspace('D:\\Projects\\APP\\out.md', 'd:\\Projects\\app', ntfs), true);

	// resolveTarget: env pin wins, and still names the window it points at.
	const pinned = { BROWSER_BRIDGE_SOCKET: '/tmp/a.sock' };
	const socketInst = inst('/Users/x/src/pottagold', { port: undefined, socketPath: '/tmp/a.sock' });
	eq('env socket pin', resolveTarget(pinned, '/Users/x/elsewhere', [socketInst, energica]).match, 'env');
	eq('env pin resolves the window', resolveTarget(pinned, '/Users/x/elsewhere', [socketInst, energica]).instance.workspace, '/Users/x/src/pottagold');
	eq('env port pin', resolveTarget({ BROWSER_BRIDGE_PORT: '3789' }, '/Users/x/elsewhere', [energica]).endpoints, [{ port: 3789 }]);
	eq('ignores a junk env port', resolveTarget({ BROWSER_BRIDGE_PORT: 'nope' }, '/Users/x/src/energica-tool', [energica]).match, 'cwd');
	// A discovered instance is authoritative: no silent 3788 fallback appended,
	// because 3788 is a different workspace's bridge in a multi-window setup.
	eq('discovered socket only', resolveTarget({}, '/Users/x/src/pottagold', [socketInst, energica]).endpoints, [{ socketPath: '/tmp/a.sock' }]);
	eq('nothing discovered uses the default port', resolveTarget({}, '/Users/x/src', []).endpoints, [{ port: 3788 }]);

	// resolveTarget: a window whose extension host started this session wins over the cwd.
	const host = inst('', { pid: 500, port: 3793, startedAt: '2026-08-18T11:00:00.000Z' });
	const chain = (...pids) => new Map(pids.map(pid => [pid, undefined]));
	eq('an ancestor extension host wins over a cwd match', resolveTarget({}, '/Users/x/src/energica-tool', [energica, host], chain(40, 500)).instance.port, 3793);
	eq('and says so', resolveTarget({}, '/Users/x/src/energica-tool', [energica, host], chain(500)).match, 'process');
	eq('an env pin still wins over a process match', resolveTarget(pinned, '/Users/x/elsewhere', [socketInst, host], chain(500)).match, 'env');
	eq('no ancestor among the windows routes by cwd', resolveTarget({}, '/Users/x/src/energica-tool', [energica, host], chain(40)).match, 'cwd');
	// The own window wins where the cwd match or the newest window would pick another one.
	const newer = inst('/Users/x/other', { pid: 600, port: 3800, startedAt: '2026-08-19T09:00:00.000Z' });
	eq('own window without a folder wins over the newest window', resolveTarget({}, '/Users/x/elsewhere', [host, newer], chain(500)).instance.port, 3793);
	const olderSame = inst('/Users/x/src/energica-tool', { pid: 501, port: 3801, startedAt: '2026-08-16T09:00:00.000Z' });
	eq('same folder in 2 windows: the own, older window wins', resolveTarget({}, '/Users/x/src/energica-tool', [olderSame, energica], chain(501)).instance.port, 3801);
	const parentFolder = inst('/Users/x/src', { pid: 502, port: 3803 });
	eq('own window wins over a window whose folder contains the cwd more narrowly', resolveTarget({}, '/Users/x/src/energica-tool', [parentFolder, energica], chain(502)).instance.port, 3803);
	// A crashed window's file whose PID a newer process reuses: its bridge started before that process.
	const hostStart = Date.parse('2026-08-18T10:59:50.000Z');
	eq('a file written after the process started matches', resolveTarget({}, '/Users/x/elsewhere', [host], new Map([[500, hostStart]])).match, 'process');
	eq('a file older than the process is skipped', resolveTarget({}, '/Users/x/src/energica-tool', [energica, host], new Map([[500, Date.parse('2026-08-18T12:00:00.000Z')]])).match, 'cwd');

	// parentChain: walk the process table upward from the parent.
	const ps = '    1     0\n  300     1\n  500   300\n  700   500\n  800   700\n  999   999\n';
	eq('collects every ancestor up to PID 1', [...parentChain(ps, 800).keys()], [800, 700, 500, 300]);
	eq('stops on a cycle', [...parentChain(ps, 999).keys()], [999]);
	eq('a PID missing from the table has no chain', [...parentChain(ps, 4242).keys()], []);
	// Windows: a parent created after its child is a reused PID, not the parent.
	const win32 = '4 0 100\n600 4 200\n610 600 300\n620 610 250\n';
	eq('follows parents created earlier, with their creation times', [...parentChain(win32, 610)], [[610, 300], [600, 200], [4, 100]]);
	eq('stops at a parent created later', [...parentChain(win32, 620).keys()], [620]);
	eq('elapsed mm:ss', elapsedMs('05:07'), 307_000);
	eq('elapsed dd-hh:mm:ss', elapsedMs('2-03:04:05'), (2 * 86_400 + 3 * 3600 + 4 * 60 + 5) * 1000);

	// ancestors() reads the real process table: `ps` on macOS and Linux, PowerShell on Windows.
	// A parent process waits 2.5s, so that its age stands out from the 1s resolution of `ps`,
	// then runs ancestors() in a child and reports its own PID and start time with the chain.
	const ancestorsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbm-ancestors-'));
	const bundle = path.join(ancestorsDir, 'instances.cjs');
	await esbuild.build({ entryPoints: ['src/instances.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'silent' });
	const parentScript = path.join(ancestorsDir, 'parent.cjs');
	fs.writeFileSync(parentScript, `
		const { execFileSync } = require('child_process');
		const started = Date.now() - process.uptime() * 1000;
		const child = 'require(process.argv[1]).ancestors().then(chain => console.log(JSON.stringify([...chain])))';
		setTimeout(() => {
			const chain = execFileSync(process.execPath, ['-e', child, process.argv[2]], { encoding: 'utf-8' });
			console.log(JSON.stringify({ pid: process.pid, started, chain: JSON.parse(chain) }));
		}, 2500);
	`);
	// PowerShell's first start on a busy CI runner can pass the read's 10 s limit
	// (it then logs "timed out" and returns nothing): read once more before judging.
	const readParent = () => JSON.parse(execFileSync(process.execPath, [parentScript, bundle], { encoding: 'utf-8' }));
	let parent = readParent();
	if (parent.chain.length === 0) parent = readParent();
	const parentCreated = new Map(parent.chain).get(parent.pid);
	eq('the chain of a child process contains its parent', new Map(parent.chain).has(parent.pid), true);
	eq('with the creation time of the parent', Math.abs(parentCreated - parent.started) < 1500, true);

	// The note: only when the choice was genuinely ambiguous.
	const ambiguous = resolveTarget({}, '/Users/x/src/electrolyte-natrium', [magnesium, energica]);
	const note = foreignWindowNote(ambiguous);
	eq('warns on a fallback with several windows', typeof note, 'string');
	eq('names the window that got the call', note.includes('/Users/x/src/energica-tool'), true);
	eq('names the caller directory', note.includes('/Users/x/src/electrolyte-natrium'), true);
	eq('silent on a cwd match', foreignWindowNote(resolveTarget({}, '/Users/x/src/energica-tool', [energica, magnesium])), null);
	// One window open: the age fallback is the ordinary case, not an accident.
	eq('silent with a single window', foreignWindowNote(resolveTarget({}, '/Users/x/elsewhere', [energica])), null);
	eq('silent on an env pin', foreignWindowNote(resolveTarget(pinned, '/Users/x/elsewhere', [socketInst, energica])), null);

	// readInstances: a window that died leaves its file behind until swept.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbm-instances-'));
	fs.writeFileSync(path.join(dir, 'live.json'), JSON.stringify(inst('/Users/x/live', { pid: 100 })));
	fs.writeFileSync(path.join(dir, 'dead.json'), JSON.stringify(inst('/Users/x/dead', { pid: 200 })));
	fs.writeFileSync(path.join(dir, 'corrupt.json'), '{ not json');
	fs.writeFileSync(path.join(dir, 'odd.json'), JSON.stringify(inst({}, { pid: 101 })));
	fs.writeFileSync(path.join(dir, 'ignore.txt'), 'not an instance file');
	eq('skips dead and corrupt instances', readInstances(dir, pid => pid === 100).map(i => i.workspace), ['/Users/x/live']);
	eq('a non-string workspace becomes "no workspace"', readInstances(dir, pid => pid === 101).map(i => i.workspace), ['']);
	eq('missing dir is not an error', readInstances(path.join(dir, 'nope')), []);
	fs.rmSync(dir, { recursive: true, force: true });

	// The default liveness check: 0 and -1 address process groups, which always "exist".
	const bogus = fs.mkdtempSync(path.join(os.tmpdir(), 'bbm-instances-'));
	fs.writeFileSync(path.join(bogus, 'zero.json'), JSON.stringify(inst('/Users/x/zero', { pid: 0 })));
	fs.writeFileSync(path.join(bogus, 'minus.json'), JSON.stringify(inst('/Users/x/minus', { pid: -1 })));
	fs.writeFileSync(path.join(bogus, 'self.json'), JSON.stringify(inst('/Users/x/self', { pid: process.pid })));
	eq('a pid of 0 or -1 is never a live window', readInstances(bogus).map(i => i.workspace), ['/Users/x/self']);
	fs.rmSync(bogus, { recursive: true, force: true });

	section('standalone routing — no VS Code window matched, so the call goes to the standalone helper');
	const helper = { socketPath: '/h/sockets/standalone.sock', pid: 4242 };
	const route = (env, cwd, list, opts, chainMap) => {
		const r = resolveTarget(env, cwd, list, chainMap, undefined, opts);
		return { backend: r.backend, match: r.match, endpoints: r.endpoints, needsHelperStart: r.needsHelperStart };
	};
	eq('no match with a running helper goes to its socket',
		route({}, '/Users/x/elsewhere', [energica], { standalone: helper }),
		{ backend: 'standalone', match: 'standalone', endpoints: [{ socketPath: helper.socketPath }], needsHelperStart: false });
	eq('no match and no helper running asks for a start, with no endpoint to try',
		route({}, '/Users/x/elsewhere', [energica], { standalone: null }),
		{ backend: 'standalone', match: 'standalone', endpoints: [], needsHelperStart: true });
	eq('nothing registered at all goes to standalone too',
		route({}, '/Users/x/src', [], { standalone: helper }).backend, 'standalone');
	eq('a cwd match still wins over standalone',
		route({}, '/Users/x/src/energica-tool', [energica, magnesium], { standalone: helper }),
		{ backend: 'vscode', match: 'cwd', endpoints: [{ port: 3789 }], needsHelperStart: false });
	eq('an ancestor extension host still wins over standalone',
		route({}, '/Users/x/elsewhere', [host, newer], { standalone: helper }, chain(500)).match, 'process');
	eq('BROWSER_MCP_MODE=vscode with no match gives today\'s fallback',
		route({ BROWSER_MCP_MODE: 'vscode' }, '/Users/x/src/electrolyte-natrium', [magnesium, energica], { standalone: helper }),
		{ backend: 'vscode', match: 'fallback', endpoints: [{ port: 3789 }], needsHelperStart: false });
	eq('BROWSER_MCP_MODE=vscode with nothing registered gives today\'s default port',
		route({ BROWSER_MCP_MODE: 'vscode' }, '/Users/x/src', [], { standalone: helper }).endpoints, [{ port: 3788 }]);
	eq('BROWSER_MCP_MODE=standalone beats a cwd match',
		route({ BROWSER_MCP_MODE: 'standalone' }, '/Users/x/src/energica-tool', [energica], { standalone: helper }),
		{ backend: 'standalone', match: 'standalone', endpoints: [{ socketPath: helper.socketPath }], needsHelperStart: false });
	eq('BROWSER_MCP_MODE beats the pinned backend',
		route({ BROWSER_MCP_MODE: 'vscode' }, '/Users/x/elsewhere', [energica], { standalone: helper, pinned: 'standalone' }).backend, 'vscode');
	eq('a session pinned to standalone stays there despite a cwd match',
		route({}, '/Users/x/src/energica-tool', [energica], { standalone: helper, pinned: 'standalone' }).backend, 'standalone');
	eq('a session pinned to vscode keeps today\'s rules when nothing matches',
		route({}, '/Users/x/elsewhere', [magnesium, energica], { standalone: helper, pinned: 'vscode' }).match, 'fallback');
	eq('an env socket override beats the mode, the pin and the helper',
		route({ BROWSER_BRIDGE_SOCKET: '/tmp/a.sock', BROWSER_MCP_MODE: 'standalone' }, '/Users/x/elsewhere', [socketInst], { standalone: helper, pinned: 'standalone' }),
		{ backend: 'vscode', match: 'env', endpoints: [{ socketPath: '/tmp/a.sock' }], needsHelperStart: false });
	eq('a caller that passes no options keeps today\'s routing',
		route({}, '/Users/x/src', [], undefined), { backend: 'vscode', match: 'default', endpoints: [{ port: 3788 }], needsHelperStart: false });

	// The note: a call went to the standalone browser while VS Code bridges are running.
	eq('standaloneNote: null when no VS Code window runs a bridge',
		standaloneNote(resolveTarget({}, '/Users/x/elsewhere', [], undefined, undefined, { standalone: helper })), null);
	eq('standaloneNote: the text when one does',
		standaloneNote(resolveTarget({}, '/Users/x/elsewhere', [energica], undefined, undefined, { standalone: helper })),
		'Bridge note: no VS Code window is registered for this session\'s directory (/Users/x/elsewhere), so the call went to the standalone browser window instead of VS Code\'s built-in browser. Say so instead of reporting a plain success.');
	eq('standaloneNote: null for a VS Code window',
		standaloneNote(resolveTarget({}, '/Users/x/src/energica-tool', [energica], undefined, undefined, { standalone: helper })), null);
	eq('standaloneNote: null before any request', standaloneNote(null), null);

	// A client session routes to its Chrome profile (Task 7).
	{
		const { profileNote } = await load('src/instances.ts');
		const { encodeProfileHeader } = await load('src/chrome-profiles/header.ts');
		const cwd = '/Users/x/src/energica-tool';
		const match = { kind: 'match', profile: 'Acme Energy', folder: 'Profile 1', why: "folder segment 'acme'" };
		const profileHelper = { socketPath: '\\\\.\\pipe\\p', pid: 1 };
		const r = (o, env = {}, list = [energica]) => resolveTarget(env, cwd, list, new Map(), undefined, { standalone: null, pinned: null, underVscode: true, ...o });
		eq('a client session beats the VS Code window that has its repo open', [r({ chromeProfile: { match, helper: profileHelper } }).backend, r({ chromeProfile: { match, helper: profileHelper } }).profile], ['chrome-profile', { name: 'Acme Energy', why: "folder segment 'acme'" }]);
		eq('the profile target: endpoint, match kind, no start', (({ endpoints, match: m, needsHelperStart }) => ({ endpoints, m, needsHelperStart }))(r({ chromeProfile: { match, helper: profileHelper } })), { endpoints: [{ socketPath: '\\\\.\\pipe\\p' }], m: 'chrome-profile', needsHelperStart: false });
		eq('helper not running: start it', [r({ chromeProfile: { match, helper: null } }).needsHelperStart, r({ chromeProfile: { match, helper: null } }).endpoints], [true, []]);
		eq('BROWSER_MCP_MODE=vscode still forces VS Code', r({ chromeProfile: { match, helper: profileHelper } }, { BROWSER_MCP_MODE: 'vscode' }).backend, 'vscode');
		eq('BROWSER_MCP_MODE=standalone still forces standalone', r({ chromeProfile: { match, helper: profileHelper } }, { BROWSER_MCP_MODE: 'standalone' }).backend, 'standalone');
		eq('an env endpoint pin still wins', r({ chromeProfile: { match, helper: profileHelper } }, { BROWSER_BRIDGE_PORT: '4000' }).match, 'env');
		// I2: the pin VS Code's MCP registry hands its clients is marked; a client's profile beats it.
		const vscodePin = { BROWSER_BRIDGE_SOCKET: '/tmp/a.sock', BROWSER_BRIDGE_PIN_SOURCE: 'vscode' };
		eq('the extension\'s pin + a profile match: the profile', [r({ chromeProfile: { match, helper: profileHelper } }, vscodePin).backend, r({ chromeProfile: { match, helper: profileHelper } }, vscodePin).endpoints],
			['chrome-profile', [{ socketPath: '\\\\.\\pipe\\p' }]]);
		eq('the extension\'s pin + a profile error: the error, never the pin', [r({ chromeProfile: { match: { kind: 'error', error: 'E' }, helper: profileHelper } }, vscodePin).profileError, r({ chromeProfile: { match: { kind: 'error', error: 'E' }, helper: profileHelper } }, vscodePin).endpoints], ['E', []]);
		eq('the extension\'s pin + a session pinned to the profile: the profile', r({ pinned: 'chrome-profile', chromeProfile: { match, helper: profileHelper } }, vscodePin).backend, 'chrome-profile');
		eq('the extension\'s pin, no profile match: the pin, as before',
			(({ backend, match: m, endpoints }) => ({ backend, m, endpoints }))(r({ chromeProfile: { match: { kind: 'none' }, helper: profileHelper } }, vscodePin)),
			{ backend: 'vscode', m: 'env', endpoints: [{ socketPath: '/tmp/a.sock' }] });
		eq('the extension\'s port pin + a profile match: the profile', r({ chromeProfile: { match, helper: profileHelper } }, { BROWSER_BRIDGE_PORT: '4000', BROWSER_BRIDGE_PIN_SOURCE: 'vscode' }).backend, 'chrome-profile');
		eq('a pin the user set (unmarked) + a profile match: the pin', r({ chromeProfile: { match, helper: profileHelper } }, { BROWSER_BRIDGE_SOCKET: '/tmp/a.sock' }).match, 'env');
		eq('the extension\'s pin + BROWSER_MCP_MODE=vscode: the pin', r({ chromeProfile: { match, helper: profileHelper } }, { ...vscodePin, BROWSER_MCP_MODE: 'vscode' }).match, 'env');
		eq('the extension\'s pin + a session already on VS Code: the pin', r({ pinned: 'vscode', chromeProfile: { match, helper: profileHelper } }, vscodePin).match, 'env');
		eq('a session pinned to VS Code does not switch', r({ pinned: 'vscode', chromeProfile: { match, helper: profileHelper } }).backend, 'vscode');
		eq('a session pinned to standalone does not switch', r({ pinned: 'standalone', chromeProfile: { match, helper: profileHelper } }).backend, 'standalone');
		const lost = [r({ pinned: 'chrome-profile' }), r({ pinned: 'chrome-profile', chromeProfile: { match: { kind: 'none' }, helper: profileHelper } })];
		eq('pinned to the profile with no usable match: fails, never another browser', lost.map(x => [x.backend, typeof x.profileError, x.endpoints.length, x.needsHelperStart]), [['chrome-profile', 'string', 0, false], ['chrome-profile', 'string', 0, false]]);
		eq('BROWSER_MCP_MODE still wins over that', r({ pinned: 'chrome-profile' }, { BROWSER_MCP_MODE: 'vscode' }).backend, 'vscode');
		eq('a session pinned to the profile stays on it', r({ pinned: 'chrome-profile', chromeProfile: { match, helper: profileHelper } }).backend, 'chrome-profile');
		const bad = { kind: 'error', error: 'E' };
		const failing = r({ chromeProfile: { match: bad, helper: profileHelper } });
		eq('an ambiguous name fails, never falls back', [failing.backend, failing.profileError, failing.endpoints, failing.needsHelperStart], ['chrome-profile', 'E', [], false]);
		eq('no match: today\'s routing', r({ chromeProfile: { match: { kind: 'none' }, helper: profileHelper } }).backend, 'vscode');
		eq('no chromeProfile option: today\'s routing', r({}).backend, 'vscode');
		eq('the note names the profile and why', profileNote(r({ chromeProfile: { match, helper: profileHelper } })),
			"Bridge note: Working in your Chrome profile 'Acme Energy' (tabs open in that window). Picked by folder segment 'acme'. If that is the wrong profile, add a \"folders\" entry under \"chromeProfiles\" in ~/.browser-bridge-mcp/config.json.");
		eq('no note for other backends or before a request', [profileNote(r({})), profileNote(null)], [null, null]);
		eq('header encodes a quoted non-ASCII name', encodeProfileHeader("Café 'Ops'"), 'Caf%C3%A9%20\'Ops\'');

		// M9: after starting the profiles helper, the call is resolved again; it must still be the same profile.
		const { profileRecheck, profilesHelperFailure } = await load('src/instances.ts');
		const first = r({ chromeProfile: { match, helper: null } });
		eq('recheck: the same profile, now with an endpoint, goes ahead', profileRecheck(first, r({ chromeProfile: { match, helper: profileHelper } })), null);
		eq('recheck: a profile error now is that error', profileRecheck(first, r({ chromeProfile: { match: { kind: 'error', error: 'E' }, helper: profileHelper } })), 'E');
		const moved = 'The Chrome profile for this session could not be settled while the profiles helper started (Chrome\'s profiles or the config changed). Ask again.';
		eq('recheck: another backend now: refused, never routed there', profileRecheck(first, r({ chromeProfile: { match: { kind: 'none' }, helper: profileHelper } })), moved);
		eq('recheck: another profile now: refused', profileRecheck(first, r({ chromeProfile: { match: { ...match, profile: 'Globex' }, helper: profileHelper } })), moved);
		eq('recheck: still no helper: refused', profileRecheck(first, r({ chromeProfile: { match, helper: null } })), moved);

		// M4: a chrome-profile call that runs past the request timeout says what to do, not "stop the helper".
		// Never "ask again": a click or a script would happen twice.
		eq('profiles helper failure: a timeout says Chrome is slow, and to look before repeating the call',
			profilesHelperFailure('bridge request timed out', true, 'L', 'S', 30000),
			'Chrome took longer than 30 s to answer (a tab in the profile may be asleep or busy). The call may still finish in Chrome, but its answer is lost: check where the page stands before you repeat it.');
		eq('profiles helper failure: anything else is as before',
			profilesHelperFailure('connect ENOENT', false, 'L', 'S', 30000),
			'the Chrome profiles helper is not reachable (connect ENOENT). See L. If it keeps failing, stop it with S (Chrome stays open); the next call starts a new one.');
	}

	// Why the call went to the standalone browser, and what the note says for each reason (R13).
	const { runsUnderVscode, pinsSession, helperVersionWarning } = await load('src/instances.ts');
	const reasonOf = (env, cwd, list, opts) => resolveTarget(env, cwd, list, undefined, undefined, opts).reason;
	eq('reason: BROWSER_MCP_MODE=standalone', reasonOf({ BROWSER_MCP_MODE: 'standalone' }, '/Users/x/src/energica-tool', [energica], { standalone: helper }), 'mode');
	eq('reason: the session is pinned', reasonOf({}, '/Users/x/src/energica-tool', [energica], { standalone: helper, pinned: 'standalone' }), 'pinned');
	eq('reason: no window matched', reasonOf({}, '/Users/x/elsewhere', [energica], { standalone: helper }), 'no-match');
	eq('reason: none on VS Code', reasonOf({}, '/Users/x/src/energica-tool', [energica], { standalone: helper }), undefined);
	const noteFor = (env, cwd, list, opts) => standaloneNote(resolveTarget(env, cwd, list, undefined, undefined, opts));
	eq('standaloneNote: BROWSER_MCP_MODE says that it was the mode',
		noteFor({ BROWSER_MCP_MODE: 'standalone' }, '/Users/x/src/energica-tool', [energica], { standalone: helper }),
		'Bridge note: BROWSER_MCP_MODE=standalone is set, so the call went to the standalone browser window instead of VS Code\'s built-in browser. Say so instead of reporting a plain success.');
	eq('standaloneNote: a pinned session says that it stays',
		noteFor({}, '/Users/x/src/energica-tool', [energica], { standalone: helper, pinned: 'standalone' }),
		'Bridge note: this session\'s first call went to the standalone browser window, and the session stays on it rather than switching browsers mid-task, so this call went there too instead of VS Code\'s built-in browser. Say so instead of reporting a plain success. Restarting the session lets it use VS Code\'s browser.');
	// A pinned session no window matches would land on the standalone browser after a restart too.
	eq('reason: pinned, but no window matches either: no-match',
		reasonOf({}, '/Users/x/elsewhere', [energica], { standalone: helper, pinned: 'standalone' }), 'no-match');
	eq('standaloneNote: a pinned session no window matches does not promise VS Code after a restart',
		noteFor({}, '/Users/x/elsewhere', [energica], { standalone: helper, pinned: 'standalone' }),
		'Bridge note: no VS Code window is registered for this session\'s directory (/Users/x/elsewhere), so the call went to the standalone browser window instead of VS Code\'s built-in browser. Say so instead of reporting a plain success.');

	// R15: a session VS Code started, or one in its terminal, while no window has the bridge registered.
	eq('runsUnderVscode: a VS Code terminal (TERM_PROGRAM)', runsUnderVscode({ TERM_PROGRAM: 'vscode' }), true);
	eq('runsUnderVscode: VS Code\'s process (VSCODE_PID)', runsUnderVscode({ VSCODE_PID: '1234' }), true);
	eq('runsUnderVscode: VS Code\'s CLI hook (VSCODE_IPC_HOOK_CLI)', runsUnderVscode({ VSCODE_IPC_HOOK_CLI: '/tmp/vscode-ipc.sock' }), true);
	eq('runsUnderVscode: another terminal', runsUnderVscode({ TERM_PROGRAM: 'iTerm.app' }), false);
	eq('runsUnderVscode: nothing set', runsUnderVscode({}), false);
	const underVscodeNote = 'Bridge note: this session runs inside VS Code, but no VS Code window has the bridge active (it may still be starting, or be stopped or failed), '
		+ 'so the call went to the standalone browser window instead of VS Code\'s built-in browser. Say so instead of reporting a plain success. '
		+ 'Once a call has driven the standalone browser, this session stays on it; restart the session after the bridge is running to use VS Code\'s browser.';
	eq('standaloneNote: under VS Code with no bridge registered',
		noteFor({}, '/Users/x/elsewhere', [], { standalone: helper, underVscode: true }), underVscodeNote);
	eq('standaloneNote: not under VS Code and no bridge registered: nothing to explain',
		noteFor({}, '/Users/x/elsewhere', [], { standalone: helper, underVscode: false }), null);
	eq('standaloneNote: under VS Code but a window runs the bridge: the no-match text',
		noteFor({}, '/Users/x/elsewhere', [energica], { standalone: helper, underVscode: true }),
		'Bridge note: no VS Code window is registered for this session\'s directory (/Users/x/elsewhere), so the call went to the standalone browser window instead of VS Code\'s built-in browser. Say so instead of reporting a plain success.');
	eq('pinsSession: browser_status alone does not pin', pinsSession('/status'), false);
	eq('pinsSession: a driving call pins', pinsSession('/navigate'), true);
	eq('pinsSession: a read pins', pinsSession('/url?tabId=tab-1'), true);

	// F15: an old helper keeps serving after a rebuild until it exits.
	const stopCommand = 'node "/r/dist/helper.mjs" --stop';
	eq('helperVersionWarning: same version, none', helperVersionWarning('0.10.1', '0.10.1', stopCommand), null);
	eq('helperVersionWarning: an unknown helper version, none', helperVersionWarning('0.10.1', undefined, stopCommand), null);
	eq('helperVersionWarning: a different version says so, and how to fix it', helperVersionWarning('0.11.0', '0.10.1', stopCommand),
		'The standalone helper that is running is version 0.10.1, but this MCP server is version 0.11.0. The helper keeps running the old build until it exits: '
		+ 'stop it with node "/r/dist/helper.mjs" --stop, and the next call starts the current one. Stopping it closes its browser window.');

	// readStandalone: helper.json outlives a hard-killed helper, so its pid must be alive.
	const standaloneHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bbm-standalone-'));
	fs.mkdirSync(path.join(standaloneHome, 'standalone'));
	const helperJson = path.join(standaloneHome, 'standalone', 'helper.json');
	eq('readStandalone: no helper.json gives null', readStandalone(standaloneHome, () => true), null);
	fs.writeFileSync(helperJson, JSON.stringify({ socketPath: helper.socketPath, pid: 4242, startedAt: '2026-12-17T00:00:00.000Z', version: '0.10.1' }, null, 2));
	eq('readStandalone: a live pid gives the helper', readStandalone(standaloneHome, pid => pid === 4242), { socketPath: helper.socketPath, pid: 4242, version: '0.10.1' });
	eq('readStandalone: a dead pid gives null', readStandalone(standaloneHome, () => false), null);
	fs.writeFileSync(helperJson, JSON.stringify({ pid: 4242 }));
	eq('readStandalone: no socket path gives null', readStandalone(standaloneHome, () => true), null);
	fs.writeFileSync(helperJson, '{ not json');
	eq('readStandalone: a corrupt file gives null', readStandalone(standaloneHome, () => true), null);
	fs.rmSync(standaloneHome, { recursive: true, force: true });
}

// ---------------------------------------------------------------------- cli
{
	section('cli — the setup flags of the MCP server');
	const { parseCli, invocation, profilesText, enableProfiles, NPM_PACKAGE } = await load('src/cli.ts');
	eq('no arguments serves MCP', parseCli([]), { kind: 'serve' });
	eq('--version', parseCli(['--version']), { kind: 'version' });
	eq('-v', parseCli(['-v']), { kind: 'version' });
	eq('--help wins over anything else', parseCli(['--stop', '--help']), { kind: 'help' });
	eq('--stop', parseCli(['--stop']), { kind: 'stop', profiles: false });
	eq('--chrome-profiles --stop', parseCli(['--chrome-profiles', '--stop']), { kind: 'stop', profiles: true });
	eq('--stop --chrome-profiles', parseCli(['--stop', '--chrome-profiles']), { kind: 'stop', profiles: true });
	eq('--profiles', parseCli(['--profiles']), { kind: 'profiles' });
	eq('--enable-profiles', parseCli(['--enable-profiles']), { kind: 'enable-profiles' });
	eq('an unknown flag is an error, never served', parseCli(['--port', '3000']).kind, 'error');
	eq('--chrome-profiles alone is an error', parseCli(['--chrome-profiles']).kind, 'error');
	eq('--stop with a stray argument is an error', parseCli(['--stop', 'now']).kind, 'error');
	eq('--version with more is an error', parseCli(['--version', '--profiles']).kind, 'error');

	eq('npx cache (Windows) runs through npx', invocation('C:\\Users\\u\\AppData\\Local\\npm-cache\\_npx\\ab12\\node_modules\\@malharnd\\browser-bridge-mcp\\dist\\mcp-server.mjs'), `npx -y ${NPM_PACKAGE}`);
	eq('npx cache (POSIX) runs through npx', invocation('/home/u/.npm/_npx/ab12/node_modules/@malharnd/browser-bridge-mcp/dist/mcp-server.mjs'), `npx -y ${NPM_PACKAGE}`);
	eq('a global install runs by its path', invocation('/usr/local/lib/node_modules/@malharnd/browser-bridge-mcp/dist/mcp-server.mjs'), 'node "/usr/local/lib/node_modules/@malharnd/browser-bridge-mcp/dist/mcp-server.mjs"');
	eq('a repo build runs by its path', invocation('/repo/dist/mcp-server.mjs'), 'node "/repo/dist/mcp-server.mjs"');

	const listed = profilesText({ profiles: [{ folder: 'Default', name: 'Work' }, { folder: 'Profile 2', name: 'Acme Energy' }], userDataDir: '/ud', enabled: false, configPath: '/h/config.json', run: 'npx -y x' });
	eq('profiles are listed with their folders', listed.includes('  Work         (Default)') && listed.includes('  Acme Energy  (Profile 2)'), true);
	eq('off: says how to turn folder matching on', listed.includes('npx -y x --enable-profiles'), true);
	eq('on: says it is on', profilesText({ profiles: [{ folder: 'Default', name: 'Work' }], userDataDir: '/ud', enabled: true, configPath: '/h/config.json', run: 'x' }).includes('is on (/h/config.json)'), true);
	eq('no profiles: says so', profilesText({ profiles: [], userDataDir: '/ud', enabled: false, configPath: '', run: 'x' }).startsWith('No Chrome profiles found in /ud.'), true);

	const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-cli-'));
	try {
		const file = path.join(home, 'config.json');
		eq('enable: creates the file', enableProfiles(home).ok, true);
		eq('enable: writes enabled', JSON.parse(fs.readFileSync(file, 'utf-8')), { chromeProfiles: { enabled: true } });
		eq('enable: a second run changes nothing', enableProfiles(home).message.startsWith('Already on'), true);
		fs.writeFileSync(file, JSON.stringify({ tabIndicator: 'marker', chromeProfiles: { enabled: false, folders: { '~/a': 'A' } } }));
		eq('enable: keeps the rest of the file', (enableProfiles(home), JSON.parse(fs.readFileSync(file, 'utf-8'))), { tabIndicator: 'marker', chromeProfiles: { enabled: true, folders: { '~/a': 'A' } } });
		fs.writeFileSync(file, '{ not json');
		eq('enable: leaves a broken file alone', [enableProfiles(home).ok, fs.readFileSync(file, 'utf-8')], [false, '{ not json']);
		fs.writeFileSync(file, '[]');
		eq('enable: leaves a non-object alone', enableProfiles(home).ok, false);
		fs.writeFileSync(file, '{"chromeProfiles": true}');
		eq('enable: leaves a non-object chromeProfiles alone', enableProfiles(home).ok, false);
	} finally {
		fs.rmSync(home, { recursive: true, force: true });
	}
}

// -------------------------------------------------------------- output-root
{
	section('outputRoot — where markdown and downloads may go on the standalone backend');
	const { outputRoot, isFsRoot, defaultDownloadPath } = await load('src/output-root.ts');
	// Both rule sets run on any OS: the paths and environment are given, not read.
	const win = {
		roots: [], home: 'C:\\Users\\u\\.browser-bridge-mcp', osHome: 'C:\\Users\\u', platform: 'win32',
		env: { SystemRoot: 'C:\\WINDOWS', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', APPDATA: 'C:\\Users\\u\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
	};
	const winDownloads = 'C:\\Users\\u\\.browser-bridge-mcp\\downloads';
	const atWin = cwd => outputRoot({ ...win, cwd });
	eq('the first client root wins', outputRoot({ ...win, cwd: 'C:\\Windows\\System32', roots: ['C:\\r\\one', 'C:\\r\\two'] }), 'C:\\r\\one');
	eq('win32: a project under home', atWin('C:\\Users\\u\\src\\proj'), 'C:\\Users\\u\\src\\proj');
	eq('win32: a project on another drive', atWin('D:\\work\\proj'), 'D:\\work\\proj');
	eq('win32: home itself', atWin('C:\\Users\\u'), winDownloads);
	eq('win32: home with a lowercase drive letter', atWin('c:\\users\\u'), winDownloads);
	eq('win32: a drive root', atWin('D:\\'), winDownloads);
	eq('win32: System32, where some GUI hosts start their servers', atWin('C:\\Windows\\System32'), winDownloads);
	eq('win32: an app installed under %LOCALAPPDATA%', atWin('C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\app-1.0.0'), winDownloads);
	eq('win32: under %APPDATA%', atWin('C:\\Users\\u\\AppData\\Roaming\\Cursor'), winDownloads);
	eq('win32: under Program Files', atWin('C:\\Program Files\\Cursor\\resources'), winDownloads);
	eq('win32: under Program Files (x86)', atWin('C:\\Program Files (x86)\\Some App'), winDownloads);
	eq('win32: a dot-folder in home', atWin('C:\\Users\\u\\.cursor\\extensions'), winDownloads);
	const nix = { roots: [], home: '/home/u/.browser-bridge-mcp', osHome: '/home/u', platform: 'linux', env: {} };
	const nixDownloads = '/home/u/.browser-bridge-mcp/downloads';
	const atNix = (cwd, o = {}) => outputRoot({ ...nix, cwd, ...o });
	eq('POSIX: a project under home', atNix('/home/u/src/proj'), '/home/u/src/proj');
	eq('POSIX: a project outside home', atNix('/srv/proj'), '/srv/proj');
	eq('POSIX: home itself', atNix('/home/u'), nixDownloads);
	eq('POSIX: the filesystem root', atNix('/'), nixDownloads);
	eq('POSIX: /usr', atNix('/usr/lib/cursor'), nixDownloads);
	eq('POSIX: /opt', atNix('/opt/Cursor'), nixDownloads);
	eq('POSIX: /var', atNix('/var/lib/app'), nixDownloads);
	eq('POSIX: a dot-folder in home', atNix('/home/u/.config/Claude'), nixDownloads);
	const mac = { home: '/Users/u/.browser-bridge-mcp', osHome: '/Users/u', platform: 'darwin' };
	eq('macOS: /Applications', atNix('/Applications/Claude.app/Contents/Resources', mac), '/Users/u/.browser-bridge-mcp/downloads');
	eq('macOS: ~/Library', atNix('/Users/u/Library/Application Support/Claude', mac), '/Users/u/.browser-bridge-mcp/downloads');
	eq('macOS: a project under home', atNix('/Users/u/src/proj', mac), '/Users/u/src/proj');
	eq('isFsRoot: a filesystem root', isFsRoot(path.parse(os.tmpdir()).root), true);
	eq('isFsRoot: a folder is not', isFsRoot(os.tmpdir()), false);
	// The fallback folder is for downloads already: no tmp/downloads inside it.
	const bbmHome = path.join(os.tmpdir(), 'bbm-home');
	eq('defaultDownloadPath: tmp/downloads under a project', defaultDownloadPath([path.join(os.tmpdir(), 'proj')], bbmHome), 'tmp/downloads');
	eq('defaultDownloadPath: the <home>/downloads fallback itself', defaultDownloadPath([path.join(bbmHome, 'downloads')], bbmHome), path.join(bbmHome, 'downloads'));
	eq('defaultDownloadPath: tmp/downloads with no folder', defaultDownloadPath([], bbmHome), 'tmp/downloads');
}

// ---------------------------------------------------------------- clients
{
	section('ClientRegistry — per-session active tab, ownership, and the fallback-path lease');
	const { ClientRegistry, leaseBusyError, FALLBACK_LEASE_TTL_MS } = await load('src/clients.ts');

	// Active-tab resolution
	{
		const reg = new ClientRegistry();
		eq('unknown client, no fallback, resolves to nothing', reg.resolveActive('a', new Set(['t1']), null), null);
		eq('unknown client falls back on the single-tab path', reg.resolveActive('a', new Set(['t1']), 't1'), 't1');

		reg.setActive('a', 't1');
		eq('own active tab wins, no fallback needed', reg.resolveActive('a', new Set(['t1', 't2']), 't2'), 't1');
		eq('never another client\'s tab even without one of its own', reg.resolveActive('b', new Set(['t1']), null), null);

		eq('active tab that closed drops out', reg.resolveActive('a', new Set(['t2']), null), null);
	}

	// A tab the client's page opened: owned, but last as a fallback; and the notice that says so
	{
		const reg = new ClientRegistry();
		reg.setOwner('t1', 'a');
		reg.setOwner('t2', 'a', { last: true });
		eq('with no active tab, the fallback is the tab the client opened, not the one its page opened', reg.resolveActive('a', new Set(['t1', 't2']), null), 't1');
		reg.setOwner('t3', 'a');
		eq('a tab the client opens later still comes first', reg.resolveActive('a', new Set(['t1', 't2', 't3']), null), 't3');
		eq('no notices: nothing to say', reg.takeNotices('a'), []);
		reg.addNotice('a', 'one');
		reg.addNotice('a', 'two');
		eq('notices come out in order, once', [reg.takeNotices('a'), reg.takeNotices('a')], [['one', 'two'], []]);
		eq('another client\'s notices are its own', reg.takeNotices('b'), []);
	}

	// Ownership
	{
		const reg = new ClientRegistry();
		eq('unclaimed tab has no owner', reg.owner('t1'), undefined);
		reg.claimIfUnowned('t1', 'a');
		eq('first claim wins', reg.owner('t1'), 'a');
		reg.claimIfUnowned('t1', 'b');
		eq('a later claim on an owned tab is a no-op', reg.owner('t1'), 'a');
		reg.setOwner('t1', 'b');
		eq('setOwner reassigns outright (unlike claimIfUnowned)', reg.owner('t1'), 'b');

		// "the most recent other tab it owns": falls back to an owned tab once
		// the active one is gone, most-recently-claimed first.
		reg.setOwner('t2', 'c');
		reg.setOwner('t3', 'c');
		eq('falls back to the most recently claimed owned tab', reg.resolveActive('c', new Set(['t2', 't3']), null), 't3');
		reg.setActive('c', 't2');
		eq('an explicitly active tab still wins over ownership recency', reg.resolveActive('c', new Set(['t2', 't3']), null), 't2');
	}

	// Removing a tab (closed / revoked / untracked)
	{
		const reg = new ClientRegistry();
		reg.setActive('a', 't1');
		reg.setOwner('t1', 'a');
		reg.setOwner('t2', 'a');
		reg.removeTab('t1');
		eq('removed tab loses its owner', reg.owner('t1'), undefined);
		eq('removed active tab clears to null, not silently to another owned tab', reg.activeTabId('a'), null);
		eq('other ownership untouched', reg.owner('t2'), 'a');
		eq('falls back to the surviving owned tab once active is gone', reg.resolveActive('a', new Set(['t2']), null), 't2');
	}

	// Fallback-path lease
	{
		const reg = new ClientRegistry();
		const t0 = 1_000_000;
		eq('first controlling call claims the lease', reg.claimLease('a', t0), { ok: true });
		eq('the same client refreshes its own lease', reg.claimLease('a', t0 + 1000), { ok: true });
		const blocked = reg.claimLease('b', t0 + 2000);
		eq('a different client is refused while the lease is live', blocked, { ok: false, since: t0 + 1000 });
		// A blocked attempt has no side effect: the lease is still 'a's, unmoved.
		eq('a refused claim does not steal the lease', reg.claimLease('b', t0 + 2000), { ok: false, since: t0 + 1000 });
	}
	{
		// touchLease: refreshes only the current holder, never a bystander.
		const reg = new ClientRegistry();
		const t0 = 1_000_000;
		reg.claimLease('a', t0);
		reg.touchLease('b', t0 + 3000); // b does not hold it — no-op
		eq('touchLease is a no-op for a client that does not hold the lease', reg.claimLease('b', t0 + 3000).ok, false);
		reg.touchLease('a', t0 + 3000); // a refreshes its own
		eq('touchLease refreshes the holder\'s lease', reg.claimLease('b', t0 + 3000 + FALLBACK_LEASE_TTL_MS - 1).ok, false);
	}
	{
		// Past the TTL from the last refresh, the tab is up for grabs again.
		const reg = new ClientRegistry();
		const t0 = 1_000_000;
		reg.claimLease('a', t0);
		eq('lease expires after the TTL', reg.claimLease('b', t0 + FALLBACK_LEASE_TTL_MS + 1), { ok: true });
	}
	{
		// release() frees a held lease immediately, without waiting out the TTL.
		const reg = new ClientRegistry();
		const t0 = 1_000_000;
		reg.claimLease('a', t0);
		reg.release('a');
		eq('release frees a held lease immediately', reg.claimLease('b', t0 + 1), { ok: true });
	}
	{
		// The client cap evicts the least-recently-used session, not the
		// oldest busy one, and takes its ownership claims with it.
		const reg = new ClientRegistry();
		reg.setOwner('t1', 'a');
		for (let i = 0; i < 199; i++) reg.setActive(`c${i}`, 'x');
		reg.setActive('a', 't1');
		reg.setActive('late', 'x');
		eq('a recently used client survives the cap', reg.activeTabId('a'), 't1');
		eq('the least-recently-used client is evicted', reg.activeTabId('c0'), null);
		for (let i = 0; i < 200; i++) reg.setActive(`d${i}`, 'x');
		eq('an evicted client loses its ownership claims', reg.owner('t1'), undefined);
	}
	{
		// The lease guards the one fallback tab; once that tab is gone, the
		// next session must be able to drive the tab it relaunches.
		const reg = new ClientRegistry();
		const t0 = 1_000_000;
		reg.claimLease('a', t0);
		reg.removeTab('tab-main');
		eq('closing the fallback tab frees its lease', reg.claimLease('b', t0 + 1), { ok: true });
	}

	// release() also drops ownership and active-tab state
	{
		const reg = new ClientRegistry();
		reg.setActive('a', 't1');
		reg.setOwner('t1', 'a');
		reg.setOwner('t2', 'a');
		reg.release('a');
		eq('released client has no active tab', reg.activeTabId('a'), null);
		eq('released client\'s ownership claims are gone', [reg.owner('t1'), reg.owner('t2')], [undefined, undefined]);
	}

	// leaseBusyError: pure formatting, checked without the HTTP layer.
	eq('reports a fresh lease in seconds', leaseBusyError(0, 15_000).includes('15s ago'), true);
	eq('reports an older lease in minutes', leaseBusyError(0, 3 * 60_000).includes('3m ago'), true);
	eq('names the two ways it frees up', leaseBusyError(0, 0).includes('frees up when that session ends or after 5 minutes idle'), true);
}

// ------------------------------------------------------------- claude-config
{
	section('readClaudeConfig — never treat an unreadable ~/.claude.json as empty');
	const { readClaudeConfig } = await load('src/claude-config.ts');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbm-claude-config-'));
	const file = name => path.join(dir, name);
	try {
		eq('a missing file starts fresh', await readClaudeConfig(file('missing.json')), {});

		fs.writeFileSync(file('ok.json'), JSON.stringify({ projects: { a: 1 }, mcpServers: {} }));
		eq('a valid file is returned as-is', await readClaudeConfig(file('ok.json')), { projects: { a: 1 }, mcpServers: {} });

		// The failures that used to come back as {} and get written over the
		// user's real config: Claude Code mid-write, hand-edited, or BOM'd.
		fs.writeFileSync(file('partial.json'), '{"projects": {"a": 1');
		eq('a truncated file is refused', await readClaudeConfig(file('partial.json')), null);
		fs.writeFileSync(file('comma.json'), '{"projects": {},}');
		eq('a trailing comma is refused', await readClaudeConfig(file('comma.json')), null);
		fs.writeFileSync(file('bom.json'), '﻿{"projects": {}}');
		eq('a BOM is refused', await readClaudeConfig(file('bom.json')), null);
		fs.writeFileSync(file('array.json'), '[]');
		eq('a non-object top level is refused', await readClaudeConfig(file('array.json')), null);
		eq('a directory (EISDIR) is refused, not treated as missing', await readClaudeConfig(dir), null);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// ------------------------------------------------- cdp-tab: event buffering
{
	section('CDPTab buffers — redirects and duplicate download events');
	const { CDPTab } = await load('src/cdp-tab.ts');
	const newTab = () => new CDPTab('t', { appendLine() {} });
	// handleEvent is private in TS only; driving it exercises the real routing.
	const emit = (tab, method, params) => tab.handleEvent(method, params);
	const request = (requestId, url, redirectResponse) => ({
		requestId, type: 'Document', request: { method: 'GET', url },
		...(redirectResponse ? { redirectResponse } : {}),
	});

	{
		const tab = newTab();
		emit(tab, 'Network.requestWillBeSent', request('r1', 'http://x.com/'));
		emit(tab, 'Network.requestWillBeSent', request('r1', 'https://x.com/', { status: 301, statusText: 'Moved Permanently' }));
		emit(tab, 'Network.responseReceived', { requestId: 'r1', response: { status: 200, statusText: 'OK' } });
		eq('each redirect hop gets its own status', tab.network.map(e => [e.url, e.status]), [['http://x.com/', 301], ['https://x.com/', 200]]);
	}

	{
		// The first hop is evicted while the second is still in flight: the
		// eviction must not take the live hop's map slot with it.
		const tab = newTab();
		emit(tab, 'Network.requestWillBeSent', request('r1', 'http://x.com/'));
		for (let i = 0; i < 199; i++) emit(tab, 'Network.requestWillBeSent', request(`f${i}`, `https://x.com/f${i}`));
		emit(tab, 'Network.requestWillBeSent', request('r1', 'https://x.com/', { status: 302, statusText: 'Found' }));
		emit(tab, 'Network.responseReceived', { requestId: 'r1', response: { status: 200, statusText: 'OK' } });
		eq('buffer stays capped', tab.network.length, 200);
		eq('evicting an old hop keeps the live hop recording', tab.network.at(-1).status, 200);
	}

	{
		const tab = newTab();
		const begin = { guid: 'g1', url: 'https://x.com/a.zip', suggestedFilename: 'a.zip' };
		emit(tab, 'Page.downloadWillBegin', begin);
		emit(tab, 'Browser.downloadWillBegin', begin);
		emit(tab, 'Browser.downloadProgress', { guid: 'g1', state: 'completed', totalBytes: 10, receivedBytes: 10 });
		eq('Page.* + Browser.* announce one download once', tab.downloads.length, 1);
		eq('the single entry receives progress', tab.downloads[0].state, 'completed');
	}
}

// ------------------------------------------------------ http-server: endpoint
{
	section('bridge endpoint — the bridge answers over its platform transport (unix socket / named pipe)');
	const { socketPathFor, ensureSocketsDir } = await load('src/socket-path.ts');
	const { BridgeServer } = await load('src/http-server.ts');
	await ensureSocketsDir();
	const socketPath = socketPathFor(`unit-test-${process.pid}`);
	const server = new BridgeServer({}, { appendLine() {} });
	await server.startOnSocket(socketPath);
	try {
		const status = await new Promise((resolve, reject) => {
			const req = http.get({ socketPath, path: '/unit-test', timeout: 5000 }, res => { res.resume(); resolve(res.statusCode); });
			req.on('timeout', () => req.destroy(new Error('no response within 5s')));
			req.on('error', reject);
		});
		eq('a request over the endpoint gets an HTTP response', status, 404);
	} finally {
		await server.stop();
	}
}

// ------------------------------------------- http-server: observer, backend, shutdown
{
	section('bridge server — request observer, /status backend, /shutdown');
	// One bundle, so the server and the test share the tab host registered in platform.ts.
	const core = await loadTogether(`
		export { BridgeServer } from './src/http-server';
		export { CDPManager } from './src/cdp';
		export { setTabHost } from './src/platform';
		export { createVscodeTabHost } from './src/vscode-host';
		export { socketPathFor, ensureSocketsDir } from './src/socket-path';
	`);
	core.setTabHost(core.createVscodeTabHost());
	const log = { appendLine() {} };
	const server = new core.BridgeServer(new core.CDPManager(log), log);
	const observed = [];
	server.setRequestObserver(r => observed.push(r));
	await core.ensureSocketsDir();
	const socketPath = core.socketPathFor(`unit-test-observer-${process.pid}`);
	await server.startOnSocket(socketPath);
	const call = (method, urlPath, headers = {}) => new Promise((resolve, reject) => {
		const req = http.request({ socketPath, path: urlPath, method, headers, timeout: 5000 }, res => {
			let body = '';
			res.setEncoding('utf-8');
			res.on('data', chunk => { body += chunk; });
			res.on('end', () => {
				let json = null;
				try { json = JSON.parse(body); } catch { /* not JSON */ }
				resolve({ status: res.statusCode, json });
			});
		});
		req.on('timeout', () => req.destroy(new Error('no response within 5s')));
		req.on('error', reject);
		req.end();
	});
	try {
		await call('POST', '/client/release', { 'X-Bridge-Client': 'c1', 'X-Bridge-Client-Pid': '4321' });
		eq('the observer sees /client/release with its client and pid', observed.at(-1), { clientId: 'c1', clientPid: 4321, path: '/client/release' });

		const status = await call('GET', '/status', { 'X-Bridge-Client': 'c2', 'X-Bridge-Client-Pid': 'abc' });
		eq('a pid that is not a positive integer is left out', [observed.at(-1).clientId, observed.at(-1).clientPid, observed.at(-1).path], ['c2', undefined, '/status']);
		eq('the VS Code bridge reports backend "vscode"', status.json?.data?.backend, 'vscode');

		await call('GET', '/status');
		eq('a request with no client headers is observed with neither', [observed.at(-1).clientId, observed.at(-1).clientPid], [undefined, undefined]);

		const before = observed.length;
		const page = await call('GET', '/status', { Origin: 'https://evil.example' });
		eq('a browser-originated request is refused before the observer', [page.status, observed.length], [403, before]);

		eq('/shutdown is not a route on the VS Code bridge', (await call('POST', '/shutdown')).status, 404);
		let shutdowns = 0;
		server.setShutdownHandler(() => { shutdowns++; });
		const accepted = await call('POST', '/shutdown');
		await new Promise(r => setTimeout(r, 50));
		eq('with a shutdown handler, /shutdown answers ok and runs it once', [accepted.json?.ok, shutdowns], [true, 1]);
		eq('/shutdown keeps the browser-origin guard', [(await call('POST', '/shutdown', { Origin: 'https://evil.example' })).status, shutdowns], [403, 1]);
	} finally {
		await server.stop();
	}
}

// ------------------------------------------- http-server: wording per backend
{
	section('bridge wording — VS Code notes and settings only on the vscode backend');
	const { forwardedKeyNote } = await load('src/http-server.ts');
	const vscodeKeyNote = 'VS Code forwards this key to its own keybindings after the page\'s keydown listeners run: browser-native defaults (popover/dialog close on Escape, F-key actions) do not fire in the integrated browser. Close a popover with browser_eval `el.hidePopover()` or `dialog.requestClose()` instead.';
	eq('vscode: Escape carries the key note, unchanged', forwardedKeyNote('vscode', 'Escape', []), vscodeKeyNote);
	eq('vscode: an F-key carries it', forwardedKeyNote('vscode', 'F5', []), vscodeKeyNote);
	eq('vscode: a Control chord carries it', forwardedKeyNote('vscode', 'a', ['Control']), vscodeKeyNote);
	eq('vscode: a plain key does not', forwardedKeyNote('vscode', 'a', ['Shift']), undefined);
	eq('standalone: Escape has no note (Chrome runs its own defaults)', forwardedKeyNote('standalone', 'Escape', []), undefined);
	eq('standalone: nor a chord', forwardedKeyNote('standalone', 'k', ['Meta']), undefined);

	// Through a real bridge with a stand-in host of each kind.
	const core = await loadTogether(`
		export { BridgeServer } from './src/http-server';
		export { CDPManager } from './src/cdp';
		export { setTabHost, setSettings } from './src/platform';
		export { socketPathFor, ensureSocketsDir } from './src/socket-path';
	`);
	const stubHost = kind => ({ kind, supportsMultiTab: () => true, userTabCount: () => 2, openTab: async () => { throw new Error('not in this test'); } });
	const allow = value => core.setSettings({ tabIndicator: () => 'number', tabIndicatorMarker: () => '●', allowAllExistingTabs: () => value });
	const log = { appendLine() {} };
	const server = new core.BridgeServer(new core.CDPManager(log), log);
	server.setEnsureBrowser(async () => { throw new Error('Could not start the browser (chrome): no answer over the debugging pipe in 15s'); });
	await core.ensureSocketsDir();
	const socketPath = core.socketPathFor(`unit-test-wording-${process.pid}`);
	await server.startOnSocket(socketPath);
	const call = (method, urlPath, body, extraHeaders = {}) => new Promise((resolve, reject) => {
		const payload = body ? JSON.stringify(body) : undefined;
		const headers = { ...extraHeaders, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) };
		const req = http.request({ socketPath, path: urlPath, method, headers, timeout: 5000 }, res => {
			let text = '';
			res.setEncoding('utf-8');
			res.on('data', chunk => { text += chunk; });
			res.on('end', () => { try { resolve(JSON.parse(text)); } catch { reject(new Error(`not JSON: ${text.slice(0, 200)}`)); } });
		});
		req.on('timeout', () => req.destroy(new Error('no response within 5s')));
		req.on('error', reject);
		req.end(payload);
	});
	try {
		core.setTabHost(stubHost('vscode'));
		allow(false);
		const vsRead = await call('GET', '/url');
		eq('vscode: the no_drivable_page error is unchanged', vsRead.error, 'No drivable page. 2 page(s) are open in the integrated browser, but the bridge only drives tabs it opened.');
		eq('vscode: its hint is unchanged', vsRead.hint, 'Open your own page with browser_navigate (url, no tabId) or browser_tab_open — same browser, same cookies, but a fresh load. To work in the user\'s existing pages instead, they must enable browserBridgeMcp.allowAllExistingTabs.');
		eq('vscode: the tabAccess note is unchanged', (await call('GET', '/status')).data?.tabAccess?.note,
			'Default: the bridge drives ONLY tabs it opened itself. Tabs you opened are detached and calls on their tabId fail; browser_tab_open / browser_navigate create bridge-owned tabs, so agents still work. Set browserBridgeMcp.allowAllExistingTabs to true to let agents drive tabs you opened.');
		allow(true);
		eq('vscode: the all-tabs note is unchanged', (await call('GET', '/status')).data?.tabAccess?.note,
			'browserBridgeMcp.allowAllExistingTabs is on: the bridge drives every browser tab in this window, including ones you opened. VS Code\'s share/unshare does NOT affect this — sharing is Copilot\'s consent gate for its own tools, and the proposed API exposes no sharing state here. To revoke access: close the tab, turn this setting off, or stop the bridge (Browser Bridge MCP: Stop).');
		eq('vscode: a failed launch keeps its plain error', (await call('POST', '/navigate', { url: 'about:blank' })).error, 'Failed to launch browser');

		core.setTabHost(stubHost('standalone'));
		allow(false);
		const read = await call('GET', '/url');
		const vscodeWords = text => /browserBridgeMcp|integrated browser|Browser Bridge MCP: Stop/.test(text ?? '');
		eq('standalone: no_drivable_page names the standalone browser', [read.reason, read.error], ['no_drivable_page', 'No drivable page. 2 page(s) are open in the standalone browser, but the bridge only drives tabs it opened.']);
		eq('standalone: its hint names config.json and the environment variable, not a VS Code setting',
			[read.hint?.includes('config.json'), read.hint?.includes('BROWSER_MCP_ALLOW_ALL_EXISTING_TABS=1'), vscodeWords(read.hint)], [true, true, false]);
		const note = (await call('GET', '/status')).data?.tabAccess?.note;
		eq('standalone: the tabAccess note names config.json, not a VS Code setting', [note?.includes('config.json'), vscodeWords(note)], [true, false]);
		allow(true);
		const allNote = (await call('GET', '/status')).data?.tabAccess?.note;
		eq('standalone: the all-tabs note says how to stop the helper', [allNote?.includes('--stop'), vscodeWords(allNote)], [true, false]);
		eq('standalone: a failed launch says why', (await call('POST', '/navigate', { url: 'about:blank' })).error,
			'Failed to launch browser: Could not start the browser (chrome): no answer over the debugging pipe in 15s');

		// The Chrome-profiles helper: Chrome's own words, the client's own count, never a VS Code setting.
		const stop = 'node "C:/x/dist/helper.mjs" --chrome-profiles --stop';
		const askedFor = [];
		core.setTabHost({ ...stubHost('chrome-profile'), stopCommand: stop, userTabCount: clientId => { askedFor.push(clientId); return 2; } });
		allow(false);
		const cpRead = await call('GET', '/url', undefined, { 'X-Bridge-Client': 'k' });
		eq('chrome-profile: no_drivable_page names this Chrome profile', [cpRead.reason, cpRead.error], ['no_drivable_page', 'No drivable page. 2 page(s) are open in this Chrome profile, but the bridge only drives tabs it opened.']);
		eq('chrome-profile: the user tabs counted are the requesting client\'s', askedFor.at(-1), 'k');
		eq('chrome-profile: the hint is the standalone one (config.json, the env variable, its stop command)',
			[cpRead.hint?.includes('config.json'), cpRead.hint?.includes('BROWSER_MCP_ALLOW_ALL_EXISTING_TABS=1'), cpRead.hint?.includes(stop), vscodeWords(cpRead.hint)], [true, true, true, false]);
		const cpAccess = (await call('GET', '/status')).data?.tabAccess;
		const cpNoteSays = n => [n?.includes('config.json'), n?.includes(stop), n?.includes('does not close Chrome'), n?.includes('tabs in other Chrome profiles are never reachable'), vscodeWords(n)];
		eq('chrome-profile: bridge-owned-only, and the note says where to change it, how to stop, and that other profiles are out of reach',
			[cpAccess?.mode, ...cpNoteSays(cpAccess?.note)], ['bridge-owned-only', true, true, true, true, false]);
		allow(true);
		const cpAllAccess = (await call('GET', '/status')).data?.tabAccess;
		eq('chrome-profile: all-tabs, with the same promises', [cpAllAccess?.mode, ...cpNoteSays(cpAllAccess?.note)], ['all-tabs', true, true, true, true, false]);
		eq('chrome-profile: a failed connection answers with its own message',
			(await call('POST', '/navigate', { url: 'about:blank' })).error, 'Could not start the browser (chrome): no answer over the debugging pipe in 15s');
		eq('chrome-profile: no VS Code key note (Chrome runs its own defaults)', forwardedKeyNote('chrome-profile', 'Escape', []), undefined);
	} finally {
		await server.stop();
	}
}

// ------------------------------------------------------------------ a tab Chrome is not drawing
{
	section('stall guard — fast, clear failures on a tab Chrome is not drawing');
	const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
	const core = await loadTogether(`
		export { BridgeServer, notShowingError, notShowingHint, STALL_CHECK_MS, pointFrom, targetError } from './src/http-server';
		export { CDPManager, joinedTabNotice } from './src/cdp';
		export { setTabHost, setSettings } from './src/platform';
		export { socketPathFor, ensureSocketsDir } from './src/socket-path';
	`);
	eq('the guard waits 8 s by default (above the ~5 s a minimized window takes to answer a mouse move)', core.STALL_CHECK_MS, 8000);
	const minimizedText = core.notShowingError('minimized', 8400);
	eq('minimized: says so, how long, and what to do', [/its window is minimized/.test(minimizedText), /nothing came back in 8 s/.test(minimizedText), /bring the Chrome window to the front/.test(minimizedText)], [true, true, true]);
	const hiddenText = core.notShowingError('hidden', 8000);
	eq('hidden: names a background tab and a covered window, and that reading still works', [/background tab/.test(hiddenText), /covered/.test(hiddenText), /browser_snapshot/.test(hiddenText)], [true, true, true]);
	eq('the eval hint names requestAnimationFrame', /requestAnimationFrame/.test(core.notShowingHint('hidden')), true);
	eq('a point needs finite x and y', [core.pointFrom({ x: 1, y: 2 }), core.pointFrom({ x: 1 }), core.pointFrom({ x: '1', y: 2 }), core.pointFrom({ x: NaN, y: 2 }), core.pointFrom(undefined)], [{ x: 1, y: 2 }, undefined, undefined, undefined, undefined]);
	eq('selector or point: exactly one', [core.targetError('#a', undefined), core.targetError(undefined, { x: 1, y: 1 }), core.targetError('#a', { x: 1, y: 1 }), core.targetError('', undefined)],
		[undefined, undefined, 'Pass only one of selector, nodeId, and x with y.', 'Missing target: pass selector, nodeId (from browser_snapshot), or x and y.']);
	eq('or a nodeId, also alone', [core.targetError(undefined, undefined, '12'), core.targetError('#a', undefined, 12), core.targetError(undefined, { x: 1, y: 1 }, 12)].map(e => e?.slice(0, 13)), [undefined, 'Pass only one', 'Pass only one']);
	eq('the joined-tab notice names both tabs, the number, and where calls go',
		core.joinedTabNotice('tab-new', 2, 'tab-old', 'tab-old'),
		'A page in your tab tab-old opened a new tab, which joined this session: tab-new (number 2). Calls without a tabId still go to tab-old. Pass tabId: "tab-new" to work in the new tab, or close it with browser_tab_close.');

	core.setTabHost({ kind: 'standalone', supportsMultiTab: () => true, userTabCount: () => 0, openTab: async () => { throw new Error('not in this test'); } });
	core.setSettings({ tabIndicator: () => 'off', tabIndicatorMarker: () => '●', allowAllExistingTabs: () => true });
	const log = { appendLine() {} };
	const manager = new core.CDPManager(log);
	const server = new core.BridgeServer(manager, log);
	server.stallCheckMs = 200;
	/** A stand-in tab: `visibility` is what the page says, `screenshotMs` how long a screenshot takes (Infinity: never). */
	const page = { visibility: 'hidden', screenshotMs: Infinity, evalTimesOut: false };
	const stub = {
		tabId: 'tab-stub', bridgeOwned: true, url: 'https://example.test/', title: 'stub', displayNumber: 1, state: 'connected', transport: 'websocket',
		async send(method, params) {
			if (method === 'Page.captureScreenshot') {
				if (page.screenshotMs === Infinity) return new Promise(() => {});
				await sleep(page.screenshotMs);
				return { data: 'iVBORstub' };
			}
			if (method === 'Runtime.evaluate' && params?.expression === 'document.visibilityState') return { result: { value: page.visibility } };
			if (method === 'Runtime.evaluate' && params?.expression === 'slow') return sleep(400).then(() => ({ result: { value: 'done' } }));
			if (method === 'Runtime.evaluate' && page.evalTimesOut) throw new Error('CDP request timed out after 30000ms: Runtime.evaluate');
			return { result: { value: undefined } };
		},
		async refreshTitle() {},
		// As a tab the bridge could not have Chrome draw.
		drawn: false,
		drawLingerMs: 100,
		held: 0,
		async keepDrawing() { this.held++; return this.drawn; },
	};
	manager['tabs'].set(stub.tabId, stub);
	await core.ensureSocketsDir();
	const socketPath = core.socketPathFor(`unit-test-stall-${process.pid}`);
	await server.startOnSocket(socketPath);
	const call = (method, urlPath, body) => new Promise((resolve, reject) => {
		const payload = body ? JSON.stringify(body) : '';
		const started = Date.now();
		const req = http.request({ socketPath, path: urlPath, method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: 5000 }, res => {
			let text = '';
			res.setEncoding('utf-8');
			res.on('data', chunk => { text += chunk; });
			res.on('end', () => { try { resolve({ ...JSON.parse(text), ms: Date.now() - started }); } catch { reject(new Error(`not JSON: ${text.slice(0, 200)}`)); } });
		});
		req.on('timeout', () => req.destroy(new Error('no response within 5s')));
		req.on('error', reject);
		req.end(payload);
	});
	try {
		const stalled = await call('GET', '/screenshot?tabId=tab-stub');
		eq('a screenshot that hangs on a hidden tab fails after the check, saying why',
			[stalled.ok, /stopped drawing this tab/.test(stalled.error ?? ''), stalled.ms < 2000], [false, true, true]);

		page.screenshotMs = 600;
		const late = await call('GET', '/screenshot?tabId=tab-stub');
		eq('the guard answers first even when the call finishes later', [late.ok, /stopped drawing/.test(late.error ?? '')], [false, true]);
		await sleep(700);
		stub.drawn = true;
		const drawn = await call('GET', '/screenshot?tabId=tab-stub');
		eq('a hidden tab the bridge keeps drawn is just slow: it keeps waiting too', [drawn.ok, drawn.data], [true, 'iVBORstub']);
		stub.drawn = false;
		page.visibility = 'visible';
		const after = await call('GET', '/screenshot?tabId=tab-stub');
		eq('a showing tab keeps waiting past the check, and the late answer earlier broke nothing', [after.ok, after.data], [true, 'iVBORstub']);

		stub.drawn = true;
		const slow = await call('POST', '/eval', { expression: 'slow', tabId: 'tab-stub', timeoutMs: 100 });
		const before = stub.held;
		const collected = await call('POST', '/eval/result', { evalId: slow.evalId });
		const during = stub.held;
		await sleep(200);
		eq('a script that outlives its call: its tab is kept drawn until it is done, no longer', [slow.ok, collected.data, during - before >= 3, stub.held], [false, 'done', true, during]);
		stub.drawn = false;

		page.evalTimesOut = true;
		page.visibility = 'hidden';
		const evaluated = await call('POST', '/eval', { expression: 'new Promise(r => requestAnimationFrame(r))', tabId: 'tab-stub' });
		eq('an eval that timed out on a hidden tab says why', [evaluated.ok, evaluated.error?.startsWith('CDP request timed out'), /requestAnimationFrame/.test(evaluated.error ?? '')], [false, true, true]);
		page.visibility = 'visible';
		const plain = await call('POST', '/eval', { expression: 'x', tabId: 'tab-stub' });
		eq('on a showing tab the timeout error is unchanged', plain.error, 'CDP request timed out after 30000ms: Runtime.evaluate');
	} finally {
		manager['tabs'].delete(stub.tabId);
		await server.stop();
	}
}

// ------------------------------------------------------------------ late results
{
	section('late results of a script');
	const sleep = ms => new Promise(r => setTimeout(r, ms));
	const { LateResults, waitFrom, MAX_EVAL_WAIT_MS } = await load('src/late-results.ts');
	eq('how long to wait: 30 s, or what was asked', [waitFrom(undefined), waitFrom(1500), waitFrom(MAX_EVAL_WAIT_MS)], [{ ms: 30000 }, { ms: 1500 }, { ms: 120000 }]);
	const refused = 'timeoutMs must be a number of milliseconds from 100 to 120000.';
	eq('anything else is refused', [0, 99, 120001, '5000', NaN, null].map(v => waitFrom(v).error), Array(6).fill(refused));

	const late = new LateResults({ keepMs: 150, max: 2 });
	const after = (ms, value) => sleep(ms).then(() => value);
	eq('done in time: the value, and nothing kept', [await late.wait(after(5, 'v'), 1000, 'a'), late.size], [{ done: true, value: 'v' }, 0]);
	const slow = await late.wait(after(80, 'late'), 10, 'a');
	eq('not done: an id', [slow.done, typeof slow.id, late.size], [false, 'string', 1]);
	eq('another session cannot collect it', await late.collect(slow.id, 10, 'b'), undefined);
	eq('collected too early: still that id', await late.collect(slow.id, 10, 'a'), { done: false, id: slow.id });
	eq('collected: the value, once', [await late.collect(slow.id, 1000, 'a'), await late.collect(slow.id, 10, 'a')], [{ done: true, value: 'late' }, undefined]);
	const failing = await late.wait(sleep(30).then(() => { throw new Error('page gone'); }), 5, 'a');
	await sleep(60);
	eq('a failure is kept too, and never an unhandled rejection', await late.collect(failing.id, 10, 'a').catch(e => e.message), 'page gone');
	const unclaimed = await late.wait(after(20, 'x'), 5, 'a');
	await sleep(300);
	eq('nobody came for it: dropped', [await late.collect(unclaimed.id, 10, 'a'), late.size], [undefined, 0]);
	const [one, two, three] = [await late.wait(after(1000), 1, 'a'), await late.wait(after(20, '2'), 1, 'a'), (await sleep(40), await late.wait(after(1000), 1, 'a'))];
	eq('full: a finished one makes room before one still running', [await late.collect(two.id, 1, 'a'), (await late.collect(one.id, 1, 'a'))?.done, (await late.collect(three.id, 1, 'a'))?.done], [undefined, false, false]);
}

// ------------------------------------------------------------------ platform
{
	section('platform — host-neutral seam');
	const { Emitter, settings } = await load('src/platform.ts');

	const emitter = new Emitter();
	const calls = [];
	emitter.event(e => calls.push(`a${e}`));
	const sub = emitter.event(e => calls.push(`b${e}`));
	emitter.fire(1);
	eq('fire reaches both listeners in order', calls, ['a1', 'b1']);
	sub.dispose();
	emitter.fire(2);
	eq('a disposed listener is not called', calls, ['a1', 'b1', 'a2']);
	emitter.dispose();
	let threw = false;
	try { emitter.fire(3); } catch { threw = true; }
	eq('fire after dispose does not throw', threw, false);

	const isolated = new Emitter();
	const seen = [];
	isolated.event(() => { throw new Error('boom'); });
	isolated.event(e => seen.push(e));
	const realError = console.error;
	console.error = () => {};
	let isolatedThrew = false;
	try { isolated.fire(7); } catch { isolatedThrew = true; } finally { console.error = realError; }
	eq('a throwing listener does not stop later ones', seen, [7]);
	eq('a throwing listener does not reach the firer', isolatedThrew, false);

	const s = settings();
	eq('settings defaults', [s.tabIndicator(), s.tabIndicatorMarker(), s.allowAllExistingTabs()], ['number', '●', false]);

	for (const entry of ['src/cdp-tab.ts', 'src/cdp.ts', 'src/http-server.ts', 'src/sharing.ts']) {
		let error = '';
		try { await loadNoVscode(entry); } catch (e) { error = String(e.message ?? e).split('\n')[0]; }
		eq(`${entry} bundles without the vscode stub`, error, '');
	}
}

// ------------------------------------------ fixes from the full tool test
{
	section('full tool test fixes — eval errors, profile URL guard, background tabs, slices, unknown tab ids');
	const m = await load('src/http-server.ts');

	// browser_eval: a rejected promise puts its message in exceptionDetails, not in result.
	const rejected = {
		result: { type: 'object', value: {} },
		exceptionDetails: { text: 'Uncaught (in promise) Error: eval-rejected-test', exception: { type: 'object', subtype: 'error', className: 'Error', description: 'Error: eval-rejected-test\n    at <anonymous>:1:16' } },
	};
	eq('a rejected Error keeps its message', m.evalErrorText(rejected), 'Error: eval-rejected-test\n    at <anonymous>:1:16');
	const syncThrow = {
		result: { type: 'object', subtype: 'error', className: 'Error', description: 'Error: sync-test\n    at <anonymous>:1:13' },
		exceptionDetails: { text: 'Uncaught', exception: { type: 'object', className: 'Error', description: 'Error: sync-test\n    at <anonymous>:1:13' } },
	};
	eq('a thrown Error keeps its message', m.evalErrorText(syncThrow), 'Error: sync-test\n    at <anonymous>:1:13');
	eq('a rejected string keeps its value', m.evalErrorText({ result: { type: 'string', value: 'plain' }, exceptionDetails: { text: 'Uncaught (in promise)', exception: { type: 'string', value: 'plain' } } }), 'Uncaught (in promise) plain');
	eq('with nothing to say, a generic message', m.evalErrorText({ result: {}, exceptionDetails: {} }), 'Evaluation error');

	// Error text: an Error's message, never "Error: " twice once the MCP layer prefixes it.
	eq('errorText of an Error is its message', m.errorText(new Error('Cannot navigate to invalid URL')), 'Cannot navigate to invalid URL');
	eq('errorText of a string is the string', m.errorText('plain'), 'plain');

	// Chrome profile: only web pages, never local files or Chrome's own pages.
	for (const url of ['https://example.com/', 'http://127.0.0.1:3000/x', 'about:blank', 'data:text/html,hi', 'blob:https://example.com/abc', 'not a url at all']) {
		eq(`profile guard allows ${url}`, m.profileUrlRefusal(url), undefined);
	}
	for (const url of ['file:///C:/Windows/win.ini', 'chrome://version', 'CHROME://settings/passwords', ' chrome://settings', 'view-source:file:///C:/x', 'chrome-extension://abc/page.html', 'devtools://devtools/bundled/x.html', 'edge://settings', 'about:settings', 'chrome-untrusted://x', 'javascript:alert(1)', 'view-source:chrome://version']) {
		const refusal = m.profileUrlRefusal(url);
		eq(`profile guard refuses ${url}`, typeof refusal === 'string' && refusal.includes('Chrome profile'), true);
	}

	// Page.navigate reports some failures in `errorText` and still resolves.
	eq('a refused navigation is a failure', m.navigationFailure({ frameId: 'f', errorText: 'net::ERR_UNSAFE_PORT' }), 'Navigation failed: net::ERR_UNSAFE_PORT');
	eq('an error page with no content says its HTTP status', m.navigationFailure({ errorText: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' }, { status: 404, statusText: 'Not Found' }), 'Navigation failed: the server answered HTTP 404 Not Found, with no page to show (net::ERR_HTTP_RESPONSE_CODE_FAILURE)');
	eq('a status from before is not blamed for a network failure', m.navigationFailure({ errorText: 'net::ERR_CONNECTION_REFUSED' }, { status: 200 }), 'Navigation failed: net::ERR_CONNECTION_REFUSED');
	eq('ERR_ABORTED (a download, or a navigation the page replaced) is not', m.navigationFailure({ frameId: 'f', errorText: 'net::ERR_ABORTED' }), undefined);
	eq('a clean navigation is not', m.navigationFailure({ frameId: 'f', loaderId: 'l' }), undefined);

	// Screenshot slices: the last slice cannot scroll past the bottom of the page.
	eq('slice 0 starts at the top', m.sliceTop(0, 889, 4532), 0);
	eq('a middle slice starts at slice × viewport', m.sliceTop(2, 889, 4532), 1778);
	eq('the last slice starts one viewport above the bottom', m.sliceTop(5, 889, 4532), 3643);
	eq('a page shorter than the viewport starts at 0', m.sliceTop(0, 889, 500), 0);

	// Background tabs: touch input and some emulation only reach a tab that is showing.
	const fakeSend = (states, { front = true } = {}) => {
		const calls = [];
		let i = 0;
		const send = async (method) => {
			calls.push(method);
			if (method === 'Page.bringToFront') {
				if (!front) throw new Error('not supported');
				i = Math.min(i + 1, states.length - 1);
				return {};
			}
			return { result: { value: states[i] } };
		};
		return { send, calls };
	};
	{
		const f = fakeSend(['visible']);
		eq('a showing tab is left alone', [await m.bringToFrontIfHidden(f.send, { timeoutMs: 100, pollMs: 5 }), f.calls.includes('Page.bringToFront')], ['visible', false]);
	}
	{
		const f = fakeSend(['hidden', 'visible']);
		eq('a background tab is brought to the front', [await m.bringToFrontIfHidden(f.send, { timeoutMs: 100, pollMs: 5 }), f.calls.includes('Page.bringToFront')], ['brought', true]);
	}
	{
		// Chrome can take more than 2 s to show the tab, or need asking again.
		const calls = [];
		let fronts = 0;
		const send = async (method) => {
			calls.push(method);
			if (method === 'Page.bringToFront') { fronts++; return {}; }
			return { result: { value: fronts >= 2 ? 'visible' : 'hidden' } };
		};
		const outcome = await m.bringToFrontIfHidden(send, { timeoutMs: 400, pollMs: 5, retryMs: 50 });
		eq('a tab that ignores the first bringToFront is asked again', [outcome, fronts >= 2], ['brought', true]);
		eq('by default it waits 5 s for the tab to show', m.BRING_TO_FRONT_TIMEOUT_MS, 5000);
	}
	{
		const f = fakeSend(['hidden'], { front: false });
		const t0 = Date.now();
		const outcome = await m.bringToFrontIfHidden(f.send, { timeoutMs: 100, pollMs: 5 });
		eq('a tab that cannot be brought forward says so, quickly', [outcome, Date.now() - t0 < 1000], ['hidden', true]);
	}
	// Chrome reports the front tab of a covered or minimized window as hidden too, and
	// cannot raise that window itself: the error must say so, and who can fix it.
	eq('the hidden-tab touch error names a covered or minimized window and asks for the user',
		[/covered/.test(m.HIDDEN_TOUCH_ERROR), /minimized/.test(m.HIDDEN_TOUCH_ERROR), /ask the user/i.test(m.HIDDEN_TOUCH_ERROR), /browser_emulate \{reset:true\}/.test(m.HIDDEN_TOUCH_ERROR)],
		[true, true, true, true]);
	eq('the emulate-reset note for a hidden tab names a covered window too', /covered/.test(m.HIDDEN_RESET_NOTE ?? ''), true);

	// Touch landing: say so when Chrome moved a touch off the element asked for.
	const moved = m.touchLanding('#thumb', { landedOn: 'input#keys', onTarget: false });
	eq('a moved touch reports where it landed', [moved?.landedOn, /moved the touch from #thumb to input#keys/.test(moved?.warning ?? '')], ['input#keys', true]);
	eq('a touch on its element adds nothing', m.touchLanding('#thumb', { landedOn: 'div#thumb', onTarget: true }), undefined);
	eq('no pointerdown seen adds nothing', m.touchLanding('#thumb', null), undefined);
	eq('a touch at x/y that landed on the element there adds nothing', m.touchLanding(undefined, { landedOn: 'div#thumb', expected: 'div#thumb', onTarget: true }), undefined);
	const movedXY = m.touchLanding(undefined, { landedOn: 'input#keys', expected: 'div#thumb', onTarget: false });
	eq('a touch at x/y that Chrome moved reports it, naming the element at that point', [movedXY?.landedOn, /div#thumb/.test(movedXY?.warning ?? ''), /input#keys/.test(movedXY?.warning ?? '')], ['input#keys', true, true]);

	// A touchStart Chrome holds (a minimized window) must not hang the call, nor land later.
	{
		const calls = [];
		const send = (method, params) => { calls.push(params?.type ?? method); return params?.type === 'touchStart' ? new Promise(() => {}) : Promise.resolve({}); };
		const t0 = Date.now();
		const taken = await m.startTouch(send, { x: 1, y: 2 }, 50);
		eq('a held touchStart gives up in time and queues a touchCancel', [taken, Date.now() - t0 < 1000, calls], [false, true, ['touchStart', 'touchCancel']]);
	}
	{
		const calls = [];
		const send = async (method, params) => { calls.push(params?.type ?? method); return {}; };
		eq('a touchStart Chrome takes is not cancelled', [await m.startTouch(send, { x: 1, y: 2 }, 50), calls], [true, ['touchStart']]);
	}
	{
		const send = async () => { throw new Error('Target closed'); };
		let err;
		try { await m.startTouch(send, { x: 1, y: 2 }, 50); } catch (e) { err = e.message; }
		eq('a touchStart that fails still throws', err, 'Target closed');
	}
	eq('the held-touch error says it was cancelled and asks for the user', [/cancelled/.test(m.touchHeldError()), /ask the user/i.test(m.touchHeldError()), /3 s/.test(m.touchHeldError())], [true, true, true]);
	eq('the minimized-window touch error says so and asks for the user', [/minimized/.test(m.MINIMIZED_TOUCH_ERROR), /ask the user/i.test(m.MINIMIZED_TOUCH_ERROR)], [true, true]);

	// Page.navigate answers once the new page has started, not once it is ready: wait for its DOM.
	{
		const states = [['old', 'complete'], ['L1', 'loading'], ['L1', 'loading'], ['L1', 'interactive']];
		let i = -1;
		const step = () => states[Math.min(i, states.length - 1)];
		const send = async (method) => {
			if (method === 'Page.getFrameTree') { i++; return { frameTree: { frame: { loaderId: step()[0] } } }; }
			return { result: { value: step()[1] } };
		};
		eq('navigate waits past the old page and a loading one, until the new DOM is ready', [await m.waitForDocument(send, 'L1', { pollMs: 1 }), i], [true, 3]);
	}
	{
		const send = async (method) => method === 'Page.getFrameTree' ? { frameTree: { frame: { loaderId: 'old' } } } : { result: { value: 'complete' } };
		const t0 = Date.now();
		eq('a page that never commits gives up at the limit', [await m.waitForDocument(send, 'L2', { timeoutMs: 60, pollMs: 5 }), Date.now() - t0 < 1000], [false, true]);
	}
	{
		let n = 0;
		const send = async (method) => { if (method === 'Page.getFrameTree' && n++ === 0) throw new Error('Execution context was destroyed'); return method === 'Page.getFrameTree' ? { frameTree: { frame: { loaderId: 'L3' } } } : { result: { value: 'complete' } }; };
		eq('a context torn down mid-read is asked again', await m.waitForDocument(send, 'L3', { pollMs: 1 }), true);
	}

	// Navigation status: from the network log, by loaderId.
	{
		const log = [
			{ requestId: 'L1', type: 'Document', status: 301 },
			{ requestId: 'x', type: 'Script', status: 200 },
			{ requestId: 'L1', type: 'Document', status: 404, statusText: 'Not Found' },
		];
		eq('the last hop of the navigation wins', m.documentStatus(log, 'L1'), { status: 404, statusText: 'Not Found' });
		eq('an unknown loaderId gives nothing', m.documentStatus(log, 'L2'), undefined);
		eq('without a loaderId, the latest top-level document', m.documentStatus([...log, { requestId: 'f', type: 'Document', target: 'iframe', status: 500 }]), { status: 404, statusText: 'Not Found' });
		eq('a response not in yet gives nothing', m.documentStatus([{ requestId: 'L3', type: 'Document' }], 'L3'), undefined);
		eq('a 200 adds only the status', m.statusFields({ status: 200 }), { status: 200 });
		const f404 = m.statusFields({ status: 404, statusText: 'Not Found' });
		eq('a 404 adds a warning', [f404.status, /HTTP 404 Not Found/.test(f404.warning ?? '')], [404, true]);
		eq('no status adds nothing', m.statusFields(undefined), {});
	}

	// Wiring: a Chrome-profile bridge refuses those URLs before touching a tab, and an
	// unknown tab id on the log endpoints is an error, not an empty list.
	const core = await loadTogether(`
		export { BridgeServer } from './src/http-server';
		export { CDPManager } from './src/cdp';
		export { setTabHost } from './src/platform';
		export { socketPathFor, ensureSocketsDir } from './src/socket-path';
	`);
	core.setTabHost({ kind: 'chrome-profile', supportsMultiTab: () => true, userTabCount: () => 0, openTab: async () => { throw new Error('openTab must not be reached'); } });
	const log = { appendLine() {} };
	const server = new core.BridgeServer(new core.CDPManager(log), log);
	await core.ensureSocketsDir();
	const socketPath = core.socketPathFor(`unit-test-fixes-${process.pid}`);
	await server.startOnSocket(socketPath);
	const send = (method, urlPath, body) => new Promise((resolve, reject) => {
		const payload = body ? JSON.stringify(body) : '';
		const req = http.request({ socketPath, path: urlPath, method, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'X-Bridge-Client': 'c1' }, timeout: 5000 }, res => {
			let text = '';
			res.setEncoding('utf-8');
			res.on('data', chunk => { text += chunk; });
			res.on('end', () => { try { resolve(JSON.parse(text)); } catch { resolve({ raw: text }); } });
		});
		req.on('timeout', () => req.destroy(new Error('no response within 5s')));
		req.on('error', reject);
		req.end(payload);
	});
	try {
		const nav = await send('POST', '/navigate', { url: 'file:///C:/Windows/win.ini' });
		eq('/navigate refuses a file URL in a Chrome profile', [nav.ok, String(nav.error).includes('Chrome profile')], [false, true]);
		const open = await send('POST', '/tab/open', { url: 'chrome://settings' });
		eq('/tab/open refuses a chrome:// URL in a Chrome profile', [open.ok, String(open.error).includes('Chrome profile')], [false, true]);
		for (const p of ['/console', '/network', '/downloads']) {
			const r = await send('GET', `${p}?tabId=tab-nope`);
			eq(`${p} with an unknown tabId is an error`, [r.ok, r.error], [false, 'No tab with id tab-nope']);
		}
		const cleared = await send('POST', '/network/clear?tabId=tab-nope');
		eq('/network/clear with an unknown tabId is an error', [cleared.ok, cleared.error], [false, 'No tab with id tab-nope']);
	} finally {
		await server.stop();
	}
}

// ------------------------------------------------- screenshots: sized to the page's CSS px
{
	section('capture — a position in a screenshot is a position for a click');
	const m = await load('src/capture.ts');
	const view = { innerWidth: 985, innerHeight: 641, devicePixelRatio: 1.65, zoom: 1.1, scale: 1, pageX: 0, pageY: 150, contentWidth: 2000, contentHeight: 3000 };
	const round = clip => clip && Object.fromEntries(Object.entries(clip).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));
	eq('zoomed page on a scaled display: the clip is in zoomed px, and scaled back to CSS px', round(m.cssClip(view, false)), { x: 0, y: 165, width: 1083.5, height: 705.1, scale: 0.606 });
	eq('full page: the whole document, from its top', round(m.cssClip(view, true)), { x: 0, y: 0, width: 2200, height: 3300, scale: 0.606 });
	eq('an unscaled page is captured as it is', m.cssClip({ ...view, devicePixelRatio: 1, zoom: 1 }, false), undefined);
	eq('zoomed out so far that the ratio is 1 again: still clipped, or a full page would be cut off', round(m.cssClip({ ...view, devicePixelRatio: 1, zoom: 0.5 }, true)), { x: 0, y: 0, width: 1000, height: 1500, scale: 1 });
	eq('a phone page shown zoomed out is captured at its CSS size too', round(m.cssClip({ ...view, innerWidth: 980, innerHeight: 1750, devicePixelRatio: 1, zoom: 1, scale: 0.4, pageY: 0 }, false)), { x: 0, y: 0, width: 980, height: 1750, scale: 1 });
	eq('no metrics, or senseless ones: no clip', [m.cssClip(undefined, false), m.cssClip({ ...view, devicePixelRatio: 0 }, false), m.cssClip({ ...view, innerWidth: 0 }, false)], [undefined, undefined, undefined]);

	const png = (w, h) => { const b = Buffer.alloc(33); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b.toString('base64'); };
	eq('the size is read from the image itself', [m.pngSize(png(985, 641)), m.pngSize('iVBORstub'), m.pngSize('')], [{ width: 985, height: 641 }, undefined, undefined]);
	eq('what was captured: pixels, CSS size, and the ratio between them', m.imageInfo(png(985, 641), view, false), { width: 985, height: 641, cssWidth: 985, cssHeight: 641, scale: 1 });
	eq('a device-size image says its ratio', m.imageInfo(png(1625, 1058), view, false)?.scale, 1.65);
	eq('a full page carries where the viewport is', m.imageInfo(png(2000, 3000), view, true), { width: 2000, height: 3000, cssWidth: 2000, cssHeight: 3000, scale: 1, fullPage: true, scrollX: 0, scrollY: 150 });
	eq('nothing to say without the page\'s size', m.imageInfo(png(10, 10), undefined, false), undefined);

	eq('said with the image: use positions as they are', /985×641 px.*same as the page's CSS pixels.*x and y/.test(m.describeImage({ width: 985, height: 641, cssWidth: 985, cssHeight: 641, scale: 1 })), true);
	eq('or divide by the ratio', /divide.*by 1\.65/.test(m.describeImage({ width: 1625, height: 1058, cssWidth: 985, cssHeight: 641, scale: 1.65 })), true);
	eq('on a full page, subtract the scroll position', /subtract.*0.*150/.test(m.describeImage({ width: 2000, height: 3000, cssWidth: 2000, cssHeight: 3000, scale: 1, fullPage: true, scrollX: 0, scrollY: 150 })), true);
}

// ------------------------------------------------- console and network filters
{
	section('log filters — the one failing call among sixty modules');
	const m = await load('src/log-filters.ts');
	const net = [
		{ requestId: '1', method: 'GET', url: 'http://x/a.js', status: 200, type: 'Script' },
		{ requestId: '2', method: 'POST', url: 'http://x/api', status: 400, type: 'Fetch' },
		{ requestId: '3', method: 'GET', url: 'http://x/down', type: 'XHR', failed: 'net::ERR_CONNECTION_REFUSED' },
		{ requestId: '4', method: 'GET', url: 'http://x/left', type: 'Fetch', failed: 'net::ERR_ABORTED', canceled: true },
		{ requestId: '5', method: 'GET', url: 'http://x/pending', type: 'Fetch' },
		{ requestId: '6', method: 'GET', url: 'http://x/gone', status: 503, type: 'Document' },
	];
	const ids = q => { const r = m.filterNetwork(net, q); return r.error ?? r.entries.map(e => e.requestId).join(''); };
	eq('failed: error statuses and requests that never got an answer, not cancelled or pending ones', ids({ failed: true }), '236');
	eq('status: one code, or a class', [ids({ status: '400' }), ids({ status: '5xx' }), ids({ status: '2XX' })], ['2', '6', '1']);
	eq('type and method, in any case', [ids({ type: 'fetch' }), ids({ method: 'post' })], ['245', '2']);
	eq('filters combine, with the URL text too', ids({ failed: true, type: 'Fetch', filter: '/api' }), '2');
	eq('no filter: everything', ids({}), '123456');
	eq('a status that is neither is refused, not ignored', /404.*4xx/.test(ids({ status: 'bad' })), true);

	const log = (type, text, timestamp, extra) => ({ type, text, timestamp, ...extra });
	const cons = [log('log', 'a', 1), log('warning', 'w', 2), log('error', 'e', 3), log('exception', 'x', 4), log('debug', 'd', 5), log('assert', 's', 6), log('info', 'i', 7)];
	const types = level => m.consoleAtLevel(cons, level).map(e => e.type);
	eq('level error: errors, uncaught exceptions and failed asserts', types('error'), ['error', 'exception', 'assert']);
	eq('level warning adds warnings', types('warning'), ['warning', 'error', 'exception', 'assert']);
	eq('level info leaves out only debug', types('info').includes('debug'), false);
	eq('level debug, or none: everything', [types('debug').length, types(undefined).length], [7, 7]);

	const vue = [
		log('warning', '[Vue warn]: Missing prop\n at <Row id=1>', 1), log('warning', '[Vue warn]: Missing prop\n at <Row id=2>', 2),
		log('log', 'same', 3), log('log', 'other', 4), log('log', 'same', 5), log('log', 'n 1', 6), log('log', 'n 2', 7),
	];
	eq('exact: only true repeats merge, at the last one\'s place, with a count and the first time', m.groupConsole(vue, 'exact').map(e => [e.text.split('\n')[0], e.timestamp, e.count, e.firstTimestamp]),
		[['[Vue warn]: Missing prop', 1, undefined, undefined], ['[Vue warn]: Missing prop', 2, undefined, undefined], ['other', 4, undefined, undefined], ['same', 5, 2, 3], ['n 1', 6, undefined, undefined], ['n 2', 7, undefined, undefined]]);
	eq('similar: the same first line apart from numbers', m.groupConsole(vue, 'similar').map(e => [e.text.split('\n')[0], e.count]), [['[Vue warn]: Missing prop', 2], ['other', undefined], ['same', 2], ['n 2', 2]]);
	eq('none: left alone', m.groupConsole(vue, 'none').length, 7);
	eq('another type, tab or frame is not a repeat', m.groupConsole([log('log', 'q', 1), log('error', 'q', 2), log('log', 'q', 3, { tabId: 't' }), log('log', 'q', 4, { target: 'iframe' })], 'exact').length, 4);

	const { CDPTab } = await load('src/cdp-tab.ts');
	const tab = new CDPTab('t', { appendLine() {} });
	for (const id of ['r1', 'r2']) tab.handleEvent('Network.requestWillBeSent', { requestId: id, type: 'Fetch', request: { method: 'GET', url: 'http://x/' } });
	tab.handleEvent('Network.loadingFailed', { requestId: 'r1', errorText: 'net::ERR_CONNECTION_REFUSED', canceled: false });
	tab.handleEvent('Network.loadingFailed', { requestId: 'r2', errorText: 'net::ERR_ABORTED', canceled: true });
	eq('a request that never got an answer says why', tab.network.map(e => [e.failed, e.canceled]), [['net::ERR_CONNECTION_REFUSED', undefined], ['net::ERR_ABORTED', true]]);
}

// ------------------------------------------------------------------ manifest
{
	section('manifest — every contributed command is registered and every setting is read');
	const manifest = JSON.parse(fs.readFileSync('package.json', 'utf-8'));
	const source = fs.readdirSync('src')
		.filter(file => file.endsWith('.ts'))
		.map(file => fs.readFileSync(path.join('src', file), 'utf-8'))
		.join('\n');
	// extension.ts registers each command through `registerCmd('<name>', …)`, under both namespaces.
	for (const { command } of manifest.contributes.commands) {
		const name = command.slice(command.indexOf('.') + 1);
		eq(`command ${command} is registered`, source.includes(`registerCmd('${name}'`) || source.includes(`registerCommand('${command}'`), true);
	}
	// A setting is read with `get`, `inspect` or `migratedGet`: by its full key, or by its
	// short key on a configuration scoped to the namespace.
	for (const key of [manifest.contributes.configuration].flat().flatMap(c => Object.keys(c.properties ?? {}))) {
		const name = key.slice(key.indexOf('.') + 1);
		const read = new RegExp(`\\b(get|inspect|migratedGet)(<[^>]*>)?\\('(${key}|${name})'`);
		eq(`setting ${key} is read`, read.test(source), true);
	}
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) {
	console.log(`${failures} FAILED`);
	process.exit(1);
}
