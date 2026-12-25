/**
 * Open a message's file from the Cloud portal.
 *
 * Cloud keeps only a file's name, type and size; the bytes stay on this
 * machine. When the owner taps a file card in the portal, the portal asks
 * this machine (over the relay, as the owner) to open that file. The machine
 * finds the file through the MESSAGE — never through a path the caller sends —
 * checks it, and uploads that one file as a short-lived Cloud handoff
 * (15 minutes). The portal then plays or shows it from a signed URL.
 *
 * Two ways to ask:
 *  - `open`: the answer waits for the whole upload. For files up to 50 MB (a
 *    portal from before large files, and anything that wants one answer).
 *  - `openTracked`: the upload runs on its own and each answer says how far it
 *    is, so a long video (up to 2 GB) does not have to fit in one request's
 *    wait. The file is streamed from disk straight to Cloud's storage; a copy
 *    over 50 MB lives an hour, long enough to watch it.
 *
 * Where a message's files come from:
 *  - `[Slack File: PATH (NAME, MIME, SIZE)]` markers in the text: a file
 *    someone posted in Slack, downloaded to `~/.crewly/tmp/slack-files`. Text
 *    can be typed by anyone in Slack, so these must resolve inside that folder.
 *  - `[Slack Image: PATH (WxH), MIME]` markers: a picture someone posted in
 *    Slack, downloaded to `~/.crewly/tmp/slack-images` as `<slack id>-<name>`.
 *    The portal shows it by its name without the id.
 *    A file of either marker that has since been cleaned up is fetched from
 *    Slack again when the card is opened, from the very Slack message the row
 *    records; it goes back where it was, so the next open finds it.
 *  - `metadata.files[]`: a file an agent shared to Slack (`Shared report.pdf`).
 *    Written by the backend only; the file may be in a project or a temp dir.
 *  - `chat_attachments` rows: a file uploaded into chat, under the
 *    attachments folder.
 *  - `metadata.slackFiles[]` / an `[attachments: …]` line on a row recorded
 *    from a Slack thread read: a file of a Slack post this machine never
 *    downloaded. It is fetched from Slack when the card is opened — only the
 *    files of that very Slack message (channel and ts come from metadata the
 *    backend wrote), into `~/.crewly/tmp/slack-files`.
 *
 * Every file is resolved with realpath (so a link cannot escape its folder),
 * must be a regular file under the size cap, and is refused when it looks
 * like a secret.
 *
 * @module services/chat-v2/message-file-open
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PORTAL_FILE_OPEN_CONSTANTS as C, SLACK_MESSAGE_DISPLAY_CONSTANTS } from '../../constants.js';
import { slackFilesOfRow } from '../slack/slack-message-files.js';
import { isSecretPath } from '../file-handoff/file-handoff.service.js';

/** Where a file of a message came from. */
export type MessageFileOrigin = 'slack' | 'shared' | 'upload';

/** One file a message refers to. */
export interface MessageFileRef {
  /** Name the portal shows (and asks for) */
  name: string;
  /** Local path as recorded */
  path: string;
  mimeType: string;
  origin: MessageFileOrigin;
}

/** What the portal needs to fetch the uploaded copy. */
export interface OpenedFile {
  handoffId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  /** When Cloud deletes the copy (ISO) */
  expiresAt: string;
}

/** An upload still running: what a portal that follows it is told. */
export interface OpenProgress {
  status: 'uploading';
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  /** Bytes sent to Cloud so far */
  sentBytes: number;
}

/** One answer of a followed open: the file is in Cloud, or how far the upload is. */
export type TrackedOpen = { ready: OpenedFile } | { uploading: OpenProgress };

/**
 * Why a file could not be opened. `cloud_full`: the account's temporary space
 * in Cloud is taken (it frees itself as copies expire). `busy`: this machine is
 * already uploading as many files as it does at once.
 */
export type OpenFileErrorCode = 'message_not_found' | 'file_not_found' | 'file_missing' | 'too_large' | 'refused' | 'upload_failed' | 'cloud_full' | 'busy';

/** A refusal with a code the portal can word. */
export class OpenFileError extends Error {
  constructor(
    readonly code: OpenFileErrorCode,
    message: string,
    /**
     * For `too_large`: the largest size that would have been taken (when only
     * known to be less than the file, one byte less). Always given, so the
     * portal can tell this machine from one that stops at 50 MB and says nothing.
     */
    readonly maxBytes?: number,
  ) {
    super(message);
    this.name = 'OpenFileError';
  }

  /** HTTP status for the code. */
  get status(): number {
    switch (this.code) {
      case 'message_not_found':
      case 'file_not_found':
      case 'file_missing':
        return 404;
      case 'too_large':
        return 413;
      case 'refused':
        return 403;
      case 'cloud_full':
        return 507;
      case 'busy':
        return 429;
      default:
        return 502;
    }
  }
}

/** The message lookup this module needs (ChatV2Service). */
export interface MessageFileSources {
  content: string;
  metadata: Record<string, unknown> | null;
  attachments: Array<{ name: string | null; mimeType: string; path: string }>;
}

/** A file of a Slack message that is not on this machine yet. */
export interface SlackRemoteFileRequest {
  /** Slack file id, when the row kept it */
  fileId?: string;
  /** Slack channel of the message */
  channelId: string;
  /** Slack ts of the message */
  ts: string;
  /** Thread root ts, when the message is a reply */
  threadTs?: string;
  /** The file's name, as the card shows it */
  name: string;
  /**
   * Slack's id for the file as read from the message's text. Text can be
   * typed by anyone, so it only picks among the files of that Slack message;
   * it is never fetched on its own.
   */
  textFileId?: string;
}

/** A Slack file fetched to disk (the part of `SlackFileFetchService.get` used here). */
export interface FetchedSlackFile {
  meta: { id?: string; name: string; mimetype: string; otherFileIds?: string[] };
  localPath: string;
}

/**
 * Fetch one file of a Slack message to disk: by its id when the row kept it,
 * else through the message (its first file, then its other files, until the
 * name matches).
 *
 * @param get - `SlackFileFetchService.get` (file id or message link → saved file)
 * @param req - Which file of which message
 * @param maxBytes - Size cap for each fetch
 * @returns Where the file was saved and its type
 * @throws OpenFileError `too_large`, `file_missing` (Slack would not give it) or `file_not_found` (no file of that name on the message)
 */
export async function fetchSlackFileOfMessage(
  get: (fileRef: string, opts: { maxBytes: number }) => Promise<FetchedSlackFile>,
  req: SlackRemoteFileRequest,
  maxBytes: number,
): Promise<{ path: string; mimeType: string }> {
  const fetchOne = async (fileRef: string): Promise<FetchedSlackFile> => {
    try {
      return await get(fileRef, { maxBytes });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'too_large') throw new OpenFileError('too_large', `The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`, maxBytes);
      throw new OpenFileError('file_missing', `Slack did not give the file: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  if (req.fileId) {
    const got = await fetchOne(req.fileId);
    return { path: got.localPath, mimeType: got.meta.mimetype };
  }
  const threaded = req.threadTs && req.threadTs !== req.ts ? `?thread_ts=${req.threadTs}` : '';
  const first = await fetchOne(`https://slack.com/archives/${req.channelId}/p${req.ts.replace('.', '')}${threaded}`);
  const others = (first.meta.otherFileIds ?? []).slice(0, SLACK_MESSAGE_DISPLAY_CONSTANTS.MAX_FILES_PER_MESSAGE);
  if (req.textFileId) {
    if (first.meta.id === req.textFileId) return { path: first.localPath, mimeType: first.meta.mimetype };
    if (others.includes(req.textFileId)) {
      const named = await fetchOne(req.textFileId);
      return { path: named.localPath, mimeType: named.meta.mimetype };
    }
  }
  if (first.meta.name === req.name) return { path: first.localPath, mimeType: first.meta.mimetype };
  for (const id of others) {
    const other = await fetchOne(id);
    if (other.meta.name === req.name) return { path: other.localPath, mimeType: other.meta.mimetype };
  }
  throw new OpenFileError('file_not_found', 'That Slack message has no such file.');
}

/** Dependencies (injectable for tests). */
export interface MessageFileOpenerDeps {
  getSources: (messageId: string) => MessageFileSources | null;
  /** Upload one checked file as a short-lived handoff (FileHandoffService.uploadFile) */
  upload: (
    file: string,
    sizeBytes: number,
    opts: { fileName: string; contentType: string; ttlMinutes: number; timeoutMs: number; onProgress?: (sentBytes: number) => void },
  ) => Promise<{ handoffId: string }>;
  /** `~/.crewly/tmp/slack-files` */
  slackFilesDir: () => string;
  /** `~/.crewly/tmp/slack-images` (pictures posted in Slack) */
  slackImagesDir?: () => string;
  /** chat-v2 attachments folder */
  attachmentsDir: () => string;
  /** Crewly's home folders (nothing else inside them may be opened) */
  crewlyHomes: () => string[];
  /** Project folders an agent's shared file may live in */
  projectDirs: () => Promise<string[]>;
  /** Temp folders an agent's shared file may live in */
  tempDirs?: () => string[];
  /**
   * Fetch a file of a Slack message into `slackFilesDir`
   * ({@link fetchSlackFileOfMessage}). Without it such files cannot be opened.
   */
  fetchSlackFile?: (req: SlackRemoteFileRequest) => Promise<{ path: string; mimeType: string }>;
  now?: () => number;
  /** How long one answer of a followed open waits for the upload (default TRACKED_WAIT_MS; tests) */
  trackedWaitMs?: number;
}

/** A followed upload. */
interface TrackedJob {
  progress: OpenProgress;
  /** Settles (never rejects) when the upload ends either way */
  done: Promise<void>;
  /** Why it failed, kept until a caller is told */
  error?: OpenFileError;
  endedAtMs?: number;
}

/** A message's file, found and checked. */
interface PreparedFile {
  ref: MessageFileRef;
  /** Real path */
  real: string;
  size: number;
  contentType: string;
}

const SLACK_CHANNEL_ID = /^[CDG][A-Z0-9]{6,20}$/;
const SLACK_TS = /^\d{10}\.\d{6}$/;
const SLACK_FILE_ID = /^F[A-Z0-9]{6,20}$/;
const SLACK_FILE = /\[Slack File(?: \(linked\))?:\s*([^\]\n]*)\]/g;
const SLACK_IMAGE = /\[Slack Image:\s*([^\]\n]*)\]/g;
/** `PATH (WxH), MIME` or `PATH, MIME`: the path ends at its extension. */
const SLACK_IMAGE_INNER = /^(.*?\.[A-Za-z0-9]{1,6})(?: \(\d+x\d+\))?(?:, ([^,()\s]+))?$/;
/** Slack's id in front of a downloaded picture's name (`F0CUKDV40GM-IMG_7046.png`). */
const SLACK_ID_PREFIX = /^F[A-Z0-9]{6,14}-(?=.)/;
/** `PATH (NAME, MIME, SIZE)`: the path ends at its extension, the name may hold parentheses. */
const SLACK_FILE_INNER = /^(.*?\.[A-Za-z0-9]{1,6}) \((.*), ([^,()]+), ([^,()]+)\)$/;

/** Content types by extension, for a file recorded without one. */
const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  webm: 'video/webm',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
};

const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/**
 * A usable content type: the recorded one when it looks right, else by extension.
 *
 * @param recorded - Type as recorded (may be empty)
 * @param name - File name
 * @returns A content type
 */
export function contentTypeFor(recorded: string, name: string): string {
  const r = recorded.trim().toLowerCase();
  if (MIME_RE.test(r) && r !== 'application/octet-stream') return r;
  const ext = path.extname(name).slice(1).toLowerCase();
  return EXT_MIME[ext] ?? 'application/octet-stream';
}

/**
 * Every file a message refers to, by the name the portal shows.
 *
 * @param src - The message's text, metadata and attachments
 * @returns The files, first mention wins for a repeated name
 */
export function listMessageFiles(src: MessageFileSources): MessageFileRef[] {
  const out: MessageFileRef[] = [];
  const add = (ref: MessageFileRef): void => {
    if (ref.name && ref.path && !out.some((f) => f.name === ref.name)) out.push(ref);
  };
  for (const a of src.attachments) {
    add({ name: a.name || path.basename(a.path), path: a.path, mimeType: a.mimeType, origin: 'upload' });
  }
  for (const m of src.content.matchAll(SLACK_FILE)) {
    const inner = m[1].trim();
    const parts = inner.match(SLACK_FILE_INNER);
    if (parts) add({ name: parts[2].trim(), path: parts[1].trim(), mimeType: parts[3].trim(), origin: 'slack' });
    else add({ name: path.basename(inner), path: inner, mimeType: '', origin: 'slack' });
  }
  for (const m of src.content.matchAll(SLACK_IMAGE)) {
    const parts = m[1].trim().match(SLACK_IMAGE_INNER);
    if (!parts) continue;
    const base = path.basename(parts[1]);
    const short = base.replace(SLACK_ID_PREFIX, '');
    // Two pictures of one name in a message: the later one keeps Slack's id in its name (the portal does the same).
    const name = out.some((f) => f.name === short) ? base : short;
    add({ name, path: parts[1].trim(), mimeType: (parts[2] ?? '').trim(), origin: 'slack' });
  }
  const files = src.metadata?.['files'];
  if (Array.isArray(files)) {
    for (const f of files) {
      if (!f || typeof f !== 'object') continue;
      const rec = f as Record<string, unknown>;
      const p = typeof rec['path'] === 'string' ? rec['path'] : '';
      const name = typeof rec['name'] === 'string' && rec['name'] ? rec['name'] : path.basename(p);
      if (p) add({ name, path: p, mimeType: '', origin: 'shared' });
    }
  }
  return out;
}

/**
 * Which Slack message a row came from, read from metadata the backend wrote.
 *
 * @param src - The message's metadata
 * @returns The channel and ts, or null when the row is not from Slack
 */
function slackMessageOf(src: MessageFileSources): { channelId: string; ts: string; threadTs?: string } | null {
  const channelId = src.metadata?.['slackChannelId'];
  const ts = src.metadata?.['slackTs'];
  const threadTs = src.metadata?.['slackThreadTs'];
  if (typeof channelId !== 'string' || !SLACK_CHANNEL_ID.test(channelId) || typeof ts !== 'string' || !SLACK_TS.test(ts)) return null;
  return { channelId, ts, ...(typeof threadTs === 'string' && SLACK_TS.test(threadTs) ? { threadTs } : {}) };
}

function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

function real(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Opens files of messages for the portal, reusing an upload of the same file
 * while it has a few minutes left.
 */
export class MessageFileOpener {
  private readonly cache = new Map<string, { opened: OpenedFile; expiresAtMs: number }>();
  private readonly inFlight = new Map<string, Promise<OpenedFile>>();
  private readonly jobs = new Map<string, TrackedJob>();
  private readonly now: () => number;

  constructor(private readonly deps: MessageFileOpenerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Upload one file of a message for the portal.
   *
   * @param messageId - The chat-v2 message id (Cloud's `localId`)
   * @param name - The file's name, as the portal shows it
   * @returns Where the portal fetches it
   * @throws OpenFileError
   */
  async open(messageId: string, name: string): Promise<OpenedFile> {
    const key = `${messageId}\u0000${name}`;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAtMs - this.now() >= C.REUSE_MIN_LEFT_MS) return hit.opened;
    const running = this.inFlight.get(key);
    if (running) return running;
    const work = this.upload(messageId, name).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    const opened = await work;
    this.remember(key, opened);
    return opened;
  }

  /**
   * Open one file of a message for a portal that follows the upload: the
   * upload runs on its own, and this answers as soon as it is done or after a
   * short wait with how far it is. Asking again (same message, same name)
   * follows the same upload. A failure is told to the next caller, once.
   *
   * @param messageId - The chat-v2 message id (Cloud's `localId`)
   * @param name - The file's name, as the portal shows it
   * @returns Where the portal fetches it, or the upload's progress
   * @throws OpenFileError
   */
  async openTracked(messageId: string, name: string): Promise<TrackedOpen> {
    const key = `${messageId}\u0000${name}`;
    const ready = (): OpenedFile | null => {
      const hit = this.cache.get(key);
      return hit && hit.expiresAtMs - this.now() >= C.REUSE_MIN_LEFT_MS ? hit.opened : null;
    };
    const known = ready();
    if (known) return { ready: known };
    let job = this.liveJob(key);
    if (job?.error) {
      this.jobs.delete(key);
      throw job.error;
    }
    if (!job) {
      for (const k of [...this.jobs.keys()]) this.liveJob(k);
      const active = [...this.jobs.values()].filter((j) => !j.endedAtMs).length;
      if (active >= C.TRACKED_MAX_ACTIVE) throw new OpenFileError('busy', 'This computer is already sending other files. Try again when one has finished.');
      const prepared = await this.prepare(messageId, name, C.TRACKED_MAX_FILE_BYTES);
      // Another request for the same file may have started it while this one was checking.
      job = this.liveJob(key) ?? this.startJob(key, prepared);
    }
    // A small file is there within the wait, so its first answer is the file; a long one reports progress.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      job.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.deps.trackedWaitMs ?? C.TRACKED_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    const opened = ready();
    if (opened) return { ready: opened };
    if (job.error) {
      this.jobs.delete(key);
      throw job.error;
    }
    return { uploading: { ...job.progress } };
  }

  /** The followed upload of a key, unless it failed too long ago to matter. */
  private liveJob(key: string): TrackedJob | undefined {
    const job = this.jobs.get(key);
    if (job?.endedAtMs && this.now() - job.endedAtMs > C.TRACKED_FAILURE_HOLD_MS) {
      this.jobs.delete(key);
      return undefined;
    }
    return job;
  }

  private startJob(key: string, prepared: PreparedFile): TrackedJob {
    const job: TrackedJob = {
      progress: { status: 'uploading', fileName: prepared.ref.name, mimeType: prepared.contentType, sizeBytes: prepared.size, sentBytes: 0 },
      done: Promise.resolve(),
    };
    job.done = this.send(prepared, C.TRACKED_IDLE_TIMEOUT_MS, (sent) => {
      job.progress.sentBytes = Math.min(prepared.size, Math.max(job.progress.sentBytes, sent));
    }).then(
      (opened) => {
        this.remember(key, opened);
        if (this.jobs.get(key) === job) this.jobs.delete(key);
      },
      (err: unknown) => {
        job.error = err instanceof OpenFileError ? err : new OpenFileError('upload_failed', err instanceof Error ? err.message : String(err));
        job.endedAtMs = this.now();
      },
    );
    this.jobs.set(key, job);
    return job;
  }

  private remember(key: string, opened: OpenedFile): void {
    this.cache.delete(key);
    this.cache.set(key, { opened, expiresAtMs: Date.parse(opened.expiresAt) });
    while (this.cache.size > C.CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
  }

  private async upload(messageId: string, name: string): Promise<OpenedFile> {
    return this.send(await this.prepare(messageId, name, C.MAX_FILE_BYTES), C.UPLOAD_TIMEOUT_MS);
  }

  /** Find the file through the message and check it. */
  private async prepare(messageId: string, name: string, maxBytes: number): Promise<PreparedFile> {
    const src = this.deps.getSources(messageId);
    if (!src) throw new OpenFileError('message_not_found', 'That message is not on this machine.');
    const listed = listMessageFiles(src).find((f) => f.name === name);
    const ref = listed ? await this.backFromSlack(src, listed) : await this.fetchFromSlack(src, name);
    if (!ref) throw new OpenFileError('file_not_found', 'That message has no such file.');
    const checked = await this.check(ref, maxBytes);
    return { ref, real: checked.real, size: checked.size, contentType: contentTypeFor(ref.mimeType, ref.name) };
  }

  /** Upload a checked file; a copy over the one-answer cap lives longer, so a long video can be watched. */
  private async send(file: PreparedFile, timeoutMs: number, onProgress?: (sentBytes: number) => void): Promise<OpenedFile> {
    const ttlMinutes = file.size > C.MAX_FILE_BYTES ? C.LARGE_TTL_MINUTES : C.TTL_MINUTES;
    let handoffId: string;
    try {
      ({ handoffId } = await this.deps.upload(file.real, file.size, {
        fileName: file.ref.name,
        contentType: file.contentType,
        ttlMinutes,
        timeoutMs,
        ...(onProgress ? { onProgress } : {}),
      }));
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      const cloudCode = (err as { code?: unknown } | null)?.code;
      if (cloudCode === 'quota_exceeded') throw new OpenFileError('cloud_full', `Cloud has no room for the file right now: ${text}`);
      if (cloudCode === 'too_large') throw new OpenFileError('too_large', `Cloud does not take a file this large: ${text}`, Math.min(file.size - 1, C.TRACKED_MAX_FILE_BYTES));
      throw new OpenFileError('upload_failed', `Could not upload the file to Cloud: ${text}`);
    }
    return {
      handoffId,
      fileName: file.ref.name,
      mimeType: file.contentType,
      sizeBytes: file.size,
      expiresAt: new Date(this.now() + ttlMinutes * 60_000).toISOString(),
    };
  }

  /**
   * A file that was downloaded from Slack and has since been cleaned up:
   * fetch it again from the Slack message the row records, and put it back
   * where it was. Anything else is returned as it is ({@link check} judges it).
   *
   * @param src - The message's text and metadata
   * @param ref - The file as the message names it
   * @returns The file, on disk again when Slack gave it
   * @throws OpenFileError when Slack does not give it
   */
  private async backFromSlack(src: MessageFileSources, ref: MessageFileRef): Promise<MessageFileRef> {
    if (ref.origin !== 'slack' || !this.deps.fetchSlackFile || !path.isAbsolute(ref.path) || real(ref.path)) return ref;
    // Only a file that belonged in a folder of Slack downloads can have been cleaned up from it.
    const folder = path.dirname(ref.path);
    const downloads = [this.deps.slackFilesDir(), this.deps.slackImagesDir?.() ?? ''].filter(Boolean).map((d) => path.resolve(d));
    const at = slackMessageOf(src);
    if (!at || path.resolve(ref.path) !== ref.path || !downloads.includes(folder)) return ref;
    const base = path.basename(ref.path);
    const id = SLACK_ID_PREFIX.test(base) ? base.slice(0, base.indexOf('-')) : '';
    const fetched = await this.deps.fetchSlackFile({ ...at, ...(SLACK_FILE_ID.test(id) ? { textFileId: id } : {}), name: ref.name });
    const mimeType = ref.mimeType || fetched.mimeType;
    if (path.resolve(fetched.path) === ref.path) return { ...ref, mimeType };
    try {
      await fs.promises.mkdir(folder, { recursive: true });
      await fs.promises.copyFile(fetched.path, ref.path, fs.constants.COPYFILE_EXCL);
      return { ...ref, mimeType };
    } catch {
      // The fetched copy serves just as well; only the next open has to fetch again.
      return { ...ref, path: fetched.path, mimeType };
    }
  }

  /**
   * A file the message only describes (a Slack post read back from its
   * thread): fetch it from Slack now. Channel and ts are read from metadata
   * the backend wrote, never from the text, so only the files of that Slack
   * message can be fetched.
   *
   * @param src - The message's text and metadata
   * @param name - The file's name, as the portal shows it
   * @returns The fetched file, or null when the message describes no such Slack file
   * @throws OpenFileError when Slack does not give it
   */
  private async fetchFromSlack(src: MessageFileSources, name: string): Promise<MessageFileRef | null> {
    if (!this.deps.fetchSlackFile) return null;
    const card = slackFilesOfRow(src.content, src.metadata)?.files.find((f) => f.name === name);
    if (!card) return null;
    const at = slackMessageOf(src);
    if (!at) return null;
    const fetched = await this.deps.fetchSlackFile({
      ...(typeof card.id === 'string' && SLACK_FILE_ID.test(card.id) ? { fileId: card.id } : {}),
      ...at,
      name,
    });
    return { name, path: fetched.path, mimeType: card.mimeType ?? fetched.mimeType, origin: 'slack' };
  }

  /**
   * Resolve and check one file: it must still exist, be a regular file under
   * the cap, sit in a folder its origin allows, and not look like a secret.
   */
  private async check(ref: MessageFileRef, maxBytes: number): Promise<{ real: string; size: number }> {
    if (!path.isAbsolute(ref.path)) throw new OpenFileError('refused', 'The file has no absolute path.');
    const r = real(ref.path);
    if (!r) throw new OpenFileError('file_missing', 'The file is no longer on this machine.');
    let st: fs.Stats;
    try {
      st = fs.statSync(r);
    } catch {
      throw new OpenFileError('file_missing', 'The file is no longer on this machine.');
    }
    if (!st.isFile()) throw new OpenFileError('refused', 'Not a regular file.');
    if (st.size === 0) throw new OpenFileError('file_missing', 'The file is empty.');
    if (st.size > maxBytes) throw new OpenFileError('too_large', `The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`, maxBytes);

    const resolveDir = (d: string): string | null => (d ? real(d) : null);
    const slackDir = resolveDir(this.deps.slackFilesDir());
    const slackImagesDir = resolveDir(this.deps.slackImagesDir?.() ?? '');
    const uploadDir = resolveDir(this.deps.attachmentsDir());
    const managed = [slackDir, slackImagesDir, uploadDir].filter((d): d is string => !!d);
    let allowed: boolean;
    let base: string | null = null;
    if (ref.origin === 'slack') {
      base = [slackDir, slackImagesDir].find((d): d is string => !!d && within(r, d)) ?? null;
      allowed = !!base;
    } else if (ref.origin === 'upload') {
      base = uploadDir && within(r, uploadDir) ? uploadDir : null;
      allowed = !!base;
    } else {
      // An agent's shared file: inside Crewly's own folders only where Crewly keeps files people sent.
      const homes = this.deps.crewlyHomes().map(resolveDir).filter((d): d is string => !!d);
      const inHome = homes.some((h) => within(r, h));
      const temps = (this.deps.tempDirs?.() ?? [os.tmpdir(), '/tmp']).map(resolveDir).filter((d): d is string => !!d);
      const projects = (await this.deps.projectDirs()).map(resolveDir).filter((d): d is string => !!d);
      base = managed.find((d) => within(r, d)) ?? null;
      if (!base && !inHome) base = [...projects, ...temps].find((d) => within(r, d)) ?? null;
      allowed = !!base;
    }
    if (!allowed || !base) throw new OpenFileError('refused', 'The file is not in a folder the portal may open.');
    if (isSecretPath(path.relative(base, r)) || isSecretPath(path.basename(r))) {
      throw new OpenFileError('refused', 'The file looks like a secret and is never sent.');
    }
    return { real: r, size: st.size };
  }
}
