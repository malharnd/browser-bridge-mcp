/**
 * Wait until the document a navigation started (its `loaderId`) is the main
 * frame's, and has its DOM (`readyState` past `loading`). `Page.navigate`
 * answers once the navigation has started, so a read sent straight after it
 * can land in the old page, or in the new one before its body is parsed.
 * False at the limit: a slow page is still a navigation that went through.
 */
export async function waitForDocument(
	send: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
	loaderId: string,
	{ timeoutMs = 10_000, pollMs = 50 }: { timeoutMs?: number; pollMs?: number } = {},
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const tree = await send('Page.getFrameTree') as { frameTree?: { frame?: { loaderId?: string } } };
			if (tree?.frameTree?.frame?.loaderId === loaderId) {
				const state = await send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }) as { result?: { value?: unknown } };
				if (state?.result?.value !== 'loading') return true;
			}
		} catch {
			// The old page's context is going away: ask again.
		}
		await new Promise(resolve => setTimeout(resolve, pollMs));
	}
	return false;
}
