import { createHash } from 'crypto';
import { computeKeyId, generateMachineKeys, signBytes, registrationText } from './keysync-crypto.js';
import { approveMachine, createGenesis, revokeMachine } from './keysync-trust.js';
import {
  HttpKeysyncCloud, KeysyncCloudError, certFromWire, certToWire, cleanDeviceName, revocationFromWire, revocationToWire, type CloudConnection,
} from './keysync-cloud.client.js';

const conn = (over: Partial<CloudConnection> = {}): CloudConnection => ({
  getBaseUrl: () => 'https://cloud.example/', getToken: () => 'TOKEN-PLACEHOLDER', getDeviceId: async () => 'dev-1', refreshToken: async () => false, ...over,
});
const res = (status: number, body?: unknown): Response =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => (body === undefined ? '' : JSON.stringify(body)) }) as unknown as Response;

describe('HttpKeysyncCloud', () => {
  it('sends the token and device id and builds each path of the endpoint table', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const f = jest.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return res(200, { success: true, data: { machines: [], envelopes: [], machine: { state: 'pending' } } }); });
    const c = new HttpKeysyncCloud(conn(), f as unknown as typeof fetch);
    await c.registerMachine('m 1', { deviceName: 'n', signPub: 's', boxPub: 'b', keyId: 'k', selfSig: 'x' });
    await c.listMachines();
    await c.postCertificate('m1', { payload: {}, sig: 'x' } as never);
    await c.rejectMachine('m1');
    await c.revokeMachine('m1', { payload: {}, sig: 'x' } as never);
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
    const f = jest.fn().mockResolvedValueOnce(res(401, {})).mockResolvedValueOnce(res(200, { success: true, data: { machines: [] } }));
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

  it('reads Cloud\'s { success, data } answers: register state, machines with rebuilt records, envelopes', async () => {
    const G = generateMachineKeys(); const A = generateMachineKeys();
    const signer = { machineId: 'G', keys: G };
    const g = createGenesis('acct', signer, '2026-12-02T06:00:00.000Z');
    const cert = approveMachine('acct', signer, { machineId: 'A', signPub: A.signPub, boxPub: A.boxPub }, 0, '2026-12-02T06:01:00.000Z');
    const answers = [
      res(201, { success: true, data: { machine: { state: 'trusted' }, created: true } }),
      res(200, { success: true, data: { machines: [{ machineId: 'A', deviceName: 'n', signPub: 's', boxPub: 'b', keyId: 'k', state: 'trusted', genesis: false, certificate: { ...certToWire(cert), extra: 'ignored' }, createdAt: 't', lastSeenAt: 't' }] } }),
      res(200, { success: true, data: { envelopes: [{ cursor: 'c1', envelope: { id: 'e1' } }], hasMore: false, waiting: 1 } }),
    ];
    const c = new HttpKeysyncCloud(conn(), (async () => answers.shift()) as unknown as typeof fetch);
    await expect(c.registerMachine('G', { deviceName: 'n', signPub: 's', boxPub: 'b', keyId: 'k', selfSig: 'x' })).resolves.toEqual({ state: 'trusted' });
    const [m] = await c.listMachines();
    expect(m.certificate).toEqual(cert); // exactly the signed fields and sig, nothing Cloud added
    expect(await c.fetchEnvelopes()).toEqual([{ cursor: 'c1', envelope: { id: 'e1' } }]);
    void g;
  });

  it('sends the record shapes Cloud checks: flat certificate with its machine and keys, revocation with machineId and revokedBy', async () => {
    const G = generateMachineKeys(); const A = generateMachineKeys();
    const gs = { machineId: 'G', keys: G };
    const cert = approveMachine('acct', gs, { machineId: 'A', signPub: A.signPub, boxPub: A.boxPub }, 0, '2026-12-02T06:01:00.000Z');
    const rev = revokeMachine('acct', gs, 'A', 1, '2026-12-02T06:02:00.000Z');
    const wc = certToWire(cert);
    expect(wc).toMatchObject({ machineId: 'A', keyId: computeKeyId(A.signPub, A.boxPub), approvedBy: 'G', approverKeyId: computeKeyId(G.signPub, G.boxPub), epoch: 0, sig: cert.sig });
    const wr = revocationToWire(rev);
    expect(wr).toMatchObject({ machineId: 'A', revokedBy: 'G', epoch: 1, sig: rev.sig });
    expect(certFromWire(wc)).toEqual(cert);
    expect(revocationFromWire(wr)).toEqual(rev); // the two Cloud-checked names are not part of the signed record
    expect(certFromWire({ ...wc, epoch: undefined })).toBeUndefined();
    expect(certFromWire('x')).toBeUndefined();
    expect(revocationFromWire({ ...wr, sig: 5 })).toBeUndefined();
  });

  it('matches the Cloud contract for key id and registration proof (independent computation)', () => {
    const k = generateMachineKeys();
    const sha = createHash('sha256').update(Buffer.from(k.signPub, 'base64')).update(Buffer.from(k.boxPub, 'base64')).digest('hex').slice(0, 16);
    expect(computeKeyId(k.signPub, k.boxPub)).toBe(sha);
    expect(registrationText('m1', sha, 'Mac mini')).toBe(`crewly-keysync-register-v1|m1|${sha}|Mac mini`);
    expect(signBytes(k.signPriv, Buffer.from('x'))).toEqual(expect.any(String));
  });

  it('cleans the device name the way Cloud does before it is signed', () => {
    expect(cleanDeviceName('  Mac\u0007 mini\n ')).toBe('Mac  mini');
    expect(cleanDeviceName('x'.repeat(100))).toHaveLength(80);
    expect(cleanDeviceName('\u0001\u0002')).toBe('');
  });

  it('reads every signed revocation of a machine (list, deduped by signature), falls back to the single field, and drops malformed ones', async () => {
    const G = generateMachineKeys(); const A = generateMachineKeys();
    const gs = { machineId: 'G', keys: G };
    const r1 = revokeMachine('acct', gs, 'A', 0, '2026-12-02T06:02:00.000Z');
    const r2 = revokeMachine('acct', { machineId: 'A', keys: A }, 'A', 1, '2026-12-02T06:03:00.000Z');
    const base = { deviceName: 'n', signPub: 's', boxPub: 'b', keyId: 'k', state: 'revoked', genesis: false, createdAt: 't', lastSeenAt: 't' };
    const answers = [res(200, { success: true, data: { machines: [
      { machineId: 'A', ...base, revocation: revocationToWire(r1), revocations: [revocationToWire(r1), revocationToWire(r2), revocationToWire(r1), { sig: 'x' }] },
      { machineId: 'B', ...base, revocation: revocationToWire(r1) },
      { machineId: 'C', ...base },
    ] } })];
    const c = new HttpKeysyncCloud(conn(), (async () => answers.shift()) as unknown as typeof fetch);
    const [a, b, d] = await c.listMachines();
    expect(a.revocations).toEqual([r1, r2]);
    expect(b.revocations).toEqual([r1]);
    expect(d.revocations).toBeUndefined();
  });
});
