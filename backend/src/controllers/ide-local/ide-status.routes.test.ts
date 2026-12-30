import express from 'express';
import request from 'supertest';
import { createIdeStatusRouter, type IdeStatusSource } from './ide-status.routes.js';

describe('GET /api/ide/status', () => {
  let source: IdeStatusSource | null;
  const app = express();
  app.use('/api', createIdeStatusRouter(() => source));

  it('says where the IDE opens when there is one', async () => {
    source = { status: () => ({ available: true, version: '1.0.413', url: '/portal/next/home', arriving: false }) };
    const res = await request(app).get('/api/ide/status');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ available: true, version: '1.0.413', url: '/portal/next/home', arriving: false });
  });

  it('says there is none on an install without one, and when it cannot be worked out', async () => {
    source = null;
    expect((await request(app).get('/api/ide/status')).body).toEqual({ available: false, version: null, url: null, arriving: false });
    source = {
      status: () => {
        throw new Error('disk');
      },
    };
    const res = await request(app).get('/api/ide/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, version: null, url: null, arriving: false });
  });
});
