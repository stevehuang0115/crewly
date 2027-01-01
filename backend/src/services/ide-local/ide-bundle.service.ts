/**
 * Where the IDE's files come from on this computer.
 *
 * The site publishes the IDE build as a tarball next to a manifest. This
 * service downloads it, checks it against the manifest's SHA-256 before
 * unpacking, unpacks it safely into `CREWLY_HOME/ide/<version>/`, and only
 * then switches the `current.json` pointer. Any failure leaves the version
 * in use untouched and logs one line.
 *
 * Sources, in order: the folder named by `CREWLY_IDE_DIR`, the downloaded
 * version (when not older than the one shipped with the package), the
 * package's own `ide/` folder.
 *
 * @module services/ide-local/ide-bundle.service
 */

import { brand } from '../../../../config/brand.js';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { list as tarList, extract as tarExtract } from 'tar';
import { IDE_LOCAL_CONSTANTS as C } from '../../constants.js';
import { atomicWriteFile } from '../../utils/file-io.utils.js';
import { LoggerService } from '../core/logger.service.js';

const logger = LoggerService.getInstance().createComponentLogger('IdeBundle');

/** A dotted numeric version; it becomes a folder name, so nothing else is accepted. */
const VERSION_PATTERN = /^\d{1,9}(\.\d{1,9}){0,3}$/;
/** A plain file name: no folders, no leading dot. */
const FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** What the site publishes about the current IDE build. */
export interface IdeManifest {
  name: string;
  version: string;
  /** Tarball's file name, next to the manifest */
  file: string;
  /** Lower-case hex */
  sha256: string;
  /** Tarball's size in bytes */
  size: number;
  /** Oldest Crewly this build works with */
  minCrewly?: string;
}

/** Where the IDE in use comes from. */
export interface IdeSource {
  dir: string;
  version: string | null;
  from: 'env' | 'cache' | 'bundled';
}

/** `GET /api/ide/status`. */
export interface IdeStatus {
  available: boolean;
  version: string | null;
  url: string | null;
  /**
   * There is no IDE yet and one is on its way: the first download of a new
   * install is waiting to start or running. `crewly start` waits a moment for
   * it before opening a page. Never true when there is an IDE, or when
   * downloads are off.
   */
  arriving: boolean;
}

/** What one update check did. */
export interface IdeCheckResult {
  outcome: 'installed' | 'current' | 'skipped' | 'failed';
  version?: string;
  /** Why nothing was installed */
  reason?: string;
}

/** The pointer file. */
interface IdePointer {
  version: string;
  previous?: string;
  sha256?: string;
  installedAt?: string;
}

/** A refusal with a plain reason. */
export class IdeBundleError extends Error {}

/** The part of `fetch` this service uses. */
export type IdeFetch = (url: string, init: { signal: AbortSignal; redirect: 'follow' }) => Promise<Response>;

/** Options of {@link IdeBundleService}. */
export interface IdeBundleOptions {
  /** CREWLY_HOME */
  home: string;
  /** Root of the installed package */
  packageRoot: string;
  /** This Crewly's version */
  crewlyVersion: string;
  env?: NodeJS.ProcessEnv;
  /** No downloads at all (API-only installs) */
  headless?: boolean;
  fetch?: IdeFetch;
  now?: () => number;
}

/**
 * Compare two dotted numeric versions.
 *
 * @param a - A version
 * @param b - Another
 * @returns Negative, zero or positive as `a` is older than, equal to or newer than `b`
 */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const y = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Whether a URL may be downloaded from: https, or plain http on this computer only.
 *
 * @param url - The URL
 * @returns True when allowed
 */
export function isAllowedBundleUrl(url: URL): boolean {
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

/**
 * Check a manifest and work out where its tarball is.
 *
 * @param raw - The parsed JSON
 * @param manifestUrl - Where it was read from
 * @returns The manifest and the tarball's URL
 * @throws IdeBundleError naming what is wrong
 */
export function parseIdeManifest(raw: unknown, manifestUrl: string): { manifest: IdeManifest; fileUrl: string } {
  let base: URL;
  try {
    base = new URL(manifestUrl);
  } catch {
    throw new IdeBundleError('the manifest address is not a URL');
  }
  if (!isAllowedBundleUrl(base)) throw new IdeBundleError('the manifest must be read over https');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new IdeBundleError('the manifest is not a JSON object');
  const m = raw as Record<string, unknown>;
  if (m['name'] !== C.BUNDLE_NAME) throw new IdeBundleError(`the manifest is not for ${C.BUNDLE_NAME}`);
  const version = m['version'];
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) throw new IdeBundleError('the manifest has no usable version');
  const file = m['file'];
  if (typeof file !== 'string' || !FILE_PATTERN.test(file) || file.includes('..')) throw new IdeBundleError('the manifest must name a plain file');
  const sha256 = m['sha256'];
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256.toLowerCase())) throw new IdeBundleError('the manifest has no SHA-256');
  const size = m['size'];
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) throw new IdeBundleError('the manifest has no size');
  if (size > C.BUNDLE_MAX_BYTES) throw new IdeBundleError(`the IDE is larger than ${C.BUNDLE_MAX_BYTES} bytes`);
  const minCrewly = m['minCrewly'];
  if (minCrewly !== undefined && (typeof minCrewly !== 'string' || !VERSION_PATTERN.test(minCrewly))) {
    throw new IdeBundleError('the manifest has an unusable minCrewly');
  }
  const fileUrl = new URL(file, base);
  if (fileUrl.origin !== base.origin || !isAllowedBundleUrl(fileUrl)) throw new IdeBundleError('the manifest must name a plain file');
  return {
    manifest: { name: C.BUNDLE_NAME, version, file, sha256: sha256.toLowerCase(), size, ...(minCrewly !== undefined ? { minCrewly } : {}) },
    fileUrl: fileUrl.toString(),
  };
}

/**
 * Whether this install downloads the IDE: not when turned off, not on an
 * API-only install, never under tests.
 *
 * @param env - Environment
 * @param headless - API-only install
 * @returns True when downloads may happen
 */
export function ideUpdateEnabled(env: NodeJS.ProcessEnv, headless: boolean): boolean {
  if (headless || env[C.UPDATE_ENV] === '0') return false;
  if (env['NODE_ENV'] === 'test' || env['JEST_WORKER_ID'] !== undefined) return false;
  return true;
}

/** Whether a folder holds an IDE build. */
function isIdeDir(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, C.BUNDLE_REQUIRED_FILE)).isFile();
  } catch {
    return false;
  }
}

/** Whether a path is a folder. */
function isDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** The version a build says it is, if it says. */
function versionOf(dir: string): string | null {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dir, C.BUNDLE_INFO_FILE), 'utf8')) as { version?: unknown };
    return typeof info.version === 'string' && VERSION_PATTERN.test(info.version) ? info.version : null;
  } catch {
    return null;
  }
}

/**
 * Check every entry of a tarball before anything is written: plain files and
 * folders only, all under the top folder, none climbing out.
 *
 * @param file - The tarball
 * @throws IdeBundleError on the first entry that is not allowed
 */
export async function assertSafeIdeTarball(file: string): Promise<void> {
  let problem: string | null = null;
  let entries = 0;
  let bytes = 0;
  const top = C.BUNDLE_TOP_DIR;
  await tarList({
    file,
    strict: true,
    onReadEntry: (entry) => {
      if (problem) return;
      entries += 1;
      bytes += entry.size ?? 0;
      const name = String(entry.path);
      const parts = name.split('/').filter((p) => p.length > 0 && p !== '.');
      if (entry.type !== 'File' && entry.type !== 'Directory') problem = `it holds something that is not a file or a folder (${entry.type}: ${name})`;
      else if (name.startsWith('/') || name.includes('\\') || name.includes('\0') || /^[A-Za-z]:/.test(name)) problem = `it holds an absolute path (${name})`;
      else if (parts.includes('..')) problem = `it holds a path that climbs out of its folder (${name})`;
      else if (parts[0] !== top) problem = `it holds a file outside ${top}/ (${name})`;
      else if (entries > C.BUNDLE_MAX_ENTRIES) problem = 'it holds too many files';
      else if (bytes > C.BUNDLE_MAX_UNPACKED_BYTES) problem = 'it is too large unpacked';
    },
  }).catch((error: unknown) => {
    throw new IdeBundleError(`the download is not a readable tarball (${error instanceof Error ? error.message : String(error)})`);
  });
  if (problem) throw new IdeBundleError(`the download was refused: ${problem}`);
  if (entries === 0) throw new IdeBundleError('the download is empty');
}

/**
 * Finds, downloads and keeps the IDE's files.
 */
export class IdeBundleService {
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: IdeFetch;
  private readonly now: () => number;
  private readonly cacheDir: string;
  private resolved: { at: number; source: IdeSource | null } | null = null;
  private inflight: Promise<IdeCheckResult> | null = null;
  private startTimer: NodeJS.Timeout | null = null;
  /** The check after start has been planned and has not begun. */
  private startPending = false;
  private checkTimer: NodeJS.Timeout | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly options: IdeBundleOptions) {
    this.env = options.env ?? process.env;
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
    this.cacheDir = path.join(options.home, C.BUNDLE_DIR);
  }

  /**
   * The IDE in use right now, if there is one. Cheap: remembered for a few
   * seconds, and forgotten the moment a new version is installed.
   *
   * @returns The folder, its version and where it came from; null when there is no IDE
   */
  current(): IdeSource | null {
    const now = this.now();
    if (this.resolved && now - this.resolved.at < C.RESOLVE_TTL_MS && now >= this.resolved.at) return this.resolved.source;
    const source = this.resolve();
    this.resolved = { at: now, source };
    return source;
  }

  /**
   * What `GET /api/ide/status` answers.
   *
   * @returns Whether there is an IDE, its version and where it opens
   */
  status(): IdeStatus {
    const source = this.current();
    if (source) return { available: true, version: source.version, url: C.HOME_URL, arriving: false };
    return { available: false, version: null, url: null, arriving: this.startPending || this.inflight !== null };
  }

  /**
   * Be told when an IDE becomes available after there was none.
   *
   * @param listener - Called once per arrival
   * @returns Stops listening
   */
  onAvailable(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Check for a new version shortly after start and once an hour. Does nothing
   * when downloads are off, on an API-only install, or under tests.
   */
  start(): void {
    if (this.startTimer || this.checkTimer) return;
    if (!ideUpdateEnabled(this.env, this.options.headless === true)) return;
    const run = (): void => {
      this.startPending = false;
      void this.check();
    };
    this.startPending = true;
    // A new install has no IDE at all: fetch it at once, someone is about to open a page.
    this.startTimer = setTimeout(() => run(), this.current() ? C.UPDATE_START_DELAY_MS : 0);
    this.startTimer.unref();
    this.checkTimer = setInterval(run, C.UPDATE_INTERVAL_MS);
    this.checkTimer.unref();
  }

  /** Stop checking. */
  stop(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.startTimer = null;
    this.checkTimer = null;
    this.startPending = false;
  }

  /**
   * Look at the manifest and install its version when it is not the one in
   * use. Never throws: a failure is logged in one line and the version in use stays.
   *
   * @returns What happened
   */
  check(): Promise<IdeCheckResult> {
    if (!this.inflight) {
      this.inflight = this.runCheck()
        .catch((error: unknown): IdeCheckResult => {
          const reason = error instanceof Error ? error.message : String(error);
          logger.warn(`The IDE was not updated: ${reason}`);
          return { outcome: 'failed', reason };
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }

  /** The folder a downloaded version lives in. */
  private versionDir(version: string): string {
    return path.join(this.cacheDir, version);
  }

  /** The pointer, when it names a usable version. */
  private readPointer(): IdePointer | null {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.cacheDir, C.BUNDLE_POINTER_FILE), 'utf8')) as Record<string, unknown>;
      const version = raw['version'];
      if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) return null;
      const previous = raw['previous'];
      return { version, ...(typeof previous === 'string' && VERSION_PATTERN.test(previous) ? { previous } : {}) };
    } catch {
      return null;
    }
  }

  /** Work out the source afresh. */
  private resolve(): IdeSource | null {
    const configured = this.env[C.DIR_ENV];
    if (configured && configured.length > 0) {
      const dir = path.resolve(configured);
      if (isDir(dir)) return { dir, version: versionOf(dir), from: 'env' };
    }
    const bundledDir = path.join(this.options.packageRoot, C.DEFAULT_DIR);
    const bundled: IdeSource | null = isDir(bundledDir) ? { dir: bundledDir, version: versionOf(bundledDir), from: 'bundled' } : null;
    const pointer = this.readPointer();
    if (pointer && isIdeDir(this.versionDir(pointer.version))) {
      // A build shipped with a newer package wins over an older download.
      if (!bundled?.version || compareVersions(pointer.version, bundled.version) >= 0) {
        return { dir: this.versionDir(pointer.version), version: pointer.version, from: 'cache' };
      }
    }
    return bundled;
  }

  /** One check. */
  private async runCheck(): Promise<IdeCheckResult> {
    const before = this.resolve();
    if (before?.from === 'env') return { outcome: 'skipped', reason: `${C.DIR_ENV} names the IDE to use` };
    const manifestUrl = this.env[C.MANIFEST_URL_ENV] || C.MANIFEST_URL;
    try {
      if (!isAllowedBundleUrl(new URL(manifestUrl))) throw new Error('not allowed');
    } catch {
      throw new IdeBundleError('the manifest must be read over https');
    }
    const { manifest, fileUrl } = parseIdeManifest(await this.fetchManifest(manifestUrl), manifestUrl);
    if (manifest.minCrewly && compareVersions(manifest.minCrewly, this.options.crewlyVersion) > 0) {
      logger.info(`IDE ${manifest.version} needs Crewly ${manifest.minCrewly} or newer; this is ${this.options.crewlyVersion}`);
      return { outcome: 'skipped', version: manifest.version, reason: brand`needs Crewly ${manifest.minCrewly}` };
    }
    const pointer = this.readPointer();
    if (pointer?.version === manifest.version && isIdeDir(this.versionDir(manifest.version))) {
      return { outcome: 'current', version: manifest.version };
    }
    if (before?.from === 'bundled' && before.version && compareVersions(manifest.version, before.version) < 0) {
      return { outcome: 'skipped', version: manifest.version, reason: brand`the IDE that came with Crewly (${before.version}) is newer` };
    }

    await fs.promises.mkdir(this.cacheDir, { recursive: true });
    const tag = `${manifest.version}-${randomBytes(6).toString('hex')}`;
    const tarball = path.join(this.cacheDir, `.download-${tag}.tgz`);
    const staging = path.join(this.cacheDir, `.unpack-${tag}`);
    try {
      await this.download(fileUrl, tarball, manifest);
      await assertSafeIdeTarball(tarball);
      await fs.promises.mkdir(staging, { recursive: true });
      await tarExtract({
        file: tarball,
        cwd: staging,
        strict: true,
        strip: 1,
        preservePaths: false,
        // Checked above; kept here too so nothing else is ever written.
        filter: (_p, entry) => {
          const type = (entry as { type?: string }).type;
          return type === 'File' || type === 'Directory';
        },
      });
      if (!isIdeDir(staging)) throw new IdeBundleError(`the download has no ${C.BUNDLE_REQUIRED_FILE}`);
      const target = this.versionDir(manifest.version);
      // A leftover of the same version is not the one in use (checked above).
      await fs.promises.rm(target, { recursive: true, force: true });
      await fs.promises.rename(staging, target);
      const next: IdePointer = {
        version: manifest.version,
        ...(pointer && pointer.version !== manifest.version ? { previous: pointer.version } : {}),
        sha256: manifest.sha256,
        installedAt: new Date(this.now()).toISOString(),
      };
      await atomicWriteFile(path.join(this.cacheDir, C.BUNDLE_POINTER_FILE), JSON.stringify(next, null, 2));
      this.resolved = null;
      await this.prune(next);
      logger.info(`IDE ${manifest.version} installed`);
      if (!before && this.current()) for (const listener of [...this.listeners]) listener();
      return { outcome: 'installed', version: manifest.version };
    } finally {
      await fs.promises.rm(tarball, { force: true }).catch(() => undefined);
      await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Read the manifest. */
  private async fetchManifest(url: string): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), C.MANIFEST_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(url, { signal: controller.signal, redirect: 'follow' });
      if (!res.ok) throw new IdeBundleError(`the manifest answered ${res.status}`);
      if (res.url && !isAllowedBundleUrl(new URL(res.url))) throw new IdeBundleError('the manifest must be read over https');
      const text = await res.text();
      if (text.length > C.MANIFEST_MAX_BYTES) throw new IdeBundleError('the manifest is too large');
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new IdeBundleError('the manifest is not JSON');
      }
    } catch (error) {
      if (error instanceof IdeBundleError) throw error;
      throw new IdeBundleError(`the manifest could not be read (${controller.signal.aborted ? 'timed out' : error instanceof Error ? error.message : String(error)})`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Download the tarball to a file, stopping past the size the manifest gives, and check its hash. */
  private async download(url: string, file: string, manifest: IdeManifest): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), C.BUNDLE_TIMEOUT_MS);
    const limit = Math.min(manifest.size, C.BUNDLE_MAX_BYTES);
    const hash = createHash('sha256');
    let bytes = 0;
    let out: fs.promises.FileHandle | null = null;
    try {
      const res = await this.fetchImpl(url, { signal: controller.signal, redirect: 'follow' });
      if (!res.ok || !res.body) throw new IdeBundleError(`the download answered ${res.status}`);
      if (res.url && !isAllowedBundleUrl(new URL(res.url))) throw new IdeBundleError('the download must come over https');
      out = await fs.promises.open(file, 'wx', 0o600);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) {
          controller.abort();
          throw new IdeBundleError(`the download is larger than the ${limit} bytes the manifest gives`);
        }
        hash.update(value);
        await out.write(value);
      }
    } catch (error) {
      if (error instanceof IdeBundleError) throw error;
      throw new IdeBundleError(`the download failed (${controller.signal.aborted ? 'timed out' : error instanceof Error ? error.message : String(error)})`);
    } finally {
      clearTimeout(timer);
      await out?.close().catch(() => undefined);
    }
    if (bytes !== manifest.size) throw new IdeBundleError(`the download is ${bytes} bytes, the manifest gives ${manifest.size}`);
    if (hash.digest('hex') !== manifest.sha256) throw new IdeBundleError('the download does not match the SHA-256 in the manifest');
  }

  /** Keep the version in use and the one before it; delete the rest and any leftovers. */
  private async prune(pointer: IdePointer): Promise<void> {
    const keep = new Set([C.BUNDLE_POINTER_FILE, pointer.version, ...(pointer.previous ? [pointer.previous] : [])]);
    let names: string[];
    try {
      names = await fs.promises.readdir(this.cacheDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (keep.has(name)) continue;
      if (!VERSION_PATTERN.test(name) && !name.startsWith('.download-') && !name.startsWith('.unpack-')) continue;
      await fs.promises.rm(path.join(this.cacheDir, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

let instance: IdeBundleService | null = null;

/**
 * Set the service the backend uses (null on an API-only install and in tests).
 *
 * @param service - The service
 */
export function setIdeBundle(service: IdeBundleService | null): void {
  instance?.stop();
  instance = service;
}

/**
 * The service the backend uses.
 *
 * @returns The service, or null when this install serves no IDE
 */
export function getIdeBundle(): IdeBundleService | null {
  return instance;
}
