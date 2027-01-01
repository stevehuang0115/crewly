import { presentSlackMessages, type SlackMessagePresenterDeps } from './slack-message-presenter.js';
import type { ChatMessageDTO } from './types.js';

const OWNER = 'U0OWNER001';

const row = (over: Partial<ChatMessageDTO>): ChatMessageDTO => ({
  id: 'm1',
  channelId: 'c1',
  seq: 1,
  senderType: 'user',
  senderId: OWNER,
  content: 'hello',
  contentType: 'markdown',
  createdAt: 1,
  attachments: [],
  mentions: [],
  ...over,
});
const slack = (userId: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({ source: 'slack', slackChannelId: 'C0ROOM0001', slackTs: '1766000000.000100', slackUserId: userId, ...more });

describe('presentSlackMessages', () => {
  let cache: Map<string, string>;
  let slackAnswers: Record<string, string>;
  let asked: string[][];
  let deps: SlackMessagePresenterDeps;

  beforeEach(() => {
    cache = new Map();
    slackAnswers = {};
    asked = [];
    deps = {
      names: {
        peek: (id) => (id ? cache.get(id) : undefined),
        unknown: (ids) => [...new Set(ids)].filter((id) => !cache.has(id)),
        resolveMany: async (ids) => {
          asked.push([...ids]);
          for (const id of ids) if (slackAnswers[id]) cache.set(id, slackAnswers[id]);
          return true;
        },
      },
      isOwner: (id) => id === OWNER,
    };
  });

  it('names the owner\'s own Slack post stored under their raw id, and flags it as theirs without verifying it', async () => {
    slackAnswers[OWNER] = 'Steve Huang';
    const stored = row({ metadata: slack(OWNER) });
    const out = await presentSlackMessages([stored], deps);
    expect(out[0].metadata).toEqual({ ...slack(OWNER), slackUserName: 'Steve Huang', slackAuthorIsOwner: true });
    expect(out[0].metadata).not.toHaveProperty('ownerVerified');
    expect(out[0].senderId).toBe(OWNER);
    // The stored row is not touched.
    expect(stored.metadata).toEqual(slack(OWNER));
    expect(asked).toEqual([[OWNER]]);
  });

  it('adds the person\'s Slack photo once it is known, and never to an agent\'s post', async () => {
    cache.set('U0IRIS0001', 'Iris Ran');
    const photo = 'https://avatars.slack-edge.com/2026-01-01/iris_72.jpg';
    deps.names.picture = (id) => (id === 'U0IRIS0001' ? photo : undefined);
    const out = await presentSlackMessages(
      [
        row({ id: 'a', senderId: 'U0IRIS0001', metadata: slack('U0IRIS0001') }),
        row({ id: 'b', senderId: 'U0NOPHOTO1', metadata: { ...slack('U0NOPHOTO1'), slackUserName: 'Sam' } }),
        row({ id: 'c', senderType: 'agent', senderId: 'ella', metadata: slack('U0IRIS0001') }),
      ],
      deps,
    );
    expect(out[0].metadata).toMatchObject({ slackUserName: 'Iris Ran', slackUserImage: photo });
    expect(out[1].metadata).not.toHaveProperty('slackUserImage');
    expect(out[2].metadata).not.toHaveProperty('slackUserImage');
  });

  it('answers synchronously when every name is already known', () => {
    cache.set('U0IRIS0001', 'Iris');
    const out = presentSlackMessages(
      [
        row({ id: 'a', senderId: 'U0IRIS0001', metadata: slack('U0IRIS0001') }),
        row({ id: 'b', senderId: 'Rex', metadata: slack('U0REX00001') }),
        row({ id: 'c', senderId: 'U0KAI00001', metadata: slack('U0KAI00001', { slackUserName: 'Kai' }) }),
        row({ id: 'd', senderType: 'agent', senderId: 'crewly-sam', metadata: { source: 'reply-tool' } }),
        row({ id: 'e', senderId: 'owner' }),
      ],
      deps,
    );
    expect(Array.isArray(out)).toBe(true);
    const rows = out as ChatMessageDTO[];
    expect(rows[0].metadata?.slackUserName).toBe('Iris');
    expect(rows[0].metadata).not.toHaveProperty('slackAuthorIsOwner');
    // A row stored under a real name keeps it.
    expect(rows[1].metadata?.slackUserName).toBe('Rex');
    expect(rows[2].metadata?.slackUserName).toBe('Kai');
    expect(rows[3].metadata).toEqual({ source: 'reply-tool' });
    expect(rows[4].metadata).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('sends the row without a name when Slack does not answer', async () => {
    deps.names.resolveMany = async () => {
      throw new Error('boom');
    };
    const out = await presentSlackMessages([row({ senderId: 'U0GHOST001', metadata: slack('U0GHOST001') })], deps);
    expect(out[0].metadata).toEqual(slack('U0GHOST001'));
  });

  it('never names or flags a colleague agent\'s post as a person', () => {
    const meta = slack(OWNER, { remoteAgentSession: 'rednote-team-rex' });
    const out = presentSlackMessages([row({ senderId: 'Rex (agent)', metadata: meta })], deps) as ChatMessageDTO[];
    expect(out[0].metadata).toEqual(meta);
  });

  it('turns a stored [attachments: …] line into file cards and says which text they replace', () => {
    cache.set(OWNER, 'Steve');
    const line = '[attachments: video "xhs28_sidebyside.mp4"]';
    const out = presentSlackMessages([row({ content: line, metadata: slack(OWNER, { slackBackfill: true }) })], deps) as ChatMessageDTO[];
    expect(out[0].content).toBe(line);
    expect(out[0].metadata).toMatchObject({
      slackUserName: 'Steve',
      slackAuthorIsOwner: true,
      slackFiles: [{ name: 'xhs28_sidebyside.mp4', kind: 'video' }],
      slackFilesText: line,
    });
  });

  it('keeps the cards a row was stored with', () => {
    cache.set(OWNER, 'Steve');
    const cards = [{ id: 'F0VIDEO0001', name: 'a.mp4', kind: 'video', permalink: 'https://acme.slack.com/files/U1/F0VIDEO0001/a.mp4' }];
    const out = presentSlackMessages([row({ content: 'look [attachments: video "a.mp4"]', metadata: slack(OWNER, { slackFiles: cards }) })], deps) as ChatMessageDTO[];
    expect(out[0].metadata?.slackFiles).toBe(cards);
    expect(out[0].metadata?.slackFilesText).toBe('[attachments: video "a.mp4"]');
  });

  it('survives an owner check or a cache that throws', () => {
    deps.isOwner = () => {
      throw new Error('slack not ready');
    };
    deps.names.unknown = () => {
      throw new Error('cache broke');
    };
    const out = presentSlackMessages([row({ metadata: slack(OWNER) })], deps) as ChatMessageDTO[];
    expect(out[0].metadata).toEqual(slack(OWNER));
  });
});
