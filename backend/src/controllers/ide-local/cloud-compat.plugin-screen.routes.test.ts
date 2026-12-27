import express from 'express';
import request from 'supertest';
import { AppsCloudError } from '../../services/apps/apps-cloud.client.js';
import { PluginScreenError, type PluginScreenLocalService } from '../../services/ide-local/plugin-screen-local.service.js';
import { pluginScreenRoutes, screenShellHtml } from './cloud-compat.plugin-screen.routes.js';

const APP = 'abcdefghjk';
const KEY = 'k'.repeat(32);

describe('cloud-compat plugin screen routes', () => {
  const session = { appId: APP, title: 'Work <Queue>' };
  const svc = {
    openScreen: jest.fn(),
    session: jest.fn(),
    file: jest.fn(),
    asset: jest.fn(),
    list: jest.fn(),
    get: jest.fn(),
    write: jest.fn(),
    changes: jest.fn(),
  };
  let up = true;
  const app = express();
  app.use(express.json());
  const router = express.Router();
  pluginScreenRoutes(() => (up ? (svc as unknown as PluginScreenLocalService) : null))(router, (req, res, next) => {
    if (req.headers.authorization === 'Bearer ok') next();
    else res.status(401).json({ success: false, code: 'unauthenticated' });
  });
  app.use('/cloud-compat', router);
  const base = `/cloud-compat/plugin-screen/${APP}/${KEY}`;

  beforeEach(() => {
    up = true;
    for (const f of Object.values(svc)) f.mockReset();
    svc.session.mockImplementation((appId: string, key: string) => {
      if (appId !== APP || key !== KEY) throw new PluginScreenError(404, 'not_found', 'This screen is no longer open. Open the plugin again.');
      return session;
    });
    svc.asset.mockResolvedValue(Buffer.from('/* js */'));
  });

  it('opens a screen for the IDE\'s session only and answers an address on this backend', async () => {
    svc.openScreen.mockResolvedValue({ key: KEY, expiresAt: '2026-12-27T00:00:00.000Z' });
    expect((await request(app).post('/cloud-compat/api/apps/v1/login-tickets').send({ appId: APP })).status).toBe(401);
    const res = await request(app).post('/cloud-compat/api/apps/v1/login-tickets').set('Authorization', 'Bearer ok').set('Host', 'localhost:8787').send({ appId: APP });
    expect(res.body).toEqual({ success: true, data: { url: `http://localhost:8787${base}/`, expiresAt: '2026-12-27T00:00:00.000Z' } });
    svc.openScreen.mockRejectedValue(new PluginScreenError(404, 'not_found', 'No plugin on this computer has that screen.'));
    const none = await request(app).post('/cloud-compat/api/apps/v1/login-tickets').set('Authorization', 'Bearer ok').send({ appId: 'zzzzzzzzzz' });
    expect(none.status).toBe(404);
    expect(none.body.code).toBe('not_found');
  });

  it('serves the page around the screen with its own rules', async () => {
    const res = await request(app).get(`${base}/`).set('Host', 'localhost:8787');
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toContain('frame-ancestors http://localhost:8787');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('sandbox="allow-scripts"');
    expect(res.text).toContain('<title>Work &#60;Queue&#62;</title>');
    expect((await request(app).get(`/cloud-compat/plugin-screen/${APP}/wrongkey/`)).status).toBe(404);
    expect(screenShellHtml('x')).toContain('src="../../_shell.js"');
    const js = await request(app).get('/cloud-compat/plugin-screen/_shell.js');
    expect(js.headers['content-type']).toContain('text/javascript');
  });

  it('serves the screen\'s files sandboxed, and Crewly\'s script beside them', async () => {
    svc.file.mockResolvedValue({ data: Buffer.from('<p>hi</p>'), contentType: 'text/html' });
    const res = await request(app).get(`${base}/content/`).set('Host', 'localhost:8787');
    expect(svc.file).toHaveBeenCalledWith(session, '');
    expect(res.headers['content-security-policy']).toMatch(/^sandbox allow-scripts; default-src 'none'/);
    expect(res.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(res.text).toBe('<p>hi</p>');
    await request(app).get(`${base}/content/img/a.svg`);
    expect(svc.file).toHaveBeenLastCalledWith(session, 'img/a.svg');
    const sdk = await request(app).get(`${base}/content/_crewly/sdk.js`);
    expect(sdk.text).toBe('/* js */');
    expect(svc.asset).toHaveBeenLastCalledWith('sdk.js');
    svc.file.mockRejectedValue(new PluginScreenError(404, 'not_found', 'No such file.'));
    expect((await request(app).get(`${base}/content/nope.js`)).status).toBe(404);
  });

  it('answers app data to the page only', async () => {
    svc.list.mockResolvedValue({ docs: [{ id: 'a1' }] });
    svc.write.mockResolvedValue({ id: 'a1', rev: 2 });
    svc.changes.mockResolvedValue({ changes: [], seq: 3 });
    expect((await request(app).get(`${base}/data/items`)).status).toBe(403);
    expect((await request(app).get(`${base}/data/items`).set('X-Crewly-Screen', '1').set('Origin', 'https://evil.example')).status).toBe(403);
    expect(svc.list).not.toHaveBeenCalled();
    const page = (r: request.Test): request.Test => r.set('X-Crewly-Screen', '1');
    expect((await page(request(app).get(`${base}/data/items?limit=200`))).body).toEqual({ success: true, data: { docs: [{ id: 'a1' }] } });
    expect(svc.list).toHaveBeenCalledWith(session, 'items', { limit: '200', after: undefined });
    await page(request(app).patch(`${base}/data/items/a1`)).send({ data: { answer: 'x' }, ifRev: 1 });
    expect(svc.write).toHaveBeenLastCalledWith(session, 'PATCH', 'items', 'a1', { data: { answer: 'x' }, ifRev: 1 });
    await page(request(app).post(`${base}/data/items`)).send({ data: {} });
    expect(svc.write).toHaveBeenLastCalledWith(session, 'POST', 'items', undefined, { data: {} });
    await page(request(app).delete(`${base}/data/items/a1`));
    expect(svc.write).toHaveBeenLastCalledWith(session, 'DELETE', 'items', 'a1', expect.anything());
    expect((await page(request(app).get(`${base}/changes?since=2`))).body.data).toEqual({ changes: [], seq: 3 });
    expect((await page(request(app).get(`/cloud-compat/plugin-screen/${APP}/wrongkey/data/items`))).status).toBe(404);
  });

  it('passes on why the Apps service refused, and says so before plugins are up', async () => {
    svc.list.mockRejectedValue(new AppsCloudError(409, 'not_logged_in', 'This machine is not signed in to Crewly Cloud. Run `crewly cloud login`.'));
    const res = await request(app).get(`${base}/data/items`).set('X-Crewly-Screen', '1');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ success: false, code: 'not_logged_in', error: 'This machine is not signed in to Crewly Cloud. Run `crewly cloud login`.' });
    up = false;
    expect((await request(app).get(`${base}/`)).status).toBe(503);
  });
});
