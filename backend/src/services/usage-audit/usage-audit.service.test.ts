import type { PromptTurn } from './audit-transcript.reader.js';
import type { UsageAuditAdoption } from './usage-audit-adoptions.store.js';
import { adoptionsFor, followUpsFor, formatTokens, renderAuditText, safeExcerpt, UsageAuditService, type AuditTeam, type AuditUnit, type AuditWorkItem, type UsageAuditDeps, type UsageAuditReport } from './usage-audit.service.js';

const T0 = Date.parse('2026-11-30T00:00:00Z');
const MIN = 60_000;
const TEAM: AuditTeam = {
	id: 't-ce',
	name: 'CE',
	members: [
		{ session: 'lead', name: 'Owen' },
		{ session: 'wren', name: 'Wren' },
		{ session: 'otto', name: 'Otto' },
		{ session: 'vera', name: 'Vera' },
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
		expect(chain.proposals[1]).toMatchObject({ id: 'handoff-chains:stages', estimatedSavingTokens: 3500, ownerSkills: ['ce-posts-write'] });
		// How the stages hand off is the lead's even inside the owner's pipeline; only stage reduction is the owner's.
		expect(chain.proposals[0].action).toContain('Keep every stage of the work behind "Daily posts batch"');
		expect(chain.proposals[0].action).toContain('stages set by ce-posts-write');
		expect(chain.proposals[0].action).toContain('No stage, review or gate is removed or skipped');
		expect(chain.proposals[1].action).toMatch(/^Fewer stages/);
		expect(chain.proposals[1].action).not.toContain('scheduled check');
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
		expect(text).toContain('You can change (update-team-norm, then usage-audit --adopt <id>):');
		expect(text).toContain('[ack-replies → norm colleague-messages]');
		expect(text).toContain('Ask the owner (ask-owner, owner-set rule):');
	});
});

describe('coordination and status relay', () => {
	const DAY = { sinceMs: T0, untilMs: T0 + 24 * 60 * MIN };
	const big = { tokens: 800_000, firstCallTokens: 200_000 };
	/** The CE pattern: Wren queues rows for Otto, Otto reports back, writers ask Vera via Wren. */
	function ceDay(requests: number): PromptTurn[] {
		const turns: PromptTurn[] = [];
		for (let i = 0; i < requests; i++) {
			turns.push(msg('otto', 'wren', i * 40, `Otto：队列行已在 2026-12-05/publish-queue.md（第 ${i + 1} 行），请发。`, big));
			turns.push(msg('wren', 'otto', i * 40 + 20, `Wren：已发：0fa159f${i % 10}…队列行已改，live.md 已记`, big));
		}
		for (let i = 0; i < 10; i++) turns.push(msg('wren', 'vera', i * 50 + 5, `second review please: posts-daily/2026-12-05/draft-${i}.md, sha 3f9e2a${i}`, big));
		turns.push(msg('otto', 'wren', 1300, 'Can you look at the image on row 3? It renders blank on mobile and I do not know why.', big));
		return turns;
	}

	it('lists edges, the hub and the relay groups, and makes concrete proposals', async () => {
		const workItems: AuditWorkItem[] = [{ id: 'w1', title: 'Posts 12/05', status: 'done', target: 'otto', completedAt: new Date(T0 + 60 * MIN).toISOString() }];
		const r = await new UsageAuditService(deps(ceDay(30), { workItems: async () => workItems })).audit({ team: TEAM, ...DAY });

		const relay = finding(r, 'status-relay');
		expect(relay.count).toBe(70); // not the question about row 3
		expect(relay.groups?.byFile.map((f) => [f.file, f.messages])).toEqual([
			['publish-queue.md', 30],
			['live.md', 30],
			['posts-daily/<date>/', 10],
		]);
		expect(relay.groups?.byEdge[0]).toMatchObject({ from: 'Wren', to: 'Otto', file: 'publish-queue.md', messages: 30, requests: 30, topic: 'queue' });

		expect(r.coordination.edges.map((e) => [e.from, e.to, e.messages])).toEqual([
			['Wren', 'Otto', 31],
			['Otto', 'Wren', 30],
			['Vera', 'Wren', 10],
		]);
		expect(r.coordination.hub).toMatchObject({ name: 'Wren', session: 'wren', messages: 71, share: 1 });
		expect(r.coordination.perDeliverable).toMatchObject({ completedWorkItems: 1, messages: 71 });
		expect(r.coordination.statusRelay.messages).toBe(70);

		const queue = r.proposals.teamLead.find((p) => p.normId === 'handoff-publish-queue');
		expect(queue).toBeDefined();
		expect(queue!.id).toBe('status-relay:otto-wren:publish-queue');
		expect(queue!.action).toContain("Otto gets 30 'queued / please publish' messages from Wren about publish-queue.md (24M)");
		expect(queue!.action).toContain('Have Otto check publish-queue.md on a schedule (schedule-check every 30 min) and publish what is listed there');
		expect(queue!.action).toContain('Wren records each item in publish-queue.md and stops messaging per item');
		expect(queue!.action).toContain("and sends back 30 'published / live' reports (24M, about live.md)");
		expect(queue!.action).toContain('Otto records results in publish-queue.md / live.md instead of reporting back');
		// 30 request wakes (6M) + 30 reports back (24M) − 48 half-hour checks at Otto's 200k wake (9.6M)
		expect(queue!.estimatedSavingTokens).toBe(20_400_000);
		expect(r.measures[queue!.measureKey]).toBe(48_000_000);
		// The reports were counted with the requests, not again as their own proposal.
		expect(r.proposals.teamLead.some((p) => p.normId === 'handoff-live')).toBe(false);
		const hub = r.proposals.teamLead.find((p) => p.normId === 'handoff-routing');
		expect(hub).toMatchObject({ id: 'hub:wren', measureKey: 'hub:wren', findingId: 'status-relay' });
		expect(hub!.action).toContain('Wren is in 100% of the team');
		for (const p of [queue!, hub!]) {
			expect(p.route).toBe('team-norm');
			expect(p.action).toContain('No stage, review or gate changes');
			expect(r.measures[p.measureKey]).toBeGreaterThan(0);
		}
		expect(r.summary).toContain('Status relayed around a shared file');
		expect(r.summary).toContain('Hub: Wren is in 100% of colleague messages');
		expect(r.summary).toContain('Relay by file: publish-queue.md 30 (24M)');
		expect(r.summary).toContain('Per completed work item: 71 colleague messages');
	});

	it('makes a schedule-check proposal only when it saves more than the checks cost', async () => {
		// 5 requests, no reports back, one day: 1M of wakes against 9.6M of checks.
		const turns = Array.from({ length: 5 }, (_, i) => msg('otto', 'wren', i * 60, `请入队（sha 1a2b3c${i}），我再 dry、发`, big));
		const r = await new UsageAuditService(deps(turns)).audit({ team: TEAM, ...DAY });
		expect(finding(r, 'status-relay').count).toBe(5);
		expect(r.proposals.teamLead.some((p) => p.findingId === 'status-relay')).toBe(false);
		expect(r.coordination.hub).toBeNull();
	});

	it('nets the checks against wakes and reports sent back', async () => {
		const turns: PromptTurn[] = [];
		for (let i = 0; i < 60; i++) {
			turns.push(msg('otto', 'wren', i * 20, `Queued row ${i} in publish-queue.md, please publish.`, big));
			turns.push(msg('wren', 'otto', i * 20 + 10, `Published 0fa159f${i % 10}, publish-queue.md updated.`, big));
		}
		const r = await new UsageAuditService(deps(turns)).audit({ team: TEAM, ...DAY });
		const p = r.proposals.teamLead.find((x) => x.findingId === 'status-relay')!;
		// 60 wakes × 200k + 60 reports × 800k − 48 checks × 200k
		expect(p.estimatedSavingTokens).toBe(12_000_000 + 48_000_000 - 9_600_000);
		expect(p.action).toContain("and sends back 60 'published / live' reports (48M)");
		expect(p.measureKey).toBe('relay:otto~wren|publish-queue.md');
		expect(r.measures[p.measureKey]).toBe(96_000_000);
	});
});

describe('follow-ups', () => {
	const report = (measures: Record<string, number>, turns = 10): Pick<UsageAuditReport, 'window' | 'measures' | 'totals'> => ({
		window: { since: '2026-12-08T00:00:00.000Z', until: '2026-12-10T00:00:00.000Z', days: 2 },
		measures,
		totals: { tokens: 1, turns, calls: 1, avgContext: 0 },
	});
	const adoption = (measureKey: string, baselineDailyTokens: number, adoptedAt = '2026-12-07T00:00:00.000Z'): UsageAuditAdoption => ({
		proposalId: measureKey,
		normId: 'n',
		findingId: 'f',
		measureKey,
		metric: measureKey,
		baselineDailyTokens,
		baselineWindow: { since: '2026-11-30T00:00:00.000Z', until: '2026-12-07T00:00:00.000Z', days: 7 },
		adoptedAt,
		adoptedBy: 'lead',
	});

	it('compares daily values with the baseline and puts the worse ones first', () => {
		const out = followUpsFor(report({ a: 1000, b: 4000, c: 2100, e: 50 }), [adoption('a', 1000), adoption('b', 1000), adoption('c', 1000), adoption('d', 1000), adoption('e', 0)]);
		expect(out.map((u) => [u.measureKey, u.currentDailyTokens, u.change, u.verdict])).toEqual([
			['b', 2000, 1, 'worse'],
			['e', 25, null, 'worse'],
			['c', 1050, 0.05, 'unchanged'],
			['a', 500, -0.5, 'better'],
			['d', 0, -1, 'better'],
		]);
		expect(out.every((u) => !u.windowStartsBeforeAdoption)).toBe(true);
	});

	it('marks a window that starts before the adoption, and says nothing without data', () => {
		const [mixed] = followUpsFor(report({ a: 1000 }), [adoption('a', 1000, '2026-12-09T00:00:00.000Z')]);
		expect(mixed.windowStartsBeforeAdoption).toBe(true);
		expect(followUpsFor(report({}, 0), [adoption('a', 1000)])[0].verdict).toBe('no-data');
	});

	it('records adoptions by proposal id or by norm id, with the baseline per day', async () => {
		const turns = [msg('otto', 'wren', 0, '收到', { ack: true, calls: 1, toolUses: 0, tokens: 3000 })];
		const r = await new UsageAuditService(deps(turns)).audit({ team: TEAM, ...WINDOW });
		const one = adoptionsFor(r, 'ack-replies', 'ce-owen', '2026-12-03T00:00:00.000Z');
		expect(one).toEqual([
			{
				proposalId: 'ack-replies',
				normId: 'colleague-messages',
				findingId: 'ack-replies',
				measureKey: 'finding:ack-replies',
				metric: 'Acknowledgements',
				baselineDailyTokens: 1000,
				baselineWindow: { since: r.window.since, until: r.window.until, days: 3 },
				adoptedAt: '2026-12-03T00:00:00.000Z',
				adoptedBy: 'ce-owen',
			},
		]);
		expect(adoptionsFor(r, 'colleague-messages', 'x', 'now').map((a) => a.proposalId).sort()).toEqual(['ack-replies', 'noop-wakes']);
		expect(adoptionsFor(r, 'nothing', 'x', 'now')).toEqual([]);
	});

	it('reports adopted changes in the audit and its text, flagging a worse one', async () => {
		const turns = [msg('otto', 'wren', 0, '收到', { ack: true, tokens: 9000 })];
		const adopted = [adoption('finding:ack-replies', 1000), adoption('finding:noop-wakes', 1000)];
		const r = await new UsageAuditService(deps(turns, { adoptions: async () => adopted })).audit({ team: TEAM, ...WINDOW });
		expect(r.followUps.map((u) => [u.measureKey, u.verdict])).toEqual([
			['finding:ack-replies', 'worse'],
			['finding:noop-wakes', 'better'],
		]);
		expect(r.summary).toContain('Adopted changes (tokens per day, baseline → now):');
		expect(r.summary).toContain('- WORSE: [finding:ack-replies] finding:ack-replies: 1k → 3k (+200%) [window includes days before adoption]. Revert or revise norm n.');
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
