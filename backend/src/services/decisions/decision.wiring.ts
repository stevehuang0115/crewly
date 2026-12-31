/**
 * Decision cards — wiring with the real Slack, tickets, teams and agents
 * (specs/2026-10-01-decision-cards.md). Everything process-specific (how to
 * reach an agent, the composition root's singletons) is passed in by
 * `index.ts`; the rest is resolved here.
 *
 * @module services/decisions/decision.wiring
 */

import { DECISION_REMOTE_REPLY_CONSTANTS, ORCHESTRATOR_SESSION_NAME, RECURRING_CHANGE_HANDOFF_CONSTANTS, TICKET_AUTOPILOT_CONSTANTS } from '../../constants.js';
import type { Team } from '../../types/index.js';
import type { SlackIncomingMessage, SlackInteractionEvent, SlackReactionEvent } from '../../types/slack.types.js';
import { hasSlackOwner, isSlackOwner } from '../slack/slack-owner-check.js';
import { LoggerService } from '../core/logger.service.js';
import { getSlackService } from '../slack/slack.service.js';
import { getSlackAgentIdentityService } from '../slack/slack-agent-identity.service.js';
import { getSlackInstanceRegistryService } from '../slack/slack-instance-registry.service.js';
import { getSlackTeamChannelService, slackIdentityFor } from '../slack/slack-team-channel.service.js';
import { getOwnerMessageWatchdog } from '../messaging/owner-message-watchdog.service.js';
import { getOwnerThreadSentinel, reportOwnerThreadBlocking } from '../messaging/owner-thread-sentinel.service.js';
import { sentinelEventForDecision } from '../messaging/owner-thread-sentinel.wiring.js';
import { isOrchestratorSender } from '../../utils/orchestrator-alias.utils.js';
import { ProjectTicketService } from '../project-tickets/project-ticket.service.js';
import { checkDecisionHold } from '../project-tickets/ticket-hold-registry.js';
import type { ProjectTicketWorkflowService } from '../project-tickets/project-ticket-workflow.service.js';
import { DecisionError, DecisionService, type BlockActionsPayload, type DecisionServiceDeps, type DecisionPostIdentity, type DecisionSlackPlace, type DecisionTicketContext } from './decision.service.js';
import { DecisionStore } from './decision-store.js';
import { TicketThreadStore, setTicketThreadStore, getTicketThreadStore } from './ticket-thread-store.js';
import { belongsToTurn, chatRefOfSlackPlace, pickTicketAsker, teamOfSession, trackedClosedReason, type TrackedState } from './decision-routing.js';
import { SLACK_AGENT_DM_CONSTANTS } from '../../constants.js';
import { getTurnTriggerTracker } from '../trace/turn-trigger.js';
import { actionPlace, slackPlaceOfThreadRef } from '../orc/request-place.js';
import { peekChatV2Service } from '../chat-v2/chat-v2.singleton.js';
import { handOffRecurringChange, recurringSchedules } from './recurring-change-handoff.js';
import { TriggerEngine } from '../v3/trigger-engine.service.js';
import { TaskPoolService } from '../task-pool/task-pool.service.js';
import { createWorkItem } from '../../types/v2/work-item.types.js';
import { createSkipAllCommandInterceptor } from './decision-skip-command.js';
import { recordActivity } from '../activity/activity-log.service.js';
import { DecisionRemoteReplyService } from './decision-remote-reply.service.js';

/** What the composition root provides. */
export interface DecisionWiringInput {
  crewlyHome: string;
  getTeams: () => Promise<Team[]>;
  /** Deliver text to a (non-orchestrator) agent; wakes it when needed */
  sendToAgent: (session: string, text: string) => Promise<boolean>;
  /** Deliver text to the orchestrator (its queue) */
  sendToOrchestrator: (text: string) => Promise<boolean>;
  /** Hold text for an agent that could not take it now (its persistent queue) */
  queueForAgent?: (session: string, text: string) => boolean;
  /** The agent's running work item id */
  currentWorkItemId?: (session: string) => Promise<string | undefined>;
  /** Slack destination of the agent's current work (work-item destinations) */
  workDestination?: (session: string) => Promise<DecisionSlackPlace | null>;
}

const logger = LoggerService.getInstance().createComponentLogger('DecisionCards');

/**
 * Whether a Slack user may answer decisions ({@link isSlackOwner}).
 *
 * @param userId - Slack user id
 * @returns True only for a configured owner
 */
export function isDecisionOwner(userId: string): boolean {
  const slack = getSlackService();
  return isSlackOwner(userId, slack.getConfig(), slack.getOwnerUserId?.() ?? null);
}

/** The ticket side of decisions (resolve / mark / log). */
export type TicketDecisionHooks = Pick<DecisionServiceDeps, 'resolveTicket' | 'markTicketAsked' | 'logTicket'>;

/**
 * Ticket hooks over the project-ticket workflow and store.
 *
 * - resolve: the caller must be the owner, the orchestrator, a lead of a
 *   project team, or the ticket's assignee; the asker is the assignee, else
 *   the lead ({@link pickTicketAsker});
 * - mark: `needs-owner` label + `owner question: … (D-n)` log line (the
 *   autopilot keeps such tickets out of triage);
 * - log: one line, optionally removing the label.
 *
 * @param input - Ticket store, teams, and (tests) a workflow
 * @returns Hooks
 */
export function createTicketDecisionHooks(input: {
  tickets: Pick<ProjectTicketService, 'mutate'>;
  getTeams: () => Promise<Team[]>;
  workflow?: Pick<ProjectTicketWorkflowService, 'resolveProject' | 'get' | 'accessOf'>;
}): TicketDecisionHooks {
  const label = TICKET_AUTOPILOT_CONSTANTS.NEEDS_OWNER_LABEL;
  return {
    resolveTicket: async (projectRef, ticketId, callerSession): Promise<DecisionTicketContext> => {
      const wf = input.workflow ?? (await import('../../controllers/project-tickets/project-tickets.controller.js')).projectTicketWorkflow();
      const project = await wf.resolveProject(projectRef);
      const ticket = await wf.get(project.id, ticketId);
      const { access } = await wf.accessOf(callerSession ? { session: callerSession } : {}, project);
      const isAssignee = !!callerSession && ticket.assignee === callerSession;
      if (!['owner', 'orchestrator', 'lead'].includes(access) && !isAssignee) {
        throw new DecisionError(403, `Only the ticket's assignee, a lead of the project's teams, the orchestrator or the owner can ask the owner about ${ticket.id}`);
      }
      if (ticket.status === 'done' || ticket.status === 'cancelled') throw new DecisionError(409, `${ticket.id} is ${ticket.status}; nothing to ask`);
      const teams = (await input.getTeams()).filter((t) => !t.archived && (t.projectIds ?? []).includes(project.id));
      const asker = pickTicketAsker(ticket, teams);
      if (!asker) throw new DecisionError(409, `${ticket.id}: the project has no team lead to ask the owner`);
      return { projectId: project.id, projectPath: project.path, projectName: project.name, id: ticket.id, title: ticket.title, asker: asker.session, teamId: asker.teamId };
    },
    markTicketAsked: async (ctx, question, decisionId) => {
      await input.tickets.mutate(ctx.projectPath, ctx.id, ctx.asker, (t) => ({
        fields: t.labels.includes(label) ? {} : { labels: [...t.labels, label] },
        log: [`${TICKET_AUTOPILOT_CONSTANTS.OWNER_QUESTION_LOG_PREFIX}${question} (${decisionId})`],
      }));
    },
    logTicket: async (ticket, line, clearNeedsOwner) => {
      await input.tickets.mutate(ticket.projectPath, ticket.id, 'owner', (t) => ({
        fields: clearNeedsOwner && t.labels.includes(label) ? { labels: t.labels.filter((l) => l !== label) } : {},
        log: [line],
      }));
    },
  };
}

/**
 * How an agent posts to Slack: its own installed bot when it has one, else
 * the shared bot with its name and icon. Shared by decision cards and the
 * signal digest.
 *
 * @param getTeams - Teams (to find the member's name)
 * @returns Resolver from session to post identity
 */
export function createAgentSlackIdentityResolver(getTeams: () => Promise<Team[]>): (session: string) => Promise<DecisionPostIdentity> {
  return async (session: string): Promise<DecisionPostIdentity> => {
    const teams = await getTeams().catch(() => [] as Team[]);
    const member = teams.flatMap((t) => t.members ?? []).find((m) => m.sessionName === session);
    const ids = getSlackAgentIdentityService();
    if (ids) {
      await ids.load().catch(() => undefined);
      const installed = ids.getInstalled(session);
      if (installed?.botToken) return { botToken: installed.botToken, username: member?.name ?? session };
    }
    return slackIdentityFor(member, session);
  };
}

/**
 * Build the service with the real collaborators.
 *
 * @param input - Composition-root hooks
 * @returns The service (not started)
 */
export function createDecisionService(input: DecisionWiringInput): DecisionService {
  const threads = getTicketThreadStore() ?? TicketThreadStore.inHome(input.crewlyHome);
  setTicketThreadStore(threads);
  const tickets = ProjectTicketService.getInstance();

  const identityOf = createAgentSlackIdentityResolver(input.getTeams);

  return new DecisionService({
    store: DecisionStore.inHome(input.crewlyHome),
    threads,
    recordActivity,
    slack: () => getSlackService(),
    instanceId: () => getSlackInstanceRegistryService()?.getInstanceId() ?? '',
    isOwner: isDecisionOwner,
    ownerConfigured: () => hasSlackOwner(getSlackService().getConfig(), getSlackService().getOwnerUserId?.() ?? null),
    ownerUserId: () => getSlackService().getOwnerUserId?.() ?? null,
    userName: async (userId) => (await getSlackService().getUserBasic(userId).catch(() => null))?.name,
    identityOf,
    teamChannelOf: async (teamId) => {
      const mappings = (await getSlackTeamChannelService()?.listMappings().catch(() => [])) ?? [];
      return mappings.find((m) => m.teamId === teamId)?.slackChannelId ?? null;
    },
    teamOf: async (session) => teamOfSession(session, await input.getTeams()),
    holdRefusal: (hold) => checkDecisionHold(hold),
    ...createTicketDecisionHooks({ tickets, getTeams: input.getTeams }),
    ...(input.workDestination ? { workDestination: input.workDestination } : {}),
    ...(input.currentWorkItemId ? { currentWorkItemId: input.currentWorkItemId } : {}),
    ownerDmOf: async (identity) => {
      const slack = getSlackService();
      const owner = slack.getOwnerUserId?.() ?? null;
      if (!owner) return null;
      return slack.openDirectMessage(owner, identity.botToken);
    },
    displayName: async (session) => {
      const teams = await input.getTeams().catch(() => [] as Team[]);
      return teams.flatMap((t) => t.members ?? []).find((m) => m.sessionName === session)?.name || undefined;
    },
    chatPlaceOf: async (place) => {
      const { getSlackAgentDmService } = await import('../slack/slack-agent-dm.service.js');
      return chatRefOfSlackPlace(place, {
        dmChannelOf: (slackChannelId) => getSlackAgentDmService()?.findBySlackChannelId(slackChannelId)?.chatChannelId,
        teamChannelOf: (slackChannelId) => getSlackTeamChannelService()?.findBySlackChannelId(slackChannelId)?.chatChannelId,
        threadRootOf: (chatChannelId, threadTs) => peekChatV2Service()?.findSlackThreadRoot(chatChannelId, threadTs)?.id,
      });
    },
    recordOwnerAnswer: async ({ decisionId, chat, asker, text }) => {
      peekChatV2Service()?.recordOwnerDecisionAnswer({ decisionId, channelId: chat.channelId, ...(chat.threadId ? { threadId: chat.threadId } : {}), asker, ownerId: SLACK_AGENT_DM_CONSTANTS.OWNER_USER_ID, content: text });
    },
    trackedClosed: async (d) => {
      const state: TrackedState = {};
      if (d.requestRef) {
        const { RequestService } = await import('../v3/request.service.js');
        state.request = await RequestService.getInstance().getById(d.requestRef.requestId).catch(() => undefined);
      }
      if (d.ticket) {
        state.ticketStatus = (await tickets.get(d.ticket.projectPath, d.ticket.id).catch(() => null))?.status ?? null;
      }
      return trackedClosedReason(d, state);
    },
    openItemAskedAt: async (ref) => {
      const { RequestService } = await import('../v3/request.service.js');
      const request = await RequestService.getInstance().getById(ref.requestId).catch(() => null);
      return request?.openItems?.find((i) => i.id === ref.itemId)?.createdAt;
    },
    // Cards for work from an owner thread go into that thread, and the
    // thread hears when a card goes up elsewhere or expires
    // (specs/2026-10-08-owner-thread-sentinel.md).
    ownerThreadOf: async (session) => getOwnerThreadSentinel()?.ownerThreadFor(session) ?? null,
    belongsToTurn: async (session, place) => {
      const teamChannels = getSlackTeamChannelService();
      const teamId = teamOfSession(session, await input.getTeams());
      const mappings = teamId ? ((await teamChannels?.listMappings()) ?? []) : [];
      return belongsToTurn(place, getTurnTriggerTracker().askingTrigger(session), {
        ownChannel: mappings.find((m) => m.teamId === teamId)?.slackChannelId ?? null,
        conversationOf: (slackChannelId) => teamChannels?.findBySlackChannelId(slackChannelId)?.chatChannelId,
      });
    },
    actionPlaceOf: async ({ asker, workItemId, actingSince }) => {
      const item = workItemId ? (await TaskPoolService.getInstance().getAllItems()).find((wi) => wi.id === workItemId) : undefined;
      if (!item?.requestId) return null;
      const { RequestService } = await import('../v3/request.service.js');
      const request = await RequestService.getInstance().getById(item.requestId);
      const startedAt = Date.parse(item.startedAt ?? item.createdAt);
      const ownerWroteAt = getOwnerThreadSentinel()?.ownerWroteAt(asker);
      return actionPlace({
        workThread: slackPlaceOfThreadRef(request?.origin?.threadRef),
        ...(Number.isFinite(startedAt) ? { workStartedAt: startedAt } : {}),
        ...(ownerWroteAt !== undefined ? { ownerWroteAt } : {}),
        ...(actingSince !== undefined ? { actingSince } : {}),
      });
    },
    onCardEvent: (d, what) => {
      const event = sentinelEventForDecision(d, what);
      if (event) reportOwnerThreadBlocking(d.asker, event);
    },
    handOffChange: (d) =>
      handOffRecurringChange(d, {
        listSchedules: () => recurringSchedules(TriggerEngine.getInstance().list('active')),
        teamOf: async (session) => teamOfSession(session, await input.getTeams()),
        assign: async (schedule, brief, decision) => {
          const wi = createWorkItem({
            type: 'delegate',
            owner: 'system',
            target: schedule.owner,
            title: `Approved change to ${schedule.label}`.slice(0, 100),
            description: brief,
            metadata: { [RECURRING_CHANGE_HANDOFF_CONSTANTS.METADATA_KEY]: { decisionId: decision.id, triggerId: schedule.triggerId } },
          });
          await TaskPoolService.getInstance().addToPool(wi, { creatorSession: decision.asker });
          return true;
        },
      }),
    // The owner's language where the card goes (crewly#1367): the same
    // lookup the completion report uses (#1365).
    ownerLanguage: async (place) => {
      try {
        const { ownerLanguageOf } = await import('../orc/owner-completion-report.wiring.js');
        const { getChatV2Service } = await import('../chat-v2/chat-v2.singleton.js');
        const { getSlackAgentDmService } = await import('../slack/slack-agent-dm.service.js');
        return ownerLanguageOf(
          { kind: 'owner', ...(place?.slackChannelId ? { slackChannelId: place.slackChannelId } : {}), ...(place?.threadTs ? { threadTs: place.threadTs } : {}) },
          null,
          getChatV2Service(),
          (slackChannelId) =>
            getSlackTeamChannelService()?.findBySlackChannelId(slackChannelId)?.chatChannelId ??
            getSlackAgentDmService()?.findBySlackChannelId(slackChannelId)?.chatChannelId ??
            null,
        );
      } catch {
        return null;
      }
    },
    // The asker may be recorded under a display name ("Orchestrator", D-952): every alias routes to the orchestrator's own queue.
    deliverToAgent: (session, text) => (isOrchestratorSender(session) ? input.sendToOrchestrator(text) : input.sendToAgent(session, text)),
    ...(input.queueForAgent ? { queueForAgent: input.queueForAgent } : {}),
    closeWatchdog: (session, slackChannelId, threadTs) => {
      const watchdog = getOwnerMessageWatchdog();
      if (!watchdog) return;
      watchdog.closeByAgent(session, { slackChannelId, threadTs });
      // The owner's own reply / click in the card's thread is the answer to
      // what the asker owed there — and a reply that is still being
      // dispatched must not be tracked as a new unanswered message.
      watchdog.noteSlackAnswer(slackChannelId, threadTs, 'decision answered');
    },
  });
}

/**
 * Subscribe the service to Slack: interactions (Cloud relay / Socket Mode /
 * HTTP), reactions and thread replies.
 *
 * @param service - Decision service
 * @returns Unsubscribe
 */
export function attachDecisionSlackListeners(service: DecisionService): () => void {
  const slack = getSlackService();
  const onInteraction = (event: SlackInteractionEvent): void => {
    void service
      .handleInteraction(event.payload as BlockActionsPayload)
      .then((out) => logger.debug('Slack interaction', { source: event.source, handled: out.handled, reason: out.reason }))
      .catch((err) => logger.warn('Slack interaction failed', { error: err instanceof Error ? err.message : String(err) }));
  };
  const onReaction = (event: SlackReactionEvent): void => {
    void service
      .handleReaction({ user: event.user, reaction: event.reaction, item: { type: 'message', channel: event.channelId, ts: event.messageTs } })
      .catch((err) => logger.warn('Slack reaction handling failed', { error: err instanceof Error ? err.message : String(err) }));
  };
  const onMessage = (message: SlackIncomingMessage): void => {
    if (!message.threadTs) return;
    void service.handleThreadReply(message).catch((err) => logger.warn('Decision thread reply failed', { error: err instanceof Error ? err.message : String(err) }));
  };
  slack.on('interaction', onInteraction);
  slack.on('reaction', onReaction);
  slack.on('message', onMessage);
  return () => {
    slack.off('interaction', onInteraction);
    slack.off('reaction', onReaction);
    slack.off('message', onMessage);
  };
}

/**
 * Cards answered by typing in their thread when the owner's message reaches
 * another machine of the account: tell the holding machine (relay), and act on
 * what other machines tell this one. Never throws.
 *
 * @param service - The decision service
 * @returns Detach function
 */
export async function attachRemoteDecisionReplies(service: DecisionService): Promise<() => void> {
  const [{ CloudSyncService }, { accountInstances }] = await Promise.all([
    import('../cloud/cloud-sync.service.js'),
    import('../colleague/colleague.wiring.js'),
  ]);
  const sync = CloudSyncService.getInstance();
  const identityOf = createAgentSlackIdentityResolver(async () => []);
  const instanceId = (): string => getSlackInstanceRegistryService()?.getInstanceId() ?? '';
  const remote = new DecisionRemoteReplyService({
    service,
    instanceId,
    isConfiguredOwner: isDecisionOwner,
    tokens: async (session) => {
      // A single-machine account has no one to pass a reply to.
      if ((await accountInstances()).size < 2) return [];
      const own = (await identityOf(session ?? ORCHESTRATOR_SESSION_NAME).catch(() => null))?.botToken;
      return [...new Set([own, getSlackService().getBotToken() ?? undefined].filter((t): t is string => !!t))];
    },
    send: async (target, reply) => {
      if (!sync.isStarted()) return false;
      // Only a machine of this account is ever addressed.
      const queueId = (await accountInstances()).get(target);
      if (!queueId) return false;
      await sync.sendToPeerQueueId(queueId, DECISION_REMOTE_REPLY_CONSTANTS.MESSAGE_TYPE, reply);
      return true;
    },
  });
  const failed = (err: unknown): void => void logger.warn('Cross-machine card reply failed', { error: err instanceof Error ? err.message : String(err) });
  const onSlack = (message: SlackIncomingMessage): void => void remote.forward(message).catch(failed);
  const onRelay = (msg: { type?: string; payload?: unknown }): void => {
    if (msg.type !== DECISION_REMOTE_REPLY_CONSTANTS.MESSAGE_TYPE) return;
    void remote.receive(msg.payload).catch(failed);
  };
  const slack = getSlackService();
  slack.on('message', onSlack);
  sync.on('message', onRelay);
  return () => {
    slack.off('message', onSlack);
    sync.off('message', onRelay);
  };
}

/**
 * The owner's "skip all old cards" / 「清掉旧卡片」 in their orc DM: handled
 * here (the orc never sees it), answered in the same conversation.
 *
 * @param service - Decision service
 * @returns Remove function
 */
export async function attachSkipAllCommand(service: DecisionService): Promise<() => void> {
  const { SlackReloginDmService } = await import('../slack/slack-relogin-dm.service.js');
  const { getSlackOrchestratorBridge } = await import('../slack/slack-orchestrator-bridge.js');
  const dm = new SlackReloginDmService(
    () => getSlackService(),
    undefined,
    (agentSession) => getSlackAgentIdentityService()?.getInstalled(agentSession)?.botToken ?? null,
  );
  return getSlackOrchestratorBridge().addInboundInterceptor(
    'the skip-all-cards command',
    createSkipAllCommandInterceptor({
      ownerDmScope: (m) => dm.ownerDmScope(m),
      replyTargetOf: (m) => dm.replyTargetOf(m),
      reply: (text, target) => dm.sendToOwner(text, target as ReturnType<typeof dm.replyTargetOf>),
      service: () => DecisionService.getInstance() ?? service,
      onError: (err) => logger.warn('Skip-all command failed', { error: err instanceof Error ? err.message : String(err) }),
    }),
  );
}
