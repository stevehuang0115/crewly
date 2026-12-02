/**
 * Trust chain, pinning and revocation rules of key sync (spec section 3.2).
 *
 * Every machine evaluates the same ordered record log locally, so every
 * machine reaches the same answer. Cloud only transports the records.
 *
 * @module services/keysync/keysync-trust
 */

import { KEYSYNC_CONSTANTS as K } from '../../constants.js';
import { computeKeyId, signJson, verifyJson, type MachineKeyMaterial } from './keysync-crypto.js';
import type {
  CertPayload, LogRecord, Pin, RevokePayload, SignedCert, SignedRevoke, TrustedMachine, TrustResult,
} from './keysync.types.js';

/** What a machine needs to sign certificates and revocations. */
export interface Signer {
  machineId: string;
  keys: MachineKeyMaterial;
}

/**
 * Create the genesis certificate (self-signed) and the pin of its own machine.
 *
 * @param accountId - The account id
 * @param signer - The machine turning sync on
 * @param now - ISO time
 * @returns The certificate and the pin
 */
export function createGenesis(accountId: string, signer: Signer, now: string): { cert: SignedCert; pin: Pin } {
  const keyId = computeKeyId(signer.keys.signPub, signer.keys.boxPub);
  const payload: CertPayload = {
    v: K.VERSION, accountId, machineId: signer.machineId, signPub: signer.keys.signPub, boxPub: signer.keys.boxPub,
    keyId, approvedBy: signer.machineId, approverKeyId: keyId, epoch: 0, approvedAt: now,
  };
  const cert: SignedCert = { payload, sig: signJson(signer.keys.signPriv, payload) };
  return { cert, pin: { accountId, genesisMachineId: signer.machineId, genesisKeyId: keyId, chain: [cert] } };
}

/**
 * Sign the certificate of a pending machine.
 *
 * @param accountId - The account id
 * @param approver - The trusted machine approving
 * @param target - The pending machine's public data
 * @param epoch - The circle's current epoch
 * @param now - ISO time
 * @returns The signed certificate
 */
export function approveMachine(
  accountId: string,
  approver: Signer,
  target: { machineId: string; signPub: string; boxPub: string },
  epoch: number,
  now: string,
): SignedCert {
  const payload: CertPayload = {
    v: K.VERSION, accountId, machineId: target.machineId, signPub: target.signPub, boxPub: target.boxPub,
    keyId: computeKeyId(target.signPub, target.boxPub), approvedBy: approver.machineId,
    approverKeyId: computeKeyId(approver.keys.signPub, approver.keys.boxPub), epoch, approvedAt: now,
  };
  return { payload, sig: signJson(approver.keys.signPriv, payload) };
}

/**
 * Sign a revocation.
 *
 * @param accountId - The account id
 * @param revoker - The machine revoking (may be the target itself)
 * @param targetMachineId - The machine to revoke
 * @param epoch - The circle's current epoch
 * @param now - ISO time
 * @returns The signed revocation
 */
export function revokeMachine(
  accountId: string,
  revoker: Signer,
  targetMachineId: string,
  epoch: number,
  now: string,
): SignedRevoke {
  const payload: RevokePayload = {
    v: K.VERSION, accountId, revoke: targetMachineId, by: revoker.machineId,
    byKeyId: computeKeyId(revoker.keys.signPub, revoker.keys.boxPub), epoch, revokedAt: now,
  };
  return { payload, sig: signJson(revoker.keys.signPriv, payload) };
}

/** Approval rank: earlier is stronger; the genesis machine is earliest. */
function rank(m: TrustedMachine): [string, string] {
  return m.isGenesis ? ['', ''] : [m.approvedAt, m.keyId];
}

function earlier(a: TrustedMachine, b: TrustedMachine): boolean {
  const [ta, ka] = rank(a);
  const [tb, kb] = rank(b);
  if (ta !== tb) return ta < tb;
  return ka < kb;
}

/**
 * Evaluate the ordered record log against the pin.
 *
 * Rules (spec 3.2): a certificate needs a trusted, non-revoked approver whose
 * signature verifies; a signature by a machine that is already revoked is
 * void, as is anything it signs later in the log; mutual revocation resolves
 * to the earlier-approved machine (ties: lower key id); only the genesis
 * machine can revoke itself; a second or foreign genesis is never accepted.
 *
 * @param log - Certificates and revocations in the account's record order
 * @param pin - The pin of this machine
 * @returns The trusted machines, the revoked ones and what was ignored
 */
export function evaluateTrust(log: LogRecord[], pin: Pin): TrustResult {
  const trusted = new Map<string, TrustedMachine>();
  const revoked = new Set<string>();
  const ignored: TrustResult['ignored'] = [];
  let circleChanged = false;
  let genesisSeen = false;
  let epoch = 0;

  // public keys known from certificates, for checking the other side of a mutual revocation
  const certByMachine = new Map<string, CertPayload>();
  for (const r of log) if (r.kind === 'cert') certByMachine.set(r.cert.payload.machineId + ':' + r.cert.payload.keyId, r.cert.payload);

  const revocationsOf = (revoker: string, target: string): SignedRevoke[] =>
    log.flatMap((r) => (r.kind === 'revoke' && r.revocation.payload.by === revoker && r.revocation.payload.revoke === target ? [r.revocation] : []));

  const signatureHolds = (r: SignedRevoke): boolean => {
    const cert = certByMachine.get(r.payload.by + ':' + r.payload.byKeyId);
    return !!cert && cert.accountId === pin.accountId && verifyJson(cert.signPub, r.payload, r.sig);
  };

  log.forEach((rec, index) => {
    const skip = (reason: string): void => { ignored.push({ index, reason }); };
    if (rec.kind === 'cert') {
      const p = rec.cert.payload;
      if (p.v !== K.VERSION) return skip('unknown-version');
      if (p.accountId !== pin.accountId) return skip('other-account');
      if (computeKeyId(p.signPub, p.boxPub) !== p.keyId) return skip('key-id-mismatch');
      if (revoked.has(p.machineId)) return skip('machine-revoked');
      if (p.approvedBy === p.machineId) {
        if (p.keyId !== pin.genesisKeyId || p.machineId !== pin.genesisMachineId) { circleChanged = true; return skip('foreign-genesis'); }
        if (genesisSeen) return skip('second-genesis');
        if (!verifyJson(p.signPub, p, rec.cert.sig)) return skip('bad-signature');
        genesisSeen = true;
        trusted.set(p.machineId, { machineId: p.machineId, keyId: p.keyId, signPub: p.signPub, boxPub: p.boxPub, approvedBy: p.approvedBy, approvedAt: p.approvedAt, isGenesis: true });
        return;
      }
      const approver = trusted.get(p.approvedBy);
      if (!approver || approver.keyId !== p.approverKeyId) return skip('approver-not-trusted');
      if (!verifyJson(approver.signPub, p, rec.cert.sig)) return skip('bad-signature');
      if (p.epoch > epoch) return skip('future-epoch');
      const existing = trusted.get(p.machineId);
      if (existing) return skip(existing.keyId === p.keyId ? 'duplicate' : 'key-mismatch');
      trusted.set(p.machineId, { machineId: p.machineId, keyId: p.keyId, signPub: p.signPub, boxPub: p.boxPub, approvedBy: p.approvedBy, approvedAt: p.approvedAt, isGenesis: false });
      return;
    }
    const r = rec.revocation.payload;
    if (r.v !== K.VERSION) return skip('unknown-version');
    if (r.accountId !== pin.accountId) return skip('other-account');
    const revoker = trusted.get(r.by);
    if (!revoker || revoker.keyId !== r.byKeyId) return skip('revoker-not-trusted');
    if (!verifyJson(revoker.signPub, r, rec.revocation.sig)) return skip('bad-signature');
    if (r.revoke === pin.genesisMachineId && r.by !== r.revoke) return skip('genesis-protected');
    const target = trusted.get(r.revoke);
    if (target && r.by !== r.revoke) {
      const mutual = revocationsOf(r.revoke, r.by).some(signatureHolds);
      if (mutual && !earlier(revoker, target)) return skip('lost-mutual-revocation');
    }
    if (revoked.has(r.revoke)) return skip('already-revoked');
    trusted.delete(r.revoke);
    revoked.add(r.revoke);
    epoch++;
  });

  return { trusted, revoked, ignored, circleChanged, examined: log.length };
}

/**
 * Derive the pin of a joining machine from the log: walk its own certificate
 * back to a self-signed genesis, checking every signature on the way.
 *
 * @param accountId - The account id
 * @param selfMachineId - This machine
 * @param log - The record log Cloud presented
 * @param confirmedGenesisKeyId - The genesis key id the owner confirmed on the approve screen, when known
 * @returns The pin
 * @throws When the chain is broken, loops, or leads to a root the owner did not confirm
 */
export function derivePin(accountId: string, selfMachineId: string, log: LogRecord[], confirmedGenesisKeyId?: string): Pin {
  const certs = log.flatMap((r) => (r.kind === 'cert' && r.cert.payload.accountId === accountId ? [r.cert] : []));
  const find = (machineId: string, keyId?: string): SignedCert | undefined =>
    certs.find((c) => c.payload.machineId === machineId && (keyId === undefined || c.payload.keyId === keyId));
  const chain: SignedCert[] = [];
  const seen = new Set<string>();
  let cur = find(selfMachineId);
  while (cur) {
    const p = cur.payload;
    if (seen.has(p.machineId)) throw new Error('keysync: certificate chain loops');
    seen.add(p.machineId);
    if (computeKeyId(p.signPub, p.boxPub) !== p.keyId) throw new Error('keysync: certificate key id mismatch');
    chain.unshift(cur);
    if (p.approvedBy === p.machineId) {
      if (!verifyJson(p.signPub, p, cur.sig)) throw new Error('keysync: genesis signature invalid');
      if (confirmedGenesisKeyId && confirmedGenesisKeyId !== p.keyId) throw new Error('keysync: genesis is not the one the owner confirmed');
      // verify every link from the genesis down
      for (let i = 1; i < chain.length; i++) {
        const parent = chain[i - 1].payload;
        const child = chain[i];
        if (child.payload.approvedBy !== parent.machineId || child.payload.approverKeyId !== parent.keyId || !verifyJson(parent.signPub, child.payload, child.sig)) {
          throw new Error('keysync: certificate chain signature invalid');
        }
      }
      return { accountId, genesisMachineId: p.machineId, genesisKeyId: p.keyId, chain };
    }
    cur = find(p.approvedBy, p.approverKeyId);
  }
  throw new Error('keysync: no certificate chain to a genesis machine');
}

/**
 * Machines that may receive sealed values: trusted, not revoked, not self.
 *
 * @param result - A trust evaluation
 * @param selfMachineId - This machine
 * @returns The recipients
 */
export function recipients(result: TrustResult, selfMachineId: string): TrustedMachine[] {
  return [...result.trusted.values()].filter((m) => m.machineId !== selfMachineId && !result.revoked.has(m.machineId));
}

/**
 * Current membership epoch: one per accepted revocation.
 *
 * @param result - A trust evaluation
 * @returns The epoch
 */
export function currentEpoch(result: TrustResult): number {
  return result.revoked.size;
}

/** A record new to this machine, with the position Cloud gave it, if any. */
export interface FreshRecord {
  rec: LogRecord;
  logSeq?: number;
}

const stamp = (r: LogRecord): string => (r.kind === 'cert' ? r.cert.payload.approvedAt : r.revocation.payload.revokedAt);
const sigOf = (r: LogRecord): string => (r.kind === 'cert' ? r.cert.sig : r.revocation.sig);

const signerOf = (r: LogRecord): { machineId: string; keyId: string } | null =>
  r.kind === 'cert'
    ? (r.cert.payload.approvedBy === r.cert.payload.machineId ? null : { machineId: r.cert.payload.approvedBy, keyId: r.cert.payload.approverKeyId })
    : { machineId: r.revocation.payload.by, keyId: r.revocation.payload.byKeyId };

/**
 * Order records that are new to this machine, deterministically, so that no
 * signed time and no Cloud position can put a record ahead of the revocation
 * of the machine that signed it.
 *
 * Trust must not depend on the order Cloud presents records in. A machine
 * keeps its own append-only first-seen record log (what it already accepted
 * never moves) and only the records NEW to it are ordered here. Hard rules,
 * which no timestamp or `logSeq` can override (both are attacker-controlled):
 *  1. a record comes after the certificate of the machine that signed it;
 *  2. a record signed by a machine that is revoked by another record in the
 *     same batch comes after that revocation, so it is void (a certificate
 *     the machine really signed earlier but this machine never saw is voided
 *     too; the owner approves again). A machine's revocation of itself does
 *     not count (leaving is always allowed). Two machines that revoke each
 *     other form a cycle: it is broken with a revocation (never a certificate),
 *     and the earlier-approved rule in evaluateTrust decides the outcome.
 * Among records those rules leave free: signed time, certificates before
 * revocations, then signature; Cloud's `logSeq` comes first only for a
 * machine that already has a log and only when every record has one, and is
 * ignored by a machine with an empty log. Records signed by a machine this
 * machine already revoked are void in evaluateTrust whatever their position.
 *
 * @param fresh - Records not yet in the local log
 * @param hasHistory - Whether the local log already has records
 * @returns The records in the order to append them
 */
export function orderNewRecords(fresh: FreshRecord[], hasHistory: boolean): LogRecord[] {
  const useSeq = hasHistory && fresh.length > 0 && fresh.every((f) => typeof f.logSeq === 'number');
  const cmp = (x: string | number, y: string | number): number => (x < y ? -1 : x > y ? 1 : 0);
  const base = [...fresh].sort((a, b) =>
    (useSeq ? cmp(a.logSeq!, b.logSeq!) : 0) ||
    cmp(stamp(a.rec), stamp(b.rec)) ||
    cmp(a.rec.kind === 'cert' ? 0 : 1, b.rec.kind === 'cert' ? 0 : 1) ||
    cmp(sigOf(a.rec), sigOf(b.rec))).map((f) => f.rec);

  // preds[i] = indexes in `base` that must be placed before base[i]
  const preds: Set<number>[] = base.map(() => new Set<number>());
  base.forEach((r, i) => {
    const signer = signerOf(r);
    if (!signer) return;
    base.forEach((q, j) => {
      if (i === j) return;
      if (q.kind === 'cert' && q.cert.payload.machineId === signer.machineId && q.cert.payload.keyId === signer.keyId) preds[i].add(j);
      if (q.kind === 'revoke' && q.revocation.payload.revoke === signer.machineId && q.revocation.payload.by !== signer.machineId) {
        preds[i].add(j);
      }
    });
  });

  const out: LogRecord[] = [];
  const placed = new Set<number>();
  while (placed.size < base.length) {
    let pick = base.findIndex((_, i) => !placed.has(i) && [...preds[i]].every((j) => placed.has(j)));
    // A deadlock (machines that revoke each other): break it with a revocation only, never with a
    // certificate, so a record signed by a machine being revoked cannot jump the queue; the
    // earlier-approved rule in evaluateTrust then decides which side stands.
    if (pick < 0) pick = base.findIndex((r, i) => !placed.has(i) && r.kind === 'revoke');
    if (pick < 0) pick = base.findIndex((_, i) => !placed.has(i));
    placed.add(pick);
    out.push(base[pick]);
  }
  return out;
}
