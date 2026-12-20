/**
 * Tests for RequestStatusUpdateSubscriber.
 *
 * @module services/v3/request-status-update.subscriber.test
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  RequestStatusUpdateSubscriber,
  parseSlackThreadContext,
  type RequestServiceLike,
  type TaskPoolServiceLike,
  type SlackPoster,
} from './request-status-update.subscriber.js';
import type { EventBusService, InProcessUnsubscribe } from '../event-bus/event-bus.service.js';
import type { AgentEvent, EventType } from '../../types/event-bus.types.js';
import type { Request } from '../../types/v2/request.types.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import type { ComponentLogger } from '../core/logger.service.js';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface BusListener {
  eventType: EventType;
  handler: (e: AgentEvent) => void;
}

function makeFakeBus() {
  const listeners: BusListener[] = [];
  const bus = {
    onInProcess: (eventType: EventType, handler: (e: AgentEvent) => void): InProcessUnsubscribe => {
      const entry: BusListener = { eventType, handler };
      listeners.push(entry);
      return () => {
        const idx = listeners.indexOf(entry);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    publish: (event: AgentEvent) => {
      const matching = listeners.filter((l) => l.eventType === event.type);
      for (const l of matching) {
        try {
          l.handler(event);
        } catch {
          // ignore — the subscriber's safeDispatch handles its own errors
        }
      }
    },
  } as unknown as EventBusService;
  return { bus, listeners };
}

function makeRequest(over: Partial<Request> = {}): Request {
  // An hour old by default: a heartbeat is only owed after a long silence.
  const now = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  return {
    id: over.id ?? 'req-x',
    sourceConversationItemId:
      over.sourceConversationItemId ?? 'slack-CTEST123-1707000000.123456',
    title: over.title ?? '[Plan] test request',
    description: over.description ?? 'test',
    status: over.status ?? 'running',
    priority: over.priority ?? 'normal',
    requiresConfirmation: over.requiresConfirmation ?? false,
    workItemIds: over.workItemIds ?? [],
    intentLevel: (over.intentLevel ?? 'L2'),
    intentCategory: (over.intentCategory ?? 'planning'),
    tags: over.tags ?? ['slack'],
    createdAt: over.createdAt ?? now,
    updatedAt: over.updatedAt ?? now,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCost: 0,
  };
}

function makeWI(over: Partial<WorkItem> = {}): WorkItem {
  const now = new Date().toISOString();
  return {
    id: over.id ?? 'wi-1',
    type: over.type ?? 'delegate',
    owner: over.owner ?? 'orchestrator',
    target: over.target ?? 'crewly-product-leo-21a5477e',
    title: over.title ?? 'Plan: test',
    description: over.description ?? '',
    status: over.status ?? 'running',
    createdAt: over.createdAt ?? now,
    retryCount: 0,
    maxRetries: 3,
    // An explicit `requestId: undefined` means an unlinked WorkItem.
    requestId: 'requestId' in over ? over.requestId : 'req-x',
    inputTokens: 0,
    outputTokens: 0,
    cost: 0,
    ...(over.metadata ? { metadata: over.metadata } : {}),
    ...(over.cancelReason ? { cancelReason: over.cancelReason } : {}),
  } as WorkItem;
}

const SILENT_LOGGER: ComponentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
} as unknown as ComponentLogger;

interface PostCall {
  channelId: string;
  text: string;
  threadTs: string;
}

function makeSubscriber(opts: {
  request?: Request;
  pool?: WorkItem[];
  postShouldThrow?: boolean;
  heartbeatMinutes?: number;
} = {}) {
  const { bus } = makeFakeBus();
  const requestStore = new Map<string, Request>();
  if (opts.request) requestStore.set(opts.request.id, opts.request);
  const pool: WorkItem[] = opts.pool ?? [];

  const requestService: RequestServiceLike = {
    getById: async (id: string) => requestStore.get(id) ?? null,
    listAll: async () => Array.from(requestStore.values()),
    update: async (id: string, patch: Partial<Request>) => {
      const existing = requestStore.get(id);
      if (!existing) return null;
      const next = { ...existing, ...patch } as Request;
      requestStore.set(id, next);
      return next;
    },
  };
  const taskPool: TaskPoolServiceLike = {
    findWorkItem: async (id: string) => pool.find((w) => w.id === id),
    getAllItems: async () => pool,
  };

  const posts: PostCall[] = [];
  const slackPoster: SlackPoster = jest.fn(async (params: PostCall) => {
    if (opts.postShouldThrow) throw new Error('slack down');
    posts.push(params);
  }) as unknown as SlackPoster;

  // No-op scheduler so heartbeat doesn't run automatically; tests call
  // runHeartbeat() directly when they want it.
  const scheduler = {
    setInterval: jest.fn(() => 'h-handle'),
    clearInterval: jest.fn(),
  };

  const sub = new RequestStatusUpdateSubscriber({
    eventBus: bus,
    requestService,
    taskPool,
    slackPoster,
    heartbeatMinutes: opts.heartbeatMinutes ?? 30,
    logger: SILENT_LOGGER,
    scheduler,
  });
  return { sub, bus, posts, scheduler, requestStore, pool };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('parseSlackThreadContext', () => {
  it('parses a dot-separated Slack thread id', () => {
    expect(parseSlackThreadContext('slack-D0AC7NF5N7L-1778268134.953089')).toEqual({
      channelId: 'D0AC7NF5N7L',
      threadTs: '1778268134.953089',
    });
  });

  // PR #562 follow-up: the hyphen-between-digits form
  // `slack-CH-1707000000-123456` is no longer accepted. Confirmed across
  // the codebase that no producer emits this shape (slack-orchestrator-bridge
  // always interpolates Slack-API dotted-decimal ts). The old `[.-]` regex
  // flexibility was dead defense; canonicalizing on dot-only via the
  // request-sla.subscriber helpers eliminates a maintenance hazard.
  it('rejects the legacy hyphen-between-digits ts form (no producer emits it)', () => {
    expect(parseSlackThreadContext('slack-CTEST123-1707000000-123456')).toBeNull();
  });

  it('returns null for non-slack ids', () => {
    expect(parseSlackThreadContext('chatv2-foo')).toBeNull();
    expect(parseSlackThreadContext('conv-abc')).toBeNull();
    expect(parseSlackThreadContext(undefined)).toBeNull();
    expect(parseSlackThreadContext('')).toBeNull();
  });

  // 2026-05-13 dogfood regression: thread-reply user messages now encode
  // sourceConversationItemId as `slack-{channel}-{threadRoot}-msg-{messageTs}`
  // so the SLA index keys on the actual thread root (which is what orc
  // replies to via reply-slack). The parser MUST strip the `-msg-{ts}`
  // suffix before extracting threadTs, otherwise the lookup misses and
  // the Request never auto-closes when orc replies.
  it('extracts the THREAD ROOT (not the message ts) from thread-reply encoding', () => {
    expect(
      parseSlackThreadContext('slack-D0AC7NF5N7L-1777130816.772509-msg-1778679615.696949'),
    ).toEqual({
      channelId: 'D0AC7NF5N7L',
      threadTs: '1777130816.772509',  // ← thread root, NOT 1778679615.696949
    });
  });

  it('handles the top-level (no-thread) form identically — no `-msg-` suffix to strip', () => {
    // Regression gate: the strip must be a no-op on top-level message ids.
    // If the regex were too greedy and ate part of the ts, this test fails.
    expect(parseSlackThreadContext('slack-D0AC7NF5N7L-1778679615.696949')).toEqual({
      channelId: 'D0AC7NF5N7L',
      threadTs: '1778679615.696949',
    });
  });
});

describe('RequestStatusUpdateSubscriber — event handling', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-05-09T01:00:00.000Z'));
  });

  it('posts to the originating Slack thread on task:done_by_worker', async () => {
    const wi = makeWI({ id: 'wi-plan', requestId: 'req-x', target: 'crewly-product-leo-21a5477e' });
    const r = makeRequest({ id: 'req-x', workItemIds: ['wi-plan'] });
    const { sub, bus, posts } = makeSubscriber({ request: r, pool: [wi] });

    sub.start();
    bus.publish({
      id: 'task:done_by_worker:wi-plan',
      type: 'task:done_by_worker',
      timestamp: new Date().toISOString(),
      teamId: '',
      teamName: '',
      memberId: '',
      memberName: '',
      sessionName: '',
      previousValue: '',
      newValue: 'done_by_worker',
      changedField: 'taskStatus',
      workItemId: 'wi-plan',
    });
    await sub.flushPending();

    expect(posts).toHaveLength(1);
    expect(posts[0].channelId).toBe('CTEST123');
    expect(posts[0].threadTs).toBe('1707000000.123456');
    // Plain-language: humanised agent name, not the raw sessionName.
    expect(posts[0].text).toContain('Leo');
    expect(posts[0].text).not.toContain('crewly-product-leo-21a5477e');
    sub.stop();
  });

  it('skips when the WI has no requestId', async () => {
    const wi = makeWI({ id: 'wi-orphan' });
    delete (wi as Partial<WorkItem>).requestId;
    const { sub, bus, posts } = makeSubscriber({ pool: [wi] });

    sub.start();
    bus.publish({
      id: 'task:done_by_worker:wi-orphan',
      type: 'task:done_by_worker',
      timestamp: new Date().toISOString(),
      teamId: '', teamName: '', memberId: '', memberName: '',
      sessionName: '', previousValue: '', newValue: 'done_by_worker',
      changedField: 'taskStatus', workItemId: 'wi-orphan',
    });
    await sub.flushPending();

    expect(posts).toHaveLength(0);
    sub.stop();
  });

  it('skips when the Request was not Slack-originated (e.g. chat-v2)', async () => {
    const wi = makeWI({ id: 'wi-cv2', requestId: 'req-cv2' });
    const r = makeRequest({ id: 'req-cv2', sourceConversationItemId: 'chatv2-channel-1-msg-1' });
    const { sub, bus, posts } = makeSubscriber({ request: r, pool: [wi] });

    sub.start();
    bus.publish({
      id: 'task:done_by_worker:wi-cv2',
      type: 'task:done_by_worker',
      timestamp: new Date().toISOString(),
      teamId: '', teamName: '', memberId: '', memberName: '',
      sessionName: '', previousValue: '', newValue: 'done_by_worker',
      changedField: 'taskStatus', workItemId: 'wi-cv2',
    });
    await sub.flushPending();

    expect(posts).toHaveLength(0);
    sub.stop();
  });

  it('coalesces a second event landing inside MIN_INTER_POST_MS', async () => {
    const wi = makeWI({ id: 'wi-1', requestId: 'req-x' });
    const r = makeRequest({ id: 'req-x' });
    const { sub, bus, posts } = makeSubscriber({ request: r, pool: [wi] });

    sub.start();
    const fire = (eventType: EventType) =>
      bus.publish({
        id: `${eventType}:wi-1`,
        type: eventType,
        timestamp: new Date().toISOString(),
        teamId: '', teamName: '', memberId: '', memberName: '',
        sessionName: '', previousValue: '', newValue: '',
        changedField: 'taskStatus', workItemId: 'wi-1',
      });

    fire('task:done_by_worker');
    await sub.flushPending();
    expect(posts).toHaveLength(1);

    // 2 minutes later — inside the 5-min coalesce window.
    jest.setSystemTime(new Date('2026-05-09T01:02:00.000Z'));
    fire('task:verified');
    await sub.flushPending();
    expect(posts).toHaveLength(1); // still 1 — coalesced

    // 6 minutes after the first post — outside the window.
    jest.setSystemTime(new Date('2026-05-09T01:06:30.000Z'));
    fire('task:rejected');
    await sub.flushPending();
    expect(posts).toHaveLength(2);
    sub.stop();
  });

  it('uses different message templates per event type', async () => {
    const wi = makeWI({ id: 'wi-1', requestId: 'req-x' });
    const r = makeRequest({ id: 'req-x' });
    const { sub, bus, posts } = makeSubscriber({ request: r, pool: [wi] });

    sub.start();
    const fire = (eventType: EventType) =>
      bus.publish({
        id: `${eventType}:wi-1`,
        type: eventType,
        timestamp: new Date().toISOString(),
        teamId: '', teamName: '', memberId: '', memberName: '',
        sessionName: '', previousValue: '', newValue: '',
        changedField: 'taskStatus', workItemId: 'wi-1',
      });

    fire('task:blocked');
    await sub.flushPending();
    expect(posts[posts.length - 1].text).toMatch(/stuck|⛔/);

    // Move past coalesce window.
    jest.setSystemTime(new Date('2026-05-09T01:10:00.000Z'));
    fire('task:failed');
    await sub.flushPending();
    expect(posts[posts.length - 1].text).toMatch(/failed|❌/);
    sub.stop();
  });

  it('does not crash when the Slack post throws', async () => {
    const wi = makeWI({ id: 'wi-1', requestId: 'req-x' });
    const r = makeRequest({ id: 'req-x' });
    const { sub, bus } = makeSubscriber({
      request: r,
      pool: [wi],
      postShouldThrow: true,
    });

    sub.start();
    bus.publish({
      id: 'task:done_by_worker:wi-1',
      type: 'task:done_by_worker',
      timestamp: new Date().toISOString(),
      teamId: '', teamName: '', memberId: '', memberName: '',
      sessionName: '', previousValue: '', newValue: '',
      changedField: 'taskStatus', workItemId: 'wi-1',
    });

    await expect(sub.flushPending()).resolves.toBeUndefined();
    sub.stop();
  });
});

describe('RequestStatusUpdateSubscriber — heartbeat sweep', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-05-09T01:00:00.000Z'));
  });

  it('emits a heartbeat for in-flight Slack Requests with no recent post', async () => {
    const wis = [
      makeWI({ id: 'wi-plan', requestId: 'req-x', status: 'done', target: 'crewly-product-leo' }),
      makeWI({ id: 'wi-exec', requestId: 'req-x', status: 'running', target: 'crewly-product-max' }),
      makeWI({ id: 'wi-rev', requestId: 'req-x', status: 'queued', target: '' }),
    ];
    const r = makeRequest({ id: 'req-x', status: 'running' });
    const { sub, posts } = makeSubscriber({ request: r, pool: wis });

    const posted = await sub.runHeartbeat();
    expect(posted).toBe(1);
    expect(posts[0].text).toContain('1/3');   // 1 done out of 3
    expect(posts[0].text).toContain('1');     // running
  });

  it('says nothing about a Request made moments ago, then reports once the silence is long', async () => {
    const wi = makeWI({ id: 'wi-new', requestId: 'req-new', status: 'queued', target: '' });
    const r = makeRequest({ id: 'req-new', status: 'ready', createdAt: new Date().toISOString() });
    const { sub, posts } = makeSubscriber({ request: r, pool: [wi], heartbeatMinutes: 30 });

    expect(await sub.runHeartbeat()).toBe(0);
    jest.setSystemTime(new Date(Date.now() + 29 * 60 * 1000));
    expect(await sub.runHeartbeat()).toBe(0);
    jest.setSystemTime(new Date(Date.now() + 2 * 60 * 1000));
    expect(await sub.runHeartbeat()).toBe(1);
    expect(posts).toHaveLength(1);
  });

  it('reports reported-but-unreviewed work as to review, not done (#813)', async () => {
    const wis = [
      makeWI({ id: 'wi-a', requestId: 'req-r', status: 'verified', target: 'crewly-product-leo' }),
      makeWI({ id: 'wi-b', requestId: 'req-r', status: 'done_by_worker', target: 'crewly-product-max' }),
      makeWI({ id: 'wi-c', requestId: 'req-r', status: 'running', target: 'crewly-product-max' }),
    ];
    const r = makeRequest({ id: 'req-r', status: 'running' });
    const { sub, posts } = makeSubscriber({ request: r, pool: wis });

    expect(await sub.runHeartbeat()).toBe(1);
    expect(posts[0].text).toContain('Done 1/3');
    expect(posts[0].text).toContain('to review 1');
  });

  it('suppresses heartbeat when all delegate WIs are user-terminal and only a Verify WI is in flight (Steve 2026-05-15)', async () => {
    // Repro of the 智库 Request heartbeat that fired right after Grace
    // turned in her Review — "5/7 完成, 进行中 1" where the "1" was
    // orc's internal Verify WI for Grace's Review. From the owner's
    // view the deliverable was done; the verify-WI is internal noise.
    const wis = [
      makeWI({ id: 'wi-plan', requestId: 'req-x', type: 'delegate', status: 'verified' }),
      makeWI({ id: 'wi-exec', requestId: 'req-x', type: 'delegate', status: 'verified' }),
      makeWI({ id: 'wi-review', requestId: 'req-x', type: 'delegate', status: 'done_by_worker' }),
      // The internal Verify WI for the Review — type=review, running.
      makeWI({
        id: 'wi-review:verify:wi-review',
        requestId: 'req-x',
        type: 'review',
        status: 'running',
        target: 'crewly-orc',
      }),
    ];
    const r = makeRequest({ id: 'req-x', status: 'running' });
    const { sub, posts } = makeSubscriber({ request: r, pool: wis });

    const posted = await sub.runHeartbeat();
    expect(posted).toBe(0);
    expect(posts).toHaveLength(0);
  });

  it('still emits heartbeat when at least one delegate WI is non-terminal (mixed state)', async () => {
    // Counter-test: if a delegate WI is still genuinely in flight, the
    // user DOES want the heartbeat. Filter must only suppress when
    // every deliverable is terminal.
    const wis = [
      makeWI({ id: 'wi-1', requestId: 'req-y', type: 'delegate', status: 'verified' }),
      makeWI({ id: 'wi-2', requestId: 'req-y', type: 'delegate', status: 'running', target: 'leo' }),
      makeWI({ id: 'wi-3', requestId: 'req-y', type: 'review', status: 'queued', target: 'orc' }),
    ];
    const r = makeRequest({ id: 'req-y', status: 'running' });
    const { sub, posts } = makeSubscriber({ request: r, pool: wis });

    const posted = await sub.runHeartbeat();
    expect(posted).toBe(1);
    // Counts surface only deliverables (2 total): 1 done, 1 running.
    // The review/verify WI does NOT inflate the "进行中" tally.
    expect(posts[0].text).toContain('1/2');
    expect(posts[0].text).toContain('in progress 1');
  });

  it('skips Requests in terminal status', async () => {
    const r = makeRequest({ id: 'req-done', status: 'done' });
    const { sub, posts } = makeSubscriber({ request: r, pool: [makeWI({ requestId: 'req-done' })] });
    const posted = await sub.runHeartbeat();
    expect(posted).toBe(0);
    expect(posts).toHaveLength(0);
  });

  it('skips Requests with no Slack source', async () => {
    const r = makeRequest({ id: 'req-cv2', sourceConversationItemId: 'chatv2-1' });
    const { sub, posts } = makeSubscriber({ request: r, pool: [makeWI({ requestId: 'req-cv2' })] });
    const posted = await sub.runHeartbeat();
    expect(posted).toBe(0);
    expect(posts).toHaveLength(0);
  });

  it('skips when an event-driven post landed inside the heartbeat window', async () => {
    const wi = makeWI({ id: 'wi-1', requestId: 'req-x' });
    const r = makeRequest({ id: 'req-x' });
    const { sub, bus, posts } = makeSubscriber({ request: r, pool: [wi], heartbeatMinutes: 30 });

    sub.start();
    bus.publish({
      id: 'task:done_by_worker:wi-1',
      type: 'task:done_by_worker',
      timestamp: new Date().toISOString(),
      teamId: '', teamName: '', memberId: '', memberName: '',
      sessionName: '', previousValue: '', newValue: '',
      changedField: 'taskStatus', workItemId: 'wi-1',
    });
    await sub.flushPending();
    expect(posts).toHaveLength(1);

    // 10 minutes later — well inside the 30-min heartbeat window.
    jest.setSystemTime(new Date('2026-05-09T01:10:00.000Z'));
    const posted = await sub.runHeartbeat();
    expect(posted).toBe(0); // event-driven post counted; heartbeat skips
    expect(posts).toHaveLength(1);
    sub.stop();
  });

  it('suppresses identical-content heartbeats (state-fingerprint dedupe regression gate)', async () => {
    // 2026-05-09 dogfood: a Slack thread received 7+ identical "still 3
    // blocked" messages over the day because WI state genuinely hadn't
    // moved (Plan WI was wedged blocked → Execute + Review depend-blocked)
    // but the heartbeat cadence faithfully kept firing. The dedupe must
    // suppress repeat heartbeats while state is unchanged AND emit a
    // fresh heartbeat as soon as state moves.
    const wi1 = makeWI({ id: 'wi-1', requestId: 'req-stuck', status: 'blocked', target: '' });
    const wi2 = makeWI({ id: 'wi-2', requestId: 'req-stuck', status: 'blocked', target: '' });
    const wi3 = makeWI({ id: 'wi-3', requestId: 'req-stuck', status: 'blocked', target: '' });
    const r = makeRequest({ id: 'req-stuck', status: 'running' });

    const pool: WorkItem[] = [wi1, wi2, wi3];
    const { sub, posts } = makeSubscriber({ request: r, pool, heartbeatMinutes: 30 });

    // First sweep — fingerprint not seen before, post.
    let posted = await sub.runHeartbeat();
    expect(posted).toBe(1);
    expect(posts).toHaveLength(1);
    expect(posts[0].text).toContain('stuck 3');

    // Hour later, no state change — fingerprint matches, suppress.
    jest.setSystemTime(new Date('2026-05-09T02:00:00.000Z'));
    posted = await sub.runHeartbeat();
    expect(posted).toBe(0);
    expect(posts).toHaveLength(1);

    // Another hour, still no change — still suppress.
    jest.setSystemTime(new Date('2026-05-09T03:00:00.000Z'));
    posted = await sub.runHeartbeat();
    expect(posted).toBe(0);
    expect(posts).toHaveLength(1);

    // State changes (one WI unblocks → running). Fresh fingerprint, post.
    pool[0].status = 'running';
    jest.setSystemTime(new Date('2026-05-09T04:00:00.000Z'));
    posted = await sub.runHeartbeat();
    expect(posted).toBe(1);
    expect(posts).toHaveLength(2);
    expect(posts[1].text).toContain('in progress 1');

    // Same state again, suppress.
    jest.setSystemTime(new Date('2026-05-09T05:00:00.000Z'));
    posted = await sub.runHeartbeat();
    expect(posted).toBe(0);
    expect(posts).toHaveLength(2);
  });

  // -------------------------------------------------------------------------
  // Stale-Request closure (2026-05-09 dogfood: Request 6d60a1cd had 4
  // cancelled WIs but Request stayed in `ready` for hours, generating
  // misleading "0/4, 进行中 0, 排队 0, 卡住 0" heartbeats every sweep
  // because the heartbeat text omits the failed/cancelled bucket).
  // -------------------------------------------------------------------------

  it('closes a stale Request to `cancelled` when every child WI is cancelled', async () => {
    const wis = [
      makeWI({ id: 'wi-1', requestId: 'req-stale', status: 'cancelled' }),
      makeWI({ id: 'wi-2', requestId: 'req-stale', status: 'cancelled' }),
      makeWI({ id: 'wi-3', requestId: 'req-stale', status: 'cancelled' }),
      makeWI({ id: 'wi-4', requestId: 'req-stale', status: 'cancelled' }),
    ];
    const r = makeRequest({ id: 'req-stale', status: 'ready' });
    const { sub, posts, requestStore } = makeSubscriber({ request: r, pool: wis });

    const posted = await sub.runHeartbeat();

    expect(posted).toBe(0);                            // no misleading ping
    expect(posts).toHaveLength(0);
    expect(requestStore.get('req-stale')!.status).toBe('cancelled');
  });

  it('closes a stale Request to `done` when at least one child WI succeeded', async () => {
    // Mixed-terminal: some WIs done, some cancelled (e.g. orc cancelled
    // a follow-up after the main task succeeded). Should land on `done`,
    // not `cancelled` — work happened.
    const wis = [
      makeWI({ id: 'wi-1', requestId: 'req-mixed', status: 'verified' }),
      makeWI({ id: 'wi-2', requestId: 'req-mixed', status: 'cancelled' }),
    ];
    const r = makeRequest({ id: 'req-mixed', status: 'running' });
    const { sub, posts, requestStore } = makeSubscriber({ request: r, pool: wis });

    const posted = await sub.runHeartbeat();

    expect(posted).toBe(0);
    expect(posts).toHaveLength(0);
    expect(requestStore.get('req-mixed')!.status).toBe('done');
  });

  // 2026-09-26, Request d86b5faf: "some child succeeded" closed Requests whose
  // only success was Plan bookkeeping, or whose real work had moved to a new
  // WorkItem that was still running.
  it('does NOT close a stale Request whose only success is Plan/Review bookkeeping', async () => {
    const wis = [
      makeWI({ id: 'wi-plan', requestId: 'req-bk', title: 'Plan: x', status: 'verified', metadata: { decompositionPhase: 'plan' } }),
      makeWI({ id: 'wi-exec', requestId: 'req-bk', title: 'Execute: x', status: 'cancelled', cancelReason: 'not needed' }),
    ];
    const r = makeRequest({ id: 'req-bk', status: 'running' });
    const { sub, requestStore } = makeSubscriber({ request: r, pool: wis });

    await sub.runHeartbeat();

    expect(requestStore.get('req-bk')!.status).toBe('running');
  });

  it('does NOT close while the re-routed replacement of a duplicate is still running', async () => {
    const REQ = 'd86b5faf-4693-4941-aa9b-7216ffb90005';
    const wis = [
      makeWI({ id: 'wi-exec', requestId: REQ, status: 'verified' }),
      makeWI({ id: 'wi-dup', requestId: REQ, status: 'cancelled', cancelReason: 'Duplicate/stale: re-routed to Ella' }),
      makeWI({ id: 'wi-new', requestId: undefined, title: `[Request ${REQ} | WorkItem wi-exec] GOAL`, status: 'running' }),
    ];
    const r = makeRequest({ id: REQ, status: 'running' });
    const { sub, requestStore } = makeSubscriber({ request: r, pool: wis });

    await sub.runHeartbeat();

    expect(requestStore.get(REQ)!.status).toBe('running');
  });

  it('hops `ready → running → done` when target is done but direct edge is illegal', async () => {
    // REQUEST_TRANSITIONS doesn't allow `ready → done`. The closer must
    // detect this and step through `running` rather than silently giving
    // up. Without the hop, a Request whose first event was a successful
    // verify (no intermediate `running` post) would be uncloseable.
    const wis = [makeWI({ id: 'wi-1', requestId: 'req-ready-done', status: 'done' })];
    const r = makeRequest({ id: 'req-ready-done', status: 'ready' });
    const { sub, posts, requestStore } = makeSubscriber({ request: r, pool: wis });

    const posted = await sub.runHeartbeat();

    expect(posted).toBe(0);
    expect(posts).toHaveLength(0);
    expect(requestStore.get('req-ready-done')!.status).toBe('done');
  });

  it('does not crash when requestService.update throws during stale-close', async () => {
    // Heartbeat sweep iterates every Request; a single update failure
    // must not poison the rest of the sweep. The next Request still
    // gets its heartbeat.
    const wis = [
      makeWI({ id: 'wi-1', requestId: 'req-broken', status: 'cancelled' }),
      makeWI({ id: 'wi-2', requestId: 'req-broken', status: 'cancelled' }),
      makeWI({ id: 'wi-3', requestId: 'req-other', status: 'running' }),
    ];
    const broken = makeRequest({ id: 'req-broken', status: 'ready' });
    const other = makeRequest({ id: 'req-other', status: 'running' });

    const { sub, posts, requestStore } = makeSubscriber({ request: broken, pool: wis });
    requestStore.set(other.id, other);
    const origUpdate = (sub as unknown as {
      requestService: RequestServiceLike;
    }).requestService.update;
    (sub as unknown as { requestService: RequestServiceLike }).requestService.update = async (
      id: string,
      patch: Partial<Request>,
    ) => {
      if (id === 'req-broken') throw new Error('disk full');
      return origUpdate(id, patch);
    };

    const posted = await sub.runHeartbeat();

    expect(posted).toBe(1); // req-other still posted
    expect(posts.some((p) => p.channelId)).toBe(true);
    expect(requestStore.get('req-broken')!.status).toBe('ready'); // unchanged
  });

  // -------------------------------------------------------------------------
  // Heartbeat text — surface the cancelled/failed bucket when non-zero.
  // The original shape hid `failed` and rendered 4 cancelled WIs as
  // "0/4 with all four buckets at 0", which read as "everything vanished"
  // rather than "everything got cancelled".
  // -------------------------------------------------------------------------

  it('includes the cancelled/failed count in heartbeat text when some WIs are cancelled', async () => {
    // Mixed in-flight: 1 done, 1 running, 0 queued, 0 blocked, 2 cancelled.
    // Not all-terminal, so the close path doesn't fire — heartbeat posts.
    const wis = [
      makeWI({ id: 'wi-1', requestId: 'req-mix', status: 'done' }),
      makeWI({ id: 'wi-2', requestId: 'req-mix', status: 'running' }),
      makeWI({ id: 'wi-3', requestId: 'req-mix', status: 'cancelled' }),
      makeWI({ id: 'wi-4', requestId: 'req-mix', status: 'cancelled' }),
    ];
    const r = makeRequest({ id: 'req-mix', status: 'running' });
    const { sub, posts } = makeSubscriber({ request: r, pool: wis });

    const posted = await sub.runHeartbeat();

    expect(posted).toBe(1);
    expect(posts[0].text).toContain('1/4');
    expect(posts[0].text).toContain('in progress 1');
    expect(posts[0].text).toContain('cancelled/failed 2');
  });

  it('does NOT close a Request whose child WI is done_by_worker (awaiting verification)', async () => {
    // 2026-05-09 dogfood follow-up. The original closer treated
    // `done_by_worker` as terminal, but `RequestService.update`'s
    // child-validation gate only counts `{done, verified, cancelled}`
    // — so the closer fired, the gate refused, and the Request logged
    // a confusing "stale Request close failed" warning every sweep.
    //
    // The closer's terminal set is now imported from work-item.types.ts
    // (the canonical contract), so done_by_worker children short-circuit
    // the all-terminal check and the closer skips entirely.
    //
    // 2026-05-15 follow-up: the heartbeat is ALSO suppressed when every
    // deliverable is at a user-terminal state (done/verified/done_by_worker/
    // cancelled/failed/rejected) — the owner already saw the deliverable
    // land; the verify path is internal and shouldn't ping them again
    // with a confusing "0 in flight" message that reads as "what's the
    // system waiting on?". Both arms still hold: the Request stays open
    // (closer didn't fire), AND the user doesn't get a spurious
    // heartbeat. The eventual verification → cascade path closes the
    // Request properly without any owner-visible noise in between.
    const wis = [
      makeWI({ id: 'wi-quinn', requestId: 'req-pending-verify', status: 'done_by_worker' }),
      makeWI({ id: 'wi-canc',  requestId: 'req-pending-verify', status: 'cancelled' }),
    ];
    const r = makeRequest({ id: 'req-pending-verify', status: 'running' });
    const { sub, posts, requestStore } = makeSubscriber({ request: r, pool: wis });

    const posted = await sub.runHeartbeat();

    // Closer must NOT have fired.
    expect(requestStore.get('req-pending-verify')!.status).toBe('running');
    // Heartbeat now also suppressed — both deliverables are at
    // user-terminal states (done_by_worker + cancelled).
    expect(posted).toBe(0);
    expect(posts).toHaveLength(0);
  });

  it('does NOT close a Request whose child WI is failed (awaiting retry)', async () => {
    // Same rationale as done_by_worker — `failed` is not in the
    // canonical terminal set because BRIDGE-1 may re-queue it. The
    // closer must defer to the recovery path.
    const wis = [
      makeWI({ id: 'wi-fail', requestId: 'req-fail', status: 'failed' }),
      makeWI({ id: 'wi-done', requestId: 'req-fail', status: 'done' }),
    ];
    const r = makeRequest({ id: 'req-fail', status: 'running' });
    const { sub, requestStore } = makeSubscriber({ request: r, pool: wis });

    await sub.runHeartbeat();

    expect(requestStore.get('req-fail')!.status).toBe('running');
  });

  it('omits the cancelled/failed clause when no WIs are cancelled or failed', async () => {
    // Avoid noise — only show the bucket when it's actually non-zero.
    const wis = [
      makeWI({ id: 'wi-1', requestId: 'req-clean', status: 'done' }),
      makeWI({ id: 'wi-2', requestId: 'req-clean', status: 'running' }),
    ];
    const r = makeRequest({ id: 'req-clean', status: 'running' });
    const { sub, posts } = makeSubscriber({ request: r, pool: wis });

    const posted = await sub.runHeartbeat();

    expect(posted).toBe(1);
    expect(posts[0].text).not.toContain('cancelled');
    expect(posts[0].text).not.toContain('failed');
  });
});

// ---------------------------------------------------------------------------
// computeStateFingerprint
// ---------------------------------------------------------------------------

describe('computeStateFingerprint', () => {
  it('produces identical fingerprint when only WI ids change but counts match', () => {
    // Imagine a re-decompose that swaps WI uuids but produces the same
    // 1 done / 0 running / 0 queued / 3 blocked / 0 failed shape. We
    // do NOT want this to look like progress — content fingerprint is
    // counts only.
    const { computeStateFingerprint } = require('./request-status-update.subscriber.js');
    const a = [
      makeWI({ id: 'a-1', status: 'done' }),
      makeWI({ id: 'a-2', status: 'blocked' }),
      makeWI({ id: 'a-3', status: 'blocked' }),
      makeWI({ id: 'a-4', status: 'blocked' }),
    ];
    const b = [
      makeWI({ id: 'b-X', status: 'done' }),
      makeWI({ id: 'b-Y', status: 'blocked' }),
      makeWI({ id: 'b-Z', status: 'blocked' }),
      makeWI({ id: 'b-Q', status: 'blocked' }),
    ];
    expect(computeStateFingerprint(a)).toBe(computeStateFingerprint(b));
  });

  it('produces different fingerprint when a single WI moves status', () => {
    const { computeStateFingerprint } = require('./request-status-update.subscriber.js');
    const before = [makeWI({ status: 'blocked' }), makeWI({ status: 'blocked' })];
    const after = [makeWI({ status: 'blocked' }), makeWI({ status: 'running' })];
    expect(computeStateFingerprint(before)).not.toBe(computeStateFingerprint(after));
  });

  it('treats done and verified as the same "done" bucket', () => {
    const { computeStateFingerprint } = require('./request-status-update.subscriber.js');
    const a = [makeWI({ status: 'done' }), makeWI({ status: 'done' })];
    const b = [makeWI({ status: 'verified' }), makeWI({ status: 'done' })];
    expect(computeStateFingerprint(a)).toBe(computeStateFingerprint(b));
  });

  it('keeps done_by_worker (reported, not reviewed) out of the done bucket (#813)', () => {
    const { computeStateFingerprint } = jest.requireActual<typeof import('./request-status-update.subscriber.js')>(
      './request-status-update.subscriber.js',
    );
    const reviewed = [makeWI({ status: 'verified' })];
    const unreviewed = [makeWI({ status: 'done_by_worker' })];
    expect(computeStateFingerprint(unreviewed)).toContain('done=0,review=1');
    expect(computeStateFingerprint(reviewed)).not.toBe(computeStateFingerprint(unreviewed));
  });
});
