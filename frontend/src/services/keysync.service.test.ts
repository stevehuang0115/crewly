/**
 * Tests for the key sync API client.
 *
 * @module services/keysync.service.test
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import axios from 'axios';
import { keysyncService, KeysyncApiError } from './keysync.service';

vi.mock('axios');
const mocked = vi.mocked(axios);

describe('keysyncService', () => {
  beforeEach(() => vi.resetAllMocks());

  it('reads status and posts actions with the right bodies', async () => {
    mocked.get.mockResolvedValue({ data: { success: true, data: { state: 'off' } } });
    mocked.post.mockResolvedValue({ data: { success: true, data: { state: 'active' } } });
    expect((await keysyncService.status()).state).toBe('off');
    expect(mocked.get).toHaveBeenCalledWith('/api/keysync/status');
    await keysyncService.approve('B', 'AAAA-BBBB-CCCC-DDDD');
    expect(mocked.post).toHaveBeenLastCalledWith('/api/keysync/approve', { machineId: 'B', fingerprint: 'AAAA-BBBB-CCCC-DDDD' });
    await keysyncService.reject('B');
    expect(mocked.post).toHaveBeenLastCalledWith('/api/keysync/reject', { machineId: 'B' });
    await keysyncService.revoke('B');
    expect(mocked.post).toHaveBeenLastCalledWith('/api/keysync/revoke', { machineId: 'B' });
    await keysyncService.enable();
    await keysyncService.sync();
    await keysyncService.leave();
    expect(mocked.post.mock.calls.map((c) => c[0])).toEqual(['/api/keysync/approve', '/api/keysync/reject', '/api/keysync/revoke', '/api/keysync/enable', '/api/keysync/sync', '/api/keysync/leave']);
  });

  it('keeps the HTTP status on errors (409 = not signed in to Cloud)', async () => {
    mocked.get.mockRejectedValue({ response: { status: 409, data: { error: 'Sign in to Crewly Cloud first' } } });
    await expect(keysyncService.status()).rejects.toMatchObject({ status: 409, message: 'Sign in to Crewly Cloud first' });
    mocked.post.mockResolvedValue({ data: { success: false, error: 'nope' } });
    await expect(keysyncService.sync()).rejects.toBeInstanceOf(KeysyncApiError);
  });
});
