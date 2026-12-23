import type { Request, Response } from 'express';
import { createBoardHandlers, parseTimelineBound } from './board.controller.js';
import type { BoardService } from '../../services/board/board.service.js';

function run(handler: (req: Request, res: Response) => unknown, params: Record<string, string> = {}, query: Record<string, unknown> = {}): Promise<{ status: number; json: any }> {
	return new Promise((resolve) => {
		const out = { status: 200, json: undefined as unknown };
		const res = {
			status(code: number) { out.status = code; return this; },
			json(payload: unknown) { out.json = payload; resolve(out as { status: number; json: any }); return this; },
		} as unknown as Response;
		void Promise.resolve(handler({ params, query } as unknown as Request, res));
	});
}

describe('board controller', () => {
	it('returns the snapshot', async () => {
		const snapshot = { v: 1, teams: [] };
		const h = createBoardHandlers(() => ({ getSnapshot: async () => snapshot, timeline: () => [] }) as unknown as BoardService);
		expect(await run(h.getBoard)).toEqual({ status: 200, json: { success: true, data: snapshot } });
	});

	it('503 before the board is wired, 500 when the build fails', async () => {
		expect((await run(createBoardHandlers(() => null).getBoard)).status).toBe(503);
		const h = createBoardHandlers(() => ({ getSnapshot: async () => { throw new Error('boom'); } }) as unknown as BoardService);
		expect(await run(h.getBoard)).toEqual({ status: 500, json: { success: false, error: 'boom' } });
	});

	it('timeline validates the session name', async () => {
		const events = [{ session: 'a', at: 'x', type: 'coding', text: 'Edited a' }];
		const h = createBoardHandlers(() => ({ timeline: () => events }) as unknown as BoardService);
		expect((await run(h.getTimeline, { session: 'dev-1' })).json).toEqual({ success: true, data: events });
		expect((await run(h.getTimeline, { session: '../etc' })).status).toBe(400);
	});

	it('timeline takes an optional since / until (ISO time or epoch ms) and refuses anything else', async () => {
		const asked: unknown[] = [];
		const h = createBoardHandlers(() => ({ timeline: (_s: string, range: unknown) => { asked.push(range); return []; } }) as unknown as BoardService);
		expect((await run(h.getTimeline, { session: 'dev-1' })).status).toBe(200);
		expect((await run(h.getTimeline, { session: 'dev-1' }, { since: '2026-12-01T00:00:00Z' })).status).toBe(200);
		expect((await run(h.getTimeline, { session: 'dev-1' }, { since: '1796083200000', until: '2026-12-02T00:00:00.000Z' })).status).toBe(200);
		expect(asked).toEqual([
			{},
			{ since: Date.parse('2026-12-01T00:00:00Z') },
			{ since: 1796083200000, until: Date.parse('2026-12-02T00:00:00Z') },
		]);
		expect(await run(h.getTimeline, { session: 'dev-1' }, { since: 'yesterday' })).toMatchObject({ status: 400, json: { success: false } });
		expect((await run(h.getTimeline, { session: 'dev-1' }, { until: ['a', 'b'] })).status).toBe(400);
		expect(asked).toHaveLength(3);
	});

	it('parseTimelineBound', () => {
		expect(parseTimelineBound(undefined)).toBeUndefined();
		expect(parseTimelineBound('')).toBeUndefined();
		expect(parseTimelineBound('1700000000000')).toBe(1700000000000);
		expect(parseTimelineBound('2026-12-01T00:00:00Z')).toBe(Date.parse('2026-12-01T00:00:00Z'));
		expect(parseTimelineBound('soon')).toBeNull();
	});
});
