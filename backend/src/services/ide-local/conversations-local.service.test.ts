import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChatV2Service } from '../chat-v2/chat-v2.service.js';
import { openChatDatabase } from '../chat-v2/sqlite/chat-db.js';
import { loadChatV2Config } from '../chat-v2/config.js';
import type { ComponentLogger } from '../core/logger.service.js';
import { ConversationsLocalService, previewOf, LocalTalkError, validateTalkSend, type LocalRoster } from './conversations-local.service.js';

const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as ComponentLogger;
const OWNER = 'dev-user-001';

/** Harness: the real chat store in memory, a controllable clock. */
function setup(roster: Partial<LocalRoster> = {}) {
  const state = { clock: 1_800_000_000_000 };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-conv-'));
  const chat = new ChatV2Service({
    config: loadChatV2Config({}),
    db: openChatDatabase({ dbPath: ':memory:', inMemory: true, skipIntegrityCheck: true }),
    now: () => state.clock,
  });
  const deliver = jest.fn(async () => undefined);
  const make = () =>
    new ConversationsLocalService({
      home,
      instanceId: 'inst',
      rows: chat.getCloudOutbox(),
      chat,
      roster: async () => ({
        deviceName: 'My Mac',
        agents: [{ agentSession: 'crewly-orc@inst', displayName: 'Orc' }, { agentSession: 'dev-ella', displayName: 'Ella' }, { agentSession: 'dev-ella' }],
        awake: ['dev-ella'],
        ...roster,
      }),
      deliver,
      now: () => state.clock,
      logger: quiet,
    });
  /** Something said in an agent's DM, as the chat service records it. */
  const say = (agentSession: string, text: string, from: 'user' | 'agent' = 'agent') => {
    const { channel } = chat.ensureDmChannel({ agentSession, principal: { userId: OWNER, source: 'oss' } });
    state.clock += 1_000;
    return chat.recordTurn({ channelId: channel.id, senderType: from, senderId: from === 'agent' ? agentSession : OWNER, content: text, metadata: { source: from === 'agent' ? 'reply-tool' : 'web' } }).message;
  };
  return { state, home, chat, deliver, make, say };
}

describe('ConversationsLocalService', () => {
  const homes: string[] = [];
  const harness = (roster?: Partial<LocalRoster>) => {
    const h = setup(roster);
    homes.push(h.home);
    return h;
  };
  afterAll(() => homes.forEach((h) => fs.rmSync(h, { recursive: true, force: true })));

  it('loads what was said before it started and follows what is said after', () => {
    const h = harness();
    h.say('dev-ella', 'before');
    const service = h.make();
    expect(service.start()).toBe(1);
    expect(service.start()).toBe(1);
    const live = h.say('dev-ella', 'after');
    const page = service.store.timeline('inst:dev-ella');
    expect(page.messages.map((m) => m.text)).toEqual(['after', 'before']);
    expect(page.messages[0]).toMatchObject({
      id: live.id,
      localId: live.id,
      instanceId: 'inst',
      agentKey: 'inst:dev-ella',
      direction: 'out',
      senderKind: 'agent',
      sender: { id: 'dev-ella', name: '' },
      channel: { kind: 'dm' },
      source: 'crewly-chat',
    });
    service.stop();
    h.say('dev-ella', 'unheard');
    expect(service.store.size()).toBe(2);
  });

  it('lists every agent with its last message, newest conversation first', async () => {
    const h = harness();
    const service = h.make();
    service.start();
    h.say('dev-ella', 'x'.repeat(200));
    h.say('gone-agent', 'still here');
    const agents = await service.listAgents();
    expect(agents.map((a) => a.agentSession)).toEqual(['gone-agent', 'dev-ella', 'crewly-orc']);
    expect(agents[1]).toEqual({
      agentKey: 'inst:dev-ella',
      instanceId: 'inst',
      deviceName: 'My Mac',
      agentSession: 'dev-ella',
      displayName: 'Ella',
      machinePresence: 'online',
      machineOnline: true,
      awake: true,
      ingest: true,
      talk: true,
      lastMessage: { textPreview: `${'x'.repeat(140)}…`, at: new Date(h.state.clock - 1_000).toISOString(), source: 'crewly-chat', senderKind: 'agent' },
      readAt: expect.any(String),
    });
    expect(agents[2]).toMatchObject({ displayName: 'Orc', awake: false, lastMessage: null });
    expect(agents[0]).toMatchObject({ displayName: 'gone-agent', awake: false });
  });

  it('reports awake as unknown when the computer cannot tell', async () => {
    const h = harness({ awake: undefined });
    const service = h.make();
    service.start();
    expect((await service.listAgents()).every((a) => a.awake === null)).toBe(true);
  });

  it('remembers how far the owner has read, across restarts, never moving back or ahead of now', async () => {
    const h = harness();
    const service = h.make();
    service.start();
    const opened = h.state.clock;
    expect((await service.listAgents())[0]!.readAt).toBe(new Date(opened).toISOString());
    h.state.clock += 10_000;
    expect(await service.markRead('inst:dev-ella', opened + 5_000)).toEqual({ readAt: new Date(opened + 5_000).toISOString() });
    expect(await service.markRead('inst:dev-ella', opened + 1_000)).toEqual({ readAt: new Date(opened + 5_000).toISOString() });
    expect(await service.markRead('inst:dev-ella', opened + 99_000_000)).toEqual({ readAt: new Date(h.state.clock).toISOString() });
    const again = h.make();
    again.start();
    const ella = (await again.listAgents()).find((a) => a.agentSession === 'dev-ella');
    expect(ella?.readAt).toBe(new Date(h.state.clock).toISOString());
    expect(fs.statSync(path.join(h.home, 'ide-local', 'conversation-reads.json')).isFile()).toBe(true);
  });

  describe('send', () => {
    it('records the owner\'s message as a Cloud Talk turn and hands it to the agent', async () => {
      const h = harness();
      const service = h.make();
      service.start();
      const since = service.store.head();
      const sent = await service.send('inst:dev-ella', { text: 'ship it', clientMessageId: 'c-1' });
      expect(sent.status).toBe('sent');
      expect(sent.message).toMatchObject({
        agentKey: 'inst:dev-ella',
        source: 'cloud-talk',
        direction: 'in',
        senderKind: 'owner',
        text: 'ship it',
        clientMessageId: 'c-1',
        delivery: { state: 'delivered' },
        channel: { kind: 'dm' },
      });
      await new Promise((r) => setImmediate(r));
      expect(h.deliver).toHaveBeenCalledTimes(1);
      const [channel, message] = h.deliver.mock.calls[0] as unknown as [{ id: string; type: string }, { id: string; content: string }];
      expect(channel.id).toBe(sent.message.channel.localId);
      expect(message).toMatchObject({ id: sent.message.id, content: 'ship it' });
      // The open stream sees it, and so does the timeline.
      const stream = await service.store.stream(since, 0);
      expect(stream.events).toHaveLength(1);
      expect(stream.events[0]).toMatchObject({ type: 'message', clientMessageId: 'c-1', message: { id: sent.message.id } });
      expect(service.store.timeline('inst:dev-ella').messages[0]!.id).toBe(sent.message.id);
    });

    it('answers a repeated send with the same message and pages the agent once', async () => {
      const h = harness();
      const service = h.make();
      service.start();
      const first = await service.send('inst:dev-ella', { text: 'once', clientMessageId: 'c-2' });
      const again = await service.send('inst:dev-ella', { text: 'once', clientMessageId: 'c-2' });
      expect(again.message.id).toBe(first.message.id);
      await new Promise((r) => setImmediate(r));
      expect(h.deliver).toHaveBeenCalledTimes(1);
      await expect(service.send('inst:crewly-orc', { text: 'once', clientMessageId: 'c-2' })).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    });

    it('refuses an agent that is not on this computer', async () => {
      const h = harness();
      const service = h.make();
      service.start();
      for (const key of ['other:dev-ella', 'inst:nobody', 'inst:', 'dev-ella']) {
        await expect(service.send(key, { text: 'hi', clientMessageId: 'c-3' })).rejects.toBeInstanceOf(LocalTalkError);
        await expect(service.send(key, { text: 'hi', clientMessageId: 'c-3' })).rejects.toMatchObject({ status: 404, code: 'agent_not_found' });
      }
      expect(h.deliver).not.toHaveBeenCalled();
      expect(service.store.size()).toBe(0);
    });

    it('reaches the orchestrator under its local name', async () => {
      const h = harness();
      const service = h.make();
      service.start();
      const sent = await service.send('inst:crewly-orc', { text: 'plan', clientMessageId: 'c-4' });
      expect(sent.message.agentKey).toBe('inst:crewly-orc');
    });

    it('still answers when handing over fails', async () => {
      const h = harness();
      h.deliver.mockRejectedValueOnce(new Error('agent asleep'));
      const service = h.make();
      service.start();
      await expect(service.send('inst:dev-ella', { text: 'hi', clientMessageId: 'c-5' })).resolves.toMatchObject({ status: 'sent' });
      await new Promise((r) => setImmediate(r));
    });
  });
});

describe('validateTalkSend', () => {
  it('accepts what the IDE sends', () => {
    expect(validateTalkSend({ text: 'hi', clientMessageId: 'a.b:c-1', source: 'cloud-talk', inputMode: 'text' })).toEqual({ ok: true, text: 'hi', clientMessageId: 'a.b:c-1' });
  });
  it.each([
    [null, 'body must be a JSON object'],
    [{ text: '  ', clientMessageId: 'c' }, 'text is required'],
    [{ text: 'x'.repeat(8001), clientMessageId: 'c' }, 'text must be at most 8000 characters'],
    [{ text: 'hi' }, 'clientMessageId is required (1-128 chars of A-Z a-z 0-9 . _ : -)'],
    [{ text: 'hi', clientMessageId: 'bad id' }, 'clientMessageId is required (1-128 chars of A-Z a-z 0-9 . _ : -)'],
    [{ text: 'hi', clientMessageId: 'c', source: 'slack' }, "source must be 'cloud-talk'"],
    [{ text: 'hi', clientMessageId: 'c', inputMode: 'mime' }, "inputMode must be 'voice' or 'text'"],
  ])('refuses %j', (body, error) => {
    expect(validateTalkSend(body)).toEqual({ ok: false, error });
  });
});

describe('previewOf', () => {
  const file = '[Slack File: /Users/me/.crewly/tmp/slack-files/F0D07AB0UKF-Audio_Clip.m4a (Audio Clip.m4a, audio/mp4, 184KB)]';
  const hint = '[Hint: voice/audio or video file — use the transcribe-audio skill: {"audioFile":"/Users/me/.crewly/tmp/slack-files/F0D07AB0UKF-Audio_Clip.m4a"}. If it answers "needsSetup": true, tell the user.]';
  it('previews an owner\'s message by their words or their files, never by a line added for the agent', () => {
    expect(previewOf(`听听这个\n${file}\n${hint}`, 'owner')).toBe('听听这个');
    expect(previewOf(`${file}\n${hint}`, 'owner')).toBe('Audio Clip.m4a');
    expect(previewOf(`${file}\n${hint}`, 'human')).toBe('Audio Clip.m4a');
    expect(previewOf('x'.repeat(200), 'owner')).toBe(`${'x'.repeat(140)}…`);
  });
  it('leaves an agent\'s message as it is', () => {
    expect(previewOf('See [Hint: this] note', 'agent')).toBe('See [Hint: this] note');
  });
});
