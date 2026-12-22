/**
 * The command line of the MCP server (`dist/mcp-server.mjs`, the npm package's
 * `browser-bridge-mcp` bin). With no arguments it serves MCP over stdio, which
 * is what every MCP app does; the flags are for the person setting it up.
 *
 * Pure functions only, so they can be unit-tested: mcp-server.ts does the I/O.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ProfileInfo } from './chrome-profiles/chrome-data';

/** The npm package that ships this server. */
export const NPM_PACKAGE = '@malharnd/browser-bridge-mcp';

export type CliCommand =
	| { kind: 'serve' }
	| { kind: 'version' }
	| { kind: 'help' }
	| { kind: 'stop'; profiles: boolean }
	| { kind: 'profiles' }
	| { kind: 'enable-profiles' }
	| { kind: 'error'; message: string };

/** Read `process.argv.slice(2)`. Anything not understood is an error, never silently served. */
export function parseCli(argv: string[]): CliCommand {
	if (argv.length === 0) return { kind: 'serve' };
	const args = new Set(argv);
	const only = (...allowed: string[]) => argv.every(a => allowed.includes(a));
	if (args.has('--help') || args.has('-h')) return { kind: 'help' };
	if ((args.has('--version') || args.has('-v')) && argv.length === 1) return { kind: 'version' };
	if (args.has('--stop') && only('--stop', '--chrome-profiles')) return { kind: 'stop', profiles: args.has('--chrome-profiles') };
	if (argv.length === 1 && argv[0] === '--profiles') return { kind: 'profiles' };
	if (argv.length === 1 && argv[0] === '--enable-profiles') return { kind: 'enable-profiles' };
	return { kind: 'error', message: `Unknown arguments: ${argv.join(' ')}. Run with --help to see what this command takes.` };
}

/**
 * How the user runs this server again: through npx when npx started it (its
 * cache is under `_npx`), else by its file path, which a global or project
 * install of the package also has.
 */
export function invocation(serverPath: string): string {
	return /[\\/]_npx[\\/]/.test(serverPath) ? `npx -y ${NPM_PACKAGE}` : `node "${serverPath}"`;
}

export function helpText(version: string, run: string): string {
	return `Browser Bridge MCP ${version}: a browser for AI agents over MCP.

Usage: ${run} [option]

With no option it serves MCP over stdio. That is what your MCP app runs.

Options:
  --profiles                list your Chrome profiles, and whether the bridge may use them
  --enable-profiles         let a session use the Chrome profile named after its project folder
  --stop                    stop the standalone browser helper (closes its window)
  --chrome-profiles --stop  disconnect from your Chrome (Chrome and its tabs stay open)
  --version, --help

Which browser a session gets:
  - Your own Chrome profile, with its logins: set BROWSER_MCP_PROFILE="<profile name>" in this
    server's env, or run --enable-profiles once so a session in ~/Clients/Acme picks profile "Acme".
    Needs Chrome 144+ with remote debugging on (chrome://inspect/#remote-debugging).
  - VS Code's integrated browser, when the Browser Bridge MCP extension runs in the window
    whose folder holds the session.
  - Otherwise a Chrome or Edge window of its own (BROWSER_MCP_EXECUTABLE picks the browser).

Docs: https://github.com/malharnd/browser-bridge-mcp#readme
`;
}

/** What `--profiles` prints. */
export function profilesText(o: { profiles: ProfileInfo[]; userDataDir: string; enabled: boolean; configPath: string; run: string }): string {
	if (o.profiles.length === 0) {
		return `No Chrome profiles found in ${o.userDataDir}. Is Google Chrome installed, and has it run once? (Edge, Chromium and Brave are not supported for this.)\n`;
	}
	const width = Math.max(...o.profiles.map(p => p.name.length));
	const lines = [`Chrome profiles (${o.userDataDir}):`];
	for (const p of o.profiles) lines.push(`  ${p.name.padEnd(width)}  (${p.folder})`);
	lines.push('');
	lines.push(o.enabled
		? `Matching by project folder is on (${o.configPath}): a session in a folder named after a profile works in that profile.`
		: `Matching by project folder is off. Turn it on with: ${o.run} --enable-profiles`);
	lines.push('To pin one profile for an app, set BROWSER_MCP_PROFILE to its name in the MCP server\'s env.');
	lines.push('Chrome also needs remote debugging on: open chrome://inspect/#remote-debugging in Chrome and switch it on.');
	return lines.join('\n') + '\n';
}

/**
 * Turn on `chromeProfiles.enabled` in `<home>/config.json`, keeping everything
 * else in it. A file that is not a JSON object is left alone: the result says so.
 */
export function enableProfiles(home: string): { ok: boolean; message: string } {
	const file = path.join(home, 'config.json');
	let config: Record<string, unknown> = {};
	if (fs.existsSync(file)) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
		} catch (err) {
			return { ok: false, message: `${file} is not valid JSON (${(err as Error).message}). Fix it, then run this again.` };
		}
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return { ok: false, message: `${file} does not hold a JSON object. Fix it, then run this again.` };
		}
		config = parsed as Record<string, unknown>;
	}
	const section = config.chromeProfiles;
	if (section !== undefined && (!section || typeof section !== 'object' || Array.isArray(section))) {
		return { ok: false, message: `"chromeProfiles" in ${file} is not an object. Fix it, then run this again.` };
	}
	const current = (section ?? {}) as Record<string, unknown>;
	if (current.enabled === true) return { ok: true, message: `Already on in ${file}.` };
	config.chromeProfiles = { ...current, enabled: true };
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
	return { ok: true, message: `Turned on in ${file}. A session whose folder is named after a Chrome profile now works in that profile; add "folders" entries there for any other folder.` };
}
