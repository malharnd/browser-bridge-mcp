/**
 * What both helper kinds (the standalone browser helper and the Chrome
 * profiles helper) need to run as a background process: test-only timing
 * overrides, owner-only state directories, and a size-capped log.
 */
import * as fs from 'fs';
import { Logger } from '../platform';

const LOG_MAX_BYTES = 5 * 1024 * 1024;

/**
 * A positive whole number of milliseconds from `env[name]`, else `fallback`.
 * For the test-only overrides below, which, like `BROWSER_MCP_HOME`, let the
 * tests run a helper without waiting out the real timings. Not for users.
 */
export function msFromEnv(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Make `dir` and keep it owner-only on POSIX: the log names the pages the
 * agent visited, and the lock and registration say how to reach the helper.
 * A directory that predates this version is narrowed too.
 */
export function ensurePrivateDir(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (process.platform !== 'win32') {
		try { fs.chmodSync(dir, 0o700); } catch { /* not ours to change; the files below are still created 0600 */ }
	}
}

/** `helper.log` (owner-only), moved to `helper.log.1` once it would pass 5 MB. Never throws. */
export function createLog(file: string, echo: boolean): Logger {
	let size = 0;
	try { size = fs.statSync(file).size; } catch { /* a new log */ }
	if (size > 0 && process.platform !== 'win32') {
		try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
	}
	return {
		appendLine(line: string) {
			const text = `${new Date().toISOString()} ${line}\n`;
			if (echo) process.stdout.write(text);
			try {
				const bytes = Buffer.byteLength(text);
				if (size > 0 && size + bytes > LOG_MAX_BYTES) {
					fs.renameSync(file, `${file}.1`);
					size = 0;
				}
				fs.appendFileSync(file, text, { mode: 0o600 });
				size += bytes;
			} catch {
				// Logging must never take the helper down.
			}
		},
	};
}
