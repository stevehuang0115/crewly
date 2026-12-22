import type { OwnerDecision } from '../../types/decision.types.js';
import type { PrebuiltAsk } from '../decisions/decision.service.js';
import type { ComponentLogger } from '../core/logger.service.js';
import { PermissionAskService, type PermissionAnswer, type PermissionAskInput } from './permission-ask.service.js';

const PERMISSION_SCREEN = ['Bash command', '  git push origin main', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel'].join('\n');
const MENU_SCREEN = ['Which database?', '❯ 1. Postgres', '  2. SQLite', '', 'Enter to select · Esc to cancel'].join('\n');
const IDLE_SCREEN = ['Done.', '', '> '].join('\n');

const tick = (ms = 0): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A service with fake collaborators. */
function harness(over: { decisions?: boolean; askFails?: boolean } = {}) {
	const asked: PrebuiltAsk[] = [];
	const open = new Map<string, OwnerDecision>();
	const cancelled: Array<{ id: string; note?: string }> = [];
	const grants: Array<{ session: string; tool: string; rule: string }> = [];
	const keys: Array<{ session: string; key: string }> = [];
	const state = { screen: PERMISSION_SCREEN as string | null };
	const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as ComponentLogger;
	let n = 0;
	// eslint-disable-next-line prefer-const
	let service: PermissionAskService;
	const decisions = {
		askPrebuilt: async (ask: PrebuiltAsk): Promise<OwnerDecision> => {
			if (over.askFails) throw new Error('The owner skipped this question');
			asked.push(ask);
			const d = { ...ask, id: `D-${++n}`, deadline: ask.deadline.toISOString(), requestedBy: ask.asker, status: 'open', createdAt: '', updatedAt: '' } as unknown as OwnerDecision;
			open.set(d.id, d);
			return d;
		},
		cancelWhere: async (filter: (d: OwnerDecision) => boolean, note?: string): Promise<number> => {
			const hit = [...open.values()].filter(filter);
			for (const d of hit) {
				open.delete(d.id);
				cancelled.push({ id: d.id, ...(note ? { note } : {}) });
				await service.onSettled({ ...d, status: 'cancelled' });
			}
			return hit.length;
		},
	};
	service = new PermissionAskService({
		decisions: () => (over.decisions === false ? null : decisions),
		grants: {
			covers: async (session, tool, input) => grants.some((g) => g.session === session && g.tool === tool && typeof input.command === 'string' && input.command.startsWith(g.rule)),
			add: async (session, tool, rule) => {
				grants.push({ session, tool, rule });
				return { tool, rule, grantedAt: '' };
			},
		},
		captureScreen: () => state.screen,
		sendKey: async (session, key) => {
			keys.push({ session, key });
		},
		agentNameOf: async () => 'Vera',
		now: () => Date.parse('2026-12-22T10:00:00Z'),
		logger,
	});
	/** Settle the newest (or given) card the way the decision service would. */
	const settle = (patch: Partial<OwnerDecision>, id?: string): Promise<string | null> => {
		const d = id ? open.get(id) : [...open.values()].pop();
		if (!d) throw new Error('no open card');
		open.delete(d.id);
		return service.onSettled({ ...d, status: 'resolved', ...patch });
	};
	return { service, asked, open, cancelled, grants, keys, state, settle, logger };
}

const push = (over: Partial<PermissionAskInput> = {}): PermissionAskInput => ({
	agentSession: 'dev-vera',
	kind: 'permission',
	toolName: 'Bash',
	toolInput: { command: 'git push origin main' },
	...over,
});

const question = (over: Partial<PermissionAskInput> = {}): PermissionAskInput => ({
	agentSession: 'dev-vera',
	kind: 'question',
	toolName: 'AskUserQuestion',
	toolInput: { questions: [{ question: 'Which database?', header: 'DB', options: [{ label: 'Postgres', description: 'the usual' }, { label: 'SQLite' }] }] },
	...over,
});

describe('PermissionAskService — permission', () => {
	it('asks with a card and allows when the owner says Allow once', async () => {
		const h = harness();
		const pending = h.service.ask(push());
		await tick();
		expect(h.asked).toHaveLength(1);
		const card = h.asked[0];
		expect(card.kind).toBe('tool_permission');
		expect(card.asker).toBe('dev-vera');
		expect(card.title).toBe('Vera is waiting for your OK');
		expect(card.question).toBe('Vera wants to push code: git push origin main');
		expect(card.options.map((o) => o.label)).toEqual(['Allow once', 'Always allow this', "Don't allow"]);
		expect(card.yesKey).toBe('a');
		expect(card.defaultKey).toBe('c');
		expect(card.sensitive).toBeUndefined();
		expect(card.deadline.toISOString()).toBe('2026-12-23T10:00:00.000Z');
		expect(card.permission).toMatchObject({ agentSession: 'dev-vera', agentName: 'Vera', tool: 'Bash', what: 'push code', detail: 'git push origin main' });
		expect(card.permission?.askId).toEqual(expect.any(String));

		expect(await h.settle({ chosenKey: 'a' })).toBeNull();
		expect(await pending).toEqual({ behavior: 'allow' });
		expect(h.keys).toEqual([]);
		expect(h.grants).toEqual([]);
	});

	it('denies with the owner\'s words when they say no', async () => {
		const h = harness();
		const pending = h.service.ask(push());
		await tick();
		expect(await h.settle({ chosenKey: 'c', ownerWords: "don't allow,  open a PR instead" })).toBeNull();
		expect(await pending).toEqual({ behavior: 'deny', message: 'The owner said not to do this. The owner wrote: "don\'t allow, open a PR instead"' });
	});

	it('treats a free-text reply as a no, never a yes', async () => {
		const h = harness();
		const pending = h.service.ask(push());
		await tick();
		await h.settle({ chosenKey: undefined, answerText: 'wait for the review first' });
		expect(await pending).toEqual({ behavior: 'deny', message: 'The owner said not to do this. The owner wrote: "wait for the review first"' });
	});

	it('denies at the deadline and when the card is skipped', async () => {
		const h = harness();
		const first = h.service.ask(push());
		await tick();
		await h.settle({ status: 'defaulted', chosenKey: 'c' });
		expect(await first).toEqual({ behavior: 'deny', message: 'The owner did not answer in time, so the answer is no.' });

		const second = h.service.ask(push());
		await tick();
		await h.settle({ status: 'skipped' });
		expect(await second).toEqual({ behavior: 'deny', message: 'The owner skipped this request — drop it and do not ask again.' });
	});

	it('hands the owner\'s extra words to the agent when they allow', async () => {
		const h = harness();
		const pending = h.service.ask(push());
		await tick();
		expect(await h.settle({ chosenKey: 'a', ownerWords: 'yes, but only this branch' })).toBe('[PERMISSION] The owner allowed this and added: "yes, but only this branch"');
		expect(await pending).toEqual({ behavior: 'allow' });
	});

	it('stores a grant on Always allow this and lets the next call through with no card', async () => {
		const h = harness();
		const pending = h.service.ask(push());
		await tick();
		await h.settle({ chosenKey: 'b' });
		expect(await pending).toEqual({ behavior: 'allow' });
		expect(h.grants).toEqual([{ session: 'dev-vera', tool: 'Bash', rule: 'git push' }]);

		expect(await h.service.ask(push({ toolInput: { command: 'git push origin other' } }))).toEqual({ behavior: 'allow' });
		expect(h.asked).toHaveLength(1);
	});

	it('does not offer Always allow this when no rule can be derived', async () => {
		const h = harness();
		void h.service.ask(push({ toolInput: { command: 'git push && rm -rf /' } }));
		await tick();
		expect(h.asked[0].options.map((o) => o.label)).toEqual(['Allow once', "Don't allow"]);
		expect(h.asked[0].question).toBe('Vera wants to push code: git push && rm -rf /');
	});

	it('shows only the path of a file change', async () => {
		const h = harness();
		void h.service.ask(push({ toolName: 'Write', toolInput: { file_path: '/etc/hosts' } }));
		await tick();
		expect(h.asked[0].question).toBe('Vera wants to change a file: /etc/hosts');
		expect(h.asked[0].options.map((o) => o.label)).toEqual(['Allow once', 'Always allow this', "Don't allow"]);
	});

	it('waits on the open card when the same call is asked again', async () => {
		const h = harness();
		const first = h.service.ask(push());
		const second = h.service.ask(push());
		await tick();
		expect(h.asked).toHaveLength(1);
		await h.settle({ chosenKey: 'a' });
		expect(await first).toEqual({ behavior: 'allow' });
		expect(await second).toEqual({ behavior: 'allow' });
	});

	it('makes separate cards for different calls and different agents', async () => {
		const h = harness();
		void h.service.ask(push());
		void h.service.ask(push({ toolInput: { command: 'npm publish' } }));
		void h.service.ask(push({ agentSession: 'dev-ann' }));
		await tick();
		expect(h.asked).toHaveLength(3);
	});

	it('gives no answer when the owner cannot be asked', async () => {
		expect(await harness({ decisions: false }).service.ask(push())).toBeNull();
		const failing = harness({ askFails: true });
		expect(await failing.service.ask(push())).toBeNull();
		expect(failing.logger.warn).toHaveBeenCalled();
	});

	it('gives no answer when the card is withdrawn by someone else', async () => {
		const h = harness();
		const pending = h.service.ask(push());
		await tick();
		expect(await h.settle({ status: 'cancelled' })).toBeNull();
		expect(await pending).toBeNull();
		expect(h.keys).toEqual([]);
	});
});

describe('PermissionAskService — detach and the terminal fallback', () => {
	/** Ask, let the wait run out, and return the harness with a detached ask. */
	async function detached(input: PermissionAskInput = push()) {
		const h = harness();
		expect(await h.service.ask({ ...input, waitMs: 5 })).toBeNull();
		expect(h.open.size).toBe(1);
		expect(h.cancelled).toEqual([]);
		return h;
	}

	it('keeps the card open when the wait runs out', async () => {
		await detached();
	});

	it('presses Enter when the owner allows later and the prompt is still showing', async () => {
		const h = await detached();
		expect(await h.settle({ chosenKey: 'a' })).toBeNull();
		expect(h.keys).toEqual([{ session: 'dev-vera', key: 'enter' }]);
	});

	it('presses Escape and tells the agent when the owner says no later', async () => {
		const h = await detached();
		expect(await h.settle({ chosenKey: 'c' })).toBe(
			'[PERMISSION] The owner said not to do this: git push origin main. Do not work around it; say what you will do instead, or ask.',
		);
		expect(h.keys).toEqual([{ session: 'dev-vera', key: 'escape' }]);
	});

	it('stores the grant and presses Enter on a late Always allow this', async () => {
		const h = await detached();
		await h.settle({ chosenKey: 'b' });
		expect(h.grants).toEqual([{ session: 'dev-vera', tool: 'Bash', rule: 'git push' }]);
		expect(h.keys).toEqual([{ session: 'dev-vera', key: 'enter' }]);
	});

	it.each([
		['no prompt', IDLE_SCREEN],
		['another kind of menu', MENU_SCREEN],
		['no session', null],
	])('presses nothing when %s is showing', async (_name, screen) => {
		const h = await detached();
		h.state.screen = screen;
		expect(await h.settle({ chosenKey: 'a' })).toBeNull();
		expect(await detached().then(async (d) => {
			d.state.screen = screen;
			const note = await d.settle({ chosenKey: 'c' });
			expect(d.keys).toEqual([]);
			return note;
		})).toBeNull();
		expect(h.keys).toEqual([]);
		expect(h.logger.info).toHaveBeenCalledWith(expect.stringContaining('nothing typed'), expect.anything());
	});

	it('presses nothing when a detached card is withdrawn', async () => {
		const h = await detached();
		expect(await h.settle({ status: 'cancelled' })).toBeNull();
		expect(h.keys).toEqual([]);
	});

	it('waits on the same card again when the same call comes back', async () => {
		const h = await detached();
		const again = h.service.ask(push());
		await tick();
		expect(h.asked).toHaveLength(1);
		await h.settle({ chosenKey: 'a' });
		expect(await again).toEqual({ behavior: 'allow' });
		expect(h.keys).toEqual([]);
	});

	it('withdraws a detached card when the agent asks about something else', async () => {
		const h = await detached();
		const next = h.service.ask(push({ toolInput: { command: 'npm publish' } }));
		await tick();
		expect(h.cancelled).toEqual([{ id: 'D-1', note: 'The agent moved on (answered in its terminal).' }]);
		expect([...h.open.keys()]).toEqual(['D-2']);
		await h.settle({ chosenKey: 'a' });
		expect(await next).toEqual({ behavior: 'allow' });
		expect(h.keys).toEqual([]);
	});

	it('types nothing for a card with no ask behind it (asked before a restart)', async () => {
		const h = harness();
		const stale = {
			id: 'D-9',
			kind: 'tool_permission',
			status: 'resolved',
			chosenKey: 'a',
			options: [],
			permission: { agentSession: 'dev-vera', agentName: 'Vera', askId: 'gone', tool: 'Bash', what: 'push code', detail: 'git push' },
		} as unknown as OwnerDecision;
		expect(await h.service.onSettled(stale)).toBeNull();
		expect(await h.service.onSettled({ ...stale, chosenKey: 'c' })).toContain('[PERMISSION] The owner said not to do this: git push.');
		expect(h.keys).toEqual([]);
	});

	it('ignores decisions of another kind', async () => {
		const h = harness();
		expect(await h.service.onSettled({ id: 'D-1', kind: 'browser_action', status: 'resolved' } as unknown as OwnerDecision)).toBeNull();
	});
});

describe('PermissionAskService — abandon', () => {
	it('withdraws the card and gives no answer', async () => {
		const h = harness();
		let askId = '';
		const pending = h.service.ask(push({ onOpen: (id) => (askId = id) }));
		await tick();
		expect(askId).not.toBe('');
		expect(await h.service.abandon(askId)).toBe(true);
		expect(await pending).toBeNull();
		expect(h.cancelled).toEqual([{ id: 'D-1', note: "Answered in the agent's terminal, or the agent stopped." }]);
		expect(await h.service.abandon(askId)).toBe(false);
	});

	it('withdraws the card when the hook request ends before an answer', async () => {
		const h = harness();
		const gone = new AbortController();
		const pending = h.service.ask(push({ signal: gone.signal }));
		await tick();
		gone.abort();
		expect(await pending).toBeNull();
		await tick();
		expect(h.cancelled.map((c) => c.id)).toEqual(['D-1']);
		expect(h.open.size).toBe(0);
	});

	it('keeps the card while another hook request still waits on it', async () => {
		const h = harness();
		const gone = new AbortController();
		const first = h.service.ask(push({ signal: gone.signal }));
		const second = h.service.ask(push());
		await tick();
		gone.abort();
		expect(await first).toBeNull();
		await tick();
		expect(h.cancelled).toEqual([]);
		await h.settle({ chosenKey: 'a' });
		expect(await second).toEqual({ behavior: 'allow' });
	});

	it('does not ask at all when the request is already gone', async () => {
		const h = harness();
		const gone = new AbortController();
		gone.abort();
		expect(await h.service.ask(push({ signal: gone.signal }))).toBeNull();
		expect(h.asked).toEqual([]);
	});

	it('withdraws the cards left from before a restart', async () => {
		const h = harness();
		void h.service.ask(push());
		await tick();
		h.open.set('D-old', { id: 'D-old', kind: 'tool_permission', status: 'open', permission: { askId: 'gone' } } as unknown as OwnerDecision);
		h.open.set('D-other', { id: 'D-other', kind: 'browser_action', status: 'open' } as unknown as OwnerDecision);
		expect(await h.service.withdrawOrphans()).toBe(1);
		expect(h.cancelled.map((c) => c.id)).toEqual(['D-old']);
	});
});

describe('PermissionAskService — the agent\'s question', () => {
	it('asks with the agent\'s options and answers with the chosen label', async () => {
		const h = harness();
		const pending = h.service.ask(question());
		await tick();
		const card = h.asked[0];
		expect(card.title).toBe('Vera has a question');
		expect(card.question).toBe('Which database?');
		expect(card.options).toEqual([{ key: 'a', label: 'Postgres', detail: 'the usual' }, { key: 'b', label: 'SQLite' }]);
		// Nothing is ever picked for the owner.
		expect(card.defaultKey).toBe('wait');
		expect(card.yesKey).toBeUndefined();
		expect(card.permission).toMatchObject({ question: true, tool: 'AskUserQuestion', detail: 'Which database?' });

		expect(await h.settle({ chosenKey: 'b' })).toBeNull();
		expect(await pending).toEqual({ behavior: 'answer', question: 'Which database?', label: 'SQLite' });
	});

	it('answers with the full label when the card had to cut it', async () => {
		const long = `Use ${'a very '.repeat(12)}long option`;
		const h = harness();
		const pending = h.service.ask(question({ toolInput: { questions: [{ question: 'Which?', options: [{ label: long }, { label: 'Other' }] }] } }));
		await tick();
		expect(h.asked[0].options[0].label.length).toBeLessThanOrEqual(40);
		await h.settle({ chosenKey: 'a' });
		expect(await pending).toEqual({ behavior: 'answer', question: 'Which?', label: long });
	});

	it('answers with the owner\'s own words when they chose no option', async () => {
		const h = harness();
		const pending = h.service.ask(question());
		await tick();
		await h.settle({ chosenKey: undefined, answerText: ' MySQL, we already run it ' });
		expect(await pending).toEqual({ behavior: 'answer', question: 'Which database?', label: 'MySQL, we already run it' });
	});

	it.each([
		['two questions', { questions: [{ question: 'A?', options: [{ label: '1' }, { label: '2' }] }, { question: 'B?', options: [{ label: '1' }, { label: '2' }] }] }],
		['a multi-select question', { questions: [{ question: 'A?', multiSelect: true, options: [{ label: '1' }, { label: '2' }] }] }],
		['more options than a card has', { questions: [{ question: 'A?', options: ['1', '2', '3', '4', '5', '6'].map((label) => ({ label })) }] }],
		['no questions', {}],
	])('leaves %s to the terminal menu', async (_name, toolInput) => {
		const h = harness();
		expect(await h.service.ask(question({ toolInput }))).toBeNull();
		expect(h.asked).toEqual([]);
	});

	it.each([
		['the deadline', { status: 'defaulted', chosenKey: 'a' }],
		['a skip', { status: 'skipped' }],
		['a withdrawal', { status: 'cancelled' }],
		['an expiry', { status: 'expired' }],
	] as Array<[string, Partial<OwnerDecision>]>)('never picks an option at %s', async (_name, patch) => {
		const h = harness();
		const pending = h.service.ask(question());
		await tick();
		expect(await h.settle(patch)).toBeNull();
		expect(await pending).toBeNull();
		expect(h.keys).toEqual([]);
	});

	it('hands a late answer over as a note and closes the menu if it still shows', async () => {
		const h = harness();
		h.state.screen = MENU_SCREEN;
		expect(await h.service.ask(question({ waitMs: 5 }))).toBeNull();
		expect(await h.settle({ chosenKey: 'a' })).toBe('[ANSWER] The owner answered "Postgres" to your question "Which database?".');
		expect(h.keys).toEqual([{ session: 'dev-vera', key: 'escape' }]);
	});

	it('hands a late answer over without touching the terminal when no menu shows', async () => {
		const h = harness();
		h.state.screen = IDLE_SCREEN;
		expect(await h.service.ask(question({ waitMs: 5 }))).toBeNull();
		expect(await h.settle({ chosenKey: 'b' })).toBe('[ANSWER] The owner answered "SQLite" to your question "Which database?".');
		expect(h.keys).toEqual([]);
	});

	it('does not check grants for a question', async () => {
		const h = harness();
		h.grants.push({ session: 'dev-vera', tool: 'AskUserQuestion', rule: '' });
		void h.service.ask(question());
		await tick();
		expect(h.asked).toHaveLength(1);
	});
});

describe('PermissionAskService — singleton', () => {
	it('keeps the running instance', () => {
		const h = harness();
		PermissionAskService.setInstance(h.service);
		expect(PermissionAskService.getInstance()).toBe(h.service);
		PermissionAskService.setInstance(null);
		expect(PermissionAskService.getInstance()).toBeNull();
	});
});

// A compile-time check that the answer type stays what the hook script reads.
const _answers: PermissionAnswer[] = [{ behavior: 'allow' }, { behavior: 'deny', message: '' }, { behavior: 'answer', question: '', label: '' }];
void _answers;
