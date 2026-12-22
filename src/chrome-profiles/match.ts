import { containsPath, NATIVE, PathRules, pathBelow } from '../instances';
import type { ChromeProfilesConfig } from './config';
import type { ProfileInfo } from './chrome-data';

/**
 * Lower-case, letters and digits only, so `acme_energy`, `Acme Energy` and `ACME-energy` compare equal.
 * Composed first: macOS hands out folder names decomposed (`e` + a combining accent), and the accent alone is no letter.
 */
export function normaliseProfileName(s: string): string {
	return s.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export type ProfileMatch =
	| { kind: 'none' }
	| { kind: 'match'; profile: string; folder: string; why: string }
	| { kind: 'error'; error: string };

const CONFIG_FILE = '~/.browser-bridge-mcp/config.json';
const RENAME = 'Rename one of them in Chrome, then ask again.';

/** A `folders` key as a path: a leading `~` is the home folder; a relative key names no folder (it would depend on where the server runs). */
function folderKeyPath(key: string, osHome: string, rules: PathRules): string | null {
	const expanded = key === '~' ? osHome : /^~[\\/]/.test(key) ? rules.path.join(osHome, key.slice(2)) : key;
	return rules.path.isAbsolute(expanded) ? expanded : null;
}

/**
 * Which Chrome profile (if any) a session belongs to: the `BROWSER_MCP_PROFILE`
 * env var, then the longest `folders` entry containing the session folder, then
 * the shallowest folder segment below the home folder that names a profile.
 * Pure: the caller supplies the environment, home folder, config and profiles.
 */
export function matchProfile(o: {
	env: Record<string, string | undefined>;
	sessionFolder: string;
	osHome: string;
	config: ChromeProfilesConfig;
	profiles: ProfileInfo[];
	rules?: PathRules;
}): ProfileMatch {
	const rules = o.rules ?? NATIVE;
	/** The profiles whose display name is exactly `name`; more than one is ambiguous. */
	const byName = (name: string): ProfileInfo[] => o.profiles.filter(p => p.name.normalize('NFC') === name.normalize('NFC'));

	const fromEnv = (o.env.BROWSER_MCP_PROFILE ?? '').trim();
	if (fromEnv) {
		const hits = byName(fromEnv);
		const what = `BROWSER_MCP_PROFILE names '${fromEnv}', but Chrome has`;
		if (hits.length > 1) return { kind: 'error', error: `${what} more than one profile by that name. ${RENAME}` };
		return hits.length === 1
			? { kind: 'match', profile: hits[0].name, folder: hits[0].folder, why: 'BROWSER_MCP_PROFILE' }
			: { kind: 'error', error: `${what} no profile by that name.` };
	}
	if (!o.config.enabled) return { kind: 'none' };

	const key = Object.keys(o.config.folders)
		.filter(k => {
			const folder = folderKeyPath(k, o.osHome, rules);
			return folder !== null && containsPath(folder, o.sessionFolder, rules);
		})
		.sort((a, b) => folderKeyPath(b, o.osHome, rules)!.length - folderKeyPath(a, o.osHome, rules)!.length)[0];
	if (key !== undefined) {
		const wanted = o.config.folders[key];
		const hits = byName(wanted);
		if (hits.length > 1) {
			return { kind: 'error', error: `The "folders" entry for ${key} in ${CONFIG_FILE} names '${wanted}', but Chrome has more than one profile by that name. ${RENAME}` };
		}
		return hits.length === 1
			? { kind: 'match', profile: hits[0].name, folder: hits[0].folder, why: `"folders" entry for ${key}` }
			: { kind: 'error', error: `The "folders" entry for ${key} names '${wanted}', but Chrome has no profile by that name.` };
	}

	// Compared as containsPath compares, so a symlinked or differently-cased home never lets the walk reach above it.
	const below = pathBelow(o.osHome, o.sessionFolder, rules);
	if (below === null) return { kind: 'none' };
	const segments = below.split(rules.path.sep).filter(Boolean);
	for (const segment of segments) {
		const norm = normaliseProfileName(segment);
		if (!norm) continue;
		const hits = o.profiles.filter(p => normaliseProfileName(p.name) === norm);
		if (hits.length === 1) return { kind: 'match', profile: hits[0].name, folder: hits[0].folder, why: `folder segment '${segment}'` };
		if (hits.length > 1) {
			return {
				kind: 'error',
				error: `The folder segment '${segment}' matches more than one Chrome profile (${hits.map(h => h.name).join(', ')}). Add a "folders" entry under "chromeProfiles" in ${CONFIG_FILE} to pick one.`,
			};
		}
	}
	return { kind: 'none' };
}
