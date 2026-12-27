/**
 * The owner's picture for the IDE this backend serves.
 *
 * A computer signed in to Crewly Cloud holds the owner's token; with it the
 * Cloud serves the owner's picture (`GET /api/cloud/me/avatar`, the route
 * the Cloud's own IDE uses). The picture is kept on disk under CREWLY_HOME
 * and served from there, so the IDE shows the owner's face instead of a
 * letter, without a request to the Cloud per page.
 *
 * - Asking the Cloud never holds up an answer: {@link version} and
 *   {@link read} answer from what is kept and start an ask in the background
 *   when one is due. The first page after signing in shows the letter.
 * - One ask a day at most, with the kept version, so an unchanged picture
 *   is not sent again and a changed one replaces it. Signing in as another
 *   account asks at once. A failed ask is tried again after a few minutes.
 * - Only a small image is kept; anything else leaves what was kept alone.
 * - The picture belongs to one account: signed in as someone else, or
 *   signed out, it is not served.
 *
 * @module services/ide-local/owner-avatar-local.service
 */

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { atomicWriteFile } from '../../utils/file-io.utils.js';
import { LoggerService } from '../core/logger.service.js';

const logger = LoggerService.getInstance().createComponentLogger('OwnerAvatarLocal');
const A = IDE_LOCAL_CONSTANTS.AVATAR;
const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** What is kept beside the picture. */
interface AvatarMeta {
  /** Whose picture (a digest of the account, never its name) */
  account: string;
  /** The picture's version; null: the account has none */
  version: string | null;
  /** Content type of the kept picture */
  type: string | null;
  /** When the Cloud last answered (epoch ms) */
  checkedAt: number;
}

/** The Crewly Cloud this computer is signed in to. */
export interface OwnerAvatarCloud {
  /** Cloud base URL */
  url: string;
  /** The owner's access token */
  token: string;
  /** Who the token is for (any stable text; only its digest is kept) */
  account: string;
}

/** Dependencies. */
export interface OwnerAvatarLocalDeps {
  /** CREWLY_HOME */
  home: string;
  /** The Cloud sign-in, or null when this computer is not signed in */
  cloud: () => OwnerAvatarCloud | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** A kept picture. */
export interface OwnerAvatarPicture {
  bytes: Buffer;
  type: string;
  version: string;
}

/** What one ask did (tests and logs). */
export type OwnerAvatarAsk = 'kept' | 'unchanged' | 'none' | 'refused' | 'failed' | 'signed-out';

/**
 * Read a response body up to a size.
 *
 * @param res - The response
 * @param max - Most bytes taken
 * @returns The bytes, or null when there are more
 */
async function readCapped(res: Response, max: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > max) return null;
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const parts: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

/** The owner's picture, kept from Crewly Cloud. */
export class OwnerAvatarLocalService {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private meta: AvatarMeta | null | undefined;
  private inflight: Promise<OwnerAvatarAsk> | null = null;
  private failedAt = 0;

  /** @param deps - Home folder, the Cloud sign-in, fetch and clock */
  constructor(private readonly deps: OwnerAvatarLocalDeps) {
    this.dir = path.join(deps.home, A.DIR);
    this.now = deps.now ?? Date.now;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  /**
   * The version of the picture the IDE can ask this backend for. Answers
   * from what is kept, and starts an ask in the background when one is due.
   *
   * @returns The version; null when there is no picture to serve
   */
  version(): string | null {
    const cloud = this.cloud();
    if (!cloud) return null;
    this.refreshIfDue();
    const meta = this.readMeta();
    return meta && meta.account === this.digest(cloud.account) ? meta.version : null;
  }

  /**
   * The kept picture of the signed-in owner.
   *
   * @returns Bytes, type and version; null when there is none
   */
  read(): OwnerAvatarPicture | null {
    const cloud = this.cloud();
    if (!cloud) return null;
    this.refreshIfDue();
    const meta = this.readMeta();
    if (!meta || meta.account !== this.digest(cloud.account) || !meta.version || !meta.type) return null;
    try {
      const bytes = fs.readFileSync(path.join(this.dir, A.FILE));
      return bytes.byteLength > 0 && bytes.byteLength <= A.MAX_BYTES ? { bytes, type: meta.type, version: meta.version } : null;
    } catch {
      return null;
    }
  }

  /** Start an ask when one is due. Never throws, never waits. */
  refreshIfDue(): void {
    if (this.inflight || !this.due()) return;
    void this.refresh();
  }

  /**
   * Ask the Cloud for the picture now (one ask at a time).
   *
   * @returns What the ask did
   */
  refresh(): Promise<OwnerAvatarAsk> {
    if (!this.inflight) {
      this.inflight = this.ask()
        .catch((error: unknown): OwnerAvatarAsk => {
          logger.debug('The owner picture was not read', { error: error instanceof Error ? error.message : String(error) });
          return 'failed';
        })
        .then((outcome) => {
          if (outcome === 'failed' || outcome === 'refused') this.failedAt = this.now();
          return outcome;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }

  /** Whether the Cloud should be asked now. */
  private due(): boolean {
    const cloud = this.cloud();
    if (!cloud) return false;
    const now = this.now();
    if (this.failedAt && now - this.failedAt < A.RETRY_MS && now >= this.failedAt) return false;
    const meta = this.readMeta();
    if (!meta || meta.account !== this.digest(cloud.account)) return true;
    return now - meta.checkedAt >= A.REFRESH_MS || now < meta.checkedAt;
  }

  /** The sign-in, when it is whole. */
  private cloud(): OwnerAvatarCloud | null {
    try {
      const cloud = this.deps.cloud();
      return cloud && cloud.url && cloud.token && cloud.account ? cloud : null;
    } catch {
      return null;
    }
  }

  private digest(account: string): string {
    return createHash('sha256').update(account).digest('hex').slice(0, 32);
  }

  /** What is kept, read once and remembered. */
  private readMeta(): AvatarMeta | null {
    if (this.meta !== undefined) return this.meta;
    let meta: AvatarMeta | null = null;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, A.META_FILE), 'utf8')) as Record<string, unknown>;
      const { account, version, type, checkedAt } = raw;
      const typed = type === null || (typeof type === 'string' && (A.TYPES as readonly string[]).includes(type));
      const versioned = version === null || (typeof version === 'string' && VERSION_PATTERN.test(version));
      if (typeof account === 'string' && typeof checkedAt === 'number' && typed && versioned) {
        meta = { account, version: version as string | null, type: type as string | null, checkedAt };
      }
    } catch {
      /* nothing kept */
    }
    this.meta = meta;
    return meta;
  }

  private async writeMeta(meta: AvatarMeta): Promise<void> {
    await fs.promises.mkdir(this.dir, { recursive: true });
    await atomicWriteFile(path.join(this.dir, A.META_FILE), JSON.stringify(meta, null, 2));
    this.meta = meta;
  }

  /** One ask. */
  private async ask(): Promise<OwnerAvatarAsk> {
    const cloud = this.cloud();
    if (!cloud) return 'signed-out';
    const account = this.digest(cloud.account);
    const kept = this.readMeta();
    const mine = kept && kept.account === account ? kept : null;
    const res = await this.fetchImpl(`${cloud.url.replace(/\/+$/, '')}${A.CLOUD_PATH}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${cloud.token}`, ...(mine?.version && mine.type ? { 'If-None-Match': `"${mine.version}"` } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(A.TIMEOUT_MS),
    });
    const checkedAt = this.now();
    if (res.status === 304 && mine) {
      await this.writeMeta({ ...mine, checkedAt });
      return 'unchanged';
    }
    if (res.status === 404) {
      await fs.promises.rm(path.join(this.dir, A.FILE), { force: true });
      await this.writeMeta({ account, version: null, type: null, checkedAt });
      return 'none';
    }
    if (!res.ok) throw new Error(`the Cloud answered ${res.status}`);
    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!(A.TYPES as readonly string[]).includes(type)) {
      await res.body?.cancel().catch(() => undefined);
      logger.warn('The owner picture was not kept: not an image', { type: type.slice(0, 40) });
      return 'refused';
    }
    const bytes = await readCapped(res, A.MAX_BYTES);
    if (!bytes || bytes.byteLength === 0) {
      logger.warn('The owner picture was not kept: empty or too large', { max: A.MAX_BYTES });
      return 'refused';
    }
    const etag = (res.headers.get('etag') ?? '').replace(/^W\//, '').replace(/"/g, '');
    const version = VERSION_PATTERN.test(etag) ? etag : createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    await fs.promises.mkdir(this.dir, { recursive: true });
    // Whole or not at all: written beside, then moved into place.
    const beside = path.join(this.dir, `.${A.FILE}-${randomBytes(6).toString('hex')}`);
    try {
      await fs.promises.writeFile(beside, bytes, { flag: 'wx', mode: 0o600 });
      await fs.promises.rename(beside, path.join(this.dir, A.FILE));
    } catch (error) {
      await fs.promises.rm(beside, { force: true });
      throw error;
    }
    await this.writeMeta({ account, version, type, checkedAt });
    return 'kept';
  }
}
