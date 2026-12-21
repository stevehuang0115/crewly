import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { claudeAccountOfConfigDir, codexReadingOfText, meterOf, readClaudeReadings, readCodexReading } from './limit-readings.js';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), 'limits-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('meterOf', () => {
	it('rounds the percentage and gives the reset as ISO', () => {
		expect(meterOf('five_hour', 82.4, sec('2026-12-21T14:00:00Z'), NOW)).toEqual({ id: 'five_hour', usedPercent: 82, resetsAt: '2026-12-21T14:00:00.000Z' });
	});
	it('leaves out a window that has reset, and a malformed one', () => {
		expect(meterOf('five_hour', 100, sec('2026-12-21T11:00:00Z'), NOW)).toBeNull();
		expect(meterOf('five_hour', 'x', sec('2026-12-21T14:00:00Z'), NOW)).toBeNull();
		expect(meterOf('five_hour', 120, sec('2026-12-21T14:00:00Z'), NOW)).toBeNull();
		expect(meterOf('five_hour', 10, undefined, NOW)).toBeNull();
	});
});

describe('Claude Code readings', () => {
	const root = '/home/.crewly/claude-accounts';
	it('tells the login from the config dir', () => {
		expect(claudeAccountOfConfigDir(`${root}/work`, root)).toBe('work');
		expect(claudeAccountOfConfigDir(`${root}/work/sub`, root)).toBe('work');
		expect(claudeAccountOfConfigDir('', root)).toBe('');
		expect(claudeAccountOfConfigDir('/home/.claude', root)).toBe('');
		expect(claudeAccountOfConfigDir(root, root)).toBe('');
	});

	it('keeps the latest reading per login, and drops old and broken files', async () => {
		const write = (name: string, doc: unknown) => writeFileSync(path.join(dir, name), typeof doc === 'string' ? doc : JSON.stringify(doc));
		const five = (used: number) => ({ usedPercent: used, resetsAt: sec('2026-12-21T14:00:00Z') });
		write('a.json', { at: sec('2026-12-21T11:00:00Z'), configDir: `${root}/work`, fiveHour: five(40) });
		write('b.json', { at: sec('2026-12-21T11:50:00Z'), configDir: `${root}/work`, fiveHour: five(82), sevenDay: { usedPercent: 41, resetsAt: sec('2026-12-25T00:00:00Z') } });
		write('c.json', { at: sec('2026-12-21T11:55:00Z'), configDir: '', fiveHour: { usedPercent: 100, resetsAt: sec('2026-12-21T11:58:00Z') } });
		write('old.json', { at: sec('2026-12-01T00:00:00Z'), configDir: `${root}/old`, fiveHour: five(1) });
		write('bad.json', '{');
		write('note.txt', 'x');
		const got = await readClaudeReadings(dir, root, NOW);
		expect([...got.keys()].sort()).toEqual(['', 'work']);
		expect(got.get('work')).toEqual({
			at: '2026-12-21T11:50:00.000Z',
			meters: [
				{ id: 'five_hour', usedPercent: 82, resetsAt: '2026-12-21T14:00:00.000Z' },
				{ id: 'seven_day', usedPercent: 41, resetsAt: '2026-12-25T00:00:00.000Z' },
			],
		});
		// Its only window has reset since: a reading with nothing measured in the new window.
		expect(got.get('')).toEqual({ at: '2026-12-21T11:55:00.000Z', meters: [] });
	});

	it('answers nothing when the directory is missing', async () => {
		expect((await readClaudeReadings(path.join(dir, 'none'), root, NOW)).size).toBe(0);
	});
});

describe('Codex readings', () => {
	const line = (ts: string, primary: number, secondary: number) =>
		JSON.stringify({
			timestamp: ts,
			type: 'event_msg',
			payload: {
				type: 'token_count',
				info: { total_token_usage: {} },
				rate_limits: {
					primary: { used_percent: primary, window_minutes: 300, resets_at: sec('2026-12-21T15:00:00Z') },
					secondary: { used_percent: secondary, window_minutes: 10080, resets_at: sec('2026-12-26T00:00:00Z') },
					plan_type: 'plus',
				},
			},
		});

	it('takes the last figures in the text, skipping a cut first line', () => {
		const text = ['cut":1}', line('2026-12-21T10:00:00Z', 10, 5), '{"type":"other"}', line('2026-12-21T11:30:00Z', 23.4, 58), ''].join('\n');
		expect(codexReadingOfText(text, NOW)).toEqual({
			at: '2026-12-21T11:30:00.000Z',
			plan: 'plus',
			meters: [
				{ id: 'five_hour', usedPercent: 23, resetsAt: '2026-12-21T15:00:00.000Z' },
				{ id: 'seven_day', usedPercent: 58, resetsAt: '2026-12-26T00:00:00.000Z' },
			],
		});
		expect(codexReadingOfText('{"type":"other"}\n', NOW)).toBeNull();
	});

	it('reads a record from its end, and ignores one not touched for longer than any window', async () => {
		const file = path.join(dir, 'rollout-1.jsonl');
		writeFileSync(file, `${line('2026-12-21T11:30:00Z', 23, 58)}\n`);
		utimesSync(file, NOW / 1000, NOW / 1000);
		expect((await readCodexReading(file, NOW))?.meters).toHaveLength(2);
		utimesSync(file, sec('2026-12-01T00:00:00Z'), sec('2026-12-01T00:00:00Z'));
		expect(await readCodexReading(file, NOW)).toBeNull();
		expect(await readCodexReading(path.join(dir, 'none.jsonl'), NOW)).toBeNull();
	});
});
