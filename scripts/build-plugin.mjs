#!/usr/bin/env node
/**
 * Build the generated files of the Claude Code plugin in `plugin/`, which are
 * committed because installing a plugin only copies its folder:
 *  - `server/`: the MCP server and its helper, bundled but not minified, so
 *    that people can read what the plugin runs;
 *  - the version in `plugin.json`, from the root package.json;
 *  - LICENSE, and THIRD-PARTY-NOTICES.txt (also at the repo root) with the
 *    licenses of the packages inside the bundles, which those licenses ask for.
 *
 * `--check` writes nothing and fails when a committed file is out of date.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = (...parts) => path.join(root, ...parts);
// Git may check files out with CRLF on Windows.
const read = file => fs.readFileSync(file, 'utf-8').replace(/\r\n/g, '\n');

/** The npm packages in unminified esbuild bundles, from the `// node_modules/...` line above each file. */
function bundledPackages(bundles) {
	const dirs = new Set();
	for (const text of bundles) {
		for (const [, dir] of text.matchAll(/^\/\/ (node_modules\/(?:.*\/node_modules\/)?(?:@[^/\n]+\/)?[^/\n]+)\//gm)) dirs.add(dir);
	}
	return [...dirs].sort();
}

function notices(bundles) {
	const sections = bundledPackages(bundles).map(dir => {
		const pkg = JSON.parse(read(at(dir, 'package.json')));
		const file = fs.readdirSync(at(dir)).find(name => /^(licen[sc]e|copying)(\.|$)/i.test(name));
		if (!file && !pkg.license) throw new Error(`${dir} has no license`);
		const author = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
		const text = file ? read(at(dir, file)).trim() : `License: ${pkg.license}${author ? `\nAuthor: ${author.replace(/\s*<[^>]*>/, '')}` : ''}`;
		return `${pkg.name} ${pkg.version} (${pkg.license})\n\n${text}`;
	});
	const line = '-'.repeat(72);
	return ['Browser Bridge MCP includes these packages.', ...sections].join(`\n\n${line}\n\n`) + '\n';
}

const build = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-plugin-'));
const files = new Map();
try {
	execFileSync(process.execPath, ['esbuild.js', '--plugin', build], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
	const bundles = ['mcp-server.mjs', 'helper.mjs'].map(name => {
		const text = read(path.join(build, name));
		files.set(`plugin/server/${name}`, text);
		return text;
	});
	const thirdParty = notices(bundles);
	files.set('THIRD-PARTY-NOTICES.txt', thirdParty);
	files.set('plugin/THIRD-PARTY-NOTICES.txt', thirdParty);
} finally {
	fs.rmSync(build, { recursive: true, force: true });
}
files.set('plugin/LICENSE', read(at('LICENSE')));
const { version } = JSON.parse(read(at('package.json')));
files.set('plugin/.claude-plugin/plugin.json', read(at('plugin/.claude-plugin/plugin.json')).replace(/("version": ")[^"]*"/, `$1${version}"`));

if (process.argv.includes('--check')) {
	const stale = [...files].filter(([file, text]) => !fs.existsSync(at(file)) || read(at(file)) !== text).map(([file]) => file);
	if (stale.length) {
		console.error(`build-plugin: out of date: ${stale.join(', ')}. Run \`npm run plugin:build\` and commit the result.`);
		process.exit(1);
	}
	console.log('build-plugin: the plugin is up to date');
} else {
	for (const [file, text] of files) {
		fs.mkdirSync(path.dirname(at(file)), { recursive: true });
		fs.writeFileSync(at(file), text);
	}
	console.log(`build-plugin: plugin/ built at version ${version}`);
}
