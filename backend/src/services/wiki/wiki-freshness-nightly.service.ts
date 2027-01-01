/**
 * WikiFreshnessNightlyService — once a day, per vault, hands the vault's
 * lead what went out of date (see {@link module:services/wiki/wiki-freshness}).
 *
 * From the maintenance daily pass:
 *
 *   1. reads the vault's pages;
 *   2. finds sentences past their `check-by` date, pages past `review_by`,
 *      pages whose title changed since the last pass while the summary
 *      stayed, and pages edited in the last day with the pages to read
 *      beside them;
 *   3. gives the lead one WorkItem with the rows not handed over before.
 *      Never when the lead is dormant, never the same row twice: a page
 *      that goes overdue tomorrow is raised by itself, not with the 45
 *      already raised.
 *
 * Edited pages are listed for comparison only in a vault that dates its
 * pages (`review_by` or a `check-by` marker somewhere): that is a vault
 * someone keeps current. A team's running notes are not compared nightly.
 *
 * The title/summary of every page is remembered in the vault's state file,
 * so drift is seen however the page was edited (a vault edited by hand has
 * no `.wiki-history/`). No LLM, and nothing in the vault's pages is written.
 *
 * @module services/wiki/wiki-freshness-nightly.service
 */

import * as path from 'path';
import { createHash } from 'crypto';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { ORCHESTRATOR_SESSION_NAME, WIKI_FRESHNESS_CONSTANTS as C } from '../../constants.js';
import { atomicWriteJson, safeReadJson } from '../../utils/file-io.utils.js';
import { createWorkItem, type WorkItem } from '../../types/v2/work-item.types.js';
import { vaultKind, vaultLabel } from './wiki-knowledge-gaps.service.js';
import {
  changedPages,
  expiredClaims,
  overdueReviews,
  readFreshnessPages,
  type ChangedPage,
  type ExpiredClaim,
  type FreshnessPage,
  type OverdueReview,
  type SummaryDrift,
} from './wiki-freshness.js';

/** A sentence-level date marker anywhere in a page. */
const CHECK_BY_RE = /<!--\s*(?:check-by|recheck)\s*:/i;

/** What one pass found. */
export interface FreshnessFindings {
  expired: ExpiredClaim[];
  overdue: OverdueReview[];
  drift: SummaryDrift[];
  changed: ChangedPage[];
}

/** The pool slice this service needs. */
export interface FreshnessPool {
  addToPool(workItem: WorkItem): Promise<void>;
}

/** Construction options. */
export interface WikiFreshnessNightlyOptions {
  /** Where the lead's WorkItem goes. Omit to report only. */
  pool?: FreshnessPool;
  /** The vault's lead; `null` falls back to the orchestrator for the global vault only. */
  resolveTarget?: (vaultPath: string) => Promise<string | null>;
  /** Whether a target may be given work now; default: always. */
  isTargetAwake?: (sessionName: string) => Promise<boolean>;
  /** Human label of a vault (team name); `null` falls back to the folder name. */
  labelFor?: (vaultPath: string) => Promise<string | null>;
  /** Page reader (tests). */
  readPages?: (vaultPath: string) => Promise<FreshnessPage[]>;
}

/** Outcome of one vault's pass. */
export interface WikiFreshnessNightlyResult {
  vaultPath: string;
  findings: FreshnessFindings;
  /** WorkItem created this run. */
  workItemId?: string;
  target?: string;
  /** Why no WorkItem was created. */
  skipped?: 'nothing_found' | 'same_as_raised' | 'no_pool' | 'no_lead' | 'target_dormant' | 'dry_run' | 'first_pass';
  /** The rows handed over this run (a subset of `findings`). */
  raised?: FreshnessFindings;
}

/** Persisted per-vault state. */
interface FreshnessState {
  /** Epoch ms of the last pass */
  lastRunAt: number | null;
  /** Rows already handed to the lead (or learned on the first pass) that are still true */
  raised: string[];
  /** Title and a hash of the summary of each page as last seen */
  seen: Record<string, { title: string; summary: string }>;
}

const short = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12);

/** One key per row, so a row is handed over once. An edited page is keyed by its edit time: a later edit is a new row. */
const keyOf = {
  expired: (e: ExpiredClaim): string => `e|${e.page}|${e.due}|${short(e.text)}`,
  overdue: (o: OverdueReview): string => `o|${o.page}|${o.due}`,
  drift: (d: SummaryDrift): string => `d|${d.page}|${short(d.titleNow)}`,
  changed: (c: ChangedPage, modifiedMs: number): string => `c|${c.page}|${modifiedMs}`,
};

/**
 * The keys of every row in a list of findings.
 *
 * @param f - Findings
 * @param modified - Edit time per page, for edited pages
 * @returns Keys
 */
export function rowKeys(f: FreshnessFindings, modified: ReadonlyMap<string, number> = new Map()): string[] {
  return [
    ...f.expired.map(keyOf.expired),
    ...f.overdue.map(keyOf.overdue),
    ...f.drift.map(keyOf.drift),
    ...f.changed.map((c) => keyOf.changed(c, modified.get(c.page) ?? 0)),
  ];
}

/**
 * The rows not handed over before.
 *
 * @param f - Findings
 * @param raised - Keys already handed over
 * @param modified - Edit time per page
 * @returns The new rows only
 */
export function newRows(f: FreshnessFindings, raised: ReadonlySet<string>, modified: ReadonlyMap<string, number> = new Map()): FreshnessFindings {
  return {
    expired: f.expired.filter((e) => !raised.has(keyOf.expired(e))),
    overdue: f.overdue.filter((o) => !raised.has(keyOf.overdue(o))),
    drift: f.drift.filter((d) => !raised.has(keyOf.drift(d))),
    changed: f.changed.filter((c) => !raised.has(keyOf.changed(c, modified.get(c.page) ?? 0))),
  };
}

/**
 * The lead's brief: what is out of date, with the lines, and how to fix it.
 *
 * @param f - Findings
 * @returns Markdown
 */
export function renderBrief(f: FreshnessFindings): string {
  const cap = <T>(rows: readonly T[]): T[] => rows.slice(0, C.MAX_ROWS_PER_SECTION);
  const more = (n: number): string[] => (n > C.MAX_ROWS_PER_SECTION ? [`- … and ${n - C.MAX_ROWS_PER_SECTION} more (run \`wiki-lint\` for the full list)`] : []);
  const out: string[] = [];
  if (f.expired.length > 0) {
    out.push('### Sentences past their check-by date', '', ...cap(f.expired).map((e) => `- \`${e.page}\` line ${e.line} (due ${e.due}): ${e.text}`), ...more(f.expired.length), '');
  }
  if (f.drift.length > 0) {
    out.push('### Title changed, summary did not', '', ...cap(f.drift).map((d) => `- \`${d.page}\`: title was "${d.titleWas}", is "${d.titleNow}"; summary still reads "${d.summary}"`), ...more(f.drift.length), '');
  }
  if (f.changed.length > 0) {
    out.push(
      '### Edited in the last day: read these side by side',
      '',
      ...cap(f.changed).map((c) => `- \`${c.page}\` (${c.title})${c.related.length > 0 ? ` next to ${c.related.map((r) => `\`${r}\``).join(', ')}` : ''}`),
      ...more(f.changed.length),
      '',
    );
  }
  if (f.overdue.length > 0) {
    out.push('### Pages past review_by', '', ...cap(f.overdue).map((o) => `- \`${o.page}\` (due ${o.due}, ${o.daysOverdue} day${o.daysOverdue === 1 ? '' : 's'} ago)`), ...more(f.overdue.length), '');
  }
  out.push(
    '### What to do',
    '',
    '- Check each item against what is true now. Where the page is right, move the date forward (or drop `review_by` from a page that is a snapshot of one week and is not meant to stay current).',
    '- Where two pages disagree, quote both lines and settle it from the later date or the original document.',
    '- Fix by adding a dated correction next to the old wording; keep the old wording. In an owner\'s personal vault, list the corrections and ask before changing a content page.',
    '- What you cannot settle goes to the owner as one short question, not as this list.',
  );
  return out.join('\n').trim();
}

/**
 * Nightly freshness hand-off per vault.
 */
export class WikiFreshnessNightlyService {
  private static instance: WikiFreshnessNightlyService | null = null;
  private readonly logger: ComponentLogger;
  private readonly pool: FreshnessPool | null;
  private readonly resolveTarget: ((vaultPath: string) => Promise<string | null>) | null;
  private readonly isTargetAwake: ((sessionName: string) => Promise<boolean>) | null;
  private readonly labelFor: ((vaultPath: string) => Promise<string | null>) | null;
  private readonly readPages: (vaultPath: string) => Promise<FreshnessPage[]>;

  constructor(opts: WikiFreshnessNightlyOptions = {}) {
    this.logger = LoggerService.getInstance().createComponentLogger('WikiFreshness');
    this.pool = opts.pool ?? null;
    this.resolveTarget = opts.resolveTarget ?? null;
    this.isTargetAwake = opts.isTargetAwake ?? null;
    this.labelFor = opts.labelFor ?? null;
    this.readPages = opts.readPages ?? readFreshnessPages;
  }

  static getInstance(): WikiFreshnessNightlyService {
    if (!this.instance) this.instance = new WikiFreshnessNightlyService();
    return this.instance;
  }

  /** Wire the production instance (built with a pool and a lead resolver). */
  static setInstance(next: WikiFreshnessNightlyService | null): void {
    this.instance = next;
  }

  /**
   * Run one vault's pass.
   *
   * @param vaultPath - Vault root
   * @param opts - Dry run and clock
   * @returns What was found and whether the lead got it
   */
  async run(vaultPath: string, opts: { dryRun?: boolean; now?: number } = {}): Promise<WikiFreshnessNightlyResult> {
    const now = opts.now ?? Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const state = await this.readState(vaultPath);
    const pages = await this.readPages(vaultPath);
    const firstPass = state.lastRunAt === null;
    if (pages.length === 0 && firstPass) {
      return { vaultPath, findings: { expired: [], overdue: [], drift: [], changed: [] }, skipped: 'nothing_found' };
    }
    const dated = pages.some((p) => p.frontmatter[C.REVIEW_BY_KEY] !== undefined || CHECK_BY_RE.test(p.body));
    const since = Math.max(state.lastRunAt ?? 0, now - C.WINDOW_MS);

    const drift: SummaryDrift[] = [];
    const seen: FreshnessState['seen'] = {};
    for (const p of pages) {
      const title = String(p.frontmatter.title ?? '').trim();
      const summary = String(p.frontmatter.summary ?? '').trim();
      seen[p.path] = { title, summary: summary ? short(summary) : '' };
      const was = state.seen[p.path];
      if (was && title && summary && was.title && was.title !== title && was.summary === short(summary) && !p.frontmatter.superseded_by) {
        drift.push({ page: p.path, titleWas: was.title, titleNow: title, summary: summary.slice(0, C.MAX_LINE_CHARS), changedAt: new Date(p.modifiedMs).toISOString() });
      }
    }
    const findings: FreshnessFindings = {
      expired: expiredClaims(pages, today),
      overdue: overdueReviews(pages, today),
      drift,
      // A page edited alone has nothing to contradict.
      changed: firstPass || !dated ? [] : changedPages(pages, since).filter((c) => c.related.length > 0),
    };
    const result: WikiFreshnessNightlyResult = { vaultPath, findings };
    const total = findings.expired.length + findings.overdue.length + findings.drift.length + findings.changed.length;
    const modified = new Map(pages.map((p) => [p.path, p.modifiedMs]));
    const already = new Set(state.raised);
    const fresh = newRows(findings, already, modified);
    const freshTotal = fresh.expired.length + fresh.overdue.length + fresh.drift.length + fresh.changed.length;
    const target = await this.targetFor(vaultPath);
    if (target) result.target = target;

    if (total === 0) result.skipped = 'nothing_found';
    // The first pass only learns the vault: what was already out of date
    // before this existed is a review to ask for (`wiki-lint` lists it),
    // not a surprise chore.
    else if (firstPass) result.skipped = 'first_pass';
    else if (freshTotal === 0) result.skipped = 'same_as_raised';
    else if (opts.dryRun) result.skipped = 'dry_run';
    else if (!this.pool) result.skipped = 'no_pool';
    else if (!target) result.skipped = 'no_lead';
    else if (!(await this.targetAwake(target))) result.skipped = 'target_dormant';
    else {
      const wi = this.buildWorkItem(vaultPath, target, fresh, await this.label(vaultPath), today);
      await this.pool.addToPool(wi);
      result.workItemId = wi.id;
      result.raised = fresh;
    }

    if (!opts.dryRun) {
      // Rows the lead never got (dormant, no lead) are raised by a later
      // pass; rows no longer true are forgotten, so they can be raised again.
      const current = new Set(rowKeys(findings, modified));
      const given = result.workItemId || result.skipped === 'first_pass';
      const raised = given ? [...current] : state.raised.filter((k) => current.has(k));
      await atomicWriteJson(this.statePath(vaultPath), { lastRunAt: now, raised, seen } satisfies FreshnessState);
    }
    if (total > 0) {
      this.logger.info('Wiki freshness pass', {
        vaultPath,
        expired: findings.expired.length,
        overdue: findings.overdue.length,
        drift: findings.drift.length,
        changed: findings.changed.length,
        target: target ?? null,
        workItemId: result.workItemId ?? null,
        skipped: result.skipped ?? null,
      });
    }
    return result;
  }

  /**
   * Run every vault in a list; failures are logged per vault.
   *
   * @param vaults - Vault roots
   * @param opts - Passed to {@link run}
   * @returns One result per vault that did not throw
   */
  async runAll(vaults: readonly string[], opts: { dryRun?: boolean; now?: number } = {}): Promise<WikiFreshnessNightlyResult[]> {
    const out: WikiFreshnessNightlyResult[] = [];
    for (const vaultPath of vaults) {
      try {
        out.push(await this.run(vaultPath, opts));
      } catch (err) {
        this.logger.warn('Wiki freshness failed for vault (non-fatal)', { vaultPath, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------

  private buildWorkItem(vaultPath: string, target: string, f: FreshnessFindings, label: string, today: string): WorkItem {
    const counts = [
      f.expired.length > 0 ? `${f.expired.length} sentence${f.expired.length === 1 ? '' : 's'} past check-by` : '',
      f.drift.length > 0 ? `${f.drift.length} title/summary mismatch${f.drift.length === 1 ? '' : 'es'}` : '',
      f.changed.length > 0 ? `${f.changed.length} edited page${f.changed.length === 1 ? '' : 's'} to compare` : '',
      f.overdue.length > 0 ? `${f.overdue.length} page${f.overdue.length === 1 ? '' : 's'} past review_by` : '',
    ].filter(Boolean).join(', ');
    return createWorkItem({
      type: 'delegate',
      owner: target === ORCHESTRATOR_SESSION_NAME ? 'orchestrator' : 'team_lead',
      target,
      title: `Wiki out of date — ${label} (${counts})`,
      description: `The ${label} vault (${vaultPath}) has ${counts}. Check each against what is true now and add dated corrections; the brief lists the lines.`,
      briefMarkdown: `# Wiki freshness ${today} — ${label}\n\nVault: \`${vaultPath}\`\n\n${renderBrief(f)}`,
      maxRetries: 1,
      metadata: { kind: C.WORKITEM_KIND, vaultPath, day: today, autoCreated: true },
    });
  }

  /** The vault's lead; only the global vault falls back to the orchestrator. */
  private async targetFor(vaultPath: string): Promise<string | null> {
    const fallback = vaultKind(vaultPath) === 'global' ? ORCHESTRATOR_SESSION_NAME : null;
    if (!this.resolveTarget) return fallback;
    try {
      return (await this.resolveTarget(vaultPath)) ?? fallback;
    } catch {
      return fallback;
    }
  }

  private async label(vaultPath: string): Promise<string> {
    try {
      const named = this.labelFor ? await this.labelFor(vaultPath) : null;
      if (named && named.trim()) return named.trim();
    } catch {
      /* fall through */
    }
    return vaultLabel(vaultPath);
  }

  /** Errors count as dormant: a chore is never worth risking a wake. */
  private async targetAwake(target: string): Promise<boolean> {
    if (!this.isTargetAwake) return true;
    try {
      return await this.isTargetAwake(target);
    } catch {
      return false;
    }
  }

  private statePath(vaultPath: string): string {
    return path.join(vaultPath, C.STATE_FILE);
  }

  private async readState(vaultPath: string): Promise<FreshnessState> {
    const data = await safeReadJson<Partial<FreshnessState> | null>(this.statePath(vaultPath), null);
    return {
      lastRunAt: typeof data?.lastRunAt === 'number' ? data.lastRunAt : null,
      raised: Array.isArray(data?.raised) ? data.raised.filter((k): k is string => typeof k === 'string') : [],
      seen: data?.seen && typeof data.seen === 'object' ? (data.seen as FreshnessState['seen']) : {},
    };
  }
}
