/** Tests for the memory of cleanup keep decisions. */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { WIKI_CLEANUP_KEEP_CONSTANTS } from '../../constants.js';
import type { ComponentLogger } from '../core/logger.service.js';
import { WIKI_CLEANUP_KEEP_HOLD_MS, hashPageContent, isKeepInForce, loadKeeps, recordKeeps } from './wiki-cleanup-keeps.js';

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as ComponentLogger;
const NOW = Date.parse('2026-01-10T00:00:00.000Z');
const AT = new Date(NOW).toISOString();

describe('wiki cleanup keeps', () => {
  let vault: string;

  beforeEach(async () => {
    vault = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-keeps-'));
    await fs.writeFile(path.join(vault, 'a.md'), 'alpha', 'utf8');
    await fs.writeFile(path.join(vault, 'b.md'), 'beta', 'utf8');
  });

  afterEach(async () => {
    await fs.rm(vault, { recursive: true, force: true });
  });

  const page = (relPath: string, content: string) => ({ relPath, contentHash: hashPageContent(content) });
  const review = (reviewId: string, keptAt: string, pages: ReturnType<typeof page>[]) => ({ vaultPath: vault, reviewId, keptAt, pages });

  it('holds only for the same content within the hold', () => {
    const keep = { contentHash: 'h', keptAt: AT, reviewId: 'r1' };
    expect(isKeepInForce(keep, 'h', NOW + WIKI_CLEANUP_KEEP_HOLD_MS - 1)).toBe(true);
    expect(isKeepInForce(keep, 'h', NOW + WIKI_CLEANUP_KEEP_HOLD_MS)).toBe(false);
    expect(isKeepInForce(keep, 'other', NOW)).toBe(false);
    expect(isKeepInForce(undefined, 'h', NOW)).toBe(false);
    expect(isKeepInForce({ ...keep, keptAt: 'not a date' }, 'h', NOW)).toBe(false);
  });

  it('records listed pages that are still there and unchanged', async () => {
    const pages = [page('a.md', 'alpha'), page('b.md', 'as listed, edited since'), page('deleted.md', 'x')];
    expect(await recordKeeps(review('r1', AT, pages), NOW, logger)).toBe(1);
    expect(await loadKeeps(vault, logger)).toEqual({ 'a.md': { contentHash: hashPageContent('alpha'), keptAt: AT, reviewId: 'r1' } });
  });

  it('is unchanged by recording the same or an older review again', async () => {
    const pages = [page('a.md', 'alpha')];
    await recordKeeps(review('r2', AT, pages), NOW, logger);
    expect(await recordKeeps(review('r2', AT, pages), NOW, logger)).toBe(0);
    expect(await recordKeeps(review('r1', new Date(NOW - 1000).toISOString(), pages), NOW, logger)).toBe(0);
    expect((await loadKeeps(vault, logger))['a.md'].reviewId).toBe('r2');
  });

  it('ignores a review older than the hold and drops expired decisions on write', async () => {
    await recordKeeps(review('r1', AT, [page('a.md', 'alpha')]), NOW, logger);
    const later = NOW + WIKI_CLEANUP_KEEP_HOLD_MS + 1000;
    expect(await recordKeeps(review('r1', AT, [page('b.md', 'beta')]), later, logger)).toBe(0);
    await recordKeeps(review('r2', new Date(later).toISOString(), [page('b.md', 'beta')]), later, logger);
    expect(Object.keys(await loadKeeps(vault, logger))).toEqual(['b.md']);
  });

  it('never reads outside the vault', async () => {
    const outside = path.join(path.dirname(vault), `${path.basename(vault)}-outside.md`);
    await fs.writeFile(outside, 'secret', 'utf8');
    try {
      const pages = [page(`../${path.basename(outside)}`, 'secret')];
      expect(await recordKeeps(review('r1', AT, pages), NOW, logger)).toBe(0);
    } finally {
      await fs.rm(outside, { force: true });
    }
  });

  it('reads a missing, broken or unknown-version file as no decisions', async () => {
    expect(await loadKeeps(vault, logger)).toEqual({});
    const file = path.join(vault, WIKI_CLEANUP_KEEP_CONSTANTS.FILENAME);
    await fs.writeFile(file, 'not json', 'utf8');
    expect(await loadKeeps(vault, logger)).toEqual({});
    await fs.writeFile(file, JSON.stringify({ version: 99, pages: { 'a.md': {} } }), 'utf8');
    expect(await loadKeeps(vault, logger)).toEqual({});
  });
});
