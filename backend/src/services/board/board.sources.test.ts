import { createProductionBoardSources, liveAgentStatus } from './board.sources.js';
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
