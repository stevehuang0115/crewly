/**
 * Tests for owner browser input: validation, tap mapping, and which browser
 * operation each kind of input becomes.
 *
 * @module services/browser/owner-browser-input.test
 */

import {
	parseOwnerInput,
	mapTapToViewport,
	estimateViewportFromFrame,
	parseViewportProbe,
	planOwnerInput,
	describeOwnerInput,
	ownerInputLogFields,
	normalizeOwnerUrl,
	keyEffectScript,
	isOwnerKey,
	HISTORY_BACK_SCRIPT,
	mapSwipeToWheel,
	legacyScrollFor,
	isUnknownToolError,
	isOwnerMouseKind,
	ownerInputKindsFor,
	unknownKindError,
	OWNER_INPUT_KINDS,
	OWNER_MOVE_DESCRIPTION,
	type OwnerInput,
} from './owner-browser-input.js';
import { BROWSER_OWNER_INPUT_CONSTANTS, BROWSER_SESSION_CONSTANTS } from '../../constants.js';

describe('parseOwnerInput', () => {
	it('accepts each kind', () => {
		expect(parseOwnerInput({ kind: 'tap', x: 1, y: 2, frameWidth: 10, frameHeight: 10 })).toEqual({
			ok: true,
			input: { kind: 'tap', x: 1, y: 2, frameWidth: 10, frameHeight: 10 },
		});
		expect(parseOwnerInput({ kind: 'type', text: 'abc' })).toEqual({ ok: true, input: { kind: 'type', text: 'abc' } });
		expect(parseOwnerInput({ kind: 'key', key: 'Enter' })).toEqual({ ok: true, input: { kind: 'key', key: 'Enter' } });
		expect(parseOwnerInput({ kind: 'scroll', dy: -300 })).toEqual({ ok: true, input: { kind: 'scroll', dy: -300 } });
		expect(parseOwnerInput({ kind: 'navigate', url: 'login.gov' })).toEqual({
			ok: true,
			input: { kind: 'navigate', url: 'https://login.gov/' },
		});
		expect(parseOwnerInput({ kind: 'back' })).toEqual({ ok: true, input: { kind: 'back' } });
	});

	it('refuses an unknown kind or a missing body', () => {
		expect(parseOwnerInput({ kind: 'drag' }).ok).toBe(false);
		expect(parseOwnerInput(undefined).ok).toBe(false);
	});

	it('refuses a tap without numbers, on an empty frame, or outside the frame', () => {
		expect(parseOwnerInput({ kind: 'tap', x: '1', y: 2, frameWidth: 10, frameHeight: 10 }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'tap', x: 1, y: 2, frameWidth: 0, frameHeight: 10 }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'tap', x: 11, y: 2, frameWidth: 10, frameHeight: 10 }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'tap', x: NaN, y: 2, frameWidth: 10, frameHeight: 10 }).ok).toBe(false);
	});

	it('refuses empty or oversized text, and never quotes it back', () => {
		expect(parseOwnerInput({ kind: 'type', text: '' }).ok).toBe(false);
		const long = 'p'.repeat(BROWSER_OWNER_INPUT_CONSTANTS.MAX_TEXT_LENGTH + 1);
		const res = parseOwnerInput({ kind: 'type', text: long });
		expect(res.ok).toBe(false);
		expect(JSON.stringify(res)).not.toContain('ppppp');
	});

	it('only allows the keys the control bar offers', () => {
		for (const key of BROWSER_OWNER_INPUT_CONSTANTS.KEYS) {
			expect(parseOwnerInput({ kind: 'key', key }).ok).toBe(true);
		}
		expect(parseOwnerInput({ kind: 'key', key: 'F5' }).ok).toBe(false);
		expect(isOwnerKey('Meta')).toBe(false);
	});

	it('clamps a scroll and refuses a zero one', () => {
		expect(parseOwnerInput({ kind: 'scroll', dy: 0 }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'scroll', dy: 0, dx: 0 }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'scroll', dy: 0, dx: -120 })).toEqual({ ok: true, input: { kind: 'scroll', dy: 0, dx: -120 } });
		expect(parseOwnerInput({ kind: 'scroll', dx: 50 })).toEqual({ ok: true, input: { kind: 'scroll', dy: 0, dx: 50 } });
		expect(parseOwnerInput({ kind: 'scroll', dy: 1e9 })).toEqual({
			ok: true,
			input: { kind: 'scroll', dy: BROWSER_OWNER_INPUT_CONSTANTS.MAX_SCROLL_PX },
		});
	});

	it('accepts a swipe in frame pixels, and refuses one with no movement or outside the frame', () => {
		const swipe = { kind: 'swipe', x: 100, y: 200, dx: 0, dy: -150, frameWidth: 640, frameHeight: 400 };
		expect(parseOwnerInput(swipe)).toEqual({ ok: true, input: swipe });
		expect(parseOwnerInput({ ...swipe, dy: 0 }).ok).toBe(false);
		expect(parseOwnerInput({ ...swipe, x: 700 }).ok).toBe(false);
		expect(parseOwnerInput({ ...swipe, dx: '3' }).ok).toBe(false);
		expect(parseOwnerInput({ ...swipe, frameHeight: 0 }).ok).toBe(false);
	});

	it('refuses a URL that is not http(s)', () => {
		expect(parseOwnerInput({ kind: 'navigate', url: 'javascript:alert(1)' }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'navigate', url: 'file:///etc/passwd' }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'navigate', url: '' }).ok).toBe(false);
	});
});

describe('normalizeOwnerUrl', () => {
	it('adds https to a bare host and keeps an explicit scheme', () => {
		expect(normalizeOwnerUrl('dmca.copyright.gov/osp')).toBe('https://dmca.copyright.gov/osp');
		expect(normalizeOwnerUrl('http://example.com')).toBe('http://example.com/');
		expect(normalizeOwnerUrl('chrome://settings')).toBeNull();
	});
});

describe('mapTapToViewport', () => {
	it('maps a half-scale frame on a 2x display (frame pixels = CSS pixels)', () => {
		// 1280x800 CSS viewport, DPR 2, scale 0.5 -> 1280x800 frame
		expect(mapTapToViewport({ x: 640, y: 400, frameWidth: 1280, frameHeight: 800 }, { width: 1280, height: 800 })).toEqual({
			x: 640,
			y: 400,
		});
	});

	it('maps a half-scale frame on a 1x display (frame is half the viewport)', () => {
		expect(mapTapToViewport({ x: 320, y: 100, frameWidth: 640, frameHeight: 400 }, { width: 1280, height: 800 })).toEqual({
			x: 640,
			y: 200,
		});
	});

	it('maps a frame the extension could not downscale (device pixels)', () => {
		// DPR 2, no scale -> 2560x1600 frame over a 1280x800 viewport
		expect(mapTapToViewport({ x: 2000, y: 1000, frameWidth: 2560, frameHeight: 1600 }, { width: 1280, height: 800 })).toEqual({
			x: 1000,
			y: 500,
		});
	});

	it('keeps an edge tap inside the viewport', () => {
		expect(mapTapToViewport({ x: 640, y: 400, frameWidth: 640, frameHeight: 400 }, { width: 1280, height: 800 })).toEqual({
			x: 1279,
			y: 799,
		});
		expect(mapTapToViewport({ x: 0, y: 0, frameWidth: 640, frameHeight: 400 }, { width: 1280, height: 800 })).toEqual({
			x: 0,
			y: 0,
		});
	});
});

describe('mapSwipeToWheel', () => {
	const vp = { width: 1280, height: 800 };

	it('wheels where the finger started, by the finger travel in CSS pixels, inverted', () => {
		// 640x400 frame over a 1280x800 viewport: frame pixels are half CSS pixels.
		expect(mapSwipeToWheel({ x: 320, y: 300, dx: 0, dy: -100, frameWidth: 640, frameHeight: 400 }, vp)).toEqual({
			x: 640,
			y: 600,
			deltaX: 0,
			deltaY: 200,
		});
	});

	it('a finger dragged down scrolls up, and sideways scrolls sideways', () => {
		expect(mapSwipeToWheel({ x: 10, y: 10, dx: 50, dy: 80, frameWidth: 1280, frameHeight: 800 }, vp)).toMatchObject({
			deltaX: -50,
			deltaY: -80,
		});
	});

	it('caps each axis at the largest single scroll', () => {
		const max = BROWSER_OWNER_INPUT_CONSTANTS.MAX_SCROLL_PX;
		expect(mapSwipeToWheel({ x: 1, y: 1, dx: 0, dy: -1e6, frameWidth: 10, frameHeight: 10 }, vp).deltaY).toBe(max);
		expect(mapSwipeToWheel({ x: 1, y: 1, dx: 1e6, dy: 0, frameWidth: 10, frameHeight: 10 }, vp).deltaX).toBe(-max);
	});
});

describe('legacyScrollFor / isUnknownToolError', () => {
	it('turns a wheel into a document scroll for extensions without wheel', () => {
		expect(legacyScrollFor({ tool: 'wheel', params: { x: 5, y: 5, deltaX: -20, deltaY: 300 } })).toEqual({
			tool: 'scroll',
			params: { x: -20, y: 300 },
		});
		expect(legacyScrollFor({ tool: 'click', params: {} })).toBeNull();
	});

	it('recognises the extension reply for a tool it does not have', () => {
		expect(isUnknownToolError('Unknown tool: wheel', 'wheel')).toBe(true);
		expect(isUnknownToolError('Unknown tool: click', 'wheel')).toBe(false);
		expect(isUnknownToolError(undefined, 'wheel')).toBe(false);
	});
});

describe('estimateViewportFromFrame', () => {
	it('undoes only the scale for a scaled (clipped) frame: those carry no DPR', () => {
		// A 1280x800 viewport at scale 0.5 is a 640x400 frame on 1x and 2x alike.
		expect(estimateViewportFromFrame(640, 400, 2, BROWSER_SESSION_CONSTANTS.FRAME_SCALE)).toEqual({ width: 1280, height: 800 });
		expect(estimateViewportFromFrame(640, 400, 1, 0.5)).toEqual({ width: 1280, height: 800 });
		expect(estimateViewportFromFrame(640, 400, undefined, 0.5)).toEqual({ width: 1280, height: 800 });
	});

	it('undoes the DPR for an unscaled frame, which is in device pixels', () => {
		expect(estimateViewportFromFrame(2560, 1600, 2, undefined)).toEqual({ width: 1280, height: 800 });
		expect(estimateViewportFromFrame(1280, 800, undefined, undefined)).toEqual({ width: 1280, height: 800 });
	});
});

describe('parseViewportProbe', () => {
	it('reads the executeJs result shape', () => {
		expect(parseViewportProbe({ value: { width: 1280, height: 720 } })).toEqual({ width: 1280, height: 720 });
	});

	it('is null for anything unusable', () => {
		expect(parseViewportProbe(null)).toBeNull();
		expect(parseViewportProbe({ value: null })).toBeNull();
		expect(parseViewportProbe({ value: { width: 0, height: 720 } })).toBeNull();
	});
});

describe('planOwnerInput', () => {
	const vp = { width: 1280, height: 800 };

	it('taps become a coordinate click in CSS pixels', () => {
		expect(planOwnerInput({ kind: 'tap', x: 320, y: 200, frameWidth: 640, frameHeight: 400 }, vp)).toEqual({
			tool: 'click',
			params: {
				x: 640,
				y: 400,
				// The owner is looking at the page: no 2 s wait for it to go idle.
				reactIdleQuietMs: BROWSER_OWNER_INPUT_CONSTANTS.TAP_IDLE_QUIET_MS,
				reactIdleMaxWaitMs: BROWSER_OWNER_INPUT_CONSTANTS.TAP_IDLE_MAX_WAIT_MS,
				noCursor: true,
			},
		});
	});

	it('refuses to plan a tap without a viewport', () => {
		expect(() => planOwnerInput({ kind: 'tap', x: 1, y: 1, frameWidth: 2, frameHeight: 2 })).toThrow();
	});

	it('typing inserts at the focused element, with no selector', () => {
		expect(planOwnerInput({ kind: 'type', text: 's3cret' })).toEqual({ tool: 'insertText', params: { text: 's3cret' } });
	});

	it('keys run the key-effect script', () => {
		const cmd = planOwnerInput({ kind: 'key', key: 'Enter' });
		expect(cmd.tool).toBe('executeJs');
		expect(cmd.params.code).toBe(keyEffectScript('Enter'));
	});

	it('the scroll buttons wheel at the middle of the page, so inner panels scroll too', () => {
		expect(planOwnerInput({ kind: 'scroll', dy: 400 }, vp)).toEqual({
			tool: 'wheel',
			params: { x: 640, y: 400, deltaX: 0, deltaY: 400 },
		});
		expect(planOwnerInput({ kind: 'scroll', dy: 10, dx: -30 }, vp).params).toMatchObject({ deltaX: -30, deltaY: 10 });
		expect(planOwnerInput({ kind: 'scroll', dy: 0, dx: 70 })).toEqual({ tool: 'scroll', params: { x: 70, y: 0 } });
	});

	it('a swipe wheels under the finger', () => {
		expect(planOwnerInput({ kind: 'swipe', x: 320, y: 200, dx: 0, dy: -50, frameWidth: 640, frameHeight: 400 }, vp)).toEqual({
			tool: 'wheel',
			params: { x: 640, y: 400, deltaX: 0, deltaY: 100 },
		});
		expect(() => planOwnerInput({ kind: 'swipe', x: 1, y: 1, dx: 0, dy: 1, frameWidth: 2, frameHeight: 2 })).toThrow();
	});

	it('scroll (unmeasured page), navigate and back map to scroll, navigate and history.back', () => {
		expect(planOwnerInput({ kind: 'scroll', dy: 500 })).toEqual({ tool: 'scroll', params: { x: 0, y: 500 } });
		expect(planOwnerInput({ kind: 'navigate', url: 'https://login.gov/' })).toEqual({
			tool: 'navigate',
			params: { url: 'https://login.gov/' },
		});
		expect(planOwnerInput({ kind: 'back' })).toEqual({ tool: 'executeJs', params: { code: HISTORY_BACK_SCRIPT } });
	});
});

describe('describeOwnerInput / ownerInputLogFields', () => {
	const secret = 'correct-horse-battery-staple';

	it('reports only how many characters were typed', () => {
		const input: OwnerInput = { kind: 'type', text: secret };
		expect(describeOwnerInput(input)).toBe(`You typed ${secret.length} characters`);
		expect(describeOwnerInput({ kind: 'type', text: 'a' })).toBe('You typed 1 character');
		expect(JSON.stringify(ownerInputLogFields(input))).not.toContain(secret);
		expect(ownerInputLogFields(input)).toEqual({ kind: 'type', length: secret.length });
	});

	it('names the host, not the full URL, for navigation', () => {
		const input: OwnerInput = { kind: 'navigate', url: 'https://secure.login.gov/?request_id=abc123' };
		expect(describeOwnerInput(input)).toBe('You opened secure.login.gov');
		expect(JSON.stringify(ownerInputLogFields(input))).not.toContain('abc123');
	});

	it('describes the rest plainly', () => {
		expect(describeOwnerInput({ kind: 'tap', x: 1, y: 1, frameWidth: 2, frameHeight: 2 })).toBe('You tapped the page');
		expect(describeOwnerInput({ kind: 'key', key: 'Tab' })).toBe('You pressed Tab');
		expect(describeOwnerInput({ kind: 'scroll', dy: -5 })).toBe('You scrolled up');
		expect(describeOwnerInput({ kind: 'scroll', dy: 5 })).toBe('You scrolled down');
		expect(describeOwnerInput({ kind: 'scroll', dy: 0, dx: -5 })).toBe('You scrolled left');
		const swipe = { kind: 'swipe' as const, x: 1, y: 1, frameWidth: 2, frameHeight: 2 };
		expect(describeOwnerInput({ ...swipe, dx: 0, dy: -30 })).toBe('You scrolled down');
		expect(describeOwnerInput({ ...swipe, dx: 0, dy: 30 })).toBe('You scrolled up');
		expect(describeOwnerInput({ ...swipe, dx: -40, dy: 5 })).toBe('You scrolled right');
		expect(describeOwnerInput({ kind: 'back' })).toBe('You went back');
	});
});

describe('keyEffectScript (run against a minimal page)', () => {
	/** Keyboard event with a key, which Node's Event lacks. */
	class FakeKeyboardEvent extends Event {
		key: string;
		constructor(type: string, init: { key: string; bubbles?: boolean; cancelable?: boolean }) {
			super(type, init);
			this.key = init.key;
		}
	}

	/** Just enough of an element for the script: events, tag, form, click. */
	class FakeElement extends EventTarget {
		isContentEditable = false;
		form: FakeForm | null = null;
		clicks = 0;
		constructor(
			public tagName: string,
			public type = '',
			private readonly doc: FakePage,
		) {
			super();
		}
		get ownerDocument(): FakePage {
			return this.doc;
		}
		getAttribute(): string | null {
			return null;
		}
		click(): void {
			this.clicks += 1;
		}
		focus(): void {
			this.doc.activeElement = this;
		}
		getBoundingClientRect(): { width: number; height: number } {
			return { width: 10, height: 10 };
		}
	}

	/** A form that records requestSubmit. */
	class FakeForm {
		submits = 0;
		requestSubmit(): void {
			this.submits += 1;
		}
	}

	/** The page: focus, execCommand, and the window the script reads. */
	class FakePage extends EventTarget {
		activeElement: FakeElement | null = null;
		body: FakeElement;
		execCommand = jest.fn(() => true);
		elements: FakeElement[] = [];
		defaultView = { KeyboardEvent: FakeKeyboardEvent, scrollBy: jest.fn() };
		constructor() {
			super();
			this.body = new FakeElement('BODY', '', this);
		}
		add(tag: string, type = '', form: FakeForm | null = null): FakeElement {
			const el = new FakeElement(tag, type, this);
			el.form = form;
			this.elements.push(el);
			return el;
		}
		querySelectorAll(): FakeElement[] {
			return this.elements;
		}
	}

	/** Evaluate the script in the page, the way the extension would. */
	function run(page: FakePage, key: Parameters<typeof keyEffectScript>[0]): { key: string; effect: string; target: string } {
		const fn = new Function('document', 'window', `return ${keyEffectScript(key)};`);
		return fn(page, page.defaultView) as { key: string; effect: string; target: string };
	}

	it('Enter in a form field submits the form', () => {
		const page = new FakePage();
		const form = new FakeForm();
		page.add('INPUT', 'email', form).focus();

		expect(run(page, 'Enter').effect).toBe('submitted');
		expect(form.submits).toBe(1);
	});

	it('Enter on a button clicks it', () => {
		const page = new FakePage();
		const btn = page.add('BUTTON');
		btn.focus();

		expect(run(page, 'Enter').effect).toBe('clicked');
		expect(btn.clicks).toBe(1);
	});

	it('a page that cancels the key keeps the default from happening', () => {
		const page = new FakePage();
		const form = new FakeForm();
		const input = page.add('INPUT', 'text', form);
		input.addEventListener('keydown', (e) => e.preventDefault());
		input.focus();

		expect(run(page, 'Enter').effect).toBe('none');
		expect(form.submits).toBe(0);
	});

	it('Backspace deletes in a text field only', () => {
		const page = new FakePage();
		const pw = page.add('INPUT', 'password');
		const btn = page.add('BUTTON');
		pw.focus();
		expect(run(page, 'Backspace').effect).toBe('deleted');
		expect(page.execCommand).toHaveBeenCalledWith('delete');

		btn.focus();
		expect(run(page, 'Backspace').effect).toBe('none');
	});

	it('Tab moves focus to the next field', () => {
		const page = new FakePage();
		const user = page.add('INPUT', 'email');
		const pass = page.add('INPUT', 'password');
		user.focus();

		expect(run(page, 'Tab').effect).toBe('focused');
		expect(page.activeElement).toBe(pass);
	});

	it('arrows scroll when focus is not in a field; Escape only dispatches', () => {
		const page = new FakePage();
		const seen: string[] = [];
		page.body.addEventListener('keydown', (e) => seen.push((e as FakeKeyboardEvent).key));

		expect(run(page, 'ArrowDown').effect).toBe('scrolled');
		expect(page.defaultView.scrollBy).toHaveBeenCalledWith(0, BROWSER_OWNER_INPUT_CONSTANTS.ARROW_SCROLL_PX);
		expect(run(page, 'Escape')).toEqual({ key: 'Escape', effect: 'none', target: 'BODY' });
		expect(seen).toEqual(['ArrowDown', 'Escape']);
	});
});

describe('mouse inputs (move, click, press, release)', () => {
	const at = { x: 320, y: 100, frameWidth: 640, frameHeight: 400 };
	const BASE = ['tap', 'type', 'key', 'scroll', 'swipe', 'navigate', 'back'];
	const viewport = { width: 1280, height: 800 };

	it('accepts a move exactly as the portal sends it', () => {
		expect(parseOwnerInput({ kind: 'move', ...at })).toEqual({ ok: true, input: { kind: 'move', ...at } });
	});

	it('keeps a move that ran past the edge at the edge, rather than refusing it', () => {
		expect(parseOwnerInput({ kind: 'move', ...at, x: 700, y: -3 })).toEqual({
			ok: true,
			input: { kind: 'move', x: 640, y: 0, frameWidth: 640, frameHeight: 400 },
		});
		expect(parseOwnerInput({ kind: 'move', x: 1, y: 1 }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'move', ...at, frameWidth: 0 }).ok).toBe(false);
	});

	it('accepts a click with the portal\'s button and count', () => {
		expect(parseOwnerInput({ kind: 'click', ...at, button: 'right', count: 1 })).toEqual({
			ok: true,
			input: { kind: 'click', ...at, button: 'right', count: 1 },
		});
		expect(parseOwnerInput({ kind: 'click', ...at, button: 'left', count: 2 })).toEqual({
			ok: true,
			input: { kind: 'click', ...at, button: 'left', count: 2 },
		});
		expect(parseOwnerInput({ kind: 'click', ...at, button: 'middle', count: 1 }).ok).toBe(true);
	});

	it('defaults a click to one left click, and takes clickCount as another name for count', () => {
		expect(parseOwnerInput({ kind: 'click', ...at })).toEqual({ ok: true, input: { kind: 'click', ...at, button: 'left', count: 1 } });
		expect(parseOwnerInput({ kind: 'click', ...at, clickCount: 2 })).toEqual({
			ok: true,
			input: { kind: 'click', ...at, button: 'left', count: 2 },
		});
	});

	it('refuses a click it cannot make', () => {
		expect(parseOwnerInput({ kind: 'click', ...at, button: 'back' })).toEqual({ ok: false, error: 'button must be one of left, right, middle' });
		expect(parseOwnerInput({ kind: 'click', ...at, count: 3 })).toEqual({ ok: false, error: 'count must be 1 or 2' });
		expect(parseOwnerInput({ kind: 'click', ...at, count: '2' }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'click', ...at, x: 700 })).toEqual({ ok: false, error: 'click is outside the frame' });
	});

	it('accepts press and release; a release past the edge still lets go', () => {
		expect(parseOwnerInput({ kind: 'press', ...at, button: 'left' })).toEqual({ ok: true, input: { kind: 'press', ...at, button: 'left' } });
		expect(parseOwnerInput({ kind: 'press', ...at })).toEqual({ ok: true, input: { kind: 'press', ...at, button: 'left' } });
		expect(parseOwnerInput({ kind: 'press', ...at, y: 900 }).ok).toBe(false);
		expect(parseOwnerInput({ kind: 'release', ...at, y: 900, button: 'right' })).toEqual({
			ok: true,
			input: { kind: 'release', ...at, y: 400, button: 'right' },
		});
		expect(parseOwnerInput({ kind: 'release', ...at, button: 7 }).ok).toBe(false);
	});

	it('refuses a mouse kind on a machine whose extension has none, naming what it does take', () => {
		// The portal reads the kinds out of this sentence.
		const refusal = { ok: false, error: 'kind must be one of tap, type, key, scroll, swipe, navigate, back' };
		expect(parseOwnerInput({ kind: 'move', ...at }, BASE)).toEqual(refusal);
		expect(parseOwnerInput({ kind: 'click', ...at, button: 'right', count: 1 }, BASE)).toEqual(refusal);
		// What it does take still works.
		expect(parseOwnerInput({ kind: 'back' }, BASE).ok).toBe(true);
	});

	it('names every kind when it knows them all', () => {
		expect(OWNER_INPUT_KINDS).toEqual([...BASE, 'move', 'click', 'press', 'release']);
		expect(parseOwnerInput({ kind: 'nope' })).toEqual({
			ok: false,
			error: 'kind must be one of tap, type, key, scroll, swipe, navigate, back, move, click, press, release',
		});
		expect(unknownKindError(['tap', 'type'])).toBe('kind must be one of tap, type');
	});

	it('advertises only what the extension says it can do', () => {
		expect(ownerInputKindsFor(null)).toEqual(BASE);
		expect(ownerInputKindsFor({})).toEqual(BASE);
		expect(ownerInputKindsFor({ ownerInput: 'move' })).toEqual(BASE);
		expect(ownerInputKindsFor({ ownerInput: ['move', 'click', 'press', 'release'] })).toEqual([...BASE, 'move', 'click', 'press', 'release']);
		// A partial list, and a kind this backend has never heard of.
		expect(ownerInputKindsFor({ ownerInput: ['click', 'teleport', 'move'] })).toEqual([...BASE, 'move', 'click']);
		expect(isOwnerMouseKind('move')).toBe(true);
		expect(isOwnerMouseKind('tap')).toBe(false);
	});

	it('plans each as one mouse action at the page point a tap would land on', () => {
		expect(planOwnerInput({ kind: 'move', ...at }, viewport)).toEqual({ tool: 'mouse', params: { action: 'move', x: 640, y: 200 } });
		expect(planOwnerInput({ kind: 'click', ...at, button: 'right', count: 1 }, viewport)).toEqual({
			tool: 'mouse',
			params: { action: 'click', x: 640, y: 200, button: 'right', clickCount: 1 },
		});
		expect(planOwnerInput({ kind: 'click', ...at, button: 'left', count: 2 }, viewport).params).toMatchObject({ button: 'left', clickCount: 2 });
		expect(planOwnerInput({ kind: 'press', ...at, button: 'left' }, viewport)).toEqual({
			tool: 'mouse',
			params: { action: 'down', x: 640, y: 200, button: 'left' },
		});
		expect(planOwnerInput({ kind: 'release', ...at, button: 'left' }, viewport)).toEqual({
			tool: 'mouse',
			params: { action: 'up', x: 640, y: 200, button: 'left' },
		});
		// Same point as a tap.
		const tap = planOwnerInput({ kind: 'tap', ...at }, viewport);
		expect(tap.params).toMatchObject({ x: 640, y: 200 });
		expect(() => planOwnerInput({ kind: 'move', ...at })).toThrow('viewport');
	});

	it('describes them in words', () => {
		expect(describeOwnerInput({ kind: 'move', ...at })).toBe('You moved the pointer');
		expect(OWNER_MOVE_DESCRIPTION).toBe('You moved the pointer');
		expect(describeOwnerInput({ kind: 'click', ...at, button: 'left', count: 1 })).toBe('You clicked the page');
		expect(describeOwnerInput({ kind: 'click', ...at, button: 'right', count: 1 })).toBe('You right-clicked the page');
		expect(describeOwnerInput({ kind: 'click', ...at, button: 'middle', count: 1 })).toBe('You middle-clicked the page');
		expect(describeOwnerInput({ kind: 'click', ...at, button: 'left', count: 2 })).toBe('You double-clicked the page');
		expect(describeOwnerInput({ kind: 'click', ...at, button: 'right', count: 2 })).toBe('You double-right-clicked the page');
		expect(describeOwnerInput({ kind: 'press', ...at, button: 'left' })).toBe('You pressed the mouse button');
		expect(describeOwnerInput({ kind: 'release', ...at, button: 'right' })).toBe('You released the right mouse button');
		expect(ownerInputLogFields({ kind: 'click', ...at, button: 'right', count: 2 })).toEqual({ kind: 'click', button: 'right', count: 2 });
		expect(ownerInputLogFields({ kind: 'move', ...at })).toEqual({ kind: 'move' });
		expect(ownerInputLogFields({ kind: 'press', ...at, button: 'left' })).toEqual({ kind: 'press', button: 'left' });
	});
});
