/**
 * Tests for the Limits endpoints (changing a monthly limit is owner only).
 */
import express from 'express';
import request from 'supertest';
import { registerLimitsRoutes, type LimitsControllerDeps } from './limits.controller.js';
import { LimitsBudgetError } from '../../services/limits/limits-budgets.store.js';
import { LimitsNotReadyError } from '../../services/limits/limits.wiring.js';
import { ownerUnlessAgentForTests } from '../../middleware/caller-identity.testing.js';

function app(deps: LimitsControllerDeps): express.Express {
	const a = express();
	a.use(ownerUnlessAgentForTests);
	a.use(express.json());
	const router = express.Router();
	registerLimitsRoutes(router, deps);
	a.use('/api', router);
	return a;
}

describe('limits routes', () => {
	const view = { checkedAt: '2026-12-21T12:00:00.000Z', groups: [] };
	const deps = (over: Partial<LimitsControllerDeps> = {}): LimitsControllerDeps => ({
		view: jest.fn(async () => view),
		setBudget: jest.fn(() => ({ 'claude-code@key': 200 })),
		...over,
	});

	it('GET /system/limits answers the view', async () => {
		const res = await request(app(deps())).get('/api/system/limits');
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ success: true, data: view });
	});

	it('answers 503 while Crewly is starting, 500 for anything else', async () => {
		const starting = await request(app(deps({ view: async () => Promise.reject(new LimitsNotReadyError('Crewly is still starting.')) }))).get('/api/system/limits');
		expect(starting.status).toBe(503);
		expect(starting.body.error).toBe('Crewly is still starting.');
		const broken = await request(app(deps({ view: async () => Promise.reject(new Error('boom')) }))).get('/api/system/limits');
		expect(broken.status).toBe(500);
	});

	it('PUT /system/limits/budgets sets a limit, and clears it when no amount is given', async () => {
		const d = deps();
		const res = await request(app(d)).put('/api/system/limits/budgets').send({ target: 'claude-code@key', monthlyUsd: 200 });
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ success: true, data: { budgets: { 'claude-code@key': 200 } } });
		expect(d.setBudget).toHaveBeenCalledWith('claude-code@key', 200);
		await request(app(d)).put('/api/system/limits/budgets').send({ target: 'claude-code@key' });
		expect(d.setBudget).toHaveBeenLastCalledWith('claude-code@key', null);
	});

	it('answers 400 with the reason for an amount that is not valid', async () => {
		const d = deps({ setBudget: () => { throw new LimitsBudgetError('A monthly limit is an amount in USD above 0.'); } });
		const res = await request(app(d)).put('/api/system/limits/budgets').send({ target: 'claude-code@key', monthlyUsd: -1 });
		expect(res.status).toBe(400);
		expect(res.body.error).toBe('A monthly limit is an amount in USD above 0.');
	});

	it('refuses an agent that tries to change a limit', async () => {
		const d = deps();
		const res = await request(app(d)).put('/api/system/limits/budgets').set('X-Agent-Session', 'crewly-dev-1').send({ target: 'claude-code@key', monthlyUsd: 1 });
		expect(res.status).toBe(403);
		expect(d.setBudget).not.toHaveBeenCalled();
	});

	it('POST /system/limits/check asks the vendors, then answers the new view', async () => {
		const order: string[] = [];
		const d = deps({ check: jest.fn(async () => void order.push('check')), view: jest.fn(async () => (order.push('view'), view)) });
		const res = await request(app(d)).post('/api/system/limits/check');
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ success: true, data: view });
		expect(order).toEqual(['check', 'view']);
	});

	it('POST /system/limits/check with a target checks that login only, and refuses what is no target', async () => {
		const check = jest.fn(async () => undefined);
		const d = deps({ check });
		expect((await request(app(d)).post('/api/system/limits/check').send({ target: 'claude-code@work' })).status).toBe(200);
		expect(check).toHaveBeenLastCalledWith('claude-code@work');
		expect((await request(app(d)).post('/api/system/limits/check').send({})).status).toBe(200);
		expect(check).toHaveBeenLastCalledWith(undefined);
		for (const target of ['../x', 'claude code', 7, '']) {
			expect((await request(app(d)).post('/api/system/limits/check').send({ target })).status).toBe(400);
		}
		expect(check).toHaveBeenCalledTimes(2);
	});

	it('POST /system/limits/check answers 503 while Crewly is starting', async () => {
		const res = await request(app(deps({ check: async () => Promise.reject(new LimitsNotReadyError('Crewly is still starting.')) }))).post('/api/system/limits/check');
		expect(res.status).toBe(503);
	});
});
