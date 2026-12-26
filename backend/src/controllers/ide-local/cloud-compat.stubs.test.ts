import express from 'express';
import request from 'supertest';
import { addCloudCompatStubs, CLOUD_COMPAT_STUBS } from './cloud-compat.stubs.js';

describe('cloud-compat stubs', () => {
  const app = express();
  const router = express.Router();
  addCloudCompatStubs(router, (req, res, next) => {
    if (req.headers.authorization === 'Bearer ok') next();
    else res.status(401).json({ success: false, code: 'unauthenticated' });
  });
  app.use('/cloud-compat', router);

  it.each(CLOUD_COMPAT_STUBS.map((s) => [s.path, s] as const))('GET %s answers its empty shape', async (path, stub) => {
    const res = await request(app).get(`/cloud-compat${path}`).set('Authorization', 'Bearer ok');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toEqual({ success: true, data: stub.data });
    const anonymous = await request(app).get(`/cloud-compat${path}`);
    expect(anonymous.status).toBe(stub.open ? 200 : 401);
  });

  it('answers the instances companion and the shell-wide app list with what the IDE reads', async () => {
    const agents = await request(app).get('/cloud-compat/api/cloud/slack/agents').set('Authorization', 'Bearer ok');
    expect(agents.body.data).toEqual([]);
    const apps = await request(app).get('/cloud-compat/api/apps/v1/portal/apps').set('Authorization', 'Bearer ok');
    expect(Array.isArray(apps.body.data.apps)).toBe(true);
  });

  it('has no path twice', () => {
    const paths = CLOUD_COMPAT_STUBS.map((s) => s.path);
    expect(new Set(paths).size).toBe(paths.length);
  });
});
