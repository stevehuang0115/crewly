/**
 * Wiring of {@link presentSlackMessages} to the running backend: the shared
 * Slack name cache and the owner check decisions already use.
 *
 * @module services/chat-v2/slack-message-presenter.wiring
 */

import { isDecisionOwner } from '../decisions/decision.wiring.js';
import { getSlackUserNames } from '../slack/slack-user-names.service.js';
import { presentSlackMessages } from './slack-message-presenter.js';
import type { ChatMessageDTO } from './types.js';

/**
 * Add display names, the owner flag and file cards to Slack-authored rows,
 * with the backend's own name cache and owner check.
 *
 * @param messages - Rows as the store returned them
 * @returns The rows to send (a promise only when a name has to be asked of Slack)
 */
export function presentSlackMessagesForReader(messages: readonly ChatMessageDTO[]): ChatMessageDTO[] | Promise<ChatMessageDTO[]> {
  return presentSlackMessages(messages, { names: getSlackUserNames(), isOwner: isDecisionOwner });
}
