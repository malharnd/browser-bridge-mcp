/**
 * Where `browser_markdown`'s `outputPath` and `browser_download_set` may write
 * when the standalone browser is the backend. VS Code scopes them to the
 * window's workspace; the standalone helper has no workspace, so the MCP
 * client's own folders stand in for it.
 *
 * Split out of mcp-server.ts so it can be unit-tested: that module opens a
 * stdio transport on import.
 */
import * as path from 'path';
import { paths } from './standalone/paths';

/** The default `browser_download_set` path under a project folder. */
const PROJECT_DOWNLOADS = 'tmp/downloads';

/**
 * The folder that bounds output paths, in order:
 * 1. the first root the MCP client reported
 * 2. the server's working directory, when it looks like a project: not the
 *    user's home directory, a filesystem root, or a folder where apps and the
 *    system keep their own files (see {@link isAppOrSystemFolder}); GUI apps
 *    often start their MCP servers in one of those
 * 3. `<home>/downloads`
 *
 * Pure over its inputs (`env` and `platform` included), so both rule sets
 * can be tested on any OS.
 */
export function outputRoot(o: {
	roots: string[];
	cwd: string;
	home: string;
	osHome: string;
	env: Record<string, string | undefined>;
	platform: NodeJS.Platform;
}): string {
	if (o.roots.length > 0) return o.roots[0];
	const p = o.platform === 'win32' ? path.win32 : path.posix;
	return isAppOrSystemFolder(o.cwd, o.osHome, o.env, o.platform) ? p.join(o.home, 'downloads') : o.cwd;
}

/**
 * True for the home directory itself, a filesystem root, a dot-folder in
 * home (`~/.config`, `~/.cursor`), and what lies under the system's and the
 * apps' own folders: on Windows `%SystemRoot%`, the Program Files folders,
 * `%APPDATA%` and `%LOCALAPPDATA%`; elsewhere `/usr`, `/opt`, `/var`,
 * `/Applications` and `~/Library`. A project on another drive is none of these.
 */
export function isAppOrSystemFolder(cwd: string, osHome: string, env: Record<string, string | undefined>, platform: NodeJS.Platform): boolean {
	const p = platform === 'win32' ? path.win32 : path.posix;
	const dir = p.resolve(cwd);
	const home = p.resolve(osHome);
	// `path.win32.relative` folds case, so `c:\users\me` is still the home directory.
	const relativeTo = (parent: string) => p.relative(p.resolve(parent), dir);
	const within = (parent: string) => {
		const rel = relativeTo(parent);
		return rel === '' || (rel.split(p.sep)[0] !== '..' && !p.isAbsolute(rel));
	};
	if (p.parse(dir).root === dir || relativeTo(home) === '') return true;
	if (within(home) && relativeTo(home).startsWith('.')) return true;
	const appFolders = platform === 'win32'
		? [
			env.SystemRoot ?? env.windir ?? 'C:\\Windows',
			env.ProgramFiles ?? 'C:\\Program Files',
			env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
			...(env.ProgramW6432 ? [env.ProgramW6432] : []),
			env.APPDATA ?? p.join(home, 'AppData', 'Roaming'),
			env.LOCALAPPDATA ?? p.join(home, 'AppData', 'Local'),
		]
		: ['/usr', '/opt', '/var', '/Applications', p.join(home, 'Library')];
	return appFolders.some(within);
}

/**
 * The default `browser_download_set` path: `tmp/downloads` under a project,
 * but the `<home>/downloads` fallback itself when that is the output folder,
 * so downloads do not land in `downloads/tmp/downloads`.
 */
export function defaultDownloadPath(folders: string[], home: string): string {
	const fallback = paths(home).downloads;
	return folders.length > 0 && path.relative(path.resolve(folders[0]), path.resolve(fallback)) === '' ? fallback : PROJECT_DOWNLOADS;
}

/** True for `/`, `C:\` and the like. */
export function isFsRoot(p: string): boolean {
	const resolved = path.resolve(p);
	return path.parse(resolved).root === resolved;
}
