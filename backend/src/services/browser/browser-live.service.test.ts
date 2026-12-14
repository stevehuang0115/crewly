/**
 * The live channel of the browser view
 * (specs/2026-12-14-live-browser-stream.md, section 3).
 */

import { BrowserLiveService, isLivePayload, type BrowserLiveDeps } from './browser-live.service.js';
import { BrowserSessionService } from './browser-session.service.js';
import { BROWSER_LIVE_CONSTANTS } from '../../constants.js';

const VIEWER = 'viewer-session-1';
const TAB = 5;

describe('BrowserLiveService', () => {
	let live: BrowserLiveService;
	let sessions: BrowserSessionService;
	let sent: Array<{ to: string; msg: Record<string, unknown> }>;
	let deps: jest.Mocked<BrowserLiveDeps>;

	beforeEach(async () => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-14T10:00:00Z'));
		BrowserSessionService.resetInstance();
		BrowserLiveService.resetInstance();
		sessions = BrowserSessionService.getInstance();
		sessions.setStreamer({ start: async () => ({ tabId: TAB }), stop: async () => undefined });
		sessions.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://example.com/' } });
		sessions.markWatched('pia');
		await sessions.tick();
		for (let i = 0; i < 5; i++) await Promise.resolve();

		sent = [];
		deps = {
			send: jest.fn<boolean, [string, string]>((to: string, payload: string) => {
				sent.push({ to, msg: JSON.parse(payload) as Record<string, unknown> });
				return true;
			}),
			input: jest.fn<ReturnType<BrowserLiveDeps['input']>, Parameters<BrowserLiveDeps['input']>>(async () => ({ status: 200, body: { success: true } })),
			control: jest.fn<ReturnType<BrowserLiveDeps['control']>, Parameters<BrowserLiveDeps['control']>>(async () => ({ status: 200, body: { success: true } })),
		};
		live = BrowserLiveService.getInstance();
		live.start(deps);
	});

	afterEach(() => {
		BrowserLiveService.resetInstance();
		BrowserSessionService.resetInstance();
		jest.useRealTimers();
	});

	const frame = (data: string): void => {
		jest.advanceTimersByTime(5);
		sessions.ingestStreamFrame({ tabId: TAB, data });
	};
	const frames = (): Array<Record<string, unknown>> => sent.filter((s) => s.msg.op === 'frame').map((s) => s.msg);
	const say = (msg: { op: string } & Record<string, unknown>): void => live.handle(VIEWER, { ch: 'live', ...msg });

	it('recognises its own payloads', () => {
		expect(isLivePayload({ ch: 'live', op: 'hello' })).toBe(true);
		expect(isLivePayload({ id: 'cmd-1', success: true })).toBe(false);
		expect(isLivePayload({ type: 'event', event: 'screencastFrame' })).toBe(false);
		expect(isLivePayload(null)).toBe(false);
	});

	it('answers hello with the protocol version', () => {
		say({ op: 'hello', v: 1 });
		expect(sent).toEqual([{ to: VIEWER, msg: { ch: 'live', op: 'hello', v: BROWSER_LIVE_CONSTANTS.VERSION } }]);
	});

	it('on watch, sends the session state and the frame it already has', () => {
		frame('FIRST');
		say({ op: 'watch', session: 'pia' });

		expect(sent[0].msg).toMatchObject({ op: 'state', session: 'pia', summary: { id: 'pia', control: 'agent' } });
		expect(frames()).toEqual([expect.objectContaining({ session: 'pia', seq: 1, base64: 'FIRST', mime: 'image/jpeg' })]);
	});

	it('pushes a new frame the moment it arrives', () => {
		say({ op: 'watch', session: 'pia' });
		frame('ONE');
		expect(frames().map((f) => f.base64)).toEqual(['ONE']);
	});

	it('holds back while the viewer is drawing and then sends only the newest frame', () => {
		say({ op: 'watch', session: 'pia' });
		frame('ONE');
		frame('TWO');
		frame('THREE');
		expect(frames().map((f) => f.base64)).toEqual(['ONE']);

		say({ op: 'ack', seq: 1 });
		expect(frames().map((f) => f.base64)).toEqual(['ONE', 'THREE']);
		expect(frames()[1].seq).toBe(2);
	});

	it('does not wait for ever on an ack that never comes', () => {
		say({ op: 'watch', session: 'pia' });
		frame('ONE');
		frame('TWO');

		jest.advanceTimersByTime(BROWSER_LIVE_CONSTANTS.ACK_TIMEOUT_MS + BROWSER_LIVE_CONSTANTS.TICK_MS);
		expect(frames().map((f) => f.base64)).toEqual(['ONE', 'TWO']);
	});

	it('never sends the same frame twice', () => {
		say({ op: 'watch', session: 'pia' });
		frame('ONE');
		say({ op: 'ack', seq: 1 });
		jest.advanceTimersByTime(BROWSER_LIVE_CONSTANTS.TICK_MS * 8);
		expect(frames()).toHaveLength(1);
	});

	it('keeps a watched session counted as watched, and stops when the viewer goes quiet', () => {
		say({ op: 'watch', session: 'pia' });
		for (let i = 0; i < 12; i++) {
			jest.advanceTimersByTime(1000);
			say({ op: 'ack', seq: 0 });
		}
		expect(sessions.isWatched('pia')).toBe(true);
		expect(live.viewerCount()).toBe(1);

		jest.advanceTimersByTime(BROWSER_LIVE_CONSTANTS.VIEWER_TIMEOUT_MS + BROWSER_LIVE_CONSTANTS.TICK_MS);
		expect(live.viewerCount()).toBe(0);
		jest.advanceTimersByTime(6000);
		expect(sessions.isWatched('pia')).toBe(false);
	});

	it('sends the state again only when it changes', () => {
		say({ op: 'watch', session: 'pia' });
		jest.advanceTimersByTime(BROWSER_LIVE_CONSTANTS.TICK_MS * 4);
		frame('ONE');
		jest.advanceTimersByTime(BROWSER_LIVE_CONSTANTS.TICK_MS * 4);
		expect(sent.filter((s) => s.msg.op === 'state')).toHaveLength(1);

		sessions.takeControl('pia');
		jest.advanceTimersByTime(BROWSER_LIVE_CONSTANTS.TICK_MS);
		const states = sent.filter((s) => s.msg.op === 'state');
		expect(states).toHaveLength(2);
		expect(states[1].msg.summary).toMatchObject({ control: 'owner' });
	});

	it('passes an input to the handler and answers with its result, without echoing the text', async () => {
		say({ op: 'input', id: 'i-1', session: 'pia', input: { kind: 'type', text: 'hunter2-real-secret' } });
		await jest.advanceTimersByTimeAsync(1);

		expect(deps.input).toHaveBeenCalledWith('pia', { kind: 'type', text: 'hunter2-real-secret' });
		const result = sent.find((s) => s.msg.op === 'result')!.msg;
		expect(result).toEqual({ ch: 'live', op: 'result', id: 'i-1', ok: true, status: 200 });
		expect(JSON.stringify(sent)).not.toContain('hunter2-real-secret');
	});

	it('reports a refused input with its status, code and message', async () => {
		deps.input.mockResolvedValue({ status: 409, body: { success: false, code: 'not_owner_control', error: 'Take control of this browser first.' } });
		say({ op: 'input', id: 7, session: 'pia', input: { kind: 'back' } });
		await jest.advanceTimersByTimeAsync(1);

		expect(sent.find((s) => s.msg.op === 'result')!.msg).toEqual({
			ch: 'live', op: 'result', id: 7, ok: false, status: 409, code: 'not_owner_control', error: 'Take control of this browser first.',
		});
	});

	it('runs take, release and stop, and refuses anything else', async () => {
		for (const action of ['take', 'release', 'stop']) say({ op: 'control', id: action, session: 'pia', action });
		say({ op: 'control', id: 'bad', session: 'pia', action: 'format-disk' });
		await jest.advanceTimersByTimeAsync(1);

		expect(deps.control.mock.calls).toEqual([['pia', 'take'], ['pia', 'release'], ['pia', 'stop']]);
		expect(sent.find((s) => s.msg.id === 'bad')!.msg).toMatchObject({ ok: false, status: 400 });
	});

	it('answers an action that throws instead of leaving the viewer waiting', async () => {
		deps.input.mockRejectedValue(new Error('bridge exploded'));
		say({ op: 'input', id: 'x', session: 'pia', input: { kind: 'back' } });
		await jest.advanceTimersByTimeAsync(1);
		expect(sent.find((s) => s.msg.op === 'result')!.msg).toMatchObject({ id: 'x', ok: false, status: 500 });
	});

	it('switching the watched session sends the new one from its first frame', () => {
		sessions.noteAction({ agentSession: 'sam', tool: 'navigate' });
		say({ op: 'watch', session: 'pia' });
		frame('PIA-1');
		say({ op: 'watch', session: 'sam' });
		frame('PIA-2');

		expect(frames().map((f) => f.base64)).toEqual(['PIA-1']);
		expect(sent.filter((s) => s.msg.op === 'state').map((s) => s.msg.session)).toEqual(['pia', 'sam']);
	});

	it('serves a limited number of viewers', () => {
		for (let i = 0; i < BROWSER_LIVE_CONSTANTS.MAX_VIEWERS + 3; i++) live.handle(`v-${i}`, { op: 'hello' });
		expect(live.viewerCount()).toBe(BROWSER_LIVE_CONSTANTS.MAX_VIEWERS);
	});
});
