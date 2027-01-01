import type { Request, Response, NextFunction } from 'express';

jest.mock('./chat.controller.js', () => ({
  agentResponse: jest.fn(),
  deliverAgentReplyToConversation: jest.fn(),
  isAgentsOwnConversation: jest.fn(),
}));

import { OrcReplyRouteService } from '../../services/orc/orc-reply-route.service.js';
import {
  OwnerMessageWatchdogService,
  setOwnerMessageWatchdog,
} from '../../services/messaging/owner-message-watchdog.service.js';
import { createAgentReplyHandler, withDeliveredPromises, type AgentReplyDeps } from './agent-reply.controller.js';
import type { WorkDestinationDeps } from '../../services/orc/work-item-destination.wiring.js';
import { deliverReply, resetReplyDeliveryGuardForTesting, type ReplyDeliveryDeps } from '../../services/orc/reply-destination.wiring.js';
import { AgentPromptReferenceService } from '../../services/orc/agent-prompt-reference.service.js';
import { setOwnerCompletionReport } from '../../services/orc/owner-completion-report.service.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import type { LatestInput } from '../../services/orc/reply-destination-resolver.js';

/**
 * The agent's latest input, as the turn-trigger tracker would report it.
 * Default (undefined): the owner message noted on OrcReplyRouteService, so
 * an answer with no ids goes where that message came from. A test sets it
 * to say the agent is answering something else (message-routing audit
 * 2026-10-18: the resolver no longer guesses "the newest owner turn").
 */
let latestOverride: LatestInput | null | undefined;

function latestFromNotedOwnerMessage(session: string): LatestInput | null {
  const o = OrcReplyRouteService.getInstance().getLastOrigin(session);
  if (!o) return null;
  return { kind: 'owner', at: o.receivedAt, conversationId: o.conversationId, ...(o.slackThreadKey ? { thread: o.slackThreadKey } : {}) };
}

/** In-memory work-destination collaborators (spec 2026-10-01 §6). */
function makeWorkDeps(over: Partial<WorkDestinationDeps> & { items?: WorkItem[]; teamChannel?: { slackChannelId: string; teamId: string } | null } = {}) {
  const threads = new Map<string, { slackChannelId: string; threadTs: string; teamId?: string }>();
  let ts = 1790100000;
  const post = jest.fn(async (r: { target: string }) => ({ channelId: r.target, messageTs: `${ts++}.000100` }));
  const wd: WorkDestinationDeps = {
    poolItems: async () => over.items ?? [],
    ownerOrigin: (s) => OrcReplyRouteService.getInstance().getLastOrigin(s),
    now: () => Date.now(),
    teamChannelOf: async () => (over.teamChannel === undefined ? { slackChannelId: 'C0TEAM1', teamId: 'team-1' } : over.teamChannel),
    ticketThreads: () => ({
      get: async (p, id) => threads.get(`${p}#${id}`) ?? null,
      set: async (p, id, t) => {
        const k = `${p}#${id}`;
        if (!threads.has(k)) threads.set(k, t);
        return threads.get(k)!;
      },
    }),
    ticketInfo: async (_p, id) => ({ title: `Title of ${id}`, team: null }),
    post: post as unknown as WorkDestinationDeps['post'],
    ...over,
  };
  return { wd, post, threads };
}

function mockRes() {
  const res: Partial<Response> & { statusCode: number; body: unknown } = { statusCode: 200, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res as Response;
  });
  res.json = jest.fn((b: unknown) => {
    res.body = b;
    return res as Response;
  });
  return res as Response & { statusCode: number; body: unknown };
}

function req(body: Record<string, unknown>, session = 'ella'): Request {
  return { body, headers: session ? { 'x-agent-session': session } : {} } as unknown as Request;
}

/**
 * The resolver's collaborators for these tests: chat ids from the test's
 * ownership fake, origins from the real OrcReplyRouteService, pool items and
 * Slack posts from the work-destination fake, no owner DM.
 */
function replyDeliveryFor(deps: AgentReplyDeps): ReplyDeliveryDeps {
  const wdP = deps.workDestination();
  return {
    resolver: {
      getMessage: (id) => (id === 'root-3' ? { id, channelId: 'room-1' } : null),
      ownsConversation: (s, c) => deps.ownsConversation(s, c),
      slackChannelOfConversation: () => null,
      conversationOfSlackThread: () => null,
      requestTicket: async () => null,
      projectTicket: async () => null,
      decision: async () => null,
      workItem: async (id) => (await (await wdP).poolItems()).find((w) => w.id === id) ?? null,
      poolItems: async () => (await wdP).poolItems(),
      turnOrigin: (s) => OrcReplyRouteService.getInstance().getLastOrigin(s),
      latestInput: (s) => (latestOverride === undefined ? latestFromNotedOwnerMessage(s) : latestOverride),
      promptReference: () => undefined,
      owesOwner: () => false,
      lastDelivered: () => undefined,
      ownerDm: async () => null,
      now: () => Date.now(),
    },
    deliverToConversation: deps.deliver as unknown as ReplyDeliveryDeps['deliverToConversation'],
    workDestination: () => wdP,
  };
}

function makeDeps(over: Partial<AgentReplyDeps> = {}) {
  const deliver = jest.fn(async (input: { conversationId: string }) => (input.conversationId === 'broken' ? null : `msg-${input.conversationId}`));
  const agentResponse = jest.fn(async (_req: Request, res: Response) => {
    res.status(201).json({ success: true, via: 'agent-response' });
  });
  const postOrcSlack = jest.fn(async () => '1790.9');
  const deps: AgentReplyDeps = {
    agentResponse,
    deliver: deliver as unknown as AgentReplyDeps['deliver'],
    ownsConversation: async (_s, c) => c === 'dm-ella' || c === 'room-1' || c === 'broken',
    postOrcSlack,
    decisionTarget: async (id) => ({ ok: false, decisionId: id, error: 'no such card' }),
    workDestination: async () => makeWorkDeps().wd,
    deliverReply: (input) => deliverReply(input, replyDeliveryFor(deps)),
    ...over,
  };
  if (!over.deliverReply) deps.deliverReply = (input) => deliverReply(input, replyDeliveryFor(deps));
  return { deps, deliver: deps.deliver as unknown as jest.Mock, agentResponse, postOrcSlack };
}

const next: NextFunction = jest.fn();

describe('POST /api/chat/reply', () => {
  beforeEach(() => {
    latestOverride = undefined;
    resetReplyDeliveryGuardForTesting();
    OrcReplyRouteService.resetInstance();
    setOwnerMessageWatchdog(null);
    OrcReplyRouteService.getInstance().noteDelivery('ella', '[CHAT:dm-ella] <steve@Ella>\n[SLACK-THREAD:D0DM:1790000000.000100]\n\nupdate the sheet');
  });

  it('no ids → delivered to the conversation and Slack thread the message came from', async () => {
    const { deps, deliver } = makeDeps();
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'Done — sheet updated.' }), res, next);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'dm-ella', thread: 'D0DM:1790000000.000100', agentSession: 'ella', content: 'Done — sheet updated.' }),
    );
    expect(res.statusCode).toBe(201);
  });

  it('--drive goes to the Drive mode session (the phone), not Slack; its refusals keep their status', async () => {
    const driveReply = jest.fn(async () => ({ conversationId: 'c1', closed: false }));
    const { deps, deliver } = makeDeps({ driveReply });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: '发了。', drive: 'drv_abcdefghijkl', recap: true }), res, next);
    expect(driveReply).toHaveBeenCalledWith('ella', 'drv_abcdefghijkl', { text: '发了。', interim: false, recap: true });
    expect(deliver).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(201);
    driveReply.mockRejectedValueOnce(Object.assign(new Error('You have no open Drive mode conversation'), { status: 404 }));
    const res2 = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'x', drive: 'drv_abcdefghijkl' }), res2, next);
    expect(res2.statusCode).toBe(404);
  });

  it('--drive --ack is the quick first phase: interim, marked ack', async () => {
    const driveReply = jest.fn(async () => ({ conversationId: 'c1', closed: false }));
    const { deps } = makeDeps({ driveReply });
    await createAgentReplyHandler(deps)(req({ content: 'On it.', drive: 'drv_abcdefghijkl', ack: true }), mockRes(), next);
    expect(driveReply).toHaveBeenCalledWith('ella', 'drv_abcdefghijkl', { text: 'On it.', interim: true, recap: false, ack: true });
  });

  it('wrong / legacy conversation id → a loud error, not the origin (#1136)', async () => {
    const { deps, deliver } = makeDeps();
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'answer', conversationId: 'conv-legacy' }), res, next);
    expect(deliver).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
  });

  it('explicit correct ids win', async () => {
    const { deps, deliver } = makeDeps();
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'answer', conversationId: 'room-1', thread: 'root-3' }), res, next);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'room-1', thread: 'root-3' }));
  });

  it('explicit ids that cannot be delivered are an error, not a fall back to the origin (#1136)', async () => {
    const { deps, deliver } = makeDeps();
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'answer', conversationId: 'broken' }), res, next);
    expect(deliver).not.toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'dm-ella' }));
    expect(res.statusCode).toBe(409);
  });

  it('status markers → the orchestrator status path', async () => {
    const { deps, deliver, agentResponse } = makeDeps();
    const res = mockRes();
    const r = req({ content: '[DONE] sheet updated' });
    await createAgentReplyHandler(deps)(r, res, next);
    expect(deliver).not.toHaveBeenCalled();
    expect(agentResponse).toHaveBeenCalled();
    expect(r.body).toEqual({ content: '[DONE] sheet updated', senderName: 'ella', senderType: 'agent' });
  });

  it('--none closes the watched owner message and posts nothing', async () => {
    const watchdog = new OwnerMessageWatchdogService({ isBusy: () => false, nudge: async () => ({ outcome: 'sent' }), postNote: async () => true });
    watchdog.track({
      surface: 'slack',
      slackChannelId: 'D0DM',
      threadTs: '1790000000.000100',
      sourceTs: '1790000000.000100',
      chatChannelId: 'dm-ella',
      responsible: 'ella',
      recipients: ['ella'],
      required: true,
      text: 'fyi the meeting moved',
    });
    setOwnerMessageWatchdog(watchdog);
    const { deps, deliver } = makeDeps();
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ none: true }), res, next);
    expect(deliver).not.toHaveBeenCalled();
    expect(res.body).toEqual({ success: true, data: { closed: 1 } });
    expect(watchdog.size).toBe(0);
  });

  describe('--none --delivered (CREW-2112)', () => {
    it.each([
      [{ closed: 1 }, { none: true, ticket: 'TKT-298', delivered: 'post-1234' }, 200],
      [{ closed: 0, reason: 'post is not in the thread' }, { none: true, ticket: 'TKT-298', delivered: 'post-1234' }, 409],
      [{ closed: 1 }, { none: true, delivered: 'post-1234' }, 409],
      [{ closed: 1 }, { none: true, ticket: 'TKT-298', item: 'c-1' }, 409],
    ])('%j for %j answers %i and posts nothing', async (out, body, status) => {
      const ticketDelivered = jest.fn(async () => out);
      const { deps, deliver } = makeDeps({ ticketDelivered });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req(body), res, next);
      expect(res.statusCode).toBe(status);
      expect(deliver).not.toHaveBeenCalled();
      if ('ticket' in body && 'delivered' in body) expect(ticketDelivered).toHaveBeenCalledWith('ella', 'TKT-298', 'post-1234', []);
    });

    it('passes the named items through', async () => {
      const ticketDelivered = jest.fn(async () => ({ closed: 2 }));
      const { deps } = makeDeps({ ticketDelivered });
      await createAgentReplyHandler(deps)(req({ none: true, ticket: 'TKT-298', delivered: 'post-1234', item: 'c-1,c-2' }), mockRes(), next);
      expect(ticketDelivered).toHaveBeenCalledWith('ella', 'TKT-298', 'post-1234', ['c-1', 'c-2']);
    });
  });

  describe('--none with --ticket (CREW-1078)', () => {
    const owed = () => {
      const watchdog = new OwnerMessageWatchdogService({ isBusy: () => false, nudge: async () => ({ outcome: 'sent' }), postNote: async () => true });
      watchdog.track({ surface: 'slack', slackChannelId: 'D0DM', threadTs: '1790000000.000100', sourceTs: '1790000000.000100', chatChannelId: 'dm-ella', responsible: 'ella', recipients: ['ella'], required: true, text: 'unrelated question' });
      setOwnerMessageWatchdog(watchdog);
      return watchdog;
    };
    const run = async (ticketNoReply: AgentReplyDeps['ticketNoReply']) => {
      const settleNoReply = jest.fn(async () => 0);
      const { deps, deliver } = makeDeps({ ticketNoReply, settleNoReply });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req({ none: true, ticket: 'TKT-865' }), res, next);
      expect(deliver).not.toHaveBeenCalled();
      return { body: res.body as { success: boolean; data: Record<string, unknown> }, settleNoReply };
    };

    it('reports what the ticket closed, and leaves what is owed elsewhere alone', async () => {
      const watchdog = owed();
      const { body, settleNoReply } = await run(async () => ({ closed: 1, ticket: 'TKT-865', status: 'done', chatChannelId: 'room-9', message: 'closed it' }));
      expect(body.data).toEqual({ closed: 1, ticket: 'TKT-865', ticketStatus: 'done', message: 'closed it' });
      expect(watchdog.size).toBe(1);
      expect(settleNoReply).not.toHaveBeenCalled();
    });

    it("also waives the owed message when the turn came from the ticket's own conversation", async () => {
      const watchdog = owed();
      const { body, settleNoReply } = await run(async () => ({ closed: 0, ticket: 'TKT-865', status: 'waiting_confirmation', chatChannelId: 'dm-ella', message: 'TKT-865 is still waiting for the owner: his review.' }));
      expect(body.data.closed).toBe(1);
      expect(body.data.message).toBe('TKT-865 is still waiting for the owner: his review. Also closed 1 owed message(s) from this turn.');
      expect(watchdog.size).toBe(0);
      expect(settleNoReply).toHaveBeenCalled();
    });

    it('closed 0 on a named ticket always carries a message: pending, unknown, or unchecked', async () => {
      const pending = await run(async () => ({ closed: 0, ticket: 'TKT-865', status: 'waiting_confirmation', chatChannelId: 'room-9', message: 'still waiting' }));
      expect(pending.body.data).toMatchObject({ closed: 0, message: 'still waiting' });
      const unknown = await run(async () => null);
      expect(unknown.body.data).toMatchObject({ closed: 0, ticket: 'TKT-865' });
      expect(unknown.body.data.message).toContain('not a chat ticket');
      const broken = await run(async () => {
        throw new Error('store down');
      });
      expect(broken.body.data.message).toContain('store down');
    });
  });

  it('nothing to reply to (no work, no owner message, no team channel) → 409 with a plain error', async () => {
    const { deps } = makeDeps({ workDestination: async () => makeWorkDeps({ teamChannel: null }).wd });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'hello' }, 'owen'), res, next);
    expect(res.statusCode).toBe(409);
  });

  it('delivery impossible → 409, never filed as status', async () => {
    const { deps, agentResponse } = makeDeps({ deliver: jest.fn(async () => null) as unknown as AgentReplyDeps['deliver'] });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'answer' }), res, next);
    expect(res.statusCode).toBe(409);
    expect(agentResponse).not.toHaveBeenCalled();
  });

  it('the orchestrator answering a Slack-bridged turn posts in that Slack thread', async () => {
    OrcReplyRouteService.getInstance().noteDelivery('crewly-orc', '[CHAT:conv-orc:abcd1234] hi [SLACK:D0MASTER:1790.5]');
    const { deps, postOrcSlack, deliver } = makeDeps();
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'On it.' }, 'crewly-orc'), res, next);
    expect(postOrcSlack).toHaveBeenCalledWith({ channelId: 'D0MASTER', threadTs: '1790.5', text: 'On it.' });
    expect(deliver).not.toHaveBeenCalled();
  });

  it('the orchestrator answering a chat turn goes through its own chat routing', async () => {
    OrcReplyRouteService.getInstance().noteDelivery('crewly-orc', '[CHAT:conv-orc:abcd1234] hi');
    const { deps, agentResponse } = makeDeps();
    const res = mockRes();
    const r = req({ content: 'On it.' }, 'crewly-orc');
    await createAgentReplyHandler(deps)(r, res, next);
    expect(agentResponse).toHaveBeenCalled();
    // Unnamed: the harness places the post (agent-response defaults to the turn origin).
    expect(r.body).toEqual(expect.objectContaining({ senderType: 'orchestrator' }));
    expect(r.body.conversationId).toBeUndefined();
  });

  describe('the orchestrator naming a decision (reply --decision)', () => {
    const card = { ok: true as const, decisionId: 'D-178', slackChannelId: 'D0OWNER', threadTs: '1796.8', thread: 'D0OWNER:1796.8' };

    it('answers in the card thread even when its turn came from another Slack thread', async () => {
      OrcReplyRouteService.getInstance().noteDelivery('crewly-orc', '[CHAT:colleague-orc:abcd1234] hi [SLACK:D0COLLEAGUE:1790.5]');
      const { deps, postOrcSlack, agentResponse } = makeDeps({ decisionTarget: async () => card });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req({ content: 'Context.', decision: 'D-178' }, 'crewly-orc'), res, next);
      expect(postOrcSlack).toHaveBeenCalledWith({ channelId: 'D0OWNER', threadTs: '1796.8', text: 'Context.' });
      expect(agentResponse).not.toHaveBeenCalled();
    });

    it('a card thread that has a chat conversation goes through chat routing with the decision named', async () => {
      OrcReplyRouteService.getInstance().noteDelivery('crewly-orc', '[CHAT:colleague-orc:abcd1234] hi [SLACK:D0COLLEAGUE:1790.5]');
      const { deps, postOrcSlack, agentResponse } = makeDeps({ decisionTarget: async () => ({ ...card, conversationId: 'orc-dm' }) });
      const r = req({ content: 'Context.', decision: 'D-178' }, 'crewly-orc');
      await createAgentReplyHandler(deps)(r, mockRes(), next);
      expect(postOrcSlack).not.toHaveBeenCalled();
      expect(agentResponse).toHaveBeenCalled();
      expect(r.body).toEqual(expect.objectContaining({ decisionId: 'D-178' }));
    });

    it('a card that cannot take the post refuses it and posts nowhere', async () => {
      OrcReplyRouteService.getInstance().noteDelivery('crewly-orc', '[CHAT:colleague-orc:abcd1234] hi [SLACK:D0COLLEAGUE:1790.5]');
      const { deps, postOrcSlack, agentResponse, deliver } = makeDeps({ decisionTarget: async (id) => ({ ok: false, decisionId: id, error: 'no thread' }) });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req({ content: 'Context.', decision: 'D-178' }, 'crewly-orc'), res, next);
      expect(res.statusCode).toBe(409);
      expect(postOrcSlack).not.toHaveBeenCalled();
      expect(agentResponse).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
    });
  });

  it('the orchestrator\'s named thread and work item are passed on for placement', async () => {
    const { deps, agentResponse } = makeDeps();
    const r = req({ content: 'Owen is done.', thread: 'C0X:1790.1', workItemId: 'wi-1' }, 'crewly-orc');
    await createAgentReplyHandler(deps)(r, mockRes(), next);
    expect(agentResponse).toHaveBeenCalled();
    expect(r.body).toEqual(expect.objectContaining({ slackThread: 'C0X:1790.1', workItemId: 'wi-1' }));
  });

  it('rejects anonymous calls and empty text', async () => {
    const { deps } = makeDeps();
    const res1 = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'x' }, ''), res1, next);
    expect(res1.statusCode).toBe(400);
    const res2 = mockRes();
    await createAgentReplyHandler(deps)(req({ content: '  ' }), res2, next);
    expect(res2.statusCode).toBe(400);
  });
});

describe('POST /api/chat/reply — work-item destinations (spec 2026-10-01 §6)', () => {
  const HOUR = 60 * 60 * 1000;

  function wi(over: Partial<WorkItem>): WorkItem {
    return {
      id: 'wi-1',
      type: 'cron_run',
      owner: 'orchestrator',
      target: 'atlas',
      title: 'steveswiki quarterly review',
      status: 'running',
      createdAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
      startedAt: new Date(Date.now() - 4 * 60 * 1000).toISOString(),
      retryCount: 0,
      maxRetries: 3,
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      ...over,
    } as WorkItem;
  }

  beforeEach(() => {
    latestOverride = undefined;
    resetReplyDeliveryGuardForTesting();
    OrcReplyRouteService.resetInstance();
    setOwnerMessageWatchdog(null);
  });

  it('scheduled output with a stale owner thread → a NEW top-level post in the team channel, not the old thread', async () => {
    // The owner last asked Atlas in a #pro-think-tank thread, 3 hours ago.
    OrcReplyRouteService.getInstance().noteDelivery(
      'atlas',
      '[CHAT:room-think] <steve@Atlas>\n[SLACK-THREAD:C0THINK:1790000000.000100]\n\nthoughts?',
      Date.now() - 3 * HOUR,
    );
    // The scheduled run was handed over after that: it is what Atlas answers.
    latestOverride = { kind: 'dispatch', workItemId: 'wi-1', at: Date.now() };
    const work = makeWorkDeps({
      items: [wi({ triggerId: 'trig-1', metadata: { origin: { kind: 'trigger', triggerId: 'trig-1', topic: 'steveswiki quarterly review' } } })],
    });
    const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'Q3 review: 12 notes, 3 stale.' }, 'atlas'), res, next);
    expect(deliver).not.toHaveBeenCalled();
    expect(work.post).toHaveBeenCalledTimes(1);
    expect(work.post).toHaveBeenCalledWith(
      expect.objectContaining({ agentSession: 'atlas', target: 'C0TEAM1', newTopLevel: true, text: '*steveswiki quarterly review*\nQ3 review: 12 notes, 3 stale.' }),
    );
    expect(work.post.mock.calls[0][0]).not.toHaveProperty('threadTs');
    expect(res.statusCode).toBe(201);
    expect((res.body as { data: { destination: string } }).data.destination).toBe('new-top-level');
  });

  it('reply --work-item tells the owner-report service about that item (CREW-503); an interim post does not', async () => {
    const noteWorkItemReply = jest.fn();
    setOwnerCompletionReport({ noteWorkItemReply } as never);
    try {
      const work = makeWorkDeps({ items: [wi({ id: 'wi-fu', triggerId: 'trig-1' })] });
      const { deps } = makeDeps({ workDestination: async () => work.wd });
      await createAgentReplyHandler(deps)(req({ content: 'Cover is done.', workItemId: 'wi-fu' }, 'atlas'), mockRes(), next);
      expect(noteWorkItemReply).toHaveBeenCalledWith('wi-fu');

      noteWorkItemReply.mockClear();
      await createAgentReplyHandler(deps)(req({ content: 'Working on it.', workItemId: 'wi-fu', interim: true }, 'atlas'), mockRes(), next);
      expect(noteWorkItemReply).not.toHaveBeenCalled();
    } finally {
      setOwnerCompletionReport(null);
    }
  });

  it('a fresh owner message newer than the work item → that same thread (existing path)', async () => {
    const work = makeWorkDeps({ items: [wi({ triggerId: 'trig-1' })] });
    OrcReplyRouteService.getInstance().noteDelivery('atlas', '[CHAT:room-think] <steve@Atlas>\n[SLACK-THREAD:C0THINK:1790000000.000100]\n\nhow is it going?');
    const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'Halfway.' }, 'atlas'), res, next);
    expect(work.post).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'room-think', thread: 'C0THINK:1790000000.000100' }));
  });

  it('ticket work → the ticket thread, created on first post and reused after', async () => {
    const work = makeWorkDeps({ items: [wi({ type: 'project_task', triggerId: undefined, metadata: { projectTicket: { projectPath: '/p/app', id: 'APP-12' } } })] });
    const { deps } = makeDeps({ workDestination: async () => work.wd });
    await createAgentReplyHandler(deps)(req({ content: 'Draft is ready.' }, 'atlas'), mockRes(), next);
    // Root, then the answer in its thread.
    expect(work.post).toHaveBeenCalledTimes(2);
    expect(work.post.mock.calls[0][0]).toEqual(expect.objectContaining({ target: 'C0TEAM1', text: '*APP-12 · Title of APP-12*', newTopLevel: true }));
    const rootTs = (await work.post.mock.results[0].value).messageTs;
    expect(work.post.mock.calls[1][0]).toEqual(expect.objectContaining({ target: 'C0TEAM1', threadTs: rootTs, text: 'Draft is ready.' }));
    expect(work.threads.get('/p/app#APP-12')).toEqual(expect.objectContaining({ slackChannelId: 'C0TEAM1', threadTs: rootTs }));

    await createAgentReplyHandler(deps)(req({ content: 'Sent for review.' }, 'atlas'), mockRes(), next);
    expect(work.post).toHaveBeenCalledTimes(3);
    expect(work.post.mock.calls[2][0]).toEqual(expect.objectContaining({ threadTs: rootTs, text: 'Sent for review.' }));
  });

  it("a trigger's destination is honoured (thread)", async () => {
    const work = makeWorkDeps({
      items: [wi({ metadata: { origin: { kind: 'trigger', triggerId: 't', destination: 'C0WIKI99:1790000500.000200', topic: 'wiki' } } })],
    });
    const { deps } = makeDeps({ workDestination: async () => work.wd });
    await createAgentReplyHandler(deps)(req({ content: 'Done.' }, 'atlas'), mockRes(), next);
    expect(work.post).toHaveBeenCalledWith(expect.objectContaining({ target: 'C0WIKI99', threadTs: '1790000500.000200', text: 'Done.' }));
  });

  it('explicit ids win over the work item destination', async () => {
    OrcReplyRouteService.getInstance().noteDelivery('ella', '[CHAT:dm-ella] <steve@Ella>\n\nhi', Date.now() - 3 * HOUR);
    const work = makeWorkDeps({ items: [wi({ target: 'ella', triggerId: 't' })] });
    const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'answer', conversationId: 'room-1', thread: 'root-3' }, 'ella'), res, next);
    expect(work.post).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'room-1', thread: 'root-3' }));
  });

  /**
   * Was: a new top-level post in the team channel. That was a guess — the
   * agent named no destination and answers nothing (message-routing audit
   * 2026-10-18): it is refused; a new thread is asked for with --new-thread.
   */
  it('no current work and no fresh owner message → refused (409), nothing posted', async () => {
    const work = makeWorkDeps();
    const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'FYI: the build is green again.' }, 'owen'), res, next);
    expect(work.post).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
  });

  it('--new-thread "<title>" → new top-level post opened with the title', async () => {
    const work = makeWorkDeps();
    const { deps } = makeDeps({ workDestination: async () => work.wd });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'Found 3 broken links.', newThread: 'Wiki link audit' }, 'owen'), res, next);
    expect(work.post).toHaveBeenCalledWith(expect.objectContaining({ target: 'C0TEAM1', newTopLevel: true, text: '*Wiki link audit*\nFound 3 broken links.' }));
    expect(res.statusCode).toBe(201);
  });

  /**
   * 2026-10-18 (NECINA): the owner's new channel post is already its own
   * thread. An agent answering it with --new-thread opened a second thread,
   * and the owner's post was noted as unanswered.
   */
  describe('--new-thread while the owner post is owed', () => {
    function owe(threadTs: string, receivedAt = Date.now()) {
      const watchdog = new OwnerMessageWatchdogService({ isBusy: () => false, nudge: async () => ({ outcome: 'sent' }), postNote: async () => true });
      watchdog.track({
        surface: 'slack',
        slackChannelId: 'C0ROOM',
        threadTs,
        sourceTs: '1790000500.000100',
        chatChannelId: 'room-1',
        messageId: 'root-3',
        responsible: 'ella',
        recipients: ['ella'],
        required: false,
        text: 'can you plan a promo video from this?',
        receivedAt,
      });
      setOwnerMessageWatchdog(watchdog);
    }

    it('the owner post is a new channel post → answered under it, no new thread', async () => {
      owe('1790000500.000100');
      const work = makeWorkDeps();
      const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req({ content: 'On it — plan first.', newThread: 'Promo video plan' }), res, next);
      expect(work.post).not.toHaveBeenCalled();
      expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'room-1', thread: 'root-3' }));
      expect(res.statusCode).toBe(201);
    });

    it('the owner message is a reply inside a thread → the new thread is opened', async () => {
      owe('1790000400.000100');
      const work = makeWorkDeps();
      const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req({ content: 'Separate topic.', newThread: 'Wiki link audit' }), res, next);
      expect(work.post).toHaveBeenCalledWith(expect.objectContaining({ newTopLevel: true }));
      expect(deliver).not.toHaveBeenCalled();
    });

    it('the owner post is older than the window → the new thread is opened', async () => {
      owe('1790000500.000100', Date.now() - 2 * 60 * 60 * 1000);
      const work = makeWorkDeps();
      const { deps } = makeDeps({ workDestination: async () => work.wd });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req({ content: 'Separate topic.', newThread: 'Wiki link audit' }), res, next);
      expect(work.post).toHaveBeenCalledWith(expect.objectContaining({ newTopLevel: true }));
    });
  });

  it('--new-thread with no team channel → 409', async () => {
    const { deps } = makeDeps({ workDestination: async () => makeWorkDeps({ teamChannel: null }).wd });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'x', newThread: 'T' }, 'owen'), res, next);
    expect(res.statusCode).toBe(409);
  });

  /**
   * Was: fell back to the agent's last owner conversation. The answer to
   * scheduled work does not belong there (message-routing audit 2026-10-18:
   * no implicit fallbacks): the failure is reported to the agent instead.
   */
  it('a Slack failure at the work destination is reported, never moved to the last owner conversation', async () => {
    OrcReplyRouteService.getInstance().noteDelivery('atlas', '[CHAT:dm-atlas] <steve@Atlas>\n\nhi', Date.now() - 3 * HOUR);
    latestOverride = { kind: 'dispatch', workItemId: 'wi-1', at: Date.now() };
    const work = makeWorkDeps({ items: [wi({ triggerId: 't' })], post: jest.fn(async () => { throw new Error('not_in_channel'); }) });
    const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'done' }, 'atlas'), res, next);
    expect(deliver).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
    expect((res.body as { error: string }).error).toMatch(/posting to Slack failed \(not_in_channel\).*reply --conversation <id> --thread <thread>/);
  });

  /**
   * 2026-10-01: the owner asked Atlas in the #morning-brief thread; Atlas
   * delegated to Sage and then verified Sage's work. The verify item had no
   * origin, so the answer fell back to another thread. With the origin
   * inherited down the chain, the answer goes to the owner's thread.
   */
  describe('origin inherited by delegate + verify items', () => {
    const briefOrigin = { kind: 'owner', conversationId: 'room-brief', slackChannelId: 'C0BRIEF', threadTs: '1790856242.596149' };

    it('the verify item\'s owner origin wins over the agent\'s own (unrelated) last owner thread', async () => {
      // Atlas's newest owner turn: an unrelated Blender-video thread, 3 h ago.
      OrcReplyRouteService.getInstance().noteDelivery(
        'atlas',
        '[CHAT:room-brief] <steve@Atlas>\n[SLACK-THREAD:C0BRIEF:1790883820.388009]\n\nthis blender video?',
        Date.now() - 3 * HOUR,
      );
      latestOverride = { kind: 'dispatch', workItemId: 'del:verify:del', at: Date.now() };
      const verify = wi({ id: 'del:verify:del', type: 'review', owner: 'team_lead', title: 'Verify: Starship launches', metadata: { verifyOf: 'del', origin: briefOrigin } });
      const work = makeWorkDeps({ items: [verify] });
      const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req({ content: 'Verified: the 1,800 figure is a price model.' }, 'atlas'), res, next);
      expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'room-brief', thread: 'C0BRIEF:1790856242.596149' }));
      expect(work.post).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(201);
    });

    /**
     * Was: a new top-level post with a topic line. Moving the owner's answer
     * out of the thread they asked in is a guess (message-routing audit
     * 2026-10-18): it is refused, with the explicit alternatives.
     */
    it('when the origin conversation will not take it → refused (409), never the last thread or a new top-level post', async () => {
      OrcReplyRouteService.getInstance().noteDelivery('sage', '[CHAT:room-old] <steve@Sage>\n[SLACK-THREAD:C0OLD:1790000000.000100]\n\nold question', Date.now() - 3 * HOUR);
      latestOverride = { kind: 'dispatch', workItemId: 'del', at: Date.now() };
      const delegate = wi({ id: 'del', type: 'delegate', target: 'sage', owner: 'team_lead', title: 'Starship launches note', metadata: { origin: briefOrigin } });
      const work = makeWorkDeps({ items: [delegate] });
      const deliver = jest.fn(async (_i: { conversationId: string }) => null);
      const { deps } = makeDeps({ workDestination: async () => work.wd, deliver: deliver as unknown as AgentReplyDeps['deliver'] });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req({ content: 'Note is ready.' }, 'sage'), res, next);
      expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'room-brief' }));
      expect(deliver).not.toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'room-old' }));
      expect(work.post).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(409);
      expect((res.body as { error: string }).error).toMatch(/room-brief .*did not take it.*reply --conversation <id> --thread <thread>/);
    });

    /** Was: a new top-level post. An item that names no place is refused (audit 2026-10-18). */
    it('current work with no origin → refused (409), never the last owner thread or a new top-level post', async () => {
      OrcReplyRouteService.getInstance().noteDelivery('sage', '[CHAT:room-old] <steve@Sage>\n[SLACK-THREAD:C0OLD:1790000000.000100]\n\nold question', Date.now() - 3 * HOUR);
      latestOverride = { kind: 'dispatch', workItemId: 'x', at: Date.now() };
      const work = makeWorkDeps({ items: [wi({ id: 'x', type: 'delegate', target: 'sage', owner: 'team_lead', title: 'Pricing table' })] });
      const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
      const res = mockRes();
      await createAgentReplyHandler(deps)(req({ content: 'Table done.' }, 'sage'), res, next);
      expect(deliver).not.toHaveBeenCalled();
      expect(work.post).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(409);
      expect((res.body as { error: string }).error).toMatch(/work item x names no conversation or thread/);
    });
  });
});

/**
 * specs/2026-10-02-harness-owned-routing.md — references and the prompt the
 * harness last sent (TKT-187: Owen's follow-up was answered top-level because
 * an unrelated cron item was the newest running work).
 */
describe('POST /api/chat/reply — references (2026-10-02)', () => {
  const cron: WorkItem = {
    id: 'cron-1', type: 'cron_run', owner: 'orchestrator', target: 'owen', title: 'daily digest', status: 'running',
    createdAt: new Date(Date.now() - 60_000).toISOString(), startedAt: new Date(Date.now() - 60_000).toISOString(),
    retryCount: 0, maxRetries: 3, inputTokens: 0, outputTokens: 0, cost: 0,
    metadata: { origin: { kind: 'trigger', triggerId: 't', topic: 'daily digest' } },
  } as WorkItem;

  beforeEach(() => {
    latestOverride = undefined;
    resetReplyDeliveryGuardForTesting();
    OrcReplyRouteService.resetInstance();
    AgentPromptReferenceService.resetInstance();
    setOwnerMessageWatchdog(null);
  });

  function withTicket(deps: AgentReplyDeps, prompted: boolean): ReplyDeliveryDeps {
    const base = replyDeliveryFor(deps);
    return {
      ...base,
      resolver: {
        ...base.resolver,
        requestTicket: async (n) => (n === 187 ? { id: 'req-187', label: 'TKT-187', conversationId: 'room-ce', threadRootId: 'root-ce', slackChannelId: 'C0C2Y1FRCP7', threadTs: '1790897084.888289' } : null),
        promptReference: () => (prompted ? { reference: { ticket: 'TKT-187' }, at: Date.now(), marker: '[FOLLOW-UP TKT-187]' } : undefined),
        lastDelivered: () => (prompted ? '[FOLLOW-UP TKT-187] The work you promised the owner is ready' : undefined),
      },
    };
  }

  it('reply --ticket TKT-187 → the ticket thread, marked as the ticket delivery', async () => {
    const work = makeWorkDeps({ items: [cron] });
    const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
    deps.deliverReply = (input) => deliverReply(input, withTicket(deps, false));
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'Preview: https://x', ticket: 'TKT-187' }, 'owen'), res, next);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'room-ce', thread: 'C0C2Y1FRCP7:1790897084.888289', metadata: { deliversTicket: 'TKT-187' } }));
    expect(work.post).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(201);
    expect((res.body as { data: { via: string } }).data.via).toBe('ticket');
  });

  it('a bare reply after a [FOLLOW-UP TKT-187] prompt follows the ticket, not the newest running cron item', async () => {
    const work = makeWorkDeps({ items: [cron] });
    const { deps, deliver } = makeDeps({ workDestination: async () => work.wd });
    deps.deliverReply = (input) => deliverReply(input, withTicket(deps, true));
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'Here it is.' }, 'owen'), res, next);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 'room-ce' }));
    expect(work.post).not.toHaveBeenCalled();
  });

  it('an unknown reference → 409 with the command to run', async () => {
    const { deps } = makeDeps();
    deps.deliverReply = (input) => deliverReply(input, withTicket(deps, false));
    const res = mockRes();
    await createAgentReplyHandler(deps)(req({ content: 'x', ticket: 'TKT-999' }, 'owen'), res, next);
    expect(res.statusCode).toBe(409);
    expect((res.body as { error: string }).error).toBe('Your message was NOT delivered: there is no ticket TKT-999. Run: reply "<your message>"');
  });
});

describe('withDeliveredPromises (reply --none on a delivered promise)', () => {
  const base = { closed: 0, ticket: 'TKT-170', status: 'running' as const, message: 'TKT-170 is running: no confirmation is pending on it.' };
  it('counts and says what it closed; leaves the answer alone otherwise', () => {
    expect(withDeliveredPromises(base, 1)).toMatchObject({ closed: 1, message: `Closed 1 promise already delivered in the thread. ${base.message}` });
    expect(withDeliveredPromises(base, 0)).toBe(base);
    expect(withDeliveredPromises(null, 2)).toBeNull();
  });
});
