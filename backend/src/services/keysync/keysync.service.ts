/**
 * Key sync for one account on one machine (spec: specs/2026-12-02-settings-key-sync.md).
 *
 * Ties the pure parts together: it keeps this machine's keys and pin, reads
 * the record log from Cloud, evaluates trust locally, seals local key
 * changes to every trusted machine, opens what the others sent and applies
 * it through the Settings service with the `sync` source (no echo).
 *
 * Values never appear in logs: log lines carry slot names, counters, machine
 * ids and reason codes only, and values live in {@link SecretString} until
 * they are sealed or written to Settings.
 *
 * @module services/keysync/keysync.service
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { KEYSYNC_CONSTANTS as K } from '../../constants.js';
import { atomicWriteJson } from '../../utils/file-io.utils.js';
import type { ApiKeysSettings } from '../../types/settings.types.js';
import type { ApiKeysChangeListener } from '../settings/settings.service.js';
import {
  computeFingerprint, computeKeyId, registrationText, signBytes, type MachineKeyMaterial,
} from './keysync-crypto.js';
import { KeysyncCloudError, cleanDeviceName, type CloudMachineRecord, type KeysyncCloudApi } from './keysync-cloud.client.js';
import { chunkChanges, createEnvelope, openEnvelope, type EnvelopeBody } from './keysync-envelope.js';
import { KeysyncKeyStore } from './keysync-keystore.js';
import { applyChangeToApiKeys, diffApiKeys, isValidChange, parseSlot, SlotStore } from './keysync-slots.js';
import { approveMachine, createGenesis, currentEpoch, derivePin, evaluateTrust, orderNewRecords, recipients, revokeMachine, type FreshRecord, type Signer } from './keysync-trust.js';
import { SecretString } from './secret-string.js';
import type { Envelope, LogRecord, Pin, SignedRevoke, SlotChange, TrustResult } from './keysync.types.js';

/** The part of the Settings service key sync needs. */
export interface KeysyncSettingsPort {
  getApiKeys(): Promise<ApiKeysSettings | undefined>;
  applyApiKeys(next: ApiKeysSettings): Promise<void>;
  /** Write as a normal local edit (it syncs like any change). */
  setApiKeysLocal(next: ApiKeysSettings): Promise<void>;
  onApiKeysChanged(listener: ApiKeysChangeListener): () => void;
}

/** Logger; callers pass slot names, counters and ids, never values. */
export interface KeysyncLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

/** Everything the service needs from outside. */
export interface KeysyncDeps {
  crewlyHome: string;
  accountId: string;
  machineId: string;
  deviceName: string;
  cloud: KeysyncCloudApi;
  settings: KeysyncSettingsPort;
  logger: KeysyncLogger;
  now?: () => Date;
}

/** One machine as the owner sees it. */
export interface MachineView {
  machineId: string;
  deviceName: string;
  state: 'this-machine' | 'trusted' | 'pending' | 'revoked';
  fingerprint: string;
  approvedBy?: string;
  lastSeenAt?: string;
  isGenesis: boolean;
}

/** What Settings and the CLI show. */
export interface KeysyncStatus {
  state: 'off' | 'waiting' | 'active' | 'circle-changed' | 'revoked';
  fingerprint?: string;
  genesis?: { deviceName: string; fingerprint: string };
  machines: MachineView[];
  lastSyncAt?: string;
  lastError?: string;
  updatesMissing: boolean;
  replacedCount: number;
  lastUpdatedFrom?: { deviceName: string; at: string };
  /** Machines (ids) whose approver was removed; the owner approves them again. */
  approvedByRemoved: string[];
  /** 'started-elsewhere': we asked to be first, Cloud has a circle that no trusted machine can speak for. */
  circleHint: 'none' | 'started-elsewhere';
}

/** One value a join replaced: names and dates only, never the value. */
export interface ReplacedView {
  id: string;
  provider: string;
  scope: 'global' | 'runtime' | 'skill';
  name?: string;
  replacedAt: string;
  expiresAt: string;
}

interface PersistedLog {
  records: LogRecord[];
}

interface Outbox {
  envelopes: Envelope[];
}

/** Meta kept next to the state: cursor and last sync time. */
interface Meta {
  lastSyncAt?: string;
  lastError?: string;
  updatesMissing?: boolean;
  lastUpdatedFrom?: { deviceName: string; at: string };
  circleHint?: 'started-elsewhere';
}

const normalizeFingerprint = (s: string): string => s.replace(/[\s-]/g, '').toUpperCase();

/**
 * Key sync service. Create one per signed-in account and call {@link start}.
 */
export class KeysyncService {
  private readonly store: KeysyncKeyStore;
  private readonly log: KeysyncLogger;
  private readonly now: () => Date;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private keys: MachineKeyMaterial | null = null;
  private pin: Pin | null = null;
  private slots = new SlotStore();
  private records: LogRecord[] = [];
  private machineNames = new Map<string, string>();
  private cloudMachines: CloudMachineRecord[] = [];
  private trust: TrustResult | null = null;
  private meta: Meta = {};
  private loaded = false;

  /** @param deps - Home, identity, Cloud, Settings and logger */
  constructor(private readonly deps: KeysyncDeps) {
    this.store = new KeysyncKeyStore(deps.crewlyHome, deps.accountId);
    this.log = deps.logger;
    this.now = deps.now ?? (() => new Date());
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const run = this.chain.then(job, job);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private get signer(): Signer {
    if (!this.keys) throw new Error('keysync: sync is not turned on');
    return { machineId: this.deps.machineId, keys: this.keys };
  }

  private get keyId(): string {
    return computeKeyId(this.keys!.signPub, this.keys!.boxPub);
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.keys = await this.store.loadKeys();
    this.pin = await this.store.loadPin();
    this.slots = new SlotStore(await this.store.loadSlots());
    this.records = (await this.readFile<PersistedLog>(K.FILES.LOG))?.records ?? [];
    this.meta = (await this.readFile<Meta>('meta.json')) ?? {};
    if (this.keys) {
      const modes = await this.store.verifyAndRepairModes();
      if (modes.repaired.length > 0) this.log.warn('keysync: repaired file modes', { repaired: modes.repaired, examined: modes.examined });
    }
    this.loaded = true;
    this.recompute();
  }

  private async readFile<T>(name: string): Promise<T | null> {
    try {
      return JSON.parse(await fs.readFile(path.join(this.store.dir, name), 'utf8')) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  private async writeFile(name: string, data: unknown): Promise<void> {
    await this.store.ensureDir();
    await atomicWriteJson(path.join(this.store.dir, name), data, { mode: K.FILE_MODE });
  }

  private recompute(): void {
    this.trust = this.pin ? evaluateTrust(this.records, this.pin) : null;
  }

  private async saveMeta(patch: Partial<Meta>): Promise<void> {
    this.meta = { ...this.meta, ...patch };
    await this.writeFile('meta.json', this.meta);
  }

  /** Is this machine a trusted, non-revoked member of the circle? */
  private get active(): boolean {
    return !!this.pin && !!this.trust && !this.trust.circleChanged && this.trust.trusted.has(this.deps.machineId);
  }

  /** Start listening for local key changes and polling Cloud. Does nothing when sync was never turned on. */
  async start(): Promise<void> {
    await this.serial(() => this.load());
    if (!this.keys) return;
    this.listen();
    await this.sync().catch((err) => this.fail('start-sync', err));
  }

  /** Listen for local key changes and poll Cloud (idempotent). */
  private listen(): void {
    this.unsubscribe ??= this.deps.settings.onApiKeysChanged((b, a, src) => {
      if (src === 'sync') return;
      void this.serial(() => this.onLocalChange(b, a)).catch((err) => this.fail('local-change', err));
    });
    if (!this.timer) {
      this.timer = setInterval(() => void this.sync().catch((err) => this.fail('poll', err)), K.POLL_INTERVAL_MS);
      this.timer.unref?.();
    }
  }

  /** Stop polling and listening. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private fail(where: string, err: unknown): void {
    const code = err instanceof KeysyncCloudError ? `${err.status} ${err.code}` : (err as Error).message;
    this.log.warn('keysync: step failed', { where, error: code });
    void this.saveMeta({ lastError: `${where}: ${code}` }).catch(() => undefined);
  }

  // ---------------------------------------------------------------- enable

  /**
   * Turn sync on for this machine: the first machine of the account becomes
   * the genesis machine, any other registers as pending and waits for approval.
   *
   * @returns The new status
   */
  enable(): Promise<KeysyncStatus> {
    return this.serial(async () => {
      await this.load();
      const created = await this.store.loadOrCreateKeys();
      this.keys = created.keys;
      const keyId = this.keyId;
      const name = cleanDeviceName(this.deps.deviceName);
      const selfSig = signBytes(this.keys.signPriv, Buffer.from(registrationText(this.deps.machineId, keyId, name)));
      const body = { deviceName: name, signPub: this.keys.signPub, boxPub: this.keys.boxPub, keyId, selfSig };
      if (!this.pin) {
        // Cloud decides who is first: a genesis registration is refused (409) once the account has a circle.
        const existing = await this.deps.cloud.listMachines().catch(() => [] as CloudMachineRecord[]);
        const hasCircle = existing.some((m) => m.machineId !== this.deps.machineId && (m.state === 'trusted' || m.certificate));
        const genesis = createGenesis(this.deps.accountId, this.signer, this.now().toISOString());
        let isGenesis = false;
        let refusedGenesis = false;
        if (!hasCircle) {
          try {
            await this.deps.cloud.registerMachine(this.deps.machineId, { ...body, genesis: true });
            isGenesis = true;
          } catch (err) {
            if (!(err instanceof KeysyncCloudError && err.status === 409 && err.code === 'genesis_exists')) throw err;
            refusedGenesis = true;
          }
        }
        if (isGenesis) {
          await this.deps.cloud.postCertificate(this.deps.machineId, genesis.cert);
          this.pin = genesis.pin;
          await this.store.savePin(genesis.pin);
          this.records = [{ kind: 'cert', cert: genesis.cert }];
          await this.writeFile(K.FILES.LOG, { records: this.records } satisfies PersistedLog);
          this.recompute();
          await this.adoptLocal();
          this.log.info('keysync: turned on as the first machine', { machineId: this.deps.machineId });
        } else {
          await this.deps.cloud.registerMachine(this.deps.machineId, body);
          if (refusedGenesis) {
            // Cloud has a circle. If no trusted machine is in it, nobody can approve us: say so.
            const after = await this.deps.cloud.listMachines().catch(() => [] as CloudMachineRecord[]);
            const someoneCanApprove = after.some((m) => m.machineId !== this.deps.machineId && m.state === 'trusted');
            await this.saveMeta({ circleHint: someoneCanApprove ? undefined : 'started-elsewhere' });
          }
          this.log.info('keysync: registered, waiting for approval', { machineId: this.deps.machineId });
        }
      } else {
        await this.deps.cloud.registerMachine(this.deps.machineId, body);
      }
      this.listen();
      return this.buildStatus();
    });
  }

  // ---------------------------------------------------------------- sync

  /**
   * One poll: refresh the record log, evaluate trust, flush the outbox and
   * open waiting envelopes.
   *
   * @returns The status after the poll
   */
  sync(): Promise<KeysyncStatus> {
    return this.serial(async () => {
      await this.load();
      if (!this.keys) return this.buildStatus();
      await this.refreshLog();
      if (!this.pin) {
        this.pin = this.tryDerivePin();
        if (this.pin) await this.store.savePin(this.pin);
        this.recompute();
      }
      if (this.active) {
        await this.flushOutbox();
        await this.requestResyncIfStale();
        await this.pullEnvelopes();
        await this.saveMeta({ lastSyncAt: this.now().toISOString(), lastError: undefined });
      }
      return this.buildStatus();
    });
  }

  /** Offline longer than Cloud keeps envelopes: ask the others for a snapshot. */
  private async requestResyncIfStale(): Promise<void> {
    const last = this.meta.lastSyncAt ? Date.parse(this.meta.lastSyncAt) : NaN;
    if (!Number.isFinite(last) || this.now().getTime() - last <= K.RETENTION_MS) return;
    await this.saveMeta({ lastSyncAt: this.now().toISOString() });
    await this.sendResyncRequests(recipients(this.trust!, this.deps.machineId));
  }

  private async sendResyncRequests(targets: Array<{ machineId: string; keyId: string; boxPub: string }>): Promise<void> {
    const envelopes: Envelope[] = [];
    for (const r of targets) {
      envelopes.push(createEnvelope({
        accountId: this.deps.accountId,
        from: { machineId: this.deps.machineId, keyId: this.keyId, signPriv: this.keys!.signPriv },
        to: r, seq: await this.store.nextSendSeq(r.machineId), body: { type: 'resync-request' }, now: this.now().toISOString(),
      }));
    }
    await this.enqueue(envelopes);
    this.log.info('keysync: resync requested', { machines: envelopes.length });
  }

  private tryDerivePin(): Pin | null {
    try {
      return derivePin(this.deps.accountId, this.deps.machineId, this.records);
    } catch {
      return null;
    }
  }

  private async refreshLog(): Promise<void> {
    const machines = await this.deps.cloud.listMachines();
    this.cloudMachines = machines;
    for (const m of machines) this.machineNames.set(m.machineId, m.deviceName);
    const known = new Set(this.records.map((r) => (r.kind === 'cert' ? `c:${r.cert.sig}` : `r:${r.revocation.sig}`)));
    const fresh: FreshRecord[] = [];
    for (const m of machines) {
      if (m.certificate && !known.has(`c:${m.certificate.sig}`)) fresh.push({ rec: { kind: 'cert', cert: m.certificate }, logSeq: m.logSeq });
      for (const revocation of m.revocations ?? []) {
        if (!known.has(`r:${revocation.sig}`)) {
          known.add(`r:${revocation.sig}`);
          fresh.push({ rec: { kind: 'revoke', revocation }, logSeq: m.logSeq });
        }
      }
    }
    if (fresh.length === 0) return;
    // The local log is append-only: what this machine already accepted never moves, whatever Cloud says now.
    // Only records new to it are ordered, deterministically (see orderNewRecords).
    this.records.push(...orderNewRecords(fresh, this.records.length > 0));
    await this.writeFile(K.FILES.LOG, { records: this.records } satisfies PersistedLog);
    this.recompute();
  }

  private async addRecord(rec: LogRecord): Promise<void> {
    this.records.push(rec);
    await this.writeFile(K.FILES.LOG, { records: this.records } satisfies PersistedLog);
    this.recompute();
  }

  /**
   * Fetch every un-acked envelope (not by cursor: Cloud's cursors follow
   * server time, so an envelope can appear behind one already read), handle
   * each page in (sender, seq) order, dedupe by `seq`, then acknowledge it.
   * A jump in a sender's `seq` means updates are missing: say so and ask that
   * machine for a snapshot.
   */
  private async pullEnvelopes(): Promise<void> {
    const state = await this.store.loadState();
    const me = { accountId: this.deps.accountId, machineId: this.deps.machineId, keyId: this.keyId, boxPriv: this.keys!.boxPriv, boxPub: this.keys!.boxPub };
    const gaps = new Set<string>();
    let examined = 0;
    for (let page = 0; page < K.MAX_PULL_PAGES; page++) {
      const items = await this.deps.cloud.fetchEnvelopes(undefined, K.MAX_ENVELOPES_PER_CALL);
      if (items.length === 0) break;
      items.sort((a, b) => (a.envelope.from.machineId < b.envelope.from.machineId ? -1 : a.envelope.from.machineId > b.envelope.from.machineId ? 1 : a.envelope.seq - b.envelope.seq));
      for (const item of items) {
        examined++;
        const last = state.recvSeq[item.envelope.from.machineId] ?? 0;
        const r = openEnvelope(item.envelope, me, this.trust!, last);
        if (!r.ok) {
          this.log.warn('keysync: envelope not accepted', { reason: r.reason, from: item.envelope.from.machineId, seq: item.envelope.seq });
          continue;
        }
        if (r.seq > last + 1) gaps.add(r.from);
        state.recvSeq[r.from] = r.seq;
        await this.store.saveState({ ...(await this.store.loadState()), recvSeq: state.recvSeq });
        await this.handleBody(r.body, r.from);
      }
      await this.deps.cloud.ackEnvelopes(items.map((i) => i.envelope.id));
      if (items.length < K.MAX_ENVELOPES_PER_CALL) break;
    }
    if (examined > 0) this.log.info('keysync: envelopes handled', { examined });
    if (gaps.size > 0) {
      await this.saveMeta({ updatesMissing: true });
      await this.sendResyncRequests([...gaps].map((id) => this.trust!.trusted.get(id)).filter((m): m is NonNullable<typeof m> => !!m && !this.trust!.revoked.has(m.machineId)));
      this.log.warn('keysync: updates are missing, snapshot requested', { from: [...gaps] });
    }
  }

  private async handleBody(body: EnvelopeBody, from: string): Promise<void> {
    if (body.type === 'apply' || body.type === 'snapshot') {
      await this.applyIncoming(body.changes, from, body.type === 'snapshot');
    } else if (body.type === 'revoke') {
      await this.addRecord({ kind: 'revoke', revocation: body.revocation });
      this.log.info('keysync: revocation received directly', { target: body.revocation.payload.revoke, from });
    } else if (body.type === 'resync-request') {
      await this.sendSnapshotTo(from);
    }
  }

  private async currentValue(slot: string): Promise<string | undefined> {
    const parsed = parseSlot(slot);
    const keys = await this.deps.settings.getApiKeys();
    if (!parsed || !keys) return undefined;
    if (parsed.section === 'global') return keys.global?.[parsed.provider];
    return keys[parsed.section]?.[parsed.name!]?.[parsed.provider]?.key;
  }

  private async applyIncoming(all: SlotChange[], from: string, snapshot: boolean): Promise<void> {
    const valid = all.filter((c) => {
      const ok = isValidChange(c);
      if (!ok) this.log.warn('keysync: change rejected', { slot: c.slot, counter: c.counter, from });
      return ok;
    });
    const replaced = [];
    for (const c of valid) {
      if (this.slots.get(c.slot) || !this.slots.wins(c.slot, c.counter, c.by)) continue;
      const local = await this.currentValue(c.slot);
      if (local !== undefined && (c.op === 'delete' || local !== c.value!.reveal())) {
        replaced.push({ slot: c.slot, value: local, replacedAt: this.now().toISOString() });
      }
    }
    const { accepted, dropped } = this.slots.accept(valid);
    if (accepted.length > 0) {
      let next = await this.deps.settings.getApiKeys();
      for (const c of accepted) next = applyChangeToApiKeys(next, c);
      await this.store.addReplaced(replaced, this.now().getTime());
      await this.deps.settings.applyApiKeys(next ?? { global: {} });
      await this.store.saveSlots(this.slots.toJSON());
      await this.saveMeta({ lastUpdatedFrom: { deviceName: this.machineNames.get(from) ?? from, at: this.now().toISOString() } });
    }
    this.log.info('keysync: changes applied', { accepted: accepted.map((c) => `${c.slot}#${c.counter}`), dropped, replaced: replaced.length, from });
    if (snapshot) {
      await this.saveMeta({ updatesMissing: false });
      await this.adoptLocal();
    }
  }

  // ---------------------------------------------------------------- sending

  /** Give counters to local leaves no one has seen yet and send them. */
  private async adoptLocal(): Promise<void> {
    const keys = await this.deps.settings.getApiKeys();
    const { changes } = diffApiKeys(undefined, keys);
    const fresh: SlotChange[] = [];
    for (const c of changes) {
      if (this.slots.get(c.slot)) continue;
      const change: SlotChange = { slot: c.slot, op: 'set', value: c.value, ...(c.source ? { source: c.source } : {}), counter: this.slots.nextCounter(), by: this.deps.machineId };
      this.slots.record(change);
      fresh.push(change);
    }
    if (fresh.length === 0) return;
    await this.store.saveSlots(this.slots.toJSON());
    await this.sealToAll('apply', fresh);
  }

  private async onLocalChange(before: ApiKeysSettings | undefined, after: ApiKeysSettings | undefined): Promise<void> {
    await this.load();
    if (!this.keys || !this.active) return;
    const { changes, skipped } = diffApiKeys(before, after);
    if (skipped > 0) this.log.warn('keysync: slots that cannot sync were skipped', { skipped });
    const out: SlotChange[] = changes.map((c) => ({ slot: c.slot, op: c.op, ...(c.value ? { value: c.value } : {}), ...(c.source ? { source: c.source } : {}), counter: this.slots.nextCounter(), by: this.deps.machineId }));
    for (const c of out) this.slots.record(c);
    if (out.length === 0) return;
    await this.store.saveSlots(this.slots.toJSON());
    this.log.info('keysync: local change', { slots: out.map((c) => `${c.slot}#${c.counter}:${c.op}`) });
    await this.sealToAll('apply', out);
  }

  private async sealTo(type: 'apply' | 'snapshot', changes: SlotChange[], to: { machineId: string; keyId: string; boxPub: string }): Promise<Envelope[]> {
    const out: Envelope[] = [];
    const groups = chunkChanges(changes);
    for (const group of groups) {
      const seq = await this.store.nextSendSeq(to.machineId);
      out.push(createEnvelope({
        accountId: this.deps.accountId,
        from: { machineId: this.deps.machineId, keyId: this.keyId, signPriv: this.keys!.signPriv },
        to, seq, body: { type, changes: group }, now: this.now().toISOString(),
      }));
    }
    return out;
  }

  private async sealToAll(type: 'apply' | 'snapshot', changes: SlotChange[]): Promise<void> {
    const envelopes: Envelope[] = [];
    for (const r of recipients(this.trust!, this.deps.machineId)) envelopes.push(...(await this.sealTo(type, changes, r)));
    await this.enqueue(envelopes);
  }

  private async enqueue(envelopes: Envelope[]): Promise<void> {
    if (envelopes.length === 0) return;
    const box = (await this.readFile<Outbox>(K.FILES.OUTBOX)) ?? { envelopes: [] };
    box.envelopes.push(...envelopes);
    await this.writeFile(K.FILES.OUTBOX, box);
    await this.flushOutbox();
  }

  private async flushOutbox(): Promise<void> {
    const box = (await this.readFile<Outbox>(K.FILES.OUTBOX)) ?? { envelopes: [] };
    if (box.envelopes.length === 0) return;
    const rest = [...box.envelopes];
    const refused = (e: unknown): boolean => e instanceof KeysyncCloudError && e.status === 409;
    let dropped = 0;
    try {
      while (rest.length > 0) {
        const batch = rest.slice(0, K.MAX_ENVELOPES_PER_CALL);
        try {
          await this.deps.cloud.postEnvelopes(batch);
        } catch (err) {
          // Cloud refuses a whole batch when one envelope is addressed to a machine that is no
          // longer trusted (409). Send them one by one so the others still go; drop only the refused.
          if (!refused(err)) throw err;
          for (const env of batch) {
            try {
              await this.deps.cloud.postEnvelopes([env]);
            } catch (inner) {
              if (!refused(inner)) throw inner;
              dropped++;
            }
          }
        }
        rest.splice(0, batch.length);
        await this.writeFile(K.FILES.OUTBOX, { envelopes: rest });
      }
      if (dropped > 0) this.log.warn('keysync: envelopes dropped, recipient not trusted', { dropped });
    } catch (err) {
      this.fail('send', err);
    }
  }

  private async sendSnapshotTo(machineId: string): Promise<void> {
    const target = this.trust!.trusted.get(machineId);
    if (!target || this.trust!.revoked.has(machineId)) return;
    const changes: SlotChange[] = [];
    for (const [slot, rec] of Object.entries(this.slots.toJSON())) {
      if (rec.deleted) { changes.push({ slot, op: 'delete', counter: rec.counter, by: rec.by }); continue; }
      const value = await this.currentValue(slot);
      if (value === undefined) continue;
      const source = parseSlot(slot)?.section === 'global' ? undefined : await this.currentSource(slot);
      changes.push({ slot, op: 'set', value: new SecretString(value), ...(source ? { source } : {}), counter: rec.counter, by: rec.by });
    }
    await this.enqueue(await this.sealTo('snapshot', changes, target));
    this.log.info('keysync: snapshot queued', { to: machineId, slots: changes.length });
  }

  private async currentSource(slot: string): Promise<'global' | 'custom' | undefined> {
    const parsed = parseSlot(slot);
    const keys = await this.deps.settings.getApiKeys();
    if (!parsed || parsed.section === 'global') return undefined;
    return keys?.[parsed.section]?.[parsed.name!]?.[parsed.provider]?.source;
  }

  // ---------------------------------------------------------------- owner actions

  /**
   * Approve a pending machine after the owner compared fingerprints, then
   * send it every synced key.
   *
   * @param machineId - The pending machine
   * @param fingerprint - The fingerprint the owner read on the other screen
   * @returns The new status
   * @throws When this machine is not trusted, the machine is not pending, or the fingerprint differs
   */
  approve(machineId: string, fingerprint: string): Promise<KeysyncStatus> {
    return this.serial(async () => {
      await this.load();
      await this.refreshLog();
      if (!this.active) throw new Error('keysync: this machine is not part of the circle');
      const rec = this.cloudMachines.find((m) => m.machineId === machineId && m.state === 'pending');
      if (!rec) throw new Error('keysync: no such pending machine');
      if (computeKeyId(rec.signPub, rec.boxPub) !== rec.keyId) throw new Error('keysync: the pending machine\'s keys do not match its key id');
      if (normalizeFingerprint(fingerprint) !== normalizeFingerprint(computeFingerprint(rec.signPub, rec.boxPub))) {
        throw new Error('keysync: fingerprint does not match; reject this machine');
      }
      const cert = approveMachine(this.deps.accountId, this.signer, rec, currentEpoch(this.trust!), this.now().toISOString());
      await this.deps.cloud.postCertificate(machineId, cert);
      await this.addRecord({ kind: 'cert', cert });
      await this.sendSnapshotTo(machineId);
      this.log.info('keysync: machine approved', { machineId });
      return this.buildStatus();
    });
  }

  /**
   * Reject a pending machine (its id is blocked for 24 hours by Cloud).
   *
   * @param machineId - The pending machine
   * @returns The new status
   */
  reject(machineId: string): Promise<KeysyncStatus> {
    return this.serial(async () => {
      await this.load();
      if (!this.active) throw new Error('keysync: this machine is not part of the circle');
      await this.deps.cloud.rejectMachine(machineId);
      await this.refreshLog();
      return this.buildStatus();
    });
  }

  /**
   * Revoke a machine (or this one): sign it, tell Cloud and send it straight
   * to every trusted machine in a `revoke` envelope, so a Cloud that hides it
   * cannot keep the others in the dark.
   *
   * @param machineId - The machine to revoke
   * @returns The new status
   */
  revoke(machineId: string): Promise<KeysyncStatus> {
    return this.serial(async () => {
      await this.load();
      if (!this.active) throw new Error('keysync: this machine is not part of the circle');
      const revocation: SignedRevoke = revokeMachine(this.deps.accountId, this.signer, machineId, currentEpoch(this.trust!), this.now().toISOString());
      const others = recipients(this.trust!, this.deps.machineId).filter((m) => m.machineId !== machineId);
      await this.addRecord({ kind: 'revoke', revocation });
      const envelopes: Envelope[] = [];
      for (const r of others) {
        envelopes.push(createEnvelope({
          accountId: this.deps.accountId,
          from: { machineId: this.deps.machineId, keyId: this.keyId, signPriv: this.keys!.signPriv },
          to: r, seq: await this.store.nextSendSeq(r.machineId), body: { type: 'revoke', revocation }, now: this.now().toISOString(),
        }));
      }
      await this.enqueue(envelopes);
      await this.deps.cloud.revokeMachine(machineId, revocation);
      this.log.info('keysync: machine revoked', { machineId, notifiedDirectly: envelopes.length });
      return this.buildStatus();
    });
  }

  /**
   * Turn sync off on this machine: revoke itself, then forget the local key material.
   * Local provider keys stay as they are.
   */
  leave(): Promise<void> {
    return this.serial(async () => {
      await this.load();
      if (this.active) {
        const self = this.deps.machineId;
        const revocation = revokeMachine(this.deps.accountId, this.signer, self, currentEpoch(this.trust!), this.now().toISOString());
        const envelopes: Envelope[] = [];
        for (const r of recipients(this.trust!, self)) {
          envelopes.push(createEnvelope({
            accountId: this.deps.accountId,
            from: { machineId: self, keyId: this.keyId, signPriv: this.keys!.signPriv },
            to: r, seq: await this.store.nextSendSeq(r.machineId), body: { type: 'revoke', revocation }, now: this.now().toISOString(),
          }));
        }
        await this.deps.cloud.postEnvelopes(envelopes).catch((err) => this.fail('leave-envelopes', err));
        await this.deps.cloud.revokeMachine(self, revocation).catch((err) => this.fail('leave-revoke', err));
      }
      this.stop();
      await this.store.destroy();
      this.keys = null; this.pin = null; this.trust = null; this.records = []; this.slots = new SlotStore(); this.meta = {};
      this.loaded = false;
    });
  }

  // ---------------------------------------------------------------- status

  /** @returns What Settings and the CLI show */
  status(): Promise<KeysyncStatus> {
    return this.serial(async () => {
      await this.load();
      return this.buildStatus();
    });
  }

  /**
   * The values a join replaced and that are still kept: provider, place and
   * dates only, never the value.
   *
   * @returns The kept entries, oldest first
   */
  listReplaced(): Promise<ReplacedView[]> {
    return this.serial(async () => {
      await this.load();
      const entries = await this.store.loadReplaced(this.now().getTime());
      return entries.flatMap((e) => {
        const p = parseSlot(e.slot);
        if (!p) return [];
        return [{
          id: `${e.slot}@${e.replacedAt}`,
          provider: p.provider,
          scope: p.section === 'global' ? 'global' as const : p.section === 'runtimeOverrides' ? 'runtime' as const : 'skill' as const,
          ...(p.name ? { name: p.name } : {}),
          replacedAt: e.replacedAt,
          expiresAt: new Date(Date.parse(e.replacedAt) + K.REPLACED_RETENTION_MS).toISOString(),
        }];
      });
    });
  }

  /**
   * Put replaced values back as normal local edits, so they sync to the other
   * machines like any change. Entries are removed once restored.
   *
   * @param ids - Ids from {@link KeysyncService.listReplaced}
   * @returns How many were restored
   */
  restoreReplaced(ids: string[]): Promise<number> {
    return this.serial(async () => {
      await this.load();
      const wanted = new Set(ids);
      const entries = (await this.store.loadReplaced(this.now().getTime())).filter((e) => wanted.has(`${e.slot}@${e.replacedAt}`));
      if (entries.length === 0) return 0;
      let next = (await this.deps.settings.getApiKeys()) ?? { global: {} };
      for (const e of entries) {
        next = applyChangeToApiKeys(next, { slot: e.slot, op: 'set', value: new SecretString(e.value), ...(e.source ? { source: e.source } : {}), counter: 0, by: this.deps.machineId });
      }
      await this.deps.settings.setApiKeysLocal(next);
      const done = new Set(entries.map((e) => `${e.slot}@${e.replacedAt}`));
      await this.store.filterReplaced((e) => !done.has(`${e.slot}@${e.replacedAt}`), this.now().getTime());
      this.log.info('keysync: replaced values restored', { count: entries.length, slots: entries.map((e) => e.slot) });
      return entries.length;
    });
  }

  private async buildStatus(): Promise<KeysyncStatus> {
    const replaced = this.keys ? (await this.store.loadReplaced(this.now().getTime())).length : 0;
    if (!this.keys) return { state: 'off', machines: [], updatesMissing: false, replacedCount: 0, approvedByRemoved: [], circleHint: 'none' };
    const t = this.trust;
    const state: KeysyncStatus['state'] =
      !this.pin ? 'waiting'
      : t?.circleChanged ? 'circle-changed'
      : t?.revoked.has(this.deps.machineId) ? 'revoked'
      : this.active ? 'active' : 'waiting';
    const view = (m: CloudMachineRecord): MachineView => {
      const trusted = t?.trusted.get(m.machineId);
      return {
        machineId: m.machineId, deviceName: m.deviceName,
        state: m.machineId === this.deps.machineId ? 'this-machine' : trusted ? 'trusted' : t?.revoked.has(m.machineId) || m.state === 'revoked' ? 'revoked' : 'pending',
        fingerprint: computeFingerprint(m.signPub, m.boxPub), approvedBy: trusted?.approvedBy, lastSeenAt: m.lastSeenAt, isGenesis: !!trusted?.isGenesis,
      };
    };
    const genesisId = this.pin?.genesisMachineId;
    const genesisRec = this.cloudMachines.find((m) => m.machineId === genesisId);
    return {
      state,
      fingerprint: computeFingerprint(this.keys.signPub, this.keys.boxPub),
      ...(genesisRec ? { genesis: { deviceName: genesisRec.deviceName, fingerprint: computeFingerprint(genesisRec.signPub, genesisRec.boxPub) } } : {}),
      machines: this.cloudMachines.filter((m) => m.state !== 'rejected').map(view),
      ...(this.meta.lastSyncAt ? { lastSyncAt: this.meta.lastSyncAt } : {}),
      ...(this.meta.lastError ? { lastError: this.meta.lastError } : {}),
      updatesMissing: !!this.meta.updatesMissing,
      replacedCount: replaced,
      approvedByRemoved: this.cloudMachines.filter((m) => m.state === 'trusted' && m.machineId !== this.deps.machineId && !t?.trusted.has(m.machineId) && !t?.revoked.has(m.machineId)).map((m) => m.machineId),
      circleHint: state === 'waiting' && this.meta.circleHint ? this.meta.circleHint : 'none',
      ...(this.meta.lastUpdatedFrom ? { lastUpdatedFrom: this.meta.lastUpdatedFrom } : {}),
    };
  }
}
