/**
 * Files the owner attached in the portal to a message for a channel, a thread
 * or an agent. The portal uploads them to Cloud first and names them in the
 * message (`ownerFiles`: handoff ids); this machine fetches them BEFORE the
 * message is stored, and writes one line per file under the owner's words, in
 * the form a file posted in Slack already has (`[Slack Image: …]`,
 * `[Slack File: …]`). Agents, the portal and the file opener all read that
 * form, so the file travels with its message everywhere the message goes.
 *
 * A file that cannot be fetched refuses the whole message: the owner is told
 * and sends again, instead of an agent answering words about a missing file.
 *
 * @module services/file-handoff/owner-message-files
 */

import * as fs from 'fs';
import * as path from 'path';
import { FILE_HANDOFF_CONSTANTS as C } from '../../constants.js';
import { inboundFileHint } from '../../utils/inbound-file-hint.utils.js';
import { contentTypeFor } from '../chat-v2/message-file-open.js';
import { formatSize, type FileHandoffService } from './file-handoff.service.js';

/** The files could not be taken; `status` is the HTTP answer. */
export class OwnerFilesError extends Error {
  constructor(
    public readonly status: 400 | 502,
    public readonly code: 'bad_owner_files' | 'owner_files_not_received',
    message: string,
  ) {
    super(message);
    this.name = 'OwnerFilesError';
  }
}

/** A file of a message, on this machine. */
export interface OwnerMessageFile {
  path: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
}

/** A file line and the reading hint that may follow it. */
const IMAGE_LINE = /^\[Slack Image: (.+?\.[A-Za-z0-9]{1,6}), ([^,()\s\]]+)\]$/;
const FILE_LINE = /^\[Slack File: (.+?\.[A-Za-z0-9]{1,6}) \((.*), ([^,()]+), ([^,()]+)\)\]$/;
const HINT_LINE = /^\[Hint: .*\]$/;

/**
 * The handoff ids of a request body's `ownerFiles`.
 *
 * @param raw - The field as received
 * @returns The ids without repeats; empty when the field is absent
 * @throws OwnerFilesError 400 when it is not a short list of handoff ids
 */
export function parseOwnerFiles(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const id = new RegExp(`^${C.ID_PATTERN}$`);
  if (!Array.isArray(raw) || raw.length > C.OWNER_MAX_FILES || !raw.every((x): x is string => typeof x === 'string' && id.test(x))) {
    throw new OwnerFilesError(400, 'bad_owner_files', `ownerFiles must be a list of at most ${C.OWNER_MAX_FILES} file ids.`);
  }
  return [...new Set(raw)];
}

/**
 * A name that can stand inside a file line: no brackets or line breaks, and
 * an extension (the line's path is read up to it).
 *
 * @param name - The file's own name
 * @returns The name used on this machine
 */
export function lineSafeName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\[/g, '(').replace(/\]/g, ')').trim() || 'file';
  return /\.[A-Za-z0-9]{1,6}$/.test(clean) ? clean : `${clean}.bin`;
}

/**
 * The line(s) that stand for one file in a message.
 *
 * @param file - The file
 * @returns The line, followed by the hint naming the skill that reads it
 */
export function ownerFileLines(file: OwnerMessageFile): string[] {
  if (file.mimeType.startsWith('image/')) return [`[Slack Image: ${file.path}, ${file.mimeType}]`];
  const hint = inboundFileHint({ name: file.name, mimetype: file.mimeType, localPath: file.path });
  return [`[Slack File: ${file.path} (${file.name}, ${file.mimeType}, ${formatSize(file.sizeBytes)})]`, ...(hint ? [hint] : [])];
}

/**
 * Fetch the files and put their lines under the owner's words.
 *
 * @param text - What the owner wrote (may be empty)
 * @param ids - Handoff ids ({@link parseOwnerFiles})
 * @param root - Folder the files are kept in (`~/.crewly/tmp/slack-files`)
 * @param service - Fetches one handoff
 * @returns The message's text
 * @throws OwnerFilesError 502 when any file cannot be fetched
 */
export async function withOwnerFiles(text: string, ids: readonly string[], root: string, service: Pick<FileHandoffService, 'downloadToInbox'>): Promise<string> {
  if (ids.length === 0) return text;
  let files: OwnerMessageFile[];
  try {
    files = await Promise.all(
      ids.map(async (id) => {
        const got = await service.downloadToInbox(id, root, undefined, C.DOWNLOAD_TIMEOUT_MS);
        const name = lineSafeName(got.fileName);
        const at = path.join(path.dirname(got.path), name);
        if (at !== got.path) fs.renameSync(got.path, at);
        return { path: at, name, mimeType: contentTypeFor('', name), sizeBytes: got.sizeBytes };
      }),
    );
  } catch (err) {
    throw new OwnerFilesError(502, 'owner_files_not_received', `The attached files did not reach this computer: ${err instanceof Error ? err.message : String(err)}`);
  }
  return [...(text.trim() ? [text.trim()] : []), ...files.flatMap(ownerFileLines)].join('\n');
}

/**
 * Split a message's file lines from its words, for a place that shows the
 * files itself (Slack), where a path on this machine says nothing.
 *
 * @param content - The stored message
 * @param root - Only files under this folder are taken; any other line stays as words
 * @returns The words, and the files in order
 */
export function splitOwnerFiles(content: string, root: string): { text: string; files: OwnerMessageFile[] } {
  const base = path.resolve(root) + path.sep;
  const files: OwnerMessageFile[] = [];
  const words: string[] = [];
  let afterFile = false;
  for (const line of content.split('\n')) {
    const image = line.match(IMAGE_LINE);
    const other = image ? null : line.match(FILE_LINE);
    const at = image?.[1] ?? other?.[1];
    if (at && path.resolve(at) === at && at.startsWith(base)) {
      files.push({ path: at, name: other?.[2] ?? path.basename(at), mimeType: image?.[2] ?? other![3]!, sizeBytes: 0 });
      afterFile = true;
      continue;
    }
    if (afterFile && HINT_LINE.test(line)) continue;
    afterFile = false;
    words.push(line);
  }
  return { text: words.join('\n').trim(), files };
}
