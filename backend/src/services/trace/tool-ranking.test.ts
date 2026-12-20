/**
 * Tests for the tool-time ranking: a fixture with known totals.
 */

import { rankTools } from './tool-ranking.js';
import { TOOL_TIMING_CONSTANTS as T } from '../../constants.js';
import type { TraceEvent } from './trace.types.js';

let n = 0;
const ev = (session: string, tool: string, ms: number, o: { skill?: string; failed?: boolean; retry?: boolean; ts?: string; type?: TraceEvent['type'] } = {}): TraceEvent => ({
	ts: o.ts ?? '2026-12-02T10:00:00.000Z',
	traceId: `tr-20261202-${String(n++).padStart(8, '0')}`,
	type: o.type ?? 'tool.call',
	actor: { kind: 'agent', session },
	refs: { session },
	summary: 's',
	outcome: 'info',
	data: { tool, ...(o.skill ? { skill: o.skill } : {}), ms, failed: o.failed ?? false, retry: o.retry ?? false },
});

const FIXTURE: TraceEvent[] = [
	// quinn: Bash/send-message 1000+3000 (1 failed, 1 retry), Bash (plain) 500+500+9000, WebSearch 2000
	ev('quinn', 'Bash', 1000, { skill: 'send-message' }),
	ev('quinn', 'Bash', 3000, { skill: 'send-message', failed: true }),
	ev('quinn', 'Bash', 500),
	ev('quinn', 'Bash', 500, { retry: true }),
	ev('quinn', 'Bash', 9000),
	ev('quinn', 'WebSearch', 2000),
	// sam: Read 100 x3, Bash/recall 4000
	ev('sam', 'Read', 100),
	ev('sam', 'Read', 100),
	ev('sam', 'Read', 100),
	ev('sam', 'Bash', 4000, { skill: 'recall' }),
	// noise: other event types and a malformed one are ignored
	ev('sam', 'Bash', 99999, { type: 'skill.call' }),
	{ ...ev('sam', 'Read', 1), data: { tool: 'Read' } },
];

describe('rankTools', () => {
	it('ranks by total time with calls, median, failures and retries (known totals)', () => {
		const r = rankTools(FIXTURE);
		expect(r.rows.map((x) => [x.tool, x.skill ?? '', x.calls, x.totalMs, x.medianMs, x.failures, x.retries])).toEqual([
			['Bash', '', 3, 10_000, 500, 0, 1],
			['Bash', 'send-message', 2, 4000, 1000, 1, 0], // ties on time: more calls first
			['Bash', 'recall', 1, 4000, 4000, 0, 0],
			['WebSearch', '', 1, 2000, 2000, 0, 0],
			['Read', '', 3, 300, 100, 0, 0],
		]);
		expect(r.totalCalls).toBe(10);
		expect(r.totalMs).toBe(20_300);
	});

	it('a line per agent with its top tool', () => {
		const r = rankTools(FIXTURE);
		expect(r.agents).toEqual([
			{ session: 'quinn', calls: 6, totalMs: 16_000, top: { tool: 'Bash', totalMs: 10_000 } },
			{ session: 'sam', calls: 4, totalMs: 4300, top: { tool: 'Bash', skill: 'recall', totalMs: 4000 } },
		]);
	});

	it('filters by session, window and limit', () => {
		expect(rankTools(FIXTURE, { session: 'sam' }).totalMs).toBe(4300);
		const old = ev('quinn', 'Edit', 7000, { ts: '2026-11-01T00:00:00.000Z' });
		const all = [...FIXTURE, old];
		expect(rankTools(all).rows.some((r) => r.tool === 'Edit')).toBe(true);
		expect(rankTools(all, { since: Date.parse('2026-12-01T00:00:00Z') }).rows.some((r) => r.tool === 'Edit')).toBe(false);
		expect(rankTools(all, { until: Date.parse('2026-11-02T00:00:00Z') }).rows.map((r) => r.tool)).toEqual(['Edit']);
		expect(rankTools(FIXTURE, { limit: 2 }).rows).toHaveLength(2);
	});

	it('an empty or irrelevant input gives an empty ranking, not an error, and still says what is not covered', () => {
		const r = rankTools([]);
		expect(r).toMatchObject({ rows: [], agents: [], totalCalls: 0, totalMs: 0 });
		expect(r.notCovered).toEqual([...T.NOT_COVERED_RUNTIMES]);
		expect(r.notCovered).toEqual(expect.arrayContaining(['codex', 'gemini-cli']));
		expect(r.covered).toEqual(['claude-code']);
	});

	it('median of an even count is the lower middle (stable integer)', () => {
		const r = rankTools([ev('a', 'X', 10), ev('a', 'X', 20), ev('a', 'X', 30), ev('a', 'X', 1000)]);
		expect(r.rows[0].medianMs).toBe(20);
	});
});
