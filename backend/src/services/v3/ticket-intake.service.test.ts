/**
 * Tests for TicketIntakeService (specs/ticket-loop.md, Phase 1 §1).
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  TicketIntakeService,
  suppressTrivialOrShort,
  chaseTopic,
  suppressFileOnly,
  weightedTextLength,
  isDismissText,
  titleText,
  resolveTicketIdForSession,
  setTicketIntakeService,
  getTicketIntakeService,
  isAcceptanceReply,
  isSubstantiveFollowUp,
  type IntakeMessage,
  type TicketReceiptSink,
  type TicketRequestStore,
} from './ticket-intake.service.js';
import {
  createRequest,
  isValidRequestTransition,
  type CreateRequestInput,
  type Request,
  type UpdateRequestInput,
} from '../../types/v2/request.types.js';
import { TICKET_CONSTANTS } from '../../constants.js';
import { MemoryIntakeOutcomeLog } from './ticket-intake-log.js';
import { RequestService, setRequestServiceEventBus } from './request.service.js';
import type { EventBusService } from '../event-bus/event-bus.service.js';

/** In-memory Request store with a real directory for the counter file. */
class FakeStore implements TicketRequestStore {
  readonly items = new Map<string, Request>();
  created = 0;
  failList = false;
  constructor(private readonly dir: string) {}
  async create(input: CreateRequestInput): Promise<Request> {
    const r = createRequest({ ...input, intentLevel: input.intentLevel ?? 'L1', intentCategory: input.intentCategory ?? 'other' });
    // Distinct, ordered createdAt so listAll's newest-first order is stable.
    r.createdAt = new Date(Date.now() + this.created).toISOString();
    this.created += 1;
    this.items.set(r.id, r);
    return { ...r };
  }
  async getById(id: string): Promise<Request | null> {
    const r = this.items.get(id);
    return r ? { ...r } : null;
  }
  async listAll(): Promise<Request[]> {
    if (this.failList) throw new Error('disk gone');
    return [...this.items.values()].map((r) => ({ ...r })).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async update(id: string, updates: UpdateRequestInput): Promise<Request> {
    const r = this.items.get(id);
    if (!r) throw new Error(`Request not found: ${id}`);
    if (updates.status && updates.status !== r.status && !isValidRequestTransition(r.status, updates.status)) {
      throw new Error(`Invalid status transition: ${r.status} -> ${updates.status}`);
    }
    const next: Request = { ...r, ...updates, updatedAt: new Date().toISOString() } as Request;
    this.items.set(id, next);
    return { ...next };
  }
  getRequestsDir(): string {
    return this.dir;
  }
  seed(partial: Partial<Request> & { sourceConversationItemId: string }): Request {
    const r = { ...createRequest({ sourceConversationItemId: partial.sourceConversationItemId, title: 't', description: 'd' }), ...partial };
    this.items.set(r.id, r);
    return r;
  }
}

/** Receipt sink that records calls. */
function fakeSink(): TicketReceiptSink & { posted: Request[]; dismissed: Request[] } {
  const posted: Request[] = [];
  const dismissed: Request[] = [];
  return {
    posted,
    dismissed,
    async post(ticket, target) {
      posted.push(ticket);
      return target.kind === 'slack'
        ? { kind: 'slack', slackChannelId: target.slackChannelId, ts: `r-${posted.length}`, threadTs: target.threadTs }
        : { kind: 'chat-v2', chatChannelId: target.chatChannelId, messageId: `m-${posted.length}` };
    },
    async markDismissed(ticket) {
      dismissed.push(ticket);
    },
  };
}

/** Let fire-and-forget receipt posting settle. */
const flush = () => new Promise((r) => setTimeout(r, 20));

let dir: string;
let store: FakeStore;
let sink: ReturnType<typeof fakeSink>;
let svc: TicketIntakeService;

/**
 * A Slack owner message.
 *
 * @param overrides - Fields to change
 * @returns Intake message
 */
function msg(overrides: Partial<IntakeMessage> & { ts?: string; thread?: string } = {}): IntakeMessage {
  const ts = overrides.ts ?? '100.1';
  const thread = overrides.thread ?? ts;
  return {
    text: 'please add a dark mode toggle to settings',
    isOwner: true,
    origin: {
      channel: 'slack-channel',
      ref: `slackch-C1-${ts}`,
      threadRef: `slack:C1:${thread}`,
      author: 'U-owner',
    },
    conversationRef: 'slack:C1',
    receipt: { kind: 'slack', slackChannelId: 'C1', threadTs: thread },
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ticket-intake-'));
  store = new FakeStore(dir);
  sink = fakeSink();
  svc = new TicketIntakeService({ requests: store, receiptsEnabled: true });
  svc.setReceiptSink('slack', sink);
  svc.setReceiptSink('chat-v2', sink);
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('suppression gate', () => {
  it('weights CJK characters double', () => {
    expect(weightedTextLength('abc')).toBe(3);
    expect(weightedTextLength('把首页改成蓝色')).toBe(14);
  });

  it.each([['ok'], ['好的'], ['好的收到'], ['thanks!'], ['👍'], ['hi'], ['a'.repeat(11)]])('suppresses %j', (t) => {
    expect(suppressTrivialOrShort(t)).toBe('trivial_or_short');
  });

  it.each([['fix the build please'], ['把首页改成蓝色'], ['帮我修一下登录']])('lets %j through', (t) => {
    expect(suppressTrivialOrShort(t)).toBeNull();
  });

  it('file-only: a bare file reference, or attachments with no words', () => {
    expect(suppressFileOnly('[Slack File: /tmp/a.png (a.png, image/png, 3KB)]')).toBe('file_only');
    expect(suppressFileOnly('', true)).toBe('file_only');
    expect(suppressFileOnly('[Slack File: /tmp/a.png] please review this mockup')).toBeNull();
    expect(suppressFileOnly('review this', true)).toBeNull();
  });

  it('recognises "不用记" and its variants only as the whole message', () => {
    for (const t of ['不用记', '不用记。', ' 别记 ', "don't track", 'no ticket']) expect(isDismissText(t)).toBe(true);
    expect(isDismissText('不用记这个，但请改一下按钮')).toBe(false);
  });
});

describe('intake — creating tickets', () => {
  it('says who has a ticket that names nobody: who answered it, else who was handed the message', async () => {
    const chatRef = { channelId: 'room', messageId: 'm1', threadRootId: 'm1' };
    const board = new TicketIntakeService({ requests: store as never, respondersOf: (id) => (id === 'm1' ? ['pia'] : []) });
    const t = (await svc.intake(msg({ text: '帮我做一个团队的插件' })))!;
    const row = (over: Partial<Request>) => board.toListItem({ ...t, assignee: undefined, ...over });
    expect((await row({})).assignee).toBeNull();
    expect(await row({ chatRef })).toMatchObject({ assignee: 'pia', chatRef });
    expect((await row({ chatRef, reply: { at: '2026-12-25T21:15:00Z', by: 'dex', messageId: 'm2', excerpt: 'on it' } })).assignee).toBe('dex');
    expect((await row({ chatRef, assignee: 'owen' })).assignee).toBe('owen');
  });

  it('creates a numbered ticket with origin, kind, assignee and tags, and posts one receipt', async () => {
    const outcome = await svc.intakeWithOutcome(msg({ targetAgent: 'dev-1', tags: ['slack'] }));
    expect(outcome.action).toBe('created');
    if (outcome.action !== 'created') return;
    const t = outcome.ticket;
    expect(t.ticketNumber).toBe(1);
    expect(t.kind).toBe('feature');
    expect(t.assignee).toBe('dev-1');
    expect(t.origin).toMatchObject({ channel: 'slack-channel', ref: 'slackch-C1-100.1', threadRef: 'slack:C1:100.1', author: 'U-owner' });
    expect(t.sourceConversationItemId).toBe('slackch-C1-100.1');
    expect(t.tags).toEqual(expect.arrayContaining([TICKET_CONSTANTS.TAG, 'slack-channel', 'slack']));
    await flush();
    expect(sink.posted).toHaveLength(1);
    expect((await store.getById(t.id))?.receipt).toEqual({ kind: 'slack', slackChannelId: 'C1', ts: 'r-1', threadTs: '100.1' });
  });

  it('numbers tickets monotonically', async () => {
    const a = await svc.intake(msg({ ts: '1.1' }));
    const b = await svc.intake(msg({ ts: '2.2', text: 'please build the export to csv feature' }));
    expect([a?.ticketNumber, b?.ticketNumber]).toEqual([1, 2]);
  });

  it('hands out unique numbers under concurrent intake', async () => {
    const texts = ['implement csv export', 'add a login page please', 'refactor the billing module', 'create a new onboarding flow', 'build the admin dashboard'];
    const results = await Promise.all(texts.map((text, i) => svc.intake(msg({ ts: `${i + 10}.0`, text }))));
    expect(results.map((r) => r?.ticketNumber).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('seeds the counter from the highest number on disk, and never reuses one if the counter file is lost', async () => {
    store.seed({ sourceConversationItemId: 'old', ticketNumber: 41 });
    expect((await svc.intake(msg({ ts: '3.3' })))?.ticketNumber).toBe(42);
    await fs.rm(path.join(dir, TICKET_CONSTANTS.COUNTER_FILENAME));
    expect((await svc.intake(msg({ ts: '4.4', text: 'implement the search page' })))?.ticketNumber).toBe(43);
  });

  it('marks a 🐛 message as an issue', async () => {
    const t = await svc.intake(msg({ text: '🐛 the login button does nothing' }));
    expect(t?.kind).toBe('issue');
  });
});

describe('intake — what does not open a ticket', () => {
  it('agent-authored text never opens a ticket', async () => {
    expect(await svc.intakeWithOutcome(msg({ isOwner: false }))).toEqual({ action: 'ignored', reason: 'not_owner' });
    expect(store.items.size).toBe(0);
  });

  it('trivial acks, file-only messages and questions are ignored', async () => {
    expect(await svc.intakeWithOutcome(msg({ text: '好的' }))).toEqual({ action: 'ignored', reason: 'trivial_or_short' });
    expect(await svc.intakeWithOutcome(msg({ ts: '5.5', text: '[Slack File: /tmp/x.png (x.png, image/png, 1KB)]' }))).toEqual({
      action: 'ignored',
      reason: 'file_only',
    });
    // A question about where things stand is a status ping, not an ask: no
    // ticket. (#827: request-phrased and pure information questions DO open
    // tickets — see "request-phrased questions" below.)
    for (const [i, text] of ['what is the status of the deploy?', 'which agents are working on the billing project right now'].entries()) {
      const outcome = await svc.intakeWithOutcome(msg({ ts: `6.${i}`, text }));
      expect(outcome.action).toBe('ignored');
      expect(['query', 'not_actionable', 'status_ping']).toContain(outcome.action === 'ignored' ? outcome.reason : '');
    }
    expect(store.items.size).toBe(0);
    await flush();
    expect(sink.posted).toHaveLength(0);
  });

  it('the same message twice is a duplicate — no second ticket, no second receipt', async () => {
    const first = await svc.intakeWithOutcome(msg());
    const again = await svc.intakeWithOutcome(msg());
    expect(again.action).toBe('duplicate');
    expect(first.action === 'created' && again.action === 'duplicate' && again.ticket.id === first.ticket.id).toBe(true);
    await flush();
    expect(sink.posted).toHaveLength(1);
  });

  it('never throws — a failing store is reported as ignored', async () => {
    store.failList = true;
    expect(await svc.intakeWithOutcome(msg())).toEqual({ action: 'ignored', reason: 'error' });
  });
});

describe('intake — threads', () => {
  it('a follow-up in the thread appends to the ticket instead of opening a new one', async () => {
    const created = await svc.intake(msg());
    const outcome = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: 'also make it default for new users' }));
    expect(outcome.action).toBe('appended');
    expect(store.items.size).toBe(1);
    const t = await store.getById(created!.id);
    expect(t?.discussion).toEqual([
      expect.objectContaining({ author: 'U-owner', text: 'also make it default for new users', ref: 'slackch-C1-100.2' }),
    ]);
    await flush();
    expect(sink.posted).toHaveLength(1);
  });

  it('a trivial follow-up belongs to the ticket but is not written to its discussion', async () => {
    const created = await svc.intake(msg());
    const outcome = await svc.intakeWithOutcome(msg({ ts: '100.3', thread: '100.1', text: 'thanks' }));
    expect(outcome.action).toBe('appended');
    expect((await store.getById(created!.id))?.discussion).toBeUndefined();
  });

  it('a thread opened before the ticket loop still counts as a continuation', async () => {
    const legacy = store.seed({ sourceConversationItemId: 'slack-C9-50.0', status: 'running' });
    const outcome = await svc.intakeWithOutcome({
      ...msg({ ts: '50.1', thread: '50.0', text: 'and add tests for it too please' }),
      legacyThreadParentRef: 'slack-C9-50.0',
    });
    expect(outcome.action === 'appended' && outcome.ticket.id === legacy.id).toBe(true);
  });

  it('a recently finished thread still takes follow-ups; only an old one may open a new ticket (2026-09-28)', async () => {
    const created = await svc.intake(msg());
    await store.update(created!.id, { status: 'done', completedAt: new Date().toISOString() } as UpdateRequestInput);
    const recent = await svc.intakeWithOutcome(msg({ ts: '100.4', thread: '100.1', text: 'now add the same toggle to mobile' }));
    expect(recent.action).toBe('appended');
    const item = store.items.get(created!.id)!;
    item.completedAt = new Date(Date.now() - TICKET_CONSTANTS.FOLLOW_UP.RECENT_TICKET_MS - 60_000).toISOString();
    const old = await svc.intakeWithOutcome(msg({ ts: '100.5', thread: '100.1', text: 'now add the same toggle to the tablet app' }));
    expect(old.action).toBe('created');
  });
});

describe('intake — review replies (Phase 2)', () => {
  /** Review handler that records calls and applies them to the store. */
  function fakeReview() {
    const calls: string[] = [];
    return {
      calls,
      async verify(ref: string) {
        calls.push(`verify:${ref}`);
        return { ok: true, ticket: await store.update(ref, { status: 'done' }) };
      },
      async reject(ref: string, reason: string, via: 'thread') {
        calls.push(`reject:${ref}:${reason}:${via}`);
        return { ok: true, ticket: await store.update(ref, { status: 'running' }) };
      },
      async reopenOnFollowUp(id: string) {
        calls.push(`reopen:${id}`);
        return store.update(id, { status: 'running' });
      },
    };
  }

  it('new tickets need review; cron / mission ones do not', async () => {
    const t = await svc.intake(msg());
    expect(t?.requiresConfirmation).toBe(true);
    const cron = await svc.intake(msg({ ts: '200.1', origin: { channel: 'cron', ref: 'cron-1', threadRef: 'slack:C1:200.1', author: 'U-owner' } }));
    expect(cron?.requiresConfirmation).toBe(false);
  });

  it('a message whose answer is the whole deliverable (communication) closes without review', async () => {
    const v3data = await import('./v3-data.service.js');
    const spy = jest.spyOn(v3data, 'classifyIntent').mockReturnValue({ intentLevel: 'L1', intentCategory: 'communication' } as never);
    try {
      const t = await svc.intake(msg({ ts: '300.1' }));
      expect(t?.requiresConfirmation).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('an OK next to a name or mention still reads as the OK', () => {
    const re = TICKET_CONSTANTS.REVIEW.ACK_PATTERN;
    for (const yes of ['可以 Dana', '好的 <@U0C2ZK849ND>', 'Dana 可以', '可以，Dana！', 'ok']) expect(re.test(yes)).toBe(true);
    for (const no of ['可以 不过改一下', '好的 按你说的来', '行吧我再想想']) expect(re.test(no)).toBe(false);
  });

  it('验过了 in a 待验收 thread accepts; 打回 + reason sends back', async () => {
    const review = fakeReview();
    svc.setReviewHandler(review);
    const t = await svc.intake(msg());
    await store.update(t!.id, { status: 'waiting_confirmation' });
    const v = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '验过了' }));
    expect(v.action).toBe('verified');

    const t2 = await svc.intake(msg({ ts: '300.1', text: 'please export the weekly report as csv' }));
    await store.update(t2!.id, { status: 'waiting_confirmation' });
    const r = await svc.intakeWithOutcome(msg({ ts: '300.2', thread: '300.1', text: '打回：少了表头' }));
    expect(r.action).toBe('rejected');
    expect(review.calls).toEqual([`verify:${t!.id}`, `reject:${t2!.id}:少了表头:thread`]);
  });

  it('three outcomes in a 待验收 thread: approval accepts; anything else (not 打回) does not accept and puts it back in progress (2026-11-14)', async () => {
    const review = fakeReview();
    svc.setReviewHandler(review);
    const t = await svc.intake(msg());
    const submittedAt = new Date().toISOString();
    await store.update(t!.id, { status: 'waiting_confirmation', submittedAt });
    expect((await svc.toListItem((await store.getById(t!.id))!)).autoAcceptAt).toEqual(expect.any(String));
    const o = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: 'can you also add it to the mobile app' }));
    expect(o.action).toBe('appended');
    // Not accepted; the owner wrote again before accepting, so it is in progress again.
    expect(review.calls).toEqual([`reopen:${t!.id}`]);
    const after = await store.getById(t!.id);
    expect(after?.status).toBe('running');
    expect(after?.discussion?.map((d) => d.text)).toEqual(['can you also add it to the mobile app']);
    // No auto-accept deadline while it is in progress.
    expect((await svc.toListItem(after!)).autoAcceptAt).toBeNull();

    // The approval outcome is unchanged.
    const t2 = await svc.intake(msg({ ts: '300.1', text: 'please export the weekly report as csv' }));
    await store.update(t2!.id, { status: 'waiting_confirmation', submittedAt });
    const ok = await svc.intakeWithOutcome(msg({ ts: '300.2', thread: '300.1', text: 'ship it' }));
    expect(ok.action).toBe('verified');
    expect((await store.getById(t2!.id))?.status).toBe('done');
  });

  it('a file with no words (a voice note) on a 待验收 ticket puts it back in progress', async () => {
    const review = fakeReview();
    svc.setReviewHandler(review);
    const t = await svc.intake(msg());
    await store.update(t!.id, { status: 'waiting_confirmation', submittedAt: new Date().toISOString() });
    const o = await svc.intakeWithOutcome(msg({ ts: '100.3', thread: '100.1', text: '[Slack File: voice-note.m4a]' }));
    expect(o.action).toBe('appended');
    expect(review.calls).toEqual([`reopen:${t!.id}`]);
    expect((await store.getById(t!.id))?.status).toBe('running');
  });

  it('isSubstantiveFollowUp', () => {
    expect(isSubstantiveFollowUp('add a Google Drive option to the upload screen')).toBe(true);
    expect(isSubstantiveFollowUp('[Slack File: voice-note.m4a]')).toBe(true);
    expect(isSubstantiveFollowUp('', true)).toBe(true);
    expect(isSubstantiveFollowUp('')).toBe(false);
    expect(isSubstantiveFollowUp('sure')).toBe(false);
  });

  it('TKT-187: "where did you send it? send the link again" does not accept the ticket', async () => {
    const review = fakeReview();
    svc.setReviewHandler(review);
    const t = await svc.intake(msg());
    await store.update(t!.id, { status: 'waiting_confirmation' });
    const o = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '你发到哪里了？再发一下链接' }));
    expect(o.action).not.toBe('verified');
    expect(review.calls).not.toContain(`verify:${t!.id}`);
    const o2 = await svc.intakeWithOutcome(msg({ ts: '100.3', thread: '100.1', text: 'where did you send it? send the link again' }));
    expect(o2.action).not.toBe('verified');
    // Not accepted; the question put the ticket back in progress (2026-11-14).
    expect(review.calls).toEqual([`reopen:${t!.id}`]);
    expect((await store.getById(t!.id))?.status).toBe('running');
  });

  it('isAcceptanceReply', () => {
    for (const yes of ['好', '好的', '可以', 'OK', 'approve', 'approved', 'ship it', '👍', '验过了', 'lgtm', '没问题']) expect([yes, isAcceptanceReply(yes)]).toEqual([yes, true]);
    for (const no of ['where is it?', '在哪？', '再发一下', 'send it again', 'can you also add it to the mobile app', '还有这个图片需要换一下，颜色不对', '不行']) expect([no, isAcceptanceReply(no)]).toEqual([no, false]);
  });

  it('when the OK cannot be taken yet (live work), the follow-up reopens it instead', async () => {
    const calls: string[] = [];
    svc.setReviewHandler({
      verify: async (ref) => (calls.push(`verify:${ref}`), { ok: false }),
      reject: async () => ({ ok: true }),
      reopenOnFollowUp: async (id) => (calls.push(`reopen:${id}`), store.update(id, { status: 'running' })),
    });
    const t = await svc.intake(msg());
    await store.update(t!.id, { status: 'waiting_confirmation' });
    const o = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: 'ship it' }));
    expect(o.action).toBe('appended');
    expect(calls).toEqual([`verify:${t!.id}`, `reopen:${t!.id}`]);
  });

  it('an ack routes to the ticket awaiting approval, not a newer sibling ticket in the same thread (#831)', async () => {
    const review = fakeReview();
    svc.setReviewHandler(review);
    const t = await svc.intake(msg());
    await store.update(t!.id, { status: 'waiting_confirmation' });
    // A new ask said in the same thread opens its own, newer, non-terminal
    // ticket (#827) — the thread now holds two open tickets.
    const child = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '另外 可以帮我调研一下定价怎么定吗' }));
    expect(child.action).toBe('created_in_thread');
    // The owner's ack answers the original ask, not the newer sibling. #831:
    // findThreadTicket picked whichever ticket was newest, so this ack was
    // silently appended to the child instead of verifying `t` — `t` then
    // only closed by timeout as "默认通过 · 未验收".
    const outcome = await svc.intakeWithOutcome(msg({ ts: '100.3', thread: '100.1', text: '好的' }));
    expect(outcome.action).toBe('verified');
    expect(review.calls).toEqual([`verify:${t!.id}`]);
  });

  it('a top-level 验过了 (DMs) accepts the newest 待验收 ticket of the conversation', async () => {
    const review = fakeReview();
    svc.setReviewHandler(review);
    const t = await svc.intake(msg());
    await store.update(t!.id, { status: 'waiting_confirmation' });
    const v = await svc.intakeWithOutcome(msg({ ts: '500.1', text: 'lgtm' }));
    expect(v.action).toBe('verified');
    expect(review.calls).toEqual([`verify:${t!.id}`]);
  });

  it('a plain 「好的」 in the thread is the OK the agent asked for', async () => {
    const review = fakeReview();
    svc.setReviewHandler(review);
    const t = await svc.intake(msg());
    await store.update(t!.id, { status: 'waiting_confirmation', submittedAt: new Date().toISOString() });
    expect((await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '好的' }))).action).toBe('verified');
  });

  it('a top-level 「可以」 counts only while the question is recent', async () => {
    const review = fakeReview();
    svc.setReviewHandler(review);
    const t = await svc.intake(msg());
    await store.update(t!.id, { status: 'waiting_confirmation', submittedAt: new Date(Date.now() - 2 * TICKET_CONSTANTS.REVIEW.NUDGE_AFTER_MS).toISOString() });
    expect((await svc.intakeWithOutcome(msg({ ts: '600.1', text: '可以' }))).action).not.toBe('verified');
    await store.update(t!.id, { lastNudgeAt: new Date().toISOString() });
    expect((await svc.intakeWithOutcome(msg({ ts: '600.2', text: '可以' }))).action).toBe('verified');
  });

  it('posts no receipt by default (tickets are Crewly\'s own record)', async () => {
    const quiet = new TicketIntakeService({ requests: store });
    quiet.setReceiptSink('slack', sink);
    await quiet.intake(msg({ ts: '700.1' }));
    await flush();
    expect(sink.posted).toHaveLength(0);
  });

  it('without a review handler 验过了 is just a (trivial) follow-up', async () => {
    const t = await svc.intake(msg());
    await store.update(t!.id, { status: 'waiting_confirmation' });
    expect((await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '验过了' }))).action).toBe('appended');
  });

  it('markReceiptDone hands the receipt to its sink', async () => {
    const done: string[] = [];
    svc.setReceiptSink('slack', { ...sink, markDone: async (t) => void done.push(t.id) });
    const t = await svc.intake(msg());
    await flush();
    await svc.markReceiptDone((await store.getById(t!.id))!);
    expect(done).toEqual([t!.id]);
  });
});

describe('dismiss ("不用记")', () => {
  it('a 不用记 reply in the thread cancels the ticket, tags it and edits the receipt', async () => {
    const created = await svc.intake(msg());
    await flush();
    const outcome = await svc.intakeWithOutcome(msg({ ts: '100.5', thread: '100.1', text: '不用记' }));
    expect(outcome.action).toBe('dismissed');
    const t = await store.getById(created!.id);
    expect(t?.status).toBe('cancelled');
    expect(t?.tags).toContain(TICKET_CONSTANTS.DISMISSED_TAG);
    expect(sink.dismissed.map((d) => d.id)).toEqual([created!.id]);
  });

  it('after 不用记 the thread stays quiet', async () => {
    await svc.intake(msg());
    await svc.intakeWithOutcome(msg({ ts: '100.5', thread: '100.1', text: '不用记' }));
    const later = await svc.intakeWithOutcome(msg({ ts: '100.6', thread: '100.1', text: 'actually also rename the page' }));
    expect(later).toEqual({ action: 'ignored', reason: 'thread_dismissed' });
  });

  it('a top-level 不用记 dismisses the newest open ticket of the conversation', async () => {
    await svc.intake(msg({ ts: '1.0', text: 'implement csv export' }));
    const newer = await svc.intake(msg({ ts: '2.0', text: 'add a login page please' }));
    const outcome = await svc.intakeWithOutcome(msg({ ts: '3.0', text: '不用记' }));
    expect(outcome.action === 'dismissed' && outcome.ticket.id === newer!.id).toBe(true);
  });

  it('a top-level 不用记 long after the ticket does nothing', async () => {
    const clock = { now: new Date() };
    svc = new TicketIntakeService({ requests: store, now: () => clock.now });
    await svc.intake(msg({ ts: '1.0' }));
    clock.now = new Date(Date.now() + TICKET_CONSTANTS.DISMISS_LOOKBACK_MS + 60_000);
    expect(await svc.intakeWithOutcome(msg({ ts: '9.0', text: '不用记' }))).toEqual({
      action: 'ignored',
      reason: 'dismiss_without_ticket',
    });
  });

  it('dismiss() resolves TKT-001, 1 and the id; is idempotent; refuses done tickets', async () => {
    const a = await svc.intake(msg({ ts: '1.0', text: 'implement csv export' }));
    const b = await svc.intake(msg({ ts: '2.0', text: 'add a login page please' }));
    const c = await svc.intake(msg({ ts: '3.0', text: 'refactor the billing module' }));
    expect(await svc.dismiss('TKT-001')).toMatchObject({ ok: true, alreadyDismissed: false });
    expect(await svc.dismiss('1')).toMatchObject({ ok: true, alreadyDismissed: true });
    expect(await svc.dismiss(b!.id)).toMatchObject({ ok: true });
    await store.update(c!.id, { status: 'done' });
    expect(await svc.dismiss(c!.id)).toMatchObject({ ok: false, reason: 'already_done' });
    expect(await svc.dismiss('TKT-999')).toEqual({ ok: false, reason: 'not_found' });
    expect((await store.getById(a!.id))?.status).toBe('cancelled');
  });

  it('edits the receipt even when the owner dismissed before it landed', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: TicketReceiptSink & { dismissed: number } = {
      dismissed: 0,
      async post(_t, target) {
        await gate;
        return { kind: 'slack', slackChannelId: target.kind === 'slack' ? target.slackChannelId : '', ts: 'late' };
      },
      async markDismissed() {
        slow.dismissed += 1;
      },
    };
    svc.setReceiptSink('slack', slow);
    const t = await svc.intake(msg());
    await svc.dismiss(t!.id);
    release();
    await flush();
    expect(slow.dismissed).toBe(1);
    expect((await store.getById(t!.id))?.receipt).toMatchObject({ ts: 'late' });
  });
});

describe('resolve and list', () => {
  it('resolves by TKT, number and id', async () => {
    const t = await svc.intake(msg());
    for (const ref of ['TKT-001', 'tkt-1', '1', t!.id]) expect((await svc.resolve(ref))?.id).toBe(t!.id);
    expect(await svc.resolve('')).toBeNull();
    expect(await svc.resolve('TKT-5')).toBeNull();
  });

  it('lists board rows with filters, hides cancelled and legacy by default', async () => {
    const wiStatus = new Map<string, string>([['wi-1', 'done']]);
    svc = new TicketIntakeService({ requests: store, findWorkItem: async (id) => (wiStatus.has(id) ? { status: wiStatus.get(id)! } : null) });
    const a = await svc.intake(msg({ ts: '1.0', text: 'implement csv export' }));
    const b = await svc.intake(msg({ ts: '2.0', text: '🐛 login button does nothing' }));
    const c = await svc.intake(msg({ ts: '3.0', text: 'refactor the billing module' }));
    store.seed({ sourceConversationItemId: 'legacy-1' });
    await store.update(b!.id, { status: 'cancelled' });
    await store.update(c!.id, { status: 'ready' });
    await store.update(c!.id, { status: 'running' });
    store.items.set(c!.id, { ...store.items.get(c!.id)!, requiresConfirmation: true, workItemIds: ['wi-1'] });

    const all = await svc.list();
    expect(all.tickets.map((t) => t.tkt).sort()).toEqual(['TKT-001', 'TKT-003']);
    expect(all.columns).toMatchObject({ todo: 1, to_review: 1, cancelled: 1 });
    expect(all.tickets.find((t) => t.id === c!.id)).toMatchObject({ column: 'to_review', priorityLabel: 'P2', kind: 'feature' });

    expect((await svc.list({ column: 'cancelled' })).tickets.map((t) => t.id)).toEqual([b!.id]);
    expect((await svc.list({ kind: 'issue', column: 'cancelled' })).tickets).toHaveLength(1);
    expect((await svc.list({ q: 'csv' })).tickets.map((t) => t.id)).toEqual([a!.id]);
    expect((await svc.list({ q: 'tkt-003' })).tickets.map((t) => t.id)).toEqual([c!.id]);
    expect((await svc.list({ includeLegacy: true })).tickets.some((t) => t.tkt === null)).toBe(true);
  });
});

describe('board — accepted is not verified (#813)', () => {
  it('labels how a done ticket was accepted: owner, silence (field or legacy tag), else null', async () => {
    /** Open a ticket and return its id (fails the test if intake declined). */
    const open = async (ts: string, text: string): Promise<string> => {
      const t = await svc.intake(msg({ ts, text }));
      if (!t) throw new Error(`intake declined: ${text}`);
      return t.id;
    };
    const ownerId = await open('1.0', 'implement csv export');
    const silentId = await open('2.0', 'implement pdf export');
    const legacyId = await open('3.0', 'implement xml export');
    const openId = await open('4.0', 'implement json export');
    const set = (id: string, patch: Record<string, unknown>) => {
      const cur = store.items.get(id);
      if (!cur) throw new Error(`missing ${id}`);
      store.items.set(id, { ...cur, ...patch });
    };
    set(ownerId, { status: 'done', acceptedBy: 'owner' });
    set(silentId, { status: 'done', acceptedBy: 'silence' });
    set(legacyId, { status: 'done', tags: [TICKET_CONSTANTS.REVIEW.AUTO_ACCEPTED_TAG] });

    const byId = new Map((await svc.list({ includeLegacy: true })).tickets.map((t) => [t.id, t]));
    expect(byId.size).toBeGreaterThanOrEqual(4);
    expect(byId.get(ownerId)?.acceptedBy).toBe('owner');
    expect(byId.get(silentId)?.acceptedBy).toBe('silence');
    expect(byId.get(legacyId)?.acceptedBy).toBe('silence');
    expect(byId.get(openId)?.acceptedBy).toBeNull();
  });
});

describe('resolveTicketIdForSession', () => {
  const ID = '11111111-2222-3333-4444-555555555555';
  it('reads the ticket marker of the session’s current turn', () => {
    const tracker = {
      snapshot: () => [
        { sessionName: 'dev-1', messages: [{ text: `[CHAT:c] hi\n[TICKET:TKT-004 ${ID}] …` }] },
        { sessionName: 'dev-2', messages: [{ text: 'no marker' }] },
      ],
    };
    expect(resolveTicketIdForSession(tracker, 'dev-1')).toBe(ID);
    expect(resolveTicketIdForSession(tracker, 'dev-2')).toBeNull();
    expect(resolveTicketIdForSession(tracker, 'nobody')).toBeNull();
  });

  it('also reads the original content the queue annotated', () => {
    const tracker = { snapshot: () => [{ sessionName: 'orc', messages: [{ text: '[CHAT:x] …', originalContent: `do it\n[TICKET:TKT-001 ${ID}]` }] }] };
    expect(resolveTicketIdForSession(tracker, 'orc')).toBe(ID);
  });
});

describe('singleton', () => {
  it('set/get', () => {
    setTicketIntakeService(svc);
    expect(getTicketIntakeService()).toBe(svc);
    setTicketIntakeService(null);
    expect(getTicketIntakeService()).toBeNull();
  });
});

describe('with the real RequestService', () => {
  afterEach(() => {
    setRequestServiceEventBus(null);
    RequestService.resetInstance();
  });

  it('persists the ticket fields and still emits request:created (decompose + SLA keep working)', async () => {
    const published: Array<{ type: string; requestId?: string }> = [];
    setRequestServiceEventBus({ publish: (e: { type: string; requestId?: string }) => published.push(e) } as unknown as EventBusService);
    RequestService.resetInstance();
    const requests = RequestService.getInstance(dir);
    const real = new TicketIntakeService({ requests });
    const t = await real.intake(msg({ tags: ['slack'] }));
    expect(t?.ticketNumber).toBe(1);
    const onDisk = await requests.getById(t!.id);
    expect(onDisk).toMatchObject({ ticketNumber: 1, kind: 'feature', origin: { channel: 'slack-channel' } });
    expect(published).toEqual([expect.objectContaining({ type: 'request:created', requestId: t!.id })]);
    // The counter file lives next to the Request files but is never read as one.
    expect((await requests.listAll()).map((r) => r.id)).toEqual([t!.id]);
  });
});

describe('titleText', () => {
  it('titles a message by the owner\'s words, not by the lines added about a file they sent', () => {
    const file = '[Slack File: /Users/me/.crewly/tmp/slack-files/F0D0FC90W68-Audio_Clip.m4a (Audio Clip.m4a, audio/mp4, 2214KB)]';
    const hint = '[Hint: voice/audio or video file — use the transcribe-audio skill: {"audioFile":"/Users/me/.crewly/tmp/slack-files/F0D0FC90W68-Audio_Clip.m4a"}. If it answers "needsSetup": true, tell the user.]';
    expect(titleText(`你先看看这个 deck skill\n[Slack Image: /Users/me/.crewly/tmp/slack-images/F0D0968LAQ1-IMG_7152.jpg (1320x2868), image/jpeg]`)).toBe('你先看看这个 deck skill');
    expect(titleText(`${file}\n${hint}`)).toBe('Audio Clip.m4a');
  });

  it('drops Slack mention codes and keeps link labels', () => {
    expect(titleText('<@U0C2ZK849ND> 看看这个 <https://example.com/a|这篇文章>')).toBe('看看这个 这篇文章');
    expect(titleText('see <https://example.com/x>')).toBe('see https://example.com/x');
    expect(titleText('<@U0C2ZK849ND>')).toBe('<@U0C2ZK849ND>');
  });
});

// ---------------------------------------------------------------------------
/**
 * The value, or fail the test here (instead of a non-null assertion).
 *
 * @param v - Possibly-null value
 * @returns The value
 */
function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error('expected a value');
  return v;
}

// #827 — every distinct ask becomes its own ticket
// ---------------------------------------------------------------------------

describe('intake — new asks in a ticket thread (#827)', () => {
  it('a new ask in the thread opens its own ticket, linked to the parent and the thread', async () => {
    const parent = await svc.intake(msg({ text: 'please add a dark mode toggle to settings', targetAgent: 'dev-a' }));
    const outcome = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '可以去研究一下opus做视频那个吗\n可以怎么加到flopost里' }));
    expect(outcome.action).toBe('created_in_thread');
    if (outcome.action !== 'created_in_thread') return;
    expect(outcome.parent.id).toBe(must(parent).id);
    expect(outcome.ticket).toMatchObject({
      parentTicketId: must(parent).id,
      origin: expect.objectContaining({ threadRef: 'slack:C1:100.1', ref: 'slackch-C1-100.2' }),
      // Named nobody: whoever holds the thread's ticket takes it.
      assignee: 'dev-a',
      ticketNumber: 2,
    });
    expect((await store.getById(must(parent).id))?.discussion).toBeUndefined();
  });

  it('follow-ups in the thread still append — to the newest open ticket there', async () => {
    await svc.intake(msg());
    const second = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '另外 你能不能帮我把定价方案写成一页纸' }));
    expect(second.action).toBe('created_in_thread');
    for (const [i, text] of ['好的 开issue可以的', '把方案通过PDF发给我', '我只是想着和orca对比而已 除非你觉得有必要'].entries()) {
      const o = await svc.intakeWithOutcome(msg({ ts: `100.${3 + i}`, thread: '100.1', text }));
      expect({ text, action: o.action }).toEqual({ text, action: 'appended' });
      if (o.action === 'appended' && second.action === 'created_in_thread') expect(o.ticket.id).toBe(second.ticket.id);
    }
    expect(store.items.size).toBe(2);
  });

  it('short answers and decisions in a thread never open a ticket (2026-09-28)', async () => {
    const parent = await svc.intake(msg());
    for (const [i, text] of [
      '可以开issues发给Sam',
      'A 论文那个 开个Issue吧 放到backlog B 也是放到backlog C 改一下标题',
      '提醒我明天做这件事',
      '是绿卡',
      '这个团队都有几个人',
      '可以改到10:30吗',
    ].entries()) {
      const o = await svc.intakeWithOutcome(msg({ ts: `100.${2 + i}`, thread: '100.1', text }));
      expect({ text, action: o.action }).toEqual({ text, action: 'appended' });
      if (o.action === 'appended') expect(o.ticket.id).toBe(must(parent).id);
    }
    expect(store.items.size).toBe(1);
  });

  it('a new ask under a 待验收 ticket opens its own and does not reopen the answered one', async () => {
    const reopened: string[] = [];
    svc.setReviewHandler({
      verify: async () => ({ ok: true }),
      reject: async () => ({ ok: true }),
      reopenOnFollowUp: async (id) => {
        reopened.push(id);
        return null;
      },
    });
    const t = await svc.intake(msg());
    await store.update(must(t).id, { status: 'running' });
    await store.update(must(t).id, { status: 'waiting_confirmation' });
    const o = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '另外 可以帮我调研一下定价怎么定吗' }));
    expect(o.action).toBe('created_in_thread');
    expect(reopened).toEqual([]);
    expect((await store.getById(must(t).id))?.status).toBe('waiting_confirmation');
    // A plain follow-up still lands on it (#831): a waiting_confirmation
    // ticket keeps routing priority over the newer sibling ticket the
    // previous message just split off, so an ordinary follow-up lands back
    // on the ticket the owner still owes an answer on, not on the newest
    // ticket in the thread. A change request is not his OK (2026-10-02) and
    // not 打回 either: kept on the ticket, which goes back in progress
    // (2026-11-14; this handler double records the call and changes nothing).
    const followUp = await svc.intakeWithOutcome(msg({ ts: '100.3', thread: '100.1', text: '还有这个图片需要换一下，颜色不对' }));
    expect(followUp.action).toBe('appended');
    if (followUp.action === 'appended') expect(followUp.ticket.id).toBe(must(t).id);
    expect(reopened).toEqual([must(t).id]);
  });

  it('a new ticket in a long-finished thread records the finished one as its parent', async () => {
    const done = await svc.intake(msg());
    await store.update(must(done).id, { status: 'done' });
    store.items.get(must(done).id)!.completedAt = new Date(Date.now() - TICKET_CONSTANTS.FOLLOW_UP.RECENT_TICKET_MS - 60_000).toISOString();
    const o = await svc.intakeWithOutcome(msg({ ts: '100.4', thread: '100.1', text: 'now add the same toggle to mobile' }));
    expect(o.action).toBe('created');
    if (o.action === 'created') expect(o.ticket.parentTicketId).toBe(must(done).id);
  });
});

describe('intake — request-phrased questions (#827)', () => {
  it('a request phrased as a question opens a ticket (the intent classifier calls it L0)', async () => {
    const o = await svc.intakeWithOutcome(msg({ text: '那个orca和crewly是不是有点像\n可以研究一下他们是怎么做的吗' }));
    expect(o.action).toBe('created');
    // Stored as actionable, whatever the intent classifier said.
    if (o.action === 'created') expect(o.ticket.intentLevel).not.toBe('L0');
  });

  it('a pure information question opens a lightweight question ticket, no acceptance step', async () => {
    const o = await svc.intakeWithOutcome(msg({ text: '这个团队都有几个人' }));
    expect(o.action).toBe('created');
    if (o.action === 'created') expect(o.ticket).toMatchObject({ kind: 'question', requiresConfirmation: false });
  });

  it('pure acks and status pings are still ignored', async () => {
    for (const [i, text] of ['好的', '收到', '现在nova在线了吗', 'what is the status of the deploy?'].entries()) {
      const o = await svc.intakeWithOutcome(msg({ ts: `7.${i}`, text }));
      expect({ text, action: o.action }).toEqual({ text, action: 'ignored' });
    }
    expect(store.items.size).toBe(0);
  });
});

describe('split (#827)', () => {
  /** A ticket with one ask wrongly appended to it. @returns ids */
  async function withAppendedAsk(): Promise<{ id: string; ref: string }> {
    const t = await svc.intake(msg({ targetAgent: 'dev-a' }));
    // A clarification-shaped message that also asks: appended (ties append).
    await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '我只是想着 你打算怎么做成视频' }));
    return { id: must(t).id, ref: 'slackch-C1-100.2' };
  }

  it('moves a follow-up out into its own ticket that keeps the thread link', async () => {
    const { id, ref } = await withAppendedAsk();
    expect((await store.getById(id))?.discussion).toHaveLength(1);
    const r = await svc.split('TKT-001', { discussionRef: ref, by: 'atlas' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.moved).toBe(true);
    expect(r.ticket).toMatchObject({
      parentTicketId: id,
      description: '我只是想着 你打算怎么做成视频',
      origin: expect.objectContaining({ threadRef: 'slack:C1:100.1', ref }),
      assignee: 'dev-a',
      tags: expect.arrayContaining([TICKET_CONSTANTS.SPLIT_TAG]),
    });
    expect((await store.getById(id))?.discussion).toEqual([]);
    // The thread still resolves to a ticket for the next follow-up.
    const next = await svc.intakeWithOutcome(msg({ ts: '100.9', thread: '100.1', text: '好的 就这样' }));
    expect(next.action).toBe('appended');
  });

  it('splits from text, with title, assignee and question', async () => {
    await svc.intake(msg());
    const r = await svc.split('1', { text: 'Turing 的另一个测试是什么', title: 'other Turing test', assignee: 'atlas', question: true });
    expect(r.ok && r.ticket).toMatchObject({ title: 'other Turing test', assignee: 'atlas', kind: 'question', requiresConfirmation: false });
    expect(r.ok && r.moved).toBe(false);
  });

  it('refuses what it cannot do', async () => {
    await withAppendedAsk();
    expect(await svc.split('TKT-404', { text: 'x' })).toMatchObject({ ok: false, reason: 'not_found' });
    expect(await svc.split('TKT-001', { discussionRef: 'nope' })).toMatchObject({ ok: false, reason: 'discussion_not_found' });
    expect(await svc.split('TKT-001', {})).toMatchObject({ ok: false, reason: 'invalid' });
    const legacy = store.seed({ sourceConversationItemId: 'legacy-9' });
    expect(await svc.split(legacy.id, { text: 'x' })).toMatchObject({ ok: false, reason: 'no_origin' });
  });
});

describe('replay — thread 1790425131.498609 in #C0C2QCGE9K9, 2026-09-26 (#827)', () => {
  // The owner's messages in that thread, in order, as delivered (Slack gave
  // most of them twice). Agent replies are included as non-owner messages.
  // Before #827 this thread produced 2 tickets (TKT-037, TKT-039) and the
  // other asks were appended or dropped.
  const AGENTS: Record<string, string> = { U0C2ZK849ND: 'atlas', U0C30GRCPT4: 'ella', U0C45AW5G80: 'mia' };
  const THREAD: Array<{ ts: string; owner: boolean; text: string; label?: 'ask' | 'follow' }> = [
    { ts: '1790425131.498609', owner: true, label: 'ask', text: '那个orca和crewly是不是有点像\n可以研究一下他们是怎么做的吗\n\nhindsight那个可以看看' },
    // 2026-09-28: a short reply in the thread is an answer to the agent, not a
    // ticket of its own (the owner found #827's split too eager).
    { ts: '1790425132.1', owner: true, label: 'follow', text: '<@U0C30GRCPT4> 这个可以发到crewly博客上' },
    { ts: '1790425132.1', owner: true, text: '<@U0C30GRCPT4> 这个可以发到crewly博客上' },
    { ts: '1790425133.1', owner: false, text: '素材还在做，约 40 分钟后两份研究会发在这个 thread' },
    { ts: '1790425134.1', owner: false, text: '两份都好了，我核过关键数字和代码。要不要开 issue？' },
    { ts: '1790425135.1', owner: true, label: 'follow', text: '好的 开issue可以的' },
    { ts: '1790425136.1', owner: true, label: 'ask', text: '<@U0C2ZK849ND> 那个other turing tests是什么\n可以给我看看文章并告诉我吗' },
    { ts: '1790425136.1', owner: true, text: '<@U0C2ZK849ND> 那个other turing tests是什么\n可以给我看看文章并告诉我吗' },
    { ts: '1790425137.1', owner: false, text: '四个 issue 开好了' },
    { ts: '1790425138.1', owner: true, label: 'ask', text: '<@U0C2ZK849ND> 可以看看有什么值得进wiki值得深挖的吗？\n我们的wiki目前应该有industry相关的vault吧\n都有什么focus吗？\n\n那个plan mode已死什么意思\n\nwhat even is an os是讲什么的' },
    { ts: '1790425139.1', owner: true, label: 'ask', text: '<@U0C45AW5G80> 那个X的动向能不能按theme帮我group' },
    { ts: '1790425140.1', owner: true, label: 'ask', text: '<@U0C2ZK849ND> 可以去研究一下opus做视频那个吗\n可以怎么加到flopost里' },
    { ts: '1790425141.1', owner: true, label: 'follow', text: '<@U0C30GRCPT4> hingsight那个要写到一起吗？\n我只是想着和orca对比而已\n除非你觉得有必要' },
    { ts: '1790425142.1', owner: true, label: 'follow', text: '[Slack File: /path/file (Audio Clip (2026-09-26 11:22:44).m4a, audio/mp4, 119KB)]' },
    { ts: '1790425143.1', owner: true, label: 'ask', text: 'Chit 那个概念挺好的 我们crewly也可以进行总结看看今天做的requesta进行汇总' },
    { ts: '1790425144.1', owner: true, label: 'follow', text: '<@U0C2ZK849ND> 可以开issues发给Sam' },
    { ts: '1790425144.1', owner: true, text: '<@U0C2ZK849ND> 可以开issues发给Sam' },
  ];

  it('yields one ticket per distinct ask and appends the follow-ups', async () => {
    const root = THREAD[0].ts;
    const outcomes: Array<{ label?: string; action: string }> = [];
    for (const m of THREAD) {
      const mention = /<@([A-Z0-9]+)>/.exec(m.text)?.[1];
      const o = await svc.intakeWithOutcome(
        msg({
          ts: m.ts,
          thread: root,
          text: m.text,
          isOwner: m.owner,
          ...(mention && AGENTS[mention] ? { targetAgent: AGENTS[mention] } : {}),
          ...(m.text.startsWith('[Slack File:') ? { attachments: [{ name: 'Audio Clip.m4a' }] } : {}),
        }),
      );
      outcomes.push({ label: m.label, action: o.action });
    }
    const asks = THREAD.filter((m) => m.label === 'ask').length;
    const follows = THREAD.filter((m) => m.label === 'follow').length;
    const tickets = [...store.items.values()].filter((r) => r.origin?.threadRef === `slack:C1:${root}`);

    // Examined: 6 asks and 5 follow-ups (plus duplicates and agent messages).
    expect({ asks, follows }).toEqual({ asks: 6, follows: 5 });
    // The acceptance criterion is >= 5; every labelled ask got its ticket.
    expect(tickets.length).toBeGreaterThanOrEqual(5);
    expect(tickets).toHaveLength(asks);
    expect(outcomes.filter((o) => o.label === 'ask').map((o) => o.action)).toEqual(
      ['created', ...Array(asks - 1).fill('created_in_thread')],
    );
    expect(outcomes.filter((o) => o.label === 'follow').map((o) => o.action)).toEqual(Array(follows).fill('appended'));
    // Slack's second delivery is a duplicate, never a second ticket.
    expect(outcomes.filter((o) => o.label === undefined && o.action !== 'ignored').every((o) => o.action === 'duplicate')).toBe(true);
    // Every ticket after the first points at a ticket in the same thread.
    const ids = new Set(tickets.map((t) => t.id));
    expect(tickets.filter((t) => t.parentTicketId).every((t) => ids.has(t.parentTicketId as string))).toBe(true);
    // The X-theme ask went to the agent it was addressed to.
    expect(tickets.find((t) => t.description.includes('按theme'))?.assignee).toBe('mia');
    // The written follow-ups landed in a discussion (the audio clip is a file).
    const discussed = tickets.flatMap((t) => t.discussion ?? []).map((d) => d.text);
    expect(discussed).toEqual(
      expect.arrayContaining(['好的 开issue可以的', expect.stringContaining('hingsight那个要写到一起吗'), expect.stringContaining('可以开issues发给Sam')]),
    );
  });
});

describe('outcome log (#828 coverage)', () => {
  it('records every owner message once: created, appended (request signals flagged), ignored with the reason', async () => {
    const log = new MemoryIntakeOutcomeLog('2026-09-01T00:00:00Z');
    svc = new TicketIntakeService({ requests: store, outcomeLog: log });
    await svc.intakeWithOutcome(msg({ text: 'please add a dark mode toggle to settings' }));
    await svc.intakeWithOutcome(msg({ ts: '100.1', text: 'please add a dark mode toggle to settings' })); // duplicate
    await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '好的 开issue可以的' })); // approval: appended, request verb present
    await svc.intakeWithOutcome(msg({ ts: '100.3', thread: '100.1', text: '没关系，按你说的来' })); // appended, no ask signal
    await svc.intakeWithOutcome(msg({ ts: '100.4', text: '好的' })); // ignored
    await svc.intakeWithOutcome(msg({ ts: '100.5', text: 'the agent said so', isOwner: false })); // not the owner: not counted

    expect(log.events.map((e) => [e.action, e.reason ?? null, e.askSignal ?? false])).toEqual([
      ['created', null, false],
      ['appended', null, true],
      ['appended', null, false],
      ['ignored', 'trivial_or_short', false],
    ]);
    const suspect = log.events[1];
    expect(suspect).toMatchObject({ ticketNumber: 1, text: '好的 开issue可以的' });
    expect(log.events[2].text).toBeUndefined();
  });

  it('never stores a secret in the logged text', async () => {
    const log = new MemoryIntakeOutcomeLog('2026-09-01T00:00:00Z');
    svc = new TicketIntakeService({ requests: store, outcomeLog: log });
    await svc.intake(msg());
    await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '好的 用这个 token ghp_abcdefghijklmnopqrstuvwxyz123456 发给他就可以的' }));
    expect(JSON.stringify(log.events)).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
  });

  it('a failing log never stops intake', async () => {
    svc = new TicketIntakeService({
      requests: store,
      outcomeLog: { record: async () => { throw new Error('disk full'); }, read: async () => ({ startedAt: null, events: [] }) },
    });
    expect((await svc.intakeWithOutcome(msg())).action).toBe('created');
  });
});

// ---------------------------------------------------------------------------
// 2026-09-28 — answers to an agent are follow-ups, not tickets
// ---------------------------------------------------------------------------

describe('intake — follow-ups instead of new tickets (2026-09-28)', () => {
  /**
   * A Slack DM from the owner to an agent (every message top level).
   *
   * @param ts - Message ts
   * @param text - Text
   * @returns Intake message
   */
  function dm(ts: string, text: string): IntakeMessage {
    return {
      text,
      isOwner: true,
      origin: { channel: 'slack-dm', ref: `slackdm-D1-${ts}`, threadRef: `slack:D1:${ts}`, author: 'U-owner' },
      conversationRef: 'slack:D1',
      targetAgent: 'atlas',
    };
  }

  /**
   * A reply in a channel thread an agent started (its morning brief, its
   * question): no ticket has that thread.
   *
   * @param ts - Message ts
   * @param text - Text
   * @returns Intake message
   */
  function agentThreadReply(ts: string, text: string): IntakeMessage {
    return {
      ...msg({ ts, thread: '500.0', text }),
      origin: { channel: 'slack-channel', ref: `slackch-C1-500.0-msg-${ts}`, threadRef: 'slack:C1:500.0', author: 'U-owner' },
      legacyThreadParentRef: 'slackch-C1-500.0',
      isThreadReply: true,
    };
  }

  it('a DM answer right after a ticket is appended to it', async () => {
    const t = must(await svc.intake(dm('10.0', '帮我查一下 Raptive 的申请条件，整理成一页')));
    for (const [i, text] of ['是绿卡', '提醒我明天做这件事', '对 就按第二种来 不用再问了'].entries()) {
      const o = await svc.intakeWithOutcome(dm(`10.${i + 1}`, text));
      expect({ text, action: o.action }).toEqual({ text, action: 'appended' });
      if (o.action === 'appended') expect(o.ticket.id).toBe(t.id);
    }
    expect(store.items.size).toBe(1);
    expect((await store.getById(t.id))?.discussion?.map((d) => d.text)).toEqual(['是绿卡', '提醒我明天做这件事', '对 就按第二种来 不用再问了']);
  });

  it('a short answer is not a bare ack: 「是绿卡」「对 就按第二种来」 are kept, 「好的」 is not written', () => {
    expect(suppressTrivialOrShort('好的！')).toBe('trivial_or_short');
    expect(suppressTrivialOrShort('👍')).toBe('trivial_or_short');
    // Still too short to open a ticket on its own…
    expect(suppressTrivialOrShort('是绿卡')).toBe('trivial_or_short');
    // …but no longer mistaken for 「是」 + punctuation (the old `\W*` tail).
    expect(suppressTrivialOrShort('对 就按第二种来 不用再问了')).toBeNull();
  });

  it('a genuinely new ask in the DM still opens its own ticket', async () => {
    await svc.intake(dm('10.0', '帮我查一下 Raptive 的申请条件，整理成一页'));
    const o = await svc.intakeWithOutcome(dm('10.1', '另外你能不能帮我把下周的会议日程整理成表格发给我'));
    expect(o.action).toBe('created');
  });

  it('after the DM window a new message is judged on its own again', async () => {
    const t = must(await svc.intake(dm('10.0', '帮我查一下 Raptive 的申请条件，整理成一页')));
    const item = store.items.get(t.id)!;
    const old = new Date(Date.now() - TICKET_CONSTANTS.FOLLOW_UP.DM_WINDOW_MS - 60_000).toISOString();
    item.createdAt = old;
    item.updatedAt = old;
    const o = await svc.intakeWithOutcome(dm('20.0', '帮我部署一下最新版本到服务器上'));
    expect(o.action).toBe('created');
  });

  it('a DM follow-up on a 待验收 ticket is the OK only when it approves (2026-10-02)', async () => {
    const calls: string[] = [];
    svc.setReviewHandler({
      verify: async (ref) => (calls.push(`verify:${ref}`), { ok: true, ticket: await store.update(ref, { status: 'done' }) }),
      reject: async () => ({ ok: true }),
      reopenOnFollowUp: async (id) => (calls.push(`reopen:${id}`), null),
    });
    const t = must(await svc.intake(dm('10.0', '帮我draft一封给律所的回信')));
    await store.update(t.id, { status: 'waiting_confirmation' });
    const o = await svc.intakeWithOutcome(dm('10.1', '发了 请持续关注他们的回复吧'));
    expect(o.action).toBe('appended');
    // Not his OK: the ticket is asked back into progress (this double only records the call).
    expect(calls).toEqual([`reopen:${t.id}`]);
    expect((await store.getById(t.id))?.status).toBe('waiting_confirmation');
    const ok = await svc.intakeWithOutcome(dm('10.2', '可以 👍'));
    expect(ok.action).toBe('verified');
    expect(calls).toEqual([`reopen:${t.id}`, `verify:${t.id}`]);
  });

  it('a channel is not a DM: a top-level channel message is judged on its own', async () => {
    await svc.intake(msg({ ts: '600.0', text: 'please add a dark mode toggle to settings' }));
    const o = await svc.intakeWithOutcome(msg({ ts: '600.1', text: 'please add a light mode toggle to the mobile app too' }));
    expect(o.action).toBe('created');
  });

  it('a reply in a thread an agent started is an answer to the agent, not a ticket', async () => {
    for (const [i, text] of [
      '发了 请持续关注我的X吧',
      'A 论文那个 开个Issue吧 放到backlog B 也是放到backlog C 改一下标题',
      'OK 把所有最晚发的都要在10:30前发 之后我可能就睡觉了',
      '可以改到10:30吗',
    ].entries()) {
      const o = await svc.intakeWithOutcome(agentThreadReply(`500.${i + 1}`, text));
      expect({ text, o }).toEqual({ text, o: { action: 'ignored', reason: 'thread_reply' } });
    }
    expect(store.items.size).toBe(0);
  });

  it('a genuinely new ask in an agent thread still opens a ticket', async () => {
    const o = await svc.intakeWithOutcome(agentThreadReply('500.9', '你能不能帮我把这周的 GA4 数据整理成一个表发给 Ella'));
    expect(o.action).toBe('created');
  });

  it('a Slack redelivery of an appended follow-up is a duplicate, not a second entry', async () => {
    const t = must(await svc.intake(msg()));
    await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '我只是想着和orca对比而已' }));
    const again = await svc.intakeWithOutcome(msg({ ts: '100.2', thread: '100.1', text: '我只是想着和orca对比而已' }));
    expect(again.action).toBe('duplicate');
    expect((await store.getById(t.id))?.discussion).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2026-10-13 — replies in a thread the owner started (AZ star video incident)
// ---------------------------------------------------------------------------

describe('intake — replies in an owner-rooted thread without a ticket', () => {
  const reply = (text: string, over: Partial<IntakeMessage> & { ts?: string; thread?: string } = {}): IntakeMessage =>
    msg({ ts: '200.2', thread: '200.1', text, isThreadReply: true, ...over });

  it('an ask or correction opens a ticket when the thread root is the owner\'s own message', async () => {
    const asks = [
      '你之前没有存下来吗？要不你根据现在AZ星球最新的情况 去做一个新的解说吧',
      '这个连Az星球的录屏都没加',
    ];
    for (const [i, text] of asks.entries()) {
      const outcome = await svc.intakeWithOutcome(reply(text, { ts: `20${i}.2`, thread: `20${i}.1`, threadRootIsOwner: true }));
      expect(outcome.action).toBe('created');
    }
  });

  it('the same replies stay ignored in a thread an agent started', async () => {
    const outcome = await svc.intakeWithOutcome(reply('这个连Az星球的录屏都没加'));
    expect(outcome).toEqual({ action: 'ignored', reason: 'thread_reply' });
  });

  it('a bare acknowledgement in an owner-rooted thread still opens nothing', async () => {
    const ack = await svc.intakeWithOutcome(reply('好的', { ts: '200.3', threadRootIsOwner: true }));
    expect(ack.action).toBe('ignored');
    const approval = await svc.intakeWithOutcome(reply('好的 可以', { ts: '200.4', threadRootIsOwner: true }));
    expect(approval.action).toBe('ignored');
    expect(store.items.size).toBe(0);
  });

  it('once the thread has a ticket, replies follow the normal thread rules', async () => {
    const root = await svc.intake(msg({ ts: '200.1' }));
    const outcome = await svc.intakeWithOutcome(reply('这个连Az星球的录屏都没加', { threadRootIsOwner: true }));
    expect(outcome.action).toBe('appended');
    expect(store.items.size).toBe(1);
    expect(root).not.toBeNull();
  });
});

describe('recordSkipped', () => {
  it('logs an owner message the caller never handed to intake, and nothing for others', async () => {
    const log = new MemoryIntakeOutcomeLog('2026-09-01T00:00:00Z');
    svc = new TicketIntakeService({ requests: store, outcomeLog: log });
    await svc.recordSkipped(msg({ ts: '300.1' }), 'room_owned_elsewhere');
    await svc.recordSkipped(msg({ ts: '300.2', isOwner: false }), 'room_owned_elsewhere');
    expect(log.events).toEqual([
      expect.objectContaining({ ref: 'slackch-C1-300.1', action: 'ignored', reason: 'room_owned_elsewhere' }),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Owner chases ("之前说的X现在什么情况了？")
// ---------------------------------------------------------------------------

describe('chaseTopic', () => {
  it('finds the topic of a chase and none in a bare ping', () => {
    expect(chaseTopic('之前说那个AZ星球的视频 现在什么情况了？')).toEqual({ latin: ['az'], cjk: expect.arrayContaining(['星球', '视频']) });
    expect(chaseTopic('之前说的那个AZ星球的视频剪辑是不是又给忘了？')?.latin).toEqual(['az']);
    for (const bare of ['进度呢', '在吗', 'status?', '现在什么情况了？', 'any update', 'what is the status of the deploy?', '之前说的那个现在什么情况了？']) expect(chaseTopic(bare)).toBeNull();
  });
});

describe('intake — chases', () => {
  it('appends to a recent open ticket that matches the topic and nudges its assignee', async () => {
    const nudge = jest.fn(async () => undefined);
    svc.setChaseNudge(nudge);
    const ticket = await svc.intake(msg({ ts: '400.1', text: '请做一个AZ星球的视频剪辑，素材已上传', targetAgent: 'pia' }));
    const outcome = await svc.intakeWithOutcome(msg({ ts: '400.2', text: '之前说那个AZ星球的视频 现在什么情况了？' }));
    expect(outcome.action).toBe('appended');
    expect(outcome.action === 'appended' && outcome.ticket.id).toBe(ticket!.id);
    expect(store.items.size).toBe(1);
    expect(nudge).toHaveBeenCalledWith('pia', expect.stringContaining('TKT-'));
  });

  it('opens a lightweight question ticket when nothing matches, assigned to the responder', async () => {
    const outcome = await svc.intakeWithOutcome(msg({ ts: '410.1', text: '之前说的那个AZ星球的视频剪辑是不是又给忘了？', targetAgent: 'ella' }));
    expect(outcome.action).toBe('created');
    const t = outcome.action === 'created' ? outcome.ticket : null;
    expect(t).toMatchObject({ kind: 'question', assignee: 'ella', requiresConfirmation: false });
    expect(t?.tags).toContain('chase');
  });

  it('does not match a finished ticket, and a bare ping stays ignored', async () => {
    const done = await svc.intake(msg({ ts: '420.1', text: '请做一个AZ星球的视频剪辑' }));
    await store.update(done!.id, { status: 'done', completedAt: new Date().toISOString() } as UpdateRequestInput);
    const chase = await svc.intakeWithOutcome(msg({ ts: '420.2', text: '之前说的AZ星球的视频现在什么情况了？' }));
    expect(chase.action).toBe('created');
    const bare = await svc.intakeWithOutcome(msg({ ts: '420.3', text: '进度呢？' }));
    expect(bare.action).toBe('ignored');
  });
});
