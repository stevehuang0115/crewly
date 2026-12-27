import express from 'express';
import request from 'supertest';
import { addCloudCompatStubs, CLOUD_COMPAT_STUBS, CLOUD_ONLY_AREAS } from './cloud-compat.stubs.js';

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

  it('answers the account lists and the shell-wide app list with what the IDE reads', async () => {
    const links = await request(app).get('/cloud-compat/api/cloud/links').set('Authorization', 'Bearer ok');
    expect(links.body.data).toEqual({ links: [] });
    // Slack and Google are answered from this computer's own state (cloud-compat.connections.routes)
    expect(CLOUD_COMPAT_STUBS.some((s) => s.path.includes('/slack/') || s.path.includes('/google/'))).toBe(false);
    const apps = await request(app).get('/cloud-compat/api/apps/v1/portal/apps').set('Authorization', 'Bearer ok');
    expect(Array.isArray(apps.body.data.apps)).toBe(true);
  });

  it('says in words that meetings run on Crewly Cloud', async () => {
    for (const call of [request(app).post('/cloud-compat/api/cloud/talk/session').send({}), request(app).get('/cloud-compat/api/cloud/talk/session/quota'), request(app).get('/cloud-compat/api/cloud/talk/teleprompter')]) {
      const res = await call;
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('not_available_locally');
      expect(res.body.error).toBe(CLOUD_ONLY_AREAS[0].message);
      expect(res.body.error).toContain('crewlyai.com');
    }
  });

  it('has no path twice', () => {
    const paths = CLOUD_COMPAT_STUBS.map((s) => s.path);
    expect(new Set(paths).size).toBe(paths.length);
  });
});
