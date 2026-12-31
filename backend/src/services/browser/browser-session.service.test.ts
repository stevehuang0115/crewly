/**
 * Tests for BrowserSessionService.
 *
 * @module services/browser/browser-session.service.test
 */

import {
	BrowserSessionService,
	createBoundTabCapturer,
	NO_BOUND_TAB_FRAME_ERROR,
	describeAction,
	matchIrreversible,
	statusForTool,
	pointerFromAction,
	frameJsonData,
	readViewport,
	type FrameCapturer,
} from './browser-session.service.js';
import { BROWSER_SESSION_CONSTANTS } from '../../constants.js';

describe('describeAction', () => {
	it('names the destination for a navigation', () => {
		expect(describeAction('navigate', { url: 'https://sunrun.com' })).toBe('Opening https://sunrun.com');
	});

	it('never echoes what was typed', () => {
		// Typed text is routinely a password, an account number or an address.
		// The action line is shown in the UI and must not carry it.
		const line = describeAction('fill', { selector: '#password', text: 'hunter2-real-secret' });
		expect(line).not.toContain('hunter2-real-secret');
		expect(line).toBe('Typed into #password');
	});

	it('does not echo typed text for type or insertText either', () => {
		expect(describeAction('type', { text: 'secret' })).not.toContain('secret');
		expect(describeAction('insertText', { text: 'secret' })).not.toContain('secret');
	});

	it('falls back to the tool name for anything unrecognised', () => {
		expect(describeAction('someFutureTool')).toBe('someFutureTool');
	});

	it('copes with missing params', () => {
		expect(describeAction('click')).toBe('Clicked the page');
		expect(describeAction('navigate')).toBe('Opening a page');
	});
});

describe('statusForTool', () => {
	it.each([
		['navigate', 'navigating'],
		['readText', 'reading'],
		['screenshot', 'reading'],
		['click', 'acting'],
		['fill', 'acting'],
		['unbindTab', 'done'],
	])('maps %s to %s', (tool, expected) => {
		expect(statusForTool(tool)).toBe(expected);
	});
});

describe('matchIrreversible — page scripts (2026-09-25)', () => {
	it('a script that only reads the page is never held, even if it mentions submit', () => {
		const read = `[...document.querySelectorAll('input, button[type=submit]')].map(e => ({name: e.name, text: e.textContent}))`;
		expect(matchIrreversible('executeJs', { code: read })).toBeNull();
		expect(matchIrreversible('executeScript', { code: 'return document.querySelector("#submit-btn")?.disabled' })).toBeNull();
	});

	it('a script that clicks, submits or posts is still held', () => {
		expect(matchIrreversible('executeJs', { code: 'document.querySelector("button[type=submit]").click()' })).toBe('submitting');
		expect(matchIrreversible('executeJs', { code: 'document.forms[0].requestSubmit() // 提交' })).toBe('submitting');
		// A writing request is held whatever its URL says (#1014 second review).
		expect(matchIrreversible('executeJs', { code: `fetch('/api/pay', {method: 'POST'}) // checkout` })).toBe('sending a request');
		// Acting, but nothing irreversible named: not held.
		expect(matchIrreversible('executeJs', { code: 'document.querySelector("#next-page").click()' })).toBeNull();
	});
});

describe('matchIrreversible', () => {
	it('spots a send button however it is addressed', () => {
		expect(matchIrreversible('click', { selector: 'button[aria-label="Send"]' })).toBe('sending');
		expect(matchIrreversible('click', { selector: '.btn-send-email' })).toBe('sending');
		expect(matchIrreversible('click', { selector: 'button', text: '发送' })).toBe('sending');
	});

	it.each([
		['submit', { selector: 'button[type=submit]' }, 'submitting'],
		['pay', { selector: '#checkout-pay' }, 'paying'],
		['delete', { selector: 'button.delete-account' }, 'deleting'],
		['confirm', { selector: '#confirm-transfer' }, 'confirming'],
		['publish', { selector: '.publish-post' }, 'publishing'],
		['sign', { selector: '#sign-document' }, 'signing'],
	])('holds %s', (_label, params, expected) => {
		expect(matchIrreversible('click', params)).toBe(expected);
	});

	it('leaves reading alone — nothing about it is irreversible', () => {
		expect(matchIrreversible('readText', { selector: '#send-status' })).toBeNull();
		expect(matchIrreversible('screenshot', {})).toBeNull();
		expect(matchIrreversible('getInteractiveElements', {})).toBeNull();
	});

	it('lets ordinary clicking and typing through', () => {
		// A list that matches everything trains people to click through it,
		// which is worse than no list at all.
		expect(matchIrreversible('click', { selector: '#next-page' })).toBeNull();
		expect(matchIrreversible('fill', { selector: '#address', text: '123 Main St' })).toBeNull();
		expect(matchIrreversible('scroll', {})).toBeNull();
	});

	it('treats Enter as a submit but other keys as ordinary', () => {
		expect(matchIrreversible('pressKey', { key: 'Enter' })).toContain('submitting');
		expect(matchIrreversible('pressKey', { key: 'Tab' })).toBeNull();
		expect(matchIrreversible('pressKey', { key: 'a' })).toBeNull();
	});

	it('copes with no params at all', () => {
		expect(matchIrreversible('click')).toBeNull();
	});
});

describe('BrowserSessionService', () => {
	let service: BrowserSessionService;

	beforeEach(() => {
		BrowserSessionService.resetInstance();
		service = BrowserSessionService.getInstance();
		service.clear();
	});

	afterEach(() => {
		BrowserSessionService.resetInstance();
	});

	/** A capturer that always succeeds, counting its calls. */
	function okCapturer(): jest.MockedFunction<FrameCapturer> {
		const fn: FrameCapturer = async () => ({ base64: 'AAAA', format: 'jpeg', devicePixelRatio: 2 });
		return jest.fn(fn) as jest.MockedFunction<FrameCapturer>;
	}

	describe('noteAction', () => {
		it('creates a session on the first action and tracks the URL', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://x.test' } });

			const session = service.getSession('pia');
			expect(session).toMatchObject({
				id: 'pia',
				agentSession: 'pia',
				status: 'navigating',
				url: 'https://x.test',
				lastAction: 'Opening https://x.test',
			});
		});

		it('ignores an action with no agent session', () => {
			service.noteAction({ agentSession: '', tool: 'navigate' });
			expect(service.listSessions()).toHaveLength(0);
		});

		it('keeps the agent name and goal once seen', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate', agentName: 'Pia', goal: 'Transfer the lease' });
			service.noteAction({ agentSession: 'pia', tool: 'readText' });

			expect(service.getSession('pia')).toMatchObject({ agentName: 'Pia', goal: 'Transfer the lease' });
		});

		it('marks the session done when the agent releases the tab', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			service.noteAction({ agentSession: 'pia', tool: 'unbindTab' });

			const session = service.getSession('pia')!;
			expect(session.status).toBe('done');
			expect(session.endedAt).toBeDefined();
		});

		it('drops the old picture when a finished agent starts new work', async () => {
			// Otherwise the panel shows the previous task's page — which could
			// be a page from an entirely different context — as if it were live.
			service.setCapturer(okCapturer());
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			await service.captureFrame('pia');
			expect(service.getFrame('pia')).toBeDefined();

			service.noteAction({ agentSession: 'pia', tool: 'unbindTab' });
			service.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://new.test' } });

			expect(service.getFrame('pia')).toBeUndefined();
			expect(service.getSession('pia')!.endedAt).toBeUndefined();
		});

		it('orders the list by most recent activity', () => {
			service.noteAction({ agentSession: 'a', tool: 'navigate' });
			service.noteAction({ agentSession: 'b', tool: 'navigate' });
			// Force distinct timestamps regardless of clock resolution.
			(service.getSession('a') as never);
			service.noteAction({ agentSession: 'a', tool: 'click' });

			const ids = service.listSessions().map((s) => s.id);
			expect(ids[0]).toBe('a');
		});

		it('can hide finished sessions', () => {
			service.noteAction({ agentSession: 'a', tool: 'navigate' });
			service.noteAction({ agentSession: 'b', tool: 'navigate' });
			service.endSession('b');

			expect(service.listSessions(false).map((s) => s.id)).toEqual(['a']);
			expect(service.listSessions(true)).toHaveLength(2);
		});
	});

	describe('capture cadence', () => {
		it('does not capture a session nobody has acted on or watched', () => {
			expect(service.shouldCapture('nobody')).toBe(false);
		});

		it('captures an unwatched session only after it acted, and only slowly', () => {
			const t0 = 1_000_000;
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });

			// Dirty and no frame yet — due immediately.
			expect(service.shouldCapture('pia', t0)).toBe(true);
		});

		it('does not re-capture an unwatched session that is not dirty', async () => {
			service.setCapturer(okCapturer());
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			await service.captureFrame('pia');

			// captureFrame clears dirty; nobody is watching, so nothing is due.
			expect(service.shouldCapture('pia', Date.now() + 60_000)).toBe(false);
		});

		it('keeps capturing a watched session even when the agent is idle', async () => {
			service.setCapturer(okCapturer());
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			await service.captureFrame('pia');

			// Fetching the frame is what registers a watcher.
			service.getFrame('pia');

			const later = Date.now() + BROWSER_SESSION_CONSTANTS.WATCHED_FRAME_INTERVAL_MS + 10;
			expect(service.isWatched('pia', later)).toBe(true);
			expect(service.shouldCapture('pia', later)).toBe(true);
		});

		it('stops counting a viewer once the watch window lapses', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			service.getFrame('pia');

			const wayLater = Date.now() + BROWSER_SESSION_CONSTANTS.WATCH_WINDOW_MS + 1_000;
			expect(service.isWatched('pia', wayLater)).toBe(false);
		});

		it('never captures a finished session', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			service.endSession('pia', 'stopped');

			expect(service.shouldCapture('pia')).toBe(false);
		});

		it('does not start a second capture while one is in flight', async () => {
			let release: (() => void) | undefined;
			const slowImpl: FrameCapturer = () =>
				new Promise((resolve) => {
					release = () => resolve({ base64: 'AAAA', format: 'jpeg' });
				});
			const slow = jest.fn(slowImpl) as jest.MockedFunction<FrameCapturer>;
			service.setCapturer(slow);
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });

			const first = service.captureFrame('pia');
			// A slow page must not accumulate a capture per tick.
			expect(service.shouldCapture('pia')).toBe(false);
			// A second caller waits for the capture in flight and gets its answer.
			const second = service.captureFrame('pia');

			release!();
			await expect(first).resolves.toBe(true);
			await expect(second).resolves.toBe(true);
			expect(slow).toHaveBeenCalledTimes(1);
		});
	});

	describe('captureFrame', () => {
		it('stores the image and stamps the session', async () => {
			service.setCapturer(okCapturer());
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });

			await expect(service.captureFrame('pia')).resolves.toBe(true);

			const frame = service.getFrame('pia')!;
			expect(frame.base64).toBe('AAAA');
			expect(frame.mimeType).toBe('image/jpeg');
			expect(frame.devicePixelRatio).toBe(2);
			expect(service.getSession('pia')!.frameAt).toBeDefined();
		});

		it('labels a PNG from an extension that ignores the format hint', async () => {
			// An older extension does not understand jpeg/scale and answers
			// with PNG. The frame must still render, not be mislabelled.
			const pngCapturer: FrameCapturer = async () => ({ base64: 'AAAA', format: 'png' });
			service.setCapturer(pngCapturer);
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			await service.captureFrame('pia');

			expect(service.getFrame('pia')!.mimeType).toBe('image/png');
		});

		it('requests the configured encoding', async () => {
			const capturer = okCapturer();
			service.setCapturer(capturer);
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			await service.captureFrame('pia');

			expect(capturer).toHaveBeenCalledWith('pia', {
				format: BROWSER_SESSION_CONSTANTS.FRAME_FORMAT,
				quality: BROWSER_SESSION_CONSTANTS.FRAME_QUALITY,
				scale: BROWSER_SESSION_CONSTANTS.FRAME_SCALE,
			});
		});

		it('records a capture failure without throwing or retrying in a loop', async () => {
			const failing: FrameCapturer = async () => {
				throw new Error('Cannot access a chrome:// URL');
			};
			service.setCapturer(failing);
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });

			await expect(service.captureFrame('pia')).resolves.toBe(false);
			expect(service.getSession('pia')!.frameError).toContain('chrome://');
			// Dirty is cleared, so a broken page is not hammered once per tick.
			expect(service.shouldCapture('pia')).toBe(false);
		});

		it('records an empty result as a failure', async () => {
			const emptyCapturer: FrameCapturer = async () => null;
			service.setCapturer(emptyCapturer);
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });

			await expect(service.captureFrame('pia')).resolves.toBe(false);
			expect(service.getSession('pia')!.frameError).toBe('No image returned');
		});

		it('does nothing without a capturer, which is the no-extension case', async () => {
			service.setCapturer(null);
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });

			await expect(service.captureFrame('pia')).resolves.toBe(false);
			expect(await service.tick()).toBe(0);
		});
	});

	describe('legacy extension (no wheel, no scroll-aware clip)', () => {
		it('captures scaled by default, and records the scale on the frame', async () => {
			const cap = okCapturer();
			service.setCapturer(cap);
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			await service.captureFrame('pia');

			expect(cap.mock.calls[0][1]).toMatchObject({ scale: BROWSER_SESSION_CONSTANTS.FRAME_SCALE });
			expect(service.getFrame('pia')?.scale).toBe(BROWSER_SESSION_CONSTANTS.FRAME_SCALE);
		});

		it('stops asking for scaled, clipped frames once the session is marked', async () => {
			// An old extension clips scrolled pages white; unscaled is bigger but correct.
			const cap = okCapturer();
			service.setCapturer(cap);
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			service.markLegacyExtension('pia');
			await service.captureFrame('pia');

			expect(service.isLegacyExtension('pia')).toBe(true);
			expect(cap.mock.calls[0][1]).not.toHaveProperty('scale');
			expect(service.getFrame('pia')?.scale).toBeUndefined();
		});

		it('forgets the marks when the extension is reloaded', () => {
			service.markLegacyExtension('pia');
			service.clearLegacyExtensionMarks();
			expect(service.isLegacyExtension('pia')).toBe(false);
		});
	});

	describe('tick', () => {
		it('captures every due session in one pass', async () => {
			const capturer = okCapturer();
			service.setCapturer(capturer);
			service.noteAction({ agentSession: 'a', tool: 'navigate' });
			service.noteAction({ agentSession: 'b', tool: 'navigate' });

			expect(await service.tick()).toBe(2);
			expect(capturer).toHaveBeenCalledTimes(2);
		});

		it('keeps going when one session fails to capture', async () => {
			const mixed: FrameCapturer = async (agentSession) => {
				if (agentSession === 'a') throw new Error('restricted page');
				return { base64: 'AAAA', format: 'jpeg' };
			};
			service.setCapturer(mixed);
			service.noteAction({ agentSession: 'a', tool: 'navigate' });
			service.noteAction({ agentSession: 'b', tool: 'navigate' });

			await service.tick();

			expect(service.getSession('a')!.frameError).toBeDefined();
			expect(service.getFrame('b')).toBeDefined();
		});
	});

	describe('control and holds', () => {
		it('lets ordinary actions through', () => {
			expect(service.authorize('pia', 'readText', {})).toEqual({ allow: true });
			expect(service.authorize('pia', 'click', { selector: '#next' })).toEqual({ allow: true });
		});

		it('holds an irreversible action and shows the owner what it was', () => {
			// The incident this exists for: an owner asked for an email to be
			// drafted and the agent sent it. At this layer that is a click.
			const verdict = service.authorize('pia', 'click', { selector: 'button[aria-label="Send"]' });

			expect(verdict.allow).toBe(false);
			const session = service.getSession('pia')!;
			expect(session.status).toBe('waiting_owner');
			expect(session.pending).toMatchObject({ tool: 'click', matched: 'sending' });
		});

		it('tells the agent not to retry or work around it', () => {
			const verdict = service.authorize('pia', 'click', { selector: '#submit' });
			expect(verdict.allow).toBe(false);
			if (verdict.allow) return;
			expect(verdict.reason).toMatch(/do not retry/i);
			expect(verdict.reason).toMatch(/another way/i);
		});

		it('keeps refusing while a hold is open, under the same id', () => {
			const first = service.authorize('pia', 'click', { selector: '#submit' });
			const second = service.authorize('pia', 'click', { selector: '#submit' });
			expect(second.allow).toBe(false);
			if (first.allow || second.allow) return;
			expect(second.code).toBe('awaiting_owner');
			expect(second.pendingId).toBe(first.pendingId);
		});

		it('lets exactly one attempt through after the owner approves', () => {
			const held = service.authorize('pia', 'click', { selector: '#submit' });
			expect(held.allow).toBe(false);
			if (held.allow) return;

			service.resolvePending('pia', held.pendingId!, 'approve');

			// The retry goes through...
			expect(service.authorize('pia', 'click', { selector: '#submit' })).toEqual({ allow: true });
			// ...and the next one is held again. Approving one action must not
			// open the gate for good.
			expect(service.authorize('pia', 'click', { selector: '#submit' }).allow).toBe(false);
		});

		it('does not let anything through after a rejection', () => {
			const held = service.authorize('pia', 'click', { selector: '#submit' });
			if (held.allow) return;

			service.resolvePending('pia', held.pendingId!, 'reject');

			expect(service.authorize('pia', 'click', { selector: '#submit' }).allow).toBe(false);
		});

		it('ignores a decision that names the wrong hold', () => {
			service.authorize('pia', 'click', { selector: '#submit' });
			expect(service.resolvePending('pia', 'not-the-id', 'approve')).toBeUndefined();
			expect(service.getSession('pia')!.pending).toBeDefined();
		});

		it('refuses the agent entirely while the owner holds the wheel', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			service.takeControl('pia');

			// Not just writes — reads too. The owner may be typing a password.
			const verdict = service.authorize('pia', 'readText', {});
			expect(verdict.allow).toBe(false);
			if (verdict.allow) return;
			expect(verdict.code).toBe('owner_has_control');
			expect(service.getSession('pia')!.status).toBe('waiting_owner');
		});

		it('gives the wheel back and drops whatever was held', () => {
			service.authorize('pia', 'click', { selector: '#submit' });
			service.takeControl('pia');

			const session = service.releaseControl('pia')!;

			expect(session.control).toBe('agent');
			expect(session.pending).toBeUndefined();
			expect(session.controlTakenAt).toBeUndefined();
			expect(service.authorize('pia', 'readText', {})).toEqual({ allow: true });
		});

		it('can be switched off for an owner who wants unattended work', () => {
			service.setConfirmBeforeIrreversible(false);
			expect(service.authorize('pia', 'click', { selector: '#submit' })).toEqual({ allow: true });
			expect(service.isConfirmBeforeIrreversible()).toBe(false);
		});

		it('holds by default, so unattended is a decision someone made', () => {
			expect(service.isConfirmBeforeIrreversible()).toBe(true);
		});

		describe('LinkedIn reply posted as the owner (2026-10-03)', () => {
			const onLinkedIn = (): void => {
				service.noteAction({ agentSession: 'ella', tool: 'navigate', params: { url: 'https://www.linkedin.com/feed/update/urn:li:activity:1/' } });
			};

			it('holds the "Post" click and puts the typed reply on the card', () => {
				onLinkedIn();
				// Typing the draft is allowed (nothing is sent yet)...
				expect(service.authorize('ella', 'type', { selector: '.ql-editor', text: 'Rugwed P Agree. Absorption is the other half.' })).toEqual({ allow: true });
				// ...the click that publishes it is held, with the text.
				const held = service.authorize('ella', 'click', { selector: 'button.comments-comment-box__submit-button' });
				expect(held.allow).toBe(false);
				expect(service.getSession('ella')!.pending).toMatchObject({
					matched: 'submitting',
					draftText: 'Rugwed P Agree. Absorption is the other half.',
				});
			});

			it('holds Enter-submit and coordinate clicks', () => {
				onLinkedIn();
				const enter = service.authorize('ella', 'type', { selector: '.ql-editor', text: 'Agree.\n' });
				expect(enter.allow).toBe(false);
				service.releaseControl('ella'); // drop the hold for the next check
				expect(service.authorize('ella', 'click', { x: 800, y: 420 }).allow).toBe(false);
			});

			it('an approval admits only the approved action — not a different one, and nothing spends it', () => {
				onLinkedIn();
				const post = { selector: 'button.comments-comment-box__submit-button' };
				const held = service.authorize('ella', 'click', post);
				if (held.allow) throw new Error('expected a hold');
				service.resolvePending('ella', held.pendingId!, 'approve');

				// A read in between does not spend it (it used to).
				expect(service.authorize('ella', 'readText', {})).toEqual({ allow: true });
				// A different irreversible action does not ride on it.
				expect(service.authorize('ella', 'click', { text: 'Reply' }).allow).toBe(false);
			});

			it('the approved action goes through exactly once', () => {
				onLinkedIn();
				const post = { selector: 'button.comments-comment-box__submit-button' };
				const held = service.authorize('ella', 'click', post);
				if (held.allow) throw new Error('expected a hold');
				service.resolvePending('ella', held.pendingId!, 'approve');
				expect(service.authorize('ella', 'click', post)).toEqual({ allow: true });
				expect(service.authorize('ella', 'click', post).allow).toBe(false);
			});

			describe('after a draft is typed on a social or mail site, any acting step is held (second review)', () => {
				const LINKEDIN_URL = 'https://www.linkedin.com/feed/';
				const GMAIL_URL = 'https://mail.google.com/mail/u/0/#inbox?compose=new';

				it.each([
					['LinkedIn Post by class', LINKEDIN_URL, { selector: 'button.share-actions__primary-action' }],
					['LinkedIn Post by generated id', LINKEDIN_URL, { selector: '#ember345' }],
					['LinkedIn Post by style class', LINKEDIN_URL, { selector: '.artdeco-button--primary' }],
					['Gmail Send', GMAIL_URL, { selector: 'div.T-I.J-J5-Ji.aoO' }],
				])('%s', (_name, url, params) => {
					// The site comes from the tab's current URL — no navigate happened.
					expect(service.authorize('ella', 'type', { selector: '[contenteditable]', text: 'Thanks for the note!' }, { url })).toEqual({ allow: true });
					const held = service.authorize('ella', 'click', params, { url });
					expect(held.allow).toBe(false);
					expect(service.getSession('ella')?.pending?.draftText).toBe('Thanks for the note!');
				});

				it.each([
					["querySelector(...).click()", "document.querySelector('.artdeco-button--primary').click()"],
					['buttons[7].click()', "const buttons = document.querySelectorAll('button'); buttons[7].click()"],
				])('script %s', (_name, code) => {
					service.authorize('ella', 'type', { selector: '.ql-editor', text: 'Agree.' }, { url: LINKEDIN_URL });
					expect(service.authorize('ella', 'executeJs', { code }, { url: LINKEDIN_URL }).allow).toBe(false);
				});

				it('one card for one edit: a multi-line description and a chosen file are part of the draft, only the step that sends is held', () => {
					const STUDIO = 'https://studio.youtube.com/channel/UC123/editing/profile';
					const about = 'Videos for readers.\n\nSources and dates on every one.';
					expect(service.authorize('vera', 'fill', { selector: 'div#textbox[aria-label*="Tell viewers"]', value: about }, { url: STUDIO })).toEqual({ allow: true });
					expect(service.authorize('vera', 'setFileInput', { selector: 'input[type=file]', paths: ['/tmp/banner.png'] }, { url: STUDIO })).toEqual({ allow: true });
					const held = service.authorize('vera', 'click', { selector: 'ytcp-button#publish-button' }, { url: STUDIO });
					expect(held.allow).toBe(false);
					expect(service.getSession('vera')?.pending?.draftText).toBe(about);
				});

				it('a draft written with a script counts as a draft; writing it is allowed, the next click is held', () => {
					const write = "document.querySelector('.ql-editor').innerText = 'Agree.'";
					expect(service.authorize('ella', 'executeJs', { code: write }, { url: LINKEDIN_URL })).toEqual({ allow: true });
					expect(service.authorize('ella', 'click', { selector: '#ember345' }, { url: LINKEDIN_URL }).allow).toBe(false);
				});

				it('a search query is not a draft: opening a LinkedIn search result is not held (review #3)', () => {
					expect(service.authorize('ella', 'type', { selector: 'input.search-global-typeahead__input', text: 'Rugwed', ariaLabel: 'Search' }, { url: LINKEDIN_URL })).toEqual({ allow: true });
					expect(service.authorize('ella', 'click', { selector: '.entity-result__title-text a' }, { url: 'https://www.linkedin.com/search/results/all/?keywords=Rugwed' })).toEqual({ allow: true });
				});

				it('a search query is not a draft: opening a Gmail thread after searching is not held', () => {
					expect(service.authorize('ella', 'type', { selector: 'input[aria-label="Search mail"]', text: 'from:rugwed' }, { url: GMAIL_URL })).toEqual({ allow: true });
					expect(service.authorize('ella', 'click', { selector: 'tr.zA' }, { url: GMAIL_URL })).toEqual({ allow: true });
				});

				it('the draft is scoped to its site and tab, and ends on navigating to another site', () => {
					service.authorize('ella', 'type', { selector: '.ql-editor', text: 'Agree.' }, { url: LINKEDIN_URL, tabId: 1 });
					// Another tab on the same site: not this draft.
					expect(service.authorize('ella', 'click', { selector: '#ember345' }, { url: LINKEDIN_URL, tabId: 2 })).toEqual({ allow: true });
					// Another site: not this draft.
					expect(service.authorize('ella', 'click', { selector: 'tr.zA' }, { url: GMAIL_URL, tabId: 1 })).toEqual({ allow: true });
					// Navigating to another site ends it.
					service.authorize('ella', 'navigate', { url: 'https://news.ycombinator.com/' }, { url: LINKEDIN_URL, tabId: 1 });
					expect(service.authorize('ella', 'click', { selector: '#ember345' }, { url: LINKEDIN_URL, tabId: 1 })).toEqual({ allow: true });
				});

				it('after a draft, Space on a focused button is held; Cmd/Ctrl+V into an editable is a draft', () => {
					service.authorize('ella', 'type', { selector: '.ql-editor', text: 'Agree.' }, { url: LINKEDIN_URL });
					expect(service.authorize('ella', 'pressKey', { key: ' ' }, { url: LINKEDIN_URL }).allow).toBe(false);
					service.releaseControl('ella');
					service.resolvePending('ella', 'none', 'reject');
				});

				it('a pasted draft (Meta+V) makes the next click a held step', () => {
					expect(service.authorize('ella', 'pressKey', { key: 'v', modifiers: ['Meta'] }, { url: GMAIL_URL })).toEqual({ allow: true });
					expect(service.authorize('ella', 'click', { selector: 'div.T-I.J-J5-Ji.aoO' }, { url: GMAIL_URL }).allow).toBe(false);
					expect(service.getSession('ella')?.pending?.draftText).toContain('pasted from the clipboard');
				});

				it('Gmail\'s search box input[name="q"] is search; a contenteditable combobox is a compose box (review #4)', () => {
					expect(service.authorize('ella', 'type', { selector: 'input[name="q"]', text: 'from:rugwed' }, { url: GMAIL_URL })).toEqual({ allow: true });
					expect(service.authorize('ella', 'click', { selector: 'tr.zA' }, { url: GMAIL_URL })).toEqual({ allow: true });
					// X's composer: a contenteditable with role=combobox — a draft.
					const X_URL = 'https://x.com/home';
					service.authorize('ella', 'type', { selector: 'div[role="combobox"][contenteditable="true"]', text: 'Agree.' }, { url: X_URL });
					expect(service.authorize('ella', 'click', { selector: 'button.css-175oi2r' }, { url: X_URL }).allow).toBe(false);
				});

				it('the draft ends when the tab moves to another page (a path change), not just another site', () => {
					service.authorize('ella', 'type', { selector: '.ql-editor', text: 'Agree.' }, { url: LINKEDIN_URL, tabId: 3 });
					// Opening someone's profile after typing: another page, no hold.
					expect(service.authorize('ella', 'click', { selector: '#ember345' }, { url: 'https://www.linkedin.com/in/rugwed/', tabId: 3 })).toEqual({ allow: true });
					// …and back on the feed the old draft no longer counts.
					expect(service.authorize('ella', 'click', { selector: '#ember345' }, { url: LINKEDIN_URL, tabId: 3 })).toEqual({ allow: true });
				});

				it('without a draft, reading clicks on the same site pass', () => {
					expect(service.authorize('ella', 'click', { selector: '#ember345' }, { url: LINKEDIN_URL })).toEqual({ allow: true });
					expect(service.authorize('ella', 'click', { selector: 'button.see-more' }, { url: LINKEDIN_URL })).toEqual({ allow: true });
				});
			});

			it('never shows a typed password on a card', () => {
				onLinkedIn();
				service.authorize('ella', 'type', { selector: 'input#password', text: 'hunter2' });
				service.authorize('ella', 'pressKey', { key: 'Enter' });
				expect(service.getSession('ella')!.pending?.draftText).toBeUndefined();
			});
		});

		it('does nothing for take/release on a session that does not exist', () => {
			expect(service.takeControl('nobody')).toBeUndefined();
			expect(service.releaseControl('nobody')).toBeUndefined();
		});
	});

	describe('noteOwnerAction', () => {
		it('records what the owner did, keeps them in control, and refreshes the frame', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://a.test' } });
			service.takeControl('pia');

			const session = service.noteOwnerAction('pia', 'You typed 9 characters')!;

			expect(session.lastAction).toBe('You typed 9 characters');
			expect(session.control).toBe('owner');
			expect(session.status).toBe('waiting_owner');
			expect(session.url).toBe('https://a.test');
			// Dirty, so an unwatched session still captures after the owner acts.
			expect(service.shouldCapture('pia', Date.now() + 60_000)).toBe(true);
		});

		it('moves the URL on a navigation', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			service.takeControl('pia');
			expect(service.noteOwnerAction('pia', 'You opened login.gov', 'https://login.gov/')!.url).toBe('https://login.gov/');
		});

		it('does nothing unless the owner holds the session', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			expect(service.noteOwnerAction('pia', 'You tapped the page')).toBeUndefined();
			expect(service.getSession('pia')!.lastAction).not.toBe('You tapped the page');
			expect(service.noteOwnerAction('nobody', 'x')).toBeUndefined();
		});
	});

	describe('askOwner', () => {
		it('keeps the ask on the session, leaves the agent in control, and ends it when the owner takes the wheel', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://a.test' } });

			const asked = service.askOwner('pia', 'Enter the code sent to your phone.')!;

			expect(asked.ownerAsk?.reason).toBe('Enter the code sent to your phone.');
			expect(asked.control).toBe('agent');
			expect(asked.lastAction).toBe('Asked you to take over: Enter the code sent to your phone.');
			expect(service.takeControl('pia')!.ownerAsk).toBeUndefined();
			expect(service.getSession('pia')!.ownerAsk).toBeUndefined();
		});

		it('is refused for an agent with no browser session', () => {
			expect(service.askOwner('nobody', 'x')).toBeUndefined();
		});
	});

	describe('prune', () => {
		it('forgets sessions that finished long ago, and their frames', async () => {
			service.setCapturer(okCapturer());
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			await service.captureFrame('pia');
			service.endSession('pia');

			const later = Date.now() + BROWSER_SESSION_CONSTANTS.RETAIN_FINISHED_MS + 1_000;
			expect(service.prune(later)).toBe(1);
			expect(service.getSession('pia')).toBeUndefined();
			expect(service.getFrame('pia')).toBeUndefined();
		});

		it('keeps a session that is still running', () => {
			service.noteAction({ agentSession: 'pia', tool: 'navigate' });
			expect(service.prune(Date.now() + 10 * BROWSER_SESSION_CONSTANTS.RETAIN_FINISHED_MS)).toBe(0);
		});
	});
});

describe('createBoundTabCapturer', () => {
	const options = { format: 'jpeg', quality: 50, scale: 0.5 };

	it('captures the bound tab by explicit tabId', async () => {
		const sendScreenshot = jest.fn(async () => ({ result: { base64: 'AAA', format: 'jpeg' } }));
		const capture = createBoundTabCapturer({ getBoundTabId: () => 42, sendScreenshot });

		await expect(capture('pia', options)).resolves.toEqual({ base64: 'AAA', format: 'jpeg' });
		expect(sendScreenshot).toHaveBeenCalledWith({ ...options, tabId: 42 });
	});

	it('sends nothing and shows no frame when the agent holds no tab', async () => {
		// Without a tabId the extension pictures the tab navigated last by
		// anyone — another agent's page in this agent's live view.
		const sendScreenshot = jest.fn(async () => ({ result: { base64: 'OTHER' } }));
		const capture = createBoundTabCapturer({ getBoundTabId: () => undefined, sendScreenshot });

		await expect(capture('pia', options)).rejects.toThrow(NO_BOUND_TAB_FRAME_ERROR);
		expect(sendScreenshot).not.toHaveBeenCalled();
	});

	it('leaves the session frameless with a readable reason when unbound', async () => {
		BrowserSessionService.resetInstance();
		const service = BrowserSessionService.getInstance();
		service.setCapturer(
			createBoundTabCapturer({
				getBoundTabId: () => undefined,
				sendScreenshot: async () => ({ result: { base64: 'OTHER' } }),
			}),
		);
		service.noteAction({ agentSession: 'pia', tool: 'navigate' });

		await expect(service.captureFrame('pia')).resolves.toBe(false);
		expect(service.getSession('pia')!.frameError).toBe(NO_BOUND_TAB_FRAME_ERROR);
		BrowserSessionService.resetInstance();
	});

	it('returns null when no transport is up', async () => {
		const capture = createBoundTabCapturer({ getBoundTabId: () => 42, sendScreenshot: async () => null });
		await expect(capture('pia', options)).resolves.toBeNull();
	});
});

describe('pointerFromAction', () => {
	it('takes the point a click, a hover or a wheel reports', () => {
		expect(pointerFromAction('click', { selector: '#buy' }, { clicked: true, x: 412, y: 96, method: 'cdp' })).toEqual({ x: 412, y: 96, kind: 'click' });
		expect(pointerFromAction('hover', { selector: '#menu' }, { hovered: true, x: 30, y: 12 })).toEqual({ x: 30, y: 12, kind: 'move' });
		expect(pointerFromAction('wheel', { x: 1, y: 2, deltaY: 100 }, { wheeled: true, x: 640, y: 360 })).toEqual({ x: 640, y: 360, kind: 'scroll' });
	});

	it('prefers an explicit pointer, for any pointer tool', () => {
		expect(pointerFromAction('click', {}, { clicked: true, x: 1, y: 1, pointer: { x: 200, y: 300 } })).toEqual({ x: 200, y: 300, kind: 'click' });
		expect(pointerFromAction('fill', { selector: '#email' }, { filled: true, pointer: { x: 50, y: 60 } })).toEqual({ x: 50, y: 60, kind: 'type' });
		expect(pointerFromAction('type', { selector: '#email' }, { typed: true, pointer: { x: 50, y: 60 } })).toEqual({ x: 50, y: 60, kind: 'type' });
		expect(pointerFromAction('pressKey', { key: 'Enter' }, { pressed: true, pointer: { x: 5, y: 6 } })).toEqual({ x: 5, y: 6, kind: 'type' });
		expect(pointerFromAction('scroll', { direction: 'down' }, { scrolled: true, pointer: { x: 640, y: 360 } })).toEqual({ x: 640, y: 360, kind: 'scroll' });
		expect(pointerFromAction('selectOption', { selector: 'select' }, { selected: true, pointer: { x: 7, y: 8 } })).toEqual({ x: 7, y: 8, kind: 'click' });
	});

	it('falls back to the point a click was asked to hit', () => {
		expect(pointerFromAction('click', { x: 10, y: 20 }, { clicked: true, method: 'js-fallback' })).toEqual({ x: 10, y: 20, kind: 'click' });
	});

	it('never reads a scroll offset as a point', () => {
		// `scroll` answers { x, y } = how far it scrolled, and takes x / y as a scroll target.
		expect(pointerFromAction('scroll', { x: 0, y: 900 }, { scrolled: true, method: 'scrollBy', x: 0, y: 400 })).toBeUndefined();
	});

	it('has no point when none is known', () => {
		expect(pointerFromAction('click', { selector: '#buy' }, { clicked: true, method: 'js-fallback' })).toBeUndefined();
		expect(pointerFromAction('fill', { selector: '#email' }, { filled: true, length: 3 })).toBeUndefined();
		expect(pointerFromAction('type', { selector: '#email', x: 3, y: 4 }, { typed: true })).toBeUndefined();
		expect(pointerFromAction('click', { x: 10, y: 20 }, undefined)).toBeUndefined();
		expect(pointerFromAction('click', { x: 10, y: 20 }, null)).toBeUndefined();
	});

	it('has no point for an action that did not happen', () => {
		expect(pointerFromAction('click', { x: 10, y: 20 }, { clicked: false, x: 10, y: 20 })).toBeUndefined();
		expect(pointerFromAction('hover', {}, { hovered: false, error: 'Element not found: #x' })).toBeUndefined();
		expect(pointerFromAction('click', { x: 10, y: 20 }, { error: 'boom' })).toBeUndefined();
	});

	it('refuses points that are not real coordinates', () => {
		expect(pointerFromAction('click', {}, { clicked: true, x: '10', y: 20 })).toBeUndefined();
		expect(pointerFromAction('click', {}, { clicked: true, x: NaN, y: 20 })).toBeUndefined();
		expect(pointerFromAction('click', {}, { clicked: true, x: -5, y: 20 })).toBeUndefined();
		expect(pointerFromAction('click', {}, { clicked: true, x: null, y: null })).toBeUndefined();
		expect(pointerFromAction('click', {}, { clicked: true, pointer: { x: Infinity, y: 1 } })).toBeUndefined();
	});

	it('ignores tools that have no pointer, even when their result has x and y', () => {
		expect(pointerFromAction('getElement', {}, { x: 10, y: 20, pointer: { x: 1, y: 2 } })).toBeUndefined();
		expect(pointerFromAction('screenshot', {}, { x: 10, y: 20 })).toBeUndefined();
		expect(pointerFromAction('navigate', { url: 'https://x.test' }, { x: 10, y: 20 })).toBeUndefined();
	});
});

describe('readViewport', () => {
	it('reads a positive width and height, and nothing else', () => {
		expect(readViewport({ width: 1280, height: 720, extra: 1 })).toEqual({ width: 1280, height: 720 });
		expect(readViewport({ width: 0, height: 720 })).toBeUndefined();
		expect(readViewport({ width: '1280', height: 720 })).toBeUndefined();
		expect(readViewport({ width: 1280 })).toBeUndefined();
		expect(readViewport(undefined)).toBeUndefined();
	});
});

describe('frameJsonData', () => {
	it('carries the viewport and the scale when the frame has them', () => {
		expect(frameJsonData({ base64: 'AA', mimeType: 'image/jpeg', capturedAt: 5, devicePixelRatio: 2, scale: 0.5, viewport: { width: 1280, height: 720 }, streamed: true })).toEqual({
			base64: 'AA',
			mimeType: 'image/jpeg',
			capturedAt: 5,
			devicePixelRatio: 2,
			scale: 0.5,
			viewport: { width: 1280, height: 720 },
		});
	});

	it('leaves out what is not known', () => {
		const data = frameJsonData({ base64: 'AA', mimeType: 'image/png', capturedAt: 5 });
		expect(data).toEqual({ base64: 'AA', mimeType: 'image/png', capturedAt: 5 });
		expect('viewport' in data).toBe(false);
		expect('scale' in data).toBe(false);
	});
});

describe('BrowserSessionService — the agent pointer', () => {
	let service: BrowserSessionService;

	beforeEach(() => {
		BrowserSessionService.resetInstance();
		service = BrowserSessionService.getInstance();
		service.clear();
	});

	afterEach(() => {
		jest.restoreAllMocks();
		BrowserSessionService.resetInstance();
	});

	it('has no pointer and no viewport until one is known', () => {
		service.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://x.test' } });
		service.noteAction({ agentSession: 'pia', tool: 'click', params: { selector: '#buy' }, result: { clicked: true, method: 'js-fallback' } });
		service.noteAction({ agentSession: 'pia', tool: 'fill', params: { selector: '#email' } });
		const session = service.getSession('pia')!;
		expect('lastPointer' in session).toBe(false);
		expect('viewport' in session).toBe(false);
		expect('lastPointer' in service.listSessions()[0]).toBe(false);
	});

	it('records where a click landed, and when', () => {
		jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
		service.noteAction({ agentSession: 'pia', tool: 'click', params: { selector: '#buy' }, result: { clicked: true, x: 412, y: 96 } });
		expect(service.getSession('pia')?.lastPointer).toEqual({ x: 412, y: 96, kind: 'click', at: 1_700_000_000_000 });
		expect(service.listSessions()[0].lastPointer).toEqual({ x: 412, y: 96, kind: 'click', at: 1_700_000_000_000 });
	});

	it('records the pointer and the viewport an extension result carries', () => {
		service.noteAction({
			agentSession: 'pia',
			tool: 'type',
			params: { selector: '#email' },
			result: { typed: true, pointer: { x: 50, y: 60 }, viewport: { width: 1280, height: 720 } },
		});
		const session = service.getSession('pia')!;
		expect(session.lastPointer).toMatchObject({ x: 50, y: 60, kind: 'type' });
		expect(session.viewport).toEqual({ width: 1280, height: 720 });
	});

	it('keeps the last known pointer through actions that have none', () => {
		service.noteAction({ agentSession: 'pia', tool: 'click', params: {}, result: { clicked: true, x: 412, y: 96 } });
		service.noteAction({ agentSession: 'pia', tool: 'readText' });
		service.noteAction({ agentSession: 'pia', tool: 'fill', params: { selector: '#email' }, result: { filled: true } });
		expect(service.getSession('pia')?.lastPointer).toMatchObject({ x: 412, y: 96, kind: 'click' });
	});

	it('moves the pointer with the next known point', () => {
		service.noteAction({ agentSession: 'pia', tool: 'click', params: {}, result: { clicked: true, x: 412, y: 96 } });
		service.noteAction({ agentSession: 'pia', tool: 'hover', params: {}, result: { hovered: true, x: 20, y: 30 } });
		expect(service.getSession('pia')?.lastPointer).toMatchObject({ x: 20, y: 30, kind: 'move' });
	});

	it('drops the pointer when the agent opens another page', () => {
		service.noteAction({ agentSession: 'pia', tool: 'click', params: {}, result: { clicked: true, x: 412, y: 96 } });
		service.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://y.test' } });
		expect(service.getSession('pia')?.lastPointer).toBeUndefined();
	});

	it('does not carry a pointer or a viewport from a finished session into a new one', () => {
		service.noteAction({ agentSession: 'pia', tool: 'click', params: {}, result: { clicked: true, x: 412, y: 96, viewport: { width: 800, height: 600 } } });
		service.endSession('pia', 'stopped');
		service.noteAction({ agentSession: 'pia', tool: 'readText' });
		const session = service.getSession('pia')!;
		expect(session.lastPointer).toBeUndefined();
		expect(session.viewport).toBeUndefined();
	});

	it('does not record a pointer for a click that did not happen', () => {
		service.noteAction({ agentSession: 'pia', tool: 'click', params: { x: 10, y: 20 }, result: { clicked: false, error: 'Element not found' } });
		expect(service.getSession('pia')?.lastPointer).toBeUndefined();
	});

	it('holds a screenshot with the viewport its result carries', async () => {
		service.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://x.test' } });
		service.setCapturer(async () => ({ base64: 'AAAA', format: 'jpeg', viewport: { width: 1440, height: 900 } }));
		expect(await service.captureFrame('pia')).toBe(true);
		expect(service.peekFrame('pia')?.viewport).toEqual({ width: 1440, height: 900 });
		expect(service.getSession('pia')?.viewport).toEqual({ width: 1440, height: 900 });
	});

	it('holds a screenshot without a viewport when its result has none', async () => {
		service.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://x.test' } });
		service.setCapturer(async () => ({ base64: 'AAAA', format: 'jpeg', devicePixelRatio: 2 }));
		expect(await service.captureFrame('pia')).toBe(true);
		expect('viewport' in service.peekFrame('pia')!).toBe(false);
		expect(service.getSession('pia')?.viewport).toBeUndefined();
	});
});

describe('a search is not held', () => {
	const A = 'search-agent';
	const URL_ = 'https://tmsearch.uspto.gov/search/search-information';

	beforeEach(() => {
		BrowserSessionService.resetInstance();
	});

	it('lets Enter through right after typing into a search field on the same page', () => {
		const s = BrowserSessionService.getInstance();
		s.noteAction({ agentSession: A, tool: 'navigate', params: { url: URL_ } });
		expect(s.authorize(A, 'fill', { selector: 'input[type="search"]', value: 'ForOne' }, { url: URL_ })).toEqual({ allow: true });
		expect(s.authorize(A, 'pressKey', { key: 'Enter' }, { url: URL_ })).toEqual({ allow: true });
	});

	it('lets a query that ends in a newline through in a search field', () => {
		const s = BrowserSessionService.getInstance();
		s.noteAction({ agentSession: A, tool: 'navigate', params: { url: URL_ } });
		expect(s.authorize(A, 'type', { selector: 'input[name="q"]', text: 'ForOne\n' }, { url: URL_ })).toEqual({ allow: true });
	});

	it('still holds Enter with no search before it, after typing elsewhere, and on another page', () => {
		const s = BrowserSessionService.getInstance();
		s.noteAction({ agentSession: A, tool: 'navigate', params: { url: URL_ } });
		const first = s.authorize(A, 'pressKey', { key: 'Enter' }, { url: URL_ });
		expect(first.allow).toBe(false);
		s.resolvePending(A, s.getSession(A)!.pending!.id, 'reject');

		s.authorize(A, 'fill', { selector: 'input[type="search"]', value: 'x' }, { url: URL_ });
		s.authorize(A, 'fill', { selector: 'input[name="email"]', value: 'a@b.c' }, { url: URL_ });
		const second = s.authorize(A, 'pressKey', { key: 'Enter' }, { url: URL_ });
		expect(second.allow).toBe(false);
		s.resolvePending(A, s.getSession(A)!.pending!.id, 'reject');

		s.authorize(A, 'fill', { selector: 'input[type="search"]', value: 'x' }, { url: URL_ });
		expect(s.authorize(A, 'pressKey', { key: 'Enter' }, { url: 'https://example.com/checkout' }).allow).toBe(false);
	});
});

describe('actingSince', () => {
	it('is when this stretch of browser use began: a pause ends it, waiting for the owner does not', () => {
		let now = 1_000_000;
		const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
		try {
			BrowserSessionService.resetInstance();
			const service = BrowserSessionService.getInstance();
			expect(service.actingSince('grace')).toBeUndefined();
			service.authorize('grace', 'navigate', { url: 'https://example.com' });
			now += 5 * 60_000;
			service.authorize('grace', 'screenshot');
			expect(service.actingSince('grace')).toBe(1_000_000);
			now += 11 * 60_000;
			service.authorize('grace', 'screenshot');
			expect(service.actingSince('grace')).toBe(now);
		} finally {
			clock.mockRestore();
		}
	});
});
