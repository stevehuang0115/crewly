import express from 'express';
import request from 'supertest';
jest.mock('../../middleware/caller-identity.middleware.js', () => ({
	// Stand-in for the real identity check: the header says who is calling.
	ownerOnly: (agentBody: Record<string, unknown>) => (req: any, res: any, next: any) => {
		const who = req.headers['x-test-caller'];
		if (who === 'owner') return next();
		if (who === 'agent') return res.status(403).json(agentBody);
		return res.status(401).json({ success: false });
	},
}));
jest.mock('../../services/crewly-plugin/plugin-library.service.js', () => {
	const actual = jest.requireActual('../../services/crewly-plugin/plugin-library.service.js');
	return {
		...actual,
		createDefaultLibraryDeps: jest.fn(() => ({})),
		listPlugins: jest.fn(),
		listPluginTeams: jest.fn(),
		getPluginDetail: jest.fn(),
		installPluginById: jest.fn(),
		updatePluginById: jest.fn(),
		uninstallPluginById: jest.fn(),
		setPluginOwner: jest.fn(),
	};
});

import { createCrewlyPluginRouter } from './crewly-plugin.routes.js';
import * as lib from '../../services/crewly-plugin/plugin-library.service.js';
import { PluginSettingsService } from '../../services/crewly-plugin/plugin-settings.service.js';

const m = lib as jest.Mocked<typeof lib>;
const BASE = '/api/crewly-plugins';

describe('crewly-plugin library routes', () => {
	let app: express.Express;
	beforeEach(() => {
		jest.resetAllMocks();
		app = express();
		app.use(express.json());
		app.use(BASE, createCrewlyPluginRouter(new PluginSettingsService('/nonexistent'), {} as lib.PluginLibraryDeps));
	});

	it('lists plugins, teams and one detail, open to agents', async () => {
		m.listPlugins.mockResolvedValue({ items: [], registryReachable: true });
		m.listPluginTeams.mockResolvedValue({ teams: [], defaultTeam: null } as never);
		m.getPluginDetail.mockResolvedValue({ id: 'video-studio' } as never);
		expect((await request(app).get(BASE + '/').set('x-test-caller', 'agent')).body.data.registryReachable).toBe(true);
		expect((await request(app).get(BASE + '/teams')).status).toBe(200);
		expect((await request(app).get(BASE + '/video-studio')).body.data.id).toBe('video-studio');
	});

	it('installs with the chosen owner team', async () => {
		m.installPluginById.mockResolvedValue({ success: true } as never);
		const res = await request(app).post(BASE + '/video-studio/install').set('x-test-caller', 'owner').send({ ownerTeam: 'Marketing' });
		expect(res.status).toBe(200);
		expect(m.installPluginById).toHaveBeenCalledWith({}, 'video-studio', { ownerTeam: 'Marketing' });
	});

	it('answers 400 with the result when the installer reports a failure', async () => {
		m.installPluginById.mockResolvedValue({ success: false, message: 'nope' } as never);
		const res = await request(app).post(BASE + '/video-studio/install').set('x-test-caller', 'owner').send({});
		expect(res.status).toBe(400);
		expect(res.body.success).toBe(false);
	});

	it('uninstalls and passes deleteData only when it is exactly true', async () => {
		m.uninstallPluginById.mockResolvedValue({ success: true } as never);
		await request(app).post(BASE + '/video-studio/uninstall').set('x-test-caller', 'owner').send({ deleteData: 'true' });
		expect(m.uninstallPluginById).toHaveBeenLastCalledWith({}, 'video-studio', { deleteData: false });
		await request(app).post(BASE + '/video-studio/uninstall').set('x-test-caller', 'owner').send({ deleteData: true });
		expect(m.uninstallPluginById).toHaveBeenLastCalledWith({}, 'video-studio', { deleteData: true });
	});

	it('updates and changes the owner', async () => {
		m.updatePluginById.mockResolvedValue({ success: true } as never);
		m.setPluginOwner.mockResolvedValue({ team: 'Sam' } as never);
		expect((await request(app).post(BASE + '/video-studio/update').set('x-test-caller', 'owner')).status).toBe(200);
		const put = await request(app).put(BASE + '/video-studio/owner').set('x-test-caller', 'owner').send({ team: 'Sam' });
		expect(put.body.data.team).toBe('Sam');
		expect((await request(app).put(BASE + '/video-studio/owner').set('x-test-caller', 'owner').send({})).status).toBe(400);
	});

	it('refuses an agent (403) or anonymous caller (401) on every write and calls nothing', async () => {
		for (const [method, url] of [['post', '/video-studio/install'], ['post', '/video-studio/update'], ['post', '/video-studio/uninstall'], ['put', '/video-studio/owner']] as const) {
			expect((await request(app)[method](BASE + url).set('x-test-caller', 'agent').send({ team: 'x' })).status).toBe(403);
			expect((await request(app)[method](BASE + url).send({ team: 'x' })).status).toBe(401);
		}
		expect(m.installPluginById).not.toHaveBeenCalled();
		expect(m.updatePluginById).not.toHaveBeenCalled();
		expect(m.uninstallPluginById).not.toHaveBeenCalled();
		expect(m.setPluginOwner).not.toHaveBeenCalled();
	});

	it('maps library errors to their status', async () => {
		m.getPluginDetail.mockRejectedValue(new lib.PluginLibraryError('unknown', 404));
		expect((await request(app).get(BASE + '/ghost')).status).toBe(404);
		m.installPluginById.mockRejectedValue(new lib.PluginLibraryError('offline', 502));
		expect((await request(app).post(BASE + '/video-studio/install').set('x-test-caller', 'owner').send({})).status).toBe(502);
	});
});
