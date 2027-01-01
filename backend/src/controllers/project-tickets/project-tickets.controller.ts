/**
 * Project Tickets Controller — HTTP handlers for a project's own backlog
 * (specs/2026-09-28-project-tickets.md §6).
 *
 * `:project` is a project id, name, or URL-encoded absolute path. The caller
 * is the `X-Agent-Session` header; no header = the owner. Every mutation is a
 * POST so the Cloud relay (GET/POST only) can carry it.
 *
 * @module controllers/project-tickets/project-tickets.controller
 */

import { brandText } from '../../../../config/brand.js';
import { getSpendCapService } from '../../services/spend/spend-cap.service.js';
import type { Request, Response } from 'express';
import { readAgentSessionHeader } from '../../utils/agent-caller.utils.js';
import { isOwnerCaller, OwnerAuthRequiredError, ownerAuthRequiredBody } from '../../middleware/caller-identity.middleware.js';
import { ProjectTicketError, ProjectTicketService } from '../../services/project-tickets/project-ticket.service.js';
import {
  ProjectTicketWorkflowService,
  type ProjectTicketCaller,
} from '../../services/project-tickets/project-ticket-workflow.service.js';
import { migrateV1Tasks } from '../../services/project-tickets/v1-task-migration.js';
import { TaskPoolService } from '../../services/task-pool/task-pool.service.js';
import { StorageService } from '../../services/core/storage.service.js';
import { isProjectTicketStatus } from '../../types/project-ticket.types.js';
import { TicketAutopilotService, type AutopilotContractDeps, type AutopilotRetroDeps, type OwnerNotice } from '../../services/project-tickets/ticket-autopilot.service.js';
import { GoalContractStore } from '../../services/project-tickets/goal-contract.store.js';
import { goalChangedAt, openExperimentsOf, readProjectGoal, readRetroMilestones } from '../../services/project-tickets/ticket-autopilot-goal.js';
import { applyRetroGapDecision, pickEngineeringTeam } from '../../services/project-tickets/ticket-autopilot-retro.js';
import { ExperimentService, supervisionOf } from '../../services/experiments/experiment.service.js';
import { WikiIngestService, type WikiIngestOutcome } from '../../services/wiki/wiki-ingest.service.js';
import { LoggerService } from '../../services/core/logger.service.js';
import { resolveProjectDataDir } from '../../services/core/crewly-home.utils.js';
import { existsSync } from 'fs';
import { TokenUsageService } from '../../services/monitoring/token-usage.service.js';
import { getCrewlyHomePath } from '../../services/core/crewly-home.utils.js';
import { TICKET_AUTOPILOT_CONSTANTS, TICKET_HYGIENE_CONSTANTS } from '../../constants.js';
import { TicketHygieneService } from '../../services/project-tickets/ticket-hygiene.service.js';
import { createHttpAssigneeWaker } from '../../services/project-tickets/ticket-assignee-waker.js';
import { getRoleService } from '../../services/settings/role.service.js';
import { DecisionError, DecisionService } from '../../services/decisions/decision.service.js';
import { getTicketThreadStore, slackArchiveLink } from '../../services/decisions/ticket-thread-store.js';
import { defaultLeadShareDigest } from '../../services/tl-delegation/lead-share.wiring.js';
import * as path from 'path';
import { TriggerEngine } from '../../services/v3/trigger-engine.service.js';

/**
 * The wired workflow service; builds the default one from the process
 * singletons when boot has not installed it yet.
 *
 * @returns Workflow service
 */
export function projectTicketWorkflow(): ProjectTicketWorkflowService {
  let wf = ProjectTicketWorkflowService.getInstance();
  if (!wf) {
    wf = new ProjectTicketWorkflowService({
      tickets: ProjectTicketService.getInstance(),
      pool: TaskPoolService.getInstance(),
      directory: StorageService.getInstance(),
      // A stopped assignee is started through the normal member-start path.
      wakeAssignee: createHttpAssigneeWaker(),
      // The routine nudge (#1034) skips a ticket a schedule already names.
      listTriggers: () => TriggerEngine.getInstance().list(),
    });
    ProjectTicketWorkflowService.setInstance(wf);
  }
  return wf;
}

/**
 * Build the ticket hygiene service (hourly reconcile + daily lead review) from
 * the process singletons.
 *
 * @returns A new service (not installed, not started)
 */
export function createDefaultTicketHygiene(): TicketHygieneService {
  const workflow = projectTicketWorkflow();
  return new TicketHygieneService({
    tickets: ProjectTicketService.getInstance(),
    pool: TaskPoolService.getInstance(),
    directory: StorageService.getInstance(),
    followChain: (id) => workflow.followChain(id),
    stateFile: path.join(getCrewlyHomePath(), TICKET_HYGIENE_CONSTANTS.STATE_FILENAME),
  });
}

/**
 * Build the ticket autopilot from the process singletons.
 *
 * @param notifyOwner - Owner notification path (boot passes the Slack owner
 *   DM); the default reports "not sent", so notices wait for the wired one
 * @returns A new service (not installed)
 */
export function createDefaultTicketAutopilot(
  notifyOwner: (notice: OwnerNotice) => Promise<boolean> = async () => false,
): TicketAutopilotService {
  return new TicketAutopilotService({
    tickets: ProjectTicketService.getInstance(),
    pool: TaskPoolService.getInstance(),
    directory: StorageService.getInstance(),
    workflow: projectTicketWorkflow(),
    ledger: TokenUsageService.getInstance(),
    // The same usage boosts the token caps use (team / everyone boosts).
    boosts: (teamIds) => getSpendCapService()?.boostForTeams(teamIds) ?? { extra: 0, unlimited: false },
    // True when any cap (total, default-agent, or one on these teams / their agents) is set.
    teamsCapped: (teamIds) => {
      const cfg = getSpendCapService()?.getConfig();
      if (!cfg) return true; // no cap service: unknown, so no warning
      const isCap = (v: unknown): boolean => typeof v === 'number' && v > 0;
      return isCap(cfg.totalCapTokens) || isCap(cfg.defaultAgentCapTokens) || teamIds.some((id) => isCap(cfg.teamCapsTokens[id])) || Object.values(cfg.agentCapsTokens).some(isCap);
    },
    notifyOwner,
    stateFile: path.join(getCrewlyHomePath(), TICKET_AUTOPILOT_CONSTANTS.STATE_FILENAME),
    roleDescription: async (role) => (await getRoleService().getRoleByName(role))?.description ?? null,
    // The digest links waiting tickets to their decision-card thread.
    cardLinkOf: async (projectPath, ticketId) => {
      const thread = await getTicketThreadStore()?.get(projectPath, ticketId);
      return thread ? slackArchiveLink(thread.slackChannelId, thread.threadTs) : null;
    },
    // The daily retro is on by default while an autopilot experiment runs
    // (specs/2026-10-03-autopilot-experiments.md §4).
    runningExperiment: async (projectId) =>
      ((await ExperimentService.getInstance()?.list({ status: 'running' })) ?? []).some((e) => e.autopilot?.projectId === projectId),
    // An experiment's supervisor and creator read its project's stats, runs
    // and traces while the card is planned or running (#1026).
    supervisionOf: async (session, projectId) => supervisionOf((await ExperimentService.getInstance()?.list()) ?? [], session, projectId),
    retro: createAutopilotRetroDeps(),
    contract: createAutopilotContractDeps(),
    // Milestones the daily retro reviews (#985): the project's experiment
    // cards closed and OKRs completed on the reviewed day.
    retroMilestones: async (project, day) => readRetroMilestones(project, day, (await ExperimentService.getInstance()?.list()) ?? []),
    // Goal replan (specs/2026-10-04-autopilot-goal-replan.md): the project's
    // goals log + active project OKRs, and its open experiment cards.
    goalOf: (project, now) => readProjectGoal(project, now),
    goalChangedAt: (project) => goalChangedAt(project),
    openExperiments: async (project) => openExperimentsOf((await ExperimentService.getInstance()?.list()) ?? [], project),
    // Lead share of team tokens in the evening digest (crewly#1083).
    leadShareDigest: (now) => defaultLeadShareDigest(now),
    // Today's verified-work spot check, one line (crewly#1315).
    spotCheckDigest: async (now) => {
      const { VerifiedSpotCheckService } = await import('../../services/task-pool/verified-spot-check.service.js');
      return (await VerifiedSpotCheckService.getInstance()?.digestLine(now)) ?? null;
    },
    // Stalled work: re-push the brief to the idle assignee, and let idle
    // members take ready tickets on the tick (not only on an idle event).
    redeliverWork: async (workItem) => {
      const { WorkItemDispatchSubscriber } = await import('../../services/v3/workitem-dispatch.subscriber.js');
      // The outcome, not a bare boolean: a brief that is still on the agent's
      // queue (mid-turn) is not a miss, and one whose write failed is a
      // delivery failure, not the member's stall (CREW-394).
      const outcome = await WorkItemDispatchSubscriber.getInstance().redispatchOutcome(workItem);
      if (outcome.status === 'delivered' || outcome.status === 'queued') return { status: 'delivered' as const };
      if (outcome.status === 'waiting') return { status: 'waiting' as const, reason: outcome.reason };
      return { status: 'failed' as const, reason: outcome.reason };
    },
    claimReadyFor: async (session) => {
      const { AgentAutoClaimService } = await import('../../services/v3/agent-auto-claim.service.js');
      return !!(await AgentAutoClaimService.getInstance().tryAutoClaimForAgent(session));
    },
  });
}

/**
 * A refused retro page is otherwise invisible: the retro reports `written:
 * false` and nothing says why. Log the gate's reason.
 *
 * @param vaultPath - Vault the page was meant for
 * @param relativePath - Page path inside the vault
 * @param outcome - The ingest outcome
 * @returns Whether the page was written
 */
function retroPageWritten(vaultPath: string, relativePath: string, outcome: WikiIngestOutcome): boolean {
  if (!outcome.ok) {
    LoggerService.getInstance().createComponentLogger('AutopilotRetro').warn('Retro page refused by the wiki', {
      vaultPath,
      relativePath,
      reason: outcome.reason,
      message: 'message' in outcome ? outcome.message : undefined,
    });
  }
  return outcome.ok;
}

/**
 * The retro's side effects from the process singletons: the project wiki,
 * harness-gap tickets on the Crewly project, and the owner's approval card.
 *
 * Both wiki writers pass the retention `keep_because` — the vault refuses a
 * page without one (#985 follow-up: no retro page had ever been written).
 *
 * @returns Retro dependencies
 */
export function createAutopilotRetroDeps(): AutopilotRetroDeps {
  const tickets = ProjectTicketService.getInstance();
  return {
    writeWiki: async (projectPath, relativePath, markdown, by) => {
      const vaultPath = path.join(resolveProjectDataDir(projectPath), 'wiki');
      if (!existsSync(path.join(vaultPath, 'SCHEMA.md'))) return false;
      const outcome = await WikiIngestService.getInstance().ingest({
        vaultPath,
        sourceType: 'autopilot_retro',
        sourceRef: relativePath,
        sourceBody: markdown,
        callerSession: by,
        targetRelativePath: relativePath,
        title: path.basename(relativePath, '.md'),
        summary: 'Daily ticket-autopilot retro: what shipped, where it stalled and why.',
        keepBecause: TICKET_AUTOPILOT_CONSTANTS.RETRO_WIKI_KEEP_BECAUSE,
        replace: true,
      });
      return retroPageWritten(vaultPath, relativePath, outcome);
    },
    writeGlobalWiki: async (relativePath, markdown, by) => {
      const vaultPath = path.join(getCrewlyHomePath(), 'global-wiki');
      if (!existsSync(path.join(vaultPath, 'SCHEMA.md'))) return false;
      const outcome = await WikiIngestService.getInstance().ingest({
        vaultPath,
        sourceType: 'autopilot_retro',
        sourceRef: relativePath,
        sourceBody: markdown,
        callerSession: by,
        targetRelativePath: relativePath,
        title: path.basename(relativePath, '.md'),
        summary: brandText('Weekly cross-team autopilot retro: what repeated across projects and what belongs to Crewly.'),
        keepBecause: TICKET_AUTOPILOT_CONSTANTS.RETRO_WIKI_KEEP_BECAUSE,
        replace: true,
      });
      return retroPageWritten(vaultPath, relativePath, outcome);
    },
    retroPagePath: (projectPath, relativePath) => path.join(resolveProjectDataDir(projectPath), 'wiki', relativePath),
    harnessProject: async () => {
      const wanted = TICKET_AUTOPILOT_CONSTANTS.RETRO_HARNESS_PROJECT.toLowerCase();
      return (await StorageService.getInstance().getProjects()).find((p) => p.name.toLowerCase() === wanted) ?? null;
    },
    createTicket: async (project, input) => {
      // A harness-gap ticket gets an engineering team so a marketing team on the project cannot claim it (#1554).
      const isGap = TICKET_AUTOPILOT_CONSTANTS.RETRO_GAP_LABELS.every((l) => input.labels.includes(l));
      const team = isGap ? pickEngineeringTeam(project, await StorageService.getInstance().getTeams()) : null;
      const t = await tickets.create(project.path, project.name, { ...input, status: 'backlog', ...(team ? { team } : {}) }, 'autopilot');
      return { id: t.id, title: t.title };
    },
    applyGapDecision: (projectPath, id, approve, note) => applyRetroGapDecision(tickets, projectPath, id, approve, note),
    askOwner: async (input) => {
      const decisions = DecisionService.getInstance();
      if (!decisions) throw new Error('Decision cards are not running');
      return decisions.askSystem({
        kind: 'retro_harness_gaps',
        system: { key: input.key, defaultIsDecline: true },
        title: input.title,
        question: input.question,
        body: input.body,
        options: [`${input.approveLabel} — they go to the team as ready tickets`, `${input.skipLabel} — cancel them`],
        default: input.skipLabel,
        deadline: input.deadline,
      });
    },
  };
}

/**
 * The goal contract wiring: key results in the OKR store, and the owner's
 * card (specs/2026-12-28-goal-contract.md).
 *
 * @returns Contract deps
 */
function createAutopilotContractDeps(): AutopilotContractDeps {
  const store = new GoalContractStore();
  return {
    viewOf: (project, tickets) => store.viewOf(project, tickets),
    propose: (project, proposal, by, teamId) => store.propose(project, proposal, by, teamId),
    confirm: (missionId, by, only) => store.confirm(missionId, by, only),
    askOwner: async (input) => {
      const decisions = DecisionService.getInstance();
      if (!decisions) throw new Error('Decision cards are not running');
      return decisions.askSystem({
        kind: 'goal_key_results',
        system: { key: input.key, defaultIsDecline: true },
        title: input.title,
        question: input.question,
        body: input.body,
        options: [`${input.confirmLabel} — the goal counts as reached when all of these are`, `${input.declineLabel} — the team proposes again`],
        default: input.declineLabel,
        deadline: input.deadline,
      });
    },
  };
}

/**
 * The wired ticket autopilot; builds (and installs) a default one when boot
 * has not, so the settings API works even with the tick switched off.
 *
 * @returns Autopilot service
 */
export function ticketAutopilot(): TicketAutopilotService {
  let svc = TicketAutopilotService.getInstance();
  if (!svc) {
    svc = createDefaultTicketAutopilot();
    TicketAutopilotService.setInstance(svc);
  }
  return svc;
}

/**
 * The caller of a request. `{}` (owner rights) only for an owner credential
 * (#999) — a caller that merely left out X-Agent-Session is not the owner.
 *
 * @param req - Request
 * @returns `{ session }` for an agent, `{}` for the owner
 * @throws OwnerAuthRequiredError with no owner credential and no agent identity
 */
function callerOf(req: Request): ProjectTicketCaller {
  if (isOwnerCaller(req)) return {};
  const session = readAgentSessionHeader(req);
  if (session) return { session };
  throw new OwnerAuthRequiredError(ownerAuthRequiredBody(req));
}

/**
 * First value of a query parameter.
 *
 * @param value - Raw value
 * @returns Trimmed string or undefined
 */
function q(value: unknown): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

/**
 * Run a handler body, mapping errors to HTTP answers.
 *
 * @param res - Response
 * @param body - Produces the `data` payload
 */
async function respond(res: Response, body: () => Promise<unknown>): Promise<void> {
  try {
    res.json({ success: true, data: await body() });
  } catch (err) {
    if (err instanceof OwnerAuthRequiredError) {
      res.status(401).json(err.body);
      return;
    }
    if (err instanceof ProjectTicketError) {
      res.status(err.status).json({ success: false, error: err.message });
      return;
    }
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * Read a status from a body, or fail with 400.
 *
 * @param value - Raw status
 * @returns The status
 * @throws ProjectTicketError(400)
 */
function requireStatus(value: unknown): Parameters<ProjectTicketWorkflowService['transition']>[2] {
  if (!isProjectTicketStatus(value)) throw new ProjectTicketError(400, `Unknown status: ${String(value)}`);
  return value;
}

/**
 * GET /api/project-tickets?session=&status= — tickets of every project the
 * session's teams work on (the calling agent's by default). Without any
 * session (the owner) it lists every project.
 *
 * @param req - Request
 * @param res - `{ success, data: [{ project, tickets }] }`
 */
export async function listMyProjectTickets(req: Request, res: Response): Promise<void> {
  await respond(res, async () => {
    const wf = projectTicketWorkflow();
    const session = q(req.query.session) ?? readAgentSessionHeader(req);
    const status = q(req.query.status);
    if (session) return wf.listForSession(session, { status });
    const projects = await StorageService.getInstance().getProjects();
    const out = [];
    for (const p of projects) {
      const { tickets } = await wf.list(p.id, { status });
      out.push({ project: { id: p.id, name: p.name, path: p.path }, tickets });
    }
    return out;
  });
}

/**
 * GET /api/project-tickets/:project?status=&assignee=&label=
 *
 * @param req - Request
 * @param res - `{ success, data: { project, tickets, invalid } }`
 */
export async function listProjectTickets(req: Request, res: Response): Promise<void> {
  await respond(res, async () => {
    const r = await projectTicketWorkflow().list(req.params.project, {
      status: q(req.query.status),
      assignee: q(req.query.assignee),
      label: q(req.query.label),
    });
    return { project: { id: r.project.id, name: r.project.name, path: r.project.path }, tickets: r.tickets, invalid: r.invalid };
  });
}

/**
 * GET /api/project-tickets/:project/:id
 *
 * @param req - Request
 * @param res - `{ success, data: ticket }` (with `body`)
 */
export async function getProjectTicket(req: Request, res: Response): Promise<void> {
  await respond(res, () => projectTicketWorkflow().get(req.params.project, req.params.id));
}

/**
 * POST /api/project-tickets/:project — create.
 *
 * @param req - Body: title, description, acceptance[], priority, labels[], team, status, ownerReview, requestId, source
 * @param res - `{ success, data: ticket }`
 */
export async function createProjectTicket(req: Request, res: Response): Promise<void> {
  await respond(res, () => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (b.status !== undefined) requireStatus(b.status);
    return projectTicketWorkflow().create(
      req.params.project,
      {
        title: String(b.title ?? ''),
        description: typeof b.description === 'string' ? b.description : undefined,
        acceptance: Array.isArray(b.acceptance) ? (b.acceptance as Array<string>) : undefined,
        priority: typeof b.priority === 'string' ? b.priority : undefined,
        labels: Array.isArray(b.labels) ? b.labels.map(String) : undefined,
        team: typeof b.team === 'string' ? b.team : undefined,
        status: b.status as never,
        ownerReview: b.ownerReview === true,
        requestId: typeof b.requestId === 'string' ? b.requestId : undefined,
        source: typeof b.source === 'string' ? b.source : undefined,
        metric: typeof b.metric === 'string' ? b.metric : undefined,
      },
      callerOf(req),
    );
  });
}

/**
 * POST /api/project-tickets/:project/:id/update — fields, sections, optional status.
 *
 * @param req - Body: title, priority, labels, team, ownerReview, requestId, deferUntil, hold (reason; null lifts it), description, acceptance, status, note
 * @param res - `{ success, data: ticket }`
 */
export async function updateProjectTicket(req: Request, res: Response): Promise<void> {
  await respond(res, () => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const status = b.status !== undefined ? requireStatus(b.status) : undefined;
    return projectTicketWorkflow().update(
      req.params.project,
      req.params.id,
      {
        ...(typeof b.title === 'string' ? { title: b.title } : {}),
        ...(typeof b.priority === 'string' ? { priority: b.priority } : {}),
        ...(Array.isArray(b.labels) ? { labels: b.labels.map(String) } : {}),
        ...(b.team !== undefined ? { team: typeof b.team === 'string' ? b.team : null } : {}),
        ...(typeof b.ownerReview === 'boolean' ? { ownerReview: b.ownerReview } : {}),
        ...(b.requestId !== undefined ? { requestId: typeof b.requestId === 'string' ? b.requestId : null } : {}),
        ...(b.deferUntil !== undefined ? { deferUntil: typeof b.deferUntil === 'string' ? b.deferUntil : null } : {}),
        ...(b.hold !== undefined ? { hold: typeof b.hold === 'string' ? b.hold : null } : {}),
        ...(typeof b.description === 'string' ? { description: b.description } : {}),
        ...(Array.isArray(b.acceptance) ? { acceptance: b.acceptance as Array<string> } : {}),
        ...(status ? { status } : {}),
      },
      callerOf(req),
      typeof b.note === 'string' ? b.note : undefined,
      typeof b.deliveredBy === 'string' ? b.deliveredBy : undefined,
    );
  });
}

/**
 * POST /api/project-tickets/:project/:id/transition — `{ status, note, deliveredBy? }`.
 * `deliveredBy` (a WorkItem id, PR URL / #number or commit sha) closes a backlog / ready ticket as done in one step.
 *
 * @param req - Request
 * @param res - `{ success, data: ticket }`
 */
export async function transitionProjectTicket(req: Request, res: Response): Promise<void> {
  await respond(res, () => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return projectTicketWorkflow().transition(
      req.params.project,
      req.params.id,
      requireStatus(b.status),
      callerOf(req),
      typeof b.note === 'string' ? b.note : undefined,
      typeof b.deliveredBy === 'string' ? b.deliveredBy : undefined,
    );
  });
}

/**
 * POST /api/project-tickets/:project/:id/claim — the calling agent claims it.
 *
 * @param req - Request (X-Agent-Session required)
 * @param res - `{ success, data: { ticket, workItem, claimed } }`
 */
export async function claimProjectTicket(req: Request, res: Response): Promise<void> {
  await respond(res, () => projectTicketWorkflow().claim(req.params.project, req.params.id, callerOf(req)));
}

/**
 * POST /api/project-tickets/:project/:id/assign — `{ assignee, start? }`.
 *
 * @param req - Request
 * @param res - `{ success, data: { ticket, workItem?, wake? } }` (`wake`: a stopped assignee was started, or why not)
 */
export async function assignProjectTicket(req: Request, res: Response): Promise<void> {
  await respond(res, () => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return projectTicketWorkflow().assign(req.params.project, req.params.id, String(b.assignee ?? ''), callerOf(req), {
      start: b.start === false ? false : true,
    });
  });
}

/**
 * POST /api/project-tickets/:project/:id/link — `{ workItemId }`: link a live
 * WorkItem already in flight to the ticket (owner / orchestrator / lead).
 *
 * @param req - Request
 * @param res - `{ success, data: { ticket, workItem } }`
 */
export async function linkProjectTicket(req: Request, res: Response): Promise<void> {
  await respond(res, () => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return projectTicketWorkflow().link(req.params.project, req.params.id, String(b.workItemId ?? ''), callerOf(req));
  });
}

/**
 * POST /api/project-tickets/:project/:id/log — `{ note }`.
 *
 * @param req - Request
 * @param res - `{ success, data: ticket }`
 */
export async function logProjectTicket(req: Request, res: Response): Promise<void> {
  await respond(res, () => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return projectTicketWorkflow().log(req.params.project, req.params.id, callerOf(req), String(b.note ?? ''));
  });
}

/**
 * POST /api/project-tickets-migrate/:project — `{ apply?, milestones? }`.
 * Owner / orchestrator only; dry-run unless `apply: true`.
 *
 * @param req - Request
 * @param res - `{ success, data: report }`
 */
export async function migrateProjectTickets(req: Request, res: Response): Promise<void> {
  await respond(res, async () => {
    const wf = projectTicketWorkflow();
    const project = await wf.resolveProject(req.params.project);
    const { access } = await wf.accessOf(callerOf(req), project);
    if (access !== 'owner' && access !== 'orchestrator') {
      throw new ProjectTicketError(403, 'Only the owner or the orchestrator runs the v1 migration');
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    return migrateV1Tasks(ProjectTicketService.getInstance(), project.path, project.name, {
      apply: b.apply === true,
      milestones: Array.isArray(b.milestones) ? b.milestones.map(String) : undefined,
    });
  });
}

/**
 * POST /api/project-tickets/:project/:id/ask-owner — ask the owner a
 * structured question about the ticket (specs/2026-10-01-decision-cards.md):
 * `{ question, options: [2–5], default, deadline?, sensitive? }`. The
 * ticket's assignee (else its team lead) posts it as a Block Kit card in the
 * ticket's Slack thread; the ticket gets `needs-owner` until it is answered.
 * `{ clear: true, note? }` withdraws open questions and removes the mark.
 * Callers: the owner, the orchestrator, a lead, or the ticket's assignee.
 *
 * @param req - Request
 * @param res - `{ success, data: { decision, ticket } }` (clear: `{ ticket, withdrawn }`)
 */
export async function askOwnerProjectTicket(req: Request, res: Response): Promise<void> {
  const b = (req.body ?? {}) as Record<string, unknown>;
  let caller: ProjectTicketCaller;
  try {
    caller = callerOf(req);
  } catch (err) {
    await respond(res, async () => {
      throw err;
    });
    return;
  }
  if (b.clear === true) {
    await respond(res, async () => {
      const wf = projectTicketWorkflow();
      const ticket = await wf.askOwner(req.params.project, req.params.id, caller, {
        clear: true,
        note: typeof b.note === 'string' ? b.note : undefined,
      });
      const withdrawn =
        (await DecisionService.getInstance()?.cancelWhere(
          (d) => d.ticket?.projectPath === ticket.projectPath && d.ticket?.id === ticket.id,
          typeof b.note === 'string' ? b.note : 'cleared',
        )) ?? 0;
      return { ticket, withdrawn };
    });
    return;
  }
  try {
    const service = DecisionService.getInstance();
    if (!service) throw new DecisionError(503, brandText('Decision cards are not ready yet — Crewly is still starting'));
    const decision = await service.ask(caller.session, {
      question: b.question,
      options: b.options,
      default: b.default,
      deadline: b.deadline,
      sensitive: b.sensitive,
      ticket: req.params.id,
      project: req.params.project,
      ...(typeof b.checked === 'string' && b.checked.trim() ? { context: { checked: b.checked } } : {}),
      requireChecked: true,
    });
    const ticket = decision.ticket ? await projectTicketWorkflow().get(decision.ticket.projectId, decision.ticket.id).catch(() => null) : null;
    res.json({ success: true, data: { decision, ticket } });
  } catch (err) {
    if (err instanceof DecisionError || err instanceof ProjectTicketError) {
      res.status(err.status).json({ success: false, error: err.message });
      return;
    }
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * GET /api/project-ticket-autopilot/:project — the project's ticket autopilot
 * settings and status. Owner / orchestrator only.
 *
 * @param req - Request
 * @param res - `{ success, data: status }`
 */
export async function getTicketAutopilot(req: Request, res: Response): Promise<void> {
  await respond(res, () => ticketAutopilot().getStatus(req.params.project, callerOf(req)));
}

/**
 * `?days=` / `?stallMinutes=` as a number, or undefined.
 *
 * @param value - Raw query value
 * @returns Number or undefined
 * @throws ProjectTicketError(400) when it is not a number
 */
function qNumber(value: unknown): number | undefined {
  const v = q(value);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new ProjectTicketError(400, `Not a positive number: ${v}`);
  return n;
}

/**
 * GET /api/project-ticket-autopilot/:project/stats?days=&label=&stallMinutes= —
 * the autopilot's numbers per day and in total
 * (specs/2026-10-03-autopilot-experiments.md §2). Owner, orchestrator or a
 * lead of the project.
 *
 * @param req - Request
 * @param res - `{ success, data: AutopilotStats & { project, settings, pausedForToday } }`
 */
export async function getTicketAutopilotStats(req: Request, res: Response): Promise<void> {
  await respond(res, () =>
    ticketAutopilot().getStats(req.params.project, callerOf(req), {
      days: qNumber(req.query.days),
      label: q(req.query.label),
      stallMinutes: qNumber(req.query.stallMinutes),
    }),
  );
}

/**
 * GET /api/project-ticket-autopilot/:project/runs?days=&label= — run traces
 * and ticket traces per day.
 *
 * @param req - Request
 * @param res - `{ success, data: { project, days } }`
 */
export async function getTicketAutopilotRuns(req: Request, res: Response): Promise<void> {
  await respond(res, () => ticketAutopilot().getRuns(req.params.project, callerOf(req), { days: qNumber(req.query.days), label: q(req.query.label) }));
}

/**
 * POST /api/project-ticket-autopilot/:project/retro — the driver's daily
 * retro `{ day, summary, problems: [{class, title, detail?, evidence?}] }`.
 *
 * @param req - Request
 * @param res - `{ success, data: RetroResult }`
 */
export async function submitTicketAutopilotRetro(req: Request, res: Response): Promise<void> {
  await respond(res, () => ticketAutopilot().submitRetro(req.params.project, req.body ?? {}, callerOf(req)));
}

/**
 * POST /api/project-ticket-autopilot/weekly-retro — the orchestrator's weekly
 * cross-team retro `{ week, summary, problems }` (#985). Owner / orchestrator only.
 *
 * @param req - Request
 * @param res - `{ success, data: WeeklyRetroResult }`
 */
export async function submitTicketAutopilotWeeklyRetro(req: Request, res: Response): Promise<void> {
  await respond(res, () => ticketAutopilot().submitWeeklyRetro(req.body ?? {}, callerOf(req)));
}

/**
 * POST /api/project-ticket-autopilot/:project/key-results — propose the key
 * results of the project's goal: `{ objective?, keyResults: [{ title,
 * baseline, target, unit, verify: { kind, how, workflowId? } }] }`. Saved
 * unconfirmed; the owner gets one card (specs/2026-12-28-goal-contract.md).
 *
 * @param req - Request
 * @param res - `{ success, data: { missionId, objective, keyResults, asked } }`
 */
export async function proposeTicketAutopilotKeyResults(req: Request, res: Response): Promise<void> {
  await respond(res, () => ticketAutopilot().proposeKeyResults(req.params.project, req.body ?? {}, callerOf(req)));
}

/**
 * GET /api/project-ticket-autopilot/:project/key-results — where the
 * project's goal contract stands.
 *
 * @param req - Request
 * @param res - `{ success, data: ContractView }`
 */
export async function getTicketAutopilotKeyResults(req: Request, res: Response): Promise<void> {
  await respond(res, () => ticketAutopilot().contractOf(req.params.project, callerOf(req)));
}

/**
 * POST /api/project-ticket-autopilot/:project/self-review — the driver's
 * self-review `{ gap, moved?, nextBet }` (specs/2026-10-04-autopilot-speed-modes.md).
 *
 * @param req - Request
 * @param res - `{ success, data: SelfReviewRecord }`
 */
export async function submitTicketAutopilotSelfReview(req: Request, res: Response): Promise<void> {
  await respond(res, () => ticketAutopilot().submitSelfReview(req.params.project, req.body ?? {}, callerOf(req)));
}

/**
 * POST /api/project-ticket-autopilot/:project — change the switch:
 * `{ enabled?, driver?, dailyBudgetTokens?, maxInFlightPerMember?, retro?, replansPerDay?, replanTtlHours?, speedMode?, skipLabels?, engineeringTeam? }` (null resets
 * a field to its default). Owner / orchestrator only.
 *
 * @param req - Request
 * @param res - `{ success, data: status }`
 */
export async function setTicketAutopilot(req: Request, res: Response): Promise<void> {
  await respond(res, () => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    return ticketAutopilot().updateSettings(
      req.params.project,
      {
        enabled: b.enabled,
        driver: b.driver,
        dailyBudgetTokens: b.dailyBudgetTokens,
        dailyBudgetUsd: b.dailyBudgetUsd,
        maxInFlightPerMember: b.maxInFlightPerMember,
        retro: b.retro,
        replansPerDay: b.replansPerDay,
        replanTtlHours: b.replanTtlHours,
        speedMode: b.speedMode,
        skipLabels: b.skipLabels,
        engineeringTeam: b.engineeringTeam,
      },
      callerOf(req),
    );
  });
}
