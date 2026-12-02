import { HttpKeysyncCloud, KeysyncCloudError, type CloudConnection } from './keysync-cloud.client.js';

const conn = (over: Partial<CloudConnection> = {}): CloudConnection => ({
  getBaseUrl: () => 'https://cloud.example/', getToken: () => 'TOKEN-PLACEHOLDER', getDeviceId: async () => 'dev-1', refreshToken: async () => false, ...over,
});
const res = (status: number, body?: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => (body === undefined ? '' : JSON.stringify(body)) }) as unknown as Response;

describe('HttpKeysyncCloud', () => {
  it('sends the token and device id and builds each path of the endpoint table', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const f = jest.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return res(200, { machines: [], envelopes: [], state: 'pending' }); });
    const c = new HttpKeysyncCloud(conn(), f as unknown as typeof fetch);
    await c.registerMachine('m 1', { deviceName: 'n', signPub: 's', boxPub: 'b', keyId: 'k', selfSig: 'x' });
    await c.listMachines();
    await c.postCertificate('m1', {} as never);
    await c.rejectMachine('m1');
    await c.revokeMachine('m1', {} as never);
    await c.postEnvelopes([]);
    await c.fetchEnvelopes('cur', 10);
    await c.ackEnvelopes(['a']);
    await c.deleteAll();
    expect(calls.map((x) => `${x.init.method} ${x.url.replace('https://cloud.example', '')}`)).toEqual([
      'PUT /api/cloud/keysync/machines/m%201',
      'GET /api/cloud/keysync/machines',
      'POST /api/cloud/keysync/machines/m1/certificate',
      'POST /api/cloud/keysync/machines/m1/reject',
      'POST /api/cloud/keysync/machines/m1/revoke',
      'POST /api/cloud/keysync/envelopes',
      'GET /api/cloud/keysync/envelopes?limit=10&after=cur',
      'POST /api/cloud/keysync/envelopes/ack',
      'DELETE /api/cloud/keysync',
    ]);
    expect(calls.every((x) => (x.init.headers as Record<string, string>).Authorization === 'Bearer TOKEN-PLACEHOLDER')).toBe(true);
    expect((calls[0].init.headers as Record<string, string>)['X-Device-Id']).toBe('dev-1');
  });

  it('refreshes once on 401 and retries', async () => {
    let token = 'old';
    const f = jest.fn().mockResolvedValueOnce(res(401, {})).mockResolvedValueOnce(res(200, { machines: [] }));
    const c = new HttpKeysyncCloud(conn({ getToken: () => token, refreshToken: async () => { token = 'new'; return true; } }), f as unknown as typeof fetch);
    await expect(c.listMachines()).resolves.toEqual([]);
    expect(f).toHaveBeenCalledTimes(2);
    expect((f.mock.calls[1][1].headers as Record<string, string>).Authorization).toBe('Bearer new');
  });

  it('does not loop when the refresh does not help', async () => {
    const f = jest.fn().mockResolvedValue(res(401, { code: 'expired' }));
    const c = new HttpKeysyncCloud(conn({ refreshToken: async () => true }), f as unknown as typeof fetch);
    await expect(c.listMachines()).rejects.toMatchObject({ status: 401, code: 'expired' });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('turns an error answer into a KeysyncCloudError with the body code', async () => {
    const c = new HttpKeysyncCloud(conn(), (async () => res(409, { code: 'key_mismatch' })) as unknown as typeof fetch);
    const err = await c.registerMachine('m', { deviceName: 'n', signPub: 's', boxPub: 'b', keyId: 'k', selfSig: 'x' }).catch((e) => e);
    expect(err).toBeInstanceOf(KeysyncCloudError);
    expect(err).toMatchObject({ status: 409, code: 'key_mismatch' });
  });

  it('fails clearly when not connected', async () => {
    const c = new HttpKeysyncCloud(conn({ getToken: () => null }), jest.fn() as unknown as typeof fetch);
    await expect(c.listMachines()).rejects.toMatchObject({ code: 'not_connected' });
  });
});
