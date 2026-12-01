import type { PromptTurn } from './audit-transcript.reader.js';
import { formatTokens, renderAuditText, safeExcerpt, UsageAuditService, type AuditTeam, type AuditUnit, type AuditWorkItem, type UsageAuditDeps } from './usage-audit.service.js';

const T0 = Date.parse('2026-11-30T00:00:00Z');
const MIN = 60_000;
const TEAM: AuditTeam = {
	id: 't-ce',
	name: 'CE',
	members: [
		{ session: 'lead', name: 'Owen' },
		{ session: 'wren', name: 'Wren' },
		{ session: 'otto', name: 'Otto' },
	],
};

/** A colleague turn from `sender` in `session`'s transcript. */
function msg(session: string, sender: string, min: number, body: string, over: Partial<PromptTurn> = {}): PromptTurn {
	return {
		session,
		at: T0 + min * MIN,
		kind: 'colleague',
		sender,
		body,
		bodyHash: `h:${body}`,
		ack: false,
		noReply: false,
		excerpt: body,
		tokens: 1000,
		calls: 3,
		firstCallTokens: 200,
		toolUses: 2,
		contextSum: 600,
		contextOver: 0,
		...over,
	};
}

function other(session: string, min: number, kind: PromptTurn['kind'], over: Partial<PromptTurn> = {}): PromptTurn {
	return { ...msg(session, '', min, ''), kind, sender: undefined, body: undefined, bodyHash: undefined, excerpt: kind, ...over };
}

function deps(turns: PromptTurn[], over: Partial<UsageAuditDeps> = {}): UsageAuditDeps {
	const sessions = [...new Set(turns.map((t) => t.session))];
	return {
		transcripts: async () => sessions.map((s) => ({ sessionName: s, filePath: `/t/${s}.jsonl`, offset: 0 })),
		units: async () => [],
		workItems: async () => [],
		ownerSkills: async () => [],
		readTurns: async (file) => turns.filter((t) => file === `/t/${t.session}.jsonl`),
		now: () => T0 + 3 * 24 * 60 * MIN,
		...over,
	};
}

const WINDOW = { sinceMs: T0, untilMs: T0 + 3 * 24 * 60 * MIN };
const finding = (r: Awaited<ReturnType<UsageAuditService['audit']>>, id: string) => r.findings.find((f) => f.id === id)!;

describe('UsageAuditService', () => {
	it('charges tokens to prompt kinds and flags each kind of waste', async () => {
		const turns = [
			other('lead', 0, 'owner', { tokens: 5000 }),
			msg('otto', 'wren', 10, 'Please publish A.'),
			msg('wren', 'otto', 20, 'Published A.'),
			msg('otto', 'wren', 25, 'Also publish B.'), // otto replied in between: a conversation, not batchable
			msg('otto', 'wren', 30, 'And C.'), // no reply since 25: batchable
			msg('wren', 'otto', 40, '收到。', { ack: true, calls: 1, toolUses: 0 }),
			msg('lead', 'wren', 50, 'FYI: batch is live', { noReply: true }),
			msg('lead', 'wren', 300, 'FYI: batch is live', { noReply: true }), // duplicate delivery
			other('otto', 400, 'compaction', { tokens: 7000 }),
		];
		const r = await new UsageAuditService(deps(turns)).audit({ team: TEAM, ...WINDOW });

		expect(r.totals).toMatchObject({ tokens: 19_000, turns: 9 });
		expect(r.byKind.map((k) => [k.kind, k.turns, k.tokens])).toEqual([
			['colleague', 7, 7000],
			['owner', 1, 5000],
			['compaction', 1, 7000],
		]);
		expect(finding(r, 'colleague-wakes')).toMatchObject({ count: 7, tokens: 7000 });
		expect(finding(r, 'noop-wakes').count).toBe(1);
		expect(finding(r, 'ack-replies').count).toBe(1);
		expect(finding(r, 'no-reply-wakes').count).toBe(2);
		expect(finding(r, 'duplicate-deliveries').count).toBe(1);
		expect(finding(r, 'batchable-messages').count).toBe(1);
		expect(finding(r, 'batchable-messages').examples[0]).toMatchObject({ agent: 'Otto', from: 'Wren', excerpt: 'And C.' });
		expect(finding(r, 'context-size')).toMatchObject({ count: 1, tokens: 7000 });
		expect(r.agents.find((a) => a.session === 'otto')).toMatchObject({ name: 'Otto', colleagueWakes: 3, compactions: 1 });
		expect(r.flaggedMessageTokens).toBe(4000);
		expect(r.coverage).toMatchObject({ transcripts: 3, ambiguousTranscripts: 0 });
	});

	it('routes message habits to team norms and pipeline stages to the owner', async () => {
		const turns: PromptTurn[] = [];
		for (let i = 0; i < 6; i++) turns.push(msg('otto', 'wren', i * 60, `step ${i} of ce-posts-write`, { workItemId: 'wi-1' }));
		turns.push(msg('wren', 'otto', 500, 'done', { workItemId: 'wi-1' }));
		const workItems: AuditWorkItem[] = [{ id: 'wi-1', title: 'Daily posts batch', status: 'running' }];
		const r = await new UsageAuditService(deps(turns, { workItems: async () => workItems, ownerSkills: async () => ['ce-posts-write', 'other-skill'] })).audit({ team: TEAM, ...WINDOW });

		expect(r.workItems[0]).toMatchObject({ workItemId: 'wi-1', title: 'Daily posts batch', messages: 7, hops: 2, excessMessages: 4, ownerSkills: ['ce-posts-write'] });
		const chain = finding(r, 'handoff-chains');
		expect(chain.count).toBe(4);
		expect(chain.proposals.map((p) => [p.route, p.via])).toEqual([
			['team-norm', 'update-team-norm'],
			['ask-owner', 'ask-owner'],
		]);
		expect(chain.proposals[0]).toMatchObject({ normId: 'handoffs', estimatedSavingTokens: 800 });
		expect(chain.proposals[1]).toMatchObject({ estimatedSavingTokens: 3500, ownerSkills: ['ce-posts-write'] });
		expect(r.proposals.askOwner).toHaveLength(1);
		expect(r.proposals.teamLead.every((p) => p.route === 'team-norm' && p.normId)).toBe(true);
	});

	it('uses only transcripts attributed to one session of the team, and finds removed members in the ledger', async () => {
		const read = jest.fn(async (_file: string) => [] as PromptTurn[]);
		const units: AuditUnit[] = [{ unitId: 'u1', agents: ['temp-1'], usage: [{ hourMs: T0 + 60 * MIN, agent: 'temp-1', team: 'CE', tokens: 10 }] }];
		const d = deps([], {
			transcripts: async () => [
				{ sessionName: 'otto', filePath: '/a', offset: 0 },
				{ sessionName: 'temp-1', filePath: '/b', offset: 0 },
				{ sessionName: 'stranger', filePath: '/c', offset: 0 },
				{ sessionName: 'wren', filePath: '/shared', offset: 0 },
				{ sessionName: 'stranger', filePath: '/shared', offset: 0 },
			],
			units: async () => units,
			readTurns: read,
		});
		const r = await new UsageAuditService(d).audit({ team: TEAM, ...WINDOW });
		expect(read.mock.calls.map((c) => c[0]).sort()).toEqual(['/a', '/b']);
		expect(r.coverage.sessions).toContain('temp-1');
		expect(r.coverage.ambiguousTranscripts).toBe(1);
		expect(r.summary).toContain('No turns found');
	});

	it('counts deliverables and flags a usage jump', async () => {
		const now = T0 + 10 * 24 * 60 * MIN;
		const usage = (daysAgo: number, tokens: number) => ({ hourMs: now - daysAgo * 24 * 60 * MIN - 60 * MIN, agent: 'otto', team: 'CE', tokens });
		const units: AuditUnit[] = [
			{ unitId: 'u1', ticketId: 'TKT-1', title: 'Ship it', team: 'CE', closedAt: new Date(now - MIN).toISOString(), closedStatus: 'done', agents: ['otto'], usage: [usage(0, 500), ...[1, 2, 3, 4, 5, 6, 7].map((d) => usage(d, 100))] },
			{ unitId: 'u2', team: 'Other', closedAt: new Date(now - MIN).toISOString(), closedStatus: 'done', agents: ['x'], usage: [] },
			{ unitId: 'u3', team: 'CE', closedAt: new Date(now - MIN).toISOString(), closedStatus: 'cancelled', agents: ['otto'], usage: [] },
		];
		const done = new Date(now - MIN).toISOString();
		const workItems: AuditWorkItem[] = [
			{ id: 'w1', title: 'A', status: 'done', target: 'otto', completedAt: done },
			{ id: 'w1:verify:w1', title: 'Verify A', status: 'done', target: 'lead', completedAt: done },
			{ id: 'w2', title: 'B', status: 'verified', target: 't-ce', completedAt: done },
			{ id: 'w3', title: 'C', status: 'failed', target: 'otto', completedAt: done },
			{ id: 'w4', title: 'D', status: 'done', target: 'someone-else', completedAt: done },
		];
		const turns = [other('otto', 10 * 24 * 60 - 30, 'dispatch', { tokens: 9000 })];
		const r = await new UsageAuditService(deps(turns, { units: async () => units, workItems: async () => workItems, now: () => now })).audit({
			team: TEAM,
			sinceMs: now - 24 * 60 * MIN,
			untilMs: now,
		});
		expect(r.deliverables).toMatchObject({ completedWorkItems: 2, tokensPerCompletedWorkItem: 4500, closedTickets: 1, tokensPerClosedTicket: 9000 });
		expect(r.deliverables.tickets[0]).toMatchObject({ ticketId: 'TKT-1', tokens: 1200 });
		expect(r.trend).toMatchObject({ last24h: 500, avgPrev7d: 100, ratio: 5, jump: true });
		expect(r.summary).toContain('Usage jump');
	});

	it('renders a short text with both proposal routes', async () => {
		const turns = [msg('otto', 'wren', 0, '好的', { ack: true, workItemId: 'w', tokens: 2_500_000 }), msg('otto', 'wren', 10, 'next', { workItemId: 'w' })];
		turns.push(msg('otto', 'wren', 20, 'more', { workItemId: 'w' }));
		const r = await new UsageAuditService(deps(turns)).audit({ team: TEAM, ...WINDOW });
		const text = renderAuditText(r);
		expect(text).toMatch(/^Usage audit, CE, last 3 days: /);
		expect(text).toContain('Acknowledgements');
		expect(text).toContain('You can change (update-team-norm):');
		expect(text).toContain('Ask the owner (ask-owner, owner-set rule):');
	});
});

describe('helpers', () => {
	it('formats token counts', () => {
		expect(formatTokens(1_940_000_000)).toBe('1.94B');
		expect(formatTokens(141_200_000)).toBe('141M');
		expect(formatTokens(688_000)).toBe('688k');
		expect(formatTokens(12)).toBe('12');
	});

	it('redacts and cuts excerpts', () => {
		const out = safeExcerpt(`[TRACE:tr-1] export OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz ${'x'.repeat(300)}`);
		expect(out).not.toContain('sk-abcdefghijklmnop');
		expect(out).not.toContain('TRACE');
		expect(Array.from(out).length).toBeLessThanOrEqual(160);
	});
});
