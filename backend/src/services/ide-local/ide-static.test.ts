import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import express from 'express';
import request from 'supertest';
import { createIdeStaticMiddleware, ideContentSecurityPolicy, ideFileCandidates, isIdeOwnPath } from './ide-static.js';

describe('ide-static', () => {
  let dir: string;
  const page = '<html><head><script>window.a=1</script><script src="/_next/static/x.js"></script></head><body>IDE home</body></html>';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-static-'));
    fs.mkdirSync(path.join(dir, 'portal/next'), { recursive: true });
    fs.mkdirSync(path.join(dir, '_next/static'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), 'IDE index');
    fs.writeFileSync(path.join(dir, '404.html'), '<html><body>IDE 404</body></html>');
    fs.writeFileSync(path.join(dir, 'portal/next/home.html'), page);
    fs.writeFileSync(path.join(dir, 'portal/next/home.txt'), 'rsc');
    fs.writeFileSync(path.join(dir, '_next/static/x.js'), 'console.log(1)');
    fs.writeFileSync(path.join(dir, 'sw.js'), '// sw');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const app = () => {
    const a = express();
    a.use(createIdeStaticMiddleware(dir));
    a.get('*', (_req, res) => res.send('dashboard'));
    return a;
  };

  describe('ideFileCandidates', () => {
    it('maps a page path to its html file', () => {
      expect(ideFileCandidates('/portal/next/toolbox')).toEqual(['portal/next/toolbox.html', 'portal/next/toolbox/index.html']);
      expect(ideFileCandidates('/portal/next/toolbox/')).toEqual(['portal/next/toolbox.html', 'portal/next/toolbox/index.html']);
    });
    it('keeps a file path as it is', () => {
      expect(ideFileCandidates('/_next/static/chunks/a%20b.js')).toEqual(['_next/static/chunks/a b.js']);
      expect(ideFileCandidates('/portal/next/home.txt')).toEqual(['portal/next/home.txt']);
    });
    it('leaves / to the dashboard and refuses paths out of the folder', () => {
      expect(ideFileCandidates('/')).toEqual([]);
      expect(ideFileCandidates('/index.html')).toEqual([]);
      expect(ideFileCandidates('/portal/../../etc/passwd')).toEqual([]);
      expect(ideFileCandidates('/portal/%2e%2e/secret')).toEqual([]);
      expect(ideFileCandidates('/.env')).toEqual([]);
      expect(ideFileCandidates('/portal/%E0%A4%A')).toEqual([]);
    });
  });

  it('knows the prefixes that are the IDE\'s alone', () => {
    expect(isIdeOwnPath('/portal/next/x')).toBe(true);
    expect(isIdeOwnPath('/_next/static/x.js')).toBe(true);
    expect(isIdeOwnPath('/portals')).toBe(false);
    expect(isIdeOwnPath('/teams')).toBe(false);
  });

  it('sends an address with a language in front to the same page here, query kept', async () => {
    const res = await request(app()).get('/en/portal/next/home?settings=appearance');
    expect(res.status).toBe(302);
    expect(res.headers['location']).toBe('/portal/next/home?settings=appearance');
    expect((await request(app()).get('/zh/portal')).headers['location']).toBe('/portal');
    // Only the IDE's pages: another path that starts the same way is left alone.
    expect((await request(app()).get('/en/portals')).status).not.toBe(302);
  });

  it('sends "the IDE" without a page to its home', async () => {
    for (const url of ['/portal', '/portal/', '/portal/home', '/portal/home/']) {
      const res = await request(app()).get(url);
      expect(res.status).toBe(302);
      expect(res.headers['location']).toBe('/portal/next/home');
    }
    expect((await request(app()).get('/portal/next/home')).status).toBe(200);
  });

  it('passes everything on while there is no IDE, and serves one that arrives later', async () => {
    let current: string | null = null;
    const a = express();
    a.use(createIdeStaticMiddleware(() => current));
    a.get('*', (_req, res) => res.send('dashboard'));
    for (const url of ['/portal/next/home', '/portal', '/portal/home', '/_next/static/x.js', '/teams']) {
      expect((await request(a).get(url)).text).toBe('dashboard');
    }
    current = dir;
    const home = await request(a).get('/portal/next/home');
    expect(home.status).toBe(200);
    expect(home.text).toContain('IDE home');
    expect((await request(a).get('/portal')).status).toBe(302);
    // A newer version in another folder is served without a restart.
    const next = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-static-next-'));
    fs.mkdirSync(path.join(next, 'portal/next'), { recursive: true });
    fs.writeFileSync(path.join(next, 'portal/next/home.html'), '<html><body>IDE home 2</body></html>');
    current = next;
    expect((await request(a).get('/portal/next/home')).text).toContain('IDE home 2');
    fs.rmSync(next, { recursive: true, force: true });
    current = null;
    expect((await request(a).get('/portal/next/home')).text).toBe('dashboard');
  });

  it('lists the hash of each inline script and allows no other inline script or eval', () => {
    const csp = ideContentSecurityPolicy(page);
    expect(csp).toMatch(/script-src 'self' 'sha256-[A-Za-z0-9+/=]+'(;|$)/);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp.split('; ').find((d) => d.startsWith('script-src '))).not.toContain("'unsafe-inline'");
    expect(ideContentSecurityPolicy('<html></html>')).toContain("script-src 'self';");
  });

  it('serves a page with its own policy', async () => {
    const res = await request(app()).get('/portal/next/home');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('IDE home');
    expect(res.headers['content-security-policy']).toBe(ideContentSecurityPolicy(page));
  });

  it('serves build files and other assets', async () => {
    const js = await request(app()).get('/_next/static/x.js');
    expect(js.status).toBe(200);
    expect(js.headers['cache-control']).toContain('immutable');
    expect((await request(app()).get('/portal/next/home.txt')).text).toBe('rsc');
    expect((await request(app()).get('/sw.js')).status).toBe(200);
  });

  it('does not change what / and the dashboard routes serve', async () => {
    expect((await request(app()).get('/')).text).toBe('dashboard');
    expect((await request(app()).get('/index.html')).text).toBe('dashboard');
    expect((await request(app()).get('/teams')).text).toBe('dashboard');
    expect((await request(app()).get('/api/teams')).text).toBe('dashboard');
    expect((await request(app()).get('/cloud-compat/api/cloud/health')).text).toBe('dashboard');
  });

  it('answers 404 under its own prefixes instead of the dashboard', async () => {
    const missingPage = await request(app()).get('/portal/next/nope');
    expect(missingPage.status).toBe(404);
    expect(missingPage.text).toContain('IDE 404');
    const missingFile = await request(app()).get('/_next/static/nope.js');
    expect(missingFile.status).toBe(404);
    expect(missingFile.text).toBe('Not found');
  });

  it('never serves a file outside the folder', async () => {
    const res = await request(app()).get('/portal/..%2f..%2f..%2fetc/passwd');
    expect(res.text).not.toContain('root:');
  });
});
