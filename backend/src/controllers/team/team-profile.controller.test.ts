import type { Request, Response } from 'express';
import type { Team } from '../../types/index.js';
import type { ApiContext } from '../types.js';

const mockReject = jest.fn((..._args: unknown[]) => false);
jest.mock('../../middleware/caller-identity.middleware.js', () => ({ rejectNonOwner: (...a: unknown[]) => mockReject(...a) }));
const mockUpdate = jest.fn(async (req: Request, res: Response) => { res.json({ success: true, data: req.body }); });
jest.mock('./team.controller.js', () => ({ updateTeam: function (this: unknown, req: Request, res: Response) { return mockUpdate(req, res); } }));

import { getTeamProfile, parseTeamProfile, setTeamProfile, teamAndBelow } from './team-profile.controller.js';

const team = (id: string, name: string, extra: Partial<Team> = {}): Team => ({ id, name, members: [], projectIds: [], createdAt: '', updatedAt: '', ...extra }) as unknown as Team;
const ce = team('ce', 'CE', { description: 'All of CE', leaderIds: ['m1'], members: [{ id: 'm1', name: 'Owen', sessionName: 'ce-owen', role: 'tech-lead' }, { id: 'm2', name: 'New', sessionName: '', role: 'developer' }] } as unknown as Partial<Team>);
const teams = [ce, team('posts', 'CE Posts', { parentTeamId: 'ce' }), team('deep', 'Deep', { parentTeamId: 'posts' }), team('ops', 'Ops'), team('old', 'Old', { archived: true } as Partial<Team>)];
const context = { storageService: { getTeams: async () => teams } } as unknown as ApiContext;

function call(handler: typeof getTeamProfile, id: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
	const out = { status: 200, body: {} as Record<string, unknown> };
	const res = { status: (s: number) => { out.status = s; return res; }, json: (b: Record<string, unknown>) => { out.body = b; return res; } } as unknown as Response;
	return handler.call(context, { params: { id }, body } as unknown as Request, res).then(() => out);
}

beforeEach(() => { mockReject.mockReturnValue(false); mockUpdate.mockClear(); });

describe('team profile', () => {
	it('reads what can be edited, and offers no team below it as the one above', async () => {
		const { body } = await call(getTeamProfile, 'ce');
		expect(body.data).toEqual({ id: 'ce', name: 'CE', description: 'All of CE', parentTeamId: null, leads: ['ce-owen'], members: [{ session: 'ce-owen', name: 'Owen', role: 'tech-lead' }], parents: [{ id: 'ops', name: 'Ops' }] });
		expect((await call(getTeamProfile, 'nope')).status).toBe(404);
		expect((await call(getTeamProfile, 'orchestrator')).status).toBe(404);
	});

	it('saves only the three fields, through the usual team edit', async () => {
		const { body } = await call(setTeamProfile, 'posts', { name: '  Posts   team ', description: ' x ', parentTeamId: 'ops', members: [], permissionLevel: 'full' });
		expect(body.data).toEqual({ name: 'Posts team', description: 'x', parentTeamId: 'ops' });
		expect((await call(setTeamProfile, 'posts', { parentTeamId: '' })).body.data).toEqual({ parentTeamId: null });
	});

	it('is the owner\'s alone', async () => {
		mockReject.mockReturnValue(true);
		await call(setTeamProfile, 'ce', { name: 'X' });
		expect(mockUpdate).not.toHaveBeenCalled();
	});

	it('refuses a bad name, one that is taken, and a loop of teams', async () => {
		expect((await call(setTeamProfile, 'ce', { name: '  ' })).body.code).toBe('bad_name');
		expect((await call(setTeamProfile, 'ce', { name: 'x'.repeat(61) })).body.code).toBe('bad_name');
		expect(await call(setTeamProfile, 'ce', { name: 'ops' })).toMatchObject({ status: 409, body: { code: 'name_taken' } });
		for (const parentTeamId of ['ce', 'posts', 'deep', 'gone', 5]) expect((await call(setTeamProfile, 'ce', { parentTeamId })).body.code).toBe('bad_parent');
		expect((await call(setTeamProfile, 'ce', { members: [] })).body.code).toBe('nothing');
		expect(mockUpdate).not.toHaveBeenCalled();
	});

	it('a different case of its own name is a rename, not a clash; a loop already in the data ends', () => {
		expect(parseTeamProfile({ name: 'ce' }, ce, teams)).toEqual({ change: { name: 'ce' } });
		expect([...teamAndBelow([team('a', 'A', { parentTeamId: 'b' }), team('b', 'B', { parentTeamId: 'a' })], 'a')].sort()).toEqual(['a', 'b']);
	});
});
