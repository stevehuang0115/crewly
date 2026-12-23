/**
 * WikiUsageService — the retrieval ledger.
 *
 * Every query against a vault appends one JSONL line: who asked, what,
 * which pages were read, and whether it was a miss (nothing relevant).
 * This is the only honest signal for "is the knowledge base alive":
 * pages nobody reads and questions nobody could answer both come out of
 * it, and the bookkeeping report turns them into work.
 *
 * @module services/wiki/wiki-usage.service
 */

import * as path from 'path';
import * as fs from 'fs/promises';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { WIKI_KB_CONSTANTS } from '../../constants.js';
import { isSeedFile, walkCuratedPages } from './wiki-vault-walk.js';

/** One retrieval event. */
export interface WikiUsageEvent {
  at: string;
  /**
   * `wiki-query` | `recall` | `search` | `page` for a read;
   * {@link WIKI_KB_CONSTANTS.USAGE_WRITE_VIA} for a write (`hits` is what was
   * written). A write is never counted as a query or as a page read.
   */
  via: string;
  agent: string;
  query: string;
  /** Vault-relative pages returned/read. */
  hits: string[];
  /** True when nothing relevant came back — a capture gap. */
  miss: boolean;
}

/** Aggregate over a window. */
export interface WikiUsageReport {
  windowDays: number;
  queries: number;
  misses: number;
  /** Distinct pages read at least once in the window. */
  pagesRead: number;
  /** Most-read pages, descending. */
  topPages: Array<{ path: string; reads: number }>;
  /** Queries that found nothing (deduped, most recent first). */
  missedQueries: string[];
  /** Agents that queried, with counts. */
  byAgent: Array<{ agent: string; queries: number }>;
  /**
   * Knowledge pages of the vault that no query read in the window (only with
   * `pageCounts`). Pages are the `.md` files under `llm-curated/` without the
   * index, the log, readme and schema files, proposals and archived logs.
   */
  unreadCount?: number;
  /**
   * Knowledge pages whose file last changed more than
   * {@link WIKI_KB_CONSTANTS.STALE_AFTER_DAYS} days ago (only with
   * `pageCounts`). The rule looks at the file's modification time, not at the
   * page's own `updated` field, so no page is opened to count it; it does not
   * depend on the report's window.
   */
  staleCount?: number;
  /** One agent's part of the window (only when an agent was asked for). */
  agent?: WikiAgentUsage;
}

/** What one agent did with a vault in the window. */
export interface WikiAgentUsage {
  /** The agent asked for, as the ledger names it (its session). */
  session: string;
  /** Queries it made. */
  queries: number;
  /** Of those, the ones that found nothing. */
  misses: number;
  /** The pages it read most, descending. */
  topPages: Array<{ path: string; reads: number }>;
  /**
   * How many times it wrote to the vault: pages it created or added to, and
   * entries it put in the activity log. Counted from the ledger, which records
   * writes since this field exists — earlier writes are not in it.
   */
  written: number;
  /** Distinct pages among those writes (the activity log counts as one). */
  writtenPages: number;
}

/** What {@link WikiUsageService.report} adds on request. */
export interface WikiUsageReportOptions {
  /** Count unread and stale pages (walks the vault's page list; cached briefly). */
  pageCounts?: boolean;
  /** Also report this agent's own queries, top pages and writes. */
  agent?: string;
}

/** A page of a vault and when its file last changed. */
interface PageStat {
  relativePath: string;
  mtimeMs: number;
}

/**
 * Appends and summarises `llm-curated/usage.jsonl` per vault.
 */
export class WikiUsageService {
  private static instance: WikiUsageService | null = null;
  private readonly logger: ComponentLogger;
  /** Page lists by vault, reused for {@link WIKI_KB_CONSTANTS.USAGE_PAGE_STATS_TTL_MS}. */
  private readonly pageStatsCache = new Map<string, { at: number; pages: Promise<PageStat[]> }>();

  constructor(private readonly now: () => Date = () => new Date()) {
    this.logger = LoggerService.getInstance().createComponentLogger('WikiUsage');
  }

  static getInstance(): WikiUsageService {
    if (!this.instance) this.instance = new WikiUsageService();
    return this.instance;
  }

  /** Test-only reset. */
  static _resetForTesting(): void {
    this.instance = null;
  }

  /**
   * Ledger path for a vault.
   *
   * @param vaultPath - Vault root
   * @returns `<vault>/llm-curated/usage.jsonl`
   */
  ledgerPath(vaultPath: string): string {
    return path.join(vaultPath, 'llm-curated', WIKI_KB_CONSTANTS.USAGE_FILENAME);
  }

  /**
   * Append one event. Never throws (a ledger failure must not fail a query).
   *
   * @param vaultPath - Vault root
   * @param event - Event fields (`at` is filled in)
   */
  async record(vaultPath: string, event: Omit<WikiUsageEvent, 'at'>): Promise<void> {
    const line = JSON.stringify({ at: this.now().toISOString(), ...event, query: event.query.slice(0, 300) }) + '\n';
    try {
      const file = this.ledgerPath(vaultPath);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, line, 'utf8');
      await this.rotateIfLarge(file);
    } catch (err) {
      this.logger.debug('usage ledger append failed (non-fatal)', { vaultPath, error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Read events in the last N days.
   *
   * @param vaultPath - Vault root
   * @param windowDays - Window (default {@link WIKI_KB_CONSTANTS.USAGE_WINDOW_DAYS})
   * @returns Events, oldest first
   */
  async events(vaultPath: string, windowDays: number = WIKI_KB_CONSTANTS.USAGE_WINDOW_DAYS): Promise<WikiUsageEvent[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.ledgerPath(vaultPath), 'utf8');
    } catch {
      return [];
    }
    const since = this.now().getTime() - windowDays * 24 * 3600 * 1000;
    const out: WikiUsageEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as WikiUsageEvent;
        if (Date.parse(e.at) >= since) out.push(e);
      } catch {
        /* skip corrupt line */
      }
    }
    return out;
  }

  /**
   * Record that an agent wrote to the vault (a page, or the activity log), so
   * the report can say who writes. Never throws.
   *
   * @param vaultPath - Vault root
   * @param agent - Session that wrote
   * @param relativePath - Vault-relative path written
   */
  async recordWrite(vaultPath: string, agent: string, relativePath: string): Promise<void> {
    await this.record(vaultPath, { via: WIKI_KB_CONSTANTS.USAGE_WRITE_VIA, agent, query: '', hits: [relativePath], miss: false });
  }

  /**
   * Summarise the window: read counts, misses, unread work.
   *
   * @param vaultPath - Vault root
   * @param windowDays - Window
   * @param options - Page counts and one agent's part, on request
   * @returns Report
   */
  async report(vaultPath: string, windowDays: number = WIKI_KB_CONSTANTS.USAGE_WINDOW_DAYS, options: WikiUsageReportOptions = {}): Promise<WikiUsageReport> {
    const all = await this.events(vaultPath, windowDays);
    const events = all.filter(isRead);
    const reads = new Map<string, number>();
    const byAgent = new Map<string, number>();
    const missed: string[] = [];
    for (const e of events) {
      for (const p of e.hits) reads.set(p, (reads.get(p) ?? 0) + 1);
      byAgent.set(e.agent, (byAgent.get(e.agent) ?? 0) + 1);
      if (e.miss) missed.push(e.query);
    }
    const report: WikiUsageReport = {
      windowDays,
      queries: events.length,
      misses: missed.length,
      pagesRead: reads.size,
      topPages: topPagesOf(reads),
      missedQueries: [...new Set(missed.reverse())].slice(0, 20),
      byAgent: [...byAgent.entries()].map(([agent, queries]) => ({ agent, queries })).sort((a, b) => b.queries - a.queries),
    };
    if (options.pageCounts) {
      const pages = await this.pageStats(vaultPath);
      const staleBefore = this.now().getTime() - WIKI_KB_CONSTANTS.STALE_AFTER_DAYS * DAY_MS;
      report.unreadCount = pages.filter((p) => !reads.has(p.relativePath)).length;
      report.staleCount = pages.filter((p) => p.mtimeMs < staleBefore).length;
    }
    if (options.agent) report.agent = agentUsage(options.agent, all);
    return report;
  }

  /**
   * The knowledge pages of a vault with the time each file last changed. One
   * directory walk and one `stat` per page — no page is opened — and the
   * result is reused for {@link WIKI_KB_CONSTANTS.USAGE_PAGE_STATS_TTL_MS}.
   *
   * @param vaultPath - Vault root
   * @returns Pages (empty for a vault without any)
   */
  private pageStats(vaultPath: string): Promise<PageStat[]> {
    const now = this.now().getTime();
    const cached = this.pageStatsCache.get(vaultPath);
    if (cached && now - cached.at < WIKI_KB_CONSTANTS.USAGE_PAGE_STATS_TTL_MS && now >= cached.at) return cached.pages;
    const pages = (async (): Promise<PageStat[]> => {
      const out: PageStat[] = [];
      for (const page of await walkCuratedPages(vaultPath)) {
        if (isSeedFile(page.relativePath)) continue;
        const stat = await fs.stat(page.absPath).catch(() => null);
        if (stat) out.push({ relativePath: page.relativePath, mtimeMs: stat.mtimeMs });
      }
      return out;
    })();
    this.pageStatsCache.set(vaultPath, { at: now, pages });
    // A walk that failed is not kept.
    pages.catch(() => this.pageStatsCache.delete(vaultPath));
    return pages;
  }

  /**
   * Pages never read in the window (given the full page list).
   *
   * @param vaultPath - Vault root
   * @param allPages - Vault-relative page paths
   * @param windowDays - Window
   * @returns Unread pages
   */
  async unreadPages(vaultPath: string, allPages: string[], windowDays: number = WIKI_KB_CONSTANTS.USAGE_WINDOW_DAYS): Promise<string[]> {
    const read = new Set<string>();
    for (const e of (await this.events(vaultPath, windowDays)).filter(isRead)) for (const p of e.hits) read.add(p);
    return allPages.filter((p) => !read.has(p));
  }

  private async rotateIfLarge(file: string): Promise<void> {
    const stat = await fs.stat(file).catch(() => null);
    if (!stat || stat.size <= WIKI_KB_CONSTANTS.USAGE_MAX_BYTES) return;
    const raw = await fs.readFile(file, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    await fs.writeFile(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n', 'utf8');
  }
}

/** One day in ms. */
const DAY_MS = 24 * 3600 * 1000;

/**
 * Whether a ledger line is a read (a query), not a write.
 *
 * @param e - Ledger event
 * @returns True for a read
 */
function isRead(e: WikiUsageEvent): boolean {
  return e.via !== WIKI_KB_CONSTANTS.USAGE_WRITE_VIA;
}

/**
 * The most-read pages of a tally.
 *
 * @param reads - Reads by page
 * @returns The top pages, descending
 */
function topPagesOf(reads: ReadonlyMap<string, number>): Array<{ path: string; reads: number }> {
  return [...reads.entries()]
    .map(([p, n]) => ({ path: p, reads: n }))
    .sort((a, b) => b.reads - a.reads || a.path.localeCompare(b.path))
    .slice(0, WIKI_KB_CONSTANTS.USAGE_TOP_PAGES);
}

/**
 * One agent's part of a window.
 *
 * @param agent - Session, as the ledger names it
 * @param events - Every ledger event of the window (reads and writes)
 * @returns Its queries, misses, top pages and writes
 */
function agentUsage(agent: string, events: readonly WikiUsageEvent[]): WikiAgentUsage {
  const reads = new Map<string, number>();
  const writtenPages = new Set<string>();
  let queries = 0;
  let misses = 0;
  let written = 0;
  for (const e of events) {
    if (e.agent !== agent) continue;
    if (!isRead(e)) {
      written += 1;
      for (const p of e.hits) writtenPages.add(p);
      continue;
    }
    queries += 1;
    if (e.miss) misses += 1;
    for (const p of e.hits) reads.set(p, (reads.get(p) ?? 0) + 1);
  }
  return { session: agent, queries, misses, topPages: topPagesOf(reads), written, writtenPages: writtenPages.size };
}
