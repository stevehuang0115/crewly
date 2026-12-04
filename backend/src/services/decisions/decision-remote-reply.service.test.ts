/**
 * A card answered by typing in its thread, delivered to another machine: two
 * real decision services (A holds the card, B receives the Slack message), a
 * fake relay between them and a fake Slack Web API.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { DECISION_REMOTE_REPLY_CONSTANTS as C } from '../../constants.js';
import type { OwnerDecision } from '../../types/decision.types.js';
import type { ComponentLogger } from '../core/logger.service.js';
import { DecisionStore } from './decision-store.js';
import { TicketThreadStore } from './ticket-thread-store.js';
import { DecisionService, type DecisionServiceDeps, type ThreadReplyMessage } from './decision.service.js';
import { DecisionRemoteReplyService, type RawThreadMessage, type RemoteReplyDeps, type RemoteThreadReply } from './decision-remote-reply.service.js';

const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as ComponentLogger;
const OWNER = 'U0OWNER';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'decision-remote-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** Slack as both machines see it. */
function fakeSlack() {
  const thread: RawThreadMessage[] = [];
  const reads: string[] = [];
  let down = false;
  const fetchImpl = (async (url: string) => {
    reads.push(String(url));
    return { json: async () => (down ? { ok: false } : { ok: true, messages: thread }) };
  }) as unknown as typeof fetch;
  return { thread, reads, fetchImpl, setDown: (v: boolean) => void (down = v) };
}

async function machine(name: string, slack: ReturnType<typeof fakeSlack>) {
  const delivered: string[] = [];
  await fs.mkdir(path.join(dir, name), { recursive: true });
  let n = 0;
  const deps: DecisionServiceDeps = {
    store: new DecisionStore(path.join(dir, `${name}.json`), () => new Date(2026, 9, 1, 10, 0, 0)),
    threads: TicketThreadStore.inHome(path.join(dir, name)),
    slack: () => ({ isConnected: () => true, sendMessage: async () => `100.${String(++n).padStart(4, '0')}`, updateMessage: async () => undefined }),
    instanceId: () => name,
    isOwner: (u) => u === OWNER,
    ownerUserId: () => OWNER,
    userName: async () => 'Steve',
    identityOf: async () => ({ botToken: 'xoxb-bot' }),
    teamChannelOf: async () => 'C0TEAM',
    teamOf: async () => 'team-a',
    resolveTicket: async (project, id) => ({ projectId: project, projectPath: '/proj', id, title: 'Move hosting', asker: 'dev-ann', teamId: 'team-a' }),
    markTicketAsked: async () => undefined,
    logTicket: async () => undefined,
    deliverToAgent: async (_s, text) => {
      delivered.push(text);
      return true;
    },
    closeWatchdog: () => undefined,
    now: () => new Date(2026, 9, 1, 10, 0, 0),
    logger: quiet,
  };
  return { service: new DecisionService(deps), delivered };
}

/** A holds an open card; B holds nothing; B's `send` hands the payload to A. */
async function twoMachines(over: Partial<RemoteReplyDeps> = {}) {
  const slack = fakeSlack();
  const a = await machine('mini', slack);
  const b = await machine('laptop', slack);
  const card = await a.service.ask('crewly-orc', {
    question: 'Move the site to Cloudflare?',
    options: ['Move to Cloudflare', 'Stay'],
    default: 'Stay',
    ticket: 'APP-1',
    project: 'p1',
  });
  const { slackChannelId: channel, messageTs: cardTs, threadTs: cardThread } = card.card!;
  const threadTs = cardThread ?? cardTs;
  const value = JSON.stringify({ d: card.id, o: 'a', i: 'mini' });
  slack.thread.push({ ts: cardTs, thread_ts: cardThread, bot_id: 'B1', blocks: [{ type: 'actions', elements: [{ action_id: 'decision:a', value }] }] });

  let clock = 1_000_000;
  const common = { isConfiguredOwner: (u: string) => u === OWNER, tokens: async () => ['xoxb-bot'], fetchImpl: slack.fetchImpl, now: () => clock, logger: quiet };
  const holder = new DecisionRemoteReplyService({ ...common, service: a.service, instanceId: () => 'mini', send: async () => false, ...over });
  const wire: Array<{ to: string; reply: RemoteThreadReply }> = [];
  const receiver = new DecisionRemoteReplyService({
    ...common,
    service: b.service,
    instanceId: () => 'laptop',
    send: async (to, reply) => {
      wire.push({ to, reply });
      return true;
    },
  });
  const ownerTypes = (text: string, extra: Partial<RawThreadMessage> = {}): ThreadReplyMessage => {
    const ts = `${cardTs.split('.')[0]}.9${String(slack.thread.length).padStart(3, '0')}`;
    slack.thread.push({ ts, thread_ts: threadTs, user: OWNER, text, ...extra });
    return { channelId: channel, threadTs, ts, text, userId: extra.user ?? OWNER };
  };
  const status = async (): Promise<OwnerDecision> => (await a.service.listSince(0)).find((d) => d.id === card.id)!;
  return { a, b, slack, card, channel, threadTs, holder, receiver, wire, ownerTypes, status, tick: (ms: number) => void (clock += ms) };
}

describe('owner types the answer, machine B gets it, machine A holds the card', () => {
  it('resolves on A as a reply, with only ids on the wire', async () => {
    const t = await twoMachines();
    const message = t.ownerTypes('Move to Cloudflare');
    expect(await t.receiver.forward(message)).toEqual(['mini']);
    expect(t.wire).toEqual([{ to: 'mini', reply: { channel: t.channel, ts: message.ts, threadTs: t.threadTs } }]);
    await t.holder.receive(t.wire[0]!.reply);
    expect(await t.status()).toMatchObject({ status: 'resolved', answeredVia: 'reply' });
    expect(t.a.delivered.join('\n')).toContain('Move to Cloudflare');
  });

  it('does not forward a hand-off copy, an agent’s message or someone else’s', async () => {
    const t = await twoMachines();
    const m = t.ownerTypes('Move to Cloudflare');
    expect(await t.receiver.forward({ ...m, handoffTo: 'dev-ann' })).toEqual([]);
    expect(await t.receiver.forward({ ...m, authorAgentSession: 'dev-ann' })).toEqual([]);
    expect(await t.receiver.forward({ ...m, userId: 'U0OTHER' })).toEqual([]);
    expect(t.slack.reads).toHaveLength(0);
    expect(t.wire).toHaveLength(0);
  });
});

describe('what never resolves', () => {
  it('relayed text: A reads Slack, not what the sender says', async () => {
    const t = await twoMachines();
    // An agent relays the owner's words: in Slack the message is a bot's.
    const relayed = t.ownerTypes('Move to Cloudflare', { bot_id: 'B2', app_id: 'A1', user: 'U0BOT' });
    await t.holder.receive({ channel: t.channel, ts: relayed.ts, threadTs: t.threadTs, text: 'Move to Cloudflare', userId: OWNER });
    // And a nudge naming a message that is not there at all.
    await t.holder.receive({ channel: t.channel, ts: '999999999999.1', threadTs: t.threadTs, text: 'Move to Cloudflare', user: OWNER });
    expect(t.slack.reads.length).toBeGreaterThan(0);
    expect((await t.status()).status).toBe('open');
  });

  it('words on the wire are never read: the answer is what Slack holds', async () => {
    const t = await twoMachines();
    const m = t.ownerTypes('Stay');
    await t.holder.receive({ channel: t.channel, ts: m.ts, threadTs: t.threadTs, text: 'Move to Cloudflare', userId: OWNER });
    expect(t.a.delivered.join('\n')).toContain('Stay');
    expect(t.a.delivered.join('\n')).not.toContain('Move to Cloudflare');
  });

  it.each<[string, Partial<RawThreadMessage>]>([
    ['someone who is not the owner', { user: 'U0OTHER' }],
    ['a message posted by an app with the owner id', { app_id: 'A1' }],
    ['a bot message', { bot_id: 'B2' }],
    ['a system subtype', { subtype: 'bot_message' }],
    ['a message of another thread', { thread_ts: '1.000001' }],
    ['a file with no words', { text: '', subtype: 'file_share' }],
  ])('%s', async (_name, extra) => {
    const t = await twoMachines();
    const m = t.ownerTypes('Move to Cloudflare', extra);
    expect(await t.holder.receive({ channel: t.channel, ts: m.ts, threadTs: t.threadTs })).toBeNull();
    expect(t.slack.reads).toHaveLength(1);
    expect((await t.status()).status).toBe('open');
  });

  it('a hand-off copy given to the reply rules directly', async () => {
    const t = await twoMachines();
    const m = t.ownerTypes('Move to Cloudflare');
    expect(await t.a.service.handleThreadReply({ ...m, handoffTo: 'dev-ann' })).toMatchObject({ handled: false, reason: 'a hand-off copy' });
    expect((await t.status()).status).toBe('open');
    // The same words from Slack itself still count.
    await t.a.service.handleThreadReply(m);
    expect((await t.status()).status).toBe('resolved');
  });

  it('A looks nothing up without an open card in that thread, or for junk', async () => {
    const t = await twoMachines();
    const m = t.ownerTypes('Move to Cloudflare');
    const base = { channel: t.channel, ts: m.ts, threadTs: t.threadTs };
    expect(await t.holder.receive({ ...base, threadTs: '5.000001' })).toBeNull();
    expect(await t.holder.receive({ ...base, channel: 'C0ELSE' })).toBeNull();
    expect(await t.holder.receive({ ...base, ts: '1.000001' })).toBeNull(); // before the card
    expect(await t.holder.receive({ ...base, channel: 'C0TEAM&latest=1' })).toBeNull();
    expect(await t.holder.receive(null)).toBeNull();
    expect(t.slack.reads).toHaveLength(0);
  });

  it('a message older than an earlier answer in the thread', async () => {
    const t = await twoMachines();
    const m = t.ownerTypes('Move to Cloudflare');
    const later = new Date((Number(m.ts) + 60) * 1000).toISOString();
    const stored = await t.status();
    const answered = { ...stored, id: 'D-900', status: 'resolved' as const, resolvedAt: later };
    const holder = new DecisionRemoteReplyService({
      service: { listSince: async () => [stored, answered], handleThreadReply: jest.fn() },
      instanceId: () => 'mini',
      isConfiguredOwner: () => true,
      tokens: async () => ['xoxb-bot'],
      send: async () => false,
      fetchImpl: t.slack.fetchImpl,
      logger: quiet,
    });
    expect(await holder.receive({ channel: t.channel, ts: m.ts, threadTs: t.threadTs })).toBeNull();
    expect(t.slack.reads).toHaveLength(0);
  });
});

describe('a flood of nudges', () => {
  it('reads a message once, and at most READS_PER_MINUTE in all', async () => {
    const t = await twoMachines();
    const base = { channel: t.channel, threadTs: t.threadTs };
    const stranger = t.ownerTypes('hello', { user: 'U0OTHER' });
    for (let i = 0; i < 5; i++) await t.holder.receive({ ...base, ts: stranger.ts });
    expect(t.slack.reads).toHaveLength(1);
    for (let i = 0; i < C.READS_PER_MINUTE * 3; i++) await t.holder.receive({ ...base, ts: `999999999999.${i + 1}` });
    expect(t.slack.reads).toHaveLength(C.READS_PER_MINUTE);
    t.tick(61_000);
    await t.holder.receive({ ...base, ts: '999999999998.1' });
    expect(t.slack.reads).toHaveLength(C.READS_PER_MINUTE + 1);
  });

  it('may try again after Slack could not be read', async () => {
    const t = await twoMachines();
    const m = t.ownerTypes('Move to Cloudflare');
    const nudge = { channel: t.channel, ts: m.ts, threadTs: t.threadTs };
    t.slack.setDown(true);
    await t.holder.receive(nudge);
    t.slack.setDown(false);
    await t.holder.receive(nudge);
    expect((await t.status()).status).toBe('resolved');
  });
});
