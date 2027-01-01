/**
 * Tests for the wiki freshness checks and the nightly hand-off.
 *
 * @module services/wiki/wiki-freshness.test
 */

import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import {
  changedPages,
  dayOf,
  decisionImpact,
  expiredClaims,
  overdueReviews,
  readFreshnessPages,
  summaryDriftOf,
  type FreshnessPage,
} from './wiki-freshness.js';
import { WikiFreshnessNightlyService, newRows, renderBrief, rowKeys } from './wiki-freshness-nightly.service.js';
import { WIKI_FRESHNESS_CONSTANTS } from '../../constants.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';

const page = (p: string, frontmatter: Record<string, unknown>, body: string, modifiedMs = 0): FreshnessPage => ({ path: p, frontmatter, body, modifiedMs });
const TODAY = '2027-01-01';
const NOW = Date.parse('2027-01-01T12:00:00.000Z');

describe('dayOf', () => {
  it('reads a day from a string, a YAML date and an ISO time', () => {
    expect(dayOf('2027-03-31')).toBe('2027-03-31');
    expect(dayOf(new Date('2026-12-15T00:00:00.000Z'))).toBe('2026-12-15');
    expect(dayOf('2026-12-15T09:00:00Z')).toBe('2026-12-15');
  });
  it('is null for anything else', () => {
    expect(dayOf('next quarter')).toBeNull();
    expect(dayOf(undefined)).toBeNull();
    expect(dayOf(20270101)).toBeNull();
  });
});

describe('overdueReviews', () => {
  it('lists pages past review_by, longest overdue first, and skips superseded pages', () => {
    const out = overdueReviews(
      [
        page('a.md', { review_by: '2026-12-15' }, ''),
        page('b.md', { review_by: '2026-10-01' }, ''),
        page('c.md', { review_by: '2027-03-31' }, ''),
        page('d.md', { review_by: '2026-01-01', superseded_by: 'e.md' }, ''),
        page('e.md', {}, ''),
      ],
      TODAY,
    );
    expect(out).toEqual([
      { page: 'b.md', due: '2026-10-01', daysOverdue: 92 },
      { page: 'a.md', due: '2026-12-15', daysOverdue: 17 },
    ]);
  });
  it('a page due today is not overdue', () => {
    expect(overdueReviews([page('a.md', { review_by: TODAY }, '')], TODAY)).toEqual([]);
  });
});

describe('expiredClaims', () => {
  it('raises only the sentence whose check-by date has passed', () => {
    const body = ['# Protein design contest', '截止 12/15，结果待公布 <!-- check-by: 2026-12-16 -->', '奖金 5 万 <!-- check-by: 2027-06-01 -->', 'No marker here.'].join('\n');
    expect(expiredClaims([page('contest.md', {}, body)], TODAY)).toEqual([{ page: 'contest.md', line: 2, text: '截止 12/15，结果待公布', due: '2026-12-16' }]);
  });
  it('accepts the recheck spelling and ignores superseded pages', () => {
    expect(expiredClaims([page('a.md', {}, 'Unsigned. <!-- recheck: 2026-11-01 -->')], TODAY)).toHaveLength(1);
    expect(expiredClaims([page('a.md', { superseded_by: 'b.md' }, 'Unsigned. <!-- check-by: 2026-11-01 -->')], TODAY)).toEqual([]);
  });
});

describe('summaryDriftOf', () => {
  const now = page('compute.md', { title: '算力单价在降，总花费没降', summary: '算力价格在上升' }, '');
  it('reports a title that changed while the summary stayed', () => {
    expect(summaryDriftOf(now, { frontmatter: { title: '算力价格在上升', summary: '算力价格在上升' }, body: '' }, '2026-11-02T00:00:00.000Z')).toEqual({
      page: 'compute.md',
      titleWas: '算力价格在上升',
      titleNow: '算力单价在降，总花费没降',
      summary: '算力价格在上升',
      changedAt: '2026-11-02T00:00:00.000Z',
    });
  });
  it('is silent when the summary moved too, or the title did not move', () => {
    expect(summaryDriftOf(now, { frontmatter: { title: '算力价格在上升', summary: '旧摘要' }, body: '' }, '')).toBeNull();
    expect(summaryDriftOf(now, { frontmatter: { title: now.frontmatter.title, summary: now.frontmatter.summary }, body: '' }, '')).toBeNull();
  });
});

describe('changedPages', () => {
  const pages = [
    page('ventures/steamfun.md', { title: 'STEAM Fun 合作' }, 'See [[steamfun-contract]].', NOW - 1000),
    page('ventures/steamfun-contract.md', { title: 'STEAM Fun 合同' }, '未签', NOW - 90 * 86_400_000),
    page('education-business/pricing.md', { title: 'STEAM Fun 定价' }, '', NOW - 90 * 86_400_000),
    page('finance/tax.md', { title: 'RSU 预扣税' }, '', NOW - 90 * 86_400_000),
    page('old.md', { title: 'STEAM Fun 旧页', superseded_by: 'ventures/steamfun.md' }, '', NOW - 500),
  ];
  it('lists an edited page with the pages it links to and shares a title with, and nothing unrelated', () => {
    const out = changedPages(pages, NOW - 86_400_000);
    expect(out).toHaveLength(1);
    expect(out[0].page).toBe('ventures/steamfun.md');
    expect(out[0].related[0]).toBe('ventures/steamfun-contract.md');
    expect(out[0].related).toContain('education-business/pricing.md');
    expect(out[0].related).not.toContain('finance/tax.md');
    expect(out[0].related).not.toContain('old.md');
  });
  it('a page that links to the edited one counts as related', () => {
    const out = changedPages([page('a.md', { title: 'Alpha' }, '', NOW), page('b.md', { title: 'Beta' }, 'as in [[a]]', 0)], NOW - 1000);
    expect(out[0].related).toEqual(['b.md']);
  });
});

describe('decisionImpact', () => {
  const pages = [
    page('ventures/steamfun.md', { title: 'STEAM Fun', summary: 'STEAM Fun 合同未签，等对方回复' }, ['## 状态', '合同状态：未签', '每周三下午上课。'].join('\n')),
    page('education-business/customers.md', { title: '客户清单' }, ['- STEAM Fun：合同未签', '- 另一家：已签'].join('\n')),
    page('ventures/steamfun-contract.md', { title: 'STEAM Fun 合同' }, '双方 2026-10-12 签字。'),
    page('people/owner.md', { title: 'Owner' }, 'STEAM Fun 合同未签。更正（2026-10-12）：双方已签字。'),
    page('finance/tax.md', { title: 'RSU' }, '未签 W-4 的后果'),
    page('old.md', { title: 'STEAM Fun', superseded_by: 'ventures/steamfun.md' }, 'STEAM Fun 合同未签'),
  ];
  const out = decisionImpact(pages, { terms: ['STEAM Fun'], oldPhrases: ['未签', 'unsigned'], exclude: ['ventures/steamfun-contract.md'] });

  it('finds the pages that still state the old thing, summary included', () => {
    expect(out.map((p) => p.page)).toEqual(['ventures/steamfun.md', 'education-business/customers.md']);
    expect(out[0].lines[0]).toMatchObject({ line: 0, old: true });
    expect(out[0].lines.map((l) => l.text)).toContain('合同状态：未签');
    expect(out[1].lines).toEqual([{ line: 1, text: '- STEAM Fun：合同未签', matched: ['steam fun'], old: true }]);
  });
  it('leaves out the excluded page, superseded pages, lines already corrected and other subjects', () => {
    const listed = out.map((p) => p.page);
    expect(listed).not.toContain('ventures/steamfun-contract.md');
    expect(listed).not.toContain('old.md');
    expect(listed).not.toContain('people/owner.md');
    expect(listed).not.toContain('finance/tax.md');
  });
  it('needs a term', () => {
    expect(decisionImpact(pages, { terms: [' '] })).toEqual([]);
  });
});

describe('WikiFreshnessNightlyService', () => {
  let vault: string;
  const write = async (rel: string, text: string, mtime?: number): Promise<void> => {
    const abs = path.join(vault, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, text, 'utf8');
    if (mtime) await fs.utimes(abs, mtime / 1000, mtime / 1000);
  };
  const pool = (): { items: WorkItem[]; addToPool: (w: WorkItem) => Promise<void> } => {
    const items: WorkItem[] = [];
    return { items, addToPool: async (w) => void items.push(w) };
  };
  const OLD = NOW - 60 * 86_400_000;

  beforeEach(async () => {
    vault = await fs.mkdtemp(path.join(os.tmpdir(), 'wiki-fresh-'));
    await write('SCHEMA.md', 'vault_scope: project\nvault_id: t\n');
    await write('llm-curated/index.md', '# index');
    await write('llm-curated/a.md', '---\ntitle: Alpha contract\nsummary: unsigned\nreview_by: 2027-06-01\n---\nUnsigned.\n', OLD);
    await write('llm-curated/b.md', '---\ntitle: Alpha pricing\nsummary: per seat\n---\nSee [[a]].\n', OLD);
  });
  afterEach(async () => {
    await fs.rm(vault, { recursive: true, force: true });
  });

  it('reads curated pages and skips the index', async () => {
    expect((await readFreshnessPages(vault)).map((p) => p.path)).toEqual(['llm-curated/a.md', 'llm-curated/b.md']);
  });

  it('the first pass learns the vault and raises nothing', async () => {
    const p = pool();
    const r = await new WikiFreshnessNightlyService({ pool: p, resolveTarget: async () => 'lead-1' }).run(vault, { now: NOW });
    expect(r.skipped).toBe('nothing_found');
    expect(p.items).toHaveLength(0);
  });

  it('a sentence past its check-by date goes to the lead once', async () => {
    const svc = new WikiFreshnessNightlyService({ pool: pool(), resolveTarget: async () => 'lead-1' });
    await svc.run(vault, { now: NOW });
    await write('llm-curated/a.md', '---\ntitle: Alpha contract\nsummary: unsigned\n---\nUnsigned. <!-- check-by: 2026-12-31 -->\n', OLD);
    const p = pool();
    const again = new WikiFreshnessNightlyService({ pool: p, resolveTarget: async () => 'lead-1' });
    const r = await again.run(vault, { now: NOW + 86_400_000 });
    expect(r.findings.expired).toHaveLength(1);
    expect(p.items).toHaveLength(1);
    expect(p.items[0].target).toBe('lead-1');
    expect(p.items[0].metadata).toMatchObject({ kind: WIKI_FRESHNESS_CONSTANTS.WORKITEM_KIND });
    expect(p.items[0].briefMarkdown).toContain('Unsigned.');
    const third = await again.run(vault, { now: NOW + 2 * 86_400_000 });
    expect(third.skipped).toBe('same_as_raised');
    expect(p.items).toHaveLength(1);
  });

  it('a title changed by hand, summary untouched, is seen without any history', async () => {
    const p = pool();
    const svc = new WikiFreshnessNightlyService({ pool: p, resolveTarget: async () => 'lead-1' });
    await svc.run(vault, { now: NOW });
    await write('llm-curated/a.md', '---\ntitle: Alpha contract signed 10/12\nsummary: unsigned\nreview_by: 2027-06-01\n---\nSigned.\n', NOW + 1000);
    const r = await svc.run(vault, { now: NOW + 86_400_000 });
    expect(r.findings.drift).toEqual([expect.objectContaining({ page: 'llm-curated/a.md', titleWas: 'Alpha contract', titleNow: 'Alpha contract signed 10/12', summary: 'unsigned' })]);
    expect(r.findings.changed.map((c) => c.page)).toEqual(['llm-curated/a.md']);
    expect(p.items).toHaveLength(1);
  });

  it('a dormant lead is not given the list, and gets it on a later pass', async () => {
    const p = pool();
    let awake = false;
    const svc = new WikiFreshnessNightlyService({ pool: p, resolveTarget: async () => 'lead-1', isTargetAwake: async () => awake });
    await svc.run(vault, { now: NOW });
    await write('llm-curated/b.md', '---\ntitle: Alpha pricing\nsummary: per seat\n---\nPer seat. <!-- check-by: 2026-12-01 -->\n', OLD);
    expect((await svc.run(vault, { now: NOW + 86_400_000 })).skipped).toBe('target_dormant');
    awake = true;
    expect((await svc.run(vault, { now: NOW + 2 * 86_400_000 })).workItemId).toBeDefined();
    expect(p.items).toHaveLength(1);
  });

  it('a project vault with no lead, and a dry run, raise nothing', async () => {
    const p = pool();
    const svc = new WikiFreshnessNightlyService({ pool: p, resolveTarget: async () => null });
    await svc.run(vault, { now: NOW });
    await write('llm-curated/b.md', '---\ntitle: Alpha pricing\n---\nPer seat. <!-- check-by: 2026-12-01 -->\n', OLD);
    expect((await svc.run(vault, { now: NOW + 86_400_000, dryRun: true })).skipped).toBe('dry_run');
    expect((await svc.run(vault, { now: NOW + 86_400_000 })).skipped).toBe('no_lead');
    expect(p.items).toHaveLength(0);
  });

  it('a vault that dates nothing is not asked to compare edited pages', async () => {
    await write('llm-curated/a.md', '---\ntitle: Alpha contract\nsummary: unsigned\n---\nUnsigned.\n', OLD);
    const p = pool();
    const svc = new WikiFreshnessNightlyService({ pool: p, resolveTarget: async () => 'lead-1' });
    await svc.run(vault, { now: NOW });
    await write('llm-curated/b.md', '---\ntitle: Alpha pricing\nsummary: per seat\n---\nSee [[a]]. Now per course.\n', NOW + 1000);
    const r = await svc.run(vault, { now: NOW + 86_400_000 });
    expect(r.findings.changed).toEqual([]);
    expect(p.items).toHaveLength(0);
  });

  it('a page that goes overdue later is raised by itself, not with the ones already raised', async () => {
    const p = pool();
    const svc = new WikiFreshnessNightlyService({ pool: p, resolveTarget: async () => 'lead-1' });
    await write('llm-curated/b.md', '---\ntitle: Alpha pricing\nsummary: per seat\nreview_by: 2026-11-01\n---\nPer seat.\n', OLD);
    expect((await svc.run(vault, { now: NOW })).skipped).toBe('first_pass');
    const later = Date.parse('2027-06-02T12:00:00.000Z');
    const r = await svc.run(vault, { now: later });
    expect(r.findings.overdue.map((o) => o.page)).toEqual(['llm-curated/b.md', 'llm-curated/a.md']);
    expect(r.raised?.overdue.map((o) => o.page)).toEqual(['llm-curated/a.md']);
    expect(p.items[0].title).toContain('1 page past review_by');
    expect(p.items[0].briefMarkdown).not.toContain('llm-curated/b.md');
  });

  it('rows are keyed one by one, and the brief says what to do', () => {
    const e1 = { page: 'a.md', line: 1, text: 'x', due: '2026-12-01' };
    const e2 = { page: 'b.md', line: 2, text: 'y', due: '2026-12-02' };
    const both = { expired: [e1, e2], overdue: [], drift: [], changed: [] };
    const [k1] = rowKeys({ ...both, expired: [e1] });
    expect(newRows(both, new Set([k1])).expired).toEqual([e2]);
    const brief = renderBrief({ expired: [e1], overdue: [{ page: 'c.md', due: '2026-10-01', daysOverdue: 92 }], drift: [], changed: [] });
    expect(brief).toContain('`a.md` line 1 (due 2026-12-01): x');
    expect(brief).toContain('`c.md` (due 2026-10-01, 92 days ago)');
    expect(brief).toContain('keep the old wording');
  });
});
