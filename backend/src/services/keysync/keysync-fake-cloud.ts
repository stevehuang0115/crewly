/**
 * In-memory stand-in for the crewly-auth keysync API, enforcing the rules of
 * the endpoint table (spec section 6). Used by the tests of this module and
 * by the integration test; it is not wired into the product.
 *
 * It can also play a hostile Cloud (withhold envelopes, hide revocations,
 * present another record log) to test that the machines do not depend on it.
 *
 * @module services/keysync/keysync-fake-cloud
 */

import { KEYSYNC_CONSTANTS as K } from '../../constants.js';
import { registrationText, verifyBytes } from './keysync-crypto.js';
import {
  KeysyncCloudError, type CloudEnvelopeItem, type CloudMachineRecord, type KeysyncCloudApi, type RegisterBody,
} from './keysync-cloud.client.js';
import type { Envelope, SignedCert, SignedRevoke } from './keysync.types.js';

interface StoredEnvelope { cursor: string; envelope: Envelope }

/** Fake Cloud for one account; call {@link FakeKeysyncCloud.as} to get a machine's view. */
export class FakeKeysyncCloud {
  readonly machines = new Map<string, CloudMachineRecord>();
  readonly envelopes: StoredEnvelope[] = [];
  private logCounter = 0;
  private cursorCounter = 0;
  private readonly blocked = new Map<string, number>();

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
      postCertificate: async (id, cert) => this.postCertificate(machineId, id, cert),
      rejectMachine: async (id) => this.reject(machineId, id),
      revokeMachine: async (id, rev) => this.revoke(machineId, id, rev),
      postEnvelopes: async (envs) => this.postEnvelopes(machineId, envs),
      fetchEnvelopes: async (after, limit) => this.fetch(machineId, after, limit),
      ackEnvelopes: async (ids) => this.ack(machineId, ids),
      deleteAll: async () => this.deleteAll(machineId),
    };
  }

  private bind(caller: string, machineId: string): void {
    if (caller !== machineId) throw new KeysyncCloudError(403, 'machine_mismatch');
  }

  private requireTrusted(caller: string): CloudMachineRecord {
    const m = this.machines.get(caller);
    if (!m || m.state !== 'trusted') throw new KeysyncCloudError(403, 'not_trusted');
    return m;
  }

  private register(caller: string, machineId: string, body: RegisterBody): { state: CloudMachineRecord['state'] } {
    this.bind(caller, machineId);
    const until = this.blocked.get(machineId);
    if (until && until > Date.now()) throw new KeysyncCloudError(403, 'rejected_blocked');
    if (!verifyBytes(body.signPub, Buffer.from(registrationText(machineId, body.keyId, body.deviceName)), body.selfSig)) {
      throw new KeysyncCloudError(400, 'bad_self_signature');
    }
    const existing = this.machines.get(machineId);
    if (existing && existing.keyId !== body.keyId && existing.state !== 'pending') throw new KeysyncCloudError(409, 'key_mismatch');
    if (this.machines.size >= 20 && !existing) throw new KeysyncCloudError(429, 'too_many_machines');
    const hasTrusted = [...this.machines.values()].some((m) => m.state === 'trusted');
    if (body.genesis && hasTrusted && !existing) throw new KeysyncCloudError(409, 'genesis_exists');
    const state: CloudMachineRecord['state'] = existing && existing.state !== 'pending' ? existing.state : body.genesis && !hasTrusted ? 'trusted' : 'pending';
    this.machines.set(machineId, {
      ...(existing ?? { createdAt: new Date().toISOString() }),
      machineId, deviceName: body.deviceName, signPub: body.signPub, boxPub: body.boxPub, keyId: body.keyId, state,
      lastSeenAt: new Date().toISOString(),
    });
    return { state };
  }

  private list(caller: string): CloudMachineRecord[] {
    this.requireKnown(caller);
    let out = [...this.machines.values()].map((m) => ({ ...m }));
    if (this.hostile.hideRevocations) out = out.map(({ revocation: _r, ...rest }) => rest as CloudMachineRecord);
    return this.hostile.presentMachines ? this.hostile.presentMachines(caller, out) : out;
  }

  private requireKnown(caller: string): void {
    if (!this.machines.has(caller)) throw new KeysyncCloudError(403, 'unknown_machine');
  }

  private postCertificate(caller: string, machineId: string, cert: SignedCert): void {
    const approver = this.requireTrusted(caller);
    const target = this.machines.get(machineId);
    if (!target) throw new KeysyncCloudError(404, 'machine_not_found');
    if (cert.payload.machineId !== machineId || cert.payload.approvedBy !== approver.machineId) throw new KeysyncCloudError(400, 'bad_certificate');
    if (target.state === 'pending' || (target.state === 'trusted' && !target.certificate)) {
      this.machines.set(machineId, { ...target, state: 'trusted', certificate: cert, logSeq: ++this.logCounter });
    }
  }

  private reject(caller: string, machineId: string): void {
    this.requireTrusted(caller);
    const target = this.machines.get(machineId);
    if (target?.state === 'pending') {
      this.machines.delete(machineId);
      this.blocked.set(machineId, Date.now() + 24 * 3600_000);
    }
  }

  private revoke(caller: string, machineId: string, rev: SignedRevoke): void {
    const by = this.machines.get(caller);
    if (!by || (by.state !== 'trusted' && caller !== machineId)) throw new KeysyncCloudError(403, 'not_trusted');
    const target = this.machines.get(machineId);
    if (!target) throw new KeysyncCloudError(404, 'machine_not_found');
    const isGenesis = target.certificate?.payload.approvedBy === target.machineId;
    if (isGenesis && caller !== machineId) throw new KeysyncCloudError(409, 'genesis_protected');
    this.machines.set(machineId, { ...target, state: 'revoked', revocation: rev, logSeq: ++this.logCounter });
    for (let i = this.envelopes.length - 1; i >= 0; i--) if (this.envelopes[i].envelope.to.machineId === machineId) this.envelopes.splice(i, 1);
  }

  private postEnvelopes(caller: string, envs: Envelope[]): void {
    this.requireTrusted(caller);
    if (envs.length > K.MAX_ENVELOPES_PER_CALL) throw new KeysyncCloudError(413, 'too_many');
    for (const env of envs) {
      if (env.from.machineId !== caller) throw new KeysyncCloudError(403, 'machine_mismatch');
      if (Buffer.byteLength(JSON.stringify(env)) > K.MAX_ENVELOPE_BYTES) throw new KeysyncCloudError(413, 'too_large');
      const to = this.machines.get(env.to.machineId);
      if (!to || to.state !== 'trusted') throw new KeysyncCloudError(409, 'recipient_not_trusted');
    }
    for (const env of envs) {
      if (this.hostile.dropEnvelopesTo.has(env.to.machineId)) continue;
      this.envelopes.push({ cursor: String(++this.cursorCounter).padStart(10, '0'), envelope: structuredClone(env) });
      this.storedCount++;
    }
  }

  private fetch(caller: string, after?: string, limit: number = K.MAX_ENVELOPES_PER_CALL): CloudEnvelopeItem[] {
    this.requireTrusted(caller);
    const mine = this.envelopes.filter((e) => e.envelope.to.machineId === caller && (!after || e.cursor > after));
    if (this.hostile.reverseFetch) mine.reverse();
    return mine.slice(0, limit).map((e) => structuredClone(e));
  }

  private ack(caller: string, ids: string[]): void {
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
