/**
 * Gmail Service
 *
 * Search, read and send on the owner's mailbox through the Gmail REST API
 * with a Cloud-minted access token. Messages are built locally as RFC 822
 * and sent base64url-encoded; bodies are decoded here; attachments are
 * listed by read() and fetched on request by getAttachment() (capped).
 *
 * @module services/google/gmail.service
 */

import { randomBytes } from 'node:crypto';
import { GOOGLE_WORKSPACE_CONSTANTS } from '../../constants.js';
import type { GmailOutgoingAttachment } from './gmail-attachments.js';
import { GoogleWorkspaceError } from './google-workspace-token.service.js';
import { buildGoogleUrl, googleRequest, type GoogleApiDeps } from './google-api.client.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** One search hit (metadata only). */
export interface GmailSearchHit {
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  labelIds: string[];
}

/** An attachment reference — name/type/size only, never the bytes. */
export interface GmailAttachment {
  filename: string;
  mimeType: string;
  size: number;
  attachmentId: string;
}

/** A fully read message. */
export interface GmailMessage {
  id: string;
  threadId: string;
  from: string;
  to: string;
  cc: string;
  subject: string;
  date: string;
  /** RFC 822 Message-ID header (for replies) */
  messageId: string;
  snippet: string;
  /** Decoded body text */
  body: string;
  /** Which part the body came from */
  bodyType: 'text' | 'html' | 'none';
  attachments: GmailAttachment[];
  labelIds: string[];
}

/** One downloaded attachment. */
export interface GmailAttachmentContent {
  messageId: string;
  attachmentId: string;
  /** Decoded size in bytes */
  size: number;
  /** The decoded bytes, base64 (standard) so they travel in JSON */
  dataBase64: string;
}

/** Input to {@link GmailService.search}. */
export interface GmailSearchInput {
  query: string;
  max?: number;
}

/** Input to {@link GmailService.send}. */
/** What `drafts.create` leaves behind in the owner's Drafts. */
export interface GmailDraftResult {
  /** Gmail draft id, used to send or discard it later */
  draftId: string;
  /** Underlying message id, when Gmail returned one */
  id?: string;
  /** Thread the draft sits in */
  threadId?: string;
}

export interface GmailSendInput {
  to: string;
  cc?: string;
  subject: string;
  text: string;
  /** Gmail thread to append to */
  threadId?: string;
  /** RFC 822 Message-ID of the message being answered */
  inReplyTo?: string;
  /** Files to attach, already checked and read (see gmail-attachments) */
  attachments?: GmailOutgoingAttachment[];
}

/** A draft as it is in Gmail right now (what `drafts.send` would send). */
export interface GmailDraftContent {
  draftId: string;
  threadId: string;
  /** From / sendAs address as Gmail stores it ('' = the account default) */
  from: string;
  to: string;
  cc: string;
  /** Bcc recipients — invisible to the other recipients, so the owner's card must show them */
  bcc: string;
  subject: string;
  /** Decoded text/plain body */
  body: string;
  /** Decoded text/html body ('' when none) */
  html: string;
  /** Attachments (names and sizes only) */
  attachments: Array<{ filename: string; size: number }>;
}

/** What `history.list` found since a cursor. */
export interface GmailHistoryAdded {
  /** Cursor to resume from (the response's historyId) */
  historyId: string;
  /** Messages added since the cursor */
  added: Array<{ id: string; threadId: string }>;
}

/** One message of a thread, metadata only. */
export interface GmailThreadMessage {
  id: string;
  from: string;
  subject: string;
  snippet: string;
  labelIds: string[];
}

/** Result of {@link GmailService.send}. */
export interface GmailSendResult {
  id: string;
  threadId: string;
  labelIds: string[];
}

// ---------------------------------------------------------------------------
// Gmail wire types (subset)
// ---------------------------------------------------------------------------

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
}

interface GmailWireMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  payload?: GmailPart;
}

interface GmailAttachmentWire {
  size?: number;
  data?: string;
}

interface GmailListResponse {
  messages?: Array<{ id: string; threadId: string }>;
  resultSizeEstimate?: number;
}

// ---------------------------------------------------------------------------
// Encoding helpers (exported for the tests and the controller's dry-run)
// ---------------------------------------------------------------------------

/**
 * Standard base64url without padding — what `messages.send` expects in `raw`.
 *
 * @param input - Bytes or UTF-8 string
 * @returns base64url string
 */
export function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/**
 * Decode Gmail's base64url body data (tolerates standard base64 too).
 *
 * @param data - base64url string
 * @returns UTF-8 text
 */
export function base64UrlDecode(data: string): string {
  return Buffer.from(data, 'base64url').toString('utf8');
}

/**
 * RFC 2047 encoded-word for a header value that is not plain printable
 * ASCII (a Chinese subject, an emoji); ASCII values are left untouched.
 *
 * @param value - Header value
 * @returns The value as it should appear on the wire
 */
export function encodeHeaderValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/**
 * Wrap a base64 body at the RFC 2045 line width.
 *
 * @param base64 - Unwrapped base64
 * @returns CRLF-wrapped base64
 */
function wrapBase64(base64: string): string {
  const width = GOOGLE_WORKSPACE_CONSTANTS.MIME_LINE_WIDTH;
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += width) lines.push(base64.slice(i, i + width));
  return lines.join('\r\n');
}

/**
 * RFC 2231 `charset''percent-encoded` value, for a file name that is not
 * plain ASCII.
 *
 * @param value - Raw value
 * @returns The extended parameter value
 */
function encodeRfc2231(value: string): string {
  const encoded = encodeURIComponent(value).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `UTF-8''${encoded}`;
}

/**
 * One attachment's MIME part. A plain ASCII name is a quoted string; any
 * other name is sent as RFC 2231 `filename*`, with an RFC 2047 `name` on the
 * content type for clients that only read that one.
 *
 * @param attachment - The file
 * @returns Headers, blank line and base64 body
 */
function attachmentPart(attachment: GmailOutgoingAttachment): string {
  const ascii = /^[\x20-\x7e]*$/.test(attachment.filename);
  const quoted = `"${attachment.filename.replace(/["\\]/g, '\\$&')}"`;
  const name = ascii ? quoted : `"${encodeHeaderValue(attachment.filename)}"`;
  const filename = ascii ? `filename=${quoted}` : `filename*=${encodeRfc2231(attachment.filename)}`;
  return [
    `Content-Type: ${attachment.mimeType}; name=${name}`,
    `Content-Disposition: attachment; ${filename}`,
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(attachment.content.toString('base64')),
  ].join('\r\n');
}

/**
 * Build the RFC 822 message for {@link GmailService.send}. The From header is
 * left to Gmail (it fills in the authenticated user); the body is UTF-8
 * text/plain, base64 transfer-encoded so any script is safe on the wire.
 * With attachments the message is multipart/mixed: the text part first, then
 * one part per file.
 *
 * @param input - Recipients, subject, body, optional reply threading and files
 * @returns The raw message with CRLF line endings
 * @throws GoogleWorkspaceError(400, validation) when `to` or `subject` is empty
 */
export function buildRfc822(input: GmailSendInput): string {
  const CODES = GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES;
  if (!input.to?.trim()) throw new GoogleWorkspaceError(400, CODES.VALIDATION, '"to" is required');
  if (!input.subject?.trim()) throw new GoogleWorkspaceError(400, CODES.VALIDATION, '"subject" is required');

  const headers: string[] = [`To: ${input.to.trim()}`];
  if (input.cc?.trim()) headers.push(`Cc: ${input.cc.trim()}`);
  headers.push(`Subject: ${encodeHeaderValue(input.subject.trim())}`);
  if (input.inReplyTo?.trim()) {
    const ref = input.inReplyTo.trim();
    headers.push(`In-Reply-To: ${ref}`, `References: ${ref}`);
  }
  headers.push('MIME-Version: 1.0');
  const text = input.text ?? '';
  const textPart = `Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(Buffer.from(text, 'utf8').toString('base64'))}`;
  const htmlPart = `Content-Type: text/html; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(Buffer.from(textToHtml(text), 'utf8').toString('base64'))}`;
  // `_` is not in the base64 alphabet, so a boundary cannot occur in a body.
  const altBoundary = `crewly_alt_${randomBytes(16).toString('hex')}`;
  const alternative = `Content-Type: multipart/alternative; boundary="${altBoundary}"\r\n\r\n--${altBoundary}\r\n${textPart}\r\n--${altBoundary}\r\n${htmlPart}\r\n--${altBoundary}--`;
  if (!input.attachments?.length) {
    // Plain text first, HTML last: clients show the last part they understand.
    return `${headers.join('\r\n')}\r\n${alternative}`;
  }
  const boundary = `crewly_${randomBytes(16).toString('hex')}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts = [alternative, ...input.attachments.map(attachmentPart)];
  return `${headers.join('\r\n')}\r\n\r\n${parts.map((p) => `--${boundary}\r\n${p}\r\n`).join('')}--${boundary}--`;
}

/**
 * Escape text for an HTML body.
 *
 * @param value - Raw text
 * @returns Text safe to place between tags or in a quoted attribute
 */
function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * A URL in already-escaped text. It ends at whitespace, an escaped angle
 * bracket or quote (`&gt;` `&lt;` `&quot;`), and at CJK text or punctuation
 * (kana, ideographs, CJK and full-width punctuation) and at General Punctuation
 * dashes, curly quotes and ellipsis (U+2010 to U+2027), so links inside Chinese
 * or Japanese sentences do not swallow the words around them.
 */
const URL_PATTERN = /https?:\/\/(?:(?!&gt;|&lt;|&quot;)[^\s<\u2010-\u2027\u3000-\u30ff\u3400-\u9fff\uff00-\uffef])+/g;

/**
 * Build the HTML twin of a plain-text email body. Paragraphs (blank-line
 * separated) become `<p>`, single newlines become `<br>`, http(s) links become
 * anchors. No line is wrapped, so the reader's window decides where lines
 * break instead of Gmail hard-wrapping the text at about 70 characters.
 *
 * @param text - The body as written
 * @returns An HTML document body fragment
 */
export function textToHtml(text: string): string {
  const paragraphs = text.replace(/\r\n?/g, '\n').trim().split(/\n{2,}/);
  const body = paragraphs
    .filter((p) => p.length > 0)
    .map((p) => {
      const html = escapeHtml(p).replace(URL_PATTERN, (url) => {
        const trail = url.match(/(?:&(?:amp|quot|#39);|[.,;:!?)\]])+$/)?.[0] ?? '';
        const href = trail ? url.slice(0, url.length - trail.length) : url;
        return `<a href="${href}">${href}</a>${trail}`;
      });
      return `<p style="margin:0 0 1em 0">${html.replace(/\n/g, '<br>')}</p>`;
    })
    .join('\n');
  return `<div dir="auto">${body}</div>`;
}

/**
 * Very small HTML → text: drop scripts/styles, turn block boundaries into
 * newlines, strip tags, unescape the common entities, collapse blank runs.
 * Only used when a message has no text/plain part.
 *
 * @param html - HTML source
 * @returns Plain text
 */
export function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Case-insensitive header lookup.
 *
 * @param headers - Gmail header list
 * @param name - Header name
 * @returns Value or empty string
 */
function header(headers: GmailHeader[] | undefined, name: string): string {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? '';
}

/**
 * Walk a MIME tree depth-first.
 *
 * @param part - Root part
 * @param visit - Callback per part
 */
function walkParts(part: GmailPart | undefined, visit: (p: GmailPart) => void): void {
  if (!part) return;
  visit(part);
  for (const child of part.parts ?? []) walkParts(child, visit);
}

/**
 * Pick the body: first text/plain part with inline data, else first text/html
 * (stripped), else nothing.
 *
 * @param payload - Message payload
 * @returns Body text and which kind it was
 */
function extractBody(payload: GmailPart | undefined): { body: string; bodyType: GmailMessage['bodyType'] } {
  let plain: string | undefined;
  let html: string | undefined;
  walkParts(payload, (p) => {
    if (p.filename || !p.body?.data) return;
    const mime = (p.mimeType ?? '').toLowerCase();
    if (mime === 'text/plain' && plain === undefined) plain = base64UrlDecode(p.body.data);
    else if (mime === 'text/html' && html === undefined) html = base64UrlDecode(p.body.data);
  });
  if (plain !== undefined) return { body: plain, bodyType: 'text' };
  if (html !== undefined) return { body: stripHtml(html), bodyType: 'html' };
  return { body: '', bodyType: 'none' };
}

/**
 * The raw decoded text/plain and text/html bodies (first of each).
 *
 * @param payload - Message payload
 * @returns Each body, undefined when absent
 */
function extractRawBodies(payload: GmailPart | undefined): { plain?: string; html?: string } {
  const out: { plain?: string; html?: string } = {};
  walkParts(payload, (p) => {
    if (p.filename || !p.body?.data) return;
    const mime = (p.mimeType ?? '').toLowerCase();
    if (mime === 'text/plain' && out.plain === undefined) out.plain = base64UrlDecode(p.body.data);
    else if (mime === 'text/html' && out.html === undefined) out.html = base64UrlDecode(p.body.data);
  });
  return out;
}

/**
 * Name and size of every part that carries a filename.
 *
 * @param payload - Message payload
 * @returns One entry per file, in message order
 */
function listNamedParts(payload: GmailPart | undefined): Array<{ filename: string; size: number }> {
  const out: Array<{ filename: string; size: number }> = [];
  walkParts(payload, (p) => {
    if (p.filename) out.push({ filename: p.filename, size: p.body?.size ?? 0 });
  });
  return out;
}

/**
 * Every part that carries a filename and an attachmentId.
 *
 * @param payload - Message payload
 * @returns Attachment references
 */
function extractAttachments(payload: GmailPart | undefined): GmailAttachment[] {
  const out: GmailAttachment[] = [];
  walkParts(payload, (p) => {
    if (p.filename && p.body?.attachmentId) {
      out.push({
        filename: p.filename,
        mimeType: p.mimeType ?? 'application/octet-stream',
        size: p.body.size ?? 0,
        attachmentId: p.body.attachmentId,
      });
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Gmail operations on the signed-in owner's mailbox.
 *
 * @example
 * ```ts
 * const gmail = new GmailService({ tokens: GoogleWorkspaceTokenService.getInstance() });
 * const hits = await gmail.search({ query: 'is:unread newer_than:1d' });
 * ```
 */
export class GmailService {
  private readonly deps: GoogleApiDeps;
  private readonly base = GOOGLE_WORKSPACE_CONSTANTS.GMAIL_API_BASE;

  /**
   * @param deps - Token provider and optional fetch override
   */
  constructor(deps: GoogleApiDeps) {
    this.deps = deps;
  }

  /**
   * Gmail search (`messages.list`) followed by one metadata `messages.get`
   * per hit for From / To / Subject / Date and the snippet.
   *
   * @param input - Gmail query string and result cap
   * @returns Hits in Gmail's order (newest first)
   * @throws GoogleWorkspaceError on auth / Google failures
   */
  async search(input: GmailSearchInput): Promise<GmailSearchHit[]> {
    const query = (input.query ?? '').trim();
    const max = clampMax(input.max, GOOGLE_WORKSPACE_CONSTANTS.GMAIL_DEFAULT_MAX_RESULTS, GOOGLE_WORKSPACE_CONSTANTS.GMAIL_MAX_RESULTS_CEILING);

    const list = await googleRequest<GmailListResponse>(
      this.deps,
      buildGoogleUrl(`${this.base}/messages`, { q: query, maxResults: max }),
    );
    const refs = list.messages ?? [];
    if (refs.length === 0) return [];

    const messages = await Promise.all(
      refs.map((ref) =>
        googleRequest<GmailWireMessage>(
          this.deps,
          buildGoogleUrl(`${this.base}/messages/${encodeURIComponent(ref.id)}`, {
            format: 'metadata',
            metadataHeaders: [...GOOGLE_WORKSPACE_CONSTANTS.GMAIL_SEARCH_HEADERS],
          }),
        ),
      ),
    );

    return messages.map((m) => {
      const h = m.payload?.headers;
      return {
        id: m.id,
        threadId: m.threadId,
        from: header(h, 'From'),
        to: header(h, 'To'),
        subject: header(h, 'Subject'),
        date: header(h, 'Date'),
        snippet: m.snippet ?? '',
        labelIds: m.labelIds ?? [],
      };
    });
  }

  /**
   * `messages.attachments.get` — the bytes of one attachment (works with the
   * gmail.readonly scope). Gmail returns base64url; it is decoded here and
   * re-encoded as standard base64 for the JSON hop to the skill.
   *
   * @param messageId - Gmail message id
   * @param attachmentId - `attachmentId` from {@link GmailService.read}
   * @returns Size and base64 content
   * @throws GoogleWorkspaceError — 400 on a missing id, 413 when over the 25 MB cap
   */
  async getAttachment(messageId: string, attachmentId: string): Promise<GmailAttachmentContent> {
    const CODES = GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES;
    if (!messageId?.trim()) throw new GoogleWorkspaceError(400, CODES.VALIDATION, 'message id is required');
    if (!attachmentId?.trim()) throw new GoogleWorkspaceError(400, CODES.VALIDATION, 'attachment id is required');
    const max = GOOGLE_WORKSPACE_CONSTANTS.GMAIL_ATTACHMENT_MAX_BYTES;
    const wire = await googleRequest<GmailAttachmentWire>(
      this.deps,
      `${this.base}/messages/${encodeURIComponent(messageId.trim())}/attachments/${encodeURIComponent(attachmentId.trim())}`,
    );
    const bytes = Buffer.from(wire.data ?? '', 'base64url');
    const size = bytes.length;
    if (size > max || (wire.size ?? 0) > max) {
      throw new GoogleWorkspaceError(413, CODES.VALIDATION, `Attachment is larger than the ${Math.floor(max / (1024 * 1024))} MB limit`);
    }
    return { messageId: messageId.trim(), attachmentId: attachmentId.trim(), size, dataBase64: bytes.toString('base64') };
  }

  /**
   * Full `messages.get`; body decoded (text/plain preferred, stripped
   * text/html as fallback), attachments listed (id, size, type) for getAttachment().
   *
   * @param id - Gmail message id
   * @returns The message
   * @throws GoogleWorkspaceError — 404 when Gmail has no such message
   */
  async read(id: string): Promise<GmailMessage> {
    if (!id?.trim()) {
      throw new GoogleWorkspaceError(400, GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.VALIDATION, 'message id is required');
    }
    const m = await googleRequest<GmailWireMessage>(
      this.deps,
      buildGoogleUrl(`${this.base}/messages/${encodeURIComponent(id.trim())}`, { format: 'full' }),
    );
    const h = m.payload?.headers;
    const { body, bodyType } = extractBody(m.payload);
    return {
      id: m.id,
      threadId: m.threadId,
      from: header(h, 'From'),
      to: header(h, 'To'),
      cc: header(h, 'Cc'),
      subject: header(h, 'Subject'),
      date: header(h, 'Date'),
      messageId: header(h, 'Message-ID'),
      snippet: m.snippet ?? '',
      body,
      bodyType,
      attachments: extractAttachments(m.payload),
      labelIds: m.labelIds ?? [],
    };
  }

  /**
   * `messages.send` with a locally built RFC 822 message.
   *
   * @param input - Recipients, subject, text and optional reply threading
   * @returns The sent message's id / threadId / labels
   * @throws GoogleWorkspaceError(400, validation) for missing to/subject; auth / Google failures
   */
  async send(input: GmailSendInput): Promise<GmailSendResult> {
    const mime = buildRfc822(input);
    const threadId = input.threadId?.trim();
    const meta: { threadId?: string } = threadId ? { threadId } : {};

    const sent = input.attachments?.length
      ? await this.uploadMessage<GmailWireMessage>('messages/send', meta, mime)
      : await googleRequest<GmailWireMessage>(this.deps, `${this.base}/messages/send`, {
        method: 'POST',
        body: { raw: base64UrlEncode(mime), ...meta },
      });
    return { id: sent.id, threadId: sent.threadId, labelIds: sent.labelIds ?? [] };
  }

  /**
   * A multipart upload of a message too large for the JSON `raw` endpoints:
   * the metadata as JSON, then the RFC 822 bytes.
   *
   * @param resource - `drafts` or `messages/send`
   * @param metadata - The request's JSON part
   * @param mime - The RFC 822 message
   * @param method - POST to create, PUT to replace a draft
   * @returns Gmail's response
   */
  private async uploadMessage<T>(resource: string, metadata: object, mime: string, method: 'POST' | 'PUT' = 'POST'): Promise<T> {
    const boundary = `crewly_upload_${randomBytes(16).toString('hex')}`;
    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      'Content-Type: message/rfc822',
      '',
      mime,
      `--${boundary}--`,
    ].join('\r\n');
    return googleRequest<T>(this.deps, buildGoogleUrl(`${GOOGLE_WORKSPACE_CONSTANTS.GMAIL_UPLOAD_BASE}/${resource}`, { uploadType: 'multipart' }), {
      method,
      rawBody: body,
      contentType: `multipart/related; boundary=${boundary}`,
      timeoutMs: GOOGLE_WORKSPACE_CONSTANTS.GMAIL_UPLOAD_TIMEOUT_MS,
    });
  }

  /**
   * `drafts.create` — put the message in the owner's Drafts, unsent.
   *
   * This is what "draft me an email" has to mean. Until now the closest
   * thing was a dry run, which prints a preview into a tool result and
   * leaves nothing behind: the owner could not open it, edit it, or send it
   * later. So an agent asked to draft had a choice between producing
   * something nobody could act on and actually sending — and one of them
   * looks like completing the task.
   *
   * A real draft lands in Gmail, in the right thread, and the owner decides.
   *
   * @param input - Recipients, subject, text and optional reply threading
   * @returns The draft id plus the underlying message ids
   * @throws GoogleWorkspaceError(400, validation) for missing to/subject; auth / Google failures
   */
  async createDraft(input: GmailSendInput): Promise<GmailDraftResult> {
    const mime = buildRfc822(input);
    const threadId = input.threadId?.trim();
    const meta: { threadId?: string } = threadId ? { threadId } : {};

    type Created = { id: string; message?: GmailWireMessage };
    const draft = input.attachments?.length
      ? await this.uploadMessage<Created>('drafts', { message: meta }, mime)
      : await googleRequest<Created>(this.deps, `${this.base}/drafts`, {
        method: 'POST',
        body: { message: { raw: base64UrlEncode(mime), ...meta } },
      });
    return {
      draftId: draft.id,
      ...(draft.message?.id ? { id: draft.message.id } : {}),
      ...(draft.message?.threadId ? { threadId: draft.message.threadId } : {}),
    };
  }

  /**
   * `drafts.update` — replace a draft's content in place. The draft keeps its
   * id, so the owner's Drafts folder shows one draft, not two.
   *
   * @param draftId - The draft to replace
   * @param input - The full new message (same shape as {@link createDraft})
   * @returns The draft id plus the underlying message ids
   * @throws GoogleWorkspaceError(400, validation) for a missing id, to or subject; 404 when the draft is gone
   */
  async updateDraft(draftId: string, input: GmailSendInput): Promise<GmailDraftResult> {
    const id = draftId?.trim();
    if (!id) throw new GoogleWorkspaceError(400, GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.VALIDATION, 'draft id is required');
    const mime = buildRfc822(input);
    const threadId = input.threadId?.trim();
    const meta: { threadId?: string } = threadId ? { threadId } : {};
    type Updated = { id: string; message?: GmailWireMessage };
    const draft = input.attachments?.length
      ? await this.uploadMessage<Updated>(`drafts/${encodeURIComponent(id)}`, { id, message: meta }, mime, 'PUT')
      : await googleRequest<Updated>(this.deps, `${this.base}/drafts/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: { id, message: { raw: base64UrlEncode(mime), ...meta } },
      });
    return {
      draftId: draft.id ?? id,
      ...(draft.message?.id ? { id: draft.message.id } : {}),
      ...(draft.message?.threadId ? { threadId: draft.message.threadId } : {}),
    };
  }

  /**
   * `drafts.get` — the draft's current content, including edits the owner
   * made in Gmail since it was created.
   *
   * @param draftId - The draft
   * @returns Recipients, subject and decoded body
   * @throws GoogleWorkspaceError — 404 when the draft is gone (sent or deleted)
   */
  async getDraft(draftId: string): Promise<GmailDraftContent> {
    if (!draftId?.trim()) {
      throw new GoogleWorkspaceError(400, GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.VALIDATION, 'draft id is required');
    }
    const d = await googleRequest<{ id: string; message?: GmailWireMessage }>(
      this.deps,
      buildGoogleUrl(`${this.base}/drafts/${encodeURIComponent(draftId.trim())}`, { format: 'full' }),
    );
    const payload = d.message?.payload;
    const h = payload?.headers;
    const { plain, html } = extractRawBodies(payload);
    return {
      draftId: d.id,
      threadId: d.message?.threadId ?? '',
      from: header(h, 'From'),
      to: header(h, 'To'),
      cc: header(h, 'Cc'),
      bcc: header(h, 'Bcc'),
      subject: header(h, 'Subject'),
      body: plain ?? '',
      html: html ?? '',
      // Every named part, also one Gmail returns inline (no attachmentId):
      // it goes out with the mail, so the owner's card must show it.
      attachments: listNamedParts(payload),
    };
  }

  /**
   * `drafts.delete` — remove a draft. Only an owner's explicit Discard calls this.
   *
   * @param draftId - The draft
   * @throws GoogleWorkspaceError on auth / Google failures
   */
  async deleteDraft(draftId: string): Promise<void> {
    await googleRequest<unknown>(this.deps, `${this.base}/drafts/${encodeURIComponent(draftId.trim())}`, { method: 'DELETE' });
  }

  /**
   * `users.getProfile` — the mailbox's current historyId (a fresh cursor).
   *
   * @returns Address and historyId
   */
  async getProfile(): Promise<{ emailAddress: string; historyId: string }> {
    const p = await googleRequest<{ emailAddress?: string; historyId?: string }>(this.deps, `${this.base}/profile`);
    return { emailAddress: p.emailAddress ?? '', historyId: String(p.historyId ?? '') };
  }

  /**
   * `history.list` (messageAdded) from a cursor — ONE call per poll tick, paged
   * only when Gmail says there is more.
   *
   * @param startHistoryId - Cursor
   * @returns Messages added and the new cursor
   * @throws GoogleWorkspaceError — 404 when the cursor is too old (resync needed)
   */
  async listHistoryAdded(startHistoryId: string): Promise<GmailHistoryAdded> {
    const added: GmailHistoryAdded['added'] = [];
    let historyId = startHistoryId;
    let pageToken: string | undefined;
    do {
      const r = await googleRequest<{
        history?: Array<{ messagesAdded?: Array<{ message: { id: string; threadId: string } }> }>;
        historyId?: string;
        nextPageToken?: string;
      }>(
        this.deps,
        buildGoogleUrl(`${this.base}/history`, { startHistoryId, historyTypes: 'messageAdded', ...(pageToken ? { pageToken } : {}) }),
      );
      for (const h of r.history ?? []) for (const m of h.messagesAdded ?? []) added.push({ id: m.message.id, threadId: m.message.threadId });
      if (r.historyId) historyId = String(r.historyId);
      pageToken = r.nextPageToken;
    } while (pageToken);
    return { historyId, added };
  }

  /**
   * `messages.get` (metadata) for one message.
   *
   * @param id - Message id
   * @returns Sender, subject, snippet, labels (no body)
   */
  async getMessageMeta(id: string): Promise<GmailThreadMessage & { threadId: string }> {
    const m = await googleRequest<GmailWireMessage>(
      this.deps,
      buildGoogleUrl(`${this.base}/messages/${encodeURIComponent(id)}`, { format: 'metadata', metadataHeaders: [...GOOGLE_WORKSPACE_CONSTANTS.GMAIL_SEARCH_HEADERS] }),
    );
    return { id: m.id, threadId: m.threadId, from: header(m.payload?.headers, 'From'), subject: header(m.payload?.headers, 'Subject'), snippet: m.snippet ?? '', labelIds: m.labelIds ?? [] };
  }

  /**
   * `threads.get` (metadata) — every message in a thread, oldest first.
   *
   * @param threadId - Gmail thread id
   * @returns Messages with sender, subject, snippet and labels
   * @throws GoogleWorkspaceError — 404 when the thread is gone
   */
  async getThread(threadId: string): Promise<GmailThreadMessage[]> {
    if (!threadId?.trim()) {
      throw new GoogleWorkspaceError(400, GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.VALIDATION, 'thread id is required');
    }
    const t = await googleRequest<{ messages?: GmailWireMessage[] }>(
      this.deps,
      buildGoogleUrl(`${this.base}/threads/${encodeURIComponent(threadId.trim())}`, {
        format: 'metadata',
        metadataHeaders: [...GOOGLE_WORKSPACE_CONSTANTS.GMAIL_SEARCH_HEADERS],
      }),
    );
    return (t.messages ?? []).map((m) => ({
      id: m.id,
      from: header(m.payload?.headers, 'From'),
      subject: header(m.payload?.headers, 'Subject'),
      snippet: m.snippet ?? '',
      labelIds: m.labelIds ?? [],
    }));
  }

  /**
   * `drafts.send` — send a draft the owner has approved.
   *
   * @param draftId - The draft to send
   * @returns The sent message's id / threadId / labels
   * @throws GoogleWorkspaceError on auth / Google failures
   */
  async sendDraft(draftId: string): Promise<GmailSendResult> {
    const sent = await googleRequest<GmailWireMessage>(this.deps, `${this.base}/drafts/send`, {
      method: 'POST',
      body: { id: draftId },
    });
    return { id: sent.id, threadId: sent.threadId, labelIds: sent.labelIds ?? [] };
  }
}

/**
 * Coerce a caller-supplied result cap into [1, ceiling], defaulting when
 * absent or not a number.
 *
 * @param value - Requested cap
 * @param fallback - Default
 * @param ceiling - Hard maximum
 * @returns The cap to send to Google
 */
export function clampMax(value: number | undefined, fallback: number, ceiling: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), 1), ceiling);
}
