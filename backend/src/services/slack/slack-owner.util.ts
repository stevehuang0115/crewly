/**
 * Helpers for taking a Slack message as the owner's word. Who the owner is
 * comes from `isConfiguredDecisionOwner` (decisions wiring), the one rule.
 *
 * @module services/slack/slack-owner.util
 */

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
