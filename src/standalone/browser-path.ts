import * as path from 'path';

export type BrowserKind = 'chrome' | 'edge' | 'chromium' | 'custom';

/**
 * Locate a Chromium-based browser. Order: `BROWSER_MCP_EXECUTABLE`, Chrome, Edge, Chromium.
 *
 * Pure over its inputs so it is testable on any platform: it reads neither
 * `process.env` nor the real filesystem.
 */
export function findBrowser(
	env: Record<string, string | undefined>,
	platform: NodeJS.Platform,
	exists: (p: string) => boolean,
	localAppData?: string,
): { path: string; kind: BrowserKind } | null {
	const override = env.BROWSER_MCP_EXECUTABLE;
	if (override) return exists(override) ? { path: override, kind: 'custom' } : null;

	const candidates: Array<{ path: string; kind: BrowserKind }> = [];
	const add = (kind: BrowserKind, ...list: string[]) => { for (const p of list) candidates.push({ path: p, kind }); };

	if (platform === 'win32') {
		const w = path.win32;
		const pf = env.ProgramFiles || 'C:\\Program Files';
		const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
		const local = localAppData ?? env.LOCALAPPDATA;
		add('chrome',
			w.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
			w.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
			...(local ? [w.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []));
		add('edge',
			w.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
			w.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
	} else if (platform === 'darwin') {
		// The system folder first, then the user's own (an install without admin rights).
		const folders = ['/Applications', ...(env.HOME ? [path.posix.join(env.HOME, 'Applications')] : [])];
		const app = (bundle: string, binary: string) => folders.map(dir => path.posix.join(dir, bundle, 'Contents', 'MacOS', binary));
		add('chrome', ...app('Google Chrome.app', 'Google Chrome'));
		add('edge', ...app('Microsoft Edge.app', 'Microsoft Edge'));
		add('chromium', ...app('Chromium.app', 'Chromium'));
	} else {
		add('chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome');
		add('edge', '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable');
		add('chromium', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium');
	}
	return candidates.find(c => exists(c.path)) ?? null;
}

/** Why no browser could be started, naming the setting that picks one. */
export function missingBrowserMessage(env: Record<string, string | undefined>): string {
	const override = env.BROWSER_MCP_EXECUTABLE;
	if (override) {
		return `BROWSER_MCP_EXECUTABLE names a browser that does not exist: ${override}. Set it to the path of a Chrome, Edge or Chromium executable, or remove it to use one installed in the standard location.`;
	}
	return 'No Chrome, Edge or Chromium was found in the standard install locations. Install one, or set BROWSER_MCP_EXECUTABLE to the path of a Chromium-based browser.';
}
