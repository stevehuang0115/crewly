/**
 * Tests for the run traces API.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import express, { type Express } from 'express';
import request from 'supertest';
import { TraceStore, setTraceStoreForTesting } from '../../services/trace/trace-store.js';
import { ownerUnlessAgentForTests } from '../../middleware/caller-identity.testing.js';
import { TicketAutopilotService } from '../../services/project-tickets/ticket-autopilot.service.js';
import { getTraceContext, setTraceContextForTesting } from '../../services/trace/trace-context.service.js';
import { setTraceAnalysisForTesting } from '../../services/trace/trace-analysis.service.js';
import { createTraceRouter } from './trace.controller.js';

describe('trace.controller', () => {
	let dir: string;
	let store: TraceStore;
	let app: Express;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-api-'));
		store = new TraceStore({ dir, indexFlushDelayMs: 5 });
		setTraceStoreForTesting(store);
		setTraceContextForTesting(null);
		setTraceAnalysisForTesting(null);
		app = express();
		app.use(express.json());
		app.use('/api/traces', createTraceRouter());
	});

	afterEach(async () => {
		await store.idle();
		setTraceStoreForTesting(null);
		setTraceContextForTesting(null);
		setTraceAnalysisForTesting(null);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const start = (kind: 'request' | 'goal', summary: string) => getTraceContext().startTrace({ kind, summary, actor: { kind: 'owner' } })!;

	describe('GET /tools', () => {
		const toolEvent = (traceId: string, session: string, tool: string, ms: number, ts: string, extra: Record<string, unknown> = {}) =>
			getTraceContext().record({ traceId, type: 'tool.call', actor: { kind: 'agent', session }, refs: { session }, summary: `${tool} ${ms} ms`, outcome: 'info', data: { tool, ms, failed: false, retry: false, ...extra }, ts } as never);

		it('ranks tool time over the traces in the window, filters by session, and says what is not covered', async () => {
			const id = start('goal', 'work');
			const now = new Date().toISOString();
			toolEvent(id, 'quinn', 'Bash', 5000, now, { skill: 'recall' });
			toolEvent(id, 'quinn', 'Read', 100, now);
			toolEvent(id, 'sam', 'WebSearch', 9000, now);
			await store.idle();
			const all = await request(app).get('/api/traces/tools').expect(200);
			expect(all.body.data.rows.map((r: { tool: string; skill?: string }) => [r.tool, r.skill ?? ''])).toEqual([['WebSearch', ''], ['Bash', 'recall'], ['Read', '']]);
			expect(all.body.data.totalMs).toBe(14_100);
			expect(all.body.data.notCovered).toEqual(expect.arrayContaining(['codex', 'gemini-cli']));
			expect(all.body.data.traces).toBe(1);
			const one = await request(app).get('/api/traces/tools?session=quinn&limit=1').expect(200);
			expect(one.body.data.rows).toHaveLength(1);
			expect(one.body.data.totalMs).toBe(5100);
		});

		it('rejects a bad date window or session name', async () => {
			await request(app).get('/api/traces/tools?since=yesterday').expect(400);
			await request(app).get('/api/traces/tools?since=2026-12-02T00:00:00Z&until=2026-12-01T00:00:00Z').expect(400);
			await request(app).get('/api/traces/tools?session=a/b').expect(400);
		});

		it('an empty window is an empty ranking', async () => {
			const r = await request(app).get('/api/traces/tools?since=2999-01-01T00:00:00Z&until=2999-02-01T00:00:00Z').expect(200);
			expect(r.body.data).toMatchObject({ rows: [], totalCalls: 0, traces: 0 });
		});
	});

	it('lists traces with since and type filters', async () => {
		const a = start('request', 'TKT-001');
		const b = start('goal', 'Grow traffic');
		const all = await request(app).get('/api/traces').expect(200);
		expect(all.body.data.writeFailures).toBe(0);
		expect(all.body.data.traces.map((t: { traceId: string }) => t.traceId).sort()).toEqual([a, b].sort());
		const goals = await request(app).get('/api/traces?type=goal').expect(200);
		expect(goals.body.data.traces.map((t: { traceId: string }) => t.traceId)).toEqual([b]);
		const later = await request(app).get('/api/traces?since=2999-01-01T00:00:00Z').expect(200);
		expect(later.body.data.traces).toEqual([]);
		await request(app).get('/api/traces?type=cron').expect(400);
		await request(app).get('/api/traces?since=yesterday').expect(400);
	});

	it('closes the window with until (#1472)', async () => {
		const a = start('request', 'TKT-002');
		const before = await request(app).get('/api/traces?until=2000-01-01T00:00:00Z').expect(200);
		expect(before.body.data.traces).toEqual([]);
		const window = await request(app).get('/api/traces?since=2000-01-01T00:00:00Z&until=2999-01-01T00:00:00Z').expect(200);
		expect(window.body.data.traces.map((t: { traceId: string }) => t.traceId)).toContain(a);
		await request(app).get('/api/traces?until=last-week').expect(400);
		await request(app).get('/api/traces?since=2999-01-01T00:00:00Z&until=2000-01-01T00:00:00Z').expect(400);
	});

	describe('autopilot traces: who may read them (specs/2026-10-03-autopilot-experiments.md)', () => {
		let owned: Express;
		let check: jest.Mock;
		let a: string;
		let b: string;
		let plain: string;
		const MEMBERS = new Set(['tl-sam', 'dev-ann']);

		beforeEach(() => {
			owned = express();
			owned.use(ownerUnlessAgentForTests);
			owned.use(express.json());
			owned.use('/api/traces', createTraceRouter());
			// Members of the project's teams (leads included); the owner / orc never get here.
			check = jest.fn(async (_p: string, caller: { session?: string }) => MEMBERS.has(caller.session ?? ''));
			TicketAutopilotService.setInstance({ canReadProjectTraces: check } as unknown as TicketAutopilotService);
			a = start('request', 'TKT-001');
			b = start('goal', 'Grow traffic');
			plain = start('goal', 'Untagged');
			store.tag(a, { autopilot: { projectId: 'p-ce', day: '2026-10-03' }, labels: ['feed'] });
			store.tag(b, { autopilot: { projectId: 'p-ce', day: '2026-10-02' } });
			getTraceContext().record({ traceId: a, type: 'skill.call', actor: { kind: 'agent', session: 'helper-zed' }, summary: 'took part' });
		});

		afterEach(() => {
			TicketAutopilotService.setInstance(null);
		});

		const ids = async (qs: string, who?: string) => {
			const r = request(owned).get(`/api/traces?metrics=0&${qs}`);
			if (who) r.set('X-Agent-Session', who);
			return (await r.expect(200)).body.data.traces.map((t: { traceId: string }) => t.traceId).sort();
		};

		it('filters by project, day and label for the owner, the orchestrator and project members', async () => {
			expect(await ids('autopilotProject=p-ce')).toEqual([a, b].sort());
			expect(await ids('autopilotProject=p-ce&day=2026-10-02', 'tl-sam')).toEqual([b]);
			expect(await ids('autopilotProject=p-ce', 'dev-ann')).toEqual([a, b].sort());
			expect(await ids('label=feed')).toEqual([a]);
			expect(await ids('label=feed', 'crewly-orc')).toEqual([a]);
			await request(owned).get('/api/traces?label=feed').set('X-Agent-Session', 'tl-sam').expect(403);
			await request(owned).get('/api/traces?autopilotProject=p-ce').set('X-Agent-Session', 'stranger').expect(403);
			await request(owned).get('/api/traces?day=10-02').expect(400);
			await request(owned).get('/api/traces?type=autopilot').expect(200);
		});

		it('owner and orchestrator pass without a project lookup (a deleted project stays readable)', async () => {
			store.tag(plain, { autopilot: { projectId: 'p-deleted', day: '2026-10-01' } });
			await request(owned).get(`/api/traces/${plain}`).expect(200);
			await request(owned).get(`/api/traces/${plain}/summary`).set('X-Agent-Session', 'crewly-orc').expect(200);
			expect(await ids('autopilotProject=p-deleted')).toEqual([plain]);
			expect(check).not.toHaveBeenCalled();
		});

		it('one trace: members of the project, and agents that took part in it, may read it', async () => {
			await request(owned).get(`/api/traces/${a}`).set('X-Agent-Session', 'dev-ann').expect(200);
			await request(owned).get(`/api/traces/${a}/summary`).set('X-Agent-Session', 'dev-ann').expect(200);
			await request(owned).get(`/api/traces/${a}/timeline`).set('X-Agent-Session', 'tl-sam').expect(200);
			await request(owned).get(`/api/traces/${a}/metrics`).set('X-Agent-Session', 'helper-zed').expect(200); // took part
			await request(owned).get(`/api/traces/${a}/metrics`).set('X-Agent-Session', 'stranger').expect(403);
			await request(owned).get(`/api/traces/${plain}`).set('X-Agent-Session', 'stranger').expect(200); // untagged: unchanged
			await request(app).get(`/api/traces/${a}/metrics`).expect(401); // no credential at all
			await request(app).get(`/api/traces/${plain}/metrics`).expect(200);
		});

		it('an experiment supervisor reads its project\'s traces with its label, and nothing else (#1026)', async () => {
			const other = start('request', 'Other project');
			store.tag(other, { autopilot: { projectId: 'p-other', day: '2026-10-03' }, labels: ['feed'] });
			const supervisionFor = jest.fn(async (p: string, caller: { session?: string }) => {
				if (p !== 'p-ce') return null;
				if (caller.session === 'atlas') return { labels: ['feed'] };
				if (caller.session === 'sage') return { labels: null };
				return null;
			});
			TicketAutopilotService.setInstance({ canReadProjectTraces: check, supervisionFor } as unknown as TicketAutopilotService);
			// Allowed: the project's traces with the supervised label (one trace, the list, the project filter).
			await request(owned).get(`/api/traces/${a}`).set('X-Agent-Session', 'atlas').expect(200);
			await request(owned).get(`/api/traces/${a}/timeline`).set('X-Agent-Session', 'atlas').expect(200);
			expect(await ids('autopilotProject=p-ce', 'atlas')).toEqual([a]);
			expect(await ids('autopilotProject=p-ce&label=feed', 'atlas')).toEqual([a]);
			expect(await ids('', 'atlas')).toEqual([a, plain].sort());
			// An unlabelled card: every trace of the project.
			expect(await ids('autopilotProject=p-ce', 'sage')).toEqual([a, b].sort());
			await request(owned).get(`/api/traces/${b}`).set('X-Agent-Session', 'sage').expect(200);
			// Denied: another label, another project, cross-project tag filters, strangers.
			await request(owned).get(`/api/traces/${b}`).set('X-Agent-Session', 'atlas').expect(403);
			await request(owned).get(`/api/traces/${other}`).set('X-Agent-Session', 'atlas').expect(403);
			await request(owned).get(`/api/traces/${other}`).set('X-Agent-Session', 'sage').expect(403);
			await request(owned).get('/api/traces?autopilotProject=p-other').set('X-Agent-Session', 'atlas').expect(403);
			await request(owned).get('/api/traces?label=feed').set('X-Agent-Session', 'atlas').expect(403);
			await request(owned).get(`/api/traces/${a}`).set('X-Agent-Session', 'stranger').expect(403);
		});

		it('the plain list leaves out tagged rows the caller may not read; by-ref hides their summary', async () => {
			expect(await ids('', 'stranger')).toEqual([plain]);
			expect(await ids('', 'helper-zed')).toEqual([a, plain].sort());
			expect(await ids('', 'dev-ann')).toEqual([a, b, plain].sort());
			expect(await ids('')).toEqual([a, b, plain].sort());
			store.linkRef('ticket', 'CE-12', b);
			const hidden = await request(owned).get('/api/traces/by-ref?ticketId=CE-12').set('X-Agent-Session', 'stranger').expect(200);
			expect(hidden.body.data).toMatchObject({ traceId: b, root: { summary: '' } });
			const shown = await request(owned).get('/api/traces/by-ref?ticketId=CE-12').set('X-Agent-Session', 'dev-ann').expect(200);
			expect(shown.body.data.root.summary).toBe('Grow traffic');
		});
	});

	it('returns a trace with its root and paginated events', async () => {
		const id = start('request', 'TKT-001');
		for (let i = 0; i < 4; i++) {
			getTraceContext().record({ traceId: id, type: 'skill.call', actor: { kind: 'agent', session: 'dev-1' }, summary: `call ${i}` });
		}
		const res = await request(app).get(`/api/traces/${id}?offset=1&limit=2`).expect(200);
		expect(res.body.data.root).toMatchObject({ traceId: id, kind: 'request', summary: 'TKT-001' });
		expect(res.body.data.total).toBe(5);
		expect(res.body.data.events.map((e: { summary: string }) => e.summary)).toEqual(['call 0', 'call 1']);
		expect(res.body.data.truncated).toBe(false);
	});

	it('rejects malformed ids and 404s unknown ones', async () => {
		await request(app).get('/api/traces/..%2F..%2Fetc').expect(400);
		await request(app).get('/api/traces/tr-20261003-deadbeef').expect(404);
	});

	it('resolves a trace from a work item, ticket, request or decision', async () => {
		const id = start('request', 'TKT-001');
		store.linkRef('workItem', 'wi-1', id);
		store.linkRef('ticket', 'CE-7', id);
		store.linkRef('request', 'req-1', id);
		store.linkRef('decision', 'D-3', id);
		store.linkRef('experiment', 'EXP-4', id);
		for (const q of ['workItemId=wi-1', 'ticketId=CE-7', 'requestId=req-1', 'decisionId=D-3', 'experimentId=EXP-4']) {
			const res = await request(app).get(`/api/traces/by-ref?${q}`).expect(200);
			expect(res.body.data).toMatchObject({ traceId: id, root: { kind: 'request' } });
		}
		await request(app).get('/api/traces/by-ref?workItemId=nope').expect(404);
		await request(app).get('/api/traces/by-ref').expect(400);
	});

	describe('autonomy metrics (#984)', () => {
		/** A trace: owner ask, a decision open for 60 min, then the answer. */
		const seed = (): string => {
			const id = start('request', 'TKT-002');
			const ctx = getTraceContext();
			const t0 = Date.now() - 120 * 60_000;
			const at = (m: number): Date => new Date(t0 + m * 60_000);
			ctx.record({ traceId: id, type: 'turn.delivered', actor: { kind: 'owner' }, summary: 'Owner message delivered to ella: fix it', refs: { session: 'ella' }, data: { kind: 'owner_message' }, at: at(0) });
			ctx.record({ traceId: id, type: 'decision.created', actor: { kind: 'agent', session: 'ella' }, summary: 'Decision D-1 asked: ok?', refs: { decisionId: 'D-1', session: 'ella' }, at: at(5) });
			ctx.record({ traceId: id, type: 'decision.status', actor: { kind: 'owner' }, summary: 'Decision D-1 open → resolved', refs: { decisionId: 'D-1' }, data: { from: 'open', to: 'resolved' }, at: at(65) });
			ctx.record({ traceId: id, type: 'guard.block', actor: { kind: 'agent', session: 'ella' }, summary: 'ella was refused POST /x', outcome: 'blocked', at: at(66) });
			return id;
		};

		it('GET /:id/metrics returns the metrics, honouring stallMinutes', async () => {
			const id = seed();
			const res = await request(app).get(`/api/traces/${id}/metrics`).expect(200);
			expect(res.body.data).toMatchObject({
				traceId: id,
				ownerTouches: { answered: 1, total: 1 },
				interventions: { guardBlocks: 1 },
				stalls: { thresholdMinutes: 30, count: 1, byCause: { waiting_on_owner: 1 } },
			});
			const tight = await request(app).get(`/api/traces/${id}/metrics?stallMinutes=90`).expect(200);
			expect(tight.body.data.stalls).toMatchObject({ thresholdMinutes: 90, count: 0 });
			await request(app).get(`/api/traces/${id}/metrics?stallMinutes=-3`).expect(400);
			await request(app).get(`/api/traces/${id}/metrics?stallMinutes=abc`).expect(400);
			await request(app).get('/api/traces/not-a-trace/metrics').expect(400);
			await request(app).get('/api/traces/tr-20261003-deadbeef/metrics').expect(404);
		});

		it('GET /:id/timeline returns groups with the stall', async () => {
			const id = seed();
			const res = await request(app).get(`/api/traces/${id}/timeline`).expect(200);
			expect(res.body.data.root.traceId).toBe(id);
			expect(res.body.data.metrics.traceId).toBe(id);
			expect(res.body.data.groups.map((g: { kind: string }) => g.kind)).toEqual(['turn', 'stall', 'owner', 'turn']);
			expect(res.body.data.truncated).toBe(false);
			await request(app).get('/api/traces/tr-20261003-deadbeef/timeline').expect(404);
		});

		it('GET /:id/summary returns bounded text', async () => {
			const id = seed();
			const res = await request(app).get(`/api/traces/${id}/summary?maxChars=700`).expect(200);
			expect(res.body.data.text.length).toBeLessThanOrEqual(700);
			expect(res.body.data.text).toContain(`Trace ${id}`);
			expect(res.body.data.links.ui).toBe(`/tickets/traces/${id}`);
			expect(res.body.data.metrics.traceId).toBe(id);
			await request(app).get('/api/traces/tr-20261003-deadbeef/summary').expect(404);
		});

		it('embeds a metrics summary in the list unless metrics=0', async () => {
			const id = seed();
			const res = await request(app).get('/api/traces').expect(200);
			expect(res.body.data.traces[0]).toMatchObject({ traceId: id, metrics: { ownerTouches: 1, interventions: 1, stalls: 1 } });
			const bare = await request(app).get('/api/traces?metrics=0').expect(200);
			expect(bare.body.data.traces[0].metrics).toBeUndefined();
			await request(app).get('/api/traces?stallMinutes=0').expect(400);
		});
	});

	it('starts goal and experiment traces, bound to an agent caller', async () => {
		const res = await request(app)
			.post('/api/traces')
			.set('X-Agent-Session', 'seo-lead')
			.send({ kind: 'experiment', summary: 'Rewrite titles → CTR 2% to 3%', refs: { ticketId: 'CE-9', bogus: 1 } })
			.expect(201);
		const id = res.body.data.traceId as string;
		expect(store.getEntry(id)?.root).toMatchObject({ kind: 'experiment', actor: { kind: 'agent', session: 'seo-lead' }, refs: { ticketId: 'CE-9' } });
		expect(getTraceContext().currentTrace('seo-lead')).toBe(id);
		await request(app).post('/api/traces').send({ kind: 'request', summary: 'x' }).expect(400);
		await request(app).post('/api/traces').send({ kind: 'goal' }).expect(400);
	});
});
