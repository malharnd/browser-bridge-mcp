import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** `~/.browser-bridge-mcp`, where the extension and the helper keep their state. */
const DEFAULT_HOME = path.join(os.homedir(), '.browser-bridge-mcp');

/** Where POSIX sockets live: `<home>/sockets`, created owner-only. */
export function socketsDir(home: string = DEFAULT_HOME): string {
	return path.join(home, 'sockets');
}

/**
 * Where a bridge's control socket lives. A unix socket on POSIX, a named
 * pipe on Windows. Keyed by id (a workspace for VS Code, `standalone` for the
 * helper) so several bridges coexist without the port-scanning dance TCP
 * required.
 *
 * `home` is only ever not the default in tests (`BROWSER_MCP_HOME`); it keeps
 * a test helper's endpoint apart from a real one.
 */
export function socketPathFor(id: string, home: string = DEFAULT_HOME): string {
	if (process.platform === 'win32') {
		// Named pipes are not filesystem objects, and there is no directory to
		// protect them with: the pipe namespace is machine-wide, and any local
		// user can create a pipe under any name that is not yet taken. A fixed
		// name can therefore be claimed first by someone else; the standalone
		// helper avoids that with a random name (standaloneSocketPath). Being
		// machine-wide rather than under `home`, another home gets its own name.
		const scope = home === DEFAULT_HOME ? '' : `-${crypto.createHash('sha256').update(home).digest('hex').slice(0, 12)}`;
		return `\\\\.\\pipe\\browser-bridge-mcp-${id}${scope}`;
	}
	// Deliberately not os.tmpdir(): it is world-writable with a predictable
	// name, so another local user could pre-create the path (denial of
	// service, or worse if they create it as a socket and accept on it).
	// The sockets directory is created 0700 before any bind, which also closes
	// the window between listen() and chmod where the socket sat at default
	// permissions.
	return path.join(socketsDir(home), `${id}.sock`);
}

/**
 * The endpoint a standalone helper listens on. On Windows a fresh random
 * name per start, so no other local user can claim it first; the helper
 * records it in `helper.lock` and `helper.json`, which live in the owner's
 * home, and clients read it from there. On POSIX the fixed socket path,
 * whose directory is owner-only.
 */
export function standaloneSocketPath(home: string = DEFAULT_HOME): string {
	const fixed = socketPathFor('standalone', home);
	return process.platform === 'win32' ? `${fixed}-${crypto.randomBytes(8).toString('hex')}` : fixed;
}

/**
 * The endpoint the Chrome-profiles helper listens on: like the standalone
 * helper's, a fresh random pipe name on Windows, the fixed owner-only socket
 * on POSIX.
 */
export function profilesSocketPath(home: string = DEFAULT_HOME): string {
	const fixed = socketPathFor('chrome-profiles', home);
	return process.platform === 'win32' ? `${fixed}-${crypto.randomBytes(8).toString('hex')}` : fixed;
}

/** Create the socket directory owner-only before anything binds inside it. */
export async function ensureSocketsDir(home: string = DEFAULT_HOME): Promise<void> {
	if (process.platform === 'win32') return;
	const dir = socketsDir(home);
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
	// mkdir's mode is masked by umask, and the directory may predate this
	// version, so assert the mode rather than assume it.
	await fs.promises.chmod(dir, 0o700).catch(() => undefined);
}
