/**
 * Strip or unwrap PTY `[NOTIFY]...[/NOTIFY]` protocol blocks from agent prose.
 *
 * Crewly's orchestrator prompt teaches PTY runtimes (Claude Code, Gemini CLI,
 * etc.) to emit `[NOTIFY] ... --- ... [/NOTIFY]` blocks so `TerminalGateway`
 * can intercept them from terminal stdout. Non-PTY runtimes (in-process
 * `crewly-agent` and `AntigravityStreamRuntimeService` in `stream-json` mode)
 * have no terminal gateway — their raw `result.text` is auto-routed directly
 * to Chat UI and Slack. Without stripping, a trailing `[NOTIFY]` block leaks
 * raw protocol headers (`conversationId:`, `type:`, `title:`, `---`) straight
 * into Slack threads.
 *
 * Behavior:
 * - Fenced code blocks (` ``` … ``` `) are untouched so agents explaining the
 *   format keep their examples.
 * - Normal prose outside `[NOTIFY]` blocks is kept and the protocol block(s)
 *   are removed.
 * - If the entire message consists only of `[NOTIFY]` block(s) (optionally
 *   preceded by a bare speaker tag like `[Orc]` or `[Orc · iriss-air]`), the
 *   block body is unwrapped via {@link parseNotifyContent} so genuine answers
 *   are never silently dropped.
 *
 * @module utils/notify-markup
 */

import { parseNotifyContent } from '../types/chat.types.js';

/** Result of {@link stripNotifyMarkup}. */
export interface StrippedNotifyText {
  /** Cleaned user-facing text. */
  text: string;
  /** True when at least one `[NOTIFY]` protocol block or stray tag was removed/unwrapped. */
  stripped: boolean;
}

/** Quick guard to skip regex work on messages with no notify tag. */
const ANY_NOTIFY_TAG_RE = /\[\s*\/?\s*NOTIFY\s*\]/i;

/** Paired `[NOTIFY]...[/NOTIFY]` block (non-greedy). */
const PAIRED_NOTIFY_BLOCK_RE = /\[\s*NOTIFY\s*\]([\s\S]*?)\[\s*\/\s*NOTIFY\s*\]/gi;

/**
 * Unclosed trailing `[NOTIFY]` protocol block (e.g. truncated output).
 * Only matches when the content after `[NOTIFY]` clearly starts with a
 * protocol header, a `---` separator, or a JSON payload — so ordinary prose
 * mentioning `[NOTIFY]` is never truncated.
 */
const UNCLOSED_NOTIFY_BLOCK_RE =
  /\[\s*NOTIFY\s*\][ \t]*\r?\n([ \t]*(?:(?:conversationId|type|title|channelId|threadTs|urgency|metadata)\s*:|---|\{)[\s\S]*)$/i;

/** Stray closing `[/NOTIFY]` tag. */
const LONE_CLOSE_TAG_RE = /\[\s*\/\s*NOTIFY\s*\]/gi;

/** Bare speaker prefix tag with no body after it (e.g. `[Orc]`, `[Orc · iriss-air]`). */
const BARE_SPEAKER_TAG_RE = /^\[[^\]\n]{1,48}\]$/;

/**
 * Normalize line-ending whitespace and collapse excessive blank lines.
 *
 * @param value - Raw string to tidy
 * @returns Tidied text
 */
function tidyWhitespace(value: string): string {
  return value
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Strip or unwrap `[NOTIFY]...[/NOTIFY]` blocks from user-facing text.
 *
 * @param raw - Agent text or outgoing Slack message text
 * @returns Cleaned text and whether any notify markup was removed/unwrapped
 *
 * @example
 * ```ts
 * stripNotifyMarkup('Done.\n\n[NOTIFY]\nconversationId: c1\ntype: info\n---\nDuplicate.\n[/NOTIFY]');
 * // → { text: 'Done.', stripped: true }
 *
 * stripNotifyMarkup('[NOTIFY]\nconversationId: c1\n---\nUpgrade complete.\n[/NOTIFY]');
 * // → { text: 'Upgrade complete.', stripped: true }
 * ```
 */
export function stripNotifyMarkup(raw: string): StrippedNotifyText {
  const input = raw ?? '';
  if (!input || !ANY_NOTIFY_TAG_RE.test(input)) {
    return { text: input, stripped: false };
  }

  const extractedBlocks: string[] = [];
  let matchedAny = false;

  // Split on fenced code blocks so odd indices (code fences) are untouched.
  const segments = input.split(/(```[\s\S]*?```)/g);
  const cleanedSegments = segments.map((segment, index) => {
    if (index % 2 === 1) return segment;

    let out = segment.replace(PAIRED_NOTIFY_BLOCK_RE, (_full, inner: string) => {
      matchedAny = true;
      extractedBlocks.push(inner);
      return '';
    });

    out = out.replace(UNCLOSED_NOTIFY_BLOCK_RE, (_full, inner: string) => {
      matchedAny = true;
      extractedBlocks.push(inner);
      return '';
    });

    const withoutStrayClose = out.replace(LONE_CLOSE_TAG_RE, '');
    if (withoutStrayClose !== out) {
      matchedAny = true;
      out = withoutStrayClose;
    }

    return out;
  });

  if (!matchedAny) {
    return { text: input, stripped: false };
  }

  const outerText = tidyWhitespace(cleanedSegments.join(''));
  const barePrefix = BARE_SPEAKER_TAG_RE.test(outerText) ? outerText : '';

  if (outerText && !barePrefix) {
    return { text: outerText, stripped: true };
  }

  // Nothing meaningful remained outside the [NOTIFY] block(s) — unwrap the
  // protocol payload so the user still receives the actual message body.
  const unwrappedBodies: string[] = [];
  for (const block of extractedBlocks) {
    const parsed = parseNotifyContent(block);
    const body = parsed?.message ? tidyWhitespace(parsed.message) : '';
    if (body && !unwrappedBodies.includes(body)) {
      unwrappedBodies.push(body);
    }
  }

  if (unwrappedBodies.length === 0) {
    return { text: '', stripped: true };
  }

  const combined = unwrappedBodies.join('\n\n');
  const finalText = barePrefix ? `${barePrefix} ${combined}` : combined;
  return { text: finalText, stripped: true };
}
