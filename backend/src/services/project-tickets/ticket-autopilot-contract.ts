/**
 * The goal contract of a project (specs/2026-12-28-goal-contract.md).
 *
 * A goal counts as a contract once it has key results that say how each is
 * accepted and the owner has confirmed them. Then code, not the team, says
 * where the goal stands:
 * - a key result is reached when its measured value reaches the target,
 * - a measurement taken by someone who did the work does not count, and
 *   neither does a value nobody known measured,
 * - the goal is reached when every confirmed key result is.
 *
 * Pure: no reads, no clock.
 *
 * @module services/project-tickets/ticket-autopilot-contract
 */

import { brandText } from '../../../../config/brand.js';
import { computeKRProgress, isKRConfirmed, type KeyResult, type KRVerification } from '../../types/v2/key-result.types.js';
import { ticketMetricRef } from './ticket-autopilot-decision.js';

/** Characters of a key result's id shown to people and typed by agents. */
export const KR_SHORT_ID_CHARS = 8;
/** Most key results one goal lists in a brief. */
export const CONTRACT_MAX_KEY_RESULTS = 12;

/** A key result as the contract sees it. */
export interface ContractKeyResult {
  id: string;
  /** First characters of the id: what a ticket names */
  shortId: string;
  missionId: string;
  title: string;
  baseline: number;
  target: number;
  current: number;
  unit: string;
  /** 0 to 100, whole */
  progress: number;
  verification?: KRVerification;
  /** The owner confirmed it and nothing they agreed to has changed since */
  confirmed: boolean;
  /** The measured value has reached the target */
  atTarget: boolean;
  /** Who took the latest measurement */
  measuredBy?: string;
  measuredAt?: string;
  /** At target, but the latest measurement was taken by someone who worked on it */
  selfMeasured: boolean;
  /** At target, but no measurement by a known caller stands behind the value */
  unmeasured: boolean;
  /** At target on a measurement that counts */
  reached: boolean;
}

/** One goal with its key results. */
export interface GoalContract {
  missionId: string;
  objective: string;
  keyResults: ContractKeyResult[];
}

/**
 * Where a project's goal contract stands.
 * - `none`: the project has no goal with key results in the OKR store
 * - `needs-key-results`: a goal, but no key result
 * - `needs-verification`: key results, but none confirmed and at least one does not say how it is accepted
 * - `needs-confirmation`: every key result says how it is accepted; the owner has confirmed none
 * - `active`: at least one confirmed key result is not reached
 * - `reached`: every confirmed key result is reached
 */
export type ContractState = 'none' | 'needs-key-results' | 'needs-verification' | 'needs-confirmation' | 'active' | 'reached';

/** A project's contract, ready for the autopilot. */
export interface ContractView {
  state: ContractState;
  goals: GoalContract[];
  /** Confirmed key results */
  confirmed: ContractKeyResult[];
  /** Confirmed and not reached, furthest behind first */
  open: ContractKeyResult[];
  /** The one to plan toward next */
  next?: ContractKeyResult;
  /** Not confirmed by the owner (yet) */
  unconfirmed: ContractKeyResult[];
}

/** The part of a ticket the contract reads. */
export interface ContractTicket {
  description?: string | null;
  assignee?: string | null;
}

function norm(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Whether a text names a key result: by the short id, the whole id, or the title.
 *
 * @param text - A ticket's metric line
 * @param kr - Key result
 * @returns True when it names it
 */
export function namesKeyResult(text: string | null | undefined, kr: Pick<ContractKeyResult, 'id' | 'title'>): boolean {
  const t = norm(text ?? '');
  if (!t) return false;
  const id = kr.id.toLowerCase();
  if (t.includes(id) || t.includes(id.slice(0, KR_SHORT_ID_CHARS))) return true;
  const title = norm(kr.title);
  return title.length >= 6 && t.includes(title);
}

/**
 * Build one goal of the contract.
 *
 * @param mission - Mission id and objective
 * @param keyResults - Its key results as stored
 * @param tickets - The project's tickets: whoever was assigned a ticket that names a key result worked on it
 * @returns The goal
 */
export function buildGoalContract(mission: { id: string; objective: string }, keyResults: readonly KeyResult[], tickets: readonly ContractTicket[] = []): GoalContract {
  const refs = tickets.map((t) => ({ metric: ticketMetricRef({ description: t.description ?? '' }), assignee: (t.assignee ?? '').trim().toLowerCase() })).filter((t) => t.metric && t.assignee);
  return {
    missionId: mission.id,
    objective: mission.objective.replace(/\s+/g, ' ').trim(),
    keyResults: keyResults.slice(0, CONTRACT_MAX_KEY_RESULTS).map((kr) => {
      const progress = Math.round(computeKRProgress(kr));
      const atTarget = progress >= 100;
      const last = kr.measurements?.[0];
      const workers = new Set(refs.filter((t) => namesKeyResult(t.metric, kr)).map((t) => t.assignee));
      // The value counts only when a known caller measured exactly it: a
      // value written straight onto the key result has nobody behind it.
      const measuredBy = last && last.value === kr.current ? last.by?.trim() : undefined;
      const selfMeasured = atTarget && !!measuredBy && workers.has(measuredBy.toLowerCase());
      const unmeasured = atTarget && !measuredBy;
      const confirmed = isKRConfirmed(kr);
      return {
        id: kr.id,
        shortId: kr.id.slice(0, KR_SHORT_ID_CHARS),
        missionId: kr.missionId,
        title: kr.title.replace(/\s+/g, ' ').trim(),
        baseline: kr.baseline,
        target: kr.target,
        current: kr.current,
        unit: kr.unit,
        progress: Math.max(0, Math.min(100, progress)),
        ...(kr.verification ? { verification: kr.verification } : {}),
        confirmed,
        atTarget,
        ...(measuredBy ? { measuredBy } : {}),
        ...(last?.measuredAt ? { measuredAt: last.measuredAt } : {}),
        selfMeasured,
        unmeasured,
        reached: atTarget && !selfMeasured && !unmeasured,
      };
    }),
  };
}

/**
 * Where the contract stands, and what to plan toward.
 *
 * @param goals - The project's goals with key results
 * @returns The view
 */
export function viewContract(goals: readonly GoalContract[]): ContractView {
  const all = goals.flatMap((g) => g.keyResults);
  const confirmed = all.filter((kr) => kr.confirmed);
  const unconfirmed = all.filter((kr) => !kr.confirmed);
  const open = confirmed.filter((kr) => !kr.reached).sort((a, b) => a.progress - b.progress || a.title.localeCompare(b.title));
  let state: ContractState;
  if (goals.length === 0) state = 'none';
  else if (all.length === 0) state = 'needs-key-results';
  else if (confirmed.length === 0) state = all.some((kr) => !kr.verification) ? 'needs-verification' : 'needs-confirmation';
  else state = open.length === 0 ? 'reached' : 'active';
  return { state, goals: [...goals], confirmed, open, ...(open[0] ? { next: open[0] } : {}), unconfirmed };
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

/** "12 → 40 visitors (30%)". */
export function keyResultLine(kr: ContractKeyResult): string {
  return `${fmt(kr.current)} → ${fmt(kr.target)} ${kr.unit} (${kr.progress}%)`;
}

/**
 * The key results section of a goal replan brief.
 *
 * @param view - An `active` contract
 * @returns Markdown lines
 */
export function renderContractForBrief(view: ContractView): string[] {
  const lines: string[] = ['## Key results: what "done" is', ''];
  lines.push(brandText('The owner confirmed these. Crewly reads them to decide whether the goal is reached; saying so in a message changes nothing.'), '');
  for (const goal of view.goals) {
    const mine = goal.keyResults.filter((kr) => kr.confirmed);
    if (mine.length === 0) continue;
    lines.push(`**${goal.objective}**`);
    for (const kr of mine) {
      const state = kr.reached
        ? 'reached'
        : kr.selfMeasured
          ? 'at target, but measured by someone who worked on it'
          : kr.unmeasured
            ? 'at target, but nobody measured it (use measure-kr)'
            : keyResultLine(kr);
      lines.push(`- \`KR ${kr.shortId}\` ${kr.title} · ${state}`);
      if (kr.verification) lines.push(`  accepted by (${kr.verification.kind}): ${kr.verification.how}`);
    }
    lines.push('');
  }
  if (view.next) {
    lines.push(`**Plan toward \`KR ${view.next.shortId}\` first: it is the furthest behind.** Each ticket you open names the key result it moves: \`--metric "KR ${view.next.shortId}: <expected effect>"\`.`);
  }
  const self = view.confirmed.filter((kr) => kr.selfMeasured);
  if (self.length > 0) {
    lines.push(
      '',
      `Measured by its own worker: ${self.map((kr) => `\`KR ${kr.shortId}\``).join(', ')}. A measurement by someone who worked on a key result does not count. Have a member who did not work on it take the measurement the way the key result says${self.some((kr) => kr.verification?.kind === 'workflow') ? ', or run the workflow so its verifier scores the work' : ''}.`,
    );
  }
  if (view.unconfirmed.length > 0) {
    lines.push('', `${view.unconfirmed.length} more key result${view.unconfirmed.length === 1 ? ' is' : 's are'} waiting for the owner's confirmation and ${view.unconfirmed.length === 1 ? 'does' : 'do'} not count yet.`);
  }
  return lines;
}

/**
 * What a goal replan asks for first when the goal has no confirmed key
 * results. Tickets may still be opened in the same replan (a team is never
 * left idle waiting for a card), but they are planned against a goal nobody
 * can call reached yet, and the brief says so.
 *
 * @param input - Project, the goal as text, and where the contract stands
 * @returns Markdown lines
 */
export function renderKeyResultsAsk(input: { projectId: string; state: ContractState; goals: readonly GoalContract[] }): string[] {
  const tk = '$AGENT_SKILLS_PATH/core/project-tickets/execute.sh';
  const lines: string[] = ['## First: key results', ''];
  lines.push(
    brandText('This goal has no key results the owner has confirmed, so nobody can say when it is reached. **Propose them before you open any ticket.** The owner gets one card to confirm them; from then on Crewly reads them to decide whether the goal is reached, and every ticket names the key result it moves.'),
    '',
    'A key result is a number that will be true when the goal is reached, and a way to check it that does not depend on whoever does the work:',
    '- `metric`: a number read from somewhere (analytics, a count, a report). Say where.',
    '- `check`: something that can be checked without judgement (a command that passes, a page that is live). Say what is run or opened.',
    brandText('- `workflow`: the verifier of a Crewly Workflow scores the work. Name the workflow and the lowest score that counts.'),
    '',
    'Two to four key results. Each needs a baseline (where it is now), a target, a unit, and how it is accepted.',
    '',
    '```',
    `bash ${tk} key-results --project ${input.projectId} --json '{"objective":"<the goal in one sentence>","keyResults":[{"title":"Weekly /feed visitors","baseline":120,"target":400,"unit":"visitors","verify":{"kind":"metric","how":"Plausible, /feed, unique visitors over the last 7 days"}}]}'`,
    '```',
    '',
  );
  const drafted = input.goals.flatMap((g) => g.keyResults);
  if (drafted.length > 0) {
    lines.push('Already drafted (send the whole list again to change it):');
    for (const kr of drafted) lines.push(`- ${kr.title} · ${keyResultLine(kr)}${kr.verification ? ` · accepted by (${kr.verification.kind}): ${kr.verification.how}` : ' · **does not say how it is accepted**'}`);
    lines.push('');
  }
  if (input.state === 'needs-confirmation') lines.push('These are waiting for the owner. Do not send them again unless they should change.', '');
  lines.push('Then plan the next tickets as described below.');
  return lines;
}

/** Why a replan ticket was refused under a contract, for the agent to fix it. */
export function contractTicketRejection(title: string, view: ContractView): string {
  const t = title.replace(/\s+/g, ' ').trim().slice(0, 80);
  if (view.state === 'active') {
    return (
      `Ticket "${t}" was not created: this project's goal has confirmed key results, so each ticket of a goal replan names the one it moves. ` +
      `Create it again with \`--metric "KR <id>: <expected effect>"\`. Open key results: ${view.open.map((kr) => `KR ${kr.shortId} (${kr.title})`).join('; ')}.`
    );
  }
  return `Ticket "${t}" was not created: it does not name the goal metric it moves.`;
}

/** The card that asks the owner to confirm proposed key results. */
export function keyResultsCard(projectName: string, objective: string, by: string, keyResults: readonly Pick<ContractKeyResult, 'title' | 'baseline' | 'target' | 'unit' | 'verification'>[]): { title: string; question: string; body: string[] } {
  return {
    title: `Key results for ${projectName}`,
    question: `${by} proposes ${keyResults.length} key result${keyResults.length === 1 ? '' : 's'} for "${objective.slice(0, 140)}". Confirm them as what "done" means?`,
    body: keyResults.map((kr) => `*${kr.title}*: ${fmt(kr.baseline)} → ${fmt(kr.target)} ${kr.unit}\n_Accepted by_ (${kr.verification?.kind ?? 'not said'}): ${kr.verification?.how ?? 'not said'}`),
  };
}

/** The words of the one message the owner gets when every confirmed key result is reached. */
export function goalReachedMessage(projectName: string, view: ContractView): string {
  const lines = [`Every key result you confirmed for ${projectName} is reached:`];
  for (const kr of view.confirmed) lines.push(`• ${kr.title}: ${fmt(kr.current)} ${kr.unit} (target ${fmt(kr.target)})${kr.measuredBy ? `, measured by ${kr.measuredBy}` : ''}`);
  lines.push('', 'The autopilot has stopped planning new work toward this goal. Close the goal if you agree, or set a new one.');
  return lines.join('\n');
}

/**
 * A signature of the confirmed key results' values: when it is the same two
 * replans in a row, nothing moved.
 *
 * @param view - Contract
 * @returns `id:current` pairs, sorted
 */
export function contractProgressSignature(view: ContractView): string {
  return view.confirmed.map((kr) => `${kr.shortId}:${kr.current}`).sort().join('|');
}
