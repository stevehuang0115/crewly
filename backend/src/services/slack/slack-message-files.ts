/**
 * Slack files of a chat row, as structured data.
 *
 * A post this machine only learnt about by reading the Slack thread
 * (`backfillFromSlack`) used to be stored with its files as text —
 * `[attachments: video "xhs28_sidebyside.mp4"]` — which the Cloud portal
 * showed as the whole message (2026-12-23, #awesome-videos). The text stays
 * (agents read it), and the same files are kept as `metadata.slackFiles[]`
 * so a reader can draw a file card and this machine can fetch the bytes when
 * the card is opened.
 *
 * Rows stored before that have only the text; {@link parseSlackFilesText}
 * reads the cards back out of it.
 *
 * @module services/slack/slack-message-files
 */

import { SLACK_MESSAGE_DISPLAY_CONSTANTS as C } from '../../constants.js';
import type { SlackMessageFileCard, SlackMessageFileKind } from '../../types/slack.types.js';

/** The fields of a Slack file object a card is made from. */
export interface SlackFileLike {
  id?: string;
  name?: string;
  title?: string;
  filetype?: string;
  mimetype?: string;
  alt_txt?: string;
  size?: number;
  permalink?: string;
}

/**
 * The kind of a file, from its mimetype and Slack filetype.
 *
 * @param mimetype - Slack mimetype
 * @param filetype - Slack filetype
 * @returns The kind a card shows
 */
export function slackFileKind(mimetype: string | undefined, filetype: string | undefined): SlackMessageFileKind {
  const mime = (mimetype ?? '').toLowerCase();
  const type = (filetype ?? '').toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (type === 'pdf' || mime === 'application/pdf') return 'pdf';
  return 'file';
}

/**
 * File cards for a Slack message's `files[]`.
 *
 * @param files - Slack file objects
 * @returns One card per file (at most MAX_FILES_PER_MESSAGE); empty when none
 *
 * @example
 * slackFileCards([{ id: 'F1', name: 'a.mp4', mimetype: 'video/mp4' }]) // [{ id: 'F1', name: 'a.mp4', kind: 'video', mimeType: 'video/mp4' }]
 */
export function slackFileCards(files: readonly SlackFileLike[] | undefined): SlackMessageFileCard[] {
  const out: SlackMessageFileCard[] = [];
  for (const f of files ?? []) {
    if (!f || typeof f !== 'object') continue;
    const name = f.name || f.title || 'unnamed';
    out.push({
      ...(f.id ? { id: f.id } : {}),
      name,
      kind: slackFileKind(f.mimetype, f.filetype),
      ...(f.mimetype ? { mimeType: f.mimetype } : {}),
      ...(f.filetype ? { fileType: f.filetype } : {}),
      ...(typeof f.size === 'number' && f.size >= 0 ? { size: f.size } : {}),
      ...(f.title && f.title !== name ? { title: f.title } : {}),
      ...(f.alt_txt ? { altText: f.alt_txt } : {}),
      ...(f.permalink ? { permalink: f.permalink } : {}),
    });
    if (out.length >= C.MAX_FILES_PER_MESSAGE) break;
  }
  return out;
}

const OPEN = '[attachments: ';
const KIND = '(image|video|audio|PDF|[A-Za-z0-9]+ file|file)';
/** `kind "name"` + optional ` — extra`, up to the next item or the end. */
const ITEM = new RegExp(`${KIND} "(.*?)"(?: — (.*?))?(?=; ${KIND} "|$)`, 'gy');

/**
 * Read the file cards back out of a stored `[attachments: …]` line (what
 * `describeSlackFiles` wrote at the end of a message's text).
 *
 * @param content - The stored message text
 * @returns The cards, the exact attachment text, and the text without it; null when the text ends with no such line
 *
 * @example
 * parseSlackFilesText('see [attachments: video "a.mp4"]')
 * // { files: [{ name: 'a.mp4', kind: 'video' }], filesText: '[attachments: video "a.mp4"]', text: 'see' }
 */
export function parseSlackFilesText(content: string | null | undefined): { files: SlackMessageFileCard[]; filesText: string; text: string } | null {
  if (typeof content !== 'string') return null;
  const trimmed = content.trimEnd();
  if (!trimmed.endsWith(']')) return null;
  const at = trimmed.lastIndexOf(OPEN);
  if (at < 0) return null;
  const filesText = trimmed.slice(at);
  const inner = filesText.slice(OPEN.length, -1);
  if (!inner || inner.includes('\n')) return null;
  const files: SlackMessageFileCard[] = [];
  let pos = 0;
  while (pos < inner.length) {
    ITEM.lastIndex = pos;
    const m = ITEM.exec(inner);
    if (!m) return null;
    const [, rawKind, name, extra] = m;
    if (!name) return null;
    const lower = rawKind.toLowerCase();
    const kind: SlackMessageFileKind =
      lower === 'image' || lower === 'video' || lower === 'audio' || lower === 'pdf' ? lower : 'file';
    const fileType = lower.endsWith(' file') ? lower.slice(0, -' file'.length) : lower === 'pdf' ? 'pdf' : '';
    const alt = /(?:^|; )alt: (.*)$/.exec(extra ?? '');
    const title = alt ? (extra ?? '').slice(0, alt.index) : (extra ?? '');
    if (files.length < C.MAX_FILES_PER_MESSAGE) {
      files.push({
        name,
        kind,
        ...(fileType ? { fileType } : {}),
        ...(title ? { title } : {}),
        ...(alt?.[1] ? { altText: alt[1] } : {}),
      });
    }
    pos = ITEM.lastIndex;
    if (inner.startsWith('; ', pos)) pos += 2;
    else if (pos < inner.length) return null;
  }
  if (files.length === 0) return null;
  return { files, filesText, text: trimmed.slice(0, at).trimEnd() };
}

/**
 * The Slack files a stored chat row carries, for a reader: the cards kept
 * in its metadata, else the ones its `[attachments: …]` text describes.
 *
 * @param content - The row's text
 * @param metadata - The row's metadata
 * @returns The cards and the attachment text they stand for; null when the row has none or is not from Slack
 */
export function slackFilesOfRow(
  content: string,
  metadata: Record<string, unknown> | null | undefined,
): { files: SlackMessageFileCard[]; filesText: string | null } | null {
  if (!metadata || metadata['source'] !== 'slack') return null;
  const parsed = parseSlackFilesText(content);
  const stored = metadata[C.FILES_METADATA_KEY];
  if (Array.isArray(stored)) {
    const files = stored.filter(
      (f): f is SlackMessageFileCard => !!f && typeof f === 'object' && typeof (f as { name?: unknown }).name === 'string' && !!(f as { name: string }).name,
    );
    if (files.length > 0) return { files, filesText: parsed?.filesText ?? null };
  }
  return parsed ? { files: parsed.files, filesText: parsed.filesText } : null;
}
