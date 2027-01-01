/**
 * Decision cards (specs/2026-10-01-decision-cards.md).
 *
 * The responsible agent asks the owner ONE structured question; its own
 * Slack bot posts a Block Kit card in the team channel (the ticket's thread,
 * or a new thread), and the owner answers with a button, a reaction, a
 * thread reply or the dashboard. The answer updates the card in place, goes
 * into the ticket log, is delivered to the asking agent and clears the
 * owner-message watchdog for that thread. At the deadline the default is
 * applied — except for sensitive asks, which are re-asked once and parked.
 *
 * Every collaborator is injected ({@link DecisionServiceDeps}); the wiring
 * with the real Slack / tickets / agents lives in `decision.wiring.ts`.
 *
 * @module services/decisions/decision.service
 */

import { brand } from '../../../../config/brand.js';
import { isAudioOrVideo } from '../../utils/inbound-file-hint.utils.js';
import { AgentPromptReferenceService } from '../orc/agent-prompt-reference.service.js';
import { withQueueMeta, type QueueMessageMeta } from '../messaging/queue-priority.js';
import { DECISION_CONSTANTS, OPEN_ITEMS_CONSTANTS, ORCHESTRATOR_SESSION_NAME, ROOM_RESPONDER_CONSTANTS } from '../../constants.js';
import { isOrchestratorSender } from '../../utils/orchestrator-alias.utils.js';
import { questionSimilarity } from '../open-items/open-item-card.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import type { SlackBlock, SlackIncomingMessage, SlackOutgoingMessage } from '../../types/slack.types.js';
import type {
  AskOwnerInput,
  DecisionAnswerFile,
  DecisionAnswerVia,
  DecisionChatRef,
  DecisionChoice,
  DecisionFollowUp,
  DecisionKind,
  DecisionLanguage,
  DecisionOption,
  DecisionSensitiveKind,
  DecisionSource,
  DecisionSystemRef,
  OwnerDecision,
} from '../../types/decision.types.js';
import { DecisionContractError, eitherOrMessage, fitAskToOwnerLanguage, isYesNoOptions, readsAsEitherOr, matchOption, parseOptions, resolveDefault, validateAskOwner, withTicketContext } from './decision-contract.js';
import { localizeOptionLabel, stripInternalRefs } from './decision-wording.js';
import {
  answerFilesOf,
  canRemind,
  cardFallbackText,
  choiceFromReaction,
  choiceFromText,
  isQuestionBack,
  deadlineDefaultLine,
  defaultIsSafe,
  describeAnswerFiles,
  slackTsAfter,
  waitReminderLine,
  remindNowLine,
  sensitiveReaskLine,
  defaultLabel,
  formatWhen,
  isHeldAction,
  optionLabel,
  parseButtonValue,
  renderOpenCard,
  renderSettledCard,
  settledLine,
  noOption,
  isSkipWord,
  skipChoice,
  ticketThreadRootText,
} from './decision-card.js';
import { DecisionStore, PENDING_DECISION_STATUSES } from './decision-store.js';
import type { TicketThreadStore } from './ticket-thread-store.js';
import type { ActivityActor, ActivityEntryInput } from '../activity/activity-log.service.js';

/** An option picked with a press, which leaves no words of the owner's anywhere (a deadline picks one too, but not for them). */
const PICKED_BY_HAND: ReadonlySet<DecisionAnswerVia> = new Set<DecisionAnswerVia>(['button', 'reaction', 'dashboard']);
/** How the portal names a bare answer in Chinese. */
const BARE_ZH: Readonly<Record<string, string>> = { yes: '是', no: '否' };

/** Thrown for requests the caller must fix (HTTP 4xx). */
export class DecisionError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DecisionError';
  }
}

/** The slice of SlackService used here. */
export interface DecisionSlackApi {
  isConnected(): boolean;
  sendMessage(message: SlackOutgoingMessage): Promise<string>;
  updateMessage(channelId: string, messageTs: string, text: string, blocks?: SlackBlock[], botToken?: string): Promise<void>;
}

/** How an agent posts: its own bot token, else the shared bot with its name/icon. */
export interface DecisionPostIdentity {
  botToken?: string;
  username?: string;
  iconEmoji?: string;
  iconUrl?: string;
}

/** A ticket the question is about, resolved by the wiring. */
export interface DecisionTicketContext {
  projectId: string;
  projectPath: string;
  projectName?: string;
  id: string;
  title: string;
  /** Session that owns the question: the assignee, else the team's lead */
  asker: string;
  /** Team whose channel carries the card */
  teamId?: string;
}

/** A Slack place to post into. */
export interface DecisionSlackPlace {
  slackChannelId: string;
  threadTs?: string;
  teamId?: string;
}

/** Collaborators. */
export interface DecisionServiceDeps {
  store: DecisionStore;
  threads: TicketThreadStore;
  slack: () => DecisionSlackApi | null;
  /** This instance (button values carry it; Cloud routes clicks by it) */
  instanceId: () => string;
  /** Whether a Slack user may answer (the owner) */
  isOwner: (slackUserId: string) => boolean;
  /** Whether any Slack owner is known; absent = assume so (no hint) */
  ownerConfigured?: () => boolean;
  /** The owner's Slack user id, for mentions in reminders */
  ownerUserId?: () => string | null;
  /** Display name of a Slack user ("Steve") */
  userName?: (slackUserId: string) => Promise<string | undefined>;
  /** How an agent posts */
  identityOf: (session: string) => Promise<DecisionPostIdentity>;
  /** Slack channel of a team */
  teamChannelOf: (teamId: string) => Promise<string | null>;
  /** The team an agent belongs to */
  teamOf: (session: string) => Promise<string | undefined>;
  /** Resolve a ticket ask (access-checked); throws DecisionError */
  resolveTicket: (project: string, ticketId: string, callerSession: string | undefined) => Promise<DecisionTicketContext>;
  /** Mark the ticket as waiting on the owner (label + log line) */
  markTicketAsked: (ctx: DecisionTicketContext, question: string, decisionId: string) => Promise<void>;
  /** Append a ticket log line; `clearNeedsOwner` removes the needs-owner label */
  logTicket: (ticket: NonNullable<OwnerDecision['ticket']>, line: string, clearNeedsOwner: boolean) => Promise<void>;
  /** The Slack destination of the agent's current work, when it is a Slack place */
  workDestination?: (session: string) => Promise<DecisionSlackPlace | null>;
  /** The work item the agent is on */
  currentWorkItemId?: (session: string) => Promise<string | undefined>;
  /** Deliver a message to an agent (wakes a stopped one); false when it could not */
  deliverToAgent: (session: string, text: string) => Promise<boolean>;
  /** Append to the activity log (crewly#881): who asked / answered what, and when. Absent = not logged. */
  recordActivity?: (entry: ActivityEntryInput) => void;
  /**
   * Hold a message the agent could not take now on its persistent queue
   * (delivered when it is next idle or registers; a drop is reported).
   * False when it could not be queued. crewly#1015 §9.
   */
  queueForAgent?: (session: string, text: string) => boolean;
  /** Close the owner-message watchdog entries this agent owes in the thread */
  closeWatchdog?: (session: string, slackChannelId: string, threadTs: string) => void;
  /** The owner's DM with the bot of `identity` (system decisions); null when there is none */
  ownerDmOf?: (identity: DecisionPostIdentity) => Promise<string | null>;
  /**
   * When the agent asked the question a `reply_question` card tracks (its
   * open item's `createdAt`). Tells a backfilled legacy card (no `source`)
   * from a live one in {@link DecisionService.skipAll}.
   */
  openItemAskedAt?: (ref: NonNullable<OwnerDecision['requestRef']>) => Promise<string | undefined>;
  /**
   * Why what the card tracks is already closed (its open item / Request /
   * ticket), or null while it still needs an answer. Checked right before
   * anything is posted to the owner: a moot card is withdrawn silently
   * (specs/2026-10-02-decision-card-thread-answers.md §3).
   */
  trackedClosed?: (d: OwnerDecision) => Promise<string | null>;
  /**
   * Why an ask-owner card is about work a ticket put on hold (the same PR /
   * branch / worktree), or null when it may go up. A refusal quotes the hold;
   * a card that only asks whether to close the work passes (crewly#1369).
   */
  holdRefusal?: (input: { text: string; context?: string; ticketId?: string }) => Promise<string | null>;
  /** The asking agent's display name ("Owen"), for "so Owen will go with …" */
  displayName?: (session: string) => Promise<string | undefined>;
  /**
   * This machine's own chat channel (and thread) a Slack place is mirrored
   * in; null when it is not mirrored. Stored on the decision as `chat`.
   */
  chatPlaceOf?: (place: { slackChannelId: string; threadTs?: string }) => Promise<DecisionChatRef | null>;
  /**
   * File the option the owner picked in the card's own conversation, as their
   * words (seen, not delivered: the asker is told by its [DECISION] message).
   * Called again for the same decision after a restart: it must file it once.
   */
  recordOwnerAnswer?: (input: { decisionId: string; chat: DecisionChatRef; asker: string; text: string }) => Promise<void>;
  /**
   * The owner Slack thread the asker owes right now (it promised a follow-up
   * there, or the owner's message there is unanswered). A card whose work
   * destination is only the team channel goes into that thread instead of
   * top-level (2026-10-08: D-476 / D-477 landed top-level in
   * #pro-think-tank while the owner waited in a thread).
   */
  ownerThreadOf?: (session: string) => Promise<DecisionSlackPlace | null>;
  /**
   * Whether a question the asker asks now may go to this owner conversation
   * (decision-routing.ts `belongsToTurn`). Omitted: always.
   */
  belongsToTurn?: (session: string, place: DecisionSlackPlace) => Promise<boolean>;
  /**
   * The owner thread an action the asker is held on is about: that of the
   * work item it is on (request-place.ts `actionPlace`). Null: placed as other
   * cards are.
   */
  actionPlaceOf?: (input: { asker: string; workItemId?: string; actingSince?: number }) => Promise<{ slackChannelId: string; threadTs: string } | null>;
  /**
   * A card went up (`posted`) or its decision reached an end state
   * (`settled`: resolved, defaulted, parked, expired, cancelled). The
   * owner-thread sentinel says so in the thread that waits on the asker.
   * Must not throw.
   */
  onCardEvent?: (decision: OwnerDecision, what: 'posted' | 'settled') => void;
  /**
   * An answered decision: hand an approved change to a recurring job run by
   * someone else to that agent (crewly#1137). Returns a line for the asker, or
   * null when nothing was handed off. Must not throw.
   */
  handOffChange?: (decision: OwnerDecision) => Promise<string | null>;
  /**
   * The language the owner writes in at a Slack place (their own messages
   * there, else their recent messages anywhere); null when unknown. Cards
   * from agents follow it (crewly#1367).
   */
  ownerLanguage?: (place: { slackChannelId?: string; threadTs?: string } | null) => Promise<DecisionLanguage | null>;
  now?: () => Date;
  logger?: ComponentLogger;
}

/** A decision the harness asks itself ({@link DecisionService.askSystem}). */
export interface SystemAskInput {
  /** Kind whose registered handler acts on the answer */
  kind: DecisionKind;
  system: DecisionSystemRef;
  /** Card header */
  title: string;
  /** One line */
  question: string;
  /** Extra mrkdwn sections under the question */
  body?: string[];
  /** `["Label", "Label — detail"]` or `[{label, detail?}]` */
  options: unknown[];
  /** Option label */
  default: string;
  deadline: Date;
  sensitive?: DecisionSensitiveKind;
}

/** What a Slack interaction did. */
export interface InteractionOutcome {
  handled: boolean;
  reason: string;
  decision?: OwnerDecision;
}

/** A Slack `block_actions` payload (the fields used). */
export interface BlockActionsPayload {
  type?: string;
  user?: { id?: string; name?: string; username?: string };
  actions?: Array<{ action_id?: string; value?: string; action_ts?: string }>;
  container?: { channel_id?: string; message_ts?: string; thread_ts?: string };
  channel?: { id?: string };
  message?: { ts?: string; thread_ts?: string };
}

/** A `reaction_added` event (the fields used). */
export interface ReactionEvent {
  user?: string;
  reaction?: string;
  item?: { type?: string; channel?: string; ts?: string };
}

/**
 * Acts on the outcome of a decision Crewly asked itself ({@link DecisionKind}).
 */
export interface DecisionKindHandler {
  /**
   * Called once when such a decision settles (resolved, defaulted at the
   * deadline, parked, cancelled or expired). Does the kind's work (e.g. lets a held
   * browser click through) and returns the note for the asking agent, which
   * replaces the generic `[DECISION]` note; null sends nothing.
   *
   * @param decision - The settled decision
   * @param fallback - The generic note the asker would get without a handler (null for none)
   * @returns Note for the asker, or null
   */
  onSettled(decision: OwnerDecision, fallback?: string | null): Promise<string | null>;
}

/** A question Crewly builds itself (no ask-owner contract parsing). */
export interface PrebuiltAsk {
  kind: DecisionKind;
  /** Agent the question is about — its bot posts the card and it gets the answer */
  asker: string;
  question: string;
  options: DecisionOption[];
  defaultKey: string;
  yesKey?: string;
  deadline: Date;
  sensitive?: DecisionSensitiveKind;
  browser?: OwnerDecision['browser'];
  /** The tool call an agent is waiting on (kind `tool_permission`) */
  permission?: OwnerDecision['permission'];
  gmail?: OwnerDecision['gmail'];
  /** The held reply the owner may post into the room (kind `private_share`) */
  privateShare?: OwnerDecision['privateShare'];
  /** The held message to another company's account (kind `shared_send`) */
  sharedSend?: OwnerDecision['sharedSend'];
  /** What the owner would grant (kind `app_collaborator`) */
  appCollaborator?: OwnerDecision['appCollaborator'];
  /** The template the owner would list (kind `app_template`) */
  appTemplate?: OwnerDecision['appTemplate'];
  /** The tier changes the owner would apply (kind `model_tier_change`) */
  tierChange?: OwnerDecision['tierChange'];
  /** Card header (default "Decision D-n") */
  title?: string;
  /** Extra mrkdwn sections under the question (e.g. the quoted context a question points back at) */
  body?: string[];
  /** Language the card is written in: its fixed lines follow it (default English) */
  ownerLanguage?: DecisionLanguage;
  /** Post the card here (a thread) instead of the agent's work destination */
  place?: OwnerDecision['place'];
  /** The Request open item it tracks */
  requestRef?: OwnerDecision['requestRef'];
  /** `backfill` when the open-items backfill carded an old reply */
  source?: DecisionSource;
  /** When the agent asked it (ISO) */
  askedAt?: string;
  /** Since when the agent has been acting without a longer pause (kind `browser_action`; epoch ms) */
  actingSince?: number;
}

/** Where a skipped question must not be asked again ({@link DecisionService.findSkipped}). */
export interface SkipScope {
  /** The Request the question was about */
  requestId?: string;
  /** The project ticket the question was about */
  ticket?: { projectPath: string; id: string };
  /** The asking agent (used only when there is no request / ticket) */
  asker?: string;
}

/** Filters of {@link DecisionService.skipAll}. */
export interface SkipAllInput {
  /** Only decisions created before this moment */
  olderThan?: Date;
  /** `backfill` = only cards the open-items backfill created; `all` (default) = every open card */
  source?: 'backfill' | 'all';
  /** Report what would be skipped without changing anything */
  dryRun?: boolean;
}

/** One row of {@link SkipAllResult}. */
export interface SkipAllRow {
  id: string;
  question: string;
  asker: string;
  createdAt: string;
  ticket?: string;
  source: DecisionSource;
  /** What skipping does to it: a real skip, or (sensitive / system / browser) its safe "no" option */
  outcome: 'skipped' | 'declined';
}

/** Result of {@link DecisionService.skipAll}. */
export interface SkipAllResult {
  dryRun: boolean;
  /** How many open decisions match */
  matched: number;
  /** Ids actually settled (empty on a dry run) */
  settled: string[];
  rows: SkipAllRow[];
}

/** Handlers per kind (process-wide: the browser side may start before the service). */
const KIND_HANDLERS = new Map<DecisionKind, DecisionKindHandler>();

/**
 * The scope keys of a decision for the skipped-question dedupe: its Request
 * and its ticket; the asking agent only when it has neither.
 *
 * @param s - Scope
 * @returns Keys
 */
export function skipScopeKeys(s: SkipScope): string[] {
  const keys: string[] = [];
  if (s.requestId) keys.push(`request:${s.requestId}`);
  if (s.ticket) keys.push(`ticket:${s.ticket.projectPath}#${s.ticket.id}`);
  if (keys.length === 0 && s.asker) keys.push(`agent:${s.asker}`);
  return keys;
}

/**
 * The dedupe scope of a stored decision.
 *
 * @param d - Decision
 * @returns Scope
 */
function scopeOf(d: Pick<OwnerDecision, 'requestRef' | 'ticket' | 'asker'>): SkipScope {
  return {
    ...(d.requestRef ? { requestId: d.requestRef.requestId } : {}),
    ...(d.ticket ? { ticket: { projectPath: d.ticket.projectPath, id: d.ticket.id } } : {}),
    asker: d.asker,
  };
}

/**
 * The Slack thread a decision's card is in (or will go to): `thread:<channel>:<ts>`.
 *
 * @param d - Decision
 * @returns Key, or null when it has no thread yet
 */
export function threadKeyOf(d: Pick<OwnerDecision, 'card' | 'place'>): string | null {
  if (d.card) return `thread:${d.card.slackChannelId}:${d.card.threadTs ?? d.card.messageTs}`;
  if (d.place?.slackChannelId && d.place.threadTs) return `thread:${d.place.slackChannelId}:${d.place.threadTs}`;
  return null;
}

/**
 * The topic keys of a decision: its Request, its ticket and its thread. Two
 * decisions from the same asker that share one are about the same thing.
 *
 * @param d - Decision (or an ask about to be stored)
 * @returns Keys
 */
export function topicKeys(d: Pick<OwnerDecision, 'requestRef' | 'ticket' | 'card' | 'place'>): string[] {
  const keys: string[] = [];
  if (d.requestRef) keys.push(`request:${d.requestRef.requestId}`);
  if (d.ticket) keys.push(`ticket:${d.ticket.projectPath}#${d.ticket.id}`);
  const thread = threadKeyOf(d);
  if (thread) keys.push(thread);
  return keys;
}

/**
 * Cards the harness may close for the owner (an answer elsewhere settles
 * them): plain ask-owner cards and question cards — never a sensitive,
 * system, browser or app card, which need their own explicit answer.
 *
 * @param d - Decision
 * @returns True when it may be closed as a duplicate
 */
function closableAsDuplicate(d: OwnerDecision): boolean {
  return !d.system && !d.sensitive && (!d.kind || d.kind === 'reply_question');
}

/**
 * Next local `hour`:00 strictly tomorrow.
 *
 * @param now - Clock
 * @param hour - Local hour
 * @returns Date
 */
function tomorrowAt(now: Date, hour: number): Date {
  const d = new Date(now.getTime());
  d.setDate(d.getDate() + 1);
  d.setHours(hour, 0, 0, 0);
  return d;
}

/** The fields of an inbound Slack message a thread reply needs. */
export type ThreadReplyMessage = Pick<SlackIncomingMessage, 'channelId' | 'threadTs' | 'ts' | 'text' | 'userId' | 'authorAgentSession'> &
  Partial<Pick<SlackIncomingMessage, 'files' | 'handoffTo'>>;

/**
 * What makes two calls the same thread reply (besides channel and ts).
 *
 * @param m - The message
 * @returns A fingerprint
 */
function threadReplyFingerprint(m: ThreadReplyMessage): string {
  return [m.userId ?? '', m.authorAgentSession ?? '', m.handoffTo ?? '', String(m.files?.length ?? 0), m.text ?? ''].join('\u0000');
}

/** How a dashboard answer is taken. */
export interface AnswerOptions {
  /**
   * Return as soon as the answer is stored; redraw the card, close sibling
   * cards, log the ticket and tell the asker afterwards. Telling a stopped
   * agent takes longer than an HTTP caller waits (the portal relay gave up
   * after 10 s). The stored decision carries {@link OwnerDecision.followUp}
   * until that work is done, and the tick finishes it after a restart.
   */
  background?: boolean;
}

/** Why a decision was withdrawn because its team moved to another machine. */
const MOVED_REASON = 'The team moved to another machine';

/**
 * Decision cards service.
 */
export class DecisionService {
  private static instance: DecisionService | null = null;

  private readonly deps: DecisionServiceDeps;
  private readonly logger: ComponentLogger;
  /**
   * Thread-reply runs by Slack message (`channel:ts`), so the decision
   * listener and the room router share one run per message
   * (specs/2026-10-03-one-responder-per-message.md §3).
   */
  private readonly threadReplyRuns = new Map<string, { text: string; run: Promise<InteractionOutcome> }>();
  private readonly now: () => Date;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  /**
   * When this process started ticking (epoch ms; set by the first tick). A
   * `wait` card whose asker was told about the deadline before that is never
   * reminded: after an upgrade, old cards must not all ping the owner at once.
   */
  private startedAt: number | null = null;
  /** Last time open cards were checked for what they track having closed (epoch ms) */
  private lastMootCheck = 0;
  /**
   * Follow-ups of answers taken with `background` that are still running in
   * this process, by decision id. The tick resumes a decision whose
   * {@link OwnerDecision.followUp} mark is `pending` or `notifying` and that
   * is NOT in here — one a restart interrupted.
   */
  private readonly followUps = new Map<string, Promise<void>>();
  /**
   * Answers being written right now whose follow-up this process is about to
   * start (id → how many). The store shows the `pending` mark before the
   * write returns, so without this a tick in that gap would start the
   * follow-up a second time.
   */
  private readonly reservedFollowUps = new Map<string, number>();
  /** Marked follow-ups running right now: one decision is never settled by two runs at once. */
  private readonly settling = new Set<string>();
  /** Follow-ups that threw in this process (id → error), so a resume can say it was not a restart. */
  private readonly failedFollowUps = new Map<string, string>();

  /**
   * @param deps - Collaborators
   */
  constructor(deps: DecisionServiceDeps) {
    this.deps = deps;
    this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('DecisionCards');
    this.now = deps.now ?? (() => new Date());
  }

  /** @returns The process-wide instance, or null before wiring */
  static getInstance(): DecisionService | null {
    return DecisionService.instance;
  }

  /** @param service - Instance to install (null clears) */
  static setInstance(service: DecisionService | null): void {
    DecisionService.instance = service;
  }

  /**
   * Register the handler of a decision kind.
   *
   * @param kind - Decision kind
   * @param handler - Handler (null removes it)
   */
  static registerKindHandler(kind: DecisionKind, handler: DecisionKindHandler | null): void {
    if (handler) KIND_HANDLERS.set(kind, handler);
    else KIND_HANDLERS.delete(kind);
  }

  /** Start the deadline / reminder tick. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), DECISION_CONSTANTS.TICK_MS);
    this.timer.unref?.();
    const once = setTimeout(() => void this.refreshStaleCards(), DECISION_CONSTANTS.STALE_CARD_REFRESH_DELAY_MS);
    once.unref?.();
  }

  /**
   * Redraw open cards drawn with an older layout revision, so cards posted
   * before a layout change (e.g. the Skip button) get the new controls.
   * Paced to stay under Slack's chat.update rate limit; never throws.
   *
   * @param gapMs - Pause between two redraws (tests pass 0)
   * @returns How many cards were redrawn
   */
  async refreshStaleCards(gapMs: number = DECISION_CONSTANTS.STALE_CARD_REFRESH_GAP_MS): Promise<number> {
    const slack = this.deps.slack();
    if (!slack || !slack.isConnected()) return 0;
    let refreshed = 0;
    try {
      const stale = await this.deps.store.list(
        (d) => d.status === 'open' && !!d.card && d.card.renderRev !== DECISION_CONSTANTS.CARD_RENDER_REV,
      );
      for (const d of stale) {
        if (!(await this.refreshCard(d))) continue;
        await this.deps.store.update(d.id, (cur) =>
          cur.card ? { card: { ...cur.card, renderRev: DECISION_CONSTANTS.CARD_RENDER_REV } } : null,
        );
        refreshed += 1;
        if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
      }
      if (refreshed > 0) this.logger.info('Redrew open decision cards with the current layout', { refreshed });
    } catch (err) {
      this.logger.warn('Could not redraw stale decision cards', { error: errText(err) });
    }
    return refreshed;
  }

  /** Stop the tick. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---------------------------------------------------------------------------
  // Asking
  // ---------------------------------------------------------------------------

  /**
   * Ask the owner. Validates the contract, stores the decision and posts the
   * card as the responsible agent's own bot.
   *
   * @param callerSession - Agent calling ask-owner (undefined = owner / dashboard)
   * @param input - The ask
   * @returns The stored decision (with `card`, or `postError` when Slack refused; retried on the tick)
   * @throws DecisionError(400) for a contract violation, other 4xx from ticket resolution
   */
  async ask(callerSession: string | undefined, input: AskOwnerInput): Promise<OwnerDecision> {
    let ask;
    try {
      ask = validateAskOwner(input, this.now());
    } catch (err) {
      if (err instanceof DecisionContractError) throw new DecisionError(400, err.message);
      throw err;
    }
    let asker = callerSession;
    let ticket: OwnerDecision['ticket'];
    let teamId: string | undefined;
    if (ask.ticketId && ask.project) {
      const ctx = await this.deps.resolveTicket(ask.project, ask.ticketId, callerSession);
      asker = ctx.asker;
      teamId = ctx.teamId;
      ticket = { projectId: ctx.projectId, projectPath: ctx.projectPath, projectName: ctx.projectName, id: ctx.id, title: ctx.title };
    }
    if (!asker) throw new DecisionError(400, 'Who is asking? Run ask-owner from an agent session, or name a --ticket.');
    // A held ticket's work may only be closed, never merged (crewly#1369).
    const held = await this.deps
      .holdRefusal?.({ text: [ask.question, ...(ask.details ?? []), ask.context?.link ?? '', ...ask.options.map((o) => `${o.label} ${o.detail ?? ''}`)].join('\n'), ...(ticket ? { context: ticket.title, ticketId: ticket.id } : {}) })
      .catch(() => null);
    if (held) throw new DecisionError(409, held);
    // The card speaks the owner's language (crewly#1367).
    const ownerLanguage = await this.ownerLanguageFor(asker, ticket);
    try {
      ask = fitAskToOwnerLanguage(ask, ownerLanguage);
    } catch (err) {
      if (err instanceof DecisionContractError) throw new DecisionError(400, err.message);
      throw err;
    }
    const skipped = await this.findSkipped({ ...(ticket ? { ticket: { projectPath: ticket.projectPath, id: ticket.id } } : {}), asker }, ask.question);
    if (skipped) throw this.alreadySkippedError(skipped);
    if (ticket && isYesNoOptions(ask.options)) {
      const since = this.now().getTime() - DECISION_CONSTANTS.EITHER_OR_WINDOW_MS;
      const recent = await this.deps.store.list(
        (d) =>
          d.ticket?.projectPath === ticket!.projectPath &&
          d.ticket.id === ticket!.id &&
          d.asker === asker &&
          Date.parse(d.createdAt) >= since &&
          d.status !== 'cancelled' &&
          isYesNoOptions(d.options) &&
          readsAsEitherOr(d.question, ask.question),
      );
      if (recent.length > 0) throw new DecisionError(400, eitherOrMessage(recent[0].id));
    }
    // A short question says nothing on its own phone screen: the ticket title goes in front of it.
    if (ticket) ask.question = withTicketContext(ask.question, stripInternalRefs(ticket.title).text);
    if (!teamId) teamId = await this.deps.teamOf(asker).catch(() => undefined);
    // The same question already waits on an open card of this asker, in the
    // same thread / ticket: that card stands — no second post.
    const thread = await this.previewThreadKey(asker, ticket);
    const same = await this.findOpenDuplicate(asker, ask.question, [...topicKeys({ ...(ticket ? { ticket } : {}) }), ...(thread ? [thread] : [])], (d) => !d.kind);
    if (same) {
      this.logger.info('Owner decision asked again while the same card is open — reusing it', { decisionId: same.id, asker });
      return { ...same, reused: true };
    }
    const pinned = ticket ? null : await this.placeAskedFor(asker, input.about, teamId);
    const workItemId = callerSession ? await this.deps.currentWorkItemId?.(callerSession).catch(() => undefined) : undefined;
    const askerName = await this.deps.displayName?.(asker).catch(() => undefined);

    const decision = await this.deps.store.create({
      question: ask.question,
      options: ask.options,
      defaultKey: ask.defaultKey,
      deadline: ask.deadline.toISOString(),
      ...(ask.sensitive ? { sensitive: ask.sensitive } : {}),
      ...(ask.context ? { context: ask.context } : {}),
      ...(ask.details ? { details: ask.details } : {}),
      ...(ask.merge ? { merge: true } : {}),
      ...(ownerLanguage ? { ownerLanguage } : {}),
      requestedBy: callerSession ?? 'owner',
      asker,
      ...(askerName ? { askerName } : {}),
      ...(ticket ? { ticket } : {}),
      ...(teamId ? { teamId } : {}),
      ...(workItemId ? { workItemId } : {}),
      ...(pinned ? { place: pinned } : {}),
      status: 'open',
    });
    this.audit(decision, 'decision.asked', callerSession ? { type: 'agent', id: callerSession } : { type: 'owner' });
    if (ticket && ask.ticketId && ask.project) {
      await this.deps
        .markTicketAsked({ ...ticket, asker, teamId }, ask.question, decision.id)
        .catch((err) => this.logger.warn('Could not mark the ticket as waiting on the owner', { decisionId: decision.id, error: errText(err) }));
    }
    this.logger.info('Owner decision asked', { decisionId: decision.id, asker, requestedBy: decision.requestedBy, ticket: ticket?.id, sensitive: decision.sensitive });
    // One open card per ticket: this one replaces the ticket's older open cards.
    if (ticket) {
      await this.cancelWhere(
        (d) => d.id !== decision.id && !d.kind && d.ticket?.projectPath === ticket!.projectPath && d.ticket.id === ticket!.id && this.olderThanSameReply(d, decision),
        `superseded by ${decision.id}`,
      ).catch((err) => this.logger.debug('Could not withdraw the ticket\'s older card', { error: errText(err) }));
    }
    // The same question Crewly already carded from the agent's reply
    // (specs/2026-10-01-reply-open-items.md §4): this ask replaces that card.
    await this.cancelWhere(
      (d) => d.kind === 'reply_question' && d.asker === asker && questionSimilarity(d.question, ask.question) >= OPEN_ITEMS_CONSTANTS.SAME_QUESTION_SIMILARITY,
      `superseded by ${decision.id}`,
    ).catch((err) => this.logger.debug('Could not withdraw the reply-question card', { error: errText(err) }));
    return this.postCard(decision);
  }

  /**
   * Ask the owner on the harness's own behalf (no agent): the card goes to
   * the owner's DM with this machine's orc bot, and the answer goes to the
   * kind's handler only — no agent is told or woken.
   *
   * @param input - The ask
   * @returns The stored decision (with `card`, or `postError`; retried on the tick)
   * @throws DecisionError(400) for bad options / default / deadline
   */
  async askSystem(input: SystemAskInput): Promise<OwnerDecision> {
    let options;
    let defaultKey;
    try {
      options = parseOptions(input.options);
      defaultKey = resolveDefault(input.default, options);
    } catch (err) {
      if (err instanceof DecisionContractError) throw new DecisionError(400, err.message);
      throw err;
    }
    if (input.deadline.getTime() <= this.now().getTime()) throw new DecisionError(400, 'deadline is in the past');
    const decision = await this.deps.store.create({
      kind: input.kind,
      question: input.question.replace(/\s+/g, ' ').trim().slice(0, DECISION_CONSTANTS.QUESTION_MAX_CHARS),
      options,
      defaultKey,
      deadline: input.deadline.toISOString(),
      ...(input.sensitive ? { sensitive: input.sensitive } : {}),
      requestedBy: 'crewly',
      asker: ORCHESTRATOR_SESSION_NAME,
      system: input.system,
      title: input.title,
      ...(input.body?.length ? { body: input.body } : {}),
      status: 'open',
    });
    this.logger.info('System decision asked', { decisionId: decision.id, kind: input.kind, key: input.system.key });
    this.audit(decision, 'decision.asked', { type: 'system', id: 'crewly' });
    return this.postCard(decision);
  }

  /**
   * Ask a question Crewly built itself (e.g. a held browser action). The card
   * goes where an ask-owner card without a ticket goes ({@link placeFor}); a
   * held action goes to the thread of the agent's current work item first.
   *
   * @param ask - The prebuilt question
   * @returns The stored decision (with `card`, or `postError`; retried on the tick)
   */
  async askPrebuilt(ask: PrebuiltAsk): Promise<OwnerDecision> {
    const skipped = await this.findSkipped({ ...(ask.requestRef ? { requestId: ask.requestRef.requestId } : {}), asker: ask.asker }, ask.question);
    if (skipped) throw this.alreadySkippedError(skipped);
    if (ask.kind === 'reply_question') {
      // A question the agent already has an open card for, here: no new card.
      const thread = ask.place ? threadKeyOf({ place: ask.place }) : await this.previewThreadKey(ask.asker, undefined);
      const keys = [...topicKeys({ ...(ask.requestRef ? { requestRef: ask.requestRef } : {}) }), ...(thread ? [thread] : [])];
      const same = await this.findOpenDuplicate(ask.asker, ask.question, keys, closableAsDuplicate);
      if (same) {
        this.logger.info('Question asked again while its card is open — reusing it', { decisionId: same.id, asker: ask.asker });
        return { ...same, reused: true };
      }
    }
    const teamId = await this.deps.teamOf(ask.asker).catch(() => undefined);
    const workItemId = await this.deps.currentWorkItemId?.(ask.asker).catch(() => undefined);
    const askerName = await this.deps.displayName?.(ask.asker).catch(() => undefined);
    // A held action belongs to the work in hand, not to whichever owner thread
    // the agent happens to owe an answer in.
    const place =
      ask.place ??
      (ask.kind === 'browser_action'
        ? await this.deps.actionPlaceOf?.({ asker: ask.asker, ...(workItemId ? { workItemId } : {}), ...(ask.actingSince !== undefined ? { actingSince: ask.actingSince } : {}) }).catch(() => null)
        : null);
    const decision = await this.deps.store.create({
      kind: ask.kind,
      question: ask.question,
      options: ask.options,
      defaultKey: ask.defaultKey,
      ...(ask.yesKey ? { yesKey: ask.yesKey } : {}),
      deadline: ask.deadline.toISOString(),
      ...(ask.sensitive ? { sensitive: ask.sensitive } : {}),
      ...(ask.browser ? { browser: ask.browser } : {}),
      ...(ask.permission ? { permission: ask.permission } : {}),
      ...(ask.gmail ? { gmail: ask.gmail } : {}),
      ...(ask.privateShare ? { privateShare: ask.privateShare } : {}),
      ...(ask.sharedSend ? { sharedSend: ask.sharedSend } : {}),
      ...(ask.appCollaborator ? { appCollaborator: ask.appCollaborator } : {}),
      ...(ask.appTemplate ? { appTemplate: ask.appTemplate } : {}),
      ...(ask.tierChange ? { tierChange: ask.tierChange } : {}),
      ...(ask.title ? { title: ask.title } : {}),
      ...(ask.body?.length ? { body: ask.body } : {}),
      ...(ask.ownerLanguage ? { ownerLanguage: ask.ownerLanguage } : {}),
      ...(place ? { place } : {}),
      ...(ask.requestRef ? { requestRef: ask.requestRef } : {}),
      ...(ask.source ? { source: ask.source } : {}),
      ...(ask.askedAt ? { askedAt: ask.askedAt } : {}),
      requestedBy: ask.asker,
      asker: ask.asker,
      ...(askerName ? { askerName } : {}),
      ...(teamId ? { teamId } : {}),
      ...(workItemId ? { workItemId } : {}),
      status: 'open',
    });
    this.logger.info('Owner decision asked by Crewly', { decisionId: decision.id, kind: ask.kind, asker: ask.asker });
    this.audit(decision, 'decision.asked', { type: 'agent', id: ask.asker });
    // One open question card per ticket: a newer question replaces the ticket's older open ones (a
    // reply's own sibling questions, made together, stay).
    const requestId = ask.requestRef?.requestId;
    if (ask.kind === 'reply_question' && requestId) {
      await this.cancelWhere(
        (d) => d.id !== decision.id && d.kind === 'reply_question' && d.requestRef?.requestId === requestId && d.asker === ask.asker && this.olderThanSameReply(d, decision),
        `superseded by ${decision.id}`,
      ).catch((err) => this.logger.debug('Could not withdraw the ticket\'s older question card', { error: errText(err) }));
    }
    return this.postCard(decision);
  }

  /**
   * Post a line in a decision's card thread (as the asker's bot).
   *
   * @param id - Decision id
   * @param text - mrkdwn text
   * @returns True when there was a card to reply to
   */
  async replyInThread(id: string, text: string): Promise<boolean> {
    const d = await this.deps.store.get(id);
    if (!d?.card) return false;
    await this.postInThread(d, text);
    return true;
  }

  /**
   * Mark an open decision as expired: what it asked about is gone. The card
   * says so, and the kind's handler tells the agent.
   *
   * @param id - Decision id
   * @returns The expired decision, or null when it was not pending
   */
  /**
   * Append a line to the activity log (crewly#881). Never throws: the log
   * never breaks the decision it describes.
   *
   * @param d - The decision as stored after the step
   * @param action - `decision.asked` / `.resolved` / `.skipped` / `.defaulted` / `.expired`
   * @param actor - Who did it
   * @param note - The answer in words, when there is one
   */
  private audit(d: OwnerDecision, action: string, actor: ActivityActor, note?: string): void {
    try {
      this.deps.recordActivity?.({
        actor,
        action,
        target: { type: 'decision', id: d.id, name: d.question.slice(0, DECISION_CONSTANTS.QUESTION_MAX_CHARS) },
        ...(d.requestRef?.requestId ? { requestId: d.requestRef.requestId } : {}),
        ...(d.workItemId ? { workItemId: d.workItemId } : {}),
        ...(note ? { note } : {}),
        after: {
          status: d.status,
          asker: d.asker,
          ...(d.kind ? { kind: d.kind } : {}),
          ...(d.teamId ? { teamId: d.teamId } : {}),
          ...(d.chosenKey ? { chosenKey: d.chosenKey } : {}),
          ...(d.answeredVia ? { answeredVia: d.answeredVia } : {}),
        },
      });
    } catch {
      // see above
    }
  }

  async expire(id: string): Promise<OwnerDecision | null> {
    const expired = await this.deps.store.update(id, (cur) =>
      PENDING_DECISION_STATUSES.has(cur.status) ? { status: 'expired', resolvedAt: this.now().toISOString(), remindAt: undefined } : null,
    );
    if (!expired) return null;
    await this.refreshCard(expired);
    if (expired.ticket) await this.logTicket(expired, `owner decision ${expired.id}: expired`, true);
    await this.notifyAsker(expired, null);
    this.logger.info('Owner decision expired', { decisionId: id });
    this.audit(expired, 'decision.expired', { type: 'system', via: 'deadline' });
    return expired;
  }

  /** Cards being posted now, by decision id. */
  private readonly posting = new Map<string, Promise<OwnerDecision>>();

  /**
   * Post (or re-try posting) the card of an open decision, once: Slack can
   * take ten seconds, and a tick in that time saw a decision without a card
   * and posted a second one. The owner pressed one of the two and the answer
   * was drawn on the other. Whoever asks meanwhile gets the same post.
   *
   * @param decision - Decision without a card
   * @returns The decision with `card` or `postError`
   */
  async postCard(decision: OwnerDecision): Promise<OwnerDecision> {
    const running = this.posting.get(decision.id);
    if (running) return running;
    const post = (async (): Promise<OwnerDecision> => {
      // The caller's copy may be older than a post that finished since.
      const current = await this.deps.store.get(decision.id);
      return current?.card ? current : this.sendCard(decision);
    })();
    this.posting.set(decision.id, post);
    try {
      return await post;
    } finally {
      this.posting.delete(decision.id);
    }
  }

  /** {@link postCard} without the check that it happens once. */
  private async sendCard(decision: OwnerDecision): Promise<OwnerDecision> {
    const slack = this.deps.slack();
    if (!slack || !slack.isConnected()) {
      return (await this.deps.store.update(decision.id, () => ({ postError: 'Slack is not connected' }))) ?? decision;
    }
    try {
      const identity = await this.deps.identityOf(decision.asker);
      const place = await this.placeFor(decision, identity, slack);
      const deadline = this.deadlineWhenPosted(decision);
      const blocks = renderOpenCard({ ...decision, deadline }, this.deps.instanceId(), this.now());
      const { ts, ownBot } = await this.send(slack, identity, {
        channelId: place.slackChannelId,
        text: cardFallbackText(decision),
        blocks,
        ...(place.threadTs ? { threadTs: place.threadTs } : {}),
      });
      const chat = await this.deps.chatPlaceOf?.({ slackChannelId: place.slackChannelId, ...(place.threadTs ? { threadTs: place.threadTs } : {}) }).catch(() => null);
      const updated = await this.deps.store.update(decision.id, () => ({
        card: {
          slackChannelId: place.slackChannelId,
          messageTs: ts,
          ...(place.threadTs ? { threadTs: place.threadTs } : {}),
          postedBy: ownBot ? decision.asker : 'crewly',
          ownBot,
          renderRev: DECISION_CONSTANTS.CARD_RENDER_REV,
        },
        ...(chat ? { chat } : {}),
        ...(place.teamId && !decision.teamId ? { teamId: place.teamId } : {}),
        ...(deadline !== decision.deadline ? { deadline } : {}),
        postError: undefined,
        postAttempts: undefined,
        postFailed: undefined,
      }));
      this.logger.info('Decision card posted', { decisionId: decision.id, channel: place.slackChannelId, threaded: !!place.threadTs, ownBot });
      this.emitCardEvent(updated ?? decision, 'posted');
      return updated ?? decision;
    } catch (err) {
      const msg = err instanceof DecisionError ? err.message : errText(err);
      // Attempts so far: a card stuck before this counter existed has a postError and no count.
      const attempts = (decision.postAttempts ?? (decision.postError ? 1 : 0)) + 1;
      const permanent = DECISION_CONSTANTS.POST_PERMANENT_ERRORS.some((code) => msg.includes(code));
      const giveUp = permanent && attempts >= DECISION_CONSTANTS.POST_PERMANENT_MAX_ATTEMPTS;
      if (giveUp) {
        this.logger.warn('Decision card abandoned: Slack refused it permanently (open on the dashboard, not retried)', {
          decisionId: decision.id,
          error: msg,
          attempts,
        });
      } else {
        this.logger.debug('Decision card not posted (retried with backoff)', { decisionId: decision.id, error: msg, attempts });
      }
      return (
        (await this.deps.store.update(decision.id, () => ({
          postError: msg,
          postAttempts: attempts,
          ...(giveUp ? { postFailed: true } : {}),
        }))) ?? decision
      );
    }
  }

  /**
   * How long a card whose post failed waits before the next try: doubles per
   * failed attempt from POST_RETRY_MS, capped at POST_RETRY_MAX_MS.
   *
   * @param d - Decision with a postError
   * @returns Milliseconds to wait since its last update
   */
  private postRetryWait(d: OwnerDecision): number {
    const attempts = Math.max(1, d.postAttempts ?? 1);
    return Math.min(DECISION_CONSTANTS.POST_RETRY_MS * 2 ** (attempts - 1), DECISION_CONSTANTS.POST_RETRY_MAX_MS);
  }

  /**
   * The deadline a card carries once it is actually posted. A card whose
   * earlier posts failed gets its original window again from now, so the
   * default is never applied to a question the owner has not seen in time
   * (D-665 could only be posted a day after its deadline).
   *
   * @param decision - Decision about to be posted
   * @returns ISO deadline to store and render
   */
  private deadlineWhenPosted(decision: OwnerDecision): string {
    if (!decision.postError) return decision.deadline;
    const window = Date.parse(decision.deadline) - Date.parse(decision.createdAt);
    const now = this.now().getTime();
    if (!(window > 0) || Date.parse(decision.deadline) - now >= window) return decision.deadline;
    return new Date(now + window).toISOString();
  }

  /**
   * Where the card goes — always the conversation the question belongs to:
   *
   * 1. the thread the question was asked in (`place`: reply questions), or
   *    the work's own thread for a held browser / desktop action;
   * 2. the owner thread the asker owes right now (the owner is waiting there);
   * 3. the ticket's thread, when it has one;
   * 4. the thread of the asker's current work;
   * 5. a new ticket thread (ticket asks);
   * 6. top-level in the team channel, only when there is no thread at all;
   * 7. the owner's DM, when the asker has no team channel (the orc).
   *
   * 2 and 4 are skipped when another agent's message started the turn and the
   * thread is not what it is about ({@link inHand}).
   *
   * The owner's conversation used to lose to the ticket thread: a ticket ask
   * landed in an old ticket thread while the owner waited elsewhere
   * (2026-10-08 card audit).
   */
  private async placeFor(decision: OwnerDecision, identity: DecisionPostIdentity, slack: DecisionSlackApi): Promise<DecisionSlackPlace> {
    if (decision.system) {
      const dm = await this.deps.ownerDmOf?.(identity);
      if (!dm) throw new DecisionError(409, "No Slack DM with the owner from this machine's orc bot");
      return { slackChannelId: dm };
    }
    const team = decision.teamId ? { teamId: decision.teamId } : {};
    if (decision.place?.slackChannelId) return { ...decision.place, ...team };
    const thread = await this.threadPlace(decision.asker, decision.ticket);
    if (thread) return { ...team, ...thread };
    if (decision.ticket) {
      const t = decision.ticket;
      const channel = decision.teamId ? await this.deps.teamChannelOf(decision.teamId) : null;
      if (!channel) throw new DecisionError(409, `No Slack team channel for ${t.id}'s team — link the team to Slack first`);
      const { ts } = await this.send(slack, identity, { channelId: channel, text: ticketThreadRootText(t) });
      const created = await this.deps.threads.set(t.projectPath, t.id, { slackChannelId: channel, threadTs: ts, ...(decision.teamId ? { teamId: decision.teamId } : {}) });
      return { slackChannelId: created.slackChannelId, threadTs: created.threadTs, teamId: created.teamId };
    }
    const { ownerThread, work } = await this.inHand(decision.asker);
    if (ownerThread) return { ...ownerThread, ...team };
    if (work) return work;
    const channel = decision.teamId ? await this.deps.teamChannelOf(decision.teamId) : null;
    if (channel) return { slackChannelId: channel, ...team };
    // No team channel (the orc has no team): ask in the owner's DM with the
    // asker's bot rather than never asking (D-665/D-733 waited for days).
    const dm = await this.deps.ownerDmOf?.(identity).catch(() => null);
    if (!dm) throw new DecisionError(409, `No Slack place to ask in: ${decision.asker} has no team channel, no owner DM and no Slack conversation in hand`);
    return { slackChannelId: dm, ...team };
  }

  /**
   * The existing thread a card of `asker` goes to (steps 2–4 of
   * {@link placeFor}), without creating anything.
   *
   * @param asker - Asking agent
   * @param ticket - The ticket asked about, if any
   * @returns The thread, or null when the card would start one / go top-level
   */
  private async threadPlace(asker: string, ticket: OwnerDecision['ticket'] | undefined): Promise<DecisionSlackPlace | null> {
    const { ownerThread, work } = await this.inHand(asker);
    if (ownerThread?.threadTs) return ownerThread;
    if (ticket) {
      const existing = await this.deps.threads.get(ticket.projectPath, ticket.id).catch(() => null);
      if (existing) return { slackChannelId: existing.slackChannelId, threadTs: existing.threadTs, ...(existing.teamId ? { teamId: existing.teamId } : {}) };
    }
    return work?.threadTs ? work : null;
  }

  /**
   * The owner conversations the asker has in hand (the one it owes, the one
   * of its work), without those this turn's question may not belong to
   * ({@link DecisionServiceDeps.belongsToTurn}).
   *
   * @param asker - Asking agent
   * @returns What may be used, and the first conversation left out
   */
  private async inHand(asker: string): Promise<{ ownerThread?: DecisionSlackPlace; work?: DecisionSlackPlace; other?: DecisionSlackPlace }> {
    const out: { ownerThread?: DecisionSlackPlace; work?: DecisionSlackPlace; other?: DecisionSlackPlace } = {};
    const found = {
      ownerThread: await this.deps.ownerThreadOf?.(asker).catch(() => null),
      work: await this.deps.workDestination?.(asker).catch(() => null),
    };
    for (const k of ['ownerThread', 'work'] as const) {
      const place = found[k];
      if (!place?.slackChannelId) continue;
      if ((await this.deps.belongsToTurn?.(asker, place).catch(() => true)) ?? true) out[k] = place;
      else out.other ??= place;
    }
    return out;
  }

  /**
   * Where the asker says its question belongs. A question that could be about
   * the owner conversation in hand or about a colleague's message is not
   * placed by guessing: the agent has to say which.
   *
   * @param asker - Asking agent
   * @param about - `thread` (the owner conversation in hand) or `other`
   * @param teamId - The asker's team
   * @returns The place to pin the card to, or null to place it as usual
   * @throws DecisionError(409) when it must be said, (400) for an unknown value or no conversation in hand
   */
  private async placeAskedFor(asker: string, about: unknown, teamId: string | undefined): Promise<OwnerDecision['place'] | null> {
    if (about !== undefined && about !== 'thread' && about !== 'other') throw new DecisionError(400, '--about must be "thread" or "other"');
    const { ownerThread, work, other } = await this.inHand(asker);
    if (about === 'thread') {
      const place = ownerThread ?? other ?? work;
      if (!place) throw new DecisionError(400, 'You have no conversation with the owner in hand. Leave --about out.');
      return { slackChannelId: place.slackChannelId, ...(place.threadTs ? { threadTs: place.threadTs } : {}) };
    }
    if (about === 'other') {
      const channel = teamId ? await this.deps.teamChannelOf(teamId) : null;
      return channel ? { slackChannelId: channel } : null;
    }
    if (!other || ownerThread) return null;
    throw new DecisionError(
      409,
      'Your latest message is from another agent, and you also have a conversation with the owner in another channel. Say which one this question is about: ' +
        '--about thread (what the owner asked there) or --about other (anything else; it goes to your own team channel).',
    );
  }

  /**
   * The owner's language where a new card of `asker` would go (its thread,
   * else the owner's recent messages). Null when unknown or not wired.
   *
   * @param asker - Asking agent
   * @param ticket - The ticket asked about, if any
   * @returns `zh` / `en`, or null
   */
  private async ownerLanguageFor(asker: string, ticket: OwnerDecision['ticket'] | undefined): Promise<DecisionLanguage | null> {
    if (!this.deps.ownerLanguage) return null;
    const place = await this.threadPlace(asker, ticket).catch(() => null);
    return this.deps.ownerLanguage(place ? { slackChannelId: place.slackChannelId, ...(place.threadTs ? { threadTs: place.threadTs } : {}) } : null).catch(() => null);
  }

  /**
   * The thread key a new card of `asker` would land in, for the duplicate check.
   *
   * @param asker - Asking agent
   * @param ticket - The ticket asked about, if any
   * @returns Key, or null
   */
  private async previewThreadKey(asker: string, ticket: OwnerDecision['ticket'] | undefined): Promise<string | null> {
    const place = await this.threadPlace(asker, ticket).catch(() => null);
    return place?.threadTs ? `thread:${place.slackChannelId}:${place.threadTs}` : null;
  }

  /**
   * An open card of `asker` that shares a topic key and asks a similar
   * question ({@link DECISION_CONSTANTS.SAME_OPEN_QUESTION_SIMILARITY}).
   *
   * @param asker - Asking agent
   * @param question - The new question
   * @param keys - Topic keys of the new ask ({@link topicKeys})
   * @param eligible - Which open cards may stand in for it
   * @returns The open card, or null
   */
  private async findOpenDuplicate(asker: string, question: string, keys: string[], eligible: (d: OwnerDecision) => boolean): Promise<OwnerDecision | null> {
    if (keys.length === 0 || !question.trim()) return null;
    const want = new Set(keys);
    const open = await this.deps.store.list(
      (d) =>
        d.status === 'open' &&
        d.asker === asker &&
        eligible(d) &&
        topicKeys(d).some((k) => want.has(k)) &&
        questionSimilarity(d.question, question) >= DECISION_CONSTANTS.SAME_OPEN_QUESTION_SIMILARITY,
    );
    return open.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] ?? null;
  }

  /**
   * The owner settled `d`: close every other open card of the same asker
   * that the same answer settles —
   *
   * - a similar question in the same thread / ticket / request
   *   ("✓ Closed — answered in D-7");
   * - when the owner answered in words in the thread: the asker's older
   *   question cards in that thread, which his message moved past
   *   ("✓ Closed — answered by your reply to D-7").
   *
   * Sensitive, system, browser and app cards are never closed this way.
   *
   * @param d - The settled decision
   * @returns Ids closed
   */
  private async closeSiblings(d: OwnerDecision): Promise<string[]> {
    if (!closableAsDuplicate(d)) return [];
    const keys = new Set(topicKeys(d));
    if (keys.size === 0) return [];
    const thread = threadKeyOf(d);
    // Only words: a voice note / file does not say which card it answers (they stay open).
    const words = d.status === 'resolved' && d.answeredVia === 'reply';
    const answeredAt = Date.parse(d.resolvedAt ?? d.updatedAt);
    const R = DECISION_CONSTANTS.CLOSED_REASONS;
    const reasons = new Map<string, string>();
    const open = await this.deps.store.list((x) => x.id !== d.id && PENDING_DECISION_STATUSES.has(x.status) && x.asker === d.asker && closableAsDuplicate(x));
    for (const x of open) {
      if (!topicKeys(x).some((k) => keys.has(k))) continue;
      if (questionSimilarity(x.question, d.question) >= DECISION_CONSTANTS.SAME_OPEN_QUESTION_SIMILARITY) {
        reasons.set(x.id, `${R.ANSWERED_IN_PREFIX}${d.id}`);
      } else if (words && x.kind === 'reply_question' && thread && threadKeyOf(x) === thread && Date.parse(x.createdAt) <= answeredAt) {
        reasons.set(x.id, `${R.ANSWERED_BY_REPLY_PREFIX}${d.id}`);
      }
    }
    const closed: string[] = [];
    for (const [id, reason] of reasons) {
      if ((await this.cancelWhere((x) => x.id === id, reason).catch(() => 0)) > 0) closed.push(id);
    }
    if (closed.length > 0) this.logger.info('Closed the open cards the same answer settles', { decisionId: d.id, closed });
    return closed;
  }

  /**
   * Send as the agent's own bot; when Slack refuses that bot (not in the
   * channel, revoked), fall back to the shared bot with the agent's name.
   */
  private async send(
    slack: DecisionSlackApi,
    identity: DecisionPostIdentity,
    message: Pick<SlackOutgoingMessage, 'channelId' | 'text' | 'blocks' | 'threadTs'>,
  ): Promise<{ ts: string; ownBot: boolean }> {
    const base: SlackOutgoingMessage = { ...message, skipChatV2Mirror: true };
    if (identity.botToken) {
      try {
        return { ts: await slack.sendMessage({ ...base, botToken: identity.botToken }), ownBot: true };
      } catch (err) {
        this.logger.debug("Agent's own bot could not post the decision card — using the shared bot", { channel: message.channelId, error: errText(err) });
      }
    }
    const { botToken: _drop, ...shared } = identity;
    return { ts: await slack.sendMessage({ ...base, ...shared }), ownBot: false };
  }

  // ---------------------------------------------------------------------------
  // Answers
  // ---------------------------------------------------------------------------

  /**
   * A Slack `block_actions` payload (Cloud relay, Socket Mode or the HTTP
   * endpoint). Ignores anything that is not one of this instance's cards.
   *
   * @param payload - Slack payload
   * @returns What happened
   */
  async handleInteraction(payload: BlockActionsPayload): Promise<InteractionOutcome> {
    const action = payload?.actions?.[0];
    if (!action?.action_id?.startsWith(DECISION_CONSTANTS.ACTION_PREFIX)) return { handled: false, reason: 'not a decision action' };
    const value = parseButtonValue(action.value);
    if (!value) return { handled: false, reason: 'unreadable button value' };
    const self = this.deps.instanceId();
    if (value.i && self && value.i !== self) return { handled: false, reason: `card belongs to instance ${value.i}` };
    const decision = await this.deps.store.get(value.d);
    if (!decision) return { handled: false, reason: `unknown decision ${value.d}` };
    const channel = payload.container?.channel_id ?? payload.channel?.id;
    const ts = payload.container?.message_ts ?? payload.message?.ts;
    if (!decision.card || decision.card.slackChannelId !== channel || decision.card.messageTs !== ts) {
      return { handled: false, reason: 'click is not on the stored card' };
    }
    // Cloud may already have swapped the buttons for "⏳ … received" through
    // the click's response_url; a click that is not applied redraws the card
    // as it really is, so it never stays on that line.
    const user = payload.user?.id ?? '';
    if (!user || !this.deps.isOwner(user)) {
      this.logger.info('Decision click by someone other than the owner — ignored', { decisionId: decision.id, user });
      await this.hintNoOwner(decision);
      return this.redrawRejected({ handled: false, reason: 'not the owner', decision });
    }
    if (decision.status !== 'open') return this.redrawRejected({ handled: false, reason: `already ${decision.status}`, decision });
    const choice: DecisionChoice =
      value.o === 'remind' ? { kind: 'remind' } : value.o === DECISION_CONSTANTS.SKIP_OPTION ? skipChoice(decision) : { kind: 'option', key: value.o };
    const out = await this.apply(decision, choice, 'button', user);
    return out.handled ? out : this.redrawRejected(out);
  }

  /**
   * On an install with no known Slack owner every answer is ignored, so say
   * why in the card's thread — once per card, however often it is used.
   *
   * @param decision - The card's decision
   */
  private async hintNoOwner(decision: OwnerDecision): Promise<void> {
    if (decision.status !== 'open' || !decision.card || this.deps.ownerConfigured?.() !== false) return;
    // Claimed in the store first, so two clicks at once post one line.
    const claimed = await this.deps.store
      .update(decision.id, (cur) => (cur.ownerHintAt ? null : { ownerHintAt: this.now().toISOString() }))
      .catch(() => null);
    if (claimed) await this.postInThread(claimed, DECISION_CONSTANTS.NO_OWNER_HINT);
  }

  /**
   * {@link hintNoOwner} for a reply written in a card's thread.
   *
   * @param message - The thread reply
   */
  private async hintNoOwnerInThread(message: ThreadReplyMessage): Promise<void> {
    if (this.deps.ownerConfigured?.() !== false) return;
    const [card] = await this.deps.store.list(
      (d) =>
        d.status === 'open' &&
        !!d.card &&
        d.card.slackChannelId === message.channelId &&
        (d.card.threadTs === message.threadTs || d.card.messageTs === message.threadTs),
    );
    if (card) await this.hintNoOwner(card);
  }

  /**
   * Redraw the card of a click that was not applied (its current state, by
   * channel + ts), then pass the outcome on.
   *
   * @param out - The rejected outcome
   * @returns The same outcome
   */
  private async redrawRejected(out: InteractionOutcome): Promise<InteractionOutcome> {
    if (!out.decision?.card) return out;
    const current = (await this.deps.store.get(out.decision.id).catch(() => null)) ?? out.decision;
    await this.refreshCard(current);
    return out;
  }

  /**
   * A reaction on a card: ✅ default/first, ❌ the "no" option, ⏰ remind,
   * 🚫 / ⏭️ skip.
   *
   * @param event - `reaction_added` event
   * @returns What happened
   */
  async handleReaction(event: ReactionEvent): Promise<InteractionOutcome> {
    const channel = event?.item?.channel;
    const ts = event?.item?.ts;
    if (!channel || !ts || !event.reaction) return { handled: false, reason: 'not a message reaction' };
    const decision = await this.deps.store.findByCard(channel, ts);
    if (!decision) return { handled: false, reason: 'not a decision card' };
    if (decision.status !== 'open') return { handled: false, reason: `already ${decision.status}`, decision };
    if (!event.user || !this.deps.isOwner(event.user)) {
      if (event.user) await this.hintNoOwner(decision);
      return { handled: false, reason: 'not the owner', decision };
    }
    const choice = choiceFromReaction(decision, event.reaction);
    if (!choice) return { handled: false, reason: `reaction :${event.reaction}: means nothing here`, decision };
    // A system decision takes only an unambiguous answer: ❌ = its "no" option.
    const name = event.reaction.replace(/::skin-tone-\d$/, '');
    const declining = [...DECISION_CONSTANTS.REACTION_REJECT, ...DECISION_CONSTANTS.REACTION_SKIP] as readonly string[];
    if (decision.system && !(declining.includes(name) && choice.kind === 'option' && choice.key === noOption(decision.options)?.key)) {
      return { handled: false, reason: 'system decisions take a button, an option name, ❌ or 🚫', decision };
    }
    return this.apply(decision, choice, 'reaction', event.user);
  }

  /**
   * An owner reply in a card's thread (channel or DM thread), posted after
   * the card. Text: the newest open card takes it; words that match no
   * option are passed to the asker verbatim. A voice note, audio or other
   * file with no text answers every open card in the thread "in thread"
   * (specs/2026-10-02-decision-card-thread-answers.md §1). Every such owner
   * message stamps `ownerRepliedAt` on the open cards there.
   *
   * One run per Slack message: a second call with the same message returns
   * the first run's outcome (the room router asks too — §3 of
   * specs/2026-10-03-one-responder-per-message.md).
   *
   * @param message - Inbound Slack message
   * @returns What happened
   */
  async handleThreadReply(message: ThreadReplyMessage): Promise<InteractionOutcome> {
    const key = `${message.channelId}:${message.ts}`;
    const text = threadReplyFingerprint(message);
    const seen = this.threadReplyRuns.get(key);
    if (seen && seen.text === text) return seen.run;
    const run = this.answerThreadReply(message);
    this.threadReplyRuns.delete(key);
    this.threadReplyRuns.set(key, { text, run });
    // A run that found no card has nothing to share: forget it, so the same
    // message is looked at afresh (and nothing was changed by it).
    void run.then(
      (out) => {
        if (!out.decision && this.threadReplyRuns.get(key)?.run === run) this.threadReplyRuns.delete(key);
      },
      () => this.threadReplyRuns.delete(key),
    );
    while (this.threadReplyRuns.size > ROOM_RESPONDER_CONSTANTS.DECISION_MEMO_MAX) {
      const oldest = this.threadReplyRuns.keys().next().value;
      if (oldest === undefined) break;
      this.threadReplyRuns.delete(oldest);
    }
    return run;
  }

  /**
   * The outcome of a thread reply for the room router: the run the decision
   * listener already started for this Slack message (the router's copy may
   * carry file references the bridge appended to its text), else a run of
   * its own. Shared, so a card is never answered twice
   * (specs/2026-10-03-one-responder-per-message.md §3).
   *
   * @param message - Inbound Slack message
   * @returns What happened
   */
  threadReplyOutcome(message: ThreadReplyMessage): Promise<InteractionOutcome> {
    const seen = this.threadReplyRuns.get(`${message.channelId}:${message.ts}`);
    return seen ? seen.run : this.handleThreadReply(message);
  }

  /** {@link handleThreadReply} without the shared-run memo. */
  private async answerThreadReply(message: ThreadReplyMessage): Promise<InteractionOutcome> {
    if (!message.threadTs || message.threadTs === message.ts) return { handled: false, reason: 'not a thread reply' };
    if (message.authorAgentSession) return { handled: false, reason: 'written by an agent' };
    // A hand-off copy routes work to an agent; it is not an answer.
    if (message.handoffTo) return { handled: false, reason: 'a hand-off copy' };
    if (!message.userId || !this.deps.isOwner(message.userId)) {
      if (message.userId) await this.hintNoOwnerInThread(message);
      return { handled: false, reason: 'not the owner' };
    }
    const candidates = await this.deps.store.list(
      (d) =>
        d.status === 'open' &&
        !!d.card &&
        d.card.slackChannelId === message.channelId &&
        (d.card.threadTs === message.threadTs || d.card.messageTs === message.threadTs) &&
        // Only what the owner said after the card went up answers it.
        slackTsAfter(message.ts, d.card.messageTs),
    );
    if (candidates.length === 0) return { handled: false, reason: 'no open card in this thread' };
    const at = this.now().toISOString();
    for (const c of candidates) {
      await this.deps.store.update(c.id, (cur) => (cur.status === 'open' ? { ownerRepliedAt: at } : null)).catch(() => null);
    }
    const decision = candidates[0];
    const files = answerFilesOf(message.files);
    const text = message.text ?? '';
    if (decision.system) {
      const choice = systemChoiceFromText(decision, text);
      if (!choice) return { handled: false, reason: 'not one of the options', decision };
      return this.apply(decision, choice, 'reply', message.userId);
    }
    if (text.replace(/<@[A-Z0-9]+>/g, '').trim()) {
      const choice = withOwnerWords(decision, choiceFromText(decision, text), text);
      if (!choice) return { handled: false, reason: 'empty reply', decision };
      // The owner asked back instead of choosing: the asker answers in the
      // thread and the card keeps waiting. Closing it here left the asker with
      // no card, a second card to post, and nothing that said it was still
      // waiting on the owner (2026-12-20, D-503 → D-506). Only a card an agent
      // asked with ask-owner: the other kinds have their own rules for words.
      if (!decision.kind && choice.kind === 'text' && isQuestionBack(decision, choice.text)) {
        this.logger.info('Owner asked back under a decision card; the card stays open', { decisionId: decision.id, asker: decision.asker });
        await this.tellAsker(decision, questionBackNote(decision, choice.text, files), { owner: true });
        return { handled: true, reason: 'the owner asked back; the card stays open', decision };
      }
      return this.apply(decision, choice, 'reply', message.userId, undefined, files);
    }
    if (files.length === 0) return { handled: false, reason: 'empty reply', decision };
    return this.applyThreadFiles(candidates, files, message.userId);
  }

  /**
   * A voice note / file with no text in a thread with open cards
   * (specs/2026-10-02-decision-card-thread-answers.md §1):
   *
   * - sensitive, system and browser cards are never settled by a file; their
   *   askers get the file as information;
   * - a voice note / audio / video answers the newest other card; any file
   *   answers the only other card when there is exactly one;
   * - an image or other file with several open cards settles nothing.
   *
   * Every asker whose card stays open is told what the owner posted, once.
   */
  private async applyThreadFiles(candidates: OwnerDecision[], files: DecisionAnswerFile[], user: string): Promise<InteractionOutcome> {
    const plain = candidates.filter((c) => !c.system && !isHeldAction(c) && !c.sensitive);
    const voice = files.some((f) => isAudioOrVideo({ name: f.name, mimetype: f.mimetype ?? '' }));
    const newest = [...plain].sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt) || idNumber(y.id) - idNumber(x.id))[0];
    const target = newest && (voice || plain.length === 1) ? newest : null;
    const notes = new Map<string, string[]>();
    let outcome: InteractionOutcome | null = null;
    if (target) {
      const transcript = files.map((f) => f.transcript).filter((t): t is string => !!t).join(' ');
      outcome = await this.apply(target, { kind: 'thread', files, ...(transcript ? { text: transcript } : {}) }, 'thread', user, notes);
    }
    const what = describeAnswerFiles(files);
    for (const c of candidates) {
      if (c.system || (target && c.id === target.id)) continue;
      // Closed by the same answer (a duplicate of the target): nothing left to say.
      if (target && (await this.deps.store.get(c.id))?.status === 'cancelled') continue;
      const why = c.sensitive
        ? `It needs the owner's explicit OK (${c.sensitive}), so it stays open — do not go ahead on this file alone.`
        : c.kind === 'browser_action'
          ? 'A held browser action needs a Let it / No, so it stays open.'
          : `It is not clear which open question it answers, so this card stays open. If it answers yours, act on it and withdraw the card: ask-owner --cancel ${c.id} --reason "answered in the thread".`;
      notes.set(c.asker, [...(notes.get(c.asker) ?? []), `[DECISION ${c.id}] The owner posted ${what} in the thread of your question "${c.question}".${filesLine(files)} ${why}`]);
    }
    for (const [asker, lines] of notes) {
      const d = candidates.find((c) => c.asker === asker && !c.system) ?? candidates[0];
      await this.tellAsker(d, lines.join('\n'), { owner: true });
    }
    if (outcome) return outcome;
    return { handled: false, reason: plain.length === 0 ? 'a file does not answer this card' : 'a file does not say which card it answers', decision: candidates[0] };
  }

  /**
   * The owner answered from the dashboard.
   *
   * @param id - Decision id
   * @param optionKey - Option key (or label / number)
   * @param via - How it arrived
   * @param opts - `background`: return once the answer is stored ({@link AnswerOptions})
   * @returns The resolved decision
   * @throws DecisionError(404/409/400)
   */
  async chooseFromDashboard(id: string, optionKey: string, via: 'dashboard' | 'voice' = 'dashboard', opts: AnswerOptions = {}): Promise<OwnerDecision> {
    const decision = await this.requirePending(id);
    const opt = decision.options.find((o) => o.key === optionKey) ?? decision.options.find((o) => o.label.toLowerCase() === String(optionKey).toLowerCase());
    if (!opt) throw new DecisionError(400, `"${optionKey}" is not an option of ${id} (${decision.options.map((o) => o.key).join(', ')})`);
    const out = await this.apply(decision, { kind: 'option', key: opt.key }, via, this.deps.ownerUserId?.() ?? undefined, undefined, [], opts);
    if (opts.background && !out.handled) throw new DecisionError(409, `Decision ${id} is already settled`);
    return out.decision ?? decision;
  }

  /**
   * The owner answered a card in their own words away from Slack (Drive mode,
   * specs/2026-10-08-drive-mode.md). Read exactly like a reply in the card's
   * thread: an option it names, a yes / no / skip / remind word, or else the
   * words themselves as the answer — the asker gets the full text either way.
   *
   * @param id - Decision id
   * @param text - What the owner said
   * @param via - How it arrived
   * @returns The settled (or snoozed) decision
   * @throws DecisionError(404/409/400) — 400 when the words settle nothing (e.g. a held browser action needs a yes or no)
   */
  async answerInWords(id: string, text: string, via: 'voice' | 'dashboard' = 'voice'): Promise<OwnerDecision> {
    const decision = await this.requirePending(id);
    const choice = decision.system ? systemChoiceFromText(decision, text) : withOwnerWords(decision, choiceFromText(decision, text), text);
    if (!choice) throw new DecisionError(400, `That does not answer ${id}: say one of ${decision.options.map((o) => o.label).join(', ')}`);
    const out = await this.apply(decision, choice, via, this.deps.ownerUserId?.() ?? undefined);
    if (!out.handled) throw new DecisionError(400, `That does not answer ${id} (${out.reason})`);
    return out.decision ?? decision;
  }

  /**
   * "Remind me tomorrow" from the dashboard.
   *
   * @param id - Decision id
   * @param opts - `background`: return once the snooze is stored ({@link AnswerOptions})
   * @returns The snoozed decision
   */
  async remindFromDashboard(id: string, opts: AnswerOptions = {}): Promise<OwnerDecision> {
    const decision = await this.requirePending(id);
    const out = await this.apply(decision, { kind: 'remind' }, 'dashboard', this.deps.ownerUserId?.() ?? undefined, undefined, [], opts);
    return out.decision ?? decision;
  }

  /**
   * "Skip" from the dashboard (sensitive / system cards: their safe "no").
   *
   * @param id - Decision id
   * @param opts - `background`: return once the skip is stored ({@link AnswerOptions})
   * @returns The settled decision
   * @throws DecisionError(404/409)
   */
  async skipFromDashboard(id: string, opts: AnswerOptions = {}): Promise<OwnerDecision> {
    const decision = await this.requirePending(id);
    const out = await this.apply(decision, skipChoice(decision), 'dashboard', this.deps.ownerUserId?.() ?? undefined, undefined, [], opts);
    if (opts.background && !out.handled) throw new DecisionError(409, `Decision ${id} is already settled`);
    return out.decision ?? decision;
  }

  /**
   * Skip every matching open decision at once ("clear the stale cards"):
   * each card is updated, each linked open item closed, and each asking
   * agent gets ONE note listing what it should drop. Sensitive / system /
   * browser cards get their safe "no" instead ({@link skipChoice}).
   *
   * @param input - Filters and dry-run
   * @returns What matched and what was settled
   */
  async skipAll(input: SkipAllInput = {}): Promise<SkipAllResult> {
    const before = input.olderThan?.getTime();
    const pending = await this.deps.store.list((d) => PENDING_DECISION_STATUSES.has(d.status) && (before === undefined || Date.parse(d.createdAt) < before));
    const rows: Array<{ d: OwnerDecision; row: SkipAllRow }> = [];
    for (const d of pending) {
      const source: DecisionSource = (await this.isBackfilled(d)) ? 'backfill' : 'live';
      if (input.source === 'backfill' && source !== 'backfill') continue;
      rows.push({
        d,
        row: {
          id: d.id,
          question: d.question,
          asker: d.asker,
          createdAt: d.createdAt,
          ...(d.ticket ? { ticket: d.ticket.id } : {}),
          source,
          outcome: skipChoice(d).kind === 'skip' ? 'skipped' : 'declined',
        },
      });
    }
    const result: SkipAllResult = { dryRun: input.dryRun === true, matched: rows.length, settled: [], rows: rows.map((r) => r.row) };
    if (input.dryRun) return result;
    const notes = new Map<string, string[]>();
    const owner = this.deps.ownerUserId?.() ?? undefined;
    for (const { d } of rows) {
      try {
        const out = await this.apply(d, skipChoice(d), 'bulk', owner, notes);
        if (out.handled) result.settled.push(d.id);
      } catch (err) {
        this.logger.warn('Bulk skip step failed', { decisionId: d.id, error: errText(err) });
      }
    }
    for (const [asker, lines] of notes) {
      const text =
        lines.length === 1
          ? lines[0]
          : `[DECISIONS] The owner cleared ${lines.length} old cards of yours. Drop each of these and don't ask again:\n${lines.map((l) => `- ${l}`).join('\n')}`;
      const ok = await this.deps.deliverToAgent(asker, text).catch(() => false);
      if (!ok) this.holdForAgent(asker, text, { what: 'bulk-skip note' });
    }
    this.logger.info('Owner decisions skipped in bulk', { matched: result.matched, settled: result.settled.length, source: input.source ?? 'all', olderThan: input.olderThan?.toISOString() });
    return result;
  }

  /**
   * A question the owner skipped in the same scope within
   * {@link DECISION_CONSTANTS.SKIP_DEDUPE_MS}: the agent must not ask it again.
   *
   * @param scope - Request / ticket (or the asker when it has neither)
   * @param question - The question about to be asked
   * @returns The skipped decision, or null
   */
  async findSkipped(scope: SkipScope, question: string): Promise<OwnerDecision | null> {
    const keys = new Set(skipScopeKeys(scope));
    if (keys.size === 0 || !question.trim()) return null;
    const since = this.now().getTime() - DECISION_CONSTANTS.SKIP_DEDUPE_MS;
    const skipped = await this.deps.store.list((d) => d.status === 'skipped' && Date.parse(d.resolvedAt ?? d.updatedAt) >= since);
    return (
      skipped.find(
        (d) =>
          skipScopeKeys(scopeOf(d)).some((k) => keys.has(k)) &&
          questionSimilarity(d.question, question) >= DECISION_CONSTANTS.SKIP_SAME_QUESTION_SIMILARITY,
      ) ?? null
    );
  }

  /** The refusal for a re-ask of a skipped question. */
  private alreadySkippedError(d: OwnerDecision): DecisionError {
    return new DecisionError(
      409,
      `The owner skipped this question (${d.id}, "${d.question}") — drop it, don't ask again.`,
    );
  }

  /**
   * Whether the open-items backfill created this card: `source` when set;
   * for older cards, a reply-question card made long after the agent asked.
   *
   * @param d - Decision
   * @returns True for a backfilled card
   */
  async isBackfilled(d: OwnerDecision): Promise<boolean> {
    if (d.source) return d.source === 'backfill';
    if (d.kind !== 'reply_question' || !d.requestRef) return false;
    const askedAt = d.askedAt ?? (await this.deps.openItemAskedAt?.(d.requestRef).catch(() => undefined));
    if (!askedAt) return false;
    return Date.parse(d.createdAt) - Date.parse(askedAt) >= DECISION_CONSTANTS.BACKFILL_CARD_MIN_LAG_MS;
  }

  /**
   * Whether a card was made long enough before another to be a different ask
   * (cards of one reply are made together and stay side by side).
   *
   * @param older - The earlier card
   * @param newer - The card just made
   * @returns True when the earlier one is older than the same-reply window
   */
  private olderThanSameReply(older: OwnerDecision, newer: OwnerDecision): boolean {
    return Date.parse(newer.createdAt) - Date.parse(older.createdAt) >= DECISION_CONSTANTS.SAME_REPLY_WINDOW_MS;
  }

  /**
   * Withdraw open decisions (the asker no longer needs an answer, or the
   * ticket's mark was cleared).
   *
   * @param filter - Which decisions
   * @param note - Why (ticket log)
   * @returns How many were withdrawn
   */
  async cancelWhere(filter: (d: OwnerDecision) => boolean, note?: string): Promise<number> {
    const open = await this.deps.store.list((d) => PENDING_DECISION_STATUSES.has(d.status) && filter(d));
    for (const d of open) {
      const done = await this.deps.store.update(d.id, (cur) =>
        PENDING_DECISION_STATUSES.has(cur.status)
          ? { status: 'cancelled', resolvedAt: this.now().toISOString(), remindAt: undefined, ...(note?.trim() ? { closedReason: note.trim() } : {}) }
          : null,
      );
      if (!done) continue;
      await this.refreshCard(done);
      if (done.kind) await this.notifyAsker(done, null);
      else this.emitCardEvent(done, 'settled');
      this.logger.info('Owner decision withdrawn', { decisionId: d.id, note });
    }
    return open.length;
  }

  /**
   * Follow an agent that moved to another team: the open questions it asked
   * count for its new team. A card about a team itself (a model tier change)
   * stays with that team.
   *
   * @param sessions - Names the agent is known by
   * @param fromTeamId - Old team
   * @param toTeamId - New team
   * @returns Ids of the decisions that changed
   */
  async reassignTeam(sessions: ReadonlySet<string>, fromTeamId: string, toTeamId: string): Promise<string[]> {
    const mine = (d: OwnerDecision): boolean =>
      PENDING_DECISION_STATUSES.has(d.status) && d.teamId === fromTeamId && sessions.has(d.asker) && !d.tierChange;
    const moved: string[] = [];
    for (const d of await this.deps.store.list(mine)) {
      const done = await this.deps.store.update(d.id, (cur) => (mine(cur) ? { teamId: toTeamId } : null));
      if (done) moved.push(done.id);
    }
    return moved;
  }

  /**
   * Withdraw the decisions of a team that moved to another machine, without
   * touching their Slack cards (the target keeps the live copy; team move,
   * crewly#1189).
   *
   * @param ids - Decision ids
   * @param reopen - True to bring them back (rollback)
   * @returns How many changed
   */
  async setMovedStatus(ids: readonly string[], reopen = false): Promise<number> {
    let changed = 0;
    for (const id of ids) {
      const done = await this.deps.store.update(id, (cur) => {
        if (reopen) return cur.status === 'cancelled' && cur.closedReason === MOVED_REASON ? { status: 'open', closedReason: undefined } : null;
        return PENDING_DECISION_STATUSES.has(cur.status) ? { status: 'cancelled', closedReason: MOVED_REASON } : null;
      });
      if (done) changed += 1;
    }
    return changed;
  }

  /**
   * Take over open decisions from a team that moved here (crewly#1189). Each
   * gets a new id; the Slack card reference is kept, so a tap on the existing
   * card resolves the copy. A decision whose card is already known is skipped.
   *
   * @param incoming - Decisions as the source had them
   * @returns How many were added
   */
  async importMoved(incoming: ReadonlyArray<Record<string, unknown>>): Promise<number> {
    const existing = await this.deps.store.list();
    const known = new Set(existing.filter((d) => d.card).map((d) => `${d.card!.slackChannelId}:${d.card!.messageTs}`));
    let added = 0;
    for (const raw of incoming) {
      const { id: _id, createdAt: _c, updatedAt: _u, ...draft } = raw as Record<string, unknown>;
      const card = (draft['card'] ?? null) as { slackChannelId?: string; messageTs?: string } | null;
      if (card?.slackChannelId && card.messageTs && known.has(`${card.slackChannelId}:${card.messageTs}`)) continue;
      await this.deps.store.create(draft as unknown as Omit<OwnerDecision, 'id' | 'createdAt' | 'updatedAt'>);
      added += 1;
    }
    return added;
  }

  /**
   * List decisions.
   *
   * @param which - `open` (open + parked) or `all`
   * @returns Decisions, newest first
   */
  async list(which: 'open' | 'all' = 'open'): Promise<OwnerDecision[]> {
    const all = await this.deps.store.list(which === 'open' ? (d) => PENDING_DECISION_STATUSES.has(d.status) : undefined);
    return Promise.all(all.slice(0, DECISION_CONSTANTS.MAX_LISTED).map((d) => this.withoutStaleInterruptedMark(d)));
  }

  /**
   * Every decision created at or after `sinceMs`, plus every one still
   * waiting (any age). Not capped like {@link list}: for counting
   * (Settings › Security). Settled decisions are kept 30 days.
   *
   * @param sinceMs - Lower bound (epoch ms)
   * @returns Decisions, newest first
   */
  listSince(sinceMs: number): Promise<OwnerDecision[]> {
    return this.deps.store.list((d) => PENDING_DECISION_STATUSES.has(d.status) || Date.parse(d.createdAt) >= sinceMs);
  }

  /**
   * One decision.
   *
   * @param id - Decision id
   * @returns Decision or null
   */
  async get(id: string): Promise<OwnerDecision | null> {
    const d = await this.deps.store.get(id);
    return d ? this.withoutStaleInterruptedMark(d) : null;
  }

  /**
   * Whether a decision carries an `interrupted` follow-up mark that is past
   * {@link DECISION_CONSTANTS.FOLLOW_UP_INTERRUPTED_KEEP_MS} (or has no
   * readable time): nobody acknowledged it, and it is not shown any more.
   *
   * @param d - Decision
   * @returns True when the mark is to be dropped
   */
  private interruptedMarkIsStale(d: OwnerDecision): boolean {
    if (d.followUp !== 'interrupted') return false;
    return !(Date.parse(d.followUpInterruptedAt ?? '') > this.now().getTime() - DECISION_CONSTANTS.FOLLOW_UP_INTERRUPTED_KEEP_MS);
  }

  /**
   * Drop a stale `interrupted` mark from the store and from the copy handed
   * back. Anything else comes back untouched.
   *
   * @param d - Decision as read
   * @returns The decision without a stale mark
   */
  private async withoutStaleInterruptedMark(d: OwnerDecision): Promise<OwnerDecision> {
    if (!this.interruptedMarkIsStale(d)) return d;
    const cleared = await this.deps.store
      .update(d.id, (cur) => (this.interruptedMarkIsStale(cur) ? { followUp: undefined, followUpInterruptedAt: undefined } : null))
      .catch(() => null);
    const out = { ...(cleared ?? d) };
    delete out.followUp;
    delete out.followUpInterruptedAt;
    return out;
  }

  /**
   * Drop every stale `interrupted` mark. Called on every tick, so marks the
   * owner never opens do not pile up.
   *
   * @returns How many were dropped
   */
  private async sweepInterruptedMarks(): Promise<number> {
    const stale = await this.deps.store.list((d) => this.interruptedMarkIsStale(d));
    for (const d of stale) await this.withoutStaleInterruptedMark(d);
    return stale.length;
  }

  /**
   * The owner saw that acting on their answer was interrupted: remove the
   * `interrupted` mark. Idempotent — a decision without the mark comes back
   * as it is. Never touches `pending` / `notifying`: that work is still due.
   *
   * @param id - Decision id
   * @returns The decision, without the mark
   * @throws DecisionError(404) when there is no such decision
   */
  async ackFollowUpInterrupted(id: string): Promise<OwnerDecision> {
    const cleared = await this.deps.store.update(id, (cur) => (cur.followUp === 'interrupted' ? { followUp: undefined, followUpInterruptedAt: undefined } : null));
    if (cleared) {
      this.logger.info('The owner acknowledged an interrupted answer', { decisionId: id });
      delete cleared.followUp;
      delete cleared.followUpInterruptedAt;
      return cleared;
    }
    const d = await this.get(id);
    if (!d) throw new DecisionError(404, `Decision ${id} not found`);
    return d;
  }

  private async requirePending(id: string): Promise<OwnerDecision> {
    const decision = await this.deps.store.get(id);
    if (!decision) throw new DecisionError(404, `Decision ${id} not found`);
    if (!PENDING_DECISION_STATUSES.has(decision.status)) throw new DecisionError(409, `Decision ${id} is already ${decision.status}`);
    return decision;
  }

  /**
   * Apply a choice: resolve (or snooze), update the card, log the ticket,
   * tell the asker, close the watchdog entry.
   */
  private async apply(
    decision: OwnerDecision,
    choice: DecisionChoice,
    via: DecisionAnswerVia,
    user: string | undefined,
    batchNotes?: Map<string, string[]>,
    files: DecisionAnswerFile[] = [],
    opts: AnswerOptions = {},
  ): Promise<InteractionOutcome> {
    const now = this.now();
    const background = opts.background === true;
    if (choice.kind === 'skip') return this.applySkip(decision, via, user, batchNotes, background);
    if (choice.kind === 'remind' && !canRemind(decision)) {
      return { handled: false, reason: 'remind is not offered on this card', decision };
    }
    if (choice.kind === 'text' && isHeldAction(decision)) {
      // A held click, email or reply is approved or not: words that are neither leave it open.
      return { handled: false, reason: 'reply is neither yes nor no', decision };
    }
    if (choice.kind === 'remind') {
      const remindAt = tomorrowAt(now, DECISION_CONSTANTS.REMIND_HOUR_LOCAL);
      const minDeadline = remindAt.getTime() + DECISION_CONSTANTS.REMIND_GRACE_MS;
      const updated = await this.deps.store.update(decision.id, (cur) =>
        PENDING_DECISION_STATUSES.has(cur.status)
          ? {
              status: 'open',
              remindAt: remindAt.toISOString(),
              deadline: new Date(Math.max(Date.parse(cur.deadline), minDeadline)).toISOString(),
              // A parked sensitive ask that is snoozed gets its re-ask cycle back.
              reaskedAt: cur.status === 'parked' ? undefined : cur.reaskedAt,
            }
          : null,
      );
      if (!updated) return { handled: false, reason: 'already settled', decision };
      const after = async (): Promise<void> => {
        await this.refreshCard(updated);
        if (updated.ticket) await this.logTicket(updated, `owner decision ${updated.id}: remind tomorrow (${via})`, false);
      };
      // A snooze has nothing to deliver: its card redraw is not marked for resume.
      if (background) this.inBackground(updated.id, after);
      else await after();
      this.logger.info('Owner decision snoozed to tomorrow', { decisionId: decision.id, via });
      return { handled: true, reason: 'snoozed', decision: updated };
    }

    const patch: Partial<OwnerDecision> =
      choice.kind === 'option'
        ? { status: 'resolved', chosenKey: choice.key, answerText: undefined, ...(choice.words ? { ownerWords: choice.words.slice(0, 2000) } : {}) }
        : choice.kind === 'thread'
          ? { status: 'resolved', chosenKey: undefined, answerText: choice.text?.slice(0, 2000), answerFiles: choice.files }
          : { status: 'resolved', chosenKey: undefined, answerText: choice.text.slice(0, 2000) };
    if (files.length > 0 && choice.kind !== 'thread') patch.answerFiles = files;
    // Reserved before the write: the tick must not take the mark for an interrupted answer.
    const release = background ? this.reserveFollowUp(decision.id) : undefined;
    let resolved: OwnerDecision | null;
    try {
      resolved = await this.deps.store.update(decision.id, (cur) =>
        PENDING_DECISION_STATUSES.has(cur.status)
          ? { ...patch, answeredVia: via, ...(user ? { answeredBy: user } : {}), resolvedAt: now.toISOString(), remindAt: undefined, ...(background ? { followUp: 'pending' as const } : {}) }
          : null,
      );
      if (resolved && background) {
        const settled = resolved;
        this.inBackground(settled.id, () => this.followUpSettled(settled));
      }
    } finally {
      release?.();
    }
    if (!resolved) return { handled: false, reason: 'already settled', decision };
    if (!background) await this.followUpSettled(resolved, batchNotes);
    return { handled: true, reason: 'resolved', decision: resolved };
  }

  /**
   * Everything that follows a stored answer or skip: redraw the card, close
   * sibling cards, log the ticket, hand a recurring change off, tell the
   * asker, close the watchdog entry. Reads only the stored decision, so the
   * tick can run it again for an answer a restart interrupted.
   *
   * With a {@link OwnerDecision.followUp} mark (an answer taken in the
   * background) the mark moves to `notifying` before the asker is told and is
   * cleared at the end.
   *
   * @param d - The settled decision (`resolved` or `skipped`)
   * @param batchNotes - Bulk skip: collect the asker's note instead of sending it
   * @param resumed - The mark this run resumes from, after a restart
   */
  private async followUpSettled(d: OwnerDecision, batchNotes?: Map<string, string[]>, resumed?: DecisionFollowUp): Promise<void> {
    if (d.followUp === undefined) return this.settle(d, batchNotes, resumed);
    // A marked answer is settled by one run: not while another run has it, and
    // not from a copy older than what the store holds now.
    if (this.settling.has(d.id)) return;
    this.settling.add(d.id);
    try {
      const stored = await this.deps.store.get(d.id);
      if (!stored || stored.followUp !== d.followUp) return;
      await this.settle(d, batchNotes, resumed);
    } finally {
      this.settling.delete(d.id);
    }
  }

  /**
   * The body of {@link followUpSettled}, for a run that holds the decision.
   *
   * @param d - The settled decision
   * @param batchNotes - Bulk skip: collect the asker's note instead of sending it
   * @param resumed - The mark this run resumes from
   */
  private async settle(d: OwnerDecision, batchNotes?: Map<string, string[]>, resumed?: DecisionFollowUp): Promise<void> {
    const via = d.answeredVia ?? 'dashboard';
    const user = d.answeredBy;
    const skipped = d.status === 'skipped';
    const marked = d.followUp !== undefined;
    let interrupted = false;
    await this.refreshCard(d);
    const siblings = await this.closeSiblings(d);
    const answer = skipped
      ? undefined
      : d.chosenKey
        ? optionLabel(d, d.chosenKey)
        : d.answeredVia === 'thread'
          ? `answered in the thread with ${describeAnswerFiles(d.answerFiles ?? [])}`
          : `“${d.answerText}”`;
    // A run that already reached `notifying` logged the ticket and handed the change off.
    const early = resumed !== 'notifying';
    if (d.ticket && early) await this.logTicket(d, skipped ? `owner decision ${d.id}: skipped by the owner (${via})` : `owner decision ${d.id}: ${answer} (${via})`, true);
    const handedOff = skipped || !early ? null : await this.deps.handOffChange?.(d).catch(() => null);
    // The claim: only the run that moves the mark from `pending` to
    // `notifying` goes on to act on the answer and tell the asker.
    if (marked && resumed !== 'notifying') {
      const won = await this.deps.store.update(d.id, (cur) => (cur.followUp === 'pending' ? { followUp: 'notifying' } : null));
      if (!won) {
        this.logger.warn('Another run already took this owner answer — this one stops here', { decisionId: d.id });
        return;
      }
    }
    await this.showOwnerAnswer(d);
    // A kind handler ACTS on the answer (sends the email, clicks the button):
    // it is never run a second time for an answer whose first run may have reached it.
    if (resumed === 'notifying' && d.kind && KIND_HANDLERS.has(d.kind)) {
      const failure = this.failedFollowUps.get(d.id);
      if (failure) {
        this.logger.error('Applying this owner answer failed part-way (no restart) — not applied again; the asker is told to check', { decisionId: d.id, kind: d.kind, asker: d.asker, error: failure });
      } else {
        this.logger.error('A restart interrupted this owner answer while it was being applied — not applied again; the asker is told to check', { decisionId: d.id, kind: d.kind, asker: d.asker });
      }
      // Nobody was told for sure: the asker checks what happened, and the owner sees it in the thread.
      this.emitCardEvent(d, 'settled');
      const what = skipped ? 'skipped this' : `answered ${answer}`;
      await this.tellAsker(d, `[DECISION ${d.id}] The owner ${what} — the answer is recorded, but applying it was interrupted and it was NOT applied again. Check whether it took effect; if it did not and it is still needed, ask again.`, { owner: true });
      await this.postInThread(d, DECISION_CONSTANTS.ANSWER_INTERRUPTED_HINT);
      interrupted = true;
    } else {
      const note = skipped ? `${this.skipNote(d)}${siblingsLine(siblings)}` : `${this.answerNote(d)}${siblingsLine(siblings)}${handedOff ? ` ${handedOff}` : ''}`;
      await this.notifyAsker(d, note, batchNotes, { owner: true });
    }
    this.closeWatchdog(d);
    // An interrupted answer keeps a mark the owner can see away from Slack
    // (GET /decisions/:id); nothing resumes it. Anything else is done: no mark.
    if (marked) {
      const done: Partial<OwnerDecision> = interrupted ? { followUp: 'interrupted', followUpInterruptedAt: this.now().toISOString() } : { followUp: undefined };
      await this.deps.store.update(d.id, (cur) => (cur.followUp && cur.followUp !== 'interrupted' ? done : null)).catch(() => null);
    }
    this.failedFollowUps.delete(d.id);
    if (resumed) {
      this.logger.info('Finished an owner answer a restart had interrupted', { decisionId: d.id, from: resumed });
      return;
    }
    if (skipped) {
      this.logger.info('Owner decision skipped', { decisionId: d.id, via });
      this.audit(d, 'decision.skipped', { type: 'owner', ...(user ? { id: user } : {}), via });
    } else {
      this.logger.info('Owner decision resolved', { decisionId: d.id, via, chosen: d.chosenKey ?? 'text' });
      this.audit(d, 'decision.resolved', { type: 'owner', ...(user ? { id: user } : {}), via }, answer);
    }
  }

  /**
   * Run a follow-up without making the caller wait: errors are logged, and
   * the run is tracked so the tick does not start it a second time.
   *
   * @param id - Decision id
   * @param run - The follow-up
   */
  private inBackground(id: string, run: () => Promise<void>): void {
    const p = Promise.resolve()
      .then(run)
      .catch((err) => {
        this.failedFollowUps.set(id, errText(err));
        this.logger.error('The follow-up of an owner answer failed — the tick retries it', { decisionId: id, error: errText(err) });
      })
      .finally(() => {
        if (this.followUps.get(id) === p) this.followUps.delete(id);
      });
    this.followUps.set(id, p);
  }

  /**
   * Say that an answer is being written whose follow-up this process will
   * start, so the tick leaves its mark alone meanwhile.
   *
   * @param id - Decision id
   * @returns Release: call once the follow-up is registered, or the write failed
   */
  private reserveFollowUp(id: string): () => void {
    this.reservedFollowUps.set(id, (this.reservedFollowUps.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.reservedFollowUps.get(id) ?? 1) - 1;
      if (left > 0) this.reservedFollowUps.set(id, left);
      else this.reservedFollowUps.delete(id);
    };
  }

  /**
   * Wait for the background follow-ups running now (shutdown, tests).
   *
   * @returns When they have all finished
   */
  async followUpsIdle(): Promise<void> {
    while (this.followUps.size > 0) await Promise.all([...this.followUps.values()]);
  }

  /**
   * Finish answers whose background follow-up never completed — the process
   * restarted, or the run threw. Called on every tick.
   *
   * @returns Ids finished
   */
  private async resumeFollowUps(): Promise<string[]> {
    const due = await this.deps.store.list((d) => (d.followUp === 'pending' || d.followUp === 'notifying') && !this.followUps.has(d.id) && !this.reservedFollowUps.has(d.id) && (d.status === 'resolved' || d.status === 'skipped'));
    const done: string[] = [];
    for (const d of due) {
      try {
        await this.followUpSettled(d, undefined, d.followUp);
        done.push(d.id);
      } catch (err) {
        this.failedFollowUps.set(d.id, errText(err));
        this.logger.warn('Could not finish an interrupted owner answer', { decisionId: d.id, error: errText(err) });
      }
    }
    return done;
  }

  /**
   * The owner skipped a card: settle it as `skipped`, show who skipped it,
   * close what it tracks, and tell the asker once to drop it.
   */
  private async applySkip(
    decision: OwnerDecision,
    via: DecisionAnswerVia,
    user: string | undefined,
    batchNotes?: Map<string, string[]>,
    background = false,
  ): Promise<InteractionOutcome> {
    const now = this.now();
    // Reserved before the write: the tick must not take the mark for an interrupted answer.
    const release = background ? this.reserveFollowUp(decision.id) : undefined;
    let skipped: OwnerDecision | null;
    try {
      skipped = await this.deps.store.update(decision.id, (cur) =>
        PENDING_DECISION_STATUSES.has(cur.status)
          ? {
              status: 'skipped',
              chosenKey: undefined,
              answerText: undefined,
              answeredVia: via,
              ...(user ? { answeredBy: user } : {}),
              resolvedAt: now.toISOString(),
              remindAt: undefined,
              ...(background ? { followUp: 'pending' as const } : {}),
            }
          : null,
      );
      if (skipped && background) {
        const settled = skipped;
        this.inBackground(settled.id, () => this.followUpSettled(settled));
      }
    } finally {
      release?.();
    }
    if (!skipped) return { handled: false, reason: 'already settled', decision };
    if (!background) await this.followUpSettled(skipped, batchNotes);
    return { handled: true, reason: 'skipped', decision: skipped };
  }

  /** The note the asker receives when the owner skipped its question. */
  private skipNote(d: OwnerDecision): string {
    return `[DECISION ${d.id}] The owner skipped this — drop it, don't ask again: "${d.question}"${d.ticket ? ` (ticket ${d.ticket.id})` : ''}.`;
  }

  /**
   * Show a picked option in the card's conversation, under the question it
   * answers. An answer typed or spoken there is already in it. Never stops the
   * answer from reaching the agent.
   *
   * @param d - The settled decision
   */
  private async showOwnerAnswer(d: OwnerDecision): Promise<void> {
    if (!this.deps.recordOwnerAnswer || !d.chat || !d.chosenKey || d.status !== 'resolved' || d.ownerWords) return;
    if (!d.answeredVia || !PICKED_BY_HAND.has(d.answeredVia)) return;
    const label = optionLabel(d, d.chosenKey);
    const suffix = OPEN_ITEMS_CONSTANTS.RECOMMENDED_SUFFIX;
    const picked = label.endsWith(suffix) ? label.slice(0, -suffix.length) : label;
    // The words on the portal's own buttons; anything longer reads as the card has it.
    const bare = d.ownerLanguage === 'zh' && !d.merge ? BARE_ZH[picked.trim().toLowerCase()] : undefined;
    const question = d.question.replace(/\s*\n\s*/g, ' ').trim();
    await this.deps
      .recordOwnerAnswer({ decisionId: d.id, chat: d.chat, asker: d.asker, text: `> ${question}\n\n${bare ?? localizeOptionLabel(picked, d.ownerLanguage, d.merge)}` })
      .catch((err: unknown) => this.logger.warn('The picked option could not be shown in the conversation', { decisionId: d.id, error: errText(err) }));
  }

  /** The note the asker receives when the owner answered. */
  private answerNote(d: OwnerDecision): string {
    const where = this.whereLine(d);
    const about = `for: "${d.question}"${d.ticket ? ` (ticket ${d.ticket.id})` : ''}`;
    const files = filesLine(d.answerFiles ?? []);
    if (d.chosenKey) {
      const words = d.ownerWords
        ? ` The owner's full message: "${d.ownerWords}" — do anything it asks beyond the choice, and answer any question in it.`
        : '';
      const alt = d.options.find((o) => o.key === d.chosenKey)?.question;
      if (alt) {
        return `[DECISION ${d.id}] The owner chose "${optionLabel(d, d.chosenKey)}" — of the alternatives you asked, they picked: "${alt}". Act on that one now; the other alternatives are not wanted.${words}${files}${where}`;
      }
      return `[DECISION ${d.id}] The owner chose "${optionLabel(d, d.chosenKey)}" ${about}. Act on it now.${words}${files}${where}`;
    }
    if (d.answeredVia === 'thread') {
      const what = describeAnswerFiles(d.answerFiles ?? []);
      const transcript = d.answerText ? ` Slack's transcript: "${d.answerText}".` : '';
      return (
        `[DECISION ${d.id}] The owner answered ${about} in the card's thread with ${what} (no text).${transcript}${files} ` +
        `Read it as their decision and act on it; if it is genuinely unclear, ask once more with ask-owner.${where}`
      );
    }
    return `[DECISION ${d.id}] The owner answered in words ${about}: "${d.answerText ?? ''}".${files} Read it as their decision and act on it. Anything else in it — an instruction, a question — is a task from the owner too: do it, and answer it in the card's thread. If the decision is genuinely unclear, ask once more with ask-owner.${where}`;
  }

  /**
   * Where the asker's follow-up belongs: a command naming the decision — the
   * harness finds the card's thread (specs/2026-10-02-harness-owned-routing.md §4).
   */
  private whereLine(d: OwnerDecision): string {
    if (!d.card) return '';
    return brand` To post an update for the owner, run: reply --decision ${d.id} "<your message>" — Crewly posts it in the card's thread.`;
  }

  // ---------------------------------------------------------------------------
  // Deadlines and reminders
  // ---------------------------------------------------------------------------

  /**
   * One pass: retry unposted cards, post due reminders, apply defaults at
   * the deadline, re-ask / park sensitive asks, prune old decisions.
   *
   * @returns Ids acted on
   */
  async tick(): Promise<string[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const acted: string[] = [];
    try {
      const now = this.now();
      if (this.startedAt === null) this.startedAt = now.getTime();
      const reminders: OwnerDecision[] = [];
      for (const d of await this.deps.store.list((x) => x.status === 'open')) {
        try {
          if (!d.card) {
            // A card Slack refused for good is not retried: it stays open on the dashboard.
            if (d.postFailed) continue;
            // A card Slack refused is retried with a growing wait, not every tick.
            if (d.postError && now.getTime() - Date.parse(d.updatedAt) < this.postRetryWait(d)) continue;
            if ((await this.postCard(d)).card) acted.push(d.id);
            continue;
          }
          if (d.remindAt && Date.parse(d.remindAt) <= now.getTime()) {
            await this.remindNow(d);
            acted.push(d.id);
            continue;
          }
          if (Date.parse(d.deadline) > now.getTime()) continue;
          if (d.defaultKey === DECISION_CONSTANTS.WAIT_DEFAULT && !d.sensitive) {
            const step = await this.waitStep(d, now);
            if (step === 'acted') acted.push(d.id);
            else if (step === 'remind') reminders.push(d);
            continue;
          }
          // A default that never lets anything through (a held browser
          // action's No, a declined Terms card) is applied even when sensitive.
          if (d.sensitive && !defaultIsSafe(d)) {
            if (await this.sensitiveStep(d, now)) acted.push(d.id);
          } else if (await this.applyDefault(d, now)) {
            acted.push(d.id);
          }
        } catch (err) {
          this.logger.warn('Decision tick step failed', { decisionId: d.id, error: errText(err) });
        }
      }
      acted.push(...(await this.postWaitReminders(reminders, now)));
      acted.push(...(await this.retryCardSync(now)));
      acted.push(...(await this.resumeFollowUps()));
      await this.sweepInterruptedMarks().catch(() => 0);
      acted.push(...(await this.withdrawMootCards(now)));
      await this.deps.store.prune().catch(() => 0);
    } finally {
      this.ticking = false;
    }
    return acted;
  }

  /**
   * Withdraw a card whose tracked item is already closed, silently: the
   * card says why, nothing is posted in the thread and the asker is not woken
   * (specs/2026-10-02-decision-card-thread-answers.md §3).
   *
   * @param d - Open decision about to post something to the owner
   * @returns True when it was withdrawn
   */
  private async withdrawIfMoot(d: OwnerDecision): Promise<boolean> {
    if (!this.deps.trackedClosed) return false;
    const reason = await this.deps.trackedClosed(d).catch(() => null);
    if (!reason) return false;
    const n = await this.cancelWhere((x) => x.id === d.id, reason);
    if (n === 0) return false;
    this.logger.info('Decision card withdrawn before posting: what it tracks is already closed', { decisionId: d.id, reason });
    // One short note, so a ticket closed by mistake is recoverable.
    await this.tellAsker(
      d,
      brand`[DECISION ${d.id}] Crewly closed your question "${d.question}" without asking the owner: ${reason}. Nothing was posted to the owner. If that is wrong and the work is still open, ask again with ask-owner.`,
    );
    return true;
  }

  /**
   * Redraw cards Slack refused to update (a closed decision must not keep
   * live buttons), at most every {@link DECISION_CONSTANTS.CARD_SYNC_RETRY_MS}.
   *
   * @param now - Clock
   * @returns Ids redrawn
   */
  private async retryCardSync(now: Date): Promise<string[]> {
    const due = await this.deps.store.list(
      (d) => d.cardSyncPending === true && !!d.card && now.getTime() - Date.parse(d.updatedAt) >= DECISION_CONSTANTS.CARD_SYNC_RETRY_MS,
    );
    const done: string[] = [];
    for (const d of due) {
      if (await this.refreshCard(d)) done.push(d.id);
    }
    if (done.length > 0) this.logger.info('Redrew decision cards Slack had refused to update', { decisionIds: done });
    return done;
  }

  /**
   * Withdraw open cards whose tracked item / ticket has closed meanwhile (the
   * owner answered in words, the ticket finished, the item expired) — the
   * card closes in Slack instead of dangling. Silent: nothing is posted to the
   * owner and the asker is not woken. At most every {@link DECISION_CONSTANTS.MOOT_CHECK_MS}.
   *
   * @param now - Clock
   * @returns Ids withdrawn
   */
  private async withdrawMootCards(now: Date): Promise<string[]> {
    if (!this.deps.trackedClosed || now.getTime() - this.lastMootCheck < DECISION_CONSTANTS.MOOT_CHECK_MS) return [];
    this.lastMootCheck = now.getTime();
    const open = await this.deps.store.list((d) => PENDING_DECISION_STATUSES.has(d.status) && !d.system && (!!d.requestRef || !!d.ticket));
    const done: string[] = [];
    for (const d of open) {
      const reason = await this.deps.trackedClosed(d).catch(() => null);
      if (!reason) continue;
      if ((await this.cancelWhere((x) => x.id === d.id, reason).catch(() => 0)) > 0) done.push(d.id);
    }
    if (done.length > 0) this.logger.info('Withdrew open cards whose question is already closed', { decisionIds: done });
    return done;
  }

  /** Post the "Remind me tomorrow" reminder in the card's thread. */
  private async remindNow(d: OwnerDecision): Promise<void> {
    if (await this.withdrawIfMoot(d)) return;
    const updated = await this.deps.store.update(d.id, (cur) => (cur.status === 'open' && cur.remindAt ? { remindAt: undefined } : null));
    if (!updated) return;
    const owner = this.deps.ownerUserId?.();
    await this.postInThread(updated, remindNowLine(updated, owner));
    await this.refreshCard(updated);
  }

  /**
   * A `wait` card past its deadline (specs/2026-10-02-decision-card-thread-answers.md §2):
   * first only the asker is told — nothing goes to the owner; later, once, a
   * reminder that says what to do, when the owner has not touched the thread.
   */
  private async waitStep(d: OwnerDecision, now: Date): Promise<'acted' | 'remind' | null> {
    if (!d.deadlineNoticeAt) {
      if (await this.withdrawIfMoot(d)) return 'acted';
      const updated = await this.deps.store.update(d.id, (cur) => (cur.status === 'open' && !cur.deadlineNoticeAt ? { deadlineNoticeAt: now.toISOString() } : null));
      if (!updated) return null;
      if (updated.ticket) await this.logTicket(updated, `owner decision ${updated.id}: no answer by the deadline — still waiting (nothing posted to the owner)`, false);
      // A question Crewly lifted out of a reply is bookkeeping: waking the
      // agent about it only makes it chase the owner (2026-10-16, Fern).
      if (updated.kind === 'reply_question') return 'acted';
      await this.tellAsker(
        updated,
        `[DECISION ${updated.id}] The deadline for "${updated.question}" passed with no answer. Nothing was posted to the owner. ` +
          `Keep this work parked until they answer. If it is already settled or no longer needed, withdraw it: ask-owner --cancel ${updated.id} --reason "<why>".${this.whereLine(updated)}`,
      );
      this.logger.info('Wait-default decision past its deadline — asker told, nothing posted', { decisionId: updated.id });
      return 'acted';
    }
    if (d.ownerRepliedAt) return null;
    // The owner had the deadline and one reminder (a lifted reply question
    // never gets one: the notice starts its clock) and said nothing: close it
    // so it stops sitting among live cards, and tell the asker (#1243).
    const quietSince = d.waitReminderAt ?? (d.kind === 'reply_question' ? d.deadlineNoticeAt : undefined);
    if (quietSince && now.getTime() >= Date.parse(quietSince) + DECISION_CONSTANTS.WAIT_EXPIRE_AFTER_REMINDER_MS) {
      const expired = await this.expire(d.id);
      if (!expired) return null;
      // Lifted reply question: the ticket log is enough. Telling the agent
      // "ask again if it still matters" woke Fern ~40h later to re-ask about
      // work it had already finished in another thread (2026-10-16).
      if (expired.kind === 'reply_question') return 'acted';
      await this.tellAsker(
        expired,
        `[DECISION ${expired.id}] "${expired.question}" timed out: the owner did not answer after the deadline and a reminder, so the card was closed as expired. ` +
          `Keep the work parked; if it still matters, ask again with ask-owner and say what is blocked.`,
      );
      return 'acted';
    }
    if (d.waitReminderAt) return null;
    // A question Crewly lifted out of a reply never nudges the owner: he
    // answers in the thread when he wants to. Only explicit ask-owner cards
    // get the one reminder (2026-10-08: "Still waiting on you: 你自己知道吗？").
    if (d.kind === 'reply_question') return null;
    if (this.startedAt !== null && Date.parse(d.deadlineNoticeAt) < this.startedAt) {
      // Noticed before this process started (e.g. before the upgrade that
      // added reminders): marked, never reminded — no burst on first boot.
      await this.deps.store.update(d.id, (cur) => (cur.status === 'open' && !cur.waitReminderAt ? { waitReminderAt: now.toISOString() } : null));
      this.logger.debug('Wait-default decision noticed before this start — no reminder', { decisionId: d.id });
      return null;
    }
    if (now.getTime() < Date.parse(d.deadlineNoticeAt) + DECISION_CONSTANTS.WAIT_REMINDER_DELAY_MS) return null;
    if (await this.withdrawIfMoot(d)) return 'acted';
    return 'remind';
  }

  /**
   * Post the due `wait` reminders: ONE per thread, listing that thread's open
   * questions; every listed card is marked as reminded.
   *
   * @param due - Cards due for their reminder (already checked)
   * @param now - Clock
   * @returns Ids reminded
   */
  private async postWaitReminders(due: OwnerDecision[], now: Date): Promise<string[]> {
    const byThread = new Map<string, OwnerDecision[]>();
    for (const d of due) {
      if (!d.card) continue;
      const key = `${d.card.slackChannelId}:${d.card.threadTs ?? d.card.messageTs}`;
      byThread.set(key, [...(byThread.get(key) ?? []), d]);
    }
    const reminded: string[] = [];
    for (const group of byThread.values()) {
      const marked: OwnerDecision[] = [];
      for (const d of group) {
        const updated = await this.deps.store.update(d.id, (cur) =>
          cur.status === 'open' && !cur.waitReminderAt && !cur.ownerRepliedAt ? { waitReminderAt: now.toISOString() } : null,
        );
        if (updated) marked.push(updated);
      }
      if (marked.length === 0) continue;
      marked.sort((x, y) => Date.parse(x.createdAt) - Date.parse(y.createdAt) || idNumber(x.id) - idNumber(y.id));
      await this.postInThread(marked[marked.length - 1], waitReminderLine(marked, this.deps.ownerUserId?.()));
      reminded.push(...marked.map((d) => d.id));
      this.logger.info('Wait-default decisions: one reminder posted for the thread', { decisionIds: marked.map((d) => d.id) });
    }
    return reminded;
  }

  /** Non-sensitive deadline with a real default: apply it and say who does what. */
  private async applyDefault(d: OwnerDecision, now: Date): Promise<boolean> {
    if (await this.withdrawIfMoot(d)) return true;
    const line = deadlineDefaultLine(d, now, await this.askerName(d));
    const resolved = await this.deps.store.update(d.id, (cur) =>
      cur.status === 'open' ? { status: 'defaulted', chosenKey: cur.defaultKey, answeredVia: 'deadline', resolvedAt: now.toISOString() } : null,
    );
    if (!resolved) return false;
    this.audit(resolved, 'decision.defaulted', { type: 'system', via: 'deadline' });
    await this.refreshCard(resolved);
    await this.postInThread(resolved, line);
    if (resolved.ticket) await this.logTicket(resolved, `owner decision ${resolved.id}: no answer — default "${defaultLabel(resolved)}" applied`, true);
    await this.notifyAsker(
      resolved,
      `[DECISION ${resolved.id}] No answer by the deadline for: "${resolved.question}"${resolved.ticket ? ` (ticket ${resolved.ticket.id})` : ''}. Going with the default: "${defaultLabel(resolved)}". Act on it now.${this.whereLine(resolved)}`,
    );
    this.closeWatchdog(resolved);
    this.logger.info('Owner decision defaulted at the deadline', { decisionId: resolved.id, chosen: resolved.chosenKey });
    return true;
  }

  /** Sensitive deadline: re-ask once after 24 h, then park. Never auto-applied. */
  private async sensitiveStep(d: OwnerDecision, now: Date): Promise<boolean> {
    if (!d.reaskedAt) {
      const due = Math.max(Date.parse(d.deadline), Date.parse(d.createdAt) + DECISION_CONSTANTS.SENSITIVE_REASK_AFTER_MS);
      if (now.getTime() < due) return false;
      if (await this.withdrawIfMoot(d)) return true;
      const updated = await this.deps.store.update(d.id, (cur) => (cur.status === 'open' && !cur.reaskedAt ? { reaskedAt: now.toISOString() } : null));
      if (!updated) return false;
      const owner = this.deps.ownerUserId?.();
      await this.postInThread(updated, sensitiveReaskLine(updated, owner));
      await this.refreshCard(updated);
      this.logger.info('Sensitive owner decision re-asked', { decisionId: d.id });
      return true;
    }
    if (now.getTime() < Date.parse(d.reaskedAt) + DECISION_CONSTANTS.SENSITIVE_PARK_AFTER_REASK_MS) return false;
    const parked = await this.deps.store.update(d.id, (cur) => (cur.status === 'open' ? { status: 'parked' } : null));
    if (!parked) return false;
    await this.refreshCard(parked);
    if (parked.ticket) await this.logTicket(parked, `owner decision ${parked.id}: no answer after a re-ask — parked (sensitive: ${parked.sensitive})`, false);
    await this.notifyAsker(
      parked,
      `[DECISION ${parked.id}] No answer to: "${parked.question}" even after a re-ask. It needs the owner's OK (${parked.sensitive}), so it is PARKED: do not do it. Move on to other work; you will get a [DECISION] message if the owner answers.`,
    );
    this.logger.info('Sensitive owner decision parked', { decisionId: d.id });
    return true;
  }

  // ---------------------------------------------------------------------------
  // Slack helpers
  // ---------------------------------------------------------------------------

  /** Re-render the card for the decision's current state (with the posting bot's token). */
  private async refreshCard(d: OwnerDecision): Promise<boolean> {
    if (!d.card) return false;
    const ok = await this.drawCard(d);
    // A failed redraw is retried on the tick (retryCardSync) until Slack takes it.
    await this.deps.store
      .update(d.id, (cur) => (ok ? (cur.cardSyncPending ? { cardSyncPending: undefined } : null) : cur.cardSyncPending ? null : { cardSyncPending: true }))
      .catch(() => null);
    return ok;
  }

  /** {@link refreshCard} without the retry bookkeeping. */
  private async drawCard(d: OwnerDecision): Promise<boolean> {
    const slack = this.deps.slack();
    if (!d.card || !slack) return false;
    const now = this.now();
    const pending = d.status === 'open';
    let ownerName: string | undefined;
    if (!pending && d.answeredBy) ownerName = await this.deps.userName?.(d.answeredBy).catch(() => undefined);
    const askerName = d.status === 'defaulted' ? await this.askerName(d) : undefined;
    const blocks = pending ? renderOpenCard(d, this.deps.instanceId(), now) : renderSettledCard(d, ownerName, now, askerName);
    const text = pending ? cardFallbackText(d) : `${cardFallbackText(d)} — ${settledLine(d, ownerName, now, askerName)}`;
    const token = d.card.ownBot ? (await this.deps.identityOf(d.card.postedBy).catch(() => ({}) as DecisionPostIdentity)).botToken : undefined;
    try {
      await slack.updateMessage(d.card.slackChannelId, d.card.messageTs, text, blocks, token);
      return true;
    } catch (err) {
      this.logger.warn('Could not update the decision card', { decisionId: d.id, error: errText(err) });
      return false;
    }
  }

  /** The asking agent's display name ("Owen"), when known. */
  private async askerName(d: OwnerDecision): Promise<string | undefined> {
    if (d.system) return undefined;
    const named = await this.deps.displayName?.(d.asker).catch(() => undefined);
    if (named) return named;
    const identity = await this.deps.identityOf(d.asker).catch(() => ({}) as DecisionPostIdentity);
    return identity.username && identity.username !== d.asker ? identity.username : undefined;
  }

  /** Post a line in the card's thread, as the asker. */
  private async postInThread(d: OwnerDecision, text: string): Promise<void> {
    const slack = this.deps.slack();
    if (!d.card || !slack || !slack.isConnected()) return;
    try {
      const identity = await this.deps.identityOf(d.asker);
      await this.send(slack, identity, { channelId: d.card.slackChannelId, text, threadTs: d.card.threadTs ?? d.card.messageTs });
    } catch (err) {
      this.logger.warn('Could not post in the decision thread', { decisionId: d.id, error: errText(err) });
    }
  }

  private async logTicket(d: OwnerDecision, line: string, settled: boolean): Promise<void> {
    if (!d.ticket) return;
    let clear = false;
    if (settled) {
      const others = await this.deps.store.list(
        (x) => x.id !== d.id && PENDING_DECISION_STATUSES.has(x.status) && x.ticket?.projectPath === d.ticket?.projectPath && x.ticket?.id === d.ticket?.id,
      );
      clear = others.length === 0;
    }
    await this.deps.logTicket(d.ticket, line, clear).catch((err) => this.logger.warn('Could not log the decision on the ticket', { decisionId: d.id, error: errText(err) }));
  }

  /**
   * Tell the asker how a decision settled: through its kind's handler when
   * it has one (which also acts on the answer), else with `fallback`.
   */
  private async notifyAsker(
    d: OwnerDecision,
    fallback: string | null,
    batchNotes?: Map<string, string[]>,
    opts: { owner?: boolean } = {},
  ): Promise<void> {
    if (!PENDING_DECISION_STATUSES.has(d.status) || d.status === 'parked') this.emitCardEvent(d, 'settled');
    const handler = d.kind ? KIND_HANDLERS.get(d.kind) : undefined;
    let text = fallback;
    if (handler) {
      try {
        text = await handler.onSettled(d, fallback);
      } catch (err) {
        this.logger.warn('Decision kind handler failed', { decisionId: d.id, kind: d.kind, error: errText(err) });
      }
    }
    if (!text) return;
    // Bulk skip: one note per agent, sent by the caller.
    if (batchNotes && !d.system) {
      batchNotes.set(d.asker, [...(batchNotes.get(d.asker) ?? []), text]);
      return;
    }
    await this.tellAsker(d, text, opts);
  }

  /**
   * Tell the asker. `owner`: the note carries the owner's answer — if the
   * asker is busy it waits at the front of its queue, not behind reminders
   * (2026-10-05, D-270 sat 7th for ~18 min); it is dropped there only as an
   * exact duplicate (same decision id).
   */
  private async tellAsker(d: OwnerDecision, text: string, opts: { owner?: boolean } = {}): Promise<void> {
    // A harness-owned decision is handled by its kind's handler; no agent is woken.
    if (d.system) return;
    const meta: QueueMessageMeta | null = opts.owner
      ? {
          owner: true,
          ref: `decision:${d.id}`,
          ...(d.card ? { where: { slackChannelId: d.card.slackChannelId, threadTs: d.card.threadTs ?? d.card.messageTs } } : {}),
        }
      : null;
    const deliver = (): Promise<boolean> => this.deps.deliverToAgent(d.asker, text).catch(() => false);
    const ok = meta ? await withQueueMeta(d.asker, text, meta, deliver) : await deliver();
    // A bare `reply` after this prompt follows the decision, not an unrelated
    // newer work item — recorded only once it was delivered.
    if (ok && (d.card || d.ticket)) AgentPromptReferenceService.getInstance().note(d.asker, { decisionId: d.id }, `[DECISION ${d.id}]`);
    if (!ok) {
      const hold = (): void => this.holdForAgent(d.asker, text, { what: 'decision', decisionId: d.id });
      if (meta) withQueueMeta(d.asker, text, meta, hold);
      else hold();
    }
    // The orchestrator asked on the owner's behalf for a ticket it does not own: tell it too.
    if (d.requestedBy !== d.asker && isOrchestratorSender(d.requestedBy) && !isOrchestratorSender(d.asker)) {
      await this.deps.deliverToAgent(d.requestedBy, text).catch(() => false);
    }
  }

  /**
   * An answer the asking agent could not take now is kept on its queue, not
   * only logged: the owner answered, and the agent must hear it when it is
   * back (2026-10-01, D-43: "Could not deliver the decision to the asking
   * agent", never retried — crewly#1015 §9).
   *
   * @param session - The asking agent
   * @param text - What it must be told
   * @param ctx - For the log
   */
  private holdForAgent(session: string, text: string, ctx: { what: string; decisionId?: string }): void {
    let queued = false;
    try {
      queued = this.deps.queueForAgent?.(session, text) === true;
    } catch (err) {
      this.logger.warn('Could not queue the undelivered note for the asking agent', { ...ctx, asker: session, error: errText(err) });
    }
    if (queued) {
      this.logger.warn('Could not deliver to the asking agent now — queued for when it is back', { ...ctx, asker: session });
    } else {
      this.logger.error('Could not deliver to the asking agent, and it could not be queued', { ...ctx, asker: session });
    }
  }

  /** Tell the owner-thread sentinel about a card change (best-effort). */
  private emitCardEvent(d: OwnerDecision, what: 'posted' | 'settled'): void {
    try {
      this.deps.onCardEvent?.(d, what);
    } catch (err) {
      this.logger.debug('Card event listener threw', { decisionId: d.id, error: errText(err) });
    }
  }

  private closeWatchdog(d: OwnerDecision): void {
    if (!d.card || !this.deps.closeWatchdog) return;
    try {
      this.deps.closeWatchdog(d.asker, d.card.slackChannelId, d.card.threadTs ?? d.card.messageTs);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * A system decision's thread reply: an option (label, key, number) or a
 * "no" word for its "no" option. Yes-words are ambiguous (two ways to agree)
 * and free text is not an answer.
 *
 * @param d - Decision
 * @param text - Owner's reply
 * @returns Choice, or null
 */
/**
 * An option chosen in more words than the option itself keeps the owner's
 * whole reply, so the asker sees everything they wrote.
 *
 * @param d - The decision
 * @param choice - What the reply chose
 * @param text - The reply
 * @returns The choice, with `words` when the reply said more than the option
 */
function withOwnerWords(d: OwnerDecision, choice: DecisionChoice | null, text: string): DecisionChoice | null {
  if (!choice || choice.kind !== 'option') return choice;
  const clean = text.replace(/<@[A-Z0-9]+>/g, '').replace(/\s+/g, ' ').trim();
  const bare = (s: string) => s.toLowerCase().replace(/[\s.。!！,，~～]+/gu, '');
  const label = d.options.find((o) => o.key === choice.key)?.label ?? choice.key;
  const plain = [label, choice.key, ...(DECISION_CONSTANTS.YES_WORDS as readonly string[]), ...(DECISION_CONSTANTS.NO_WORDS as readonly string[])].map(bare);
  return plain.includes(bare(clean)) ? choice : { ...choice, words: clean };
}

/**
 * What the asker is told when the owner asked back under its card.
 *
 * @param d - The open decision
 * @param text - The owner's question
 * @param files - Files posted with it
 * @returns The note
 */
function questionBackNote(d: OwnerDecision, text: string, files: DecisionAnswerFile[]): string {
  return (
    `[DECISION ${d.id}] The owner replied under your question "${d.question}" with a question of their own: "${text}".${filesLine(files)} ` +
    `That is not a choice, so the card stays open and you are still waiting on the owner. Answer it now in the card's thread (reply --decision ${d.id} "<your answer>"), in a few plain sentences, then stop: ` +
    'do not start the work, and do not post a new card. ' +
    `If the reply does state their decision clearly, act on it and withdraw the card: ask-owner --cancel ${d.id} --reason "answered in the thread".`
  );
}

function systemChoiceFromText(d: OwnerDecision, text: string): DecisionChoice | null {
  const clean = text.replace(/<@[A-Z0-9]+>/g, '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const opt = matchOption(clean, d.options);
  if (opt) return { kind: 'option', key: opt.key };
  const norm = clean.toLowerCase().replace(/[\s.。!！,，]+$/u, '');
  if ((DECISION_CONSTANTS.NO_WORDS as readonly string[]).includes(norm) || isSkipWord(norm)) {
    const no = noOption(d.options);
    if (no) return { kind: 'option', key: no.key };
  }
  return null;
}

/**
 * The line telling the asker which of its other cards the answer closed.
 *
 * @param ids - Closed decision ids
 * @returns Text starting with a space, or '' for none
 */
function siblingsLine(ids: readonly string[]): string {
  if (ids.length === 0) return '';
  return brand` Crewly closed your other open card${ids.length === 1 ? '' : 's'} on this (${ids.join(', ')}): this answer covers ${ids.length === 1 ? 'it' : 'them'} — don't ask again.`;
}

/**
 * The number of a `D-<n>` id (0 when unreadable), for ordering.
 *
 * @param id - Decision id
 * @returns n
 */
function idNumber(id: string): number {
  return Number(/(\d+)$/.exec(id)?.[1] ?? 0);
}

/**
 * The files line of an answer note: name, type and link of each file, and how
 * to hear a voice note that came without a transcript.
 *
 * @param files - Answer files
 * @returns Text starting with a space, or '' for none
 */
function filesLine(files: readonly DecisionAnswerFile[]): string {
  if (files.length === 0) return '';
  const list = files.map((f) => `${f.name}${f.mimetype ? ` (${f.mimetype})` : ''}${f.permalink ? ` ${f.permalink}` : ''}`).join('; ');
  const unheard = files.some((f) => !f.transcript && /^(audio|video)\//.test(f.mimetype ?? ''));
  const hint = unheard
    ? ' If you have not heard it yet, transcribe it with the transcribe-audio skill (the file reached you with the owner\'s message, or fetch it from the link).'
    : '';
  return ` Files: ${list}.${hint}`;
}

/**
 * Message of an unknown error.
 *
 * @param err - Thrown value
 * @returns Text
 */
function errText(err: unknown): string {
  if (err && typeof err === 'object') {
    const data = (err as { data?: { error?: string } }).data;
    if (typeof data?.error === 'string') return data.error;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Re-exported for the deadline line in the dashboard/API. */
export { formatWhen };
