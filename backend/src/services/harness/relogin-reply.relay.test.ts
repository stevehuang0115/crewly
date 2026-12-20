import { createReloginSiblingRelay, parseReloginWire, receiveReloginWire, type ReloginRelayDeps, type ReloginWireMessage } from './relogin-reply.relay.js';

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
function make(overrides: Partial<ReloginRelayDeps> = {}) {
	const sent: Array<{ queueId: string; message: ReloginWireMessage }> = [];
	const deps: ReloginRelayDeps = {
		selfId: async () => 'mbp',
		accountInstances: async () =>
			new Map([
				['mbp', 'q-mbp'],
				['mini', 'q-mini'],
				['win', 'q-win'],
			]),
		hasOtherMachines: () => true,
		send: jest.fn(async (queueId: string, message: ReloginWireMessage) => {
			sent.push({ queueId, message });
		}),
		ackWaitMs: 30,
		logger: { info: jest.fn(), warn: jest.fn() },
		...overrides,
	};
	return { deps, sent };
}

const POINTER = { channel: 'D12', ts: '5.1' };
const HERE = { channelId: 'D12', threadTs: '5.1', messageTs: '5.1' };

/**
 * A relogin service stand-in with a sign-in open.
 *
 * @param overrides - Field overrides
 * @returns The stand-in
 */
function service(overrides: Record<string, unknown> = {}) {
	return { handleSiblingLogin: jest.fn().mockReturnValue(true), handleSiblingCode: jest.fn(), hasOpenSignIn: () => true, noteUncheckedReply: jest.fn(), ...overrides };
}

/**
 * A reader that finds the owner's words in Slack.
 *
 * @param text - What Slack holds
 * @returns The stand-in
 */
function slack(text = 'login') {
	return { read: jest.fn(async () => ({ status: 'ok' as const, text, ts: '5.1', inThread: false, target: HERE, userId: 'U1' })), shouldNote: () => true };
}

describe('parseReloginWire', () => {
	it('reads a pointer and nothing the sender says about its content', () => {
		const wire = { v: 2, kind: 'code', id: 'a', pointer: POINTER, text: 'forged', target: { channelId: 'DXX' }, fromInstanceId: 'mbp' };
		expect(parseReloginWire(wire)).toEqual({ v: 2, kind: 'code', id: 'a', pointer: POINTER, fromInstanceId: 'mbp' });
		expect(parseReloginWire({ v: 2, kind: 'ack', id: 'a', fromInstanceId: 'mini' })).toEqual({ v: 2, kind: 'ack', id: 'a', fromInstanceId: 'mini' });
	});

	it.each([
		null,
		'text',
		{ v: 1, kind: 'code', id: 'a', text: 'abc123#state', target: { channelId: 'D12' }, fromInstanceId: 'mini' },
		{ v: 2, kind: 'ack', id: '', fromInstanceId: 'mini' },
		{ v: 2, kind: 'ack', id: 'a' },
		{ v: 2, kind: 'ask', id: 'a', harnessId: null, fromInstanceId: 'mbp' },
		{ v: 2, kind: 'ask', id: 'a', pointer: { channel: 'C1', ts: '5.1' }, fromInstanceId: 'mbp' },
		{ v: 2, kind: 'other', id: 'a', pointer: POINTER, fromInstanceId: 'mbp' },
	])('rejects %j', (payload) => {
		expect(parseReloginWire(payload)).toBeNull();
	});
});

describe('createReloginSiblingRelay', () => {
	it('asks every other machine with a pointer and resolves true when one confirms', async () => {
		const { deps, sent } = make();
		const { relay, acked } = createReloginSiblingRelay(deps);

		const asking = relay.ask(null, HERE);
		await new Promise((resolve) => setImmediate(resolve));
		expect(sent.map((s) => s.queueId)).toEqual(['q-mini', 'q-win']);
		expect(sent[0].message).toEqual({ v: 2, kind: 'ask', id: expect.any(String), pointer: POINTER, fromInstanceId: 'mbp' });
		acked(sent[0].message.id);

		await expect(asking).resolves.toBe(true);
	});

	it('resolves false when nobody confirms, there is nobody, or there is no message to point at', async () => {
		const quiet = make();
		await expect(createReloginSiblingRelay(quiet.deps).relay.ask('codex-cli', HERE)).resolves.toBe(false);

		const alone = make({ accountInstances: async () => new Map([['mbp', 'q-mbp']]) });
		await expect(createReloginSiblingRelay(alone.deps).relay.ask(null, HERE)).resolves.toBe(false);

		const nothing = make();
		await expect(createReloginSiblingRelay(nothing.deps).relay.ask(null, null)).resolves.toBe(false);
		expect(await createReloginSiblingRelay(nothing.deps).relay.passCode('abc', { channelId: 'D12' })).toBe(0);
		expect(nothing.sent).toHaveLength(0);
	});

	it('never sends the code text', async () => {
		const { deps, sent } = make();
		expect(await createReloginSiblingRelay(deps).relay.passCode('abc123#state', HERE)).toBe(2);
		expect(JSON.stringify(sent)).not.toContain('abc123');
		expect(sent[0].message).toMatchObject({ kind: 'code', pointer: POINTER });
	});
});

describe('receiveReloginWire', () => {
	const ask = { v: 2, kind: 'ask', id: 'r1', pointer: POINTER, fromInstanceId: 'mini' };
	const code = { ...ask, kind: 'code', id: 'c1' };

	it('starts the sign-in from what Slack says and confirms to the sender\'s queue', async () => {
		const { deps, sent } = make();
		const relogin = service();
		const reader = slack('login');

		await expect(receiveReloginWire(ask, relogin, { acked: jest.fn() }, deps, reader)).resolves.toBe('taken');
		expect(reader.read).toHaveBeenCalledWith(POINTER);
		expect(relogin.handleSiblingLogin).toHaveBeenCalledWith('login', HERE);
		expect(sent).toEqual([{ queueId: 'q-mini', message: { v: 2, kind: 'ack', id: 'r1', fromInstanceId: 'mbp' } }]);
	});

	it('does not read Slack when no sign-in is open', async () => {
		const { deps, sent } = make();
		const reader = slack();
		const relogin = service({ hasOpenSignIn: () => false });

		await expect(receiveReloginWire(ask, relogin, { acked: jest.fn() }, deps, reader)).resolves.toBe('nothing_signed_out');
		await expect(receiveReloginWire(code, relogin, { acked: jest.fn() }, deps, reader)).resolves.toBe('code_not_mine');
		expect(reader.read).not.toHaveBeenCalled();
		expect(sent).toHaveLength(0);
	});

	it('types the code read from Slack', async () => {
		const { deps } = make();
		const relogin = service({ handleSiblingCode: jest.fn().mockReturnValueOnce(true).mockReturnValueOnce(false) });

		await expect(receiveReloginWire(code, relogin, { acked: jest.fn() }, deps, slack('abc123#state'))).resolves.toBe('code_typed');
		await expect(receiveReloginWire(code, relogin, { acked: jest.fn() }, deps, slack('abc123#state'))).resolves.toBe('code_not_mine');
		expect(relogin.handleSiblingCode).toHaveBeenCalledWith('abc123#state', HERE);
	});

	it('does nothing for a message Slack does not confirm, and says so when it cannot read', async () => {
		const { deps, sent } = make();
		const relogin = service();
		const refused = { read: jest.fn(async () => ({ status: 'refused' as const })), shouldNote: () => true };
		const unreadable = { read: jest.fn(async () => ({ status: 'unreadable' as const })), shouldNote: () => true };

		await expect(receiveReloginWire(ask, relogin, { acked: jest.fn() }, deps, refused)).resolves.toBe('refused');
		expect(relogin.noteUncheckedReply).not.toHaveBeenCalled();
		await expect(receiveReloginWire(code, relogin, { acked: jest.fn() }, deps, unreadable)).resolves.toBe('unreadable');
		expect(relogin.noteUncheckedReply).toHaveBeenCalledTimes(1);
		expect(relogin.handleSiblingLogin).not.toHaveBeenCalled();
		expect(relogin.handleSiblingCode).not.toHaveBeenCalled();
		expect(sent).toHaveLength(0);
	});

	it('ignores its own message, a stranger\'s, and garbage; feeds a confirmation to the waiting ask', async () => {
		const { deps } = make();
		const relogin = service();
		const acked = jest.fn();
		const reader = slack();

		await expect(receiveReloginWire({ ...ask, fromInstanceId: 'mbp' }, relogin, { acked }, deps, reader)).resolves.toBe('ignored');
		await expect(receiveReloginWire({ ...ask, fromInstanceId: 'someone-else' }, relogin, { acked }, deps, reader)).resolves.toBe('ignored');
		await expect(receiveReloginWire({ nope: true }, relogin, { acked }, deps, reader)).resolves.toBe('ignored');
		expect(reader.read).not.toHaveBeenCalled();

		await expect(receiveReloginWire({ v: 2, kind: 'ack', id: 'r9', fromInstanceId: 'win' }, relogin, { acked }, deps, reader)).resolves.toBe('ack');
		expect(acked).toHaveBeenCalledWith('r9');
	});

	it('routes directed installOn and askOn to the single target machine and executes even without an open sign-in', async () => {
		const sent: Array<{ q: string; msg: ReloginWireMessage }> = [];
		const deps = {
			selfId: async () => 'air',
			selfName: () => 'iriss-air.lan',
			accountInstances: async () => new Map([['air', 'q-air'], ['win', 'q-win'], ['mini', 'q-mini']]),
			listDevices: () => [
				{ deviceId: 'air', deviceName: 'iriss-air.lan', status: 'online', isLocal: true },
				{ deviceId: 'win', deviceName: 'DESKTOP-RIG1SOO', status: 'online', isLocal: false },
				{ deviceId: 'mini', deviceName: 'Steves-Mac-Mini.local', status: 'online', isLocal: false },
			],
			hasOtherMachines: () => true,
			send: async (q: string, msg: ReloginWireMessage) => {
				sent.push({ q, msg });
			},
			ackWaitMs: 50,
		};

		const handle = createReloginSiblingRelay(deps);
		const machines = await handle.relay.listMachines!();
		expect(machines.map((m) => m.name)).toEqual(['iriss-air.lan', 'DESKTOP-RIG1SOO', 'Steves-Mac-Mini.local']);

		// Directed installOn sends ONLY to q-win (never q-mini)
		const installPromise = handle.relay.installOn!('win', 'antigravity-cli', { channelId: 'D01MASTER', threadTs: '10.1', messageTs: '10.2' });
		await new Promise((r) => setImmediate(r));
		expect(sent).toHaveLength(1);
		expect(sent[0].q).toBe('q-win');
		expect(sent[0].msg).toMatchObject({ kind: 'install', harnessId: 'antigravity-cli', targetInstanceId: 'win' });

		// Receiving side on `win` accepts even though hasOpenSignIn() is false
		const winSent: ReloginWireMessage[] = [];
		const winDeps = {
			...deps,
			selfId: async () => 'win',
			send: async (_q: string, msg: ReloginWireMessage) => {
				winSent.push(msg);
				if (msg.kind === 'ack') handle.acked(msg.id);
			},
		};
		const winRelogin = {
			hasOpenSignIn: () => false,
			handleSiblingLogin: jest.fn(() => false),
			handleSiblingCode: jest.fn(() => false),
			handleSiblingInstall: jest.fn(() => true),
			handleDirectedSiblingLogin: jest.fn(() => true),
			noteUncheckedReply: jest.fn(),
		};
		const reader = slack('install antigravity');
		// Non-target machine (`mini`) ignores directed message
		await expect(receiveReloginWire(sent[0].msg, winRelogin, { acked: jest.fn() }, { ...deps, selfId: async () => 'mini' }, reader)).resolves.toBe('ignored');
		// Target machine (`win`) takes it and sends ack
		await expect(receiveReloginWire(sent[0].msg, winRelogin, { acked: jest.fn() }, winDeps, reader)).resolves.toBe('taken');
		expect(winRelogin.handleSiblingInstall).toHaveBeenCalledWith('antigravity-cli', expect.objectContaining({ channelId: 'D12' }));
		expect(await installPromise).toBe(true);
		expect(winSent[0]).toMatchObject({ kind: 'ack', fromInstanceId: 'win' });
	});

	describe('an ordinary owner message for one machine', () => {
		it('is sent to that machine only and waits for its confirmation', async () => {
			const { deps, sent } = make();
			const handle = createReloginSiblingRelay(deps);
			const taking = handle.relay.messageOn!('mini', HERE);
			await new Promise((r) => setImmediate(r));
			expect(sent).toHaveLength(1);
			expect(sent[0].queueId).toBe('q-mini');
			expect(sent[0].message).toMatchObject({ kind: 'message', pointer: POINTER, fromInstanceId: 'mbp', targetInstanceId: 'mini' });
			expect(JSON.stringify(sent[0].message)).not.toContain('text');
			handle.acked(sent[0].message.id);
			await expect(taking).resolves.toBe(true);
			// No confirmation (offline, or a version that does not know the kind): not taken.
			await expect(createReloginSiblingRelay(make().deps).relay.messageOn!('mini', HERE)).resolves.toBe(false);
		});

		it('is read from Slack by the target, given to its orchestrator and confirmed', async () => {
			const deliverOwnerMessage = jest.fn(() => true);
			const { deps, sent } = make({ selfId: async () => 'mini', deliverOwnerMessage });
			const wire = { v: 2, kind: 'message', id: 'm1', pointer: POINTER, fromInstanceId: 'mbp', targetInstanceId: 'mini' };
			await expect(receiveReloginWire(wire, service({ hasOpenSignIn: () => false }), { acked: jest.fn() }, deps, slack('add my other account'))).resolves.toBe('message_delivered');
			expect(deliverOwnerMessage).toHaveBeenCalledWith({ channelId: 'D12', ts: '5.1', text: 'add my other account', userId: 'U1' });
			expect(sent).toEqual([{ queueId: 'q-mbp', message: { v: 2, kind: 'ack', id: 'm1', fromInstanceId: 'mini' } }]);
		});

		it('is not taken by another machine, when undirected, or when Slack does not show the owner wrote it', async () => {
			const deliverOwnerMessage = jest.fn(() => true);
			const { deps, sent } = make({ selfId: async () => 'win', deliverOwnerMessage });
			const wire = { v: 2, kind: 'message', id: 'm1', pointer: POINTER, fromInstanceId: 'mbp', targetInstanceId: 'mini' };
			await expect(receiveReloginWire(wire, service(), { acked: jest.fn() }, deps, slack())).resolves.toBe('ignored');
			expect(parseReloginWire({ ...wire, targetInstanceId: undefined })).toBeNull();
			expect(parseReloginWire({ ...wire, pointer: { ...POINTER, botDm: true } })).toBeNull();
			const refused = { read: jest.fn(async () => ({ status: 'refused' as const })), shouldNote: () => true };
			await expect(receiveReloginWire({ ...wire, targetInstanceId: 'win' }, service(), { acked: jest.fn() }, deps, refused)).resolves.toBe('refused');
			expect(deliverOwnerMessage).not.toHaveBeenCalled();
			expect(sent).toHaveLength(0);
		});
	});
});
