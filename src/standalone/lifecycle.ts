/**
 * The standalone helper's start and exit decisions, kept pure so they can be
 * tested without a process, a lock file or a browser.
 */

/**
 * What `helper.lock` holds: the helper's pid, its endpoint (random per start
 * on Windows, so the lock has to say it), and its browser's pid once one runs.
 */
export interface LockData { pid: number; browserPid?: number; socketPath?: string }

/**
 * A pid worth asking about. 0 and negative pids address process groups (and
 * `process.kill(-1)` signals every process the user owns on POSIX), so a lock
 * holding one is treated as holding none.
 */
const realPid = (pid: number | undefined): pid is number => typeof pid === 'number' && Number.isInteger(pid) && pid > 0;

/**
 * What a starting helper does about the lock it finds:
 *  - its helper is alive: another helper is running, so this one exits;
 *  - its helper is dead but its browser is alive: that browser holds the
 *    profile and cannot be reattached over a pipe, so it is closed first;
 *  - otherwise the lock is stale or absent, and the helper takes it.
 */
export function decideStartup(
	lock: LockData | null,
	alive: (pid: number) => boolean,
): { action: 'proceed' } | { action: 'already-running' } | { action: 'kill-orphan-browser'; browserPid: number } {
	if (!lock) return { action: 'proceed' };
	if (realPid(lock.pid) && alive(lock.pid)) return { action: 'already-running' };
	if (realPid(lock.browserPid) && alive(lock.browserPid)) return { action: 'kill-orphan-browser', browserPid: lock.browserPid };
	return { action: 'proceed' };
}

/**
 * How long a client that sent no pid counts as live after its last request.
 * Its liveness cannot be checked, so it lasts one exit-check interval.
 */
export const PIDLESS_CLIENT_TTL_MS = 30_000;

/**
 * The MCP servers using the helper, by `X-Bridge-Client` id. Each sends its
 * process id in `X-Bridge-Client-Pid`; a client stops counting when it calls
 * `/client/release` or a sweep finds its pid dead.
 */
export class ClientLiveness {
	private readonly clients = new Map<string, { pid?: number; lastSeen: number }>();

	constructor(private readonly alive: (pid: number) => boolean) {}

	/** A request from `clientId` arrived at `now`. */
	seen(clientId: string, pid: number | undefined, now: number): void {
		this.clients.set(clientId, { pid: realPid(pid) ? pid : undefined, lastSeen: now });
	}

	release(clientId: string): void {
		this.clients.delete(clientId);
	}

	/** Drops clients whose pid is dead, and pid-less clients quiet for {@link PIDLESS_CLIENT_TTL_MS}. */
	sweep(now: number = Date.now()): void {
		for (const [id, client] of this.clients) {
			const live = client.pid !== undefined
				? this.alive(client.pid)
				: now - client.lastSeen < PIDLESS_CLIENT_TTL_MS;
			if (!live) this.clients.delete(id);
		}
	}

	get count(): number {
		return this.clients.size;
	}
}

/**
 * The helper exits once no browser is running and no live client remains, and
 * that has held for the grace period. It never closes a browser on idle.
 * `quietSinceMs` is when both first held, or null while either does not.
 */
export function shouldExit(s: { browserRunning: boolean; liveClients: number; quietSinceMs: number | null; now: number; graceMs: number }): boolean {
	return !s.browserRunning
		&& s.liveClients === 0
		&& s.quietSinceMs !== null
		&& s.now - s.quietSinceMs >= s.graceMs;
}
