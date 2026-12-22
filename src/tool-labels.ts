import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';

/** What a call can change: nothing, only what the browser shows, or data (a page's, a file, a setting). */
type Effect = 'reads' | 'shows' | 'changes';

/**
 * The title and effect of every MCP tool. Clients use them to name the tool and
 * to decide when to ask the user first, so when in doubt a tool `changes`.
 */
const LABELS: Record<string, [title: string, effect: Effect]> = {
	// Leaving a page loses what was typed into it.
	browser_navigate: ['Go to a web page', 'changes'],
	browser_eval: ['Run JavaScript in the page', 'changes'],
	browser_click: ['Click on the page', 'changes'],
	browser_hover: ['Move the mouse over the page', 'shows'],
	browser_drag: ['Drag on the page', 'changes'],
	browser_press_key: ['Press a key', 'changes'],
	browser_type: ['Type into the page', 'changes'],
	browser_scroll: ['Scroll the page', 'shows'],
	browser_screenshot: ['Take a screenshot', 'reads'],
	browser_emulate: ['Change the screen size or theme', 'shows'],
	browser_screenshot_slice: ['Take a screenshot of one part', 'reads'],
	// Writes a file when given `outputPath`, over one that is there.
	browser_markdown: ['Get the page as Markdown', 'changes'],
	browser_pixel: ['Read colours on the page', 'reads'],
	browser_snapshot: ['Read the page structure', 'reads'],
	browser_dom: ['Read the page HTML', 'reads'],
	browser_console: ['Read the console', 'reads'],
	browser_network: ['Read network requests', 'reads'],
	browser_network_clear: ['Clear the network log', 'changes'],
	browser_download_set: ['Set where downloads go', 'changes'],
	browser_downloads: ['List downloads', 'reads'],
	browser_url: ['Get the page address', 'reads'],
	browser_status: ['Check the browser connection', 'reads'],
	browser_tab_open: ['Open a tab', 'shows'],
	browser_tab_close: ['Close a tab', 'changes'],
	browser_tab_list: ['List tabs', 'reads'],
	browser_tab_activate: ['Switch tab', 'shows'],
};

/** The MCP annotations of a tool. Throws for a tool without a label, so that none ships without one. */
export function toolAnnotations(name: string): ToolAnnotations & { title: string } {
	const label = LABELS[name];
	if (!label) throw new Error(`${name} has no entry in tool-labels.ts`);
	const [title, effect] = label;
	return { title, readOnlyHint: effect === 'reads', destructiveHint: effect === 'changes' };
}
