/**
 * The one rule for "is this Slack user the owner", shared by every place that
 * takes something as the owner's word from Slack.
 *
 * @module services/slack/slack-owner.util
 */

import { getSlackService } from './slack.service.js';
import type { SlackConfig } from '../../types/slack.types.js';

/** The parts of the Slack service the rule reads. */
export interface SlackOwnerSource {
  getOwnerUserId?: (() => string | null) | null;
  getConfig?: () => Pick<SlackConfig, 'allowedUserIds'> | null;
}

/**
 * The installer when known, else a member of the configured allow-list, else
 * nobody. An allow-list can hold teammates, so it only counts while no
 * installer is known.
 *
 * @param userId - Slack user id, from the Slack event
 * @param source - Slack service (default: the running one)
 * @returns True only for the owner
 */
export function isSlackOwnerUser(userId: string | null | undefined, source: SlackOwnerSource = getSlackService()): boolean {
  if (!userId) return false;
  const installer = source.getOwnerUserId?.() ?? null;
  if (installer) return installer === userId;
  return source.getConfig?.()?.allowedUserIds?.includes(userId) ?? false;
}

/**
 * Whether a Slack message ts is no older than `maxAgeMs`.
 *
 * @param ts - Slack ts (`seconds.fraction`)
 * @param maxAgeMs - Age limit
 * @param now - Clock, for tests
 * @returns False for an unreadable ts
 */
export function isRecentSlackTs(ts: string, maxAgeMs: number, now: number = Date.now()): boolean {
  const ms = Number.parseFloat(ts) * 1000;
  return Number.isFinite(ms) && now - ms <= maxAgeMs;
}
