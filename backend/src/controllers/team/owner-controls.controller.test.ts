import type { Request, Response } from 'express';
import type { ApiContext } from '../types.js';
import { createOwnerControls, parseLevel, type OwnerControlDeps } from './owner-controls.controller.js';

jest.mock('./team.controller.js', () => ({ stopTeamMember: jest.fn(), updateTeam: jest.fn(), updateTeamMember: jest.fn() }));
jest.mock('../../middleware/caller-identity.middleware.js', () => ({ isOwnerCaller: jest.fn() }));

const teams = [{ id: 't1', members: [{ id: 'm1', sessionName: 'crewly-dev-1' }] }];

function setup(owner = true) {
	const deps: OwnerControlDeps = {
		isOwner: () => owner,
		stopMember: jest.fn(async () => undefined),
		updateMember: jest.fn(async () => undefined),
		updateTeam: jest.fn(async () => undefined),
	};
	const ctx = { storageService: { getTeams: jest.fn(async () => teams) } } as unknown as ApiContext;
	const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response;
	return { deps, ctx, res, h: createOwnerControls(deps) };
}

const reqOf = (params: Record<string, string>, body: unknown = {}): Request => ({ params, body }) as unknown as Request;

describe('parseLevel', () => {
	it('takes the three levels, and empty or null as "follow the level above"', () => {
		expect(parseLevel({ level: 'ask-risky' })).toBe('ask-risky');
		expect(parseLevel({ level: '' })).toBe('');
		expect(parseLevel({ level: null })).toBe('');
	});
	it('refuses anything else', () => {
		expect(parseLevel({ level: 'root' })).toBeNull();
		expect(parseLevel({})).toBeNull();
		expect(parseLevel(undefined)).toBeNull();
	});
});

describe('owner controls', () => {
	it('stops the member a session belongs to', async () => {
		const { deps, ctx, res, h } = setup();
		const req = reqOf({ sessionName: 'crewly-dev-1' });
		await h.stopMemberBySession.call(ctx, req, res);
		expect(req.params).toMatchObject({ teamId: 't1', memberId: 'm1' });
		expect(deps.stopMember).toHaveBeenCalledTimes(1);
	});

	it('answers 404 for a session nobody has', async () => {
		const { deps, ctx, res, h } = setup();
		await h.stopMemberBySession.call(ctx, reqOf({ sessionName: 'nobody' }), res);
		expect(res.status).toHaveBeenCalledWith(404);
		expect(deps.stopMember).not.toHaveBeenCalled();
	});

	it('refuses anyone but the owner, on all three', async () => {
		const { deps, ctx, res, h } = setup(false);
		await h.stopMemberBySession.call(ctx, reqOf({ sessionName: 'crewly-dev-1' }), res);
		await h.setMemberLevelBySession.call(ctx, reqOf({ sessionName: 'crewly-dev-1' }, { level: 'full' }), res);
		await h.setTeamLevel.call(ctx, reqOf({ id: 't1' }, { level: 'full' }), res);
		expect((res.status as jest.Mock).mock.calls).toEqual([[403], [403], [403]]);
		expect(deps.stopMember).not.toHaveBeenCalled();
		expect(deps.updateMember).not.toHaveBeenCalled();
		expect(deps.updateTeam).not.toHaveBeenCalled();
	});

	it('hands the member update a body with the level and nothing else', async () => {
		const { deps, ctx, res, h } = setup();
		const req = reqOf({ sessionName: 'crewly-dev-1' }, { level: 'ask-all', systemPrompt: 'x', tier: 'strong' });
		await h.setMemberLevelBySession.call(ctx, req, res);
		expect(req.body).toEqual({ permissionLevel: 'ask-all' });
		expect(deps.updateMember).toHaveBeenCalledTimes(1);
	});

	it('hands the team update a body with the level and nothing else', async () => {
		const { deps, ctx, res, h } = setup();
		const req = reqOf({ id: 't1' }, { level: '', members: [] });
		await h.setTeamLevel.call(ctx, req, res);
		expect(req.body).toEqual({ permissionLevel: '' });
		expect(deps.updateTeam).toHaveBeenCalledTimes(1);
	});

	it('refuses a level that is not one', async () => {
		const { deps, ctx, res, h } = setup();
		await h.setTeamLevel.call(ctx, reqOf({ id: 't1' }, { level: 'everything' }), res);
		await h.setMemberLevelBySession.call(ctx, reqOf({ sessionName: 'crewly-dev-1' }, {}), res);
		expect((res.status as jest.Mock).mock.calls).toEqual([[400], [400]]);
		expect(deps.updateTeam).not.toHaveBeenCalled();
		expect(deps.updateMember).not.toHaveBeenCalled();
	});
});
