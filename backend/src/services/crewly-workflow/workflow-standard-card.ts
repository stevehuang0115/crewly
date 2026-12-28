/**
 * The owner's card for a team's standard pack
 * (specs/2026-12-28-workflow-calibration.md).
 *
 * A pack counts only once the owner has confirmed it. Until now that took a
 * terminal command; a pack that has just become complete now reaches the
 * owner as one card, and the answer confirms that version of the pack.
 *
 * @module services/crewly-workflow/workflow-standard-card
 */

import type { OwnerDecision } from '../../types/decision.types.js';
import type { WorkflowDefinition, WorkflowStandardState } from './workflow.types.js';

/** Decision kind of the card. */
export const STANDARD_CARD_KIND = 'workflow_standard' as const;
export const STANDARD_CARD_CONFIRM_LABEL = 'Confirm';
export const STANDARD_CARD_DECLINE_LABEL = 'Not yet';
/** How long the card waits before it settles as "not yet". */
export const STANDARD_CARD_DEADLINE_MS = 7 * 24 * 60 * 60 * 1000;
/** Most criteria named on the card. */
export const STANDARD_CARD_CRITERIA_SHOWN = 8;

/** What the card says about a pack. */
export interface StandardCardInput {
  workflowId: string;
  workflowName: string;
  teamId: string;
  teamName?: string;
  version: number;
  by: string;
  criteria: string[];
  exemplars: number;
  anchors: number;
}

/**
 * The card's subject: one pack version of one team's workflow.
 *
 * @param teamId - Team
 * @param workflowId - Workflow
 * @param version - Pack version
 * @returns Key kept on the decision
 */
export function standardCardKey(teamId: string, workflowId: string, version: number): string {
  return `${teamId}/${workflowId}@${version}`;
}

/**
 * Read a card's key back.
 *
 * @param key - Key from {@link standardCardKey}
 * @returns Its parts, or null when it is not such a key
 */
export function readStandardCardKey(key: string | undefined): { teamId: string; workflowId: string; version: number } | null {
  const m = /^([^/@]+)\/([^/@]+)@(\d+)$/.exec(key ?? '');
  return m ? { teamId: m[1], workflowId: m[2], version: Number(m[3]) } : null;
}

/**
 * The card's words.
 *
 * @param input - The pack
 * @returns Title, question and body sections
 */
export function standardCard(input: StandardCardInput): { title: string; question: string; body: string[]; options: string[]; default: string } {
  const team = input.teamName ?? input.teamId;
  const shown = input.criteria.slice(0, STANDARD_CARD_CRITERIA_SHOWN);
  const more = input.criteria.length - shown.length;
  return {
    title: `Standard for ${input.workflowName} · ${team}`,
    question: `Is this what "good" means when ${team} runs ${input.workflowName}?`,
    body: [
      `*Judged on:* ${shown.join(' · ')}${more > 0 ? ` · and ${more} more` : ''}`,
      `*Measured against:* ${input.exemplars} good ${input.exemplars === 1 ? 'example' : 'examples'}, and ${input.anchors} with a known score that every judge must score correctly before its verdicts count.`,
      `Put together by ${input.by} (version ${input.version}). Until you confirm, ${team} cannot run this workflow.`,
    ],
    options: [`${STANDARD_CARD_CONFIRM_LABEL} — runs may start`, `${STANDARD_CARD_DECLINE_LABEL} — the team works on it again`],
    default: STANDARD_CARD_DECLINE_LABEL,
  };
}

/** What the card needs from the machine. */
export interface StandardCardDeps {
  /** Post the card */
  ask(input: { key: string; title: string; question: string; body: string[]; options: string[]; default: string; deadline: Date }): Promise<unknown>;
  /** Withdraw open cards matching the filter */
  cancelWhere(filter: (d: OwnerDecision) => boolean, note: string): Promise<number>;
  /** The workflow by id */
  workflow(id: string): Promise<WorkflowDefinition | undefined>;
  /** The team's pack as it is now */
  state(def: WorkflowDefinition, teamId: string): Promise<WorkflowStandardState>;
  /** Confirm the team's pack */
  confirm(def: WorkflowDefinition, teamId: string, by: string): Promise<WorkflowStandardState>;
  teamName?(teamId: string): Promise<string | undefined>;
  now?: () => Date;
}

/**
 * Ask the owner about a pack version. Cards about earlier versions of the
 * same team's pack are withdrawn first: there is one open card per pack.
 *
 * @param deps - Machine
 * @param input - The pack
 */
export async function askOwnerAboutStandard(deps: StandardCardDeps, input: StandardCardInput): Promise<void> {
  const prefix = `${input.teamId}/${input.workflowId}@`;
  await deps.cancelWhere((d) => d.kind === STANDARD_CARD_KIND && d.system?.key.startsWith(prefix) === true, `a newer version of the pack (version ${input.version}) was saved`).catch(() => 0);
  const teamName = input.teamName ?? (deps.teamName ? await deps.teamName(input.teamId).catch(() => undefined) : undefined);
  const card = standardCard({ ...input, ...(teamName ? { teamName } : {}) });
  const now = deps.now ? deps.now() : new Date();
  await deps.ask({ key: standardCardKey(input.teamId, input.workflowId, input.version), ...card, deadline: new Date(now.getTime() + STANDARD_CARD_DEADLINE_MS) });
}

/**
 * The owner answered (or the card ran out). Only a "Confirm" on the version
 * the pack still has confirms it: a card about a pack that has changed since
 * confirms nothing.
 *
 * @param deps - Machine
 * @param decision - The settled decision
 * @returns What happened
 */
export async function onStandardCardSettled(deps: StandardCardDeps, decision: OwnerDecision): Promise<'confirmed' | 'declined' | 'outdated' | 'unknown'> {
  const at = readStandardCardKey(decision.system?.key);
  if (!at) return 'unknown';
  const yes = decision.status === 'resolved' && decision.options.find((o) => o.key === decision.chosenKey)?.label === STANDARD_CARD_CONFIRM_LABEL;
  if (!yes) return 'declined';
  const def = await deps.workflow(at.workflowId);
  if (!def) return 'unknown';
  const state = await deps.state(def, at.teamId);
  if (state.pack?.version !== at.version) return 'outdated';
  if (state.state !== 'draft') return state.state === 'ready' ? 'confirmed' : 'outdated';
  await deps.confirm(def, at.teamId, 'owner');
  return 'confirmed';
}
