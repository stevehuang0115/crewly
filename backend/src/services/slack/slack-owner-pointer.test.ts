import { OwnerMessagePointerReader, parseOwnerPointer, pointerOf, type OwnerPointerDeps } from './slack-owner-pointer.js';

jest.mock('../core/logger.service.js', () => ({
	LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }) },
}));

const NOW = 1_800_000_000_000;
const ts = (agoSeconds: number): string => `${NOW / 1000 - agoSeconds}.000100`;

/**
 * A reader over a fake Slack holding the given messages.
 *
 * @param messages - What conversations.replies returns
 * @param overrides - Dependency overrides
 * @returns Reader and the fetch mock
 */
function make(messages: Array<Record<string, string>> | null, overrides: Partial<OwnerPointerDeps> = {}) {
	const fetchImpl = jest.fn(async () => ({ json: async () => (messages ? { ok: true, messages } : { ok: false, error: 'channel_not_found' }) }));
	const clock = { at: NOW };
	const reader = new OwnerMessagePointerReader({
		tokens: async () => ['xoxb-a'],
		isOwner: (id) => id === 'U_OWNER',
		fetchImpl: fetchImpl as unknown as typeof fetch,
		now: () => clock.at,
		...overrides,
	});
	return { reader, fetchImpl, clock };
}

describe('parseOwnerPointer / pointerOf', () => {
	it('accepts a DM message and nothing else', () => {
		expect(parseOwnerPointer({ channel: 'D123', ts: '5.1' })).toEqual({ channel: 'D123', ts: '5.1' });
		expect(parseOwnerPointer({ channel: 'D123', ts: '5.2', threadTs: '5.1' })).toEqual({ channel: 'D123', ts: '5.2', threadTs: '5.1' });
		for (const bad of [null, { channel: 'C123', ts: '5.1' }, { channel: 'D123', ts: 'x' }, { channel: 'D123', ts: '5.1', threadTs: 'x' }]) {
			expect(parseOwnerPointer(bad)).toBeNull();
		}
	});

	it('points at an inbound message, not at another agent\'s own DM', () => {
		expect(pointerOf({ channelId: 'D123', threadTs: '5.1', messageTs: '5.1' })).toEqual({ channel: 'D123', ts: '5.1' });
		expect(pointerOf({ channelId: 'D123', messageTs: '5.1', agentSession: 'crewly-orc' })).toEqual({ channel: 'D123', ts: '5.1', botDm: true });
		expect(pointerOf({ channelId: 'D123', messageTs: '5.1', agentSession: 'team-sam' })).toBeNull();
		expect(pointerOf({ channelId: 'D123' })).toBeNull();
		expect(pointerOf(null)).toBeNull();
	});
});

describe('OwnerMessagePointerReader', () => {
	const at = ts(30);

	it('returns Slack\'s own text and thread for the owner\'s recent message', async () => {
		const root = ts(90);
		const { reader, fetchImpl } = make([{ ts: root, user: 'U_BOT', bot_id: 'B1' }, { ts: at, thread_ts: root, user: 'U_OWNER', text: ' accept bypass ' }]);
		expect(await reader.read({ channel: 'D12', ts: at, threadTs: root })).toEqual({
			status: 'ok',
			text: 'accept bypass',
			ts: at,
			inThread: true,
			target: { channelId: 'D12', threadTs: root, messageTs: at },
			userId: 'U_OWNER',
		});
		expect(String((fetchImpl.mock.calls[0] as unknown[])[0])).toContain(`ts=${root}`);
	});

	it('gives no reply target for the orc bot\'s own DM', async () => {
		const { reader } = make([{ ts: at, user: 'U_OWNER', text: 'login' }]);
		expect(await reader.read({ channel: 'D12', ts: at, botDm: true })).toMatchObject({ status: 'ok', target: null });
	});

	it.each([
		['someone else', { user: 'U_MATE', text: 'login' }],
		['a bot', { user: 'U_OWNER', bot_id: 'B1', text: 'login' }],
		['an app posting as the owner', { user: 'U_OWNER', app_id: 'A1', text: 'login' }],
		['an edited or system message', { user: 'U_OWNER', subtype: 'bot_message', text: 'login' }],
		['no words', { user: 'U_OWNER', text: ' ' }],
		['a different thread', { user: 'U_OWNER', text: 'login', thread_ts: '1.1' }],
	])('refuses %s', async (_name, message) => {
		const { reader } = make([{ ts: at, ...message } as Record<string, string>]);
		expect(await reader.read({ channel: 'D12', ts: at })).toEqual({ status: 'refused' });
	});

	it('refuses an old message without reading Slack, a repeated one, and one Slack does not have', async () => {
		const { reader, fetchImpl } = make([{ ts: at, user: 'U_OWNER', text: 'login' }]);
		expect(await reader.read({ channel: 'D12', ts: ts(3600) })).toEqual({ status: 'refused' });
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(await reader.read({ channel: 'D12', ts: ts(31) })).toEqual({ status: 'refused' });
		expect((await reader.read({ channel: 'D12', ts: at })).status).toBe('ok');
		expect(await reader.read({ channel: 'D12', ts: at })).toEqual({ status: 'refused' });
	});

	it('says unreadable, allows a later try, and limits reads per minute', async () => {
		const { reader, fetchImpl } = make(null);
		for (let i = 0; i < 25; i++) expect(await reader.read({ channel: 'D12', ts: at })).toEqual({ status: 'unreadable' });
		expect(fetchImpl).toHaveBeenCalledTimes(20);
	});

	it('notes at most once per cooldown', () => {
		const { reader, clock } = make([]);
		expect([reader.shouldNote(), reader.shouldNote()]).toEqual([true, false]);
		clock.at += 11 * 60_000;
		expect(reader.shouldNote()).toBe(true);
	});
});
