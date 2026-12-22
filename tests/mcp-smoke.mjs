/**
 * Smoke test for the shipped MCP server: spawns the built `dist/mcp-server.mjs`
 * and checks that it answers an MCP `initialize` over stdio. A crash at startup,
 * or a stray write to stdout before the reply, fails it. Then checks that every
 * tool carries a title and says whether it only reads, which plugin directories
 * require and clients use to decide when to ask the user first.
 *
 * Run with `npm run test:smoke`, after a build (`npm run package` or `npm run compile`).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const SERVER = 'dist/mcp-server.mjs';
if (!fs.existsSync(SERVER)) {
	console.log(`FAIL ${SERVER} is missing. Build it first with \`npm run package\`.`);
	process.exit(1);
}

const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'inherit'] });

/** Ends the test. Kills the server instead of closing stdin, so that it does not contact a running bridge on exit. */
const finish = failure => {
	clearTimeout(timer);
	child.kill('SIGKILL');
	console.log(failure ? `FAIL ${failure}` : 'MCP server answers initialize over stdio, and every tool is labelled');
	process.exit(failure ? 1 : 0);
};
const timer = setTimeout(() => finish('no response within 10s'), 10_000);

child.on('exit', code => finish(`server exited with code ${code} before answering`));

/** Tools that change nothing: not the page, the browser, or a file. Everything else must not claim to be read-only. */
const READ_ONLY = [
	'browser_console', 'browser_dom', 'browser_downloads', 'browser_network', 'browser_pixel', 'browser_screenshot',
	'browser_screenshot_slice', 'browser_snapshot', 'browser_status', 'browser_tab_list', 'browser_url',
];
/** Tools that change what the browser shows, but no data. */
const HARMLESS = ['browser_emulate', 'browser_hover', 'browser_scroll', 'browser_tab_activate', 'browser_tab_open'];

const checkTools = tools => {
	const wrong = tools.filter(t => {
		const a = t.annotations ?? {};
		const readOnly = READ_ONLY.includes(t.name);
		return !t.title || a.title !== t.title || a.readOnlyHint !== readOnly
			|| a.destructiveHint !== (!readOnly && !HARMLESS.includes(t.name));
	});
	const missing = [...READ_ONLY, ...HARMLESS].filter(name => !tools.some(t => t.name === name));
	if (wrong.length) return `tools with a missing or wrong label: ${wrong.map(t => t.name).join(', ')}`;
	if (missing.length) return `labelled tools that do not exist: ${missing.join(', ')}`;
	const titles = new Set(tools.map(t => t.title));
	return titles.size === tools.length ? undefined : 'two tools share a title';
};

let stdout = '';
child.stdout.setEncoding('utf-8');
child.stdout.on('data', chunk => {
	stdout += chunk;
	let newline;
	while ((newline = stdout.indexOf('\n')) !== -1) {
		const line = stdout.slice(0, newline);
		stdout = stdout.slice(newline + 1);
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			finish(`a stdout line is not JSON-RPC: ${line}`);
			return;
		}
		if (message.id === 1 && message.result?.serverInfo?.name) {
			child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
			child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
		} else if (message.id === 2 && message.result?.tools?.length) {
			finish(checkTools(message.result.tools));
			return;
		} else {
			finish(`unexpected response: ${JSON.stringify(message)}`);
			return;
		}
	}
});

child.stdin.write(JSON.stringify({
	jsonrpc: '2.0',
	id: 1,
	method: 'initialize',
	params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-smoke', version: '0' } },
}) + '\n');
