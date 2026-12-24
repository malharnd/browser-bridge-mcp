/**
 * Results of page scripts that outlive the wait for them.
 *
 * A script still running when the caller's wait is over used to have its
 * result thrown away, and the only way on was to run it again, which repeats
 * whatever it does. Here the wait ends but the work does not: the caller gets
 * an id, and collects the result with it later.
 */
import * as crypto from 'crypto';

/** How long a call waits for a script unless it says. */
export const EVAL_WAIT_MS = 30_000;
/** The longest one call may wait. Agent apps have limits of their own on a tool call. */
export const MAX_EVAL_WAIT_MS = 120_000;
export const MIN_EVAL_WAIT_MS = 100;
/** How long a script may run in all, and how long a finished result is then kept for whoever asked. */
export const EVAL_KEEP_MS = 300_000;
const MAX_KEPT = 20;

/** The wait a `timeoutMs` asks for, or why it cannot. */
export function waitFrom(timeoutMs: unknown): { ms: number; error?: undefined } | { ms?: undefined; error: string } {
	if (timeoutMs === undefined) return { ms: EVAL_WAIT_MS };
	if (typeof timeoutMs !== 'number' || !(timeoutMs >= MIN_EVAL_WAIT_MS && timeoutMs <= MAX_EVAL_WAIT_MS)) {
		return { error: `timeoutMs must be a number of milliseconds from ${MIN_EVAL_WAIT_MS} to ${MAX_EVAL_WAIT_MS}.` };
	}
	return { ms: timeoutMs };
}

type Outcome<T> = { done: true; value: T } | { done: false; id: string };

interface Kept<T> { work: Promise<T>; owner: string | undefined; settled: boolean }

export class LateResults<T> {
	private readonly kept = new Map<string, Kept<T>>();

	constructor(private readonly o: { keepMs: number; max: number } = { keepMs: EVAL_KEEP_MS, max: MAX_KEPT }) {}

	get size(): number { return this.kept.size; }

	/** Wait up to `ms` for `work`. When it takes longer, keep it for `owner` (a session) under an id. Rejects when `work` does in time. */
	async wait(work: Promise<T>, ms: number, owner: string | undefined): Promise<Outcome<T>> {
		const value = await this.within(work, ms);
		if (value) return value;
		this.makeRoom();
		const id = `eval-${crypto.randomBytes(6).toString('hex')}`;
		const entry: Kept<T> = { work, owner, settled: false };
		this.kept.set(id, entry);
		const settle = () => {
			entry.settled = true;
			setTimeout(() => this.kept.delete(id), this.o.keepMs).unref();
		};
		work.then(settle, settle);
		return { done: false, id };
	}

	/** Wait again for a kept result, which is handed over once. Undefined when `owner` has none by that id. Rejects when the work failed. */
	async collect(id: string, ms: number, owner: string | undefined): Promise<Outcome<T> | undefined> {
		const entry = this.kept.get(id);
		if (!entry || entry.owner !== owner) return undefined;
		try {
			const value = await this.within(entry.work, ms);
			if (!value) return { done: false, id };
			this.kept.delete(id);
			return value;
		} catch (err) {
			this.kept.delete(id);
			throw err;
		}
	}

	private async within(work: Promise<T>, ms: number): Promise<{ done: true; value: T } | undefined> {
		let timer: NodeJS.Timeout | undefined;
		try {
			return await Promise.race([
				work.then(value => ({ done: true as const, value })),
				new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); }),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	/** Full: the oldest finished one goes, or the oldest of all. */
	private makeRoom(): void {
		if (this.kept.size < this.o.max) return;
		const finished = [...this.kept].find(([, e]) => e.settled);
		this.kept.delete((finished ?? [...this.kept][0])[0]);
	}
}
