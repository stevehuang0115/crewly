/**
 * What the owner decided about finished work, kept beside the team's standard
 * pack (specs/2026-12-29-owner-feedback-and-goal-lock.md).
 *
 * A pack says what good is before the work starts. The owner's accept and
 * send-back decisions say whether the pack measures what the owner means.
 * They are shown to the authors and the verifier of every later run, and when
 * the owner disagrees with the verifier more than once on the same pack
 * version, the pack is said to have drifted.
 *
 * Pure: no reads, no writes. The store keeps the file.
 *
 * @module services/crewly-workflow/workflow-standard-feedback
 */

import { acceptBarOf } from './workflow-standard.js';
import type { StandardFeedback, StandardFeedbackSummary, WorkflowDefinition } from './workflow.types.js';

/** Most decisions kept in a pack's feedback file. */
export const FEEDBACK_KEPT = 200;
/** Decisions quoted in a run brief and returned with the pack's state. */
export const FEEDBACK_SHOWN = 8;
/** Disagreements between owner and verifier on one pack version that mean the pack has drifted. */
export const FEEDBACK_DRIFT_AT = 2;
/** Longest note kept with a decision. */
export const FEEDBACK_NOTE_MAX = 1000;
/** Most owner decisions kept on one run. */
export const RUN_OWNER_VERDICTS_KEPT = 50;

/** What a caller sent as the owner's decision, checked. */
export interface OwnerVerdictInput {
  verdict: 'accepted' | 'rejected';
  item?: string;
  title?: string;
  ref?: string;
  note?: string;
  /** Keep the accepted piece as a good example of the pack */
  keep: boolean;
}

function line(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

/**
 * Checks the body of an owner's decision on a run's work.
 *
 * @param raw - `{ verdict: accepted | rejected, item?, title?, ref?, note?, keep? }`
 * @returns The decision, or what is wrong with it
 */
export function readOwnerVerdict(raw: unknown): { value: OwnerVerdictInput } | { error: string } {
  const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const word = typeof b.verdict === 'string' ? b.verdict.trim().toLowerCase() : '';
  if (word !== 'accepted' && word !== 'rejected') return { error: 'verdict must be "accepted" or "rejected"' };
  const note = typeof b.note === 'string' ? b.note.trim().slice(0, FEEDBACK_NOTE_MAX) : '';
  const item = line(b.item, 120);
  const title = line(b.title, 200);
  const ref = line(b.ref, 2000);
  const keep = b.keep === true;
  if (keep && word !== 'accepted') return { error: 'keep is for accepted work: only a piece the owner accepted becomes a good example' };
  if (keep && (!title || !ref)) return { error: 'keep needs a title and a link or path (ref), so the example can be found again' };
  return { value: { verdict: word, ...(item ? { item } : {}), ...(title ? { title } : {}), ...(ref ? { ref } : {}), ...(note ? { note } : {}), keep } };
}

/**
 * Whether the owner and the verifier disagreed: the verifier's score passed
 * a piece the owner sent back, or failed one the owner accepted.
 *
 * @param feedback - One decision
 * @param bar - The lowest score the verifier accepts
 * @returns True on a disagreement; false when they agree or when there is no score to compare
 */
export function feedbackDisagrees(feedback: Pick<StandardFeedback, 'verdict' | 'score'>, bar: number | undefined): boolean {
  if (bar === undefined || typeof feedback.score !== 'number') return false;
  return feedback.verdict === 'rejected' ? feedback.score >= bar : feedback.score < bar;
}

/**
 * Sums up the owner's decisions for a pack.
 *
 * Only decisions the owner recorded themselves, on the pack version in use,
 * count toward drift: a decision an agent passed on is shown but proves
 * nothing, and a disagreement on an older version was the reason that
 * version changed.
 *
 * @param def - The workflow
 * @param entries - Every kept decision, oldest first
 * @param packVersion - The pack's version now
 * @returns Counts, whether the pack has drifted, and the newest decisions (newest first)
 */
export function summarizeFeedback(def: WorkflowDefinition, entries: readonly StandardFeedback[], packVersion: number): StandardFeedbackSummary {
  const bar = acceptBarOf(def);
  const disagreements = entries.filter((f) => !f.relayed && f.packVersion === packVersion && feedbackDisagrees(f, bar)).length;
  return {
    accepted: entries.filter((f) => f.verdict === 'accepted').length,
    rejected: entries.filter((f) => f.verdict === 'rejected').length,
    disagreements,
    drift: disagreements >= FEEDBACK_DRIFT_AT,
    latest: [...entries].reverse().slice(0, FEEDBACK_SHOWN),
  };
}

/**
 * The lines of a run brief that pass the owner's earlier decisions on to the
 * authors and the verifier.
 *
 * @param def - The workflow
 * @param summary - The pack's feedback; nothing is rendered without decisions
 * @returns Markdown lines
 */
export function renderFeedbackForBrief(def: WorkflowDefinition, summary: StandardFeedbackSummary | undefined): string[] {
  if (!summary || summary.latest.length === 0) return [];
  const bar = acceptBarOf(def);
  const lines: string[] = ['', '## What the owner decided on earlier work'];
  lines.push('Give these to the authors and to the verifier together with the pack. The criteria still decide the score; these show how the owner reads them.');
  for (const f of summary.latest) {
    const what = f.title || f.item || `run ${f.runId.slice(0, 8)}`;
    const scored = typeof f.score === 'number' ? ` (the verifier gave it ${f.score})` : '';
    const said = f.note ? `: "${f.note}"` : '';
    const via = f.relayed ? ` [passed on by ${f.by}, not recorded by the owner]` : '';
    const where = f.ref ? ` ${f.ref}` : '';
    lines.push(`- ${f.at.slice(0, 10)} ${f.verdict === 'accepted' ? 'Accepted' : 'Sent back'}: ${what}${where}${scored}${said}${via}`);
  }
  const missed = summary.latest.filter((f) => !f.relayed && feedbackDisagrees(f, bar));
  if (missed.some((f) => f.verdict === 'rejected')) {
    lines.push('', 'A piece with the fault the owner named when sending work back does not pass, whatever its total. The verifier names that fault in the scorecard when it sees it again.');
  }
  if (summary.drift) {
    lines.push(
      '',
      `The owner disagreed with the verifier ${summary.disagreements} times on this version of the pack. The pack no longer measures what the owner means. Before new work is judged, tell the owner so in one message, and have the criteria revised (\`crewly workflow standard ${def.id} --team <team id> --research\`). A changed criterion goes back to the owner for a yes.`,
    );
  }
  return lines;
}
