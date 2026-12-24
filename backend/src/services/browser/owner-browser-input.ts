/**
 * Owner Browser Input
 *
 * Turns what the owner does to a picture of a page — tap here, type this,
 * press Enter — into the browser operations an agent would use, aimed at the
 * tab of the session the owner has taken over.
 *
 * The owner is usually not at the machine. They are on a phone, looking at a
 * frame the live view captured, and "Take control" used to lock the agent
 * out and then leave them with nothing they could do. This module is the
 * pure half of fixing that: validating input, mapping a tap on the frame to a
 * point on the page, and choosing the operation. Dispatch lives in the browser
 * controller, which already owns transport selection.
 *
 * **Typed text is a password more often than not.** Nothing here logs it,
 * describes it or keeps it; {@link describeOwnerInput} reports only how many
 * characters were typed.
 *
 * @module services/browser/owner-browser-input
 */

import { BROWSER_OWNER_INPUT_CONSTANTS } from '../../constants.js';

/** A key the owner can press from the control bar. */
export type OwnerKey = (typeof BROWSER_OWNER_INPUT_CONSTANTS.KEYS)[number];

/** A scroll button (or an old client's drag), in CSS pixels. */
export interface OwnerScroll {
	kind: 'scroll';
	/** Vertical scroll in CSS px (positive = down) */
	dy: number;
	/** Horizontal scroll in CSS px (positive = right); optional */
	dx?: number;
}

/** A drag on the frame, which scrolls whatever is under the finger. */
export interface OwnerSwipe {
	kind: 'swipe';
	/** Where the finger started, in the displayed frame's own pixels */
	x: number;
	y: number;
	/**
	 * How far the finger moved, in frame pixels. A finger dragged up
	 * (negative dy) scrolls the page down, as on a touch screen.
	 */
	dx: number;
	dy: number;
	/** Natural width of the frame the owner swiped on */
	frameWidth: number;
	/** Natural height of the frame the owner swiped on */
	frameHeight: number;
}

/** A mouse button the owner can use. */
export type OwnerMouseButton = (typeof BROWSER_OWNER_INPUT_CONSTANTS.MOUSE_BUTTONS)[number];

/** A point on the displayed frame, in the frame's own pixels, with the frame's natural size. */
export interface OwnerFramePoint {
	x: number;
	y: number;
	frameWidth: number;
	frameHeight: number;
}

/** The pointer moved (a hover), or dragged while a button is held. Same space as `tap`. */
export interface OwnerMove extends OwnerFramePoint {
	kind: 'move';
}

/** A real click with a button and a count: right click, double click. Same space as `tap`. */
export interface OwnerClick extends OwnerFramePoint {
	kind: 'click';
	button: OwnerMouseButton;
	/** 1 for a click, 2 for a double click */
	count: 1 | 2;
}

/** A button going down (`press`) or coming up (`release`): the two ends of a drag. */
export interface OwnerButtonChange extends OwnerFramePoint {
	kind: 'press' | 'release';
	button: OwnerMouseButton;
}

/** Any of the mouse inputs. */
export type OwnerMouseInput = OwnerMove | OwnerClick | OwnerButtonChange;

/** The name of one kind of owner input. */
export type OwnerInputKind = OwnerInput['kind'];

/**
 * Every kind of owner input this backend understands, in the order the
 * refusal sentence lists them. The first seven work with any extension; the
 * rest need one that has the `mouse` tool (0.4.33 and later).
 */
export const OWNER_INPUT_KINDS: readonly OwnerInputKind[] = [
	...BROWSER_OWNER_INPUT_CONSTANTS.BASE_KINDS,
	...BROWSER_OWNER_INPUT_CONSTANTS.MOUSE_KINDS,
];

/** One thing the owner did. */
export type OwnerInput =
	| {
			kind: 'tap';
			/** X in the displayed frame's own pixels */
			x: number;
			/** Y in the displayed frame's own pixels */
			y: number;
			/** Natural width of the frame the owner tapped */
			frameWidth: number;
			/** Natural height of the frame the owner tapped */
			frameHeight: number;
	  }
	| { kind: 'type'; text: string }
	| { kind: 'key'; key: OwnerKey }
	| OwnerScroll
	| OwnerSwipe
	| { kind: 'navigate'; url: string }
	| { kind: 'back' }
	| OwnerMouseInput;

/** A page's visible area in CSS pixels. */
export interface Viewport {
	width: number;
	height: number;
}

/** One browser operation, as the extension names it. */
export interface OwnerCommand {
	tool: string;
	params: Record<string, unknown>;
}

/** Result of {@link parseOwnerInput}. */
export type ParsedOwnerInput = { ok: true; input: OwnerInput } | { ok: false; error: string };

/**
 * Whether a value is a finite number.
 *
 * @param v - Anything
 * @returns True for a finite number
 */
function isFiniteNumber(v: unknown): v is number {
	return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Whether a string is one of the keys the control bar offers.
 *
 * @param key - Candidate key name
 * @returns True when allowed
 */
export function isOwnerKey(key: unknown): key is OwnerKey {
	return typeof key === 'string' && (BROWSER_OWNER_INPUT_CONSTANTS.KEYS as readonly string[]).includes(key);
}

/**
 * Normalise a URL the owner typed into the address field.
 *
 * A bare host (`login.gov`) gets `https://`. Anything that is not http(s)
 * after that — `javascript:`, `file:`, `chrome:` — is refused: the address
 * field opens pages, it does not run code or read the disk.
 *
 * @param raw - What the owner typed
 * @returns The URL to open, or null when it is not an http(s) URL
 */
export function normalizeOwnerUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > BROWSER_OWNER_INPUT_CONSTANTS.MAX_URL_LENGTH) return null;
	const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
	try {
		const url = new URL(withScheme);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		return url.toString();
	} catch {
		return null;
	}
}

/**
 * Whether a kind is one of the mouse inputs, which need an extension with
 * the `mouse` tool.
 *
 * @param kind - Candidate kind
 * @returns True for `move`, `click`, `press` and `release`
 */
export function isOwnerMouseKind(kind: unknown): kind is OwnerMouseInput['kind'] {
	return typeof kind === 'string' && (BROWSER_OWNER_INPUT_CONSTANTS.MOUSE_KINDS as readonly string[]).includes(kind);
}

/**
 * The sentence that refuses a kind of input, naming the kinds that are
 * accepted. The portal reads the list out of this sentence to learn what a
 * machine's mouse can do, so its wording is a contract: `kind must be one of`
 * followed by the kinds, comma separated.
 *
 * @param kinds - The kinds accepted
 * @returns The refusal
 *
 * @example
 * ```typescript
 * unknownKindError(['tap', 'type']); // 'kind must be one of tap, type'
 * ```
 */
export function unknownKindError(kinds: readonly string[] = OWNER_INPUT_KINDS): string {
	return `kind must be one of ${kinds.join(', ')}`;
}

/**
 * The input kinds to advertise for an extension, from its answer to the
 * `capabilities` tool.
 *
 * An extension that does not know the tool (before 0.4.33) gets the base
 * kinds. One that does lists the owner inputs it can carry out under
 * `ownerInput`; only kinds this backend also understands are kept, so a
 * newer extension never makes the backend advertise something it would
 * refuse.
 *
 * @param capabilities - The `result` of the extension's `capabilities` reply, or null/undefined when it has none
 * @returns The kinds this machine accepts, base kinds first
 *
 * @example
 * ```typescript
 * ownerInputKindsFor(null);                                   // the seven base kinds
 * ownerInputKindsFor({ ownerInput: ['move', 'click', 'x'] }); // base kinds + 'move', 'click'
 * ```
 */
export function ownerInputKindsFor(capabilities: unknown): OwnerInputKind[] {
	const base: OwnerInputKind[] = [...BROWSER_OWNER_INPUT_CONSTANTS.BASE_KINDS];
	const reported = (capabilities as { ownerInput?: unknown } | null | undefined)?.ownerInput;
	if (!Array.isArray(reported)) return base;
	const extra = BROWSER_OWNER_INPUT_CONSTANTS.MOUSE_KINDS.filter((k) => reported.includes(k));
	return [...base, ...extra];
}

/**
 * Read a point on the frame out of a request body.
 *
 * @param b - The body
 * @param kind - The kind being parsed, for the error sentence
 * @param clamp - Pull a point outside the frame back to its edge instead of
 *                refusing it (a pointer or a drag can run past the edge)
 * @returns The point, or the reason it was refused
 */
function parseFramePoint(
	b: Record<string, unknown>,
	kind: string,
	clamp: boolean,
): { ok: true; point: OwnerFramePoint } | { ok: false; error: string } {
	const { x, y, frameWidth, frameHeight } = b;
	if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(frameWidth) || !isFiniteNumber(frameHeight)) {
		return { ok: false, error: `${kind} needs numeric x, y, frameWidth and frameHeight` };
	}
	if (frameWidth <= 0 || frameHeight <= 0) {
		return { ok: false, error: 'frameWidth and frameHeight must be positive' };
	}
	if (x < 0 || y < 0 || x > frameWidth || y > frameHeight) {
		if (!clamp) return { ok: false, error: `${kind} is outside the frame` };
		return {
			ok: true,
			point: { x: Math.max(0, Math.min(frameWidth, x)), y: Math.max(0, Math.min(frameHeight, y)), frameWidth, frameHeight },
		};
	}
	return { ok: true, point: { x, y, frameWidth, frameHeight } };
}

/**
 * Read a mouse button out of a request body. Left when none is given.
 *
 * @param value - The body's `button`
 * @returns The button, or null when it is not one
 */
function parseMouseButton(value: unknown): OwnerMouseButton | null {
	if (value === undefined || value === null) return 'left';
	return (BROWSER_OWNER_INPUT_CONSTANTS.MOUSE_BUTTONS as readonly unknown[]).includes(value) ? (value as OwnerMouseButton) : null;
}

/**
 * Validate a request body into an {@link OwnerInput}.
 *
 * Error messages never quote the body: for `type` it is a password.
 *
 * @param body - Parsed JSON body
 * @param kinds - The kinds this machine accepts (all of them by default); any
 *                other kind is refused with {@link unknownKindError}
 * @returns The input, or a reason it was refused
 *
 * @example
 * ```typescript
 * parseOwnerInput({ kind: 'key', key: 'Enter' }); // { ok: true, input: { kind: 'key', key: 'Enter' } }
 * parseOwnerInput({ kind: 'key', key: 'F5' });    // { ok: false, error: '...' }
 * ```
 */
export function parseOwnerInput(body: unknown, kinds: readonly string[] = OWNER_INPUT_KINDS): ParsedOwnerInput {
	const b = (body ?? {}) as Record<string, unknown>;
	// A kind this machine's extension cannot carry out is refused exactly as an
	// unknown one, so the caller learns the list either way.
	if (typeof b.kind === 'string' && !kinds.includes(b.kind)) return { ok: false, error: unknownKindError(kinds) };
	switch (b.kind) {
		case 'tap': {
			const { x, y, frameWidth, frameHeight } = b;
			if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(frameWidth) || !isFiniteNumber(frameHeight)) {
				return { ok: false, error: 'tap needs numeric x, y, frameWidth and frameHeight' };
			}
			if (frameWidth <= 0 || frameHeight <= 0) {
				return { ok: false, error: 'frameWidth and frameHeight must be positive' };
			}
			if (x < 0 || y < 0 || x > frameWidth || y > frameHeight) {
				return { ok: false, error: 'tap is outside the frame' };
			}
			return { ok: true, input: { kind: 'tap', x, y, frameWidth, frameHeight } };
		}
		case 'type': {
			if (typeof b.text !== 'string' || b.text.length === 0) {
				return { ok: false, error: 'type needs non-empty text' };
			}
			if (b.text.length > BROWSER_OWNER_INPUT_CONSTANTS.MAX_TEXT_LENGTH) {
				return { ok: false, error: `text is longer than ${BROWSER_OWNER_INPUT_CONSTANTS.MAX_TEXT_LENGTH} characters` };
			}
			return { ok: true, input: { kind: 'type', text: b.text } };
		}
		case 'key': {
			if (!isOwnerKey(b.key)) {
				return { ok: false, error: `key must be one of ${BROWSER_OWNER_INPUT_CONSTANTS.KEYS.join(', ')}` };
			}
			return { ok: true, input: { kind: 'key', key: b.key } };
		}
		case 'scroll': {
			const dy = b.dy === undefined ? 0 : b.dy;
			const dx = b.dx === undefined ? 0 : b.dx;
			if (!isFiniteNumber(dy) || !isFiniteNumber(dx) || (dy === 0 && dx === 0)) {
				return { ok: false, error: 'scroll needs a non-zero numeric dy (or dx)' };
			}
			const max = BROWSER_OWNER_INPUT_CONSTANTS.MAX_SCROLL_PX;
			const clamp = (v: number): number => Math.max(-max, Math.min(max, Math.round(v)));
			return { ok: true, input: { kind: 'scroll', dy: clamp(dy), ...(dx !== 0 ? { dx: clamp(dx) } : {}) } };
		}
		case 'swipe': {
			const { x, y, dx, dy, frameWidth, frameHeight } = b;
			if (
				!isFiniteNumber(x) ||
				!isFiniteNumber(y) ||
				!isFiniteNumber(dx) ||
				!isFiniteNumber(dy) ||
				!isFiniteNumber(frameWidth) ||
				!isFiniteNumber(frameHeight)
			) {
				return { ok: false, error: 'swipe needs numeric x, y, dx, dy, frameWidth and frameHeight' };
			}
			if (frameWidth <= 0 || frameHeight <= 0) {
				return { ok: false, error: 'frameWidth and frameHeight must be positive' };
			}
			if (x < 0 || y < 0 || x > frameWidth || y > frameHeight) {
				return { ok: false, error: 'swipe starts outside the frame' };
			}
			if (dx === 0 && dy === 0) return { ok: false, error: 'swipe needs a non-zero dx or dy' };
			return { ok: true, input: { kind: 'swipe', x, y, dx, dy, frameWidth, frameHeight } };
		}
		case 'navigate': {
			const url = typeof b.url === 'string' ? normalizeOwnerUrl(b.url) : null;
			if (!url) return { ok: false, error: 'navigate needs an http(s) URL' };
			return { ok: true, input: { kind: 'navigate', url } };
		}
		case 'back':
			return { ok: true, input: { kind: 'back' } };
		case 'move': {
			// A pointer steered past the edge stays at the edge.
			const at = parseFramePoint(b, 'move', true);
			if (!at.ok) return at;
			return { ok: true, input: { kind: 'move', ...at.point } };
		}
		case 'click': {
			const at = parseFramePoint(b, 'click', false);
			if (!at.ok) return at;
			const button = parseMouseButton(b.button);
			if (!button) return { ok: false, error: `button must be one of ${BROWSER_OWNER_INPUT_CONSTANTS.MOUSE_BUTTONS.join(', ')}` };
			// `count` is what the portal sends; `clickCount` is CDP's name for it.
			const count = b.count ?? b.clickCount ?? 1;
			if (count !== 1 && count !== 2) return { ok: false, error: 'count must be 1 or 2' };
			return { ok: true, input: { kind: 'click', ...at.point, button, count } };
		}
		case 'press':
		case 'release': {
			// A drag may end past the edge; the button must still come up.
			const kind = b.kind === 'press' ? 'press' : 'release';
			const at = parseFramePoint(b, kind, kind === 'release');
			if (!at.ok) return at;
			const button = parseMouseButton(b.button);
			if (!button) return { ok: false, error: `button must be one of ${BROWSER_OWNER_INPUT_CONSTANTS.MOUSE_BUTTONS.join(', ')}` };
			return { ok: true, input: { kind, ...at.point, button } };
		}
		default:
			return { ok: false, error: unknownKindError(kinds) };
	}
}

/**
 * Map a tap on the displayed frame to a point on the page.
 *
 * The frame is a downscaled capture of the visible viewport — at half scale
 * on a 2× display its pixels happen to equal CSS pixels, at 1× they are half
 * of them, and when the extension could not apply the scale they are device
 * pixels. Rather than guess which, the tap is taken as a fraction of the
 * frame and applied to the viewport's measured CSS size, which is the space
 * CDP mouse events use. The frame covers exactly the visual viewport (the
 * extension clips to it), so the fractions line up.
 *
 * @param tap - Where the owner tapped, in frame pixels, and the frame's size
 * @param viewport - The page's visible area in CSS pixels
 * @returns The point to click, in CSS pixels, clamped inside the viewport
 *
 * @example
 * ```typescript
 * // 1× display, half-scale frame: 640×400 frame over a 1280×800 viewport
 * mapTapToViewport({ x: 320, y: 100, frameWidth: 640, frameHeight: 400 }, { width: 1280, height: 800 });
 * // → { x: 640, y: 200 }
 * ```
 */
export function mapTapToViewport(
	tap: { x: number; y: number; frameWidth: number; frameHeight: number },
	viewport: Viewport,
): { x: number; y: number } {
	const fx = Math.max(0, Math.min(1, tap.x / tap.frameWidth));
	const fy = Math.max(0, Math.min(1, tap.y / tap.frameHeight));
	// Keep the point strictly inside, so a tap on the very edge still lands on
	// the page rather than on the boundary pixel outside it.
	const x = Math.min(viewport.width - 1, Math.max(0, Math.round(fx * viewport.width)));
	const y = Math.min(viewport.height - 1, Math.max(0, Math.round(fy * viewport.height)));
	return { x, y };
}

/**
 * Best guess at the viewport from the frame alone, for when the page could
 * not be measured.
 *
 * A scaled live-view capture is clipped to the viewport, and a clipped
 * `Page.captureScreenshot` is sized in CSS pixels × scale — the device pixel
 * ratio does not enter into it (a 1280×800 viewport at scale 0.5 is a
 * 640×400 frame on a 1× and on a 2× display alike). Only an unclipped
 * capture (no scale: an older extension, or one whose clip failed) is in
 * device pixels, so only then is the DPR divided out.
 *
 * @param frameWidth - Natural width of the frame
 * @param frameHeight - Natural height of the frame
 * @param devicePixelRatio - DPR the frame was captured at, when known
 * @param scale - The scale the frame was captured at; undefined for an unscaled capture
 * @returns The estimated viewport in CSS pixels
 *
 * @example
 * ```typescript
 * estimateViewportFromFrame(640, 400, 2, 0.5);        // { width: 1280, height: 800 }
 * estimateViewportFromFrame(2560, 1600, 2, undefined); // { width: 1280, height: 800 }
 * ```
 */
export function estimateViewportFromFrame(
	frameWidth: number,
	frameHeight: number,
	devicePixelRatio: number | undefined,
	scale: number | undefined,
): Viewport {
	const dpr = devicePixelRatio && devicePixelRatio > 0 ? devicePixelRatio : 1;
	const factor = scale !== undefined && scale > 0 && scale < 1 ? scale : dpr;
	return { width: Math.round(frameWidth / factor), height: Math.round(frameHeight / factor) };
}

/**
 * Page script that measures the visible viewport in CSS pixels.
 *
 * `visualViewport` is what the extension clips its capture to
 * (`cssVisualViewport` in CDP terms); `clientWidth` is the fallback on pages
 * where it is missing.
 */
export const VIEWPORT_PROBE_SCRIPT =
	'(() => { const v = window.visualViewport; const d = document.documentElement; ' +
	'return { width: (v && v.width) || d.clientWidth || window.innerWidth, ' +
	'height: (v && v.height) || d.clientHeight || window.innerHeight }; })()';

/**
 * Read the result of {@link VIEWPORT_PROBE_SCRIPT} out of an extension reply.
 *
 * @param result - The `result` field of the extension's response
 * @returns The viewport, or null when the reply is not usable
 */
export function parseViewportProbe(result: unknown): Viewport | null {
	const value = (result as { value?: unknown } | null | undefined)?.value as
		| { width?: unknown; height?: unknown }
		| null
		| undefined;
	const width = value?.width;
	const height = value?.height;
	if (!isFiniteNumber(width) || !isFiniteNumber(height) || width <= 0 || height <= 0) return null;
	return { width, height };
}

/**
 * Page script that presses one key and performs what the key would do.
 *
 * The extension's `pressKey` dispatches synthetic keyboard events, which
 * pages can listen to but which the browser does not act on: Enter does not
 * submit, Backspace does not delete, Tab does not move focus. For an owner
 * trying to sign in, those defaults are the whole point, so this script
 * dispatches the events (so page handlers still run) and then, unless a
 * handler cancelled the key, carries out the default itself. It runs through
 * `executeJs`, which evaluates with a user gesture.
 *
 * Only reaches focus in the top document and same-origin frames; a field
 * inside a cross-origin iframe is out of its reach.
 *
 * @param key - One of the allowed keys
 * @returns JavaScript source to evaluate in the page
 */
export function keyEffectScript(key: OwnerKey): string {
	const arrowPx = BROWSER_OWNER_INPUT_CONSTANTS.ARROW_SCROLL_PX;
	return `(() => {
	const key = ${JSON.stringify(key)};
	let el = document.activeElement;
	while (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
		let inner = null;
		try { inner = el.contentDocument && el.contentDocument.activeElement; } catch (e) { inner = null; }
		if (!inner) break;
		el = inner;
	}
	const target = el || document.body;
	const doc = target.ownerDocument || document;
	const win = doc.defaultView || window;
	const tag = (target.tagName || '').toUpperCase();
	const editable = tag === 'TEXTAREA' || target.isContentEditable ||
		(tag === 'INPUT' && !/^(button|submit|reset|checkbox|radio|file|image|range|color)$/i.test(target.type || ''));
	const opts = { key, code: key, bubbles: true, cancelable: true, composed: true };
	const proceed = target.dispatchEvent(new win.KeyboardEvent('keydown', opts));
	let effect = 'none';
	if (proceed) {
		if (key === 'Enter') {
			target.dispatchEvent(new win.KeyboardEvent('keypress', opts));
			const buttonLike = tag === 'BUTTON' || tag === 'A' || target.getAttribute('role') === 'button' ||
				(tag === 'INPUT' && /^(submit|button|image|reset)$/i.test(target.type || ''));
			if (tag === 'TEXTAREA' || target.isContentEditable) {
				doc.execCommand('insertLineBreak'); effect = 'newline';
			} else if (buttonLike) {
				target.click(); effect = 'clicked';
			} else if (tag === 'INPUT' && target.form) {
				const f = target.form;
				if (typeof f.requestSubmit === 'function') f.requestSubmit(); else f.submit();
				effect = 'submitted';
			}
		} else if (key === 'Backspace') {
			if (editable) { doc.execCommand('delete'); effect = 'deleted'; }
		} else if (key === 'Tab') {
			const sel = 'a[href],button:not([disabled]),input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"]),[contenteditable="true"]';
			const all = Array.prototype.filter.call(doc.querySelectorAll(sel), (n) => {
				const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0;
			});
			if (all.length > 0) {
				const i = all.indexOf(target);
				const next = all[(i + 1) % all.length];
				next.focus(); effect = 'focused';
			}
		} else if (key === 'ArrowUp' || key === 'ArrowDown') {
			if (!editable) { win.scrollBy(0, key === 'ArrowUp' ? -${arrowPx} : ${arrowPx}); effect = 'scrolled'; }
		}
	}
	target.dispatchEvent(new win.KeyboardEvent('keyup', opts));
	return { key, effect, target: tag };
})()`;
}

/**
 * Turn a swipe on the frame into a wheel on the page.
 *
 * The start point is mapped like a tap, so the wheel lands on whatever is
 * under the finger — an inner panel scrolls, not just the document. The
 * finger's travel is converted from frame pixels to CSS pixels with the same
 * frame-to-viewport ratio, and inverted: dragging content up scrolls down.
 * Each axis is capped at {@link BROWSER_OWNER_INPUT_CONSTANTS.MAX_SCROLL_PX}.
 *
 * @param swipe - The swipe, in frame pixels
 * @param viewport - The page's viewport in CSS pixels
 * @returns Wheel point and deltas in CSS pixels
 *
 * @example
 * ```typescript
 * // Half-size frame (640x400 over 1280x800): finger moved 100 frame px up
 * mapSwipeToWheel({ x: 320, y: 300, dx: 0, dy: -100, frameWidth: 640, frameHeight: 400 }, { width: 1280, height: 800 });
 * // → { x: 640, y: 600, deltaX: 0, deltaY: 200 }
 * ```
 */
export function mapSwipeToWheel(
	swipe: { x: number; y: number; dx: number; dy: number; frameWidth: number; frameHeight: number },
	viewport: Viewport,
): { x: number; y: number; deltaX: number; deltaY: number } {
	const point = mapTapToViewport(swipe, viewport);
	const max = BROWSER_OWNER_INPUT_CONSTANTS.MAX_SCROLL_PX;
	const clamp = (v: number): number => Math.max(-max, Math.min(max, Math.round(v))) || 0;
	return {
		...point,
		deltaX: clamp((-swipe.dx * viewport.width) / swipe.frameWidth),
		deltaY: clamp((-swipe.dy * viewport.height) / swipe.frameHeight),
	};
}

/**
 * The older-extension equivalent of a `wheel` command.
 *
 * Extensions before 0.4.23 have no `wheel` and answer "Unknown tool". Their
 * `scroll` moves the document by a delta, which is less than a wheel (inner
 * panels stay put) but still moves the page the owner asked to move.
 *
 * @param command - A planned `wheel` command
 * @returns The matching `scroll` command, or null when it was not a wheel
 */
export function legacyScrollFor(command: OwnerCommand): OwnerCommand | null {
	if (command.tool !== 'wheel') return null;
	return { tool: 'scroll', params: { x: command.params.deltaX ?? 0, y: command.params.deltaY ?? 0 } };
}

/**
 * Whether an extension reply means it does not know a tool.
 *
 * @param error - The reply's error, if any
 * @param tool - The tool that was sent
 * @returns True for the extension's "Unknown tool: <tool>"
 */
export function isUnknownToolError(error: unknown, tool: string): boolean {
	return typeof error === 'string' && error.includes(`Unknown tool: ${tool}`);
}

/** Script for the Back control. */
export const HISTORY_BACK_SCRIPT = '(() => { history.back(); return { back: true }; })()';

/**
 * Choose the browser operation for one owner input.
 *
 * Typing uses `insertText`, which inserts at the focused element through CDP
 * the way an IME does: the owner taps the field first, exactly as on a real
 * screen, and needs no selector.
 *
 * Scrolling goes through `wheel` at a point — under the finger for a swipe,
 * the middle of the page for the scroll buttons — so it moves whatever
 * scrolls there. Without a viewport the buttons fall back to `scroll`.
 *
 * The mouse kinds go through the extension's `mouse` tool (0.4.33 and
 * later), which sends real CDP mouse events: `move` is a hover, `click`
 * carries a button and a click count, and `press` / `release` are the two
 * halves of a drag.
 *
 * @param input - What the owner did
 * @param viewport - The page's viewport in CSS pixels; required for `tap`, `swipe` and the mouse kinds
 * @returns The operation to dispatch
 * @throws When a tap, swipe or mouse input is planned without a viewport
 */
export function planOwnerInput(input: OwnerInput, viewport?: Viewport): OwnerCommand {
	switch (input.kind) {
		case 'tap': {
			if (!viewport) throw new Error('A tap needs the page viewport');
			const point = mapTapToViewport(input, viewport);
			return {
				tool: 'click',
				params: {
					x: point.x,
					y: point.y,
					reactIdleQuietMs: BROWSER_OWNER_INPUT_CONSTANTS.TAP_IDLE_QUIET_MS,
					reactIdleMaxWaitMs: BROWSER_OWNER_INPUT_CONSTANTS.TAP_IDLE_MAX_WAIT_MS,
					// The moving cursor shows an agent's click to someone watching
					// the tab. The owner is the one tapping, and it cost up to
					// 700 ms per tap (extension >= 0.4.30; older ones ignore it).
					noCursor: true,
				},
			};
		}
		case 'type':
			return { tool: 'insertText', params: { text: input.text } };
		case 'key':
			return { tool: 'executeJs', params: { code: keyEffectScript(input.key) } };
		case 'scroll':
			if (!viewport) return { tool: 'scroll', params: { x: input.dx ?? 0, y: input.dy } };
			return {
				tool: 'wheel',
				params: {
					x: Math.round(viewport.width / 2),
					y: Math.round(viewport.height / 2),
					deltaX: input.dx ?? 0,
					deltaY: input.dy,
				},
			};
		case 'swipe': {
			if (!viewport) throw new Error('A swipe needs the page viewport');
			return { tool: 'wheel', params: mapSwipeToWheel(input, viewport) };
		}
		case 'navigate':
			return { tool: 'navigate', params: { url: input.url } };
		case 'back':
			return { tool: 'executeJs', params: { code: HISTORY_BACK_SCRIPT } };
		case 'move':
		case 'click':
		case 'press':
		case 'release': {
			if (!viewport) throw new Error(`A ${input.kind} needs the page viewport`);
			const point = mapTapToViewport(input, viewport);
			if (input.kind === 'move') return { tool: 'mouse', params: { action: 'move', ...point } };
			if (input.kind === 'click') {
				return { tool: 'mouse', params: { action: 'click', ...point, button: input.button, clickCount: input.count } };
			}
			return { tool: 'mouse', params: { action: input.kind === 'press' ? 'down' : 'up', ...point, button: input.button } };
		}
	}
}

/** The "last action" line for a pointer move. One sentence for every move, so a stream of them reads as one action. */
export const OWNER_MOVE_DESCRIPTION = 'You moved the pointer';

/**
 * Describe an owner input for the session's "last action" line.
 *
 * Never includes typed text — only its length.
 *
 * @param input - What the owner did
 * @returns A short sentence
 */
export function describeOwnerInput(input: OwnerInput): string {
	switch (input.kind) {
		case 'tap':
			return 'You tapped the page';
		case 'type':
			return `You typed ${input.text.length} character${input.text.length === 1 ? '' : 's'}`;
		case 'key':
			return `You pressed ${input.key}`;
		case 'scroll':
			if (input.dy === 0) return (input.dx ?? 0) < 0 ? 'You scrolled left' : 'You scrolled right';
			return input.dy < 0 ? 'You scrolled up' : 'You scrolled down';
		case 'swipe':
			// A finger moving up scrolls down.
			if (Math.abs(input.dx) > Math.abs(input.dy)) return input.dx > 0 ? 'You scrolled left' : 'You scrolled right';
			return input.dy > 0 ? 'You scrolled up' : 'You scrolled down';
		case 'navigate': {
			let host = '';
			try {
				host = new URL(input.url).host;
			} catch {
				host = '';
			}
			return host ? `You opened ${host}` : 'You opened a page';
		}
		case 'back':
			return 'You went back';
		case 'move':
			return OWNER_MOVE_DESCRIPTION;
		case 'click': {
			const how = input.button === 'left' ? '' : `${input.button}-`;
			return input.count === 2 ? `You double-${how}clicked the page` : `You ${how}clicked the page`;
		}
		case 'press':
			return input.button === 'left' ? 'You pressed the mouse button' : `You pressed the ${input.button} mouse button`;
		case 'release':
			return input.button === 'left' ? 'You released the mouse button' : `You released the ${input.button} mouse button`;
	}
}

/**
 * What may be logged about an owner input: its kind, and for text only its
 * length. Kept here so the controller cannot accidentally log the body.
 *
 * @param input - What the owner did
 * @returns Log-safe fields
 */
export function ownerInputLogFields(input: OwnerInput): Record<string, unknown> {
	switch (input.kind) {
		case 'type':
			return { kind: 'type', length: input.text.length };
		case 'key':
			return { kind: 'key', key: input.key };
		case 'navigate': {
			let host = '';
			try {
				host = new URL(input.url).host;
			} catch {
				host = '';
			}
			return { kind: 'navigate', host };
		}
		case 'click':
			return { kind: 'click', button: input.button, count: input.count };
		case 'press':
		case 'release':
			return { kind: input.kind, button: input.button };
		default:
			return { kind: input.kind };
	}
}
