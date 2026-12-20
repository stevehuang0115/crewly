/**
 * Memory of cleanup keep decisions.
 *
 * A cleanup review lists pages; whatever the reviewer does not delete is a
 * "keep". Without a record the rule-based scan flags those pages again in the
 * very next batch. Like the ticket review's "already sent" memory, each
 * decision is stored with the time it was made and expires after a hold — and,
 * because a keep is a judgement about what the page said, it also lapses as
 * soon as the page's content changes.
 *
 * The record lives in the vault, next to the cleanup archive.
 *
 * @module services/wiki/wiki-cleanup-keeps
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { createHash } from 'crypto';
import { WIKI_CLEANUP_KEEP_CONSTANTS } from '../../constants.js';
import { atomicWriteJson, safeReadJson } from '../../utils/file-io.utils.js';
import type { ComponentLogger } from '../core/logger.service.js';

/** How long one keep decision holds, in ms. */
export const WIKI_CLEANUP_KEEP_HOLD_MS = WIKI_CLEANUP_KEEP_CONSTANTS.HOLD_DAYS * 24 * 60 * 60 * 1000;

/** One remembered keep decision. */
export interface WikiCleanupKeep {
  /** Hash of the page as the reviewer saw it ({@link hashPageContent}) */
  contentHash: string;
  /** When the review decided to keep it (ISO) */
  keptAt: string;
  /** The review that decided (WorkItem id) */
  reviewId: string;
}

/** Keep decisions by page path (relative to the vault root). */
export type WikiCleanupKeeps = Record<string, WikiCleanupKeep>;

interface KeepsFile {
  version: number;
  pages: WikiCleanupKeeps;
}

/** A page a review listed, with the content it had when listed. */
export interface ReviewedPage {
  relPath: string;
  contentHash: string;
}

/** A finished review: which pages it listed and when it finished. */
export interface WikiCleanupReview {
  vaultPath: string;
  reviewId: string;
  /** When the review finished (ISO); the hold counts from here */
  keptAt: string;
  pages: ReviewedPage[];
}

/**
 * Hash a page's raw file content.
 *
 * @param raw - The whole file, frontmatter included
 * @returns Hex digest
 */
export function hashPageContent(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/**
 * Whether a keep decision still covers a page.
 *
 * @param keep - The remembered decision, if any
 * @param contentHash - Hash of the page now
 * @param nowMs - Current time
 * @returns True while the content is unchanged and the hold has not run out
 */
export function isKeepInForce(keep: WikiCleanupKeep | undefined, contentHash: string, nowMs: number): boolean {
  if (!keep || keep.contentHash !== contentHash) return false;
  const keptMs = Date.parse(keep.keptAt);
  return Number.isFinite(keptMs) && nowMs - keptMs < WIKI_CLEANUP_KEEP_HOLD_MS;
}

/**
 * Read a vault's keep decisions. A missing, unreadable or unknown-version file
 * reads as none, which only means pages get reviewed again.
 *
 * @param vaultPath - Vault root
 * @param logger - Logger for read problems
 * @returns Decisions by page path
 */
export async function loadKeeps(vaultPath: string, logger: ComponentLogger): Promise<WikiCleanupKeeps> {
  const file = await safeReadJson<Partial<KeepsFile>>(
    path.join(vaultPath, WIKI_CLEANUP_KEEP_CONSTANTS.FILENAME),
    {},
    logger,
  );
  if (file.version !== WIKI_CLEANUP_KEEP_CONSTANTS.VERSION || !file.pages) return {};
  return file.pages;
}

/**
 * Record the keeps of a finished review: every listed page that still exists
 * with the content it had when listed. A deleted page was not kept, and a page
 * edited since then has not been reviewed in its new form. Expired decisions
 * are dropped on write. Recording the same review again changes nothing.
 *
 * @param review - The finished review
 * @param nowMs - Current time
 * @param logger - Logger for read problems
 * @returns How many pages were newly recorded
 */
export async function recordKeeps(review: WikiCleanupReview, nowMs: number, logger: ComponentLogger): Promise<number> {
  const keptMs = Date.parse(review.keptAt);
  if (!Number.isFinite(keptMs) || nowMs - keptMs >= WIKI_CLEANUP_KEEP_HOLD_MS) return 0;

  const keeps = await loadKeeps(review.vaultPath, logger);
  const root = path.resolve(review.vaultPath) + path.sep;
  let recorded = 0;
  for (const page of review.pages) {
    const existing = keeps[page.relPath];
    // Already known from this review, or a later review has decided since.
    if (existing && (existing.reviewId === review.reviewId || Date.parse(existing.keptAt) >= keptMs)) continue;
    const abs = path.resolve(review.vaultPath, page.relPath);
    if (!abs.startsWith(root)) continue;
    let raw: string;
    try {
      raw = await fs.readFile(abs, 'utf8');
    } catch {
      continue;
    }
    if (hashPageContent(raw) !== page.contentHash) continue;
    keeps[page.relPath] = { contentHash: page.contentHash, keptAt: review.keptAt, reviewId: review.reviewId };
    recorded++;
  }
  if (recorded === 0) return 0;

  const live = Object.fromEntries(
    Object.entries(keeps).filter(([, k]) => nowMs - Date.parse(k.keptAt) < WIKI_CLEANUP_KEEP_HOLD_MS),
  );
  await atomicWriteJson(path.join(review.vaultPath, WIKI_CLEANUP_KEEP_CONSTANTS.FILENAME), {
    version: WIKI_CLEANUP_KEEP_CONSTANTS.VERSION,
    pages: live,
  } satisfies KeepsFile);
  return recorded;
}
