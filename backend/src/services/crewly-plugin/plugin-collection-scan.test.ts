import type { PluginManifest } from './plugin-manifest.types.js';
import { describeScanFailure, scanSidecarCollections } from './plugin-collection-scan.js';

function manifest(appData: string[] | undefined, entry = 'ui/index.html'): PluginManifest {
  return {
    id: 'video-studio',
    ui: { entry, title: 'Board', icon: 'film', placement: ['dashboard'] },
    ...(appData ? { permissions: { ui: { appData } } } : {}),
  } as unknown as PluginManifest;
}

function files(map: Record<string, string>): Map<string, Buffer> {
  return new Map(Object.entries(map).map(([k, v]) => [k, Buffer.from(v)]));
}

describe('scanSidecarCollections', () => {
  it('accepts declared collections and reports what it examined', () => {
    const scan = scanSidecarCollections(
      files({ 'ui/index.html': '<script src="app.js"></script>', 'ui/app.js': "crewly.db.list('clips'); crewly.db.put(\"notes\", {})" }),
      manifest(['clips', 'notes']),
    );
    expect(scan).toMatchObject({ ok: true, examined: 2, collections: ['clips', 'notes'], problems: [] });
  });

  it('rejects an undeclared collection with its name and file', () => {
    const scan = scanSidecarCollections(files({ 'ui/index.html': 'x', 'ui/app.js': "crewly.db.list('secrets')" }), manifest(['clips']));
    expect(scan.ok).toBe(false);
    expect(scan.problems).toEqual(['ui/app.js: collection "secrets" is not declared in permissions.ui.appData']);
  });

  it('treats a dynamic collection name as unknown, never fine', () => {
    const scan = scanSidecarCollections(files({ 'ui/index.html': 'x', 'ui/app.js': 'crewly.db.list(name)' }), manifest(['clips']));
    expect(scan.ok).toBe(false);
    expect(scan.problems[0]).toContain('not a plain string, so it cannot be checked');
  });

  it('treats an alias or indexed access to crewly.db as unknown', () => {
    const alias = scanSidecarCollections(files({ 'ui/index.html': 'x', 'ui/a.js': 'const d = crewly.db; d.list("clips")' }), manifest(['clips']));
    expect(alias.ok).toBe(false);
    expect(alias.problems[0]).toContain('cannot follow');
    const indexed = scanSidecarCollections(files({ 'ui/index.html': 'x', 'ui/a.js': 'crewly["db"].list("clips")' }), manifest(['clips']));
    expect(indexed.ok).toBe(false);
  });

  it('rejects an invalid collection name', () => {
    const scan = scanSidecarCollections(files({ 'ui/index.html': 'x', 'ui/a.js': "crewly.db.list('../x')" }), manifest(['clips']));
    expect(scan.problems).toEqual(['ui/a.js: "../x" is not a valid collection name']);
  });

  it('refuses zero scannable files instead of reporting a pass', () => {
    const scan = scanSidecarCollections(files({ 'ui/logo.png': 'png' }), { ...manifest([]), ui: { entry: 'ui/logo.png' } } as unknown as PluginManifest);
    expect(scan.examined).toBe(0);
    expect(scan.ok).toBe(false);
    expect(scan.problems.join(' ')).toContain('no scannable files under ui/');
  });

  it('requires the entry inside a folder and present in the files', () => {
    expect(scanSidecarCollections(files({ 'index.html': 'x' }), manifest([], 'index.html')).problems[0]).toContain('must be inside a folder');
    expect(scanSidecarCollections(files({ 'ui/other.html': 'x' }), manifest([])).problems[0]).toContain('is not part of the plugin files');
  });

  it('does not scan files outside the ui folder', () => {
    const scan = scanSidecarCollections(files({ 'ui/index.html': 'x', 'skills/a.js': "crewly.db.list('secrets')" }), manifest([]));
    expect(scan).toMatchObject({ ok: true, examined: 1 });
  });

  it('formats a failure with the file count', () => {
    expect(describeScanFailure('p', { ok: false, examined: 3, collections: [], problems: ['a', 'b'] })).toBe('plugin p: sidecar rejected (3 file(s) scanned): a; b');
  });
});

describe('unreadable uses of crewly are refused', () => {
  const m = manifest(['clips']);
  const run = (code: string) => scanSidecarCollections(files({ 'ui/index.html': '<script>' + code + '</script>' }), m);
  it.each([
    ['optional chain', `crewly?.db.list('secret')`],
    ['optional call', `crewly?.db?.list?.('secret')`],
    ['or alias', `const c = crewly || {}; c.db.list('secret')`],
    ['nullish alias', `const c = window.crewly ?? null; c.db.list('secret')`],
    ['destructure from window', `const { crewly: c } = window; c.db.list('secret')`],
    ['arrow alias', `const g = () => crewly; g().db.list('secret')`],
    ['plain alias', `const c = crewly; c.db.list('secret')`],
    ['destructure db', `const { db } = crewly; db.list('secret')`],
  ])('%s', (_n, code) => {
    expect(JSON.stringify(run(code))).toContain('cannot');
  });
  it('does not refuse ordinary uses or paths', () => {
    const r = run(`crewly.db.list('clips'); crewly.notify('x'); <img src="/crewly/logo.png"> crewly-video @crewly`);
    expect(r.problems).toEqual([]);
  });
  it('refuses a commented-out use, because comments are not skipped, and says so', () => {
    const r = run(`// crewly is great\ncrewly.db.list('clips');`);
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toContain('comments are not skipped');
  });
});

describe('code after comment-like text is still scanned', () => {
  const m = manifest(['clips']);
  const run = (code: string) => scanSidecarCollections(files({ 'ui/index.html': '<html></html>', 'ui/app.js': code }), m);
  it.each([
    ['control', `crewly.db.list('secret')`],
    ['protocol-relative url', `const u="//cdn.x.com/a.js";crewly.db.list('secret')`],
    ['block opener in string', `const a="image/*";crewly.db.list('secret');const b="*/*"`],
    ['html comment in string', `const a="<!--";crewly.db.list('secret');const b="-->"`],
    ['regex', `const r=/a[//]b/;crewly.db.list('secret')`],
  ])('%s', (_n, code) => {
    const r = run(code);
    expect(r.examined).toBeGreaterThan(0);
    expect(r.problems.join('\n')).toContain('collection "secret" is not declared in permissions.ui.appData');
  });
});
