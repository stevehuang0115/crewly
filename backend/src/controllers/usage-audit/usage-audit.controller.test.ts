/**
 * Tests for the team usage audit endpoint: who may see which team, the
 * window, and the cache.
 */

import type { Request, Response } from 'express';
import { setCallerIdentity, type CallerIdentity } from '../../middleware/caller-identity.middleware.js';
import { markOwner } from '../../middleware/caller-identity.testing.js';
import type { Team, TeamMember } from '../../types/index.js';
import type { UsageAuditQuery, UsageAuditReport } from '../../services/usage-audit/usage-audit.service.js';
import { clearUsageAuditCache, createUsageAuditHandler, createUsageAuditHandlers, findTeam, resolveAuditAccess, toAuditTeam } from './usage-audit.controller.js';

const m = (over: Partial<TeamMember>) => ({ id: 'x', name: 'X', sessionName: 'x', role: 'developer', agentStatus: 'active', workingStatus: 'idle', ...over }) as TeamMember;
const CE = {
	id: 't-ce',
	name: 'CE',
	leaderIds: ['o'],
	members: [m({ id: 'o', name: 'Owen', sessionName: 'ce-owen', role: 'tech-lead' }), m({ id: 'v', name: 'Vera', sessionName: 'ce-vera' })],
} as Team;
const TT = {
	id: 't-tt',
	name: 'Think Tank',
	leaderIds: ['a'],
	members: [m({ id: 'a', name: 'Atlas', sessionName: 'tt-atlas', role: 'team-leader' })],
} as Team;
const TEAMS = [CE, TT];

type TestRes = Response & { statusCode: number; body: { success: boolean; error?: string; data?: unknown } };
function res(): TestRes {
	const r = { statusCode: 200, body: undefined } as unknown as TestRes;
	const self = r as unknown as Record<string, unknown>;
	self.status = jest.fn((code: number) => {
		r.statusCode = code;
		return r;
	});
	self.json = jest.fn((body: TestRes['body']) => {
		r.body = body;
		return r;
	});
	return r;
}

function req(caller: string | 'owner' | 'anonymous', query: Record<string, string> = {}, body?: Record<string, unknown>): Request {
	const r = { headers: {}, query, body } as unknown as Request;
	if (caller === 'owner') markOwner(r);
	else if (caller === 'anonymous') setCallerIdentity(r, { kind: 'anonymous', via: 'none' } as CallerIdentity);
	else setCallerIdentity(r, { kind: 'agent', via: 'agent-badge', session: caller } as CallerIdentity);
	return r;
}

const REPORT = { team: { id: 't-ce', name: 'CE' }, summary: 'ok' } as unknown as UsageAuditReport;

describe('usage-audit controller', () => {
	beforeEach(() => clearUsageAuditCache());

	describe('resolveAuditAccess', () => {
		it('lets a lead audit its own team, by default and by name or id', () => {
			expect(resolveAuditAccess(req('ce-owen'), TEAMS, undefined)).toEqual({ team: CE });
			expect(resolveAuditAccess(req('ce-owen'), TEAMS, 'ce')).toEqual({ team: CE });
			expect(resolveAuditAccess(req('ce-owen'), TEAMS, 't-ce')).toEqual({ team: CE });
		});

		it('refuses another team, a non-lead member and a stranger', () => {
			expect(resolveAuditAccess(req('ce-owen'), TEAMS, 'Think Tank')).toMatchObject({ status: 403 });
			expect(resolveAuditAccess(req('ce-vera'), TEAMS, undefined)).toMatchObject({ status: 403 });
			expect(resolveAuditAccess(req('nobody'), TEAMS, undefined)).toMatchObject({ status: 403 });
			expect(resolveAuditAccess(req('ce-owen'), TEAMS, 'missing')).toMatchObject({ status: 404 });
		});

		it('lets the owner and the orchestrator audit any team they name', () => {
			expect(resolveAuditAccess(req('owner'), TEAMS, 'Think Tank')).toEqual({ team: TT });
			expect(resolveAuditAccess(req('owner'), TEAMS, undefined)).toMatchObject({ status: 400 });
			expect(resolveAuditAccess(req('crewly-orc'), TEAMS, 'CE')).toEqual({ team: CE });
		});

		it('refuses a caller with no identity', () => {
			expect(resolveAuditAccess(req('anonymous'), TEAMS, 'CE')).toMatchObject({ status: 401 });
		});
	});

	it('finds teams by id first, then name', () => {
		expect(findTeam(TEAMS, 't-tt')).toBe(TT);
		expect(findTeam(TEAMS, 'THINK TANK')).toBe(TT);
		expect(findTeam(TEAMS, 'nope')).toBeUndefined();
	});

	it('maps a team to its sessions', () => {
		expect(toAuditTeam(CE)).toEqual({ id: 't-ce', name: 'CE', members: [{ session: 'ce-owen', name: 'Owen' }, { session: 'ce-vera', name: 'Vera' }] });
	});

	describe('handler', () => {
		const NOW = Date.parse('2026-12-01T12:00:00Z');
		const setup = () => {
			const audit = jest.fn(async (_q: UsageAuditQuery) => REPORT);
			const handler = createUsageAuditHandler({ teams: async () => TEAMS, audit: { audit }, now: () => NOW });
			return { audit, handler };
		};

		it('audits the lead\'s team over the window asked for, and reuses the report', async () => {
			const { audit, handler } = setup();
			const r1 = res();
			await handler(req('ce-owen', { since: '3d' }), r1);
			expect(r1.body).toEqual({ success: true, data: REPORT });
			expect(audit).toHaveBeenCalledTimes(1);
			const q = audit.mock.calls[0][0];
			expect(q.team.name).toBe('CE');
			expect(q.untilMs - q.sinceMs).toBe(3 * 24 * 3_600_000);
			await handler(req('ce-owen', { since: '3d' }), res());
			expect(audit).toHaveBeenCalledTimes(1);
		});

		it('defaults to 7 days', async () => {
			const { audit, handler } = setup();
			await handler(req('ce-owen'), res());
			const q = audit.mock.calls[0][0];
			expect(q.untilMs - q.sinceMs).toBe(7 * 24 * 3_600_000);
		});

		it('rejects a bad or too long window', async () => {
			const { audit, handler } = setup();
			const bad = res();
			await handler(req('ce-owen', { since: 'yesterday-ish' }), bad);
			expect(bad.statusCode).toBe(400);
			const long = res();
			await handler(req('ce-owen', { since: '60d' }), long);
			expect(long.statusCode).toBe(400);
			expect(audit).not.toHaveBeenCalled();
		});

		it('answers 401 without identity and 403 for another team', async () => {
			const { audit, handler } = setup();
			const anon = res();
			await handler(req('anonymous', { team: 'CE' }), anon);
			expect(anon.statusCode).toBe(401);
			const other = res();
			await handler(req('ce-owen', { team: 'Think Tank' }), other);
			expect(other.statusCode).toBe(403);
			expect(audit).not.toHaveBeenCalled();
		});

		it('does not cache a failure', async () => {
			const audit = jest.fn().mockRejectedValueOnce(new Error('disk')).mockResolvedValue(REPORT);
			const handler = createUsageAuditHandler({ teams: async () => TEAMS, audit: { audit }, now: () => NOW });
			const r1 = res();
			await handler(req('owner', { team: 'CE' }), r1);
			expect(r1.statusCode).toBe(500);
			const r2 = res();
			await handler(req('owner', { team: 'CE' }), r2);
			expect(r2.body.success).toBe(true);
		});
	});

	describe('adopt / unadopt', () => {
		const NOW = Date.parse('2026-12-08T12:00:00Z');
		const proposal = (id: string, normId?: string) => ({
			id,
			findingId: 'status-relay',
			measureKey: `relay:${id}`,
			measureLabel: `label ${id}`,
			route: normId ? 'team-norm' : 'ask-owner',
			via: normId ? 'update-team-norm' : 'ask-owner',
			action: 'x',
			estimatedSavingTokens: 1,
			savingBasis: 'b',
			...(normId ? { normId } : {}),
		});
		const AUDIT = {
			...REPORT,
			window: { since: '2026-12-01T12:00:00.000Z', until: '2026-12-08T12:00:00.000Z', days: 7 },
			measures: { 'relay:status-relay:otto-wren:publish-queue': 7_000_000 },
			proposals: { teamLead: [proposal('status-relay:otto-wren:publish-queue', 'handoff-publish-queue')], askOwner: [proposal('handoff-chains:stages')] },
		} as unknown as UsageAuditReport;
		const setup = () => {
			const audit = jest.fn(async (_q: UsageAuditQuery) => AUDIT);
			const add = jest.fn(async (_team: string, entries: unknown[]) => ({ added: entries, existing: [] }));
			const remove = jest.fn(async () => []);
			const h = createUsageAuditHandlers({ teams: async () => TEAMS, audit: { audit }, adoptions: { add, remove } as never, now: () => NOW });
			return { audit, add, remove, h };
		};

		it('lets the lead record an adoption for its own team, with the baseline per day', async () => {
			const { add, h } = setup();
			const r = res();
			await h.adopt(req('ce-owen', {}, { proposal: 'handoff-publish-queue' }), r);
			expect(r.body.success).toBe(true);
			expect(add).toHaveBeenCalledTimes(1);
			const [teamId, entries] = add.mock.calls[0];
			expect(teamId).toBe('t-ce');
			expect(entries).toEqual([
				expect.objectContaining({
					proposalId: 'status-relay:otto-wren:publish-queue',
					normId: 'handoff-publish-queue',
					baselineDailyTokens: 1_000_000,
					adoptedBy: 'ce-owen',
					adoptedAt: new Date(NOW).toISOString(),
				}),
			]);
		});

		it('lets the owner and the orchestrator record for a team they name', async () => {
			const { add, h } = setup();
			await h.adopt(req('owner', {}, { team: 'CE', proposal: 'handoff-chains:stages' }), res());
			await h.adopt(req('crewly-orc', {}, { team: 'CE', proposal: 'handoff-chains:stages' }), res());
			expect(add.mock.calls.map((c) => (c[1][0] as { adoptedBy: string }).adoptedBy)).toEqual(['owner', 'orchestrator']);
		});

		it('refuses a member, another team\'s lead, no identity, and an unknown proposal', async () => {
			const { add, remove, h } = setup();
			const member = res();
			await h.adopt(req('ce-vera', {}, { proposal: 'handoff-publish-queue' }), member);
			expect(member.statusCode).toBe(403);
			const other = res();
			await h.adopt(req('tt-atlas', {}, { team: 'CE', proposal: 'handoff-publish-queue' }), other);
			expect(other.statusCode).toBe(403);
			const anon = res();
			await h.unadopt(req('anonymous', {}, { team: 'CE', proposal: 'x' }), anon);
			expect(anon.statusCode).toBe(401);
			const unknown = res();
			await h.adopt(req('ce-owen', {}, { proposal: 'nope' }), unknown);
			expect(unknown.statusCode).toBe(404);
			expect(unknown.body.error).toContain('status-relay:otto-wren:publish-queue (norm handoff-publish-queue)');
			const missing = res();
			await h.adopt(req('ce-owen', {}, {}), missing);
			expect(missing.statusCode).toBe(400);
			const otherUnadopt = res();
			await h.unadopt(req('ce-vera', {}, { proposal: 'x' }), otherUnadopt);
			expect(otherUnadopt.statusCode).toBe(403);
			expect(add).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
		});

		it('forgets the cached report after a change, so follow-ups show at once', async () => {
			const { audit, remove, h } = setup();
			await h.get(req('ce-owen'), res());
			await h.unadopt(req('ce-owen', {}, { proposal: 'handoff-publish-queue' }), res());
			expect(remove).toHaveBeenCalledWith('t-ce', 'handoff-publish-queue');
			await h.get(req('ce-owen'), res());
			expect(audit).toHaveBeenCalledTimes(2);
		});
	});
});
