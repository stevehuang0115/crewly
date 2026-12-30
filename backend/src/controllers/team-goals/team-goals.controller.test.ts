/** Tests for `/api/team-goals`, over the real service on a temporary store. */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import express from 'express';
import request from 'supertest';
import type { ApiContext } from '../types.js';
import { setCallerIdentity, type CallerIdentity } from '../../middleware/caller-identity.middleware.js';
import { markOwner } from '../../middleware/caller-identity.testing.js';
import { MissionContextService } from '../../services/memory/mission-context.service.js';
import { KRTrackingService } from '../../services/v3/kr-tracking.service.js';
import { createTeamGoalsRouter } from './team-goals.controller.js';

describe('team goals', () => {
	let dir: string;
	let who: string;
	const before = process.env.CREWLY_MISSIONS_DIR;
	const teams = [{ id: 't1', name: 'Flopost', members: [{ sessionName: 'flopost-pia' }] }, { id: 't2', name: 'CE', members: [{ sessionName: 'ce-owen' }] }];

	const app = () => {
		const a = express();
		a.use(express.json());
		a.use((req, _res, next) => {
			if (who === 'owner') markOwner(req);
			else setCallerIdentity(req, { kind: 'agent', via: 'agent-badge', session: who } as CallerIdentity);
			next();
		});
		a.use('/', createTeamGoalsRouter({ storageService: { getTeams: async () => teams } } as unknown as ApiContext));
		return a;
	};
	const post = (url: string, body: object) => request(app()).post(url).send(body);

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-goals-'));
		process.env.CREWLY_MISSIONS_DIR = dir;
		who = 'owner';
	});
	afterEach(async () => {
		if (before === undefined) delete process.env.CREWLY_MISSIONS_DIR;
		else process.env.CREWLY_MISSIONS_DIR = before;
		await fs.rm(dir, { recursive: true, force: true });
	});

	it('sets a goal, follows it by a number, and ends it', async () => {
		const made = await post('/t1', { objective: '  1,000 paying users ' });
		expect(made.status).toBe(201);
		expect(made.body.data).toMatchObject({ objective: '1,000 paying users', status: 'active', proposed: false, progress: null, results: [] });
		const id = made.body.data.id as string;

		const added = await post(`/t1/${id}/results`, { title: 'Paying users', target: 1000 });
		expect(added.body.data.results[0]).toMatchObject({ title: 'Paying users', unit: '', current: 0, target: 1000, progress: 0, status: 'not_started' });
		const result = added.body.data.results[0].id as string;
		expect((await post(`/t1/${id}/results/${result}`, { current: 600 })).body.data).toMatchObject({ progress: 60, results: [{ current: 600, status: 'on_track' }] });
		expect((await post(`/t1/${id}/results/${result}`, { target: 600 })).body.data.results[0]).toMatchObject({ status: 'achieved', progress: 100 });
		expect((await post(`/t1/${id}/results/${result}`, { remove: true })).body.data.results).toEqual([]);

		expect((await post(`/t1/${id}`, { status: 'completed' })).body.data.status).toBe('completed');
		expect((await request(app()).get('/t1')).body.data).toHaveLength(1);
		expect((await request(app()).get('/t2')).body.data).toEqual([]);
	});

	it("shows how a result is accepted, and takes the owner's yes to it", async () => {
		const id = (await post('/t1', { objective: 'Publish weekly' })).body.data.id as string;
		await KRTrackingService.getInstance().create({ missionId: id, title: 'Videos out', metricType: 'number', baseline: 0, target: 4, unit: 'videos', measurementSource: 'manual', verification: { kind: 'check', how: 'Open the channel and count this month' } } as never);
		await post(`/t1/${id}/results`, { title: 'Plain number', target: 10 });
		const before = (await request(app()).get('/t1')).body.data[0];
		expect(before).toMatchObject({ toConfirm: 1, reached: false });
		const shown = before.results.find((r: { title: string }) => r.title === 'Videos out');
		expect(shown).toMatchObject({ accepted: { kind: 'check', how: 'Open the channel and count this month' }, confirmed: false, reached: false });
		expect(before.results.find((r: { title: string }) => r.title === 'Plain number')).toMatchObject({ confirmed: false });

		who = 'flopost-pia';
		expect((await post(`/t1/${id}/confirm`, {})).status).toBe(403);
		who = 'owner';
		const after = (await post(`/t1/${id}/confirm`, {})).body.data;
		expect(after.toConfirm).toBe(0);
		expect(after.results.find((r: { title: string }) => r.title === 'Videos out')).toMatchObject({ confirmed: true, reached: false });
		// Nothing left to say yes to.
		expect((await post(`/t1/${id}/confirm`, {})).status).toBe(409);
		expect((await post('/t2/' + id + '/confirm', {})).status).toBe(404);
	});

	it('starts nothing by itself: a goal has no review schedule', async () => {
		const { body } = await post('/t1', { objective: 'Grow' });
		const stored = JSON.parse(await fs.readFile(path.join(dir, `${body.data.id}.json`), 'utf-8'));
		expect(stored.policy.executionCadence).toBeUndefined();
	});

	it("reaches the team's agents through their prompt", async () => {
		await post('/t1', { objective: 'Grow to 1,000 users' });
		const read = async (teamId: string) => JSON.stringify(await MissionContextService.getInstance().getContextForAgent({ teamId, projectPath: '/nowhere', agentId: 'a' } as never));
		expect(await read('t1')).toContain('Grow to 1,000 users');
		expect(await read('t2')).not.toContain('Grow to 1,000 users');
	});

	it('lets an agent of the team record a number, and nothing else', async () => {
		const id = (await post('/t1', { objective: 'Grow' })).body.data.id as string;
		const result = (await post(`/t1/${id}/results`, { title: 'Users', target: 10 })).body.data.results[0].id as string;
		who = 'flopost-pia';
		expect((await post(`/t1/${id}/results/${result}`, { current: 5 })).body.data.progress).toBe(50);
		expect((await post(`/t1/${id}/results/${result}`, { current: 5, target: 5 })).status).toBe(403);
		expect((await post(`/t1/${id}`, { status: 'completed' })).status).toBe(403);
		expect((await post('/t1', { objective: 'Mine' })).status).toBe(403);
		who = 'ce-owen';
		expect((await post(`/t1/${id}/results/${result}`, { current: 9 })).status).toBe(403);
	});

	it('refuses what makes no sense, and what is not there', async () => {
		expect((await post('/t1', { objective: ' ' })).body.code).toBe('invalid');
		expect((await post('/nope', { objective: 'x' })).status).toBe(404);
		const id = (await post('/t1', { objective: 'Grow' })).body.data.id as string;
		expect((await post(`/t2/${id}`, { status: 'paused' })).status).toBe(404);
		expect((await post(`/t1/${id}/results`, { title: 'Users', target: 0 })).body.code).toBe('invalid');
		expect((await post(`/t1/${id}/results`, { title: 'Users', target: '10' })).body.code).toBe('invalid');
		expect((await post('/t1/..%2Fx', { status: 'paused' })).status).toBe(404);
	});
});
