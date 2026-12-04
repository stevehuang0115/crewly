/**
 * Which Google Chat account is the owner. Google Chat has no allow list of its
 * own here, so the owner is named in an env var; unset means nobody.
 *
 * @module services/messaging/google-chat-owner.util
 */

import { GOOGLE_CHAT_PUBSUB_CONSTANTS } from '../../constants.js';

/**
 * @param senderResourceName - Google account id of the sender (`users/<id>`),
 *   never the display name, which anyone can set
 * @param env - Environment, for tests
 * @returns True only for a configured owner id
 */
export function isGoogleChatOwner(senderResourceName: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!senderResourceName) return false;
  const ids = (env[GOOGLE_CHAT_PUBSUB_CONSTANTS.OWNER_IDS_ENV] ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  return ids.includes(senderResourceName);
}
