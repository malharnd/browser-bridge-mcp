#!/usr/bin/env node
/**
 * Lay out the npm package `@malharnd/browser-bridge-mcp` in `build/npm/`.
 *
 * The package is only the MCP server and its helper, both self-contained
 * bundles from `npm run package`, so it has no dependencies to install and
 * `npx` starts it at once. Its package.json is written here from the root one,
 * which stays the one place the version is set; the root package.json is the
 * VS Code extension's and is never published to npm.
 *
 * Run `npm run npm:pack` rather than this file: it builds first and packs after.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'build', 'npm');
const read = file => fs.readFileSync(path.join(root, file), 'utf-8');
const fail = message => {
	console.error(`build-npm: ${message}`);
	process.exit(1);
};

const pkg = JSON.parse(read('package.json'));
const server = JSON.parse(read('server.json'));
const NAME = '@malharnd/browser-bridge-mcp';
const MCP_NAME = 'io.github.malharnd/browser-bridge-mcp';

// server.json is what the MCP Registry lists; it must describe this exact package.
const npmEntry = server.packages?.find(p => p.registryType === 'npm');
if (server.name !== MCP_NAME) fail(`server.json name is ${server.name}, expected ${MCP_NAME}`);
if (server.version !== pkg.version || npmEntry?.version !== pkg.version) {
	fail(`server.json says version ${server.version} (package ${npmEntry?.version}), package.json says ${pkg.version}. Set both to the same.`);
}
if (npmEntry?.identifier !== NAME) fail(`server.json's npm package is ${npmEntry?.identifier}, expected ${NAME}`);

const FILES = ['dist/mcp-server.mjs', 'dist/helper.mjs'];
for (const file of FILES) {
	const full = path.join(root, file);
	if (!fs.existsSync(full)) fail(`${file} is missing. Run \`npm run package\` first.`);
	// A development build points at a .map file that the package does not ship.
	if (fs.readFileSync(full, 'utf-8').includes('//# sourceMappingURL=')) {
		fail(`${file} is a development build. Run \`npm run package\` first.`);
	}
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'dist'), { recursive: true });
for (const file of FILES) fs.copyFileSync(path.join(root, file), path.join(out, file));
for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.txt']) fs.copyFileSync(path.join(root, file), path.join(out, file));
fs.copyFileSync(path.join(root, 'npm', 'README.md'), path.join(out, 'README.md'));

const manifest = {
	name: NAME,
	version: pkg.version,
	description: 'MCP server that lets AI agents drive a real browser: your own signed-in Chrome profile, a Chrome or Edge window of its own, or VS Code\'s integrated browser.',
	mcpName: MCP_NAME,
	license: pkg.license,
	author: pkg.author,
	repository: { type: 'git', url: `git+${pkg.repository.url}` },
	homepage: pkg.homepage,
	bugs: pkg.bugs,
	keywords: [...new Set([...pkg.keywords, 'mcp-server', 'model-context-protocol', 'chrome', 'browser-automation'])],
	bin: { 'browser-bridge-mcp': 'dist/mcp-server.mjs' },
	files: [...FILES, 'THIRD-PARTY-NOTICES.txt'],
	engines: { node: '>=22' },
	publishConfig: { access: 'public' },
};
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`build-npm: ${NAME}@${pkg.version} laid out in ${path.relative(root, out)}`);
