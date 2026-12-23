import { createProductionBoardSources } from './board.sources.js';
import type { StorageService } from '../core/storage.service.js';

const member = (id: string, role: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
	id,
	name: id,
	sessionName: `eng-${id}`,
	role,
	runtimeType: 'claude-code',
	agentStatus: 'active',
	workingStatus: 'idle',
	...over,
});

function sourcesOver(teams: unknown[]): ReturnType<typeof createProductionBoardSources> {
	const storage = { getTeams: async () => teams, getProjects: async () => [] } as unknown as StorageService;
	return createProductionBoardSources({ storage });
}

describe('createProductionBoardSources: teams', () => {
	it('carries the parent team, the leaders and who each member reports to', async () => {
		const teams = await sourcesOver([
			{ id: 't-eng', name: 'Eng', members: [] },
			{
				id: 't-web',
				name: 'Web',
				parentTeamId: 't-eng',
				leaderId: 'lea',
				members: [member('lea', 'team-leader'), member('dan', 'developer', { parentMemberId: 'lea', hierarchyLevel: 2 })],
			},
			{ id: 't-old', name: 'Old', archived: true, parentTeamId: 't-eng', members: [] },
		]).teams();
		expect(teams.map((t) => t.teamId)).toEqual(['orchestrator', 't-eng', 't-web']);
		expect(teams[0]).not.toHaveProperty('parentTeamId');
		expect(teams[1]).not.toHaveProperty('parentTeamId');
		const web = teams[2];
		expect(web.parentTeamId).toBe('t-eng');
		expect(web.leaders).toEqual([web.members[0].session]);
		expect(web.members[0]).not.toHaveProperty('parentMemberId');
		expect(web.members[1]).toMatchObject({ id: 'dan', parentMemberId: 'lea' });
	});
});
