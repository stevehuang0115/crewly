/**
 * Gmail outgoing attachments — turns the local paths an agent names into the
 * bytes of a draft, and refuses the ones that must never leave the machine.
 *
 * The check lives in the backend, not in the skill: the backend is what reads
 * the file, so it must not become a way around the credential guard.
 *
 * Refused: a relative path, a missing file, anything that is not a regular
 * file (after resolving symlinks), a file with more than one hard link (its
 * other name could be a guarded one), a file in a guarded location, a name
 * with control characters, and a total over Gmail's 25 MB.
 *
 * @module services/google/gmail-attachments
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GOOGLE_WORKSPACE_CONSTANTS } from '../../constants.js';
import { CREWLY_CONSTANTS } from '../../../../config/constants.js';
import { getGuardedCredentialPaths, type GuardedPath } from '../core/credential-files.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { GoogleWorkspaceError } from './google-workspace-token.service.js';

/** One file to attach to an outgoing mail. */
export interface GmailOutgoingAttachment {
  /** Name the recipient sees */
  filename: string;
  /** Content type, from the extension */
  mimeType: string;
  /** The file's bytes */
  content: Buffer;
}

/** Name and size of an attachment, safe to echo back and log. */
export interface GmailAttachmentSummary {
  filename: string;
  size: number;
}

/** Overrides for tests. */
export interface LoadAttachmentsOptions {
  /** Total size cap in bytes */
  maxTotalBytes?: number;
}

/**
 * Locations that can never be attached: everything the credential guard
 * refuses to agents, plus the secret directories and env files of both
 * Crewly homes.
 *
 * @returns Absolute paths, as configured (symlinks not yet resolved)
 */
export function getRefusedAttachmentPaths(): GuardedPath[] {
  const homes = [getCrewlyHomePath(), path.join(process.env.HOME || os.homedir(), CREWLY_CONSTANTS.PATHS.CREWLY_HOME)];
  const out = [...getGuardedCredentialPaths()];
  for (const home of new Set(homes.map((h) => path.resolve(h)))) {
    for (const dir of GOOGLE_WORKSPACE_CONSTANTS.GMAIL_ATTACHMENT_REFUSED_DIRS) {
      out.push({ id: dir, path: path.join(home, dir), isDirectory: true });
    }
    for (const file of GOOGLE_WORKSPACE_CONSTANTS.GMAIL_ATTACHMENT_REFUSED_FILES) {
      out.push({ id: file, path: path.join(home, file), isDirectory: false });
    }
  }
  return out;
}

/**
 * Content type for a file name.
 *
 * @param filename - Name with extension
 * @returns MIME type; application/octet-stream when the extension is unknown
 */
export function attachmentMimeType(filename: string): string {
  return GOOGLE_WORKSPACE_CONSTANTS.GMAIL_ATTACHMENT_MIME_TYPES[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * The on-disk spelling of a path with symlinks resolved; a path that does not
 * exist is returned normalised.
 *
 * @param p - Absolute path
 * @returns Resolved path
 */
function canonical(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The guarded location a path falls in. Compared without case: the default
 * macOS and Windows file systems open `Secrets/` as `secrets/`.
 *
 * @param candidates - The path as given and as resolved
 * @param refused - Guarded locations
 * @returns Rule id, or undefined when the path is allowed
 */
function refusedRule(candidates: string[], refused: GuardedPath[]): string | undefined {
  const paths = candidates.map((c) => c.toLowerCase());
  for (const g of refused) {
    for (const root of new Set([g.path, canonical(g.path)])) {
      const r = root.toLowerCase();
      if (paths.some((p) => p === r || p.startsWith(r + path.sep))) return g.id;
    }
  }
  return undefined;
}

/**
 * A 400 the skill shows to the agent as is.
 *
 * @param message - What is wrong
 * @returns The error
 */
function refuse(message: string): GoogleWorkspaceError {
  return new GoogleWorkspaceError(400, GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.VALIDATION, message);
}

/**
 * Check and read every attachment. All or nothing: one bad path refuses the
 * whole list, so a draft is never made with some of its files missing.
 *
 * The checks run on the open file descriptor, so the bytes read are those of
 * the file that was checked.
 *
 * @param filePaths - Absolute paths
 * @param options - Test overrides
 * @returns The attachments, in the order given
 * @throws GoogleWorkspaceError(400, validation) naming the refused path
 */
export function loadGmailAttachments(filePaths: string[], options: LoadAttachmentsOptions = {}): GmailOutgoingAttachment[] {
  const max = options.maxTotalBytes ?? GOOGLE_WORKSPACE_CONSTANTS.GMAIL_OUTGOING_ATTACHMENTS_MAX_BYTES;
  const refused = getRefusedAttachmentPaths();
  const out: GmailOutgoingAttachment[] = [];
  let total = 0;
  for (const given of filePaths) {
    if (!path.isAbsolute(given)) throw refuse(`Attachment path must be absolute: ${given}`);
    const filename = path.basename(given);
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(given)) throw refuse('Attachment path contains control characters');

    let real: string;
    try {
      real = fs.realpathSync.native(given);
    } catch {
      // A guarded path is reported as guarded whether or not it exists.
      const rule = refusedRule([path.resolve(given)], refused);
      throw refuse(rule ? `Refusing to attach ${given}: it is in a credential location (${rule})` : `Attachment not found: ${given}`);
    }
    const rule = refusedRule([path.resolve(given), real], refused);
    if (rule) throw refuse(`Refusing to attach ${given}: it is in a credential location (${rule})`);

    let fd: number;
    try {
      // O_NONBLOCK: opening a named pipe must not hang the request.
      fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (err) {
      throw refuse(`Cannot read attachment ${given}: ${(err as NodeJS.ErrnoException).code ?? 'open failed'}`);
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw refuse(`Attachment is not a regular file: ${given}`);
      if (stat.nlink > 1) throw refuse(`Refusing to attach ${given}: the file has more than one hard link; attach a copy of it`);
      total += stat.size;
      if (total > max) throw refuse(`Attachments are over the ${Math.floor(max / (1024 * 1024))} MB total limit (at ${given})`);
      const content = fs.readFileSync(fd);
      if (content.length !== stat.size) throw refuse(`Attachment changed while it was being read: ${given}`);
      out.push({ filename, mimeType: attachmentMimeType(filename), content });
    } finally {
      fs.closeSync(fd);
    }
  }
  return out;
}

/**
 * Names and sizes of loaded attachments.
 *
 * @param attachments - Loaded files
 * @returns One summary per file
 */
export function summarizeAttachments(attachments: GmailOutgoingAttachment[]): GmailAttachmentSummary[] {
  return attachments.map((a) => ({ filename: a.filename, size: a.content.length }));
}
