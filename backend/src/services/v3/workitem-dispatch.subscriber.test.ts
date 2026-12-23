/**
 * Tests for WorkItemDispatchSubscriber.
 *
 * Covers the runtime path (workitem:queued event listener) and the dispatch
 * primitive used by both the subscriber and AgentAutoClaim's recovery.
 *
 * @module services/v3/workitem-dispatch.subscriber.test
 */

import axios from 'axios';
import { WorkItemDispatchSubscriber, isSpendCappedReply, isScheduledWorkItem, directBriefWorkItemId, dispatchNoticeWorkItemIds, isStaleDispatchNotice } from './workitem-dispatch.subscriber.js';
import { setSlackAutoWorkingService, type SlackAutoWorkingService } from '../slack/slack-auto-working.service.js';
import { setSpendCapGate, type SpendStop } from '../spend/spend-cap.gate.js';
import { TaskPoolService } from '../task-pool/task-pool.service.js';
import { createWorkItem } from '../../types/v2/index.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import { AUTORUN_CONSTANTS, WORK_ITEM_DESTINATION_CONSTANTS } from '../../constants.js';
import { buildTriggerOrigin } from '../orc/work-item-destination.js';
import { EventBusService } from '../event-bus/event-bus.service.js';
import { FreshTaskConversationService } from '../agent/fresh-task-conversation.service.js';
import { prepareWorkItemHandOver } from '../../controllers/monitoring/terminal.controller.js';
import { DIRECT_DELIVERY_CONSTANTS, DISPATCH_WRITE_RETRY_CONSTANTS, TUI_INPUT_GUARD } from '../../constants.js';
import { notePausedTeam, resetTeamPauseRegistryForTesting } from '../team/team-pause.registry.js';
import type { Team } from '../../types/index.js';

jest.mock('axios');
const mockTraceHarness = jest.fn();
jest.mock('../trace/trace-recorder.js', () => ({
  ...jest.requireActual('../trace/trace-recorder.js'),
  traceHarness: (...args: unknown[]) => mockTraceHarness(...args),
}));
// Retry waits (CREW-862) would add seconds to every failing write; keep the retries, drop the waits.
jest.mock('./terminal-write-retry.js', () => {
  const actual = jest.requireActual('./terminal-write-retry.js');
  return { ...actual, writeWithRetry: (write: () => Promise<unknown>, onRetry?: never) => actual.writeWithRetry(write, onRetry, async () => undefined) };
});
const mockedAxios = axios as jest.Mocked<typeof axios>;

const mockGetTimingBlock = jest.fn<string | null, [string]>(() => null);
jest.mock('../ai/self-improvement/task-timing.service.js', () => ({
  getTaskTimingService: () => ({ getTimingBlock: (target: string) => mockGetTimingBlock(target) }),
}));

jest.mock('../core/logger.service.js', () => ({
  LoggerService: {
    getInstance: () => ({
      createComponentLogger: () => ({
        info: jest.fn(),
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      }),
    }),
  },
}));

/**
 * Builds a minimal WorkItem fixture. Spec-required fields only — tests
 * override what they care about.
 */
function makeWorkItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    ...createWorkItem({
      type: 'project_task',
      owner: 'agent',
      title: 'default title',
      target: 'crewly-product-leo-21a5477e',
    }),
    ...overrides,
  };
}

describe('WorkItemDispatchSubscriber', () => {
  beforeEach(() => {
    WorkItemDispatchSubscriber.resetInstance();
    jest.clearAllMocks();
    mockedAxios.post.mockResolvedValue({ status: 200, data: { success: true } });
  });

  describe('a refused write is retried, a timed-out one is not, and a lost one stays queued and visible (CREW-862)', () => {
    const timeoutErr = (): Error => Object.assign(new Error('timeout of 45000ms exceeded'), { code: 'ECONNABORTED' });
    const refusedErr = (): Error => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), { code: 'ECONNREFUSED' });

    it('dispatch: a write refused once is delivered on the retry', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      mockedAxios.post.mockRejectedValueOnce(refusedErr());
      const out = await svc.dispatchOutcome(makeWorkItem({ id: 'wi-t1', target: 'ce-owen' }));
      expect(out.status).toBe('delivered');
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });

    it('dispatch: a write that keeps being refused fails after MAX_ATTEMPTS, frees the key, and is flagged', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      for (let i = 0; i < DISPATCH_WRITE_RETRY_CONSTANTS.MAX_ATTEMPTS; i++) mockedAxios.post.mockRejectedValueOnce(refusedErr());
      const out = await svc.redispatchOutcome(makeWorkItem({ id: 'wi-t2', target: 'ce-owen' }));
      expect(out.status).toBe('failed');
      expect(out.reason).toContain('ECONNREFUSED');
      expect(mockedAxios.post).toHaveBeenCalledTimes(DISPATCH_WRITE_RETRY_CONSTANTS.MAX_ATTEMPTS);
      expect(mockTraceHarness).toHaveBeenCalledWith('harness.redelivery', expect.objectContaining({ outcome: 'failed' }));
      // the item was not marked dispatched: the next push goes out
      expect(await svc.dispatchTo(makeWorkItem({ id: 'wi-t2', target: 'ce-owen' }))).toBe(true);
    });

    it('batch: a reminder that keeps being refused is traced as not delivered for every item', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      for (let i = 0; i < DISPATCH_WRITE_RETRY_CONSTANTS.MAX_ATTEMPTS; i++) mockedAxios.post.mockRejectedValueOnce(refusedErr());
      const wrote = await svc.redispatchMany([
        makeWorkItem({ id: 'wi-b1', target: 'ce-owen' }),
        makeWorkItem({ id: 'wi-b2', target: 'ce-owen' }),
      ]);
      expect(wrote).toBe(false);
      const failed = mockTraceHarness.mock.calls.filter(([type, e]) => type === 'harness.redelivery' && e.outcome === 'failed');
      expect(failed).toHaveLength(2);
    });

    it('dispatch: a write that TIMES OUT is not retried (it may still be delivering) but the item stays queued and traced', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      mockedAxios.post.mockRejectedValueOnce(timeoutErr());
      const out = await svc.redispatchOutcome(makeWorkItem({ id: 'wi-t3', target: 'ce-owen' }));
      expect(out.status).toBe('failed');
      expect(out.reason).toContain('timeout');
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(mockTraceHarness).toHaveBeenCalledWith('harness.redelivery', expect.objectContaining({ outcome: 'failed' }));
      expect(await svc.dispatchTo(makeWorkItem({ id: 'wi-t3', target: 'ce-owen' }))).toBe(true);
    });

    it('batch: a reminder that TIMES OUT is not retried and is traced as not delivered', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      mockedAxios.post.mockRejectedValueOnce(timeoutErr());
      expect(await svc.redispatchMany([makeWorkItem({ id: 'wi-b3', target: 'ce-owen' }), makeWorkItem({ id: 'wi-b4', target: 'ce-owen' })])).toBe(false);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('a refused write (HTTP 404) is not retried', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      mockedAxios.post.mockRejectedValueOnce({ response: { status: 404 }, message: 'Request failed with status code 404' });
      const out = await svc.dispatchOutcome(makeWorkItem({ id: 'wi-t4', target: 'ce-owen' }));
      expect(out.status).toBe('failed');
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('no brief for an item that finished meanwhile (CREW-966)', () => {
    const poolShowing = (...statuses: string[]): void => {
      const findWorkItem = jest.fn();
      for (const status of statuses) findWorkItem.mockResolvedValueOnce({ status });
      findWorkItem.mockResolvedValue({ status: statuses[statuses.length - 1] });
      jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({ findWorkItem } as unknown as TaskPoolService);
    };

    it('a re-push for an item the agent just handed in writes nothing and is not traced as a failure', async () => {
      poolShowing('done_by_worker');
      const out = await WorkItemDispatchSubscriber.getInstance().redispatchOutcome(makeWorkItem({ id: 'wi-f1', target: 'ce-wren' }));
      expect(out).toEqual({ status: 'held', reason: expect.stringContaining('already finished') });
      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(mockTraceHarness).not.toHaveBeenCalledWith('harness.redelivery', expect.anything());
    });

    it('a write refused with 409 because the agent finished the item meanwhile is held, not failed', async () => {
      poolShowing('running', 'done_by_worker');
      mockedAxios.post.mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 409'), { response: { status: 409 } }));
      const out = await WorkItemDispatchSubscriber.getInstance().redispatchOutcome(makeWorkItem({ id: 'wi-f2', target: 'ce-wren' }));
      expect(out.status).toBe('held');
      expect(mockTraceHarness).not.toHaveBeenCalledWith('harness.redelivery', expect.anything());
    });

    it('a 409 for an item that is still open stays a failed write', async () => {
      poolShowing('running');
      mockedAxios.post.mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 409'), { response: { status: 409 } }));
      const out = await WorkItemDispatchSubscriber.getInstance().redispatchOutcome(makeWorkItem({ id: 'wi-f3', target: 'ce-wren' }));
      expect(out.status).toBe('failed');
      expect(out.reason).toContain('HTTP 409');
    });

    it('an item still open is pushed as before', async () => {
      poolShowing('queued');
      const out = await WorkItemDispatchSubscriber.getInstance().redispatchOutcome(makeWorkItem({ id: 'wi-f4', target: 'ce-wren' }));
      expect(out.status).toBe('delivered');
    });
  });

  describe('singleton', () => {
    it('returns the same instance', () => {
      const a = WorkItemDispatchSubscriber.getInstance();
      const b = WorkItemDispatchSubscriber.getInstance();
      expect(a).toBe(b);
    });
  });

  describe('team pause (specs/2026-10-04-team-pause.md)', () => {
    const crewly = (paused: boolean): Team => ({
      id: 'team-crewly',
      name: 'Crewly',
      members: [{ id: '21a5477e-0000', name: 'Leo', sessionName: 'crewly-product-leo-21a5477e' } as Team['members'][number]],
      projectIds: [],
      createdAt: '',
      updatedAt: '',
      ...(paused ? { paused: { pausedAt: '2026-10-04T00:00:00.000Z', by: 'owner' as const } } : {}),
    });
    afterEach(() => resetTeamPauseRegistryForTesting());

    it('does not dispatch to a paused target and does not mark it dispatched', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      notePausedTeam(crewly(true));
      const wi = makeWorkItem({ id: 'wi-paused' });
      expect(await svc.dispatchTo(wi)).toBe(false);
      expect(mockedAxios.post).not.toHaveBeenCalled();

      // Resumed → the same item dispatches.
      notePausedTeam(crewly(false));
      expect(await svc.dispatchTo(wi)).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('dispatchTo — team budget gate', () => {
    it('skips the push (and does not mark dispatched) when the target team is over budget', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      let allowed = false;
      svc.setTeamBudgetGate({
        checkForSession: async () => ({
          allowed,
          reason: allowed ? undefined : 'team_budget_exceeded',
          detail: 'over',
          level: allowed ? 'ok' : 'blocked',
          teamId: 't1',
          teamName: 'T',
          usage: { tokensToday: 0, usdThisMonth: 0, sessions: [] },
        }),
      });
      const wi = makeWorkItem({ id: 'wi-budget' });

      expect(await svc.dispatchTo(wi)).toBe(false);
      expect(mockedAxios.post).not.toHaveBeenCalled();

      // Budget window resets → the same WI dispatches on the next attempt.
      allowed = true;
      expect(await svc.dispatchTo(wi)).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('fails open when the gate throws', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setTeamBudgetGate({
        checkForSession: async () => {
          throw new Error('gate down');
        },
      });
      expect(await svc.dispatchTo(makeWorkItem({ id: 'wi-open' }))).toBe(true);
    });
  });

  describe('scheduled work and the "working on it" watch', () => {
    let noted: string[];
    beforeEach(() => {
      noted = [];
      setSlackAutoWorkingService({ noteScheduledDelivery: (s: string) => noted.push(s) } as unknown as SlackAutoWorkingService);
    });
    afterEach(() => setSlackAutoWorkingService(null));

    it('isScheduledWorkItem: trigger origin, bare triggerId, or a cron source — yes; anything else — no', () => {
      expect(isScheduledWorkItem(makeWorkItem({ metadata: { origin: { kind: 'trigger', topic: 'nightly' } } }))).toBe(true);
      expect(isScheduledWorkItem(makeWorkItem({ triggerId: 'trg-1' }))).toBe(true);
      expect(isScheduledWorkItem(makeWorkItem({ metadata: { source: 'cron' } }))).toBe(true);
      expect(isScheduledWorkItem(makeWorkItem({ metadata: { origin: { kind: 'owner', conversationId: 'c1' } } }))).toBe(false);
      expect(isScheduledWorkItem(makeWorkItem())).toBe(false);
    });

    it('a delivered trigger brief tells the watch its turn is scheduled work', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      await svc.dispatchTo(makeWorkItem({ id: 'wi-nightly', target: 'mk-dana', triggerId: 'trg-2200' }));
      expect(noted).toEqual(['mk-dana']);
    });

    it('an owner-asked brief does not, nor a write that failed', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      await svc.dispatchTo(makeWorkItem({ id: 'wi-asked', target: 'mk-dana' }));
      mockedAxios.post.mockRejectedValue(new Error('ECONNREFUSED'));
      await svc.dispatchTo(makeWorkItem({ id: 'wi-nightly-2', target: 'mk-dana', triggerId: 'trg-2200' }));
      expect(noted).toEqual([]);
    });

    it('a batched reminder carrying a trigger item counts too', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      await svc.redispatchMany([
        makeWorkItem({ id: 'wi-a', target: 'mk-dana' }),
        makeWorkItem({ id: 'wi-b', target: 'mk-dana', triggerId: 'trg-2200' }),
      ]);
      expect(noted).toEqual(['mk-dana']);
    });
  });

  describe('dispatchTo', () => {
    it('POSTs a [CREWLY-DISPATCH] message to the target session', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-1', target: 'crewly-product-max-358c7cb7' });

      const ok = await svc.dispatchTo(wi);
      expect(ok).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);

      const [url, body, config] = mockedAxios.post.mock.calls[0];
      expect(url).toContain('/api/terminal/crewly-product-max-358c7cb7/write');
      expect((body as { mode: string }).mode).toBe('message');
      expect((body as { data: string }).data).toContain('[CREWLY-DISPATCH]');
      expect((body as { data: string }).data).toContain('wi-1');
      expect((body as { data: string }).data).toContain('poll-tasks');
      expect((config as { headers: { 'X-Agent-Session': string } }).headers['X-Agent-Session']).toBe('WorkItemDispatch');
    });

    it('waits for the guarded paste instead of giving up after 5 s (#1431)', async () => {
      // The server answers the write only after the paste landed, which can take
      // ~37 s. A shorter client timeout records "failed" for a brief that was
      // still delivered and redispatches it behind the one that landed.
      const svc = WorkItemDispatchSubscriber.getInstance();
      await svc.dispatchTo(makeWorkItem({ id: 'wi-slow-paste', target: 'crewly-product-max-358c7cb7' }));
      const [, , config] = mockedAxios.post.mock.calls[0];
      const { timeout } = config as { timeout: number };
      expect(timeout).toBe(TUI_INPUT_GUARD.WRITE_CLIENT_TIMEOUT_MS);
      expect(timeout).toBeGreaterThan(
        TUI_INPUT_GUARD.PASTE_PENDING_HOLD_MS + TUI_INPUT_GUARD.PASTE_RENDER_MAX_WAIT_MS + 5_000,
      );
    });

    it('skips WIs without a target', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-no-target', target: undefined });

      const ok = await svc.dispatchTo(wi);
      expect(ok).toBe(false);
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('skips SLA tracker WIs (respond_to_user pattern)', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({
        id: 'request:abc-123:respond_to_user',
        target: 'crewly-orc',
      });

      const ok = await svc.dispatchTo(wi);
      expect(ok).toBe(false);
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('is idempotent: a second call for the same WI is a no-op', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-dup' });

      const first = await svc.dispatchTo(wi);
      const second = await svc.dispatchTo(wi);

      expect(first).toBe(true);
      expect(second).toBe(false);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('does not mark dispatched on HTTP failure (allows retry)', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-failing' });

      for (let i = 0; i < DISPATCH_WRITE_RETRY_CONSTANTS.MAX_ATTEMPTS; i++) mockedAxios.post.mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:8787'));
      const first = await svc.dispatchTo(wi);
      expect(first).toBe(false);

      // Now succeeds — should still be allowed (not blocked by dedup set)
      mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { success: true } });
      const retry = await svc.dispatchTo(wi);
      expect(retry).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledTimes(DISPATCH_WRITE_RETRY_CONSTANTS.MAX_ATTEMPTS + 1);
    });

    it('encodes session names with special characters into the URL', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-encode', target: 'agent name with space' });

      await svc.dispatchTo(wi);
      const [url] = mockedAxios.post.mock.calls[0];
      expect(url).toContain(encodeURIComponent('agent name with space'));
    });

    it('re-dispatches the same WI to a different target (Steve 2026-05-15 dogfood)', async () => {
      // Concrete repro: WI 20a778bc was dispatched to ethan (claim
      // expired without ethan starting work, WI requeued), then
      // AutoClaim reassigned it to crewly-orc. Before this fix the
      // dispatched-set short-circuited on workItemId alone and orc
      // never received the [CREWLY-DISPATCH] message. Composite key
      // restores the second dispatch.
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-reassigned', target: 'agent-ethan' });

      const first = await svc.dispatchTo(wi);
      expect(first).toBe(true);

      // Same WI, NEW target (reassignment scenario)
      const reassigned = { ...wi, target: 'crewly-orc' };
      const second = await svc.dispatchTo(reassigned);
      expect(second).toBe(true);

      // Confirm BOTH targets received the message
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
      const [url1] = mockedAxios.post.mock.calls[0];
      const [url2] = mockedAxios.post.mock.calls[1];
      expect(url1).toContain('agent-ethan');
      expect(url2).toContain('crewly-orc');
    });

    it('still dedups within (workItemId, target) — a third call to the SAME target is a no-op', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-target-dedup', target: 'agent-foo' });

      await svc.dispatchTo(wi);
      await svc.dispatchTo(wi);
      const third = await svc.dispatchTo(wi);
      expect(third).toBe(false);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('daily token cap', () => {
    const capped = new Set<string>();
    const stop = (session: string): SpendStop => ({ session, scope: 'agent', capTokens: 1_000_000, usedTokens: 1_200_000 });

    beforeEach(() => {
      capped.clear();
      setSpendCapGate({ stopOf: (session) => (capped.has(session) ? stop(session) : null) });
    });

    afterEach(() => {
      setSpendCapGate(null);
    });

    it('does not write to a capped target and does not mark it dispatched', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-capped', target: 'sora' });
      capped.add('sora');

      expect(await svc.dispatchTo(wi)).toBe(false);
      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(svc.isDelivered('wi-capped', 'sora')).toBe(false);

      // The stop lifts → the same WorkItem is delivered.
      capped.clear();
      expect(await svc.dispatchTo(wi)).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('treats a 202 spendCapped reply (cap fired during the write) as not delivered', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-race', target: 'sora' });
      mockedAxios.post.mockResolvedValueOnce({
        status: 202,
        data: { success: true, queued: true, spendCapped: true, message: '[SPEND_CAP] Sora hit its daily token cap; message queued' },
      });

      expect(await svc.dispatchTo(wi)).toBe(false);
      expect(svc.isDelivered('wi-race', 'sora')).toBe(false);
    });

    it('a batch reminder to a capped target is not written; a 202 spendCapped batch is not delivered', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const a = makeWorkItem({ id: 'wi-a', target: 'sora' });
      const b = makeWorkItem({ id: 'wi-b', target: 'sora' });
      capped.add('sora');
      expect(await svc.redispatchMany([a, b])).toBe(false);
      expect(mockedAxios.post).not.toHaveBeenCalled();

      capped.clear();
      mockedAxios.post.mockResolvedValueOnce({ status: 202, data: { success: true, queued: true, spendCapped: true } });
      expect(await svc.redispatchMany([a, b])).toBe(false);
      expect(svc.isDelivered('wi-a', 'sora')).toBe(false);
    });

    it('a plain queued reply (agent busy) still counts as delivered', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      mockedAxios.post.mockResolvedValueOnce({ status: 202, data: { success: true, queued: true } });
      expect(await svc.dispatchTo(makeWorkItem({ id: 'wi-busy', target: 'sora' }))).toBe(true);
    });

    it('isSpendCappedReply reads only an explicit spendCapped: true', () => {
      expect(isSpendCappedReply({ spendCapped: true })).toBe(true);
      expect(isSpendCappedReply({ queued: true })).toBe(false);
      expect(isSpendCappedReply(undefined)).toBe(false);
      expect(isSpendCappedReply('spendCapped')).toBe(false);
    });
  });

  describe('redispatchOutcome — says why a brief did not land (CREW-394)', () => {
    afterEach(() => resetTeamPauseRegistryForTesting());

    it('a refused write is "failed" with the HTTP status; it is not delivered and the key is free for a retry', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-409' });
      mockedAxios.post.mockRejectedValueOnce({ response: { status: 409 }, message: 'Request failed with status code 409' });
      const out = await svc.redispatchOutcome(wi);
      expect(out).toMatchObject({ status: 'failed', httpStatus: 409 });
      expect(out.reason).toContain('409');
      expect(await svc.redispatch(wi)).toBe(true);
    });

    it('a write that gets no response is "failed" and carries the error text', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      mockedAxios.post.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const out = await svc.redispatchOutcome(makeWorkItem({ id: 'wi-noresp' }));
      expect(out.status).toBe('failed');
      expect(out.reason).toContain('ECONNREFUSED');
    });

    it('a paused team is "held" (nothing written, not a write failure)', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      notePausedTeam({
        id: 'team-crewly',
        name: 'Crewly',
        members: [{ id: '21a5477e-0000', name: 'Leo', sessionName: 'crewly-product-leo-21a5477e' } as Team['members'][number]],
        projectIds: [],
        createdAt: '',
        updatedAt: '',
        paused: { pausedAt: '2026-10-04T00:00:00.000Z', by: 'owner' as const },
      });
      const out = await svc.redispatchOutcome(makeWorkItem({ id: 'wi-held' }));
      expect(out.status).toBe('held');
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('a written push is "delivered"; the boolean redispatch is true only for delivered / queued', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      expect((await svc.redispatchOutcome(makeWorkItem({ id: 'wi-ok' }))).status).toBe('delivered');
    });
  });

  describe('redispatchMany (one reminder per agent)', () => {
    it('writes ONE [CREWLY-DISPATCH] message listing every WI and re-arms their dedup keys', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const a = makeWorkItem({ id: 'wi-a', target: 'sora', title: 'first item' });
      const b = makeWorkItem({ id: 'wi-b', target: 'sora', title: 'second item' });
      await svc.dispatchTo(a); // already dispatched once → dedup key set
      mockedAxios.post.mockClear();

      const ok = await svc.redispatchMany([a, b]);
      expect(ok).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      const [url, body] = mockedAxios.post.mock.calls[0];
      expect(url).toContain('/api/terminal/sora/write');
      const text = (body as { data: string }).data;
      expect(text).toContain('[CREWLY-DISPATCH] 2 WorkItems');
      expect(text).toContain('1. wi-a');
      expect(text).toContain('2. wi-b');
      expect(text).toContain('second item');
      expect(text).toContain('"sessionName":"sora"');
      // One at a time — the agent can hold only one claim (2026-09-29, CE-19).
      expect(text).toContain('ONE AT A TIME');
      expect(text).not.toContain('in this turn');
    });

    it('drops items for other targets and SLA trackers, and delegates a single item to redispatch', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const a = makeWorkItem({ id: 'wi-a', target: 'sora' });
      const other = makeWorkItem({ id: 'wi-o', target: 'someone-else' });

      const ok = await svc.redispatchMany([a, other]);
      expect(ok).toBe(true);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      const text = (mockedAxios.post.mock.calls[0][1] as { data: string }).data;
      expect(text).toContain('wi-a');
      expect(text).not.toContain('wi-o');
      expect(text).not.toContain('WorkItems are still queued'); // single-item format
    });

    it('returns false for an empty batch or one without a target', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      expect(await svc.redispatchMany([])).toBe(false);
      expect(await svc.redispatchMany([makeWorkItem({ id: 'wi-x', target: undefined })])).toBe(false);
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });

    it('does not mark the batch dispatched when the write fails', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const a = makeWorkItem({ id: 'wi-a', target: 'sora' });
      const b = makeWorkItem({ id: 'wi-b', target: 'sora' });
      mockedAxios.post.mockRejectedValue(new Error('ECONNREFUSED'));

      expect(await svc.redispatchMany([a, b])).toBe(false);
      // A later plain dispatch of either item must still go through.
      mockedAxios.post.mockResolvedValue({ status: 200, data: { success: true } });
      expect(await svc.dispatchTo(a)).toBe(true);
    });
  });

  describe('event subscription', () => {
    it('warns when started without initialization', () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      expect(() => svc.start()).not.toThrow();
    });

    it('subscribes to event_published', () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const mockEventBus = { on: jest.fn() };
      svc.initialize(mockEventBus);
      svc.start();
      expect(mockEventBus.on).toHaveBeenCalledWith('event_published', expect.any(Function));
    });

    it('dispatches on workitem:queued, ignores other event types', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const mockEventBus = { on: jest.fn() };
      svc.initialize(mockEventBus);
      svc.start();

      const wi = makeWorkItem({ id: 'wi-from-event' });
      jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({
        findWorkItem: jest.fn().mockResolvedValue(wi),
      } as unknown as TaskPoolService);

      // Pull the registered handler
      const handler = mockEventBus.on.mock.calls[0][1];

      // Wrong event type — no dispatch
      await handler({ eventType: 'task:done', workItemId: 'wi-from-event' });
      expect(mockedAxios.post).not.toHaveBeenCalled();

      // Right event type — dispatch
      handler({ eventType: 'workitem:queued', workItemId: 'wi-from-event' });
      // handler is fire-and-forget; allow async settle
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('skips event dispatch when WI has already moved past queued', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const mockEventBus = { on: jest.fn() };
      svc.initialize(mockEventBus);
      svc.start();

      const movedWi = makeWorkItem({ id: 'wi-moved', status: 'running' });
      jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({
        findWorkItem: jest.fn().mockResolvedValue(movedWi),
      } as unknown as TaskPoolService);

      const handler = mockEventBus.on.mock.calls[0][1];
      handler({ eventType: 'workitem:queued', workItemId: 'wi-moved' });
      await new Promise((resolve) => setImmediate(resolve));

      expect(mockedAxios.post).not.toHaveBeenCalled();
    });
  });

  describe('workitem:queued through the real EventBus (id + target reach the dispatcher)', () => {
    let bus: EventBusService;
    afterEach(() => bus?.cleanup());

    /** Publish exactly what TaskPoolService.publishWorkItemQueued publishes. */
    const publishQueued = (wi: WorkItem) =>
      bus.publish({
        id: `workitem:queued:${wi.id}`,
        type: 'workitem:queued',
        timestamp: new Date().toISOString(),
        teamId: '',
        teamName: '',
        memberId: '',
        memberName: '',
        sessionName: '',
        previousValue: '',
        newValue: wi.status,
        changedField: 'taskStatus',
        workItemId: wi.id,
        ...(wi.target ? { target: wi.target } : {}),
      });
    const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };

    beforeEach(() => {
      bus = new EventBusService();
    });

    it('dispatches a queued WorkItem pushed through the bus exactly once', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setTaskConversationPreparer({ prepareForTask: jest.fn(async () => ({ cleared: false })) });
      svc.initialize(bus);
      svc.start();
      const wi = makeWorkItem({ id: 'wi-bus', target: 'team-ella-1' });
      jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({
        findWorkItem: jest.fn().mockResolvedValue(wi),
      } as unknown as TaskPoolService);

      publishQueued(wi);
      await settle();
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(mockedAxios.post.mock.calls[0][0]).toContain('/api/terminal/team-ella-1/write');

      // A later auto-claim hand-off of the same (WI, target) is deduped.
      expect(await svc.dispatchTo(wi)).toBe(false);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('does not push to the orchestrator on queue (the reconciler handles its WorkItems)', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.initialize(bus);
      svc.start();
      const find = jest.fn().mockResolvedValue(makeWorkItem({ id: 'wi-orc', target: 'crewly-orc' }));
      jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({ findWorkItem: find } as unknown as TaskPoolService);
      publishQueued(makeWorkItem({ id: 'wi-orc', target: 'crewly-orc' }));
      await settle();
      expect(find).not.toHaveBeenCalled();
      expect(mockedAxios.post).not.toHaveBeenCalled();
    });
  });

  describe('direct hand-over (team-leader delegate-task) + queued push: one delivery, one clear', () => {
    let bus: EventBusService;
    let clears: number;
    let prepares: string[];
    let lastRoot: string | null;
    const TARGET = 'team-ella-1';

    /** Fresh-conversation stand-in with the real root rule: clear only on a new root. */
    const fakeFresh = {
      prepareForTask: jest.fn(async (_s: string, wi: Pick<WorkItem, 'id'>) => {
        prepares.push(wi.id);
        const cleared = lastRoot !== null && lastRoot !== wi.id;
        lastRoot = wi.id;
        if (cleared) clears += 1;
        return cleared ? { cleared: true, handoverPath: '/h/ella.md' } : { cleared: false };
      }),
    };

    const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      bus = new EventBusService();
      clears = 0;
      prepares = [];
      lastRoot = 'previous-task';
      fakeFresh.prepareForTask.mockClear();
      jest.spyOn(FreshTaskConversationService, 'getInstance').mockReturnValue(fakeFresh as unknown as FreshTaskConversationService);
    });
    afterEach(() => {
      bus.cleanup();
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    const setup = (wi: WorkItem) => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setTaskConversationPreparer(fakeFresh);
      svc.initialize(bus);
      svc.start();
      jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({
        findWorkItem: jest.fn().mockResolvedValue(wi),
      } as unknown as TaskPoolService);
      bus.publish({
        id: `workitem:queued:${wi.id}`,
        type: 'workitem:queued',
        timestamp: new Date().toISOString(),
        teamId: '',
        teamName: '',
        memberId: '',
        memberName: '',
        sessionName: '',
        previousValue: '',
        newValue: 'queued',
        changedField: 'taskStatus',
        workItemId: wi.id,
        target: wi.target,
      });
      return svc;
    };
    const direct = (id: string) =>
      makeWorkItem({ id, target: TARGET, metadata: { [DIRECT_DELIVERY_CONSTANTS.METADATA_FLAG]: true } });

    it('the hand-over delivers and clears once; the queued push never fires', async () => {
      const wi = direct('wi-tl');
      setup(wi);
      await settle();
      expect(mockedAxios.post).not.toHaveBeenCalled(); // held for the hand-over

      const handOver = await prepareWorkItemHandOver(TARGET, 'wi-tl', 'WorkItem wi-tl — build it');
      expect(handOver.message).toContain('/h/ella.md');
      handOver.delivered(true);

      await jest.advanceTimersByTimeAsync(DIRECT_DELIVERY_CONSTANTS.GRACE_MS + 1_000);
      await settle();
      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(clears).toBe(1);
      expect(prepares).toEqual(['wi-tl']);
    });

    it('a hand-over that failed leaves it to the dispatcher, which delivers once without a second clear', async () => {
      const wi = direct('wi-fail');
      setup(wi);
      await settle();
      const handOver = await prepareWorkItemHandOver(TARGET, 'wi-fail', 'WorkItem wi-fail — build it');
      handOver.failed();

      await jest.advanceTimersByTimeAsync(DIRECT_DELIVERY_CONSTANTS.GRACE_MS + 1_000);
      await settle();
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(clears).toBe(1); // the dispatcher's prepare sees the same root
    });

    it('with no hand-over at all, the dispatcher delivers after the grace window', async () => {
      setup(direct('wi-none'));
      await settle();
      await jest.advanceTimersByTimeAsync(DIRECT_DELIVERY_CONSTANTS.GRACE_MS - 1_000);
      expect(mockedAxios.post).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2_000);
      await settle();
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(clears).toBe(1);
    });

    it('a hand-over arriving while the dispatcher is mid-dispatch does not take the key again (no second clear)', async () => {
      // Not flagged: the dispatcher pushes at once, and its write is slow.
      let release!: () => void;
      mockedAxios.post.mockImplementation(() => new Promise((r) => { release = () => r({ status: 200, data: {} }); }));
      const wi = makeWorkItem({ id: 'wi-race', target: TARGET });
      const svc = setup(wi);
      await settle();
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);

      expect(svc.claimDirectDelivery('wi-race', TARGET)).toBe(false);
      const handOver = await prepareWorkItemHandOver(TARGET, 'wi-race', 'WorkItem wi-race — go');
      expect(handOver.message).toBe('WorkItem wi-race — go'); // same root: no note, no clear
      handOver.failed(); // must NOT free the dispatcher's key
      release();
      await settle();
      expect(svc.isDelivered('wi-race', TARGET)).toBe(true);
      expect(clears).toBe(1);
    });
  });

  describe('message format', () => {
    it('truncates long titles to keep terminal lines bounded', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const longTitle = 'A'.repeat(200);
      const wi = makeWorkItem({ id: 'wi-long', title: longTitle });

      await svc.dispatchTo(wi);
      const body = mockedAxios.post.mock.calls[0][1] as { data: string };
      expect(body.data).toContain('A'.repeat(77));
      expect(body.data).toContain('...');
      expect(body.data).not.toContain('A'.repeat(81));
    });

    it('embeds the runnable poll-tasks command for the target', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const wi = makeWorkItem({ id: 'wi-cmd', target: 'crewly-product-quinn-47ce967d' });

      await svc.dispatchTo(wi);
      const body = mockedAxios.post.mock.calls[0][1] as { data: string };
      expect(body.data).toContain('bash $AGENT_SKILLS_PATH/core/poll-tasks/execute.sh');
      expect(body.data).toContain('"sessionName":"crewly-product-quinn-47ce967d"');
    });

    it("includes the target's own task-timing summary when it has history", async () => {
      mockGetTimingBlock.mockImplementation((target) => (target === 'crewly-product-quinn-47ce967d' ? 'Your own task times: revision median 23 min (11 min–60 min, n=12).' : null));
      const svc = WorkItemDispatchSubscriber.getInstance();
      await svc.dispatchTo(makeWorkItem({ id: 'wi-eta', target: 'crewly-product-quinn-47ce967d' }));
      const body = mockedAxios.post.mock.calls[0][1] as { data: string };
      expect(body.data).toContain('  Your own task times: revision median 23 min');
      mockGetTimingBlock.mockImplementation(() => null);
    });

    it('omits the timing summary when the target has no history', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      await svc.dispatchTo(makeWorkItem({ id: 'wi-noeta' }));
      const body = mockedAxios.post.mock.calls[0][1] as { data: string };
      expect(body.data).not.toContain('task times');
    });
  });

  describe('a clear held for auto-run approval', () => {
    afterEach(() => {
      WorkItemDispatchSubscriber.getInstance().stop();
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('does not deliver, retries on a timer, and delivers once after approval', async () => {
      jest.useFakeTimers();
      const wi = makeWorkItem({ id: 'wi-held', target: 'ce-wren' });
      jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({ findWorkItem: jest.fn(async () => wi) } as unknown as TaskPoolService);
      let held = true;
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setTaskConversationPreparer({ prepareForTask: jest.fn(async () => (held ? { cleared: false, held: true } : { cleared: false })) });

      expect((await svc.dispatchOutcome(wi)).status).toBe('held');
      await jest.advanceTimersByTimeAsync(AUTORUN_CONSTANTS.HELD_RECHECK_MS);
      expect(mockedAxios.post).not.toHaveBeenCalled();

      held = false;
      await jest.advanceTimersByTimeAsync(AUTORUN_CONSTANTS.HELD_RECHECK_MS);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(AUTORUN_CONSTANTS.HELD_RECHECK_MS * 3);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it('delivers the hand-over text of a held direct delivery, and drops a hold that is no longer queued', async () => {
      jest.useFakeTimers();
      const wi = makeWorkItem({ id: 'wi-hand', target: 'ce-wren' });
      const gone = makeWorkItem({ id: 'wi-gone', target: 'ce-wren' });
      jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({
        findWorkItem: jest.fn(async (id: string) => (id === 'wi-hand' ? wi : { ...gone, status: 'cancelled' })),
      } as unknown as TaskPoolService);
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setTaskConversationPreparer({ prepareForTask: jest.fn(async () => ({ cleared: false })) });
      svc.holdForClear(wi, 'WorkItem wi-hand: the wording of the hand-over');
      svc.holdForClear(gone);

      await jest.advanceTimersByTimeAsync(AUTORUN_CONSTANTS.HELD_RECHECK_MS);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockedAxios.post.mock.calls[0][1])).toContain('the wording of the hand-over');
    });
  });

  describe('fresh conversation per task', () => {
    it('prepares the conversation before the write and prefixes the note when cleared', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const order: string[] = [];
      const prepareForTask = jest.fn(async () => {
        order.push('prepare');
        return { cleared: true, handoverPath: '/h/leo.md' };
      });
      mockedAxios.post.mockImplementation(async () => {
        order.push('write');
        return { status: 200, data: { success: true } };
      });
      svc.setTaskConversationPreparer({ prepareForTask });
      const wi = makeWorkItem({ id: 'wi-fresh' });

      expect(await svc.dispatchTo(wi)).toBe(true);
      expect(prepareForTask).toHaveBeenCalledWith(wi.target, wi);
      expect(order).toEqual(['prepare', 'write']);
      const body = mockedAxios.post.mock.calls[0][1] as { data: string };
      const lines = body.data.split('\n');
      expect(lines[1]).toBe('Fresh conversation for this task — your earlier work is in /h/leo.md and your wiki; read them only if this task needs it.');
      expect(lines[2]).toContain('[CREWLY-DISPATCH] WorkItem wi-fresh');
    });

    it('no note when nothing was cleared, and a failing preparer never blocks delivery', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setTaskConversationPreparer({ prepareForTask: jest.fn(async () => ({ cleared: false })) });
      await svc.dispatchTo(makeWorkItem({ id: 'wi-a' }));
      expect((mockedAxios.post.mock.calls[0][1] as { data: string }).data).not.toContain('Fresh conversation');

      svc.setTaskConversationPreparer({ prepareForTask: jest.fn(async () => { throw new Error('boom'); }) });
      expect(await svc.dispatchTo(makeWorkItem({ id: 'wi-b' }))).toBe(true);
    });

    it('batch reminders do not prepare (they cover already-delivered work)', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const prepareForTask = jest.fn(async () => ({ cleared: false }));
      svc.setTaskConversationPreparer({ prepareForTask });
      await svc.redispatchMany([makeWorkItem({ id: 'wi-1' }), makeWorkItem({ id: 'wi-2' })]);
      expect(prepareForTask).not.toHaveBeenCalled();
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('scheduled job delivered to a team lead', () => {
    const NOTE = '[TEAM] This is a routine scheduled job, and you are the team lead. Free now: Mia (developer, idle).';
    const scheduled = (id: string) =>
      makeWorkItem({
        id,
        type: 'cron_run',
        metadata: { [WORK_ITEM_DESTINATION_CONSTANTS.METADATA_KEY]: buildTriggerOrigin({ cronTaskId: 'cron-1', teamId: 'ce', topic: 'Run daily ops' }) },
      });

    it('adds the note to a scheduled brief, before the claim command, and keeps the target', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const resolver = jest.fn(async () => NOTE);
      svc.setScheduledLeadNoteResolver(resolver);
      const wi = scheduled('cron-a');
      expect(await svc.dispatchTo(wi)).toBe(true);
      expect(resolver).toHaveBeenCalledWith(wi.target, 'cron-a');
      expect(String(mockedAxios.post.mock.calls[0][0])).toContain(String(wi.target));
      const body = (mockedAxios.post.mock.calls[0][1] as { data: string }).data;
      expect(body).toContain(`  ${NOTE}`);
      expect(body.indexOf(NOTE)).toBeLessThan(body.indexOf('Run poll-tasks to claim:'));
    });

    it('does not ask for work that is not scheduled', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const resolver = jest.fn(async () => NOTE);
      svc.setScheduledLeadNoteResolver(resolver);
      await svc.dispatchTo(makeWorkItem({ id: 'wi-plain' }));
      expect(resolver).not.toHaveBeenCalled();
      expect((mockedAxios.post.mock.calls[0][1] as { data: string }).data).not.toContain('[TEAM]');
    });

    it('adds nothing when the resolver gives null (not a lead, or nobody free), throws, or is not wired', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setScheduledLeadNoteResolver(jest.fn(async () => null));
      expect(await svc.dispatchTo(scheduled('cron-b'))).toBe(true);
      svc.setScheduledLeadNoteResolver(jest.fn(async () => { throw new Error('boom'); }));
      expect(await svc.dispatchTo(scheduled('cron-c'))).toBe(true);
      svc.setScheduledLeadNoteResolver(null);
      expect(await svc.dispatchTo(scheduled('cron-d'))).toBe(true);
      for (const call of mockedAxios.post.mock.calls) expect((call[1] as { data: string }).data).not.toContain('[TEAM]');
    });
  });

  describe('worktree hint in the FIRST dispatch brief (#829 review)', () => {
    /**
     * `git worktree add` can take seconds — long enough that the old design
     * (a separate "worktree ready" terminal message once creation finished)
     * arrived after the agent had already started work in the shared
     * checkout, reading only the workdir-less first brief. The hint is
     * computed synchronously (no git I/O beyond WorkItemWorktreeService's
     * own eligibility lookup) so it can be in the FIRST brief instead.
     */
    it('names the workdir in the first dispatch brief when a resolver is wired and resolves a hint', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      const resolveHint = jest.fn(async () => ({ workdir: '/repo/.crewly/worktrees/wi-1', branch: 'wi/wi-1' }));
      svc.setWorktreeHintResolver({ resolveHint });
      const wi = makeWorkItem({ id: 'wi-1' });

      expect(await svc.dispatchTo(wi)).toBe(true);
      expect(resolveHint).toHaveBeenCalledWith(wi);
      const body = (mockedAxios.post.mock.calls[0][1] as { data: string }).data;
      expect(body).toContain('This WorkItem has its own git worktree. Work ONLY in:');
      expect(body).toContain('/repo/.crewly/worktrees/wi-1');
      expect(body).toContain('(branch wi/wi-1)');
    });

    it('no hint line when the resolver returns null (WorkItem gets no worktree)', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setWorktreeHintResolver({ resolveHint: jest.fn(async () => null) });
      await svc.dispatchTo(makeWorkItem({ id: 'wi-2' }));
      expect((mockedAxios.post.mock.calls[0][1] as { data: string }).data).not.toContain('git worktree');
    });

    it('no hint line, and dispatch still proceeds, when no resolver is wired (default)', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      expect(await svc.dispatchTo(makeWorkItem({ id: 'wi-3' }))).toBe(true);
      expect((mockedAxios.post.mock.calls[0][1] as { data: string }).data).not.toContain('git worktree');
    });

    it('a throwing resolver never blocks delivery', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setWorktreeHintResolver({ resolveHint: jest.fn(async () => { throw new Error('boom'); }) });
      expect(await svc.dispatchTo(makeWorkItem({ id: 'wi-4' }))).toBe(true);
    });

    it('setWorktreeHintResolver(null) restores the no-hint default', async () => {
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.setWorktreeHintResolver({ resolveHint: jest.fn(async () => ({ workdir: '/x', branch: 'wi/x' })) });
      svc.setWorktreeHintResolver(null);
      await svc.dispatchTo(makeWorkItem({ id: 'wi-5' }));
      expect((mockedAxios.post.mock.calls[0][1] as { data: string }).data).not.toContain('git worktree');
    });
  });

  describe('a WorkItem counts as delivered only once its brief reached the running session (2026-11-14)', () => {
    const TARGET = 'steamfun-juno';
    const flushAsync = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

    /** A pool double holding one WorkItem; returns the merge spy. */
    const pool = (wi: WorkItem): jest.Mock => {
      const merge = jest.fn(async (_id: string, patch: Record<string, unknown>) => {
        wi.metadata = { ...(wi.metadata ?? {}), ...patch };
        return wi;
      });
      jest.spyOn(TaskPoolService, 'getInstance').mockReturnValue({
        findWorkItem: jest.fn(async (id: string) => (id === wi.id ? wi : null)),
        mergeItemMetadata: merge,
      } as unknown as TaskPoolService);
      return merge;
    };

    afterEach(() => jest.restoreAllMocks());

    it('taking the key for a hand-over is not a delivery: the target may not be running', async () => {
      const wi = makeWorkItem({ id: 'wi-q', target: TARGET, metadata: { [DIRECT_DELIVERY_CONSTANTS.METADATA_FLAG]: true } });
      const merge = pool(wi);
      const svc = WorkItemDispatchSubscriber.getInstance();
      expect(svc.claimDirectDelivery('wi-q', TARGET)).toBe(true);
      await flushAsync();
      expect(svc.isDelivered('wi-q', TARGET)).toBe(false);
      expect(merge).not.toHaveBeenCalled();
      expect(wi.metadata?.[DIRECT_DELIVERY_CONSTANTS.DELIVERED_AT_KEY]).toBeUndefined();
    });

    it('a brief waiting on the agent queue keeps the key, and may be handed over again until it lands', async () => {
      const wi = makeWorkItem({ id: 'wi-wake', target: TARGET });
      pool(wi);
      const svc = WorkItemDispatchSubscriber.getInstance();
      expect(svc.claimDirectDelivery('wi-wake', TARGET)).toBe(true);
      svc.holdForQueuedBrief('wi-wake', TARGET);
      expect(svc.isHeldForQueuedBrief('wi-wake', TARGET)).toBe(true);
      // The queue flush asks for the key again: it is the brief's own.
      expect(svc.claimDirectDelivery('wi-wake', TARGET)).toBe(true);
      svc.confirmDirectDelivery('wi-wake', TARGET);
      await flushAsync();
      expect(svc.isHeldForQueuedBrief('wi-wake', TARGET)).toBe(false);
      expect(svc.claimDirectDelivery('wi-wake', TARGET)).toBe(false);
    });

    it('confirmDirectDelivery marks it delivered and records deliveredAt / deliveredTo on the WorkItem, once', async () => {
      const wi = makeWorkItem({ id: 'wi-ok', target: TARGET });
      const merge = pool(wi);
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.claimDirectDelivery('wi-ok', TARGET);
      svc.confirmDirectDelivery('wi-ok', TARGET);
      await flushAsync();
      expect(svc.isDelivered('wi-ok', TARGET)).toBe(true);
      expect(wi.metadata?.[DIRECT_DELIVERY_CONSTANTS.DELIVERED_TO_KEY]).toBe(TARGET);
      expect(typeof wi.metadata?.[DIRECT_DELIVERY_CONSTANTS.DELIVERED_AT_KEY]).toBe('string');
      svc.confirmDirectDelivery('wi-ok', TARGET);
      await flushAsync();
      expect(merge).toHaveBeenCalledTimes(1);
    });

    it('a brief delivered from the agent queue (it was started meanwhile) records the delivery', async () => {
      const wi = makeWorkItem({ id: 'wi-late', target: TARGET });
      pool(wi);
      const svc = WorkItemDispatchSubscriber.getInstance();
      svc.claimDirectDelivery('wi-late', TARGET);
      svc.noteDeliveredFromQueue('wi-late', TARGET);
      await flushAsync();
      expect(svc.isDelivered('wi-late', TARGET)).toBe(true);
      expect(wi.metadata?.[DIRECT_DELIVERY_CONSTANTS.DELIVERED_TO_KEY]).toBe(TARGET);
    });

    it('the dispatcher writing its notice into the agent records the delivery; a queued notice does not', async () => {
      const wi = makeWorkItem({ id: 'wi-d', target: TARGET });
      const merge = pool(wi);
      const svc = WorkItemDispatchSubscriber.getInstance();
      mockedAxios.post.mockResolvedValueOnce({ status: 202, data: { success: true, queued: true } });
      expect((await svc.dispatchOutcome(wi)).status).toBe('queued');
      await flushAsync();
      expect(merge).not.toHaveBeenCalled();
      expect((await svc.redispatchOutcome(wi)).status).toBe('delivered');
      await flushAsync();
      expect(wi.metadata?.[DIRECT_DELIVERY_CONSTANTS.DELIVERED_TO_KEY]).toBe(TARGET);
    });

    it('a WorkItem that names another target is left alone', async () => {
      const wi = makeWorkItem({ id: 'wi-other', target: 'someone-else' });
      const merge = pool(wi);
      WorkItemDispatchSubscriber.getInstance().confirmDirectDelivery('wi-other', TARGET);
      await flushAsync();
      expect(merge).not.toHaveBeenCalled();
    });

    it('directBriefWorkItemId reads the id a delegate-task brief opens with', () => {
      expect(directBriefWorkItemId('WorkItem 3f2a-99 — New task from Team Leader (priority: high):\n\nbuild it')).toBe('3f2a-99');
      expect(directBriefWorkItemId('[From Fern]\nWorkItem abc123 — New task from Team Leader')).toBe('abc123');
      expect(directBriefWorkItemId('please look at WorkItem abc123 when you can')).toBeNull();
      expect(directBriefWorkItemId('[CREWLY-DISPATCH] WorkItem abc123 queued for you')).toBeNull();
    });
  });
});

describe('a blocked WorkItem is not handed back to its worker (CREW-1653)', () => {
  // delegate-task puts this sentence in EVERY brief it sends.
  const BRIEF =
    'WorkItem wi-1 — New task from Team Leader (priority: normal):\n\n' +
    'Run the baseline. When done call report-status, passing the workItemId from your [CREWLY-DISPATCH] notice (or from get-my-tasks).';
  const NOTICE = '[CREWLY-DISPATCH] WorkItem wi-1 queued for you (priority: normal).\nTitle: Run the baseline';
  const BATCH = '[CREWLY-DISPATCH] 1 WorkItem is still queued for you:\n  1. wi-1 (type=delegate, priority=normal)';
  const withStatus = (status: WorkItem['status']) => async () => ({ status });

  it('reads a brief that mentions the dispatch tag as a brief', () => {
    expect(directBriefWorkItemId(BRIEF)).toBe('wi-1');
    expect(dispatchNoticeWorkItemIds(BRIEF)).toBeNull();
  });

  it('keeps reading a notice as a notice when its title has a brief-like line', () => {
    const message = `${NOTICE}\nWorkItem wi-9 — quoted in the title`;
    expect(directBriefWorkItemId(message)).toBeNull();
    expect(dispatchNoticeWorkItemIds(message)).toEqual(['wi-1']);
  });

  it.each([
    ['delegate-task brief', BRIEF],
    ['single notice', NOTICE],
    ['batch reminder', BATCH],
  ])('drops a queued %s once the item is blocked, and keeps it after unblock', async (_name, message) => {
    await expect(isStaleDispatchNotice(message, withStatus('blocked'))).resolves.toBe(true);
    await expect(isStaleDispatchNotice(message, withStatus('queued'))).resolves.toBe(false);
  });
});
