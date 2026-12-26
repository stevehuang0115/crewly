import { createProductionBoardSources, liveAgentStatus } from './board.sources.js';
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

	it('shows a member by whether its session is running, not by what its record last said', async () => {
		const storage = {
			getTeams: async () => [
				{
					id: 't-web',
					name: 'Web',
					members: [member('finn', 'developer', { agentStatus: 'inactive' }), member('nora', 'developer', { agentStatus: 'active' }), member('zoe', 'developer', { agentStatus: 'inactive' }), member('sam', 'developer', { agentStatus: 'suspended' })],
				},
			],
			getProjects: async () => [],
		} as unknown as StorageService;
		const live = new Set(['eng-finn', 'eng-sam']);
		const status = async (sessionRunning?: (s: string) => boolean | null): Promise<Record<string, string | undefined>> => {
			const teams = await createProductionBoardSources({ storage, ...(sessionRunning ? { sessionRunning } : {}) }).teams();
			return Object.fromEntries(teams[1].members.map((m) => [m.id, m.agentStatus]));
		};
		// Idle with a live session is active (the board says "idle"); no session is inactive ("stopped")
		expect(await status((s) => live.has(s))).toEqual({ finn: 'active', nora: 'inactive', zoe: 'inactive', sam: 'suspended' });
		// When sessions cannot be read, the record is all there is
		expect(await status(() => null)).toEqual({ finn: 'inactive', nora: 'active', zoe: 'inactive', sam: 'suspended' });
		expect(await status()).toEqual({ finn: 'inactive', nora: 'active', zoe: 'inactive', sam: 'suspended' });
		expect(await status(() => { throw new Error('boom'); })).toMatchObject({ finn: 'inactive' });
		// The orchestrator's row follows the same rule
		const orc = async (on: boolean | null): Promise<string | undefined> => (await createProductionBoardSources({ storage, sessionRunning: () => on }).teams())[0].members[0].agentStatus;
		expect([await orc(true), await orc(false), await orc(null)]).toEqual(['active', 'inactive', 'active']);
	});

	it('liveAgentStatus keeps a start in progress and a known status of a running agent', () => {
		expect(liveAgentStatus('starting', false)).toBe('starting');
		expect(liveAgentStatus('started', true)).toBe('started');
		expect(liveAgentStatus(undefined, true)).toBe('active');
		expect(liveAgentStatus(undefined, false)).toBe('inactive');
	});
});
