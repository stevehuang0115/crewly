import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { USAGE_AUDIT_CONSTANTS as C } from '../../constants.js';
import { firstLineTime, readPromptTurns, seekToTime, TurnFolder } from './audit-transcript.reader.js';

const T0 = Date.parse('2026-11-30T00:00:00Z');
const iso = (min: number): string => new Date(T0 + min * 60_000).toISOString();
const user = (min: number, content: unknown, extra: Record<string, unknown> = {}) => ({ type: 'user', timestamp: iso(min), message: { role: 'user', content }, ...extra });
const call = (min: number, id: string, usage: Record<string, number>, content: unknown[] = []) => ({
	type: 'assistant',
	timestamp: iso(min),
	message: { id, usage, content },
});
const U = (context: number, output = 10) => ({ input_tokens: 0, cache_read_input_tokens: context, cache_creation_input_tokens: 0, output_tokens: output });

describe('audit-transcript.reader', () => {
	describe('TurnFolder', () => {
		const saved = process.env.CREWLY_CLAUDE_AUTOCOMPACT_WINDOW;
		beforeEach(() => {
			process.env.CREWLY_CLAUDE_AUTOCOMPACT_WINDOW = '150000';
		});
		afterEach(() => {
			if (saved === undefined) delete process.env.CREWLY_CLAUDE_AUTOCOMPACT_WINDOW;
			else process.env.CREWLY_CLAUDE_AUTOCOMPACT_WINDOW = saved;
		});

		it('counts context as avoidable only above the size agents compact at', () => {
			const over = (): number => {
				const f = new TurnFolder('s1', T0, T0 + 3_600_000);
				f.add(user(1, 'do it'));
				f.add(call(2, 'm1', U(160_000)));
				return f.turns[0].contextOver;
			};
			expect(over()).toBe(10_000);
			process.env.CREWLY_CLAUDE_AUTOCOMPACT_WINDOW = '250000';
			expect(over()).toBe(0);
		});

		it('charges every model call to the prompt before it, once per message id', () => {
			const f = new TurnFolder('s1', T0, T0 + 3_600_000);
			f.add(user(1, '[CHAT:x] do it'));
			f.add(call(2, 'm1', U(150_000), [{ type: 'tool_use', name: 'Bash' }]));
			f.add(call(2, 'm1', U(150_000))); // the same call written twice
			f.add(user(3, [{ type: 'tool_result', content: 'ok' }]));
			f.add(call(4, 'm2', U(160_000)));
			f.add(user(5, 'second prompt', { isMeta: true })); // meta: not a prompt
			f.add(call(6, 'm3', { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })); // synthetic
			expect(f.turns).toHaveLength(1);
			expect(f.turns[0]).toMatchObject({
				session: 's1',
				kind: 'owner',
				calls: 2,
				tokens: 310_020,
				firstCallTokens: 150_010,
				toolUses: 1,
				contextSum: 310_000,
				contextOver: 10_000,
			});
		});

		it('drops prompts and calls outside the window', () => {
			const f = new TurnFolder('s1', T0 + 10 * 60_000, T0 + 20 * 60_000);
			f.add(user(5, 'before'));
			f.add(call(11, 'a', U(1000))); // belongs to a prompt before the window
			f.add(user(12, 'inside'));
			f.add(call(13, 'b', U(1000)));
			f.add(user(25, 'after'));
			f.add(call(26, 'c', U(1000)));
			expect(f.turns.map((t) => [t.excerpt, t.calls])).toEqual([['inside', 1]]);
		});
	});

	describe('files', () => {
		let dir: string;
		beforeEach(() => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-reader-'));
		});
		afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

		it('reads the turns of a window from a file', async () => {
			const file = path.join(dir, 't.jsonl');
			const lines = [user(1, 'old'), call(2, 'a', U(10)), user(60, 'new'), call(61, 'b', U(20)), 'not json'];
			fs.writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
			fs.utimesSync(file, new Date(T0 + 3_600_000), new Date(T0 + 3_600_000));
			const turns = await readPromptTurns(file, 's', T0 + 30 * 60_000, T0 + 2 * 3_600_000);
			expect(turns.map((t) => [t.excerpt, t.tokens])).toEqual([['new', 30]]);
		});

		it('returns nothing for a missing file or one not touched since the window began', async () => {
			expect(await readPromptTurns(path.join(dir, 'gone.jsonl'), 's', 0, Date.now())).toEqual([]);
			const file = path.join(dir, 'old.jsonl');
			fs.writeFileSync(file, JSON.stringify(user(1, 'x')) + '\n');
			fs.utimesSync(file, new Date(T0), new Date(T0));
			expect(await readPromptTurns(file, 's', T0 + 3_600_000, T0 + 7_200_000)).toEqual([]);
		});

		it('seeks close to the window start in a large file without passing it', async () => {
			const file = path.join(dir, 'big.jsonl');
			const pad = 'x'.repeat(2000);
			const out = fs.openSync(file, 'w');
			for (let i = 0; i < 4000; i++) fs.writeSync(out, JSON.stringify({ type: 'progress', timestamp: iso(i), pad }) + '\n');
			fs.closeSync(out);
			const size = fs.statSync(file).size;
			const since = T0 + 3000 * 60_000;
			const offset = await seekToTime(file, since);
			expect(offset).toBeGreaterThan(size / 2);
			const after = fs.readFileSync(file).subarray(offset).toString('utf-8');
			const firstWhole = after.slice(after.indexOf('\n') + 1);
			expect(Date.parse(JSON.parse(firstWhole.slice(0, firstWhole.indexOf('\n'))).timestamp)).toBeLessThan(since);
		});

		it('seeks to 0 for a missing file', async () => {
			expect(await seekToTime(path.join(dir, 'none'), T0)).toBe(0);
		});
	});

	it('reads the time of the first whole line', () => {
		expect(firstLineTime(`half"}\n{"timestamp":"${iso(5)}"}\n`, false)).toBe(T0 + 5 * 60_000);
		expect(firstLineTime(`{"timestamp":"${iso(1)}"}`, true)).toBe(T0 + 60_000);
		expect(firstLineTime('no newline at all', false)).toBeNull();
	});
});
