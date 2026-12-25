/**
 * One log line for every message handed to an agent (CREW-767), so a report of
 * a duplicate can be proven or ruled out from the log.
 *
 * The line carries ids only, never message text: a hash of the text (equal on a
 * redelivery of the same message), the recipient, the attempt number, and the
 * WorkItem / subscription references the text names.
 *
 * @module services/trace/delivery-log
 */

import { createHash } from 'crypto';
import { LoggerService } from '../core/logger.service.js';

/** How many (recipient, message) attempt counters are kept in memory. */
export const DELIVERY_LOG_MAX_TRACKED = 2000;
/** Characters of the SHA-256 used as the message id. */
const MESSAGE_ID_LENGTH = 16;
/** Most references listed on one line (a batched notice can name many). */
const MAX_REFS = 10;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const attempts = new Map<string, number>();

/**
 * The id of a message: stable across redeliveries and restarts.
 *
 * @param text - Exactly what was handed to the agent
 * @returns A short content hash
 */
export function deliveryMessageId(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, MESSAGE_ID_LENGTH);
}

/**
 * The WorkItem ids and event subscription ids a message names.
 *
 * @param text - The delivered text
 * @returns Unique references such as `workitem:<id>` and `event:<subscription>:<type>`
 */
export function deliveryRefs(text: string): string[] {
  const refs = new Set<string>();
  for (const match of text.matchAll(new RegExp(`WorkItem:?\\s+(${UUID})`, 'gi'))) {
    refs.add(`workitem:${match[1]}`);
  }
  for (const match of text.matchAll(new RegExp(`\\[EVENT:(${UUID}):([\\w:-]+)\\]`, 'gi'))) {
    refs.add(`event:${match[1]}:${match[2]}`);
  }
  return [...refs].slice(0, MAX_REFS);
}

/**
 * Log one delivery. The attempt number counts hand-overs of the same text to the
 * same recipient since the backend started.
 *
 * @param recipient - Agent session
 * @param text - Exactly what was handed over (hashed, never logged)
 * @param path - How it was handed over: `pty`, `in-process` or `mid-turn`
 */
export function logDelivery(recipient: string, text: string, path: string): void {
  if (!recipient || !text) return;
  const messageId = deliveryMessageId(text);
  const key = `${recipient}|${messageId}`;
  const attempt = (attempts.get(key) ?? 0) + 1;
  attempts.delete(key);
  attempts.set(key, attempt);
  if (attempts.size > DELIVERY_LOG_MAX_TRACKED) {
    attempts.delete(attempts.keys().next().value as string);
  }
  LoggerService.getInstance()
    .createComponentLogger('DeliveryLog')
    .info('Message handed to agent', { messageId, recipient, attempt, path, refs: deliveryRefs(text) });
}
