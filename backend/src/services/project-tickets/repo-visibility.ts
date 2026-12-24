/**
 * Who can read a project's git remotes: decides whether ticket files may go
 * into git (specs/2026-09-28-project-tickets.md §2 "Git tracking").
 *
 * Only an authenticated answer from GitHub counts as private. Everything that
 * cannot be determined (no `gh`, offline, another host, a local path) is
 * `unknown`, which callers must treat as public.
 *
 * @module services/project-tickets/repo-visibility
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { PROJECT_TICKET_CONSTANTS } from '../../constants.js';
import { runGit, type GitResult } from '../worktree/worktree-git.js';

/** Visibility of a repository's remotes, taken together. */
export type RepoVisibility = 'private' | 'public' | 'unknown' | 'no-remote';

/** Asks GitHub for the visibility of `owner/repo` (injectable for tests). */
export type VisibilityLookup = (slug: string) => Promise<string>;

/**
 * Ask the GitHub CLI, signed in as this machine's user, for a repo's visibility.
 *
 * @param slug - `owner/repo`
 * @returns `PUBLIC`, `PRIVATE` or `INTERNAL`
 * @throws When `gh` is missing, signed out, offline or cannot see the repo
 */
export async function ghVisibility(slug: string): Promise<string> {
  // Wrapped here, not at import: this module is pulled in by suites that mock child_process partially.
  const { stdout } = await promisify(execFile)('gh', ['repo', 'view', slug, '--json', 'visibility', '--jq', '.visibility'], {
    timeout: PROJECT_TICKET_CONSTANTS.VISIBILITY_TIMEOUT_MS,
  });
  return stdout.trim();
}

/**
 * The `owner/repo` of a github.com remote URL.
 *
 * @param url - Remote URL (https, ssh or scp form)
 * @returns The slug, or null for any other host or a local path
 */
export function githubSlug(url: string): string | null {
  const m = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|(?:[^@/]+@)?github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * Visibility of every remote of a repository. One public or undeterminable
 * remote is enough for the whole repository to count as such.
 *
 * @param projectPath - Project root (inside a git work tree)
 * @param git - Git runner
 * @param lookup - GitHub visibility lookup
 * @returns `private` only when every remote is confirmed private
 */
export async function repoVisibility(
  projectPath: string,
  git: (cwd: string, args: string[]) => Promise<GitResult> = runGit,
  lookup: VisibilityLookup = ghVisibility,
): Promise<RepoVisibility> {
  const remotes = await git(projectPath, ['remote', '-v']);
  if (!remotes.ok) return 'unknown';
  const urls = new Set(
    remotes.stdout
      .split('\n')
      .map((line) => line.split('\t')[1]?.replace(/ \((?:fetch|push)\).*$/, '').trim())
      .filter((url): url is string => Boolean(url)),
  );
  if (urls.size === 0) return 'no-remote';

  let result: RepoVisibility = 'private';
  for (const url of urls) {
    const slug = githubSlug(url);
    if (!slug) {
      result = 'unknown';
      continue;
    }
    try {
      const visibility = (await lookup(slug)).toUpperCase();
      if (visibility === 'PUBLIC') return 'public';
      if (visibility !== 'PRIVATE' && visibility !== 'INTERNAL') result = 'unknown';
    } catch {
      result = 'unknown';
    }
  }
  return result;
}
