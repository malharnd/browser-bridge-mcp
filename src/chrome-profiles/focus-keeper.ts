/**
 * Which window has the keyboard, so the bridge can give it back.
 *
 * Chrome activates a window whenever one of its pages opens a tab, even a tab
 * opened behind (a Ctrl+click), and brings a `target=_blank` tab to the front.
 * Someone typing in another tab or window of the same Chrome loses the cursor.
 * Chrome cannot be told not to, so the host reads who had the keyboard just
 * before, and activates that tab again as soon as the new one appears.
 *
 * DevTools does not say which tab has the keyboard without attaching to every
 * page, which the profile lock rules out. The operating system does say which
 * window is active, and its title names the tab showing in it.
 */
import { ChildProcess, spawn } from 'child_process';
import * as path from 'path';
import type { Logger } from '../platform';

export interface FocusedWindow {
	pid: number;
	title: string;
}

/** Reads the active window of the desktop. */
export interface FocusSource {
	/** Get ready to answer quickly; called when the host connects to Chrome. */
	start(): void;
	/** The active window, or null when there is none or it cannot be read in time. Never rejects. */
	read(): Promise<FocusedWindow | null>;
	stop(): void;
}

/** How long a read may take before the caller goes on without an answer. */
const READ_TIMEOUT_MS = 1000;

/** Answers one line, `<id> <pid> <title, base64 of UTF-8>`, for each line (an id) it reads; ends with its stdin. */
const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace BrowserBridge -Name Focus -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr h, out int p); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);'
while ($null -ne ($id = [Console]::In.ReadLine())) {
	$h = [BrowserBridge.Focus]::GetForegroundWindow()
	$p = 0
	[void][BrowserBridge.Focus]::GetWindowThreadProcessId($h, [ref]$p)
	$s = New-Object System.Text.StringBuilder 2048
	[void][BrowserBridge.Focus]::GetWindowText($h, $s, 2048)
	[Console]::Out.WriteLine("$id $p " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s.ToString())))
}`;

/**
 * Windows: one hidden PowerShell that stays for as long as the host is
 * connected. Starting it takes about half a second, a read under a millisecond.
 * Where it cannot run (a locked-down PowerShell), every read is null.
 */
export class WindowsFocusSource implements FocusSource {
	private child: ChildProcess | null = null;
	private failed = false;
	private nextId = 0;
	private buffer = '';
	private readonly waiting = new Map<string, (w: FocusedWindow | null) => void>();

	constructor(private readonly log: Logger) {}

	start(): void {
		if (this.child || this.failed) return;
		const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
		const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
		this.child = child;
		this.buffer = '';
		const ended = () => {
			if (this.child !== child) return;
			// It ended by itself: starting it again would only fail again.
			this.failed = true;
			this.child = null;
			this.settleAll();
			this.log.appendLine('[profiles] cannot read the active window; the keyboard focus may move when an agent opens a tab');
		};
		child.once('error', ended);
		child.once('exit', ended);
		child.stdin?.on('error', () => undefined);
		child.stdout?.setEncoding('utf8');
		child.stdout?.on('data', (chunk: string) => { if (this.child === child) this.onData(chunk); });
		// It must never keep this process running; it ends itself once its stdin closes with us.
		child.unref();
		(child.stdin as unknown as { unref?(): void } | null)?.unref?.();
		(child.stdout as unknown as { unref?(): void } | null)?.unref?.();
	}

	read(): Promise<FocusedWindow | null> {
		this.start();
		const child = this.child;
		if (!child?.stdin?.writable) return Promise.resolve(null);
		const id = String(++this.nextId);
		return new Promise(resolve => {
			const timer = setTimeout(() => { this.waiting.delete(id); resolve(null); }, READ_TIMEOUT_MS);
			this.waiting.set(id, w => { clearTimeout(timer); this.waiting.delete(id); resolve(w); });
			child.stdin?.write(`${id}\n`);
		});
	}

	stop(): void {
		const child = this.child;
		this.child = null;
		this.settleAll();
		child?.stdin?.end();
	}

	private settleAll(): void {
		for (const settle of [...this.waiting.values()]) settle(null);
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		const lines = this.buffer.split(/\r?\n/);
		this.buffer = lines.pop() ?? '';
		for (const line of lines) {
			const [id, pid, title] = line.split(' ');
			this.waiting.get(id)?.(Number(pid) > 0 ? { pid: Number(pid), title: Buffer.from(title ?? '', 'base64').toString('utf8') } : null);
		}
	}
}

/** The source for this system; undefined where there is none (macOS, Linux). */
export function defaultFocusSource(log: Logger): FocusSource | undefined {
	return process.platform === 'win32' ? new WindowsFocusSource(log) : undefined;
}

const plain = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * The tab showing in a Chrome window, from the window's title: the tab's title,
 * a dash and the rest (`Inbox - Google Chrome`). Undefined when no tab fits, or
 * when several share the title: activating the wrong one would switch the
 * user's tab, which is worse than losing the cursor.
 */
export function tabOfWindow<T extends { title: string }>(windowTitle: string, tabs: Iterable<T>): T | undefined {
	const shown = plain(windowTitle);
	let best: T[] = [];
	let length = 0;
	for (const tab of tabs) {
		const title = plain(tab.title);
		if (!title || title.length < length || !shown.startsWith(title) || !/^ [-\u2013\u2014] /.test(shown.slice(title.length))) continue;
		if (title.length > length) best = [];
		length = title.length;
		best.push(tab);
	}
	return best.length === 1 ? best[0] : undefined;
}
