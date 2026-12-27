import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { create as tarCreate } from 'tar';
import {
  IdeBundleService,
  assertSafeIdeTarball,
  compareVersions,
  ideUpdateEnabled,
  isAllowedBundleUrl,
  parseIdeManifest,
  type IdeFetch,
} from './ide-bundle.service.js';

const MANIFEST_URL = 'https://crewlyai.com/ide/manifest.json';
const SHA = 'a'.repeat(64);
const valid = { name: 'crewly-ide', version: '1.0.413', file: 'crewly-ide-1.0.413.tgz', sha256: SHA, size: 1234, minCrewly: '1.48.89' };

/** A 512-byte tar header for one entry. */
function tarHeader(name: string, type: string, size = 0, linkname = ''): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write(linkname, 157, 100, 'utf8');
  h.write('ustar\0' + '00', 257);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

/** An uncompressed tarball of hand-made entries (tar reads it the same). */
function rawTar(entries: Array<{ name: string; type?: string; body?: string; linkname?: string }>): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const body = Buffer.from(e.body ?? '');
    parts.push(tarHeader(e.name, e.type ?? '0', body.length, e.linkname));
    if (body.length) parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

describe('compareVersions', () => {
  it('orders dotted numbers by number, not by text', () => {
    expect(compareVersions('1.0.413', '1.0.99')).toBeGreaterThan(0);
    expect(compareVersions('1.48.89', '1.48.89')).toBe(0);
    expect(compareVersions('1.48', '1.48.1')).toBeLessThan(0);
  });
});

describe('isAllowedBundleUrl', () => {
  it('allows https, and plain http only on this computer', () => {
    expect(isAllowedBundleUrl(new URL('https://crewlyai.com/ide/manifest.json'))).toBe(true);
    expect(isAllowedBundleUrl(new URL('http://127.0.0.1:18790/manifest.json'))).toBe(true);
    expect(isAllowedBundleUrl(new URL('http://localhost:18790/manifest.json'))).toBe(true);
    expect(isAllowedBundleUrl(new URL('http://crewlyai.com/ide/manifest.json'))).toBe(false);
    expect(isAllowedBundleUrl(new URL('http://localhost.evil.example/manifest.json'))).toBe(false);
    expect(isAllowedBundleUrl(new URL('https://user:pw@crewlyai.com/manifest.json'))).toBe(false);
    expect(isAllowedBundleUrl(new URL('file:///etc/passwd'))).toBe(false);
  });
});

describe('parseIdeManifest', () => {
  it('accepts the published shape and places the file next to the manifest', () => {
    expect(parseIdeManifest(valid, MANIFEST_URL)).toEqual({ manifest: valid, fileUrl: 'https://crewlyai.com/ide/crewly-ide-1.0.413.tgz' });
    const { minCrewly: _min, ...noMin } = valid;
    expect(parseIdeManifest({ ...noMin, sha256: SHA.toUpperCase() }, MANIFEST_URL).manifest).toEqual(noMin);
  });

  it.each([
    ['a file in another folder', { file: 'sub/crewly-ide.tgz' }],
    ['a file above the manifest', { file: '../crewly-ide.tgz' }],
    ['a file name with ..', { file: 'a..tgz' }],
    ['a file elsewhere', { file: 'https://evil.example/x.tgz' }],
    ['a file given as an absolute path', { file: '/x.tgz' }],
    ['a hidden file', { file: '.x.tgz' }],
    ['another name', { name: 'something-else' }],
    ['a version that is not dotted numbers', { version: '1.0.413-beta' }],
    ['a version that is a path', { version: '../1.0.0' }],
    ['a short hash', { sha256: 'abc' }],
    ['no size', { size: undefined }],
    ['a size of zero', { size: 0 }],
    ['a fractional size', { size: 1.5 }],
    ['a size over the cap', { size: 100 * 1024 * 1024 + 1 }],
    ['a minCrewly that is not a version', { minCrewly: 'latest' }],
  ])('refuses %s', (_what, change) => {
    expect(() => parseIdeManifest({ ...valid, ...change }, MANIFEST_URL)).toThrow();
  });

  it('refuses what is not an object, and a manifest read over plain http from elsewhere', () => {
    expect(() => parseIdeManifest(null, MANIFEST_URL)).toThrow();
    expect(() => parseIdeManifest([valid], MANIFEST_URL)).toThrow();
    expect(() => parseIdeManifest(valid, 'http://crewlyai.com/ide/manifest.json')).toThrow(/https/);
    expect(parseIdeManifest(valid, 'http://127.0.0.1:18790/manifest.json').fileUrl).toBe('http://127.0.0.1:18790/crewly-ide-1.0.413.tgz');
  });
});

describe('ideUpdateEnabled', () => {
  it('is off under tests, on an API-only install and when turned off', () => {
    expect(ideUpdateEnabled({}, false)).toBe(true);
    expect(ideUpdateEnabled({ CREWLY_IDE_UPDATE: '0' }, false)).toBe(false);
    expect(ideUpdateEnabled({}, true)).toBe(false);
    expect(ideUpdateEnabled({ NODE_ENV: 'test' }, false)).toBe(false);
    expect(ideUpdateEnabled({ JEST_WORKER_ID: '1' }, false)).toBe(false);
  });
});

describe('IdeBundleService', () => {
  let tmp: string;
  let home: string;
  let packageRoot: string;
  let files: Map<string, Buffer>;
  let requested: string[];
  let now: number;

  const fetchFake: IdeFetch = async (url) => {
    requested.push(url);
    const body = files.get(url);
    if (!body) return new Response('missing', { status: 404 });
    return new Response(new Uint8Array(body), { status: 200 });
  };

  /** A real tgz of an IDE build, laid out under `ide/`. */
  async function buildTgz(version: string, opts: { withoutHome?: boolean } = {}): Promise<Buffer> {
    const src = fs.mkdtempSync(path.join(tmp, 'src-'));
    fs.mkdirSync(path.join(src, 'ide/portal/next'), { recursive: true });
    fs.mkdirSync(path.join(src, 'ide/_next/static'), { recursive: true });
    if (!opts.withoutHome) fs.writeFileSync(path.join(src, 'ide/portal/next/home.html'), `<html>IDE ${version}</html>`);
    fs.writeFileSync(path.join(src, 'ide/_next/static/a.js'), 'console.log(1)');
    fs.writeFileSync(path.join(src, 'ide/ide.json'), JSON.stringify({ name: 'crewly-ide', version }));
    const out = path.join(tmp, `out-${version}-${Math.random().toString(36).slice(2)}.tgz`);
    await tarCreate({ gzip: true, file: out, cwd: src }, ['ide']);
    return fs.readFileSync(out);
  }

  /** Put a version on the fake site. */
  function publish(version: string, tgz: Buffer, change: Record<string, unknown> = {}): void {
    const file = `crewly-ide-${version}.tgz`;
    const manifest = { name: 'crewly-ide', version, file, sha256: createHash('sha256').update(tgz).digest('hex'), size: tgz.length, ...change };
    files.set(MANIFEST_URL, Buffer.from(JSON.stringify(manifest)));
    files.set(`https://crewlyai.com/ide/${file}`, tgz);
  }

  const service = (env: NodeJS.ProcessEnv = {}, crewlyVersion = '1.48.89'): IdeBundleService =>
    new IdeBundleService({ home, packageRoot, crewlyVersion, env, fetch: fetchFake, now: () => now });

  const pointer = (): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(home, 'ide/current.json'), 'utf8')) as Record<string, unknown>;
  const cached = (): string[] => fs.readdirSync(path.join(home, 'ide')).sort();

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-bundle-'));
    home = path.join(tmp, 'home');
    packageRoot = path.join(tmp, 'pkg');
    fs.mkdirSync(home);
    fs.mkdirSync(packageRoot);
    files = new Map();
    requested = [];
    now = Date.parse('2026-12-26T12:00:00.000Z');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('has no IDE on a fresh install, then serves the one it downloads (late arrival)', async () => {
    const s = service();
    const arrived = jest.fn();
    s.onAvailable(arrived);
    expect(s.current()).toBeNull();
    expect(s.status()).toEqual({ available: false, version: null, url: null, arriving: false });

    publish('1.0.413', await buildTgz('1.0.413'));
    const fetching = s.check();
    // While the first download runs, the status says an IDE is on its way.
    expect(s.status()).toEqual({ available: false, version: null, url: null, arriving: true });
    expect(await fetching).toEqual({ outcome: 'installed', version: '1.0.413' });

    // No waiting for the remembered answer to age: the install forgets it.
    expect(s.current()).toEqual({ dir: path.join(home, 'ide/1.0.413'), version: '1.0.413', from: 'cache' });
    expect(s.status()).toEqual({ available: true, version: '1.0.413', url: '/portal/next/home', arriving: false });
    expect(arrived).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(home, 'ide/1.0.413/portal/next/home.html'), 'utf8')).toContain('IDE 1.0.413');
    expect(fs.existsSync(path.join(home, 'ide/1.0.413/_next/static/a.js'))).toBe(true);
    expect(pointer()).toMatchObject({ version: '1.0.413', installedAt: '2026-12-26T12:00:00.000Z' });
    expect(cached()).toEqual(['1.0.413', 'current.json']);
  });

  it('downloads nothing when the version in use is the published one', async () => {
    const s = service();
    publish('1.0.413', await buildTgz('1.0.413'));
    await s.check();
    requested = [];
    expect(await s.check()).toEqual({ outcome: 'current', version: '1.0.413' });
    expect(requested).toEqual([MANIFEST_URL]);
  });

  it('switches to a new version, keeps the one before it and deletes older ones', async () => {
    const s = service();
    for (const v of ['1.0.1', '1.0.2', '1.0.3']) {
      publish(v, await buildTgz(v));
      expect((await s.check()).outcome).toBe('installed');
    }
    expect(s.current()?.version).toBe('1.0.3');
    expect(pointer()).toMatchObject({ version: '1.0.3', previous: '1.0.2' });
    expect(cached()).toEqual(['1.0.2', '1.0.3', 'current.json']);
  });

  it('a new service finds the cached version with no network', () => {
    fs.mkdirSync(path.join(home, 'ide/1.0.7/portal/next'), { recursive: true });
    fs.writeFileSync(path.join(home, 'ide/1.0.7/portal/next/home.html'), 'x');
    fs.writeFileSync(path.join(home, 'ide/current.json'), JSON.stringify({ version: '1.0.7' }));
    expect(service().current()).toEqual({ dir: path.join(home, 'ide/1.0.7'), version: '1.0.7', from: 'cache' });
    expect(requested).toEqual([]);
  });

  it('ignores a pointer to a version that is not there or is not a version', () => {
    fs.mkdirSync(path.join(home, 'ide'), { recursive: true });
    fs.writeFileSync(path.join(home, 'ide/current.json'), JSON.stringify({ version: '1.0.7' }));
    expect(service().current()).toBeNull();
    fs.writeFileSync(path.join(home, 'ide/current.json'), JSON.stringify({ version: '../../etc' }));
    expect(service().current()).toBeNull();
    fs.writeFileSync(path.join(home, 'ide/current.json'), 'not json');
    expect(service().current()).toBeNull();
  });

  describe('a download that must not be installed', () => {
    let s: IdeBundleService;
    beforeEach(async () => {
      s = service();
      publish('1.0.1', await buildTgz('1.0.1'));
      await s.check();
    });
    const stillOld = (): void => {
      expect(s.current()?.version).toBe('1.0.1');
      expect(pointer()).toMatchObject({ version: '1.0.1' });
      expect(cached()).toEqual(['1.0.1', 'current.json']);
    };

    it('a tarball that does not match the hash', async () => {
      const good = await buildTgz('1.0.2');
      publish('1.0.2', good);
      const tampered = Buffer.from(good);
      tampered[tampered.length - 20] = tampered[tampered.length - 20]! ^ 0xff;
      files.set('https://crewlyai.com/ide/crewly-ide-1.0.2.tgz', tampered);
      const result = await s.check();
      expect(result.outcome).toBe('failed');
      expect(result.reason).toMatch(/SHA-256/);
      stillOld();
    });

    it('a tarball larger than the manifest says', async () => {
      const tgz = await buildTgz('1.0.2');
      publish('1.0.2', tgz, { size: tgz.length - 10 });
      const result = await s.check();
      expect(result.outcome).toBe('failed');
      expect(result.reason).toMatch(/larger than/);
      stillOld();
    });

    it('a tarball smaller than the manifest says', async () => {
      const tgz = await buildTgz('1.0.2');
      publish('1.0.2', tgz, { size: tgz.length + 10 });
      expect((await s.check()).reason).toMatch(/bytes, the manifest gives/);
      stillOld();
    });

    it('a manifest over the hard cap', async () => {
      publish('1.0.2', await buildTgz('1.0.2'), { size: 100 * 1024 * 1024 + 1 });
      requested = [];
      expect((await s.check()).outcome).toBe('failed');
      expect(requested).toEqual([MANIFEST_URL]);
      stillOld();
    });

    it.each([
      ['an entry climbing out of the folder', [{ name: 'ide/portal/next/home.html', body: 'x' }, { name: 'ide/../../escaped.txt', body: 'x' }], /climbs out/],
      ['an entry outside ide/', [{ name: 'ide/portal/next/home.html', body: 'x' }, { name: 'other/file.txt', body: 'x' }], /outside ide/],
      ['an absolute path', [{ name: 'ide/portal/next/home.html', body: 'x' }, { name: '/tmp/ide-escaped.txt', body: 'x' }], /absolute|outside/],
      ['a symbolic link', [{ name: 'ide/portal/next/home.html', body: 'x' }, { name: 'ide/link', type: '2', linkname: '/etc/passwd' }], /not a file or a folder/],
      ['a hard link', [{ name: 'ide/portal/next/home.html', body: 'x' }, { name: 'ide/hard', type: '1', linkname: 'ide/portal/next/home.html' }], /not a file or a folder/],
    ])('a tarball with %s', async (_what, entries, why) => {
      publish('1.0.2', rawTar(entries));
      const result = await s.check();
      expect(result.outcome).toBe('failed');
      expect(result.reason).toMatch(why);
      expect(fs.existsSync(path.join(tmp, 'escaped.txt'))).toBe(false);
      expect(fs.existsSync(path.join(home, 'escaped.txt'))).toBe(false);
      stillOld();
    });

    it('a tarball without the IDE\'s home page', async () => {
      publish('1.0.2', await buildTgz('1.0.2', { withoutHome: true }));
      expect((await s.check()).reason).toMatch(/portal\/next\/home\.html/);
      stillOld();
    });

    it('something that is not a tarball, a missing file, a manifest that is not JSON', async () => {
      publish('1.0.2', Buffer.from('this is not a tarball at all'.repeat(40)));
      expect((await s.check()).outcome).toBe('failed');
      stillOld();
      files.delete('https://crewlyai.com/ide/crewly-ide-1.0.2.tgz');
      expect((await s.check()).reason).toMatch(/404/);
      files.set(MANIFEST_URL, Buffer.from('<html>'));
      expect((await s.check()).reason).toMatch(/not JSON/);
      files.delete(MANIFEST_URL);
      expect((await s.check()).reason).toMatch(/404/);
      stillOld();
    });

    it('a version that needs a newer Crewly', async () => {
      publish('1.0.2', await buildTgz('1.0.2'), { minCrewly: '1.48.90' });
      requested = [];
      expect(await s.check()).toEqual({ outcome: 'skipped', version: '1.0.2', reason: 'needs Crewly 1.48.90' });
      expect(requested).toEqual([MANIFEST_URL]);
      stillOld();
      publish('1.0.2', await buildTgz('1.0.2'), { minCrewly: '1.48.89' });
      expect((await s.check()).outcome).toBe('installed');
      expect(s.current()?.version).toBe('1.0.2');
    });
  });

  it('refuses a manifest address that is not https', async () => {
    const result = await service({ CREWLY_IDE_MANIFEST_URL: 'http://example.com/manifest.json' }).check();
    expect(result.outcome).toBe('failed');
    expect(requested).toEqual([]);
  });

  describe('order of sources', () => {
    const makeIde = (dir: string, version?: string): void => {
      fs.mkdirSync(path.join(dir, 'portal/next'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'portal/next/home.html'), 'x');
      if (version) fs.writeFileSync(path.join(dir, 'ide.json'), JSON.stringify({ version }));
    };

    it('CREWLY_IDE_DIR first, and then nothing is downloaded', async () => {
      const dev = path.join(tmp, 'dev');
      makeIde(dev, '9.9.9');
      makeIde(path.join(packageRoot, 'ide'), '1.0.5');
      const s = service({ CREWLY_IDE_DIR: dev });
      expect(s.current()).toEqual({ dir: dev, version: '9.9.9', from: 'env' });
      publish('1.0.6', await buildTgz('1.0.6'));
      expect((await s.check()).outcome).toBe('skipped');
      expect(requested).toEqual([]);
    });

    it('the downloaded version when it is not older than the one shipped, else the shipped one', () => {
      makeIde(path.join(packageRoot, 'ide'), '1.0.5');
      expect(service().current()).toEqual({ dir: path.join(packageRoot, 'ide'), version: '1.0.5', from: 'bundled' });
      makeIde(path.join(home, 'ide/1.0.4'));
      fs.writeFileSync(path.join(home, 'ide/current.json'), JSON.stringify({ version: '1.0.4' }));
      expect(service().current()?.from).toBe('bundled');
      makeIde(path.join(home, 'ide/1.0.5'));
      fs.writeFileSync(path.join(home, 'ide/current.json'), JSON.stringify({ version: '1.0.5' }));
      expect(service().current()).toEqual({ dir: path.join(home, 'ide/1.0.5'), version: '1.0.5', from: 'cache' });
    });

    it('does not download a version older than the one shipped', async () => {
      makeIde(path.join(packageRoot, 'ide'), '1.0.5');
      publish('1.0.4', await buildTgz('1.0.4'));
      const s = service();
      expect((await s.check()).outcome).toBe('skipped');
      expect(requested).toEqual([MANIFEST_URL]);
      expect(s.current()?.from).toBe('bundled');
    });

    it('a missing CREWLY_IDE_DIR falls through to the next source', () => {
      makeIde(path.join(packageRoot, 'ide'), '1.0.5');
      expect(service({ CREWLY_IDE_DIR: path.join(tmp, 'missing') }).current()?.from).toBe('bundled');
    });
  });

  it('remembers the folder between requests for a few seconds only', () => {
    const s = service();
    expect(s.current()).toBeNull();
    fs.mkdirSync(path.join(packageRoot, 'ide'));
    expect(s.current()).toBeNull();
    now += 6_000;
    expect(s.current()?.from).toBe('bundled');
  });

  it('says an IDE is on its way from start() until the first check, and fetches at once when there is none', () => {
    const spy = jest.spyOn(global, 'setTimeout');
    const s = service({});
    expect(s.status().arriving).toBe(false);
    s.start();
    expect(s.status().arriving).toBe(true);
    expect(spy.mock.calls[0][1]).toBe(0);
    s.stop();
    expect(s.status().arriving).toBe(false);
    spy.mockRestore();
  });

  it('is never on its way when downloads are off', () => {
    const s = service({ CREWLY_IDE_UPDATE: '0' });
    s.start();
    expect(s.status().arriving).toBe(false);
    s.stop();
  });

  it('start() schedules nothing under tests', () => {
    const spy = jest.spyOn(global, 'setTimeout');
    const s = service(process.env);
    s.start();
    expect(spy).not.toHaveBeenCalled();
    s.stop();
    spy.mockRestore();
  });
});

describe('assertSafeIdeTarball', () => {
  it('refuses a tarball with nothing in it', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-tar-'));
    const file = path.join(tmp, 'empty.tar');
    fs.writeFileSync(file, Buffer.alloc(1024));
    await expect(assertSafeIdeTarball(file)).rejects.toThrow(/empty|not a readable tarball/);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
