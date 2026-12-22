import * as os from 'os';
import * as path from 'path';

/** `BROWSER_MCP_HOME` (a test-only override) or `~/.browser-bridge-mcp`. */
export function homeDir(env: Record<string, string | undefined> = process.env): string {
	return env.BROWSER_MCP_HOME || path.join(os.homedir(), '.browser-bridge-mcp');
}

export const paths = (home: string) => ({
	profile: path.join(home, 'profile'),
	logs: path.join(home, 'logs'),
	standaloneDir: path.join(home, 'standalone'),
	helperJson: path.join(home, 'standalone', 'helper.json'),
	helperLock: path.join(home, 'standalone', 'helper.lock'),
	downloads: path.join(home, 'downloads'),
	profilesDir: path.join(home, 'chrome-profiles'),
	profilesHelperJson: path.join(home, 'chrome-profiles', 'helper.json'),
	profilesHelperLock: path.join(home, 'chrome-profiles', 'helper.lock'),
	profilesNumbers: path.join(home, 'chrome-profiles', 'numbers.json'),
	profilesLog: path.join(home, 'logs', 'chrome-profiles.log'),
});
