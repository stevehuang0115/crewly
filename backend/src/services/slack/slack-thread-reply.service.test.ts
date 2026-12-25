import { SLACK_THREAD_REPLY_CONSTANTS } from '../../constants.js';
import type { SlackIncomingMessage, SlackOutgoingMessage } from '../../types/slack.types.js';
import { OwnerFilesError } from '../file-handoff/owner-message-files.js';
import { SlackThreadReplyError, SlackThreadReplyService, type SlackThreadReplyDeps } from './slack-thread-reply.service.js';

describe('SlackThreadReplyService', () => {
  let sent: SlackOutgoingMessage[];
  let delivered: SlackIncomingMessage[];
  let failWith: string[];
  let uploaded: unknown[];
  let clock: number;
  let deps: SlackThreadReplyDeps;
  const make = (over: Partial<SlackThreadReplyDeps> = {}): SlackThreadReplyService => new SlackThreadReplyService({ ...deps, ...over });
  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'ok';
    } catch (err) {
      return err instanceof SlackThreadReplyError ? `${err.code}:${err.status}` : `other: ${String(err)}`;
    }
  };
  const input = { agentSession: 'evership-eve', channelId: 'C0EVERSHIP', threadTs: '1766359510.123456', text: 'Make the **roof** lighter' };

  beforeEach(() => {
    sent = [];
    delivered = [];
    failWith = [];
    uploaded = [];
    clock = 1_000_000;
    deps = {
      isConnected: () => true,
      sendMessage: async (m) => {
        sent.push(m);
        const fail = failWith.shift();
        if (fail) throw Object.assign(new Error(fail), { data: { error: fail } });
        return `1766359600.00000${sent.length}`;
      },
      ownerUserId: () => 'UOWNER',
      ownerName: async () => 'Steve',
      agentBotToken: async () => 'xoxb-agent',
      takeFiles: async (text, ids) => [text, ...ids.map((id) => `[Slack Image: /files/${id}/roof.png, image/png]`)].filter(Boolean).join('\n'),
      filesDir: () => '/files',
      uploadFile: async (f) => void uploaded.push(f),
      deliver: (m) => delivered.push(m),
      errorCode: (err) => (err as { data?: { error?: string } }).data?.error ?? 'unknown',
      now: () => clock,
    };
  });

  it('posts the words into the thread under the owner\'s name, then hands them to the agent as the owner\'s message there', async () => {
    const out = await make().reply(input);
    expect(out).toEqual({ ts: '1766359600.000001' });
    expect(sent).toEqual([{ channelId: 'C0EVERSHIP', text: '*Steve* (from Crewly): Make the *roof* lighter', threadTs: '1766359510.123456', skipChatV2Mirror: true, notAnAnswer: true }]);
    expect(delivered).toEqual([
      { id: 'portal-C0EVERSHIP-1766359600.000001', type: 'message', text: 'Make the **roof** lighter', userId: 'UOWNER', channelId: 'C0EVERSHIP', ts: '1766359600.000001', threadTs: '1766359510.123456', teamId: '', eventTs: '1766359600.000001', source: 'cloud' },
    ]);
  });

  it('uses the agent\'s own app in a direct message and names the agent for the bridge', async () => {
    await make().reply({ ...input, channelId: 'D0EVEDM01' });
    expect(sent[0]).toMatchObject({ channelId: 'D0EVEDM01', botToken: 'xoxb-agent' });
    expect(delivered[0]).toMatchObject({ channelId: 'D0EVEDM01', agentSession: 'evership-eve', userId: 'UOWNER' });
    expect(await code(make({ agentBotToken: async () => null }).reply({ ...input, channelId: 'D0EVEDM01' }))).toBe('no_agent_bot:409');
  });

  it('falls back to the agent\'s app when the workspace bot is not in the room, and delivers nothing when Slack refuses', async () => {
    failWith = ['not_in_channel'];
    await make().reply(input);
    expect(sent.map((m) => m.botToken)).toEqual([undefined, 'xoxb-agent']);
    expect(delivered).toHaveLength(1);
    failWith = ['missing_scope'];
    expect(await code(make().reply(input))).toBe('post_failed:502');
    expect(delivered).toHaveLength(1);
  });

  it('answers a repeat of the same portal message from the first, for a while', async () => {
    const svc = make();
    const a = await svc.reply({ ...input, clientMessageId: 'c1' });
    const [b, c] = await Promise.all([svc.reply({ ...input, clientMessageId: 'c1' }), svc.reply({ ...input, clientMessageId: 'c2' })]);
    expect(b).toEqual(a);
    expect(c.ts).not.toBe(a.ts);
    expect(sent).toHaveLength(2);
    clock += SLACK_THREAD_REPLY_CONSTANTS.REPEAT_WINDOW_MS + 1;
    await svc.reply({ ...input, clientMessageId: 'c1' });
    expect(sent).toHaveLength(3);
  });

  it('refuses what it cannot act on: bad input, Slack not connected, owner not known', async () => {
    const svc = make();
    expect(await code(svc.reply({ ...input, text: '  ' }))).toBe('invalid:400');
    expect(await code(svc.reply({ ...input, channelId: '../etc' }))).toBe('invalid:400');
    expect(await code(svc.reply({ ...input, threadTs: 'now' }))).toBe('invalid:400');
    expect(await code(svc.reply({ ...input, agentSession: '' }))).toBe('invalid:400');
    expect(await code(svc.reply({ ...input, text: 'x'.repeat(SLACK_THREAD_REPLY_CONSTANTS.MAX_TEXT_LENGTH + 1) }))).toBe('invalid:400');
    expect(await code(make({ isConnected: () => false }).reply(input))).toBe('not_connected:409');
    expect(await code(make({ ownerUserId: () => null }).reply(input))).toBe('owner_unknown:409');
    expect(sent).toHaveLength(0);
    expect(delivered).toHaveLength(0);
  });

  it('files go to the agent as paths under the words, and to Slack as names in the post and files in the thread', async () => {
    failWith = ['not_in_channel'];
    await make().reply({ ...input, text: 'This roof', ownerFiles: ['hf_abcdefghijklmnopqrstuv'] });
    expect(sent[1]!.text).toBe('*Steve* (from Crewly): This roof\n📎 roof.png');
    expect(delivered[0]!.text).toBe('This roof\n[Slack Image: /files/hf_abcdefghijklmnopqrstuv/roof.png, image/png]');
    // The app that could post the words posts the file too.
    expect(uploaded).toEqual([{ channelId: 'C0EVERSHIP', filePath: '/files/hf_abcdefghijklmnopqrstuv/roof.png', filename: 'roof.png', title: 'roof.png', threadTs: input.threadTs, notAnAnswer: true, botToken: 'xoxb-agent' }]);
  });

  it('a file needs no words; one that Slack refuses does not undo the reply', async () => {
    const lost: string[] = [];
    await make({ uploadFile: async () => Promise.reject(new Error('missing_scope')), onFileNotPosted: (name) => lost.push(name) }).reply({ ...input, text: '', ownerFiles: ['hf_abcdefghijklmnopqrstuv'] });
    expect(sent[0]!.text).toBe('*Steve* (from Crewly): 📎 roof.png');
    expect(delivered).toHaveLength(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(lost).toEqual(['roof.png']);
  });

  it('nothing is posted when a file does not arrive or the list is not one of file ids; a repeat fetches once', async () => {
    const gone = make({ takeFiles: async () => Promise.reject(new OwnerFilesError(502, 'owner_files_not_received', 'gone')) });
    expect(await code(gone.reply({ ...input, ownerFiles: ['hf_abcdefghijklmnopqrstuv'] }))).toBe('files_not_received:502');
    expect(await code(make().reply({ ...input, ownerFiles: ['../../etc/passwd'] }))).toBe('invalid:400');
    expect(sent).toHaveLength(0);
    const takeFiles = jest.fn(deps.takeFiles);
    const svc = make({ takeFiles });
    const again = { ...input, clientMessageId: 'c9', ownerFiles: ['hf_abcdefghijklmnopqrstuv'] };
    await Promise.all([svc.reply(again), svc.reply(again)]);
    await svc.reply(again);
    expect(takeFiles).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });
});
