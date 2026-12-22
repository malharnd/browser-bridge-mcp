import * as vscode from 'vscode';
import type { BridgeSettings, BrowserTabLike, TabHost } from './platform';

/** The explicitly-configured value at any scope, or undefined if never set. */
function explicitValue<T>(scoped: { workspaceFolderValue?: T; workspaceValue?: T; globalValue?: T } | undefined): T | undefined {
	return scoped?.workspaceFolderValue ?? scoped?.workspaceValue ?? scoped?.globalValue;
}

/**
 * `browserBridgeMcp.*` as the extension reads it, with today's defaults.
 *
 * `allowAllExistingTabs` migrates the former `enforceSharing`, which expressed
 * the same choice inverted: someone who set `enforceSharing: true` wanted the
 * restriction and gets it, and someone who explicitly set it to `false` wanted
 * the permissive behaviour and keeps it. Never having touched it now means
 * default-deny.
 */
export const vscodeSettings: BridgeSettings = {
	tabIndicator() {
		const value = vscode.workspace.getConfiguration('browserBridgeMcp').get<string>('tabIndicator', 'number');
		return value === 'off' || value === 'marker' || value === 'number' ? value : 'number';
	},
	tabIndicatorMarker() {
		return vscode.workspace.getConfiguration('browserBridgeMcp').get<string>('tabIndicatorMarker', '●');
	},
	allowAllExistingTabs() {
		const config = vscode.workspace.getConfiguration();
		const current = explicitValue(config.inspect<boolean>('browserBridgeMcp.allowAllExistingTabs'));
		if (current !== undefined) return current;
		const legacy = explicitValue(config.inspect<boolean>('browserBridgeMcp.enforceSharing'))
			?? explicitValue(config.inspect<boolean>('browserBridge.enforceSharing'));
		if (legacy !== undefined) return !legacy;
		return false;
	},
};

/**
 * True when the `browser` API proposal is both declared *and granted*.
 *
 * Declaring it in package.json is not enough — VS Code only grants it in
 * extension development mode or when launched with
 * `--enable-proposed-api malharnd.browser-bridge-mcp`. When declared but
 * ungranted the members still exist on the namespace and throw on access, so a
 * bare `typeof` probe reports a false positive. Probe a property too and treat
 * any throw as "not available".
 */
export function hasProposedBrowserApi(): boolean {
	try {
		const win = vscode.window as unknown as { openBrowserTab?: unknown; browserTabs?: unknown };
		if (typeof win.openBrowserTab !== 'function') return false;
		return Array.isArray(win.browserTabs);
	} catch {
		return false;
	}
}

/**
 * How many browser tabs VS Code has open in this window, whatever the bridge
 * is allowed to drive. Lets "no attached page" distinguish "nothing is open"
 * from "pages are open but not yours" — the common case once the bridge only
 * drives tabs it opened. Zero when the proposal is ungranted, where the count
 * is unknowable.
 */
export function openBrowserTabCount(): number {
	try {
		return hasProposedBrowserApi() ? vscode.window.browserTabs.length : 0;
	} catch {
		return 0;
	}
}

/**
 * `vscode.BrowserTab` as the core sees it. Only the return type of
 * `startCDPSession` differs (`Thenable` vs `Promise`); the object is passed
 * through untouched so the core can still match tabs by identity.
 */
export function asBrowserTab(tab: vscode.BrowserTab): BrowserTabLike {
	return tab as unknown as BrowserTabLike;
}

export function createVscodeTabHost(): TabHost {
	return {
		kind: 'vscode',
		supportsMultiTab: hasProposedBrowserApi,
		userTabCount: openBrowserTabCount,
		async openTab(url, { makeActive, beside }): Promise<BrowserTabLike> {
			// `preserveFocus` alone only keeps *keyboard* focus — the new tab still
			// becomes the visible editor, flipping the user's view. `background` is
			// what actually leaves their tab in front, and it is the whole point of
			// `makeActive: false`: an agent following the "open your own tab, don't
			// disturb the user" practice must not hijack the screen to do it.
			return asBrowserTab(await vscode.window.openBrowserTab(url, {
				preserveFocus: !makeActive,
				background: !makeActive,
				// Opt-in only: splitting the editor group is itself disruptive, so
				// the default stays in the current group.
				...(beside ? { viewColumn: vscode.ViewColumn.Beside } : {}),
			}));
		},
		async stopDebugSession(session) {
			await vscode.debug.stopDebugging(session as vscode.DebugSession);
		},
	};
}
