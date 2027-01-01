/**
 * Wiki freshness — the checks behind "it was decided, and the old page
 * still says otherwise".
 *
 * 2027-01-01, the owner's vault, Q4 review: a contract signed on 10/12 was
 * still "unsigned" on four pages, a course cancelled on 11/17 still looked
 * scheduled, and a page whose title had been corrected kept the old claim
 * in its summary. 127 pages had to be read in full to find 14 of those.
 * None of it needed judgment to *find*:
 *
 *   - **overdue reviews** — a page's `review_by` date has passed;
 *   - **expired claims** — one sentence carries `<!-- check-by: DATE -->`
 *     and the date has passed (the page as a whole may be fine);
 *   - **summary drift** — the title changed in an edit and the summary did
 *     not;
 *   - **changed pages** — what was edited lately, with the pages it links
 *     to, links from and shares a title with: the only pages worth reading
 *     side by side for a contradiction;
 *   - **decision impact** — given the words of a decision, the lines across
 *     the vault that still talk about it.
 *
 * Everything here reads; nothing writes. No LLM.
 *
 * @module services/wiki/wiki-freshness
 */

import * as fs from 'fs/promises';
import { WIKI_FRESHNESS_CONSTANTS as C } from '../../constants.js';
import { parsePage } from './wiki-page.js';
import { walkCuratedPages, isSeedFile } from './wiki-vault-walk.js';
import { WikiHistoryService } from './wiki-history.service.js';

/** A page as the checks read it. */
export interface FreshnessPage {
  /** POSIX path relative to the vault root */
  path: string;
  frontmatter: Record<string, unknown>;
  body: string;
  /** Filesystem mtime, ms */
  modifiedMs: number;
}

/** A page whose `review_by` date has passed. */
export interface OverdueReview {
  page: string;
  /** `YYYY-MM-DD` */
  due: string;
  daysOverdue: number;
}

/** One sentence whose `check-by` date has passed. */
export interface ExpiredClaim {
  page: string;
  /** 1-based line in the file's body */
  line: number;
  /** The line without the marker */
  text: string;
  /** `YYYY-MM-DD` */
  due: string;
}

/** A page whose title changed while its summary stayed. */
export interface SummaryDrift {
  page: string;
  titleWas: string;
  titleNow: string;
  summary: string;
  /** When the title was changed (ISO), when known */
  changedAt: string;
}

/** A recently edited page and the pages to read beside it. */
export interface ChangedPage {
  page: string;
  title: string;
  /** Pages it links to, that link to it, or that share its title words */
  related: string[];
}

/** One line that still talks about a decision's subject. */
export interface ImpactLine {
  /** 1-based line in the file's body */
  line: number;
  text: string;
  /** Which of the given words it holds */
  matched: string[];
  /** True when it holds one of the old phrasings */
  old: boolean;
}

/** A page a decision touches. */
export interface ImpactPage {
  page: string;
  title: string;
  lines: ImpactLine[];
}

/** What to look for after a decision. */
export interface ImpactQuery {
  /** Names of the thing decided about (any one is enough for a line to count) */
  terms: readonly string[];
  /** How the old state was worded ("unsigned", "未签"); such lines come first */
  oldPhrases?: readonly string[];
  /** Pages to leave out (the page that records the decision) */
  exclude?: readonly string[];
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const MARKER_RE = /<!--\s*(?:check-by|recheck)\s*:\s*(\d{4}-\d{2}-\d{2})\s*-->/i;
const LINK_RE = /\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g;

/**
 * A date a page wrote (`2027-03-31`, a YAML date, or an ISO time) as a day.
 *
 * @param value - Frontmatter value
 * @returns `YYYY-MM-DD`, or null when it is not a date
 */
export function dayOf(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  if (typeof value !== 'string') return null;
  const m = value.trim().match(DATE_RE);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(t) ? null : `${m[1]}-${m[2]}-${m[3]}`;
}

const isSuperseded = (p: FreshnessPage): boolean => typeof p.frontmatter.superseded_by === 'string' && p.frontmatter.superseded_by.trim() !== '';
const titleOf = (p: FreshnessPage): string =>
  String(p.frontmatter.title ?? p.body.match(/^#\s+(.+)$/m)?.[1] ?? p.path.split('/').pop()?.replace(/\.md$/, '') ?? p.path).trim();
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

/**
 * Pages whose `review_by` date has passed. A superseded page is not owed a
 * review.
 *
 * @param pages - The vault's pages
 * @param today - `YYYY-MM-DD`
 * @returns Overdue pages, longest overdue first
 */
export function overdueReviews(pages: readonly FreshnessPage[], today: string): OverdueReview[] {
  const out: OverdueReview[] = [];
  for (const p of pages) {
    if (isSuperseded(p)) continue;
    const due = dayOf(p.frontmatter[C.REVIEW_BY_KEY]);
    if (due && due < today) out.push({ page: p.path, due, daysOverdue: daysBetween(due, today) });
  }
  return out.sort((a, b) => a.due.localeCompare(b.due) || a.page.localeCompare(b.page));
}

/**
 * Sentences marked `<!-- check-by: DATE -->` whose date has passed.
 *
 * @param pages - The vault's pages
 * @param today - `YYYY-MM-DD`
 * @returns Expired sentences, oldest first
 */
export function expiredClaims(pages: readonly FreshnessPage[], today: string): ExpiredClaim[] {
  const out: ExpiredClaim[] = [];
  for (const p of pages) {
    if (isSuperseded(p)) continue;
    const lines = p.body.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(MARKER_RE);
      if (!m || m[1] >= today) continue;
      out.push({ page: p.path, line: i + 1, text: lines[i].replace(MARKER_RE, '').trim().slice(0, C.MAX_LINE_CHARS), due: m[1] });
    }
  }
  return out.sort((a, b) => a.due.localeCompare(b.due) || a.page.localeCompare(b.page) || a.line - b.line);
}

/**
 * Whether an edit changed the title and left the summary as it was.
 *
 * @param now - The page today
 * @param before - The page before its latest edit
 * @param changedAt - When that edit was made
 * @returns The drift, or null
 */
export function summaryDriftOf(now: FreshnessPage, before: Pick<FreshnessPage, 'frontmatter' | 'body'>, changedAt: string): SummaryDrift | null {
  const summary = String(now.frontmatter.summary ?? '').trim();
  const titleNow = String(now.frontmatter.title ?? '').trim();
  const titleWas = String(before.frontmatter.title ?? '').trim();
  if (!summary || !titleNow || !titleWas || titleNow === titleWas) return null;
  if (String(before.frontmatter.summary ?? '').trim() !== summary) return null;
  return { page: now.path, titleWas, titleNow, summary: summary.slice(0, C.MAX_LINE_CHARS), changedAt };
}

/** Wikilink targets of a page, lower-cased, without folder or extension. */
function linksOf(body: string): Set<string> {
  const out = new Set<string>();
  for (const m of body.matchAll(LINK_RE)) {
    const target = m[1].trim().split('/').pop()?.replace(/\.md$/i, '').toLowerCase();
    if (target) out.add(target);
  }
  return out;
}

/** Words of a title worth matching on: latin words and CJK pairs. */
function titleKeys(title: string): Set<string> {
  const out = new Set<string>();
  for (const w of title.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? []) if (!C.TITLE_STOP_WORDS.includes(w)) out.add(w);
  for (const run of title.match(/[\u3400-\u9fff]{2,}/g) ?? []) for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
  return out;
}

/**
 * Pages edited since a moment, each with the pages to read beside it.
 *
 * @param pages - The vault's pages
 * @param sinceMs - Edited after this (epoch ms)
 * @returns Changed pages, newest first, capped
 */
export function changedPages(pages: readonly FreshnessPage[], sinceMs: number): ChangedPage[] {
  const live = pages.filter((p) => !isSuperseded(p));
  const slug = (p: FreshnessPage): string => (p.path.split('/').pop() ?? p.path).replace(/\.md$/i, '').toLowerCase();
  const links = new Map(live.map((p) => [p.path, linksOf(p.body)]));
  const keys = new Map(live.map((p) => [p.path, titleKeys(titleOf(p))]));
  const out: ChangedPage[] = [];
  for (const p of [...live].filter((x) => x.modifiedMs > sinceMs).sort((a, b) => b.modifiedMs - a.modifiedMs).slice(0, C.MAX_CHANGED_PAGES)) {
    const mine = links.get(p.path) ?? new Set<string>();
    const myKeys = keys.get(p.path) ?? new Set<string>();
    const scored: Array<{ path: string; score: number }> = [];
    for (const q of live) {
      if (q.path === p.path) continue;
      let score = 0;
      if (mine.has(slug(q))) score += 3;
      if (links.get(q.path)?.has(slug(p))) score += 3;
      let shared = 0;
      for (const k of keys.get(q.path) ?? []) if (myKeys.has(k)) shared++;
      if (shared >= C.MIN_SHARED_TITLE_KEYS) score += shared;
      if (score > 0) scored.push({ path: q.path, score });
    }
    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    out.push({ page: p.path, title: titleOf(p), related: scored.slice(0, C.MAX_RELATED_PER_PAGE).map((s) => s.path) });
  }
  return out;
}

/**
 * The lines across the vault that still talk about what was decided. A line
 * that already carries a dated correction is left out.
 *
 * @param pages - The vault's pages
 * @param query - The subject's names, the old wordings, and pages to leave out
 * @returns Pages with their lines: old wordings first, then most lines
 */
export function decisionImpact(pages: readonly FreshnessPage[], query: ImpactQuery): ImpactPage[] {
  const norm = (s: string): string => s.toLowerCase().trim();
  const terms = [...new Set(query.terms.map(norm).filter((t) => t.length >= C.MIN_TERM_CHARS))];
  const olds = [...new Set((query.oldPhrases ?? []).map(norm).filter((t) => t.length >= C.MIN_TERM_CHARS))];
  if (terms.length === 0) return [];
  const exclude = new Set((query.exclude ?? []).map((e) => e.replace(/\\/g, '/').replace(/^\/+/, '')));
  const out: ImpactPage[] = [];
  for (const p of pages) {
    if (isSuperseded(p) || exclude.has(p.path)) continue;
    const title = titleOf(p);
    const titleHit = terms.some((t) => norm(title).includes(t));
    const lines: ImpactLine[] = [];
    const body = p.body.split('\n');
    for (let i = 0; i < body.length; i++) {
      const low = norm(body[i]);
      if (!low || C.CORRECTION_RE.test(body[i])) continue;
      const matched = terms.filter((t) => low.includes(t));
      const old = olds.some((o) => low.includes(o));
      // On a page about the subject, the old wording alone is enough.
      if (matched.length === 0 && !(titleHit && old)) continue;
      lines.push({ line: i + 1, text: body[i].trim().slice(0, C.MAX_LINE_CHARS), matched, old });
    }
    const summary = String(p.frontmatter.summary ?? '');
    if (summary && (terms.some((t) => norm(summary).includes(t)) || titleHit) && olds.some((o) => norm(summary).includes(o))) {
      lines.unshift({ line: 0, text: `summary: ${summary.trim().slice(0, C.MAX_LINE_CHARS)}`, matched: terms.filter((t) => norm(summary).includes(t)), old: true });
    }
    if (lines.length === 0) continue;
    lines.sort((a, b) => Number(b.old) - Number(a.old) || a.line - b.line);
    out.push({ page: p.path, title, lines: lines.slice(0, C.MAX_LINES_PER_PAGE) });
  }
  const olds1 = (x: ImpactPage): number => x.lines.filter((l) => l.old).length;
  return out.sort((a, b) => olds1(b) - olds1(a) || b.lines.length - a.lines.length || a.page.localeCompare(b.page)).slice(0, C.MAX_IMPACT_PAGES);
}

/**
 * Read a vault's curated pages for the checks. Index, log and readme files
 * are left out; an unreadable file is skipped.
 *
 * @param vaultPath - Vault root
 * @returns The pages
 */
export async function readFreshnessPages(vaultPath: string): Promise<FreshnessPage[]> {
  const out: FreshnessPage[] = [];
  for (const ref of await walkCuratedPages(vaultPath)) {
    if (isSeedFile(ref.relativePath)) continue;
    try {
      const [raw, stat] = await Promise.all([fs.readFile(ref.absPath, 'utf8'), fs.stat(ref.absPath)]);
      const { frontmatter, body } = parsePage(raw);
      out.push({ path: ref.relativePath, frontmatter: frontmatter as Record<string, unknown>, body, modifiedMs: stat.mtimeMs });
    } catch {
      /* skip */
    }
  }
  return out;
}

/**
 * Pages whose latest recorded edit changed the title and kept the summary.
 * Only pages edited in the window are opened, so a large vault stays cheap.
 *
 * @param vaultPath - Vault root
 * @param pages - The vault's pages
 * @param sinceMs - Only pages edited after this
 * @param history - History reader (tests)
 * @returns Drifts, newest first
 */
export async function summaryDrifts(
  vaultPath: string,
  pages: readonly FreshnessPage[],
  sinceMs: number,
  history: WikiHistoryService = new WikiHistoryService(),
): Promise<SummaryDrift[]> {
  const out: SummaryDrift[] = [];
  for (const p of pages) {
    if (p.modifiedMs <= sinceMs || isSuperseded(p)) continue;
    try {
      const [latest] = await history.list(vaultPath, p.path);
      if (!latest) continue;
      const before = parsePage(await history.read(latest.file));
      const drift = summaryDriftOf(p, { frontmatter: before.frontmatter as Record<string, unknown>, body: before.body }, latest.at);
      if (drift) out.push(drift);
    } catch {
      /* skip */
    }
  }
  return out.sort((a, b) => b.changedAt.localeCompare(a.changedAt));
}
