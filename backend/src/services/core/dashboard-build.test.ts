/**
 * Tests for the served-dashboard-build stamp (#1010 review).
 */

import * as fs from 'fs';
import { createHash } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import express from 'express';
import request from 'supertest';
import { dashboardBuildHeader, dashboardBuildMessage, dashboardPageFor, inlineScriptHashes, landingRedirect, loadDashboardEntry, loadInlineScriptHashes, parseDashboardEntry } from './dashboard-build.js';

const BUILT = '<!doctype html><head><script type="module" crossorigin src="/assets/index-b91a9801.js"></script><link rel="stylesheet" href="/assets/index-1.css"></head>';

describe('dashboard build', () => {
  it('hashes each inline script body exactly as served, skipping src and empty tags', () => {
    const html = [
      '<!doctype html><head>',
      "<script>(function(){document.documentElement.dataset.theme='dark'})()</script>",
      '<script type="module" crossorigin src="/assets/index-b91a9801.js"></script>',
      '<script></script>',
      '<script type="application/ld+json">{"a":1}</script>',
      '</head>',
    ].join('\n');
    const want = (body: string) => `'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`;
    expect(inlineScriptHashes(html)).toEqual([
      want("(function(){document.documentElement.dataset.theme='dark'})()"),
      want('{"a":1}'),
    ]);
    expect(inlineScriptHashes('<html><script src="/a.js"></script></html>')).toEqual([]);
  });

  it('the page carries the name in use in its title and is otherwise sent as built', () => {
    const html = '<html><head><title>Crewly AI Studio</title><script>boot()</script></head><body>Crewly</body></html>';
    expect(dashboardPageFor(html, 'Crewly')).toBe(html);
    const renamed = dashboardPageFor(html, 'ForOne OS');
    expect(renamed).toContain('<title>ForOne OS</title>');
    expect(renamed.replace('<title>ForOne OS</title>', '<title>Crewly AI Studio</title>')).toBe(html);
    expect(inlineScriptHashes(renamed)).toEqual(inlineScriptHashes(html));
  });

  it("under the new name this computer's address opens the new screens, with the classic dashboard one click away", () => {
    const at = (over: Partial<Parameters<typeof landingRedirect>[0]>) => landingRedirect({ name: 'ForOne OS', ideUrl: '/portal/next/home', query: {}, referer: undefined, ...over });
    expect(at({})).toBe('/portal/next/home');
    // The first name keeps its front door.
    expect(at({ name: 'Crewly' })).toBeNull();
    // No new screens on this computer: the classic dashboard.
    expect(at({ ideUrl: null })).toBeNull();
    // Asked for, or coming from the new screens' own link.
    expect(at({ query: { classic: '1' } })).toBeNull();
    expect(at({ referer: 'http://localhost:8787/portal/next/home' })).toBeNull();
    expect(at({ referer: 'https://example.com/portal/next/home' })).toBeNull();
    expect(at({ referer: 'http://localhost:8787/teams' })).toBe('/portal/next/home');
    expect(at({ referer: 'not an address' })).toBe('/portal/next/home');
    // Never another site.
    for (const ideUrl of ['//evil.example', 'https://evil.example', '/\\evil.example']) expect(at({ ideUrl })).toBeNull();
  });

  it('reads the inline hashes from disk, [] when there is no build', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-csp-'));
    const file = path.join(dir, 'index.html');
    fs.writeFileSync(file, '<script>var a=1</script><script type="module" src="/assets/index-1.js"></script>');
    expect(loadInlineScriptHashes(file)).toEqual([`'sha256-${createHash('sha256').update('var a=1', 'utf8').digest('base64')}'`]);
    expect(loadInlineScriptHashes(path.join(dir, 'missing.html'))).toEqual([]);
  });

  it('parses the hashed entry script of a built index.html', () => {
    expect(parseDashboardEntry(BUILT)).toBe('/assets/index-b91a9801.js');
    expect(parseDashboardEntry('<script type="module" src="/src/main.tsx"></script>')).toBeNull();
    expect(parseDashboardEntry('<script src="/assets/legacy.js"></script>')).toBeNull();
    expect(parseDashboardEntry('')).toBeNull();
  });

  it('reads it from disk, null when there is no build', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-build-'));
    const file = path.join(dir, 'index.html');
    fs.writeFileSync(file, BUILT);
    expect(loadDashboardEntry(file)).toBe('/assets/index-b91a9801.js');
    expect(loadDashboardEntry(path.join(dir, 'missing.html'))).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('stamps responses with the served build', async () => {
    const app = express();
    app.use(dashboardBuildHeader('/assets/index-b91a9801.js'));
    app.get('/x', (_req, res) => res.json({}));
    expect((await request(app).get('/x')).headers['x-crewly-dashboard-build']).toBe('/assets/index-b91a9801.js');
    const none = express();
    none.use(dashboardBuildHeader(null));
    none.get('/x', (_req, res) => res.json({}));
    expect((await request(none).get('/x')).headers['x-crewly-dashboard-build']).toBeUndefined();
  });

  it('builds the socket message', () => {
    expect(dashboardBuildMessage('/assets/a.js')).toMatchObject({ type: 'dashboard_build', payload: { entry: '/assets/a.js' } });
  });
});
