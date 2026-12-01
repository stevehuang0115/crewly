import os from 'os';
import path from 'path';
import { promises as fs } from 'fs';
import { StandingRefreshService, type RefreshPool } from './standing-refresh.service.js';
import { StandingAnswersService } from './standing-answers.service.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';

const FAKE_KEY = `sk-proj-${'A1b2C3d4E5'.repeat(4)}`;
const HOUR = 60 * 60 * 1000;

describe('StandingRefreshService', () => {
	let tmp: string;
	let projectPath: string;
	let crewlyHome: string;
	let statePath: string;
	let pool: RefreshPool & { items: WorkItem[] };
	let service: StandingAnswersService;
	let clock: number;

	const decisionsFile = (): string => path.join(projectPath, '.crewly', 'knowledge', 'decisions.json');
	const setDecisions = async (list: unknown[]): Promise<void> => {
		await fs.mkdir(path.dirname(decisionsFile()), { recursive: true });
		await fs.writeFile(decisionsFile(), JSON.stringify(list));
	};
	const decision = (id: string, at: string, text = 'rule'): Record<string, string> => ({ id, title: `T ${id}`, decision: text, decidedAt: at, status: 'active' });

	const make = (overrides: Partial<ConstructorParameters<typeof StandingRefreshService>[0]> = {}): StandingRefreshService =>
		new StandingRefreshService({
			pool,
			service,
			agentSkillsPath: '/skills/agent',
			listProjects: async () => [projectPath],
			listAgents: async () => [],
			statePath,
			now: () => clock,
			...overrides,
		});

	beforeEach(async () => {
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'standing-refresh-'));
		projectPath = path.join(tmp, 'proj');
		crewlyHome = path.join(tmp, 'home');
		statePath = path.join(crewlyHome, 'standing-refresh-state.json');
		service = new StandingAnswersService({ crewlyHome });
		clock = Date.parse('2026-09-26T12:00:00.000Z');
		const items: WorkItem[] = [];
		pool = {
			items,
			addToPool: jest.fn(async (wi: WorkItem) => { items.push(wi); }),
			getAllItems: jest.fn(async () => items),
		};
		await setDecisions([decision('d1', '2026-09-20T00:00:00.000Z')]);
	});

	afterEach(async () => {
		await fs.rm(tmp, { recursive: true, force: true });
	});

	it('raises one WorkItem for a missing page that has entries, and reports what it examined', async () => {
		const res = await make().tick();
		expect(res.pagesExamined).toBe(3); // three project pages
		expect(res.created).toHaveLength(1);
		expect(res.skipped.no_entries).toBe(2); // no gotchas, no preferences
		const wi = pool.items[0];
		expect(wi.target).toBe('crewly-orc');
		expect(wi.status).toBe('queued');
		expect(wi.metadata).toMatchObject({ kind: 'standing-refresh', pageId: 'decisions-in-force', projectPath, watermark: '2026-09-20T00:00:00.000Z' });
		expect(wi.briefMarkdown).toContain('`dec:d1`');
		expect(wi.briefMarkdown).toContain('/skills/agent/core/standing-update/execute.sh --page decisions-in-force');
	});

	it('refreshes a custom question page like a built-in one and never raises the owner rules page (#914 P2)', async () => {
		await fs.writeFile(path.join(projectPath, '.crewly', 'standing-questions.json'), JSON.stringify({ questions: [
			{ id: 'rule-book', question: 'Which rules apply?', source: 'decisions', match: ['rule'] },
			{ id: 'k8s', question: 'What about Kubernetes?', source: 'decisions', match: ['kubernetes'] },
		] }));
		const res = await make().tick();
		expect(res.pagesExamined).toBe(5); // three built-in + two custom; owner rules is not a refresh candidate
		expect(res.created.map((c) => c.key)).toEqual([`project:${projectPath}:decisions-in-force`, `project:${projectPath}:rule-book`]);
		expect(res.skipped.no_entries).toBe(3); // gotchas, preferences, k8s (filter matched nothing)
		const custom = pool.items.find((wi) => wi.metadata?.['pageId'] === 'rule-book');
		expect(custom?.title).toContain('Which rules apply?');
		expect(custom?.briefMarkdown).toContain('--page rule-book');
		expect(pool.items.some((wi) => wi.metadata?.['pageId'] === 'owner-rules')).toBe(false);
	});

	// steamfun-ops 2026-09-30: a refresh queued for a dormant team's leader
	// tried a refused cold launch 230+ times a day. A chore must wait for its
	// target to be awake — and must still be raised once it is.
	it('does not queue a refresh for a target that is not running, and raises it once the target is awake', async () => {
		let awake = false;
		const isTargetAwake = jest.fn(async () => awake);
		const resolveProjectTarget = async (): Promise<string> => 'team-lead-1';
		const first = await make({ isTargetAwake, resolveProjectTarget }).tick();
		expect(first.created).toHaveLength(0);
		expect(first.skipped.target_dormant).toBe(1);
		expect(isTargetAwake).toHaveBeenCalledWith('team-lead-1');
		expect(pool.items).toHaveLength(0);

		awake = true;
		const second = await make({ isTargetAwake, resolveProjectTarget }).tick();
		expect(second.created).toHaveLength(1);
		expect(pool.items[0].target).toBe('team-lead-1');
	});

	it('treats a failing awake-check as dormant', async () => {
		const res = await make({ isTargetAwake: async () => { throw new Error('storage down'); } }).tick();
		expect(res.created).toHaveLength(0);
		expect(res.skipped.target_dormant).toBe(1);
	});

	it('does not raise again while the watermark has not moved, even after the WorkItem closes and the cooldown passes', async () => {
		await make().tick();
		pool.items[0].status = 'done'; // closed without refreshing the page
		clock += 48 * HOUR;
		const res = await make().tick();
		expect(res.created).toHaveLength(0);
		expect(res.skipped.watermark_unchanged).toBe(1);
	});

	it('retries a refresh that FAILED without writing the page, even though the watermark has not moved', async () => {
		await make().tick();
		pool.items[0].status = 'failed'; // closed WITHOUT refreshing the page
		clock += 6 * HOUR; // past cooldown
		const res = await make().tick();
		expect(res.created).toHaveLength(1);
		expect(res.skipped.watermark_unchanged).toBe(0);
		expect(pool.items[1].metadata?.['watermark']).toBe('2026-09-20T00:00:00.000Z'); // same watermark as the failed attempt
		const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
		expect(state[`project:${projectPath}:decisions-in-force`].retryCount).toBe(1);
	});

	it('retries a refresh that was CANCELLED without writing the page, the same as a failure', async () => {
		await make().tick();
		pool.items[0].status = 'cancelled';
		clock += 6 * HOUR;
		const res = await make().tick();
		expect(res.created).toHaveLength(1);
	});

	it('a retry still respects the cooldown — it does not fire immediately after the failure', async () => {
		await make().tick();
		pool.items[0].status = 'failed';
		clock += 1 * HOUR; // short of the 6h cooldown
		const res = await make().tick();
		expect(res.created).toHaveLength(0);
		expect(res.skipped.cooldown).toBe(1);
	});

	it('does not retry forever — stops once REFRESH_MAX_RETRIES is used up, even on repeated failures', async () => {
		const refresher = make({ cooldownMs: 1 }); // isolate the retry bound from the cooldown
		await refresher.tick();
		// REFRESH_MAX_RETRIES is 2: two retries succeed at raising a WorkItem, the third does not.
		for (let i = 0; i < 2; i++) {
			pool.items[pool.items.length - 1].status = 'failed';
			clock += HOUR;
			const res = await refresher.tick();
			expect(res.created).toHaveLength(1);
		}
		pool.items[pool.items.length - 1].status = 'failed';
		clock += HOUR;
		const res = await refresher.tick();
		expect(res.created).toHaveLength(0);
		expect(res.skipped.watermark_unchanged).toBe(1);
	});

	it('a NEW watermark resets the retry count — a fresh failure gets its own retries', async () => {
		const refresher = make({ cooldownMs: 1 });
		await refresher.tick();
		pool.items[0].status = 'failed';
		clock += HOUR;
		await refresher.tick(); // retry 1/2 used, for the OLD watermark
		let state = JSON.parse(await fs.readFile(statePath, 'utf8'));
		expect(state[`project:${projectPath}:decisions-in-force`].retryCount).toBe(1);

		pool.items[pool.items.length - 1].status = 'failed'; // close the retry too, so it is not still "inflight"
		await setDecisions([decision('d1', '2026-09-20T00:00:00.000Z'), decision('d2', '2026-09-26T08:00:00.000Z')]); // watermark moves
		clock += HOUR;
		await refresher.tick(); // a fresh raise for the NEW watermark — not a retry
		state = JSON.parse(await fs.readFile(statePath, 'utf8'));
		expect(state[`project:${projectPath}:decisions-in-force`].retryCount).toBe(0); // reset, not carried over as 2/2
	});

	it('a "done" close is never treated as a failure to retry', async () => {
		await make().tick();
		pool.items[0].status = 'done';
		clock += 6 * HOUR;
		const res = await make().tick();
		expect(res.created).toHaveLength(0);
		expect(res.skipped.watermark_unchanged).toBe(1);
	});

	it('raises again once the watermark moves (after the cooldown, with no open WorkItem)', async () => {
		await make().tick();
		pool.items[0].status = 'done';
		await setDecisions([decision('d1', '2026-09-20T00:00:00.000Z'), decision('d2', '2026-09-26T08:00:00.000Z')]);

		clock += 1 * HOUR;
		expect((await make().tick()).skipped.cooldown).toBe(1);

		clock += 6 * HOUR;
		const res = await make().tick();
		expect(res.created).toHaveLength(1);
		expect(pool.items[1].metadata?.['watermark']).toBe('2026-09-26T08:00:00.000Z');
	});

	it('does not stack a second WorkItem while one is still open', async () => {
		await make().tick();
		await setDecisions([decision('d1', '2026-09-20T00:00:00.000Z'), decision('d2', '2026-09-26T08:00:00.000Z')]);
		clock += 48 * HOUR;
		const res = await make().tick();
		expect(res.skipped.inflight).toBe(1);
		expect(pool.items).toHaveLength(1);
	});

	describe('retraction propagation (#914)', () => {
		const writePage = async (): Promise<void> => {
			await service.writeSection({ pageId: 'decisions-in-force', projectPath, heading: 'Rules', body: 'rule', cites: ['dec:d1'] });
		};

		it('a cited decision superseded (watermark unchanged) queues one refresh, and does not re-queue it every tick', async () => {
			await writePage();
			expect((await make().tick()).skipped.fresh).toBe(1);

			await setDecisions([{ ...decision('d1', '2026-09-20T00:00:00.000Z'), status: 'superseded', supersededBy: 'd2' }]);
			const res = await make().tick();
			expect(res.created).toHaveLength(1);
			expect(pool.items[0].title).toContain('1 basis invalidated');
			expect(pool.items[0].description).toContain('dec:d1');
			expect(pool.items[0].briefMarkdown).toContain('BASIS INVALIDATED: dec:d1 (no longer in force)');

			// Same retraction, WorkItem closed, cooldown passed: not raised again.
			pool.items[0].status = 'done';
			clock += 48 * HOUR;
			const again = await make().tick();
			expect(again.created).toHaveLength(0);
			expect(again.skipped.watermark_unchanged).toBe(1);
		});

		it('a retraction after an earlier refresh at the same watermark still queues one (the watermark gate alone would skip it)', async () => {
			expect((await make().tick()).created).toHaveLength(1); // page missing → raised at the d1 watermark
			pool.items[0].status = 'done';
			await writePage();
			clock += 48 * HOUR;
			expect((await make().tick()).skipped.fresh).toBe(1);

			await setDecisions([{ ...decision('d1', '2026-09-20T00:00:00.000Z'), supersededBy: 'd2' }]);
			const res = await make().tick();
			expect(res.created).toHaveLength(1);
			expect(pool.items[1].metadata?.['watermark']).toBe(pool.items[0].metadata?.['watermark']);
		});

		it('a deleted cited decision queues a refresh', async () => {
			await setDecisions([decision('d1', '2026-09-20T00:00:00.000Z'), decision('d0', '2026-09-19T00:00:00.000Z')]);
			await writePage();
			await setDecisions([decision('d0', '2026-09-19T00:00:00.000Z')]);
			const res = await make().tick();
			expect(res.created).toHaveLength(1);
			expect(pool.items[0].description).toContain('dec:d1');
		});

		it('all cited sources valid: nothing is queued', async () => {
			await writePage();
			await setDecisions([decision('d1', '2026-09-20T00:00:00.000Z'), { ...decision('dx', '2026-09-01T00:00:00.000Z'), status: 'superseded' }]);
			const res = await make().tick();
			expect(res.created).toHaveLength(0);
			expect(res.skipped.fresh).toBe(1);
		});
	});

	it('a refreshed page is fresh and raises nothing', async () => {
		await service.writeSection({ pageId: 'decisions-in-force', projectPath, heading: 'Rules', body: 'rule', cites: ['dec:d1'] });
		const res = await make().tick();
		expect(res.created).toHaveLength(0);
		expect(res.skipped.fresh).toBe(1);
	});

	it('caps creations per tick; the rest wait for the next tick', async () => {
		const p2 = path.join(tmp, 'proj2');
		const p3 = path.join(tmp, 'proj3');
		for (const p of [p2, p3]) {
			await fs.mkdir(path.join(p, '.crewly', 'knowledge'), { recursive: true });
			await fs.writeFile(path.join(p, '.crewly', 'knowledge', 'decisions.json'), JSON.stringify([decision('x', '2026-09-20T00:00:00.000Z')]));
		}
		const refresher = make({ listProjects: async () => [projectPath, p2, p3], maxCreatesPerTick: 2 });
		const first = await refresher.tick();
		expect(first.created).toHaveLength(2);
		expect(first.skipped.tick_cap).toBe(1);
		const second = await refresher.tick();
		expect(second.created).toHaveLength(1);
		expect(second.created[0].key).toContain('proj3');
	});

	it('persists what it raised across restarts', async () => {
		await make().tick();
		pool.items[0].status = 'done';
		clock += 48 * HOUR;
		// A new service instance (restart) reads the state file.
		expect((await make().tick()).skipped.watermark_unchanged).toBe(1);
		const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
		expect(Object.keys(state)).toEqual([`project:${projectPath}:decisions-in-force`]);
	});

	it('routes project pages to the resolved owner, falling back to the orchestrator on error', async () => {
		await make({ resolveProjectTarget: async () => 'crewly-product-sam' }).tick();
		expect(pool.items[0].target).toBe('crewly-product-sam');

		pool.items.length = 0;
		await fs.rm(statePath, { force: true });
		await make({ resolveProjectTarget: async () => { throw new Error('storage down'); } }).tick();
		expect(pool.items[0].target).toBe('crewly-orc');
	});

	it('routes the agent page to the agent itself', async () => {
		const adir = path.join(crewlyHome, 'agents', 'dev-1');
		await fs.mkdir(adir, { recursive: true });
		await fs.writeFile(path.join(adir, 'memory.json'), JSON.stringify({ roleKnowledge: [{ id: 'k1', content: 'blocked on review', createdAt: '2026-09-26T01:00:00.000Z' }] }));
		const res = await make({ listProjects: async () => [], listAgents: async () => ['dev-1'] }).tick();
		expect(res.pagesExamined).toBe(1);
		expect(pool.items[0]).toMatchObject({ target: 'dev-1', owner: 'agent' });
		expect(pool.items[0].briefMarkdown).toContain('--page unfinished-work --session dev-1');
	});

	it('the WorkItem never carries a secret from the source memory', async () => {
		await setDecisions([decision('d1', '2026-09-20T00:00:00.000Z', `rotate ${FAKE_KEY} monthly`)]);
		await make().tick();
		expect(JSON.stringify(pool.items[0])).not.toContain(FAKE_KEY);
	});

	describe('status reports do not flood refreshes (TL requirement, #816 after PR-A)', () => {
		/**
		 * Replays what one report-status call writes, through the real memory
		 * writers: the auto_remember "[COMPLETED]" decision, the project
		 * learning (learnings.md), and — the worst case — the same learning
		 * mirrored into the agent's roleKnowledge.
		 */
		const N = 10;
		let projectMemory: import('./project-memory.service.js').ProjectMemoryService;
		let agentMemory: import('./agent-memory.service.js').AgentMemoryService;

		const report = async (i: number, status: 'done' | 'failed'): Promise<void> => {
			const summary = `report ${i}: ${status === 'done' ? 'shipped' : 'broke on'} widget-${i} with a long enough summary`;
			await projectMemory.addDecision(projectPath, { title: `[COMPLETED] Task completed by dev-1: ${summary}`, decision: `[COMPLETED] ${summary}`, rationale: '', decidedBy: 'dev-1' });
			const learning = `${status === 'done' ? 'Task completed' : 'Task failed'}: ${summary}`;
			await projectMemory.recordLearning(projectPath, 'dev-1', 'developer', learning);
			await agentMemory.addRoleKnowledge('dev-1', { category: 'best-practice', content: learning, confidence: 0.5 });
		};

		beforeEach(async () => {
			const { ProjectMemoryService } = await import('./project-memory.service.js');
			const { AgentMemoryService } = await import('./agent-memory.service.js');
			projectMemory = ProjectMemoryService.getInstance();
			agentMemory = new AgentMemoryService(crewlyHome);
			await agentMemory.initializeAgent('dev-1', 'developer');
			await agentMemory.addRoleKnowledge('dev-1', { category: 'best-practice', content: 'Blocked on review of PR #818', confidence: 0.5 });
			// Both pages start fresh.
			await service.writeSection({ pageId: 'decisions-in-force', projectPath, heading: 'Rules', body: 'rule', cites: ['dec:d1'] });
			const [mem] = await service.loadSourceEntries((await import('./standing-answers.service.js')).AGENT_STANDING_PAGE, { sessionName: 'dev-1' });
			await service.writeSection({ pageId: 'unfinished-work', sessionName: 'dev-1', heading: 'PR', body: 'blocked', cites: [mem.cite] });
		});

		const tickAll = (): Promise<import('./standing-refresh.service.js').RefreshTickResult> =>
			make({ listAgents: async () => ['dev-1'] }).tick();

		it(`${N} "done" reports, one tick after each: 0 refresh WorkItems, and the pages stay fresh`, async () => {
			let examined = 0;
			for (let i = 0; i < N; i++) {
				await report(i, 'done');
				examined += (await tickAll()).pagesExamined;
				clock += 10 * 60 * 1000; // 10 min apart: all inside one cooldown window
			}
			expect(examined).toBe(N * 4); // 3 project pages + 1 agent page, every tick
			expect(pool.items).toHaveLength(0);
			const statuses = await service.listPageStatuses({ projectPath, sessionName: 'dev-1' });
			expect(statuses.filter((s) => s.page && s.stale)).toEqual([]);
			// The reports really were written (not a vacuous pass).
			const decisions = JSON.parse(await fs.readFile(decisionsFile(), 'utf8')) as unknown[];
			expect(decisions.length).toBe(1 + N);
			const learnings = await fs.readFile(path.join(projectPath, '.crewly', 'knowledge', 'learnings.md'), 'utf8');
			expect(learnings.split('Task completed:').length - 1).toBe(N);
		});

		it(`${N} "failed" reports inside one refresh window raise at most 1 refresh WorkItem`, async () => {
			for (let i = 0; i < N; i++) {
				await report(i, 'failed');
				await tickAll();
				clock += 10 * 60 * 1000;
			}
			// Failed reports ARE in scope for the agent page, so exactly one is
			// raised; the other N-1 ticks are held by the open WorkItem / cooldown.
			expect(pool.items).toHaveLength(1);
			expect(pool.items.every((wi) => wi.target === 'dev-1')).toBe(true); // never a project page
		});
	});

	describe('claim logs do not re-trigger the agent page', () => {
		let memory: import('./memory.service.js').MemoryService;
		let memoryFile: string;

		const CLAIM = `Claimed WorkItem 'Refresh standing answer "What is my unfinished work, and what is blocking it?" — dev-1' (id: 11111111-2222-4333-8444-555555555555, claim: 1aaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee) from Task Pool`;
		const claimMetadata = { title: 'claim', source: 'task-claim' };

		const remember = (content: string, metadata?: typeof claimMetadata): Promise<string> =>
			memory.remember({ agentId: 'dev-1', content, category: 'fact', scope: 'agent', metadata });
		const entries = async (): Promise<Array<{ id: string; content: string; superseded?: boolean }>> =>
			(JSON.parse(await fs.readFile(memoryFile, 'utf8')) as { roleKnowledge: Array<{ id: string; content: string; superseded?: boolean }> }).roleKnowledge;
		const tickAgent = (): Promise<import('./standing-refresh.service.js').RefreshTickResult> =>
			make({ listProjects: async () => [], listAgents: async () => ['dev-1'] }).tick();
		/** Waits so the next write is strictly newer than the page watermark. */
		const nextMillisecond = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

		beforeEach(async () => {
			const { MemoryService } = await import('./memory.service.js');
			const { AgentMemoryService } = await import('./agent-memory.service.js');
			const agentMemory = new AgentMemoryService(crewlyHome);
			await agentMemory.initializeAgent('dev-1', 'developer');
			memory = MemoryService.getInstance();
			// Point the unified service at the temp home, and keep the wiki mirror out.
			Object.assign(memory, { agentMemory, ingestToWiki: async () => undefined });
			memoryFile = path.join(crewlyHome, 'agents', 'dev-1', 'memory.json');
			const id = await remember('Blocked: the release waits for the owner to approve the restore step');
			await service.writeSection({ pageId: 'unfinished-work', sessionName: 'dev-1', heading: 'Open', body: 'waiting on approval', cites: [`mem:${id}`] });
			await nextMillisecond();
		});

		it('a claim-log memory newer than the watermark does not make the page stale', async () => {
			await remember(CLAIM, claimMetadata);
			expect((await entries()).some((e) => e.content === CLAIM)).toBe(true); // kept for restart recovery

			const res = await tickAgent();
			expect(res.pagesExamined).toBe(1);
			expect(res.skipped.fresh).toBe(1);
			expect(pool.items).toHaveLength(0);
		});

		it('a real learning newer than the watermark still makes the page stale', async () => {
			await remember('The restore step was approved, so the release is no longer blocked');

			const res = await tickAgent();
			expect(res.pagesExamined).toBe(1);
			expect(res.created).toHaveLength(1);
			expect(pool.items[0].title).toContain('(1 newer)');
		});

		it('a claim log never supersedes a cited learning that reads the same', async () => {
			const text = 'Claimed WorkItem for the quarterly report from Task Pool and waiting on finance numbers';
			const id = await remember(text);
			await service.writeSection({ pageId: 'unfinished-work', sessionName: 'dev-1', heading: 'Open', body: 'waiting on finance', cites: [`mem:${id}`] });
			await nextMillisecond();

			await remember(`${text} again`, claimMetadata);

			expect(await entries()).toHaveLength(3);
			expect((await entries()).find((e) => e.id === id)?.superseded).toBeUndefined();
			expect((await tickAgent()).skipped.fresh).toBe(1);
		});
	});

	it('examines nothing when there are no projects or agents, and says so', async () => {
		const res = await make({ listProjects: async () => [] }).tick();
		expect(res.pagesExamined).toBe(0);
		expect(res.created).toHaveLength(0);
	});
});
