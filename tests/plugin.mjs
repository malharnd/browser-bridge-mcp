/**
 * Tests the Claude Code plugin as a user gets it: a copy of only the `plugin/`
 * folder, started the way its `.mcp.json` says.
 *
 * Run with `npm run test:plugin`, after `npm run plugin:build`.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
const json = file => JSON.parse(fs.readFileSync(file, 'utf-8'));

const pkg = json('package.json');
const manifest = json('plugin/.claude-plugin/plugin.json');
const entry = json('.claude-plugin/marketplace.json').plugins[0];
eq('plugin.json follows the package version', manifest.version, pkg.version);
eq('the marketplace lists it under the same name', [entry.name, entry.source], [manifest.name, './plugin']);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-plugin-test-'));
try {
	const copy = path.join(scratch, 'browser-bridge');
	fs.cpSync('plugin', copy, { recursive: true });
	const files = fs.readdirSync(copy, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name));
	eq('every file is under the 5 MiB a plugin directory accepts', files.filter(f => fs.statSync(f).size >= 5 * 1024 * 1024), []);
	eq('no package.json, which would make Claude Code install packages', files.filter(f => path.basename(f) === 'package.json'), []);

	const { command, args } = json(path.join(copy, '.mcp.json')).mcpServers.bridge;
	eq('starts with node', command, 'node');
	const env = { ...process.env, BROWSER_MCP_HOME: path.join(scratch, 'home') };
	const child = spawn(process.execPath, args.map(a => a.replace('${CLAUDE_PLUGIN_ROOT}', copy)), { env, cwd: scratch, stdio: ['pipe', 'pipe', 'inherit'] });
	const replies = await new Promise(resolve => {
		const timer = setTimeout(() => resolve(null), 15_000);
		const answers = [];
		let out = '';
		child.stdout.setEncoding('utf-8');
		child.stdout.on('data', chunk => {
			out += chunk;
			let newline;
			while ((newline = out.indexOf('\n')) !== -1) {
				answers.push(JSON.parse(out.slice(0, newline)));
				out = out.slice(newline + 1);
				if (answers.length === 2) { clearTimeout(timer); resolve(answers); return; }
				child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
				child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
			}
		});
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'plugin-test', version: '0' } } }) + '\n');
	});
	const gone = new Promise(resolve => child.once('exit', resolve));
	child.kill('SIGKILL');
	await gone;
	eq('answers with the package version', replies?.[0].result.serverInfo.version, pkg.version);
	const tools = replies?.[1].result.tools ?? [];
	eq('lists the browser tools', tools.some(t => t.name === 'browser_navigate'), true);
	const prefix = `mcp__plugin_${manifest.name}_bridge__`;
	eq('no tool name passes 64 characters once Claude Code adds its prefix', tools.map(t => prefix + t.name).filter(n => n.length > 64), []);
} finally {
	fs.rmSync(scratch, { recursive: true, force: true });
}

console.log(`${checks - failures}/${checks} checks passed`);
if (failures) process.exit(1);
