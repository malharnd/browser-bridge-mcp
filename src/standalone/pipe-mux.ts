import { CDPSessionLike, Emitter } from '../platform';
import type { PipeConnection } from './chrome-process';

/** One tab's view of the shared pipe: what `BrowserTabLike.startCDPSession()` hands a CDPTab. */
export interface MuxChannel extends CDPSessionLike {
	/** Sessions this channel attached, plus their auto-attached children. Only their events reach it. */
	readonly ownedSessions: ReadonlySet<string>;
}

interface Outgoing {
	id: unknown;
	method: string;
	params?: unknown;
	sessionId?: string;
}

type Pending =
	| { kind: 'host'; resolve: (result: unknown) => void; reject: (err: Error) => void }
	| { kind: 'channel'; channel: Channel; originalId: unknown };

class Channel implements MuxChannel {
	readonly ownedSessions = new Set<string>();
	closed = false;
	private readonly messages = new Emitter<unknown>();
	private readonly closedEmitter = new Emitter<void>();
	readonly onDidReceiveMessage = this.messages.event;
	readonly onDidClose = this.closedEmitter.event;

	constructor(
		private readonly forward: (ch: Channel, msg: Outgoing) => void,
		private readonly release: (ch: Channel) => void,
	) {}

	async sendMessage(message: unknown): Promise<void> {
		if (this.closed) throw new Error('CDP channel closed');
		this.forward(this, message as Outgoing);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.release(this);
		this.end();
	}

	deliver(msg: Record<string, unknown>): void {
		if (!this.closed) this.messages.fire(msg);
	}

	end(): void {
		if (this.closed) return;
		this.closed = true;
		this.ownedSessions.clear();
		this.closedEmitter.fire();
		this.messages.dispose();
		this.closedEmitter.dispose();
	}
}

/**
 * Shares one `--remote-debugging-pipe` connection between the host's own
 * root-level calls and many per-tab channels.
 *
 * Chrome's pipe has a single id space and carries every session's events on
 * the same stream, so the mux renumbers and routes:
 *  - A channel's command goes out under a fresh pipe id; its response comes
 *    back to that channel under the id the channel used.
 *  - A response carrying `result.sessionId` (`Target.attachToBrowserTarget`,
 *    `Target.attachToTarget`) gives that session to the channel. A
 *    `Target.attachedToTarget` under an owned session gives the child to the
 *    same channel; `Target.detachedFromTarget` takes it away.
 *  - Events for an owned session reach only its owner. Root events (no
 *    sessionId) reach only `onRootEvent`, so one tab never sees another's
 *    traffic, whatever it asks Chrome for.
 */
export class PipeMux {
	private nextId = 0;
	private closed = false;
	private readonly pending = new Map<number, Pending>();
	private readonly channels = new Set<Channel>();
	private readonly rootEvents = new Emitter<{ method: string; params: any }>();
	readonly onRootEvent = this.rootEvents.event;

	constructor(private readonly pipe: PipeConnection) {
		pipe.onMessage(msg => this.dispatch(msg));
		pipe.onClose(() => this.handleClose());
	}

	/** The host's own calls (`Target.*`, `Browser.*`); pass `sessionId` to address an attached session. */
	send<T = any>(method: string, params?: object, sessionId?: string): Promise<T> {
		if (this.closed) return Promise.reject(new Error('Browser pipe closed'));
		const id = ++this.nextId;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, { kind: 'host', resolve: resolve as (r: unknown) => void, reject });
			this.pipe.send({ id, method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) });
		});
	}

	/** A channel for one tab. Root-level commands it sends are allowed; events reach it only for sessions it owns. */
	channel(): MuxChannel {
		const ch = new Channel((c, msg) => this.forward(c, msg), c => this.release(c));
		if (this.closed) ch.end();
		else this.channels.add(ch);
		return ch;
	}

	private forward(ch: Channel, msg: Outgoing): void {
		if (this.closed) throw new Error('Browser pipe closed');
		const id = ++this.nextId;
		this.pending.set(id, { kind: 'channel', channel: ch, originalId: msg.id });
		this.pipe.send({ ...msg, id });
	}

	/** A channel closing on purpose: detach what it attached so Chrome drops the sessions too. */
	private release(ch: Channel): void {
		this.channels.delete(ch);
		for (const sessionId of ch.ownedSessions) this.detach(sessionId);
	}

	private detach(sessionId: string): void {
		// A child detaches along with its parent, so some of these fail; that is fine.
		this.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
	}

	private dispatch(msg: Record<string, unknown>): void {
		if (typeof msg.id === 'number') {
			this.settle(msg.id, msg);
			return;
		}
		if (typeof msg.method !== 'string') return;
		const params = (msg.params ?? {}) as Record<string, unknown>;
		const child = typeof params.sessionId === 'string' ? params.sessionId : undefined;
		const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
		if (!sessionId) {
			// A root-level attach (the target closed, say) ending is the end of that session for whoever owned it.
			if (child && msg.method === 'Target.detachedFromTarget') {
				for (const ch of this.channels) ch.ownedSessions.delete(child);
			}
			this.rootEvents.fire({ method: msg.method, params });
			return;
		}
		const owner = this.ownerOf(sessionId);
		if (!owner) return;
		if (child && msg.method === 'Target.attachedToTarget') owner.ownedSessions.add(child);
		else if (child && msg.method === 'Target.detachedFromTarget') owner.ownedSessions.delete(child);
		owner.deliver(msg);
	}

	private settle(id: number, msg: Record<string, unknown>): void {
		const entry = this.pending.get(id);
		if (!entry) return;
		this.pending.delete(id);
		if (entry.kind === 'host') {
			if (msg.error) entry.reject(new Error((msg.error as { message?: string }).message ?? 'CDP error'));
			else entry.resolve(msg.result ?? {});
			return;
		}
		const sessionId = (msg.result as { sessionId?: unknown } | undefined)?.sessionId;
		if (entry.channel.closed) {
			// An attach that completed after its channel closed would otherwise leak the session.
			if (typeof sessionId === 'string') this.detach(sessionId);
			return;
		}
		if (typeof sessionId === 'string') entry.channel.ownedSessions.add(sessionId);
		entry.channel.deliver({ ...msg, id: entry.originalId });
	}

	private ownerOf(sessionId: string): Channel | undefined {
		for (const ch of this.channels) {
			if (ch.ownedSessions.has(sessionId)) return ch;
		}
		return undefined;
	}

	private handleClose(): void {
		if (this.closed) return;
		this.closed = true;
		for (const entry of this.pending.values()) {
			if (entry.kind === 'host') entry.reject(new Error('Browser pipe closed'));
		}
		this.pending.clear();
		for (const ch of this.channels) ch.end();
		this.channels.clear();
		this.rootEvents.dispose();
	}
}
