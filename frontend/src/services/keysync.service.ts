/**
 * Key sync service: API client for `/api/keysync/*` (Settings -> API keys).
 * Responses carry machine names, fingerprints, states and times, never values.
 *
 * @module services/keysync.service
 */

import axios from 'axios';

const BASE = '/api/keysync';

/** One machine of the account as the status shows it. */
export interface KeysyncMachine {
  machineId: string;
  deviceName: string;
  state: 'this-machine' | 'trusted' | 'pending' | 'revoked';
  fingerprint: string;
  lastSeenAt?: string;
  isGenesis: boolean;
}

/** What the card renders from. */
export interface KeysyncStatus {
  state: 'off' | 'waiting' | 'active' | 'circle-changed' | 'revoked';
  fingerprint?: string;
  machines: KeysyncMachine[];
  lastSyncAt?: string;
  lastError?: string;
  updatesMissing: boolean;
  replacedCount: number;
  lastUpdatedFrom?: { deviceName: string; at: string };
  approvedByRemoved: string[];
  circleHint: 'none' | 'started-elsewhere';
}

/** Error with the HTTP status so the card can tell "not signed in to Cloud" (409) apart. */
export class KeysyncApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'KeysyncApiError';
  }
}

async function call(method: 'get' | 'post', path: string, body?: unknown): Promise<KeysyncStatus> {
  try {
    const res = method === 'get' ? await axios.get(`${BASE}${path}`) : await axios.post(`${BASE}${path}`, body ?? {});
    if (!res.data?.success) throw new KeysyncApiError(res.data?.error || 'Key sync failed');
    return res.data.data as KeysyncStatus;
  } catch (err) {
    if (err instanceof KeysyncApiError) throw err;
    const e = err as { response?: { status?: number; data?: { error?: string } }; message?: string };
    throw new KeysyncApiError(e.response?.data?.error || e.message || 'Key sync failed', e.response?.status);
  }
}

export const keysyncService = {
  /** @returns The current status */
  status: () => call('get', '/status'),
  /** Turn key sync on for this machine. */
  enable: () => call('post', '/enable'),
  /** Poll now. */
  sync: () => call('post', '/sync'),
  /** Approve a waiting machine; the server compares the fingerprint again. */
  approve: (machineId: string, fingerprint: string) => call('post', '/approve', { machineId, fingerprint }),
  /** Reject a waiting machine. */
  reject: (machineId: string) => call('post', '/reject', { machineId }),
  /** Remove a machine. */
  revoke: (machineId: string) => call('post', '/revoke', { machineId }),
  /** Turn key sync off on this machine. */
  leave: () => call('post', '/leave'),
};
