import fs from 'fs';
import path from 'path';
import WebSocket from 'ws';
import { Emitter, Event, Logger } from '../platform';
import { PipeMux } from '../standalone/pipe-mux';
import type { PipeConnection } from '../standalone/chrome-process';
import { chromeRunning, parseDevToolsActivePort } from './chrome-data';

export type ConnectionState =
	| 'disconnected'
	| 'connected'
	| 'waiting for Allow'
	| 'remote debugging off'
	| 'Chrome not running'
	| 'not allowed';

export const MESSAGES = {
	allow: 'Chrome is asking you to allow the connection: click Allow in Chrome, then ask again.',
	off: 'Turn on remote debugging at chrome://inspect/#remote-debugging in Chrome, then ask again.',
	notRunning: 'Chrome is not running. Open Chrome and the client\'s profile window, then ask again.',
	denied: 'Chrome did not allow the connection. Ask again, and click Allow when Chrome asks.',
};

/**
 * Open Chrome's browser-level WebSocket. Chrome holds the handshake until the user
 * clicks Allow, so `open` firing means Allow was given. Rejects with the `ws` error
 * (its `code` kept), `HTTP <status>` for an HTTP answer, or on a close before open.
 */
export function connectBrowserSocket(url: string, handshakeMs: number): Promise<{ pipe: PipeConnection; close(): void }> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: handshakeMs });
		const messages = new Emitter<Record<string, unknown>>();
		const closed = new Emitter<void>();
		let opened = false;
		let settled = false;
		const fail = (err: Error): void => {
			if (settled) return;
			settled = true;
			reject(err);
		};
		ws.on('unexpected-response', (req, res) => {
			fail(new Error(`HTTP ${res.statusCode}`));
			res.resume();
			req.destroy();
		});
		ws.on('error', err => {
			if (!opened) fail(err);
			else console.error('[chrome-profiles] socket error:', err.message);
		});
		ws.on('message', data => {
			try {
				messages.fire(JSON.parse(data.toString()) as Record<string, unknown>);
			} catch {
				// A malformed frame is dropped, as on the pipe.
			}
		});
		ws.on('close', () => {
			if (!opened) fail(new Error('Chrome closed the connection before it opened'));
			closed.fire();
			messages.dispose();
			closed.dispose();
		});
		ws.on('open', () => {
			opened = true;
			settled = true;
			resolve({
				pipe: {
					send: msg => ws.send(JSON.stringify(msg)),
					onMessage: messages.event,
					onClose: closed.event,
				},
				close: () => ws.close(),
			});
		});
	});
}

export interface ChromeConnectionOptions {
	userDataDir: string;
	log: Logger;
	/** How long one call waits for an attempt (Allow) before giving up with the Allow message. */
	callWaitMs?: number;
	/** How long the attempt itself keeps waiting for Allow. */
	allowWaitMs?: number;
	running?: (dir: string) => boolean;
	connect?: typeof connectBrowserSocket;
}

/**
 * The one connection to the user's running Chrome. Never launches, quits or
 * otherwise touches Chrome; `close()` only closes our own socket.
 */
export class ChromeConnection {
	private readonly callWaitMs: number;
	private readonly allowWaitMs: number;
	private readonly running: (dir: string) => boolean;
	private readonly connect: typeof connectBrowserSocket;
	private readonly closedEmitter = new Emitter<void>();
	private _state: ConnectionState = 'disconnected';
	private _browserKey: string | null = null;
	private mux: PipeMux | null = null;
	private handle: { close(): void } | null = null;
	private attempt: Promise<PipeMux> | null = null;
	private generation = 0;
	readonly onClosed: Event<void> = this.closedEmitter.event;

	constructor(private readonly o: ChromeConnectionOptions) {
		this.callWaitMs = o.callWaitMs ?? 10_000;
		this.allowWaitMs = o.allowWaitMs ?? 120_000;
		this.running = o.running ?? (dir => chromeRunning(dir, process.platform));
		this.connect = o.connect ?? connectBrowserSocket;
	}

	get state(): ConnectionState { return this._state; }
	/** The ws path of the current or last successful connection: one per Chrome run. */
	get browserKey(): string | null { return this._browserKey; }

	async ensure(): Promise<PipeMux> {
		if (this.mux) return this.mux;
		if (!this.attempt) {
			const attempt = this.run();
			this.attempt = attempt;
			// Nobody may be listening by the time it fails; the state carries the outcome.
			const clear = (): void => { if (this.attempt === attempt) this.attempt = null; };
			attempt.then(clear, clear);
		}
		const attempt = this.attempt;
		let timer: NodeJS.Timeout | undefined;
		const gaveUp = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(MESSAGES.allow)), this.callWaitMs);
		});
		try {
			return await Promise.race([attempt, gaveUp]);
		} finally {
			clearTimeout(timer);
			gaveUp.catch(() => undefined);
		}
	}

	async close(): Promise<void> {
		this.generation++;
		this.attempt = null;
		const handle = this.handle;
		this.handle = null;
		this.mux = null;
		this._state = 'disconnected';
		handle?.close();
	}

	private async run(): Promise<PipeMux> {
		const generation = ++this.generation;
		const { userDataDir, log } = this.o;
		if (!this.running(userDataDir)) {
			this._state = 'Chrome not running';
			throw new Error(MESSAGES.notRunning);
		}
		let text = '';
		try {
			text = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8');
		} catch {
			// Missing file reads as switch off.
		}
		const parsed = parseDevToolsActivePort(text);
		if (!parsed) {
			this._state = 'remote debugging off';
			throw new Error(MESSAGES.off);
		}
		this._state = 'waiting for Allow';
		let socket: { pipe: PipeConnection; close(): void };
		try {
			socket = await this.connect(`ws://127.0.0.1:${parsed.port}${parsed.path}`, this.allowWaitMs);
		} catch (err) {
			const refused = (err as { code?: string }).code === 'ECONNREFUSED';
			log.appendLine(`[chrome-profiles] connection to Chrome failed: ${(err as Error).message}`);
			this._state = refused ? 'remote debugging off' : 'not allowed';
			throw new Error(refused ? MESSAGES.off : MESSAGES.denied);
		}
		if (generation !== this.generation) {
			socket.close();
			throw new Error(MESSAGES.denied);
		}
		const mux = new PipeMux(socket.pipe);
		socket.pipe.onClose(() => {
			if (this.mux === mux || this.handle === socket) {
				this.mux = null;
				this.handle = null;
				this._state = 'disconnected';
			}
			this.closedEmitter.fire();
		});
		try {
			await mux.send('Target.setDiscoverTargets', { discover: true });
		} catch (err) {
			socket.close();
			this._state = 'disconnected';
			throw err;
		}
		if (generation !== this.generation) {
			socket.close();
			throw new Error(MESSAGES.denied);
		}
		this.mux = mux;
		this.handle = socket;
		this._browserKey = parsed.path;
		this._state = 'connected';
		return mux;
	}
}
