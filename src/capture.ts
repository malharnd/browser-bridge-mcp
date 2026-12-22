/**
 * Screenshots sized in the page's own CSS px. Pure, no `vscode` import, so
 * `tests/unit.mjs` can pin the arithmetic.
 *
 * `Page.captureScreenshot` returns device px: on a page zoomed to 110%, or on a
 * display scaled to 150%, the image is that much larger than the page's CSS
 * size. An agent reads a position off the image and clicks there, in CSS px,
 * so the click landed that much too far right and down, on whatever is there.
 * A clip with a scale has Chrome draw the image at CSS size instead.
 */

export interface PageView {
	innerWidth: number;
	innerHeight: number;
	/** Page zoom × display scale (or the emulated device scale factor). */
	devicePixelRatio: number;
	/** The page zoom alone. A clip is in px of the zoomed page, not in CSS px. */
	zoom: number;
	/** Pinch-zoom scale: below 1 on a phone page shown zoomed out. */
	scale: number;
	pageX: number;
	pageY: number;
	contentWidth: number;
	contentHeight: number;
}

export interface ImageInfo {
	width: number;
	height: number;
	/** The size of what was captured, in CSS px. */
	cssWidth: number;
	cssHeight: number;
	/** Image px per CSS px: 1 when a position in the image is a position on the page. */
	scale: number;
	fullPage?: true;
	/** With `fullPage`: where the viewport starts on the page. */
	scrollX?: number;
	scrollY?: number;
}

const usable = (view: PageView | undefined): view is PageView =>
	!!view && [view.innerWidth, view.innerHeight, view.devicePixelRatio, view.zoom, view.scale].every(v => Number.isFinite(v) && v > 0);

/** The clip that captures the viewport, or the whole page, at one image px per CSS px. Undefined when a plain capture does that already, or the page's size is not known. */
export function cssClip(view: PageView | undefined, fullPage: boolean): { x: number; y: number; width: number; height: number; scale: number } | undefined {
	if (!usable(view)) return undefined;
	const is1 = (v: number) => Math.abs(v - 1) < 1e-3;
	if (is1(view.devicePixelRatio) && is1(view.zoom) && is1(view.scale)) return undefined;
	const box = fullPage
		? { x: 0, y: 0, width: view.contentWidth, height: view.contentHeight }
		: { x: view.pageX, y: view.pageY, width: view.innerWidth, height: view.innerHeight };
	return {
		x: box.x * view.zoom,
		y: box.y * view.zoom,
		width: box.width * view.zoom,
		height: box.height * view.zoom,
		scale: 1 / view.devicePixelRatio,
	};
}

/** Width and height from a base64 PNG's header. */
export function pngSize(base64: string): { width: number; height: number } | undefined {
	const head = Buffer.from(base64.slice(0, 48), 'base64');
	if (head.length < 24 || head.readUInt32BE(0) !== 0x89504e47 || head.toString('latin1', 12, 16) !== 'IHDR') return undefined;
	return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/**
 * What an image shows, measured on the image itself: a browser that ignored
 * the clip is then reported with its real ratio, not with the one asked for.
 */
export function imageInfo(base64: string, view: PageView | undefined, fullPage: boolean): ImageInfo | undefined {
	const size = pngSize(base64);
	if (!size || !usable(view)) return undefined;
	const cssWidth = Math.round(fullPage ? view.contentWidth : view.innerWidth);
	const cssHeight = Math.round(fullPage ? view.contentHeight : view.innerHeight);
	if (!(cssWidth > 0)) return undefined;
	// Chrome rounds the size: two px either way is the same size.
	const scale = Math.abs(size.width - cssWidth) <= 2 ? 1 : Math.round((size.width / cssWidth) * 1000) / 1000;
	return { ...size, cssWidth, cssHeight, scale, ...(fullPage ? { fullPage: true as const, scrollX: Math.round(view.pageX), scrollY: Math.round(view.pageY) } : {}) };
}

/** How to turn a position in the image into the x and y of a click, in words. */
export function describeImage(info: ImageInfo): string {
	const size = `The image is ${info.width}×${info.height} px`;
	const same = info.scale === 1;
	const ratio = same
		? `${size}, the same as the page's CSS pixels.`
		: `${size} for ${info.cssWidth}×${info.cssHeight} CSS pixels of the page.`;
	const steps = [
		...(same ? [] : [`divide a position in it by ${info.scale}`]),
		...(info.fullPage ? [`subtract the scroll position (now ${info.scrollX}, ${info.scrollY})`] : []),
	];
	return steps.length
		? `${ratio} To get x and y for browser_click, ${steps.join(', then ')}.`
		: `${ratio} A position in it is the x and y for browser_click.`;
}
