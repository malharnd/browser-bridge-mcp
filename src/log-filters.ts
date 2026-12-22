/**
 * Filters for the buffered console and network logs. Pure, so
 * `tests/unit.mjs` can test them without a browser.
 *
 * A dev server sends each module as its own request, and a framework repeats
 * one warning per component, so the one entry that matters is easy to miss
 * among the last 50.
 */
import type { ConsoleEntry, NetworkEntry } from './cdp-tab';

export interface NetworkQuery {
	/** Text the URL contains. */
	filter?: string;
	/** Only requests that failed. */
	failed?: boolean;
	/** A code (`404`) or a class (`4xx`). */
	status?: string;
	/** Chrome's resource type (`Fetch`, `XHR`, `Document`, `Script`, …), in any case. */
	type?: string;
	method?: string;
}

/** An error status, or no answer at all. A request the page cancelled did not fail. */
function requestFailed(entry: NetworkEntry): boolean {
	return (entry.status !== undefined && entry.status >= 400) || (!!entry.failed && !entry.canceled);
}

export function filterNetwork<T extends NetworkEntry>(entries: readonly T[], query: NetworkQuery): { entries: T[]; error?: undefined } | { error: string } {
	const { filter, failed, status } = query;
	const type = query.type?.toLowerCase();
	const method = query.method?.toUpperCase();
	if (status && !/^[1-5](\d\d|xx)$/i.test(status)) return { error: `Unknown status "${status}": pass a code such as 404, or a class such as 4xx.` };
	const statusFits = (code: number | undefined) => !status || (code !== undefined && (/xx$/i.test(status) ? Math.floor(code / 100) === Number(status[0]) : code === Number(status)));
	return {
		entries: entries.filter(e =>
			(!filter || e.url.includes(filter))
			&& (!failed || requestFailed(e))
			&& statusFits(e.status)
			&& (!type || e.type?.toLowerCase() === type)
			&& (!method || e.method.toUpperCase() === method)),
	};
}

export const CONSOLE_LEVELS = ['error', 'warning', 'info', 'debug'] as const;
export type ConsoleLevel = typeof CONSOLE_LEVELS[number];
export const CONSOLE_GROUPS = ['exact', 'similar', 'none'] as const;
export type ConsoleGroup = typeof CONSOLE_GROUPS[number];

function levelOf(type: string): ConsoleLevel {
	if (type === 'error' || type === 'exception' || type === 'assert') return 'error';
	if (type === 'warning' || type === 'debug') return type;
	return 'info';
}

/** Entries at a level or a more serious one; every entry without a level. */
export function consoleAtLevel<T extends ConsoleEntry>(entries: readonly T[], level: ConsoleLevel | undefined): T[] {
	if (!level) return [...entries];
	const upTo = CONSOLE_LEVELS.indexOf(level);
	return entries.filter(e => CONSOLE_LEVELS.indexOf(levelOf(e.type)) <= upTo);
}

/**
 * Repeats as one entry: the latest, in its place, with `count` and
 * `firstTimestamp`. `exact` merges entries that are the same in full, which
 * loses nothing. `similar` also merges those whose first line is the same
 * apart from numbers: a warning per component or per row, whose stacks differ.
 */
export function groupConsole<T extends ConsoleEntry>(entries: readonly T[], mode: ConsoleGroup): Array<T & { count?: number; firstTimestamp?: number }> {
	if (mode === 'none') return [...entries];
	const groups = new Map<string, { latest: T; first: number; count: number }>();
	for (const entry of entries) {
		const key = JSON.stringify([
			entry.type, entry.tabId, entry.target,
			...(mode === 'similar' ? [entry.text.split('\n', 1)[0].replace(/\d+/g, '#')] : [entry.text, entry.url, entry.lineNumber, entry.columnNumber]),
		]);
		const seen = groups.get(key);
		// Deleted and set again, so the map's order is that of the latest entries.
		groups.delete(key);
		groups.set(key, { latest: entry, first: seen?.first ?? entry.timestamp, count: (seen?.count ?? 0) + 1 });
	}
	return [...groups.values()].map(({ latest, first, count }) => (count > 1 ? { ...latest, count, firstTimestamp: first } : latest));
}
