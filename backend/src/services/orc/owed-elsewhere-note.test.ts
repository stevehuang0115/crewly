import { mayAnswer, owedElsewhereNote, OWED_ELSEWHERE_MAX_AGE_MS, type OwedOwnerMessage } from './owed-elsewhere-note.js';

const NOW = 1_800_000_000_000;
const asked: OwedOwnerMessage = {
  responsible: 'finn',
  preview: 'Why can you not publish it yourself?',
  receivedAt: NOW - 3 * 60_000,
  slackChannelId: 'C_THINK',
  threadTs: '100.1',
  chatChannelId: 'conv-think',
  chatThreadId: 'root-1',
};

describe('owedElsewhereNote', () => {
  it('tells the agent when its reply went to another channel than the one the owner asked in', () => {
    const note = owedElsewhereNote('finn', { conversationId: 'conv-team', slackChannelId: 'C_TEAM', threadTs: '50.5' }, [asked], NOW);
    expect(note).toContain('3 min ago');
    expect(note).toContain('"Why can you not publish it yourself?"');
    expect(note).toContain('reply --conversation conv-think --thread C_THINK:100.1 "<message>"');
  });

  it('says nothing when the reply landed where the owner asked', () => {
    expect(owedElsewhereNote('finn', { conversationId: 'conv-think', slackChannelId: 'C_THINK', threadTs: '100.1' }, [asked], NOW)).toBeNull();
  });

  it('counts another Slack thread of the same channel as elsewhere', () => {
    expect(owedElsewhereNote('finn', { conversationId: 'conv-think', slackChannelId: 'C_THINK', threadTs: '77.7' }, [asked], NOW)).not.toBeNull();
  });

  it('says nothing when any owed message may be what the reply answers', () => {
    const here: OwedOwnerMessage = { ...asked, slackChannelId: 'C_TEAM', threadTs: '50.5', chatChannelId: 'conv-team' };
    expect(owedElsewhereNote('finn', { conversationId: 'conv-team', slackChannelId: 'C_TEAM', threadTs: '50.5' }, [asked, here], NOW)).toBeNull();
  });

  it('ignores messages another agent must answer, and old ones', () => {
    const landed = { conversationId: 'conv-team', slackChannelId: 'C_TEAM', threadTs: '50.5' };
    expect(owedElsewhereNote('finn', landed, [{ ...asked, responsible: 'nora' }], NOW)).toBeNull();
    expect(owedElsewhereNote('finn', landed, [{ ...asked, receivedAt: NOW - OWED_ELSEWHERE_MAX_AGE_MS - 1 }], NOW)).toBeNull();
    expect(owedElsewhereNote('finn', landed, [], NOW)).toBeNull();
  });

  it('names the newest waiting message, clips long words, and falls back to the chat thread', () => {
    const older: OwedOwnerMessage = { ...asked, preview: 'older question', receivedAt: NOW - 30 * 60_000 };
    const newer: OwedOwnerMessage = { responsible: 'finn', preview: 'x'.repeat(200), receivedAt: NOW - 60_000, chatChannelId: 'conv-portal', chatThreadId: 'root-9' };
    const note = owedElsewhereNote('finn', { conversationId: 'conv-team' }, [older, newer], NOW);
    expect(note).toContain('1 min ago');
    expect(note).toContain(`${'x'.repeat(80)}…`);
    expect(note).toContain('reply --conversation conv-portal --thread root-9 "<message>"');
  });

  it('never fires when the places cannot be compared', () => {
    expect(mayAnswer({ ...asked, slackChannelId: undefined, chatChannelId: undefined }, { conversationId: 'conv-team' })).toBe(true);
    expect(mayAnswer({ ...asked, threadTs: undefined }, { slackChannelId: 'C_THINK', threadTs: '9.9' })).toBe(true);
    expect(owedElsewhereNote('finn', {}, [asked], NOW)).toBeNull();
  });
});
