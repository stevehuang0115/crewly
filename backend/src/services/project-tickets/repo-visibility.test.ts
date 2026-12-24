/**
 * Tests for remote visibility: public, private and everything undeterminable.
 */
import { githubSlug, repoVisibility } from './repo-visibility.js';
import type { GitResult } from '../worktree/worktree-git.js';

const git = (...urls: string[]) => async (): Promise<GitResult> =>
  ({ ok: true, code: 0, stdout: urls.map((u, i) => `r${i}\t${u} (fetch)\nr${i}\t${u} (push)\n`).join(''), stderr: '' }) as GitResult;

describe('githubSlug', () => {
  it.each([
    'git@github.com:o/r.git',
    'https://github.com/o/r',
    'https://user@github.com/o/r.git',
    'ssh://git@github.com/o/r.git',
  ])('reads %s', (url) => expect(githubSlug(url)).toBe('o/r'));

  it.each(['git@gitlab.com:o/r.git', '/srv/r.git', 'https://notgithub.com/o/r', 'https://example.com/github.com/o/r'])(
    'does not read %s',
    (url) => expect(githubSlug(url)).toBeNull(),
  );
});

describe('repoVisibility', () => {
  const url = 'https://github.com/o/r.git';
  const says = (v: string) => async (): Promise<string> => v;

  it.each([
    ['PRIVATE', 'private'],
    ['INTERNAL', 'private'],
    ['PUBLIC', 'public'],
    ['', 'unknown'],
  ])('maps %j to %s', async (answer, expected) => {
    expect(await repoVisibility('/p', git(url), says(answer))).toBe(expected);
  });

  it('is unknown when the lookup fails or the host is not GitHub', async () => {
    const fails = async (): Promise<string> => {
      throw new Error('gh: not found');
    };
    expect(await repoVisibility('/p', git(url), fails)).toBe('unknown');
    expect(await repoVisibility('/p', git('git@gitlab.com:o/r.git'), says('PRIVATE'))).toBe('unknown');
  });

  it('is public when any remote is public', async () => {
    const lookup = async (slug: string): Promise<string> => (slug === 'o/open' ? 'PUBLIC' : 'PRIVATE');
    const both = git(url, 'https://github.com/o/open');
    expect(await repoVisibility('/p', both, lookup)).toBe('public');
  });

  it('reports no remote, and unknown when git cannot answer', async () => {
    expect(await repoVisibility('/p', git(), says('PUBLIC'))).toBe('no-remote');
    const broken = async (): Promise<GitResult> => ({ ok: false, code: 128, stdout: '', stderr: '' }) as GitResult;
    expect(await repoVisibility('/p', broken, says('PRIVATE'))).toBe('unknown');
  });
});
