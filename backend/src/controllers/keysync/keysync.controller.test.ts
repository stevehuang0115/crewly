import express from 'express';
import request from 'supertest';
import { KeysyncCloudError } from '../../services/keysync/keysync-cloud.client.js';
import type { KeysyncService } from '../../services/keysync/keysync.service.js';
import { createKeysyncRouter } from './keysync.routes.js';

const status = { state: 'active', machines: [], updatesMissing: false, replacedCount: 0 };
const svc = {
  status: jest.fn(async () => status), enable: jest.fn(async () => status), sync: jest.fn(async () => status),
  approve: jest.fn(async () => status), listReplaced: jest.fn(async () => [{ id: 'a@t', provider: 'openai', scope: 'global', replacedAt: 't', expiresAt: 'u' }]), restoreReplaced: jest.fn(async () => 1), reject: jest.fn(async () => status), revoke: jest.fn(async () => status), leave: jest.fn(async () => undefined),
};
const setEnabled = jest.fn(async () => undefined);
let current: unknown = svc;

const app = (): express.Express => {
  const a = express();
  a.use(express.json());
  a.use('/api/keysync', createKeysyncRouter({ getService: async () => current as KeysyncService | null, setEnabled }));
  return a;
};

describe('keysync routes', () => {
  beforeEach(() => { jest.clearAllMocks(); current = svc; });

  it('GET /status returns the status', async () => {
    const r = await request(app()).get('/api/keysync/status');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ success: true, data: status });
  });

  it('answers 409 with a plain next step when not signed in to Cloud', async () => {
    current = null;
    const r = await request(app()).get('/api/keysync/status');
    expect(r.status).toBe(409);
    expect(r.body.error).toContain('crewly cloud login');
  });

  it('enable turns the flag on; leave turns it off', async () => {
    await request(app()).post('/api/keysync/enable').expect(200);
    expect(setEnabled).toHaveBeenLastCalledWith(true);
    await request(app()).post('/api/keysync/leave').expect(200);
    expect(setEnabled).toHaveBeenLastCalledWith(false);
  });

  it('approve needs a machine id and the fingerprint read on the other screen', async () => {
    await request(app()).post('/api/keysync/approve').send({ machineId: 'B' }).expect(400);
    await request(app()).post('/api/keysync/approve').send({ fingerprint: 'AAAA' }).expect(400);
    await request(app()).post('/api/keysync/approve').send({ machineId: '../x', fingerprint: 'AAAA' }).expect(400);
    expect(svc.approve).not.toHaveBeenCalled();
    await request(app()).post('/api/keysync/approve').send({ machineId: 'B', fingerprint: 'AAAA-BBBB-CCCC-DDDD' }).expect(200);
    expect(svc.approve).toHaveBeenCalledWith('B', 'AAAA-BBBB-CCCC-DDDD');
  });

  it('reject and revoke need a machine id', async () => {
    await request(app()).post('/api/keysync/reject').send({}).expect(400);
    await request(app()).post('/api/keysync/revoke').send({ machineId: 'B' }).expect(200);
    expect(svc.revoke).toHaveBeenCalledWith('B');
  });

  it('lists replaced values (no values) and restores by id; ids are validated', async () => {
    const list = await request(app()).get('/api/keysync/replaced');
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([{ id: 'a@t', provider: 'openai', scope: 'global', replacedAt: 't', expiresAt: 'u' }]);
    await request(app()).post('/api/keysync/restore-replaced').send({}).expect(400);
    await request(app()).post('/api/keysync/restore-replaced').send({ ids: [] }).expect(400);
    await request(app()).post('/api/keysync/restore-replaced').send({ ids: [5] }).expect(400);
    expect(svc.restoreReplaced).not.toHaveBeenCalled();
    const ok = await request(app()).post('/api/keysync/restore-replaced').send({ ids: ['a@t'] });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({ restored: 1 });
    expect(svc.restoreReplaced).toHaveBeenCalledWith(['a@t']);
  });

  it('a Cloud refusal is a 502 with the status and code, a keysync rule is a 400', async () => {
    svc.sync.mockRejectedValueOnce(new KeysyncCloudError(409, 'key_mismatch'));
    const a = await request(app()).post('/api/keysync/sync');
    expect(a.status).toBe(502);
    expect(a.body.error).toContain('409 key_mismatch');
    svc.approve.mockRejectedValueOnce(new Error('keysync: fingerprint does not match; reject this machine'));
    const b = await request(app()).post('/api/keysync/approve').send({ machineId: 'B', fingerprint: 'X' });
    expect(b.status).toBe(400);
    svc.sync.mockRejectedValueOnce(new Error('disk full'));
    expect((await request(app()).post('/api/keysync/sync')).status).toBe(500);
  });
});
