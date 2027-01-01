/**
 * A plugin's own screen, shown by this computer's backend to the IDE on this
 * computer.
 *
 * On Crewly Cloud a plugin's `ui/` folder is an app on the Apps host: a
 * trusted page (the "shell") frames the plugin's files in a sandbox without
 * an origin, and answers the screen's `crewly.*` calls itself. The Apps host
 * can only be framed by the Cloud's own pages, so the local IDE gets the same
 * arrangement from this backend instead:
 *
 *  - the files are the installed plugin's own `ui/` folder (and the plugin
 *    kit beside it), read from disk and served with the sandbox and content
 *    rules of the Apps host: no origin, no network, no forms, no frames;
 *  - the page around them ({@link PLUGIN_SCREEN_ASSETS}) answers the screen's
 *    calls. App data is read and written through this computer's Apps client,
 *    the one agents use, so it is the same data the Cloud's screen shows;
 *  - a write is the owner's: it is noted for the app wake service, so the
 *    team is told as it is when the owner writes in the Cloud's screen;
 *  - only the collections the plugin declares (`permissions.ui.appData`) can
 *    be named.
 *
 * A screen is opened with the IDE's session and gets a key of its own, good
 * for that one app. Nothing is kept on disk.
 *
 * @module services/ide-local/plugin-screen-local.service
 */

import { brandText } from '../../../../config/brand.js';
import path from 'path';
import { randomBytes, timingSafeEqual } from 'crypto';
import { readFile, realpath } from 'fs/promises';
import { CREWLY_PLUGIN_CONSTANTS, IDE_LOCAL_CONSTANTS } from '../../constants.js';
import type { InstalledItemRecord } from '../../types/marketplace.types.js';
import type { PluginManifest } from '../crewly-plugin/plugin-manifest.types.js';
import { PLUGIN_KIT } from '../crewly-plugin/plugin-sidecar.service.js';

const S = IDE_LOCAL_CONSTANTS.PLUGIN_SCREEN;
const SIDECAR = CREWLY_PLUGIN_CONSTANTS.SIDECAR;

/** The files of the page around a screen. */
export const PLUGIN_SCREEN_ASSETS = { SHELL: 'shell.js', SDK: 'sdk.js' } as const;

/** Where the script inside a screen is served, relative to the screen's files. */
export const PLUGIN_SCREEN_SDK_PATH = '_crewly/sdk.js';

/** A refusal with the status and code the page is answered. */
export class PluginScreenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** One request to the Apps service, as this computer's Apps client takes it. */
export type PluginScreenAppsRequest = (
  method: string,
  path: string,
  opts?: { body?: unknown; query?: Record<string, string | number | undefined> },
) => Promise<unknown>;

/** What the screens need from this computer. */
export interface PluginScreenLocalDeps {
  /** The installed items */
  installed: () => Promise<InstalledItemRecord[]>;
  /** The Apps service, called as this computer */
  apps: PluginScreenAppsRequest;
  /** The owner wrote a document (for the app wake service) */
  ownerWrote: (appId: string, write: { collection: string; docId: string; rev?: number; deleted?: boolean }) => void;
  /** Root of the running Crewly package (the plugin kit and the page's scripts) */
  packageRoot: () => string;
  now?: () => number;
  /** Random bytes for a key (tests) */
  random?: (bytes: number) => Buffer;
}

/** An open screen. */
export interface PluginScreenSession {
  appId: string;
  pluginId: string;
  title: string;
  /** Folder of the screen's files */
  root: string;
  /** Entry file, relative to {@link root} */
  entry: string;
  /** Collections the screen may name */
  collections: string[];
  expiresAt: number;
}

/** A file of a screen. */
export interface PluginScreenFile {
  data: Buffer;
  contentType: string;
}

const fail = (status: number, code: string, message: string): PluginScreenError => new PluginScreenError(status, code, message);

/**
 * Put the script that gives a screen `window.crewly` first in its page, as the
 * Apps host does.
 *
 * @param html - The page
 * @param src - Where the script is, relative to the page
 * @returns The page with the script
 */
export function withScreenSdk(html: string, src: string): string {
  const tag = `<script src="${src}"></script>`;
  const head = /<head[^>]*>/i.exec(html);
  if (head) return `${html.slice(0, head.index + head[0].length)}${tag}${html.slice(head.index + head[0].length)}`;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? `${doctype[0]}${tag}${html.slice(doctype[0].length)}` : `${tag}${html}`;
}

/**
 * The content rules of a screen's files: the Apps host's, for one origin.
 * `sandbox` without `allow-same-origin` keeps the page without an origin even
 * when its address is opened by itself.
 *
 * @param self - This backend's origin, e.g. `http://localhost:8787`
 * @returns The `Content-Security-Policy` value
 */
export function screenContentCsp(self: string): string {
  return [
    'sandbox allow-scripts',
    "default-src 'none'",
    `script-src ${self} 'unsafe-inline' 'unsafe-eval'`,
    `style-src ${self} 'unsafe-inline'`,
    `img-src ${self} data: blob:`,
    `media-src ${self} data: blob:`,
    `font-src ${self} data:`,
    "connect-src 'none'",
    "frame-src 'none'",
    'worker-src blob:',
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors ${self}`,
  ].join('; ');
}

/**
 * The rules of the page around a screen: its one script, this backend for its
 * calls, the screen as its only frame, and only this backend's pages around it.
 *
 * @param self - This backend's origin
 * @returns The `Content-Security-Policy` value
 */
export function screenShellCsp(self: string): string {
  return ["default-src 'none'", `script-src ${self}`, "style-src 'unsafe-inline'", `connect-src ${self}`, `frame-src ${self}`, "form-action 'none'", "base-uri 'none'", `frame-ancestors ${self}`].join('; ');
}

/** Shows plugins' screens to the IDE on this computer — see module docs. */
export class PluginScreenLocalService {
  private readonly now: () => number;
  private readonly random: (bytes: number) => Buffer;
  private readonly open = new Map<string, PluginScreenSession>();

  constructor(private readonly deps: PluginScreenLocalDeps) {
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? randomBytes;
  }

  /**
   * Open the screen of the plugin published as `appId`.
   *
   * @param appId - The plugin's app id (`sidecar.appId` in the IDE)
   * @returns The key of the screen and when it stops working
   * @throws PluginScreenError 404 when no installed plugin has that screen
   */
  async openScreen(appId: unknown): Promise<{ key: string; expiresAt: string }> {
    if (typeof appId !== 'string' || !/^[a-km-np-z2-9]{10}$/.test(appId)) throw fail(400, 'validation', brandText('appId must be a 10-character Crewly app id.'));
    const record = (await this.deps.installed()).find((r) => r.type === 'plugin' && r.pluginAppId === appId);
    if (!record) throw fail(404, 'not_found', 'No plugin on this computer has that screen.');
    let manifest: PluginManifest;
    try {
      manifest = JSON.parse(await readFile(path.join(record.installPath, CREWLY_PLUGIN_CONSTANTS.MANIFEST_FILE), 'utf8')) as PluginManifest;
    } catch {
      throw fail(404, 'not_found', 'The plugin is no longer readable on this computer.');
    }
    const entryRel = manifest.ui?.entry;
    if (typeof entryRel !== 'string' || !entryRel || entryRel.startsWith('/') || entryRel.split('/').includes('..')) throw fail(404, 'not_found', 'The plugin has no screen.');
    const rootRel = path.posix.dirname(entryRel);
    const declared = manifest.permissions?.ui?.appData;
    const collections = (Array.isArray(declared) ? declared : []).filter((c): c is string => typeof c === 'string' && SIDECAR.COLLECTION_NAME_PATTERN.test(c));

    const now = this.now();
    for (const [k, s] of this.open) if (s.expiresAt <= now) this.open.delete(k);
    while (this.open.size >= S.MAX_OPEN) this.open.delete(this.open.keys().next().value as string);
    const key = this.random(S.KEY_BYTES).toString('base64url');
    const expiresAt = now + S.TTL_MS;
    this.open.set(key, {
      appId,
      pluginId: record.id,
      title: manifest.ui?.title || record.name,
      root: path.join(record.installPath, ...rootRel.split('/')),
      entry: path.posix.relative(rootRel, entryRel),
      collections,
      expiresAt,
    });
    return { key, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * The open screen a key belongs to.
   *
   * @param appId - The app in the address
   * @param key - The key in the address
   * @returns The screen
   * @throws PluginScreenError 404 when the key is unknown, over, or for another app
   */
  session(appId: string, key: string): PluginScreenSession {
    const s = this.open.get(key);
    const same = s !== undefined && s.appId.length === appId.length && timingSafeEqual(Buffer.from(s.appId), Buffer.from(appId));
    if (!s || !same || s.expiresAt <= this.now()) {
      if (s && s.expiresAt <= this.now()) this.open.delete(key);
      throw fail(404, 'not_found', 'This screen is no longer open. Open the plugin again.');
    }
    return s;
  }

  /**
   * One file of a screen: the plugin's own, else the plugin kit's when the
   * path is under the kit's folder. An HTML page gets Crewly's script first.
   *
   * @param s - The screen
   * @param rel - Path relative to the screen's folder (`''` is the entry)
   * @returns The bytes and their type
   * @throws PluginScreenError 404 when there is no such file
   */
  async file(s: PluginScreenSession, rel: string): Promise<PluginScreenFile> {
    const clean = rel === '' ? s.entry : rel;
    const parts = clean.split('/');
    if (clean.startsWith('/') || clean.includes('\\') || clean.includes('\0') || parts.some((p) => p === '' || p === '.' || p === '..')) throw fail(404, 'not_found', 'No such file.');
    const ext = path.posix.extname(clean).toLowerCase() as keyof typeof SIDECAR.CONTENT_TYPES;
    const contentType = SIDECAR.CONTENT_TYPES[ext];
    if (!contentType) throw fail(404, 'not_found', 'No such file.');
    let data = await this.readInside(s.root, parts);
    if (!data && parts.length === 2 && parts[0] === PLUGIN_KIT.LINK_DIR && (PLUGIN_KIT.FILES as readonly string[]).includes(parts[1] ?? '')) {
      data = await this.readInside(path.join(this.deps.packageRoot(), PLUGIN_KIT.PACKAGE_DIR), [parts[1] as string]);
    }
    if (!data) throw fail(404, 'not_found', 'No such file.');
    if (contentType === 'text/html') {
      const up = '../'.repeat(parts.length - 1);
      data = Buffer.from(withScreenSdk(data.toString('utf8'), `${up}${PLUGIN_SCREEN_SDK_PATH}`), 'utf8');
    }
    return { data, contentType };
  }

  /**
   * One of the page's own scripts.
   *
   * @param name - A name of {@link PLUGIN_SCREEN_ASSETS}
   * @returns The script
   */
  async asset(name: (typeof PLUGIN_SCREEN_ASSETS)[keyof typeof PLUGIN_SCREEN_ASSETS]): Promise<Buffer> {
    return readFile(path.join(this.deps.packageRoot(), S.ASSET_DIR, name));
  }

  /**
   * List a collection's documents.
   *
   * @param s - The screen
   * @param collection - Collection
   * @param opts - `limit`, `after`
   * @returns The Apps service's answer (`{ docs, … }`)
   */
  list(s: PluginScreenSession, collection: string, opts: { limit?: unknown; after?: unknown }): Promise<unknown> {
    const limit = typeof opts.limit === 'string' && /^\d{1,4}$/.test(opts.limit) ? Number(opts.limit) : undefined;
    const after = typeof opts.after === 'string' && S.DOC_ID_PATTERN.test(opts.after) ? opts.after : undefined;
    return this.deps.apps('GET', this.dataPath(s, collection), { query: { limit, after } });
  }

  /**
   * Read one document.
   *
   * @param s - The screen
   * @param collection - Collection
   * @param docId - Document
   * @returns The document
   */
  get(s: PluginScreenSession, collection: string, docId: string): Promise<unknown> {
    return this.deps.apps('GET', this.dataPath(s, collection, docId));
  }

  /**
   * Write a document as the owner: `PUT` replaces, `PATCH` merges (with
   * `ifRev`), `POST` adds one with a new id, `DELETE` removes.
   *
   * @param s - The screen
   * @param method - `PUT`, `PATCH`, `POST` or `DELETE`
   * @param collection - Collection
   * @param docId - Document (not for `POST`)
   * @param body - `{ data, ifRev? }`
   * @returns The stored document (nothing for a delete)
   */
  async write(s: PluginScreenSession, method: 'PUT' | 'PATCH' | 'POST' | 'DELETE', collection: string, docId: string | undefined, body: unknown): Promise<unknown> {
    const target = this.dataPath(s, collection, method === 'POST' ? undefined : (docId ?? ''));
    if (method === 'DELETE') {
      await this.deps.apps('DELETE', target);
      this.deps.ownerWrote(s.appId, { collection, docId: docId as string, deleted: true });
      return { deleted: true };
    }
    const b = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const data = b['data'];
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'validation', 'data must be an object.');
    const ifRev = b['ifRev'];
    if (ifRev !== undefined && ifRev !== null && !(typeof ifRev === 'number' && Number.isInteger(ifRev) && ifRev >= 0)) throw fail(400, 'validation', 'ifRev must be a non-negative integer.');
    const stored = await this.deps.apps(method, target, { body: { data, ...(method === 'PATCH' && typeof ifRev === 'number' ? { ifRev } : {}) } });
    const doc = stored && typeof stored === 'object' ? (stored as { id?: unknown; rev?: unknown }) : {};
    const id = method === 'POST' ? doc.id : docId;
    if (typeof id === 'string') this.deps.ownerWrote(s.appId, { collection, docId: id, ...(typeof doc.rev === 'number' ? { rev: doc.rev } : {}) });
    return stored;
  }

  /**
   * What changed in the app since a point of its change feed, for the
   * screen's subscriptions; only changes of the collections it may name.
   *
   * @param s - The screen
   * @param since - `seq` the page already has; absent = "where is the feed now"
   * @returns `{ changes, seq }`
   */
  async changes(s: PluginScreenSession, since: unknown): Promise<{ changes: unknown[]; seq: number }> {
    const from = typeof since === 'string' && /^\d{1,15}$/.test(since) ? Number(since) : undefined;
    const raw = (await this.deps.apps('GET', `/apps/${s.appId}/changes`, from === undefined ? {} : { query: { since: from, wait: 0 } })) as { changes?: unknown; seq?: unknown } | null;
    const all = Array.isArray(raw?.changes) ? raw.changes : [];
    const changes = all.filter((c) => {
      const ch = c as { kind?: unknown; collection?: unknown } | null;
      return ch?.kind === 'data' && typeof ch.collection === 'string' && s.collections.includes(ch.collection);
    });
    return { changes, seq: typeof raw?.seq === 'number' ? raw.seq : (from ?? 0) };
  }

  /** The Apps path of a collection or document the screen may name. */
  private dataPath(s: PluginScreenSession, collection: string, docId?: string): string {
    if (!SIDECAR.COLLECTION_NAME_PATTERN.test(collection)) throw fail(400, 'validation', 'collection must be 1-64 of A-Z a-z 0-9 _ -.');
    if (!s.collections.includes(collection)) throw fail(403, 'forbidden', `This plugin does not declare the collection "${collection}".`);
    if (docId === undefined) return `/apps/${s.appId}/data/${collection}`;
    if (!S.DOC_ID_PATTERN.test(docId) || docId === '.' || docId === '..') throw fail(400, 'validation', 'docId must be 1-128 of A-Z a-z 0-9 _ . : -.');
    return `/apps/${s.appId}/data/${collection}/${encodeURIComponent(docId)}`;
  }

  /** Read a file that really is inside a folder (a link out of it is not followed); null when there is none. */
  private async readInside(root: string, parts: string[]): Promise<Buffer | null> {
    try {
      const base = await realpath(root);
      const real = await realpath(path.join(base, ...parts));
      if (real !== base && !real.startsWith(base + path.sep)) return null;
      return await readFile(real);
    } catch {
      return null;
    }
  }
}
