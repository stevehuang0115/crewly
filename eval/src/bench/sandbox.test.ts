import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCheckProfile,
  buildEnv,
  buildProfile,
  chooseIsolation,
  createRunDirs,
  networkRules,
  sandboxWrapper,
} from './sandbox.js';

describe('run directories and environment', () => {
  it('creates a fake HOME with the keychain linked, and builds the env from nothing', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-test-')));
    try {
      await mkdir(join(base, 'real', 'Library', 'Keychains'), { recursive: true });
      const dirs = await createRunDirs(base, 'run', join(base, 'real'));
      expect(existsSync(join(dirs.home, 'Library', 'Keychains'))).toBe(true);
      expect(existsSync(dirs.work)).toBe(true);

      const env = buildEnv(dirs, 'me', '/opt/node/bin');
      expect(env['PATH']?.split(':')[0]).toBe(join(dirs.tools, 'bin'));
      expect(env['HOME']).toBe(dirs.home);
      expect(Object.keys(env).sort()).toEqual(
        ['FORCE_COLOR', 'HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'].sort()
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe('profiles', () => {
  const network = { busyPorts: [8787], proxyPort: 5000 };

  it('denies the real HOME and checkers, and allows writes in the run only', () => {
    const profile = buildProfile({
      realHome: '/Users/me',
      runRoot: '/tmp/b/run',
      benchBase: '/tmp/b',
      readable: ['/Users/me/cli'],
      hidden: ['/repo/eval/checks'],
      network,
    });
    expect(profile).toContain('(deny file-read-data (subpath "/Users/me") (subpath "/tmp/b"))');
    expect(profile).toContain('(deny file-read-data (subpath "/repo/eval/checks"))');
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('(subpath "/tmp/b/run")');
  });

  it('blocks outbound, then busy ports, and allows the proxy last', () => {
    const rules = networkRules(network);
    expect(rules[0]).toBe('(deny network-outbound (remote ip "*:*"))');
    expect(rules).toContain('(deny network-outbound (remote ip "localhost:8787"))');
    expect(rules.at(-1)).toBe('(allow network-outbound (remote ip "localhost:5000"))');
    expect(networkRules({ busyPorts: [], proxyPort: 0 })).toHaveLength(2);
  });

  it('gives checks no proxy and no write outside the run', () => {
    const profile = buildCheckProfile('/tmp/b/run', [8787]);
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('localhost:8787');
  });
});

describe('isolation mode', () => {
  it('wraps with sandbox-exec only in that mode', () => {
    expect(sandboxWrapper('sandbox-exec', '/p')).toEqual(['/usr/bin/sandbox-exec', '-f', '/p']);
    expect(sandboxWrapper('env-only', '/p')).toEqual([]);
  });

  it('refuses to run unsandboxed unless allowed', () => {
    if (process.platform === 'darwin') {
      expect(chooseIsolation(false)).toBe('sandbox-exec');
    } else {
      expect(() => chooseIsolation(false)).toThrow('No sandbox-exec');
      expect(chooseIsolation(true)).toBe('env-only');
    }
  });
});
