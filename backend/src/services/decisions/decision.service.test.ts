/**
 * Tests for the decision card service (specs/2026-10-01-decision-cards.md):
 * routing to the asker's own bot in the ticket thread, answers by button /
 * reaction / thread reply, deadlines, sensitive re-ask + park — with a mocked
 * Slack Web API and an injected clock.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DECISION_CONSTANTS } from '../../constants.js';
import { DecisionService, DecisionError, type DecisionServiceDeps, type DecisionSlackApi, type BlockActionsPayload } from './decision.service.js';
import { DecisionStore } from './decision-store.js';
import { AgentPromptReferenceService } from '../orc/agent-prompt-reference.service.js';
import { currentQueueMeta } from '../messaging/queue-priority.js';
import { TicketThreadStore } from './ticket-thread-store.js';
import type { ComponentLogger } from '../core/logger.service.js';
import type { SlackOutgoingMessage, SlackBlock } from '../../types/slack.types.js';
import type { OwnerDecision } from '../../types/decision.types.js';
import { PermissionAskService, type PermissionAnswer } from '../permissions/permission-ask.service.js';

const quiet = (): ComponentLogger => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) as unknown as ComponentLogger;
const HOUR = 60 * 60 * 1000;
const OWNER = 'U-OWNER';

/** Records every Slack Web API call; returns increasing ts values. */
class FakeSlack implements DecisionSlackApi {
  sent: SlackOutgoingMessage[] = [];
  updates: Array<{ channelId: string; ts: string; text: string; blocks?: SlackBlock[]; botToken?: string }> = [];
  connected = true;
  failTokens = new Set<string>();
  failAll = false;
  /** sendMessage calls so far */
  attempts = 0;
  /** Slack error code `failAll` throws (default: a permanent one) */
  failCode = 'channel_not_found';
  failUpdates = false;
  private n = 0;
  isConnected(): boolean {
    return this.connected;
  }
  async sendMessage(m: SlackOutgoingMessage): Promise<string> {
    this.attempts += 1;
    if (this.failAll) throw Object.assign(new Error(`An API error occurred: ${this.failCode}`), { data: { error: this.failCode } });
    if (m.botToken && this.failTokens.has(m.botToken)) throw Object.assign(new Error('not_in_channel'), { data: { error: 'not_in_channel' } });
    this.sent.push(m);
    this.n += 1;
    return `100.${String(this.n).padStart(4, '0')}`;
  }
  async updateMessage(channelId: string, ts: string, text: string, blocks?: SlackBlock[], botToken?: string): Promise<void> {
    if (this.failUpdates) throw Object.assign(new Error('An API error occurred: ratelimited'), { data: { error: 'ratelimited' } });
    this.updates.push({ channelId, ts, text, blocks, botToken });
  }
}

interface Harness {
  service: DecisionService;
  slack: FakeSlack;
  deps: DecisionServiceDeps;
  clock: { now: Date };
  delivered: Array<{ session: string; text: string }>;
  logged: Array<{ ticket: string; line: string; clear: boolean }>;
  watchdog: Array<[string, string, string]>;
  threads: TicketThreadStore;
}

let dir: string;

async function harness(over: Partial<DecisionServiceDeps> = {}): Promise<Harness> {
  const clock = { now: new Date(2026, 9, 1, 10, 0, 0) };
  const slack = new FakeSlack();
  const delivered: Harness['delivered'] = [];
  const logged: Harness['logged'] = [];
  const watchdog: Harness['watchdog'] = [];
  const threads = TicketThreadStore.inHome(dir);
  const deps: DecisionServiceDeps = {
    store: new DecisionStore(path.join(dir, 'decisions.json'), () => clock.now),
    threads,
    slack: () => slack,
    instanceId: () => 'inst-1',
    isOwner: (u) => u === OWNER,
    ownerUserId: () => OWNER,
    userName: async () => 'Steve',
    identityOf: async (session) => (session === 'crewly-orc' ? { botToken: 'xoxb-orc' } : session === 'dev-ann' ? { botToken: 'xoxb-ann', username: 'Ann' } : { username: session }),
    teamChannelOf: async (teamId) => (teamId === 'team-a' ? 'C-TEAM' : null),
    teamOf: async (session) => (session === 'dev-ann' || session === 'tl-sam' ? 'team-a' : undefined),
    resolveTicket: async (project, id) => {
      if (id === 'APP-404') throw new DecisionError(404, 'Ticket not found');
      return { projectId: project, projectPath: '/proj', projectName: 'Proj', id, title: 'Partner outreach email', asker: 'dev-ann', teamId: 'team-a' };
    },
    markTicketAsked: jest.fn().mockResolvedValue(undefined),
    logTicket: async (ticket, line, clear) => void logged.push({ ticket: ticket.id, line, clear }),
    deliverToAgent: async (session, text) => {
      delivered.push({ session, text });
      return true;
    },
    closeWatchdog: (s, c, t) => void watchdog.push([s, c, t]),
    now: () => clock.now,
    logger: quiet(),
    ...over,
  };
  return { service: new DecisionService(deps), slack, deps, clock, delivered, logged, watchdog, threads };
}

const ticketAsk = {
  question: 'Send the draft to the 3 partners?',
  options: ['Send Monday — after the review call', 'Hold — wait for legal'],
  default: 'Hold',
  ticket: 'APP-12',
  project: 'p1',
};

describe('a held browser action', () => {
  const held = { kind: 'browser_action' as const, asker: 'dev-ann', question: 'Ann wants to click "Upload"', options: [{ key: 'a', label: 'Let it' }, { key: 'b', label: 'No' }], defaultKey: 'b', yesKey: 'a', actingSince: 1000 };

  it('goes to the thread of the work in hand, not the owner thread the agent owes (2026-12-31)', async () => {
    const actionPlaceOf = jest.fn().mockResolvedValueOnce({ slackChannelId: 'C-CONTENT', threadTs: '10.1' }).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('boom'));
    const h = await harness({ actionPlaceOf, currentWorkItemId: async () => 'wi-1', ownerThreadOf: async () => ({ slackChannelId: 'C-OTHER', threadTs: '20.2' }) });
    const deadline = new Date(h.clock.now.getTime() + HOUR);
    const own = await h.service.askPrebuilt({ ...held, deadline });
    expect(actionPlaceOf).toHaveBeenCalledWith({ asker: 'dev-ann', workItemId: 'wi-1', actingSince: 1000 });
    expect(own.card).toMatchObject({ slackChannelId: 'C-CONTENT', threadTs: '10.1' });
    // Undecided, or the lookup failed: placed as other cards are.
    expect((await h.service.askPrebuilt({ ...held, deadline })).card).toMatchObject({ slackChannelId: 'C-OTHER', threadTs: '20.2' });
    expect((await h.service.askPrebuilt({ ...held, deadline })).card).toMatchObject({ slackChannelId: 'C-OTHER', threadTs: '20.2' });
  });
});

function click(d: OwnerDecision, option: string, extra: Partial<BlockActionsPayload> = {}, value?: Record<string, string>): BlockActionsPayload {
  return {
    type: 'block_actions',
    user: { id: OWNER, name: 'steve' },
    actions: [{ action_id: `decision:${option}`, value: JSON.stringify(value ?? { d: d.id, o: option, i: 'inst-1' }), action_ts: '200.1' }],
    container: { channel_id: d.card!.slackChannelId, message_ts: d.card!.messageTs },
    ...extra,
  };
}

const hasActions = (blocks?: SlackBlock[]) => (blocks ?? []).some((b) => b.type === ('actions' as never));

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'decision-svc-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('listSince (Settings › Security)', () => {
  it('returns decisions created since the bound plus every one still waiting, uncapped', async () => {
    const h = await harness();
    const old = await h.service.ask('crewly-orc', ticketAsk);
    h.clock.now = new Date(2026, 9, 9, 10, 0, 0);
    const fresh = await h.service.ask('crewly-orc', { ...ticketAsk, ticket: 'APP-13', question: 'Send the follow-up email to the partners on Friday?' });
    const since = new Date(2026, 9, 5).getTime();
    expect((await h.service.listSince(since)).map((d) => d.id).sort()).toEqual([old.id, fresh.id].sort());
    await h.service.cancelWhere((d) => d.id === old.id);
    expect((await h.service.listSince(since)).map((d) => d.id)).toEqual([fresh.id]);
  });
});

describe('team move (crewly#1189)', () => {
  it('withdraws and reopens decisions without touching their Slack cards', async () => {
    const h = await harness();
    const d = await h.service.ask('crewly-orc', ticketAsk);
    const updatesBefore = h.slack.updates.length;
    expect(await h.service.setMovedStatus([d.id, 'D-missing'])).toBe(1);
    expect((await h.service.get(d.id))!.status).toBe('cancelled');
    expect(await h.service.setMovedStatus([d.id])).toBe(0); // already withdrawn
    expect(h.slack.updates).toHaveLength(updatesBefore);
    expect(await h.service.setMovedStatus([d.id], true)).toBe(1);
    expect(await h.service.get(d.id)).toMatchObject({ status: 'open' });
    // A decision the owner settled themselves is not reopened.
    await h.service.cancelWhere((x) => x.id === d.id, 'owner skipped');
    expect(await h.service.setMovedStatus([d.id], true)).toBe(0);
  });

  it('takes over decisions from a moved team with new ids, keeps the card, skips known cards', async () => {
    const h = await harness();
    const incoming = [
      { id: 'D-9', question: 'Ship?', options: [], defaultKey: 'wait', deadline: 'x', requestedBy: 's', asker: 's', status: 'open', card: { slackChannelId: 'C1', messageTs: '1.1', postedBy: 'crewly' }, createdAt: 'x', updatedAt: 'x' },
    ];
    expect(await h.service.importMoved(incoming)).toBe(1);
    expect(await h.service.importMoved(incoming)).toBe(0);
    const [only] = await h.service.list('all');
    expect(only!.id).not.toBe('D-9');
    expect(only).toMatchObject({ question: 'Ship?', card: { slackChannelId: 'C1', messageTs: '1.1' } });
  });
});

describe('ask + routing', () => {
  it('a ticket ask is posted by the ASSIGNEE bot in the ticket thread; the first ask creates the thread', async () => {
    const h = await harness();
    const d = await h.service.ask('crewly-orc', ticketAsk);
    expect(d.asker).toBe('dev-ann');
    expect(d.requestedBy).toBe('crewly-orc');
    expect(d.status).toBe('open');
    // root, then the card in its thread — both with Ann's token, none with the orc's
    expect(h.slack.sent).toHaveLength(2);
    expect(h.slack.sent.every((m) => m.botToken === 'xoxb-ann')).toBe(true);
    expect(h.slack.sent[0]).toMatchObject({ channelId: 'C-TEAM', text: '*APP-12 · Partner outreach email*' });
    expect(h.slack.sent[0].threadTs).toBeUndefined();
    expect(h.slack.sent[1]).toMatchObject({ channelId: 'C-TEAM', threadTs: '100.0001' });
    expect(hasActions(h.slack.sent[1].blocks)).toBe(true);
    expect(d.card).toEqual({ slackChannelId: 'C-TEAM', messageTs: '100.0002', threadTs: '100.0001', postedBy: 'dev-ann', ownBot: true, renderRev: DECISION_CONSTANTS.CARD_RENDER_REV });
    expect(await h.threads.get('/proj', 'APP-12')).toMatchObject({ slackChannelId: 'C-TEAM', threadTs: '100.0001' });
    expect(h.deps.markTicketAsked).toHaveBeenCalledWith(expect.objectContaining({ id: 'APP-12', asker: 'dev-ann' }), 'Send the draft to the 3 partners?', 'D-1');

    const second = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Use the short version of the draft?' });
    expect(h.slack.sent).toHaveLength(3);
    expect(h.slack.sent[2]).toMatchObject({ channelId: 'C-TEAM', threadTs: '100.0001' });
    expect(second.card?.threadTs).toBe('100.0001');
  });

  it('rejects a second Yes/No ask on the same ticket within 60 s that reads as an either/or, and accepts it after', async () => {
    const h = await harness();
    const yn = { ...ticketAsk, options: ['Yes', 'No'], default: 'No' };
    const first = await h.service.ask('dev-ann', { ...yn, question: '要我按这个把晚餐卡改掉吗？' });
    await expect(h.service.ask('dev-ann', { ...yn, question: '还是先按现在的版本试一周再看？' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining(first.id),
    });
    // an unrelated yes/no on the same ticket is fine
    await h.service.ask('dev-ann', { ...yn, question: 'Use the short version of the draft?' });
    // after the window the either/or is accepted
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.EITHER_OR_WINDOW_MS + 1000);
    await h.service.ask('dev-ann', { ...yn, question: '还是先按现在的版本试一周再看？', deadline: new Date(h.clock.now.getTime() + 3_600_000).toISOString() });
  });

  it('refuses a card about held work with the hold reason, and posts nothing (crewly#1369)', async () => {
    const holdRefusal = jest.fn(async (input: { text: string; context?: string; ticketId?: string }) =>
      /merge/i.test(input.text) ? 'CREW-257 is on hold (PR #1138): "do not merge". The only allowed action is to close the PR and remove the worktree.' : null,
    );
    const h = await harness({ holdRefusal });
    await expect(h.service.ask('dev-ann', { ...ticketAsk, question: 'Merge the Gmail approve-then-send change (PR #1138)?', options: ['Yes, merge', 'Not now'], default: 'Not now', context: { runtimeChanges: 'adds a Gmail poller' } })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('"do not merge"'),
    });
    expect(holdRefusal).toHaveBeenCalledWith({ text: expect.stringContaining('#1138'), context: 'Partner outreach email', ticketId: 'APP-12' });
    expect(h.slack.sent).toHaveLength(0);
    // A close card passes the check.
    const close = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Close the unused Gmail change (PR #1138)?', options: ['Yes, close it', 'Not now'], default: 'Not now' });
    expect(close.status).toBe('open');
  });

  it('a short ticket question gets the ticket title in front of it; a self-explaining one is left alone', async () => {
    const h = await harness();
    const short = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Ship it Monday?' });
    expect(short.question).toBe('Partner outreach email — Ship it Monday?');
    const long = await h.service.ask('dev-ann', { ...ticketAsk, ticket: 'APP-13', question: 'Send the draft to the 3 partners on Monday?' });
    expect(long.question).toBe('Send the draft to the 3 partners on Monday?');
  });

  it('one open card per ticket: a newer card withdraws the older one (TKT-357: 11 cards in 105 min)', async () => {
    const h = await harness();
    const first = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Send the draft to the 3 partners on Monday?' });
    h.clock.now = new Date(h.clock.now.getTime() + 10 * 60_000);
    const second = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Use the long or the short partner email?', options: ['Long', 'Short'], default: 'Short' });
    expect(await h.service.get(first.id)).toMatchObject({ status: 'cancelled', closedReason: `superseded by ${second.id}` });
    expect(await h.service.get(second.id)).toMatchObject({ status: 'open' });
    // Another ticket's card is untouched.
    const other = await h.service.ask('dev-ann', { ...ticketAsk, ticket: 'APP-13', question: 'Ship the release notes on Friday?' });
    expect(await h.service.get(second.id)).toMatchObject({ status: 'open' });
    expect(await h.service.get(other.id)).toMatchObject({ status: 'open' });
  });

  it('cards asked together (one reply) stay side by side', async () => {
    const h = await harness();
    const a = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Send the draft to the 3 partners on Monday?' });
    const b = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Use the long or the short partner email?', options: ['Long', 'Short'], default: 'Short' });
    expect(await h.service.get(a.id)).toMatchObject({ status: 'open' });
    expect(await h.service.get(b.id)).toMatchObject({ status: 'open' });
  });

  it('one multiple-choice card with 4 options is posted with one button per option and records the chosen label', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', { ...ticketAsk, options: ['Change now', 'Try a week', 'Drop it', 'Ask the team'], default: 'wait' });
    expect(d.options.map((o) => o.key)).toEqual(['a', 'b', 'c', 'd']);
    const card = h.slack.sent[h.slack.sent.length - 1];
    const actions = (card.blocks as unknown as Array<{ type: string; elements: Array<{ action_id: string }> }>).find((b) => b.type === 'actions')!;
    expect(actions.elements.filter((e) => e.action_id.startsWith('decision:') && /:[a-d]$/.test(e.action_id))).toHaveLength(4);
    await h.service.handleInteraction(click(d, 'b'));
    const settled = await h.service.get(d.id);
    expect(settled).toMatchObject({ status: 'resolved', chosenKey: 'b' });
    expect(h.delivered[0].text).toContain('The owner chose "Try a week"');
  });

  it('rejects a vague ask with a 400 and stores nothing', async () => {
    const h = await harness();
    await expect(h.service.ask('dev-ann', { ...ticketAsk, question: 'thoughts?' })).rejects.toMatchObject({ status: 400 });
    expect(await h.service.list('all')).toEqual([]);
  });

  it('a non-ticket ask goes to the work destination, else the team channel top level', async () => {
    const withWork = await harness({ workDestination: async () => ({ slackChannelId: 'C-OWNERTHREAD', threadTs: '50.5' }) });
    const a = await withWork.service.ask('dev-ann', { question: 'Use the blue logo on the site?', options: ['Blue', 'Green'], default: 'Blue' });
    expect(a.card).toMatchObject({ slackChannelId: 'C-OWNERTHREAD', threadTs: '50.5' });
    const none = await harness({ workDestination: async () => null });
    const b = await none.service.ask('dev-ann', { question: 'Use the blue logo on the site?', options: ['Blue', 'Green'], default: 'Blue' });
    expect(b.card?.slackChannelId).toBe('C-TEAM');
    expect(b.card?.threadTs).toBeUndefined();
    expect(none.slack.sent).toHaveLength(1);
  });

  it('own-bot failure falls back to the shared bot with the name', async () => {
    const h = await harness();
    h.slack.failTokens.add('xoxb-ann');
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(d.card?.ownBot).toBe(false);
    expect(d.card?.postedBy).toBe('crewly');
    expect(h.slack.sent.every((m) => !m.botToken && m.username === 'Ann')).toBe(true);
  });

  it('posts one card when a tick comes while Slack is still taking the first post, and draws the answer on it', async () => {
    const h = await harness();
    let letThrough: () => void = () => undefined;
    const held = new Promise<void>((r) => (letThrough = r));
    const send = h.slack.sendMessage.bind(h.slack);
    h.slack.sendMessage = async (m) => {
      await held;
      return send(m);
    };
    const cards = () => h.slack.sent.filter((m) => m.blocks);
    const asking = h.service.ask('dev-ann', ticketAsk);
    for (let i = 0; i < 50 && (await h.deps.store.list(() => true)).length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    const ticking = h.service.tick();
    await new Promise((r) => setTimeout(r, 30));
    letThrough();
    const d = await asking;
    await ticking;
    expect(cards()).toHaveLength(1);
    // A caller still holding the decision from before the post gets the card, not another post.
    expect((await h.service.postCard({ ...d, card: undefined })).card).toEqual(d.card);
    expect(cards()).toHaveLength(1);
    await h.service.handleInteraction(click(d, 'a'));
    expect(h.slack.updates[h.slack.updates.length - 1].ts).toBe(d.card!.messageTs);
  });

  it('a permanent Slack error stops the retries after a bounded number of attempts, marks the card failed and logs one warn', async () => {
    const logger = quiet();
    const h = await harness({ logger });
    h.slack.failAll = true;
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(d.postAttempts).toBe(1);
    expect(d.postFailed).toBeUndefined();
    let calls = h.slack.attempts;
    for (let i = 0; i < 12; i += 1) {
      h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.POST_RETRY_MAX_MS);
      await h.service.tick();
    }
    const after = await h.service.get(d.id);
    expect(after?.postFailed).toBe(true);
    expect(after?.postError).toBe('channel_not_found');
    expect(after?.status).toBe('open');
    expect(after?.postAttempts).toBe(DECISION_CONSTANTS.POST_PERMANENT_MAX_ATTEMPTS);
    // ask + 2 retries; the other ticks sent nothing
    calls = h.slack.attempts - calls;
    expect(h.slack.attempts).toBeLessThanOrEqual(DECISION_CONSTANTS.POST_PERMANENT_MAX_ATTEMPTS * 2); // own bot, then shared bot, per attempt
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('a card stuck before the attempt counter existed is given up after fewer further tries', async () => {
    const h = await harness();
    h.slack.failAll = true;
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.deps.store.update(d.id, () => ({ postAttempts: undefined }));
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.POST_RETRY_MAX_MS);
    await h.service.tick();
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.POST_RETRY_MAX_MS);
    await h.service.tick();
    expect((await h.service.get(d.id))?.postFailed).toBe(true);
  });

  it('a transient Slack error keeps retrying with a growing wait and is never marked failed', async () => {
    const logger = quiet();
    const h = await harness({ logger });
    h.slack.failAll = true;
    h.slack.failCode = 'ratelimited';
    const d = await h.service.ask('dev-ann', ticketAsk);
    for (let i = 0; i < 8; i += 1) {
      h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.POST_RETRY_MAX_MS);
      await h.service.tick();
    }
    const stuck = await h.service.get(d.id);
    expect(stuck?.postFailed).toBeUndefined();
    expect(stuck?.postAttempts).toBe(9);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('a transient Slack error waits longer after each failure and posts once Slack recovers', async () => {
    const fresh = await harness();
    fresh.slack.failAll = true;
    fresh.slack.failCode = 'ratelimited';
    const e = await fresh.service.ask('dev-ann', ticketAsk);
    fresh.clock.now = new Date(fresh.clock.now.getTime() + DECISION_CONSTANTS.POST_RETRY_MS);
    await fresh.service.tick();
    const before = fresh.slack.attempts;
    fresh.clock.now = new Date(fresh.clock.now.getTime() + DECISION_CONSTANTS.POST_RETRY_MS);
    await fresh.service.tick();
    expect(fresh.slack.attempts).toBe(before);
    fresh.slack.failAll = false;
    fresh.clock.now = new Date(fresh.clock.now.getTime() + DECISION_CONSTANTS.POST_RETRY_MS);
    await fresh.service.tick();
    expect((await fresh.service.get(e.id))?.card).toBeDefined();
  });

  it('a card that cannot be posted keeps postError and is retried on the tick', async () => {
    const h = await harness();
    h.slack.failAll = true;
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(d.card).toBeUndefined();
    expect(d.postError).toBe('channel_not_found');
    h.slack.failAll = false;
    // Not retried on every tick — only after POST_RETRY_MS.
    expect(await h.service.tick()).toEqual([]);
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.POST_RETRY_MS);
    expect(await h.service.tick()).toEqual([d.id]);
    const after = await h.service.get(d.id);
    expect(after?.card).toBeDefined();
    expect(after?.postError).toBeUndefined();
  });

  it("an asker with no team channel (the orc) asks in the owner's DM with its own bot (D-665/D-733)", async () => {
    const plain = { question: 'Start Sam and re-run the release?', options: ['Yes, start Sam', 'Not now'], default: 'Not now' };
    const h = await harness({ ownerDmOf: async (identity) => (identity.botToken === 'xoxb-orc' ? 'D-OWNER-DM' : null) });
    const d = await h.service.ask('crewly-orc', plain);
    expect(d.postError).toBeUndefined();
    expect(d.card).toMatchObject({ slackChannelId: 'D-OWNER-DM' });
    expect(h.slack.sent[0]).toMatchObject({ channelId: 'D-OWNER-DM', botToken: 'xoxb-orc' });

    const none = await harness();
    const waiting = await none.service.ask('crewly-orc', plain);
    expect(waiting.card).toBeUndefined();
    expect(waiting.postError).toMatch(/no team channel, no owner DM/);
  });

  it('a card first posted after its earlier posts failed gets its original window again, not an instant default', async () => {
    const h = await harness();
    h.slack.failAll = true;
    const d = await h.service.ask('dev-ann', { ...ticketAsk, deadline: new Date(h.clock.now.getTime() + 2 * HOUR) });
    expect(d.postError).toBeDefined();
    h.slack.failAll = false;
    h.clock.now = new Date(h.clock.now.getTime() + 5 * HOUR);
    expect(await h.service.tick()).toEqual([d.id]);
    const posted = await h.service.get(d.id);
    expect(posted?.card).toBeDefined();
    expect(Date.parse(posted!.deadline)).toBe(h.clock.now.getTime() + 2 * HOUR);
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.TICK_MS);
    await h.service.tick();
    expect((await h.service.get(d.id))?.status).toBe('open');
  });

  it('a card posted on its first try keeps its deadline', async () => {
    const h = await harness();
    const deadline = new Date(h.clock.now.getTime() + 2 * HOUR);
    const d = await h.service.ask('dev-ann', { ...ticketAsk, deadline });
    expect(d.deadline).toBe(deadline.toISOString());
  });

  it('Slack not connected → postError', async () => {
    const h = await harness();
    h.slack.connected = false;
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(d.postError).toBe('Slack is not connected');
  });
});

describe('prompt reference (2026-10-02)', () => {
  it('is recorded only when the decision note reached the asker', async () => {
    AgentPromptReferenceService.resetInstance();
    const h = await harness({ deliverToAgent: async () => false });
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.handleInteraction(click(d, 'a'));
    expect(AgentPromptReferenceService.getInstance().get('dev-ann')).toBeUndefined();
  });
});

describe('an answer the asker cannot take now (crewly#1015 §9)', () => {
  it('is queued for the asker instead of only logged', async () => {
    const queued: Array<[string, string]> = [];
    const h = await harness({ deliverToAgent: async () => false, queueForAgent: (s, t) => (queued.push([s, t]), true) });
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.handleInteraction(click(d, 'a'));
    expect(queued).toHaveLength(1);
    expect(queued[0][0]).toBe('dev-ann');
    expect(queued[0][1]).toMatch(/^\[DECISION D-1\] The owner chose "Send Monday"/);
  });

  it('the owner\'s answer carries owner queue priority and the card thread, whether delivered or held (2026-10-05, D-270)', async () => {
    const metas: unknown[] = [];
    const h = await harness({
      deliverToAgent: async (session, text) => (metas.push(['deliver', currentQueueMeta(session, text) ?? null]), false),
      queueForAgent: (session, text) => (metas.push(['queue', currentQueueMeta(session, text) ?? null]), true),
    });
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.handleInteraction(click(d, 'a'));
    const expected = { owner: true, ref: `decision:${d.id}`, where: { slackChannelId: d.card!.slackChannelId, threadTs: d.card!.threadTs ?? d.card!.messageTs } };
    expect(metas).toEqual([
      ['deliver', expected],
      ['queue', expected],
    ]);
  });

  it('a note the owner did not write (deadline default) has no owner priority', async () => {
    const metas: unknown[] = [];
    const h = await harness({ deliverToAgent: async (session, text) => (metas.push(currentQueueMeta(session, text) ?? null), true) });
    const d = await h.service.ask('dev-ann', ticketAsk);
    await (h.service as unknown as { tellAsker: (d: OwnerDecision, t: string) => Promise<void> }).tellAsker(d, 'system note');
    expect(metas).toEqual([null]);
  });

  it('is not queued when it was delivered', async () => {
    const queueForAgent = jest.fn(() => true);
    const h = await harness({ queueForAgent });
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.handleInteraction(click(d, 'a'));
    expect(queueForAgent).not.toHaveBeenCalled();
  });
});

describe('button clicks', () => {
  it('resolves: card updated in place with the posting bot token, ticket logged, asker told, watchdog closed', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    const out = await h.service.handleInteraction(click(d, 'a'));
    expect(out).toMatchObject({ handled: true, reason: 'resolved' });
    expect(out.decision).toMatchObject({ status: 'resolved', chosenKey: 'a', answeredBy: OWNER, answeredVia: 'button' });
    expect(h.slack.updates).toHaveLength(1);
    const u = h.slack.updates[0];
    expect(u).toMatchObject({ channelId: 'C-TEAM', ts: d.card!.messageTs, botToken: 'xoxb-ann' });
    expect(hasActions(u.blocks)).toBe(false);
    expect(JSON.stringify(u.blocks)).toContain('✔ Steve chose *Send Monday* · 10:00');
    expect(h.logged).toEqual([{ ticket: 'APP-12', line: 'owner decision D-1: Send Monday (button)', clear: true }]);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].session).toBe('dev-ann');
    expect(h.delivered[0].text).toMatch(/^\[DECISION D-1\] The owner chose "Send Monday" for: "Send the draft to the 3 partners\?" \(ticket APP-12\)\. Act on it now\./);
    // A command naming the decision, never a raw thread key (2026-10-02).
    expect(h.delivered[0].text).toContain('run: reply --decision D-1 "<your message>"');
    expect(h.delivered[0].text).not.toContain('--thread');
    expect(AgentPromptReferenceService.getInstance().get('dev-ann')).toEqual(expect.objectContaining({ reference: { decisionId: 'D-1' }, marker: '[DECISION D-1]' }));
    expect(h.watchdog).toEqual([['dev-ann', 'C-TEAM', '100.0001']]);

    // a second click is ignored
    const again = await h.service.handleInteraction(click(d, 'b'));
    expect(again).toMatchObject({ handled: false, reason: 'already resolved' });
    expect(h.delivered).toHaveLength(1);
    // …and the card is redrawn as settled (Cloud may have shown "⏳ received" on it).
    expect(h.slack.updates).toHaveLength(2);
    expect(h.slack.updates[1]).toMatchObject({ channelId: 'C-TEAM', ts: d.card!.messageTs });
    expect(hasActions(h.slack.updates[1].blocks)).toBe(false);
  });

  it('writes asked and resolved lines to the activity log with the actor (crewly#881)', async () => {
    const recorded: Array<Record<string, unknown>> = [];
    const h = await harness({ recordActivity: (e) => void recorded.push(e as unknown as Record<string, unknown>) });
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ action: 'decision.asked', actor: { type: 'agent', id: 'dev-ann' }, target: { type: 'decision', id: d.id }, after: { status: 'open', asker: 'dev-ann', teamId: 'team-a' } });
    await h.service.handleInteraction(click(d, 'a'));
    expect(recorded).toHaveLength(2);
    expect(recorded[1]).toMatchObject({ action: 'decision.resolved', actor: { type: 'owner', id: OWNER, via: 'button' }, target: { type: 'decision', id: d.id }, note: 'Send Monday', after: { status: 'resolved', chosenKey: 'a', answeredVia: 'button' } });
    // A log that throws never breaks the decision.
    const h2 = await harness({ recordActivity: () => { throw new Error('disk full'); } });
    const d2 = await h2.service.ask('dev-ann', ticketAsk);
    expect(await h2.service.handleInteraction(click(d2, 'a'))).toMatchObject({ handled: true, reason: 'resolved' });
  });

  it('keeps needs-owner while another decision on the ticket is open', async () => {
    const h = await harness();
    const d1 = await h.service.ask('dev-ann', ticketAsk);
    await h.service.ask('dev-ann', { ...ticketAsk, question: 'Use the short version of the draft?' });
    await h.service.handleInteraction(click(d1, 'a'));
    expect(h.logged[0].clear).toBe(false);
  });

  it('ignores non-owners, other instances, wrong messages, foreign actions', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(await h.service.handleInteraction(click(d, 'a', { user: { id: 'U-STRANGER' } }))).toMatchObject({ handled: false, reason: 'not the owner' });
    // The rejected click redraws the still-open card (buttons back).
    expect(h.slack.updates).toHaveLength(1);
    expect(hasActions(h.slack.updates[0].blocks)).toBe(true);
    expect((await h.service.handleInteraction(click(d, 'a', {}, { d: d.id, o: 'a', i: 'inst-2' }))).reason).toMatch(/instance inst-2/);
    expect(await h.service.handleInteraction(click(d, 'a', { container: { channel_id: 'C-TEAM', message_ts: '999.9' } }))).toMatchObject({ handled: false, reason: 'click is not on the stored card' });
    expect(await h.service.handleInteraction({ actions: [{ action_id: 'content_approval_approve', value: 'x' }] })).toMatchObject({ handled: false });
    // A signal digest button (#987) shares the `decision:` prefix but is not a decision.
    expect(
      await h.service.handleInteraction({
        actions: [{ action_id: 'decision:signal:1:do', value: JSON.stringify({ s: 'SD-1', n: 1, o: 'do', i: 'inst-1' }) }],
        container: { channel_id: 'C-TEAM', message_ts: '1.0' },
        user: { id: 'U-OWNER' },
      }),
    ).toMatchObject({ handled: false, reason: 'unreadable button value' });
    expect(await h.service.handleInteraction(click(d, 'a', {}, { d: 'D-99', o: 'a', i: 'inst-1' }))).toMatchObject({ handled: false, reason: 'unknown decision D-99' });
    expect(h.delivered).toHaveLength(0);
    expect((await h.service.get(d.id))?.status).toBe('open');
  });

  it('Remind me tomorrow: remindAt 09:00 tomorrow, deadline ≥ remindAt + 24h, card refreshed with buttons', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    const out = await h.service.handleInteraction(click(d, 'remind'));
    expect(out).toMatchObject({ handled: true, reason: 'snoozed' });
    const s = out.decision!;
    expect(new Date(s.remindAt!)).toEqual(new Date(2026, 9, 2, 9, 0, 0));
    expect(Date.parse(s.deadline)).toBeGreaterThanOrEqual(Date.parse(s.remindAt!) + DECISION_CONSTANTS.REMIND_GRACE_MS);
    expect(h.slack.updates).toHaveLength(1);
    expect(hasActions(h.slack.updates[0].blocks)).toBe(true);
    expect(JSON.stringify(h.slack.updates[0].blocks)).toContain('Reminding you tomorrow 09:00');
    expect(h.delivered).toHaveLength(0);
    expect(h.logged[0]).toMatchObject({ line: 'owner decision D-1: remind tomorrow (button)', clear: false });
  });
});

describe('an install with no known Slack owner', () => {
  const hints = (h: Harness) => h.slack.sent.filter((m) => m.text === DECISION_CONSTANTS.NO_OWNER_HINT);
  const nobody = { isOwner: () => false, ownerConfigured: () => false };

  it('says why in the card thread, once, however often the card is used', async () => {
    const h = await harness(nobody);
    const d = await h.service.ask('dev-ann', ticketAsk);
    const first = await h.service.handleInteraction(click(d, 'a'));
    await h.service.handleInteraction(click(d, 'b'));
    await h.service.handleReaction({ user: 'U_ANY', reaction: 'white_check_mark', item: { channel: d.card!.slackChannelId, ts: d.card!.messageTs } });
    await h.service.handleThreadReply({ channelId: d.card!.slackChannelId, threadTs: d.card!.messageTs, ts: '300.1', userId: 'U_ANY', text: 'a' });

    expect(first).toMatchObject({ handled: false, reason: 'not the owner' });
    expect(hints(h)).toEqual([expect.objectContaining({ channelId: d.card!.slackChannelId, threadTs: d.card!.threadTs ?? d.card!.messageTs })]);
    expect(h.delivered).toHaveLength(0);
  });

  it('also says it for a first use that is a thread reply', async () => {
    const h = await harness(nobody);
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.handleThreadReply({ channelId: d.card!.slackChannelId, threadTs: d.card!.messageTs, ts: '300.1', userId: 'U_ANY', text: 'a' });
    expect(hints(h)).toHaveLength(1);
  });

  it('says nothing when an owner is configured and someone else clicks', async () => {
    const h = await harness({ ownerConfigured: () => true });
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.handleInteraction(click(d, 'a', { user: { id: 'U_OTHER', name: 'iris' } }));
    expect(hints(h)).toHaveLength(0);
  });
});

describe('reactions', () => {
  it('✅ = default, ❌ = the no option, ⏰ = remind; others and non-owners ignored', async () => {
    const h = await harness();
    const opts = { question: 'Publish the post this afternoon?', options: ['Publish', 'No'], default: 'Publish' };
    const a = await h.service.ask('dev-ann', opts);
    const b = await h.service.ask('dev-ann', opts);
    const c = await h.service.ask('dev-ann', opts);
    const r = (d: OwnerDecision, reaction: string, user = OWNER) => h.service.handleReaction({ user, reaction, item: { channel: d.card!.slackChannelId, ts: d.card!.messageTs } });
    expect(await r(a, 'white_check_mark', 'U-X')).toMatchObject({ handled: false, reason: 'not the owner' });
    expect(await r(a, 'tada')).toMatchObject({ handled: false });
    expect((await r(a, 'white_check_mark')).decision).toMatchObject({ status: 'resolved', chosenKey: 'a', answeredVia: 'reaction' });
    expect((await r(b, 'x')).decision).toMatchObject({ status: 'resolved', chosenKey: 'b' });
    expect((await r(c, 'alarm_clock')).reason).toBe('snoozed');
    expect(await h.service.handleReaction({ user: OWNER, reaction: 'x', item: { channel: 'C-TEAM', ts: '1.1' } })).toMatchObject({ handled: false, reason: 'not a decision card' });
  });
});

describe('thread replies', () => {
  it('a reply that settles the card and says more is forwarded whole, as a task (review item 5)', async () => {
    const h = await harness();
    const reply = (ts: string, text: string) => h.service.handleThreadReply({ channelId: 'C-TEAM', threadTs: '100.0001', ts, text, userId: OWNER });
    const note = () => h.delivered[h.delivered.length - 1].text;

    await h.service.ask('dev-ann', ticketAsk);
    expect((await reply('300.1', 'Hold')).decision).toMatchObject({ chosenKey: 'b' });
    expect(note()).not.toContain("The owner's full message");

    await h.service.ask('dev-ann', { ...ticketAsk, question: 'Send the second draft?' });
    expect((await reply('300.2', 'go with Hold')).decision).toMatchObject({ chosenKey: 'b', ownerWords: 'go with Hold' });
    expect(note()).toContain(`The owner's full message: "go with Hold" — do anything it asks beyond the choice, and answer any question in it.`);

    await h.service.ask('dev-ann', { ...ticketAsk, question: 'Send the third draft?' });
    const out = await reply('300.3', 'Hold, and cc Anna on the thread — can you also check the legal date?');
    expect(out.decision).toMatchObject({ status: 'resolved', answerText: 'Hold, and cc Anna on the thread — can you also check the legal date?' });
    expect(note()).toContain('is a task from the owner too: do it, and answer it in the card');
  });

  it('a question back from the owner keeps the card open and goes to the asker to answer (2026-12-20, D-503)', async () => {
    const h = await harness();
    const reply = (ts: string, text: string) => h.service.handleThreadReply({ channelId: 'C-TEAM', threadTs: '100.0001', ts, text, userId: OWNER });
    const d = await h.service.ask('dev-ann', ticketAsk);

    const out = await reply('300.1', '这是决定要做什么需要开账号？');
    expect(out).toMatchObject({ handled: true, reason: 'the owner asked back; the card stays open' });
    expect((await h.service.list('open')).map((x) => x.id)).toContain(d.id);
    const note = h.delivered[h.delivered.length - 1];
    expect(note.session).toBe('dev-ann');
    expect(note.text).toContain(`[DECISION ${d.id}] The owner replied under your question`);
    expect(note.text).toContain('这是决定要做什么需要开账号？');
    expect(note.text).toContain('the card stays open');
    expect(note.text).toContain(`reply --decision ${d.id}`);

    // The card is still answerable afterwards.
    expect((await reply('300.2', 'Hold')).decision).toMatchObject({ status: 'resolved', chosenKey: 'b' });
  });

  it('one run per Slack message: the decision listener and the room router share it (specs/2026-10-03-one-responder-per-message.md §3)', async () => {
    const h = await harness();
    await h.service.ask('dev-ann', ticketAsk);
    const m = { channelId: 'C-TEAM', threadTs: '100.0001', ts: '300.5', text: 'go with Hold', userId: OWNER };
    const before = h.delivered.length;
    // The router's copy may carry file references the bridge appended.
    const [listener, router] = await Promise.all([
      h.service.handleThreadReply(m),
      h.service.threadReplyOutcome({ ...m, text: `${m.text}\n[attached: notes.txt]` }),
    ]);
    expect(router).toBe(listener);
    expect(listener).toMatchObject({ handled: true, reason: 'resolved', decision: { asker: 'dev-ann' } });
    expect(h.delivered.length - before).toBe(1);
    // A later call for the same message is the same run, not "already settled".
    expect(await h.service.handleThreadReply(m)).toBe(listener);
  });

  it('"go with Hold", "yes", free text; agents and top-level messages ignored', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    const reply = (text: string, extra: Record<string, unknown> = {}) =>
      h.service.handleThreadReply({ channelId: 'C-TEAM', threadTs: '100.0001', ts: '300.1', text, userId: OWNER, ...extra });
    expect(await reply('go with Hold', { authorAgentSession: 'dev-bob' })).toMatchObject({ handled: false, reason: 'written by an agent' });
    expect(await h.service.handleThreadReply({ channelId: 'C-TEAM', ts: '300.1', text: 'Hold', userId: OWNER })).toMatchObject({ handled: false });
    expect((await reply('go with Hold')).decision).toMatchObject({ status: 'resolved', chosenKey: 'b', answeredVia: 'reply' });
    expect(await reply('yes')).toMatchObject({ handled: false, reason: 'no open card in this thread' });

    const d2 = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Use the short version of the draft?' });
    expect((await reply('yes')).decision).toMatchObject({ id: d2.id, chosenKey: 'b' });

    const d3 = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Add the pricing table to the draft?' });
    const out = await reply('only to two of them, skip Acme');
    expect(out.decision).toMatchObject({ id: d3.id, status: 'resolved', answerText: 'only to two of them, skip Acme' });
    expect(h.delivered[h.delivered.length - 1].text).toContain('The owner answered in words');
    expect(JSON.stringify(h.slack.updates[h.slack.updates.length - 1].blocks)).toContain('answered: “only to two of them, skip Acme”');
    expect(d.id).toBe('D-1');
  });
});

describe('thread answers: voice notes, files, DM threads (specs/2026-10-02-decision-card-thread-answers.md §1)', () => {
  const handled: OwnerDecision[] = [];
  beforeEach(() => {
    handled.length = 0;
    DecisionService.registerKindHandler('reply_question', {
      onSettled: async (d, fallback) => {
        handled.push(d);
        return d.status === 'cancelled' ? null : (fallback ?? null);
      },
    });
  });
  afterEach(() => DecisionService.registerKindHandler('reply_question', null));

  // D-51 / D-52: the orc asked twice in the owner's DM thread.
  const d52 = {
    kind: 'reply_question' as const,
    asker: 'crewly-orc',
    question: '关于在 CE 团队下加一个 codex agent 这件事——你看这样安排行不行？',
    options: [
      { key: 'a', label: 'Yes' },
      { key: 'b', label: 'No' },
      { key: 'c', label: 'Reply in thread', detail: "you'll answer in words in this thread" },
    ],
    defaultKey: 'wait',
    yesKey: 'a',
    title: 'TKT-032 · crewly-orc asks',
    place: { slackChannelId: 'D0C381XPD3L', threadTs: '1790392986.498639' },
  };
  const voice = (extra: Record<string, unknown> = {}) => ({
    channelId: 'D0C381XPD3L',
    threadTs: '1790392986.498639',
    ts: '300.5',
    text: '',
    userId: OWNER,
    files: [{ id: 'F1', name: 'Audio Clip.m4a', mimetype: 'audio/mp4', filetype: 'm4a', size: 1, url_private: 'u', url_private_download: 'u', permalink: 'https://slack.com/files/F1' }],
    ...extra,
  });

  it('D-51 / D-52: the same question asked again in the thread while its card is open reuses that card', async () => {
    const h = await harness();
    const d51 = await h.service.askPrebuilt({ ...d52, question: '上次说的在 CE 团队下加一个 Codex agent，你看这样安排行不行？', requestRef: { requestId: 'r', itemId: 'q-1' }, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    const posted = h.slack.sent.length;
    const again = await h.service.askPrebuilt({ ...d52, requestRef: { requestId: 'r', itemId: 'q-2' }, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    expect(again.id).toBe(d51.id);
    expect(again.reused).toBe(true);
    expect(h.slack.sent).toHaveLength(posted);
    expect((await h.service.list('all')).map((d) => d.id)).toEqual([d51.id]);
  });
  it('a newer question card for the same ticket withdraws the older one; siblings made together stay', async () => {
    const h = await harness();
    const deadline = new Date(h.clock.now.getTime() + 26 * HOUR);
    const q1 = await h.service.askPrebuilt({ ...d52, question: '周报要不要改成每周一早上发？', requestRef: { requestId: 'r', itemId: 'q-1' }, deadline });
    const sibling = await h.service.askPrebuilt({ ...d52, question: '周报要不要抄送给销售团队吗？', requestRef: { requestId: 'r', itemId: 'q-2' }, deadline });
    expect(await h.service.get(q1.id)).toMatchObject({ status: 'open' });
    h.clock.now = new Date(h.clock.now.getTime() + 20 * 60_000);
    const later = await h.service.askPrebuilt({ ...d52, question: '封面用 F2c 还是 F3 这个版本好？', requestRef: { requestId: 'r', itemId: 'q-3' }, deadline });
    expect(await h.service.get(q1.id)).toMatchObject({ status: 'cancelled', closedReason: `superseded by ${later.id}` });
    expect(await h.service.get(sibling.id)).toMatchObject({ status: 'cancelled' });
    expect(await h.service.get(later.id)).toMatchObject({ status: 'open' });
    const otherTicket = await h.service.askPrebuilt({ ...d52, question: '另一个工单的问题是不是这样处理？', requestRef: { requestId: 'other', itemId: 'q-9' }, deadline });
    expect(await h.service.get(later.id)).toMatchObject({ status: 'open' });
    expect(await h.service.get(otherTicket.id)).toMatchObject({ status: 'open' });
  });
  it('a voice message with no text answers the NEWEST open card "in thread"; the other stays open and its asker hears about the file in the same note', async () => {
    const h = await harness();
    const d51 = await h.service.askPrebuilt({ ...d52, question: '周报要不要改成每周一早上发？', requestRef: { requestId: 'r', itemId: 'q-1' }, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    const d = await h.service.askPrebuilt({ ...d52, requestRef: { requestId: 'r', itemId: 'q-2' }, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    const out = await h.service.handleThreadReply(voice());
    expect(out).toMatchObject({ handled: true, reason: 'resolved' });
    expect(await h.service.get(d.id)).toMatchObject({ status: 'resolved', answeredVia: 'thread', answeredBy: OWNER, answerFiles: [{ name: 'Audio Clip.m4a', mimetype: 'audio/mp4', permalink: 'https://slack.com/files/F1' }] });
    expect(await h.service.get(d51.id)).toMatchObject({ status: 'open' });
    expect((await h.service.get(d51.id))?.ownerRepliedAt).toBeDefined();
    expect(handled.map((x) => x.status)).toEqual(['resolved']);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].text).toContain(`[DECISION ${d51.id}] The owner posted a voice message in the thread`);
    expect(h.delivered[0].text).toContain(`ask-owner --cancel ${d51.id}`);
    expect(h.delivered[0].session).toBe('crewly-orc');
    expect(h.delivered[0].text).toContain(`[DECISION ${d.id}] The owner answered`);
    expect(h.delivered[0].text).toContain("in the card's thread with a voice message (no text)");
    expect(h.delivered[0].text).toContain('Audio Clip.m4a (audio/mp4) https://slack.com/files/F1');
    expect(h.delivered[0].text).toContain('transcribe-audio');
    const last = h.slack.updates.at(-1)!;
    expect(hasActions(last.blocks)).toBe(false);
    expect(JSON.stringify(last.blocks)).toContain('Answered in thread');
    // The watchdog entry the orc owed in that thread is closed.
    expect(h.watchdog.at(-1)).toEqual(['crewly-orc', 'D0C381XPD3L', '1790392986.498639']);
    // Nothing was posted in the thread.
    expect(h.slack.sent).toHaveLength(2);
  });

  it("Slack's transcript of the clip is passed on as the answer", async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...d52, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    const files = [{ ...voice().files[0], transcription: { status: 'complete', preview: { content: '不用加了，Nova 就是 codex agent' } } }];
    await h.service.handleThreadReply(voice({ files }));
    expect(await h.service.get(d.id)).toMatchObject({ status: 'resolved', answeredVia: 'thread', answerText: '不用加了，Nova 就是 codex agent' });
    expect(h.delivered[0].text).toContain(`Slack's transcript: "不用加了，Nova 就是 codex agent"`);
    expect(h.delivered[0].text).not.toContain('transcribe-audio');
  });

  it('an image or other file with no text answers too', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...d52, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    await h.service.handleThreadReply(voice({ files: [{ ...voice().files[0], name: 'plan.png', mimetype: 'image/png' }] }));
    expect(await h.service.get(d.id)).toMatchObject({ status: 'resolved', answeredVia: 'thread' });
    expect(h.delivered[0].text).toContain('with an image (no text)');
  });

  it('text in a DM thread goes through the free-text path; files with it reach the asker', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...d52, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    const out = await h.service.handleThreadReply(voice({ text: '先不加，看这张图', files: [{ ...voice().files[0], name: 'team.png', mimetype: 'image/png' }] }));
    expect(out.decision).toMatchObject({ id: d.id, status: 'resolved', answeredVia: 'reply', answerText: '先不加，看这张图', answerFiles: [{ name: 'team.png' }] });
    expect(h.delivered[0].text).toContain('The owner answered in words');
    expect(h.delivered[0].text).toContain('Files: team.png (image/png)');
    expect(await h.service.handleThreadReply(voice({ text: 'yes', ts: '300.9' }))).toMatchObject({ handled: false, reason: 'no open card in this thread' });
  });

  it('only messages after the card count; agents, others and empty messages do not', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...d52, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    // Card ts is 100.0001: a voice note from before it is not an answer.
    expect(await h.service.handleThreadReply(voice({ ts: '99.9' }))).toMatchObject({ handled: false, reason: 'no open card in this thread' });
    expect(await h.service.handleThreadReply(voice({ userId: 'U-OTHER' }))).toMatchObject({ handled: false, reason: 'not the owner' });
    expect(await h.service.handleThreadReply(voice({ authorAgentSession: 'dev-bob' }))).toMatchObject({ handled: false, reason: 'written by an agent' });
    expect(await h.service.handleThreadReply(voice({ files: [] }))).toMatchObject({ handled: false, reason: 'empty reply' });
    // …but the owner touched the thread: no "still waiting" reminder later.
    expect((await h.service.get(d.id))?.ownerRepliedAt).toBeDefined();
    expect((await h.service.get(d.id))?.status).toBe('open');
  });

  it('a file does not answer a system decision or a held browser action', async () => {
    const h = await harness({ ownerDmOf: async () => 'D0C381XPD3L' });
    const sys = await h.service.askSystem({
      kind: 'runtime_terms',
      system: { key: 'agy', defaultIsDecline: true },
      title: 'Terms',
      question: 'Accept the Antigravity terms for this machine?',
      options: ['Agree', "Don't agree"],
      default: "Don't agree",
      deadline: new Date(h.clock.now.getTime() + 24 * HOUR),
    });
    const out = await h.service.handleThreadReply(voice({ threadTs: sys.card!.messageTs }));
    expect(out).toMatchObject({ handled: false });
    expect((await h.service.get(sys.id))?.status).toBe('open');
  });
});

describe('file replies in a thread with several cards (PR #957 review)', () => {
  const handled: OwnerDecision[] = [];
  beforeEach(() => {
    handled.length = 0;
    DecisionService.registerKindHandler('reply_question', {
      onSettled: async (d, fallback) => {
        handled.push(d);
        return d.status === 'cancelled' ? null : (fallback ?? null);
      },
    });
  });
  afterEach(() => DecisionService.registerKindHandler('reply_question', null));

  const place = { slackChannelId: 'C-PRO', threadTs: '1790000000.000100' };
  const QUESTIONS = ['Ship the pricing page today?', 'Should Vera redo the logo?', 'Keep the appendix in chapter 3?', 'Move the weekly report to Monday?', 'Invite Connie to the pilot?'];
  const card = (n: number, extra: Record<string, unknown> = {}) => ({
    kind: 'reply_question' as const,
    asker: n % 2 ? 'dev-ann' : 'tl-sam',
    question: QUESTIONS[n - 1],
    options: [
      { key: 'a', label: 'Yes' },
      { key: 'b', label: 'No' },
    ],
    defaultKey: 'wait',
    yesKey: 'a',
    place,
    ...extra,
  });
  const file = (name: string, mimetype: string) => ({ id: 'F9', name, mimetype, filetype: 'x', size: 1, url_private: 'u', url_private_download: 'u', permalink: `https://slack.com/files/${name}` });
  const post = (h: Harness, f: ReturnType<typeof file>) =>
    h.service.handleThreadReply({ channelId: 'C-PRO', threadTs: place.threadTs, ts: '500.1', text: '', userId: OWNER, files: [f] });

  /** D-69..D-73: five cards in one thread, the last a sensitive publish card. */
  async function fiveCards(h: Harness): Promise<OwnerDecision[]> {
    const out: OwnerDecision[] = [];
    for (let n = 1; n <= 4; n++) out.push(await h.service.askPrebuilt({ ...card(n), deadline: new Date(h.clock.now.getTime() + 26 * HOUR) }));
    out.push(await h.service.askPrebuilt({ ...card(5, { sensitive: 'publish', question: 'Publish the launch post on the blog now?' }), deadline: new Date(h.clock.now.getTime() + 26 * HOUR) }));
    return out;
  }

  it('an unrelated screenshot in a multi-card thread closes nothing; the askers get the file as information; reminders are off', async () => {
    const h = await harness();
    const cards = await fiveCards(h);
    const out = await post(h, file('screenshot.png', 'image/png'));
    expect(out).toMatchObject({ handled: false, reason: 'a file does not say which card it answers' });
    for (const c of cards) {
      const now = await h.service.get(c.id);
      expect(now?.status).toBe('open');
      expect(now?.ownerRepliedAt).toBeDefined();
    }
    expect(handled).toHaveLength(0);
    // One note per asker, nobody told to "act on it".
    expect(h.delivered.map((x) => x.session).sort()).toEqual(['dev-ann', 'tl-sam']);
    for (const note of h.delivered) {
      expect(note.text).toContain('posted an image in the thread');
      expect(note.text).toContain('screenshot.png (image/png)');
      expect(note.text).not.toContain('Act on it now');
    }
    expect(h.delivered.find((x) => x.session === 'dev-ann')!.text).toContain("needs the owner's explicit OK (publish), so it stays open — do not go ahead on this file alone");
  });

  it('a voice note never settles the sensitive card: it answers the newest plain one; the publish card stays open', async () => {
    const h = await harness();
    const cards = await fiveCards(h);
    await post(h, file('Audio Clip.m4a', 'audio/mp4'));
    expect((await h.service.get(cards[3].id))?.status).toBe('resolved');
    for (const c of [cards[0], cards[1], cards[2], cards[4]]) expect((await h.service.get(c.id))?.status).toBe('open');
    const ann = h.delivered.find((x) => x.session === 'dev-ann')!.text;
    expect(ann).toContain(`[DECISION ${cards[4].id}]`);
    expect(ann).toContain('do not go ahead on this file alone');
  });

  it('a file alone with only a sensitive card settles nothing', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...card(1, { sensitive: 'publish' }), deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    expect(await post(h, file('Audio Clip.m4a', 'audio/mp4'))).toMatchObject({ handled: false, reason: 'a file does not answer this card' });
    expect((await h.service.get(d.id))?.status).toBe('open');
    expect(h.delivered[0].text).toContain('do not go ahead on this file alone');
  });

  it('with exactly one plain card, any file answers it', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...card(1), deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    expect(await post(h, file('plan.pdf', 'application/pdf'))).toMatchObject({ handled: true });
    expect(await h.service.get(d.id)).toMatchObject({ status: 'resolved', answeredVia: 'thread' });
  });

  it('auto-extracted question cards never post "Still waiting on you" (2026-10-08)', async () => {
    const h = await harness();
    const cards: OwnerDecision[] = [];
    for (let n = 1; n <= 3; n++) cards.push(await h.service.askPrebuilt({ ...card(n), deadline: new Date(2026, 9, 2, 12, 0) }));
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    await h.service.tick();
    const sentBefore = h.slack.sent.length;
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.WAIT_REMINDER_DELAY_MS);
    expect(await h.service.tick()).toEqual([]);
    h.clock.now = new Date(h.clock.now.getTime() + 12 * HOUR);
    expect(await h.service.tick()).toEqual([]);
    expect(h.slack.sent).toHaveLength(sentBefore);
    expect(h.slack.sent.some((m) => /Still waiting on you/.test(m.text ?? ''))).toBe(false);
    for (const c of cards) expect((await h.service.get(c.id))?.status).toBe('open');
    // …but a day after the deadline notice they expire quietly instead of staying open for days (#1243).
    h.clock.now = new Date(h.clock.now.getTime() + 13 * HOUR);
    await h.service.tick();
    expect(h.slack.sent).toHaveLength(sentBefore);
    for (const c of cards) expect((await h.service.get(c.id))?.status).toBe('expired');
  });

  it('three explicit wait cards in one thread get ONE reminder that lists them, and all are marked', async () => {
    const h = await harness({ workDestination: async () => ({ slackChannelId: 'C-PRO', threadTs: place.threadTs }) });
    const cards: OwnerDecision[] = [];
    for (let n = 1; n <= 3; n++) {
      cards.push(await h.service.ask('dev-ann', { question: ['Ship the pricing page today?', 'Should Vera redo the logo?', 'Keep the appendix in chapter 3?'][n - 1], options: ['Yes', 'No'], default: 'wait', deadline: new Date(2026, 9, 2, 12, 0).toISOString() }));
    }
    expect(new Set(cards.map((c) => c.id)).size).toBe(3);
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    await h.service.tick();
    const sentBefore = h.slack.sent.length;
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.WAIT_REMINDER_DELAY_MS);
    expect((await h.service.tick()).sort()).toEqual(cards.map((c) => c.id).sort());
    expect(h.slack.sent).toHaveLength(sentBefore + 1);
    expect(h.slack.sent.at(-1)!.text).toBe(
      '<@U-OWNER> Still waiting on you for 3 questions in this thread — tap an answer on each card above, or reply here.',
    );
    for (const c of cards) expect((await h.service.get(c.id))?.waitReminderAt).toBeDefined();
    expect(await h.service.tick()).toEqual([]);
    expect(h.slack.sent).toHaveLength(sentBefore + 1);
  });
});

describe('first boot after the upgrade (PR #957 review)', () => {
  it('a wait card noticed before this process started is never reminded — no burst', async () => {
    const before = await harness();
    const d = await before.service.ask('dev-ann', { ...ticketAsk, default: 'wait' });
    before.clock.now = new Date(2026, 9, 2, 12, 1);
    // What an older version left behind: deadline notice, no reminder field.
    await before.deps.store.update(d.id, () => ({ deadlineNoticeAt: before.clock.now.toISOString() }));
    const sentBefore = before.slack.sent.length;
    // Restart (the upgrade) two hours later.
    const clock = { now: new Date(2026, 9, 2, 14, 0) };
    const after = new DecisionService({ ...before.deps, now: () => clock.now });
    expect(await after.tick()).toEqual([]);
    expect(before.slack.sent).toHaveLength(sentBefore);
    expect((await after.get(d.id))?.waitReminderAt).toBeDefined();
    clock.now = new Date(2026, 9, 3, 13, 0);
    expect(await after.tick()).toEqual([]);
    expect(before.slack.sent).toHaveLength(sentBefore);
  });
});

describe('check before posting (specs/2026-10-02-decision-card-thread-answers.md §3)', () => {
  it('no notice when the tracked item closes at the same tick: the card is withdrawn silently and says why', async () => {
    let closed: string | null = null;
    const h = await harness({ trackedClosed: async () => closed });
    const d = await h.service.ask('dev-ann', { ...ticketAsk, default: 'wait' });
    const sentAtAsk = h.slack.sent.length;
    closed = 'already handled in this thread';
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    expect(await h.service.tick()).toEqual([d.id]);
    const after = await h.service.get(d.id);
    expect(after).toMatchObject({ status: 'cancelled', closedReason: 'already handled in this thread' });
    expect(after?.deadlineNoticeAt).toBeUndefined();
    expect(h.slack.sent).toHaveLength(sentAtAsk);
    // Nothing to the owner; the asker gets one short note with the reason (recoverable).
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].text).toBe(
      `[DECISION ${d.id}] Crewly closed your question "Send the draft to the 3 partners?" without asking the owner: already handled in this thread. Nothing was posted to the owner. If that is wrong and the work is still open, ask again with ask-owner.`,
    );
    expect(h.slack.updates.at(-1)!.text).toContain('Closed — already handled in this thread');
  });

  it('a non-wait default is not applied (nor announced) when the ticket is already done', async () => {
    const h = await harness({ trackedClosed: async () => 'ticket done' });
    const d = await h.service.ask('dev-ann', ticketAsk);
    const sentAtAsk = h.slack.sent.length;
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    await h.service.tick();
    expect(await h.service.get(d.id)).toMatchObject({ status: 'cancelled', closedReason: 'ticket done' });
    expect(h.slack.sent).toHaveLength(sentAtAsk);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].text).toContain('without asking the owner: ticket done');
  });

  it('the wait reminder is skipped and the card withdrawn when the item closed after the asker was told', async () => {
    let closed: string | null = null;
    const h = await harness({ trackedClosed: async () => closed });
    const d = await h.service.ask('dev-ann', { ...ticketAsk, default: 'wait' });
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    await h.service.tick();
    const sentBefore = h.slack.sent.length;
    closed = 'ticket done';
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.WAIT_REMINDER_DELAY_MS);
    await h.service.tick();
    expect(h.slack.sent).toHaveLength(sentBefore);
    expect((await h.service.get(d.id))?.status).toBe('cancelled');
  });

  it('a "Remind me tomorrow" reminder is not posted for a moot card', async () => {
    let closed: string | null = null;
    const h = await harness({ trackedClosed: async () => closed });
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.handleInteraction(click(d, 'remind'));
    const sentBefore = h.slack.sent.length;
    closed = 'ticket cancelled';
    h.clock.now = new Date(2026, 9, 2, 9, 1);
    await h.service.tick();
    expect(h.slack.sent).toHaveLength(sentBefore);
    expect(await h.service.get(d.id)).toMatchObject({ status: 'cancelled', closedReason: 'ticket cancelled' });
  });

  it('withdrawing keeps the reason for the card; none gives "no longer needed"', async () => {
    const h = await harness();
    const a = await h.service.ask('dev-ann', ticketAsk);
    const b = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Use the short version of the draft?' });
    await h.service.cancelWhere((x) => x.id === a.id, 'already answered in the thread');
    await h.service.cancelWhere((x) => x.id === b.id);
    expect((await h.service.get(a.id))?.closedReason).toBe('already answered in the thread');
    const texts = h.slack.updates.map((u) => u.text);
    expect(texts.some((t) => t.includes('Closed — already answered in the thread'))).toBe(true);
    expect(texts.some((t) => t.includes('Closed — no longer needed'))).toBe(true);
    expect(texts.some((t) => t.includes('Withdrawn'))).toBe(false);
  });
});

describe('dashboard', () => {
  it('choose and remind; unknown option 400; settled 409', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    await expect(h.service.chooseFromDashboard(d.id, 'zzz')).rejects.toMatchObject({ status: 400 });
    expect((await h.service.remindFromDashboard(d.id)).remindAt).toBeDefined();
    expect(await h.service.chooseFromDashboard(d.id, 'Hold')).toMatchObject({ status: 'resolved', chosenKey: 'b', answeredVia: 'dashboard' });
    await expect(h.service.chooseFromDashboard(d.id, 'a')).rejects.toMatchObject({ status: 409 });
    await expect(h.service.chooseFromDashboard('D-404', 'a')).rejects.toMatchObject({ status: 404 });
  });

  it('Drive mode: an option chosen by voice is recorded as voice', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(await h.service.chooseFromDashboard(d.id, 'a', 'voice')).toMatchObject({ status: 'resolved', chosenKey: 'a', answeredVia: 'voice' });
  });

  it('Drive mode: words name an option, or become the answer itself', async () => {
    const h = await harness();
    const named = await h.service.ask('dev-ann', ticketAsk);
    expect(await h.service.answerInWords(named.id, 'Hold')).toMatchObject({ status: 'resolved', chosenKey: 'b', answeredVia: 'voice' });
    const free = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Which partner first?' });
    const settled = await h.service.answerInWords(free.id, 'start with the Berlin one, then the rest');
    expect(settled).toMatchObject({ status: 'resolved', answerText: 'start with the Berlin one, then the rest', answeredVia: 'voice' });
    expect(h.delivered.some((m) => m.text.includes('start with the Berlin one'))).toBe(true);
    await expect(h.service.answerInWords(free.id, 'again')).rejects.toMatchObject({ status: 409 });
  });
});

describe('what a client needs to show the card (portal)', () => {
  it("carries the asker's display name and this machine's chat channel and thread", async () => {
    const seen: Array<{ slackChannelId: string; threadTs?: string }> = [];
    const h = await harness({
      displayName: async (session) => (session === 'dev-ann' ? 'Ann' : undefined),
      chatPlaceOf: async (place) => {
        seen.push(place);
        return { channelId: 'chat-team-a', kind: 'channel', ...(place.threadTs ? { threadId: 'msg-root-1' } : {}) };
      },
    });
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(d).toMatchObject({ asker: 'dev-ann', askerName: 'Ann', chat: { channelId: 'chat-team-a', kind: 'channel', threadId: 'msg-root-1' } });
    expect(seen).toEqual([{ slackChannelId: d.card!.slackChannelId, threadTs: d.card!.threadTs }]);
    expect(await h.service.get(d.id)).toMatchObject({ askerName: 'Ann', chat: { channelId: 'chat-team-a' } });
  });

  it('leaves both out when unknown: no name on record, a conversation that is not mirrored, or a failing lookup', async () => {
    const h = await harness({ chatPlaceOf: async () => null });
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(d.card).toBeDefined();
    expect(d.askerName).toBeUndefined();
    expect(d.chat).toBeUndefined();
    const failing = await harness({
      chatPlaceOf: async () => {
        throw new Error('chat store closed');
      },
    });
    const e = await failing.service.ask('dev-ann', ticketAsk);
    expect(e.card).toBeDefined();
    expect(e.chat).toBeUndefined();
  });
});

describe('a picked option stands in the conversation', () => {
  const chat = { channelId: 'chat-team-a', kind: 'channel' as const, threadId: 'msg-root-1' };
  it('files it once, under its question, before the asker is told', async () => {
    const filed: Array<{ decisionId: string; chat: unknown; asker: string; text: string }> = [];
    let toldBefore = -1;
    const h = await harness({
      chatPlaceOf: async () => chat,
      recordOwnerAnswer: async (x) => {
        toldBefore = h.delivered.length;
        filed.push(x);
      },
    });
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.chooseFromDashboard(d.id, d.options[0].key);
    expect(filed).toEqual([{ decisionId: d.id, chat, asker: 'dev-ann', text: `> ${d.question}\n\n${d.options[0].label}` }]);
    expect(toldBefore).toBe(0);
    expect(h.delivered.length).toBeGreaterThan(0);
  });

  it('files nothing for a skip, for words, or for a card outside a mirrored conversation; and a failure still tells the asker', async () => {
    const record = jest.fn(async () => undefined);
    const worded = await harness({ chatPlaceOf: async () => chat, recordOwnerAnswer: record });
    const b = await worded.service.ask('dev-ann', ticketAsk);
    await worded.service.answerInWords(b.id, 'neither, wait for the photos from Berlin');
    expect(record).not.toHaveBeenCalled();
    const away = await harness({ chatPlaceOf: async () => null, recordOwnerAnswer: record });
    const c = await away.service.ask('dev-ann', ticketAsk);
    await away.service.chooseFromDashboard(c.id, c.options[0].key);
    expect(record).not.toHaveBeenCalled();
    const broken = await harness({ chatPlaceOf: async () => chat, recordOwnerAnswer: async () => { throw new Error('chat store closed'); } });
    const e = await broken.service.ask('dev-ann', ticketAsk);
    await broken.service.chooseFromDashboard(e.id, e.options[0].key);
    expect(broken.delivered.some((m) => m.text.includes('[DECISION'))).toBe(true);
    // Last: a skipped question may not be asked again, and the harnesses share one store.
    const h = await harness({ chatPlaceOf: async () => chat, recordOwnerAnswer: record });
    const a = await h.service.ask('dev-ann', ticketAsk);
    await h.service.skipFromDashboard(a.id);
    expect(record).not.toHaveBeenCalled();
  });
});

describe('dashboard answers taken in the background', () => {
  /** A deliverToAgent that stays pending until released (a stopped agent). */
  function slowAgent() {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const delivered: string[] = [];
    const deliverToAgent = async (_session: string, text: string): Promise<boolean> => {
      await gate;
      delivered.push(text);
      return true;
    };
    return { deliverToAgent, delivered, release: () => release() };
  }

  it('choose returns once the answer is stored, while the asker is still being told', async () => {
    const agent = slowAgent();
    const h = await harness({ deliverToAgent: agent.deliverToAgent });
    const d = await h.service.ask('dev-ann', ticketAsk);
    const answered = await h.service.chooseFromDashboard(d.id, 'b', 'dashboard', { background: true });
    expect(answered).toMatchObject({ status: 'resolved', chosenKey: 'b', answeredVia: 'dashboard', followUp: 'pending' });
    expect(agent.delivered).toEqual([]);
    // Already handled / unknown keep their codes while the follow-up runs.
    await expect(h.service.chooseFromDashboard(d.id, 'a', 'dashboard', { background: true })).rejects.toMatchObject({ status: 409 });
    await expect(h.service.chooseFromDashboard('D-404', 'a', 'dashboard', { background: true })).rejects.toMatchObject({ status: 404 });
    agent.release();
    await h.service.followUpsIdle();
    expect(agent.delivered).toHaveLength(1);
    expect(agent.delivered[0]).toContain(`[DECISION ${d.id}] The owner chose`);
    expect(h.logged.some((l) => l.line.includes(`owner decision ${d.id}`) && l.clear)).toBe(true);
    expect(hasActions(h.slack.updates.at(-1)?.blocks)).toBe(false);
    expect(h.watchdog).toHaveLength(1);
    expect((await h.service.get(d.id))?.followUp).toBeUndefined();
  });

  it('skip returns at once too, and is a 409 the second time', async () => {
    const agent = slowAgent();
    const h = await harness({ deliverToAgent: agent.deliverToAgent });
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(await h.service.skipFromDashboard(d.id, { background: true })).toMatchObject({ status: 'skipped', followUp: 'pending' });
    await expect(h.service.skipFromDashboard(d.id, { background: true })).rejects.toMatchObject({ status: 409 });
    agent.release();
    await h.service.followUpsIdle();
    expect(agent.delivered[0]).toContain('The owner skipped this');
    expect((await h.service.get(d.id))?.followUp).toBeUndefined();
  });

  it('an asker that cannot be reached does not fail the answer: the note is queued for it', async () => {
    const queued: string[] = [];
    const h = await harness({
      deliverToAgent: async () => {
        throw new Error('agent is stopped');
      },
      queueForAgent: (_session, text) => {
        queued.push(text);
        return true;
      },
    });
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect((await h.service.chooseFromDashboard(d.id, 'a', 'dashboard', { background: true })).status).toBe('resolved');
    await h.service.followUpsIdle();
    expect(queued).toHaveLength(1);
    expect((await h.service.get(d.id))?.followUp).toBeUndefined();
  });

  it('the tick does not start a follow-up that is still running', async () => {
    const agent = slowAgent();
    const h = await harness({ deliverToAgent: agent.deliverToAgent });
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.chooseFromDashboard(d.id, 'a', 'dashboard', { background: true });
    expect(await h.service.tick()).not.toContain(d.id);
    agent.release();
    await h.service.followUpsIdle();
    expect(agent.delivered).toHaveLength(1);
  });

  it('a tick while the answer is being written does not run the follow-up a second time (choose)', async () => {
    const onSettled = jest.fn(async (_d: unknown, fallback: string | null) => fallback);
    DecisionService.registerKindHandler('browser_action', { onSettled });
    try {
      const h = await harness();
      const d = await h.service.ask('dev-ann', ticketAsk);
      await h.deps.store.update(d.id, () => ({ kind: 'browser_action' }));
      // Not awaited: the store shows the mark while its file is still being written.
      const answering = h.service.chooseFromDashboard(d.id, 'a', 'dashboard', { background: true });
      await new Promise((r) => setImmediate(r));
      await h.service.tick();
      await answering;
      await h.service.followUpsIdle();
      await h.service.tick();
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(h.delivered.filter((m) => m.text.includes(`[DECISION ${d.id}]`))).toHaveLength(1);
      expect(h.logged.filter((l) => l.line.includes(`owner decision ${d.id}`))).toHaveLength(1);
      expect((await h.service.get(d.id))?.followUp).toBeUndefined();
    } finally {
      DecisionService.registerKindHandler('browser_action', null);
    }
  });

  it('a tick while the skip is being written does not run the follow-up a second time', async () => {
    const onSettled = jest.fn(async (_d: unknown, fallback: string | null) => fallback);
    DecisionService.registerKindHandler('browser_action', { onSettled });
    try {
      const h = await harness();
      const d = await h.service.ask('dev-ann', ticketAsk);
      await h.deps.store.update(d.id, () => ({ kind: 'browser_action' }));
      const answering = h.service.skipFromDashboard(d.id, { background: true });
      await new Promise((r) => setImmediate(r));
      await h.service.tick();
      await answering;
      await h.service.followUpsIdle();
      await h.service.tick();
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(h.delivered.filter((m) => m.text.includes(`[DECISION ${d.id}]`))).toHaveLength(1);
      expect(h.logged.filter((l) => l.line.includes(`owner decision ${d.id}`))).toHaveLength(1);
    } finally {
      DecisionService.registerKindHandler('browser_action', null);
    }
  });

  it('two runs of one answer: the one that does not win the mark neither applies it nor tells the asker', async () => {
    const onSettled = jest.fn(async (_d: unknown, fallback: string | null) => fallback);
    DecisionService.registerKindHandler('browser_action', { onSettled });
    try {
      const h = await harness();
      const d = await h.service.ask('dev-ann', ticketAsk);
      await h.deps.store.update(d.id, () => ({ kind: 'browser_action', status: 'resolved', chosenKey: 'a', answeredVia: 'dashboard', resolvedAt: h.clock.now.toISOString(), followUp: 'pending' }));
      // Two services over one store (nothing in memory keeps them apart).
      await Promise.all([new DecisionService(h.deps).tick(), new DecisionService(h.deps).tick()]);
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(h.delivered.filter((m) => m.text.includes(`[DECISION ${d.id}]`))).toHaveLength(1);
    } finally {
      DecisionService.registerKindHandler('browser_action', null);
    }
  });

  it('after a restart the tick finishes an answer whose follow-up never ran', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    // What the store holds when the process died right after the answer was written.
    await h.deps.store.update(d.id, () => ({ status: 'resolved', chosenKey: 'a', answeredVia: 'dashboard', answeredBy: OWNER, resolvedAt: h.clock.now.toISOString(), followUp: 'pending' }));
    const restarted = new DecisionService(h.deps);
    expect(await restarted.tick()).toContain(d.id);
    expect(h.delivered.filter((m) => m.text.includes(`[DECISION ${d.id}] The owner chose`))).toHaveLength(1);
    expect(h.logged.filter((l) => l.line.includes(`owner decision ${d.id}`))).toHaveLength(1);
    expect((await h.service.get(d.id))?.followUp).toBeUndefined();
    // Done once: the next tick has nothing left.
    expect(await restarted.tick()).not.toContain(d.id);
    expect(h.delivered.filter((m) => m.text.includes(`[DECISION ${d.id}]`))).toHaveLength(1);
  });

  it('a restart while the asker was being told: the note is sent again, the ticket is not logged twice', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.deps.store.update(d.id, () => ({ status: 'skipped', answeredVia: 'dashboard', answeredBy: OWNER, resolvedAt: h.clock.now.toISOString(), followUp: 'notifying' }));
    await new DecisionService(h.deps).tick();
    expect(h.delivered.filter((m) => m.text.includes('The owner skipped this'))).toHaveLength(1);
    expect(h.logged).toHaveLength(0);
    expect((await h.service.get(d.id))?.followUp).toBeUndefined();
  });

  it('a restart while a kind handler was acting on the answer: the handler is not run again', async () => {
    const onSettled = jest.fn(async () => null);
    DecisionService.registerKindHandler('browser_action', { onSettled });
    try {
      const h = await harness();
      const d = await h.service.ask('dev-ann', ticketAsk);
      await h.deps.store.update(d.id, () => ({ kind: 'browser_action', status: 'resolved', chosenKey: 'a', answeredVia: 'dashboard', resolvedAt: h.clock.now.toISOString(), followUp: 'notifying' }));
      const sentBefore = h.slack.sent.length;
      await new DecisionService(h.deps).tick();
      expect(onSettled).not.toHaveBeenCalled();
      // The store keeps what happened, for the owner away from Slack (the portal reads GET /decisions/:id).
      expect(await h.deps.store.get(d.id)).toMatchObject({ status: 'resolved', followUp: 'interrupted', followUpInterruptedAt: h.clock.now.toISOString() });
      expect(await h.service.get(d.id)).toMatchObject({ followUp: 'interrupted', followUpInterruptedAt: h.clock.now.toISOString() });
      // Not dropped silently: the asker is told to check, and the card thread says so.
      const told = h.delivered.filter((m) => m.text.includes(`[DECISION ${d.id}]`));
      expect(told).toHaveLength(1);
      expect(told[0].text).toContain('applying it was interrupted and it was NOT applied again');
      expect(told[0].text).toContain('ask again');
      expect(h.slack.sent.slice(sentBefore).map((m) => m.text)).toEqual([DECISION_CONSTANTS.ANSWER_INTERRUPTED_HINT]);
      // Once: the next tick has nothing left.
      await new DecisionService(h.deps).tick();
      expect(h.delivered.filter((m) => m.text.includes(`[DECISION ${d.id}]`))).toHaveLength(1);
      // One that had not reached the handler yet is applied.
      const e = await h.service.ask('dev-ann', { ...ticketAsk, ticket: 'APP-13', question: 'Publish the partner page this week?' });
      await h.deps.store.update(e.id, () => ({ kind: 'browser_action', status: 'resolved', chosenKey: 'a', answeredVia: 'dashboard', resolvedAt: h.clock.now.toISOString(), followUp: 'pending' }));
      await new DecisionService(h.deps).tick();
      expect(onSettled).toHaveBeenCalledTimes(1);
    } finally {
      DecisionService.registerKindHandler('browser_action', null);
    }
  });
});

describe('an interrupted answer stays visible to the owner (followUp: interrupted)', () => {
  /** A decision whose kind handler was cut short by a restart, after the tick found it. */
  async function interruptedDecision() {
    DecisionService.registerKindHandler('browser_action', { onSettled: jest.fn(async () => null) });
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.deps.store.update(d.id, () => ({ kind: 'browser_action', status: 'resolved', chosenKey: 'a', answeredVia: 'dashboard', resolvedAt: h.clock.now.toISOString(), followUp: 'notifying' }));
    await new DecisionService(h.deps).tick();
    return { h, d, markedAt: h.clock.now.toISOString() };
  }
  afterEach(() => DecisionService.registerKindHandler('browser_action', null));

  it('the mark is stored with its time, comes back from get and the full list, and is not a pending decision again', async () => {
    const { h, d, markedAt } = await interruptedDecision();
    expect(await h.deps.store.get(d.id)).toMatchObject({ followUp: 'interrupted', followUpInterruptedAt: markedAt });
    expect(await h.service.get(d.id)).toMatchObject({ id: d.id, status: 'resolved', followUp: 'interrupted', followUpInterruptedAt: markedAt });
    expect((await h.service.list('all')).find((x) => x.id === d.id)).toMatchObject({ followUp: 'interrupted', followUpInterruptedAt: markedAt });
    expect((await h.service.list('open')).map((x) => x.id)).not.toContain(d.id);
    // Survives a reload of the file.
    const reloaded = new DecisionStore(path.join(dir, 'decisions.json'), () => h.clock.now);
    expect(await reloaded.get(d.id)).toMatchObject({ followUp: 'interrupted', followUpInterruptedAt: markedAt });
  });

  it('nothing resumes it: later ticks tell nobody and post nothing', async () => {
    const { h, d } = await interruptedDecision();
    const sent = h.slack.sent.length;
    const delivered = h.delivered.length;
    h.clock.now = new Date(h.clock.now.getTime() + 60 * 60_000);
    expect(await new DecisionService(h.deps).tick()).not.toContain(d.id);
    expect(h.slack.sent).toHaveLength(sent);
    expect(h.delivered).toHaveLength(delivered);
    expect((await h.service.get(d.id))?.followUp).toBe('interrupted');
  });

  it('ack removes the mark, and a second ack changes nothing', async () => {
    const { h, d } = await interruptedDecision();
    const sent = h.slack.sent.length;
    const first = await h.service.ackFollowUpInterrupted(d.id);
    expect(first).toMatchObject({ id: d.id, status: 'resolved', chosenKey: 'a' });
    expect(first).not.toHaveProperty('followUp');
    expect(first).not.toHaveProperty('followUpInterruptedAt');
    const stored = await h.deps.store.get(d.id);
    expect(stored?.followUp).toBeUndefined();
    expect(stored?.followUpInterruptedAt).toBeUndefined();
    const again = await h.service.ackFollowUpInterrupted(d.id);
    expect(again).toMatchObject({ id: d.id, status: 'resolved' });
    expect(again.followUp).toBeUndefined();
    expect((await h.deps.store.get(d.id))?.updatedAt).toBe(stored?.updatedAt);
    // Slack is not involved, and the answer is not followed up a second time.
    expect(h.slack.sent).toHaveLength(sent);
    await expect(h.service.ackFollowUpInterrupted('D-999')).rejects.toMatchObject({ status: 404 });
  });

  it('ack leaves a follow-up that is still due alone', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    for (const mark of ['pending', 'notifying'] as const) {
      await h.deps.store.update(d.id, () => ({ status: 'resolved', chosenKey: 'a', answeredVia: 'dashboard', resolvedAt: h.clock.now.toISOString(), followUp: mark }));
      expect((await h.service.ackFollowUpInterrupted(d.id)).followUp).toBe(mark);
      expect((await h.deps.store.get(d.id))?.followUp).toBe(mark);
    }
  });

  it('a mark older than 7 days is dropped on read', async () => {
    const { h, d } = await interruptedDecision();
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.FOLLOW_UP_INTERRUPTED_KEEP_MS - 60_000);
    expect((await h.service.get(d.id))?.followUp).toBe('interrupted');
    expect((await h.service.list('all')).find((x) => x.id === d.id)?.followUp).toBe('interrupted');
    h.clock.now = new Date(h.clock.now.getTime() + 2 * 60_000);
    const read = await h.service.get(d.id);
    expect(read).toMatchObject({ id: d.id, status: 'resolved' });
    expect(read).not.toHaveProperty('followUp');
    expect(read).not.toHaveProperty('followUpInterruptedAt');
    const stored = await h.deps.store.get(d.id);
    expect(stored?.followUp).toBeUndefined();
    expect(stored?.followUpInterruptedAt).toBeUndefined();
  });

  it('a mark older than 7 days is dropped by the list and by the tick sweep', async () => {
    const a = await interruptedDecision();
    a.h.clock.now = new Date(a.h.clock.now.getTime() + DECISION_CONSTANTS.FOLLOW_UP_INTERRUPTED_KEEP_MS + 60_000);
    expect((await a.h.service.list('all')).find((x) => x.id === a.d.id)).not.toHaveProperty('followUp');
    expect((await a.h.deps.store.get(a.d.id))?.followUp).toBeUndefined();

    const b = await interruptedDecision();
    const sent = b.h.slack.sent.length;
    b.h.clock.now = new Date(b.h.clock.now.getTime() + DECISION_CONSTANTS.FOLLOW_UP_INTERRUPTED_KEEP_MS + 60_000);
    await new DecisionService(b.h.deps).tick();
    const stored = await b.h.deps.store.get(b.d.id);
    expect(stored).toMatchObject({ id: b.d.id, status: 'resolved' });
    expect(stored?.followUp).toBeUndefined();
    expect(stored?.followUpInterruptedAt).toBeUndefined();
    expect(b.h.slack.sent).toHaveLength(sent);
  });

  it('a mark with no readable time is dropped too', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.deps.store.update(d.id, () => ({ status: 'resolved', chosenKey: 'a', answeredVia: 'dashboard', resolvedAt: h.clock.now.toISOString(), followUp: 'interrupted' }));
    expect(await h.service.get(d.id)).not.toHaveProperty('followUp');
  });
});

describe('deadlines', () => {
  it('non-sensitive: the default is applied and said in the thread', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(await h.service.tick()).toEqual([]);
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    expect(await h.service.tick()).toEqual([d.id]);
    const after = await h.service.get(d.id);
    expect(after).toMatchObject({ status: 'defaulted', chosenKey: 'b', answeredVia: 'deadline' });
    const line = h.slack.sent[h.slack.sent.length - 1];
    expect(line).toMatchObject({ threadTs: '100.0001', botToken: 'xoxb-ann', text: 'No answer by 12:00, so Ann will go with "Hold".' });
    expect(hasActions(h.slack.updates[h.slack.updates.length - 1].blocks)).toBe(false);
    expect(h.delivered[0].text).toMatch(/Going with the default: "Hold"\. Act on it now\./);
    expect(h.logged[0]).toMatchObject({ clear: true });
    expect(await h.service.tick()).toEqual([]);
  });

  it('wait default: nothing is posted to the owner at the deadline — only the asker is told', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', { ...ticketAsk, default: 'wait' });
    const sentAtAsk = h.slack.sent.length;
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    expect(await h.service.tick()).toEqual([d.id]);
    const after = await h.service.get(d.id);
    expect(after?.status).toBe('open');
    expect(after?.deadlineNoticeAt).toBeDefined();
    expect(h.slack.sent).toHaveLength(sentAtAsk);
    expect(h.slack.sent.some((m) => /keep waiting|No answer by/.test(m.text))).toBe(false);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].text).toContain('Nothing was posted to the owner');
    expect(h.delivered[0].text).toContain('Keep this work parked');
    expect(h.delivered[0].text).toContain(`ask-owner --cancel ${d.id} --reason`);
    // Before the reminder delay: still nothing.
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.WAIT_REMINDER_DELAY_MS - 60_000);
    expect(await h.service.tick()).toEqual([]);
    expect(h.slack.sent).toHaveLength(sentAtAsk);
  });

  it('wait default: one reminder later that carries the question and how to answer', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', { ...ticketAsk, default: 'wait' });
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    await h.service.tick();
    const sentBefore = h.slack.sent.length;
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.WAIT_REMINDER_DELAY_MS);
    expect(await h.service.tick()).toEqual([d.id]);
    expect(h.slack.sent).toHaveLength(sentBefore + 1);
    expect(h.slack.sent.at(-1)).toMatchObject({
      threadTs: '100.0001',
      botToken: 'xoxb-ann',
      text: '<@U-OWNER> Still waiting on you: “Send the draft to the 3 partners?” — tap an answer on the card above, or reply here.',
    });
    expect((await h.service.get(d.id))?.waitReminderAt).toBeDefined();
    // Only once.
    h.clock.now = new Date(2026, 9, 3, 11, 0);
    expect(await h.service.tick()).toEqual([]);
    expect(h.slack.sent).toHaveLength(sentBefore + 1);
  });

  it('wait default: unanswered 24h after the reminder, the card expires and the asker is told (#1243)', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', { ...ticketAsk, default: 'wait' });
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    await h.service.tick();
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.WAIT_REMINDER_DELAY_MS);
    await h.service.tick();
    const remindedAt = h.clock.now.getTime();
    h.clock.now = new Date(remindedAt + DECISION_CONSTANTS.WAIT_EXPIRE_AFTER_REMINDER_MS - 60_000);
    expect(await h.service.tick()).toEqual([]);
    expect((await h.service.get(d.id))?.status).toBe('open');
    const deliveredBefore = h.delivered.length;
    h.clock.now = new Date(remindedAt + DECISION_CONSTANTS.WAIT_EXPIRE_AFTER_REMINDER_MS);
    expect(await h.service.tick()).toEqual([d.id]);
    expect((await h.service.get(d.id))?.status).toBe('expired');
    expect(h.delivered.length).toBeGreaterThan(deliveredBefore);
    expect(h.delivered.at(-1)?.text).toContain('timed out');
  });

  it('lifted reply question: deadline and expiry are logged on the ticket only, the agent is never woken', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({
      kind: 'reply_question',
      asker: 'dev-ann',
      question: 'Which Google Doc did you mean?',
      options: [
        { key: 'a', label: 'Doc A' },
        { key: 'b', label: 'Doc B' },
      ],
      defaultKey: 'wait',
      place: { slackChannelId: 'C-BOOK', threadTs: '17900.001' },
      requestRef: { requestId: 'req-1', itemId: 'q-1' },
      deadline: new Date(2026, 9, 2, 12, 0),
    });
    const deliveredBefore = h.delivered.length;
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    expect(await h.service.tick()).toEqual([d.id]);
    expect((await h.service.get(d.id))?.deadlineNoticeAt).toBeDefined();
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.WAIT_EXPIRE_AFTER_REMINDER_MS);
    expect(await h.service.tick()).toEqual([d.id]);
    expect((await h.service.get(d.id))?.status).toBe('expired');
    expect(h.delivered.length).toBe(deliveredBefore);
  });

  it('wait default: a card the owner replied to in the thread is never expired (#1243)', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', { ...ticketAsk, default: 'wait' });
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    await h.service.tick();
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.WAIT_REMINDER_DELAY_MS);
    await h.service.tick();
    await h.deps.store.update(d.id, () => ({ ownerRepliedAt: h.clock.now.toISOString() }));
    h.clock.now = new Date(h.clock.now.getTime() + 3 * DECISION_CONSTANTS.WAIT_EXPIRE_AFTER_REMINDER_MS);
    expect(await h.service.tick()).toEqual([]);
    expect((await h.service.get(d.id))?.status).toBe('open');
  });

  it('wait default: no reminder when the owner already posted in the thread', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', { ...ticketAsk, default: 'wait', options: ['Send Monday', 'Hold'] });
    // A sticker / reaction-like reply the card cannot read still counts as touching the thread.
    await h.deps.store.update(d.id, () => ({ ownerRepliedAt: h.clock.now.toISOString() }));
    h.clock.now = new Date(2026, 9, 2, 12, 1);
    await h.service.tick();
    const sentBefore = h.slack.sent.length;
    h.clock.now = new Date(h.clock.now.getTime() + 2 * DECISION_CONSTANTS.WAIT_REMINDER_DELAY_MS);
    expect(await h.service.tick()).toEqual([]);
    expect(h.slack.sent).toHaveLength(sentBefore);
  });

  it('sensitive: never applied; re-ask once at max(deadline, ask + 24h), parked 24h later', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', { ...ticketAsk, default: 'Send Monday', sensitive: 'email', deadline: new Date(2026, 9, 1, 12, 0).toISOString() });
    h.clock.now = new Date(2026, 9, 1, 13, 0); // past the deadline, < 24h after asking
    expect(await h.service.tick()).toEqual([]);
    expect((await h.service.get(d.id))?.status).toBe('open');
    h.clock.now = new Date(2026, 9, 2, 10, 0); // ask + 24h
    expect(await h.service.tick()).toEqual([d.id]);
    const reasked = await h.service.get(d.id);
    expect(reasked).toMatchObject({ status: 'open' });
    expect(reasked?.reaskedAt).toBeDefined();
    expect(h.slack.sent[h.slack.sent.length - 1].text).toMatch(/^<@U-OWNER> Still need your answer: .*needs your OK \(email\)/);
    h.clock.now = new Date(2026, 9, 2, 20, 0);
    expect(await h.service.tick()).toEqual([]);
    h.clock.now = new Date(2026, 9, 3, 10, 0); // re-ask + 24h
    expect(await h.service.tick()).toEqual([d.id]);
    const parked = await h.service.get(d.id);
    expect(parked?.status).toBe('parked');
    expect(parked?.chosenKey).toBeUndefined();
    expect(h.delivered.some((m) => /PARKED: do not do it/.test(m.text))).toBe(true);
    expect(h.delivered.some((m) => /Act on it now/.test(m.text))).toBe(false);
    expect((await h.service.list('open')).map((x) => x.id)).toContain(d.id);
    // the owner can still answer a parked decision from the dashboard
    expect(await h.service.chooseFromDashboard(d.id, 'a')).toMatchObject({ status: 'resolved' });
  });

  it('remindAt due → reminder posted in the thread, card refreshed', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.handleInteraction(click(d, 'remind'));
    h.clock.now = new Date(2026, 9, 2, 9, 0, 30);
    expect(await h.service.tick()).toEqual([d.id]);
    const reminder = h.slack.sent[h.slack.sent.length - 1];
    expect(reminder).toMatchObject({ threadTs: '100.0001', text: '<@U-OWNER> Reminder: “Send the draft to the 3 partners?” — tap an answer on the card above, or reply here.' });
    expect((await h.service.get(d.id))?.remindAt).toBeUndefined();
    // deadline moved past noon: nothing applied yet
    h.clock.now = new Date(2026, 9, 2, 12, 30);
    expect(await h.service.tick()).toEqual([]);
  });
});

describe('cancel', () => {
  it('withdraws open decisions and updates the card', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(await h.service.cancelWhere((x) => x.id === d.id)).toBe(1);
    expect((await h.service.get(d.id))?.status).toBe('cancelled');
    expect(JSON.stringify(h.slack.updates[0].blocks)).toContain('Closed — no longer needed');
  });
});

describe('system decisions (specs/2026-10-01-runtime-terms-consent.md)', () => {
  const termsAsk = {
    kind: 'runtime_terms' as const,
    system: { key: 'antigravity-cli', defaultIsDecline: true },
    title: 'Antigravity CLI · Terms of Service (mbp)',
    question: 'Antigravity CLI on mbp needs its Terms of Service accepted once. Do you agree?',
    body: ['*Links:* <https://antigravity.google/terms|Terms of Service>'],
    options: ['Agree, no data sharing', 'Agree + share data', "Don't agree"],
    default: "Don't agree",
    sensitive: 'runtime_terms' as const,
  };
  /** Records what the runtime_terms kind handler sees. */
  const listen = (): OwnerDecision[] => {
    const settled: OwnerDecision[] = [];
    DecisionService.registerKindHandler('runtime_terms', { onSettled: async (d) => (settled.push(d), null) });
    return settled;
  };
  afterEach(() => DecisionService.registerKindHandler('runtime_terms', null));

  it("posts in the owner's DM with the orc bot and tells its kind handler, never an agent", async () => {
    const h = await harness({ ownerDmOf: async (identity) => (identity.botToken === 'xoxb-orc' ? 'D-OWNER-DM' : null) });
    const settled = listen();
    const d = await h.service.askSystem({ ...termsAsk, deadline: new Date(h.clock.now.getTime() + 24 * HOUR) });
    expect(d).toMatchObject({ asker: 'crewly-orc', requestedBy: 'crewly', card: { slackChannelId: 'D-OWNER-DM', ownBot: true } });
    expect(h.slack.sent[0]).toMatchObject({ channelId: 'D-OWNER-DM', botToken: 'xoxb-orc' });
    expect(h.slack.sent[0].threadTs).toBeUndefined();

    const out = await h.service.handleInteraction(click(d, 'b'));
    expect(out).toMatchObject({ handled: true, reason: 'resolved' });
    expect(settled.map((x) => [x.id, x.status, x.chosenKey])).toEqual([[d.id, 'resolved', 'b']]);
    expect(h.delivered).toEqual([]);

    expect(await h.service.replyInThread(d.id, 'Accepted.')).toBe(true);
    expect(h.slack.sent.at(-1)).toMatchObject({ channelId: 'D-OWNER-DM', threadTs: d.card!.messageTs, text: 'Accepted.' });
  });

  it('waits (postError) when there is no owner DM', async () => {
    const h = await harness();
    const d = await h.service.askSystem({ ...termsAsk, deadline: new Date(h.clock.now.getTime() + 24 * HOUR) });
    expect(d.card).toBeUndefined();
    expect(d.postError).toMatch(/No Slack DM with the owner/);
  });

  it('applies a declining default at the deadline even though it is sensitive', async () => {
    const h = await harness({ ownerDmOf: async () => 'D-OWNER-DM' });
    const settled = listen();
    const d = await h.service.askSystem({ ...termsAsk, deadline: new Date(h.clock.now.getTime() + 24 * HOUR) });
    h.clock.now = new Date(h.clock.now.getTime() + 25 * HOUR);
    expect(await h.service.tick()).toEqual([d.id]);
    expect(await h.service.get(d.id)).toMatchObject({ status: 'defaulted', chosenKey: 'c' });
    expect(settled).toHaveLength(1);
  });

  it('a withdrawn system decision reaches its kind handler too, and is never snoozed', async () => {
    const h = await harness({ ownerDmOf: async () => 'D-OWNER-DM' });
    const settled = listen();
    const d = await h.service.askSystem({ ...termsAsk, deadline: new Date(h.clock.now.getTime() + 24 * HOUR) });
    const snoozed = await h.service.remindFromDashboard(d.id);
    expect(snoozed.status).toBe('open');
    expect(snoozed.remindAt).toBeUndefined();
    expect(await h.service.cancelWhere((x) => x.id === d.id)).toBe(1);
    expect(settled.map((x) => [x.id, x.kind, x.status])).toEqual([[d.id, 'runtime_terms', 'cancelled']]);
    expect(h.delivered).toEqual([]);
  });

  it('rejects a bad default', async () => {
    const h = await harness();
    await expect(h.service.askSystem({ ...termsAsk, default: 'Maybe', deadline: new Date(h.clock.now.getTime() + HOUR) })).rejects.toThrow(DecisionError);
  });
});


describe('reply questions (specs/2026-10-01-reply-open-items.md)', () => {
  const handled: Array<{ d: OwnerDecision; fallback: string | null | undefined }> = [];
  beforeEach(() => {
    handled.length = 0;
    DecisionService.registerKindHandler('reply_question', {
      onSettled: async (d, fallback) => {
        handled.push({ d, fallback });
        return d.status === 'cancelled' ? null : (fallback ?? null);
      },
    });
  });
  afterEach(() => DecisionService.registerKindHandler('reply_question', null));

  const replyAsk = {
    kind: 'reply_question' as const,
    asker: 'dev-ann',
    question: '第 13 章「互评当体检用」这个读法，你同意吗？',
    options: [
      { key: 'a', label: 'Yes' },
      { key: 'b', label: 'No', detail: '删掉，只留事实' },
    ],
    defaultKey: 'b',
    yesKey: 'a',
    title: 'TKT-185 · Ann asks',
    place: { slackChannelId: 'C-BOOK', threadTs: '1790884910.228259' },
    requestRef: { requestId: 'req-1', itemId: 'q-1' },
  };

  it('is posted by the asker in the thread the question was asked in', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...replyAsk, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    expect(d.card).toMatchObject({ slackChannelId: 'C-BOOK', threadTs: '1790884910.228259', postedBy: 'dev-ann', ownBot: true });
    expect(h.slack.sent[0].botToken).toBe('xoxb-ann');
    expect(d.requestRef).toEqual({ requestId: 'req-1', itemId: 'q-1' });
  });

  it('the answer reaches the handler with the generic note, which the asker then gets', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...replyAsk, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    await h.service.handleThreadReply({ channelId: 'C-BOOK', threadTs: '1790884910.228259', ts: '300.1', text: '同意', userId: OWNER });
    expect(handled).toHaveLength(1);
    expect(handled[0].d).toMatchObject({ id: d.id, status: 'resolved', chosenKey: 'a' });
    expect(handled[0].fallback).toContain(`[DECISION ${d.id}] The owner chose "Yes"`);
    expect(h.delivered.at(-1)).toMatchObject({ session: 'dev-ann' });
    expect(h.delivered.at(-1)!.text).toContain('The owner chose "Yes"');
  });

  it('an ask-owner of the same question withdraws the reply-question card (no double card)', async () => {
    const h = await harness();
    const first = await h.service.askPrebuilt({ ...replyAsk, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    await h.service.ask('dev-ann', {
      question: '第 13 章「互评当体检用」这个读法你同意吗',
      options: ['Keep it', 'Delete it — keep the facts only'],
      default: 'Delete it',
    });
    expect((await h.service.get(first.id))!.status).toBe('cancelled');
    expect(handled.map((x) => x.d.status)).toEqual(['cancelled']);
    // A different question stays.
    const other = await h.service.askPrebuilt({ ...replyAsk, question: 'Use the short title?', deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    await h.service.ask('dev-ann', { question: 'Send the partner email on Monday?', options: ['Send', 'Hold'], default: 'Hold' });
    expect((await h.service.get(other.id))!.status).toBe('open');
  });
});

describe('Skip (specs/2026-10-01-decision-skip.md)', () => {
  const handled: OwnerDecision[] = [];
  beforeEach(() => {
    handled.length = 0;
    DecisionService.registerKindHandler('reply_question', {
      onSettled: async (d, fallback) => {
        handled.push(d);
        return d.status === 'cancelled' ? null : (fallback ?? null);
      },
    });
  });
  afterEach(() => DecisionService.registerKindHandler('reply_question', null));

  const login = {
    kind: 'reply_question' as const,
    asker: 'crewly-orc',
    question: 'Claude Code 的登录链接已经发过去了，你那边登上了吗？',
    options: [
      { key: 'a', label: 'Yes' },
      { key: 'b', label: 'No' },
      { key: 'c', label: 'Reply in thread' },
    ],
    defaultKey: 'wait',
    yesKey: 'a',
    title: 'TKT-042 · Crewly Orc asks',
    place: { slackChannelId: 'D-ORC', threadTs: '1790000000.000100' },
    requestRef: { requestId: 'req-42', itemId: 'q-42' },
  };
  const skipClick = (d: OwnerDecision) => click(d, 'skip');
  const skipNote = /^\[DECISION D-\d+\] The owner skipped this — drop it, don't ask again: ".+"/;

  it('the Skip button: card shows "⤼ <owner> skipped this", the item handler sees `skipped`, the agent is told once', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...login, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    const out = await h.service.handleInteraction(skipClick(d));
    expect(out).toMatchObject({ handled: true, reason: 'skipped', decision: { status: 'skipped', answeredVia: 'button', answeredBy: OWNER } });
    expect(h.slack.updates).toHaveLength(1);
    expect(hasActions(h.slack.updates[0].blocks)).toBe(false);
    expect(JSON.stringify(h.slack.updates[0].blocks)).toContain('⤼ Steve skipped this · 10:00');
    expect(h.slack.updates[0].text).toContain('⤼ Steve skipped this');
    expect(handled.map((x) => [x.id, x.status])).toEqual([[d.id, 'skipped']]);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]).toMatchObject({ session: 'crewly-orc' });
    expect(h.delivered[0].text).toMatch(skipNote);
    expect(h.watchdog).toEqual([['crewly-orc', 'D-ORC', '1790000000.000100']]);
    // A second click changes nothing and tells nobody again.
    expect(await h.service.handleInteraction(skipClick(d))).toMatchObject({ handled: false, reason: 'already skipped' });
    expect(h.delivered).toHaveLength(1);
  });

  it('a ticket ask: the ticket log says it was skipped and needs-owner is cleared', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    await h.service.handleInteraction(skipClick(d));
    expect(h.logged).toEqual([{ ticket: 'APP-12', line: 'owner decision D-1: skipped by the owner (button)', clear: true }]);
    expect(h.delivered[0].text).toContain('(ticket APP-12)');
  });

  it('🚫 / ⏭️ reactions and "skip" / 「不用了」 / 「算了」 / 「不管了」 replies skip', async () => {
    const h = await harness();
    const ask = { question: 'Publish the post this afternoon?', options: ['Publish', 'Not yet'], default: 'Publish' };
    const a = await h.service.ask('dev-ann', ask);
    const b = await h.service.ask('dev-ann', { ...ask, question: 'Add the chart to the post?' });
    const r = (d: OwnerDecision, reaction: string) => h.service.handleReaction({ user: OWNER, reaction, item: { channel: d.card!.slackChannelId, ts: d.card!.messageTs } });
    expect(await r(a, 'no_entry_sign')).toMatchObject({ handled: true, reason: 'skipped', decision: { answeredVia: 'reaction' } });
    expect(await r(b, 'black_right_pointing_double_triangle_with_vertical_bar')).toMatchObject({ handled: true, reason: 'skipped' });

    for (const word of ['skip', '不用了', '算了', '不管了']) {
      const h2 = await harness();
      const requestRef = { requestId: `req-${word}`, itemId: 'q-1' };
      await h2.service.askPrebuilt({ ...login, asker: 'dev-ann', requestRef, deadline: new Date(h2.clock.now.getTime() + 26 * HOUR) });
      const out = await h2.service.handleThreadReply({ channelId: 'D-ORC', threadTs: '1790000000.000100', ts: '300.1', text: word, userId: OWNER });
      expect(out).toMatchObject({ handled: true, reason: 'skipped', decision: { status: 'skipped', answeredVia: 'reply' } });
    }
  });

  it('a sensitive / system card has no Skip: skipping it picks its safe "no"', async () => {
    const h = await harness({ ownerDmOf: async () => 'D-OWNER-DM' });
    const sensitive = await h.service.ask('dev-ann', { question: 'Email the 3 partners now?', options: ['Send', 'Hold'], default: 'wait', sensitive: 'email' });
    expect(JSON.stringify(h.slack.sent.at(-1)!.blocks)).not.toContain('decision:skip');
    const out = await h.service.handleReaction({ user: OWNER, reaction: 'no_entry_sign', item: { channel: sensitive.card!.slackChannelId, ts: sensitive.card!.messageTs } });
    expect(out.decision).toMatchObject({ status: 'resolved', chosenKey: 'b' });
    const terms = await h.service.askSystem({
      kind: 'runtime_terms',
      system: { key: 'agy', defaultIsDecline: true },
      title: 'Terms',
      question: 'Antigravity CLI needs its Terms of Service accepted once. Do you agree?',
      options: ['Agree', "Don't agree"],
      default: "Don't agree",
      sensitive: 'runtime_terms',
      deadline: new Date(h.clock.now.getTime() + 24 * HOUR),
    });
    const t = await h.service.handleThreadReply({ channelId: 'D-OWNER-DM', threadTs: terms.card!.messageTs, ts: '300.2', text: '不管了', userId: OWNER });
    expect(t.decision).toMatchObject({ status: 'resolved', chosenKey: 'b' });
  });

  it('dashboard skip', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    expect(await h.service.skipFromDashboard(d.id)).toMatchObject({ status: 'skipped', answeredVia: 'dashboard', answeredBy: OWNER });
    await expect(h.service.skipFromDashboard(d.id)).rejects.toMatchObject({ status: 409 });
  });

  it('the same question is not asked again in that request / ticket for 30 days', async () => {
    const h = await harness();
    const d = await h.service.askPrebuilt({ ...login, deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    await h.service.handleInteraction(skipClick(d));
    // Same request, same words (punctuation and spacing aside): refused.
    await expect(
      h.service.askPrebuilt({ ...login, question: 'Claude Code的登录链接已经发过去了 你那边登上了吗', deadline: new Date(h.clock.now.getTime() + 26 * HOUR) }),
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("drop it, don't ask again") });
    expect(await h.service.findSkipped({ requestId: 'req-42' }, login.question)).toMatchObject({ id: d.id });
    // Another request, or another question: allowed.
    expect(await h.service.findSkipped({ requestId: 'req-43' }, login.question)).toBeNull();
    expect(await h.service.findSkipped({ requestId: 'req-42' }, 'Should I restart Ella now?')).toBeNull();
    // ask-owner on a skipped ticket question is refused too.
    const t = await h.service.ask('dev-ann', ticketAsk);
    await h.service.skipFromDashboard(t.id);
    await expect(h.service.ask('dev-ann', ticketAsk)).rejects.toMatchObject({ status: 409 });
    // After 30 days it may be asked again.
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.SKIP_DEDUPE_MS + HOUR);
    expect(await h.service.findSkipped({ requestId: 'req-42' }, login.question)).toBeNull();
  });
});

describe('bulk skip (specs/2026-10-01-decision-skip.md §3)', () => {
  beforeEach(() => DecisionService.registerKindHandler('reply_question', { onSettled: async (_d, fallback) => fallback ?? null }));
  afterEach(() => DecisionService.registerKindHandler('reply_question', null));

  const reply = (n: number, extra: Record<string, unknown> = {}) => ({
    kind: 'reply_question' as const,
    asker: 'dev-ann',
    question: `Old question number ${n} — still want it?`,
    options: [
      { key: 'a', label: 'Yes' },
      { key: 'b', label: 'No' },
    ],
    defaultKey: 'wait',
    place: { slackChannelId: 'C-BOOK', threadTs: `17900.00${n}` },
    requestRef: { requestId: `req-${n}`, itemId: `q-${n}` },
    ...extra,
  });

  /** Three yesterday's cards (2 backfilled, 1 live) and one of today. */
  async function seed(h: Harness) {
    h.clock.now = new Date(2026, 8, 30, 15, 0, 0);
    const deadline = new Date(2026, 9, 5, 12, 0);
    const b1 = await h.service.askPrebuilt({ ...reply(1, { source: 'backfill' }), deadline });
    const b2 = await h.service.askPrebuilt({ ...reply(2), deadline }); // legacy: no source, asked 3 days before it was carded
    const live = await h.service.ask('dev-ann', { question: 'Use the blue cover?', options: ['Blue', 'Red'], default: 'Blue' });
    const sensitive = await h.service.ask('tl-sam', { question: 'Email the partners now?', options: ['Send', 'Hold'], default: 'wait', sensitive: 'email' });
    h.clock.now = new Date(2026, 9, 1, 10, 0, 0);
    const today = await h.service.askPrebuilt({ ...reply(5, { source: 'backfill' }), deadline });
    return { b1, b2, live, sensitive, today };
  }

  it('dry run: reports what matches (by date and source) and changes nothing', async () => {
    const h = await harness({ openItemAskedAt: async (ref) => (ref.itemId === 'q-2' ? new Date(2026, 8, 27, 9, 0).toISOString() : undefined) });
    const s = await seed(h);
    h.slack.updates.length = 0;
    const startOfToday = new Date(2026, 9, 1, 0, 0, 0);
    const all = await h.service.skipAll({ olderThan: startOfToday, dryRun: true });
    expect(all).toMatchObject({ dryRun: true, matched: 4, settled: [] });
    expect(all.rows.map((r) => [r.id, r.source, r.outcome]).sort()).toEqual(
      [
        [s.b1.id, 'backfill', 'skipped'],
        [s.b2.id, 'backfill', 'skipped'],
        [s.live.id, 'live', 'skipped'],
        [s.sensitive.id, 'live', 'declined'],
      ].sort(),
    );
    const backfill = await h.service.skipAll({ source: 'backfill', dryRun: true });
    expect(backfill.rows.map((r) => r.id).sort()).toEqual([s.b1.id, s.b2.id, s.today.id].sort());
    expect(h.slack.updates).toHaveLength(0);
    expect(h.delivered).toHaveLength(0);
    expect((await h.service.list('open')).length).toBe(5);
  });

  it('apply: skips the matching cards, updates each card, and tells each agent ONCE', async () => {
    const h = await harness({ openItemAskedAt: async (ref) => (ref.itemId === 'q-2' ? new Date(2026, 8, 27, 9, 0).toISOString() : undefined) });
    const s = await seed(h);
    h.slack.updates.length = 0;
    const out = await h.service.skipAll({ olderThan: new Date(2026, 9, 1, 0, 0, 0) });
    expect(out.dryRun).toBe(false);
    expect(out.settled.sort()).toEqual([s.b1.id, s.b2.id, s.live.id, s.sensitive.id].sort());
    for (const id of [s.b1.id, s.b2.id, s.live.id]) expect(await h.service.get(id)).toMatchObject({ status: 'skipped', answeredVia: 'bulk', answeredBy: OWNER });
    expect(await h.service.get(s.sensitive.id)).toMatchObject({ status: 'resolved', chosenKey: 'b', answeredVia: 'bulk' });
    expect(await h.service.get(s.today.id)).toMatchObject({ status: 'open' });
    expect(h.slack.updates).toHaveLength(4);
    expect(h.slack.updates.every((u) => !hasActions(u.blocks))).toBe(true);
    // dev-ann had 3 cards: one combined note. tl-sam: its one note.
    const ann = h.delivered.filter((x) => x.session === 'dev-ann');
    expect(ann).toHaveLength(1);
    expect(ann[0].text).toMatch(/^\[DECISIONS\] The owner cleared 3 old cards of yours\. Drop each of these and don't ask again:/);
    expect(h.delivered.filter((x) => x.session === 'tl-sam')).toHaveLength(1);
    // Running it again finds nothing.
    expect(await h.service.skipAll({ olderThan: new Date(2026, 9, 1, 0, 0, 0) })).toMatchObject({ matched: 0, settled: [] });
  });

  it('source backfill leaves live cards alone', async () => {
    const h = await harness();
    const s = await seed(h);
    const out = await h.service.skipAll({ source: 'backfill' });
    // Without openItemAskedAt the legacy card (no source) is not known to be backfilled.
    expect(out.settled.sort()).toEqual([s.b1.id, s.today.id].sort());
    expect(await h.service.get(s.live.id)).toMatchObject({ status: 'open' });
    expect(await h.service.get(s.b2.id)).toMatchObject({ status: 'open' });
  });
});

describe('stale card redraw (layout revisions)', () => {
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'decision-redraw-'));
  });

  it('redraws open cards drawn before the current layout once, and leaves current/settled ones alone', async () => {
    const h = await harness();
    const asked = await h.service.ask('dev-ann', ticketAsk);
    const fresh = await h.deps.store.get(asked.id);
    expect(fresh?.card?.renderRev).toBe(DECISION_CONSTANTS.CARD_RENDER_REV);
    // Simulate a card posted by an older version (no renderRev).
    await h.deps.store.update(asked.id, (cur) => (cur.card ? { card: { ...cur.card, renderRev: undefined } } : null));
    expect(await h.service.refreshStaleCards(0)).toBe(1);
    expect(h.slack.updates).toHaveLength(1);
    expect((await h.deps.store.get(asked.id))?.card?.renderRev).toBe(DECISION_CONSTANTS.CARD_RENDER_REV);
    // Second pass: nothing left to redraw.
    expect(await h.service.refreshStaleCards(0)).toBe(0);
    expect(h.slack.updates).toHaveLength(1);
  });

  it('does nothing while Slack is disconnected', async () => {
    const h = await harness();
    const asked = await h.service.ask('dev-ann', ticketAsk);
    await h.deps.store.update(asked.id, (cur) => (cur.card ? { card: { ...cur.card, renderRev: undefined } } : null));
    h.slack.connected = false;
    expect(await h.service.refreshStaleCards(0)).toBe(0);
    expect(h.slack.updates).toHaveLength(0);
  });
});


describe('owner threads (specs/2026-10-08-owner-thread-sentinel.md)', () => {
  const browserAsk = {
    kind: 'browser_action' as const,
    asker: 'dev-ann',
    question: 'Ann wants to click "Download" on mail.google.com — it looks like a download and can\'t be undone.',
    options: [
      { key: 'a', label: 'Let it' },
      { key: 'b', label: 'No' },
    ],
    defaultKey: 'b',
    yesKey: 'a',
    sensitive: 'browser_action' as const,
  };

  it('a browser card goes into the owner thread the asker owes when its work has no thread (D-476 went top-level)', async () => {
    const h = await harness({
      workDestination: async () => ({ slackChannelId: 'C-TEAM' }),
      ownerThreadOf: async (s) => (s === 'dev-ann' ? { slackChannelId: 'C-TEAM', threadTs: '77.7' } : null),
    });
    const d = await h.service.askPrebuilt({ ...browserAsk, deadline: new Date(h.clock.now.getTime() + 2 * HOUR) });
    expect(d.card).toMatchObject({ slackChannelId: 'C-TEAM', threadTs: '77.7' });
  });

  it('the owner thread wins over the work thread; no owner thread → the work thread; neither → top-level', async () => {
    const withThread = await harness({
      workDestination: async () => ({ slackChannelId: 'C-WORK', threadTs: '50.5' }),
      ownerThreadOf: async () => ({ slackChannelId: 'C-TEAM', threadTs: '77.7' }),
    });
    const a = await withThread.service.askPrebuilt({ ...browserAsk, deadline: new Date(withThread.clock.now.getTime() + 2 * HOUR) });
    expect(a.card).toMatchObject({ slackChannelId: 'C-TEAM', threadTs: '77.7' });
    const work = await harness({ workDestination: async () => ({ slackChannelId: 'C-WORK', threadTs: '50.5' }), ownerThreadOf: async () => null });
    const w = await work.service.askPrebuilt({ ...browserAsk, deadline: new Date(work.clock.now.getTime() + 2 * HOUR) });
    expect(w.card).toMatchObject({ slackChannelId: 'C-WORK', threadTs: '50.5' });
    const none = await harness({ workDestination: async () => ({ slackChannelId: 'C-TEAM' }), ownerThreadOf: async () => null });
    const b = await none.service.askPrebuilt({ ...browserAsk, deadline: new Date(none.clock.now.getTime() + 2 * HOUR) });
    expect(b.card?.slackChannelId).toBe('C-TEAM');
    expect(b.card?.threadTs).toBeUndefined();
  });

  it("a question from a colleague's message is not put in another team's owner thread: the agent says which, a built-in card goes to its team", async () => {
    const elsewhere = { slackChannelId: 'C-STEAM', threadTs: '77.7' };
    const h = await harness({ workDestination: async () => elsewhere, ownerThreadOf: async () => elsewhere, belongsToTurn: async (_s, p) => p.slackChannelId !== 'C-STEAM' });
    const built = await h.service.askPrebuilt({ ...browserAsk, deadline: new Date(h.clock.now.getTime() + 2 * HOUR) });
    expect(built.card?.slackChannelId).toBe('C-TEAM');
    const { ticket: _t, project: _p, ...plain } = ticketAsk;
    await expect(h.service.ask('dev-ann', plain)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('--about other') });
    const other = await h.service.ask('dev-ann', { ...plain, about: 'other' });
    expect(other.card?.slackChannelId).toBe('C-TEAM');
    expect(other.card?.threadTs).toBeUndefined();
    const there = await h.service.ask('dev-ann', { ...plain, question: 'Which photos should the yearly report leave out?', about: 'thread' });
    expect(there.card).toMatchObject(elsewhere);
    await expect(h.service.ask('dev-ann', { ...plain, question: 'Is the intro too long for parents?', about: 'here' })).rejects.toMatchObject({ status: 400 });
  });

  it('tells the sentinel when a card goes up and when it settles (expiry, withdrawal)', async () => {
    const events: Array<[string, string, string]> = [];
    const h = await harness({ onCardEvent: (d, what) => void events.push([d.id, what, d.status]) });
    const d = await h.service.askPrebuilt({ ...browserAsk, deadline: new Date(h.clock.now.getTime() + 2 * HOUR) });
    await h.service.expire(d.id);
    const e = await h.service.askPrebuilt({ ...browserAsk, question: 'Ann wants to press Enter on mail.google.com.', deadline: new Date(h.clock.now.getTime() + 2 * HOUR) });
    await h.service.cancelWhere((x) => x.id === e.id, 'hold dropped');
    expect(events).toEqual([
      [d.id, 'posted', 'open'],
      [d.id, 'settled', 'expired'],
      [e.id, 'posted', 'open'],
      [e.id, 'settled', 'cancelled'],
    ]);
  });

  it('a throwing listener never breaks the card', async () => {
    const h = await harness({ onCardEvent: () => { throw new Error('boom'); } });
    const d = await h.service.askPrebuilt({ ...browserAsk, deadline: new Date(h.clock.now.getTime() + 2 * HOUR) });
    expect(d.card).toBeDefined();
  });
});

describe('card hygiene (2026-10-08: duplicates, decided topics, closed cards)', () => {
  const handled: OwnerDecision[] = [];
  beforeEach(() => {
    handled.length = 0;
    DecisionService.registerKindHandler('reply_question', {
      onSettled: async (d, fallback) => {
        handled.push(d);
        return d.status === 'cancelled' ? null : (fallback ?? null);
      },
    });
  });
  afterEach(() => DecisionService.registerKindHandler('reply_question', null));

  const place = { slackChannelId: 'C-PRO', threadTs: '1790000000.000100' };
  const question = (q: string, extra: Partial<OwnerDecision> = {}) => ({
    kind: 'reply_question' as const,
    asker: 'dev-ann',
    question: q,
    options: [
      { key: 'a', label: 'Yes' },
      { key: 'b', label: 'No' },
    ],
    defaultKey: 'wait',
    yesKey: 'a',
    place,
    ...extra,
  });
  /** A card already in the store (e.g. posted before this release), with its Slack card. */
  async function legacy(h: Harness, q: string, n: number, extra: Partial<OwnerDecision> = {}): Promise<OwnerDecision> {
    return h.deps.store.create({
      ...question(q),
      deadline: new Date(h.clock.now.getTime() + 26 * HOUR).toISOString(),
      requestedBy: 'dev-ann',
      status: 'open',
      card: { slackChannelId: place.slackChannelId, messageTs: `150.000${n}`, threadTs: place.threadTs, postedBy: 'dev-ann', ownBot: true },
      ...extra,
    });
  }

  it('an explicit ask that repeats an open card on the same ticket reuses it — no second post', async () => {
    const h = await harness();
    const first = await h.service.ask('dev-ann', ticketAsk);
    const posted = h.slack.sent.length;
    const again = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Send the draft to the three partners?' });
    expect(again).toMatchObject({ id: first.id, reused: true });
    expect(h.slack.sent).toHaveLength(posted);
    expect(await h.service.list('open')).toHaveLength(1);
    expect((await h.service.get(first.id))?.reused).toBeUndefined();
  });

  it('a similar question in a different thread / ticket is a new card', async () => {
    const h = await harness();
    const a = await h.service.askPrebuilt({ ...question('Ship the pricing page today?'), deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    const b = await h.service.askPrebuilt({
      ...question('Ship the pricing page today?', { place: { slackChannelId: 'C-PRO', threadTs: '1790000999.000100' } }),
      deadline: new Date(h.clock.now.getTime() + 26 * HOUR),
    });
    expect(b.id).not.toBe(a.id);
    expect(b.reused).toBeUndefined();
  });

  it('answering one card closes the same question still open from the same asker in that thread — the card loses its buttons', async () => {
    const h = await harness();
    const old = await legacy(h, '每周日晚 8 点（美东）自动发周报，可以吗？', 1);
    const fresh = await legacy(h, '自动发周报的时间定在每周日晚 8 点（美东），可以吗？', 2);
    const other = await legacy(h, '封面要不要换成蓝色？', 3);
    const out = await h.service.handleInteraction(click(fresh, 'a'));
    expect(out).toMatchObject({ handled: true, reason: 'resolved' });
    expect(await h.service.get(old.id)).toMatchObject({ status: 'cancelled', closedReason: `answered in ${fresh.id}` });
    expect((await h.service.get(other.id))?.status).toBe('open');
    const update = h.slack.updates.find((u) => u.ts === old.card!.messageTs)!;
    expect(hasActions(update.blocks)).toBe(false);
    expect(update.text).toContain(`✓ Closed — answered in ${fresh.id}`);
    const note = h.delivered.find((x) => x.text.includes(`[DECISION ${fresh.id}]`))!.text;
    expect(note).toContain(`Crewly closed your other open card on this (${old.id})`);
  });

  it("the owner's words in the thread close the asker's older question cards there (answered by your reply)", async () => {
    const h = await harness();
    const someoneElse = await legacy(h, '封面要不要换成蓝色？', 1, { asker: 'tl-sam', requestedBy: 'tl-sam' });
    h.clock.now = new Date(h.clock.now.getTime() + 60 * 1000);
    const older = await legacy(h, '第一版要不要包括采购入库？', 2);
    h.clock.now = new Date(h.clock.now.getTime() + 60 * 1000);
    const newest = await legacy(h, '材料包和课程是一对一吗？', 3);
    const out = await h.service.handleThreadReply({ channelId: 'C-PRO', threadTs: place.threadTs, ts: '300.1', text: '一门课可以有多个材料包；采购入库先不做', userId: OWNER });
    expect(out.decision).toMatchObject({ id: newest.id, status: 'resolved', answeredVia: 'reply' });
    expect(await h.service.get(older.id)).toMatchObject({ status: 'cancelled', closedReason: `answered by your reply to ${newest.id}` });
    expect((await h.service.get(someoneElse.id))?.status).toBe('open');
  });

  it('a sensitive card is never closed as a duplicate', async () => {
    const h = await harness();
    const sensitive = await legacy(h, 'Publish the launch post on the blog now?', 1, { sensitive: 'publish' });
    const plain = await legacy(h, 'Publish the launch post on the blog today?', 2);
    await h.service.handleInteraction(click(plain, 'a'));
    expect((await h.service.get(sensitive.id))?.status).toBe('open');
  });

  it('a closed card Slack refused to update is redrawn on a later tick until it has no buttons', async () => {
    const h = await harness();
    const d = await h.service.ask('dev-ann', ticketAsk);
    h.slack.failUpdates = true;
    await h.service.cancelWhere((x) => x.id === d.id, 'posted by mistake');
    expect(await h.service.get(d.id)).toMatchObject({ status: 'cancelled', cardSyncPending: true });
    h.slack.failUpdates = false;
    h.clock.now = new Date(h.clock.now.getTime() + 60 * 1000);
    expect(await h.service.tick()).not.toContain(d.id);
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.CARD_SYNC_RETRY_MS);
    expect(await h.service.tick()).toContain(d.id);
    const last = h.slack.updates.at(-1)!;
    expect(last.ts).toBe(d.card!.messageTs);
    expect(hasActions(last.blocks)).toBe(false);
    expect(last.text).toContain('✓ Closed — posted by mistake');
    expect((await h.service.get(d.id))?.cardSyncPending).toBeUndefined();
  });

  it('an open card whose question closed meanwhile is withdrawn on the tick: card closed, nothing posted, nobody woken', async () => {
    let reason: string | null = null;
    const h = await harness({ trackedClosed: async () => reason });
    const d = await h.service.askPrebuilt({ ...question('Ship the pricing page today?', { requestRef: { requestId: 'r1', itemId: 'q-1' } }), deadline: new Date(h.clock.now.getTime() + 26 * HOUR) });
    await h.service.tick();
    expect((await h.service.get(d.id))?.status).toBe('open');
    reason = DECISION_CONSTANTS.CLOSED_REASONS.STALE;
    const sent = h.slack.sent.length;
    const delivered = h.delivered.length;
    h.clock.now = new Date(h.clock.now.getTime() + 60 * 1000);
    expect(await h.service.tick()).not.toContain(d.id);
    h.clock.now = new Date(h.clock.now.getTime() + DECISION_CONSTANTS.MOOT_CHECK_MS);
    expect(await h.service.tick()).toContain(d.id);
    expect(await h.service.get(d.id)).toMatchObject({ status: 'cancelled', closedReason: 'no longer needed' });
    expect(hasActions(h.slack.updates.at(-1)!.blocks)).toBe(false);
    expect(h.slack.sent).toHaveLength(sent);
    expect(h.delivered).toHaveLength(delivered);
  });

  it('a ticket ask goes into the owner thread the asker owes, not the old ticket thread', async () => {
    const h = await harness({ ownerThreadOf: async (s) => (s === 'dev-ann' ? { slackChannelId: 'C-OWNER', threadTs: '88.8' } : null) });
    await h.threads.set('/proj', 'APP-12', { slackChannelId: 'C-TEAM', threadTs: '10.1', teamId: 'team-a' });
    const d = await h.service.ask('crewly-orc', ticketAsk);
    expect(d.card).toMatchObject({ slackChannelId: 'C-OWNER', threadTs: '88.8' });
  });
});


describe('owner wording (crewly#1367, crewly#1369 §3)', () => {
  it('a Chinese owner: an English question is refused; a Chinese one gets Chinese buttons and keeps its language', async () => {
    const places: unknown[] = [];
    const h = await harness({
      ownerLanguage: async (place) => {
        places.push(place);
        return 'zh';
      },
    });
    await expect(h.service.ask('dev-ann', { ...ticketAsk, ticket: undefined, project: undefined })).rejects.toThrow(/owner writes Chinese/);
    const d = await h.service.ask('dev-ann', {
      question: '要不要让 agent 发的 Gmail 先经你同意再发出？',
      options: ['Yes, merge', 'Not now'],
      default: 'wait',
      context: { requestedBy: 'Ella，10月6日', runtimeChanges: '开机后每 30 秒查一次 Gmail', link: 'https://github.com/o/r/pull/1138' },
    });
    expect(d.ownerLanguage).toBe('zh');
    expect(d.merge).toBe(true);
    expect(d.options.map((o) => o.label)).toEqual(['合并', '先不合']);
    expect(d.context?.runtimeChanges).toBe('开机后每 30 秒查一次 Gmail');
    const card = h.slack.sent.at(-1)!;
    const texts = JSON.stringify(card.blocks);
    expect(texts).toContain('明天再问');
    expect(texts).not.toContain('"Skip"');
    expect(texts).toContain('*合并后会：* 开机后每 30 秒查一次 Gmail');
    expect(places.length).toBeGreaterThan(0);
  });

  it('a merge card without runtime changes is refused', async () => {
    const h = await harness();
    await expect(h.service.ask('dev-ann', { question: 'Merge the Gmail approve-then-send change?', options: ['Merge', 'Not now'], default: 'wait' })).rejects.toThrow(/--runtime-changes/);
  });

  it('ticket ids and PR numbers never reach the card title; the ticket title is stripped before it is prepended', async () => {
    const h = await harness({
      resolveTicket: async (project, id) => ({ projectId: project, projectPath: '/proj', projectName: 'Proj', id, title: 'CREW-646 · GOAL: Gmail approve card', asker: 'dev-ann', teamId: 'team-a' }),
    });
    const d = await h.service.ask('dev-ann', { ...ticketAsk, question: 'Ship it (PR #1138)?', options: ['Ship', 'Hold'], default: 'Hold' });
    expect(d.question).toBe('Gmail approve card — Ship it?');
    expect(d.details).toEqual(['PR #1138']);
    const card = h.slack.sent.at(-1)!;
    const header = (card.blocks as unknown as Array<{ type: string; text?: { text: string } }>)[0];
    expect(header.text?.text).toBe('Gmail approve card — Ship it?');
    expect(JSON.stringify(card.blocks)).not.toMatch(/CREW-646|APP-12|GOAL:/);
    expect(JSON.stringify(card.blocks)).toContain('Details: PR #1138');
  });
});

describe('tool_permission cards (specs/2026-12-22-agent-permission-levels.md)', () => {
  const PROMPT = ['Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'Esc to cancel'].join('\n');
  const pushAsk = { agentSession: 'dev-ann', kind: 'permission' as const, toolName: 'Bash', toolInput: { command: 'git push origin main' } };
  const questionAsk = {
    agentSession: 'dev-ann',
    kind: 'question' as const,
    toolName: 'AskUserQuestion',
    toolInput: { questions: [{ question: 'Which database should the app use?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }] },
  };

  /** The real permission-ask service on the real decision service. */
  async function wired() {
    const h = await harness();
    const keys: string[] = [];
    const grants: string[] = [];
    const asks = new PermissionAskService({
      decisions: () => h.service,
      grants: { covers: async () => false, add: async (_s, tool, rule) => (grants.push(`${tool}:${rule}`), { tool, rule, grantedAt: '' }) },
      captureScreen: () => PROMPT,
      sendKey: async (_s, key) => void keys.push(key),
      agentNameOf: async () => 'Ann',
      now: () => h.clock.now.getTime(),
      logger: quiet(),
    });
    DecisionService.registerKindHandler('tool_permission', asks);
    // Load the store once before anything polls it while a card is being created.
    await h.service.list('all');
    const open = async (): Promise<OwnerDecision> => {
      for (let i = 0; i < 400; i++) {
        const [d] = (await h.service.list('open')).filter((x) => x.kind === 'tool_permission' && x.card);
        if (d) return d;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('no permission card was posted');
    };
    return { h, asks, keys, grants, open };
  }
  afterEach(() => DecisionService.registerKindHandler('tool_permission', null));

  it('stores what the card is about and posts it from the agent\'s own bot', async () => {
    const { h, asks, open } = await wired();
    void asks.ask(pushAsk);
    const d = await open();
    expect(d.permission).toMatchObject({ agentSession: 'dev-ann', agentName: 'Ann', tool: 'Bash', what: 'push code', detail: 'git push origin main' });
    expect(d.sensitive).toBeUndefined();
    expect(d.card).toMatchObject({ slackChannelId: 'C-TEAM', ownBot: true });
    const text = JSON.stringify(h.slack.sent[0].blocks);
    expect(text).toContain('Ann is waiting for your OK');
    expect(text).toContain('Ann wants to push code: git push origin main');
    for (const label of ['Allow once', 'Always allow this', "Don't allow"]) expect(text).toContain(label);
  });

  it('a tap on Allow once answers the waiting hook, and the agent gets no extra note', async () => {
    const { h, asks, keys, open } = await wired();
    const pending = asks.ask(pushAsk);
    await h.service.handleInteraction(click(await open(), 'a'));
    expect(await pending).toEqual({ behavior: 'allow' });
    expect(h.delivered).toEqual([]);
    expect(keys).toEqual([]);
  });

  it('a tap on Always allow this stores the grant', async () => {
    const { h, asks, grants, open } = await wired();
    const pending = asks.ask(pushAsk);
    await h.service.handleInteraction(click(await open(), 'b'));
    expect(await pending).toEqual({ behavior: 'allow' });
    expect(grants).toEqual(['Bash:git push']);
  });

  it('"yes" in the thread allows; words that choose nothing deny with those words', async () => {
    const yes = await wired();
    const allowed = yes.asks.ask(pushAsk);
    const a = await yes.open();
    await yes.h.service.handleThreadReply({ channelId: a.card!.slackChannelId, threadTs: a.card!.threadTs ?? a.card!.messageTs, ts: '300.1', text: 'yes', userId: OWNER });
    expect(await allowed).toEqual({ behavior: 'allow' });
    DecisionService.registerKindHandler('tool_permission', null);

    const words = await wired();
    const denied = words.asks.ask(pushAsk);
    const b = await words.open();
    await words.h.service.handleThreadReply({ channelId: b.card!.slackChannelId, threadTs: b.card!.threadTs ?? b.card!.messageTs, ts: '300.2', text: 'open a pull request for this one', userId: OWNER });
    expect(await denied).toEqual({ behavior: 'deny', message: 'The owner said not to do this. The owner wrote: "open a pull request for this one"' });
  });

  it('is answered "Don\'t allow" at its 24-hour deadline', async () => {
    const { h, asks, open } = await wired();
    const pending = asks.ask(pushAsk);
    const d = await open();
    h.clock.now = new Date(h.clock.now.getTime() + 23 * HOUR);
    expect(await h.service.tick()).not.toContain(d.id);
    h.clock.now = new Date(h.clock.now.getTime() + 2 * HOUR);
    expect(await h.service.tick()).toContain(d.id);
    expect(await pending).toEqual({ behavior: 'deny', message: 'The owner did not answer in time, so the answer is no.' });
  });

  it('a skip is a no', async () => {
    const { h, asks, open } = await wired();
    const pending = asks.ask(pushAsk);
    await h.service.skipFromDashboard((await open()).id);
    expect(((await pending) as PermissionAnswer).behavior).toBe('deny');
  });

  it('a detached card that is allowed later presses Enter and sends the agent nothing', async () => {
    const { h, asks, keys, open } = await wired();
    expect(await asks.ask({ ...pushAsk, waitMs: 100 })).toBeNull();
    const d = await open();
    await h.service.chooseFromDashboard(d.id, 'a');
    expect(keys).toEqual(['enter']);
    expect(h.delivered).toEqual([]);
  });

  it('a detached card that is refused later presses Escape and tells the agent', async () => {
    const { h, asks, keys, open } = await wired();
    expect(await asks.ask({ ...pushAsk, waitMs: 100 })).toBeNull();
    await h.service.chooseFromDashboard((await open()).id, 'c');
    expect(keys).toEqual(['escape']);
    expect(h.delivered).toEqual([{ session: 'dev-ann', text: '[PERMISSION] The owner said not to do this: git push origin main. Do not work around it; say what you will do instead, or ask.' }]);
  });

  it('abandon withdraws the card', async () => {
    const { h, asks, open } = await wired();
    let askId = '';
    const pending = asks.ask({ ...pushAsk, onOpen: (id) => (askId = id) });
    const d = await open();
    for (let i = 0; i < 400 && !askId; i++) await new Promise((r) => setTimeout(r, 10));
    expect(await asks.abandon(askId)).toBe(true);
    expect(await pending).toBeNull();
    const [after] = (await h.service.list('all')).filter((x) => x.id === d.id);
    expect(after).toMatchObject({ status: 'cancelled', closedReason: "Answered in the agent's terminal, or the agent stopped." });
    expect(h.delivered).toEqual([]);
  });

  it('a question card answers with the chosen label and never picks one at the deadline', async () => {
    const first = await wired();
    const answered = first.asks.ask(questionAsk);
    const q = await first.open();
    expect(q.defaultKey).toBe(DECISION_CONSTANTS.WAIT_DEFAULT);
    await first.h.service.handleInteraction(click(q, 'b'));
    expect(await answered).toEqual({ behavior: 'answer', question: 'Which database should the app use?', label: 'SQLite' });
    DecisionService.registerKindHandler('tool_permission', null);

    const second = await wired();
    let settled = false;
    void second.asks.ask(questionAsk).then(() => (settled = true));
    const late = await second.open();
    second.h.clock.now = new Date(second.h.clock.now.getTime() + 30 * HOUR);
    await second.h.service.tick();
    await new Promise((r) => setTimeout(r, 50));
    const [after] = (await second.h.service.list('all')).filter((x) => x.id === late.id);
    expect(after.chosenKey).toBeUndefined();
    expect(after.status).toBe('open');
    expect(settled).toBe(false);
    await second.asks.abandon(after.permission!.askId);
  });
});

describe('member move (specs/2026-11-27-move-team-member.md)', () => {
  it('hands only the open questions the moved agent asked to its new team', async () => {
    const h = await harness();
    const mine = await h.service.ask('dev-ann', ticketAsk);
    const other = await h.service.ask('crewly-orc', { ...ticketAsk, ticket: 'APP-13', question: 'Send the follow-up email to the partners on Friday?' });
    await h.deps.store.update(other.id, () => ({ teamId: 'team-a', asker: 'tl-sam' }));
    const settled = await h.service.ask('dev-ann', { ...ticketAsk, ticket: 'APP-14', question: 'Publish the partner page this week?' });
    await h.service.cancelWhere((d) => d.id === settled.id);

    const moved = await h.service.reassignTeam(new Set(['dev-ann']), 'team-a', 'team-b');

    expect(moved).toEqual([mine.id]);
    expect((await h.deps.store.get(mine.id))?.teamId).toBe('team-b');
    expect((await h.deps.store.get(other.id))?.teamId).toBe('team-a');
    expect((await h.deps.store.get(settled.id))?.teamId).toBe('team-a');
  });
});
