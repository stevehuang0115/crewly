/**
 * Tests for the "waiting on you" machine-side contract.
 */
import { describe, it, expect } from '@jest/globals';
import type { TicketListItem } from '../v3/ticket-intake.service.js';
import {
  parseWaitingActionFetchResponse,
  parseWaitingActionRelayData,
  toWaitingIngestItem,
  waitingTitle,
} from './waiting-items.contract.js';

function row(over: Partial<TicketListItem> = {}): TicketListItem {
  return {
    id: 'req-1',
    tkt: 'TKT-7',
    ticketNumber: 7,
    title: 'Fix the login page',
    description: 'The login button does nothing',
    kind: 'issue',
    column: 'to_review',
    status: 'waiting_confirmation',
    priority: 'medium',
    priorityLabel: 'P2',
    origin: null,
    assignee: 'dev-sam',
    workItemIds: [],
    tags: [],
    createdAt: '2026-09-28T09:00:00.000Z',
    updatedAt: '2026-09-28T10:30:00.000Z',
    acceptance: [],
    reply: { at: '2026-09-28T10:00:00.000Z', by: 'dev-ella', messageId: 'm1', excerpt: 'Fixed — the button logs you in now.' },
    rejectCount: 1,
    submitCount: 2,
    submittedAt: '2026-09-28T10:00:00.000Z',
    completedAt: null,
    autoAcceptAt: '2026-09-29T10:00:00.000Z',
    ...over,
  } as TicketListItem;
}

describe('waitingTitle', () => {
  const file = '[Slack File: /Users/me/.crewly/tmp/slack-files/F0D07AB0UKF-Audio_Clip.m4a (Audio Clip (2026-12-26 17:34:04).m4a, audio/mp4, 184KB)]';
  const hint = '[Hint: voice/audio or video file — use the transcribe-audio skill: {"audioFile":"/Users/me/.crewly/tmp/slack-files/F0D07AB0UKF-Audio_Clip.m4a"}. If it answers "needsSetup": true, tell the user you are setting up transcription and run install-skill --id transcribe-audio — do not just say you cannot.]';
  const base = { id: 'req-1', tkt: 'TKT-608', title: '[Request] 你先负责带团队建立基准', description: '你先负责带团队建立基准' };

  it('is never a line Crewly added for the agent', () => {
    // What the live machine had: the follow-up was a voice message, stored with its file line and hint.
    const item = toWaitingIngestItem({ ...row(), ...base, latestAsk: { text: `${file}\n${hint}`, at: '2026-12-26T22:34:00.000Z' } } as never);
    expect(item.title).toBe('Audio Clip (2026-12-26 17:34:04).m4a');
    expect(waitingTitle({ ...base, latestAsk: { text: `理由是什么\n${file}\n${hint}`, at: 'x' } })).toBe('理由是什么');
    // Cut off before the hint's end (an older build stored it so).
    expect(waitingTitle({ ...base, latestAsk: { text: `${file}\n${hint}`.slice(0, 300), at: 'x' } })).toBe('Audio Clip (2026-12-26 17:34:04).m4a');
    expect(waitingTitle({ ...base, latestAsk: { text: '[Hint: voice/audio or video file — use the transcribe-audio skill: {"', at: 'x' } })).toBe('[Request] 你先负责带团队建立基准');
  });

  it('falls back to the ticket\'s own words, then to the file it was opened with', () => {
    expect(waitingTitle(base)).toBe('[Request] 你先负责带团队建立基准');
    expect(waitingTitle({ ...base, title: '[Message] [Slack File: /Users/yellowsunhy/.', description: `${file}\n${hint}` })).toBe('Audio Clip (2026-12-26 17:34:04).m4a');
    expect(waitingTitle({ ...base, title: '[Deploy] 这个怎么 reset [Slack Image: /Users/yellowsunhy/.', description: '' })).toBe('[Deploy] 这个怎么 reset');
    expect(waitingTitle({ id: 'req-1', tkt: 'TKT-1', title: '', description: '' })).toBe('TKT-1');
  });

  it('keeps the lines out of the excerpt too when the agent wrote none', () => {
    const item = toWaitingIngestItem({ ...row(), reply: undefined, description: `看看这个\n${file}\n${hint}` } as never);
    expect(item.excerpt).toBe('看看这个');
  });
});

describe('toWaitingIngestItem', () => {
  it('uses the answer, the agent who gave it and when it was handed back', () => {
    expect(toWaitingIngestItem(row(), (s) => (s === 'dev-ella' ? 'Ella' : undefined))).toEqual({
      ticketId: 'req-1',
      tkt: 'TKT-7',
      title: 'Fix the login page',
      excerpt: 'Fixed — the button logs you in now.',
      agentSession: 'dev-ella',
      agentName: 'Ella',
      since: '2026-09-28T10:00:00.000Z',
      autoAcceptAt: '2026-09-29T10:00:00.000Z',
      rejectCount: 1,
      updatedAt: '2026-09-28T10:30:00.000Z',
    });
  });

  it('carries the conversation the ticket was asked in', () => {
    const origin = { channel: 'slack-channel' as const, ref: 'r1', author: 'U1', threadRef: 'slack:C0ABC:1765.000100' };
    expect(toWaitingIngestItem(row({ origin })).threadRef).toBe('slack:C0ABC:1765.000100');
    expect(toWaitingIngestItem(row({ origin: { ...origin, threadRef: 'chatv2:ch-1:m-9' } })).threadRef).toBe('chatv2:ch-1:m-9');
  });

  it('leaves out a missing or unknown conversation ref', () => {
    expect(toWaitingIngestItem(row()).threadRef).toBeUndefined();
    const origin = { channel: 'cron' as const, ref: 'r1', author: 'x', threadRef: 'cron:nightly' };
    expect(toWaitingIngestItem(row({ origin })).threadRef).toBeUndefined();
  });

  it('falls back to the assignee, the description and updatedAt', () => {
    const item = toWaitingIngestItem(row({ reply: null, submittedAt: null, tkt: null, autoAcceptAt: null }));
    expect(item).toMatchObject({ agentSession: 'dev-sam', excerpt: 'The login button does nothing', since: '2026-09-28T10:30:00.000Z', autoAcceptAt: null });
    expect(item.tkt).toBeUndefined();
    expect(item.agentName).toBeUndefined();
  });

  it('cuts very long text', () => {
    const item = toWaitingIngestItem(row({ title: 'x'.repeat(900), reply: { at: '', by: 'a', messageId: 'm', excerpt: 'y'.repeat(5000) } }));
    expect(item.title.length).toBe(500);
    expect(item.title.endsWith('…')).toBe(true);
    expect(item.excerpt?.length).toBe(2000);
  });
});

describe('toWaitingIngestItem — a thread that went on', () => {
  it('is named after the owner\'s latest words the answer is about', () => {
    expect(toWaitingIngestItem(row({ title: '[Request] 可以放宽到 12 分钟', latestAsk: { text: '感觉的背景音乐不是很干净', at: '2026-12-25T22:25:19.682Z' } })).title).toBe('感觉的背景音乐不是很干净');
  });
});

describe('parseWaitingActionRelayData', () => {
  it('accepts a well-formed push and refuses anything else', () => {
    expect(parseWaitingActionRelayData({ v: 1, actionId: 'a', itemId: 'i', instanceId: 'dev', ticketId: 't', extra: 1 })).toEqual({
      v: 1,
      actionId: 'a',
      itemId: 'i',
      instanceId: 'dev',
      ticketId: 't',
    });
    expect(parseWaitingActionRelayData({ actionId: 'a', itemId: 'i', instanceId: 'dev' })).toBeNull();
    expect(parseWaitingActionRelayData('nope')).toBeNull();
  });
});

describe('parseWaitingActionFetchResponse', () => {
  const base = { actionId: 'a', itemId: 'i', instanceId: 'dev', ticketId: 't', state: 'sent' };
  it('parses accept and send-back', () => {
    expect(parseWaitingActionFetchResponse({ success: true, data: { ...base, kind: 'accept' } })).toEqual({ ...base, kind: 'accept' });
    expect(parseWaitingActionFetchResponse({ success: true, data: { ...base, kind: 'send_back', reason: ' still blue ' } })).toEqual({
      ...base,
      kind: 'send_back',
      reason: 'still blue',
    });
  });

  it('refuses a send-back without a reason, unknown kinds and bad bodies', () => {
    expect(parseWaitingActionFetchResponse({ data: { ...base, kind: 'send_back' } })).toBeNull();
    expect(parseWaitingActionFetchResponse({ data: { ...base, kind: 'delete' } })).toBeNull();
    expect(parseWaitingActionFetchResponse({ data: { kind: 'accept' } })).toBeNull();
    expect(parseWaitingActionFetchResponse(null)).toBeNull();
  });
});
