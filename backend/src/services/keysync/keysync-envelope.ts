/**
 * Envelopes of key sync (spec section 4): build, sign, verify, open.
 *
 * An envelope is opened in a fixed order: version, account, recipient,
 * sender trust, signature (before any decryption), replay counter, decrypt.
 *
 * @module services/keysync/keysync-envelope
 */

import { randomUUID } from 'crypto';
import { KEYSYNC_CONSTANTS as K } from '../../constants.js';
import {
  envelopeSigBytes, openBox, sealBox, signBytes, verifyBytes, type SealHeader,
} from './keysync-crypto.js';
import { SecretString } from './secret-string.js';
import type { Envelope, SignedRevoke, SlotChange, TrustResult } from './keysync.types.js';

/** What the sender must know about itself. */
export interface SenderIdentity {
  machineId: string;
  keyId: string;
  signPriv: string;
}

/** What the sender must know about the recipient. */
export interface RecipientIdentity {
  machineId: string;
  keyId: string;
  boxPub: string;
}

/** What the receiver must know about itself. */
export interface ReceiverIdentity {
  accountId: string;
  machineId: string;
  keyId: string;
  boxPriv: string;
  boxPub: string;
}

/** The decoded body of an envelope. */
export type EnvelopeBody =
  | { type: 'apply' | 'snapshot'; changes: SlotChange[] }
  | { type: 'revoke'; revocation: SignedRevoke }
  | { type: 'resync-request' };

/** Why an envelope was not accepted (a reason code only, never content). */
export type RejectReason =
  | 'unknown-version' | 'wrong-account' | 'wrong-recipient' | 'sender-not-trusted' | 'bad-signature'
  | 'replay' | 'cannot-decrypt' | 'bad-body';

/** Result of opening an envelope. */
export type OpenResult =
  | { ok: true; body: EnvelopeBody; from: string; seq: number }
  | { ok: false; reason: RejectReason };

interface WireChange {
  slot: string;
  op: 'set' | 'delete';
  value?: string | { key: string; source: 'global' | 'custom' };
  counter: number;
  by: string;
}

/**
 * Turn in-memory changes into the plaintext bytes. This is one of the two
 * places a value is revealed (the other applies it to Settings).
 *
 * @param changes - Changes whose values are wrapped
 * @returns Plaintext JSON bytes
 */
export function encodeChanges(changes: SlotChange[]): Buffer {
  const wire: WireChange[] = changes.map((c) => ({
    slot: c.slot, op: c.op, counter: c.counter, by: c.by,
    ...(c.op === 'set'
      ? { value: c.source ? { key: c.value!.reveal(), source: c.source } : c.value!.reveal() }
      : {}),
  }));
  return Buffer.from(JSON.stringify({ changes: wire }), 'utf8');
}

/**
 * Decode and shape-check a changes plaintext.
 *
 * @param plaintext - Bytes from {@link openBox}
 * @returns The changes with wrapped values, or null when malformed
 */
export function decodeChanges(plaintext: Buffer): SlotChange[] | null {
  try {
    const parsed = JSON.parse(plaintext.toString('utf8')) as { changes?: unknown };
    if (!Array.isArray(parsed.changes) || parsed.changes.length > K.MAX_SLOTS) return null;
    const out: SlotChange[] = [];
    for (const raw of parsed.changes as WireChange[]) {
      if (!raw || typeof raw.slot !== 'string' || typeof raw.by !== 'string' || typeof raw.counter !== 'number') return null;
      if (raw.op === 'delete') { out.push({ slot: raw.slot, op: 'delete', counter: raw.counter, by: raw.by }); continue; }
      if (raw.op !== 'set') return null;
      if (typeof raw.value === 'string') out.push({ slot: raw.slot, op: 'set', value: new SecretString(raw.value), counter: raw.counter, by: raw.by });
      else if (raw.value && typeof raw.value.key === 'string' && (raw.value.source === 'global' || raw.value.source === 'custom')) {
        out.push({ slot: raw.slot, op: 'set', value: new SecretString(raw.value.key), source: raw.value.source, counter: raw.counter, by: raw.by });
      } else return null;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Split changes into groups whose sealed envelope stays under the size cap.
 *
 * @param changes - All changes to send
 * @returns Groups, each small enough for one envelope
 */
export function chunkChanges(changes: SlotChange[]): SlotChange[][] {
  const groups: SlotChange[][] = [];
  let cur: SlotChange[] = [];
  for (const c of changes) {
    const next = [...cur, c];
    if (cur.length > 0 && encodeChanges(next).length > K.PLAINTEXT_BUDGET_BYTES) { groups.push(cur); cur = [c]; } else cur = next;
  }
  if (cur.length > 0) groups.push(cur);
  return groups;
}

/**
 * Build, seal and sign one envelope for one recipient.
 *
 * @param args - Sender, recipient, account, type, sequence number and body
 * @returns The envelope, ready to upload
 * @throws When the sealed envelope exceeds the size cap
 */
export function createEnvelope(args: {
  accountId: string;
  from: SenderIdentity;
  to: RecipientIdentity;
  seq: number;
  body: EnvelopeBody;
  now?: string;
  id?: string;
}): Envelope {
  const plaintext =
    args.body.type === 'revoke' ? Buffer.from(JSON.stringify({ revocation: args.body.revocation }), 'utf8')
    : args.body.type === 'resync-request' ? Buffer.from('{}', 'utf8')
    : encodeChanges(args.body.changes);
  const header: Omit<SealHeader, 'eph'> = {
    v: K.VERSION, id: args.id ?? randomUUID(), type: args.body.type, accountId: args.accountId,
    from: { machineId: args.from.machineId, keyId: args.from.keyId },
    to: { machineId: args.to.machineId, keyId: args.to.keyId },
    seq: args.seq, createdAt: args.now ?? new Date().toISOString(),
  };
  const sealed = sealBox(header, plaintext, args.to.boxPub);
  const sig = signBytes(args.from.signPriv, envelopeSigBytes(sealed.header, sealed.parts));
  const env: Envelope = { ...(sealed.header as Omit<SealHeader, 'type'> & { type: Envelope['type'] }), iv: sealed.parts.iv, ct: sealed.parts.ct, tag: sealed.parts.tag, sig };
  if (Buffer.byteLength(JSON.stringify(env)) > K.MAX_ENVELOPE_BYTES) throw new Error('keysync envelope too large');
  return env;
}

/**
 * Verify and open an envelope addressed to this machine.
 *
 * @param env - The envelope as downloaded
 * @param me - This machine
 * @param trust - The current trust evaluation
 * @param lastSeq - Highest sequence number already accepted from the sender
 * @returns The decoded body and the sender's sequence number, or a reason code
 */
export function openEnvelope(env: Envelope, me: ReceiverIdentity, trust: TrustResult, lastSeq: number): OpenResult {
  if (env.v !== K.VERSION) return { ok: false, reason: 'unknown-version' };
  if (env.accountId !== me.accountId) return { ok: false, reason: 'wrong-account' };
  if (env.to.machineId !== me.machineId || env.to.keyId !== me.keyId) return { ok: false, reason: 'wrong-recipient' };
  const sender = trust.trusted.get(env.from.machineId);
  if (!sender || trust.revoked.has(sender.machineId) || sender.keyId !== env.from.keyId) return { ok: false, reason: 'sender-not-trusted' };
  const header: SealHeader = {
    v: env.v, id: env.id, type: env.type, accountId: env.accountId, from: env.from, to: env.to,
    seq: env.seq, createdAt: env.createdAt, eph: env.eph,
  };
  const parts = { eph: env.eph, iv: env.iv, ct: env.ct, tag: env.tag };
  if (!verifyBytes(sender.signPub, envelopeSigBytes(header, parts), env.sig)) return { ok: false, reason: 'bad-signature' };
  if (!Number.isSafeInteger(env.seq) || env.seq <= lastSeq) return { ok: false, reason: 'replay' };
  let plaintext: Buffer;
  try {
    plaintext = openBox(header, parts, me.boxPriv, me.boxPub);
  } catch {
    return { ok: false, reason: 'cannot-decrypt' };
  }
  if (env.type === 'resync-request') return { ok: true, body: { type: 'resync-request' }, from: sender.machineId, seq: env.seq };
  if (env.type === 'revoke') {
    try {
      const parsed = JSON.parse(plaintext.toString('utf8')) as { revocation?: SignedRevoke };
      if (!parsed.revocation?.payload || typeof parsed.revocation.sig !== 'string') return { ok: false, reason: 'bad-body' };
      return { ok: true, body: { type: 'revoke', revocation: parsed.revocation }, from: sender.machineId, seq: env.seq };
    } catch {
      return { ok: false, reason: 'bad-body' };
    }
  }
  if (env.type !== 'apply' && env.type !== 'snapshot') return { ok: false, reason: 'bad-body' };
  const changes = decodeChanges(plaintext);
  if (!changes) return { ok: false, reason: 'bad-body' };
  return { ok: true, body: { type: env.type, changes }, from: sender.machineId, seq: env.seq };
}
