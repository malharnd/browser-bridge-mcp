import * as fs from 'fs';
import * as path from 'path';

/**
 * The opt-in for working in the user's own Chrome profiles:
 * `<home>/config.json` → `"chromeProfiles": { "enabled": true, "folders": { "<folder>": "<profile name>" } }`.
 */
export interface ChromeProfilesConfig {
	/** Only `true` turns it on; anything else, or no file, is off. */
	enabled: boolean;
	/** Project folder → Chrome profile name. Entries whose value is not a string are dropped. */
	folders: Record<string, string>;
}

/** Read `chromeProfiles` from `<home>/config.json`. Never throws: a missing or malformed file is off. */
export function readChromeProfilesConfig(home: string): ChromeProfilesConfig {
	const off: ChromeProfilesConfig = { enabled: false, folders: {} };
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf-8'));
		const section = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).chromeProfiles : undefined;
		if (!section || typeof section !== 'object') return off;
		const { enabled, folders } = section as Record<string, unknown>;
		const result: ChromeProfilesConfig = { enabled: enabled === true, folders: {} };
		if (folders && typeof folders === 'object') {
			for (const [folder, name] of Object.entries(folders)) {
				if (typeof name === 'string') result.folders[folder] = name;
			}
		}
		return result;
	} catch {
		return off;
	}
}
