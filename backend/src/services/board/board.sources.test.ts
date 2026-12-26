import { createProductionBoardSources } from './board.sources.js';
import type { StorageService } from '../core/storage.service.js';
import { DecisionService } from '../decisions/decision.service.js';
import { RequestService } from '../v3/request.service.js';
import * as intakeModule from '../v3/ticket-intake.service.js';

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

describe('createProductionBoardSources: what waits for the owner (the rule Home lists by)', () => {
	afterEach(() => jest.restoreAllMocks());

	it('decisions: an open card waits, a parked one does not', async () => {
		const d = (id: string, status: string) => ({ id, status, question: `Question ${id}`, asker: 'crewly-orc', createdAt: '2026-11-27T00:00:00.000Z' });
		jest.spyOn(DecisionService, 'getInstance').mockReturnValue({ list: async () => [d('D-1', 'open'), d('D-2', 'parked')] } as unknown as DecisionService);
		expect((await sourcesOver([]).decisions()).map((x) => x.id)).toEqual(['D-1']);
	});

	it('tickets: work the owner went on talking past stays in its column but is marked as not waiting', async () => {
		const at = (h: number): string => new Date(Date.UTC(2026, 11, 24, h)).toISOString();
		const req = (id: string, over: Record<string, unknown> = {}) => ({
			id,
			ticketNumber: 1,
			requiresConfirmation: true,
			status: 'waiting_confirmation',
			createdAt: at(1),
			submittedAt: at(5),
			updatedAt: at(5),
			origin: { author: 'OWNER', threadRef: `slack:C1:${id}` },
			...over,
		});
		const all = [
			req('waits'),
			req('talked-past', { discussion: [{ at: at(6), author: 'OWNER', text: 'next thing' }] }),
			req('no-confirmation', { requiresConfirmation: false }),
		];
		jest.spyOn(RequestService, 'getInstance').mockReturnValue({ listAll: async () => all } as unknown as RequestService);
		jest.spyOn(intakeModule, 'getTicketIntakeService').mockReturnValue({
			toListItem: async (r: { id: string; updatedAt: string; submittedAt: string }) => ({ id: r.id, title: r.id, kind: 'task', column: 'to_review', submittedAt: r.submittedAt, updatedAt: r.updatedAt }),
		} as unknown as ReturnType<typeof intakeModule.getTicketIntakeService>);
		const tickets = await sourcesOver([]).tickets();
		expect(tickets.map((t) => [t.id, t.column, t.notWaiting ?? false])).toEqual([
			['waits', 'to_review', false],
			['talked-past', 'to_review', true],
			['no-confirmation', 'to_review', true],
		]);
	});
});
