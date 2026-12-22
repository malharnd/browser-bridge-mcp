/**
 * Tests the npm package as a user gets it: installs the packed tarball into a
 * scratch project and runs the installed server, through its `bin` and by path.
 * Needs no network: the package has no dependencies.
 *
 * Run with `npm run test:npm`, after `npm run npm:pack`.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf-8'));
const NAME = '@malharnd/browser-bridge-mcp';
const tarball = path.join(root, 'build', `malharnd-browser-bridge-mcp-${pkg.version}.tgz`);
const win = process.platform === 'win32';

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

if (!fs.existsSync(tarball)) {
	console.log(`FAIL ${path.relative(root, tarball)} is missing. Build it first with \`npm run npm:pack\`.`);
	process.exit(1);
}

// npm is a .cmd script on Windows, which only a shell runs.
const npm = (args, cwd) => execFileSync(win ? 'npm.cmd' : 'npm', args, { cwd, encoding: 'utf-8', shell: win, stdio: ['ignore', 'pipe', 'pipe'] });

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-npm-'));
try {
	console.log('\npackage contents');
	const listing = JSON.parse(npm(['pack', '--dry-run', '--json', path.join(root, 'build', 'npm')], scratch))[0];
	eq('ships only the server, the helper, README, the licenses and package.json',
		listing.files.map(f => f.path).sort(), ['LICENSE', 'README.md', 'THIRD-PARTY-NOTICES.txt', 'dist/helper.mjs', 'dist/mcp-server.mjs', 'package.json']);

	const project = path.join(scratch, 'project');
	fs.mkdirSync(project);
	fs.writeFileSync(path.join(project, 'package.json'), '{ "private": true }\n');
	npm(['install', '--no-audit', '--no-fund', '--offline', tarball], project);
	const installed = path.join(project, 'node_modules', ...NAME.split('/'));
	const manifest = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf-8'));

	console.log('\nmanifest');
	eq('name', manifest.name, NAME);
	eq('version follows the root package.json', manifest.version, pkg.version);
	eq('mcpName ties it to the MCP Registry entry', manifest.mcpName, 'io.github.malharnd/browser-bridge-mcp');
	eq('bin', manifest.bin, { 'browser-bridge-mcp': 'dist/mcp-server.mjs' });
	eq('no dependencies to install', [manifest.dependencies, manifest.devDependencies], [undefined, undefined]);
	eq('public on publish', manifest.publishConfig, { access: 'public' });
	const server = JSON.parse(fs.readFileSync('server.json', 'utf-8'));
	eq('server.json names this package and version', [server.name, server.version, server.packages[0].identifier, server.packages[0].version],
		[manifest.mcpName, pkg.version, NAME, pkg.version]);
	eq('server.json description fits the registry (100 characters)', server.description.length <= 100, true);

	const serverFile = path.join(installed, 'dist', 'mcp-server.mjs');
	const home = path.join(scratch, 'home');
	const userData = path.join(scratch, 'chrome');
	fs.mkdirSync(userData);
	fs.writeFileSync(path.join(userData, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Work' }, 'Profile 2': { name: 'Acme' } } } }));
	const env = { ...process.env, BROWSER_MCP_HOME: home, BROWSER_MCP_CHROME_USER_DATA: userData };
	const run = (...args) => {
		const r = spawnSync(process.execPath, [serverFile, ...args], { env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
		return { code: r.status, out: r.stdout, err: r.stderr };
	};

	console.log('\ncommand line');
	eq('--version', run('--version'), { code: 0, out: `${pkg.version}\n`, err: '' });
	const bin = spawnSync(win ? 'npm.cmd' : 'npm', ['exec', '--offline', '--', 'browser-bridge-mcp', '--version'], { cwd: project, env, encoding: 'utf-8', shell: win });
	eq('the bin runs it (npm exec, as npx does)', [bin.status, bin.stdout.trim()], [0, pkg.version]);
	const help = run('--help');
	eq('--help', [help.code, help.out.includes('Usage: node "'), help.out.includes('--enable-profiles')], [0, true, true]);
	eq('an unknown flag exits 2 and says so', [run('--port', '1').code, run('--port', '1').err.startsWith('Unknown arguments: --port 1.')], [2, true]);
	const profiles = run('--profiles');
	eq('--profiles lists them', [profiles.code, profiles.out.includes('Work  (Default)'), profiles.out.includes('Acme  (Profile 2)')], [0, true, true]);
	eq('--enable-profiles', run('--enable-profiles').code, 0);
	eq('--enable-profiles wrote the config', JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf-8')), { chromeProfiles: { enabled: true } });
	eq('--profiles now says it is on', run('--profiles').out.includes('Matching by project folder is on'), true);
	eq('--stop with none running', run('--stop'), { code: 0, out: 'No standalone browser helper is running.\n', err: '' });
	eq('--chrome-profiles --stop with none running', run('--chrome-profiles', '--stop'), { code: 0, out: 'No Chrome profiles helper is running.\n', err: '' });

	console.log('\nMCP over stdio');
	const reply = await new Promise(resolve => {
		const child = spawn(process.execPath, [serverFile], { env, stdio: ['pipe', 'pipe', 'inherit'] });
		const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 15_000);
		let out = '';
		const answers = [];
		child.stdout.setEncoding('utf-8');
		child.stdout.on('data', chunk => {
			out += chunk;
			let newline;
			while ((newline = out.indexOf('\n')) !== -1) {
				answers.push(JSON.parse(out.slice(0, newline)));
				out = out.slice(newline + 1);
				if (answers.length === 1) {
					child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
					child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
				} else {
					clearTimeout(timer);
					// Killed rather than closed, so that it does not contact a running bridge on exit.
					child.kill('SIGKILL');
					resolve(answers);
				}
			}
		});
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'npm-package-test', version: '0' } } }) + '\n');
	});
	eq('answers initialize with its name and version', reply && [reply[0].result.serverInfo.name, reply[0].result.serverInfo.version], ['browser-bridge-mcp', pkg.version]);
	eq('lists the browser tools', reply && reply[1].result.tools.some(t => t.name === 'browser_navigate'), true);
} finally {
	fs.rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures) {
	console.log(`${failures} FAILED`);
	process.exit(1);
}
