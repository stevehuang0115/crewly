import express from 'express';
import request from 'supertest';
import { appsRoutes } from './cloud-compat.apps.routes.js';
import { addCloudCompatStubs } from './cloud-compat.stubs.js';
import type { AppsCloudClient } from '../../services/apps/apps-cloud.client.js';

type Fake = { isAvailable: jest.Mock; request: jest.Mock; download: jest.Mock };

function appWith(client: Fake | null): express.Express {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  const auth: express.RequestHandler = (req, res, next) => {
    if (req.headers.authorization === 'Bearer ok') next();
    else res.status(401).json({ success: false, code: 'unauthenticated' });
  };
  appsRoutes(() => client as unknown as AppsCloudClient | null)(router, auth);
  addCloudCompatStubs(router, auth);
  app.use('/cloud-compat', router);
  return app;
}

const fake = (): Fake => ({ isAvailable: jest.fn(() => true), request: jest.fn(), download: jest.fn() });

describe('cloud-compat apps routes', () => {
  it('answers the owner\'s apps from Crewly Cloud, asked as the owner', async () => {
    const c = fake();
    c.request.mockResolvedValue({ apps: [{ appId: 'abc123', name: 'Orders' }] });
    const res = await request(appWith(c)).get('/cloud-compat/api/apps/v1/portal/apps').set('Authorization', 'Bearer ok');
    expect(res.body).toEqual({ success: true, data: { apps: [{ appId: 'abc123', name: 'Orders' }] } });
    expect(c.request).toHaveBeenCalledWith('GET', '/portal/apps', { asOwner: true });
  });

  it('needs the local session', async () => {
    const c = fake();
    const res = await request(appWith(c)).get('/cloud-compat/api/apps/v1/portal/apps');
    expect(res.status).toBe(401);
    expect(c.request).not.toHaveBeenCalled();
  });

  it.each([
    ['not signed in to Crewly Cloud', (c: Fake) => c.isAvailable.mockReturnValue(false)],
    ['the Cloud does not answer', (c: Fake) => c.request.mockRejectedValue(new Error('network'))],
  ])('shows an empty list when %s', async (_name, arrange) => {
    const c = fake();
    arrange(c);
    for (const path of ['/portal/apps', '/portal/apps/usage']) {
      const res = await request(appWith(c)).get(`/cloud-compat/api/apps/v1${path}`).set('Authorization', 'Bearer ok');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, data: { apps: [] } });
    }
  });

  it('shows an empty list before the client exists', async () => {
    const res = await request(appWith(null)).get('/cloud-compat/api/apps/v1/portal/apps').set('Authorization', 'Bearer ok');
    expect(res.body).toEqual({ success: true, data: { apps: [] } });
  });

  it('passes an app\'s thumbnail on, and only an image', async () => {
    const c = fake();
    c.download.mockResolvedValueOnce({ data: Buffer.from([1, 2, 3]), contentType: 'image/png', headers: new Headers() });
    const ok = await request(appWith(c)).get('/cloud-compat/api/apps/v1/portal/apps/abc123/thumbnail?v=1').set('Authorization', 'Bearer ok');
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect(c.download).toHaveBeenCalledWith('/portal/apps/abc123/thumbnail', expect.objectContaining({ asOwner: true }));
    c.download.mockResolvedValueOnce({ data: Buffer.from('<html>'), contentType: 'text/html', headers: new Headers() });
    const html = await request(appWith(c)).get('/cloud-compat/api/apps/v1/portal/apps/abc123/thumbnail').set('Authorization', 'Bearer ok');
    expect(html.status).toBe(404);
    const bad = await request(appWith(c)).get('/cloud-compat/api/apps/v1/portal/apps/Not..Ok/thumbnail').set('Authorization', 'Bearer ok');
    expect(bad.status).toBe(404);
    expect(c.download).toHaveBeenCalledTimes(2);
  });

  it('marks an app seen', async () => {
    const c = fake();
    c.request.mockResolvedValue({ seen: true });
    const res = await request(appWith(c)).post('/cloud-compat/api/apps/v1/portal/apps/abc123/seen').set('Authorization', 'Bearer ok').send({});
    expect(res.body).toEqual({ success: true, data: { seen: true } });
    expect(c.request).toHaveBeenCalledWith('POST', '/portal/apps/abc123/seen', { asOwner: true, body: {} });
  });
});
