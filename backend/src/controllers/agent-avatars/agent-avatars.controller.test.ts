/**
 * Tests for `GET /api/agent-avatars` and the owner-only `POST`.
 */

import type { Request, Response } from 'express';
import type { ApiContext } from '../types.js';
import { setCallerIdentity, type CallerIdentity } from '../../middleware/caller-identity.middleware.js';
import { markOwner } from '../../middleware/caller-identity.testing.js';
import { AgentAvatarError, type AgentAvatarService } from '../../services/agent/agent-avatar.service.js';
import { createAgentAvatarRouter, listAgentAvatars, setAgentAvatar, setAgentAvatarService } from './agent-avatars.controller.js';

type TestRes = Response & { statusCode: number; body: unknown };

function res(): TestRes {
	const r = { statusCode: 200, body: undefined as unknown } as unknown as TestRes;
	const self = r as unknown as Record<string, unknown>;
	self.status = jest.fn((code: number) => {
		r.statusCode = code;
		return r;
	});
	self.json = jest.fn((body: unknown) => {
		r.body = body;
		return r;
	});
	return r;
}

function req(identity: 'owner' | 'relay-owner' | string | null, body: unknown = {}): Request {
	const r = { headers: {}, params: {}, body } as unknown as Request;
	if (identity === 'owner') markOwner(r);
	else if (identity === 'relay-owner') setCallerIdentity(r, { kind: 'relay-owner', via: 'relay' } as unknown as CallerIdentity);
	else if (identity) setCallerIdentity(r, { kind: 'agent', via: 'agent-badge', session: identity } as CallerIdentity);
	else setCallerIdentity(r, { kind: 'anonymous', via: 'none' } as unknown as CallerIdentity);
	return r;
}

describe('agent avatars controller', () => {
	const service = { list: jest.fn(), set: jest.fn() };
	const ctx = { storageService: { getTeams: jest.fn() } } as unknown as ApiContext;

	beforeEach(() => {
		jest.clearAllMocks();
		setAgentAvatarService(service as unknown as AgentAvatarService);
	});
	afterAll(() => setAgentAvatarService(null));

	it('lists every avatar of the machine in one answer, for any caller', async () => {
		service.list.mockResolvedValue({ 'mkt-ella': { type: 'emoji', value: '🦊' } });
		const r = res();
		await listAgentAvatars.call(ctx, req('mkt-ella'), r);
		expect(r.statusCode).toBe(200);
		expect(r.body).toEqual({ success: true, data: { avatars: { 'mkt-ella': { type: 'emoji', value: '🦊' } } } });
	});

	describe('a team\'s logo', () => {
		const logo = { type: 'emoji', value: '🎬' };
		const teams = [
			{ id: 't1', name: 'Flopost', members: [{ sessionName: 'flopost-pia' }] },
			{ id: 't2', name: 'CE', members: [{ sessionName: 'ce-owen' }] },
		];
		const post = async (who: string | null, team: unknown): Promise<TestRes> => {
			(ctx.storageService.getTeams as jest.Mock).mockResolvedValue(teams);
			service.set.mockResolvedValue(logo);
			const r = res();
			await setAgentAvatar.call(ctx, req(who, { team, avatar: logo }), r);
			return r;
		};

		it('is set by the owner for any team, and by an agent for its own', async () => {
			expect((await post('owner', 't2')).body).toEqual({ success: true, data: { session: 'team.t2', avatar: logo } });
			expect((await post('relay-owner', 'flopost')).statusCode).toBe(200);
			expect((await post('flopost-pia', true)).body).toMatchObject({ data: { session: 'team.t1' } });
			expect((await post('flopost-pia', 'Flopost')).statusCode).toBe(200);
			expect((await post('crewly-orc', 'CE')).statusCode).toBe(200);
			expect(service.set).toHaveBeenLastCalledWith('team.t2', logo);
		});

		it('is not set by an agent of another team, a caller nobody knows, or for a team that is not here', async () => {
			expect(await post('flopost-pia', 'CE')).toMatchObject({ statusCode: 403, body: { code: 'not_allowed' } });
			expect((await post(null, 't1')).statusCode).toBeGreaterThanOrEqual(401);
			expect((await post('owner', 'nope')).statusCode).toBe(404);
			expect((await post('someone-else', true)).statusCode).toBe(404);
			expect(service.set).not.toHaveBeenCalled();
		});

		it('gives an agent no way to set an avatar', async () => {
			const r = res();
			await setAgentAvatar.call(ctx, req('flopost-pia', { session: 'flopost-pia', avatar: logo }), r);
			expect(r.statusCode).toBe(403);
		});
	});

	it('lets the owner set an avatar', async () => {
		service.set.mockResolvedValue({ type: 'color', value: '#dc2626' });
		const r = res();
		await setAgentAvatar.call(ctx, req('owner', { session: 'mkt-ella', avatar: { type: 'color', value: '#DC2626' } }), r);
		expect(service.set).toHaveBeenCalledWith('mkt-ella', { type: 'color', value: '#DC2626' });
		expect(r.body).toEqual({ success: true, data: { session: 'mkt-ella', avatar: { type: 'color', value: '#dc2626' } } });
	});

	it('lets the owner set one from the portal (over the relay) and take it away', async () => {
		service.set.mockResolvedValue(null);
		const r = res();
		await setAgentAvatar.call(ctx, req('relay-owner', { session: 'mkt-ella', avatar: null }), r);
		expect(service.set).toHaveBeenCalledWith('mkt-ella', null);
		expect(r.body).toEqual({ success: true, data: { session: 'mkt-ella', avatar: null } });
	});

	it('refuses an agent with 403 and changes nothing', async () => {
		const r = res();
		await setAgentAvatar.call(ctx, req('mkt-ella', { session: 'mkt-ella', avatar: { type: 'emoji', value: '🦊' } }), r);
		expect(r.statusCode).toBe(403);
		expect((r.body as { code: string }).code).toBe('owner_only');
		expect(service.set).not.toHaveBeenCalled();
	});

	it('refuses a caller with no owner credential with 401', async () => {
		const r = res();
		await setAgentAvatar.call(ctx, req(null, { session: 'mkt-ella', avatar: null }), r);
		expect(r.statusCode).toBe(401);
		expect(service.set).not.toHaveBeenCalled();
	});

	it('answers a refused avatar with its status and code', async () => {
		service.set.mockRejectedValue(new AgentAvatarError('The picture is too large', 'too_large', 413));
		const r = res();
		await setAgentAvatar.call(ctx, req('owner', { session: 'mkt-ella', avatar: { type: 'image', value: 'x' } }), r);
		expect(r.statusCode).toBe(413);
		expect(r.body).toEqual({ success: false, error: 'The picture is too large', code: 'too_large' });
	});

	it('answers 500 with a code when saving fails', async () => {
		service.set.mockRejectedValue(new Error('disk full'));
		const r = res();
		await setAgentAvatar.call(ctx, req('owner', { session: 'mkt-ella', avatar: null }), r);
		expect(r.statusCode).toBe(500);
		expect((r.body as { code: string }).code).toBe('failed');
	});

	it('knows an agent by a team member session or the orchestrator, when it builds its own service', async () => {
		setAgentAvatarService(null);
		const getTeams = (ctx.storageService as unknown as { getTeams: jest.Mock }).getTeams;
		getTeams.mockResolvedValue([{ id: 't', name: 'Marketing', members: [{ id: 'm', name: 'Ella', sessionName: '', agentId: 'mkt-ella' }] }]);
		const r = res();
		await setAgentAvatar.call(ctx, req('owner', { session: 'mkt-ghost', avatar: { type: 'emoji', value: '🦊' } }), r);
		expect(r.statusCode).toBe(404);
		expect((r.body as { code: string }).code).toBe('unknown_agent');
	});

	it('routes GET and POST on the root', () => {
		const router = createAgentAvatarRouter(ctx) as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> };
		const routes = router.stack.flatMap((l) => (l.route ? [`${Object.keys(l.route.methods)[0]} ${l.route.path}`] : []));
		expect(routes).toEqual(['get /', 'post /']);
	});
});
