/**
 * Opening a tab from inside an existing page, shared by the standalone host
 * (`ChromeHost`) and the Chrome-profiles host: `window.open` from an
 * anchor tab lands in the anchor's window (and, for a profile, its browser
 * context), which `Target.createTarget` cannot promise.
 *
 * Each host keeps its own choice of anchor and what a claimed tab must
 * satisfy beyond the common rule; the mechanism ({@link runPlacement}) and the
 * nonce bookkeeping ({@link PlacementClaims}) are here.
 */
import * as crypto from 'crypto';
import type { PipeMux } from './pipe-mux';

/** How long a tab may take to appear in the app's existing window before the host opens a new window instead. */
export const PLACEMENT_TIMEOUT_MS = 5000;
/** How long a placed tab waits for the anchor's answer about whether it was in front. */
export const PLACEMENT_ANSWER_MS = 1000;

/**
 * Runs in the anchor's isolated world. A page served with a CSP sandbox (an
 * opaque origin over http or https; about:blank, data: and file: pages are
 * opaque without one) would hand its sandbox to every tab it opens, so it
 * opens none and says so.
 *
 * A background open (`background`) clicks a link with the new-tab modifier
 * (Ctrl, or Cmd on macOS), which Chrome opens as a background tab: the tab in
 * front of the window stays there, whichever it is, and no one has to work out
 * which tab that was (`document.visibilityState` cannot say: Chrome reports a
 * covered window's front tab as hidden). The link sits in a closed shadow root
 * and the click is not composed, so the page's own listeners never see it and
 * cannot cancel it. It answers 'background'.
 *
 * Otherwise, or when the link cannot be made (a document that is not HTML), it
 * calls `window.open`, which brings the new tab to the front, and reports
 * whether the anchor was the tab in front, which the new tab takes over. (An
 * anchor the bridge keeps drawn, see `CDPTab.keepDrawing`, always says it was.)
 */
export function placementScript(nonce: string, background = false, mac = process.platform === 'darwin'): string {
	return `(() => {
		if (self.origin === 'null' && /^https?:$/.test(location.protocol)) return 'sandboxed';
		const url = 'about:blank#${nonce}';
		if (${background}) {
			let host;
			try {
				host = document.createElement('span');
				const root = host.attachShadow({ mode: 'closed' });
				const a = document.createElement('a');
				a.href = url;
				a.target = '_blank';
				a.rel = 'noopener';
				root.append(a);
				(document.body || document.documentElement).append(host);
				a.dispatchEvent(new MouseEvent('click', { ctrlKey: ${!mac}, metaKey: ${mac}, bubbles: true, cancelable: true, composed: false, view: window }));
				return 'background';
			} catch {
				/* not an HTML document: fall back to window.open */
			} finally {
				host?.remove();
			}
		}
		const front = document.visibilityState === 'visible';
		window.open(url, '_blank', 'noopener');
		return front ? 'front' : 'behind';
	})()`;
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** What a placed tab needs to be checked against a claim. */
export interface PlacedTabLike {
	readonly url: string;
	/** False when the tab was opened with no reference back to its opener (`noopener`). */
	readonly canAccessOpener?: boolean;
}

/** What {@link PlacementClaims.match} made of a tab. */
export type ClaimMatch =
	/** Carries no nonce of ours. */
	| 'none'
	/** The tab a placement was waiting for; handed to it. */
	| 'claimed'
	/** Carries a waiting nonce but was not opened as asked: the caller closes it, and that placement fails. */
	| 'refused'
	/** Carries the nonce of a placement that already gave up: the caller closes it. */
	| 'late';

interface Waiting<T> {
	accept: (tab: T) => boolean;
	settle: (result: { tab: T | null; refused: boolean }) => void;
}

/**
 * Placements waiting for their tab, by nonce, and the nonces of placements
 * that gave up. A tab is claimed only if its url is exactly
 * `about:blank#<nonce>`, its opener has no handle on it, and the host's own
 * `accept` agrees.
 */
export class PlacementClaims<T extends PlacedTabLike> {
	private readonly waiting = new Map<string, Waiting<T>>();
	private readonly abandoned = new Set<string>();

	wait(nonce: string, accept: (tab: T) => boolean, settle: Waiting<T>['settle']): void {
		this.waiting.set(nonce, { accept, settle });
	}

	/** Stop waiting for `nonce`; a tab that turns up with it later is `late`. */
	giveUp(nonce: string): void {
		if (this.waiting.delete(nonce)) this.abandoned.add(nonce);
	}

	match(tab: T): ClaimMatch {
		for (const [nonce, w] of this.waiting) {
			if (!tab.url.includes(nonce)) continue;
			this.waiting.delete(nonce);
			if (tab.url === `about:blank#${nonce}` && tab.canAccessOpener === false && w.accept(tab)) {
				w.settle({ tab, refused: false });
				return 'claimed';
			}
			w.settle({ tab: null, refused: true });
			return 'refused';
		}
		for (const nonce of this.abandoned) {
			if (!tab.url.includes(nonce)) continue;
			this.abandoned.delete(nonce);
			return 'late';
		}
		return 'none';
	}

	/** Forget the nonces of placements that gave up (their browser or connection is gone). */
	forgetAbandoned(): void {
		this.abandoned.clear();
	}

	/** End every waiting placement with no tab, and forget the abandoned nonces. */
	clear(): void {
		const waiting = [...this.waiting.values()];
		this.waiting.clear();
		this.abandoned.clear();
		for (const w of waiting) w.settle({ tab: null, refused: false });
	}
}

export interface PlacementResult<T> {
	/** The tab, when one passed the claim. */
	tab: T | null;
	/** The anchor's answer (`background`, `front`, `behind`, `sandboxed`), or null when it gave none. */
	outcome: string | null;
	/** A tab carried the nonce but failed the claim (the host closes it in `match`'s caller). */
	refused: boolean;
}

/**
 * Open `about:blank#<nonce>` from the anchor ({@link placementScript}: in the
 * background when `background` is set), in a fresh isolated world (the anchor
 * may be showing any website: there the page cannot have replaced
 * `window.open` or the DOM), with a user gesture, and wait for the host's
 * {@link PlacementClaims} to see the tab. `onClaimed` runs the moment it does.
 *
 * Timing: without `anchorMs`, the whole placement gets `claimMs` from the
 * start and the anchor stays attached until the tab is found. With
 * `anchorMs`, the anchor must answer within it (a tab may be asleep or busy),
 * is detached as soon as it does, and the tab then gets `claimMs`.
 */
export async function runPlacement<T extends PlacedTabLike>(
	mux: PipeMux,
	claims: PlacementClaims<T>,
	anchorTargetId: string,
	o: { claimMs: number; anchorMs?: number; accept?: (tab: T) => boolean; background?: boolean; onClaimed?: () => void },
): Promise<PlacementResult<T>> {
	const nonce = `bbm-${crypto.randomBytes(8).toString('hex')}`;
	let settle: (r: { tab: T | null; refused: boolean }) => void = () => undefined;
	const found = new Promise<{ tab: T | null; refused: boolean }>(resolve => { settle = resolve; });
	const nothing = () => settle({ tab: null, refused: false });
	let timer = setTimeout(nothing, o.anchorMs ?? o.claimMs);
	claims.wait(nonce, o.accept ?? (() => true), r => { if (r.tab) o.onClaimed?.(); settle(r); });
	let said: string | null = null;
	let answer: (outcome: string | null) => void = () => undefined;
	const answered = new Promise<string | null>(resolve => { answer = outcome => { said = outcome; resolve(outcome); }; });
	let sessionId: string | undefined;
	let done = false;
	// Not awaited as a whole: a page held up by a dialog, asleep or busy never answers, and the timer covers that.
	(async () => {
		({ sessionId } = await mux.send<{ sessionId: string }>('Target.attachToTarget', { targetId: anchorTargetId, flatten: true }));
		if (done) {
			mux.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
			return;
		}
		const { frameTree } = await mux.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree', {}, sessionId);
		const { executionContextId } = await mux.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
			frameId: frameTree.frame.id,
			worldName: 'bbm-placement',
		}, sessionId);
		const r = await mux.send<{ result?: { value?: unknown }; exceptionDetails?: unknown }>('Runtime.evaluate', {
			expression: placementScript(nonce, o.background ?? false),
			contextId: executionContextId,
			userGesture: true,
			returnByValue: true,
		}, sessionId);
		if (o.anchorMs !== undefined) {
			const detaching = sessionId;
			sessionId = undefined;
			mux.send('Target.detachFromTarget', { sessionId: detaching }).catch(() => undefined);
		}
		const outcome = !r.exceptionDetails && typeof r.result?.value === 'string' ? r.result.value : null;
		answer(outcome);
		if (outcome === null || outcome === 'sandboxed') {
			nothing();
		} else if (o.anchorMs !== undefined && !done) {
			clearTimeout(timer);
			timer = setTimeout(nothing, o.claimMs);
		}
	})().catch(() => { answer(null); nothing(); });
	const { tab, refused } = await found;
	done = true;
	clearTimeout(timer);
	// A tab can arrive before the page's answer does; with no tab, an answer still missing never came.
	const outcome = tab ? await withTimeout(answered, PLACEMENT_ANSWER_MS, 'no answer').catch(() => null) : said;
	if (sessionId) mux.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
	claims.giveUp(nonce);
	return { tab, outcome, refused };
}
