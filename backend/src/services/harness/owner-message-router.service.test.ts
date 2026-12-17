import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { OwnerMessageRouter, type OwnerMessageSiblings } from './owner-message-router.service.js';
import type { MachineChoice } from './machine-routing.utils.js';
import type { SlackIncomingMessage } from '../../types/slack.types.js';
import type { ReloginReplyTarget } from './harness-relogin.service.js';
import { OWNER_MESSAGE_ROUTING_CONSTANTS } from '../../constants.js';

const MINI: MachineChoice = { instanceId: 'mini', name: 'mac-mini.lan', isLocal: false, online: true };
const MBP: MachineChoice = { instanceId: 'mbp', name: 'macbookpro.lan', isLocal: true, online: true };

const msg = (over: Partial<SlackIncomingMessage> = {}): SlackIncomingMessage => ({
	id: 'e1', type: 'message', text: 'add my other account', userId: 'U1', channelId: 'D123', ts: '100.1', teamId: 'T', eventTs: '100.1', source: 'cloud', ...over,
});
const targetOf = (m: SlackIncomingMessage): ReloginReplyTarget => ({ channelId: m.channelId, threadTs: m.threadTs || m.ts, messageTs: m.ts });
const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function setup(over: { machines?: MachineChoice[]; takes?: boolean; root?: string | null; storeFile?: string; codeSent?: number } = {}) {
	const delivered: SlackIncomingMessage[] = [];
	const siblings = {
		hasSiblings: jest.fn(() => true),
		listMachines: jest.fn(async () => over.machines ?? [MBP, MINI]),
		messageOn: jest.fn(async (_id: string, _target: ReloginReplyTarget) => over.takes ?? true),
		passCode: jest.fn(async (_text: string, _target: ReloginReplyTarget, _id?: string) => over.codeSent ?? 1),
	} satisfies OwnerMessageSiblings;
	const notifier = {
		sendToOwner: jest.fn(async (_text: string, _target?: ReloginReplyTarget | null) => undefined),
		sendBlocksToOwner: jest.fn(async (_text: string, _blocks: unknown[], _target?: ReloginReplyTarget | null) => ({ channelId: 'D123', messageTs: '200.1' })),
		updateOwnerMessage: jest.fn(async (_c: string, _ts: string, _text: string) => undefined),
		readThreadRootText: jest.fn(async (_c: string, _ts: string) => over.root ?? null),
	};
	const router = new OwnerMessageRouter({
		siblings: () => siblings,
		notifier,
		deliverLocal: (m) => delivered.push(m),
		...(over.storeFile ? { storeFile: over.storeFile } : {}),
	});
	return { router, siblings, notifier, delivered };
}

const requestIdOf = (notifier: { sendBlocksToOwner: jest.Mock }): string => {
	const blocks = notifier.sendBlocksToOwner.mock.calls[0][1] as Array<{ elements?: Array<{ value?: string }> }>;
	return (JSON.parse(blocks[1].elements![0].value!) as { r: string }).r;
};

describe('OwnerMessageRouter', () => {
	beforeEach(() => jest.useFakeTimers());
	afterEach(() => jest.useRealTimers());

	it('asks which machine a new message is for and hands it to the chosen one', async () => {
		const { router, siblings, notifier, delivered } = setup();
		const m = msg();
		expect(router.intercept(m, targetOf(m))).toBe(true);
		await flush();
		expect(notifier.sendBlocksToOwner).toHaveBeenCalledTimes(1);
		expect(notifier.sendBlocksToOwner.mock.calls[0][0]).toContain('Which machine should get this message?');
		expect(delivered).toHaveLength(0);

		expect(await router.handleMachinePickerChoice({ userId: 'U1', channelId: 'D123', messageTs: '200.1', requestId: requestIdOf(notifier), instanceId: 'mini', cancelled: false })).toBe(true);
		expect(siblings.messageOn).toHaveBeenCalledWith('mini', targetOf(m));
		expect(delivered).toHaveLength(0);
		expect(notifier.updateOwnerMessage).toHaveBeenLastCalledWith('D123', '200.1', 'Sent to `mac-mini.lan`.');
		router.dispose();
	});

	it('gives it to this machine when this machine is chosen, marked so it is not asked again', async () => {
		const { router, siblings, notifier, delivered } = setup();
		const m = msg();
		router.intercept(m, targetOf(m));
		await flush();
		await router.handleMachinePickerChoice({ userId: 'U1', channelId: 'D123', messageTs: '200.1', requestId: requestIdOf(notifier), instanceId: 'mbp', cancelled: false });
		expect(siblings.messageOn).not.toHaveBeenCalled();
		expect(delivered).toEqual([{ ...m, routedDelivery: true }]);
		expect(router.intercept(delivered[0], targetOf(m))).toBe(false);
	});

	it('keeps later replies in the thread with the chosen machine', async () => {
		const { router, siblings, notifier, delivered } = setup();
		const m = msg();
		router.intercept(m, targetOf(m));
		await flush();
		await router.handleMachinePickerChoice({ userId: 'U1', channelId: 'D123', messageTs: '200.1', requestId: requestIdOf(notifier), instanceId: 'mini', cancelled: false });
		const reply = msg({ ts: '300.1', threadTs: '100.1', text: 'and use it first' });
		expect(router.intercept(reply, targetOf(reply))).toBe(true);
		await flush();
		expect(siblings.messageOn).toHaveBeenLastCalledWith('mini', targetOf(reply));
		expect(notifier.sendBlocksToOwner).toHaveBeenCalledTimes(1);
		expect(delivered).toHaveLength(0);
	});

	it('takes the machine name typed in the thread instead of a click, and cancel drops the message', async () => {
		const a = setup();
		const m = msg();
		a.router.intercept(m, targetOf(m));
		await flush();
		const typed = msg({ ts: '150.1', threadTs: '100.1', text: 'mac-mini' });
		expect(a.router.intercept(typed, targetOf(typed))).toBe(true);
		await flush();
		expect(a.siblings.messageOn).toHaveBeenCalledWith('mini', targetOf(m));

		const b = setup();
		b.router.intercept(m, targetOf(m));
		await flush();
		await b.router.handleMachinePickerChoice({ userId: 'U1', channelId: 'D123', messageTs: '200.1', requestId: requestIdOf(b.notifier), cancelled: true });
		jest.advanceTimersByTime(OWNER_MESSAGE_ROUTING_CONSTANTS.PICK_WAIT_MS + 1);
		await flush();
		expect(b.delivered).toHaveLength(0);
		expect(b.siblings.messageOn).not.toHaveBeenCalled();
	});

	it('skips the question when the message names a machine', async () => {
		const { router, siblings, notifier } = setup();
		const m = msg({ text: '在 mac-mini.lan 上添加我另一个账号' });
		router.intercept(m, targetOf(m));
		await flush();
		expect(notifier.sendBlocksToOwner).not.toHaveBeenCalled();
		expect(siblings.messageOn).toHaveBeenCalledWith('mini', targetOf(m));
	});

	it('this machine takes it when nobody chooses in time', async () => {
		const { router, notifier, delivered } = setup();
		const m = msg();
		router.intercept(m, targetOf(m));
		await flush();
		jest.advanceTimersByTime(OWNER_MESSAGE_ROUTING_CONSTANTS.PICK_WAIT_MS + 1);
		await flush();
		expect(delivered).toHaveLength(1);
		expect(notifier.updateOwnerMessage).toHaveBeenLastCalledWith('D123', '200.1', 'No machine was chosen, so `macbookpro.lan` took it.');
	});

	it('this machine takes it, and says so, when the chosen machine does not confirm', async () => {
		const { router, notifier, delivered } = setup({ takes: false });
		const m = msg();
		router.intercept(m, targetOf(m));
		await flush();
		await router.handleMachinePickerChoice({ userId: 'U1', channelId: 'D123', messageTs: '200.1', requestId: requestIdOf(notifier), instanceId: 'mini', cancelled: false });
		expect(delivered).toHaveLength(1);
		expect(notifier.updateOwnerMessage.mock.calls.at(-1)?.[2]).toContain('did not take it');
	});

	it('passes a login code to the machine the thread\'s sign-in notice names, never to an orchestrator', async () => {
		const { router, siblings, delivered } = setup({ root: 'Sign in to Claude Code for account work on mac-mini.lan' });
		const code = msg({ ts: '300.1', threadTs: '250.1', text: 'abcDEF0123456789abcDEF#state' });
		expect(router.intercept(code, targetOf(code))).toBe(true);
		await flush();
		expect(siblings.passCode).toHaveBeenCalledWith(code.text, targetOf(code), 'mini');
		expect(siblings.messageOn).not.toHaveBeenCalled();
		expect(delivered).toHaveLength(0);
	});

	it('sends an ordinary reply under another machine\'s notice to that machine, and an unknown thread here', async () => {
		const a = setup({ root: 'Crewly was updated (machine: mac-mini.lan)' });
		const reply = msg({ ts: '300.1', threadTs: '250.1', text: 'what changed?' });
		a.router.intercept(reply, targetOf(reply));
		await flush();
		expect(a.siblings.messageOn).toHaveBeenCalledWith('mini', targetOf(reply));

		const b = setup({ root: 'an older conversation' });
		b.router.intercept(reply, targetOf(reply));
		await flush();
		expect(b.delivered).toHaveLength(1);
		expect(b.notifier.sendBlocksToOwner).not.toHaveBeenCalled();
	});

	it('leaves alone what is not the shared DM, has files, or has only one machine', async () => {
		const { router, siblings } = setup();
		const socket = msg({ source: 'socket' });
		expect(router.intercept(socket, targetOf(socket))).toBe(false);
		const files = msg({ hasFiles: true });
		expect(router.intercept(files, targetOf(files))).toBe(false);
		const botDm = msg();
		expect(router.intercept(botDm, { ...targetOf(botDm), agentSession: 'crewly-orc' })).toBe(false);
		siblings.hasSiblings.mockReturnValue(false);
		expect(router.intercept(msg(), targetOf(msg()))).toBe(false);

		const one = setup({ machines: [MBP] });
		one.router.intercept(msg(), targetOf(msg()));
		await flush();
		expect(one.delivered).toHaveLength(1);
		expect(one.notifier.sendBlocksToOwner).not.toHaveBeenCalled();
	});

	it('remembers a thread\'s machine across a restart', async () => {
		jest.useRealTimers();
		const storeFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'omr-')), 'runtime', 'routes.json');
		const a = setup({ storeFile });
		const m = msg({ text: 'check the build on mac-mini.lan' });
		a.router.intercept(m, targetOf(m));
		await new Promise((r) => setImmediate(r));
		const b = setup({ storeFile });
		const reply = msg({ ts: '300.1', threadTs: '100.1', text: 'thanks' });
		b.router.intercept(reply, targetOf(reply));
		await new Promise((r) => setImmediate(r));
		expect(b.siblings.messageOn).toHaveBeenCalledWith('mini', targetOf(reply));
		expect(b.notifier.readThreadRootText).not.toHaveBeenCalled();
	});
});
