/**
 * Tests for `GET /api/usage/breakdown`: owner only, checked parameters, a
 * short answer cache.
 */
import express from 'express';
import request from 'supertest';
import { agentAuthHeaders, ownerUnlessAgentForTests } from '../../middleware/caller-identity.testing.js';
import { USAGE_BREAKDOWN_CONSTANTS } from '../../constants.js';
import { registerUsageBreakdownRoutes } from './usage-breakdown.controller.js';

describe('GET /usage/breakdown', () => {
	const query = jest.fn(async (period: string, by: string) => ({ period, by, rows: [] }) as never);
	let now = 1_000_000;

	function app(): express.Express {
		const a = express();
		a.use(ownerUnlessAgentForTests);
		const router = express.Router();
		registerUsageBreakdownRoutes(router, { service: () => ({ query }), now: () => now });
		a.use('/api', router);
		return a;
	}

	beforeEach(() => {
		jest.clearAllMocks();
		now = 1_000_000;
	});

	it('answers today by agent when nothing is asked', async () => {
		const res = await request(app()).get('/api/usage/breakdown');
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ success: true, data: { period: 'today', by: 'agent', rows: [] } });
	});

	it('passes the period and the grouping on', async () => {
		const res = await request(app()).get('/api/usage/breakdown?period=month&by=task');
		expect(res.status).toBe(200);
		expect(query).toHaveBeenCalledWith('month', 'task');
	});

	it('refuses a period or grouping it does not know', async () => {
		const a = app();
		expect((await request(a).get('/api/usage/breakdown?period=year')).status).toBe(400);
		const res = await request(a).get('/api/usage/breakdown?by=project');
		expect(res.status).toBe(400);
		expect(res.body.code).toBe('invalid');
		expect(query).not.toHaveBeenCalled();
	});

	it('refuses an agent', async () => {
		const res = await request(app()).get('/api/usage/breakdown').set(agentAuthHeaders('ce-owen'));
		expect(res.status).toBe(403);
		expect(query).not.toHaveBeenCalled();
	});

	it('keeps an answer for a short while, per period and grouping', async () => {
		const a = app();
		await request(a).get('/api/usage/breakdown?period=7d&by=team');
		await request(a).get('/api/usage/breakdown?period=7d&by=team');
		expect(query).toHaveBeenCalledTimes(1);
		await request(a).get('/api/usage/breakdown?period=7d&by=model');
		expect(query).toHaveBeenCalledTimes(2);
		now += USAGE_BREAKDOWN_CONSTANTS.CACHE_MS;
		await request(a).get('/api/usage/breakdown?period=7d&by=team');
		expect(query).toHaveBeenCalledTimes(3);
	});

	it('answers 500 when the sum fails, and asks again next time', async () => {
		const a = app();
		query.mockRejectedValueOnce(new Error('ledger unreadable'));
		const res = await request(a).get('/api/usage/breakdown');
		expect(res.status).toBe(500);
		expect(res.body).toMatchObject({ success: false, code: 'failed' });
		expect((await request(a).get('/api/usage/breakdown')).status).toBe(200);
	});
});
