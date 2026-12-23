/**
 * Tests for the note a typing placeholder becomes when the reply is late.
 */

import { SLACK_TYPING_CONSTANTS } from '../../constants.js';
import { WORK_ITEM_DESTINATION_CONSTANTS } from '../../constants.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import { isHoldingPlaceholderText } from './slack-typing-placeholder.service.js';
import { timeoutActivityOf, timeoutNoticeText } from './slack-typing-timeout-notice.js';

function item(over: Partial<WorkItem> & { id: string }): WorkItem {
  return {
    type: 'task',
    owner: 'agent',
    title: 'A task',
    status: 'running',
    createdAt: '2026-12-01T00:00:00Z',
    ...over,
  } as WorkItem;
}

/** Metadata of an item that came from an owner Slack thread. */
function fromThread(slackChannelId: string, threadTs: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { [WORK_ITEM_DESTINATION_CONSTANTS.METADATA_KEY]: { kind: 'owner', slackChannelId, threadTs }, ...extra };
}

const names = (s: string): string | undefined => ({ 'mk-kai': 'Kai', 'mk-noa': 'Noa' } as Record<string, string>)[s];
const place = { slackChannelId: 'C1', threadTs: '10.1' };

describe('timeoutNoticeText', () => {
  it('is the plain English line when nothing is known', () => {
    expect(timeoutNoticeText('Ella')).toBe(SLACK_TYPING_CONSTANTS.TIMEOUT_TEXT.replace('{name}', 'Ella'));
    expect(timeoutNoticeText('Ella', { language: null, activity: null })).toBe('⏱ Ella is still working on this — the reply will follow.');
    expect(timeoutNoticeText('Ella', { language: 'en' })).toBe('⏱ Ella is still working on this — the reply will follow.');
  });

  it('is written in Chinese for a person who writes Chinese', () => {
    expect(timeoutNoticeText('Ella', { language: 'zh' })).toBe('⏱ Ella 还在处理这件事，稍后回复。');
  });

  it('says the task the agent is on, in either language', () => {
    const activity = { kind: 'task' as const, title: 'Pricing page copy' };
    expect(timeoutNoticeText('Ella', { activity })).toBe('⏱ Ella is still working on this (now on: Pricing page copy) — the reply will follow.');
    expect(timeoutNoticeText('Ella', { language: 'zh', activity })).toBe('⏱ Ella 还在处理这件事（正在做：Pricing page copy），稍后回复。');
  });

  it('says who the agent is waiting for, naming at most three', () => {
    expect(timeoutNoticeText('Ella', { activity: { kind: 'waiting', names: ['Kai', 'Noa'] } })).toBe(
      '⏱ Ella is still working on this (waiting for Kai, Noa) — the reply will follow.',
    );
    expect(timeoutNoticeText('Ella', { language: 'zh', activity: { kind: 'waiting', names: ['Kai', 'Noa', 'Sam', 'Max'] } })).toBe(
      '⏱ Ella 还在处理这件事（在等 Kai、Noa、Sam），稍后回复。',
    );
  });

  it('puts a name or a title in as written, replacement patterns included', () => {
    expect(timeoutNoticeText('A$&B', { activity: { kind: 'task', title: "Cost is $& and $1 and $'" } })).toBe(
      "⏱ A$&B is still working on this (now on: Cost is $& and $1 and $') — the reply will follow.",
    );
    expect(timeoutNoticeText('Ella', { language: 'zh', activity: { kind: 'waiting', names: ['K$&i'] } })).toBe('⏱ Ella 还在处理这件事（在等 K$&i），稍后回复。');
  });

  it('falls back to the plain line for an empty activity', () => {
    expect(timeoutNoticeText('Ella', { activity: { kind: 'waiting', names: [] } })).toBe('⏱ Ella is still working on this — the reply will follow.');
    expect(timeoutNoticeText('Ella', { language: 'zh', activity: { kind: 'task', title: '  ' } })).toBe('⏱ Ella 还在处理这件事，稍后回复。');
  });

  it('every form still reads as a placeholder that holds a reply', () => {
    const forms = [
      timeoutNoticeText('Ella'),
      timeoutNoticeText('Ella', { language: 'zh' }),
      timeoutNoticeText('Ella', { activity: { kind: 'task', title: 'Pricing page copy' } }),
      timeoutNoticeText('Ella', { language: 'zh', activity: { kind: 'task', title: '定价页文案' } }),
      timeoutNoticeText('Ella', { activity: { kind: 'waiting', names: ['Kai'] } }),
      timeoutNoticeText('Ella', { language: 'zh', activity: { kind: 'waiting', names: ['Kai'] } }),
    ];
    for (const text of forms) {
      expect(isHoldingPlaceholderText(text)).toBe(true);
      // Slack returns the leading emoji as a shortcode.
      expect(isHoldingPlaceholderText(text.replace('⏱', ':stopwatch:'))).toBe(true);
    }
    expect(isHoldingPlaceholderText('Ella 做好了，稍后回复。')).toBe(false);
  });
});

describe('timeoutActivityOf', () => {
  it('is waiting for the teammates it handed this thread\'s work to', () => {
    const items = [
      item({ id: 'a', target: 'mk-kai', status: 'running', metadata: fromThread('C1', '10.1', { delegatedBy: 'mk-ella' }) }),
      item({ id: 'b', target: 'mk-noa', status: 'queued', metadata: fromThread('C1', '10.1', { delegatedBy: 'mk-ella' }) }),
      item({ id: 'c', target: 'mk-kai', status: 'accepted', metadata: fromThread('C1', '10.1', { delegatedBy: 'mk-ella' }) }),
      // Its own running task does not win over the hand-off.
      item({ id: 'd', target: 'mk-ella', status: 'running', title: 'Something else' }),
    ];
    expect(timeoutActivityOf(items, 'mk-ella', place, names)).toEqual({ kind: 'waiting', names: ['Kai', 'Noa'] });
  });

  it('does not name work handed out from another thread, finished work, or a teammate without a name', () => {
    const items = [
      item({ id: 'a', target: 'mk-kai', status: 'running', metadata: fromThread('C1', '99.9', { delegatedBy: 'mk-ella' }) }),
      item({ id: 'b', target: 'mk-kai', status: 'done', metadata: fromThread('C1', '10.1', { delegatedBy: 'mk-ella' }) }),
      item({ id: 'c', target: 'mk-kai', status: 'done_by_worker', metadata: fromThread('C1', '10.1', { delegatedBy: 'mk-ella' }) }),
      item({ id: 'd', target: 'mk-unknown-1a2b3c4d', status: 'running', metadata: fromThread('C1', '10.1', { delegatedBy: 'mk-ella' }) }),
      item({ id: 'e', target: 'mk-kai', status: 'running', metadata: fromThread('C1', '10.1', { delegatedBy: 'mk-other' }) }),
    ];
    expect(timeoutActivityOf(items, 'mk-ella', place, names)).toBeNull();
    // A placeholder with no thread known names no hand-off at all.
    const handed = [item({ id: 'a', target: 'mk-kai', metadata: fromThread('C1', '10.1', { delegatedBy: 'mk-ella' }) })];
    expect(timeoutActivityOf(handed, 'mk-ella', { slackChannelId: 'C1' }, names)).toBeNull();
  });

  it('else names the task it is running, only when it came from this thread', () => {
    const items = [
      item({ id: 'a', target: 'mk-ella', title: 'Old task', startedAt: '2026-12-01T01:00:00Z' }),
      item({ id: 'b', target: 'mk-ella', title: 'Newest task', startedAt: '2026-12-01T03:00:00Z' }),
      item({ id: 'c', target: 'mk-ella', title: 'Queued task', status: 'queued' }),
      item({ id: 'd', target: 'mk-kai', title: 'Not hers' }),
    ];
    // A task from anywhere else may be from a private conversation: never named here.
    expect(timeoutActivityOf(items, 'mk-ella', place, names)).toBeNull();
    const elsewhere = [item({ id: 'x', target: 'mk-ella', title: 'Private thing', metadata: fromThread('D9', '1.1') }), item({ id: 'y', target: 'mk-ella', title: 'Other thread', metadata: fromThread('C1', '99.9') })];
    expect(timeoutActivityOf(elsewhere, 'mk-ella', place, names)).toBeNull();
    expect(timeoutActivityOf([item({ id: 'z', target: 'mk-ella', title: 'Thread task', metadata: fromThread('C1', '10.1') })], 'mk-ella', { slackChannelId: 'C1' }, names)).toBeNull();
    const withThread = [...items, item({ id: 'e', target: 'mk-ella', title: 'Thread task', startedAt: '2026-12-01T00:30:00Z', metadata: fromThread('C1', '10.1') })];
    expect(timeoutActivityOf(withThread, 'mk-ella', place, names)).toEqual({ kind: 'task', title: 'Thread task' });
  });

  it('shows a plain title: no follow-up prefix, link or id', () => {
    const items = [item({ id: 'a', target: 'mk-ella', title: 'Verify: Retry 2/3 (different approach): Pricing page copy — https://x.test/a', metadata: fromThread('C1', '10.1') })];
    expect(timeoutActivityOf(items, 'mk-ella', place, names)).toEqual({ kind: 'task', title: 'Pricing page copy' });
  });

  it('says nothing when the pool says nothing', () => {
    expect(timeoutActivityOf([], 'mk-ella', place, names)).toBeNull();
    expect(timeoutActivityOf([item({ id: 'a', target: 'mk-ella', status: 'blocked' })], 'mk-ella', place, names)).toBeNull();
  });
});
