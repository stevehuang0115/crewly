/**
 * How Slack-authored chat rows are shown to a reader.
 *
 * `GET /api/chat/channels/:id/messages` is what the Cloud portal reads a
 * Slack-linked channel from. A row recorded from Slack is stored under the
 * author's Slack user id (an event carries nothing else), and a post this
 * machine learnt about from a thread read has its files as
 * `[attachments: …]` text. Shown as stored, the owner's own posts read
 * "someone in Slack" and a video was a line of text (2026-12-23,
 * #awesome-videos).
 *
 * This adds, on the way out and without touching what is stored:
 *  - `metadata.slackUserName`: the author's display name;
 *  - `metadata.slackUserImage`: their Slack profile picture, once it is known
 *    (the first read asks Slack in the background; a later read has it);
 *  - `metadata.slackAuthorIsOwner`: true when the author is the owner's Slack
 *    user. Naming only — it is NOT `ownerVerified` and proves nothing about
 *    who approved what (an old post read back from Slack is deliberately not
 *    owner-verified);
 *  - `metadata.slackFiles[]` and `metadata.slackFilesText`: the files as
 *    cards, and the exact text in `content` they stand for.
 *
 * Names already known cost nothing. Names that are not wait for Slack at most
 * READ_NAME_TIMEOUT_MS; whatever is still missing is simply left out.
 *
 * @module services/chat-v2/slack-message-presenter
 */

import { OWNER_EVIDENCE_METADATA, SLACK_MESSAGE_DISPLAY_CONSTANTS as C } from '../../constants.js';
import { slackFilesOfRow } from '../slack/slack-message-files.js';
import { isRawSlackUserId, type SlackUserNamesService } from '../slack/slack-user-names.service.js';
import type { ChatMessageDTO } from './types.js';

/** Collaborators (injectable for tests). */
export interface SlackMessagePresenterDeps {
  /** The Slack name cache */
  names: Pick<SlackUserNamesService, 'peek' | 'unknown' | 'resolveMany'> & Partial<Pick<SlackUserNamesService, 'picture'>>;
  /** The existing owner check for a Slack user id (`isDecisionOwner`) */
  isOwner: (slackUserId: string) => boolean;
}

/** Sender ids that say nothing about who wrote a row. */
const PLACEHOLDER_SENDERS = new Set(['', 'slack-user', 'unknown']);

/**
 * The Slack person who wrote a row, when a person did.
 *
 * @param m - A chat row
 * @returns Their Slack user id, or null for anything else (an agent's post, a row not from Slack)
 */
function slackAuthorOf(m: ChatMessageDTO): string | null {
  const meta = m.metadata;
  if (m.senderType !== 'user' || !meta || meta['source'] !== 'slack') return null;
  if (meta[OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION] || meta[OWNER_EVIDENCE_METADATA.AUTHOR_AGENT_SESSION]) return null;
  const id = meta['slackUserId'];
  return typeof id === 'string' && id ? id : null;
}

/**
 * The name a row was stored under, when it is a real name.
 *
 * @param m - A chat row
 * @returns The name, or undefined when the sender id is a Slack id or a placeholder
 */
function storedName(m: ChatMessageDTO): string | undefined {
  const fromMeta = m.metadata?.[C.USER_NAME_METADATA_KEY];
  if (typeof fromMeta === 'string' && fromMeta.trim()) return fromMeta.trim();
  const sender = (m.senderId ?? '').trim();
  return PLACEHOLDER_SENDERS.has(sender) || isRawSlackUserId(sender) ? undefined : sender;
}

/**
 * Add the display fields to one row.
 *
 * @param m - A chat row
 * @param deps - Name cache and owner check
 * @returns The row itself when nothing is added, else a copy with more metadata
 */
function present(m: ChatMessageDTO, deps: SlackMessagePresenterDeps): ChatMessageDTO {
  const meta = m.metadata;
  if (!meta || meta['source'] !== 'slack') return m;
  const extra: Record<string, unknown> = {};

  const author = slackAuthorOf(m);
  if (author) {
    if (typeof meta[C.USER_NAME_METADATA_KEY] !== 'string') {
      const name = storedName(m) ?? safely(() => deps.names.peek(author));
      if (name) extra[C.USER_NAME_METADATA_KEY] = name;
    }
    const image = safely(() => deps.names.picture?.(author));
    if (image) extra[C.USER_IMAGE_METADATA_KEY] = image;
    if (safely(() => deps.isOwner(author)) === true) extra[C.AUTHOR_IS_OWNER_METADATA_KEY] = true;
  }

  const files = slackFilesOfRow(m.content, meta);
  if (files) {
    if (!Array.isArray(meta[C.FILES_METADATA_KEY])) extra[C.FILES_METADATA_KEY] = files.files;
    if (files.filesText) extra[C.FILES_TEXT_METADATA_KEY] = files.filesText;
  }

  return Object.keys(extra).length > 0 ? { ...m, metadata: { ...meta, ...extra } } : m;
}

/**
 * Run a lookup that must never break a message list.
 *
 * @param run - The lookup
 * @returns Its value, or undefined when it threw
 */
function safely<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

/**
 * Add display names, the owner flag and file cards to the Slack-authored
 * rows of a message list. Synchronous when every name is already known (or
 * none is needed); otherwise waits for Slack at most READ_NAME_TIMEOUT_MS.
 * Never throws and never rejects; rows are never mutated.
 *
 * @param messages - Rows as the store returned them
 * @param deps - Name cache and owner check
 * @returns The rows to send
 */
export function presentSlackMessages(
  messages: readonly ChatMessageDTO[],
  deps: SlackMessagePresenterDeps,
): ChatMessageDTO[] | Promise<ChatMessageDTO[]> {
  const apply = (): ChatMessageDTO[] => messages.map((m) => safely(() => present(m, deps)) ?? m);
  const wanted: string[] = [];
  for (const m of messages) {
    const author = safely(() => slackAuthorOf(m));
    if (author && !storedName(m)) wanted.push(author);
  }
  const missing = wanted.length > 0 ? (safely(() => deps.names.unknown(wanted)) ?? []) : [];
  if (missing.length === 0) return apply();
  return deps.names
    .resolveMany(missing, C.READ_NAME_TIMEOUT_MS)
    .catch(() => false)
    .then(apply);
}
