/**
 * Tests for the cleanup routes (service is faked).
 */

import express from 'express';
import request from 'supertest';
import { createCleanupRouter } from './cleanup.routes.js';
import { setCallerIdentity } from '../../middleware/caller-identity.middleware.js';
import type { CleanupService } from '../../services/cleanup/cleanup.service.js';

function appWith(service: Partial<CleanupService>, agent?: string) {
	const app = express();
	app.use(express.json());
	app.use((req, _res, next) => {
		setCallerIdentity(req, agent ? { kind: 'agent', session: agent, via: 'agent-badge' } : { kind: 'owner', via: 'owner-session' });
		next();
	});
	app.use('/api/cleanup', createCleanupRouter(() => service as CleanupService));
	return app;
}

describe('cleanup routes', () => {
	it('GET / returns the overview and passes ?fresh=1', async () => {
		const overview = jest.fn().mockResolvedValue({ suggestBytes: 5 });
		const app = appWith({ overview });
		expect((await request(app).get('/api/cleanup')).body).toEqual({ success: true, data: { suggestBytes: 5 } });
		await request(app).get('/api/cleanup?fresh=1');
		expect(overview.mock.calls).toEqual([[false], [true]]);
	});

	it('the owner cleans by id; ids are required', async () => {
		const clean = jest.fn().mockResolvedValue({ freedBytes: 9 });
		const app = appWith({ clean });
		expect((await request(app).post('/api/cleanup/clean').send({})).status).toBe(400);
		const res = await request(app).post('/api/cleanup/clean').send({ ids: ['a', 3, 'b'] });
		expect(res.body).toEqual({ success: true, data: { freedBytes: 9 } });
		expect(clean).toHaveBeenCalledWith(['a', 'b'], 'owner');
	});

	it('an agent cannot clean, restore or change the rules', async () => {
		const service = { clean: jest.fn(), restore: jest.fn(), setRules: jest.fn() };
		const app = appWith(service, 'crewly_team_dev-1');
		for (const [method, url] of [['post', '/clean'], ['post', '/restore'], ['put', '/rules']] as const) {
			const res = await request(app)[method](`/api/cleanup${url}`).send({ ids: ['a'], id: 'x' });
			expect(res.status).toBe(403);
			expect(res.body.error).toBe('owner_only');
		}
		expect(service.clean).not.toHaveBeenCalled();
		expect(service.restore).not.toHaveBeenCalled();
		expect(service.setRules).not.toHaveBeenCalled();
	});

	it('an agent may declare a folder, under its own name; a refusal is a 400 with the reason', async () => {
		const declareIntermediate = jest
			.fn()
			.mockResolvedValueOnce({ ok: true, rule: { id: 'r1' } })
			.mockResolvedValueOnce({ ok: false, error: 'is_a_repository' });
		const app = appWith({ declareIntermediate }, 'crewly_team_dev-1');
		const ok = await request(app).post('/api/cleanup/intermediates').send({ path: '/w/frames', afterDays: 14, label: 'Frames' });
		expect(ok.body).toEqual({ success: true, data: { id: 'r1' } });
		expect(declareIntermediate).toHaveBeenCalledWith({ path: '/w/frames', afterDays: 14, label: 'Frames', declaredBy: 'crewly_team_dev-1' });
		const no = await request(app).post('/api/cleanup/intermediates').send({ path: '/w/repo' });
		expect(no.status).toBe(400);
		expect(no.body.error).toBe('is_a_repository');
	});

	it('restore answers 404 for something not in the trash; rules take only known keys', async () => {
		const restore = jest.fn().mockResolvedValue(null);
		const setRules = jest.fn().mockResolvedValue({ trashDays: 3 });
		const app = appWith({ restore, setRules });
		expect((await request(app).post('/api/cleanup/restore').send({ id: 'gone' })).status).toBe(404);
		await request(app).put('/api/cleanup/rules').send({ trashDays: 3, evil: 1 });
		expect(setRules).toHaveBeenCalledWith({ trashDays: 3 });
	});
});
