/**
 * Ticket autopilot — the texts (specs/2026-09-30-ticket-autopilot.md §3, §5):
 * the driver's triage brief, the goal replan brief
 * (specs/2026-10-04-autopilot-goal-replan.md), the owner's batched questions
 * and the evening digest. Pure functions; the owner-facing texts are phone-sized and carry no
 * harness mechanics (no WorkItem ids, claims or pool states).
 *
 * @module services/project-tickets/ticket-autopilot-messages
 */

import { compactTokens, formatTokens } from '../usage/token-format.js';
import { TICKET_AUTOPILOT_CONSTANTS, TRACE_CONSTANTS } from '../../constants.js';
import { redactSecrets } from '../../utils/secret-redactor.js';
import type { ProjectTicket } from '../../types/project-ticket.types.js';
import type { AutopilotStopReason, MemberAvailability, TriageCandidate } from './ticket-autopilot-decision.js';
import type { ReplanExperiment } from './ticket-autopilot-goal.js';

/**
 * Actions that need the owner's explicit OK even with the autopilot on.
 * Spelled out in the triage brief and in the team-leader prompt.
 */
export const TICKET_AUTOPILOT_BOUNDARIES: readonly string[] = [
  'sending email or messages to outside people',
  'publishing content publicly',
  'deploying to production',
  'spending money',
];

/**
 * How to delegate, in the triage brief (and, in the same words, in the
 * team-leader prompts). Role is a preference, not a limit; idle members
 * first; old splits are hints (crewly#1083).
 */
export const TICKET_AUTOPILOT_ASSIGNMENT_GUIDANCE: readonly string[] = [
  'Role is a preference, not a limit: every member can code, write and research. Any member can take any ticket that needs no special account, tool or permission. Prefer an idle member; a stopped member is available too — assigning starts them.',
  'Take a ticket yourself only for lead-level work (review, decisions, owner communication, cross-team coordination), when every member is already working, or when it truly needs your own judgment. "No member fits" is rare — record what is missing: delegate-task --no-member-fits "<what is missing>" --task "<the ticket>".',
  'A split written in an old ticket (e.g. "Owen writes, Nova does the images") is only a hint: decide by availability. Split a mixed ticket so the parts run in parallel.',
  'Not enough hands: when every member is already working, add a temporary member with add-temp-member (within the team\'s temporary headcount) and assign to it; when the headcount is used up or the same need keeps coming back, ask the owner for a permanent seat with request-seat. Do not quietly do it all yourself.',
];

/** Label of each availability in the triage brief. */
export const MEMBER_AVAILABILITY_LABELS: Readonly<Record<MemberAvailability, string>> = {
  idle: 'idle',
  working: 'working',
  stopped: 'stopped: available, will be started when assigned',
};

/** A team member as the triage brief shows it. */
export interface TriageBriefMember {
  session: string;
  /** Display name, when different from the session */
  name?: string;
  role?: string;
  /** This member leads its team (team-lead rule) */
  lead?: boolean;
  /** idle / working / stopped (stopped = available, started on assignment) */
  availability: MemberAvailability;
  /** One line: what this member's role is responsible for */
  responsibility?: string;
  /** Tickets in progress for this member */
  inFlight: number;
}

/** Inputs of {@link buildTriageBrief}. */
export interface TriageBriefInput {
  project: { id: string; name: string };
  candidates: TriageCandidate[];
  /** Tickets that need triage but did not fit */
  more: number;
  members: TriageBriefMember[];
  maxInFlightPerMember: number;
  /** Clock (epoch ms), for ticket ages */
  now: number;
  /** Today's team token use against today's budget (null budget = unlimited); omitted = no budget section */
  budget?: { usedTokens: number; budgetTokens: number | null };
}

/**
 * Tokens in words ("12.3M", "850k").
 *
 * @param n - Tokens
 * @returns Short text
 */
export function formatBudgetTokens(n: number): string {
  if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

/**
 * The "Budget today" lines of the triage brief: used, budget, left, so the
 * driver can pace itself before the autopilot pauses.
 *
 * @param b - Used and budget
 * @returns Markdown lines (empty without a budget)
 */
function budgetLines(b: TriageBriefInput['budget']): string[] {
  if (!b) return [];
  if (b.budgetTokens === null) return ['## Budget today', '', `Team used ${formatBudgetTokens(b.usedTokens)} tokens today; no limit today.`, ''];
  const left = Math.max(0, b.budgetTokens - b.usedTokens);
  const pct = b.budgetTokens > 0 ? Math.round((b.usedTokens / b.budgetTokens) * 100) : 100;
  return [
    '## Budget today',
    '',
    `Team used ${formatBudgetTokens(b.usedTokens)} of ${formatBudgetTokens(b.budgetTokens)} tokens (${pct}%); ${formatBudgetTokens(left)} left. At the limit the autopilot pauses (no triage, no auto-claim) until midnight or a boost.`,
    'Low on budget: prefer the highest-priority tickets and do not open new work you cannot finish.',
    '',
  ];
}

/**
 * Human age of a timestamp ("3h", "2d").
 *
 * @param iso - ISO time
 * @param now - Clock (epoch ms)
 * @returns Short age, or "?" when unreadable
 */
export function formatAge(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '?';
  const minutes = Math.max(0, Math.floor((now - t) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * Who created a ticket, for the brief.
 *
 * @param source - Ticket `source`
 * @returns `owner`, the agent session, the request, or `unknown`
 */
function creatorOf(source: string | null): string {
  if (!source) return 'unknown';
  if (source.startsWith('agent:')) return source.slice('agent:'.length);
  return source;
}

/**
 * Shorten free text to one excerpt line.
 *
 * @param text - Text
 * @param max - Max characters
 * @returns Single-line excerpt
 */
function excerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * A member's lines in the brief's Team section: session, name, role, lead
 * mark, availability and in-progress count, then the role's one-line
 * responsibility.
 *
 * @param m - Member
 * @returns One or two lines
 */
function formatBriefMember(m: TriageBriefMember): string[] {
  const tags = [m.name && m.name !== m.session ? m.name : null, m.role ?? null, m.lead ? 'lead' : null].filter((t): t is string => !!t);
  const head = `- ${m.session}${tags.length > 0 ? ` (${tags.join(', ')})` : ''} — ${MEMBER_AVAILABILITY_LABELS[m.availability]}; ${m.inFlight} in progress`;
  return m.responsibility ? [head, `  role: ${excerpt(m.responsibility, TICKET_AUTOPILOT_CONSTANTS.ROLE_RESPONSIBILITY_MAX_CHARS)}`] : [head];
}

/**
 * The triage brief the driver receives (WorkItem `briefMarkdown`).
 *
 * @param input - Project, tickets, team, limits, clock
 * @returns Markdown brief
 */
export function buildTriageBrief(input: TriageBriefInput): string {
  const p = input.project.id;
  const tk = '$AGENT_SKILLS_PATH/core/project-tickets/execute.sh';
  const lines: string[] = [
    `# Ticket triage — ${input.project.name} (${input.candidates.length} ticket${input.candidates.length === 1 ? '' : 's'})`,
    '',
    'Ticket autopilot is on for this project: you keep its backlog moving while the owner is away (on a phone).',
    'Decide every ticket below, then complete this WorkItem (complete-task with its id) with one line per ticket saying what you did.',
    '',
    '## For each ticket, do one of these',
    '',
    `1. **Ready + assign** — \`bash ${tk} assign --project ${p} --id <ID> --to <member>\`, or \`… update --project ${p} --id <ID> --status ready\` to let the next idle member take it. At most ${input.maxInFlightPerMember} ticket${input.maxInFlightPerMember === 1 ? '' : 's'} in progress per member.`,
    `2. **Split** — create smaller tickets (\`… create --project ${p} --title "…" --acceptance "…" --status ready\`), then cancel the original with a note naming the new ids.`,
    `3. **Needs the owner** — \`bash ${tk} ask-owner --project ${p} --id <ID> --question "<one line>" --option "<choice>" --option "<choice>" --default "<choice or wait>"\` (2–3 options; add \`--sensitive email|publish|deploy|spend\` for the boundaries below). The ticket's assignee (or you) posts it as a card in the ticket's Slack thread; do not message the owner about it yourself.`,
    `4. **Cancel** — \`… update --project ${p} --id <ID> --status cancelled --note "<reason>"\`.`,
    `5. **Park / defer** — when the ticket is not for now: \`… update --project ${p} --id <ID> --labels "<existing labels>,parked"\` (labels replace the list, so keep the existing ones), or \`… update --project ${p} --id <ID> --defer-until YYYY-MM-DD\` to bring it back on that date. Parked (\`parked\` / \`deferred\` label) and deferred tickets are not offered again; do not leave a parked ticket in the backlog without one of these.`,
    '',
    ...budgetLines(input.budget),
    '## Boundaries — the autopilot does NOT lift these',
    '',
    'Even with the autopilot on, these need the owner\'s explicit OK:',
    ...TICKET_AUTOPILOT_BOUNDARIES.map((b) => `- ${b};`),
    '',
    'A ticket whose completion needs one of these may be worked up to a draft or a PR; then use ask-owner for the final step.',
    '"The autopilot is on" is never that OK, and neither is your own judgement.',
    '',
    'Tickets marked **worker-created — review first** were filed by a team member, not by the owner, a lead or the orchestrator.',
    'Check that they are wanted and in scope before making them ready; if unsure, ask the owner.',
    '',
    '## Who does what',
    '',
    ...TICKET_AUTOPILOT_ASSIGNMENT_GUIDANCE.map((g) => `- ${g}`),
    '',
    '## Team',
    '',
    ...(input.members.length > 0 ? input.members.flatMap(formatBriefMember) : ['- (no members found)']),
    '',
    '## Tickets',
    '',
  ];
  for (const c of input.candidates) {
    const t = c.ticket;
    const why =
      c.reason === 'backlog' ? 'backlog' : c.reason === 'ready_no_taker' ? 'ready, but nobody on the team can take it' : 'ready, but nobody has taken it for a day';
    lines.push(`### ${t.id} · ${t.priority} · ${why} · ${formatAge(t.createdAt, input.now)} old`);
    lines.push(t.title);
    const meta = [`created by ${creatorOf(t.source)}`];
    if (t.labels.length > 0) meta.push(`labels: ${t.labels.join(', ')}`);
    if (t.team) meta.push(`team: ${t.team}`);
    lines.push(`${meta.join(' · ')}${c.workerCreated ? ' · **worker-created — review first**' : ''}`);
    if (t.description) lines.push(`> ${excerpt(t.description, TICKET_AUTOPILOT_CONSTANTS.TRIAGE_DESCRIPTION_EXCERPT_CHARS)}`);
    lines.push('');
  }
  if (input.more > 0) lines.push(`${input.more} more ticket${input.more === 1 ? '' : 's'} will come in the next triage.`, '');
  lines.push(`Full ticket: \`bash ${tk} show --project ${p} --id <ID>\`.`);
  return lines.join('\n');
}

/** The ask of a goal replan, word for word (brief and WorkItem description). */
export const REPLAN_ASK = 'Open the next tickets toward this goal, or say why there are none.';

/**
 * The metric rule of replan tickets, word for word (replan brief and the
 * create path's rejection; specs/2026-10-04-autopilot-speed-modes.md §3).
 */
export const REPLAN_METRIC_RULE =
  'Every ticket you open for this replan must name the goal metric it moves and the expected effect: add `--metric "<goal metric> → <expected effect>"` (e.g. `--metric "weekly /feed visitors → +150"`). A ticket without one is refused.';

/**
 * Why the create path refused a replan ticket, for the agent to fix it.
 *
 * @param title - The refused ticket's title
 * @param projectName - Project
 * @returns One message
 */
export function replanMetricRejection(title: string, projectName: string): string {
  return (
    `Ticket "${excerpt(title, 80)}" was not created: you are planning ${projectName} toward its goal (goal replan), so each new ticket must name the goal metric it moves and the expected effect. ` +
    'Create it again with `--metric "<goal metric> → <expected effect>"` (e.g. `--metric "weekly /feed visitors → +150"`), or a "Metric: …" line in its description. ' +
    'If it does not move a goal metric, do not open it in this replan.'
  );
}

/** Stop reasons in words (status, digest, trace). */
export const STOP_REASON_WORDS: Readonly<Record<AutopilotStopReason, string>> = {
  paused: 'every team on the project is paused',
  budget_reached: 'the daily budget is used up',
  system_error: 'work failed or was not delivered',
  stalled_work: 'work in progress has not moved while its assignee sits idle',
  waiting_on_owner: 'waiting on you',
  no_ideas: 'the last goal replan found nothing to do',
  daily_replan_cap: "today's goal replan limit is reached",
  waiting_for_replan: 'waiting for the next goal replan',
};

/**
 * What a stop is about: for `system_error` the work item that failed and its
 * ticket (CREW-1242); for `stalled_work` and `waiting_on_owner` the tickets
 * (and work items) behind it (CREW-809), so the lead can act from the event.
 */
export interface StopDetail {
  /**
   * `failed`: a project WorkItem failed; `stuck_delivery`: an autopilot WorkItem was never picked up;
   * `stalled`: in-progress tickets nobody is working on; `waiting_on_owner`: tickets waiting on the owner
   */
  kind: 'failed' | 'stuck_delivery' | 'stalled' | 'waiting_on_owner';
  /** The WorkItem that failed or was not delivered (`failed`, `stuck_delivery`) */
  workItemId?: string;
  /** The ticket it belongs to, when it has one */
  ticketId?: string;
  /** The error message, one line, secrets redacted, capped (never a payload) */
  error?: string;
  /** A short error code, when the WorkItem carries one */
  code?: string;
  /** Failed WorkItems of the project inside the lookback (the one named is the newest) */
  failedCount?: number;
  /** `stalled`, `waiting_on_owner`: the tickets, at most {@link TRACE_CONSTANTS.STALL_TICKETS_SHOWN} */
  tickets?: string[];
  /** `stalled`: the work items of those tickets, in the same order */
  workItems?: string[];
  /** `stalled`, `waiting_on_owner`: how many more tickets there are beyond the ones named */
  more?: number;
}

/** Longest error message kept in a stop detail. */
const STOP_ERROR_MAX_CHARS = 200;

/**
 * An error text made safe to put in a trace and a notice: first line only,
 * secrets redacted, capped. Returns undefined when nothing is left.
 *
 * @param raw - The WorkItem's error text
 * @returns One-line message, or undefined
 */
export function sanitizeStopError(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const line = redactSecrets(raw.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '').replace(/\s+/g, ' ').trim();
  if (!line) return undefined;
  return line.length > STOP_ERROR_MAX_CHARS ? `${line.slice(0, STOP_ERROR_MAX_CHARS - 1)}\u2026` : line;
}

/**
 * The tickets (and work items) of a `stalled_work` / `waiting_on_owner` stop,
 * capped like the retro line (8, then `+N more`).
 *
 * @param kind - Which stop
 * @param tickets - Every ticket behind it, in the order to show
 * @param workItems - Their work items (`stalled`), same order
 * @returns The detail, or undefined when there is no ticket
 */
export function ticketsStopDetail(kind: 'stalled' | 'waiting_on_owner', tickets: string[], workItems: string[] = []): StopDetail | undefined {
  if (tickets.length === 0) return undefined;
  const shown = TRACE_CONSTANTS.STALL_TICKETS_SHOWN;
  const more = Math.max(0, tickets.length - shown);
  return {
    kind,
    tickets: tickets.slice(0, shown),
    ...(workItems.length > 0 ? { workItems: workItems.slice(0, shown) } : {}),
    ...(more > 0 ? { more } : {}),
  };
}

/**
 * A stop detail in words: which work item and ticket, and the error; or which
 * tickets (and work items) are stalled or waiting on the owner.
 *
 * @param detail - What the stop is about
 * @returns For example `work item wi-9, ticket CREW-12: spawn failed (E_SPAWN)`, or `tickets CREW-1, CREW-2, +3 more (work items wi-1, wi-2, +3 more)`
 */
export function stopDetailText(detail: StopDetail): string {
  if (detail.kind === 'stalled' || detail.kind === 'waiting_on_owner') {
    const tickets = detail.tickets ?? [];
    const more = detail.more ?? 0;
    const list = (ids: string[]): string => `${ids.join(', ')}${more > 0 ? `, +${more} more` : ''}`;
    const items = detail.workItems && detail.workItems.length > 0 ? ` (work item${detail.workItems.length + more === 1 ? '' : 's'} ${list(detail.workItems)})` : '';
    return `ticket${tickets.length + more === 1 ? '' : 's'} ${list(tickets)}${items}`;
  }
  const who = `work item ${detail.workItemId}${detail.ticketId ? `, ticket ${detail.ticketId}` : ''}`;
  if (detail.kind === 'stuck_delivery') return `${who}: queued for a long time and never picked up by its idle target`;
  const what = detail.error ?? 'no error message was recorded';
  return `${who}: ${what}${detail.code ? ` (${detail.code})` : ''}`;
}

/**
 * A stop reason in words, with the time it may run next when known, and for
 * a `system_error`, `stalled_work` or `waiting_on_owner` what it is about.
 *
 * @param reason - Stop reason
 * @param until - When the autopilot may act again (epoch ms)
 * @param detail - What the stop is about
 * @returns Text for status and digest
 */
export function stopReasonText(reason: AutopilotStopReason, until?: number | null, detail?: StopDetail | null): string {
  const base = STOP_REASON_WORDS[reason];
  if (reason === 'waiting_for_replan' && until) return `${base} (may run at ${new Date(until).toISOString()})`;
  if (reason === 'daily_replan_cap' && until) return `${base} (next replan at ${new Date(until).toISOString()})`;
  if (detail && ((reason === 'system_error' && (detail.kind === 'failed' || detail.kind === 'stuck_delivery')) || (reason === 'stalled_work' && detail.kind === 'stalled') || (reason === 'waiting_on_owner' && detail.kind === 'waiting_on_owner'))) {
    return `${base} (${stopDetailText(detail)})`;
  }
  return base;
}

/** A self-review as stored and shown. */
export interface SelfReviewRecord {
  /** When it was filed (ISO) */
  at: string;
  /** Who filed it (session or `owner`) */
  by: string;
  /** Gap to the target, in one or two lines */
  gap: string;
  /** What moved the metric since the last review */
  moved: string;
  /** The next bet */
  nextBet: string;
}
/** Inputs of {@link buildReplanBrief}. */
export interface ReplanBriefInput {
  project: { id: string; name: string };
  /** The active goal (goals log and / or project OKRs) */
  goal: string;
  /** Tickets closed (done / cancelled) in the lookback window, newest first */
  closed: ProjectTicket[];
  /** Days the closed list covers */
  lookbackDays: number;
  /** Open experiment cards of the project */
  experiments: ReplanExperiment[];
  members: TriageBriefMember[];
  maxInFlightPerMember: number;
  /** Clock (epoch ms), for ages */
  now: number;
  /** The driver's latest self-review: its next bet drives this replan */
  lastSelfReview?: SelfReviewRecord | null;
  /** The goal contract section: confirmed key results, or the ask to propose them */
  contract?: string[];
}

/**
 * The goal replan brief the driver receives when the project has a goal but
 * nothing is left to triage (WorkItem `briefMarkdown`). The driver opens the
 * tickets; the autopilot never makes them ready or starts work.
 *
 * @param input - Project, goal, closed tickets, open experiments, team
 * @returns Markdown brief
 */
export function buildReplanBrief(input: ReplanBriefInput): string {
  const p = input.project.id;
  const tk = '$AGENT_SKILLS_PATH/core/project-tickets/execute.sh';
  const lines: string[] = [
    `# Goal replan — ${input.project.name}`,
    '',
    'Ticket autopilot is on for this project, nothing is left to triage, and someone on the team is idle.',
    `**${REPLAN_ASK}**`,
    'Then complete this WorkItem (complete-task with its id) with the ids of the tickets you opened, or one line saying why there are none.',
    '',
    '## Goal',
    '',
    input.goal.trim(),
    '',
    ...(input.contract && input.contract.length > 0 ? [...input.contract, ''] : []),
    ...(input.lastSelfReview
      ? [
          `## Your last self-review (${input.lastSelfReview.at.slice(0, 16).replace('T', ' ')})`,
          '',
          `- Gap: ${excerpt(input.lastSelfReview.gap, 300)}`,
          ...(input.lastSelfReview.moved ? [`- What moved it: ${excerpt(input.lastSelfReview.moved, 300)}`] : []),
          `- Next bet: ${excerpt(input.lastSelfReview.nextBet, 300)}`,
          '',
          'Start from that next bet unless the tickets closed since say otherwise.',
          '',
        ]
      : []),
    '## How to open them',
    '',
    `- Create each ticket: \`bash ${tk} create --project ${p} --title "…" --acceptance "…" --metric "<goal metric> → <expected effect>" [--priority P1] [--labels a,b] [--status ready]\`. Small, concrete tickets with a clear acceptance line.`,
    `- **${REPLAN_METRIC_RULE}** Use the goal's metrics / key results above, or an open experiment's measure.`,
    `- Make a ticket ready (\`--status ready\`) or assign it (\`… assign --project ${p} --id <ID> --to <member>\`) when the team should start it, as you would in a triage; leave it in the backlog when it needs more thought. At most ${input.maxInFlightPerMember} ticket${input.maxInFlightPerMember === 1 ? '' : 's'} in progress per member.`,
    `- If the next step needs the owner's decision, open the ticket and use \`… ask-owner --project ${p} --id <ID> …\` on it; do not message the owner yourself.`,
    '- If the goal is met, blocked, or out of the team\'s hands, open nothing and say why in the completion line.',
    '- The autopilot never makes your tickets ready or starts the work itself: you decide that.',
    '',
    '## Boundaries — the autopilot does NOT lift these',
    '',
    'Even with the autopilot on, these need the owner\'s explicit OK:',
    ...TICKET_AUTOPILOT_BOUNDARIES.map((b) => `- ${b};`),
    '',
    `## Closed in the last ${input.lookbackDays} day${input.lookbackDays === 1 ? '' : 's'}`,
    '',
  ];
  if (input.closed.length === 0) lines.push('- (none)');
  for (const t of input.closed) {
    lines.push(`- ${t.id} · ${t.status} ${formatAge(t.updatedAt, input.now)} ago · ${excerpt(t.title, 120)}${t.labels.length > 0 ? ` · labels: ${t.labels.join(', ')}` : ''}`);
  }
  lines.push('', '## Open experiments', '');
  if (input.experiments.length === 0) lines.push('- (none)');
  for (const e of input.experiments) {
    lines.push(`- ${e.id} · ${e.status}${e.dueAt ? ` · result due ${e.dueAt.slice(0, 10)}` : ''} · ${excerpt(e.title, 120)}`);
    if (e.hypothesis) lines.push(`  hypothesis: ${excerpt(e.hypothesis, 240)}`);
  }
  lines.push(
    '',
    '## Who does what',
    '',
    ...TICKET_AUTOPILOT_ASSIGNMENT_GUIDANCE.map((g) => `- ${g}`),
    '',
    '## Team',
    '',
    ...(input.members.length > 0 ? input.members.flatMap(formatBriefMember) : ['- (no members found)']),
    '',
    `All tickets: \`bash ${tk} list --project ${p}\`.`,
  );
  return lines.join('\n');
}

/** Inputs of {@link buildSelfReviewBrief}. */
export interface SelfReviewBriefInput {
  project: { id: string; name: string };
  /** Speed mode, for the cadence line */
  mode: string;
  /** Cadence in words ("hourly", "daily", "weekly") */
  cadence: string;
  goal: string;
  /** Tickets closed since the last self-review (or in the last day) */
  closedSince: number;
  open: { ready: number; inProgress: number; backlog: number; waitingOnOwner: number };
  /** Why the autopilot is stopped, if it is */
  stopReason: AutopilotStopReason | null;
  /** When it may act again (epoch ms), for the waiting / cap reasons */
  stopUntil?: number | null;
  /** What failed behind a `system_error` stop */
  stopDetail?: StopDetail | null;
  previous?: SelfReviewRecord | null;
}

/**
 * The short self-review brief (WorkItem `briefMarkdown`): the goal, a few
 * numbers, and the three answers to file. Kept short on purpose — it runs
 * at the speed mode's cadence.
 *
 * @param input - Project, goal, counts, previous review
 * @returns Markdown brief
 */
export function buildSelfReviewBrief(input: SelfReviewBriefInput): string {
  const p = input.project.id;
  const tk = '$AGENT_SKILLS_PATH/core/project-tickets/execute.sh';
  const o = input.open;
  return [
    `# Self-review — ${input.project.name}`,
    '',
    `Autopilot speed: ${input.mode} (self-review ${input.cadence}). Take two minutes; do not start other work in this turn.`,
    '',
    '## Goal',
    '',
    excerpt(input.goal, TICKET_AUTOPILOT_CONSTANTS.SELF_REVIEW_GOAL_MAX_CHARS),
    '',
    '## Since the last review',
    '',
    `- Closed: ${input.closedSince} · ready: ${o.ready} · in progress: ${o.inProgress} · backlog: ${o.backlog} · waiting on the owner: ${o.waitingOnOwner}`,
    ...(input.stopReason ? [`- Stopped: ${stopReasonText(input.stopReason, input.stopUntil, input.stopDetail)}`] : []),
    ...(input.previous ? [`- Your last next bet: ${excerpt(input.previous.nextBet, 240)}`] : []),
    '',
    '## File it',
    '',
    `\`bash ${tk} self-review --project ${p} --gap "<gap to the target, with numbers>" --moved "<what moved the metric>" --next-bet "<the next bet>"\``,
    '',
    'Then complete this WorkItem (complete-task with its id). The next goal replan starts from your next bet.',
  ].join('\n');
}

/** One project's section of the digest. */
export interface DigestProject {
  name: string;
  doneToday: ProjectTicket[];
  inProgress: ProjectTicket[];
  waitingOnOwner: ProjectTicket[];
  /** Ticket id → link to its decision card / Slack thread */
  links?: ReadonlyMap<string, string>;
  /** Why the autopilot stopped (absent = running) */
  stopReason?: AutopilotStopReason | null;
  stopUntil?: number | null;
  /** What failed behind a `system_error` stop */
  stopDetail?: StopDetail | null;
  /** The latest self-review (today's) */
  selfReview?: SelfReviewRecord | null;
}

/**
 * One digest section line: count plus the first few tickets.
 *
 * @param label - Section label
 * @param tickets - Tickets
 * @param withAssignee - Append the assignee
 * @param links - Ticket id → card link (the id becomes the link)
 * @returns Line, or null when empty
 */
function digestSection(label: string, tickets: ProjectTicket[], withAssignee: boolean, links?: ReadonlyMap<string, string>): string | null {
  if (tickets.length === 0) return null;
  const max = TICKET_AUTOPILOT_CONSTANTS.DIGEST_MAX_ITEMS_PER_SECTION;
  const named = tickets
    .slice(0, max)
    .map((t) => {
      const link = links?.get(t.id);
      return `${link ? `<${link}|${t.id}>` : t.id} ${excerpt(t.title, 50)}${withAssignee && t.assignee ? ` (${t.assignee})` : ''}`;
    });
  const rest = tickets.length > max ? `; +${tickets.length - max} more` : '';
  return `${label} (${tickets.length}): ${named.join('; ')}${rest}`;
}

/**
 * The evening digest: per project, done today / in progress / waiting on the
 * owner. Projects with nothing to report are left out. An extra block (the
 * team leads' share of tokens, crewly#1083) is appended when given.
 *
 * @param projects - Per-project sections
 * @param extraBlock - Text appended after the projects, or null
 * @returns Message text, or null when there is nothing to say
 */
export function buildDigestMessage(projects: DigestProject[], extraBlock?: string | null): string | null {
  const blocks: string[] = [];
  for (const p of projects) {
    const rows = [
      digestSection('Done today', p.doneToday, false),
      digestSection('In progress', p.inProgress, true),
      digestSection('Waiting on you', p.waitingOnOwner, false, p.links),
      p.stopReason ? `Stopped: ${stopReasonText(p.stopReason, p.stopUntil, p.stopDetail)}` : null,
      p.selfReview ? `Self-review: gap ${excerpt(p.selfReview.gap, 120)}; next bet ${excerpt(p.selfReview.nextBet, 120)}` : null,
    ].filter((r): r is string => r !== null);
    if (rows.length === 0) continue;
    blocks.push([`*${p.name}*`, ...rows.map((r) => `- ${r}`)].join('\n'));
  }
  if (extraBlock) blocks.push(extraBlock);
  if (blocks.length === 0) return null;
  return ['Tickets today', '', blocks.join('\n\n')].join('\n');
}

/**
 * The once-a-day notice that the autopilot paused on its budget.
 *
 * @param projectName - Project
 * @param usedTokens - Budget (cost-weighted) tokens used today: what the budget compares
 * @param budgetTokens - Daily budget (budget tokens)
 * @param teamName - The project's team, for the boost command
 * @param rawTokens - Raw tokens used today, shown beside the weighted figure
 * @param uncapped - True when no spend cap covers the team: the notice adds that its other work is not stopped
 * @returns Message text
 */
export function buildBudgetPausedMessage(projectName: string, usedTokens: number, budgetTokens: number, teamName?: string, rawTokens?: number, uncapped = false): string {
  const boost = teamName ? `boost ${teamName} by ${compactTokens(Math.max(1_000_000, budgetTokens))} today` : 'boost <team> by 20M today';
  return `Ticket autopilot paused for today on ${projectName}: the team has used ${formatTokens(usedTokens)} of its ${formatTokens(budgetTokens)} daily budget${rawTokens !== undefined ? ` (weighted by cost, cache reads at a fraction; ${formatTokens(rawTokens)} raw)` : ''}. It picks up again tomorrow, or reply \`${boost}\` to lift it for today.${uncapped ? ` ${TICKET_AUTOPILOT_CONSTANTS.NO_TEAM_CAP_NOTE.replaceAll('<team>', teamName ?? '<team>')}` : ''}`;
}
