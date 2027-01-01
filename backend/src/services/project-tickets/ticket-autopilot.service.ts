/**
 * Ticket autopilot (specs/2026-09-30-ticket-autopilot.md).
 *
 * A per-project switch (default off). While it is on:
 * - the project's driver (its team lead) is woken with ONE `ticket_triage`
 *   WorkItem listing the backlog tickets to decide (ready + assign, split,
 *   ask the owner, cancel) — only when someone on the team is idle, at most
 *   one live triage per project, at most every 30 min (sooner when a member
 *   goes idle with nothing ready);
 * - brakes hold: a daily USD budget over the team's agents (pauses the
 *   autopilot and ticket auto-claim for the day, owner told once) and an
 *   in-progress cap per member ({@link ProjectTicketAutopilotPolicy});
 * - when the project has a goal but nothing is left to triage and someone is
 *   idle, the driver is woken with ONE `goal_replan` WorkItem to open the
 *   next tickets toward the goal (at most `replansPerDay` a day, same budget
 *   and in-progress brakes; specs/2026-10-04-autopilot-goal-replan.md);
 * - owner questions are decision cards (specs/2026-10-01-decision-cards.md),
 *   posted by the asking agent in the ticket's thread; the owner gets one
 *   evening digest (skipped when nothing changed) that links to open cards;
 * - a speed mode (Rush / Normal / Chill, specs/2026-10-04-autopilot-speed-modes.md)
 *   sets the replan gap and daily cap, the retry after an empty replan, the
 *   driver's self-review cadence and the default budget; tickets a replan
 *   opens must name the goal metric they move; and why the autopilot stopped
 *   (paused / budget / system error / waiting on the owner / no ideas) is
 *   traced and shown in the status and the digest.
 *
 * The approval boundary is unchanged: the autopilot only wakes the lead and
 * talks to the owner; it never makes a ticket ready or starts work itself.
 *
 * @module services/project-tickets/ticket-autopilot.service
 */

import { brand, brandText } from '../../../../config/brand.js';
import * as path from 'path';
import { ORCHESTRATOR_SESSION_NAME, TICKET_AUTOPILOT_CONSTANTS, USAGE_CONSTANTS } from '../../constants.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { atomicWriteJson, safeReadJson } from '../../utils/file-io.utils.js';
import type { Project, Team, TeamMember } from '../../types/index.js';
import { createWorkItem, MAX_BRIEF_MARKDOWN_BYTES, type WorkItem, type WorkItemStatus } from '../../types/v2/work-item.types.js';
import type { ProjectTicket, ProjectTicketList } from '../../types/project-ticket.types.js';
import {
  applyTicketAutopilotInput,
  legacyBudgetTokens,
  resolveTicketAutopilotSettings,
  type AutopilotSpeedMode,
  type ResolvedTicketAutopilotSettings,
  type TicketAutopilotSettingsInput,
} from '../../types/ticket-autopilot.types.js';
import { ProjectTicketError } from './project-ticket.service.js';
import { getTeamLeads } from '../../utils/team.utils.js';
import { isTeamPausedNow } from '../team/team-pause.registry.js';
import type { CreateProjectTicketInput } from './project-ticket.service.js';
import {
  isTeamLead,
  type ProjectTicketAccess,
  type ProjectTicketAutopilotPolicy,
  type ProjectTicketCaller,
} from './project-ticket-workflow.service.js';
import {
  OPEN_TICKET_STATUSES,
  classifyStopReason,
  findStalledWork,
  type StallRecord,
  type RedeliverResult,
  normalizeRedeliver,
  effectiveReplanGapMs,
  isParkedTicket,
  closedTicketsSince,
  countReplans,
  replanCeilingReached,
  decideDigest,
  countDatedWork,
  decideReplan,
  decideSelfReview,
  decideTriage,
  nextReplanBackoff,
  replanBackoffHolds,
  replanBackoffState,
  ticketMetricRef,
  type AutopilotStopReason,
  hasNeedsOwnerLabel,
  inFlightByAssignee,
  isMemberIdle,
  localDateKey,
  memberAvailability,
  memberResponsibility,
  localMidnight,
  selectTriageCandidates,
  type ListedTicket,
  type ReplanBackoff,
  type ReplanDecision,
  type TriageDecision,
  type TriageTrigger,
} from './ticket-autopilot-decision.js';
import {
  buildBudgetPausedMessage,
  buildDigestMessage,
  buildReplanBrief,
  buildSelfReviewBrief,
  buildTriageBrief,
  REPLAN_ASK,
  replanMetricRejection,
  STOP_REASON_WORDS,
  stopReasonText,
  ticketsStopDetail,
  sanitizeStopError,
  type StopDetail,
  type DigestProject,
  type SelfReviewRecord,
  type TriageBriefMember,
} from './ticket-autopilot-messages.js';
import type { ProjectGoal, ReplanExperiment, RetroMilestone } from './ticket-autopilot-goal.js';
import { sortIdsNaturally } from '../../utils/id-list.js';
import { autopilotRunTrace, startReplanTrace, startTriageTrace, traceAutopilotAction, type AutopilotTicketChange, createAutopilotTicketListener } from './ticket-autopilot-trace.js';
import {
  computeAutopilotStats,
  dayEndMs,
  daysBetween,
  dayStartMs,
  rangeDays,
  type AutopilotStats,
  type LedgerDay,
  type StatsTrace,
} from './ticket-autopilot-stats.js';
import {
  buildRetroBrief,
  type RetroTrace,
  buildWeeklyRetroBrief,
  isoWeekOf,
  isoWeekRange,
  previousIsoWeek,
  renderWeeklyRetroMarkdown,
  validateWeeklyRetroInput,
  type RetroProblem,
  type WeeklyRetroInput,
  type WeeklyRetroProject,
  duplicateOf,
  renderRetroMarkdown,
  RetroInputError,
  validateRetroInput,
  type RetroInput,
} from './ticket-autopilot-retro.js';
import { getTraceStore } from '../trace/trace-store.js';
import { clampStallMinutes, computeTraceMetrics, defaultStallMinutes, summarizeTraceMetrics } from '../trace/trace-metrics.js';
import type { TraceEvent, TraceIndexEntry, TraceRoot } from '../trace/trace.types.js';
import type { TraceListFilter } from '../trace/trace-store.js';
import type { OwnerDecision } from '../../types/decision.types.js';
import type { KeyResult } from '../../types/v2/key-result.types.js';
import {
  contractProgressSignature,
  contractTicketRejection,
  goalReachedMessage,
  keyResultsCard,
  namesKeyResult,
  renderContractForBrief,
  renderKeyResultsAsk,
  type ContractView,
} from './ticket-autopilot-contract.js';
import { readKeyResultsProposal, type KeyResultsProposal } from './goal-contract.store.js';
import type { ExperimentSupervision } from '../../types/experiment.types.js';
import { RestartDrainService } from '../restart/restart-drain.service.js';

/** Skip reasons in words (run trace). */
const SKIP_WORDS: Record<string, string> = {
  no_driver: 'no team lead to drive it',
  budget_reached: 'daily budget reached',
  triage_in_flight: 'a triage is still open',
  replan_in_flight: 'a goal replan is still open',
  nothing_to_triage: 'nothing to triage',
  nobody_idle: 'nobody on the team is idle',
  too_soon: 'too soon after the last triage',
};

/** WorkItem statuses that keep a triage "live" (one per project). */
const LIVE_STATUSES: ReadonlySet<WorkItemStatus> = new Set([
  'queued',
  'scheduled',
  'proposed',
  'accepted',
  'running',
  'blocked',
  'escalated',
  'done_by_worker',
]);

/** The subset of the task pool the autopilot uses. */
export interface TicketAutopilotPool {
  addToPool(workItem: WorkItem): Promise<void>;
  getAllItems(): Promise<WorkItem[]>;
  cancelQueued(workItemId: string, reason: string): Promise<void>;
  /** Release a running item's claim (used to expire a goal replan; absent = not expired in the pool) */
  releaseClaim?(workItemId: string, endReason: string): Promise<void>;
  /** Guarded status change (used to cancel an expired goal replan that is not queued) */
  transitionStatus?(
    workItemId: string,
    status: WorkItemStatus,
    actorRole: 'system',
    mutator?: (wi: WorkItem) => void,
    reason?: string,
  ): Promise<WorkItem | null>;
}

/** The subset of storage the autopilot uses. */
export interface TicketAutopilotDirectory {
  getTeams(): Promise<Team[]>;
  getProjects(): Promise<Project[]>;
  saveProject(project: Project, opts?: { ticketAutopilot?: 'replace'; caller?: string }): Promise<void>;
}

/** The ticket store (read only). */
export interface TicketAutopilotTicketStore {
  list(projectPath: string): Promise<ProjectTicketList>;
  /** Ticket writes that changed status / labels (traced while the autopilot runs) */
  onChange?(listener: (change: AutopilotTicketChange) => void): () => void;
}

/** Project resolution + caller access (the ticket workflow). */
export interface TicketAutopilotWorkflow {
  resolveProject(ref: string): Promise<Project>;
  accessOf(caller: ProjectTicketCaller, project: Project): Promise<{ access: ProjectTicketAccess }>;
  setAutopilotPolicy?(policy: ProjectTicketAutopilotPolicy | null): void;
  /** Stalled ticket → back to ready, unassigned (absent = stalled work is only re-briefed) */
  releaseStalledTicket?(projectPath: string, id: string, reason: string): Promise<boolean>;
}

/**
 * Token ledger (see TokenUsageService.getSessionUsageSince). `budgetTokens` is
 * the cost-weighted unit every budget compares (crewly#1090); `totalTokens` is
 * the raw total, for reporting. A ledger without `budgetTokens` is read raw.
 */
export interface TicketAutopilotLedger {
  getSessionUsageSince(sessionName: string, since: Date, until?: Date): { totalTokens: number; budgetTokens?: number; cost?: number };
}

/** Reads the project's tagged traces (the stats and the runs list). */
export interface AutopilotTraceReader {
  listTagged(filter: TraceListFilter & { autopilotProjectId: string }): TraceIndexEntry[];
  readAll(traceId: string): Promise<{ root?: TraceRoot; events: TraceEvent[] } | null>;
}

/**
 * The goal contract of a project: its key results in the OKR store and the
 * owner's confirmation of them (specs/2026-12-28-goal-contract.md). Absent =
 * goals stay free text, as before.
 */
export interface AutopilotContractDeps {
  /** Where the project's contract stands */
  viewOf(project: Project, tickets: readonly ProjectTicket[]): Promise<ContractView>;
  /** Save proposed key results on the project's goal */
  propose(project: Project, proposal: KeyResultsProposal, by: string, teamId: string): Promise<{ missionId: string; objective: string; keyResults: KeyResult[] }>;
  /** Record the owner's yes; returns how many key results were confirmed */
  confirm(missionId: string, by: string, only?: readonly string[]): Promise<number>;
  /** Ask the owner ONE system decision (Confirm / Not these); absent = the proposal waits for `crewly` on the owner's computer */
  askOwner?(input: { key: string; title: string; question: string; body: string[]; confirmLabel: string; declineLabel: string; deadline: Date }): Promise<{ id: string }>;
}

/** What the daily retro does outside the autopilot (specs/2026-10-03-autopilot-experiments.md §4). */
export interface AutopilotRetroDeps {
  /** Write a page into the project's wiki vault; false = not written (no vault) */
  writeWiki(projectPath: string, relativePath: string, markdown: string, by: string): Promise<boolean>;
  /** The project harness gaps are filed on, or null when there is none */
  harnessProject(): Promise<Project | null>;
  /** Create a backlog ticket (as the harness) */
  createTicket(project: Project, input: { title: string; description: string; labels: string[]; source: string }): Promise<{ id: string; title: string }>;
  /**
   * Apply the owner's answer to a filed gap ticket. Approve: drop the
   * `retro-pending` hold and make it ready. Otherwise: cancel it, but only
   * while it has not started (backlog / ready); started work is left alone.
   *
   * @returns What happened to the ticket
   */
  applyGapDecision(projectPath: string, id: string, approve: boolean, note: string): Promise<'ready' | 'cancelled' | 'left'>;
  /** Ask the owner ONE system decision (Approve / Skip) */
  askOwner(input: { key: string; title: string; question: string; body: string[]; approveLabel: string; skipLabel: string; deadline: Date }): Promise<{ id: string }>;
  /**
   * Write a page into the global (cross-project) wiki vault; false = not
   * written. Absent = no weekly cross-team retro is scheduled (#985).
   */
  writeGlobalWiki?(relativePath: string, markdown: string, by: string): Promise<boolean>;
  /** Where a project's wiki page lives on disk (for the weekly brief); absent = the relative path is shown */
  retroPagePath?(projectPath: string, relativePath: string): string;
}

/** Where a retro's harness gaps came from (daily: a project and day; weekly: a week). */
interface GapOrigin {
  /** Decision key suffix (`retro:<key>`) */
  key: string;
  /** "the 2026-09-30 autopilot retro of CE" — for the ticket description */
  label: string;
  /** `source` of the filed tickets */
  source: string;
  /** Where the retro page is, for the ticket description */
  pageNote: string;
  cardTitle: string;
  /** Stored with the open card */
  decisionProjectId: string;
  /** Project to trace the filed tickets on; null = not traced */
  traceProject: Project | null;
  traceData: Record<string, unknown>;
}

/** What a weekly cross-team retro submission did (#985). */
export interface WeeklyRetroResult extends Omit<RetroResult, 'day'> {
  week: string;
}

/** What a retro submission did. */
export interface RetroResult {
  day: string;
  wikiPath: string;
  written: boolean;
  filed: Array<{ id: string; title: string }>;
  duplicates: Array<{ title: string; duplicateOf: string }>;
  /** Gaps over the day's cap (not filed) */
  overCap: string[];
  decisionId: string | null;
  /** Tickets cancelled because the owner card could not be asked */
  unasked?: string[];
}

/** One day of the runs list. */
export interface AutopilotRunDay {
  day: string;
  runTraceId: string | null;
  traces: Array<{ traceId: string; kind: string; summary: string; ticketId?: string; labels: string[]; updatedAt: string }>;
}

/** Usage boosts in force for a set of teams (the token cap service). */
export type TicketAutopilotBoostSource = (teamIds: string[]) => { extra: number; unlimited: boolean };

/** A message to the owner through the usual owner-notification path. */
export interface OwnerNotice {
  title: string;
  message: string;
  urgent: boolean;
}

/** Dependencies. */
export interface TicketAutopilotDeps {
  tickets: TicketAutopilotTicketStore;
  pool: TicketAutopilotPool;
  directory: TicketAutopilotDirectory;
  workflow: TicketAutopilotWorkflow;
  ledger: TicketAutopilotLedger;
  /**
   * Boosts on the project's teams (team or everyone boosts). The daily
   * budget honours them: +X raises it for the day, unlimited lifts it.
   */
  boosts?: TicketAutopilotBoostSource;
  /** Whether any spend cap (agent, team or total) covers these teams; absent = unknown (no warning) */
  teamsCapped?: (teamIds: string[]) => boolean;
  /** Sends to the owner; resolves false when it could not be sent (retried on the next tick) */
  notifyOwner: (notice: OwnerNotice) => Promise<boolean>;
  /** JSON file holding the autopilot's bookkeeping */
  stateFile: string;
  /**
   * Link to the Slack card / thread where a ticket waits on the owner
   * (decision cards). The digest links to it; it never repeats the question.
   */
  cardLinkOf?: (projectPath: string, ticketId: string) => Promise<string | null>;
  /** Description of a role (role.json / user override), for the brief's role lines; absent = built-in fallbacks only */
  roleDescription?: (role: string) => Promise<string | null>;
  /** Tagged traces for the stats (default: the process trace store + analysis) */
  traces?: AutopilotTraceReader;
  /**
   * The project's milestones of a reviewed day — experiment cards closed,
   * OKRs completed (#985). A day with one gets its retro even when the
   * retro is off or the autopilot did nothing. Absent = no milestones.
   */
  retroMilestones?: (project: Project, day: string) => Promise<RetroMilestone[]>;
  /** Whether an autopilot experiment on the project is running (turns the retro on by default) */
  runningExperiment?: (projectId: string) => Promise<boolean>;
  /**
   * What a session may read of a project as an experiment supervisor (#1026):
   * read-only stats, runs and traces; null = it supervises nothing there.
   * Absent = no supervisor access.
   */
  supervisionOf?: (session: string, projectId: string) => Promise<ExperimentSupervision | null>;
  /** Retro side effects; absent = no retro is scheduled and submits answer 503 */
  retro?: AutopilotRetroDeps;
  /** The goal as a contract of confirmed key results; absent = goals stay free text */
  contract?: AutopilotContractDeps;
  /**
   * The project's active goal (goals log / active project OKRs) for the goal
   * replan (specs/2026-10-04-autopilot-goal-replan.md). Absent = no goal: the
   * autopilot never replans.
   */
  goalOf?: (project: Project, now: Date) => Promise<ProjectGoal | null>;
  /**
   * When the project's goal / OKRs last changed (file times only, no reads);
   * a change after a replan backoff started lifts it. Absent = only a new
   * ticket lifts a backoff.
   */
  goalChangedAt?: (project: Project) => Promise<number | null>;
  /** Open experiment cards of the project, for the replan brief (absent = none) */
  openExperiments?: (project: Project) => Promise<ReplanExperiment[]>;
  /**
   * The "Team leads" block of the evening digest: lead share of team tokens,
   * nudges, kept work (crewly#1083). Absent or null = no block.
   */
  leadShareDigest?: (now: Date) => Promise<string | null>;
  /**
   * The spot-check line of the evening digest (crewly#1315): how many verified
   * items were re-checked today and how many artifacts were gone. Absent or
   * null = no line.
   */
  spotCheckDigest?: (now: Date) => Promise<string | null>;
  /**
   * Re-push a live WorkItem's brief to its idle assignee (stalled work).
   * Resolves false (or `failed`) when it was not written, `waiting` when the
   * earlier notice still sits on the member's queue. Absent = stalled work is
   * only reported (stop reason), never acted on.
   */
  redeliverWork?: (workItem: WorkItem) => Promise<boolean | RedeliverResult>;
  /** Let an idle member take the best ready ticket now (AutoClaim). Absent = left to AutoClaim's own poll. */
  claimReadyFor?: (session: string) => Promise<boolean>;
  now?: () => Date;
  logger?: ComponentLogger;
}

/** Per-project bookkeeping. */
interface ProjectState {
  /** Goal contract bookkeeping (specs/2026-12-28-goal-contract.md) */
  contract?: {
    /** Values of the confirmed key results at the last goal replan */
    signature?: string;
    /** Goal replans since with the same values */
    sameReplans?: number;
    /** The owner was told nothing is moving */
    staleTold?: boolean;
    /** Values the owner was told were all reached */
    reachedSignature?: string;
  };
  lastTriageAt?: number;
  lastTriageWorkItemId?: string;
  listed?: Record<string, ListedTicket>;
  /** Local date the budget-paused notice went out */
  budgetNoticeDate?: string;
  /** When the autopilot paused on its budget (ms), until it resumes (traced) */
  budgetPausedAt?: number;
  /** Skip reasons already traced today (one event per reason per day) */
  skips?: { day: string; reasons: string[] };
  /** Tickets already traced as listed in a triage today */
  triaged?: { day: string; ids: string[] };
  /** Reviewed day of the last retro scheduled */
  retroScheduledFor?: string;
  /** Reviewed day already found to have no milestone (the day is over, so this does not change) */
  retroNoMilestonesFor?: string;
  /** Retro scheduling reads keep failing: next try (ms) and how many failed */
  retroRetryAt?: number;
  retroFailures?: number;
  retroWorkItemId?: string;
  /**
   * Goal replans of the local day (the daily limit) and the last one;
   * `assessed` once its outcome (tickets opened or not) set the backoff
   */
  replans?: {
    day: string;
    count: number;
    lastAt?: number;
    lastWorkItemId?: string;
    assessed?: boolean;
    /** Replans of `day` that opened tickets: they do not count toward the daily cap (CREW-265) */
    productive?: number;
  };
  /** Backing off after replans that opened no tickets */
  replanBackoff?: ReplanBackoff;
  /** Why the autopilot stopped (traced on change), and since when (ms) */
  stop?: { reason: AutopilotStopReason; since: number; /** When it may act again (epoch ms), waiting / cap reasons */ until?: number; /** What failed behind a system_error */ detail?: StopDetail };
  /** Self-reviews filed (newest last, capped) */
  selfReviews?: SelfReviewRecord[];
  /**
   * The last self-review asked: when, its WorkItem, and what the project
   * looked like then (latest ticket change, stop reason) — "nothing
   * changed" is measured against it
   */
  selfReviewAsk?: { at: number; workItemId: string; ticketsAt: number; stopReason: AutopilotStopReason | null };
  /** Stalled in-progress tickets acted on (ticket id → re-deliveries, last action) */
  stalls?: Record<string, StallRecord>;
}

/** Retro bookkeeping across projects. */
interface RetroState {
  /** Harness-gap tickets filed per local day (the cap) */
  gapDays: Record<string, number>;
  /** Gaps filed earlier (dedupe) */
  gaps: Array<{ title: string; at: number }>;
  /** Open approval cards → the tickets they decide */
  decisions: Record<string, { projectId: string; projectPath: string; ticketIds: string[] }>;
  /** Daily retros filed (the weekly cross-team retro reads them; pruned after RETRO_FILED_MEMORY_DAYS) */
  filed: FiledRetro[];
  /** The weekly cross-team retro's bookkeeping */
  weekly: { scheduledFor?: string; workItemId?: string; retryAt?: number; failures?: number };
}

/** One daily retro a lead filed. */
interface FiledRetro {
  projectId: string;
  projectName: string;
  day: string;
  at: number;
  problems: number;
  /** Harness-gap tickets it filed */
  gaps: Array<{ id: string; title: string }>;
}

/** Everything the autopilot remembers across restarts. */
interface AutopilotState {
  /** Open key-results cards by decision id */
  contractDecisions?: Record<string, { projectId: string; projectName: string; missionId: string; krIds: string[]; by: string }>;
  projects: Record<string, ProjectState>;
  questions: { lastSentAt?: number; sentKeys: string[] };
  digest: { lastSentDate?: string; lastSentAt?: number };
  retro: RetroState;
}

/** The driver of a project. */
export interface ResolvedDriver {
  session: string;
  teamId: string;
  source: 'setting' | 'team_lead';
}

/**
 * Why the three token counts differ (shown with the stats): the budget gate
 * and the ledger count every team agent session since local midnight; the
 * trace count is only the autopilot's own traced work; the per-day budget in
 * the stats is the plain setting, boosts included only in `budgetNow`.
 */
export const TOKEN_SCOPES = {
  budget: 'Gate: every team agent session today (local midnight), against the setting plus boosts.',
  ledger: 'budget.ledgerTokens: the same team sessions per day; compare it with budgetNow, not with the trace count.',
  trace: 'tokens: only tokens recorded on autopilot run/ticket traces; agent work without trace usage events counts 0 here.',
  dailyBudget: 'budget.dailyBudgetTokens per day is the plain setting; boosts raise only today (budgetNow.boostTokens).',
} as const;

/** What {@link TicketAutopilotService.getStats} returns. */
export type AutopilotStatsView = AutopilotStats & {
  project: { id: string; name: string };
  settings: ResolvedTicketAutopilotSettings;
  pausedForToday: boolean;
  /** Left today before the pause */
  budgetNow: { usedTodayTokens: number; budgetTodayTokens: number | null; remainingTokens: number | null; boostTokens: number };
  tokenScopes: typeof TOKEN_SCOPES;
};

/** What {@link TicketAutopilotService.getStatus} returns. */
export interface TicketAutopilotStatus {
  project: { id: string; name: string; path: string };
  settings: ResolvedTicketAutopilotSettings;
  driver: ResolvedDriver | null;
  /** Budget (cost-weighted) tokens used today by the project's team agents: the number the budget gate compares */
  usedTodayTokens: number;
  /** Raw tokens (input incl. cached + output) used today, for reporting beside {@link usedTodayTokens} */
  usedTodayRawTokens: number;
  /** Today's budget with boosts (null = unlimited today) */
  budgetTodayTokens: number | null;
  /** Boost tokens added today */
  boostTokens: number;
  pausedForToday: boolean;
  triageInFlight: boolean;
  lastTriageAt: string | null;
  /** A goal replan of the project is live */
  replanInFlight: boolean;
  /** Goal replans created today */
  replansToday: number;
  lastReplanAt: string | null;
  /** First day replans may run again while backing off after empty replans (null = not backing off) */
  replanBackoffUntil: string | null;
  /** When replans may run again while backing off (ISO; null = not backing off) */
  replanBackoffUntilAt: string | null;
  /** Whether the daily retro runs (the setting, else on while an autopilot experiment runs) */
  retroOn: boolean;
  /** Speed mode (also in `settings.speedMode`) */
  speedMode: AutopilotSpeedMode;
  /** Why the autopilot is not producing work (null = running, or between replans) */
  stopReason: AutopilotStopReason | null;
  /** The stop reason in words */
  stopReasonText: string | null;
  /** For a system_error: the work item, ticket and error behind it */
  stopDetail: StopDetail | null;
  /** When the next replan may run (ISO), for `waiting_for_replan` / `daily_replan_cap` */
  stopUntil: string | null;
  /** Since when it has been stopped for that reason (ISO) */
  stoppedSince: string | null;
  /** The driver's latest self-review */
  lastSelfReview: SelfReviewRecord | null;
  /** When the next self-review is due (ISO; asked then only if something changed or someone is idle) */
  nextSelfReviewAt: string | null;
}

/** A self-review submission (`POST …/self-review`). */
export interface SelfReviewInput {
  gap: string;
  moved?: string;
  nextBet: string;
}

/** Outcome of one project evaluation. */
export interface ProjectEvaluation {
  projectId: string;
  decision: TriageDecision;
  /**
   * The goal-replan decision, when triage found nothing to triage and the
   * project has a goal (absent otherwise: the evaluation is as before)
   */
  replan?: ReplanDecision;
  /** The triage WorkItem created (decision `triage`), or the replan WorkItem (replan `replan`) */
  workItem?: WorkItem;
}

/**
 * What failed behind a `system_error` stop: the stuck autopilot WorkItem when
 * delivery is stuck (it outranks), else the newest failed project WorkItem.
 * Only ids, a one-line redacted error message and a short code: never a payload.
 *
 * @param stuck - The autopilot WorkItem queued for long while its target sits idle
 * @param failed - The newest failed project WorkItem in the lookback
 * @param failedCount - Failed WorkItems of the project in the lookback
 * @returns The detail, or undefined when no WorkItem is known
 */
function systemErrorDetail(stuck: WorkItem | undefined, failed: WorkItem | undefined, failedCount: number): StopDetail | undefined {
  const wi = stuck ?? failed;
  if (!wi) return undefined;
  const ticketId = (wi.metadata?.projectTicket as { id?: unknown } | undefined)?.id;
  const rawCode = (wi.result as { code?: unknown } | undefined)?.code ?? (wi.metadata as { errorCode?: unknown } | undefined)?.errorCode;
  const code = typeof rawCode === 'string' && rawCode.length <= 64 && /^[A-Za-z0-9_.:-]+$/.test(rawCode) ? rawCode : undefined;
  const error = stuck ? undefined : sanitizeStopError(wi.error);
  return {
    kind: stuck ? 'stuck_delivery' : 'failed',
    workItemId: wi.id,
    ...(typeof ticketId === 'string' && ticketId ? { ticketId } : {}),
    ...(error ? { error } : {}),
    ...(code && !stuck ? { code } : {}),
    ...(!stuck && failedCount > 0 ? { failedCount } : {}),
  };
}

/**
 * Session of a member (the running session, else its stable agent id).
 *
 * @param m - Team member
 * @returns Session name or empty string
 */
function sessionOf(m: TeamMember): string {
  return m.sessionName || m.agentId || '';
}

export class TicketAutopilotService {
  private static instance: TicketAutopilotService | null = null;

  private readonly deps: TicketAutopilotDeps;
  private readonly logger: ComponentLogger;
  private readonly now: () => Date;
  private state: AutopilotState | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Serialises evaluations so an idle event and the tick never create two triages */
  private chain: Promise<unknown> = Promise.resolve();
  /** Unsubscribe of the ticket-change tracing listener */
  private unlisten: (() => void) | null = null;
  /** Serialises retro submissions */
  private retroChain: Promise<unknown> = Promise.resolve();

  /**
   * @param deps - Stores, pool, ledger, owner notifier, state file, clock
   */
  constructor(deps: TicketAutopilotDeps) {
    this.deps = deps;
    this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('TicketAutopilot');
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * The wired process-wide instance, or null before boot wired it.
   *
   * @returns Instance or null
   */
  static getInstance(): TicketAutopilotService | null {
    return TicketAutopilotService.instance;
  }

  /**
   * Install the process-wide instance (boot path).
   *
   * @param service - Instance, or null to clear (tests)
   */
  static setInstance(service: TicketAutopilotService | null): void {
    TicketAutopilotService.instance = service;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Install the brakes on the ticket workflow and start the periodic tick.
   *
   * @param intervalMs - Tick interval (0 = no timer; tests call {@link tick})
   */
  start(intervalMs: number = TICKET_AUTOPILOT_CONSTANTS.TICK_INTERVAL_MS): void {
    this.deps.workflow.setAutopilotPolicy?.(this.policy());
    // Ticket status / label changes go into the ticket's autopilot trace
    // (specs/2026-10-03-autopilot-experiments.md §1).
    if (!this.unlisten && this.deps.tickets.onChange) {
      this.unlisten = this.deps.tickets.onChange(createAutopilotTicketListener(() => this.deps.directory.getProjects(), this.now));
    }
    if (intervalMs > 0 && !this.timer) {
      this.timer = setInterval(() => {
        void this.tick().catch((err) =>
          this.logger.warn('Ticket autopilot tick failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) }),
        );
      }, intervalMs);
      this.timer.unref?.();
    }
  }

  /** Stop the tick and remove the brakes. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.deps.workflow.setAutopilotPolicy?.(null);
    this.unlisten?.();
    this.unlisten = null;
  }

  /**
   * The brakes the ticket workflow asks about.
   *
   * @returns Policy bound to this service
   */
  policy(): ProjectTicketAutopilotPolicy {
    return {
      isAutoClaimPaused: async (project) => {
        const settings = resolveTicketAutopilotSettings(project.ticketAutopilot);
        if (!settings.enabled) return false;
        const teams = await this.projectTeams(project, { includePaused: true });
        return this.usedToday(teams) >= this.budgetToday(settings, teams).tokens;
      },
      maxInFlightPerMember: async (project) => {
        const settings = resolveTicketAutopilotSettings(project.ticketAutopilot);
        return settings.enabled ? settings.maxInFlightPerMember : null;
      },
      checkCreate: (project, caller, input) => this.checkReplanTicket(project, caller, input),
    };
  }

  /**
   * The metric rule of replan tickets (specs/2026-10-04-autopilot-speed-modes.md §3):
   * a ticket created by the driver of a live goal replan of the project must
   * name the goal metric it moves. The owner's, the orchestrator's and any
   * ticket created outside a replan are never checked.
   *
   * @param project - Project
   * @param caller - Who creates the ticket
   * @param input - The create input
   * @returns Why it is refused (sent back to the agent), or null to allow it
   */
  async checkReplanTicket(project: Project, caller: ProjectTicketCaller, input: Pick<CreateProjectTicketInput, 'title' | 'description'> & { metric?: string }): Promise<string | null> {
    if (!caller.session || caller.session === ORCHESTRATOR_SESSION_NAME) return null;
    const settings = resolveTicketAutopilotSettings(project.ticketAutopilot);
    if (!settings.enabled) return null;
    const nowMs = this.now().getTime();
    const ttlMs = settings.replanTtlHours * 60 * 60 * 1000;
    const replan = (await this.deps.pool.getAllItems()).find(
      (wi) =>
        wi.metadata?.kind === TICKET_AUTOPILOT_CONSTANTS.REPLAN_METADATA_KIND &&
        wi.metadata?.projectId === project.id &&
        wi.target === caller.session &&
        LIVE_STATUSES.has(wi.status) &&
        nowMs - (Date.parse(wi.createdAt) || nowMs) < ttlMs,
    );
    if (!replan) return null;
    const metric = ticketMetricRef(input);
    // Confirmed key results: the ticket names the one it moves (specs/2026-12-28-goal-contract.md).
    const contract = metric && this.deps.contract ? await this.deps.contract.viewOf(project, []).catch(() => null) : null;
    const active = contract?.state === 'active' ? contract : null;
    if (metric && (!active || active.confirmed.some((kr) => namesKeyResult(metric, kr)))) return null;
    if (active) {
      traceAutopilotAction(project, 'replan_ticket_rejected', {
        summary: `${project.name}: a replan ticket that names no confirmed key result was refused ("${String(input.title ?? '').slice(0, 80)}")`,
        outcome: 'blocked',
        workItemId: replan.id,
        session: caller.session,
        data: { title: String(input.title ?? '').slice(0, 140), metric: String(metric).slice(0, 140) },
        alsoTraceId: replan.traceId ?? null,
        now: this.now(),
      });
      return contractTicketRejection(String(input.title ?? ''), active);
    }
    traceAutopilotAction(project, 'replan_ticket_rejected', {
      summary: `${project.name}: a replan ticket without a goal metric was refused ("${String(input.title ?? '').slice(0, 80)}")`,
      outcome: 'blocked',
      workItemId: replan.id,
      session: caller.session,
      data: { title: String(input.title ?? '').slice(0, 140) },
      alsoTraceId: replan.traceId ?? null,
      now: this.now(),
    });
    return replanMetricRejection(String(input.title ?? ''), project.name);
  }

  // ---------------------------------------------------------------------------
  // Settings (owner / orchestrator only)
  // ---------------------------------------------------------------------------

  /**
   * The project's autopilot settings and live status.
   *
   * @param ref - Project id, name or path
   * @param caller - Owner or orchestrator
   * @returns Settings, driver, today's spend, pause / triage state
   * @throws ProjectTicketError(403/404)
   */
  async getStatus(ref: string, caller: ProjectTicketCaller): Promise<TicketAutopilotStatus> {
    const project = await this.deps.workflow.resolveProject(ref);
    await this.requireOwnerOrOrc(caller, project);
    return this.statusOf(project);
  }

  /**
   * Change the project's autopilot settings.
   *
   * @param ref - Project id, name or path
   * @param input - `enabled`, `driver`, `dailyBudgetTokens`, `maxInFlightPerMember` (null resets one)
   * @param caller - Owner or orchestrator
   * @returns The new status
   * @throws ProjectTicketError(400) on invalid input or a driver who is not a lead of a project team; (403/404)
   */
  async updateSettings(ref: string, input: TicketAutopilotSettingsInput, caller: ProjectTicketCaller): Promise<TicketAutopilotStatus> {
    const resolved = await this.deps.workflow.resolveProject(ref);
    await this.requireOwnerOrOrc(caller, resolved);
    // Re-read the stored record right before the write so a concurrent change
    // of another field is not lost.
    const project = (await this.deps.directory.getProjects()).find((p) => p.id === resolved.id) ?? resolved;
    const result = applyTicketAutopilotInput(project.ticketAutopilot, input);
    if (!result.ok) throw new ProjectTicketError(400, result.error);
    const teams = await this.projectTeams(project);
    if (result.settings.driver && !this.findLead(teams, result.settings.driver)) {
      throw new ProjectTicketError(400, `driver ${result.settings.driver} is not a team lead on a team that works on ${project.name}`);
    }
    const updated: Project = { ...project, ticketAutopilot: result.settings, updatedAt: this.now().toISOString() };
    await this.deps.directory.saveProject(updated, { ticketAutopilot: 'replace', caller: `autopilot.updateSettings by ${caller.session ?? 'owner'}` });
    this.logger.info('Ticket autopilot settings changed', {
      projectId: project.id,
      by: caller.session ?? 'owner',
      settings: result.settings,
    });
    const before = resolveTicketAutopilotSettings(project.ticketAutopilot);
    const after = resolveTicketAutopilotSettings(result.settings);
    if (before.speedMode !== after.speedMode) await this.onSpeedModeChanged(updated, before.speedMode, after, caller);
    return this.statusOf(updated);
  }

  /**
   * A project's speed mode changed: re-time a backoff that still holds to the
   * new mode's retry (switching to Rush must not wait out Normal's "next
   * day"), and trace the change.
   *
   * @param project - The saved project
   * @param from - Previous mode
   * @param settings - New resolved settings
   * @param caller - Who changed it
   */
  private async onSpeedModeChanged(project: Project, from: AutopilotSpeedMode, settings: ResolvedTicketAutopilotSettings, caller: ProjectTicketCaller): Promise<void> {
    const state = await this.loadState();
    const ps = state.projects[project.id];
    const now = this.now();
    const backoff = ps?.replanBackoff;
    if (ps && backoff && replanBackoffHolds(backoff, now.getTime(), localDateKey(now))) {
      const retry = settings.emptyReplanRetry;
      let resumeAt: number;
      if (retry.unit === 'hours') resumeAt = backoff.since + retry.amount * 60 * 60 * 1000;
      else {
        const d = new Date(backoff.since);
        resumeAt = new Date(d.getFullYear(), d.getMonth(), d.getDate() + Math.max(1, retry.amount), 0, 0, 0, 0).getTime();
      }
      ps.replanBackoff = { ...backoff, resumeAt, resumeDay: localDateKey(new Date(resumeAt)) };
      await this.saveState();
    }
    traceAutopilotAction(project, 'mode_changed', {
      summary: `${project.name}: autopilot speed ${from} → ${settings.speedMode}`,
      outcome: 'ok',
      ...(caller.session ? { session: caller.session, actor: { kind: 'agent' as const, session: caller.session } } : { actor: { kind: 'owner' as const } }),
      data: {
        from,
        to: settings.speedMode,
        replansPerDay: settings.replansPerDay,
        replanMinGapMs: settings.replanMinGapMs,
        selfReviewEveryMs: settings.selfReviewEveryMs,
        dailyBudgetTokens: settings.dailyBudgetTokens,
        budgetSource: settings.budgetSource,
      },
      now,
    });
    this.logger.info('Ticket autopilot speed mode changed', { projectId: project.id, from, to: settings.speedMode, by: caller.session ?? 'owner' });
  }

  // ---------------------------------------------------------------------------
  // Triggers
  // ---------------------------------------------------------------------------

  /**
   * Periodic pass: evaluate every enabled project, then the daily digest.
   * Owner questions are decision cards now (specs/2026-10-01-decision-cards.md):
   * the asking agent posts them in the ticket's thread; there is no batched DM.
   *
   * @returns Per-project evaluations
   */
  async tick(): Promise<ProjectEvaluation[]> {
    // Crewly is winding down for a shutdown / restart: start no new work.
    if (RestartDrainService.getInstance().isWindingDown()) return [];
    return this.serial(async () => {
      const projects = (await this.deps.directory.getProjects()).filter((p) => resolveTicketAutopilotSettings(p.ticketAutopilot).enabled);
      const out: ProjectEvaluation[] = [];
      for (const project of projects) {
        try {
          out.push(await this.evaluateProject(project, 'tick'));
        } catch (err) {
          this.logger.warn('Ticket autopilot evaluation failed', { projectId: project.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (projects.length > 0) {
        await this.processStalledWork(projects).catch((err) =>
          this.logger.warn('Autopilot stalled-work pass failed', { error: err instanceof Error ? err.message : String(err) }),
        );
        await this.processStopReasons(projects).catch((err) =>
          this.logger.warn('Autopilot stop-reason pass failed', { error: err instanceof Error ? err.message : String(err) }),
        );
        await this.processSelfReviews(projects).catch((err) =>
          this.logger.warn('Autopilot self-review pass failed', { error: err instanceof Error ? err.message : String(err) }),
        );
        await this.processDigest(projects).catch((err) =>
          this.logger.warn('Ticket digest pass failed', { error: err instanceof Error ? err.message : String(err) }),
        );
        await this.processRetros(projects).catch((err) =>
          this.logger.warn('Autopilot retro pass failed', { error: err instanceof Error ? err.message : String(err) }),
        );
        await this.processWeeklyRetro().catch((err) =>
          this.logger.warn('Weekly autopilot retro pass failed', { error: err instanceof Error ? err.message : String(err) }),
        );
      }
      return out;
    });
  }

  /**
   * A member went idle and AutoClaim found nothing ready for it: evaluate
   * the enabled projects it works on right away (bounded by
   * {@link TICKET_AUTOPILOT_CONSTANTS.IDLE_TRIGGER_MIN_INTERVAL_MS}).
   *
   * @param session - The idle agent
   * @returns Per-project evaluations
   */
  async onMemberIdle(session: string): Promise<ProjectEvaluation[]> {
    if (!session) return [];
    return this.serial(async () => {
      const teams = (await this.deps.directory.getTeams()).filter(
        (t) => !t.archived && (t.members ?? []).some((m) => sessionOf(m) === session || m.sessionName === session),
      );
      const projectIds = new Set(teams.flatMap((t) => t.projectIds ?? []));
      if (projectIds.size === 0) return [];
      const projects = (await this.deps.directory.getProjects()).filter(
        (p) => projectIds.has(p.id) && resolveTicketAutopilotSettings(p.ticketAutopilot).enabled,
      );
      const out: ProjectEvaluation[] = [];
      for (const project of projects) {
        try {
          out.push(await this.evaluateProject(project, 'member_idle', session));
        } catch (err) {
          this.logger.warn('Ticket autopilot idle evaluation failed', { projectId: project.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return out;
    });
  }

  // ---------------------------------------------------------------------------
  // Evaluation
  // ---------------------------------------------------------------------------

  /**
   * Evaluate one project and, when {@link decideTriage} says so, wake its
   * driver with a triage WorkItem.
   *
   * @param project - Project (with its stored settings)
   * @param trigger - Periodic tick or a member going idle
   * @param idleSession - The member that just went idle
   * @returns The decision (and the WorkItem when one was created)
   */
  private async evaluateProject(project: Project, trigger: TriageTrigger, idleSession?: string): Promise<ProjectEvaluation> {
    const settings = resolveTicketAutopilotSettings(project.ticketAutopilot);
    const state = await this.loadState();
    const ps = (state.projects[project.id] ??= {});
    const now = this.now();
    const nowMs = now.getTime();
    const teams = await this.projectTeams(project);
    const driver = this.resolveDriver(settings, teams);
    const spendTeams = await this.projectTeams(project, { includePaused: true });
    const usage = this.usageToday(spendTeams);
    const spent = usage.budget;
    const budget = this.budgetToday(settings, spendTeams).tokens;

    if (settings.enabled && spent >= budget) await this.noticeBudgetPaused(project, ps, spent, budget, now, teams[0]?.name, usage.raw, this.hasNoSpendCap(spendTeams));
    this.traceBudgetState(project, ps, settings.enabled && spent >= budget, spent, budget, now, usage.raw);

    const { tickets } = await this.deps.tickets.list(project.path);
    const live = await this.liveItem(project, nowMs, TICKET_AUTOPILOT_CONSTANTS.TRIAGE_METADATA_KIND);
    const liveReplan = await this.liveItem(project, nowMs, TICKET_AUTOPILOT_CONSTANTS.REPLAN_METADATA_KIND, settings.replanTtlHours);
    const selection = selectTriageCandidates({ tickets, teams, now: nowMs, listed: ps.listed, skipLabels: settings.skipLabels });
    const members = teams.flatMap((t) => t.members ?? []);
    const anyoneIdle =
      (!!idleSession && members.some((m) => sessionOf(m) === idleSession || m.sessionName === idleSession)) || members.some((m) => isMemberIdle(m));

    const decision = decideTriage({
      enabled: settings.enabled,
      driver: driver?.session ?? null,
      trigger,
      now: nowMs,
      candidateCount: selection.candidates.length,
      liveTriage: !!live,
      ...(liveReplan ? { liveReplanAt: Date.parse(liveReplan.createdAt) || nowMs } : {}),
      lastTriageAt: ps.lastTriageAt,
      anyoneIdle,
      usedTodayTokens: spent,
      dailyBudgetTokens: budget,
    });
    if (decision.action === 'skip' || !driver) {
      // Nothing to triage: a project with a goal may wake its driver to plan
      // the next tickets instead (specs/2026-10-04-autopilot-goal-replan.md).
      if (decision.action === 'skip' && decision.reason === 'nothing_to_triage' && driver) {
        const replan = await this.evaluateReplan(project, {
          settings,
          ps,
          driver,
          trigger,
          now,
          tickets,
          teams,
          idleSession,
          spent,
          budget,
          liveTriage: !!live,
          liveReplanId: liveReplan?.id ?? null,
          candidateCount: selection.candidates.length,
          anyoneIdle,
        });
        if (replan?.workItem) return { projectId: project.id, decision, replan: replan.decision, workItem: replan.workItem };
        this.logger.debug('Ticket autopilot: no triage', { projectId: project.id, trigger, decision, replan: replan?.decision });
        this.traceSkip(project, ps, decision.reason, trigger, selection.candidates.length, now);
        await this.saveState();
        return { projectId: project.id, decision, ...(replan ? { replan: replan.decision } : {}) };
      }
      this.logger.debug('Ticket autopilot: no triage', { projectId: project.id, trigger, decision });
      if (decision.action === 'skip') this.traceSkip(project, ps, decision.reason, trigger, selection.candidates.length, now);
      await this.saveState();
      return { projectId: project.id, decision };
    }

    const briefMembers = await this.briefMembers(teams, tickets, idleSession);
    const brief = buildTriageBrief({
      project: { id: project.id, name: project.name },
      candidates: selection.candidates,
      more: selection.more,
      members: briefMembers,
      maxInFlightPerMember: settings.maxInFlightPerMember,
      now: nowMs,
      budget: { usedTokens: spent, budgetTokens: Number.isFinite(budget) ? budget : null },
    });
    const n = selection.candidates.length;
    const workItem = createWorkItem({
      type: TICKET_AUTOPILOT_CONSTANTS.TRIAGE_WORK_ITEM_TYPE,
      owner: 'team_lead',
      target: driver.session,
      title: `Ticket triage: ${project.name} (${n} ticket${n === 1 ? '' : 's'})`,
      description: `Decide ${n} ticket${n === 1 ? '' : 's'} of ${project.name}: ready + assign, split, ask the owner, or cancel.`,
      briefMarkdown: capBrief(brief),
      metadata: {
        kind: TICKET_AUTOPILOT_CONSTANTS.TRIAGE_METADATA_KIND,
        projectId: project.id,
        projectPath: project.path,
        teamId: driver.teamId,
        requiresVerification: false,
        ticketIds: selection.candidates.map((c) => c.ticket.id),
        trigger,
      },
    });
    workItem.createdAt = now.toISOString();
    workItem.targetSource = 'assigned';
    // The triage turn runs in its own trace (tagged with the project and day),
    // so its calls and usage never eat the run trace's event budget.
    autopilotRunTrace(project, now);
    const triageTrace = startTriageTrace(project, n, now);
    if (triageTrace) workItem.traceId = triageTrace;
    await this.deps.pool.addToPool(workItem);
    this.traceTriage(project, ps, workItem, driver.session, trigger, selection.candidates.map((c) => c.ticket), now);

    ps.lastTriageAt = nowMs;
    ps.lastTriageWorkItemId = workItem.id;
    const listed: Record<string, ListedTicket> = {};
    const openIds = new Set(tickets.map((t) => t.id));
    for (const [id, entry] of Object.entries(ps.listed ?? {})) if (openIds.has(id)) listed[id] = entry;
    for (const c of selection.candidates) listed[c.ticket.id] = { updatedAt: c.ticket.updatedAt, at: nowMs };
    ps.listed = listed;
    await this.saveState();
    this.logger.info('Ticket autopilot woke the driver to triage', {
      projectId: project.id,
      driver: driver.session,
      trigger,
      tickets: workItem.metadata?.ticketIds,
      workItemId: workItem.id,
    });
    return { projectId: project.id, decision, workItem };
  }

  /**
   * Evaluate a goal replan for a project with nothing to triage and, when
   * {@link decideReplan} says so, wake the driver with ONE `goal_replan`
   * WorkItem: the goal, the tickets closed lately, open experiment cards and
   * the ask. The driver opens the tickets; the autopilot never makes them
   * ready or starts work.
   *
   * @param project - Project
   * @param c - The evaluation's state
   * @returns The decision and the WorkItem created, or null when the project has no goal (nothing changes)
   */
  private async evaluateReplan(
    project: Project,
    c: {
      settings: ResolvedTicketAutopilotSettings;
      ps: ProjectState;
      driver: ResolvedDriver;
      trigger: TriageTrigger;
      now: Date;
      tickets: ProjectTicket[];
      teams: Team[];
      idleSession?: string;
      spent: number;
      budget: number;
      liveTriage: boolean;
      /** The live (not expired) replan, if any */
      liveReplanId: string | null;
      candidateCount: number;
      anyoneIdle: boolean;
    },
  ): Promise<{ decision: ReplanDecision; workItem?: WorkItem } | null> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    // No goal reader: never replans; the evaluation is as before.
    if (!this.deps.goalOf) return null;

    const nowMs = c.now.getTime();
    const today = localDateKey(c.now);
    const inFlight = inFlightByAssignee(c.tickets);
    const members = c.teams.flatMap((t) => t.members ?? []);
    const isIdle = (m: TeamMember): boolean =>
      isMemberIdle(m) || (!!c.idleSession && (sessionOf(m) === c.idleSession || m.sessionName === c.idleSession));
    const held = (m: TeamMember): number => Math.max(inFlight.get(sessionOf(m)) ?? 0, m.sessionName ? inFlight.get(m.sessionName) ?? 0 : 0, m.agentId ? inFlight.get(m.agentId) ?? 0 : 0);
    const idleWithRoom = members.some((m) => isIdle(m) && held(m) < c.settings.maxInFlightPerMember);
    // Nothing in flight (the previous replan's work is done): the mode's gap no longer applies.
    const idleAndEmpty =
      c.candidateCount === 0 &&
      members.length > 0 &&
      members.every(isIdle) &&
      !c.tickets.some((t) => (t.status === 'ready' || t.status === 'in_progress') && !isParkedTicket(t, nowMs, c.settings.skipLabels));
    // The last replan is over: did it open tickets? None → wait for the mode's retry.
    // Assessed first: a productive replan does not count toward the daily cap.
    this.assessLastReplan(project, c.ps, c.tickets, c.liveReplanId, nowMs, c.settings.emptyReplanRetry);
    const replanCounts = countReplans(c.ps.replans, today);
    const replansToday = replanCounts.counted;

    // Cheap gates first (in-memory state only); the goal is read last.
    const gates = {
      datedWork: 0,
      goalChangedSinceLastReplan: false,
      enabled: c.settings.enabled,
      driver: c.driver.session,
      maxReplansPerDay: c.settings.replansPerDay,
      replansToday,
      replansTotalToday: replanCounts.total,
      hardCeilingPerDay: C.REPLAN_HARD_CEILING_PER_DAY,
      // The speed mode's gap counts from the last replan, across days.
      ...(c.ps.replans?.lastAt !== undefined ? { lastReplanAt: c.ps.replans.lastAt } : {}),
      minGapMs: c.settings.replanMinGapMs,
      now: nowMs,
      idleAndEmpty,
      idleReplanDebounceMs: C.IDLE_REPLAN_DEBOUNCE_MS,
      usedTodayTokens: c.spent,
      dailyBudgetTokens: c.budget,
      liveTriage: c.liveTriage,
      liveReplan: !!c.liveReplanId,
      candidateCount: c.candidateCount,
      anyoneIdle: c.anyoneIdle,
      idleWithRoom,
    };
    const skip = (d: ReplanDecision): { decision: ReplanDecision } => {
      this.logger.debug('Ticket autopilot: no goal replan', { projectId: project.id, trigger: c.trigger, decision: d });
      return { decision: d };
    };
    // Work only waiting on a time (deferred tickets, blocked-until WorkItems) is busy.
    const linked = new Set(c.tickets.map((t) => t.workItemId).filter((id): id is string => !!id));
    const blockedWorkItems = linked.size > 0 ? (await this.deps.pool.getAllItems()).filter((wi) => linked.has(wi.id) && wi.status === 'blocked') : [];
    gates.datedWork = countDatedWork({ tickets: c.tickets, blockedWorkItems, now: nowMs });
    // A goal / OKR change since the last replan overrides the dated-work wait (file times only).
    const changedAt = c.ps.replanBackoff || gates.datedWork > 0 ? (this.deps.goalChangedAt ? await this.deps.goalChangedAt(project).catch(() => null) : null) : null;
    gates.goalChangedSinceLastReplan = typeof changedAt === 'number' && c.ps.replans?.lastAt !== undefined && changedAt > c.ps.replans.lastAt;
    const pre = decideReplan({ ...gates, backedOff: false, hasGoal: true });
    if (pre.action === 'skip') return skip(pre);

    // Backoff after empty replans: lifted by a new ticket or a goal / OKR
    // change (file times only).
    let backedOff = false;
    if (c.ps.replanBackoff) {
      const state = replanBackoffState(c.ps.replanBackoff, { today, tickets: c.tickets, goalChangedAt: changedAt, now: nowMs, skipLabels: c.settings.skipLabels });
      if (state === 'lifted') {
        this.logger.info('Goal replan backoff lifted (new ticket or goal change)', { projectId: project.id, streak: c.ps.replanBackoff.streak });
        delete c.ps.replanBackoff;
        await this.saveState();
      }
      backedOff = state === 'holds';
    }
    if (backedOff) return skip(decideReplan({ ...gates, backedOff, hasGoal: true }));

    const goal = await this.deps.goalOf(project, c.now).catch((err) => {
      this.logger.warn('Could not read the project goal (no replan)', { projectId: project.id, error: err instanceof Error ? err.message : String(err) });
      return null;
    });
    // No goal: the evaluation is what it was before goal replans.
    if (!goal || !goal.text.trim()) return null;
    const decision = decideReplan({ ...gates, backedOff, hasGoal: true });
    if (decision.action === 'skip') return skip(decision);

    // The goal as a contract (specs/2026-12-28-goal-contract.md): key results
    // the owner confirmed decide where the goal stands. A read that fails
    // leaves the replan as it was.
    const contract = this.deps.contract
      ? await this.deps.contract.viewOf(project, c.tickets).catch((err) => {
          this.logger.warn('Could not read the goal contract (replan goes on without it)', { projectId: project.id, error: err instanceof Error ? err.message : String(err) });
          return null;
        })
      : null;
    if (contract?.state === 'reached') {
      await this.onGoalReached(project, c.ps, contract, c.now);
      return skip({ action: 'skip', reason: 'goal_reached' });
    }
    if (contract && c.ps.contract?.reachedSignature) delete c.ps.contract.reachedSignature;
    const contractLines = !contract
      ? []
      : contract.state === 'active'
        ? renderContractForBrief(contract)
        : renderKeyResultsAsk({ projectId: project.id, state: contract.state, goals: contract.goals });

    const closed = closedTicketsSince(c.tickets, nowMs - C.REPLAN_CLOSED_LOOKBACK_DAYS * 24 * 60 * 60 * 1000, C.REPLAN_MAX_CLOSED_TICKETS);
    const experiments = this.deps.openExperiments ? await this.deps.openExperiments(project).catch(() => []) : [];
    const brief = buildReplanBrief({
      project: { id: project.id, name: project.name },
      goal: goal.text,
      closed,
      lookbackDays: C.REPLAN_CLOSED_LOOKBACK_DAYS,
      experiments,
      members: await this.briefMembers(c.teams, c.tickets, c.idleSession),
      maxInFlightPerMember: c.settings.maxInFlightPerMember,
      now: nowMs,
      lastSelfReview: c.ps.selfReviews?.[c.ps.selfReviews.length - 1] ?? null,
      ...(contractLines.length > 0 ? { contract: contractLines } : {}),
    });
    const workItem = createWorkItem({
      type: C.REPLAN_WORK_ITEM_TYPE,
      owner: 'team_lead',
      target: c.driver.session,
      title: `Plan next tickets toward the goal: ${project.name}`,
      description: `Nothing is left to triage on ${project.name}. ${REPLAN_ASK}`,
      briefMarkdown: capBrief(brief),
      metadata: {
        kind: C.REPLAN_METADATA_KIND,
        projectId: project.id,
        projectPath: project.path,
        teamId: c.driver.teamId,
        requiresVerification: false,
        trigger: c.trigger,
        goalSources: goal.sources,
        ...(contract ? { contractState: contract.state, ...(contract.next ? { keyResultId: contract.next.id } : {}) } : {}),
        closedTicketIds: closed.map((t) => t.id),
        experimentIds: experiments.map((e) => e.id),
      },
    });
    workItem.createdAt = c.now.toISOString();
    workItem.targetSource = 'assigned';
    const replanTrace = startReplanTrace(project, c.now);
    if (replanTrace) workItem.traceId = replanTrace;
    await this.deps.pool.addToPool(workItem);

    const count = replanCounts.total + 1;
    c.ps.replans = {
      day: today,
      count,
      lastAt: nowMs,
      lastWorkItemId: workItem.id,
      assessed: false,
      ...(replanCounts.productive > 0 ? { productive: replanCounts.productive } : {}),
    };
    if (contract?.state === 'active') await this.noteContractProgress(project, c.ps, contract, c.now);
    // A replan is autopilot work: it starts the day's run trace. Not an owner touch.
    traceAutopilotAction(project, 'replan', {
      summary: `${project.name}: ${c.driver.session} woken to plan the next tickets toward the goal (nothing left to triage)`,
      outcome: 'queued',
      workItemId: workItem.id,
      session: c.driver.session,
      data: {
        trigger: c.trigger,
        goalSources: goal.sources.join(','),
        closed: closed.length,
        experiments: experiments.length,
        replansToday: count,
        replansCountedToday: replansToday + 1,
        replansPerDay: c.settings.replansPerDay,
        speedMode: c.settings.speedMode,
      },
      alsoTraceId: workItem.traceId ?? null,
      now: c.now,
    });
    await this.saveState();
    this.logger.info('Ticket autopilot woke the driver to plan toward the goal', {
      projectId: project.id,
      driver: c.driver.session,
      trigger: c.trigger,
      workItemId: workItem.id,
      replansToday: count,
    });
    return { decision, workItem };
  }

  /**
   * The team section of a brief: every member once, with availability,
   * role line and in-progress count.
   *
   * @param teams - Project teams
   * @param tickets - Project tickets (in-progress counts)
   * @param idleSession - The member that just went idle
   * @returns Brief members
   */
  private async briefMembers(teams: Team[], tickets: ProjectTicket[], idleSession?: string): Promise<TriageBriefMember[]> {
    const inFlight = inFlightByAssignee(tickets);
    const seen = new Set<string>();
    const roster = teams.flatMap((t) =>
      (t.members ?? [])
        .filter((m) => {
          const s = sessionOf(m);
          if (!s || seen.has(s)) return false;
          seen.add(s);
          return true;
        })
        .map((m) => ({ team: t, m })),
    );
    const roleLines = await this.roleDescriptions(roster.map(({ m }) => m.role));
    return roster.map(({ team: t, m }) => {
      const session = sessionOf(m);
      // Stopped (idle-stopped, suspended) is "available — started when
      // assigned", never "busy"; its in-progress count is its real one.
      const availability = session === idleSession && memberAvailability(m) !== 'stopped' ? 'idle' : memberAvailability(m);
      return {
        session,
        name: m.name,
        role: m.role,
        lead: isTeamLead(t, m),
        availability,
        responsibility: memberResponsibility(m, roleLines.get(String(m.role ?? ''))),
        inFlight: inFlight.get(session) ?? 0,
      };
    });
  }

  /**
   * Record the outcome of the last goal replan once it is no longer live:
   * a ticket created since it was queued clears the backoff; none ("there
   * are none") waits for the speed mode's retry (Rush 1 h, Normal the next
   * day, Chill a week).
   *
   * @param project - Project
   * @param ps - Its bookkeeping
   * @param tickets - Its tickets
   * @param liveReplanId - The live replan, if any
   * @param nowMs - Clock
   * @param retry - The speed mode's retry after an empty replan
   */
  private assessLastReplan(
    project: Project,
    ps: ProjectState,
    tickets: ProjectTicket[],
    liveReplanId: string | null,
    nowMs: number,
    retry: { unit: 'hours' | 'days'; amount: number },
  ): void {
    const last = ps.replans;
    if (!last?.lastWorkItemId || last.lastAt === undefined || last.assessed !== false) return;
    if (liveReplanId === last.lastWorkItemId) return;
    const next = nextReplanBackoff({ replanAt: last.lastAt, replanDay: last.day, tickets, previous: ps.replanBackoff, retry, now: nowMs });
    if (next) ps.replanBackoff = next;
    else {
      delete ps.replanBackoff;
      // Opened tickets: this replan no longer counts toward the daily cap (CREW-265).
      last.productive = (last.productive ?? 0) + 1;
    }
    last.assessed = true;
    this.logger.info(next ? 'Goal replan opened no tickets: backing off' : 'Goal replan opened tickets', {
      projectId: project.id,
      workItemId: last.lastWorkItemId,
      ...(next ? { streak: next.streak, resumeDay: next.resumeDay, resumeAt: next.resumeAt } : {}),
    });
  }

  /**
   * Expire a goal replan past its TTL so it cannot hold triage forever:
   * cancelled where the pool allows it (queued / blocked / scheduled,
   * running, proposed / accepted / escalated). One the driver already
   * finished (`done_by_worker`) waits on a verdict the autopilot cannot
   * give; it is only no longer counted as live.
   *
   * @param project - Project
   * @param wi - The replan
   * @param ttlHours - Its TTL
   */
  private async expireReplan(project: Project, wi: WorkItem, ttlHours: number): Promise<void> {
    const reason = `goal replan still open after ${ttlHours}h; expired by the ticket autopilot`;
    const pool = this.deps.pool;
    try {
      if (wi.status === 'queued' || wi.status === 'blocked' || wi.status === 'scheduled') {
        await pool.cancelQueued(wi.id, reason);
      } else if (wi.status === 'running') {
        await pool.releaseClaim?.(wi.id, reason);
        await pool.transitionStatus?.(wi.id, 'cancelled', 'system', undefined, reason);
      } else if (wi.status === 'proposed' || wi.status === 'accepted' || wi.status === 'escalated') {
        await pool.transitionStatus?.(wi.id, 'cancelled', 'system', undefined, reason);
      } else {
        this.logger.debug('Expired goal replan left as is (not cancellable from its status)', { projectId: project.id, workItemId: wi.id, status: wi.status });
        return;
      }
      this.logger.info('Goal replan expired', { projectId: project.id, workItemId: wi.id, status: wi.status, ttlHours });
    } catch (err) {
      // Still expired: it no longer holds triage even if the pool refused.
      this.logger.warn('Could not cancel an expired goal replan (no longer counted as live)', {
        projectId: project.id,
        workItemId: wi.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The project's live autopilot item of a kind (triage or goal replan), if
   * any. A triage still queued (never picked up) after
   * {@link TICKET_AUTOPILOT_CONSTANTS.TRIAGE_STALE_QUEUED_MS} is cancelled so
   * a fresh one can replace it. A replan older than its TTL in any live
   * status is expired ({@link expireReplan}) and not returned.
   *
   * @param project - Project
   * @param nowMs - Clock
   * @param kind - `metadata.kind` (triage or replan)
   * @param replanTtlHours - Replan TTL (replan kind only)
   * @returns The live item, or null
   */
  private async liveItem(project: Project, nowMs: number, kind: string, replanTtlHours?: number): Promise<WorkItem | null> {
    const items = (await this.deps.pool.getAllItems()).filter(
      (wi) => wi.metadata?.kind === kind && wi.metadata?.projectId === project.id && LIVE_STATUSES.has(wi.status),
    );
    const what = kind === TICKET_AUTOPILOT_CONSTANTS.REPLAN_METADATA_KIND ? 'goal replan' : 'ticket triage';
    let live: WorkItem | null = null;
    for (const wi of items) {
      const age = nowMs - (Date.parse(wi.createdAt) || nowMs);
      if (replanTtlHours !== undefined) {
        // The driver finished its planning turn: nothing is running, so it must not hold
        // triage or the next replan until the TTL (CREW-395).
        if (wi.status === 'done_by_worker') {
          this.logger.debug('Goal replan finished by the driver; no longer holds triage', { projectId: project.id, workItemId: wi.id, ageMs: age });
          continue;
        }
        if (age >= replanTtlHours * 60 * 60 * 1000) {
          await this.expireReplan(project, wi, replanTtlHours);
          continue;
        }
      } else if (wi.status === 'queued' && age >= TICKET_AUTOPILOT_CONSTANTS.TRIAGE_STALE_QUEUED_MS) {
        await this.deps.pool.cancelQueued(wi.id, `${what} never picked up; replaced by a fresh one`).catch(() => undefined);
        this.logger.info(`Stale ${what} cancelled`, { projectId: project.id, workItemId: wi.id });
        continue;
      }
      live = wi;
    }
    return live;
  }

  // ---------------------------------------------------------------------------
  // Owner notifications
  // ---------------------------------------------------------------------------

  /**
   * Send the evening digest of the enabled projects when due.
   *
   * @param projects - Enabled projects
   * @returns True when a digest went out
   */
  private async processDigest(projects: Project[]): Promise<boolean> {
    const state = await this.loadState();
    const now = this.now();
    const lists: Array<{ project: Project; tickets: ProjectTicket[] }> = [];
    let latest = 0;
    for (const project of projects) {
      const { tickets } = await this.deps.tickets.list(project.path);
      lists.push({ project, tickets });
      for (const t of tickets) latest = Math.max(latest, Date.parse(t.updatedAt) || 0);
    }
    const decision = decideDigest({ now, lastSentDate: state.digest.lastSentDate, lastSentAt: state.digest.lastSentAt, latestTicketChangeAt: latest });
    if (!decision.send) return false;
    const midnight = localMidnight(now).getTime();
    const sections: DigestProject[] = [];
    for (const { project, tickets } of lists) {
      const waitingOnOwner = tickets.filter((t) => t.status === 'review' || (OPEN_TICKET_STATUSES.has(t.status) && hasNeedsOwnerLabel(t)));
      const links = new Map<string, string>();
      if (this.deps.cardLinkOf) {
        for (const t of waitingOnOwner) {
          const link = await this.deps.cardLinkOf(project.path, t.id).catch(() => null);
          if (link) links.set(t.id, link);
        }
      }
      const ps = state.projects[project.id];
      const review = ps?.selfReviews?.[ps.selfReviews.length - 1] ?? null;
      const freshReview = review && now.getTime() - (Date.parse(review.at) || 0) <= TICKET_AUTOPILOT_CONSTANTS.SELF_REVIEW_DIGEST_MAX_AGE_MS ? review : null;
      sections.push({
        name: project.name,
        doneToday: tickets.filter((t) => t.status === 'done' && (Date.parse(t.updatedAt) || 0) >= midnight),
        inProgress: tickets.filter((t) => t.status === 'in_progress'),
        waitingOnOwner,
        ...(links.size > 0 ? { links } : {}),
        ...(ps?.stop ? { stopReason: ps.stop.reason, stopUntil: ps.stop.until ?? null, stopDetail: ps.stop.detail ?? null } : {}),
        ...(freshReview ? { selfReview: freshReview } : {}),
      });
    }
    const leadBlock = this.deps.leadShareDigest ? await this.deps.leadShareDigest(now).catch(() => null) : null;
    const spotBlock = this.deps.spotCheckDigest ? await this.deps.spotCheckDigest(now).catch(() => null) : null;
    const extraBlock = [leadBlock, spotBlock].filter((b): b is string => !!b).join('\n\n') || null;
    const message = buildDigestMessage(sections, extraBlock);
    const ok = message
      ? await this.deps.notifyOwner({ title: 'Tickets today', message, urgent: false }).catch(() => false)
      : true; // nothing worth a message: count the day as done
    if (ok) {
      state.digest = { lastSentDate: localDateKey(now), lastSentAt: now.getTime() };
      await this.saveState();
      if (message) this.logger.info('Ticket digest sent', { projects: sections.length });
    }
    return ok && !!message;
  }

  /**
   * Tell the owner once per day that a project's autopilot paused on its budget.
   *
   * @param project - Project
   * @param ps - Its bookkeeping
   * @param spent - Budget (cost-weighted) tokens used today
   * @param budget - Daily budget (tokens, boosts included)
   * @param now - Clock
   * @param teamName - The project's team, for the boost hint
   * @param rawSpent - Raw tokens used today, shown beside the weighted figure
   * @param uncapped - True when no spend cap covers the team (the notice then says other work keeps running)
   */
  private async noticeBudgetPaused(project: Project, ps: ProjectState, spent: number, budget: number, now: Date, teamName?: string, rawSpent?: number, uncapped = false): Promise<void> {
    const today = localDateKey(now);
    if (ps.budgetNoticeDate === today) return;
    const ok = await this.deps
      .notifyOwner({ title: 'Ticket autopilot paused', message: buildBudgetPausedMessage(project.name, spent, budget, teamName, rawSpent, uncapped), urgent: false })
      .catch(() => false);
    if (ok) {
      ps.budgetNoticeDate = today;
      this.logger.info('Ticket autopilot paused on its daily budget', { projectId: project.id, spent, budget, rawSpent });
    }
  }

  // ---------------------------------------------------------------------------
  // Tracing (specs/2026-10-03-autopilot-experiments.md §1)
  // ---------------------------------------------------------------------------

  /**
   * Trace the budget brake turning on or off. A pause from an earlier day
   * ends at that day's rollover (the budget resets at midnight).
   *
   * @param project - Project
   * @param ps - Its bookkeeping
   * @param paused - Over the budget now
   * @param spent - Budget (cost-weighted) tokens used today
   * @param budget - Today's budget
   * @param now - Clock
   * @param rawSpent - Raw tokens used today (traced beside the weighted figure)
   */
  private traceBudgetState(project: Project, ps: ProjectState, paused: boolean, spent: number, budget: number, now: Date, rawSpent?: number): void {
    const today = localDateKey(now);
    if (ps.budgetPausedAt !== undefined) {
      const fromEarlierDay = localDateKey(new Date(ps.budgetPausedAt)) !== today;
      if (!paused || fromEarlierDay) {
        traceAutopilotAction(project, 'budget_resumed', {
          summary: fromEarlierDay ? `${project.name}: the daily budget reset at midnight; the autopilot runs again` : `${project.name}: under the daily budget again (boost); the autopilot runs again`,
          outcome: 'ok',
          data: { reason: fromEarlierDay ? 'new_day' : 'boost', pausedSince: new Date(ps.budgetPausedAt).toISOString(), spentTokens: spent, ...(rawSpent !== undefined ? { rawSpentTokens: rawSpent } : {}), budgetTokens: Number.isFinite(budget) ? budget : -1 },
          now,
        });
        delete ps.budgetPausedAt;
      }
    }
    if (paused && ps.budgetPausedAt === undefined) {
      ps.budgetPausedAt = now.getTime();
      traceAutopilotAction(project, 'budget_paused', {
        summary: `${project.name}: daily budget reached (${spent} of ${budget} budget tokens${rawSpent !== undefined ? `; ${rawSpent} raw` : ''}); no triage or auto-claim until it resets`,
        outcome: 'blocked',
        data: { spentTokens: spent, ...(rawSpent !== undefined ? { rawSpentTokens: rawSpent } : {}), budgetTokens: budget },
        now,
      });
    }
  }

  /**
   * Trace a skipped evaluation, once per reason change per day (the tick
   * runs every few minutes and must not flood the run trace).
   *
   * @param project - Project
   * @param ps - Its bookkeeping
   * @param reason - Why no triage
   * @param trigger - Tick or idle member
   * @param candidates - Tickets that would be triaged
   * @param now - Clock
   */
  private traceSkip(project: Project, ps: ProjectState, reason: string, trigger: TriageTrigger, candidates: number, now: Date): void {
    if (reason === 'off') return;
    const day = localDateKey(now);
    const seen = ps.skips?.day === day ? ps.skips.reasons : [];
    if (seen.includes(reason)) return;
    // A skip alone never starts the day's run trace: a day with nothing but
    // skips is not an autopilot run (and gets no retro).
    const run = traceAutopilotAction(project, 'skip', {
      summary: `${project.name}: no triage — ${SKIP_WORDS[reason] ?? reason}`,
      outcome: 'skipped',
      data: { reason, trigger, candidates },
      create: false,
      now,
    });
    if (run) ps.skips = { day, reasons: [...seen, reason] };
  }

  /**
   * Trace a triage: the step, and each ticket listed for the first time today.
   *
   * @param project - Project
   * @param ps - Its bookkeeping
   * @param workItem - The triage item
   * @param driver - Who triages
   * @param trigger - Tick or idle member
   * @param tickets - Tickets listed
   * @param now - Clock
   */
  private traceTriage(project: Project, ps: ProjectState, workItem: WorkItem, driver: string, trigger: TriageTrigger, tickets: ProjectTicket[], now: Date): void {
    traceAutopilotAction(project, 'triage', {
      summary: `${project.name}: ${driver} woken to triage ${tickets.length} ticket${tickets.length === 1 ? '' : 's'}`,
      outcome: 'queued',
      workItemId: workItem.id,
      session: driver,
      data: { trigger, count: tickets.length, tickets: tickets.map((t) => t.id).join(',') },
      alsoTraceId: workItem.traceId ?? null,
      now,
    });
    const day = localDateKey(now);
    const seen = new Set(ps.triaged?.day === day ? ps.triaged.ids : []);
    for (const t of tickets) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      traceAutopilotAction(project, 'triage_ticket', {
        summary: `${t.id} listed for triage: ${t.title}`,
        ticketId: t.id,
        session: driver,
        data: { status: t.status, priority: t.priority, labels: t.labels.join(',') },
        now,
      });
    }
    ps.triaged = { day, ids: [...seen] };
  }

  // ---------------------------------------------------------------------------
  // Stats and runs (specs/2026-10-03-autopilot-experiments.md §2)
  // ---------------------------------------------------------------------------

  /**
   * Stats of a project over the last `days` days (today included).
   *
   * @param ref - Project id, name or path
   * @param caller - Owner, orchestrator, a lead of a project team, or an experiment supervisor (its labels only)
   * @param opts - days (1..STATS_MAX_DAYS), label, stallMinutes
   * @returns Stats, with the project and its settings
   * @throws ProjectTicketError(400/403/404)
   */
  async getStats(
    ref: string,
    caller: ProjectTicketCaller,
    opts: { days?: number; label?: string; stallMinutes?: number } = {},
  ): Promise<AutopilotStatsView> {
    const project = await this.deps.workflow.resolveProject(ref);
    const { label, labelScoped } = await this.requireStatsReader(caller, project, opts.label);
    const days = this.daysParam(opts.days);
    const range = rangeDays(this.now(), days);
    const stats = await this.statsFor(project, range[0], range[range.length - 1], label ?? null, opts.stallMinutes);
    // A label-scoped supervisor does not learn the project's other labels.
    if (labelScoped && label) stats.labels = stats.labels.filter((l) => l.toLowerCase() === label);
    const status = await this.statusOf(project);
    const budgetNow = {
      usedTodayTokens: status.usedTodayTokens,
      budgetTodayTokens: status.budgetTodayTokens,
      remainingTokens: status.budgetTodayTokens === null ? null : Math.max(0, status.budgetTodayTokens - status.usedTodayTokens),
      boostTokens: status.boostTokens,
    };
    return { ...stats, project: { id: project.id, name: project.name }, settings: status.settings, pausedForToday: status.pausedForToday, budgetNow, tokenScopes: TOKEN_SCOPES };
  }

  /**
   * Stats of a project between two local days (no access check: experiments
   * and the retro call it).
   *
   * @param projectRef - Project id, name or path
   * @param start - First day (YYYY-MM-DD)
   * @param end - Last day (YYYY-MM-DD)
   * @param label - Only tickets with this label
   * @param stallMinutes - Stall threshold
   * @returns Stats
   */
  async statsBetween(projectRef: string, start: string, end: string, label: string | null = null, stallMinutes?: number): Promise<AutopilotStats> {
    const project = await this.deps.workflow.resolveProject(projectRef);
    return this.statsFor(project, start, end, label, stallMinutes);
  }

  /**
   * Stats of a project over a range of days.
   *
   * @param project - Project
   * @param start - First day
   * @param end - Last day
   * @param label - Label filter
   * @param stallMinutes - Stall threshold
   * @returns Stats
   */
  private async statsFor(project: Project, start: string, end: string, label: string | null, stallMinutes?: number): Promise<AutopilotStats> {
    const reader = this.traceReader();
    const minutes = clampStallMinutes(stallMinutes ?? defaultStallMinutes());
    const days = daysBetween(start, end);
    const since = new Date(dayStartMs(start));
    const until = dayEndMs(end);
    // listTagged throws when the index cannot be read: a read failure is
    // never reported as a range without autopilot work.
    const entries = reader.listTagged({ autopilotProjectId: project.id, since }).filter((e) => Date.parse(e.root.createdAt) < until);
    const traces: StatsTrace[] = [];
    let unreadable = 0;
    for (const entry of entries) {
      try {
        const full = await reader.readAll(entry.traceId);
        if (!full) {
          unreadable += 1;
          continue;
        }
        // Metrics are computed per day by the stats (event times, every stall).
        traces.push({ entry: { ...entry, root: full.root ?? entry.root }, events: full.events });
      } catch {
        unreadable += 1;
      }
    }
    const settings = resolveTicketAutopilotSettings(project.ticketAutopilot);
    const teams = await this.projectTeams(project, { includePaused: true });
    return computeAutopilotStats({
      projectId: project.id,
      label,
      days,
      traces,
      ledger: this.ledgerByDay(teams, days),
      dailyBudgetTokens: settings.dailyBudgetTokens,
      stallMinutes: minutes,
      now: this.now(),
      unreadable,
    });
  }

  /**
   * Run traces and ticket traces of the last `days` days, newest day first.
   *
   * @param ref - Project id, name or path
   * @param caller - Owner, orchestrator, a lead of a project team, or an experiment supervisor (its labels only)
   * @param opts - days, label
   * @returns Days with their traces
   */
  async getRuns(ref: string, caller: ProjectTicketCaller, opts: { days?: number; label?: string } = {}): Promise<{ project: { id: string; name: string }; days: AutopilotRunDay[] }> {
    const project = await this.deps.workflow.resolveProject(ref);
    const access = await this.requireStatsReader(caller, project, opts.label);
    const range = rangeDays(this.now(), this.daysParam(opts.days));
    const wanted = new Set(range);
    const entries = this.traceReader().listTagged({ autopilotProjectId: project.id, since: new Date(dayStartMs(range[0])) });
    const label = access.label?.trim().toLowerCase();
    const byDay = new Map<string, AutopilotRunDay>(range.map((d) => [d, { day: d, runTraceId: null, traces: [] }]));
    for (const e of entries) {
      const day = e.tags?.autopilot?.day;
      if (!day || !wanted.has(day)) continue;
      const row = byDay.get(day) as AutopilotRunDay;
      if (e.root.kind === 'autopilot') {
        // A day's run trace spans every label: not for a label-scoped supervisor.
        if (!access.labelScoped) row.runTraceId = e.traceId;
        continue;
      }
      const labels = e.tags?.labels ?? [];
      if (label && !labels.some((l) => l.toLowerCase() === label)) continue;
      row.traces.push({
        traceId: e.traceId,
        kind: e.root.kind,
        summary: e.root.summary,
        ...(e.root.refs.ticketId ? { ticketId: e.root.refs.ticketId } : {}),
        labels,
        updatedAt: e.updatedAt,
      });
    }
    return { project: { id: project.id, name: project.name }, days: [...byDay.values()].reverse() };
  }

  /**
   * `?days=` within bounds.
   *
   * @param days - Requested
   * @returns 1..STATS_MAX_DAYS (default STATS_DEFAULT_DAYS)
   */
  private daysParam(days: number | undefined): number {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    if (days === undefined || !Number.isFinite(days)) return C.STATS_DEFAULT_DAYS;
    const n = Math.floor(days);
    if (n < 1 || n > C.STATS_MAX_DAYS) throw new ProjectTicketError(400, `days must be 1 to ${C.STATS_MAX_DAYS}`);
    return n;
  }

  /**
   * The ledger of the project's team sessions per day (what the budget counts).
   *
   * @param teams - Project teams
   * @param days - Day keys
   * @returns Tokens and USD per day
   */
  private ledgerByDay(teams: Team[], days: string[]): Record<string, LedgerDay> {
    const sessions = new Set(teams.flatMap((t) => (t.members ?? []).map(sessionOf)).filter((x) => !!x));
    const out: Record<string, LedgerDay> = {};
    for (const day of days) {
      const since = new Date(dayStartMs(day));
      const until = new Date(dayEndMs(day) - 1);
      let tokens = 0;
      let rawTokens = 0;
      let costUsd = 0;
      for (const s of sessions) {
        try {
          const u = this.deps.ledger.getSessionUsageSince(s, since, until);
          tokens += u.budgetTokens ?? u.totalTokens;
          rawTokens += u.totalTokens;
          costUsd += u.cost ?? 0;
        } catch {
          // A ledger read failure leaves the day's number short, never fails the stats.
        }
      }
      out[day] = { tokens, rawTokens, costUsd };
    }
    return out;
  }

  /**
   * The trace reader (injected, else the process store + analysis).
   *
   * @returns Reader
   */
  /**
   * The day's ticket traces for the retro brief, each with its numbers
   * (state, wall, stalls by cause, rework, interventions, cost) so the brief
   * can flag the runs that need a retro line (#985). A trace that cannot be
   * read is listed without numbers; the brief is never blocked on a read.
   *
   * @param project - Project
   * @param day - Reviewed day (YYYY-MM-DD)
   * @returns Traces, newest first (at most RETRO_BRIEF_TRACES)
   */
  private async retroTraces(project: Project, day: string): Promise<RetroTrace[]> {
    const reader = this.traceReader();
    const entries = reader
      .listTagged({ autopilotProjectId: project.id, day })
      .filter((e) => e.root.kind !== 'autopilot' && e.root.kind !== 'triage')
      .slice(0, TICKET_AUTOPILOT_CONSTANTS.RETRO_BRIEF_TRACES);
    const now = this.now();
    const out: RetroTrace[] = [];
    for (const e of entries) {
      const line: RetroTrace = { traceId: e.traceId, title: e.root.summary };
      try {
        const full = await reader.readAll(e.traceId);
        if (full) {
          const s = summarizeTraceMetrics(computeTraceMetrics(full.root ?? e.root, full.events, { now }));
          line.review = { state: s.state, wallMs: s.wallMs, stallMs: s.stallMs, stallMsByCause: s.stallMsByCause, rework: s.rework, interventions: s.interventions, costUsd: s.costUsd };
        }
      } catch (error) {
        this.logger.debug('Retro brief: trace not read, listed without numbers', { traceId: e.traceId, error: error instanceof Error ? error.message : String(error) });
      }
      out.push(line);
    }
    return out;
  }

  private traceReader(): AutopilotTraceReader {
    if (this.deps.traces) return this.deps.traces;
    return {
      listTagged: (filter) => getTraceStore().listTagged(filter),
      readAll: (id) => getTraceStore().readAll(id),
    };
  }

  /**
   * Whether an agent may read a project's autopilot traces: anyone on a team
   * that works on the project (the rule decision cards use for tickets).
   * The owner and the orchestrator are let through without a lookup.
   *
   * @param projectRef - Project id, name or path
   * @param caller - Caller
   * @returns True when allowed (false for an unknown project)
   */
  async canReadProjectTraces(projectRef: string, caller: ProjectTicketCaller): Promise<boolean> {
    if (!caller.session || caller.session === ORCHESTRATOR_SESSION_NAME) return true;
    let project: Project;
    try {
      project = await this.deps.workflow.resolveProject(projectRef);
    } catch {
      return false;
    }
    const { access } = await this.deps.workflow.accessOf(caller, project);
    return access !== 'outsider';
  }

  /**
   * What a caller may read of a project as an experiment supervisor (#1026).
   * Read-only: it never makes the caller a member, so it gains no ticket
   * assignment, triage or write path.
   *
   * @param projectRef - Project id, name or path
   * @param caller - Caller
   * @returns The scope, or null (no session, unknown project, not a supervisor)
   */
  async supervisionFor(projectRef: string, caller: ProjectTicketCaller): Promise<ExperimentSupervision | null> {
    if (!caller.session || !this.deps.supervisionOf) return null;
    let project: Project;
    try {
      project = await this.deps.workflow.resolveProject(projectRef);
    } catch {
      return null;
    }
    return this.deps.supervisionOf(caller.session, project.id).catch(() => null);
  }

  /**
   * Readers of the stats and runs: {@link requireReader}'s callers, or an
   * experiment supervisor of the project, held to its card's labels.
   *
   * @param caller - Caller
   * @param project - Project
   * @param label - Requested label filter
   * @returns The label filter to apply, and whether it is forced by a supervisor scope
   * @throws ProjectTicketError(400) a supervisor of several labels named none; (403) not a reader, or a label outside the scope
   */
  private async requireStatsReader(caller: ProjectTicketCaller, project: Project, label?: string): Promise<{ label?: string; labelScoped: boolean }> {
    const { access } = await this.deps.workflow.accessOf(caller, project);
    if (access === 'owner' || access === 'orchestrator' || access === 'lead') return { label, labelScoped: false };
    const scope = caller.session && this.deps.supervisionOf ? await this.deps.supervisionOf(caller.session, project.id).catch(() => null) : null;
    if (!scope) {
      throw new ProjectTicketError(403, 'Only the owner, the orchestrator, a team lead of the project or a supervisor of its experiment can read its autopilot stats');
    }
    if (scope.labels === null) return { label, labelScoped: false };
    const wanted = label?.trim().toLowerCase();
    if (!wanted) {
      if (scope.labels.length === 1) return { label: scope.labels[0], labelScoped: true };
      throw new ProjectTicketError(400, `Pass a label: you supervise ${scope.labels.join(', ')} on this project`);
    }
    if (!scope.labels.includes(wanted)) throw new ProjectTicketError(403, `Your experiment on this project covers ${scope.labels.join(', ')} only`);
    return { label: wanted, labelScoped: true };
  }

  /**
   * Owner, orchestrator, or a lead of a project team (the driver).
   *
   * @param caller - Caller
   * @param project - Project
   * @throws ProjectTicketError(403)
   */
  private async requireReader(caller: ProjectTicketCaller, project: Project): Promise<void> {
    const { access } = await this.deps.workflow.accessOf(caller, project);
    if (access !== 'owner' && access !== 'orchestrator' && access !== 'lead') {
      throw new ProjectTicketError(403, 'Only the owner, the orchestrator or a team lead of the project can read its autopilot stats');
    }
  }

  // ---------------------------------------------------------------------------
  // Daily retro (specs/2026-10-03-autopilot-experiments.md §4)
  // ---------------------------------------------------------------------------

  /**
   * Whether the daily retro runs for a project: its setting, else on while
   * an autopilot experiment on the project is running.
   *
   * @param project - Project
   * @returns True when on
   */
  async retroOn(project: Project): Promise<boolean> {
    const setting = resolveTicketAutopilotSettings(project.ticketAutopilot).retro;
    if (setting !== null) return setting;
    if (!this.deps.runningExperiment) return false;
    return this.deps.runningExperiment(project.id).catch(() => false);
  }

  /**
   * The project's milestones of a reviewed day (#985), from the dependency;
   * none when it is absent or fails (a read failure never blocks the retro).
   *
   * @param project - Project
   * @param day - Reviewed local day
   * @returns Milestones
   */
  private async retroMilestonesOf(project: Project, day: string): Promise<RetroMilestone[]> {
    if (!this.deps.retroMilestones) return [];
    try {
      return await this.deps.retroMilestones(project, day);
    } catch (err) {
      this.logger.debug('Retro milestones not read', { projectId: project.id, day, error: err instanceof Error ? err.message : String(err) });
      return [];
    }
  }

  /**
   * Schedule yesterday's retro for every enabled project that wants one
   * (once per project per day, at or after RETRO_HOUR_LOCAL). A day with a
   * milestone (an experiment card closed, an OKR completed) gets one too.
   *
   * @param projects - Enabled projects
   * @returns WorkItems created
   */
  private async processRetros(projects: Project[]): Promise<WorkItem[]> {
    if (!this.deps.retro) return [];
    const now = this.now();
    if (now.getHours() < TICKET_AUTOPILOT_CONSTANTS.RETRO_HOUR_LOCAL) return [];
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
    const day = localDateKey(yesterday);
    const state = await this.loadState();
    const out: WorkItem[] = [];
    let items: WorkItem[] | null = null;
    for (const project of projects) {
      const ps = (state.projects[project.id] ??= {});
      if (ps.retroScheduledFor === day) continue;
      if (ps.retroRetryAt && now.getTime() < ps.retroRetryAt) continue;
      // Milestones (#985): a card closed or an OKR completed on the reviewed
      // day gets its retro even when the daily retro is off (a card's last
      // day is also the day it stops turning the retro on) or the autopilot
      // did nothing that day. The reviewed day is over, so "no milestone"
      // is read once.
      const milestones = ps.retroNoMilestonesFor === day ? [] : await this.retroMilestonesOf(project, day);
      if (milestones.length === 0) ps.retroNoMilestonesFor = day;
      if (milestones.length === 0 && !(await this.retroOn(project))) continue;
      const runTrace = autopilotRunTrace(project, yesterday, false);
      if (!runTrace && milestones.length === 0) {
        // The autopilot did nothing that day: nothing to review.
        ps.retroScheduledFor = day;
        continue;
      }
      const teams = await this.projectTeams(project);
      const driver = this.resolveDriver(resolveTicketAutopilotSettings(project.ticketAutopilot), teams);
      if (!driver) continue;
      // Unreadable traces: try again on a later tick rather than judge the day.
      const stats = await this.statsFor(project, day, day, null).catch(() => null);
      const dayStats = stats?.days[0];
      if (!stats || !dayStats || stats.incomplete) {
        // Back off while the reads keep failing (doubling, capped).
        ps.retroFailures = (ps.retroFailures ?? 0) + 1;
        ps.retroRetryAt = now.getTime() + retryBackoffMs(ps.retroFailures);
        continue;
      }
      delete ps.retroFailures;
      delete ps.retroRetryAt;
      ps.retroScheduledFor = day;
      // Only a day with real autopilot work (or a milestone) gets a retro
      // (skips and budget notices alone are not a run).
      if (milestones.length === 0 && dayStats.triaged + dayStats.replans + dayStats.started + dayStats.done + dayStats.verified === 0) {
        this.logger.debug('Autopilot retro skipped: no autopilot work that day', { projectId: project.id, day });
        continue;
      }
      items ??= await this.deps.pool.getAllItems();
      const live = items.some(
        (wi) => wi.metadata?.kind === TICKET_AUTOPILOT_CONSTANTS.RETRO_METADATA_KIND && wi.metadata?.projectId === project.id && LIVE_STATUSES.has(wi.status),
      );
      if (live) {
        this.logger.info('Autopilot retro skipped: the previous one is still open', { projectId: project.id, day });
        continue;
      }
      const runs = await this.retroTraces(project, day);
      const milestoneIds = milestones.map((m) => m.id);
      const brief = buildRetroBrief({
        project: { id: project.id, name: project.name },
        day,
        stats: dayStats,
        runTrace: runTrace ? { traceId: runTrace, title: `Run trace ${day}` } : null,
        traces: runs,
        milestones,
      });
      const workItem = createWorkItem({
        type: TICKET_AUTOPILOT_CONSTANTS.RETRO_WORK_ITEM_TYPE,
        owner: 'team_lead',
        target: driver.session,
        title: `Autopilot retro: ${project.name} ${day}${milestoneIds.length ? ` (milestone: ${milestoneIds.join(', ')})` : ''}`,
        description: `Review the ${day} autopilot run of ${project.name}: what shipped, where it stalled and why; classify each problem and submit the retro.${
          milestoneIds.length ? ' Review the milestones first.' : ''
        }`,
        briefMarkdown: capBrief(brief),
        metadata: {
          kind: TICKET_AUTOPILOT_CONSTANTS.RETRO_METADATA_KIND,
          projectId: project.id,
          projectPath: project.path,
          teamId: driver.teamId,
          day,
          requiresVerification: false,
          ...(milestoneIds.length ? { milestones: milestoneIds } : {}),
        },
      });
      workItem.createdAt = now.toISOString();
      workItem.targetSource = 'assigned';
      if (runTrace) workItem.traceId = runTrace;
      await this.deps.pool.addToPool(workItem);
      ps.retroWorkItemId = workItem.id;
      traceAutopilotAction(project, 'retro_scheduled', {
        summary: `${driver.session} asked for the ${day} retro of ${project.name}${milestoneIds.length ? ` (milestones: ${milestoneIds.join(', ')})` : ''}`,
        outcome: 'queued',
        workItemId: workItem.id,
        session: driver.session,
        data: { day, ...(milestoneIds.length ? { milestones: milestoneIds } : {}) },
        // Recorded in the reviewed day's run only: scheduling never starts
        // today's run trace (a milestone day without a run records nothing).
        runTraceId: runTrace,
        now,
      });
      this.logger.info('Autopilot retro scheduled', { projectId: project.id, day, driver: driver.session, workItemId: workItem.id, milestones: milestoneIds });
      out.push(workItem);
    }
    await this.saveState();
    return out;
  }

  /**
   * A retro came in: write it to the project wiki, file the harness gaps on
   * the Crewly project (deduped, capped) and ask the owner ONE card for them.
   *
   * @param ref - Project id, name or path
   * @param body - `{day, summary, problems}`
   * @param caller - Owner, orchestrator or a lead of a project team
   * @returns What was written and filed
   * @throws ProjectTicketError(400/403/404/503)
   */
  async submitRetro(ref: string, body: unknown, caller: ProjectTicketCaller): Promise<RetroResult> {
    // One retro at a time: the gap dedupe and the daily cap read and write the same state.
    const run = this.retroChain.then(
      () => this.submitRetroNow(ref, body, caller),
      () => this.submitRetroNow(ref, body, caller),
    );
    this.retroChain = run.catch(() => undefined);
    return run;
  }

  /**
   * {@link submitRetro}, serialised.
   *
   * @param ref - Project
   * @param body - Retro
   * @param caller - Caller
   * @returns What was written and filed
   */
  private async submitRetroNow(ref: string, body: unknown, caller: ProjectTicketCaller): Promise<RetroResult> {
    const project = await this.deps.workflow.resolveProject(ref);
    await this.requireReader(caller, project);
    const retroDeps = this.deps.retro;
    if (!retroDeps) throw new ProjectTicketError(503, 'Retros are not available (the autopilot is not fully started)');
    let retro: RetroInput;
    try {
      retro = validateRetroInput(body);
    } catch (err) {
      if (err instanceof RetroInputError) throw new ProjectTicketError(400, err.message);
      throw err;
    }
    const by = caller.session ?? 'owner';
    const now = this.now();
    if (retro.day > localDateKey(now)) throw new ProjectTicketError(400, `day ${retro.day} is in the future`);
    const stats = await this.statsFor(project, retro.day, retro.day, null).catch(() => null);
    const runTrace = autopilotRunTrace(project, new Date(dayStartMs(retro.day) + 12 * 3_600_000), false);
    const wikiPath = `${TICKET_AUTOPILOT_CONSTANTS.RETRO_WIKI_DIR}/${retro.day}.md`;
    const filed = await this.fileHarnessGaps(
      {
        key: `${project.id}:${retro.day}`,
        label: `the ${retro.day} autopilot retro of ${project.name}`,
        source: `retro:${project.name}:${retro.day}`,
        pageNote: `Retro: ${project.name} wiki, ${wikiPath}`,
        cardTitle: `Harness gaps from the ${project.name} retro (${retro.day})`,
        decisionProjectId: project.id,
        traceProject: project,
        traceData: { day: retro.day },
      },
      retro.problems,
      retroDeps,
      now,
    );
    const milestones = await this.retroMilestonesOf(project, retro.day);
    const markdown = renderRetroMarkdown({ project, retro, stats: stats?.days[0] ?? null, by, filed: filed.filed, runTraceId: runTrace, milestones });
    const written = await retroDeps.writeWiki(project.path, wikiPath, markdown, by).catch((err) => {
      this.logger.warn('Could not write the autopilot retro to the wiki', { projectId: project.id, error: err instanceof Error ? err.message : String(err) });
      return false;
    });
    const counts: Record<string, number> = {};
    for (const p of retro.problems) counts[p.class] = (counts[p.class] ?? 0) + 1;
    traceAutopilotAction(project, 'retro_filed', {
      summary: `${by} filed the ${retro.day} retro of ${project.name}: ${retro.problems.length} problem${retro.problems.length === 1 ? '' : 's'}, ${filed.filed.length} harness-gap ticket${filed.filed.length === 1 ? '' : 's'}`,
      outcome: 'ok',
      ...(caller.session ? { session: caller.session, actor: { kind: 'agent' as const, session: caller.session } } : { actor: { kind: 'owner' as const } }),
      data: { day: retro.day, wiki: written ? wikiPath : 'not written', ...counts, filed: filed.filed.length, duplicates: filed.duplicates.length, overCap: filed.overCap.length },
      alsoTraceId: runTrace,
      now,
    });
    this.logger.info('Autopilot retro filed', { projectId: project.id, day: retro.day, by, written, filed: filed.filed.map((t) => t.id) });
    await this.rememberFiledRetro({ projectId: project.id, projectName: project.name, day: retro.day, at: now.getTime(), problems: retro.problems.length, gaps: filed.filed }, now);
    return { day: retro.day, wikiPath, written, ...filed };
  }

  /**
   * Remember a filed daily retro for the weekly cross-team retro (one entry
   * per project and day, the latest wins; pruned after RETRO_FILED_MEMORY_DAYS).
   *
   * @param entry - The retro
   * @param now - Clock
   */
  private async rememberFiledRetro(entry: FiledRetro, now: Date): Promise<void> {
    const state = await this.loadState();
    const keep = now.getTime() - TICKET_AUTOPILOT_CONSTANTS.RETRO_FILED_MEMORY_DAYS * 24 * 3_600_000;
    state.retro.filed = [...state.retro.filed.filter((f) => f.at >= keep && !(f.projectId === entry.projectId && f.day === entry.day)), entry];
    await this.saveState();
  }

  /**
   * File a retro's harness gaps on the Crewly project and ask the owner one
   * card for them. Shared by the daily retro (origin = a project and day)
   * and the weekly cross-team retro (origin = a week).
   *
   * @param origin - Where the gaps came from (words, source, card title, trace)
   * @param problems - The retro's problems (only `harness_gap` ones are filed)
   * @param retroDeps - Side effects
   * @param now - Clock
   * @returns Filed, duplicate and over-cap gaps, and the card
   */
  private async fileHarnessGaps(
    origin: GapOrigin,
    problems: readonly RetroProblem[],
    retroDeps: AutopilotRetroDeps,
    now: Date,
  ): Promise<Pick<RetroResult, 'filed' | 'duplicates' | 'overCap' | 'decisionId' | 'unasked'>> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    const gaps = problems.filter((p) => p.class === 'harness_gap');
    const out: Pick<RetroResult, 'filed' | 'duplicates' | 'overCap' | 'decisionId' | 'unasked'> = { filed: [], duplicates: [], overCap: [], decisionId: null };
    if (gaps.length === 0) return out;
    const target = await retroDeps.harnessProject();
    if (!target) {
      this.logger.warn('No harness project to file retro gaps on', { name: C.RETRO_HARNESS_PROJECT });
      out.overCap = gaps.map((g) => g.title);
      return out;
    }
    const state = await this.loadState();
    const today = localDateKey(now);
    const memory = now.getTime() - C.RETRO_GAP_MEMORY_DAYS * 24 * 3_600_000;
    state.retro.gaps = state.retro.gaps.filter((g) => g.at >= memory);
    const { tickets } = await this.deps.tickets.list(target.path);
    const known = [...tickets.filter((t) => t.status !== 'done' && t.status !== 'cancelled').map((t) => t.title), ...state.retro.gaps.map((g) => g.title)];
    for (const gap of gaps) {
      const dup = duplicateOf(gap.title, known);
      if (dup) {
        out.duplicates.push({ title: gap.title, duplicateOf: dup });
        continue;
      }
      if ((state.retro.gapDays[today] ?? 0) >= C.RETRO_MAX_GAPS_PER_DAY) {
        out.overCap.push(gap.title);
        continue;
      }
      const description = [`Found by ${origin.label}.`, '', gap.detail ?? '', '', gap.evidence ? `Evidence: ${gap.evidence}` : '', origin.pageNote]
        .filter((l, i, all) => l !== '' || (i > 0 && all[i - 1] !== ''))
        .join('\n')
        .trim();
      const ticket = await retroDeps.createTicket(target, {
        title: gap.title,
        description,
        // Held until the owner approves: triage skips retro-pending tickets,
        // and nothing but this retro's card lifts the hold.
        labels: [...C.RETRO_GAP_LABELS, C.RETRO_PENDING_LABEL],
        source: origin.source,
      });
      out.filed.push({ id: ticket.id, title: ticket.title });
      known.push(gap.title);
      state.retro.gaps.push({ title: gap.title, at: now.getTime() });
      state.retro.gapDays[today] = (state.retro.gapDays[today] ?? 0) + 1;
      if (origin.traceProject) {
        traceAutopilotAction(origin.traceProject, 'retro_gap_ticket', {
          summary: `Harness gap filed on ${target.name} as ${ticket.id}: ${gap.title}`,
          outcome: 'queued',
          ticketId: ticket.id,
          data: { ...origin.traceData, harnessProject: target.name },
          now,
        });
      }
    }
    for (const d of Object.keys(state.retro.gapDays)) if (d < localDateKey(new Date(memory))) delete state.retro.gapDays[d];
    if (out.filed.length > 0) {
      const n = out.filed.length;
      try {
        const decision = await retroDeps.askOwner({
          key: `retro:${origin.key}`,
          title: origin.cardTitle,
          question: `File ${n === 1 ? 'this harness gap' : `these ${n} harness gaps`} for the ${target.name} team?`,
          body: out.filed.map((t) => `• *${t.id}* ${t.title}`),
          approveLabel: C.RETRO_APPROVE_LABEL,
          skipLabel: C.RETRO_SKIP_LABEL,
          deadline: new Date(now.getTime() + C.RETRO_DECISION_DEADLINE_MS),
        });
        out.decisionId = decision.id;
        state.retro.decisions[decision.id] = { projectId: origin.decisionProjectId, projectPath: target.path, ticketIds: out.filed.map((t) => t.id) };
      } catch (err) {
        // No card, no approval: the tickets must not wait on a question nobody asked.
        this.logger.warn('Could not ask the owner about the retro gaps; the tickets are cancelled', { error: err instanceof Error ? err.message : String(err) });
        for (const t of out.filed) {
          await retroDeps
            .applyGapDecision(target.path, t.id, false, `the owner could not be asked (${err instanceof Error ? err.message : String(err)})`)
            .catch(() => 'left');
        }
        out.unasked = out.filed.map((t) => t.id);
      }
    }
    await this.saveState();
    return out;
  }

  // ---------------------------------------------------------------------------
  // Weekly cross-team retro (#985)
  // ---------------------------------------------------------------------------

  /**
   * Once per ISO week, on or after Monday RETRO_HOUR_LOCAL, give the
   * orchestrator ONE WorkItem reviewing the previous week's daily retros
   * across projects. Skipped when no daily retro was filed for that week,
   * while the previous weekly item is still live, or when the global wiki
   * is not wired.
   *
   * @returns The WorkItem created, if any
   */
  private async processWeeklyRetro(): Promise<WorkItem | null> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    const retroDeps = this.deps.retro;
    if (!retroDeps?.writeGlobalWiki) return null;
    const now = this.now();
    // Monday before the retro hour: the week has just closed, give the leads their morning.
    if (now.getDay() === C.WEEKLY_RETRO_WEEKDAY_LOCAL && now.getHours() < C.RETRO_HOUR_LOCAL) return null;
    const { week, start, end } = previousIsoWeek(localDateKey(now));
    const state = await this.loadState();
    const weekly = state.retro.weekly;
    if (weekly.scheduledFor === week) return null;
    if (weekly.retryAt && now.getTime() < weekly.retryAt) return null;
    const filed = state.retro.filed.filter((f) => f.day >= start && f.day <= end);
    // No lead filed a retro for that week (yet): nothing to read across teams.
    // Not remembered, so a retro filed later today still gets its weekly review.
    if (filed.length === 0) return null;
    const items = await this.deps.pool.getAllItems();
    if (items.some((wi) => wi.metadata?.kind === C.WEEKLY_RETRO_METADATA_KIND && LIVE_STATUSES.has(wi.status))) {
      this.logger.info('Weekly autopilot retro skipped: the previous one is still open', { week });
      return null;
    }
    const projects = await this.deps.directory.getProjects();
    const byProject = new Map<string, FiledRetro[]>();
    for (const f of filed) byProject.set(f.projectId, [...(byProject.get(f.projectId) ?? []), f]);
    const briefProjects: WeeklyRetroProject[] = [];
    let readable = 0;
    for (const [projectId, retros] of byProject) {
      const project = projects.find((p) => p.id === projectId);
      const name = project?.name ?? retros[0].projectName;
      const stats = project ? await this.statsFor(project, start, end, null).catch(() => null) : null;
      if (stats && !stats.incomplete) readable += 1;
      briefProjects.push({
        id: projectId,
        name,
        stats: stats ? stats.total : null,
        retros: retros
          .slice()
          .sort((a, b) => a.day.localeCompare(b.day))
          .map((r) => {
            const rel = `${C.RETRO_WIKI_DIR}/${r.day}.md`;
            return { day: r.day, page: project?.path && retroDeps.retroPagePath ? retroDeps.retroPagePath(project.path, rel) : rel, problems: r.problems, gaps: r.gaps.length };
          }),
      });
    }
    if (readable === 0 && byProject.size > 0) {
      // Every project's traces are unreadable right now: try again later rather than brief with no numbers.
      weekly.failures = (weekly.failures ?? 0) + 1;
      weekly.retryAt = now.getTime() + retryBackoffMs(weekly.failures);
      await this.saveState();
      return null;
    }
    briefProjects.sort((a, b) => b.retros.length - a.retros.length || a.name.localeCompare(b.name));
    const gaps = filed.flatMap((f) => f.gaps.map((g) => ({ id: g.id, title: g.title, project: f.projectName, day: f.day })));
    const brief = buildWeeklyRetroBrief({ week, start, end, projects: briefProjects, gaps });
    const workItem = createWorkItem({
      type: C.RETRO_WORK_ITEM_TYPE,
      owner: 'orchestrator',
      target: ORCHESTRATOR_SESSION_NAME,
      title: `Weekly autopilot retro: ${week}`,
      description: brand`Read the ${week} daily retros of ${briefProjects.length} project${briefProjects.length === 1 ? '' : 's'} across teams: what repeated, what belongs to Crewly; classify each problem and submit the weekly retro.`,
      briefMarkdown: capBrief(brief),
      metadata: {
        kind: C.WEEKLY_RETRO_METADATA_KIND,
        week,
        start,
        end,
        projectIds: briefProjects.map((p) => p.id),
        requiresVerification: false,
      },
    });
    workItem.createdAt = now.toISOString();
    workItem.targetSource = 'assigned';
    await this.deps.pool.addToPool(workItem);
    state.retro.weekly = { scheduledFor: week, workItemId: workItem.id };
    await this.saveState();
    this.logger.info('Weekly autopilot retro scheduled', { week, projects: briefProjects.length, workItemId: workItem.id });
    return workItem;
  }

  /**
   * The orchestrator's (or owner's) weekly cross-team retro: write it to the
   * global wiki, file the harness gaps on the Crewly project (same dedupe,
   * cap and owner card as the daily retro).
   *
   * @param body - `{week, summary, problems}`
   * @param caller - Owner or orchestrator
   * @returns What was written and filed
   * @throws ProjectTicketError(400/403/503)
   */
  async submitWeeklyRetro(body: unknown, caller: ProjectTicketCaller): Promise<WeeklyRetroResult> {
    const run = this.retroChain.then(
      () => this.submitWeeklyRetroNow(body, caller),
      () => this.submitWeeklyRetroNow(body, caller),
    );
    this.retroChain = run.catch(() => undefined);
    return run;
  }

  /**
   * {@link submitWeeklyRetro}, serialised.
   *
   * @param body - Retro
   * @param caller - Caller
   * @returns What was written and filed
   */
  private async submitWeeklyRetroNow(body: unknown, caller: ProjectTicketCaller): Promise<WeeklyRetroResult> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    if (caller.session && caller.session !== ORCHESTRATOR_SESSION_NAME) {
      throw new ProjectTicketError(403, 'Only the owner or the orchestrator can file the weekly cross-team retro');
    }
    const retroDeps = this.deps.retro;
    if (!retroDeps?.writeGlobalWiki) throw new ProjectTicketError(503, 'Weekly retros are not available (the global wiki is not wired)');
    let retro: WeeklyRetroInput;
    try {
      retro = validateWeeklyRetroInput(body);
    } catch (err) {
      if (err instanceof RetroInputError) throw new ProjectTicketError(400, err.message);
      throw err;
    }
    const by = caller.session ?? 'owner';
    const now = this.now();
    if (retro.week > isoWeekOf(localDateKey(now))) throw new ProjectTicketError(400, `week ${retro.week} is in the future`);
    const { start, end } = isoWeekRange(retro.week);
    const wikiPath = `${C.WEEKLY_RETRO_WIKI_DIR}/${retro.week}.md`;
    const filed = await this.fileHarnessGaps(
      {
        key: `week:${retro.week}`,
        label: `the ${retro.week} weekly cross-team retro`,
        source: `retro:week:${retro.week}`,
        pageNote: `Retro: global wiki, ${wikiPath}`,
        cardTitle: `Harness gaps from the weekly cross-team retro (${retro.week})`,
        decisionProjectId: `week:${retro.week}`,
        traceProject: null,
        traceData: {},
      },
      retro.problems,
      retroDeps,
      now,
    );
    const state = await this.loadState();
    const projects = await this.deps.directory.getProjects();
    const byProject = new Map<string, FiledRetro[]>();
    for (const f of state.retro.filed.filter((f) => f.day >= start && f.day <= end)) byProject.set(f.projectId, [...(byProject.get(f.projectId) ?? []), f]);
    const pageProjects: WeeklyRetroProject[] = [];
    for (const [projectId, retros] of byProject) {
      const project = projects.find((p) => p.id === projectId);
      const stats = project ? await this.statsFor(project, start, end, null).catch(() => null) : null;
      pageProjects.push({
        id: projectId,
        name: project?.name ?? retros[0].projectName,
        stats: stats ? stats.total : null,
        retros: retros.map((r) => ({ day: r.day, page: `${C.RETRO_WIKI_DIR}/${r.day}.md`, problems: r.problems, gaps: r.gaps.length })).sort((a, b) => a.day.localeCompare(b.day)),
      });
    }
    pageProjects.sort((a, b) => a.name.localeCompare(b.name));
    const markdown = renderWeeklyRetroMarkdown({ week: retro.week, start, end, retro, by, projects: pageProjects, filed: filed.filed });
    const written = await retroDeps.writeGlobalWiki(wikiPath, markdown, by).catch((err) => {
      this.logger.warn('Could not write the weekly autopilot retro to the global wiki', { week: retro.week, error: err instanceof Error ? err.message : String(err) });
      return false;
    });
    this.logger.info('Weekly autopilot retro filed', { week: retro.week, by, written, problems: retro.problems.length, filed: filed.filed.map((t) => t.id) });
    return { week: retro.week, wikiPath, written, ...filed };
  }

  /**
   * Tell the lead of the harness project that the owner skipped a gap
   * ticket someone already started (a `notify` WorkItem: the normal
   * dispatch path, which also wakes a stopped lead).
   *
   * @param projectPath - Harness project root
   * @param ticketId - The started ticket
   * @param decisionId - The card
   */
  private async tellGapLead(projectPath: string, ticketId: string, decisionId: string): Promise<void> {
    const wanted = path.resolve(projectPath);
    const project = (await this.deps.directory.getProjects()).find((p) => !!p.path && path.resolve(p.path) === wanted);
    if (!project) return;
    const lead = this.resolveDriver(resolveTicketAutopilotSettings(project.ticketAutopilot), await this.projectTeams(project));
    if (!lead) return;
    const wi = createWorkItem({
      type: 'notify',
      owner: 'team_lead',
      target: lead.session,
      title: `Owner skipped harness gap ${ticketId}`,
      description: `The owner skipped harness-gap ticket ${ticketId} (decision ${decisionId}), but work on it has already started. Decide whether to stop it (cancel the ticket) or finish it, and note why on the ticket.`,
      metadata: { projectId: project.id, projectPath: project.path, teamId: lead.teamId, ticketId, requiresVerification: false },
    });
    wi.createdAt = this.now().toISOString();
    wi.targetSource = 'assigned';
    await this.deps.pool.addToPool(wi);
    this.logger.info('Told the lead about a skipped gap ticket already in progress', { ticketId, lead: lead.session });
  }

  /**
   * The owner answered a retro-gaps card: Approve releases its tickets
   * (needs-owner hold removed, `ready`); anything else (Skip, the default at
   * the deadline, a withdrawn card) cancels those that have not started.
   *
   * @param decision - The settled decision
   * @returns Nothing for an agent (no agent asked it)
   */
  async onRetroDecision(decision: OwnerDecision): Promise<null> {
    if (!this.deps.retro) return null;
    const state = await this.loadState();
    const entry = state.retro.decisions[decision.id];
    if (!entry) return null;
    const approved =
      (decision.status === 'resolved' || decision.status === 'defaulted') &&
      decision.options.find((o) => o.key === decision.chosenKey)?.label === TICKET_AUTOPILOT_CONSTANTS.RETRO_APPROVE_LABEL;
    for (const id of entry.ticketIds) {
      const note = approved ? `owner approved (decision ${decision.id})` : `owner did not approve (decision ${decision.id}, ${decision.status})`;
      const outcome = await this.deps.retro
        .applyGapDecision(entry.projectPath, id, approved, note)
        .catch((err) => {
          this.logger.warn('Could not apply the retro decision to a ticket', { id, error: err instanceof Error ? err.message : String(err) });
          return null;
        });
      // Skipped, but someone already works on it: its lead decides what to do.
      if (!approved && outcome === 'left') await this.tellGapLead(entry.projectPath, id, decision.id).catch(() => undefined);
    }
    delete state.retro.decisions[decision.id];
    await this.saveState();
    this.logger.info('Retro harness gaps decided', { decisionId: decision.id, approved, tickets: entry.ticketIds });
    return null;
  }

  // ---------------------------------------------------------------------------
  // Goal contract (specs/2026-12-28-goal-contract.md)
  // ---------------------------------------------------------------------------

  /**
   * Every confirmed key result is reached: tell the owner once per set of
   * values. The goal itself is closed by the owner, never by the autopilot.
   */
  private async onGoalReached(project: Project, ps: ProjectState, view: ContractView, now: Date): Promise<void> {
    const signature = contractProgressSignature(view);
    if (ps.contract?.reachedSignature === signature) return;
    const delivered = await this.deps
      .notifyOwner({ title: `Goal reached: ${project.name}`, message: goalReachedMessage(project.name, view), urgent: false })
      .catch(() => false);
    if (!delivered) return;
    ps.contract = { ...(ps.contract ?? {}), reachedSignature: signature };
    await this.saveState();
    traceAutopilotAction(project, 'goal_reached', {
      summary: `${project.name}: every confirmed key result is reached (${view.confirmed.length}); the owner was told and planning stopped`,
      outcome: 'ok',
      data: { keyResults: view.confirmed.length },
      now,
    });
  }

  /**
   * Count goal replans in a row during which no confirmed key result moved,
   * and tell the owner once when there are too many.
   */
  private async noteContractProgress(project: Project, ps: ProjectState, view: ContractView, now: Date): Promise<void> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    const signature = contractProgressSignature(view);
    const prev = ps.contract ?? {};
    if (prev.signature !== signature) {
      ps.contract = { ...prev, signature, sameReplans: 0, staleTold: false };
      return;
    }
    const sameReplans = (prev.sameReplans ?? 0) + 1;
    ps.contract = { ...prev, sameReplans };
    if (sameReplans < C.CONTRACT_STALE_REPLANS || prev.staleTold) return;
    const behind = view.open.slice(0, 3).map((kr) => `• ${kr.title}: ${kr.current} of ${kr.target} ${kr.unit}`);
    const delivered = await this.deps
      .notifyOwner({
        title: `No key result moved: ${project.name}`,
        message: [`The team planned ${sameReplans + 1} rounds of work on ${project.name} and no key result you confirmed has moved.`, ...behind, '', 'Either the work is not reaching the numbers, or nobody is measuring them. Worth a look before the next round.'].join('\n'),
        urgent: false,
      })
      .catch(() => false);
    if (!delivered) return;
    ps.contract = { ...ps.contract, staleTold: true };
    traceAutopilotAction(project, 'goal_stale', {
      summary: `${project.name}: ${sameReplans + 1} goal replans with no confirmed key result moving; the owner was told`,
      outcome: 'ok',
      data: { replans: sameReplans + 1 },
      now,
    });
  }

  /**
   * POST /api/project-ticket-autopilot/:project/key-results: the driver (or
   * the owner / orchestrator) proposes the key results of the project's goal.
   * They are saved unconfirmed and the owner gets one card.
   *
   * @param ref - Project id, name or path
   * @param body - `{ objective?, keyResults: [{ title, baseline, target, unit, verify: { kind, how, workflowId? } }] }`
   * @param caller - Who proposes
   * @returns What was saved and whether the owner was asked
   * @throws ProjectTicketError(400/403/404/501)
   */
  async proposeKeyResults(ref: string, body: unknown, caller: ProjectTicketCaller): Promise<{ missionId: string; objective: string; keyResults: KeyResult[]; asked: boolean; decisionId?: string }> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    const contract = this.deps.contract;
    if (!contract) throw new ProjectTicketError(501, brandText('Key results are not available on this Crewly'));
    const project = await this.deps.workflow.resolveProject(ref);
    await this.requireReader(caller, project);
    const proposal = readKeyResultsProposal(body);
    const by = caller.session ?? 'owner';
    const driver = this.resolveDriver(resolveTicketAutopilotSettings(project.ticketAutopilot), await this.projectTeams(project));
    const saved = await contract.propose(project, proposal, by, driver?.teamId ?? '');
    const now = this.now();
    const state = await this.loadState();
    // One open card per goal: an earlier proposal's card no longer confirms anything.
    for (const [id, entry] of Object.entries(state.contractDecisions ?? {})) {
      if (entry.missionId === saved.missionId) delete state.contractDecisions![id];
    }
    let decisionId: string | undefined;
    if (saved.keyResults.length > 0 && !caller.session) {
      // The owner proposed them: that is the confirmation.
      await contract.confirm(saved.missionId, 'owner', saved.keyResults.map((kr) => kr.id));
    } else if (saved.keyResults.length > 0 && contract.askOwner) {
      const card = keyResultsCard(project.name, saved.objective, by, saved.keyResults);
      const asked = await contract
        .askOwner({ key: `goal-key-results:${saved.missionId}:${now.getTime()}`, ...card, confirmLabel: C.CONTRACT_CONFIRM_LABEL, declineLabel: C.CONTRACT_DECLINE_LABEL, deadline: new Date(now.getTime() + C.CONTRACT_DECISION_DEADLINE_MS) })
        .catch((err) => {
          this.logger.warn('Could not ask the owner to confirm key results', { projectId: project.id, error: err instanceof Error ? err.message : String(err) });
          return null;
        });
      if (asked) {
        decisionId = asked.id;
        (state.contractDecisions ??= {})[asked.id] = { projectId: project.id, projectName: project.name, missionId: saved.missionId, krIds: saved.keyResults.map((kr) => kr.id), by };
      }
    }
    await this.saveState();
    traceAutopilotAction(project, 'key_results_proposed', {
      summary: `${by} proposed ${saved.keyResults.length} key result${saved.keyResults.length === 1 ? '' : 's'} for ${project.name}${decisionId ? '; the owner was asked to confirm' : ''}`,
      outcome: 'ok',
      ...(caller.session ? { session: caller.session, actor: { kind: 'agent' as const, session: caller.session } } : { actor: { kind: 'owner' as const } }),
      data: { missionId: saved.missionId, keyResults: saved.keyResults.map((kr) => kr.title.slice(0, 80)).join(' | ') },
      now,
    });
    return { ...saved, asked: !!decisionId, ...(decisionId ? { decisionId } : {}) };
  }

  /**
   * Where a project's goal contract stands.
   *
   * @param ref - Project id, name or path
   * @param caller - Owner, orchestrator or a lead of the project
   * @returns The view
   * @throws ProjectTicketError(403/404/501)
   */
  async contractOf(ref: string, caller: ProjectTicketCaller): Promise<ContractView> {
    if (!this.deps.contract) throw new ProjectTicketError(501, brandText('Key results are not available on this Crewly'));
    const project = await this.deps.workflow.resolveProject(ref);
    await this.requireReader(caller, project);
    const tickets = (await this.deps.tickets.list(project.path).catch(() => null))?.tickets ?? [];
    return this.deps.contract.viewOf(project, tickets);
  }

  /**
   * The owner answered (or left) the key results card. Only an explicit
   * Confirm counts; a card that ran out of time confirms nothing.
   *
   * @param decision - Settled decision
   * @returns null (no extra thread line)
   */
  async onContractDecision(decision: OwnerDecision): Promise<null> {
    const state = await this.loadState();
    const entry = state.contractDecisions?.[decision.id];
    if (!entry || !this.deps.contract) return null;
    const confirmed =
      decision.status === 'resolved' && decision.options.find((o) => o.key === decision.chosenKey)?.label === TICKET_AUTOPILOT_CONSTANTS.CONTRACT_CONFIRM_LABEL;
    let count = 0;
    if (confirmed) {
      count = await this.deps.contract.confirm(entry.missionId, 'owner', entry.krIds).catch((err) => {
        this.logger.warn('Could not record the confirmation of key results', { missionId: entry.missionId, error: err instanceof Error ? err.message : String(err) });
        return 0;
      });
    }
    delete state.contractDecisions![decision.id];
    await this.saveState();
    traceAutopilotAction({ id: entry.projectId, name: entry.projectName }, 'key_results_decided', {
      summary: confirmed ? `The owner confirmed ${count} key result${count === 1 ? '' : 's'} for ${entry.projectName}` : `The owner did not confirm the key results proposed for ${entry.projectName} (${decision.status})`,
      outcome: confirmed ? 'ok' : 'blocked',
      actor: { kind: 'owner' as const },
      data: { missionId: entry.missionId, decisionId: decision.id, confirmed: count },
      now: this.now(),
    });
    // Tell whoever proposed, so the next round does not wait on a card nobody sees.
    if (!confirmed && entry.by !== 'owner') {
      const wi = createWorkItem({
        type: 'notify',
        owner: 'team_lead',
        target: entry.by,
        title: `Key results not confirmed: ${entry.projectName}`,
        description: `The owner did not confirm the key results you proposed for ${entry.projectName} (${decision.status === 'resolved' ? 'answered "not these"' : 'the card ran out of time'}). Find out what should change, then propose them again. Nothing else changes: the team keeps working.`,
        metadata: { kind: 'goal_key_results_declined', projectId: entry.projectId, decisionId: decision.id, requiresVerification: false },
      });
      wi.createdAt = this.now().toISOString();
      wi.targetSource = 'assigned';
      await this.deps.pool.addToPool(wi).catch(() => undefined);
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Stop reasons and self-review (specs/2026-10-04-autopilot-speed-modes.md)
  // ---------------------------------------------------------------------------

  /**
   * Why a project's autopilot is not producing work right now (see
   * {@link classifyStopReason}). Reads only: the pool, the tickets, the ledger.
   *
   * @param project - Project
   * @param ps - Its bookkeeping (listed tickets, replan backoff)
   * @param items - The pool's items (read once per pass)
   * @returns The reason, or null while running / between replans
   */
  private async stopReasonOf(project: Project, ps: ProjectState, items: WorkItem[]): Promise<{ reason: AutopilotStopReason | null; until?: number; detail?: StopDetail }> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    const settings = resolveTicketAutopilotSettings(project.ticketAutopilot);
    const now = this.now();
    const nowMs = now.getTime();
    const allTeams = await this.projectTeams(project, { includePaused: true });
    const activeTeams = allTeams.filter((t) => !isTeamPausedNow(t));
    const spent = this.usedToday(allTeams);
    const budget = this.budgetToday(settings, allTeams).tokens;
    const { tickets } = await this.deps.tickets.list(project.path);
    const kinds = new Set<string>([C.TRIAGE_METADATA_KIND, C.REPLAN_METADATA_KIND, C.SELF_REVIEW_METADATA_KIND]);
    const ttlMs = settings.replanTtlHours * 60 * 60 * 1000;
    const members = activeTeams.flatMap((t) => t.members ?? []);
    const idleSessions = new Set(members.filter((m) => isMemberIdle(m)).flatMap((m) => [sessionOf(m), m.sessionName, m.agentId].filter((x): x is string => !!x)));
    let liveAutopilotItem = false;
    let stuckDelivery = false;
    let failedRecently = 0;
    let stuckItem: WorkItem | undefined;
    let newestFailed: { wi: WorkItem; at: number } | undefined;
    for (const wi of items) {
      const md = wi.metadata ?? {};
      const link = md.projectTicket as { projectPath?: string } | undefined;
      const ofProject = md.projectId === project.id || (!!link?.projectPath && !!project.path && path.resolve(link.projectPath) === path.resolve(project.path));
      if (!ofProject) continue;
      const age = nowMs - (Date.parse(wi.createdAt) || nowMs);
      if (typeof md.kind === 'string' && kinds.has(md.kind) && LIVE_STATUSES.has(wi.status)) {
        // A live triage or replan is the autopilot producing work; a self-review is not (it never masks a stop).
        const producing = md.kind !== C.SELF_REVIEW_METADATA_KIND;
        if (producing && !(md.kind === C.REPLAN_METADATA_KIND && age >= ttlMs)) liveAutopilotItem = true;
        // Queued for long while its target sits idle: the wake never landed.
        if (wi.status === 'queued' && age >= C.STOP_STUCK_DELIVERY_MS && !!wi.target && idleSessions.has(wi.target)) {
          stuckDelivery = true;
          stuckItem ??= wi;
        }
      }
      if (wi.status === 'failed') {
        const at = Date.parse(wi.statusChangedAt ?? wi.completedAt ?? wi.createdAt) || 0;
        if (nowMs - at <= C.STOP_SYSTEM_ERROR_LOOKBACK_MS) {
          failedRecently += 1;
          if (!newestFailed || at > newestFailed.at) newestFailed = { wi, at };
        }
      }
    }
    const selection = selectTriageCandidates({ tickets, teams: activeTeams, now: nowMs, listed: ps.listed, skipLabels: settings.skipLabels });
    // Stalled work ignores the autopilot's own re-deliveries: only the assignee moving clears it.
    const stalledList = findStalledWork({
      tickets,
      members,
      items: new Map(items.map((wi) => [wi.id, wi])),
      now: nowMs,
      stallAfterMs: C.SPEED_MODES[settings.speedMode].stallAfterMs,
      maxRedeliveries: C.STALL_MAX_REDELIVERIES,
      skipLabels: settings.skipLabels,
    });
    const stalledWork = stalledList.length;
    const waitingList = tickets.filter(
      (t) =>
        t.status === 'review' ||
        (OPEN_TICKET_STATUSES.has(t.status) && (hasNeedsOwnerLabel(t) || t.labels.includes(C.RETRO_PENDING_LABEL))),
    );
    const waitingOnOwner = waitingList.length;
    // Replan timing: the daily cap, and the gap (the mode's while work is in flight, the debounce once idle and empty).
    const today = localDateKey(now);
    const cap = settings.replansPerDay;
    const replanCounts = countReplans(ps.replans, today);
    const capReached =
      cap > 0 &&
      (replanCounts.counted >= cap || replanCeilingReached(replanCounts.total, cap, C.REPLAN_HARD_CEILING_PER_DAY));
    const idleAndEmpty =
      selection.candidates.length === 0 &&
      members.length > 0 &&
      members.every((m) => isMemberIdle(m)) &&
      !tickets.some((t) => (t.status === 'ready' || t.status === 'in_progress') && !isParkedTicket(t, nowMs, settings.skipLabels));
    let replanWaitUntil: number | undefined;
    if (capReached) {
      replanWaitUntil = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    } else if (cap > 0 && ps.replans?.lastAt !== undefined) {
      const at = ps.replans.lastAt + effectiveReplanGapMs(settings.replanMinGapMs, idleAndEmpty, C.IDLE_REPLAN_DEBOUNCE_MS);
      if (at > nowMs) replanWaitUntil = at;
    }
    const result = classifyStopReason({
      teamsTotal: allTeams.length,
      teamsActive: activeTeams.length,
      usedTodayTokens: spent,
      dailyBudgetTokens: budget,
      inProgress: tickets.filter((t) => t.status === 'in_progress').length,
      ready: tickets.filter((t) => t.status === 'ready').length,
      toTriage: selection.candidates.length,
      liveAutopilotItem,
      failedRecently,
      stuckDelivery,
      stalledWork,
      waitingOnOwner,
      emptyReplanBackoff: replanBackoffHolds(ps.replanBackoff, nowMs, today),
      replanCapReached: capReached,
      ...(replanWaitUntil !== undefined ? { replanWaitUntil } : {}),
    });
    // What the stop is about, so the lead can act from the event (CREW-809).
    let detail: StopDetail | undefined;
    if (result.reason === 'system_error') detail = systemErrorDetail(stuckDelivery ? stuckItem : undefined, newestFailed?.wi, failedRecently);
    else if (result.reason === 'stalled_work') detail = ticketsStopDetail('stalled', stalledList.map((s) => s.ticketId), stalledList.map((s) => s.workItemId));
    else if (result.reason === 'waiting_on_owner') detail = ticketsStopDetail('waiting_on_owner', sortIdsNaturally(waitingList.map((t) => t.id)));
    return { reason: result.reason, ...(result.until !== undefined ? { until: result.until } : {}), ...(detail ? { detail } : {}) };
  }

  /**
   * Stalled work (the owner should never have to wake the team): an
   * in-progress ticket whose assignee is registered and idle with nothing
   * moving for the speed mode's threshold gets its brief re-delivered; after
   * {@link TICKET_AUTOPILOT_CONSTANTS.STALL_MAX_REDELIVERIES} it goes back to
   * ready, unassigned. Then every idle member with no ticket of its own is
   * offered the best ready ticket right away. Never over the daily budget.
   * Runs every tick, so agents that come back late after a restart are
   * picked up as soon as they are registered.
   *
   * @param projects - Enabled projects
   */
  private async processStalledWork(projects: Project[]): Promise<void> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    if (!this.deps.redeliverWork && !this.deps.claimReadyFor) return;
    const state = await this.loadState();
    const items = await this.deps.pool.getAllItems();
    const byId = new Map(items.map((wi) => [wi.id, wi]));
    const now = this.now();
    const nowMs = now.getTime();
    let dirty = false;
    for (const project of projects) {
      const settings = resolveTicketAutopilotSettings(project.ticketAutopilot);
      if (!settings.enabled) continue;
      const teams = await this.projectTeams(project);
      if (teams.length === 0) continue;
      const spendTeams = await this.projectTeams(project, { includePaused: true });
      if (this.usageToday(spendTeams).budget >= this.budgetToday(settings, spendTeams).tokens) continue;
      const ps = (state.projects[project.id] ??= {});
      const { tickets } = await this.deps.tickets.list(project.path);
      const members = teams.flatMap((t) => t.members ?? []);
      // Forget tickets that are no longer in progress.
      for (const id of Object.keys(ps.stalls ?? {})) {
        if (!tickets.some((t) => t.id === id && t.status === 'in_progress')) {
          delete ps.stalls![id];
          dirty = true;
        }
      }
      const stalled = findStalledWork({
        tickets,
        members,
        items: byId,
        now: nowMs,
        stallAfterMs: C.SPEED_MODES[settings.speedMode].stallAfterMs,
        maxRedeliveries: C.STALL_MAX_REDELIVERIES,
        stalls: ps.stalls,
        skipLabels: settings.skipLabels,
      });
      for (const s of stalled) {
        const minutes = Math.round(s.stalledMs / 60000);
        if (s.action === 'redeliver' && this.deps.redeliverWork) {
          const wi = byId.get(s.workItemId);
          if (!wi) continue;
          const ticket = tickets.find((t) => t.id === s.ticketId);
          const prev = ps.stalls?.[s.ticketId];
          const fresh = !!prev && prev.lastAt >= (Date.parse(ticket?.updatedAt ?? '') || 0);
          const used = fresh ? prev!.count : 0;
          const usedFailures = fresh ? prev!.failures ?? 0 : 0;
          const usedWaiting = fresh ? prev!.waiting ?? 0 : 0;
          const result = normalizeRedeliver(
            await this.deps.redeliverWork(wi).catch((err: unknown): RedeliverResult => ({ status: 'failed', reason: err instanceof Error ? err.message : String(err) })),
          );
          // Only a brief that reached the member counts toward releasing the
          // ticket as its stall. One that never reached it (write failed,
          // held) is a delivery failure of ours, reported as such; one still
          // on its queue (mid-turn) was not missed (CREW-394).
          const delivered = result.status === 'delivered';
          const failures = result.status === 'failed' ? usedFailures + 1 : 0;
          const waiting = result.status === 'waiting' ? usedWaiting + 1 : 0;
          (ps.stalls ??= {})[s.ticketId] = { count: used + (delivered ? 1 : 0), lastAt: nowMs, ...(failures > 0 ? { failures } : {}), ...(waiting > 0 ? { waiting } : {}) };
          dirty = true;
          const attempt = used + (delivered ? 1 : 0);
          const summary =
            result.status === 'delivered'
              ? `${s.ticketId}: ${s.session} idle with no progress for ${minutes} min — brief re-delivered`
              : result.status === 'waiting'
                ? `${s.ticketId}: ${s.session} shows idle for ${minutes} min but the brief is already waiting on its queue (mid-turn) — not counted against it (waiting push #${waiting})`
                : `${s.ticketId}: brief could not be delivered to ${s.session} (${result.reason ?? 'not written'}) — delivery failure #${failures}, not counted against ${s.session}`;
          traceAutopilotAction(project, 'stalled_redeliver', {
            summary,
            outcome: result.status === 'delivered' ? 'ok' : result.status === 'waiting' ? 'queued' : 'failed',
            ticketId: s.ticketId,
            workItemId: s.workItemId,
            session: s.session,
            data: { stalledMs: s.stalledMs, attempt, delivered, status: result.status, ...(result.reason ? { reason: result.reason } : {}), ...(failures > 0 ? { deliveryFailures: failures } : {}) },
            now,
          });
          const logFields = { projectId: project.id, ticketId: s.ticketId, session: s.session, minutes, delivered, status: result.status, ...(result.reason ? { reason: result.reason } : {}) };
          if (result.status === 'failed') this.logger.warn('Stalled work: brief could not be delivered to the assignee', logFields);
          else this.logger.info('Stalled work: brief re-delivered to the idle assignee', logFields);
        } else if (s.action === 'release' && this.deps.workflow.releaseStalledTicket) {
          const reason =
            s.releaseCause === 'busy'
              ? `brief still queued for ${s.session} after ${minutes} min mid-turn (${s.waitingPushes ?? C.STALL_MAX_REDELIVERIES} pushes in a row found it waiting); never picked up — not a stall of the member`
              : s.releaseCause === 'delivery'
              ? `brief could not be delivered to ${s.session}: ${s.deliveryFailures ?? C.STALL_MAX_REDELIVERIES} pushes in a row did not reach it (${minutes} min without progress) — a delivery failure, not a stall of the member`
              : `stalled: ${s.session} idle with no progress for ${minutes} min after ${C.STALL_MAX_REDELIVERIES} re-delivered briefs`;
          const released = await this.deps.workflow.releaseStalledTicket(project.path, s.ticketId, reason).catch(() => false);
          if (ps.stalls) delete ps.stalls[s.ticketId];
          dirty = true;
          traceAutopilotAction(project, 'stalled_release', {
            summary: `${s.ticketId}: back to ready — ${reason}`,
            outcome: released ? 'ok' : 'failed',
            ticketId: s.ticketId,
            workItemId: s.workItemId,
            session: s.session,
            data: { stalledMs: s.stalledMs, released, ...(s.releaseCause ? { releaseCause: s.releaseCause } : {}) },
            now,
          });
          this.logger.info('Stalled work: ticket back to ready', { projectId: project.id, ticketId: s.ticketId, session: s.session, released });
        }
      }
      // Idle members + ready tickets: claim now instead of waiting for an idle event.
      if (!this.deps.claimReadyFor) continue;
      const { tickets: after } = stalled.some((s) => s.action === 'release') ? await this.deps.tickets.list(project.path) : { tickets };
      if (!after.some((t) => t.status === 'ready' && !isParkedTicket(t, nowMs, settings.skipLabels))) continue;
      const seen = new Set<string>();
      for (const team of teams) {
        for (const m of team.members ?? []) {
          const session = sessionOf(m);
          if (!session || seen.has(session)) continue;
          seen.add(session);
          if (m.agentStatus !== 'active' || m.workingStatus !== 'idle') continue;
          if (isTeamLead(team, m) && (team.members ?? []).length > 1) continue;
          if (after.some((t) => t.status === 'in_progress' && t.assignee === session)) continue;
          const claimed = await this.deps.claimReadyFor(session).catch(() => false);
          if (claimed) this.logger.info('Autopilot: idle member given a ready ticket', { projectId: project.id, session });
        }
      }
    }
    if (dirty) await this.saveState();
  }

  /**
   * Classify every enabled project's stop reason and trace each change
   * (`stopped` with the reason, `resumed` when the work moves again).
   *
   * @param projects - Enabled projects
   */
  private async processStopReasons(projects: Project[]): Promise<void> {
    const state = await this.loadState();
    const items = await this.deps.pool.getAllItems();
    const now = this.now();
    let dirty = false;
    for (const project of projects) {
      const ps = (state.projects[project.id] ??= {});
      let reason: AutopilotStopReason | null;
      let until: number | undefined;
      let detail: StopDetail | undefined;
      try {
        ({ reason, until, detail } = await this.stopReasonOf(project, ps, items));
      } catch (err) {
        this.logger.warn('Could not classify the autopilot stop reason', { projectId: project.id, error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      const previous = ps.stop?.reason ?? null;
      if (reason === previous) {
        // Same reason: only keep the time it may run next current (no trace).
        if (ps.stop && ps.stop.until !== until) {
          if (until === undefined) delete ps.stop.until;
          else ps.stop.until = until;
          dirty = true;
        }
        // The failing work item can change while the reason stays: keep the status current (no trace).
        if (ps.stop && JSON.stringify(ps.stop.detail ?? null) !== JSON.stringify(detail ?? null)) {
          if (detail) ps.stop.detail = detail;
          else delete ps.stop.detail;
          dirty = true;
        }
        continue;
      }
      dirty = true;
      if (reason) {
        ps.stop = { reason, since: now.getTime(), ...(until !== undefined ? { until } : {}), ...(detail ? { detail } : {}) };
        traceAutopilotAction(project, 'stopped', {
          summary: `${project.name}: autopilot stopped — ${stopReasonText(reason, until, detail)}`,
          outcome: 'blocked',
          ...(detail?.workItemId ? { workItemId: detail.workItemId } : {}),
          ...(detail?.ticketId ? { ticketId: detail.ticketId } : {}),
          // Trace data is flat (nested objects are dropped), so the tickets go in as one string; the summary names them too.
          data: { reason, ...(previous ? { previous } : {}), ...(detail ? { detail } : {}), ...(detail?.tickets?.length ? { tickets: `${detail.tickets.join(', ')}${detail.more ? `, +${detail.more} more` : ''}` } : {}) },
          now,
        });
        this.logger.info('Ticket autopilot stopped', { projectId: project.id, reason, ...(detail ? { workItemId: detail.workItemId, ticketId: detail.ticketId, error: detail.error, tickets: detail.tickets, more: detail.more } : {}) });
      } else {
        const since = ps.stop?.since;
        delete ps.stop;
        traceAutopilotAction(project, 'resumed', {
          summary: `${project.name}: autopilot moving again (was: ${previous ? STOP_REASON_WORDS[previous] : 'stopped'})`,
          outcome: 'ok',
          data: { previous: previous ?? '', ...(since ? { stoppedMs: now.getTime() - since } : {}) },
          now,
        });
        this.logger.info('Ticket autopilot moving again', { projectId: project.id, previous });
      }
    }
    if (dirty) await this.saveState();
  }

  /**
   * Ask each enabled project's driver for a short self-review at the speed
   * mode's cadence (Rush hourly, Normal daily, Chill weekly): one live at a
   * time, never for a paused team (no driver), never over the budget, and
   * skipped when nothing changed since the last one and nobody is idle.
   * Projects without a goal get none.
   *
   * @param projects - Enabled projects
   * @returns WorkItems created
   */
  private async processSelfReviews(projects: Project[]): Promise<WorkItem[]> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    if (!this.deps.goalOf) return [];
    const state = await this.loadState();
    const now = this.now();
    const nowMs = now.getTime();
    const out: WorkItem[] = [];
    let items: WorkItem[] | null = null;
    for (const project of projects) {
      const settings = resolveTicketAutopilotSettings(project.ticketAutopilot);
      const ps = (state.projects[project.id] ??= {});
      const ask = ps.selfReviewAsk;
      // Not due: decided on bookkeeping alone, no reads.
      if (ask && nowMs - ask.at < settings.selfReviewEveryMs) continue;
      const teams = await this.projectTeams(project);
      const driver = this.resolveDriver(settings, teams);
      const spendTeams = await this.projectTeams(project, { includePaused: true });
      const spent = this.usedToday(spendTeams);
      const budget = this.budgetToday(settings, spendTeams).tokens;
      items ??= await this.deps.pool.getAllItems();
      let live = false;
      for (const wi of items) {
        if (wi.metadata?.kind !== C.SELF_REVIEW_METADATA_KIND || wi.metadata?.projectId !== project.id || !LIVE_STATUSES.has(wi.status)) continue;
        const age = nowMs - (Date.parse(wi.createdAt) || nowMs);
        if (age < C.SELF_REVIEW_LIVE_MAX_MS) live = true;
        else if (wi.status === 'queued') await this.deps.pool.cancelQueued(wi.id, 'self-review never picked up; replaced at the next cadence').catch(() => undefined);
      }
      const { tickets } = await this.deps.tickets.list(project.path);
      const latestTicketAt = tickets.reduce((m, t) => Math.max(m, Date.parse(t.updatedAt) || 0), 0);
      const stopReason = ps.stop?.reason ?? null;
      let changed = !ask || latestTicketAt > ask.ticketsAt || stopReason !== ask.stopReason;
      if (!changed && ask && this.deps.goalChangedAt) {
        const goalAt = await this.deps.goalChangedAt(project).catch(() => null);
        changed = typeof goalAt === 'number' && goalAt > ask.at;
      }
      const members = teams.flatMap((t) => t.members ?? []);
      const decision = decideSelfReview({
        enabled: settings.enabled,
        driver: driver?.session ?? null,
        now: nowMs,
        everyMs: settings.selfReviewEveryMs,
        ...(ask ? { lastAskedAt: ask.at } : {}),
        live,
        usedTodayTokens: spent,
        dailyBudgetTokens: budget,
        changed,
        anyoneIdle: members.some((m) => isMemberIdle(m)),
      });
      if (decision.action === 'skip' || !driver) {
        this.logger.debug('Autopilot self-review not asked', { projectId: project.id, decision });
        continue;
      }
      const goal = await this.deps.goalOf(project, now).catch(() => null);
      if (!goal || !goal.text.trim()) {
        // No goal, nothing to review against: try again at the next cadence.
        ps.selfReviewAsk = { at: nowMs, workItemId: '', ticketsAt: latestTicketAt, stopReason };
        continue;
      }
      const since = ask?.at ?? nowMs - 24 * 60 * 60 * 1000;
      const cadence = settings.selfReviewEveryMs <= 60 * 60 * 1000 ? 'hourly' : settings.selfReviewEveryMs <= 24 * 60 * 60 * 1000 ? 'daily' : 'weekly';
      const brief = buildSelfReviewBrief({
        project: { id: project.id, name: project.name },
        mode: settings.speedMode,
        cadence,
        goal: goal.text,
        closedSince: tickets.filter((t) => (t.status === 'done' || t.status === 'cancelled') && (Date.parse(t.updatedAt) || 0) >= since).length,
        open: {
          ready: tickets.filter((t) => t.status === 'ready').length,
          inProgress: tickets.filter((t) => t.status === 'in_progress').length,
          backlog: tickets.filter((t) => t.status === 'backlog').length,
          waitingOnOwner: tickets.filter((t) => t.status === 'review' || (OPEN_TICKET_STATUSES.has(t.status) && hasNeedsOwnerLabel(t))).length,
        },
        stopReason,
        stopUntil: ps.stop?.until ?? null,
        stopDetail: ps.stop?.detail ?? null,
        previous: ps.selfReviews?.[ps.selfReviews.length - 1] ?? null,
      });
      const workItem = createWorkItem({
        type: C.SELF_REVIEW_WORK_ITEM_TYPE,
        owner: 'team_lead',
        target: driver.session,
        title: `Self-review: ${project.name}`,
        description: `Short self-review of ${project.name} against its goal: the gap to the target, what moved it, and the next bet.`,
        briefMarkdown: capBrief(brief),
        metadata: {
          kind: C.SELF_REVIEW_METADATA_KIND,
          projectId: project.id,
          projectPath: project.path,
          teamId: driver.teamId,
          requiresVerification: false,
          speedMode: settings.speedMode,
        },
      });
      workItem.createdAt = now.toISOString();
      workItem.targetSource = 'assigned';
      await this.deps.pool.addToPool(workItem);
      ps.selfReviewAsk = { at: nowMs, workItemId: workItem.id, ticketsAt: latestTicketAt, stopReason };
      traceAutopilotAction(project, 'self_review_scheduled', {
        summary: `${project.name}: ${driver.session} asked for a ${cadence} self-review (${settings.speedMode})`,
        outcome: 'queued',
        workItemId: workItem.id,
        session: driver.session,
        data: { speedMode: settings.speedMode, cadence },
        now,
      });
      this.logger.info('Autopilot self-review asked', { projectId: project.id, driver: driver.session, workItemId: workItem.id, speedMode: settings.speedMode });
      out.push(workItem);
    }
    await this.saveState();
    return out;
  }

  /**
   * The driver filed a self-review: kept on the project (newest last,
   * capped), shown in the status and the digest, and quoted in the next
   * goal replan brief.
   *
   * @param ref - Project id, name or path
   * @param body - `{ gap, moved?, nextBet }`
   * @param caller - Owner, orchestrator or a lead of a project team
   * @returns The stored record
   * @throws ProjectTicketError(400/403/404)
   */
  async submitSelfReview(ref: string, body: unknown, caller: ProjectTicketCaller): Promise<SelfReviewRecord> {
    const C = TICKET_AUTOPILOT_CONSTANTS;
    const project = await this.deps.workflow.resolveProject(ref);
    await this.requireReader(caller, project);
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const field = (key: string, required: boolean): string => {
      const raw = b[key];
      const v = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
      if (required && !v) throw new ProjectTicketError(400, `${key} is required`);
      if (v.length > C.SELF_REVIEW_FIELD_MAX_CHARS) throw new ProjectTicketError(400, `${key} is longer than ${C.SELF_REVIEW_FIELD_MAX_CHARS} characters`);
      return v;
    };
    const now = this.now();
    const record: SelfReviewRecord = {
      at: now.toISOString(),
      by: caller.session ?? 'owner',
      gap: field('gap', true),
      moved: field('moved', false),
      nextBet: field('nextBet', true),
    };
    const state = await this.loadState();
    const ps = (state.projects[project.id] ??= {});
    ps.selfReviews = [...(ps.selfReviews ?? []), record].slice(-C.SELF_REVIEW_HISTORY);
    await this.saveState();
    traceAutopilotAction(project, 'self_review_filed', {
      summary: `${record.by} filed a self-review of ${project.name}: next bet ${record.nextBet.slice(0, 120)}`,
      outcome: 'ok',
      ...(caller.session ? { session: caller.session, actor: { kind: 'agent' as const, session: caller.session } } : { actor: { kind: 'owner' as const } }),
      ...(ps.selfReviewAsk?.workItemId ? { workItemId: ps.selfReviewAsk.workItemId } : {}),
      data: { gap: record.gap.slice(0, 200), nextBet: record.nextBet.slice(0, 200) },
      now,
    });
    this.logger.info('Autopilot self-review filed', { projectId: project.id, by: record.by });
    return record;
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * The settings view plus live status of a project.
   *
   * @param project - Project
   * @returns Status
   */
  private async statusOf(project: Project): Promise<TicketAutopilotStatus> {
    const settings = resolveTicketAutopilotSettings(project.ticketAutopilot);
    const teams = await this.projectTeams(project);
    const usage = this.usageToday(teams);
    const spent = usage.budget;
    const budget = this.budgetToday(settings, teams);
    const state = await this.loadState();
    const ps = state.projects[project.id];
    const items = await this.deps.pool.getAllItems();
    const nowMs = this.now().getTime();
    const ttlMs = settings.replanTtlHours * 60 * 60 * 1000;
    const liveOf = (kind: string): boolean =>
      items.some(
        (wi) =>
          wi.metadata?.kind === kind &&
          wi.metadata?.projectId === project.id &&
          LIVE_STATUSES.has(wi.status) &&
          (kind !== TICKET_AUTOPILOT_CONSTANTS.REPLAN_METADATA_KIND || wi.status !== 'done_by_worker') &&
          (kind !== TICKET_AUTOPILOT_CONSTANTS.REPLAN_METADATA_KIND || nowMs - (Date.parse(wi.createdAt) || nowMs) < ttlMs),
      );
    const live = liveOf(TICKET_AUTOPILOT_CONSTANTS.TRIAGE_METADATA_KIND);
    const today = localDateKey(this.now());
    return {
      project: { id: project.id, name: project.name, path: project.path },
      settings,
      driver: this.resolveDriver(settings, teams),
      usedTodayTokens: spent,
      usedTodayRawTokens: usage.raw,
      budgetTodayTokens: Number.isFinite(budget.tokens) ? budget.tokens : null,
      boostTokens: budget.extra,
      pausedForToday: settings.enabled && spent >= budget.tokens,
      triageInFlight: live,
      lastTriageAt: ps?.lastTriageAt ? new Date(ps.lastTriageAt).toISOString() : null,
      replanInFlight: liveOf(TICKET_AUTOPILOT_CONSTANTS.REPLAN_METADATA_KIND),
      replansToday: ps?.replans?.day === today ? ps.replans.count : 0,
      lastReplanAt: ps?.replans?.lastAt ? new Date(ps.replans.lastAt).toISOString() : null,
      replanBackoffUntil: replanBackoffHolds(ps?.replanBackoff, nowMs, today) ? (ps?.replanBackoff?.resumeDay ?? null) : null,
      replanBackoffUntilAt:
        ps?.replanBackoff && replanBackoffHolds(ps.replanBackoff, nowMs, today)
          ? new Date(ps.replanBackoff.resumeAt ?? new Date(`${ps.replanBackoff.resumeDay}T00:00:00`).getTime()).toISOString()
          : null,
      retroOn: await this.retroOn(project),
      speedMode: settings.speedMode,
      stopReason: ps?.stop?.reason ?? null,
      stopReasonText: ps?.stop ? stopReasonText(ps.stop.reason, ps.stop.until, ps.stop.detail) : null,
      stopDetail: ps?.stop?.detail ?? null,
      stopUntil: ps?.stop?.until ? new Date(ps.stop.until).toISOString() : null,
      stoppedSince: ps?.stop ? new Date(ps.stop.since).toISOString() : null,
      lastSelfReview: ps?.selfReviews?.[ps.selfReviews.length - 1] ?? null,
      nextSelfReviewAt: settings.enabled
        ? new Date(ps?.selfReviewAsk ? ps.selfReviewAsk.at + settings.selfReviewEveryMs : nowMs).toISOString()
        : null,
    };
  }

  /**
   * Refuse anyone but the owner and the orchestrator.
   *
   * @param caller - Caller
   * @param project - Project
   * @throws ProjectTicketError(403)
   */
  private async requireOwnerOrOrc(caller: ProjectTicketCaller, project: Project): Promise<void> {
    const { access } = await this.deps.workflow.accessOf(caller, project);
    if (access !== 'owner' && access !== 'orchestrator') {
      throw new ProjectTicketError(403, 'Only the owner or the orchestrator can see or change the ticket autopilot');
    }
  }

  /**
   * Non-archived teams working on a project.
   *
   * @param project - Project
   * @returns Teams
   */
  private async projectTeams(project: Project, options: { includePaused?: boolean } = {}): Promise<Team[]> {
    // A paused team is left out (specs/2026-10-04-team-pause.md): its lead is
    // never the driver woken to triage, plan or write a retro, and its
    // members are not offered in the triage brief. Spend accounting still
    // counts it (`includePaused`): its running work keeps spending.
    return (await this.deps.directory.getTeams()).filter(
      (t) => !t.archived && (options.includePaused || !isTeamPausedNow(t)) && (t.projectIds ?? []).includes(project.id),
    );
  }

  /**
   * A lead of one of the teams running as `session`.
   *
   * @param teams - Project teams
   * @param session - Session
   * @returns The team id, or null
   */
  private findLead(teams: Team[], session: string): string | null {
    for (const team of teams) {
      for (const m of team.members ?? []) {
        if ((m.sessionName === session || m.agentId === session) && isTeamLead(team, m)) return team.id;
      }
    }
    return null;
  }

  /**
   * Who triages. By default the lead of the project's (first) team by the
   * team-lead rule (`utils/team.utils`); the `driver` setting is an optional
   * override and must itself be a lead by that rule.
   *
   * @param settings - Resolved settings
   * @param teams - Project teams
   * @returns Driver, or null when there is none
   */
  private resolveDriver(settings: ResolvedTicketAutopilotSettings, teams: Team[]): ResolvedDriver | null {
    if (settings.driver) {
      const teamId = this.findLead(teams, settings.driver);
      return teamId ? { session: settings.driver, teamId, source: 'setting' } : null;
    }
    for (const team of teams) {
      const lead = getTeamLeads(team).find((m) => sessionOf(m));
      if (lead) return { session: sessionOf(lead), teamId: team.id, source: 'team_lead' };
    }
    return null;
  }

  /**
   * Role descriptions for the brief's role lines (best-effort; a failed
   * lookup just falls back to the built-in lines).
   *
   * @param roles - Roles of the members listed
   * @returns Role → description
   */
  private async roleDescriptions(roles: Array<string | undefined>): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const lookup = this.deps.roleDescription;
    if (!lookup) return out;
    for (const role of new Set(roles.filter((r): r is string => !!r))) {
      const text = await lookup(role).catch(() => null);
      if (text) out.set(role, text);
    }
    return out;
  }

  /**
   * Today's budget: the setting plus the boosts on the project's teams.
   *
   * @param settings - Resolved settings
   * @param teams - The project's teams
   * @returns Tokens (Infinity when a boost made today unlimited) and the boost part
   */
  private budgetToday(settings: ResolvedTicketAutopilotSettings, teams: Team[]): { tokens: number; extra: number } {
    let boost = { extra: 0, unlimited: false };
    try {
      boost = this.deps.boosts?.(teams.map((t) => t.id)) ?? boost;
    } catch {
      // No boost information: the plain budget applies.
    }
    return { tokens: boost.unlimited ? Infinity : settings.dailyBudgetTokens + boost.extra, extra: boost.extra };
  }

  /**
   * Whether the teams are known to have no spend cap at all.
   *
   * @param teams - The project's teams
   * @returns True only when the cap source says no cap covers them
   */
  private hasNoSpendCap(teams: Team[]): boolean {
    try {
      return this.deps.teamsCapped ? !this.deps.teamsCapped(teams.map((t) => t.id)) : false;
    } catch {
      return false;
    }
  }

  /**
   * Convert every project's pre-token USD budget to tokens, once, and log it
   * (USAGE_CONSTANTS.TOKENS_PER_USD).
   *
   * @returns How many projects were converted
   */
  async migrateUsdBudgets(): Promise<number> {
    let n = 0;
    for (const project of await this.deps.directory.getProjects()) {
      const stored = project.ticketAutopilot;
      if (!stored || typeof stored.dailyBudgetUsd !== 'number') continue;
      const { dailyBudgetUsd, ...rest } = stored;
      const tokens = stored.dailyBudgetTokens ?? legacyBudgetTokens(stored) ?? undefined;
      const next = { ...rest, ...(tokens !== undefined ? { dailyBudgetTokens: tokens } : {}) };
      await this.deps.directory.saveProject({ ...project, ticketAutopilot: next, updatedAt: this.now().toISOString() }, { ticketAutopilot: 'replace', caller: 'autopilot.migrateUsdBudgets' });
      this.logger.info('Ticket autopilot budget converted from USD to tokens', {
        projectId: project.id,
        dailyBudgetUsd,
        dailyBudgetTokens: tokens,
        tokensPerUsd: USAGE_CONSTANTS.TOKENS_PER_USD,
      });
      n += 1;
    }
    return n;
  }

  /**
   * Budget (cost-weighted) tokens used since local midnight by the agents of the given teams.
   *
   * @param teams - Teams
   * @returns Tokens
   */
  private usedToday(teams: Team[]): number {
    return this.usageToday(teams).budget;
  }

  /**
   * Both figures of today's usage by the agents of the given teams: `budget`
   * (cost-weighted, the number every gate compares) and `raw` (input incl.
   * cached + output, for reporting beside it).
   *
   * @param teams - Teams
   * @returns Budget tokens and raw tokens
   */
  private usageToday(teams: Team[]): { budget: number; raw: number } {
    const since = localMidnight(this.now());
    const sessions = new Set(teams.flatMap((t) => (t.members ?? []).map(sessionOf)).filter((s) => !!s));
    let budget = 0;
    let raw = 0;
    for (const s of sessions) {
      try {
        const u = this.deps.ledger.getSessionUsageSince(s, since);
        budget += u.budgetTokens ?? u.totalTokens;
        raw += u.totalTokens;
      } catch {
        // A ledger read failure never blocks the autopilot on its own.
      }
    }
    return { budget, raw };
  }

  /**
   * Run `fn` after every evaluation queued before it.
   *
   * @param fn - Work
   * @returns Its result
   */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /**
   * Load the bookkeeping (once per process).
   *
   * @returns State
   */
  private async loadState(): Promise<AutopilotState> {
    if (this.state) return this.state;
    const raw = await safeReadJson<Partial<AutopilotState>>(this.deps.stateFile, {});
    const sentKeys = raw.questions?.sentKeys;
    this.state = {
      ...(raw.contractDecisions && typeof raw.contractDecisions === 'object' ? { contractDecisions: raw.contractDecisions } : {}),
      projects: raw.projects && typeof raw.projects === 'object' ? raw.projects : {},
      questions: { lastSentAt: raw.questions?.lastSentAt, sentKeys: Array.isArray(sentKeys) ? sentKeys : [] },
      digest: raw.digest && typeof raw.digest === 'object' ? raw.digest : {},
      retro: {
        gapDays: raw.retro?.gapDays && typeof raw.retro.gapDays === 'object' ? raw.retro.gapDays : {},
        gaps: Array.isArray(raw.retro?.gaps) ? raw.retro.gaps : [],
        decisions: raw.retro?.decisions && typeof raw.retro.decisions === 'object' ? raw.retro.decisions : {},
        filed: Array.isArray(raw.retro?.filed) ? raw.retro.filed : [],
        weekly: raw.retro?.weekly && typeof raw.retro.weekly === 'object' ? raw.retro.weekly : {},
      },
    };
    return this.state;
  }

  /** Persist the bookkeeping (best-effort). */
  private async saveState(): Promise<void> {
    if (!this.state) return;
    try {
      await atomicWriteJson(this.deps.stateFile, this.state);
    } catch (err) {
      this.logger.warn('Could not save ticket autopilot state', { file: path.basename(this.deps.stateFile), error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/**
 * Backoff after `failures` failed tries: RETRY_BACKOFF_MIN_MS doubling up to RETRY_BACKOFF_MAX_MS.
 *
 * @param failures - Failed tries so far (≥ 1)
 * @returns Milliseconds
 */
export function retryBackoffMs(failures: number): number {
  const C = TICKET_AUTOPILOT_CONSTANTS;
  return Math.min(C.RETRY_BACKOFF_MAX_MS, C.RETRY_BACKOFF_MIN_MS * 2 ** Math.max(0, failures - 1));
}

/**
 * Keep a brief within the WorkItem brief budget.
 *
 * @param text - Brief
 * @returns Brief within {@link MAX_BRIEF_MARKDOWN_BYTES}
 */
function capBrief(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MAX_BRIEF_MARKDOWN_BYTES) return text;
  let out = text.slice(0, MAX_BRIEF_MARKDOWN_BYTES);
  while (Buffer.byteLength(out, 'utf8') > MAX_BRIEF_MARKDOWN_BYTES - 64) out = out.slice(0, -64);
  return `${out}\n\n…(truncated — list the tickets with project-tickets)`;
}
