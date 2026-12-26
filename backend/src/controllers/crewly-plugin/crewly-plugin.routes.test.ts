import express from 'express';
import request from 'supertest';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
jest.mock('../../services/crewly-plugin/own-plugins.service.js', () => ({
	addOwnPlugin: () => ({ ok: true, item: { id: 'orders', name: 'Orders', version: '1.0.0' } }),
	recordOwnPluginTeam: jest.fn(),
}));
jest.mock('../../middleware/caller-identity.middleware.js', () => ({
	getCallerIdentity: (req: any) => ({ kind: req.headers['x-test-caller'] }),
	isOwnerCaller: (req: any) => req.headers['x-test-caller'] === 'owner',
	callerAgentSession: (req: any) => (req.headers['x-test-caller'] === 'agent' ? 'pia' : undefined),
	// Stand-in for the real identity check: the header says who is calling.
	ownerOnly: (agentBody: Record<string, unknown>) => (req: any, res: any, next: any) => {
		const who = req.headers['x-test-caller'];
		if (who === 'owner') return next();
		if (who === 'agent') return res.status(403).json(agentBody);
		return res.status(401).json({ success: false });
	},
}));

import { recordOwnPluginTeam } from '../../services/crewly-plugin/own-plugins.service.js';
import { createCrewlyPluginRouter } from './crewly-plugin.routes.js';
import { PluginSettingsService } from '../../services/crewly-plugin/plugin-settings.service.js';

describe('crewly-plugin routes', () => {
	let dir: string;
	let app: express.Express;
	let svc: PluginSettingsService;

	beforeEach(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'plugin-routes-'));
		svc = new PluginSettingsService(dir);
		await svc.applyManifest('video-studio', { schema: { properties: { clipLength: { type: 'number', minimum: 1 } } }, defaults: { clipLength: 8 } }, { storyboard: 'default' });
		app = express();
		app.use(express.json());
		app.use('/api/crewly-plugins', createCrewlyPluginRouter(svc));
	});
	afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

	it('GET settings returns values, schema and defaults', async () => {
		const res = await request(app).get('/api/crewly-plugins/video-studio/settings');
		expect(res.status).toBe(200);
		expect(res.body.data.values).toEqual({ clipLength: 8 });
		expect(res.body.data.defaults).toEqual({ clipLength: 8 });
	});
	it('PUT settings saves valid values and 400s on invalid ones', async () => {
		const ok = await request(app).put('/api/crewly-plugins/video-studio/settings').set('x-test-caller', 'owner').send({ values: { clipLength: 12 } });
		expect(ok.status).toBe(200);
		expect(ok.body.data.values.clipLength).toBe(12);
		for (const body of [{ values: { clipLength: 'x' } }, { values: { nope: 1 } }, {}, { values: [1] }]) {
			expect((await request(app).put('/api/crewly-plugins/video-studio/settings').set('x-test-caller', 'owner').send(body)).status).toBe(400);
		}
	});
	it('refuses writes from an agent (403) or an anonymous caller (401) and writes nothing', async () => {
		const url = '/api/crewly-plugins/video-studio';
		expect((await request(app).put(url + '/settings').set('x-test-caller', 'agent').send({ values: { clipLength: 3 } })).status).toBe(403);
		expect((await request(app).put(url + '/prompts/storyboard').send({ text: 'x' })).status).toBe(401);
		expect((await request(app).delete(url + '/prompts/storyboard').set('x-test-caller', 'agent')).status).toBe(403);
		expect((await svc.getSettings('video-studio')).values.clipLength).toBe(8);
		expect((await svc.getPrompt('video-studio', 'storyboard')).override).toBeUndefined();
		// Reads stay open to agents.
		expect((await request(app).get(url + '/settings').set('x-test-caller', 'agent')).status).toBe(200);
	});
	it('POST /own records the offering agent\'s team, from the session and not the body', async () => {
		const own = express();
		own.use(express.json());
		own.use('/p', createCrewlyPluginRouter(svc, undefined, async (session) => (session === 'pia' ? 't-flopost' : undefined)));
		expect((await request(own).post('/p/own').set('x-test-caller', 'owner').send({ dir: '/d', ownerTeam: 'x' })).status).toBe(201);
		expect(recordOwnPluginTeam).not.toHaveBeenCalled();
		expect((await request(own).post('/p/own').set('x-test-caller', 'agent').send({ dir: '/d', ownerTeam: 'x' })).status).toBe(201);
		expect(recordOwnPluginTeam).toHaveBeenCalledWith('orders', 't-flopost');
	});
	it('refuses a traversal id with 400', async () => {
		expect((await request(app).get('/api/crewly-plugins/..%2Fx/settings')).status).toBe(400);
	});
	it('prompts: list, save override, flag default change, reset', async () => {
		expect((await request(app).get('/api/crewly-plugins/video-studio/prompts')).body.data[0].name).toBe('storyboard');
		const put = await request(app).put('/api/crewly-plugins/video-studio/prompts/storyboard').set('x-test-caller', 'owner').send({ text: 'mine' });
		expect(put.body.data.override).toBe('mine');
		await svc.applyManifest('video-studio', undefined, { storyboard: 'default v2' });
		expect((await request(app).get('/api/crewly-plugins/video-studio/prompts/storyboard')).body.data.defaultChangedSinceEdit).toBe(true);
		const del = await request(app).delete('/api/crewly-plugins/video-studio/prompts/storyboard').set('x-test-caller', 'owner');
		expect(del.body.data.source).toBe('default');
	});
	it('400s on a bad prompt name or missing text', async () => {
		expect((await request(app).put('/api/crewly-plugins/video-studio/prompts/a.b').set('x-test-caller', 'owner').send({ text: 'x' })).status).toBe(400);
		expect((await request(app).put('/api/crewly-plugins/video-studio/prompts/storyboard').set('x-test-caller', 'owner').send({})).status).toBe(400);
	});
});
