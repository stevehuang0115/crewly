/**
 * The Cloud side of key sync as this app sees it: the endpoint table of
 * spec section 6 as a typed interface, and the HTTP client for it.
 *
 * Cloud only transports ciphertext and public data; every trust decision is
 * made locally (keysync-trust). The table changes only through the team lead.
 *
 * @module services/keysync/keysync-cloud.client
 */

import { KEYSYNC_CONSTANTS as K } from '../../constants.js';
import type { Envelope, SignedCert, SignedRevoke } from './keysync.types.js';

/** Machine record as Cloud stores it (public data only). */
export interface CloudMachineRecord {
  machineId: string;
  deviceName: string;
  signPub: string;
  boxPub: string;
  keyId: string;
  state: 'pending' | 'trusted' | 'revoked' | 'rejected';
  certificate?: SignedCert;
  /** Every signed revocation of this machine, oldest first (Cloud keeps all, deduped by signature). */
  revocations?: SignedRevoke[];
  /** Position in the account's record log, when Cloud provides one. */
  logSeq?: number;
  createdAt?: string;
  lastSeenAt?: string;
}

/** Body of a machine registration. */
export interface RegisterBody {
  deviceName: string;
  signPub: string;
  boxPub: string;
  keyId: string;
  selfSig: string;
  genesis?: boolean;
}

/** One pending envelope with its cursor. */
export interface CloudEnvelopeItem {
  cursor: string;
  envelope: Envelope;
}

/** An error answer from Cloud: HTTP status and the `code` of the body. */
export class KeysyncCloudError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`keysync cloud ${status} ${code}`);
    this.name = 'KeysyncCloudError';
  }
}

/**
 * Longest device name Cloud keeps (it also cleans control characters). The
 * registration proof signs the CLEANED name, so clean it the same way first.
 *
 * @param name - Device name as the machine reports it
 * @returns The name exactly as Cloud will store and verify it
 */
export function cleanDeviceName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, K.DEVICE_NAME_MAX);
}

const CERT_FIELDS = ['v', 'accountId', 'machineId', 'keyId', 'signPub', 'boxPub', 'approvedBy', 'approverKeyId', 'approvedAt', 'epoch'] as const;
const REVOKE_FIELDS = ['v', 'accountId', 'by', 'byKeyId', 'revoke', 'epoch', 'revokedAt'] as const;

/**
 * A certificate as Cloud wants it: one flat object (the signed fields and
 * `sig`), which already carries the `machineId`, `keyId`, `approvedBy`,
 * `approverKeyId` and `epoch` Cloud checks.
 *
 * @param cert - Local certificate
 * @returns Wire record
 */
export function certToWire(cert: SignedCert): Record<string, unknown> {
  return { ...cert.payload, sig: cert.sig };
}

/**
 * A revocation as Cloud wants it: the signed fields and `sig`, plus the two
 * names Cloud checks (`machineId` = the revoked machine, `revokedBy`). The
 * two extra names are not signed and are dropped again on the way back.
 *
 * @param rev - Local revocation
 * @returns Wire record
 */
export function revocationToWire(rev: SignedRevoke): Record<string, unknown> {
  return { ...rev.payload, machineId: rev.payload.revoke, revokedBy: rev.payload.by, sig: rev.sig };
}

const pick = (w: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> | null => {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (w[f] === undefined) return null;
    out[f] = w[f];
  }
  return out;
};

/**
 * Rebuild a certificate from Cloud's record. Only the signed fields are
 * kept, so anything Cloud adds is ignored; a record that lacks one is dropped
 * (and never trusted).
 *
 * @param w - Wire record
 * @returns Certificate or undefined
 */
export function certFromWire(w: unknown): SignedCert | undefined {
  if (!w || typeof w !== 'object' || typeof (w as Record<string, unknown>).sig !== 'string') return undefined;
  const payload = pick(w as Record<string, unknown>, CERT_FIELDS);
  return payload ? { payload: payload as unknown as SignedCert['payload'], sig: (w as { sig: string }).sig } : undefined;
}

/**
 * Rebuild a revocation from Cloud's record (signed fields only).
 *
 * @param w - Wire record
 * @returns Revocation or undefined
 */
export function revocationFromWire(w: unknown): SignedRevoke | undefined {
  if (!w || typeof w !== 'object' || typeof (w as Record<string, unknown>).sig !== 'string') return undefined;
  const payload = pick(w as Record<string, unknown>, REVOKE_FIELDS);
  return payload ? { payload: payload as unknown as SignedRevoke['payload'], sig: (w as { sig: string }).sig } : undefined;
}

/** The endpoint table (spec section 6). */
export interface KeysyncCloudApi {
  registerMachine(machineId: string, body: RegisterBody): Promise<{ state: CloudMachineRecord['state'] }>;
  listMachines(): Promise<CloudMachineRecord[]>;
  postCertificate(machineId: string, cert: SignedCert): Promise<void>;
  rejectMachine(machineId: string): Promise<void>;
  revokeMachine(machineId: string, revocation: SignedRevoke): Promise<void>;
  postEnvelopes(envelopes: Envelope[]): Promise<void>;
  fetchEnvelopes(after?: string, limit?: number): Promise<CloudEnvelopeItem[]>;
  ackEnvelopes(ids: string[]): Promise<void>;
  deleteAll(): Promise<void>;
}

/** What the HTTP client needs from the Cloud connection. */
export interface CloudConnection {
  getBaseUrl(): string | null;
  getToken(): string | null;
  getDeviceId(): Promise<string>;
  /** Refresh the access token; true when a new one is available. */
  refreshToken(): Promise<boolean>;
}

/**
 * HTTP implementation of {@link KeysyncCloudApi} with the machine's access token.
 */
export class HttpKeysyncCloud implements KeysyncCloudApi {
  /**
   * @param conn - Cloud base URL, token, device id and refresh
   * @param fetchFn - fetch implementation (tests inject one)
   */
  constructor(private readonly conn: CloudConnection, private readonly fetchFn: typeof fetch = fetch) {}

  private async call<T>(method: string, path: string, body?: unknown, retried = false): Promise<T> {
    const base = this.conn.getBaseUrl();
    const token = this.conn.getToken();
    if (!base || !token) throw new KeysyncCloudError(0, 'not_connected');
    const res = await this.fetchFn(`${base.replace(/\/$/, '')}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Device-Id': await this.conn.getDeviceId() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(K.HTTP_TIMEOUT_MS),
    });
    if (res.status === 401 && !retried && (await this.conn.refreshToken())) return this.call<T>(method, path, body, true);
    if (!res.ok) {
      let code = 'error';
      try { code = ((await res.json()) as { code?: string; error?: string }).code ?? 'error'; } catch { /* no body */ }
      throw new KeysyncCloudError(res.status, code);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    if (!text) return undefined as T;
    const parsed = JSON.parse(text) as { data?: T };
    return parsed.data as T; // Cloud answers { success, data }
  }

  async registerMachine(machineId: string, body: RegisterBody): Promise<{ state: CloudMachineRecord['state'] }> {
    const r = await this.call<{ machine: { state: CloudMachineRecord['state'] } }>('PUT', `${K.ENDPOINTS.MACHINES}/${encodeURIComponent(machineId)}`, body);
    return { state: r.machine.state };
  }

  async listMachines(): Promise<CloudMachineRecord[]> {
    const r = await this.call<{ machines: Array<Record<string, unknown>> }>('GET', K.ENDPOINTS.MACHINES);
    return (r?.machines ?? []).map((m) => {
      const { certificate, revocation, revocations, ...rest } = m;
      const cert = certFromWire(certificate);
      // `revocations` is the list; the single `revocation` is kept by Cloud for older clients
      const wire = Array.isArray(revocations) ? revocations : revocation ? [revocation] : [];
      const seen = new Set<string>();
      const revs: SignedRevoke[] = [];
      for (const w of wire) {
        const r = revocationFromWire(w);
        if (r && !seen.has(r.sig)) { seen.add(r.sig); revs.push(r); }
      }
      return { ...rest, ...(cert ? { certificate: cert } : {}), ...(revs.length > 0 ? { revocations: revs } : {}) } as unknown as CloudMachineRecord;
    });
  }

  postCertificate(machineId: string, cert: SignedCert): Promise<void> {
    return this.call('POST', `${K.ENDPOINTS.MACHINES}/${encodeURIComponent(machineId)}/certificate`, { certificate: certToWire(cert) });
  }

  rejectMachine(machineId: string): Promise<void> {
    return this.call('POST', `${K.ENDPOINTS.MACHINES}/${encodeURIComponent(machineId)}/reject`, {});
  }

  revokeMachine(machineId: string, revocation: SignedRevoke): Promise<void> {
    return this.call('POST', `${K.ENDPOINTS.MACHINES}/${encodeURIComponent(machineId)}/revoke`, { revocation: revocationToWire(revocation) });
  }

  postEnvelopes(envelopes: Envelope[]): Promise<void> {
    return this.call('POST', K.ENDPOINTS.ENVELOPES, { envelopes });
  }

  async fetchEnvelopes(after?: string, limit: number = K.MAX_ENVELOPES_PER_CALL): Promise<CloudEnvelopeItem[]> {
    const q = new URLSearchParams({ limit: String(limit), ...(after ? { after } : {}) });
    const r = await this.call<{ envelopes: CloudEnvelopeItem[] }>('GET', `${K.ENDPOINTS.ENVELOPES}?${q}`);
    return r?.envelopes ?? [];
  }

  ackEnvelopes(ids: string[]): Promise<void> {
    return this.call('POST', K.ENDPOINTS.ACK, { ids });
  }

  deleteAll(): Promise<void> {
    return this.call('DELETE', K.ENDPOINTS.ALL);
  }
}
