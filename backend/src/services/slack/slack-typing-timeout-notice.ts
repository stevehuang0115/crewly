/**
 * The note a typing placeholder becomes when the agent has not replied in
 * time: "still working on this — the reply will follow".
 *
 * It is written in the language of the person it answers (Chinese or
 * English), and says what the agent is doing when that is known from the
 * task pool: the task from this thread it is on, or the teammate it handed
 * this thread's work to. With neither known it is the plain line; work from
 * any other conversation is never named.
 *
 * Pure: the lookups (language, tasks, names) are wired in
 * `slack-initializer.ts`.
 *
 * @module services/slack/slack-typing-timeout-notice
 */

import { SLACK_TYPING_CONSTANTS } from '../../constants.js';
import type { WorkItem, WorkItemStatus } from '../../types/v2/work-item.types.js';
import { originOfWorkItem } from '../orc/work-item-destination.js';
import { plainDeliverable, type OwnerLanguage } from '../orc/owner-completion-report.text.js';

/** What an agent is doing while a reply is owed. */
export type TimeoutActivity =
  | { kind: 'task'; title: string }
  | { kind: 'waiting'; names: string[] };

/** What the timeout note is written from. */
export interface TimeoutNoticeContext {
  /** Language of the person the placeholder answers; absent = English */
  language?: OwnerLanguage | null;
  /** What the agent is doing, when known */
  activity?: TimeoutActivity | null;
}

/** Where a placeholder is. */
export interface TimeoutNoticePlace {
  slackChannelId: string;
  /** The thread, or for a message outside a thread the message itself */
  threadTs?: string;
}

/** Statuses of work handed to a teammate that the delegator is still waiting on. */
const WAITING_ON_STATUSES: ReadonlySet<WorkItemStatus> = new Set<WorkItemStatus>(['queued', 'proposed', 'accepted', 'running']);

/**
 * The timeout note for an agent.
 *
 * @param name - The agent's display name
 * @param context - Language and activity, when known
 * @returns The note
 *
 * @example
 * ```typescript
 * timeoutNoticeText('Ella', {}); // '⏱ Ella is still working on this — the reply will follow.'
 * timeoutNoticeText('Ella', { language: 'zh', activity: { kind: 'waiting', names: ['Kai'] } });
 * // '⏱ Ella 还在处理这件事（在等 Kai），稍后回复。'
 * ```
 */
export function timeoutNoticeText(name: string, context: TimeoutNoticeContext = {}): string {
  const C = SLACK_TYPING_CONSTANTS;
  const zh = context.language === 'zh';
  const activity = context.activity;
  if (activity?.kind === 'waiting' && activity.names.length > 0) {
    const who = activity.names.slice(0, C.TIMEOUT_WAITING_MAX_NAMES).join(zh ? '、' : ', ');
    return (zh ? C.TIMEOUT_WAITING_TEXT_ZH : C.TIMEOUT_WAITING_TEXT).replace('{name}', () => name).replace('{who}', () => who);
  }
  if (activity?.kind === 'task' && activity.title.trim()) {
    const task = activity.title.trim();
    return (zh ? C.TIMEOUT_TASK_TEXT_ZH : C.TIMEOUT_TASK_TEXT).replace('{name}', () => name).replace('{task}', () => task);
  }
  return (zh ? C.TIMEOUT_TEXT_ZH : C.TIMEOUT_TEXT).replace('{name}', () => name);
}

/**
 * What an agent is doing, read off the task pool:
 *
 * 1. work it handed to a teammate from this very thread that is not finished
 *    → waiting for that teammate;
 * 2. else the task it is running that came from this very thread.
 *
 * Work from anywhere else — handed out or its own — is never named: its
 * title may come from another, private conversation, and the note is read by
 * everyone in this one.
 *
 * @param items - Work items
 * @param agentSession - The agent
 * @param place - Where the placeholder is
 * @param nameOf - Display name of a session, when known
 * @returns The activity, or null when the pool says nothing
 */
export function timeoutActivityOf(
  items: readonly WorkItem[],
  agentSession: string,
  place: TimeoutNoticePlace,
  nameOf: (session: string) => string | undefined,
): TimeoutActivity | null {
  const inThread = (wi: WorkItem): boolean => {
    if (!place.threadTs) return false;
    const origin = originOfWorkItem(wi);
    return origin?.kind === 'owner' && origin.slackChannelId === place.slackChannelId && origin.threadTs === place.threadTs;
  };

  const names: string[] = [];
  for (const wi of items) {
    const delegatedBy = (wi.metadata as Record<string, unknown> | undefined)?.delegatedBy;
    if (delegatedBy !== agentSession || !wi.target || wi.target === agentSession) continue;
    if (!WAITING_ON_STATUSES.has(wi.status) || !inThread(wi)) continue;
    const name = nameOf(wi.target);
    // A teammate without a known name is not shown as a session id.
    if (name && !names.includes(name)) names.push(name);
  }
  if (names.length > 0) return { kind: 'waiting', names };

  const running = items
    .filter((wi) => wi.target === agentSession && wi.status === 'running')
    .sort((a, b) => (Date.parse(b.startedAt ?? b.createdAt) || 0) - (Date.parse(a.startedAt ?? a.createdAt) || 0));
  const current = running.find(inThread);
  const title = current ? plainDeliverable(current.title.replace(SLACK_TYPING_CONSTANTS.TIMEOUT_TASK_TITLE_PREFIX, '')) : '';
  return title ? { kind: 'task', title } : null;
}
