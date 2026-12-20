import express from 'express';
import request from 'supertest';
jest.mock('../../middleware/caller-identity.middleware.js', () => ({
	ownerOnly: (agentBody: Record<string, unknown>) => (req: any, res: any, next: any) => {
		const who = req.headers['x-test-caller'];
		if (who === 'owner') return next();
		if (who === 'agent') return res.status(403).json(agentBody);
		return res.status(401).json({ success: false });
	},
}));

import { createCrewlyPluginRouter } from './crewly-plugin.routes.js';
import { PluginApiError, type PluginApiService } from '../../services/crewly-plugin/plugin-api.service.js';

describe('crewly-plugin API routes', () => {
	const api = {
		list: jest.fn(async () => ({ plugins: [], signedIn: true, registryError: null })),
		get: jest.fn(async (id: string) => { if (id === 'nope') throw new PluginApiError('not_found', 404, 'no'); return { plugin: { id } }; }),
		getJob: jest.fn((id: string) => ({ jobId: id })),
		startInstall: jest.fn(async () => ({ jobId: 'j1' })),
		startUninstall: jest.fn(async () => ({ jobId: 'j2' })),
		setOwner: jest.fn(async () => ({ id: 'x' })),
	};
	let app: express.Express;
	beforeEach(() => {
		jest.clearAllMocks();
		app = express();
		app.use(express.json());
		app.use('/api/crewly-plugins', createCrewlyPluginRouter({} as never, () => api as unknown as PluginApiService));
	});

	it('lists plugins and reads one', async () => {
		expect((await request(app).get('/api/crewly-plugins')).body.data.signedIn).toBe(true);
		expect((await request(app).get('/api/crewly-plugins/clip-board')).body.data.plugin.id).toBe('clip-board');
	});
	it('serves jobs before /:id', async () => {
		const res = await request(app).get('/api/crewly-plugins/jobs/abc');
		expect(res.body.data.jobId).toBe('abc');
		expect(api.get).not.toHaveBeenCalled();
	});
	it('turns a PluginApiError into its status and code', async () => {
		const res = await request(app).get('/api/crewly-plugins/nope');
		expect(res.status).toBe(404);
		expect(res.body).toMatchObject({ success: false, error: 'not_found' });
	});
	it('refuses agents and anonymous callers on every write, touching nothing', async () => {
		const writes: Array<['post' | 'put', string]> = [['post', 'install'], ['post', 'uninstall'], ['put', 'owner']];
		for (const [m, p] of writes) {
			const a = await request(app)[m](`/api/crewly-plugins/clip-board/${p}`).set('x-test-caller', 'agent').send({ version: '1', ownerTeam: 't' });
			expect(a.status).toBe(403);
			expect(a.body.error).toBe('owner_only');
			expect((await request(app)[m](`/api/crewly-plugins/clip-board/${p}`).send({})).status).toBe(401);
		}
		expect(api.startInstall).not.toHaveBeenCalled();
		expect(api.startUninstall).not.toHaveBeenCalled();
		expect(api.setOwner).not.toHaveBeenCalled();
	});
	it('lets the owner start jobs (202) and set the owner', async () => {
		const i = await request(app).post('/api/crewly-plugins/clip-board/install').set('x-test-caller', 'owner').send({ version: '1.1.0' });
		expect(i.status).toBe(202);
		expect(api.startInstall).toHaveBeenCalledWith('clip-board', { version: '1.1.0' });
		expect((await request(app).post('/api/crewly-plugins/clip-board/uninstall').set('x-test-caller', 'owner').send({})).status).toBe(202);
		expect((await request(app).put('/api/crewly-plugins/clip-board/owner').set('x-test-caller', 'owner').send({ ownerTeam: 'ops' })).status).toBe(200);
	});
});
