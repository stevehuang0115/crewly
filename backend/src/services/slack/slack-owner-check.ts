/**
 * Who counts as the owner on Slack when something acts on their word
 * (decision answers, commands).
 */

import { isUserAllowed, type SlackConfig } from '../../types/slack.types.js';

/**
 * The workspace installer when known (an allow-list may hold teammates),
 * else the configured allow-list, else nobody.
 *
 * @param userId - Slack user id of the sender
 * @param config - Slack config, if any
 * @param installerUserId - Workspace installer's user id, if known
 * @returns True only for a configured owner
 */
export function isSlackOwner(userId: string | undefined, config: SlackConfig | null | undefined, installerUserId: string | null | undefined): boolean {
	if (!userId) return false;
	if (installerUserId) return installerUserId === userId;
	if (config?.allowedUserIds && config.allowedUserIds.length > 0) return isUserAllowed(userId, config);
	return false;
}

/**
 * Whether this install knows any Slack owner at all. When it does not,
 * {@link isSlackOwner} accepts nobody and the person should be told why.
 *
 * @param config - Slack config, if any
 * @param installerUserId - Workspace installer's user id, if known
 * @returns True with a known installer or a non-empty allow-list
 */
export function hasSlackOwner(config: SlackConfig | null | undefined, installerUserId: string | null | undefined): boolean {
	return !!installerUserId || !!config?.allowedUserIds?.length;
}
