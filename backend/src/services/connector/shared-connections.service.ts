/**
 * Connections shared by all of the owner's computers.
 *
 * Crewly Cloud keeps the list and, encrypted, the sign-ins; it alone renews
 * them, so computers never invalidate each other's. This service is one
 * computer's side of it:
 *
 * - {@link SharedConnectionsService.list} — the connections this computer
 *   may use, without secrets. Kept in `shared-connections.json` so agents
 *   start with them when Cloud cannot be reached; read again at boot, when
 *   Cloud says something changed, and every few minutes as a safety net.
 * - {@link SharedConnectionsService.credential} — how to call one right now,
 *   asked of Cloud when an agent calls and held in memory only.
 * - {@link SharedConnectionsService.put} — hands a connection made here to
 *   Cloud ({@link SharedConnectionsService} never writes the secret down).
 * - {@link SharedConnectionsService.call} — uses a tool installed on another
 *   computer: Cloud checks who may and passes the call on, signed; the other
 *   computer answers over the relay. Nothing of a call is stored.
 *
 * A Cloud that does not know shared connections yet (404), or no Cloud
 * sign-in, means there are none: this computer's own connections work as
 * they always did.
 *
 * @module services/connector/shared-connections.service
 */

import { brand, brandText } from '../../../../config/brand.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { gunzipSync } from 'zlib';
import { SHARED_CONNECTIONS_CONSTANTS } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { warnUnlessOfflineRepeat } from '../core/network-status.service.js';
import { CloudClientService } from '../cloud/cloud-client.service.js';
import { DeviceIdentityService } from '../cloud/device-identity.service.js';
import { ConnectorAccessService } from './connector-access.service.js';
import { parseSharedConnection, type ConnectionResultData, type SharedConnection, type SharedCredential } from './shared-connections.contract.js';

const C = SHARED_CONNECTIONS_CONSTANTS;

/** The Cloud session. */
export interface SharedCloud {
  getToken(): string | null;
  getCloudUrl(): string | null;
  tryRefreshToken?(): Promise<boolean>;
}

/** Collaborators (tests inject). */
export interface SharedConnectionsDeps {
  crewlyHome?: string;
  cloud?: SharedCloud;
  instanceId?: () => Promise<string>;
  access?: () => Pick<ConnectorAccessService, 'setAllowedRoles' | 'removeRule' | 'allowedRoles'>;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

/** Cloud said no, or could not be asked. */
export class SharedConnectionError extends Error {
  constructor(
    /** Cloud's code (`needs_auth`, `not_allowed`, `exists`, …), `unreachable`, or `unsupported`. */
    readonly code: string,
    message: string,
    /** `data` of the refusal, when it had any. */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SharedConnectionError';
  }
}

interface KeptFile {
  version: string;
  connections: SharedConnection[];
}

interface Waiting {
  resolve(result: ConnectionResultData): void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One computer's view of the shared connections — see module docs.
 */
export class SharedConnectionsService {
  private static instance: SharedConnectionsService | null = null;
  private readonly logger: ComponentLogger;
  private readonly filePath: string;
  private readonly cloud: SharedCloud;
  private readonly instanceId: () => Promise<string>;
  private readonly access: NonNullable<SharedConnectionsDeps['access']>;
  private readonly fetchImpl: NonNullable<SharedConnectionsDeps['fetchImpl']>;
  private readonly now: () => number;
  private kept: KeptFile | null = null;
  private syncing: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly credentials = new Map<string, SharedCredential & { at: number }>();
  private readonly asking = new Map<string, Promise<SharedCredential>>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly listeners = new Set<() => void>();

  constructor(deps: SharedConnectionsDeps = {}) {
    this.logger = LoggerService.getInstance().createComponentLogger('SharedConnections');
    this.filePath = path.join(deps.crewlyHome || getCrewlyHomePath(), C.STORE_FILE);
    this.cloud = deps.cloud ?? CloudClientService.getInstance();
    this.instanceId = deps.instanceId ?? (async () => (await DeviceIdentityService.getInstance().getOrCreateIdentity()).deviceId);
    this.access = deps.access ?? (() => ConnectorAccessService.getInstance());
    this.fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
    this.now = deps.now ?? Date.now;
  }

  static getInstance(): SharedConnectionsService {
    if (!SharedConnectionsService.instance) SharedConnectionsService.instance = new SharedConnectionsService();
    return SharedConnectionsService.instance;
  }

  /** Reset the singleton (tests). */
  static resetInstance(): void {
    SharedConnectionsService.instance?.stop();
    SharedConnectionsService.instance = null;
  }

  /** Install an instance (tests). */
  static setInstance(service: SharedConnectionsService): void {
    SharedConnectionsService.instance = service;
  }

  /** Read the list now and keep it up to date. */
  start(): void {
    if (this.timer) return;
    void this.sync();
    this.timer = setInterval(() => void this.sync(), C.RESYNC_MS);
    this.timer.unref?.();
  }

  /** Stop keeping it up to date. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const w of this.waiting.values()) clearTimeout(w.timer);
    this.waiting.clear();
  }

  /** This computer's id, as Cloud knows it. */
  thisInstance(): Promise<string> {
    return this.instanceId();
  }

  /**
   * Be told when the list changed.
   *
   * @param fn - Called after each change
   * @returns How to stop
   */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // ------------------------------------------------------------------ list

  /**
   * The shared connections this computer may use, plus the ones installed on
   * it that other computers use.
   *
   * @returns Connections, without secrets
   */
  async list(): Promise<SharedConnection[]> {
    return (await this.load()).connections;
  }

  /**
   * One shared connection.
   *
   * @param id - Its id
   * @returns The connection, or undefined
   */
  async get(id: string): Promise<SharedConnection | undefined> {
    return (await this.list()).find((c) => c.id === id);
  }

  private async load(): Promise<KeptFile> {
    if (this.kept) return this.kept;
    let kept: KeptFile = { version: '', connections: [] };
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as { version?: unknown; connections?: unknown };
      kept = {
        version: typeof raw.version === 'string' ? raw.version : '',
        connections: (Array.isArray(raw.connections) ? raw.connections : []).map(parseSharedConnection).filter((c): c is SharedConnection => c !== null),
      };
    } catch {
      /* first start, or unreadable: Cloud is asked anyway */
    }
    this.kept ??= kept;
    return this.kept;
  }

  /**
   * Read the list from Cloud. One read at a time; a change that comes in
   * while one is running is read right after. Never throws.
   *
   * @returns When the list is as new as it can be
   */
  async sync(): Promise<void> {
    if (this.syncing) {
      this.again = true;
      return this.syncing;
    }
    this.syncing = (async () => {
      do {
        this.again = false;
        await this.syncOnce();
      } while (this.again);
    })().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async syncOnce(): Promise<void> {
    const before = await this.load();
    // Signed out of Cloud: these belong to the account, not to this computer.
    if (!this.cloud.getToken()) {
      await this.replace({ version: '', connections: [] });
      return;
    }
    try {
      const data = await this.request<{ connections?: unknown; version?: unknown }>('GET', '', undefined, before.version ? { 'If-None-Match': `"${before.version}"` } : {});
      if (!data) return; // 304
      await this.replace({
        version: typeof data.version === 'string' ? data.version : '',
        connections: (Array.isArray(data.connections) ? data.connections : []).map(parseSharedConnection).filter((c): c is SharedConnection => c !== null),
      });
    } catch (err) {
      if (err instanceof SharedConnectionError && err.code === 'unsupported') return;
      warnUnlessOfflineRepeat(this.logger, 'shared-connections-sync', 'Shared connections not read from Cloud - keeping the last list', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async replace(next: KeptFile): Promise<void> {
    const before = await this.load();
    if (JSON.stringify(before) === JSON.stringify(next)) return;
    this.kept = next;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${this.now()}`;
    await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, this.filePath);
    await this.mirrorRoles(before.connections, next.connections);
    for (const c of before.connections) {
      const now = next.connections.find((n) => n.id === c.id);
      if (!now || now.rev !== c.rev || now.updatedAt !== c.updatedAt) this.credentials.delete(c.id);
    }
    this.logger.info('Shared connections updated', { count: next.connections.length });
    for (const fn of this.listeners) fn();
  }

  /**
   * Who may use a shared connection is decided in Cloud; the rest of this
   * computer asks connector access, so the rule is written there. A tool
   * installed here outlives its sharing (taken back, or signed out of Cloud):
   * its rule stays, or every agent here could suddenly use it.
   *
   * @param before - The connections before
   * @param after - The connections now
   */
  private async mirrorRoles(before: SharedConnection[], after: SharedConnection[]): Promise<void> {
    const access = this.access();
    for (const c of after) {
      const want = (c.roles ?? []).map((r) => r.toLowerCase()).sort();
      const have = [...(await access.allowedRoles(`mcp:${c.id}`))].sort();
      if (JSON.stringify(want) !== JSON.stringify(have)) await access.setAllowedRoles(`mcp:${c.id}`, c.roles ?? []);
    }
    const gone = before.filter((c) => !after.some((n) => n.id === c.id));
    if (gone.length === 0) return;
    const here = await this.instanceId();
    for (const c of gone) if (c.kind !== 'local' || c.hostInstanceId !== here) await access.removeRule(`mcp:${c.id}`);
  }

  // ------------------------------------------------------------ credentials

  /**
   * How to call a shared connection right now.
   *
   * @param id - Its id
   * @param options - `force`: the one in hand was refused; `role`: the agent's
   * @returns URL, headers and bearer
   * @throws SharedConnectionError `needs_auth` when the owner must sign in again (its `data` has the URL), `not_allowed`, `unreachable`
   */
  async credential(id: string, options: { force?: boolean; role?: string } = {}): Promise<SharedCredential> {
    const held = this.credentials.get(id);
    const good = held && this.now() - held.at < C.CREDENTIAL_KEEP_MS && (held.expiresAt === undefined || held.expiresAt - this.now() > C.CREDENTIAL_MARGIN_MS);
    if (held && good && !options.force) return held;
    const key = `${id}:${options.force ? 'f' : ''}`;
    const inFlight = this.asking.get(key);
    if (inFlight) return inFlight;
    const ask = this.request<SharedCredential>('POST', `/${encodeURIComponent(id)}/credential`, { ...(options.force ? { force: true } : {}), ...(options.role ? { role: options.role } : {}) })
      .then((data) => {
        if (!data || typeof data.url !== 'string') throw new SharedConnectionError('unreachable', brandText('Crewly Cloud gave no usable answer.'));
        const credential = { url: data.url, headers: data.headers ?? {}, ...(data.bearer ? { bearer: data.bearer } : {}), ...(typeof data.expiresAt === 'number' ? { expiresAt: data.expiresAt } : {}), ...(typeof data.rev === 'number' ? { rev: data.rev } : {}) };
        this.credentials.set(id, { ...credential, at: this.now() });
        return credential;
      })
      .catch((err: unknown) => {
        // Cloud is away for a moment, and what is in hand still works: use it.
        if (held && !options.force && err instanceof SharedConnectionError && err.code === 'unreachable' && (held.expiresAt === undefined || held.expiresAt > this.now())) return held;
        this.credentials.delete(id);
        throw err;
      })
      .finally(() => this.asking.delete(key));
    this.asking.set(key, ask);
    return ask;
  }

  // ----------------------------------------------------------------- change

  /**
   * Hand a connection to Cloud (or replace what Cloud has), then read the
   * list again so this computer uses the shared one.
   *
   * @param id - Its id
   * @param body - See the Cloud contract (`PUT /:id`)
   * @throws SharedConnectionError `exists`, `duplicate`, `full`, `unsupported`, `unreachable`, …
   */
  async put(id: string, body: Record<string, unknown>): Promise<void> {
    await this.request('PUT', `/${encodeURIComponent(id)}`, body);
    this.credentials.delete(id);
    await this.sync();
  }

  /**
   * Tell Cloud how a check went.
   *
   * @param id - Its id
   * @param patch - The check, and who it connected as
   */
  async recordCheck(id: string, patch: { lastCheck: unknown; identity?: unknown }): Promise<void> {
    await this.request('PATCH', `/${encodeURIComponent(id)}`, patch);
    await this.sync();
  }

  /**
   * Take a tool installed on this computer off the shared list.
   *
   * @param id - Its id
   */
  async remove(id: string): Promise<void> {
    await this.request('DELETE', `/${encodeURIComponent(id)}`);
    await this.sync();
  }

  // --------------------------------------------------- tools on other computers

  /**
   * Use a tool installed on another computer.
   *
   * @param id - The connection
   * @param from - The calling agent
   * @param messages - JSON-RPC messages
   * @param batch - They came as a batch
   * @returns What the tool answered (`body` undefined for notifications)
   * @throws SharedConnectionError `host_offline`, `not_allowed`, `relay_off`, `too_large`, `timeout`, `tool_failed`, …
   */
  async call(id: string, from: { session: string; role: string }, messages: unknown[], batch: boolean): Promise<{ status: number; body?: unknown }> {
    const callId = randomBytes(16).toString('hex');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = new Promise<ConnectionResultData>((resolve, reject) => {
      timer = setTimeout(() => {
        this.waiting.delete(callId);
        reject(new SharedConnectionError('timeout', 'The computer that has this tool did not answer in time.'));
      }, C.CALL_TIMEOUT_MS);
      timer.unref?.();
      this.waiting.set(callId, { resolve, timer });
    });
    // Not awaited yet: a refusal below must not leave it unhandled.
    answered.catch(() => undefined);
    try {
      await this.request('POST', `/${encodeURIComponent(id)}/call`, { callId, session: from.session, role: from.role, messages, batch });
      const result = await answered;
      if (result.error) throw new SharedConnectionError('tool_failed', result.error);
      return { status: result.status, ...(result.gz ? { body: JSON.parse(gunzipSync(Buffer.from(result.gz, 'base64'), { maxOutputLength: C.MAX_RESULT_BYTES }).toString('utf8')) as unknown } : result.body !== undefined ? { body: result.body } : {}) };
    } finally {
      if (timer) clearTimeout(timer);
      this.waiting.delete(callId);
    }
  }

  /**
   * An answer arrived over the relay. Only a call this computer is waiting
   * for is accepted: its id is random and known to nobody else.
   *
   * @param raw - The message's data
   * @returns True when it answered a call
   */
  onResult(raw: unknown): boolean {
    const data = raw as Partial<ConnectionResultData> | null;
    const waiting = data && typeof data.callId === 'string' ? this.waiting.get(data.callId) : undefined;
    if (!waiting || !data) return false;
    this.waiting.delete(data.callId as string);
    clearTimeout(waiting.timer);
    waiting.resolve({ v: 1, callId: data.callId as string, status: typeof data.status === 'number' ? data.status : 502, ...(data.body !== undefined ? { body: data.body } : {}), ...(typeof data.gz === 'string' ? { gz: data.gz } : {}), ...(typeof data.error === 'string' ? { error: data.error.slice(0, 300) } : {}) });
    return true;
  }

  // ------------------------------------------------------------------ http

  /** One request to Cloud. Returns null for 304. Bodies are never logged. */
  private async request<T>(method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE', suffix: string, body?: unknown, extra: Record<string, string> = {}): Promise<T | null> {
    const base = this.cloud.getCloudUrl();
    if (!this.cloud.getToken() || !base) throw new SharedConnectionError('not_signed_in', brandText('Sign in to Crewly Cloud first.'));
    const send = async (): Promise<Response> => {
      try {
        return await this.fetchImpl(`${base.replace(/\/$/, '')}${C.CLOUD_PATH}${suffix}`, {
          method,
          headers: { Authorization: `Bearer ${this.cloud.getToken() ?? ''}`, Accept: 'application/json', 'X-Device-Id': await this.instanceId(), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...extra },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(C.REQUEST_TIMEOUT_MS),
        });
      } catch {
        throw new SharedConnectionError('unreachable', brandText('Crewly Cloud is unreachable.'));
      }
    };
    let res = await send();
    if (res.status === 401 && (await this.cloud.tryRefreshToken?.())) res = await send();
    if (res.status === 304) return null;
    const parsed = (await res.json().catch(() => ({}))) as { success?: boolean; data?: T; error?: string; code?: string };
    if (res.ok && parsed.success === true) return (parsed.data ?? {}) as T;
    if (res.status === 404 && !parsed.code) throw new SharedConnectionError('unsupported', brandText('Crewly Cloud does not share connections yet.'));
    const code = parsed.code ?? (res.status >= 500 ? 'unreachable' : `http_${res.status}`);
    throw new SharedConnectionError(code, (parsed.error ?? brand`Crewly Cloud answered ${res.status}.`).slice(0, 200), parsed.data as Record<string, unknown> | undefined);
  }
}
