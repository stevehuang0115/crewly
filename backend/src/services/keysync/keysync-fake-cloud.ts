/**
 * In-memory stand-in for the crewly-auth keysync API, enforcing the same rules
 * and answering with the same status and error codes as the real service
 * (crewly-services PR #161, `auth/src/keysync/keysync.service.ts`): structure,
 * ownership, state machine and limits; never trust. Used by the tests of this
 * module; it is not wired into the product.
 *
 * Certificates and revocations are checked in their wire shape (the flat
 * record Cloud sees), so a client that sends another shape fails here as it
 * would against the real Cloud.
 *
 * It can also play a hostile Cloud (withhold envelopes, hide revocations,
 * present another record log) to test that the machines do not depend on it.
 *
 * @module services/keysync/keysync-fake-cloud
 */

import { KEYSYNC_CONSTANTS as K } from '../../constants.js';
import { registrationText, verifyBytes } from './keysync-crypto.js';
import {
  KeysyncCloudError, certToWire, cleanDeviceName, revocationToWire,
  type CloudEnvelopeItem, type CloudMachineRecord, type KeysyncCloudApi, type RegisterBody,
} from './keysync-cloud.client.js';
import type { Envelope, SignedCert, SignedRevoke } from './keysync.types.js';

interface StoredEnvelope { cursor: string; envelope: Envelope }

/** The limits the real Cloud applies (crewly-services keysync.contract.ts). */
const LIMITS = { MAX_REVOCATIONS_PER_REVOKER: 3, MAX_SIGNATURE_RECORD: 256, MAX_MACHINES: 20, MAX_RECORD_BYTES: 4096, MAX_BATCH: 50, DEFAULT_PAGE: 100, MAX_PAGE: 200, MAX_ACK: 200, REJECT_BLOCK_MS: 24 * 3600_000 } as const;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const TYPES = ['apply', 'snapshot', 'revoke', 'resync-request'];

/** Fake Cloud for one account; call {@link FakeKeysyncCloud.as} to get a machine's view. */
export class FakeKeysyncCloud {
  readonly machines = new Map<string, CloudMachineRecord & { genesis?: boolean; blockedUntil?: number }>();
  readonly envelopes: StoredEnvelope[] = [];
  /** What Cloud answered to the last revocation (recorded / duplicate / stateChanged). */
  lastRevokeResult: { recorded: boolean; duplicate: boolean; stateChanged: boolean } | null = null;
  private cursorCounter = 0;
  private createdCounter = 0;

  /** Hostile switches. */
  hostile = {
    /** Machine ids whose envelopes are silently dropped on upload. */
    dropEnvelopesTo: new Set<string>(),
    /** Revocations are accepted but never shown in the machine list. */
    hideRevocations: false,
    /** Fetch returns envelopes in reverse of the order they were stored. */
    reverseFetch: false,
    /** Replaces the machine list a given machine sees. */
    presentMachines: null as null | ((forMachine: string, real: CloudMachineRecord[]) => CloudMachineRecord[]),
  };

  /** Number of envelope documents ever stored (for "how many were examined" reports). */
  storedCount = 0;

  /**
   * @param machineId - The token's device id
   * @returns The API as that machine sees it
   */
  as(machineId: string): KeysyncCloudApi {
    return {
      registerMachine: async (id, body) => this.register(machineId, id, body),
      listMachines: async () => this.list(machineId),
      postCertificate: async (id, cert) => this.approve(machineId, id, cert),
      rejectMachine: async (id) => this.reject(machineId, id),
      revokeMachine: async (id, rev) => { this.lastRevokeResult = this.revoke(machineId, id, rev); },
      postEnvelopes: async (envs) => this.postEnvelopes(machineId, envs),
      fetchEnvelopes: async (after, limit) => this.fetch(machineId, after, limit),
      ackEnvelopes: async (ids) => this.ack(machineId, ids),
      deleteAll: async () => this.deleteAll(machineId),
    };
  }

  private requireTrusted(caller: string): CloudMachineRecord {
    const m = this.machines.get(caller);
    if (!m || m.state !== 'trusted') throw new KeysyncCloudError(403, 'not_trusted');
    return m;
  }

  private register(caller: string, machineId: string, body: RegisterBody): { state: CloudMachineRecord['state'] } {
    if (caller !== machineId) throw new KeysyncCloudError(403, 'wrong_machine');
    const name = cleanDeviceName(body.deviceName);
    if (!name) throw new KeysyncCloudError(400, 'bad_device_name');
    if (!verifyBytes(body.signPub, Buffer.from(registrationText(machineId, body.keyId, name)), body.selfSig)) {
      throw new KeysyncCloudError(403, 'bad_signature');
    }
    const existing = this.machines.get(machineId);
    const now = Date.now();
    if (existing) {
      if (existing.state === 'rejected' && existing.blockedUntil && existing.blockedUntil > now) throw new KeysyncCloudError(403, 'blocked');
      if (existing.keyId !== body.keyId && existing.state !== 'pending' && existing.state !== 'rejected') throw new KeysyncCloudError(409, 'key_mismatch');
      const reopened = existing.state === 'rejected';
      const next = { ...existing, deviceName: name, signPub: body.signPub, boxPub: body.boxPub, keyId: body.keyId, lastSeenAt: new Date().toISOString(), ...(reopened ? { state: 'pending' as const } : {}) };
      if (reopened) delete next.blockedUntil;
      this.machines.set(machineId, next);
      return { state: next.state };
    }
    if (this.machines.size >= LIMITS.MAX_MACHINES) throw new KeysyncCloudError(409, 'too_many_machines');
    if (body.genesis === true && this.machines.size > 0) throw new KeysyncCloudError(409, 'genesis_exists');
    const state: CloudMachineRecord['state'] = body.genesis === true ? 'trusted' : 'pending';
    const created = new Date(Date.UTC(2026, 0, 1) + ++this.createdCounter * 1000).toISOString();
    this.machines.set(machineId, {
      machineId, deviceName: name, signPub: body.signPub, boxPub: body.boxPub, keyId: body.keyId, state,
      genesis: body.genesis === true, createdAt: created, lastSeenAt: new Date().toISOString(),
    });
    return { state };
  }

  private list(caller: string): CloudMachineRecord[] {
    const me = this.machines.get(caller);
    if (!me) throw new KeysyncCloudError(403, 'not_registered');
    let out = [...this.machines.values()].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '')).map((m) => ({ ...m }));
    if (this.hostile.hideRevocations) out = out.map(({ revocations: _r, ...rest }) => rest as CloudMachineRecord);
    return this.hostile.presentMachines ? this.hostile.presentMachines(caller, out) : out;
  }

  private checkRecord(wire: Record<string, unknown>, field: string, required: string[], machineId: string): void {
    if (Buffer.byteLength(JSON.stringify(wire)) > LIMITS.MAX_RECORD_BYTES) throw new KeysyncCloudError(400, `bad_${field}`);
    for (const k of required) if (typeof wire[k] === 'undefined') throw new KeysyncCloudError(400, `bad_${field}`);
    if (wire['machineId'] !== machineId) throw new KeysyncCloudError(400, `bad_${field}`);
  }

  private approve(caller: string, targetId: string, cert: SignedCert): void {
    this.requireTrusted(caller);
    const target = this.machines.get(targetId);
    if (!target) throw new KeysyncCloudError(404, 'not_found');
    const genesisSelf = target.genesis === true && caller === targetId && target.state === 'trusted';
    if (genesisSelf && target.certificate) throw new KeysyncCloudError(409, 'already_certified');
    if (!genesisSelf && target.state !== 'pending') throw new KeysyncCloudError(409, 'not_pending');
    const wire = certToWire(cert);
    this.checkRecord(wire, 'certificate', ['keyId', 'approvedBy', 'approverKeyId', 'epoch', 'sig'], targetId);
    if (wire['keyId'] !== target.keyId || wire['approvedBy'] !== caller) throw new KeysyncCloudError(400, 'bad_certificate');
    this.machines.set(targetId, { ...target, state: 'trusted', certificate: cert });
  }

  private reject(caller: string, targetId: string): void {
    this.requireTrusted(caller);
    const target = this.machines.get(targetId);
    if (!target) throw new KeysyncCloudError(404, 'not_found');
    if (target.state !== 'pending') throw new KeysyncCloudError(409, 'not_pending');
    this.machines.set(targetId, { ...target, state: 'rejected', blockedUntil: Date.now() + LIMITS.REJECT_BLOCK_MS });
  }

  /**
   * Any REGISTERED machine may post a signed revocation (so a revoked machine's
   * revocation of its revoker still lands). Cloud stores every one (deduped by
   * signature, at most 3 per revoker and target). Its own delivery state
   * changes only when the poster is trusted or the target itself, never the
   * first machine except by itself.
   */
  private revoke(caller: string, targetId: string, rev: SignedRevoke): { recorded: boolean; duplicate: boolean; stateChanged: boolean } {
    const me = this.machines.get(caller);
    if (!me) throw new KeysyncCloudError(403, 'not_registered');
    const target = this.machines.get(targetId);
    if (!target) throw new KeysyncCloudError(404, 'not_found');
    const wire = revocationToWire(rev);
    this.checkRecord(wire, 'revocation', ['revokedBy', 'epoch', 'sig'], targetId);
    if (wire['revokedBy'] !== caller) throw new KeysyncCloudError(400, 'bad_revocation');
    if (typeof wire['sig'] !== 'string' || wire['sig'].length === 0 || wire['sig'].length > LIMITS.MAX_SIGNATURE_RECORD) throw new KeysyncCloudError(400, 'bad_revocation');
    const existing = target.revocations ?? [];
    if (existing.some((r) => r.sig === rev.sig)) return { recorded: false, duplicate: true, stateChanged: false };
    if (existing.filter((r) => r.payload.by === caller).length >= LIMITS.MAX_REVOCATIONS_PER_REVOKER) throw new KeysyncCloudError(409, 'too_many_revocations');
    const self = caller === targetId;
    const mayChangeState = (self || me.state === 'trusted') && !(target.genesis && !self) && (target.state === 'trusted' || target.state === 'pending');
    this.machines.set(targetId, { ...target, revocations: [...existing, rev], ...(mayChangeState ? { state: 'revoked' as const } : {}) });
    if (mayChangeState) for (let i = this.envelopes.length - 1; i >= 0; i--) if (this.envelopes[i].envelope.to.machineId === targetId) this.envelopes.splice(i, 1);
    return { recorded: true, duplicate: false, stateChanged: mayChangeState };
  }

  private postEnvelopes(caller: string, envs: Envelope[]): void {
    this.requireTrusted(caller);
    if (!Array.isArray(envs) || envs.length === 0 || envs.length > LIMITS.MAX_BATCH) throw new KeysyncCloudError(400, 'bad_batch');
    for (const env of envs) {
      if (Buffer.byteLength(JSON.stringify(env)) > K.MAX_ENVELOPE_BYTES) throw new KeysyncCloudError(400, 'bad_envelope');
      if (!ID_PATTERN.test(env.id) || !TYPES.includes(env.type) || !env.from || !env.to) throw new KeysyncCloudError(400, 'bad_envelope');
      if (env.from.machineId !== caller) throw new KeysyncCloudError(403, 'wrong_sender');
      const to = this.machines.get(env.to.machineId);
      if (!to || to.state !== 'trusted') throw new KeysyncCloudError(409, 'recipient_not_trusted');
      if (env.to.keyId !== to.keyId) throw new KeysyncCloudError(409, 'recipient_key_mismatch');
    }
    for (const env of envs) {
      if (this.hostile.dropEnvelopesTo.has(env.to.machineId)) continue;
      if (this.envelopes.some((e) => e.envelope.id === env.id && e.envelope.to.machineId === env.to.machineId)) continue; // idempotent on id
      this.envelopes.push({ cursor: String(++this.cursorCounter).padStart(10, '0'), envelope: structuredClone(env) });
      this.storedCount++;
    }
  }

  private fetch(caller: string, after?: string, limit: number = LIMITS.DEFAULT_PAGE): CloudEnvelopeItem[] {
    this.requireTrusted(caller);
    const size = Math.min(Math.max(Math.floor(limit), 1), LIMITS.MAX_PAGE);
    const mine = this.envelopes.filter((e) => e.envelope.to.machineId === caller && (!after || e.cursor > after));
    if (this.hostile.reverseFetch) mine.reverse();
    return mine.slice(0, size).map((e) => structuredClone(e));
  }

  private ack(caller: string, ids: string[]): void {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > LIMITS.MAX_ACK || !ids.every((i) => ID_PATTERN.test(i))) throw new KeysyncCloudError(400, 'bad_ids');
    for (let i = this.envelopes.length - 1; i >= 0; i--) {
      const e = this.envelopes[i].envelope;
      if (e.to.machineId === caller && ids.includes(e.id)) this.envelopes.splice(i, 1);
    }
  }

  private deleteAll(caller: string): void {
    const anyTrusted = [...this.machines.values()].some((m) => m.state === 'trusted');
    if (anyTrusted) this.requireTrusted(caller);
    this.machines.clear();
    this.envelopes.length = 0;
  }

  /** @returns Every stored document as text, to check that no plaintext reached Cloud */
  dump(): string {
    return JSON.stringify({ machines: [...this.machines.values()], envelopes: this.envelopes });
  }
}
