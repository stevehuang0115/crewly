/**
 * Shared types of key sync (CREW-1393). No behaviour here.
 *
 * @module services/keysync/keysync.types
 */

import type { SecretString } from './secret-string.js';

/** Payload of a membership certificate (signed by the approver). */
export interface CertPayload {
  v: number;
  accountId: string;
  machineId: string;
  signPub: string;
  boxPub: string;
  keyId: string;
  /** Machine that approved this one; equal to `machineId` for the genesis machine. */
  approvedBy: string;
  approverKeyId: string;
  epoch: number;
  approvedAt: string;
}

/** A certificate and its Ed25519 signature over the canonical payload. */
export interface SignedCert {
  payload: CertPayload;
  sig: string;
}

/** Payload of a revocation (signed by the revoker). */
export interface RevokePayload {
  v: number;
  accountId: string;
  /** The machine being revoked. */
  revoke: string;
  /** The machine that signs the revocation. */
  by: string;
  byKeyId: string;
  epoch: number;
  revokedAt: string;
}

/** A revocation and its signature. */
export interface SignedRevoke {
  payload: RevokePayload;
  sig: string;
}

/** One entry of the account's record log, in log order. */
export type LogRecord =
  | { kind: 'cert'; cert: SignedCert }
  | { kind: 'revoke'; revocation: SignedRevoke };

/** What a machine pins when it joins (or creates) a circle. */
export interface Pin {
  accountId: string;
  genesisMachineId: string;
  genesisKeyId: string;
  /** Certificates from the genesis down to this machine. */
  chain: SignedCert[];
}

/** A machine the trust evaluation accepted. */
export interface TrustedMachine {
  machineId: string;
  keyId: string;
  signPub: string;
  boxPub: string;
  approvedBy: string;
  approvedAt: string;
  isGenesis: boolean;
}

/** Result of evaluating the record log against a pin. */
export interface TrustResult {
  trusted: Map<string, TrustedMachine>;
  revoked: Set<string>;
  /** Log positions that were not accepted, with a reason code (never a value). */
  ignored: Array<{ index: number; reason: string }>;
  /** True when the log presents a different root than the pin. */
  circleChanged: boolean;
  /** Number of log records examined (a result over zero records is not a pass). */
  examined: number;
}

/** A change to one settings slot, in memory (the value stays wrapped). */
export interface SlotChange {
  slot: string;
  op: 'set' | 'delete';
  value?: SecretString;
  /** For an ApiKeyConfig slot: `source`; absent for global slots. */
  source?: 'global' | 'custom';
  counter: number;
  by: string;
}

/** Stored per slot, next to the keys, never with a value. */
export interface SlotRecord {
  counter: number;
  by: string;
  deleted?: boolean;
}

/** Envelope as it travels (section 4 of the spec). */
export interface Envelope {
  v: number;
  id: string;
  type: 'apply' | 'snapshot' | 'revoke' | 'resync-request';
  accountId: string;
  from: { machineId: string; keyId: string };
  to: { machineId: string; keyId: string };
  seq: number;
  createdAt: string;
  eph: string;
  iv: string;
  ct: string;
  tag: string;
  sig: string;
}
