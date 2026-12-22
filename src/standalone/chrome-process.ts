import { spawn } from 'child_process';
import { Emitter, Event, Logger } from '../platform';

export const CHROME_FLAGS: readonly string[] = [
	'--remote-debugging-pipe',
	'--no-first-run',
	'--no-default-browser-check',
	'--disable-background-timer-throttling',
	'--disable-renderer-backgrounding',
	'--disable-backgrounding-occluded-windows',
];

/** Split a '\0'-delimited stream: complete frames, plus the unterminated tail. */
export function splitFrames(buffer: string): { frames: string[]; rest: string } {
	const parts = buffer.split('\0');
	const rest = parts.pop() ?? '';
	return { frames: parts, rest };
}

/**
 * Returns a function that takes stream chunks and calls `onMessage` per parsed frame.
 * Only a JSON.parse failure is reported as a malformed frame; a throwing listener is
 * not caught here (the emitter isolates it), and the remaining frames still parse.
 */
export function createFrameReader(onMessage: (m: Record<string, unknown>) => void, log: Logger): (chunk: string) => void {
	let buf = '';
	return chunk => {
		const { frames, rest } = splitFrames(buf + chunk);
		buf = rest;
		for (const frame of frames) {
			if (!frame) continue;
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(frame) as Record<string, unknown>;
			} catch {
				log.appendLine(`[chrome] dropped a malformed pipe frame (${frame.length} chars)`);
				continue;
			}
			onMessage(msg);
		}
	};
}

export interface PipeConnection {
	send(msg: object): void;
	readonly onMessage: Event<Record<string, unknown>>;
	readonly onClose: Event<void>;
}

/**
 * Start the browser with `--remote-debugging-pipe`: commands go to it on fd 3,
 * responses come back on fd 4, each a JSON message terminated by '\0'.
 * `extraArgs` go after the fixed flags and before the final `about:blank`.
 * `pid` is null when the process could not be spawned; never pass a pid to
 * `process.kill` without checking, since on POSIX -1 means every process.
 */
export function launchChrome(
	exe: string,
	profileDir: string,
	log: Logger,
	extraArgs: string[] = [],
): { pid: number | null; pipe: PipeConnection; exited: Promise<number | null> } {
	const args = [...CHROME_FLAGS, `--user-data-dir=${profileDir}`, ...extraArgs, 'about:blank'];
	const child = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });

	const messages = new Emitter<Record<string, unknown>>();
	const closed = new Emitter<void>();

	let errBuf = '';
	child.stderr!.setEncoding('utf8');
	child.stderr!.on('data', (chunk: string) => {
		errBuf += chunk;
		const lines = errBuf.split(/\r?\n/);
		errBuf = lines.pop() ?? '';
		for (const line of lines) if (line.trim()) log.appendLine(`[chrome] ${line}`);
	});

	const readable = child.stdio[4] as NodeJS.ReadableStream;
	const writable = child.stdio[3] as NodeJS.WritableStream;
	const feed = createFrameReader(m => messages.fire(m), log);
	readable.setEncoding('utf8');
	readable.on('data', feed);
	let closeFired = false;
	const fireClose = () => { if (!closeFired) { closeFired = true; closed.fire(); } };
	readable.on('close', fireClose);
	readable.on('error', fireClose);
	// A write after the browser died raises EPIPE; the close event reports it.
	writable.on('error', err => log.appendLine(`[chrome] pipe write failed: ${err.message}`));

	const exited = new Promise<number | null>(resolve => {
		child.once('error', err => { log.appendLine(`[chrome] failed to start: ${err.message}`); fireClose(); resolve(null); });
		child.once('exit', code => { fireClose(); resolve(code); });
	});

	return {
		pid: child.pid ?? null,
		exited,
		pipe: {
			send(msg: object) {
				if (!writable.writable) return;
				writable.write(JSON.stringify(msg) + '\0');
			},
			onMessage: messages.event,
			onClose: closed.event,
		},
	};
}
