/**
 * Screencast frames in the browser session service
 * (specs/2026-12-14-live-browser-stream.md).
 */

import {
	BrowserSessionService,
	createBoundTabStreamer,
	type BrowserFrame,
	type FrameCapturer,
	type FrameStreamer,
} from './browser-session.service.js';
import { handleBrowserStreamEvent } from './browser-stream-events.js';
import { BROWSER_SESSION_CONSTANTS } from '../../constants.js';

const TAB = 77;

/** Let pending promise callbacks run. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('BrowserSessionService — screencast', () => {
	let service: BrowserSessionService;
	let shots: string[];
	let capturer: jest.MockedFunction<FrameCapturer>;
	let streamer: { start: jest.MockedFunction<FrameStreamer['start']>; stop: jest.MockedFunction<FrameStreamer['stop']> };

	beforeEach(() => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-14T10:00:00Z'));
		BrowserSessionService.resetInstance();
		service = BrowserSessionService.getInstance();
		shots = [];
		capturer = jest.fn<ReturnType<FrameCapturer>, Parameters<FrameCapturer>>(async () => ({ base64: shots.shift() ?? 'SHOT', format: 'jpeg' }));
		streamer = {
			start: jest.fn<ReturnType<FrameStreamer['start']>, Parameters<FrameStreamer['start']>>(async () => ({ tabId: TAB })),
			stop: jest.fn<ReturnType<FrameStreamer['stop']>, Parameters<FrameStreamer['stop']>>(async () => undefined),
		};
		service.setCapturer(capturer);
		service.setStreamer(streamer);
		service.noteAction({ agentSession: 'pia', tool: 'navigate' });
	});

	afterEach(() => {
		BrowserSessionService.resetInstance();
		jest.useRealTimers();
	});

	/** Run one tick of the loop and let what it started finish. */
	const tick = async (): Promise<void> => {
		await service.tick();
		await settle();
	};

	const frame = (data: string): boolean =>
		service.ingestStreamFrame({ tabId: TAB, data, metadata: { deviceWidth: 1280, deviceHeight: 720 } });

	it('starts a screencast when a session is watched, and stops it when nobody watches', async () => {
		await tick();
		expect(streamer.start).not.toHaveBeenCalled();

		service.markWatched('pia');
		await tick();
		expect(streamer.start).toHaveBeenCalledWith('pia');
		await tick();
		expect(streamer.start).toHaveBeenCalledTimes(1);

		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.WATCH_WINDOW_MS + 1);
		await tick();
		expect(streamer.stop).toHaveBeenCalledWith(TAB);
	});

	it('holds a screencast frame as the session frame, with the viewport it shows, and tells listeners', async () => {
		const seen: Array<[string, BrowserFrame]> = [];
		service.onFrame((id, f) => seen.push([id, f]));
		service.markWatched('pia');
		await tick();

		expect(frame('STREAM-1')).toBe(true);

		expect(service.peekFrame('pia')).toMatchObject({
			base64: 'STREAM-1',
			mimeType: 'image/jpeg',
			streamed: true,
			viewport: { width: 1280, height: 720 },
		});
		expect(seen.map(([id, f]) => [id, f.base64])).toContainEqual(['pia', 'STREAM-1']);
		expect(service.getSession('pia')!.frameAt).toBe(Date.now());
		expect(service.getSession('pia')!.viewport).toEqual({ width: 1280, height: 720 });
	});

	it('ignores a frame for a tab that is not being streamed', () => {
		expect(service.ingestStreamFrame({ tabId: 999, data: 'X' })).toBe(false);
		expect(service.peekFrame('pia')).toBeUndefined();
	});

	it('takes screenshots every second until the screencast sends its first frame', async () => {
		service.markWatched('pia');
		await tick();
		expect(capturer).toHaveBeenCalledTimes(1);
		expect(service.streamCarries('pia')).toBe(false);

		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.WATCHED_FRAME_INTERVAL_MS);
		service.markWatched('pia');
		await tick();
		expect(capturer).toHaveBeenCalledTimes(2);
	});

	it('once the screencast carries the picture, a screenshot only checks on it and is not shown', async () => {
		service.markWatched('pia');
		await tick();
		frame('STREAM-1');
		expect(service.streamCarries('pia')).toBe(true);
		const before = capturer.mock.calls.length;

		// Inside the check interval: no screenshot at all.
		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.WATCHED_FRAME_INTERVAL_MS);
		service.markWatched('pia');
		await tick();
		expect(capturer).toHaveBeenCalledTimes(before);

		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.STREAM_STILL_CHECK_MS);
		service.markWatched('pia');
		await tick();
		expect(capturer).toHaveBeenCalledTimes(before + 1);
		expect(service.peekFrame('pia')!.base64).toBe('STREAM-1');
	});

	it('falls back to screenshots when the page changes and the screencast says nothing', async () => {
		service.markWatched('pia');
		await tick();
		frame('STREAM-1');

		// Two checks that differ, with no screencast frame between them: a tab
		// Chrome is not drawing.
		shots.push('CHECK-A', 'CHECK-B');
		for (let i = 0; i < 2; i++) {
			jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.STREAM_STILL_CHECK_MS);
			service.markWatched('pia');
			await tick();
		}

		expect(service.streamCarries('pia')).toBe(false);
		expect(service.peekFrame('pia')).toMatchObject({ base64: 'CHECK-B' });
		expect(service.peekFrame('pia')!.streamed).toBeUndefined();

		// A screencast frame puts the stream back in charge.
		jest.advanceTimersByTime(10);
		frame('STREAM-2');
		expect(service.streamCarries('pia')).toBe(true);
		expect(service.peekFrame('pia')!.base64).toBe('STREAM-2');
	});

	it('does not call the stream silent when frames arrived between two differing checks', async () => {
		service.markWatched('pia');
		await tick();
		frame('STREAM-1');
		shots.push('CHECK-A', 'CHECK-B');

		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.STREAM_STILL_CHECK_MS);
		service.markWatched('pia');
		await tick();
		jest.advanceTimersByTime(100);
		frame('STREAM-2');
		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.STREAM_STILL_CHECK_MS);
		service.markWatched('pia');
		await tick();

		expect(service.streamCarries('pia')).toBe(true);
		expect(service.peekFrame('pia')!.base64).toBe('STREAM-2');
	});

	it('starts again after the extension says the screencast ended, later when another tab took the debugger', async () => {
		service.markWatched('pia');
		await tick();
		expect(handleBrowserStreamEvent({ type: 'event', event: 'screencastEnded', tabId: TAB, reason: 'detached' })).toBe(true);
		expect(service.streamCarries('pia')).toBe(false);

		service.markWatched('pia');
		await tick();
		expect(streamer.start).toHaveBeenCalledTimes(1);

		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.STREAM_RETRY_MS);
		service.markWatched('pia');
		await tick();
		expect(streamer.start).toHaveBeenCalledTimes(2);

		service.noteStreamEnded(TAB, 'tab_switched');
		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.STREAM_RETRY_MS);
		service.markWatched('pia');
		await tick();
		expect(streamer.start).toHaveBeenCalledTimes(2);

		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.STREAM_RETRY_AFTER_SWITCH_MS);
		service.markWatched('pia');
		await tick();
		expect(streamer.start).toHaveBeenCalledTimes(3);
	});

	it('leaves an extension without screencast alone for a while', async () => {
		streamer.start.mockResolvedValue('unsupported');
		service.markWatched('pia');
		await tick();

		jest.advanceTimersByTime(60_000);
		service.markWatched('pia');
		await tick();
		expect(streamer.start).toHaveBeenCalledTimes(1);

		jest.advanceTimersByTime(BROWSER_SESSION_CONSTANTS.STREAM_UNSUPPORTED_RETRY_MS);
		service.markWatched('pia');
		await tick();
		expect(streamer.start).toHaveBeenCalledTimes(2);
	});

	it('routes a screencastFrame event from the extension into the session', async () => {
		service.markWatched('pia');
		await tick();

		const handled = handleBrowserStreamEvent({
			type: 'event',
			event: 'screencastFrame',
			tabId: TAB,
			data: 'FROM-EVENT',
			metadata: { deviceWidth: 800, deviceHeight: 600 },
		});

		expect(handled).toBe(true);
		expect(service.peekFrame('pia')).toMatchObject({ base64: 'FROM-EVENT', viewport: { width: 800, height: 600 } });
		// A command response is not an event.
		expect(handleBrowserStreamEvent({ id: 'cmd-1', success: true })).toBe(false);
	});

	describe('frameAfter', () => {
		it('returns as soon as the screencast shows what the input did, without a screenshot', async () => {
			service.markWatched('pia');
			await tick();
			frame('BEFORE');
			const calls = capturer.mock.calls.length;
			const since = Date.now();

			const pictured = service.frameAfter('pia', since, 350);
			jest.advanceTimersByTime(60);
			frame('AFTER');
			await jest.advanceTimersByTimeAsync(30);

			await expect(pictured).resolves.toBe(true);
			expect(capturer).toHaveBeenCalledTimes(calls);
			expect(service.peekFrame('pia')!.base64).toBe('AFTER');
		});

		it('without a screencast, waits for the page and takes a screenshot', async () => {
			service.setStreamer(null);
			await service.captureFrame('pia');
			shots.push('AFTER-TAP');
			const since = Date.now();

			const pictured = service.frameAfter('pia', since, 350);
			await jest.advanceTimersByTimeAsync(349);
			expect(capturer).toHaveBeenCalledTimes(1);
			await jest.advanceTimersByTimeAsync(5);

			await expect(pictured).resolves.toBe(true);
			expect(service.peekFrame('pia')!.base64).toBe('AFTER-TAP');
		});

		it('does not answer with a capture that started before the input', async () => {
			service.setStreamer(null);
			let release: ((base64: string) => void) | undefined;
			capturer.mockImplementationOnce(() => new Promise((resolve) => { release = (base64) => resolve({ base64, format: 'jpeg' }); }));
			const stale = service.captureFrame('pia');
			shots.push('FRESH');

			const pictured = service.frameAfter('pia', Date.now(), 0);
			await jest.advanceTimersByTimeAsync(5);
			release!('STALE');
			await stale;
			await jest.advanceTimersByTimeAsync(5);

			await expect(pictured).resolves.toBe(true);
			expect(service.peekFrame('pia')!.base64).toBe('FRESH');
			expect(capturer).toHaveBeenCalledTimes(2);
		});
	});
});

describe('createBoundTabStreamer', () => {
	it('streams the bound tab with the configured encoding', async () => {
		const sendCommand = jest.fn(async () => ({ success: true, result: { started: true } }));
		const streamer = createBoundTabStreamer({ getBoundTabId: () => TAB, sendCommand });

		await expect(streamer.start('pia')).resolves.toEqual({ tabId: TAB });
		expect(sendCommand).toHaveBeenCalledWith('screencastStart', {
			tabId: TAB,
			quality: BROWSER_SESSION_CONSTANTS.STREAM_QUALITY,
			maxWidth: BROWSER_SESSION_CONSTANTS.STREAM_MAX_WIDTH,
			maxHeight: BROWSER_SESSION_CONSTANTS.STREAM_MAX_HEIGHT,
			maxFps: BROWSER_SESSION_CONSTANTS.STREAM_MAX_FPS,
		});
	});

	it('never starts without a bound tab, and never binds one', async () => {
		const sendCommand = jest.fn();
		const streamer = createBoundTabStreamer({ getBoundTabId: () => undefined, sendCommand });

		await expect(streamer.start('pia')).resolves.toBeNull();
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it('tells an extension without screencast apart from one that failed this time', async () => {
		const old = createBoundTabStreamer({
			getBoundTabId: () => TAB,
			sendCommand: async () => ({ success: false, error: 'Unknown tool: screencastStart' }),
		});
		const failed = createBoundTabStreamer({
			getBoundTabId: () => TAB,
			sendCommand: async () => ({ success: false, error: 'screencastStart needs an open WebSocket connection' }),
		});
		const offline = createBoundTabStreamer({ getBoundTabId: () => TAB, sendCommand: async () => null });

		await expect(old.start('pia')).resolves.toBe('unsupported');
		await expect(failed.start('pia')).resolves.toBeNull();
		await expect(offline.start('pia')).resolves.toBeNull();
	});

	it('stop never throws', async () => {
		const streamer = createBoundTabStreamer({
			getBoundTabId: () => TAB,
			sendCommand: async () => { throw new Error('socket closed'); },
		});
		await expect(streamer.stop(TAB)).resolves.toBeUndefined();
	});
});
