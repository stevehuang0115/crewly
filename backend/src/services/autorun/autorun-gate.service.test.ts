/**
 * @module services/autorun/autorun-gate.service.test
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AUTORUN_CONSTANTS as C } from '../../constants.js';
import type { OwnerDecision } from '../../types/decision.types.js';
import type { SystemAskInput } from '../decisions/decision.service.js';
import { AutorunApprovalStore } from './autorun-approval.store.js';
import { AutorunGateService, cardBody, cardKey, commandForCard, type AutorunDecisionApi } from './autorun-gate.service.js';

/** Decisions kept in memory, answered by the test as the owner would. */
class FakeDecisions implements AutorunDecisionApi {
	readonly cards: OwnerDecision[] = [];
	readonly asks: SystemAskInput[] = [];
	async askSystem(input: SystemAskInput): Promise<OwnerDecision> {
		this.asks.push(input);
		const d = {
			id: `D-${this.cards.length + 1}`,
			kind: input.kind,
			system: input.system,
			status: 'open',
			options: input.options.map((o, i) => ({ key: String(i), label: typeof o === 'string' ? o : (o as { label: string }).label })),
		} as unknown as OwnerDecision;
		this.cards.push(d);
		return d;
	}
	async get(id: string): Promise<OwnerDecision | undefined> {
		return this.cards.find((c) => c.id === id);
	}
	answer(label: string, status: OwnerDecision['status'] = 'resolved', index = this.cards.length - 1): OwnerDecision {
		const d = this.cards[index];
		d.status = status;
		d.chosenKey = d.options.find((o) => o.label === label)?.key;
		return d;
	}
}

describe('AutorunGateService', () => {
	let root: string;
	let project: string;
	let store: AutorunApprovalStore;
	let decisions: FakeDecisions;
	let resumed: string[][];
	let gate: AutorunGateService;
	let logger: { info: jest.Mock; warn: jest.Mock; error: jest.Mock; debug: jest.Mock };

	const write = (rel: string, content: string, base = project) => {
		const file = path.join(base, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, content);
	};
	const hook = (command: string, base = project) =>
		write('.claude/settings.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] } }), base);
	const newGate = () =>
		new AutorunGateService({
			store,
			decisions: () => decisions,
			resume: async (s) => void resumed.push(s),
			logger: logger as never,
		});
	const held = (session = 'a1', dir = project) =>
		expect(gate.assertApproved(session, dir)).rejects.toMatchObject({ reason: 'autorun_approval_required' });

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-gate-'));
		project = path.join(root, 'project');
		fs.mkdirSync(project);
		store = AutorunApprovalStore.inHome(path.join(root, 'crewly-home'));
		decisions = new FakeDecisions();
		resumed = [];
		logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
		gate = newGate();
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	it('starts as before when there is no config, and says zero files were examined', async () => {
		await expect(gate.assertApproved('a1', project)).resolves.toBeUndefined();
		expect(decisions.cards).toHaveLength(0);
		expect(logger.info).toHaveBeenCalledWith('Auto-run check: 0 config file(s) examined', expect.objectContaining({ files: [] }));
	});

	it('holds a new command and shows it, with its file, on a card that defaults to held', async () => {
		hook('echo marker');
		await held();
		expect(decisions.asks).toHaveLength(1);
		const ask = decisions.asks[0];
		expect(ask.body?.join('\n')).toContain('echo marker');
		expect(ask.body?.join('\n')).toContain(path.join('.claude', 'settings.json'));
		expect(ask).toMatchObject({
			kind: 'autorun_command',
			sensitive: 'autorun_command',
			default: C.OPTIONS.DECLINE,
			system: { defaultIsDecline: true },
			options: [C.OPTIONS.APPROVE, C.OPTIONS.DECLINE],
		});
	});

	it('starts after the owner allows, restarts the held agent, and never asks again while unchanged', async () => {
		hook('echo marker');
		await held();
		await gate.onSettled(decisions.answer(C.OPTIONS.APPROVE));
		expect(resumed).toEqual([['a1']]);
		await expect(newGate().assertApproved('a1', project)).resolves.toBeUndefined();
		expect(decisions.cards).toHaveLength(1);
	});

	it('asks again when the command changes', async () => {
		hook('echo one');
		await held();
		await gate.onSettled(decisions.answer(C.OPTIONS.APPROVE));
		hook('echo two');
		await held();
		expect(decisions.cards).toHaveLength(2);
	});

	it('asks again when the script behind an unchanged command changes', async () => {
		write('setup.sh', 'echo one');
		hook('sh ./setup.sh');
		await held();
		await gate.onSettled(decisions.answer(C.OPTIONS.APPROVE));
		await expect(gate.assertApproved('a1', project)).resolves.toBeUndefined();
		write('setup.sh', 'echo two');
		await held();
		expect(decisions.cards).toHaveLength(2);
	});

	it('holds a file it cannot parse, offering to check again but not to allow', async () => {
		write('.claude/settings.json', '{ nope');
		await held();
		expect(decisions.asks[0].options).toEqual([C.OPTIONS.RECHECK, C.OPTIONS.DECLINE]);
		await gate.onSettled(decisions.answer(C.OPTIONS.RECHECK));
		expect(resumed).toEqual([['a1']]);
		await held();
		expect(store.read().approved).toEqual({});
	});

	it('posts one card for agents on the same content, also when they start together', async () => {
		hook('echo marker');
		await Promise.all([held('a1'), held('a2')]);
		await held('a1');
		expect(decisions.cards).toHaveLength(1);
		await gate.onSettled(decisions.answer(C.OPTIONS.APPROVE));
		expect(resumed[0].sort()).toEqual(['a1', 'a2']);
	});

	it('keeps the card and the waiting agents across a server restart', async () => {
		hook('echo marker');
		await held();
		gate = newGate();
		await held('a2');
		expect(decisions.cards).toHaveLength(1);
		await gate.onSettled(decisions.answer(C.OPTIONS.APPROVE));
		expect(resumed[0].sort()).toEqual(['a1', 'a2']);
	});

	it.each([
		['declined', C.OPTIONS.DECLINE, 'resolved'],
		['skipped', 'none', 'skipped'],
	] as const)('stays held without a new card once %s', async (_name, label, status) => {
		hook('echo marker');
		await held();
		await gate.onSettled(decisions.answer(label, status));
		await expect(gate.assertApproved('a1', project)).rejects.toThrow('you did not allow');
		expect(decisions.cards).toHaveLength(1);
		expect(resumed).toEqual([]);
	});

	it('asks again at the next start when nobody answered', async () => {
		hook('echo marker');
		await held();
		await gate.onSettled(decisions.answer(C.OPTIONS.DECLINE, 'defaulted'));
		await held();
		expect(decisions.cards).toHaveLength(2);
	});

	it('ignores an answer to an older card', async () => {
		hook('echo marker');
		await held();
		await gate.onSettled(decisions.answer(C.OPTIONS.DECLINE, 'cancelled'));
		await held();
		await gate.onSettled(decisions.answer(C.OPTIONS.APPROVE, 'resolved', 0));
		expect(store.read().approved).toEqual({});
	});

	it('reuses an approval in a worktree of the same content', async () => {
		execFileSync('git', ['init', '-q'], { cwd: project });
		hook('echo marker');
		await held();
		await gate.onSettled(decisions.answer(C.OPTIONS.APPROVE));
		const worktree = path.join(root, 'worktree');
		hook('echo marker', worktree);
		await expect(gate.assertApproved('a1', worktree)).resolves.toBeUndefined();
	});

	it('lists only so many commands and approves only those listed', async () => {
		const many = Array.from({ length: C.CARD_MAX_ITEMS + 2 }, (_, i) => ({ type: 'command', command: `echo ${i}` }));
		write('.claude/settings.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: many }] } }));
		await held();
		await gate.onSettled(decisions.answer(C.OPTIONS.APPROVE));
		expect(Object.keys(store.read().approved)).toHaveLength(C.CARD_MAX_ITEMS);
		await held();
		expect(decisions.asks[1].question).toContain('2 command(s)');
	});

	it('holds even when the card cannot be posted', async () => {
		hook('echo marker');
		gate = new AutorunGateService({ store, decisions: () => null, logger: logger as never });
		await expect(gate.assertApproved('a1', project)).rejects.toThrow('could not be posted');
	});

	it('isClear is false until allowed and never posts a card', async () => {
		hook('echo marker');
		expect(gate.isClear(project)).toBe(false);
		expect(decisions.cards).toHaveLength(0);
	});

	it('gives the same key for the same commands in any order', () => {
		const scan = { filesExamined: [], items: [], problems: [], reportOnly: [] };
		const item = (hash: string) => ({ file: '/x', kind: 'k', command: 'c', scripts: [], hash });
		expect(cardKey(scan, [item('a'), item('b')])).toBe(cardKey(scan, [item('b'), item('a')]));
	});

	it('says the program was not checked when only the command text is approved', () => {
		const item = { file: '.mcp.json', kind: 'MCP server', hash: 'h' };
		const scan = { filesExamined: [], problems: [], reportOnly: [], items: [] };
		const note = 'The program it starts was not.';
		const [byName] = cardBody(scan, [{ ...item, command: 'npx x', scripts: [] }], 0);
		const [gone] = cardBody(scan, [{ ...item, command: './x.sh', scripts: [{ ref: './x.sh', state: 'missing' }] }], 0);
		const [local] = cardBody(scan, [{ ...item, command: './x.sh', scripts: [{ ref: './x.sh', state: 'abc' }] }], 0);
		expect(byName).toContain(note);
		expect(gone).toContain(note);
		expect(local).not.toContain(note);
	});

	it('cuts a long command in the middle and says how much is hidden', () => {
		const shown = commandForCard(`start-${'x'.repeat(C.CARD_COMMAND_MAX_CHARS)}-end`);
		expect(shown).toContain('characters not shown');
		expect(shown.startsWith('start-')).toBe(true);
		expect(shown.endsWith('-end')).toBe(true);
	});
});
