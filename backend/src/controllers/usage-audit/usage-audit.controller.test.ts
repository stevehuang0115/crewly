/**
 * Tests for the team usage audit endpoint: who may see which team, the
 * window, and the cache.
 */

import type { Request, Response } from 'express';
import { setCallerIdentity, type CallerIdentity } from '../../middleware/caller-identity.middleware.js';
import { markOwner } from '../../middleware/caller-identity.testing.js';
import type { Team, TeamMember } from '../../types/index.js';
import type { UsageAuditQuery, UsageAuditReport } from '../../services/usage-audit/usage-audit.service.js';
import { clearUsageAuditCache, createUsageAuditHandler, findTeam, resolveAuditAccess, toAuditTeam } from './usage-audit.controller.js';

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

function req(caller: string | 'owner' | 'anonymous', query: Record<string, string> = {}): Request {
	const r = { headers: {}, query } as unknown as Request;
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
});
