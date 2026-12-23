import * as os from 'os';
import * as path from 'path';
import { promises as fs } from 'fs';
import { WikiUsageService } from './wiki-usage.service.js';

let vault: string;
beforeEach(async () => { vault = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-usage-')); });
afterEach(() => fs.rm(vault, { recursive: true, force: true }));

describe('WikiUsageService', () => {
  it('records queries and reports reads, misses and unread pages over the window', async () => {
    let t = Date.parse('2026-09-19T00:00:00Z');
    const svc = new WikiUsageService(() => new Date(t));
    await svc.record(vault, { via: 'wiki-query', agent: 'atlas', query: 'pricing', hits: ['llm-curated/decisions/pricing.md'], miss: false });
    t += 1000;
    await svc.record(vault, { via: 'recall', agent: 'kai', query: 'refund policy', hits: [], miss: true });
    t += 1000;
    await svc.record(vault, { via: 'wiki-query', agent: 'atlas', query: 'pricing again', hits: ['llm-curated/decisions/pricing.md', 'llm-curated/patterns/x.md'], miss: false });

    const r = await svc.report(vault, 7);
    expect(r).toMatchObject({ queries: 3, misses: 1, pagesRead: 2, missedQueries: ['refund policy'] });
    expect(r.topPages[0]).toEqual({ path: 'llm-curated/decisions/pricing.md', reads: 2 });
    expect(r.byAgent[0]).toEqual({ agent: 'atlas', queries: 2 });
    expect(await svc.unreadPages(vault, ['llm-curated/decisions/pricing.md', 'llm-curated/patterns/x.md', 'llm-curated/patterns/never.md'])).toEqual(['llm-curated/patterns/never.md']);

    // Outside the window nothing counts.
    t += 30 * 24 * 3600 * 1000;
    expect((await svc.report(vault, 7)).queries).toBe(0);
  });

  it('counts the pages nobody read and the pages that have not changed for 90 days, without opening a page', async () => {
    let t = Date.parse('2026-09-19T00:00:00Z');
    const svc = new WikiUsageService(() => new Date(t));
    const page = async (rel: string, ageDays: number): Promise<void> => {
      const abs = path.join(vault, rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, '# page\n', 'utf8');
      const at = new Date(t - ageDays * 24 * 3600 * 1000);
      await fs.utimes(abs, at, at);
    };
    await page('llm-curated/decisions/pricing.md', 1);
    await page('llm-curated/patterns/old.md', 120);
    await page('llm-curated/patterns/older.md', 91);
    await page('llm-curated/patterns/fresh.md', 89);
    // Not knowledge pages: the index, the log, a proposal, an archived log.
    await page('llm-curated/index.md', 400);
    await page('llm-curated/log.md', 400);
    await page('llm-curated/_proposed/draft.md', 400);
    await page('llm-curated/log-archive/2026-01.md', 400);
    await svc.record(vault, { via: 'wiki-query', agent: 'atlas', query: 'pricing', hits: ['llm-curated/decisions/pricing.md', 'llm-curated/patterns/old.md'], miss: false });

    const readFile = jest.spyOn(fs, 'readFile');
    const r = await svc.report(vault, 7, { pageCounts: true });
    expect(r).toMatchObject({ queries: 1, pagesRead: 2, unreadCount: 2, staleCount: 2 });
    // Only the ledger is read; no page is.
    expect(readFile.mock.calls.map((c) => String(c[0])).filter((f) => f.endsWith('.md'))).toEqual([]);
    readFile.mockRestore();

    // Without the option the report is what it always was.
    const plain = await svc.report(vault, 7);
    expect(plain.unreadCount).toBeUndefined();
    expect(plain.staleCount).toBeUndefined();
    expect(plain.agent).toBeUndefined();

    // The page list is reused for a minute, then read again.
    await page('llm-curated/patterns/new.md', 0);
    t += 30 * 1000;
    expect((await svc.report(vault, 7, { pageCounts: true })).unreadCount).toBe(2);
    t += 31 * 1000;
    expect((await svc.report(vault, 7, { pageCounts: true })).unreadCount).toBe(3);
  });

  it('counts zero pages for a vault that has none', async () => {
    const r = await new WikiUsageService().report(vault, 7, { pageCounts: true });
    expect(r).toMatchObject({ queries: 0, unreadCount: 0, staleCount: 0 });
  });

  it("reports one agent's queries, top pages and writes; a write is never a query or a read", async () => {
    let t = Date.parse('2026-09-19T00:00:00Z');
    const svc = new WikiUsageService(() => new Date(t));
    const tick = (): void => void (t += 1000);
    await svc.record(vault, { via: 'wiki-query', agent: 'atlas', query: 'pricing', hits: ['llm-curated/a.md', 'llm-curated/b.md'], miss: false });
    tick();
    await svc.record(vault, { via: 'recall', agent: 'atlas', query: 'refunds', hits: [], miss: true });
    tick();
    await svc.record(vault, { via: 'wiki-query', agent: 'atlas', query: 'pricing 2', hits: ['llm-curated/a.md'], miss: false });
    tick();
    await svc.record(vault, { via: 'wiki-query', agent: 'kai', query: 'pricing', hits: ['llm-curated/b.md'], miss: false });
    tick();
    await svc.recordWrite(vault, 'atlas', 'llm-curated/c.md');
    await svc.recordWrite(vault, 'atlas', 'llm-curated/c.md');
    await svc.recordWrite(vault, 'atlas', 'llm-curated/log.md');
    await svc.recordWrite(vault, 'kai', 'llm-curated/d.md');

    const r = await svc.report(vault, 7, { agent: 'atlas' });
    expect(r.agent).toEqual({
      session: 'atlas',
      queries: 3,
      misses: 1,
      topPages: [{ path: 'llm-curated/a.md', reads: 2 }, { path: 'llm-curated/b.md', reads: 1 }],
      written: 3,
      writtenPages: 2,
    });
    // The whole-vault numbers are unchanged by writes and by the filter.
    expect(r).toMatchObject({ queries: 4, misses: 1, pagesRead: 2 });
    expect(r.byAgent).toEqual([{ agent: 'atlas', queries: 3 }, { agent: 'kai', queries: 1 }]);
    expect(await svc.unreadPages(vault, ['llm-curated/c.md', 'llm-curated/a.md'])).toEqual(['llm-curated/c.md']);
    expect((await svc.report(vault, 7, { agent: 'nobody' })).agent).toEqual({ session: 'nobody', queries: 0, misses: 0, topPages: [], written: 0, writtenPages: 0 });
  });

  it('never throws on an unwritable ledger', async () => {
    const svc = new WikiUsageService();
    await expect(svc.record('/nonexistent/root/that/cannot/be/created\0', { via: 'x', agent: 'a', query: 'q', hits: [], miss: false })).resolves.toBeUndefined();
  });
});
