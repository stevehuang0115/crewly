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
  revocation?: SignedRevoke;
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
    return (text ? JSON.parse(text) : undefined) as T;
  }

  registerMachine(machineId: string, body: RegisterBody): Promise<{ state: CloudMachineRecord['state'] }> {
    return this.call('PUT', `${K.ENDPOINTS.MACHINES}/${encodeURIComponent(machineId)}`, body);
  }

  async listMachines(): Promise<CloudMachineRecord[]> {
    const r = await this.call<{ machines: CloudMachineRecord[] }>('GET', K.ENDPOINTS.MACHINES);
    return r?.machines ?? [];
  }

  postCertificate(machineId: string, cert: SignedCert): Promise<void> {
    return this.call('POST', `${K.ENDPOINTS.MACHINES}/${encodeURIComponent(machineId)}/certificate`, { certificate: cert });
  }

  rejectMachine(machineId: string): Promise<void> {
    return this.call('POST', `${K.ENDPOINTS.MACHINES}/${encodeURIComponent(machineId)}/reject`, {});
  }

  revokeMachine(machineId: string, revocation: SignedRevoke): Promise<void> {
    return this.call('POST', `${K.ENDPOINTS.MACHINES}/${encodeURIComponent(machineId)}/revoke`, { revocation });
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
