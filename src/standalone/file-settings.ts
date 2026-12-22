import * as fs from 'fs';
import * as path from 'path';
import { BridgeSettings } from '../platform';

const INDICATORS: ReadonlyArray<ReturnType<BridgeSettings['tabIndicator']>> = ['off', 'marker', 'number'];

/**
 * The helper's settings: `<home>/config.json`
 * (`{ tabIndicator?, tabIndicatorMarker?, allowAllExistingTabs? }`, the same
 * meanings as the VS Code settings of those names), read once at startup.
 * A missing or malformed file, or a value of the wrong type, gives the VS Code
 * defaults. `BROWSER_MCP_ALLOW_ALL_EXISTING_TABS` (`1` or `0`) wins over the file.
 */
export function fileSettings(home: string, env: Record<string, string | undefined>): BridgeSettings {
	let file: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf-8'));
		if (parsed && typeof parsed === 'object') file = parsed as Record<string, unknown>;
	} catch {
		// Missing or malformed: defaults.
	}

	const tabIndicator = INDICATORS.find(i => i === file.tabIndicator) ?? 'number';
	const tabIndicatorMarker = typeof file.tabIndicatorMarker === 'string' ? file.tabIndicatorMarker : '●';
	const envAllow = env.BROWSER_MCP_ALLOW_ALL_EXISTING_TABS;
	const allowAllExistingTabs = envAllow === '1' ? true
		: envAllow === '0' ? false
			: file.allowAllExistingTabs === true;

	return {
		tabIndicator: () => tabIndicator,
		tabIndicatorMarker: () => tabIndicatorMarker,
		allowAllExistingTabs: () => allowAllExistingTabs,
	};
}
