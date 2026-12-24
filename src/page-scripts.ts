/**
 * JavaScript the bridge runs inside a page to find what is at a point and what
 * a person would call it. Kept as source text: it is sent over CDP.
 */

/**
 * Helpers for the scripts below.
 *  - `up(n)`: the parent, through a shadow root to its host.
 *  - `topAt(x, y)`: the innermost element on top there, inside open shadow roots too.
 *  - `holds(a, b)`: whether `b` is `a` or inside it, shadow roots included.
 *  - `tag(n)`: `button#save`.
 */
const HELPERS = `
	const up = n => n.parentElement || (n.getRootNode() instanceof ShadowRoot ? n.getRootNode().host : null);
	const topAt = (x, y) => {
		let el = document.elementFromPoint(x, y);
		while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; }
		return el;
	};
	const holds = (a, b) => { for (let n = b; n; n = up(n)) if (n === a) return true; return false; };
	const tag = n => n.tagName.toLowerCase() + (n.id ? '#' + n.id : '');`;

/**
 * The visible size, `[width, height]`, when a viewport point lies outside it and
 * nothing is there; null otherwise. Input sent there reaches nothing.
 */
export function outsideView(x: number, y: number): string {
	return `(() => {
		const x = ${Number(x)}, y = ${Number(y)}, v = window.visualViewport;
		const w = Math.max(innerWidth, v ? v.width : 0), h = Math.max(innerHeight, v ? v.height : 0);
		return (x < 0 || y < 0 || x >= w || y >= h) && !document.elementFromPoint(x, y) ? [Math.floor(w), Math.floor(h)] : null;
	})()`;
}

/**
 * What is on top at a viewport point: `{ at, inside?, text? }`. `inside` is the
 * control around it, when `at` is only a part of one (an icon in a button), and
 * `text` what that control is called. A field gives its label, never its value.
 */
export function whatIsAt(x: number, y: number): string {
	return `(() => {${HELPERS}
		const el = topAt(${Number(x)}, ${Number(y)});
		if (!el) return null;
		const CONTROL = 'a[href],button,input,select,textarea,summary,label,option,[role=button],[role=link],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=option],[role=treeitem]';
		let control = el;
		while (control && !control.matches(CONTROL)) control = up(control);
		const t = control || el;
		const clean = s => String(s || '').replace(/\\s+/g, ' ').trim();
		const byId = ids => clean((ids || '').split(/\\s+/).map(id => { const n = id && t.getRootNode().getElementById?.(id); return n ? n.textContent : ''; }).join(' '));
		const own = () => {
			if (t.matches('input[type=button],input[type=submit],input[type=reset]')) return clean(t.value);
			if (t.matches('input,select,textarea')) return clean(t.labels && t.labels[0] && t.labels[0].innerText) || clean(t.placeholder) || clean(t.name);
			if (control || !t.childElementCount) return clean(t.innerText === undefined ? t.textContent : t.innerText);
			return '';
		};
		const text = byId(t.getAttribute('aria-labelledby')) || clean(t.getAttribute('aria-label')) || own() || clean(t.getAttribute('title')) || clean(t.getAttribute('alt')) || clean(control && t.querySelector('img[alt]') && t.querySelector('img[alt]').alt);
		return { at: tag(el), ...(control && control !== el ? { inside: tag(control) } : {}), ...(text ? { text: text.length > 80 ? text.slice(0, 79) + '…' : text } : {}) };
	})()`;
}

/**
 * A function `(el, label)` that gives the centre of an element, or why there is
 * none. It scrolls the element into view first unless it is there already (or
 * `scroll` is false), so one on screen keeps its position.
 */
export function centreOf(options: { scroll: boolean; checkCovered: boolean }): string {
	return `(el, label) => {${HELPERS}
		if (!el) return { error: 'Element not found: ' + label };
		const fits = r => r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight && r.right <= window.innerWidth;
		if (${options.scroll} && !fits(el.getBoundingClientRect())) el.scrollIntoView({ block: 'center', inline: 'center' });
		const r = el.getBoundingClientRect();
		if (!r.width || !r.height) return { zeroSize: true, error: 'Element has no layout box (width or height 0), so it is not rendered: ' + label + '.' };
		const x = r.left + r.width / 2, y = r.top + r.height / 2;
		const out = { x, y, inViewport: fits(r) };
		if (${options.checkCovered}) { const top = topAt(x, y); out.covered = top !== null && !holds(el, top); }
		return out;
	}`;
}
