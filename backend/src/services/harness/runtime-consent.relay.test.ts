import { createConsentSiblingRelay, parseConsentWire, receiveConsentWire, type ConsentRelayDeps, type ConsentWireMessage } from './runtime-consent.relay.js';

jest.mock('../core/logger.service.js', () => ({
	LoggerService: {
		getInstance: () => ({
			createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
		}),
	},
}));

/**
 * Relay dependencies for a three-machine account, seen from the MacBook.
 *
 * @param overrides - Field overrides
 * @returns Deps and what was sent
 */
function make(overrides: Partial<ConsentRelayDeps> = {}) {
	const sent: Array<{ queueId: string; message: ConsentWireMessage }> = [];
	const deps: ConsentRelayDeps = {
		selfId: async () => 'mbp',
		accountInstances: async () =>
			new Map([
				['mbp', 'q-mbp'],
				['air', 'q-air'],
				['win', 'q-win'],
			]),
		hasOtherMachines: () => true,
		send: jest.fn(async (queueId: string, message: ConsentWireMessage) => {
			sent.push({ queueId, message });
		}),
		logger: { info: jest.fn(), warn: jest.fn() },
		...overrides,
	};
	return { deps, sent };
}

const POINTER = { channel: 'D12', ts: '5000.2', threadTs: '5000.1' };
const HERE = { channelId: 'D12', threadTs: '5000.1', messageTs: '5000.2' };

/**
 * A consent service stand-in with a question asked at 5000s.
 *
 * @param overrides - Field overrides
 * @returns The stand-in
 */
function service(overrides: Record<string, unknown> = {}) {
	return { handleSiblingReply: jest.fn(() => true), handleSiblingAck: jest.fn(), askedAt: () => 5_000_000 as number | null, noteUncheckedReply: jest.fn(), ...overrides };
}

/**
 * A reader that finds the owner's words in Slack.
 *
 * @param text - What Slack holds
 * @param ts - Its timestamp
 * @returns The stand-in
 */
function slack(text = 'accept bypass', ts = '5000.2') {
	return { read: jest.fn(async () => ({ status: 'ok' as const, text, ts, inThread: true, target: HERE, userId: 'U1' })), shouldNote: () => true };
}

describe('parseConsentWire', () => {
	it('reads a pointer and nothing the sender says about the answer', () => {
		const wire = { v: 2, kind: 'reply', id: 'a', pointer: POINTER, reply: 'accept', target: { channelId: 'DXX' }, fromInstanceId: 'mbp' };
		expect(parseConsentWire(wire)).toEqual({ v: 2, kind: 'reply', id: 'a', pointer: POINTER, fromInstanceId: 'mbp' });
		expect(parseConsentWire({ v: 2, kind: 'ack', id: 'a', fromInstanceId: 'win' })).toEqual({ v: 2, kind: 'ack', id: 'a', fromInstanceId: 'win' });
	});

	it.each([
		null,
		'text',
		{ v: 1, kind: 'reply', id: 'a', reply: 'accept', target: null, fromInstanceId: 'win' },
		{ v: 2, kind: 'ack', fromInstanceId: 'win' },
		{ v: 2, kind: 'ack', id: 'a' },
		{ v: 2, kind: 'reply', id: 'a', reply: 'accept', fromInstanceId: 'win' },
		{ v: 2, kind: 'other', id: 'a', pointer: POINTER, fromInstanceId: 'win' },
	])('rejects %j', (payload) => {
		expect(parseConsentWire(payload)).toBeNull();
	});
});

describe('createConsentSiblingRelay', () => {
	it('sends only the pointer to every other machine of the account', async () => {
		const { deps, sent } = make();
		const relay = createConsentSiblingRelay(deps);
		expect(relay.hasSiblings()).toBe(true);
		expect(await relay.forward({ id: 'f1', reply: 'accept', target: HERE, inThread: true })).toBe(2);
		expect(sent.map((s) => s.queueId)).toEqual(['q-air', 'q-win']);
		expect(sent[0].message).toEqual({ v: 2, kind: 'reply', id: 'f1', pointer: POINTER, fromInstanceId: 'mbp' });
	});

	it('counts only the machines it reached, and sends nothing without a message to point at', async () => {
		const { deps } = make({
			send: jest.fn(async (queueId: string) => {
				if (queueId === 'q-air') throw new Error('offline');
			}),
		});
		expect(await createConsentSiblingRelay(deps).forward({ id: 'f1', reply: 'accept', target: HERE, inThread: false })).toBe(1);
		expect(await createConsentSiblingRelay(deps).forward({ id: 'f1', reply: 'accept', target: null, inThread: false })).toBe(0);
	});
});

describe('receiveConsentWire', () => {
	const wire = { v: 2, kind: 'reply', id: 'f1', pointer: POINTER, fromInstanceId: 'win' };

	it('applies the answer Slack holds and confirms to the sender', async () => {
		const { deps, sent } = make();
		const consent = service();
		expect(await receiveConsentWire(wire, consent, deps, slack('decline bypass'))).toBe('taken');
		expect(consent.handleSiblingReply).toHaveBeenCalledWith('decline', HERE, true);
		expect(sent).toEqual([{ queueId: 'q-win', message: { v: 2, kind: 'ack', id: 'f1', fromInstanceId: 'mbp' } }]);
	});

	it('does not read Slack when it asked nothing, and stays silent when the answer is not for it', async () => {
		const { deps, sent } = make();
		const reader = slack();
		expect(await receiveConsentWire(wire, service({ askedAt: () => null }), deps, reader)).toBe('not_waiting');
		expect(reader.read).not.toHaveBeenCalled();
		expect(await receiveConsentWire(wire, service({ handleSiblingReply: jest.fn(() => false) }), deps, slack())).toBe('not_waiting');
		expect(sent).toHaveLength(0);
	});

	it('refuses words that are not an answer, an answer older than the question, and an unconfirmed message', async () => {
		const { deps, sent } = make();
		const consent = service();
		expect(await receiveConsentWire(wire, consent, deps, slack('hello'))).toBe('refused');
		expect(await receiveConsentWire(wire, consent, deps, slack('accept bypass', '4000.1'))).toBe('refused');
		expect(await receiveConsentWire(wire, consent, deps, { read: async () => ({ status: 'refused' as const }), shouldNote: () => true })).toBe('refused');
		expect(consent.noteUncheckedReply).not.toHaveBeenCalled();
		expect(await receiveConsentWire(wire, consent, deps, { read: async () => ({ status: 'unreadable' as const }), shouldNote: () => true })).toBe('unreadable');
		expect(consent.noteUncheckedReply).toHaveBeenCalledTimes(1);
		expect(consent.handleSiblingReply).not.toHaveBeenCalled();
		expect(sent).toHaveLength(0);
	});

	it('passes a confirmation to the consent service', async () => {
		const { deps } = make();
		const consent = service();
		expect(await receiveConsentWire({ v: 2, kind: 'ack', id: 'f1', fromInstanceId: 'win' }, consent, deps, slack())).toBe('ack');
		expect(consent.handleSiblingAck).toHaveBeenCalledWith('f1');
	});

	it('ignores a machine outside the account, its own echo and junk', async () => {
		const { deps, sent } = make();
		const consent = service();
		expect(await receiveConsentWire({ ...wire, fromInstanceId: 'stranger' }, consent, deps, slack())).toBe('ignored');
		expect(await receiveConsentWire({ ...wire, fromInstanceId: 'mbp' }, consent, deps, slack())).toBe('ignored');
		expect(await receiveConsentWire({ nope: true }, consent, deps, slack())).toBe('ignored');
		expect(consent.handleSiblingReply).not.toHaveBeenCalled();
		expect(sent).toHaveLength(0);
	});

	it('still counts as taken when the confirmation cannot be sent', async () => {
		const { deps } = make({
			send: async () => {
				throw new Error('cloud down');
			},
		});
		expect(await receiveConsentWire(wire, service(), deps, slack())).toBe('taken');
	});
});
