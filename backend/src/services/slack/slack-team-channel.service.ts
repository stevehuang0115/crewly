/**
 * Slack Team Channel Service
 *
 * Makes a Crewly team a first-class Slack participant: one Slack channel per
 * team, backed by one chat-v2 huddle whose roster is the team's members.
 *
 *   Slack #team-alpha  ──inbound──▶  chat-v2 huddle  ──dispatcher──▶ every member
 *          ▲                                                           (@'d must reply)
 *          └──outbound, posted as the agent (username/icon)──  reply-channel
 *
 * Responsibilities:
 *  - Mapping store (`~/.crewly/slack-team-channels.json`): create/link/unlink.
 *  - Lifecycle sync via `StorageService.onStorageEvent`: newly created team →
 *    channel + huddle + welcome (existing teams are opted in from Settings);
 *    member change → roster; archive/delete → archive both.
 *  - Inbound routing for mapped channels (called by the orchestrator bridge):
 *    persist into the huddle with Slack thread correlation, resolve `@name`
 *    mentions, dispatch, answer typos with "did you mean".
 *  - Outbound mirror: agent messages recorded in a mapped huddle are posted to
 *    the Slack thread under the agent's own name and icon.
 *
 * Nothing here is orchestrator-specific — the orchestrator keeps handling DMs
 * and unmapped channels exactly as before.
 *
 * @module services/slack/slack-team-channel.service
 */

import { brand, brandText } from '../../../../config/brand.js';
import { isDecisionOwner } from '../decisions/decision.wiring.js';
import { isRecentSlackTs } from './slack-owner.util.js';
import { isSessionPaused, pausedTeamOfSession } from '../team/team-pause.registry.js';
import { pausedSlackNotice, pausedThreadNotices } from '../team/team-pause-notice.js';
import { notePerson } from '../people/people-directory.service.js';
import { getSlackUserNames, isRawSlackUserId } from './slack-user-names.service.js';
import { dedicatedDecisionFor } from '../people/dedicated-agent.js';
import { getTicketIntakeService } from '../v3/ticket-intake.service.js';
import { intakeWithin, slackIntakeMessage, ticketOfOutcome, markAndLinkTicket, linkLateTicket, isOwnerChatMessage } from '../v3/ticket-channel-hooks.js';
import type { Request } from '../../types/v2/request.types.js';
import { CREWLY_CONSTANTS, RUNTIME_FALLBACK_CONSTANTS } from '../../constants.js';
import { isInterim, isFailedPlaceholderText, isHoldingPlaceholderText } from './slack-typing-placeholder.service.js';
import { isOwnerAuthored, deliveredSessions, type SlackAutoWorkingService } from './slack-auto-working.service.js';
import { resolveMemberSessionName } from '../../utils/member-session-name.utils.js';
import { isTeamLead } from '../../utils/team.utils.js';
import { resolveHuddleLeader } from '../chat-v2/huddle-leader.js';
import * as path from 'path';
import { promises as fs } from 'fs';
import type { Team, TeamMember } from '../../types/index.js';
import type {
  SlackIncomingMessage,
  SlackRoomDelivery,
  SlackRoomPresence,
  SlackOutgoingMessage,
  SlackTeamChannelMapping,
  SlackTeamChannelsFile,
  SlackChannelInfo,
  SlackContextMessage,
  SlackThreadContext,
} from '../../types/slack.types.js';
import type { SlackConfig } from '../../types/slack.types.js';
import type { ChatMessageDTO } from '../chat-v2/types.js';
import { describeSlackError } from './slack.service.js';
import type { ChatV2Service } from '../chat-v2/chat-v2.service.js';
import {
  isSilentByDefault,
  type ChatV2DispatcherService,
  type DispatchMessageResult,
  type HuddleRoomState,
  type OneResponderOptions,
  type PeopleAddressing,
} from '../chat-v2/chat-v2.dispatcher.service.js';
import { ALSO_IN_CHANNEL_METADATA_KEY, ROOM_RESPONDER_CONSTANTS } from '../../constants.js';
import { usageLimitOf } from '../runtime-fallback/usage-limit-state.js';
import { approvalCardNote } from '../autorun/autorun.wiring.js';
import { isDriveModeRow } from '../drive/drive-row.utils.js';
import {
  buildRoomAgentDirectory,
  findPriorRoomAnswer,
  ownAppCommentAnswer,
  lastOwnerMessageAt,
  threadOwnerFromSlack,
  type PriorRoomAnswer,
  type SlackThreadOwner,
} from './room-responder.js';
import type { StorageEvent } from '../core/storage.service.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { atomicWriteJson, safeReadJson } from '../../utils/file-io.utils.js';
import { getOwnerMessageWatchdog, type OwnerMessageTrackInput } from '../messaging/owner-message-watchdog.service.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { warnUnlessOfflineRepeat } from '../core/network-status.service.js';
import { getSlackDirectoryService } from './slack-directory.service.js';
import { SLACK_TEAM_CHANNEL_CONSTANTS, OWNER_EVIDENCE_METADATA, SLACK_THREAD_KEY_CONSTANTS, SLACK_THREAD_CONTEXT_CONSTANTS, SLACK_MESSAGE_DISPLAY_CONSTANTS } from '../../constants.js';
import { parseSlackThreadKey } from './slack-thread-key.js';
import { withTopicLine } from '../orc/work-item-destination.js';
import { resolveSlackMentions, extractNativeMentionIds, leadingNameMention, type MentionCandidate, type ResolvedSlackMentions } from './slack-mention-resolver.js';
import { ownerFilesDir } from '../file-handoff/file-handoff.wiring.js';
import { splitOwnerFiles, type OwnerMessageFile } from '../file-handoff/owner-message-files.js';
import { toSlackMrkdwn } from './slack-mrkdwn.js';
import { renderSlackThreadContext } from './slack-thread-context.service.js';
import type { SlackAgentIdentityService } from './slack-agent-identity.service.js';
import type { SlackTypingPlaceholderService, TypingKeyParts } from './slack-typing-placeholder.service.js';
import type { ChannelTokenOps } from './slack-channel-members.js';
import { trackSlackDelivery, SLACK_DELIVERY_METADATA_KEY, type SlackOutboundDelivery } from './slack-outbound-delivery.js';
import { classifyAgentAddressing, stripTicketIds, CoordinationDedupe, type AgentAddressing } from './agent-coordination.js';
import { AGENT_COORDINATION_CONSTANTS } from '../../constants.js';
import { productName } from '../../../../config/brand.js';

// ---------------------------------------------------------------------------
// Dependency contracts (narrow so tests can pass plain fakes)
// ---------------------------------------------------------------------------

/** The slice of SlackService this service uses. */
export interface TeamChannelSlackApi {
  /** Slack config, for the owner check when no installer is known */
  getConfig?(): SlackConfig | null;
  isConnected(): boolean;
  createChannel(name: string): Promise<SlackChannelInfo>;
  renameChannel(channelId: string, name: string): Promise<string | null>;
  getChannelInfo(channelId: string): Promise<SlackChannelInfo | null>;
  joinChannel(channelId: string): Promise<void>;
  archiveChannel(channelId: string): Promise<void>;
  setChannelPurpose(channelId: string, purpose: string): Promise<void>;
  sendMessage(message: SlackOutgoingMessage): Promise<string>;
  addReaction(channelId: string, messageTs: string, emoji: string, botToken?: string): Promise<void>;
  inviteToChannel(channelId: string, userIds: string[]): Promise<void>;
  /** Names of a Slack user (for turning `@Their Name` into a mention). Optional. */
  getUserInfo?(userId: string): Promise<{ name: string; realName: string }>;
  /** Member user ids of a channel, bots included — picks between same-named agents. */
  listChannelMembers?(channelId: string): Promise<string[]>;
  /** The connected (master) bot's own user id, cached after the first `auth.test`. Optional. */
  getBotUserId?(): Promise<string | null>;
  /** Remove a user (an agent's bot) from a channel as the workspace bot. Optional. */
  kickFromChannel?(channelId: string, userId: string): Promise<void>;
  uploadFile(options: {
    channelId: string;
    filePath: string;
    filename?: string;
    title?: string;
    initialComment?: string;
    threadTs?: string;
    botToken?: string;
    persona?: { username: string; iconEmoji?: string; iconUrl?: string };
    notAnAnswer?: boolean;
  }): Promise<{ fileId?: string }>;
}

/** The slice of SlackAgentIdentityService this service uses (optional). */
export type TeamChannelIdentityApi = Pick<
  SlackAgentIdentityService,
  'isAvailable' | 'load' | 'provision' | 'get' | 'getInstalled' | 'markChannel' | 'onInstalled'
> &
  Partial<Pick<SlackAgentIdentityService, 'findByBotUserId'>>;

/** The slice of ChatV2Service this service uses. */
export type TeamChannelChatApi = Partial<Pick<ChatV2Service, 'updateMessageMetadata'>> & Pick<
  ChatV2Service,
  | 'createHuddle'
  | 'setHuddleMembers'
  | 'getChannelForBridge'
  | 'archiveChannelForBridge'
  | 'findSlackThreadRoot'
  | 'findLatestSlackRoot'
  | 'getMessageForBridge'
  | 'recordTurn'
  | 'on'
  | 'off'
> &
  Partial<
    Pick<
      ChatV2Service,
      'queryRecentTurnsForDispatch' | 'listThreadForBridge' | 'updateMessageMetadata' | 'renameChannelForBridge' | 'hasSlackMessageForBridge'
    >
  >;

/** The slice of StorageService this service uses. */
export interface TeamChannelStorageApi {
  getTeams(): Promise<Team[]>;
  /**
   * The teams, and whether every team config was read. Without it a read is
   * never taken as proof that an agent is gone.
   */
  getTeamsWithStatus?(): Promise<{ teams: Team[]; complete: boolean }>;
  onStorageEvent(listener: (event: StorageEvent) => Promise<void> | void): () => void;
}

/** Dispatcher slice — resolved lazily because it is built after the bridge. */
export type TeamChannelDispatcherApi = Pick<ChatV2DispatcherService, 'dispatchMessage'> &
  Partial<Pick<ChatV2DispatcherService, 'planHuddleTargets'>>;

/** Constructor dependencies. */
export interface SlackTeamChannelServiceDeps {
  slack: TeamChannelSlackApi;
  chat: TeamChannelChatApi;
  storage: TeamChannelStorageApi;
  /** Returns the live dispatcher, or null before it is wired. */
  getDispatcher: () => TeamChannelDispatcherApi | null;
  /**
   * Real per-agent Slack identities (Cloud-provisioned bot users). Optional:
   * without it agents post under the cosmetic username/icon override.
   */
  identities?: TeamChannelIdentityApi | null;
  /** "Is typing…" placeholders for @-mentioned agents; optional. */
  typing?: (Pick<SlackTypingPlaceholderService, 'begin' | 'resolve' | 'setPhase' | 'fail'> &
    Partial<Pick<SlackTypingPlaceholderService, 'dropThread' | 'withdraw'>>) | null;
  /**
   * Harness-posted "working on it": watches an owner's message and posts the
   * placeholder for the first recipient that starts working on it; optional.
   */
  autoWorking?: Pick<SlackAutoWorkingService, 'watch'> | null;
  /** Whether an agent's runtime session exists right now (false = it must be woken first). */
  isAgentAwake?: (agentSession: string) => boolean;
  /**
   * Hand a message to the Slack bridge as if Slack had just delivered it
   * (thread context, thread file, then {@link SlackTeamChannelService.routeInbound}).
   * Used for a message the owner typed in Crewly once its Slack copy is
   * posted. Absent: `routeInbound` is called directly.
   */
  deliverInbound?: (message: SlackIncomingMessage) => void;
  /** Whether an agent session runs on this instance (its own Slack copy is not re-recorded). */
  isLocalAgent?: (agentSession: string) => boolean;
  /**
   * Ticket id prefixes in use (project ticket counters, `TKT`): their ids
   * are taken out of every agent post to Slack (crewly#1340). Absent: `TKT` only.
   */
  ticketPrefixes?: () => Promise<readonly string[]>;
  /** Mapping store path; defaults to `<CREWLY_HOME>/slack-team-channels.json`. */
  storePath?: string;
  /**
   * Slack user id of the workspace owner (the person who installed the
   * app). A channel the bot creates is invisible to everyone until they
   * join it, so the owner is invited right after creation.
   */
  getOwnerUserId?: () => string | null;
  /** This machine's Cloud instance id — to tell whether Cloud picked this machine to wake someone. */
  resolveInstanceId?: () => Promise<string | null>;
  /** An ad-hoc room gained a member: tell Cloud soon, not at the next 5-minute heartbeat. */
  onRoomsChanged?: () => void;
  /**
   * Who is in a Slack channel, read with one agent's own bot token
   * (`conversations.members`). Used to drop ad-hoc room members whose bot is
   * not actually in the channel; optional — without it nothing is pruned.
   */
  listChannelMembers?: (channelId: string, botToken: string) => Promise<{ ok: true; members: string[] } | { ok: false; error: string }>;
  /** Re-read the agents' bot ids and tokens from Cloud (before pruning anyone); optional. */
  refreshIdentities?: () => Promise<unknown>;
  /**
   * Channel operations with an agent's own bot token, for rooms the
   * workspace bot is not in (read the name, invite or remove an agent's bot,
   * rename). Optional — without it only the workspace bot is used.
   */
  channelOps?: ChannelTokenOps;
  /** Ask Cloud to deliver a room message to an agent on another machine. */
  handoffViaCloud?: (body: {
    agentSession: string;
    event: { channel: string; ts: string; thread_ts?: string; text?: string; user?: string };
  }) => Promise<void>;
  /**
   * The decision path's outcome for a thread reply: the card's asker, and
   * whether the decision path consumed the message (resolved / skipped /
   * snoozed it — the asker already has it). Null when the message answers
   * no card here. Shares one run with the decision listener
   * (specs/2026-10-03-one-responder-per-message.md §3).
   */
  decisionReplyFor?: (message: SlackIncomingMessage) => Promise<{ asker: string; consumed: boolean } | null>;
  /**
   * What Slack shows in a thread after a message, read fresh: the 90 s
   * fallback hands nothing over when an agent (on any machine) has already
   * replied or put up "working on it" there. Null when unreadable.
   */
  slackRepliesAfter?: (slackChannelId: string, threadTs: string, afterTs: string) => Promise<SlackContextMessage[] | null>;
  /**
   * Read a message's Slack thread again (fresh tokens, no cached failure):
   * the one retry when `message.threadContext` gave nothing.
   */
  readThreadContext?: (message: SlackIncomingMessage, options: { maxWaitMs: number }) => Promise<SlackThreadContext | null>;
  /**
   * Whether the agent holds work delegated from this owner thread (a live
   * WorkItem whose owner origin is the thread). Its posts there are owed
   * answers, never held by the reply gate (crewly#1083,
   * specs/2026-10-04-tl-delegation.md §1). Absent: no exemption.
   */
  delegatedInThread?: (agentSession: string, slackChannelId: string, threadTs: string) => Promise<boolean>;
  /**
   * Hand an owner's card answer the asker has not answered yet to the
   * owner-message watchdog (nudge, then a note), even though the decision
   * path already counted the card's thread as answered. Default: the
   * process-wide watchdog.
   */
  trackOwnerMessage?: (input: OwnerMessageTrackInput) => void;
  /** Where pending unanswered-message watches are kept across restarts; defaults next to {@link storePath}. */
  unansweredStorePath?: string;
  /** Clock override for tests. */
  now?: () => Date;
}

/** A pending watch as written to disk (no timer, no thread-context promise). */
interface StoredUnansweredRoomMessage extends Omit<UnansweredRoomMessage, 'timer'> {
  key: string;
  /** When the watch was armed (epoch ms) */
  armedAt: number;
  /** When its fallback is due (epoch ms) */
  dueAt: number;
}

/** An owner's room message that reached nobody on this machine, awaiting a taker. */
interface UnansweredRoomMessage {
  message: SlackIncomingMessage;
  chatChannelId: string;
  slackChannelId: string;
  /** Slack thread the replies land in (the message's own ts for a top-level post). */
  threadTs: string;
  /** Huddle thread id the dispatch used. */
  threadId: string;
  /** The huddle row. */
  messageId: string;
  /** Agents here the message was already delivered to */
  recipients: string[];
  /** Recipients holding it on their queue (busy when it arrived): no hand-off while they do */
  heldBy?: string[];
  /** Tell the owner if nobody answered, never hand it over (this machine is not the sure watcher) */
  noteOnly?: boolean;
  /**
   * This machine deferred the message to the room's owner machine and is the
   * one backup: the watch fires after ROOM_TAKEOVER_WATCH_MS and, if nobody
   * has answered, hands the message to a local agent. Never posts the
   * "nobody was awake" note (the owner machine may still hold it).
   */
  takeover?: boolean;
  /** Times a takeover watch found only a "working on it" placeholder and looked again */
  placeholderRechecks?: number;
  /** The 90 s fallback timer (absent for a rescue that runs at once) */
  timer?: ReturnType<typeof setTimeout>;
  /** The in-thread note when nobody can take it (default: ROOM_UNANSWERED_NOTE) */
  note?: string;
  /**
   * The decision path consumed the message (it answered a card) and gave it
   * to this asker, here. No hand-off to anyone else: if the asker has not
   * answered by the fallback, the owner-message watchdog follows it up.
   */
  decisionAsker?: string;
  /** When the watch was armed (epoch ms) */
  armedAt?: number;
  /** When its fallback is due (epoch ms) */
  dueAt?: number;
}

/** Result of {@link SlackTeamChannelService.setRoomMembers}. */
export interface RoomMembershipChange {
  /** Sessions added to the roster */
  added: string[];
  /** Sessions removed from the roster */
  removed: string[];
  /** Added agents whose bot is now in the Slack channel */
  invited: string[];
  /** Added agents whose bot could not be invited (no bot yet, or Slack refused) — it is invited once installed */
  notInvited: string[];
  /** Removed agents whose bot left the Slack channel */
  removedFromSlack: string[];
  /** Removed agents whose bot Slack would not take out — remove it in Slack by hand */
  stillInSlack: string[];
}

/** Result of {@link SlackTeamChannelService.syncRoomsFromSlack}. */
export interface RoomSyncResult {
  /** Channels whose Slack name changed */
  renamed: Array<{ slackChannelId: string; from: string; to: string }>;
  /** Ad-hoc rooms that gained members found in Slack */
  joined: Array<{ slackChannelId: string; added: string[] }>;
}

/** Result of {@link SlackTeamChannelService.handoffForAgent}. */
export type HandoffResult =
  | { ok: true; agentSession: string; displayName: string; via: 'here' | 'cloud' }
  | { ok: false; reason: string; candidates?: string[] };

/** Settings half of the store, exposed over REST. */
export interface SlackTeamChannelSettings {
  autoCreate: boolean;
  channelPrefix: string;
}

/** Result of {@link SlackTeamChannelService.routeInbound}. */
export interface RouteInboundResult {
  /** The mapping the message matched. */
  mapping: SlackTeamChannelMapping;
  /** The persisted chat-v2 message. */
  message: ChatMessageDTO;
  /** Sessions that were `@`-mentioned. */
  mentions: string[];
  /** Dispatcher outcome, or null when no dispatcher is wired yet. */
  dispatch: DispatchMessageResult | null;
  /** True when this was a repeated copy of a message already routed. */
  duplicate?: boolean;
}

const EMPTY_STORE: SlackTeamChannelsFile = {
  version: 1,
  autoCreate: true,
  channelPrefix: '',
  mappings: [],
};

/**
 * Turn a team name into a Slack-legal channel name: lower-case, letters of
 * any script, digits, `-` and `_`; whitespace and punctuation collapse to
 * `-`; at most 80 characters.
 *
 * @param teamName - The team display name
 * @param prefix - Optional prefix (e.g. `crew-`), sanitised the same way
 * @returns The channel name without `#`, never empty
 *
 * @example
 * slackChannelNameFor('Growth Team!', 'crew-') // 'crew-growth-team'
 */
export function slackChannelNameFor(teamName: string, prefix = ''): string {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '');
  const body = clean(teamName) || 'team';
  const p = clean(prefix);
  const joined = p ? `${p}-${body}` : body;
  return joined.slice(0, SLACK_TEAM_CHANNEL_CONSTANTS.MAX_CHANNEL_NAME_LENGTH).replace(/-+$/g, '') || 'team';
}

/**
 * Whether a Slack thread's owner's machine provably received a room message:
 * Cloud's delivery facts name it among the machines it pushed to, and Cloud
 * has not marked that machine as unproven in the room. Without delivery
 * facts (older Cloud builds) nothing is proven: the caller keeps the room's
 * rules, so a message is never left with nobody (crewly#1376).
 *
 * @param room - Cloud's room presence for the message
 * @param owner - The thread owner's roster entry
 * @returns True when the owner's machine has the message
 */
export function threadOwnerMachineHasIt(
  room: { delivery?: Pick<SlackRoomDelivery, 'targets'> },
  owner: { instanceId: string; verified?: boolean },
): boolean {
  const targets = room.delivery?.targets;
  if (!Array.isArray(targets) || targets.length === 0 || !owner.instanceId) return false;
  return owner.verified !== false && targets.includes(owner.instanceId);
}

/**
 * The machine that owns an un-@'d message in a shared room, from Cloud's
 * presence snapshot alone — every machine computes the same answer from
 * the same snapshot (its own agents included, judged by the snapshot, not
 * by local state). The room's home machine when Cloud names it and an agent
 * there is awake; otherwise the lowest instance id among machines with an
 * awake room member. Null when nobody is awake (Cloud's fallback decides).
 *
 * Cloud's delivery facts come first (specs/2026-10-04-room-delivery-audit.md):
 * with `nobody-awake`, Cloud's fallback machine is the owner; otherwise
 * the responder Cloud names (`delivery.owner`) is the owner — Cloud pushes it
 * first and names another if it cannot be reached. Without one, the owner is
 * computed among the machines Cloud delivered to (`delivery.targets`) only,
 * a machine with an awake team leader first: exactly one machine takes the
 * message, and never one that does not have it (2026-10-03, #content-team:
 * nobody; review of crewly-services#32: "uncertain" must not mean everyone).
 *
 * @param room - Cloud's room presence
 * @returns Owning instance id, or null
 */
export function roomOwnerInstance(room: {
  members: Array<{ instanceId: string; awake: boolean; leader?: boolean }>;
  home?: { instanceId: string };
  fallback?: { instanceId: string };
  delivery?: Pick<SlackRoomDelivery, 'owner' | 'targets' | 'rule'>;
}): string | null {
  const delivery = room.delivery;
  if (delivery?.owner) return delivery.owner;
  // Nobody awake anywhere: Cloud's one fallback machine wakes its lead and
  // every other machine defers — never dispatching to agents that are awake
  // only by its own count (review of crewly-services#34: two machines acted).
  if (delivery?.rule === 'nobody-awake' && room.fallback?.instanceId) return room.fallback.instanceId;
  const targets = delivery && Array.isArray(delivery.targets) && delivery.targets.length > 0 ? delivery.targets : null;
  const awakeMembers = room.members.filter((m) => m.awake && (!targets || targets.includes(m.instanceId)));
  const awake = [...new Set(awakeMembers.map((m) => m.instanceId))].sort();
  if (awake.length === 0) return null;
  if (room.home && awake.includes(room.home.instanceId)) return room.home.instanceId;
  if (delivery) {
    const withLeader = [...new Set(awakeMembers.filter((m) => m.leader).map((m) => m.instanceId))].sort();
    if (withLeader.length > 0) return withLeader[0];
  }
  return awake[0];
}

/**
 * The one machine that watches a shared-room message nobody on it answers:
 * the room owner (#1019), else Cloud's fallback machine, else — nobody awake
 * and no fallback named — the lowest instance id among the machines in the
 * room that Cloud reports live (`live`, when Cloud sends it; a member it
 * marks `live: false` never counts). Every machine computes the same answer
 * from the same snapshot. Because the last resort may still name a machine
 * that is gone, every other machine that received the message keeps a
 * note-only watch (see `NOTE_ONLY_WATCH_MS`).
 *
 * @param room - Cloud's room presence
 * @returns Instance id, or null for an empty roster
 */
export function roomWatcherInstance(room: SlackRoomPresence): string | null {
  const owner = roomOwnerInstance(room) ?? room.fallback?.instanceId;
  if (owner) return owner;
  const live = (m: SlackRoomPresence['members'][number]) => (m as { live?: boolean }).live;
  // Only a machine Cloud delivered this message to can watch it.
  const targets = room.delivery?.targets;
  const members = Array.isArray(targets) && targets.length > 0 ? room.members.filter((m) => targets.includes(m.instanceId)) : room.members;
  const pool = members.some((m) => live(m) === true) ? members.filter((m) => live(m) === true) : members.filter((m) => live(m) !== false);
  const fromMembers = [...new Set(pool.map((m) => m.instanceId))].sort()[0];
  return fromMembers ?? (Array.isArray(targets) ? [...targets].sort()[0] ?? null : null);
}

/**
 * The one machine that takes over an owner message the room's owner machine
 * never answered: the lowest instance id among the room's machines other
 * than the owner (one that Cloud reports `live: false` never counts). Every
 * machine computes the same answer from the same snapshot, so exactly one
 * arms the takeover watch.
 *
 * @param room - Cloud's room presence
 * @param owner - The room owner machine (it runs its own fallback)
 * @returns Instance id, or null when no other machine is in the room
 */
export function roomTakeoverInstance(room: Pick<SlackRoomPresence, 'members'>, owner: string): string | null {
  const live = (m: SlackRoomPresence['members'][number]) => (m as { live?: boolean }).live;
  const ids = [...new Set(room.members.filter((m) => m.instanceId !== owner && live(m) !== false).map((m) => m.instanceId))].sort();
  return ids[0] ?? null;
}

/**
 * Whether a mapping is an ad-hoc channel (no Crewly team behind it).
 *
 * @param mapping - The mapping
 * @returns True for `adhoc:<channel>` mappings
 */
export function isAdhocMapping(mapping: Pick<SlackTeamChannelMapping, 'teamId'>): boolean {
  return mapping.teamId.startsWith(SLACK_TEAM_CHANNEL_CONSTANTS.ADHOC_TEAM_PREFIX);
}

/**
 * Whether a team is a runtime smoke test's temporary team
 * (specs/2026-10-01-runtime-fallback.md).
 *
 * @param team - The team
 * @returns True for `zz-runtime-smoke-<runtime>`
 */
export function isRuntimeSmokeTeam(team: Pick<Team, 'name'>): boolean {
  return typeof team.name === 'string' && team.name.startsWith(RUNTIME_FALLBACK_CONSTANTS.SMOKE.TEAM_PREFIX);
}

/**
 * The agents that take part in a team channel: every member except the
 * orchestrator role (the orc is not a huddle participant — the point of
 * team channels is talking to the team without it).
 *
 * An idle member has no stored `sessionName` (the controller clears it on
 * stop), so it is derived — otherwise a stopped agent would vanish from
 * the Slack roster and its bot would be pruned.
 *
 * @param team - The team
 * @returns Members with a (stored or derived) session name, orchestrator excluded
 */
/** What every machine's orchestrator is called before it needs qualifying. */
export const ORCHESTRATOR_APP_NAME = 'Crewly Orc';

/** The team id the orchestrator's Slack app is filed under, per instance. */
export const ORCHESTRATOR_SYNC_TEAM_ID = 'orchestrator';

/**
 * The pseudo-team the orchestrator's app is filed under.
 *
 * Qualified by instance for the same reason the session is, and then one
 * more: Cloud prunes an app whose team appears in a sync but whose session
 * does not. With both machines filing under a bare `orchestrator`, each
 * sync would see the other's orchestrator sitting in a team it just synced,
 * not recognise the session, and delete the app — every time, in both
 * directions. Their real teams have distinct ids and were never at risk;
 * this one was hardcoded (spotted by the agent on the Air, 2026-09-21).
 *
 * @param instanceId - This instance's id
 * @returns The team id to file the orchestrator's app under
 */
export function orchestratorSyncTeamId(instanceId: string): string {
  return `${ORCHESTRATOR_SYNC_TEAM_ID}${ORCHESTRATOR_INSTANCE_SEPARATOR}${instanceId}`;
}

/** Separates the orchestrator's session from the instance it runs on. */
const ORCHESTRATOR_INSTANCE_SEPARATOR = '@';

/**
 * `@here` / `@channel` / `@everyone`, as Slack delivers them (`<!here>`) or
 * typed literally: a message to the whole room, so it has an addressee of its
 * own and never inherits a person-to-person exchange.
 */
const SLACK_BROADCAST_MENTION_RE = /<!(?:here|channel|everyone)(?:\|[^>]*)?>|(?<![\w<@])@(?:here|channel|everyone)\b/i;

/**
 * The session the orchestrator is registered with Cloud under.
 *
 * Every machine calls its orchestrator `crewly-orc`, and Cloud keys an
 * agent's Slack app on `(account, agentSession)` — so two machines on one
 * Cloud account would collapse into a single app, a single bot and a single
 * DM, which is the very thing the per-machine app exists to avoid. The
 * instance id makes the key unique; the suffix is stripped again the moment
 * an event comes back, so nothing downstream has to know about it.
 *
 * @param instanceId - This instance's id from the registry
 * @returns The session to register with Cloud
 */
export function orchestratorSyncSession(instanceId: string): string {
  return `${CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME}${ORCHESTRATOR_INSTANCE_SEPARATOR}${instanceId}`;
}

/**
 * Whether a message is a bare @-mention: only mentions — no text, no files.
 *
 * @param message - Inbound Slack message
 * @returns True for a bare ping
 */
export function isBareMention(message: Pick<SlackIncomingMessage, 'text' | 'files' | 'hasFiles'>): boolean {
  const text = message.text ?? '';
  const MENTION = /<@[UW][A-Z0-9]+(?:\|[^>]*)?>/g;
  if (!MENTION.test(text)) return false;
  if (text.replace(MENTION, '').trim()) return false;
  return !message.hasFiles && (message.files ?? []).length === 0;
}

/**
 * The note for a bare @-mention: what the ping means. Null for anything else.
 *
 * @param message - Inbound Slack message
 * @param name - Who pinged (display name)
 * @returns The note, or null
 *
 * @example
 * bareMentionNoteFor({ text: '<@U0ELLA>', ts: '2.1', threadTs: '1.1' }, 'Steve')
 * // 'Steve pinged you in this thread with no text — read the thread above and act on …'
 */
export function bareMentionNoteFor(
  message: Pick<SlackIncomingMessage, 'text' | 'threadTs' | 'ts' | 'files' | 'hasFiles'>,
  name: string,
): string | null {
  if (!isBareMention(message)) return null;
  const inThread = !!message.threadTs && message.threadTs !== message.ts;
  return SLACK_THREAD_CONTEXT_CONSTANTS.BARE_MENTION_NOTE.split('{name}')
    .join(name)
    .split('{where}')
    .join(inThread ? 'in this thread' : 'in this channel')
    .split('{what}')
    .join(inThread ? 'thread' : 'channel messages');
}

/**
 * The local session name for an inbound agent session.
 *
 * Only the orchestrator is qualified, and only towards Cloud. Everything on
 * this side — dispatch, the local roster, chat channels — knows it as
 * `crewly-orc`.
 *
 * @param agentSession - The session as Cloud sent it
 * @returns The local session name
 */
export function localAgentSession(agentSession: string): string {
  const orc = CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME;
  return agentSession.startsWith(`${orc}${ORCHESTRATOR_INSTANCE_SEPARATOR}`) ? orc : agentSession;
}

/**
 * The orchestrator as an entry for the agent-app roster.
 *
 * The Orchestrator Team is assembled by the teams API for display; it is
 * not stored, so `storage.getTeams()` — what the registry syncs from — never
 * contains it and {@link agentAppMembers} alone would never see an orc.
 * The registry appends this instead.
 *
 * @param deviceName - This machine's name; without one there is nothing to
 *   tell two machines' orchestrators apart, so no app is asked for
 * @param instanceId - This instance's id, which keys the app per machine
 * @returns The roster entry, or null when either is not known yet
 */
export function orchestratorSyncEntry(
  deviceName?: string,
  instanceId?: string,
): { teamId: string; name: string; agentSession: string; displayName: string } | null {
  const machine = (deviceName ?? '').trim();
  const instance = (instanceId ?? '').trim();
  if (!machine || !instance) return null;
  return {
    teamId: orchestratorSyncTeamId(instance),
    // The machine goes in the *team* name, not the display name. Cloud
    // strips a trailing "(...)" from a display name before comparing and
    // then re-appends the team when two agents share a name — so sending
    // "Crewly Orc (macbookpro.lan)" would be reduced back to "Crewly Orc"
    // and re-qualified with whatever the team is called. Naming the team
    // after the machine makes Cloud's own suffix the right one:
    // "Crewly Orc" alone while it is the only one, "Crewly Orc
    // (macbookpro.lan)" as soon as a second machine appears.
    name: machine,
    agentSession: orchestratorSyncSession(instance),
    displayName: ORCHESTRATOR_APP_NAME,
  };
}

export function teamChannelMembers(team: Team): TeamMember[] {
  // A runtime smoke test's temporary team lives for minutes: no Slack
  // channel, no owner invite, no agent app for it.
  if (isRuntimeSmokeTeam(team)) return [];
  return (team.members ?? [])
    .filter((m) => m.role !== 'orchestrator' && !!m.id)
    .map((m) => (m.sessionName ? m : { ...m, sessionName: resolveMemberSessionName(team.name, m) }));
}

/** How long one read of every team serves the sub-team rule. */
export const SUB_TEAM_READ_TTL_MS = 30_000;

/**
 * The agents of every team under a team, however deep: a team's channel
 * holds its own people and those of the teams under it.
 *
 * @param team - The team
 * @param teams - All teams
 * @returns Their session names, nearest teams first, each once
 */
export function sessionsUnderTeam(team: Pick<Team, 'id'>, teams: readonly Team[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>([team.id]);
  let level = [team.id];
  while (level.length > 0) {
    const next = teams.filter((t) => !!t.parentTeamId && level.includes(t.parentTeamId) && !seen.has(t.id) && !t.archived);
    for (const t of next) {
      seen.add(t.id);
      for (const m of teamChannelMembers(t)) if (m.sessionName && !out.includes(m.sessionName)) out.push(m.sessionName);
    }
    level = next.map((t) => t.id);
  }
  return out;
}

/** Roster syncs in a row, each with every team read, after which a guest whose agent is in no team is dropped. */
export const SLACK_TEAM_CHANNEL_GUEST_GONE_AFTER_MISSES = 3;

/**
 * Everyone in a team's channel: the team's members, then the channel's
 * guests (`guestSessions`: agents of other teams that sit in it). A guest
 * that is by now a member of the team, or whose agent no longer exists on
 * this machine, is left out.
 *
 * @param team - The channel's team
 * @param mapping - The channel's mapping
 * @param teams - All teams (where the guests are looked up)
 * @returns Members first, guests after
 */
export function teamChannelRoster(
  team: Team,
  mapping: Pick<SlackTeamChannelMapping, 'guestSessions'> | null | undefined,
  teams: readonly Team[],
): TeamMember[] {
  const members = teamChannelMembers(team);
  const guests = mapping?.guestSessions ?? [];
  if (guests.length === 0) return members;
  const own = new Set(members.map((m) => m.sessionName));
  const everyone = teams.filter((t) => t.id !== team.id).flatMap((t) => teamChannelMembers(t));
  const out = [...members];
  for (const session of guests) {
    if (own.has(session)) continue;
    const guest = everyone.find((m) => m.sessionName === session);
    if (!guest) continue;
    own.add(session);
    out.push(guest);
  }
  return out;
}

/**
 * The team channel's lead: the team lead by the one rule
 * (`utils/team.utils`), else the first channel member.
 *
 * @param team - Team
 * @param members - Its channel members (default: {@link teamChannelMembers})
 * @returns The lead member, or undefined for an empty team
 */
export function teamChannelLeader(team: Team, members: TeamMember[] = teamChannelMembers(team)): TeamMember | undefined {
  return members.find((m) => isTeamLead(team, m)) ?? members[0];
}

/**
 * Pick the Slack identity an agent posts under.
 *
 * `username` is the member's display name. The icon is the member avatar
 * when it is a Slack emoji name (`:rocket:`) or a URL; otherwise a per-role
 * emoji, then the default robot.
 *
 * @param member - The team member, or undefined when the session is unknown
 * @param sessionName - Fallback display name
 * @returns The identity fields for SlackOutgoingMessage
 */
export function slackIdentityFor(
  member: TeamMember | undefined,
  sessionName: string,
): Pick<SlackOutgoingMessage, 'username' | 'iconEmoji' | 'iconUrl'> {
  const username = member?.name?.trim() || sessionName;
  const avatar = member?.avatar?.trim() ?? '';
  if (/^:[a-z0-9_+-]+:$/i.test(avatar)) {
    return { username, iconEmoji: avatar };
  }
  if (/^https?:\/\//i.test(avatar)) {
    return { username, iconUrl: avatar };
  }
  const roleEmoji = member?.role
    ? SLACK_TEAM_CHANNEL_CONSTANTS.ROLE_ICON_EMOJI[member.role]
    : undefined;
  return { username, iconEmoji: roleEmoji ?? SLACK_TEAM_CHANNEL_CONSTANTS.DEFAULT_ICON_EMOJI };
}

/**
 * Service — see module docs.
 */
/**
 * Whether a message is worded as a direct request to an assistant: "帮我…",
 * "请…", "麻烦…", "can you…", "please…", or an imperative such as "set up…".
 * Deterministic and deliberately small: it only decides whether an un-@'d
 * message inside a person-to-person exchange is a continuation of it
 * (specs/slack-room-presence.md "Direct requests inside an exchange").
 *
 * @param text - Message text
 * @returns True when it reads as a request
 */
export function isDirectRequest(text: string): boolean {
  const t = text.replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, ' ').replace(/^[\s,，.。:：!！?？、-]+/, '').trim();
  if (!t) return false;
  if (/^(请|麻烦|帮|能不能|能否|可不可以|可以帮|你能|你可以|给我|替我|提醒我|设置|安排|预约|预订|订一下|查一下|整理)/.test(t)) return true;
  if (/(帮我|帮忙|请你|请帮|麻烦你)/.test(t)) return true;
  if (/^(please|pls|plz|can you|could you|would you|will you|help me|i need you to|remind me|set up|setup|schedule|book|arrange|create|add|send|draft|find|look up|cancel|reschedule)\b/i.test(t)) return true;
  return /\b(please|can you|could you)\b/i.test(t);
}

/**
 * Whether a room belongs to an assistant or support team, where a request is
 * what the team is there for: its name, template or Slack channel says so.
 *
 * @param team - The room's team, when known
 * @param slackChannelName - The room's Slack channel name
 * @returns True for an assistant or support room
 */
export function isAssistantRoom(team: Pick<Team, 'name' | 'templateId'> | null, slackChannelName: string | undefined): boolean {
  const text = [team?.name, team?.templateId, slackChannelName].filter(Boolean).join(' ');
  return /assistant|support|helpdesk|help-desk|concierge|助理|助手|客服|秘书/i.test(text);
}

export class SlackTeamChannelService {
  private readonly logger: ComponentLogger;
  private readonly deps: SlackTeamChannelServiceDeps;
  private readonly storePath: string;
  private store: SlackTeamChannelsFile | null = null;
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneInterval: ReturnType<typeof setInterval> | null = null;
  private loading: Promise<SlackTeamChannelsFile> | null = null;
  private unsubscribeStorage: (() => void) | null = null;
  private unsubscribeIdentity: (() => void) | null = null;
  /** Slack `channel:ts` of messages already routed → the persisted turn. */
  private readonly seenInbound = new Map<string, ChatMessageDTO>();
  /** Room messages already handed back to the orchestrator. */
  private readonly orcHandedBack = new Set<string>();
  /**
   * Inbound messages being handled now (`channel:ts`). The two event types of
   * one @ arrive milliseconds apart, and the first is still awaiting teams and
   * identities when the second checks `seenInbound` — both were recorded and
   * dispatched (~24 doubled rows a week, 2026-10-22 audit).
   */
  private readonly inboundInFlight = new Set<string>();
  /** The last room presence Cloud sent per Slack channel — names for a hand-off. */
  private readonly lastRooms = new Map<string, SlackRoomPresence>();
  /** People (not agents) by lower-cased name → Slack user id, for `@Name` in agent replies. */
  private readonly humanNames = new Map<string, string>();
  /** Whether the owner's names were looked up yet. */
  private ownerNamesLoaded = false;
  /** The owner's display name for posts made on their behalf. */
  private ownerName: string | null = null;
  /** channelId → members, with fetch time; decides between same-named agents. */
  private readonly channelMembers = new Map<string, { at: number; ids: Set<string> }>();

  /**
   * Owner messages that reached nobody on this machine, keyed
   * `slackChannel:threadTs`, each waiting for any agent to take it before
   * {@link runUnansweredFallback} steps in.
   */
  private readonly unanswered = new Map<string, UnansweredRoomMessage>();

  private readonly onChatMessage = (dto: ChatMessageDTO): void => {
    if (dto.senderType === 'agent') this.noteAgentActivity(dto.channelId, dto.threadId ?? null, 'here');
    if (dto.senderType === 'agent') trackSlackDelivery(dto.id, this.mirrorOutboundDetailed(dto).then((r) => r.delivery));
    else void this.mirrorOutbound(dto);
  };
  private started = false;
  /** Per-team serialisation so two team-saved events cannot create two channels. */
  private readonly inflight = new Map<string, Promise<unknown>>();
  /**
   * Top-level agent posts still on their way to Slack, by chat message id.
   * A thread reply to one of them (a report's detail under its summary, sent
   * a few hundred ms later) waits for the root's Slack ts instead of
   * guessing.
   */
  private readonly rootPosts = new Map<string, Promise<void>>();
  /**
   * Messages the owner typed in Crewly on their way to Slack, by chat message
   * id → where the Slack copy landed (null: Slack did not take it). One post
   * per row, whoever asks first (the chat listener or {@link routeOwnerPost}).
   */
  private readonly ownerPosts = new Map<string, Promise<OwnerSlackPost | null>>();
  /**
   * Owner rows handed to inbound routing, by the id of the inbound message
   * made for them ({@link ownerPostInboundId}). {@link routeInbound} takes the
   * row from here instead of recording the message a second time.
   */
  private readonly ownerPostsToRoute = new Map<string, ChatMessageDTO>();
  /** Chat ids of owner rows already handed to inbound routing (never twice). */
  private readonly ownerPostsRouted = new Set<string>();
  /** Near-identical agent-to-agent repeats (crewly#1340). */
  private readonly coordinationDedupe = new CoordinationDedupe();
  /**
   * `chatChannelId:helper` → the agent that last asked it something here, and
   * when — so a reply the helper cannot post in Slack goes back to the asker.
   */
  private readonly askedBy = new Map<string, { asker: string; at: number }>();
  /** `slackChannelId:YYYY-MM-DD` → Slack ts of that day's cross-machine coordination thread. */
  private readonly coordinationThreads = new Map<string, string>();
  /** Ticket prefixes, cached. */
  private ticketPrefixCache: { at: number; prefixes: readonly string[] } | null = null;

  constructor(deps: SlackTeamChannelServiceDeps) {
    this.deps = deps;
    this.storePath =
      deps.storePath ?? path.join(getCrewlyHomePath(), SLACK_TEAM_CHANNEL_CONSTANTS.STORE_FILENAME);
    this.logger = LoggerService.getInstance().createComponentLogger('SlackTeamChannels');
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Subscribe to team lifecycle events and chat-v2 agent messages. Idempotent.
   * Safe to call before Slack is connected — every Slack call is guarded by
   * `isConnected()` at the time it runs.
   */
  async start(): Promise<void> {
    if (this.started) return;
    await this.load();
    this.unsubscribeStorage = this.deps.storage.onStorageEvent((event) => this.handleStorageEvent(event));
    this.deps.chat.on('chat_message', this.onChatMessage);
    // A freshly installed agent bot gets invited into every channel of a
    // team it belongs to, so it can post there under its own identity.
    this.unsubscribeIdentity =
      this.deps.identities?.onInstalled((record) => {
        void this.inviteInstalledEverywhere(record.agentSession);
      }) ?? null;
    this.started = true;
    await this.healMissingChatChannels();
    await this.restoreUnanswered();
    this.logger.info('Slack team channels started', {
      mappings: this.store?.mappings.length ?? 0,
      autoCreate: this.store?.autoCreate ?? true,
    });
    // Every team gets its channel by default (owner, 2026-09-19) — not just
    // teams created after the feature shipped. Runs in the background so a
    // slow Slack call never delays boot; idempotent per team.
    void this.reconcileAllTeams().catch((err) => {
      this.logger.warn('Team channel reconcile failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) });
    });
    void this.rejoinMappedChannels();
    // Ad-hoc rosters only ever grew: an agent stayed a "member" of a room its
    // bot had left (or was never in), and Cloud counted that machine as being
    // in the room (2026-10-03 / 2026-10-04, #content-team). Check against
    // Slack now and periodically.
    if (this.deps.listChannelMembers) {
      const run = () =>
        void this.pruneAdhocMembers()
          .catch((err) =>
            this.logger.warn('Ad-hoc room prune failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) }),
          )
          .then(() => this.syncRoomsFromSlack())
          .catch((err) =>
            this.logger.warn('Room sync from Slack failed (non-fatal)', { error: err instanceof Error ? err.message : String(err) }),
          );
      this.pruneTimer = setTimeout(run, SLACK_TEAM_CHANNEL_CONSTANTS.ADHOC_PRUNE_FIRST_DELAY_MS);
      this.pruneInterval = setInterval(run, SLACK_TEAM_CHANNEL_CONSTANTS.ADHOC_PRUNE_INTERVAL_MS);
      (this.pruneTimer as { unref?: () => void }).unref?.();
      (this.pruneInterval as { unref?: () => void }).unref?.();
    }
  }

  /**
   * Give every mapping a chat channel that exists. A mapping whose
   * `chatChannelId` is not in the chat store (a team moved here without its
   * room, a wiped chat.db) made every Slack turn reach its agents with no
   * local thread history and `GET …/messages` answer 404 (crewly#1344,
   * #air-steamfun). A fresh huddle with the known roster takes its place.
   *
   * @returns Mappings re-pointed
   */
  async healMissingChatChannels(): Promise<number> {
    const store = await this.load();
    let healed = 0;
    for (const mapping of store.mappings) {
      let exists = false;
      try {
        exists = this.deps.chat.getChannelForBridge(mapping.chatChannelId) !== null;
      } catch {
        exists = true; // the store cannot say: leave the mapping alone
      }
      if (exists) continue;
      try {
        const allTeams = await this.deps.storage.getTeams();
        const team = allTeams.find((t) => t.id === mapping.teamId);
        const roster = mapping.members && mapping.members.length > 0 ? mapping.members : team ? teamChannelRoster(team, mapping, allTeams).map((m) => m.sessionName) : [];
        const huddle = this.deps.chat.createHuddle({
          name: `#${mapping.slackChannelName}`,
          purpose: team ? `Slack team channel for ${team.name}` : `Slack channel #${mapping.slackChannelName}`,
          memberSessions: roster.length > 0 ? roster : [`team:${mapping.teamId}`],
          principal: { userId: 'system', source: 'oss' },
        });
        this.logger.warn('Slack channel mapping pointed at a chat channel that does not exist here — created a new one', {
          slackChannel: `#${mapping.slackChannelName}`,
          teamId: mapping.teamId,
          missing: mapping.chatChannelId,
          chatChannelId: huddle.id,
        });
        mapping.chatChannelId = huddle.id;
        healed += 1;
      } catch (err) {
        this.logger.warn('Could not recreate the chat channel behind a Slack mapping', {
          slackChannel: `#${mapping.slackChannelName}`,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (healed > 0) await this.save();
    return healed;
  }

  /**
   * Drop ad-hoc room members whose bot is not in the Slack channel.
   *
   * Each room is read with its members' own bot tokens, one after another,
   * until one can read it (`conversations.members`): members whose bot user
   * is not in that list are dropped. A bot that gets `not_in_channel` /
   * `channel_not_found` is itself not in the room and is dropped. A member
   * with no bot of its own, or a read that fails otherwise (rate limit,
   * network), is kept — nothing is dropped on a guess. A dropped agent comes
   * back on its own the next time a copy arrives through its app.
   *
   * @returns Per room changed: the channel and the sessions dropped
   */
  async pruneAdhocMembers(): Promise<Array<{ slackChannelId: string; removed: string[] }>> {
    const list = this.deps.listChannelMembers;
    const identities = this.deps.identities;
    if (!list || !identities) return [];
    await this.load();
    await identities.load();
    const changed: Array<{ slackChannelId: string; removed: string[] }> = [];
    // Who of a room's members is not in the Slack channel, by the bot ids
    // and tokens the identity store holds right now.
    const absent = async (mapping: SlackTeamChannelMapping): Promise<string[]> => {
      const bots = (mapping.members ?? []).map((session) => {
        const installed = identities.getInstalled(session);
        return { session, token: installed?.botToken ?? null, botUserId: installed?.botUserId ?? identities.get(session)?.botUserId ?? null };
      });
      const notInChannel = new Set<string>();
      let inChannel: Set<string> | null = null;
      for (const bot of bots) {
        if (!bot.token) continue;
        const res = await list(mapping.slackChannelId, bot.token);
        if (res.ok) {
          inChannel = new Set(res.members);
          break;
        }
        if (res.error === 'not_in_channel' || res.error === 'channel_not_found') notInChannel.add(bot.session);
      }
      const seen = inChannel as Set<string> | null;
      return bots.filter((b) => notInChannel.has(b.session) || (seen !== null && !!b.botUserId && !seen.has(b.botUserId))).map((b) => b.session);
    };
    let refreshed = false;
    for (const mapping of this.store?.mappings ?? []) {
      if (!isAdhocMapping(mapping) || (mapping.members ?? []).length === 0) continue;
      let removed = await absent(mapping);
      if (removed.length > 0 && this.deps.refreshIdentities) {
        // A reinstalled app has a new bot user id and token: re-read them and
        // check again before dropping anyone, so a reinstall does not flap
        // the roster (review of crewly#1067).
        if (!refreshed) {
          refreshed = true;
          await this.deps.refreshIdentities().catch((err: unknown) =>
            this.logger.warn('Could not refresh agent identities before pruning', { error: err instanceof Error ? err.message : String(err) }),
          );
        }
        const again = new Set(await absent(mapping));
        removed = removed.filter((s) => again.has(s));
      }
      if (removed.length === 0) continue;
      mapping.members = (mapping.members ?? []).filter((m) => !removed.includes(m));
      this.deps.chat.setHuddleMembers(mapping.chatChannelId, mapping.members);
      changed.push({ slackChannelId: mapping.slackChannelId, removed });
      this.logger.info('Ad-hoc room members dropped — their bots are not in the Slack channel', {
        slackChannel: `#${mapping.slackChannelName}`,
        removed,
        remaining: mapping.members,
      });
    }
    if (changed.length > 0) {
      await this.save();
      this.deps.onRoomsChanged?.();
    }
    return changed;
  }

  /**
   * Make sure the master bot is still a member of every channel we map.
   *
   * Reinstalling the workspace app drops the bot out of every channel it
   * had joined, and nothing put it back: joining only ever happened when a
   * channel was first linked. A channel the bot has left delivers no
   * events at all, so a message there reached neither Cloud nor any
   * instance — the owner saw no reaction, no reply and nothing in any log,
   * because from Slack's side nothing had happened (`#rednote-team`,
   * 2026-09-21).
   *
   * Best-effort and idempotent: `conversations.join` on a channel we are
   * already in is a no-op, and a private channel cannot be joined at all —
   * that one needs a human to invite the bot, so say so. A channel archived
   * in Slack (`is_archived`) is remembered on the mapping and mentioned once;
   * it is still tried on later boots so unarchiving it brings it back.
   *
   * @returns When every mapping has been checked
   */
  private async rejoinMappedChannels(): Promise<void> {
    if (!this.deps.slack.isConnected()) return;
    const mappings = (this.store?.mappings ?? []).filter((m) => !isAdhocMapping(m));
    let rejoined = 0;
    let changed = false;
    for (const mapping of mappings) {
      const channel = mapping.slackChannelName ?? mapping.slackChannelId;
      try {
        await this.deps.slack.joinChannel(mapping.slackChannelId);
        rejoined += 1;
        if (mapping.slackArchived) {
          delete mapping.slackArchived;
          changed = true;
          this.logger.info('Team channel is live in Slack again', { channel });
        }
      } catch (err) {
        const code = describeSlackError(err).code;
        if (code === SLACK_TEAM_CHANNEL_CONSTANTS.ARCHIVED_ERROR_CODE) {
          await this.markSlackArchived(mapping.slackChannelId, channel);
          continue;
        }
        this.logger.warn('Could not rejoin a team channel — invite the bot manually if it is private', {
          channel,
          error: code,
        });
      }
    }
    if (rejoined > 0) this.logger.info('Team channel membership checked', { channels: rejoined });
    if (changed) await this.save();
    await this.inviteOwnerWhereMissing();
  }

  /**
   * Invite the workspace owner into a channel.
   *
   * @param channelId - Slack channel id
   * @param channelName - For the log
   * @returns True when the owner is now in it (invited, or already there)
   */
  private async inviteOwner(channelId: string, channelName: string): Promise<boolean> {
    const owner = this.deps.getOwnerUserId?.() ?? null;
    if (!owner) {
      this.logger.info('No owner id known yet to invite into a team channel — will retry', { channel: channelName });
      return false;
    }
    try {
      await this.deps.slack.inviteToChannel(channelId, [owner]);
      this.logger.info('Owner invited into a team channel', { channel: channelName });
      return true;
    } catch (err) {
      const code = describeSlackError(err).code;
      if (code === 'already_in_channel') return true;
      if (code === SLACK_TEAM_CHANNEL_CONSTANTS.ARCHIVED_ERROR_CODE) {
        // Nothing to join: remember it so the boot rejoin and later invites
        // stay quiet (the reconcile pass invites before the rejoin has run).
        await this.markSlackArchived(channelId, channelName);
        return false;
      }
      this.logger.warn('Could not invite the owner into a team channel — search for it in Slack and join', {
        channel: channelName,
        error: code,
      });
      return false;
    }
  }

  /**
   * Remember that Slack reported a mapped channel archived; said once.
   *
   * @param channelId - Slack channel id
   * @param channelName - For the log
   * @returns When the store is saved (no-op when already known or unmapped)
   */
  private async markSlackArchived(channelId: string, channelName: string): Promise<void> {
    const mapping = this.store?.mappings.find((m) => m.slackChannelId === channelId);
    if (!mapping || mapping.slackArchived) return;
    mapping.slackArchived = true;
    this.logger.info('Team channel is archived in Slack — leaving it alone; unarchive it or unlink the team to get a fresh one', {
      channel: channelName,
    });
    await this.save();
  }

  /**
   * Put the owner into every channel Crewly created that they never got into.
   *
   * The invite used to happen once, when the channel was created. At boot the
   * owner's Slack id arrives with the Cloud config a moment after the first
   * channels can already be created, and the first one of a batch was made
   * with no one to invite: `#crewly-marketing` existed for four days with
   * only bots in it, invisible in the owner's sidebar (2026-09-19 → 09-23).
   * Retried on every (re)connect until it lands; once it has, never again.
   *
   * @returns When every such channel has been tried
   */
  async inviteOwnerWhereMissing(): Promise<void> {
    if (!this.deps.slack.isConnected() || !this.deps.getOwnerUserId?.()) return;
    // An archived channel cannot take an invite; it is retried once the
    // boot rejoin finds it live again and clears the flag.
    const pending = (this.store?.mappings ?? []).filter(
      (m) => m.autoCreated && !m.ownerInvited && !m.slackArchived && !isAdhocMapping(m),
    );
    let changed = false;
    for (const mapping of pending) {
      if (await this.inviteOwner(mapping.slackChannelId, mapping.slackChannelName)) {
        mapping.ownerInvited = true;
        changed = true;
      }
    }
    if (changed) await this.save();
  }

  /**
   * Give every team with members a Slack channel when auto-create is on.
   * Existing mappings are left alone; teams without a (non-orchestrator)
   * member are skipped so the workspace is not carpeted with empty rooms.
   * Safe to call any time Slack (re)connects.
   *
   * @returns Which teams got a channel this pass
   */
  async reconcileAllTeams(): Promise<{ created: string[]; skipped: number }> {
    const settings = await this.getSettings();
    const result = { created: [] as string[], skipped: 0 };
    // Runs on every (re)connect, when the owner's id is usually known.
    await this.inviteOwnerWhereMissing().catch(() => undefined);
    if (!settings.autoCreate || !this.deps.slack.isConnected()) return result;
    for (const team of await this.deps.storage.getTeams()) {
      if (this.findByTeamId(team.id)) continue;
      if (teamChannelMembers(team).length === 0) {
        result.skipped++;
        continue;
      }
      try {
        await this.ensureTeamChannel(team);
        result.created.push(team.name);
      } catch (err) {
        this.logger.warn('Auto-create team channel failed', { teamId: team.id, teamName: team.name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (result.created.length > 0) {
      this.logger.info('Team channels auto-created for existing teams', { teams: result.created, skippedEmpty: result.skipped });
    }
    return result;
  }

  /**
   * Whether Slack is connected right now (creating a channel needs it).
   *
   * @returns True when connected
   */
  isConnected(): boolean {
    return this.deps.slack.isConnected();
  }

  /** Undo {@link start}. */
  stop(): void {
    if (!this.started) return;
    this.unsubscribeStorage?.();
    this.unsubscribeStorage = null;
    this.unsubscribeIdentity?.();
    this.unsubscribeIdentity = null;
    this.deps.chat.off('chat_message', this.onChatMessage);
    this.started = false;
    for (const pending of this.unanswered.values()) clearTimeout(pending.timer);
    this.unanswered.clear();
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    if (this.pruneInterval) clearInterval(this.pruneInterval);
    this.pruneTimer = null;
    this.pruneInterval = null;
  }

  // -------------------------------------------------------------------------
  // Store
  // -------------------------------------------------------------------------

  /** Read the store from disk once; later calls return the cached copy. */
  private async load(): Promise<SlackTeamChannelsFile> {
    if (this.store) return this.store;
    if (!this.loading) {
      this.loading = safeReadJson<SlackTeamChannelsFile>(this.storePath, EMPTY_STORE).then((raw) => {
        const store: SlackTeamChannelsFile = {
          version: 1,
          autoCreate: raw?.autoCreate !== false,
          channelPrefix: typeof raw?.channelPrefix === 'string' ? raw.channelPrefix : '',
          mappings: Array.isArray(raw?.mappings) ? raw.mappings.filter(isMapping) : [],
        };
        this.store = store;
        return store;
      }).catch((err: unknown) => {
        // Don't cache a failed read (EMFILE, a corrupt file that could not
        // be copied aside): the next call tries again.
        this.loading = null;
        throw err;
      });
    }
    return this.loading;
  }

  private async save(): Promise<void> {
    const store = await this.load();
    await fs.mkdir(path.dirname(this.storePath), { recursive: true });
    await atomicWriteJson(this.storePath, store);
  }

  /**
   * Current settings (auto-create + prefix).
   *
   * @returns The settings half of the store
   */
  async getSettings(): Promise<SlackTeamChannelSettings> {
    const s = await this.load();
    return { autoCreate: s.autoCreate, channelPrefix: s.channelPrefix };
  }

  /**
   * Update settings. Only the keys present in `patch` change.
   *
   * @param patch - Partial settings
   * @returns The settings after the update
   */
  async updateSettings(patch: Partial<SlackTeamChannelSettings>): Promise<SlackTeamChannelSettings> {
    const s = await this.load();
    if (typeof patch.autoCreate === 'boolean') s.autoCreate = patch.autoCreate;
    const prefixGiven = typeof patch.channelPrefix === 'string';
    if (prefixGiven) s.channelPrefix = patch.channelPrefix!.trim();
    await this.save();
    // Saving a prefix is a request to rename, not just a note for the next
    // channel. The existing channels did follow it eventually, because every
    // team save runs syncChannelName and status writes arrive as team saves —
    // so an active team renamed within minutes and an idle one kept the old
    // name indefinitely (owner, 2026-09-21).
    //
    // Reconciled on every save, not only on a change: a prefix saved before
    // this existed would otherwise be stuck, with no way to ask for it again.
    // Re-saving the same value costs nothing — syncChannelName returns
    // without calling Slack when the name already matches.
    if (prefixGiven) await this.applyPrefixToExistingChannels();
    return this.getSettings();
  }

  /**
   * Rename every auto-created channel to match the current prefix.
   *
   * Each one goes through {@link syncChannelName}, so the protections hold:
   * a channel Crewly did not create is left alone, and so is one the owner
   * has renamed by hand. A failure on one channel does not stop the rest —
   * a half-renamed workspace is still better than stopping at the first
   * channel Slack refuses.
   *
   * @returns The channels renamed, old name → new name
   */
  async applyPrefixToExistingChannels(): Promise<Array<{ teamId: string; from: string; to: string }>> {
    const renamed: Array<{ teamId: string; from: string; to: string }> = [];
    const teams = await this.deps.storage.getTeams();
    for (const team of teams) {
      const mapping = this.findByTeamId(team.id);
      if (!mapping) continue;
      const from = mapping.derivedName ?? mapping.slackChannelName;
      try {
        const to = await this.syncChannelName(team, mapping);
        if (to) renamed.push({ teamId: team.id, from, to });
      } catch (error) {
        this.logger.warn('Could not rename a team channel for the new prefix', {
          teamId: team.id,
          channel: from,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (renamed.length > 0) {
      this.logger.info('Team channels renamed for the new prefix', { count: renamed.length });
    }
    return renamed;
  }

  /**
   * All mappings, in creation order.
   *
   * @returns Copies of every mapping
   */
  async listMappings(): Promise<SlackTeamChannelMapping[]> {
    const s = await this.load();
    return s.mappings.map((m) => ({ ...m }));
  }

  /**
   * Mapping for a team, if any. Synchronous read of the cached store — the
   * bridge calls this on every inbound Slack message.
   *
   * @param teamId - Crewly team id
   * @returns The mapping, or null
   */
  findByTeamId(teamId: string): SlackTeamChannelMapping | null {
    return this.store?.mappings.find((m) => m.teamId === teamId) ?? null;
  }

  /**
   * Mapping for a Slack channel, if any (sync, cached store).
   *
   * @param slackChannelId - Slack channel id
   * @returns The mapping, or null
   */
  findBySlackChannelId(slackChannelId: string): SlackTeamChannelMapping | null {
    return this.store?.mappings.find((m) => m.slackChannelId === slackChannelId) ?? null;
  }

  /**
   * Mapping for a Slack channel name (sync, cached store).
   *
   * @param name - Channel name without `#`, case-insensitive
   * @returns The mapping, or null
   */
  findBySlackChannelName(name: string): SlackTeamChannelMapping | null {
    const wanted = name.replace(/^#/, '').toLowerCase();
    return (
      this.store?.mappings.find((m) => (m.slackChannelName ?? '').toLowerCase() === wanted) ??
      this.store?.mappings.find((m) => (m.derivedName ?? '').toLowerCase() === wanted) ??
      null
    );
  }

  /**
   * Mapping for a chat-v2 huddle, if any (sync, cached store).
   *
   * @param chatChannelId - chat-v2 channel id
   * @returns The mapping, or null
   */
  findByChatChannelId(chatChannelId: string): SlackTeamChannelMapping | null {
    return this.store?.mappings.find((m) => m.chatChannelId === chatChannelId) ?? null;
  }

  /**
   * Every non-archived team with its mapping (or null). One call for the
   * Settings UI.
   *
   * @returns Teams in storage order
   */
  async listTeamsWithMappings(): Promise<
    Array<{ teamId: string; teamName: string; memberCount: number; mapping: SlackTeamChannelMapping | null }>
  > {
    await this.load();
    const teams = await this.deps.storage.getTeams();
    return teams
      .filter((t) => !t.archived)
      .map((t) => ({
        teamId: t.id,
        teamName: t.name,
        memberCount: teamChannelMembers(t).length,
        mapping: this.findByTeamId(t.id),
      }));
  }

  /**
   * Look a team up by id.
   *
   * @param teamId - Crewly team id
   * @returns The team, or null
   */
  async getTeam(teamId: string): Promise<Team | null> {
    const teams = await this.deps.storage.getTeams();
    return teams.find((t) => t.id === teamId) ?? null;
  }

  // -------------------------------------------------------------------------
  // Create / link / unlink
  // -------------------------------------------------------------------------

  /**
   * Make sure `team` has a Slack channel and a huddle. Creates the Slack
   * channel unless `slackChannelId` names an existing channel to link.
   * Idempotent: an existing mapping is returned after a roster sync.
   *
   * Linking a channel this machine already maps follows the same two rules
   * as below (a room becomes the team channel; another team's is refused).
   *
   * A channel that already exists under the team's derived name is used, but
   * never as one Crewly created (`autoCreated: false`): it is not renamed with
   * the team and not archived with it. When that channel is one of this
   * machine's ad-hoc rooms, the room BECOMES the team channel: one mapping,
   * the same huddle, its roster plus the team's, and no welcome post. A
   * channel that is another team's is refused.
   *
   * @param team - The team
   * @param options - `slackChannelId` to link an existing channel instead of creating
   * @returns The mapping
   * @throws Error when Slack is not connected or the channel cannot be created/found
   */
  async ensureTeamChannel(
    team: Team,
    options: { slackChannelId?: string } = {},
  ): Promise<SlackTeamChannelMapping> {
    return this.serialised(team.id, async () => {
      await this.load();
      const existing = this.findByTeamId(team.id);
      if (existing) {
        await this.syncTeamMembersNow(team, existing);
        return existing;
      }
      if (!this.deps.slack.isConnected()) {
        throw new Error('Slack is not connected');
      }

      let channel: SlackChannelInfo;
      let autoCreated: boolean;
      let derived: string | undefined;
      let ownerInvited = false;
      if (options.slackChannelId) {
        // A channel this machine already maps keeps one mapping: a room
        // becomes the team's channel, another team's channel is refused.
        const linked = (await this.load()).mappings.find((m) => m.slackChannelId === options.slackChannelId);
        if (linked && !isAdhocMapping(linked)) {
          throw new Error(`#${linked.slackChannelName} is already the channel of another team`);
        }
        if (linked) return this.convertRoomToTeamChannel(linked, team);
        const info = await this.deps.slack.getChannelInfo(options.slackChannelId);
        if (!info) throw new Error(`Slack channel not found: ${options.slackChannelId}`);
        if (info.isArchived) throw new Error(`Slack channel is archived: ${info.name}`);
        await this.deps.slack.joinChannel(info.id).catch((err: unknown) => {
          // Private channels cannot be joined; the bot must be invited by a human.
          this.logger.warn('Could not join linked channel — invite the bot manually', {
            channel: info.name,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        channel = info;
        autoCreated = false;
      } else {
        const store = await this.load();
        derived = slackChannelNameFor(team.name, store.channelPrefix);
        // A room this machine already maps under that name (it may be private,
        // where Slack would only answer name_taken): it becomes the team's.
        const namedRoom = store.mappings.find((m) => isAdhocMapping(m) && !m.slackArchived && m.slackChannelName === derived);
        if (namedRoom) return this.convertRoomToTeamChannel(namedRoom, team);
        channel = await this.deps.slack.createChannel(derived);
        const held = store.mappings.find((m) => m.slackChannelId === channel.id);
        if (held && !isAdhocMapping(held)) {
          throw new Error(`#${channel.name} is already the channel of another team; rename this team or link another channel`);
        }
        if (held) return this.convertRoomToTeamChannel(held, team);
        // Slack handed back a channel that was already there: not ours to
        // rename, re-purpose or archive.
        autoCreated = channel.existed !== true;
        if (autoCreated) {
          ownerInvited = await this.inviteOwner(channel.id, channel.name);
          const purpose = team.description?.trim() || `${productName()} team "${team.name}"`;
          await this.deps.slack.setChannelPurpose(channel.id, purpose).catch((err: unknown) => {
            this.logger.debug('setPurpose failed (non-critical)', {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }

      const members = teamChannelMembers(team);
      const huddle = this.deps.chat.createHuddle({
        name: `#${channel.name}`,
        purpose: `Slack team channel for ${team.name}`,
        // A brand-new team may have no members yet; keep the huddle valid
        // with a placeholder that the first roster sync replaces.
        memberSessions: members.length > 0 ? members.map((m) => m.sessionName) : [`team:${team.id}`],
        principal: { userId: 'system', source: 'oss' },
      });

      const mapping: SlackTeamChannelMapping = {
        teamId: team.id,
        slackChannelId: channel.id,
        slackChannelName: channel.name,
        chatChannelId: huddle.id,
        createdAt: (this.deps.now?.() ?? new Date()).toISOString(),
        autoCreated,
        ...(derived ? { derivedName: derived } : {}),
        ...(ownerInvited ? { ownerInvited: true } : {}),
      };
      const store = await this.load();
      store.mappings.push(mapping);
      await this.save();

      this.logger.info('Team channel ready', {
        teamId: team.id,
        teamName: team.name,
        slackChannel: `#${channel.name}`,
        huddle: huddle.id,
        members: members.length,
        autoCreated,
      });

      await this.postWelcome(mapping, team, members);
      await this.ensureIdentities(team, mapping);
      return mapping;
    });
  }

  /**
   * Turn an ad-hoc room into a team's channel. The mapping is changed in
   * place, so the Slack channel keeps exactly one mapping and its huddle (and
   * with it the conversation so far). The roster is the team's members plus
   * the room's other agents, which stay as guests (`guestSessions`) through
   * every later roster sync; a room entry whose agent no longer exists on
   * this machine is not carried over. Nothing is posted, nobody's
   * bot is removed, and the channel is recorded as not created by Crewly, so
   * it is never renamed or archived with the team.
   *
   * @param room - The ad-hoc mapping (mutated)
   * @param team - The team that takes it
   * @returns The same mapping, now the team's
   */
  private async convertRoomToTeamChannel(room: SlackTeamChannelMapping, team: Team): Promise<SlackTeamChannelMapping> {
    const teamSessions = teamChannelMembers(team).map((m) => m.sessionName);
    // A room entry is left behind only when every team config was read and
    // none lists it; on a partial read it comes along (and is looked at again
    // by the roster syncs).
    const read = await this.readTeamsForGuests();
    const existing = new Set(read.teams.flatMap((t) => teamChannelMembers(t)).map((m) => m.sessionName));
    const guests = [...new Set(room.members ?? [])].filter((s) => !teamSessions.includes(s) && (!read.complete || existing.has(s)));
    const roster = [...teamSessions, ...guests];
    const formerId = room.teamId;
    room.teamId = team.id;
    room.autoCreated = false;
    delete room.derivedName;
    delete room.members;
    delete room.excluded;
    delete room.crewlyAppHintAt;
    if (guests.length > 0) room.guestSessions = guests;
    else delete room.guestSessions;
    delete room.guestMisses;
    if (roster.length > 0) this.deps.chat.setHuddleMembers(room.chatChannelId, roster);
    await this.save();
    this.deps.onRoomsChanged?.();
    this.logger.info('Ad-hoc room became a team channel', {
      teamId: team.id,
      teamName: team.name,
      slackChannel: `#${room.slackChannelName}`,
      was: formerId,
      huddle: room.chatChannelId,
      roster,
      guests,
    });
    await this.ensureIdentities(team, room);
    return room;
  }

  /**
   * Make sure an extra channel for a set of agents exists (solution bundles:
   * e.g. an approvals channel with the lead and the writer). It is stored
   * like an ad-hoc channel (`adhoc:<channelId>` with a member roster), so
   * routing, outbound mirroring and room presence treat it the same way.
   *
   * Idempotent: `existingChannelId`, or an auto-created ad-hoc channel with
   * the same derived name, is reused; its roster gains the given agents.
   * The owner is invited on creation, and agents whose Slack bot is already
   * installed are invited into it.
   *
   * @param input - Channel name, purpose, agent sessions, a known channel id
   * @returns The mapping
   * @throws Error when Slack is not connected or the channel cannot be created
   */
  async ensureAgentChannel(input: {
    name: string;
    purpose: string;
    memberSessions: string[];
    existingChannelId?: string;
    /** Prepend the configured channel prefix (default true). A name the owner typed is used as is. */
    applyPrefix?: boolean;
    /** Link this existing huddle instead of creating one (a Crewly channel made while Slack was off). */
    chatChannelId?: string;
  }): Promise<SlackTeamChannelMapping> {
    const store = await this.load();
    const derived = slackChannelNameFor(input.name, input.applyPrefix === false ? '' : store.channelPrefix);
    return this.serialised(`agent-channel:${derived}`, async () => {
      if (!this.deps.slack.isConnected()) throw new Error('Slack is not connected');
      const current = await this.load();
      // Only a room is reused. A team's channel is never given a room roster
      // (a room that became a team channel keeps its Slack channel and huddle).
      const teamHeld = current.mappings.find(
        (m) => !isAdhocMapping(m) && ((!!input.existingChannelId && m.slackChannelId === input.existingChannelId) || (!!input.chatChannelId && m.chatChannelId === input.chatChannelId)),
      );
      if (teamHeld) throw new Error(`#${teamHeld.slackChannelName} is already linked to a team`);
      let mapping =
        (input.existingChannelId ? current.mappings.find((m) => m.slackChannelId === input.existingChannelId) : undefined) ??
        (input.chatChannelId ? current.mappings.find((m) => m.chatChannelId === input.chatChannelId) : undefined) ??
        current.mappings.find((m) => isAdhocMapping(m) && m.autoCreated && (m.derivedName ?? m.slackChannelName) === derived);
      const sessions = [...new Set(input.memberSessions.filter((s) => !!s))];

      if (mapping) {
        const roster = [...new Set([...(mapping.members ?? []), ...sessions])];
        if (roster.length !== (mapping.members ?? []).length) {
          mapping.members = roster;
          this.deps.chat.setHuddleMembers(mapping.chatChannelId, roster);
          await this.save();
          this.deps.onRoomsChanged?.();
        }
      } else {
        // 2026-10-13: a room another machine created (room-join request): link
        // THAT Slack channel. Asking Slack to create by name could make a
        // second channel when Slack normalised the name differently.
        let channel: SlackChannelInfo;
        if (input.existingChannelId) {
          const found = await this.deps.slack.getChannelInfo(input.existingChannelId);
          if (!found) throw new Error(`Slack channel ${input.existingChannelId} was not found`);
          await this.deps.slack.joinChannel(found.id).catch(() => undefined);
          channel = found;
        } else {
          channel = await this.deps.slack.createChannel(derived);
        }
        // createChannel hands back an existing channel when the name is taken;
        // a team's channel must not be turned into a second room.
        const clash = current.mappings.find((m) => m.slackChannelId === channel.id);
        if (clash) throw new Error(`#${channel.name} is already linked to ${isAdhocMapping(clash) ? 'another channel' : 'a team'}`);
        const ownerInvited = input.existingChannelId ? false : await this.inviteOwner(channel.id, channel.name);
        if (input.purpose.trim()) {
          await this.deps.slack.setChannelPurpose(channel.id, input.purpose.trim()).catch((err: unknown) => {
            this.logger.debug('setPurpose failed (non-critical)', { error: err instanceof Error ? err.message : String(err) });
          });
        }
        let huddle: { id: string };
        if (input.chatChannelId) {
          huddle = { id: input.chatChannelId };
          if (sessions.length > 0) this.deps.chat.setHuddleMembers(input.chatChannelId, sessions);
          this.deps.chat.renameChannelForBridge?.(input.chatChannelId, `#${channel.name}`);
        } else {
          huddle = this.deps.chat.createHuddle({
            name: `#${channel.name}`,
            purpose: input.purpose.trim() || `Slack channel #${channel.name}`,
            memberSessions: sessions.length > 0 ? sessions : [`channel:${channel.id}`],
            principal: { userId: 'system', source: 'oss' },
          });
        }
        mapping = {
          teamId: `${SLACK_TEAM_CHANNEL_CONSTANTS.ADHOC_TEAM_PREFIX}${channel.id}`,
          slackChannelId: channel.id,
          slackChannelName: channel.name,
          chatChannelId: huddle.id,
          createdAt: (this.deps.now?.() ?? new Date()).toISOString(),
          autoCreated: true,
          derivedName: derived,
          members: sessions,
          ...(ownerInvited ? { ownerInvited: true } : {}),
        };
        current.mappings.push(mapping);
        await this.save();
        this.deps.onRoomsChanged?.();
        this.logger.info('Agent channel ready', { slackChannel: `#${channel.name}`, huddle: huddle.id, agents: sessions });
      }

      const identities = this.deps.identities;
      if (identities?.isAvailable()) {
        await identities.load();
        for (const session of mapping.members ?? []) {
          const record = identities.get(session);
          if (record?.status === 'installed' && record.botUserId && !record.invitedTo.includes(mapping.slackChannelId)) {
            await this.inviteBot(mapping, session, record.botUserId);
          }
        }
      }
      return mapping;
    });
  }

  /**
   * Take over a team's mapping from another machine (team move, crewly#1189).
   * Adds it unless this machine already maps the team or the Slack channel, so
   * the arriving team reuses its channel instead of getting a second one.
   *
   * @param mapping - The mapping as the source machine had it
   * @returns True when the mapping was added
   */
  async adoptMapping(mapping: SlackTeamChannelMapping): Promise<boolean> {
    if (!isMapping(mapping)) return false;
    return this.serialised(mapping.teamId, async () => {
      const store = await this.load();
      if (store.mappings.some((m) => m.teamId === mapping.teamId || m.slackChannelId === mapping.slackChannelId)) return false;
      store.mappings.push({ ...mapping });
      await this.save();
      this.logger.info('Team channel adopted from another machine', { teamId: mapping.teamId, slackChannel: `#${mapping.slackChannelName}` });
      return true;
    });
  }

  /**
   * Take over a Crewly channel (ad-hoc mapping) for the agents of a team that
   * moved here. A channel this machine does not know is added as it came. One
   * it already maps (same Slack channel) keeps its own huddle and takes the
   * arriving agents as members, minus any the owner removed here.
   *
   * @param mapping - The ad-hoc mapping, `members` cut to the moved agents
   * @returns The huddle id the channel has on this machine and whether the mapping was added; null for something that is not an ad-hoc mapping
   */
  async adoptAdhocMapping(mapping: SlackTeamChannelMapping): Promise<{ chatChannelId: string; added: boolean } | null> {
    if (!isMapping(mapping) || !isAdhocMapping(mapping)) return null;
    return this.serialised(mapping.teamId, async () => {
      const store = await this.load();
      const existing = store.mappings.find((m) => m.slackChannelId === mapping.slackChannelId || m.teamId === mapping.teamId);
      if (!existing) {
        store.mappings.push({ ...mapping });
        await this.save();
        this.logger.info('Crewly channel adopted from another machine', { slackChannel: `#${mapping.slackChannelName}`, members: mapping.members ?? [] });
        return { chatChannelId: mapping.chatChannelId, added: true };
      }
      const held = new Set(existing.members ?? []);
      const skip = new Set(existing.excluded ?? []);
      const arriving = (mapping.members ?? []).filter((m) => !held.has(m) && !skip.has(m));
      if (arriving.length > 0) {
        existing.members = [...(existing.members ?? []), ...arriving];
        await this.save();
      }
      return { chatChannelId: existing.chatChannelId, added: false };
    });
  }

  /**
   * Remove a team's mapping. Optionally archives the Slack channel; the
   * huddle is always archived (it is Crewly's own object).
   *
   * @param teamId - Crewly team id
   * @param options - `archiveSlackChannel` (default false — leave the humans' channel alone)
   * @returns True when a mapping existed
   */
  async unlinkTeam(teamId: string, options: { archiveSlackChannel?: boolean } = {}): Promise<boolean> {
    return this.serialised(teamId, async () => {
      const store = await this.load();
      const idx = store.mappings.findIndex((m) => m.teamId === teamId);
      if (idx < 0) return false;
      const [mapping] = store.mappings.splice(idx, 1);
      await this.save();
      this.deps.chat.archiveChannelForBridge(mapping.chatChannelId);
      if (options.archiveSlackChannel && this.deps.slack.isConnected()) {
        await this.deps.slack.archiveChannel(mapping.slackChannelId).catch((err: unknown) => {
          this.logger.warn('Could not archive Slack channel', {
            channel: mapping.slackChannelName,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      this.logger.info('Team channel unlinked', {
        teamId,
        slackChannel: `#${mapping.slackChannelName}`,
        archivedSlack: !!options.archiveSlackChannel,
      });
      return true;
    });
  }

  /**
   * Keep an auto-created channel's name in step with its team's.
   *
   * Renaming a team used to leave its Slack channel on the old name for good,
   * so #strategy stayed #strategy after the team became "crewly-strategy-team"
   * and the owner had to rename it by hand (2026-09-20).
   *
   * Three things it will not do. It never touches a channel Crewly did not
   * create — that one is the owner's, linked deliberately. It never touches a
   * channel whose live name has drifted from what Crewly last derived, because
   * that means the owner renamed it themselves and their choice outranks the
   * team name. And it never fails the team update: a rename Slack refuses
   * (the name is taken, the bot lacks the scope) is logged and dropped.
   *
   * Costs nothing on the common path: the derived name is compared against the
   * stored one first, and team-saved events fire on every status write, so
   * asking Slack each time would hammer the API for nothing.
   *
   * @param team - The team, after the change
   * @param mapping - Its mapping
   * @returns The new channel name, or null when nothing was renamed
   */
  async syncChannelName(team: Team, mapping: SlackTeamChannelMapping): Promise<string | null> {
    if (!mapping.autoCreated || isAdhocMapping(mapping)) return null;
    const store = await this.load();
    const desired = slackChannelNameFor(team.name, store.channelPrefix);
    const lastDerived = mapping.derivedName ?? mapping.slackChannelName;
    if (desired === lastDerived) return null;
    if (!this.deps.slack.isConnected()) return null;

    // Only now, on the rare path, ask Slack — and only to check the owner has
    // not renamed it out from under us.
    const live = await this.deps.slack.getChannelInfo(mapping.slackChannelId).catch(() => null);
    if (live && live.name !== lastDerived) {
      this.logger.info('Leaving a channel the owner renamed; recording their name instead', {
        teamId: team.id, ourName: lastDerived, theirName: live.name,
      });
      mapping.slackChannelName = live.name;
      mapping.derivedName = live.name;
      await this.save();
      return null;
    }

    const applied = await this.deps.slack.renameChannel(mapping.slackChannelId, desired);
    if (!applied) return null;
    mapping.slackChannelName = applied;
    mapping.derivedName = desired;
    await this.save();
    this.logger.info('Team channel renamed to follow its team', {
      teamId: team.id, from: lastDerived, to: applied,
    });
    return applied;
  }

  /**
   * Reconcile the huddle roster with the team's current members plus the
   * channel's guests. One sync per team at a time: two team saves in quick
   * succession must not apply their rosters out of order.
   *
   * @param team - The team
   * @param mapping - Its mapping (looked up when omitted)
   * @returns The roster diff, or null when the team is unmapped
   */
  async syncTeamMembers(
    team: Team,
    mapping?: SlackTeamChannelMapping,
  ): Promise<{ added: string[]; removed: string[] } | null> {
    return this.serialised(team.id, () => this.syncTeamMembersNow(team, mapping));
  }

  /**
   * The teams as far as they can be read, for deciding whether a guest's
   * agent still exists.
   *
   * @returns Teams, and whether that is provably all of them
   */
  private async readTeamsForGuests(): Promise<{ teams: Team[]; complete: boolean }> {
    try {
      if (this.deps.storage.getTeamsWithStatus) {
        const read = await this.deps.storage.getTeamsWithStatus();
        // No team at all is never a full picture: a failed read looks the same.
        return { teams: read.teams, complete: read.complete && read.teams.length > 0 };
      }
      return { teams: await this.deps.storage.getTeams(), complete: false };
    } catch {
      return { teams: [], complete: false };
    }
  }

  /**
   * Take off the guest list who no longer belongs on it: a guest that is now
   * a member of the team (certain: the team is in hand), and a guest whose
   * agent has been in no team for `GUEST_GONE_AFTER_MISSES` syncs in a row,
   * each of which read every team config. A partial or empty read never
   * counts, so a transient read failure cannot remove anybody.
   *
   * @param team - The channel's team, as just saved
   * @param m - Its mapping (mutated)
   * @returns True when the mapping changed and must be saved
   */
  private async pruneGuests(team: Team, m: SlackTeamChannelMapping): Promise<boolean> {
    const guests = m.guestSessions ?? [];
    if (guests.length === 0) {
      if (!m.guestMisses) return false;
      delete m.guestMisses;
      return true;
    }
    const own = new Set(teamChannelMembers(team).map((x) => x.sessionName));
    const read = await this.readTeamsForGuests();
    const elsewhere = new Set(read.teams.filter((t) => t.id !== team.id).flatMap((t) => teamChannelMembers(t)).map((x) => x.sessionName));
    const misses: Record<string, number> = { ...(m.guestMisses ?? {}) };
    const kept: string[] = [];
    const joined: string[] = [];
    const gone: string[] = [];
    for (const session of guests) {
      if (own.has(session)) {
        joined.push(session);
        delete misses[session];
        continue;
      }
      if (elsewhere.has(session)) {
        delete misses[session];
      } else if (read.complete) {
        misses[session] = (misses[session] ?? 0) + 1;
        if (misses[session] >= SLACK_TEAM_CHANNEL_GUEST_GONE_AFTER_MISSES) {
          gone.push(session);
          delete misses[session];
          continue;
        }
      }
      kept.push(session);
    }
    const before = JSON.stringify([guests, m.guestMisses ?? {}]);
    if (kept.length > 0) m.guestSessions = kept;
    else delete m.guestSessions;
    if (Object.keys(misses).length > 0) m.guestMisses = misses;
    else delete m.guestMisses;
    if (joined.length > 0 || gone.length > 0) {
      this.logger.info('Team channel guests dropped', { teamId: team.id, joinedTheTeam: joined, agentGone: gone });
    }
    return before !== JSON.stringify([m.guestSessions ?? [], m.guestMisses ?? {}]);
  }

  /** {@link syncTeamMembers}, for a caller that already holds the team's turn. */
  private async syncTeamMembersNow(
    team: Team,
    mapping?: SlackTeamChannelMapping,
  ): Promise<{ added: string[]; removed: string[] } | null> {
    await this.load();
    const m = mapping ?? this.findByTeamId(team.id);
    if (!m) return null;
    const joined = await this.takeInSubTeams(team, m);
    if (joined.changed) await this.save();
    if (await this.pruneGuests(team, m)) await this.save();
    const sessions = [...teamChannelMembers(team).map((x) => x.sessionName), ...(m.guestSessions ?? [])];
    if (sessions.length === 0) return { added: [], removed: [] };
    const diff = this.deps.chat.setHuddleMembers(m.chatChannelId, sessions);
    if (diff.added.length || diff.removed.length) {
      this.logger.info('Team channel roster synced', { teamId: team.id, ...diff });
    }
    await this.ensureIdentities(team, m);
    if (joined.added.length > 0 && this.deps.identities) {
      await this.deps.identities.load();
      for (const session of joined.added) {
        const record = this.deps.identities.get(session);
        if (record?.status === 'installed' && record.botUserId && !record.invitedTo.includes(m.slackChannelId)) await this.inviteBot(m, session, record.botUserId);
      }
    }
    return diff;
  }

  /** The last read of every team for {@link takeInSubTeams}. */
  private underRead: { at: number; read: { teams: Team[]; complete: boolean } } | null = null;

  /**
   * Put the people of the teams under a team on its channel's guest list,
   * and take off those who were there for that reason and have left those
   * teams. Nobody is taken off on a partial read of the teams.
   *
   * @param team - The channel's team
   * @param m - Its mapping (mutated)
   * @returns Whether the mapping changed, and who was added
   */
  private async takeInSubTeams(team: Team, m: SlackTeamChannelMapping): Promise<{ changed: boolean; added: string[] }> {
    // Every status write of a team lands here: the teams are read at most once in a short while.
    const fresh = this.underRead && Date.now() - this.underRead.at < SUB_TEAM_READ_TTL_MS ? this.underRead.read : await this.readTeamsForGuests();
    if (fresh !== this.underRead?.read) this.underRead = { at: Date.now(), read: fresh };
    const read = fresh;
    const before = m.subTeamSessions ?? [];
    if (read.teams.length === 0 && before.length === 0) return { changed: false, added: [] };
    const own = new Set(teamChannelMembers(team).map((x) => x.sessionName));
    const under = sessionsUnderTeam(team, read.teams).filter((s) => !own.has(s));
    const guests = m.guestSessions ?? [];
    const added = under.filter((s) => !guests.includes(s));
    const left = read.complete ? before.filter((s) => !under.includes(s)) : [];
    if (added.length === 0 && left.length === 0) return { changed: false, added: [] };
    const nextGuests = [...guests.filter((s) => !left.includes(s)), ...added];
    const nextUnder = [...before.filter((s) => !left.includes(s)), ...added];
    if (nextGuests.length > 0) m.guestSessions = nextGuests;
    else delete m.guestSessions;
    if (nextUnder.length > 0) m.subTeamSessions = nextUnder;
    else delete m.subTeamSessions;
    this.logger.info('Team channel took in the teams under it', { teamId: team.id, added, left });
    return { changed: true, added };
  }

  /**
   * Bring the channels of the teams above a team up to date: their rosters
   * hold this team's people.
   *
   * @param team - The team that was just saved
   */
  private async syncTeamsAbove(team: Team): Promise<void> {
    if (!team.parentTeamId) return;
    this.underRead = null;
    const teams = await this.deps.storage.getTeams();
    const seen = new Set<string>([team.id]);
    let parent = teams.find((t) => t.id === team.parentTeamId);
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      const above = parent;
      if (!above.archived && this.findByTeamId(above.id)) await this.syncTeamMembers(above);
      parent = above.parentTeamId ? teams.find((t) => t.id === above.parentTeamId) : undefined;
    }
  }

  // -------------------------------------------------------------------------
  // Team lifecycle
  // -------------------------------------------------------------------------

  /**
   * React to a storage event. Public so the bridge/tests can drive it
   * directly; `start()` subscribes it.
   *
   * @param event - The storage event
   */
  async handleStorageEvent(event: StorageEvent): Promise<void> {
    try {
      if (event.kind === 'team-deleted') {
        await this.load();
        // Only a channel Crewly created goes with its team; a linked or
        // pre-existing one is the owner's and is left as it is.
        await this.unlinkTeam(event.teamId, { archiveSlackChannel: this.findByTeamId(event.teamId)?.autoCreated === true });
        return;
      }
      // A team that moved to another machine keeps its Slack channel (Cloud
      // re-points it); the mover unlinks the mapping itself (crewly#1189).
      if (event.kind === 'team-moved-away') return;
      const team = event.team;
      await this.load();
      const mapping = this.findByTeamId(team.id);
      if (team.archived) {
        if (mapping) await this.unlinkTeam(team.id, { archiveSlackChannel: mapping.autoCreated === true });
        return;
      }
      // A team's people also sit in the channels of the teams above it.
      await this.syncTeamsAbove(team).catch((err) => this.logger.warn('Could not sync the channels above a team', { teamId: team.id, error: err instanceof Error ? err.message : String(err) }));
      if (mapping) {
        await this.syncTeamMembers(team, mapping);
        await this.syncChannelName(team, mapping);
        return;
      }
      // Auto-create only for teams that were just created. Every status
      // write (activity monitor, registration) also lands here as a
      // team-saved event; turning each of those into a Slack channel would
      // carpet the workspace with channels for teams that pre-date this
      // feature. Existing teams get a channel from Settings → Team Channels.
      if (!event.created || isRuntimeSmokeTeam(team)) return;
      const settings = await this.getSettings();
      if (!settings.autoCreate || !this.deps.slack.isConnected()) return;
      await this.ensureTeamChannel(team);
    } catch (err) {
      this.logger.warn('Team lifecycle sync failed', {
        kind: event.kind,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // -------------------------------------------------------------------------
  // Inbound (Slack → huddle)
  // -------------------------------------------------------------------------

  /**
   * Post the polite decline for every @'d agent that is dedicated to someone
   * other than the sender (issue #968).
   *
   * @param message - Inbound channel message (from a human)
   * @param mentions - Sessions it addressed
   * @returns The sessions that declined
   */
  private async declineDedicatedMentions(message: SlackIncomingMessage, mentions: readonly string[]): Promise<string[]> {
    const declined: string[] = [];
    for (const sessionName of mentions) {
      const decision = await dedicatedDecisionFor(this.deps.storage, sessionName, {
        slackUserId: message.userId,
        authorAgentSession: message.authorAgentSession,
      });
      if (!decision.decline) continue;
      declined.push(sessionName);
      const botToken = this.deps.identities?.getInstalled(sessionName)?.botToken;
      await this.deps.slack
        .sendMessage({
          channelId: message.channelId,
          text: decision.text,
          threadTs: message.threadTs || message.ts,
          ...(botToken ? { botToken } : {}),
          skipChatV2Mirror: true,
        })
        .catch((err: unknown) => this.logger.warn('Could not post the dedicated-agent decline', { sessionName, error: err instanceof Error ? err.message : String(err) }));
      this.logger.info('Dedicated agent declined a channel message from someone else', { sessionName, slackUserId: message.userId });
    }
    return declined;
  }

  /**
   * Take every @'d agent of a paused team off the list
   * (specs/2026-10-04-team-pause.md): it is not woken; the thread gets one
   * short auto-reply from that agent's bot, at most once per thread.
   *
   * @param message - Inbound channel message
   * @param mentions - Sessions it addressed
   * @param nameOf - Display name of a session
   * @returns The sessions taken off
   */
  private async declinePausedMentions(message: SlackIncomingMessage, mentions: readonly string[], nameOf: (session: string) => string): Promise<string[]> {
    const declined: string[] = [];
    for (const sessionName of mentions) {
      const paused = pausedTeamOfSession(sessionName);
      if (!paused) continue;
      declined.push(sessionName);
      const threadTs = message.threadTs || message.ts;
      if (!pausedThreadNotices.claim(message.channelId, threadTs, paused.teamId)) continue;
      const botToken = this.deps.identities?.getInstalled(sessionName)?.botToken;
      await this.deps.slack
        .sendMessage({
          channelId: message.channelId,
          text: pausedSlackNotice(paused, nameOf(sessionName), { toAgent: !!message.authorAgentSession }),
          threadTs,
          ...(botToken ? { botToken } : {}),
          skipChatV2Mirror: true,
        })
        .catch((err: unknown) => this.logger.warn('Could not post the paused-team notice', { sessionName, error: err instanceof Error ? err.message : String(err) }));
      this.logger.info('Paused agent @-mentioned in Slack — not woken, thread told', { sessionName, team: paused.teamName });
    }
    return declined;
  }

  /**
   * Route an inbound Slack message that arrived in a mapped channel.
   *
   * 1. Persist into the huddle: a top-level Slack message becomes a chat-v2
   *    root carrying `slackThreadTs = ts`; a Slack thread reply is filed
   *    under the root that carries `slackThreadTs = thread_ts` (or becomes
   *    a root itself when that root predates the mapping).
   * 2. Resolve `@name` tokens against the team's members → `mentions`.
   * 3. Dispatch through the chat-v2 dispatcher (`huddle-broadcast`) with
   *    the thread id and the `reply-channel` hint.
   * 4. Answer unknown `@names` in-thread with suggestions.
   *
   * A person's message that @'s only people (Slack users that are not Crewly
   * agents) is recorded as context and dispatched to nobody: no 👀, no
   * placeholder, no ticket, no unanswered-message watch, no suggestion hint.
   *
   * @param message - The inbound Slack message
   * @returns The routing result, or null when the channel is not mapped
   */
  async routeInbound(message: SlackIncomingMessage): Promise<RouteInboundResult | null> {
    await this.load();
    if (message.userId && !message.authorAgentSession) {
      this.rememberHuman(message.userId, [message.user?.realName, message.user?.name]);
      notePerson(message.userId, message.user?.realName || message.user?.name);
    }
    let mapping = this.findBySlackChannelId(message.channelId);
    if (!mapping) mapping = await this.ensureAdhocChannel(message);
    if (!mapping) return null;

    // Slack delivers a channel message to every app in the channel, so a copy
    // that arrived through one of our agents' own apps proves that agent is
    // in the room — whether or not anyone has ever @'d it there. An ad-hoc
    // roster used to be "agents that were @'d here", which left an agent the
    // owner had added to a private channel out of it until someone happened
    // to address it by name.
    const receiving = await this.localReceivingAgent(message);
    if (receiving && isAdhocMapping(mapping) && !(mapping.members ?? []).includes(receiving) && !(mapping.excluded ?? []).includes(receiving)) {
      mapping.members = [...(mapping.members ?? []), receiving];
      this.deps.chat.setHuddleMembers(mapping.chatChannelId, mapping.members);
      await this.save();
      this.deps.onRoomsChanged?.();
    }
    if (message.room) {
      this.lastRooms.set(message.channelId, message.room);
      if (this.lastRooms.size > SLACK_TEAM_CHANNEL_CONSTANTS.SEEN_INBOUND_MAX) {
        const oldest = this.lastRooms.keys().next().value;
        if (oldest !== undefined) this.lastRooms.delete(oldest);
      }
    }

    // A hand-off: the room's router picked one of our agents to answer a
    // message this machine already has. Deliver it again, addressed to that
    // agent, instead of dropping it as a repeat.
    const handoffTo =
      message.handoffTo && (this.deps.isLocalAgent?.(message.handoffTo) ?? true) ? message.handoffTo : null;

    // One Slack message can reach us twice with different event types
    // (`app_mention` for an @'d agent's app plus `message.channels`); the
    // team must see it once — a second copy is acknowledged, not dispatched.
    const seenKey = `${message.channelId}:${message.ts}`;
    const seen = this.seenInbound.get(seenKey);
    // A message the owner typed in Crewly, handed over by routeOwnerPost: its
    // row exists and its Slack copy is already marked as seen, and this is
    // the one time it is routed. Slack's own echo of the copy carries no such
    // id and stays a repeat.
    const ownerPost = !handoffTo ? this.ownerPostsToRoute.get(message.id) ?? null : null;
    if (ownerPost) this.ownerPostsToRoute.delete(message.id);
    if (seen && !handoffTo && !ownerPost) {
      this.logger.debug('Repeated copy of a team channel message — not dispatched again', { key: seenKey });
      return { mapping, message: seen, mentions: [], dispatch: null, duplicate: true };
    }
    if (!handoffTo) {
      if (this.inboundInFlight.has(seenKey) && !ownerPost) {
        this.logger.debug('Second copy of a team channel message arrived while the first is handled — dropped', { key: seenKey });
        return { mapping, message: {} as ChatMessageDTO, mentions: [], dispatch: null, duplicate: true };
      }
      this.inboundInFlight.add(seenKey);
      // Held for a while after the first copy is handled: seenInbound covers the rest.
      setTimeout(() => this.inboundInFlight.delete(seenKey), SLACK_TEAM_CHANNEL_CONSTANTS.INBOUND_IN_FLIGHT_MS).unref?.();
    }

    const channel = this.deps.chat.getChannelForBridge(mapping.chatChannelId);
    if (!channel || channel.archivedAt) {
      this.logger.warn('Mapped huddle missing or archived — dropping mapping', {
        teamId: mapping.teamId,
        huddle: mapping.chatChannelId,
      });
      await this.unlinkTeam(mapping.teamId);
      return null;
    }

    const teams = await this.deps.storage.getTeams();
    const team = teams.find((t) => t.id === mapping.teamId);
    // A team channel resolves @names against its team and its guests; an
    // ad-hoc channel (any Slack channel where an agent bot was @'d) against
    // every local agent.
    const members = team ? teamChannelRoster(team, mapping, teams) : isAdhocMapping(mapping) ? teams.flatMap((t) => teamChannelMembers(t)) : [];
    if (this.deps.identities) await this.deps.identities.load();
    const candidates: MentionCandidate[] = members.map((m) => ({
      name: m.name,
      sessionName: m.sessionName,
      botUserId: this.deps.identities?.get(m.sessionName)?.botUserId,
    }));
    const resolved = resolveSlackMentions(message.text ?? '', candidates);
    if (handoffTo && !resolved.mentions.includes(handoffTo)) resolved.mentions.push(handoffTo);
    // @-mentions of agents on OTHER machines. The resolver only knows local
    // agents, so an @ of Atlas (on the Mac) arrived on the Air as "nobody
    // addressed" and went to Ella, who was awake — the owner asked one agent
    // and two machines could both answer (2026-09-23, #daily-info). Cloud
    // lists every agent the message @'s; one addressed only elsewhere is
    // that machine's to handle.
    const isLocal = (sess: string) => this.deps.isLocalAgent?.(sess) ?? members.some((m) => m.sessionName === sess);
    // An agent named at the start of the message, with no @ ("Aria，帮我…",
    // "Aria, can you…"), is addressed — owner's rule, 2026-10-02. Only agents
    // in this room count: its local members, and the ones Cloud lists on
    // other machines.
    const namedElsewhere: string[] = [];
    if (!handoffTo) {
      const roomLocal = isAdhocMapping(mapping)
        ? candidates.filter((c) => (mapping!.members ?? []).includes(c.sessionName))
        : candidates;
      const roomRemote = (message.room?.members ?? [])
        .filter((m) => !isLocal(localAgentSession(m.agentSession)) && !roomLocal.some((c) => c.sessionName === m.agentSession))
        .map((m) => ({ name: m.displayName, sessionName: m.agentSession }));
      const named = leadingNameMention(message.text ?? '', [...roomLocal, ...roomRemote]);
      if (named && roomLocal.includes(named as MentionCandidate)) {
        if (!resolved.mentions.includes(named.sessionName)) resolved.mentions.push(named.sessionName);
      } else if (named) {
        namedElsewhere.push(named.sessionName);
      }
    }
    // Dedicated agents (issue #968) @'d by anyone but their person: each
    // posts a polite decline from its own bot and is taken off the list —
    // nothing is dispatched to it and it is not woken.
    const declinedDedicated =
      !message.authorAgentSession && message.userId && resolved.mentions.length > 0 ? await this.declineDedicatedMentions(message, resolved.mentions) : [];
    // Agents of a paused team (specs/2026-10-04-team-pause.md) are taken off
    // too: not woken, and the thread is told once.
    const declinedPaused = resolved.mentions.length > 0
      ? await this.declinePausedMentions(message, resolved.mentions.filter((sess) => !declinedDedicated.includes(sess)), (sess) => candidates.find((c) => c.sessionName === sess)?.name ?? sess)
      : [];
    const declinedAll = [...declinedDedicated, ...declinedPaused];
    const declinedOnly = declinedAll.length > 0 && resolved.mentions.every((sess) => declinedAll.includes(sess));
    for (const sess of declinedAll) resolved.mentions.splice(resolved.mentions.indexOf(sess), 1);
    // This machine's orchestrator @'d in a room (2026-10-13, #pro-crewly-marketing:
    // Ella's "<@orc> Steve approved a new team on your machine…" reached the
    // Air, Cloud routed it by `agent-author`, and nobody acted). The orc is
    // deliberately not a room member (leads, rosters and wake-when-all-asleep
    // rely on that), so the resolver never saw it, and the message counted as
    // addressed to nobody here. It is either Cloud's mention list (mapped to
    // the local session name) or the orc's own bot id in the text. The orc is
    // taken out of the agent lists below: it is neither "elsewhere" nor a
    // dispatch target of the huddle.
    const orcSession = CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME;
    const orcBotId = this.deps.identities?.getInstalled(orcSession)?.botUserId;
    const orcAddressed =
      !handoffTo &&
      (!!message.mentionedAgentSessions?.some((sess) => localAgentSession(sess) === orcSession) ||
        (!!orcBotId && (message.text ?? '').includes(`<@${orcBotId}>`)));
    const agentsMentionedViaCloud = [...new Set([...(message.mentionedAgentSessions ?? []), ...namedElsewhere])].filter(
      (sess) => localAgentSession(sess) !== orcSession,
    );
    // Also an agent of THIS machine that is not on this room's roster (a team
    // channel resolves @names against its own team only): it hears the @ through
    // its own bot, and the room's agents must not answer for it (2026-10-14,
    // #crewly-marketing: "@Pia, was this cut by you?" — Pia is on another team —
    // was answered by the room's Dana, then by Pia).
    const mentionedElsewhere = agentsMentionedViaCloud.filter((sess) => !isLocal(sess) || !candidates.some((c) => c.sessionName === sess));
    // Nobody else here is addressed: the orchestrator's own pipeline takes it
    // (it replies in the same Slack thread). Returning null hands the message
    // back to the bridge, the way an unmapped channel message is. Members
    // @'d alongside the orc keep the room path (they answer in the thread).
    if (orcAddressed && resolved.mentions.length === 0 && declinedAll.length === 0 && mentionedElsewhere.length === 0) {
      const orcKey = `${message.channelId}:${message.ts}`;
      // The same message can arrive as two event types; hand it back once.
      if (this.orcHandedBack.has(orcKey)) return { mapping, message: seen ?? ({} as ChatMessageDTO), mentions: [], dispatch: null, duplicate: true };
      this.orcHandedBack.add(orcKey);
      if (this.orcHandedBack.size > SLACK_TEAM_CHANNEL_CONSTANTS.SEEN_INBOUND_MAX) {
        const oldest = this.orcHandedBack.values().next().value;
        if (oldest !== undefined) this.orcHandedBack.delete(oldest);
      }
      this.logger.info("Room message @'s this machine's orchestrator - handed to it", {
        slackChannel: `#${mapping.slackChannelName}`,
        ts: message.ts,
      });
      return null;
    }
    const addressedElsewhereOnly = !handoffTo && resolved.mentions.length === 0 && mentionedElsewhere.length > 0;
    // @-mentions of people: the owner asking a
    // colleague is not a question for the agents (2026-10-01,
    // #course-standardization-team: "@Info 这些课堂视频是…?" in a thread
    // Jordan had been in — Jordan, as last speaker, answered it).
    const peopleMentions = message.authorAgentSession || handoffTo
      ? { userIds: [] as string[], names: [] as string[] }
      : await this.peopleMentions(message, resolved, teams);
    const namedPeople = [...peopleMentions.userIds, ...peopleMentions.names];

    // Thread correlation.
    const slackThreadTs = message.threadTs || message.ts;
    let threadId: string | undefined;
    if (message.threadTs) {
      const root = this.deps.chat.findSlackThreadRoot(mapping.chatChannelId, message.threadTs);
      threadId = root?.id;
    }
    // Typed in Crewly inside a chat thread: that thread, whatever Slack's ts finds.
    if (ownerPost?.threadId) threadId = ownerPost.threadId;

    // A message with no @ of its own may still be one person talking to
    // another: the owner answered a colleague in two messages 35 s apart,
    // only the first carried the @, and the second woke Aria (2026-10-02,
    // #personal-assistant-team). It inherits the people the conversation was
    // addressed to (specs/slack-room-presence.md "Follow-ups of a
    // person-to-person exchange").
    const hasOwnAddressee =
      !!message.authorAgentSession ||
      !!handoffTo ||
      resolved.mentions.length > 0 ||
      resolved.unknown.length > 0 ||
      agentsMentionedViaCloud.length > 0 ||
      namedPeople.length > 0 ||
      SLACK_BROADCAST_MENTION_RE.test(message.text ?? '');
    const exchange = hasOwnAddressee
      ? { inherit: null, recent: [] as string[], request: false }
      : this.personExchangeOf(message, mapping.chatChannelId, threadId);
    const inherited = exchange.inherit;
    const addresseePeople = inherited ? inherited.people : namedPeople;
    const addressedPeopleOnly =
      !addressedElsewhereOnly &&
      resolved.mentions.length === 0 &&
      agentsMentionedViaCloud.length === 0 &&
      addresseePeople.length > 0;

    // A colleague agent on another machine is recorded under its display
    // name, as a user turn: the dispatcher delivers user turns and skips
    // agent turns (self-loop guard), and to this team it IS an outside voice.
    const remoteAgent = message.authorAgentSession ?? null;
    // A colleague (on any machine) spoke here: whatever we were waiting on in
    // this thread has been taken.
    if (remoteAgent) this.noteAgentActivity(message.channelId, message.threadTs ?? null, 'slack');
    const senderId = remoteAgent
      ? `${message.authorDisplayName || remoteAgent} (agent)`
      : message.user?.name || message.userId || 'slack-user';
    // An agent running HERE already has its reply in the huddle (it posted
    // it with reply-channel); its Slack copy only serves to reach the
    // colleagues it @'d, so it is dispatched from a transient turn and not
    // recorded a second time.
    const localAuthor = !!remoteAgent && (this.deps.isLocalAgent?.(remoteAgent) ?? false);
    // The person's display name, for whoever shows this row (the event only
    // carries their id). Never waited for: a name not cached yet is looked up
    // in the background and filled in when the row is read.
    const slackUserName = remoteAgent ? undefined : this.slackAuthorName(message.userId, message.user?.realName || message.user?.name);
    const turn = {
      channelId: mapping.chatChannelId,
      senderType: 'user' as const,
      senderId,
      content: message.text ?? '',
      threadId,
      mentions: resolved.mentions,
      ownerVerified: !message.handoffTo && !remoteAgent && !message.authorAgentSession && isDecisionOwner(message.userId ?? ''),
      metadata: {
        source: 'slack' as const,
        slackChannelId: message.channelId,
        slackThreadTs,
        slackTs: message.ts,
        slackUserId: message.userId,
        ...(slackUserName ? { [SLACK_MESSAGE_DISPLAY_CONSTANTS.USER_NAME_METADATA_KEY]: slackUserName } : {}),
        ...(message.teamId ? { slackTeamId: message.teamId } : {}),
        ...(addresseePeople.length > 0
          ? { [SLACK_TEAM_CHANNEL_CONSTANTS.PEOPLE_MENTIONS_METADATA_KEY]: addresseePeople }
          : {}),
        ...(inherited ? { [SLACK_TEAM_CHANNEL_CONSTANTS.ADDRESSEE_INHERITED_METADATA_KEY]: inherited.reason } : {}),
        ...(agentsMentionedViaCloud.length > 0
          ? { [SLACK_TEAM_CHANNEL_CONSTANTS.AGENT_MENTIONS_METADATA_KEY]: agentsMentionedViaCloud }
          : {}),
        // Marks the row as agent-authored: the commitment-approval gate must
        // never read a colleague agent's post as owner approval (#730).
        ...(remoteAgent ? { [OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION]: remoteAgent } : {}),
      },
    };
    const persisted: ChatMessageDTO = handoffTo && seen
      ? { ...seen, mentions: [...new Set([...(seen.mentions ?? []), handoffTo])] }
      : ownerPost
      ? this.adoptOwnerPost(ownerPost, turn.mentions, turn.metadata)
      : localAuthor
      ? ({
          id: `slack-echo-${message.channelId}-${message.ts}`,
          channelId: mapping.chatChannelId,
          seq: 0,
          senderType: 'user',
          senderId,
          content: turn.content,
          contentType: 'markdown',
          createdAt: Date.now(),
          attachments: [],
          mentions: resolved.mentions,
          threadId,
          metadata: turn.metadata,
        } as ChatMessageDTO)
      : this.deps.chat.recordTurn(turn).message;

    this.seenInbound.set(seenKey, persisted);
    if (this.seenInbound.size > SLACK_TEAM_CHANNEL_CONSTANTS.SEEN_INBOUND_MAX) {
      const oldest = this.seenInbound.keys().next().value;
      if (oldest !== undefined) this.seenInbound.delete(oldest);
    }

    // Route guard (crewly#1015 §7): from here on an owner's message is
    // recorded but not yet delivered. "旧模板是什么" (10-02, #C0C46TTBNNP)
    // was recorded and then nothing — no "routed", no "reached nobody", no
    // watchdog entry: one of the awaits below never settled, and every
    // safeguard sits after them. Each await before dispatch is bounded
    // (ROUTE_STEP_TIMEOUT_MS); a routing that throws, or has not reached
    // dispatch within ROUTE_STALL_MS, is rescued by the unanswered-message
    // fallback. Dispatch itself is never timed (sequential cold starts can
    // take minutes), and a routing that reaches dispatch after a rescue ran
    // stops there — no double delivery.
    const routeGuard =
      !remoteAgent && isOwnerAuthored(message, this.deps.getOwnerUserId?.(), this.deps.slack.getConfig?.())
        ? this.armRouteGuard(message, mapping, persisted, threadId ?? persisted.id)
        : null;
    try {
      // Ad-hoc channels grow their huddle as new agents get @'d there.
      if (isAdhocMapping(mapping) && resolved.mentions.length > 0) {
        const next = [...new Set([...(mapping.members ?? []), ...resolved.mentions])];
        if (next.length !== (mapping.members ?? []).length) {
          mapping.members = next;
          // An explicit @ brings back an agent the owner had removed.
          if (mapping.excluded) {
            mapping.excluded = mapping.excluded.filter((sess) => !next.includes(sess));
            if (mapping.excluded.length === 0) delete mapping.excluded;
          }
          this.deps.chat.setHuddleMembers(mapping.chatChannelId, next);
          await this.save();
          this.deps.onRoomsChanged?.();
        }
      }

      // Who will receive this, and who owes a reply — decided by the same rules
      // delivery uses, but *before* delivery, which can take a minute or two
      // when an agent has to be cold-started. The owner should not look at an
      // unacknowledged message for that long.
      const dispatcherForPlan = this.deps.getDispatcher();
      const presence = await this.bounded(this.roomStateFor(message, mapping, team ?? null), null, 'room presence', message);
      const dispatchOptions = {
        threadId: threadId ?? persisted.id,
        replyVia: 'reply-channel' as const,
        // A local agent's own message (fanned out to the colleagues it @'d)
        // must not come back to its author.
        ...(remoteAgent ? { excludeSessions: [remoteAgent] } : {}),
        ...(presence ? { room: presence.state, ...(presence.line ? { roomPresence: presence.line } : {}) } : {}),
      };
      if (declinedOnly) {
        // Every agent it addressed is dedicated to someone else and declined.
        return { mapping, message: persisted, mentions: [], dispatch: null };
      }
      if (addressedElsewhereOnly) {
        // Kept for context (the next question in the thread may be ours), but
        // no eyes, no placeholder, and nobody here is told.
        this.logger.info('Slack team message addressed to an agent on another machine — recorded, not dispatched', {
          teamId: mapping.teamId,
          slackChannel: `#${mapping.slackChannelName}`,
          mentionedElsewhere,
        });
        return { mapping, message: persisted, mentions: [], dispatch: null };
      }
      if (addressedPeopleOnly) {
        // Context for the agents' next turn in this thread, nothing more. No
        // suggestion hint either: the names were people, not typos.
        if (inherited) {
          this.logger.info('Slack team message continues a person-to-person exchange — recorded, not dispatched', {
            teamId: mapping.teamId,
            slackChannel: `#${mapping.slackChannelName}`,
            addressedTo: inherited.people,
            reason: inherited.reason,
            threaded: !!threadId,
          });
        } else {
          this.logger.info('Slack team message addressed to people, not agents — recorded, not dispatched', {
            teamId: mapping.teamId,
            slackChannel: `#${mapping.slackChannelName}`,
            mentionedUsers: peopleMentions.userIds,
            mentionedNames: peopleMentions.names,
            threaded: !!threadId,
          });
        }
        return { mapping, message: persisted, mentions: [], dispatch: null };
      }

      // One responder per message a person wrote; everyone else listens
      // (specs/2026-10-03-one-responder-per-message.md). Agent-authored posts
      // keep the older fan-out. A step that does not finish still yields a
      // responder: without a pin the dispatcher's rules pick one.
      const oneResponder: OneResponderOptions | null = remoteAgent
        ? null
        : await this.bounded(
            this.oneResponderFor(message, mapping, members, team ?? null, resolved.mentions, handoffTo, threadId, persisted.id),
            {},
            'responder',
            message,
          );
      const routedOptions = oneResponder ? { ...dispatchOptions, oneResponder } : dispatchOptions;

      const planned: Map<string, 'required' | 'optional'> | null = dispatcherForPlan?.planHuddleTargets
        ? await this.bounded(dispatcherForPlan.planHuddleTargets(channel, persisted, routedOptions).catch(() => null), null, 'dispatch plan', message)
        : null;

      // Prompt backstop: who the message (or the exchange it may continue)
      // was meant for, when people are in the picture. A direct request inside
      // the exchange gets a neutral note, and none at all in an assistant or
      // support room, where requests are what the team is there for.
      const peopleAddressing: PeopleAddressing | null =
        namedPeople.length > 0
          ? { kind: 'named-in-message', people: await this.personLabels(namedPeople, message.channelId) }
          : exchange.recent.length > 0 && !(exchange.request && isAssistantRoom(team ?? null, mapping.slackChannelName))
            ? {
                kind: exchange.request ? 'recent-exchange-request' : 'recent-exchange',
                people: await this.personLabels(exchange.recent, message.channelId),
              }
            : null;
      // A recipient told to stay silent by default gets no placeholder and no
      // auto "working on it": both promise a reply the prompt does not ask for.
      const addressedHere = new Set(persisted.mentions ?? []);
      const silentByDefault = (session: string): boolean =>
        isSilentByDefault(peopleAddressing, planned?.get(session) ?? 'optional', addressedHere.has(session));

      // Ticket loop (specs/ticket-loop.md §2): the owner's message goes through
      // the single intake. Started now, awaited just before dispatch, so the
      // receipt and the agent's `[TICKET:…]` marker do not hold up the eyes /
      // placeholders below.
      // Another machine has this message: its agents are awake, it owns the
      // room for it, or Cloud named it to wake someone.
      const heardElsewhere = !!presence && (!!presence.deferredElsewhere || presence.state.awakeElsewhere || !!presence.fallbackElsewhere);
      const ticketPromise = this.intakeTicket(message, mapping, resolved.mentions, planned, handoffTo, remoteAgent, persisted, heardElsewhere);

      await this.bounded(this.acknowledgeSeen(message, mapping, resolved.mentions, planned), undefined, 'seen reaction', message);

      // Agents that must reply get a placeholder straight away — "waking up…"
      // for an idle agent (a cold start is 1–2 minutes), "is working on it…"
      // once it holds the message. Agents that were only told, and may or may
      // not decide to answer, get none: a placeholder is a promise of a reply,
      // and they announce their own with `reply-channel --working` if they
      // take it on. With a plan this covers the case the old heuristic missed —
      // a bare follow-up in a thread, which the last speaker must answer.
      let owing: string[];
      if (planned) {
        // An agent that is asleep and still gets the message is being woken
        // for it — the room's leader when nobody was awake — so it owns the
        // message and the owner should see that at once, not after the one or
        // two minutes a cold start takes (#pro-crewly-marketing, 2026-09-23).
        // Awake agents that were only told announce themselves with --working.
        // The orchestrator is left out: its bot is usually not in the room.
        const isAwake = this.deps.isAgentAwake;
        owing = [...planned]
          .filter(
            ([session, mode]) =>
              mode === 'required' ||
              (isAwake !== undefined && !isAwake(session) && session !== CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME),
          )
          .map(([session]) => session);
      } else {
        owing = resolved.mentions;
        if (owing.length === 0 && !message.threadTs && team) {
          // Same rule as the dispatcher's huddleLeaderFor: the team lead, else the first member.
          // Guests never lead: the lead is looked for among the team's own.
          const leader = teamChannelLeader(team);
          if (leader) owing = [leader.sessionName];
        }
      }
      owing = owing.filter((session) => !silentByDefault(session));
      const typingTargets: Array<{ session: string; key: { agentSession: string; slackChannelId: string; threadTs: string } }> = [];
      if (this.deps.typing) {
        for (const session of owing) {
          // Rescued meanwhile: the hand-off posts its own placeholder.
          if (routeGuard?.rescued()) break;
          const member = members.find((m) => m.sessionName === session);
          const installed = this.deps.identities?.getInstalled(session);
          // Own bot when installed; otherwise the master bot wearing the agent's
          // name/icon — the person should see *something* during a cold start.
          const identity = installed
            ? { botToken: installed.botToken, displayName: member?.name ?? session }
            : { displayName: member?.name ?? session, ...slackIdentityFor(member, session) };
          const key = { agentSession: session, slackChannelId: message.channelId, threadTs: slackThreadTs };
          const awake = this.deps.isAgentAwake ? this.deps.isAgentAwake(session) : true;
          const initialPhase = usageLimitOf(session) ? 'usage_limited' : awake ? 'typing' : 'waking';
          routeGuard?.notePlaceholder(key);
          await this.bounded(this.deps.typing.begin(key, identity, initialPhase, message.ts), null, 'placeholder', message);
          typingTargets.push({ session, key });
        }
      }

      // Recipients who were only told get no placeholder above; the first of
      // them that starts working on an owner's message gets one posted for it
      // by the harness (2026-09-30: Owen, 3.5 min of nothing in #pro-ce).
      const autoWatchCandidates = [
        ...new Set([...(planned ? [...planned.keys()] : []), ...members.map((m) => m.sessionName)]),
      ].filter((session) => !silentByDefault(session));
      const autoWatch =
        this.deps.autoWorking && this.deps.typing && autoWatchCandidates.length > 0 && isOwnerAuthored(message, this.deps.getOwnerUserId?.(), this.deps.slack.getConfig?.())
          ? this.deps.autoWorking.watch({
              slackChannelId: message.channelId,
              threadTs: slackThreadTs,
              sourceTs: message.ts,
              candidates: autoWatchCandidates,
              identityFor: (session) => {
                const member = members.find((m) => m.sessionName === session);
                const installed = this.deps.identities?.getInstalled(session);
                const displayName = member?.name ?? session;
                return installed
                  ? { botToken: installed.botToken, displayName }
                  : { displayName, ...slackIdentityFor(member, session) };
              },
            })
          : null;

      const dispatcher = this.deps.getDispatcher();
      let dispatch: DispatchMessageResult | null = null;
      if (dispatcher) {
        let roster = await this.bounded(
          getSlackDirectoryService()?.rosterLine(message.channelId).catch(() => '') ?? Promise.resolve(''),
          '',
          'room roster',
          message,
        );
        // The directory needs the master bot to list a channel's members; in a
        // private ad-hoc channel it is not a member, so fall back to the local
        // huddle roster (with roles) — enough to answer "who leads this?".
        if (!roster && isAdhocMapping(mapping)) {
          roster = members
            .filter((m) => (mapping.members ?? []).includes(m.sessionName))
            .map((m) => `${m.name} (${teams.find((t) => (t.members ?? []).some((x) => x.id === m.id))?.name ?? '?'}, ${String(m.role)}, this machine)`)
            .join(' · ');
        }
        const ticket = await this.bounded(ticketPromise, null, 'ticket intake', message);
        // The thread as Slack has it — posts by agents on other machines
        // included — rendered per recipient so its own lines are marked.
        const slackContext = await this.bounded(Promise.resolve(message.threadContext), undefined, 'thread context', message);
        // Posts Slack has and this machine never received (an agent on another
        // machine that did not @ anyone here, or one Cloud dropped) go into the
        // local thread too, so a later read of it sees them.
        if (slackContext && !remoteAgent) this.backfillFromSlack(slackContext, mapping.chatChannelId, threadId ?? persisted.threadId ?? undefined, message);
        const bareMentionNote = !remoteAgent && isBareMention(message) ? bareMentionNoteFor(message, await this.pingerName(message)) : null;
        // A rescue already ran (routing stalled before this point): it has
        // handed the message over, so this late routing must not deliver it
        // again, nor arm another unanswered watch.
        if (routeGuard && !routeGuard.dispatchStarting()) {
          this.logger.warn('Owner room message reached dispatch after it was rescued — not dispatching it again', {
            slackChannel: `#${mapping.slackChannelName}`,
            ts: message.ts,
          });
          return { mapping, message: persisted, mentions: resolved.mentions, dispatch: null };
        }
        dispatch = await dispatcher.dispatchMessage(channel, markAndLinkTicket(persisted, ticket), {
          ...routedOptions,
          ...(roster ? { channelRoster: roster } : {}),
          ...(peopleAddressing ? { peopleAddressing } : {}),
          ...(bareMentionNote ? { bareMentionNote } : {}),
          ...(slackContext
            ? {
                slackContextFor: (session: string) => {
                  const block = renderSlackThreadContext(slackContext, {
                    botUserId: this.deps.identities?.get(session)?.botUserId,
                    name: members.find((m) => m.sessionName === session)?.name,
                  });
                  // Where the whole thread lives on this machine, the way the
                  // orchestrator path names its thread file (crewly#1344): the
                  // block is a clipped window, the chat thread is the record.
                  const localThread = threadId ?? persisted.threadId;
                  return block && localThread
                    ? `${block}\n[Full thread: chat channel ${mapping.chatChannelId}, thread ${localThread} — read it with search-chat when the lines above are not enough]`
                    : block;
                },
              }
            : {}),
        });
      } else {
        this.logger.warn('No chat dispatcher wired — message persisted but not delivered', {
          huddle: mapping.chatChannelId,
        });
      }

      if (resolved.unknown.length > 0) {
        await this.postUnknownMentionHint(message, resolved.unknown, candidates);
      }

      autoWatch?.delivered(deliveredSessions(dispatch));

      // Dispatch is done: each placeholder now reflects whether its agent
      // actually holds the message.
      if (this.deps.typing && typingTargets.length > 0) {
        const outcomes = new Map((dispatch?.huddleOutcomes ?? []).map((o) => [o.sessionName, o.dispatched]));
        const deferred = new Set((dispatch?.huddleOutcomes ?? []).filter((o) => o.deferred).map((o) => o.sessionName));
        const queued = new Set((dispatch?.huddleOutcomes ?? []).filter((o) => o.queued).map((o) => o.sessionName));
        for (const { session, key } of typingTargets) {
          const delivered = outcomes.get(session) ?? dispatch?.dispatched ?? false;
          // Reflect when the message was actually queued or held on a usage limit
          // rather than falsely claiming the agent is actively working on it.
          if (delivered && usageLimitOf(session)) await this.deps.typing.setPhase(key, 'usage_limited');
          else if (delivered && (deferred.has(session) || queued.has(session))) await this.deps.typing.setPhase(key, 'queued');
          else if (delivered) await this.deps.typing.setPhase(key, 'typing');
          else await this.deps.typing.fail(key, approvalCardNote(session));
        }
      }

      // An owner message held on a recipient's queue (it is mid-turn) shows
      // the owner that it is busy, whether or not a placeholder was owed:
      // Milo answered four messages ten minutes later and the thread showed
      // nothing meanwhile (2026-10-23, #air-edu-game). Only for a recipient
      // that owes a reply or the message's only recipient — a room broadcast
      // must not grow a line per listener.
      if (this.deps.typing && dispatch?.dispatched && isOwnerAuthored(message, this.deps.getOwnerUserId?.(), this.deps.slack.getConfig?.())) {
        const dispatchedTo = (dispatch.huddleOutcomes ?? []).filter((o) => o.dispatched);
        for (const o of dispatchedTo) {
          if (!o.queued || o.deferred || typingTargets.some((t) => t.session === o.sessionName)) continue;
          if (o.responseMode !== 'required' && dispatchedTo.length !== 1) continue;
          if (o.sessionName === CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME) continue;
          const member = members.find((m) => m.sessionName === o.sessionName);
          const installed = this.deps.identities?.getInstalled(o.sessionName);
          const identity = installed
            ? { botToken: installed.botToken, displayName: member?.name ?? o.sessionName }
            : { displayName: member?.name ?? o.sessionName, ...slackIdentityFor(member, o.sessionName) };
          const key = { agentSession: o.sessionName, slackChannelId: message.channelId, threadTs: slackThreadTs };
          routeGuard?.notePlaceholder(key);
          const phase = usageLimitOf(o.sessionName) ? 'usage_limited' : 'queued';
          await this.bounded(this.deps.typing.begin(key, identity, phase, message.ts), null, 'placeholder', message);
        }
      }

      this.logger.info('Slack team message routed', {
        teamId: mapping.teamId,
        slackChannel: `#${mapping.slackChannelName}`,
        mentions: resolved.mentions,
        ...(mentionedElsewhere.length > 0 ? { mentionedElsewhere } : {}),
        unknown: resolved.unknown.map((u) => u.token),
        strategy: dispatch?.strategy ?? 'none',
        threaded: !!threadId,
        ...(oneResponder
          ? {
              responder: oneResponder.pinned
                ? { session: oneResponder.pinned.session, name: oneResponder.pinned.name ?? null, reason: oneResponder.pinned.reason }
                : (dispatch?.huddleOutcomes ?? []).map((o) => o.sessionName),
              contextOnly: dispatch?.contextOnly ?? [],
            }
          : {}),
      });

      const recipients = deliveredSessions(dispatch);
      const heldBy = (dispatch?.huddleOutcomes ?? []).filter((o) => o.dispatched && o.queued).map((o) => o.sessionName);
      if (oneResponder) this.recordChosenResponders(persisted, dispatch, oneResponder);
      if (dispatch?.dispatched) {
        // Someone here holds it — including a follow-up in a thread we were
        // still waiting on.
        this.settleUnanswered(`${message.channelId}:${slackThreadTs}`);
        // The owner machine of a shared room (others deferred to it) runs the
        // one 90 s fallback: if nobody here answers, its lead is woken.
        const allOptional = (dispatch.huddleOutcomes ?? []).every((o) => o.responseMode !== 'required');
        // With one responder the other awake agents no longer hear it, so an
        // optional responder that stays silent needs the fallback in any room.
        const optionalResponder = !!oneResponder && (dispatch.huddleOutcomes ?? []).length > 0 && allOptional;
        if (((presence?.ownsSharedMessage && allOptional) || optionalResponder) && !handoffTo && isOwnerAuthored(message, this.deps.getOwnerUserId?.(), this.deps.slack.getConfig?.())) {
          this.watchUnanswered(message, mapping, persisted, dispatchOptions.threadId, recipients, heldBy);
        }
      } else if (!remoteAgent) {
        if (oneResponder?.pinned?.reason === 'decision-consumed') {
          // The decision path delivered it to the card's asker; nobody else was
          // meant to get it. (The WARN below read as a lost message, 2026-10-26.)
          this.logger.info('Slack room message was a decision answer; its asker has it', {
            slackChannel: `#${mapping.slackChannelName}`,
            ts: message.ts,
            asker: oneResponder.pinned.answeredBy ?? null,
          });
        } else {
          // Never a silent no-op: say why nobody got it.
          this.logger.warn('Slack room message reached nobody on this machine', {
            teamId: mapping.teamId,
            slackChannel: `#${mapping.slackChannelName}`,
            ts: message.ts,
            planned: planned ? [...planned.keys()] : null,
            failed: (dispatch?.huddleOutcomes ?? []).filter((o) => !o.dispatched).map((o) => o.sessionName),
            awakeHere: presence?.state.awakeHere ?? null,
            awakeElsewhere: presence?.state.awakeElsewhere ?? null,
            wakeWhenAllAsleep: presence?.state.wakeWhenAllAsleep ?? null,
            handoffTo,
            recipients,
          });
        }
        // A message deferred to another machine is watched there, by its
        // owner, only — two machines running the fallback would answer twice.
        // One the decision path consumed, or whose responder runs on another
        // machine, is that path's / machine's to answer.
        // A responder on another machine is watched from the room's owner
        // machine (watchHere): never an owner message without a watcher.
        const pinned = oneResponder?.pinned;
        const watchHere = pinned?.watchHere === true;
        const noteOnly = watchHere && pinned?.watchNoteOnly === true;
        // A card answer consumed by the decision path for an asker on THIS
        // machine is not answered elsewhere: the asker only got a note, which
        // may sit on its queue while it is busy (2026-10-05, D-270: 18 min,
        // no watch). Watched here, so the fallback follows it up.
        const cardAsker = pinned?.reason === 'decision-consumed' && pinned.alreadyHas ? pinned.alreadyHas : null;
        const answeredElsewhere = !!pinned && !pinned.session && !watchHere && !cardAsker;
        const watchable = watchHere || !!cardAsker || (!answeredElsewhere && !presence?.deferredElsewhere && !presence?.fallbackElsewhere);
        if (!handoffTo && watchable && isOwnerAuthored(message, this.deps.getOwnerUserId?.(), this.deps.slack.getConfig?.())) {
          this.watchUnanswered(message, mapping, persisted, dispatchOptions.threadId, recipients, heldBy, noteOnly, cardAsker);
        } else if (!handoffTo && presence?.takeoverBackup && isOwnerAuthored(message, this.deps.getOwnerUserId?.(), this.deps.slack.getConfig?.())) {
          // Deferred to the room's owner machine: if its agent never answers
          // (broken runtime, asleep), this one backup machine takes over.
          this.watchUnanswered(message, mapping, persisted, dispatchOptions.threadId, recipients, heldBy, false, null, true);
        }
      }

      return { mapping, message: persisted, mentions: resolved.mentions, dispatch };
    } catch (err) {
      routeGuard?.fail(err);
      throw err;
    } finally {
      routeGuard?.disarm();
    }
  }

  /**
   * Who answers a person's room message, from data only this layer has
   * (specs/2026-10-03-one-responder-per-message.md §1): the decision path's
   * outcome (a), else — for an un-@'d thread reply — the Slack thread's
   * owner (c). @-mentions (b) and the top-level room rule (d) are applied by
   * the dispatcher. Never throws.
   *
   * @param message - Inbound message
   * @param mapping - Its room
   * @param members - Agents the room resolves names against (local)
   * @param team - The room's team, or null for an ad-hoc room
   * @param mentions - Local agents @'d
   * @param handoffTo - Local agent the message was handed to
   * @returns One-responder options for the dispatcher
   */
  private async oneResponderFor(
    message: SlackIncomingMessage,
    mapping: SlackTeamChannelMapping,
    members: readonly TeamMember[],
    team: Team | null,
    mentions: readonly string[],
    handoffTo: string | null,
    threadId?: string,
    messageId?: string,
  ): Promise<OneResponderOptions> {
    const nameFor = (session: string): string | undefined =>
      members.find((m) => m.sessionName === session)?.name ??
      message.room?.members.find((m) => localAgentSession(m.agentSession) === session)?.displayName;
    const base: OneResponderOptions = { nameFor };
    const isThreadReply = !!message.threadTs && message.threadTs !== message.ts;
    if (handoffTo || !isThreadReply) return base;
    try {
      const roomSessions = team
        ? teamChannelRoster(team, mapping, await this.deps.storage.getTeams()).map((m) => m.sessionName)
        : [...(mapping.members ?? [])];
      const isLocal = (s: string) => this.deps.isLocalAgent?.(s) ?? members.some((m) => m.sessionName === s);
      // Which machine decides when the shared picture is not enough: the
      // #1019 room owner (or Cloud's fallback machine). Without presence this
      // machine is the only one that can.
      const room = message.room ?? null;
      const me = room && this.deps.resolveInstanceId ? await this.deps.resolveInstanceId().catch(() => null) : null;
      // The machine that decides and watches (owner, else fallback, else the
      // lowest instance id). A machine that cannot tell who it is watches
      // anyway: two watchers beat none (the fallback reads Slack first).
      const watcher = room ? roomWatcherInstance(room) : null;
      const ownsRoom = !room || !me || !watcher || watcher === me;
      const isWatcher = !!room && !!me && (!watcher || watcher === me);
      // Cloud named no owner and no fallback machine: the last-resort watcher
      // may be gone, so every machine that received this keeps a note-only
      // watch. So does a machine that cannot tell who it is.
      const lastResort = !!room && !roomOwnerInstance(room) && !room.fallback;
      const noteOnlyHere = !!room && !isWatcher && (!me || lastResort);
      const watchFlags = (): { watchHere?: true; watchNoteOnly?: true } =>
        isWatcher ? { watchHere: true } : noteOnlyHere ? { watchHere: true, watchNoteOnly: true } : {};
      // Not ours to decide: the owner machine applies the room's rules and watches.
      const deferToRoomOwner: OneResponderOptions = { ...base, pinned: { session: null, reason: 'deferred', ...watchFlags() } };
      // Ours to watch, but not to guess: nobody here answers; the 90 s watch does.
      const watchOnly: OneResponderOptions = { ...base, pinned: { session: null, reason: 'deferred', ...watchFlags() } };

      // (a) The decision path: one shared run per Slack message.
      const decision = this.deps.decisionReplyFor
        ? await withinMs(this.deps.decisionReplyFor(message).catch(() => null), ROOM_RESPONDER_CONSTANTS.DECISION_WAIT_MS, null)
        : null;
      if (decision) {
        const askerHere = isLocal(decision.asker) && roomSessions.includes(decision.asker);
        const name = nameFor(decision.asker) ?? decision.asker;
        if (decision.consumed) {
          return {
            ...base,
            pinned: { session: null, answeredBy: decision.asker, name, reason: 'decision-consumed', ...(askerHere ? { alreadyHas: decision.asker } : {}) },
          };
        }
        if (askerHere) return { ...base, pinned: { session: decision.asker, answeredBy: decision.asker, name, reason: 'decision' } };
        // The asker is not in this room and the card is still open: the room's own rules.
      }
      if (mentions.length > 0) return base;

      // (c) The Slack thread's owner — the same answer on every machine.
      const read = await this.slackThreadOwner(message, members, roomSessions, isLocal);
      if (!read.readable) {
        // Machines that cannot read the thread would each guess from their
        // own log: only the room's owner machine does. It answers by the
        // room's rules (the log's last local speaker, else an awake member or
        // the lead) unless its log shows a colleague on another machine spoke
        // last — that machine may answer, and the 90 s watch backs it up.
        // A stale or empty log no longer means "nobody": awake agents here
        // were left silent and the owner got "nobody was awake"
        // (2026-10-05, #book-publish).
        if (!ownsRoom) return deferToRoomOwner;
        if (!room) return base;
        const log = this.localThreadLog(mapping.chatChannelId, threadId, messageId, room, me);
        if (log === 'remote-last') return watchOnly;
        if (log !== 'trusted') {
          this.logger.info('Slack thread unreadable — the room owner answers by its own rules', {
            slackChannel: mapping.slackChannelName ?? message.channelId,
            ts: message.ts,
            log,
          });
        }
        return base;
      }
      if (!read.owner) return base;
      const { agent, via } = read.owner;
      // A remote owner counts only while Cloud shows it awake — an offline,
      // stale or retired machine never answers. Every machine judges by the
      // same snapshot (its own agents included). A card's asker is the
      // exception: its machine's decision path takes the reply.
      const ownerMember = room?.members.find((m) => localAgentSession(m.agentSession) === localAgentSession(agent.session)) ?? null;
      const live = !room || !!ownerMember?.awake;
      if (live || via === 'card') {
        if (agent.local) return { ...base, pinned: { session: agent.session, answeredBy: agent.session, name: agent.name, reason: 'thread-owner' } };
        // An awake asker's machine answers a card through the decision path —
        // no placeholder, no thread post — so a watch here would hand the
        // message to our lead at 90 s and answer it twice. Watch only an
        // asker that is not awake (its machine may be offline).
        const watch = !(via === 'card' && live);
        return { ...base, pinned: { session: null, answeredBy: agent.session, name: agent.name, reason: 'thread-owner', ...(watch ? watchFlags() : {}) } };
      }
      // The thread owner is asleep, but its machine provably has the message
      // (Cloud pushed it there): that machine wakes it, and no agent of
      // another machine answers by its own room rules (crewly#1376: the Air's
      // Rex, not on the team, answered an un-@'d owner message in a thread
      // Atlas on the Mac owned).
      if (room && ownerMember && threadOwnerMachineHasIt(room, ownerMember)) {
        if (agent.local && !isSessionPaused(agent.session)) {
          return { ...base, pinned: { session: agent.session, answeredBy: agent.session, name: agent.name, reason: 'thread-owner' } };
        }
        if (!agent.local) {
          // Waking takes a minute or two: the watcher here only tells the
          // owner if nothing came, and never hands the message to our agents.
          const watch = isWatcher || noteOnlyHere ? { watchHere: true as const, watchNoteOnly: true as const } : {};
          return { ...base, pinned: { session: null, answeredBy: agent.session, name: agent.name, reason: 'thread-owner', ...watch } };
        }
      }
      return ownsRoom ? base : deferToRoomOwner;
    } catch (err) {
      this.logger.warn('Could not choose the responder — using the room rules', {
        slackChannel: mapping.slackChannelName ?? message.channelId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return base;
  }

  /**
   * What this machine's chat log can say about a thread's last speaker when
   * Slack cannot be read. Cloud never forwards other machines' bot posts, so
   * with colleagues on other machines in the room the log is trusted only
   * when its latest agent turn in the thread is local and recent.
   *
   * @param chatChannelId - The huddle
   * @param threadId - The thread root here, when known
   * @param messageId - The message being routed (not counted)
   * @param room - Cloud's room presence
   * @param me - This machine's instance id, when known
   * @returns `trusted` when local rules may answer from the log; `remote-last`
   *   when the log shows a colleague on another machine spoke (or was asked)
   *   last; `stale` / `unknown` when the log cannot say
   */
  private localThreadLog(
    chatChannelId: string,
    threadId: string | undefined,
    messageId: string | undefined,
    room: SlackRoomPresence,
    me: string | null,
  ): 'trusted' | 'remote-last' | 'stale' | 'unknown' {
    const othersInRoom = room.members.some((m) => !me || m.instanceId !== me);
    if (!othersInRoom) return 'trusted';
    if (!threadId || !this.deps.chat.listThreadForBridge) return 'unknown';
    const rows = this.deps.chat.listThreadForBridge(chatChannelId, threadId).filter((r) => r.id !== messageId);
    const isLocal = (s: string) => this.deps.isLocalAgent?.(localAgentSession(s)) ?? false;
    // A person @'d an agent on another machine: that agent's answer (no @
    // of anyone here) never reaches this log, so it cannot name the last speaker.
    const askedElsewhere = (r: ChatMessageDTO): boolean => {
      if (r.senderType !== 'user' || typeof r.metadata?.[OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION] === 'string') return false;
      const named = r.metadata?.[SLACK_TEAM_CHANNEL_CONSTANTS.AGENT_MENTIONS_METADATA_KEY];
      return Array.isArray(named) && named.some((s) => typeof s === 'string' && !isLocal(s));
    };
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      if (askedElsewhere(r)) return 'remote-last';
      const remote = r.senderType === 'user' && typeof r.metadata?.[OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION] === 'string';
      if (r.senderType !== 'agent' && !remote) continue;
      if (remote) return 'remote-last';
      const now = this.deps.now ? this.deps.now().getTime() : Date.now();
      return now - r.createdAt <= ROOM_RESPONDER_CONSTANTS.LOCAL_LOG_FRESH_MS ? 'trusted' : 'stale';
    }
    return 'unknown';
  }

  /**
   * Record on the owner's row who was chosen to answer it — the reply gate
   * holds only a post that repeats what one of them already said.
   *
   * @param persisted - The owner's huddle row
   * @param dispatch - What was delivered here
   * @param one - The one-responder options used
   */
  private recordChosenResponders(persisted: ChatMessageDTO, dispatch: DispatchMessageResult | null, one: OneResponderOptions): void {
    const chosen = [
      ...new Set([
        ...(dispatch?.huddleOutcomes ?? []).filter((o) => o.dispatched).map((o) => o.sessionName),
        ...(one.pinned?.answeredBy ? [one.pinned.answeredBy] : []),
      ]),
    ];
    if (chosen.length === 0 || !this.deps.chat.updateMessageMetadata) return;
    try {
      this.deps.chat.updateMessageMetadata(persisted.id, { [ROOM_RESPONDER_CONSTANTS.CHOSEN_RESPONDERS_METADATA_KEY]: chosen });
    } catch {
      // The gate then holds nothing for this message: never worse than before.
    }
  }

  /**
   * The owner of the Slack thread a message replies in, read from Slack
   * (`message.threadContext`), so every machine names the same agent. Null
   * owner when no agent has spoken in it; `readable: false` when the thread
   * could not be read in time.
   *
   * @param message - Inbound thread reply
   * @param members - Local agents the room resolves names against
   * @param roomSessions - This machine's room members
   * @param isLocal - Whether a session runs here
   * @returns The thread owner, or null
   */
  private async slackThreadOwner(
    message: SlackIncomingMessage,
    members: readonly TeamMember[],
    roomSessions: readonly string[],
    isLocal: (session: string) => boolean,
  ): Promise<{ readable: boolean; owner: SlackThreadOwner | null }> {
    let ctx = message.threadContext
      ? await withinMs(message.threadContext, ROOM_RESPONDER_CONSTANTS.THREAD_CONTEXT_WAIT_MS, null)
      : null;
    if (!ctx && this.deps.readThreadContext) {
      // One retry after a short pause; a rate limit's retry-after is waited
      // out too, up to THREAD_READ_RETRY_MAX_WAIT_MS in all.
      const backoff = ROOM_RESPONDER_CONSTANTS.THREAD_READ_RETRY_BACKOFF_MS;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, backoff);
        t.unref?.();
      });
      const maxWaitMs = ROOM_RESPONDER_CONSTANTS.THREAD_READ_RETRY_MAX_WAIT_MS - backoff;
      ctx = await withinMs(
        this.deps.readThreadContext(message, { maxWaitMs }).catch(() => null),
        ROOM_RESPONDER_CONSTANTS.THREAD_CONTEXT_WAIT_MS + maxWaitMs,
        null,
      );
    }
    if (!ctx) return { readable: false, owner: null };
    const local = members
      .filter((m) => roomSessions.includes(m.sessionName))
      .map((m) => ({ session: m.sessionName, name: m.name, botUserId: this.deps.identities?.get(m.sessionName)?.botUserId ?? null }));
    const remote = (message.room?.members ?? [])
      .filter((m) => !isLocal(localAgentSession(m.agentSession)))
      .map((m) => ({ session: m.agentSession, name: m.displayName }));
    return { readable: true, owner: threadOwnerFromSlack(ctx, buildRoomAgentDirectory({ local, remote })) };
  }

  /**
   * The owner thread an agent is about to post into has gone quiet: the
   * owner last wrote in it longer ago than STALE_OWNER_THREAD_MS. A post
   * there reads with no context (2026-10-19, Ella's Reddit summary).
   *
   * @param input - Conversation and the thread the agent named (message id or Slack thread key)
   * @param now - Current time (epoch ms)
   * @returns When the owner last wrote there, or null when the thread is fresh, not a room thread, or the owner never wrote in it
   */
  async staleOwnerThread(input: { conversationId: string; thread?: string | null }, now: number = Date.now()): Promise<{ lastOwnerAt: number } | null> {
    try {
      await this.load();
      const mapping = (this.store?.mappings ?? []).find((m) => m.chatChannelId === input.conversationId);
      const raw = input.thread?.trim();
      if (!mapping || !raw || !this.deps.chat.listThreadForBridge) return null;
      let rootId: string | undefined;
      const named = this.deps.chat.getMessageForBridge(raw);
      if (named && named.channelId === input.conversationId) rootId = named.threadId ?? named.id;
      const key = parseSlackThreadKey(raw);
      if (!rootId && key && key.slackChannelId === mapping.slackChannelId) {
        rootId = this.deps.chat.findSlackThreadRoot(input.conversationId, key.threadTs)?.id;
      }
      if (!rootId) return null;
      const lastOwnerAt = lastOwnerMessageAt(this.deps.chat.listThreadForBridge(input.conversationId, rootId));
      if (lastOwnerAt === null || now - lastOwnerAt <= ROOM_RESPONDER_CONSTANTS.STALE_OWNER_THREAD_MS) return null;
      return { lastOwnerAt };
    } catch {
      // A backstop: never block a post because the lookup failed.
      return null;
    }
  }

  /**
   * The reply gate (specs/2026-10-03-one-responder-per-message.md §2): an
   * agent is about to post in a room thread where a different agent already
   * answered the owner's latest message. Reads this machine's huddle thread
   * only — no Slack call.
   *
   * @param input - Conversation (huddle id), the thread named (huddle message id or Slack thread key), and the agent
   * @returns The earlier answer when the post should be held, else null
   */
  async heldReplyFor(input: { conversationId: string; thread?: string | null; agentSession: string }): Promise<PriorRoomAnswer | null> {
    try {
      await this.load();
      const mapping = (this.store?.mappings ?? []).find((m) => m.chatChannelId === input.conversationId);
      const raw = input.thread?.trim();
      if (!mapping || !raw || !this.deps.chat.listThreadForBridge) return null;
      let rootId: string | undefined;
      const named = this.deps.chat.getMessageForBridge(raw);
      if (named && named.channelId === input.conversationId) rootId = named.threadId ?? named.id;
      const key = parseSlackThreadKey(raw);
      if (!rootId && key && key.slackChannelId === mapping.slackChannelId) {
        rootId = this.deps.chat.findSlackThreadRoot(input.conversationId, key.threadTs)?.id;
      }
      if (!rootId) return null;
      // Work delegated from this thread is answered here by its agent, even
      // after the lead already replied (crewly#1083).
      const rootTs = key?.threadTs ?? stringField(this.deps.chat.getMessageForBridge(rootId)?.metadata, 'slackThreadTs');
      if (rootTs && this.deps.delegatedInThread && (await this.deps.delegatedInThread(input.agentSession, mapping.slackChannelId, rootTs).catch(() => false))) {
        return null;
      }
      const thread = this.deps.chat.listThreadForBridge(input.conversationId, rootId).slice(-ROOM_RESPONDER_CONSTANTS.GATE_THREAD_SCAN);
      const local = (await this.deps.storage.getTeams()).flatMap((t) => teamChannelMembers(t));
      const nameFor = (s: string): string | undefined =>
        local.find((m) => m.sessionName === s)?.name ??
        this.lastRooms.get(mapping.slackChannelId)?.members.find((m) => localAgentSession(m.agentSession) === s)?.displayName;
      return ownAppCommentAnswer(thread, input.agentSession, nameFor(input.agentSession)) ?? findPriorRoomAnswer(thread, input.agentSession, nameFor);
    } catch {
      // The gate is a backstop: never block a reply because it failed.
      return null;
    }
  }

  /**
   * Hold an owner's room message that reached nobody here until an agent
   * takes it — on this machine or another — or the fallback runs.
   *
   * @param message - The inbound Slack message
   * @param mapping - Its channel mapping
   * @param persisted - The huddle row it was recorded as
   * @param threadId - Huddle thread the replies land in
   */
  private watchUnanswered(
    message: SlackIncomingMessage,
    mapping: SlackTeamChannelMapping,
    persisted: ChatMessageDTO,
    threadId: string,
    recipients: string[] = [],
    heldBy: string[] = [],
    noteOnly = false,
    decisionAsker: string | null = null,
    takeover = false,
  ): void {
    const threadTs = message.threadTs || message.ts;
    const key = `${message.channelId}:${threadTs}`;
    this.settleUnanswered(key);
    const waitMs = takeover
      ? SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_TAKEOVER_WATCH_MS
      : noteOnly ? ROOM_RESPONDER_CONSTANTS.NOTE_ONLY_WATCH_MS : SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_UNANSWERED_FALLBACK_MS;
    const timer = setTimeout(() => {
      void this.runUnansweredFallback(key);
    }, waitMs);
    timer.unref?.();
    const armedAt = Date.now();
    this.unanswered.set(key, {
      message,
      chatChannelId: mapping.chatChannelId,
      slackChannelId: message.channelId,
      threadTs,
      threadId,
      messageId: persisted.id,
      recipients,
      ...(heldBy.length > 0 ? { heldBy } : {}),
      ...(noteOnly ? { noteOnly: true } : {}),
      ...(decisionAsker ? { decisionAsker } : {}),
      ...(takeover ? { takeover: true } : {}),
      armedAt,
      dueAt: armedAt + waitMs,
      timer,
    });
    this.persistUnanswered();
  }

  /**
   * Keep a takeover watch going for another ROOM_TAKEOVER_WATCH_MS: the
   * thread holds only a "working on it" placeholder so far.
   *
   * @param key - `slackChannel:threadTs` of the waiting message
   * @param pending - The watch that just fired
   * @param rechecks - Looks taken so far, this one included
   */
  private rearmTakeover(key: string, pending: UnansweredRoomMessage, rechecks: number): void {
    const waitMs = SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_TAKEOVER_WATCH_MS;
    const timer = setTimeout(() => {
      void this.runUnansweredFallback(key);
    }, waitMs);
    timer.unref?.();
    const armedAt = Date.now();
    this.unanswered.set(key, { ...pending, placeholderRechecks: rechecks, armedAt, dueAt: armedAt + waitMs, timer });
    this.persistUnanswered();
  }

  /** Stop waiting on a message: someone has it. */
  private settleUnanswered(key: string): void {
    const pending = this.unanswered.get(key);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    this.unanswered.delete(key);
    this.persistUnanswered();
  }

  /** @returns Where pending watches are kept across restarts */
  private unansweredStorePath(): string {
    return this.deps.unansweredStorePath ?? path.join(path.dirname(this.storePath), SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_UNANSWERED_STORE_FILENAME);
  }

  private unansweredWrite: Promise<void> = Promise.resolve();

  /**
   * Write the pending watches (those with a timer) to disk, serialised and
   * best-effort: a watch armed seconds before a restart must not vanish
   * with its timer.
   */
  private persistUnanswered(): void {
    if (!this.started) return;
    const rows: StoredUnansweredRoomMessage[] = [];
    for (const [key, p] of this.unanswered) {
      if (!p.timer) continue;
      const { timer: _timer, ...rest } = p;
      void _timer;
      const message = { ...rest.message };
      delete message.threadContext;
      rows.push({ ...rest, message, key, armedAt: p.armedAt ?? Date.now(), dueAt: p.dueAt ?? Date.now() });
    }
    const file = this.unansweredStorePath();
    this.unansweredWrite = this.unansweredWrite
      .then(async () => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await atomicWriteJson(file, { version: 1, watches: rows });
      })
      .catch((err: unknown) =>
        this.logger.warn('Could not persist pending unanswered-message watches', { error: err instanceof Error ? err.message : String(err) }),
      );
  }

  /**
   * Re-arm the watches pending when the process last stopped. Each fires at
   * its original due time, but no sooner than a grace period after boot;
   * one older than the restore limit is dropped (the owner-message
   * watchdog, also persisted, owns long waits).
   */
  private async restoreUnanswered(): Promise<void> {
    const raw = await safeReadJson<{ watches?: StoredUnansweredRoomMessage[] } | null>(this.unansweredStorePath(), null).catch(() => null);
    const rows = Array.isArray(raw?.watches) ? raw.watches : [];
    const now = Date.now();
    let restored = 0;
    for (const row of rows) {
      if (!row || typeof row.key !== 'string' || !row.message || typeof row.armedAt !== 'number') continue;
      if (this.unanswered.has(row.key)) continue;
      if (now - row.armedAt > SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_UNANSWERED_RESTORE_MAX_AGE_MS) {
        this.logger.info('Dropped a pending unanswered-message watch from before the restart — too old', { key: row.key });
        continue;
      }
      const due = typeof row.dueAt === 'number' ? row.dueAt : row.armedAt + SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_UNANSWERED_FALLBACK_MS;
      const delay = Math.max(due - now, SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_UNANSWERED_RESTORE_GRACE_MS);
      const { key, ...entry } = row;
      const timer = setTimeout(() => {
        void this.runUnansweredFallback(key);
      }, delay);
      timer.unref?.();
      this.unanswered.set(key, { ...entry, timer });
      restored += 1;
    }
    if (restored > 0) {
      this.logger.info('Restored pending unanswered-message watches from before the restart', { restored });
      this.persistUnanswered();
    }
  }

  /**
   * Arm the route guard for an owner's room message that was just recorded
   * (crewly#1015 §7). `dispatchStarting` right before dispatch: it stops the
   * timer and answers false when a rescue already ran (the caller must not
   * dispatch then). `fail` when routing threw — a rescue only when dispatch
   * had not started. `disarm` when routing finished. Not at dispatch within
   * ROUTE_STALL_MS → the message is rescued.
   *
   * @param message - The inbound Slack message
   * @param mapping - Its room
   * @param persisted - The huddle row it was recorded as
   * @param threadId - Huddle thread the replies land in
   * @returns The guard
   */
  private armRouteGuard(
    message: SlackIncomingMessage,
    mapping: SlackTeamChannelMapping,
    persisted: ChatMessageDTO,
    threadId: string,
  ): {
    disarm: () => void;
    fail: (err: unknown) => void;
    dispatchStarting: () => boolean;
    rescued: () => boolean;
    notePlaceholder: (key: TypingKeyParts) => void;
  } {
    let done = false;
    let rescued = false;
    const placeholders: TypingKeyParts[] = [];
    const rescue = (why: 'stalled' | 'failed', err?: unknown): void => {
      if (done) return;
      done = true;
      rescued = true;
      clearTimeout(timer);
      this.logger.error(
        why === 'stalled'
          ? 'Owner room message routing has not finished — rescuing it with the unanswered-message fallback'
          : 'Owner room message routing failed — rescuing it with the unanswered-message fallback',
        {
          slackChannel: `#${mapping.slackChannelName}`,
          ts: message.ts,
          threaded: !!message.threadTs,
          handoff: message.handoffTo ?? null,
          ...(err !== undefined ? { error: err instanceof Error ? err.message : String(err) } : {}),
        },
      );
      // The original routing's placeholders come down first (quietly): the
      // hand-off posts its own, and a placeholder of an agent that never
      // got the message would promise an answer nobody owes.
      const withdraw = async (): Promise<void> => {
        for (const key of placeholders.splice(0)) {
          await this.deps.typing?.withdraw?.(key).catch(() => 0);
        }
      };
      void withdraw()
        .then(() => this.rescueUnroutedMessage(message, mapping, persisted, threadId))
        .catch((rescueErr: unknown) =>
        this.logger.error('Could not rescue an unrouted owner room message', {
          ts: message.ts,
          error: rescueErr instanceof Error ? rescueErr.message : String(rescueErr),
        }),
      );
    };
    const timer = setTimeout(() => rescue('stalled'), this.routeStallMs());
    timer.unref?.();
    return {
      disarm: () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
      },
      // After dispatch started, a throw is not an undelivered message:
      // rescuing then could deliver it twice.
      fail: (err) => rescue('failed', err),
      rescued: () => rescued,
      notePlaceholder: (key) => {
        if (!rescued) placeholders.push(key);
      },
      dispatchStarting: () => {
        if (rescued) return false;
        done = true;
        clearTimeout(timer);
        return true;
      },
    };
  }

  /**
   * Wait for a routing step at most ROUTE_STEP_TIMEOUT_MS; on timeout (or a
   * rejection) go on with `fallback` and say so. Only for steps before
   * dispatch that routing can do without (crewly#1015 §7).
   *
   * @param step - The step
   * @param fallback - Value used when it does not settle in time
   * @param label - For the log
   * @param message - The message being routed (for the log)
   * @returns The step's value, or the fallback
   */
  /**
   * Record the Slack thread's posts this machine never received into the
   * local chat thread, as their real authors (`source: 'slack'`,
   * `slackBackfill: true`): a person's post under their name, a colleague
   * agent on another machine as `<Name> (agent)` with its session — the
   * same shape a forwarded post has. This machine's own agents (already in
   * the thread as agent rows), foreign bots and the workspace bot are left
   * out, and so is anything already recorded (by Slack ts). Rows are added
   * after the message being delivered (the store orders by arrival); their
   * `slackTs` keeps the real order. Never throws, never dispatches.
   *
   * 2026-10-08, #content-team: three of Rex's posts (the Air) never reached
   * the Mac. Ella, pinged with no text, read the local thread, found nothing
   * open and answered another topic.
   *
   * @param ctx - The thread as Slack has it (before the message)
   * @param chatChannelId - The room's chat channel
   * @param threadId - The local thread (root message id); nothing is recorded without one
   * @param message - The message being delivered
   * @returns How many posts were recorded
   */
  backfillFromSlack(ctx: SlackThreadContext, chatChannelId: string, threadId: string | undefined, message: SlackIncomingMessage): number {
    const has = this.deps.chat.hasSlackMessageForBridge?.bind(this.deps.chat);
    if (ctx.kind !== 'thread' || !threadId || !has) return 0;
    const threadTs = ctx.threadTs ?? message.threadTs;
    if (!threadTs) return 0;
    const recorded: string[] = [];
    for (const m of ctx.messages) {
      if (m.ts === message.ts || m.ts === threadTs || !m.text.trim()) continue;
      try {
        if (has(message.channelId, m.ts)) continue;
        let senderId: string;
        let remote: string | null = null;
        if (m.isBot) {
          const session = m.userId ? (this.deps.identities?.findByBotUserId?.(m.userId) ?? null) : null;
          if (!session) continue;
          if (this.deps.isLocalAgent?.(localAgentSession(session)) ?? true) continue;
          senderId = `${m.authorName} (agent)`;
          remote = session;
        } else {
          senderId = m.authorName || m.userId || 'slack-user';
        }
        const slackUserName = m.isBot ? undefined : this.slackAuthorName(m.userId, m.authorName);
        this.deps.chat.recordTurn({
          channelId: chatChannelId,
          senderType: 'user',
          senderId,
          content: m.text,
          threadId,
          // A backfilled row is dated now, so only a post that is still recent
          // can count as the owner saying it now.
          ownerVerified: !m.isBot && isRecentSlackTs(m.ts, SLACK_THREAD_CONTEXT_CONSTANTS.BACKFILL_OWNER_MAX_AGE_MS) && isDecisionOwner(m.userId ?? ''),
          metadata: {
            source: 'slack',
            slackChannelId: message.channelId,
            slackThreadTs: threadTs,
            slackTs: m.ts,
            ...(m.userId ? { slackUserId: m.userId } : {}),
            ...(slackUserName ? { [SLACK_MESSAGE_DISPLAY_CONSTANTS.USER_NAME_METADATA_KEY]: slackUserName } : {}),
            // The files as data (the text only names them): a reader draws a
            // card, and the bytes are fetched from Slack when it is opened.
            ...(m.files && m.files.length > 0 ? { [SLACK_MESSAGE_DISPLAY_CONSTANTS.FILES_METADATA_KEY]: m.files } : {}),
            ...(message.teamId ? { slackTeamId: message.teamId } : {}),
            [SLACK_THREAD_CONTEXT_CONSTANTS.BACKFILL_METADATA_KEY]: true,
            // Agent-authored: never read as the owner's approval (#730).
            ...(remote ? { [OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION]: remote } : {}),
          },
        });
        recorded.push(m.ts);
      } catch (err) {
        this.logger.warn('Could not record a Slack thread post this machine missed', {
          slackChannelId: message.channelId,
          threadTs,
          ts: m.ts,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (recorded.length > 0) {
      this.logger.info('Recorded Slack thread posts this machine never received', {
        slackChannelId: message.channelId,
        threadTs,
        count: recorded.length,
        ts: recorded,
      });
    }
    return recorded.length;
  }

  /**
   * A Slack author's display name for a chat row, without waiting for Slack:
   * the name that came with the post, else the cached one. An unknown name is
   * looked up in the background. Never throws.
   *
   * @param userId - Slack user id
   * @param given - Name the post came with (may be the id itself)
   * @returns The name, or undefined when it is not known yet
   */
  private slackAuthorName(userId: string | undefined, given: string | undefined): string | undefined {
    try {
      const names = getSlackUserNames();
      const name = (given ?? '').trim();
      if (name && name !== userId && !isRawSlackUserId(name)) {
        names.remember(userId, name);
        return name;
      }
      const cached = names.peek(userId);
      if (!cached) names.warm(userId);
      return cached;
    } catch {
      return undefined;
    }
  }

  /**
   * Who sent a message, by name, for a one-line note. Never throws.
   *
   * @param message - Inbound Slack message
   * @returns Their name, or "The owner" / "Someone" when it cannot be read
   */
  private async pingerName(message: SlackIncomingMessage): Promise<string> {
    const known = message.user?.realName || message.user?.name;
    if (known && known !== message.userId) return known;
    const fallback = isOwnerAuthored(message, this.deps.getOwnerUserId?.(), this.deps.slack.getConfig?.()) ? 'The owner' : 'Someone';
    if (!message.userId || !this.deps.slack.getUserInfo) return fallback;
    const info = await this.bounded(this.deps.slack.getUserInfo(message.userId).catch(() => null), null, 'sender name', message);
    const name = info?.realName && info.realName !== message.userId ? info.realName : info?.name && info.name !== message.userId ? info.name : '';
    return name || fallback;
  }

  private async bounded<T>(step: Promise<T>, fallback: T, label: string, message: SlackIncomingMessage): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), this.windowMs(SLACK_TEAM_CHANNEL_CONSTANTS.ROUTE_STEP_TIMEOUT_ENV, SLACK_TEAM_CHANNEL_CONSTANTS.ROUTE_STEP_TIMEOUT_MS));
      (timer as { unref?: () => void }).unref?.();
    });
    try {
      const out = await Promise.race([step.then((value) => ({ value })), timeout]);
      if ('timedOut' in out) {
        this.logger.warn('A routing step did not finish in time — going on without it', { step: label, ts: message.ts });
        return fallback;
      }
      return out.value;
    } catch (err) {
      this.logger.warn('A routing step failed — going on without it', { step: label, ts: message.ts, error: err instanceof Error ? err.message : String(err) });
      return fallback;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** @returns How long routing may take before the guard rescues the message (env override for tests). */
  private routeStallMs(): number {
    return this.windowMs(SLACK_TEAM_CHANNEL_CONSTANTS.ROUTE_STALL_ENV, SLACK_TEAM_CHANNEL_CONSTANTS.ROUTE_STALL_MS);
  }

  /**
   * Rescue an owner's room message whose routing stalled or failed: the
   * unanswered-message fallback runs at once (the room lead here is handed
   * the message). A message that was itself such a hand-off is not handed
   * over again: the owner is told in the thread.
   *
   * @param message - The inbound Slack message
   * @param mapping - Its room
   * @param persisted - The huddle row
   * @param threadId - Huddle thread the replies land in
   */
  private async rescueUnroutedMessage(
    message: SlackIncomingMessage,
    mapping: SlackTeamChannelMapping,
    persisted: ChatMessageDTO,
    threadId: string,
  ): Promise<void> {
    const threadTs = message.threadTs || message.ts;
    const key = `${message.channelId}:${threadTs}`;
    const pending: UnansweredRoomMessage = {
      // The hand-off does without the Slack thread context: reading it may
      // be what got stuck.
      message: { ...message, threadContext: undefined },
      chatChannelId: mapping.chatChannelId,
      slackChannelId: message.channelId,
      threadTs,
      threadId,
      messageId: persisted.id,
      recipients: [],
      note: SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_ROUTE_STALLED_NOTE,
    };
    if (message.handoffTo) {
      await this.postUnansweredNote(pending, mapping);
      return;
    }
    this.settleUnanswered(key);
    this.unanswered.set(key, pending);
    await this.runUnansweredFallback(key);
  }

  /**
   * An agent spoke in a room — any message we were waiting on in that
   * thread (or the room, for a top-level post) has been taken.
   *
   * @param channelId - Huddle id (`here`) or Slack channel id (`slack`)
   * @param thread - Huddle thread id (`here`) or Slack thread ts (`slack`); null for top level
   * @param via - Where the activity was seen
   */
  private noteAgentActivity(channelId: string, thread: string | null, via: 'here' | 'slack'): void {
    for (const [key, pending] of this.unanswered) {
      const sameRoom = via === 'here' ? pending.chatChannelId === channelId : pending.slackChannelId === channelId;
      if (!sameRoom) continue;
      const sameThread = thread === null || (via === 'here' ? thread === pending.threadId || thread === pending.messageId : thread === pending.threadTs);
      if (sameThread) this.settleUnanswered(key);
    }
  }

  /**
   * Nobody took an owner's room message in time: wake the room's lead on
   * this machine and hand it the message; with no lead here, or when that
   * fails too, tell the owner in the thread.
   *
   * @param key - `slackChannel:threadTs` of the waiting message
   */
  private async runUnansweredFallback(key: string): Promise<void> {
    const pending = this.unanswered.get(key);
    if (!pending) return;
    this.unanswered.delete(key);
    this.persistUnanswered();
    try {
      // The chosen responder holds it on its queue (it was busy): it will
      // answer when idle; handing it to the lead too means two answers.
      if ((pending.heldBy ?? []).length > 0) {
        this.logger.info('Unanswered room message: the responder holds it on its queue — no hand-off', {
          slackChannel: pending.slackChannelId,
          ts: pending.message.ts,
          heldBy: pending.heldBy,
        });
        return;
      }
      // An agent — here or on another machine — already replied in the
      // thread, or shows "working on it": nothing to hand over. A placeholder
      // that turned into the "couldn't take this message" notice is not one.
      // Nobody waits on this read, so it gets a longer budget and one retry
      // (a busy backend missed the router's 3 s regularly).
      const readAfter = () =>
        this.deps.slackRepliesAfter
          ? withinMs(
              this.deps.slackRepliesAfter(pending.slackChannelId, pending.threadTs, pending.message.ts).catch(() => null),
              ROOM_RESPONDER_CONSTANTS.FALLBACK_THREAD_READ_WAIT_MS,
              null,
            )
          : Promise.resolve(null);
      const after = (await readAfter()) ?? (this.deps.slackRepliesAfter ? await readAfter() : null);
      const harnessNotes = [SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_UNANSWERED_NOTE, SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_ROUTE_STALLED_NOTE] as string[];
      const agentMessages = (after ?? []).filter((m) => m.isBot && !harnessNotes.includes(m.text.trim()) && !isFailedPlaceholderText(m.text));
      // A placeholder is a promise, not an answer: a remote agent that put
      // one up and never replied left the owner waiting for good
      // (2026-12-05, #normandy). The backup machine keeps looking, and takes
      // the message over when the placeholder is still all there is.
      const onlyPlaceholders = agentMessages.length > 0 && agentMessages.every((m) => isHoldingPlaceholderText(m.text));
      const rechecks = pending.placeholderRechecks ?? 0;
      if (pending.takeover && onlyPlaceholders && rechecks < SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_TAKEOVER_PLACEHOLDER_RECHECKS) {
        this.logger.info('Unanswered room message: only a "working on it" placeholder so far — looking again later', {
          slackChannel: pending.slackChannelId,
          ts: pending.message.ts,
          rechecks: rechecks + 1,
        });
        this.rearmTakeover(key, pending, rechecks + 1);
        return;
      }
      if (agentMessages.length > 0 && !(pending.takeover && onlyPlaceholders)) {
        this.logger.info('Unanswered room message: an agent has replied or is working on it in Slack — no hand-off', {
          slackChannel: pending.slackChannelId,
          ts: pending.message.ts,
          seen: agentMessages[agentMessages.length - 1].text.slice(0, 40),
        });
        return;
      }
      if (pending.takeover && onlyPlaceholders) {
        this.logger.warn('Unanswered room message: the placeholder never became a reply — this machine takes over', {
          slackChannel: pending.slackChannelId,
          ts: pending.message.ts,
          rechecks,
        });
      }
      if (pending.decisionAsker) {
        this.followUpCardAnswer(pending);
        return;
      }
      const mapping = this.findBySlackChannelId(pending.slackChannelId);
      // Not this machine's to hand over (another may be the watcher): tell
      // the owner rather than risk a second answer.
      if (pending.noteOnly) {
        this.logger.warn('Unanswered room message: telling the owner instead of handing it over', {
          slackChannel: pending.slackChannelId,
          ts: pending.message.ts,
          reason: 'not this machine\'s hand-off',
        });
        await this.postUnansweredNote(pending, mapping);
        return;
      }
      // The thread could not be read even now: hand it to the lead anyway.
      // A possible second answer beats telling the owner "nobody was awake"
      // while agents here are (2026-10-05, #book-publish: 21 such notes).
      if (this.deps.slackRepliesAfter && after === null && pending.timer && !pending.takeover) {
        this.logger.warn('Unanswered room message: Slack thread unreadable — handing it to the lead anyway', {
          slackChannel: pending.slackChannelId,
          ts: pending.message.ts,
        });
      }
      // A takeover never guesses: with the thread unreadable the owner
      // machine's agent may have answered, and a second answer is worse.
      if (pending.takeover && this.deps.slackRepliesAfter && after === null) {
        this.logger.warn('Unanswered room message: takeover skipped — Slack thread unreadable', {
          slackChannel: pending.slackChannelId,
          ts: pending.message.ts,
        });
        return;
      }
      const lead = mapping ? await this.localRoomLead(mapping, pending.takeover ? pending.threadId : undefined) : null;
      if (pending.takeover && !(mapping && lead)) {
        this.logger.info('Unanswered room message: takeover found no agent of this machine in the room — leaving it', {
          slackChannel: pending.slackChannelId,
          ts: pending.message.ts,
        });
        return;
      }
      if (mapping && lead && pending.recipients.includes(lead)) {
        // The lead already holds it (delivered as optional): handing it over
        // again would deliver it twice. The owner-message watchdog nudges.
        this.logger.info('Unanswered room message: the room lead already holds it — no hand-off', {
          slackChannel: `#${mapping.slackChannelName}`,
          ts: pending.message.ts,
          lead,
        });
        return;
      }
      if (mapping && lead) {
        this.logger.warn(pending.takeover ? 'Owner room message left to another machine went unanswered — this machine takes over' : 'Nobody took an owner room message — waking the room lead here', {
          slackChannel: `#${mapping.slackChannelName}`,
          ts: pending.message.ts,
          lead,
        });
        // Addressed to the lead, as a hand-off: Cloud's stale presence is left out.
        const handoff: SlackIncomingMessage = { ...pending.message, handoffTo: lead };
        delete handoff.room;
        const result = await this.routeInbound(handoff);
        if (result?.dispatch?.dispatched) return;
      }
      await this.postUnansweredNote(pending, mapping);
    } catch (err) {
      this.logger.warn('Unanswered room message fallback failed', {
        key,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The owner answered a card in its thread, the asker (here) got the
   * answer as a note, and nothing has been posted in the thread since. No
   * hand-off to the lead — the answer is the asker's to act on; the
   * owner-message watchdog now follows it up with the asker (a reminder at
   * its first deadline, then a note to the owner), and it survives a restart.
   *
   * @param pending - The watch that fell due
   */
  private followUpCardAnswer(pending: UnansweredRoomMessage): void {
    const asker = pending.decisionAsker as string;
    const tsMs = Math.round(Number.parseFloat(pending.message.ts) * 1000);
    const input: OwnerMessageTrackInput = {
      surface: 'slack',
      slackChannelId: pending.slackChannelId,
      threadTs: pending.threadTs,
      sourceTs: pending.message.ts,
      chatChannelId: pending.chatChannelId,
      chatThreadId: pending.threadId,
      messageId: pending.messageId,
      responsible: asker,
      recipients: [asker],
      required: true,
      text: pending.message.text ?? '',
      ...(Number.isFinite(tsMs) && tsMs > 0 ? { receivedAt: tsMs } : {}),
    };
    this.logger.warn('Owner answered a decision card, and its asker has not replied in the thread yet — following it up', {
      slackChannel: pending.slackChannelId,
      ts: pending.message.ts,
      asker,
    });
    try {
      if (this.deps.trackOwnerMessage) this.deps.trackOwnerMessage(input);
      else getOwnerMessageWatchdog()?.track(input, { afterDecision: true });
    } catch (err) {
      this.logger.warn('Could not hand the card answer to the owner-message watchdog', {
        asker,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The member of a room that should pick up a message nobody took, among
   * the agents that run on this machine: whoever of them spoke there last
   * (the owner is most likely continuing that conversation), else the team
   * lead, else the first local member.
   *
   * @param mapping - The room
   * @returns A local session, or null when none of the room runs here
   */
  private async localRoomLead(mapping: SlackTeamChannelMapping, threadId?: string): Promise<string | null> {
    const teams = await this.deps.storage.getTeams();
    const team = teams.find((t) => t.id === mapping.teamId) ?? null;
    const isLocal = (s: string) => this.deps.isLocalAgent?.(s) ?? true;
    // Guests of a team channel count: one of them may be the last speaker.
    const roster = team ? teamChannelRoster(team, mapping, teams) : null;
    // Never a paused team's agent (specs/2026-10-04-team-pause.md).
    const local = (roster ? roster.map((m) => m.sessionName) : (mapping.members ?? [])).filter((s) => isLocal(s) && !isSessionPaused(s));
    if (local.length === 0) return null;
    // Most recent local speaker in the message's own thread first (the agent
    // already in that conversation), then in the room.
    for (const scope of threadId ? [threadId, undefined] : [undefined]) {
      const turns = this.deps.chat.queryRecentTurnsForDispatch?.(
        mapping.chatChannelId,
        scope,
        SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_LAST_SPEAKER_SCAN,
      ) ?? [];
      for (let i = turns.length - 1; i >= 0; i--) {
        if (local.includes(turns[i].senderId)) return turns[i].senderId;
      }
    }
    if (team && roster) {
      // The team's own lead, never a guest; the roster lists members first.
      const leader = teamChannelLeader(team);
      if (leader && local.includes(leader.sessionName)) return leader.sessionName;
      return local[0];
    }
    return resolveHuddleLeader(teams, new Set(local)) ?? local[0];
  }

  /**
   * Tell the owner, in the thread, that nobody could take the message. Posts
   * as a room member's own bot when one is installed — the workspace bot is
   * usually not in a private room.
   *
   * @param pending - The waiting message
   * @param mapping - Its room, when still mapped
   */
  private async postUnansweredNote(pending: UnansweredRoomMessage, mapping: SlackTeamChannelMapping | null): Promise<void> {
    const botToken = (mapping?.members ?? [])
      .map((s) => this.deps.identities?.getInstalled(s)?.botToken)
      .find((t): t is string => !!t);
    this.logger.warn('Nobody could take an owner room message — telling the owner', {
      slackChannel: pending.slackChannelId,
      ts: pending.message.ts,
      asAgentBot: !!botToken,
    });
    try {
      await this.deps.slack.sendMessage({
        channelId: pending.slackChannelId,
        threadTs: pending.threadTs,
        text: pending.note ?? SLACK_TEAM_CHANNEL_CONSTANTS.ROOM_UNANSWERED_NOTE,
        skipChatV2Mirror: true,
        notAnAnswer: true,
        ...(botToken ? { botToken } : {}),
      });
    } catch (err) {
      this.logger.warn('Could not post the unanswered-message note', {
        slackChannel: pending.slackChannelId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Ticket intake for a team-channel / shared-room message.
   *
   * Only the owner's messages count (a colleague agent's post never files a
   * ticket). In a room shared across machines every machine sees the
   * message, so only the machine that owns it files the ticket: the one with
   * the team, or — in an ad-hoc room — the one whose agent was @'d or handed
   * the message. Never throws; null when no ticket applies.
   *
   * @param message - Inbound Slack message
   * @param mapping - Its channel mapping
   * @param mentions - Local sessions @'d
   * @param planned - Dispatch plan (session → required/optional), when known
   * @param handoffTo - Local agent the room's router handed it to
   * @param remoteAgent - Authoring agent, when an agent wrote it
   * @param delivered - The stored copy that is dispatched (a late ticket is linked to it)
   * @param heardElsewhere - Cloud's presence says another machine has this message
   * @returns The ticket the message belongs to, or null
   */
  private async intakeTicket(
    message: SlackIncomingMessage,
    mapping: SlackTeamChannelMapping,
    mentions: readonly string[],
    planned: Map<string, 'required' | 'optional'> | null,
    handoffTo: string | null,
    remoteAgent: string | null,
    delivered?: ChatMessageDTO,
    heardElsewhere = false,
  ): Promise<Request | null> {
    try {
      const intake = getTicketIntakeService();
      if (!intake || remoteAgent) return null;
      const required = planned ? [...planned].filter(([, mode]) => mode === 'required').map(([s]) => s) : [...mentions];
      const targetAgent = handoffTo ?? (mentions.length === 1 ? mentions[0] : required.length === 1 ? required[0] : undefined);
      // The workspace bot is not a member of a private ad-hoc room; post the
      // receipt as the agent that will answer, when it has its own bot.
      const postAs = isAdhocMapping(mapping)
        ? [targetAgent, ...required].find((s): s is string => !!s && !!this.deps.identities?.getInstalled(s))
        : undefined;
      // The thread's root is the owner's own message: replies in it are asks,
      // not answers to an agent (see IntakeMessage.threadRootIsOwner).
      let threadRootIsOwner = false;
      if (message.threadTs && message.threadTs !== message.ts) {
        const root = this.deps.chat.findSlackThreadRoot(mapping.chatChannelId, message.threadTs);
        const ownerId = this.deps.getOwnerUserId?.() ?? null;
        const rootUser = typeof root?.metadata?.slackUserId === 'string' ? root.metadata.slackUserId : undefined;
        threadRootIsOwner = !!root && isOwnerChatMessage(root) && (!ownerId || rootUser === ownerId);
      }
      const intakeMessage = slackIntakeMessage(
        {
          text: message.text ?? '',
          slackChannelId: message.channelId,
          ts: message.ts,
          threadTs: message.threadTs,
          userId: message.userId,
          userName: message.user?.realName || message.user?.name,
          hasFiles: message.hasFiles,
          threadRootIsOwner,
          ownerUserId: this.deps.getOwnerUserId?.() ?? null,
        },
        'team-channel',
        { ...(targetAgent ? { targetAgent } : {}), ...(postAs ? { receiptPostAs: postAs } : {}) },
      );
      // In a room shared across machines every machine sees the message and
      // only one files the ticket: the one whose agent hears it. "Hears" is
      // any target (an awake agent picked to answer an un-@'d message is only
      // `optional`, and that machine still owns the ask), a hand-off, or an
      // @. A room with no cross-machine presence is this machine's alone.
      // 2026-10-13: requiring a *required* target dropped every un-@'d owner
      // ask in an ad-hoc room.
      // A team channel is its team's machine's. One that came from a shared
      // room and still has guests may have other machines' agents in it too,
      // so there the ticket is left to another machine only when Cloud's
      // presence says that machine has the message and nobody here hears it.
      // Otherwise it is filed here, as in any team channel: an un-@'d owner
      // ask that nobody is awake for is still the team's, and must not end
      // up without a ticket because the channel has a guest.
      const hearsItHere = !!handoffTo || required.length > 0 || (planned?.size ?? 0) > 0;
      const ownsMessage = isAdhocMapping(mapping)
        ? hearsItHere || !message.room
        : (mapping.guestSessions ?? []).length === 0 || hearsItHere || !message.room || !heardElsewhere;
      if (!ownsMessage) {
        this.logger.info('Owner message left to the machine that hears it — no ticket filed here', {
          slackChannel: `#${mapping.slackChannelName}`,
          ts: message.ts,
        });
        await intake.recordSkipped(intakeMessage, 'room_owned_elsewhere');
        return null;
      }
      const outcome = await intakeWithin(
        intake,
        intakeMessage,
        undefined,
        // Filed after the message went out without its marker: link the
        // ticket to the copy that was dispatched (crewly#1015 follow-up L2).
        delivered
          ? (late) => {
              const linked = linkLateTicket(late, delivered);
              if (linked) this.logger.info('Late ticket linked to the delivered message', { ticketId: linked.id, messageId: delivered.id });
            }
          : undefined,
      );
      return ticketOfOutcome(outcome);
    } catch (err) {
      this.logger.warn('Ticket intake failed for a team channel message (still delivered)', {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Who in this room is awake, from this machine's point of view.
   *
   * Local members are judged by what is running here now; members on other
   * machines by what Cloud last heard from them. Cloud names the one machine
   * that wakes someone when nobody is awake. One case it cannot see: it may
   * believe an agent of ours is awake when that agent has just stopped.
   * Then nobody would be woken anywhere — every other machine thinks we have
   * it — so this machine, the only one that knows better, wakes the router.
   *
   * @param message - Inbound message (carries Cloud's presence, when any)
   * @param mapping - Its channel mapping
   * @param team - The channel's team, or null for an ad-hoc room
   * @returns State for the dispatcher and a line for the prompt; null without an awake check
   */
  private async roomStateFor(
    message: SlackIncomingMessage,
    mapping: SlackTeamChannelMapping,
    team: Team | null,
  ): Promise<{ state: HuddleRoomState; line?: string; deferredElsewhere?: boolean; ownsSharedMessage?: boolean; fallbackElsewhere?: boolean; takeoverBackup?: boolean } | null> {
    const teamMembers = team ? teamChannelMembers(team) : null;
    const isAwake = this.deps.isAgentAwake;
    if (!isAwake) return null;
    // A message that @s nobody in a team channel is the team's: its awake
    // members hear it, and when none is awake its lead is woken — the same
    // with and without guests. A guest (an agent of another team, there to
    // be asked) hears it only when @'d, handed it, or continuing a thread;
    // an awake guest must not take the team's un-@'d messages while the
    // team's lead sleeps. Only a team with no member in the channel leaves
    // them to its guests.
    const own = teamMembers ? teamMembers.map((m) => m.sessionName) : [];
    const guests =
      team && (mapping.guestSessions ?? []).length > 0
        ? teamChannelRoster(team, mapping, await this.deps.storage.getTeams())
            .map((m) => m.sessionName)
            .filter((s) => !own.includes(s))
        : [];
    const localMembers = team ? (own.length > 0 ? own : guests) : (mapping.members ?? []);
    const awakeHere = localMembers.filter((m) => isAwake(m));
    // Cloud's roster may not list a guest, or may count it as the room's one
    // awake agent: either way the team's lead is the one to wake.
    const onlyGuestsAwakeHere = own.length > 0 && awakeHere.length === 0 && guests.some((g) => isAwake(g));
    const room = message.room;
    if (!room) return { state: { awakeHere, awakeElsewhere: false } };

    const me = this.deps.resolveInstanceId ? await this.deps.resolveInstanceId().catch(() => null) : null;
    const isHere = (m: { instanceId: string; agentSession: string }): boolean =>
      me ? m.instanceId === me : (this.deps.isLocalAgent?.(localAgentSession(m.agentSession)) ?? false);
    const awakeElsewhere = room.members.some((m) => !isHere(m) && m.awake);

    let wakeWhenAllAsleep: HuddleRoomState['wakeWhenAllAsleep'] = null;
    // Cloud named the one machine that wakes someone: no other machine runs
    // its own 90 s fallback for this message.
    const fallbackElsewhere = !!room.fallback && !(me ? room.fallback.instanceId === me : (this.deps.isLocalAgent?.(localAgentSession(room.fallback.agentSession)) ?? false));
    if (room.fallback) {
      const here = me ? room.fallback.instanceId === me : (this.deps.isLocalAgent?.(localAgentSession(room.fallback.agentSession)) ?? false);
      if (here) wakeWhenAllAsleep = { agentSession: localAgentSession(room.fallback.agentSession), kind: room.fallback.kind };
    } else if (!awakeElsewhere && awakeHere.length === 0 && (onlyGuestsAwakeHere || room.members.some((m) => isHere(m) && m.awake))) {
      const leader = team && teamMembers ? teamChannelLeader(team, teamMembers) : undefined;
      wakeWhenAllAsleep = leader
        ? { agentSession: leader.sessionName, kind: 'team-leader' }
        : { agentSession: CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME, kind: 'orchestrator' };
    }

    const line = room.members
      .map((m) => {
        const here = isHere(m);
        const awake = here ? awakeHere.includes(localAgentSession(m.agentSession)) : m.awake;
        return `${m.displayName} (${awake ? 'awake' : 'asleep'}, ${here ? 'this machine' : m.deviceName})`;
      })
      .join(' · ');

    // One machine owns an un-@'d message (2026-10-03: the Mac's and the
    // Air's "Ella" both acted on one owner message in the Mac's room). Every
    // machine computes the owner from the same Cloud snapshot.
    const owner = me ? roomOwnerInstance(room) : null;
    if (owner && owner !== me) {
      this.logger.info('Shared room: an un-@\'d message belongs to another machine — recorded, not dispatched here', {
        slackChannel: `#${mapping.slackChannelName}`,
        ts: message.ts,
        owner,
      });
      return { state: { awakeHere: [], awakeElsewhere: true, wakeWhenAllAsleep: null }, line, deferredElsewhere: true, ...(fallbackElsewhere ? { fallbackElsewhere } : {}), ...(roomTakeoverInstance(room, owner) === me ? { takeoverBackup: true } : {}) };
    }
    const shared = owner === me && new Set(room.members.filter((m) => m.awake).map((m) => m.instanceId)).size > 1;
    return {
      state: { awakeHere, awakeElsewhere, wakeWhenAllAsleep },
      line,
      ...(shared ? { ownsSharedMessage: true } : {}),
      ...(fallbackElsewhere ? { fallbackElsewhere } : {}),
    };
  }

  /**
   * Whether a channel message that has no room mapping on this machine (it
   * would fall through to the orchestrator) belongs to another machine's
   * room. The orchestrator must not pick it up and forward it to a local
   * agent (2026-10-03: the Air's orc routed the Mac's room message to the
   * Air's Ella).
   *
   * @param message - Inbound message
   * @returns True when another machine owns it
   */
  async sharedRoomOwnedElsewhere(message: SlackIncomingMessage): Promise<boolean> {
    const room = message.room;
    if (!room || message.handoffTo) return false;
    const me = this.deps.resolveInstanceId ? await this.deps.resolveInstanceId().catch(() => null) : null;
    const isHere = (m: { instanceId: string; agentSession: string }): boolean =>
      me ? m.instanceId === me : (this.deps.isLocalAgent?.(localAgentSession(m.agentSession)) ?? false);
    const owner = me ? roomOwnerInstance(room) : null;
    if (!owner || owner === me) return false;
    // Cloud named the machine (its responder, or its fallback when nobody is
    // awake): that machine has the message and acts; this one defers.
    if (room.delivery?.owner || room.delivery?.rule === 'nobody-awake') return true;
    return room.members.some((m) => !isHere(m) && m.awake);
  }


  /**
   * Hand a room message to one agent, wherever it runs.
   *
   * Used by the room's router — the orchestrator of a private room, woken
   * because nobody in it was awake. Its own bot is usually not in the room,
   * so it cannot @ the agent there the way a member would. An agent on this
   * machine gets the message delivered again as if @'d (👀 and a "waking
   * up…" placeholder from its own bot); one on another machine gets it
   * through Cloud, which does the same over there.
   *
   * @param input - Chat channel, the message to pass on, and who should answer it
   * @returns Who it went to, or why it could not
   */
  async handoffForAgent(input: {
    chatChannelId: string;
    messageId?: string;
    threadId?: string;
    name: string;
  }): Promise<HandoffResult> {
    await this.load();
    const mapping = (this.store?.mappings ?? []).find((m) => m.chatChannelId === input.chatChannelId);
    if (!mapping) return { ok: false, reason: 'not_a_slack_channel' };
    const source = input.messageId ?? input.threadId;
    const original = source ? this.deps.chat.getMessageForBridge(source) : null;
    const meta = (original?.metadata ?? {}) as Record<string, unknown>;
    const slackTs = typeof meta['slackTs'] === 'string' ? (meta['slackTs'] as string) : '';
    if (!original || meta['source'] !== 'slack' || !slackTs) return { ok: false, reason: 'not_a_slack_message' };
    const threadTs = typeof meta['slackThreadTs'] === 'string' && meta['slackThreadTs'] !== slackTs ? (meta['slackThreadTs'] as string) : undefined;
    const userId = typeof meta['slackUserId'] === 'string' ? (meta['slackUserId'] as string) : '';

    // Names: everyone Cloud last said is in the room, plus this machine's agents.
    const wanted = input.name.trim().replace(/^@/, '').toLowerCase();
    const candidates: Array<{ session: string; name: string }> = [];
    for (const m of this.lastRooms.get(mapping.slackChannelId)?.members ?? []) {
      candidates.push({ session: m.agentSession, name: m.displayName });
    }
    const localSessions = new Set<string>();
    for (const team of await this.deps.storage.getTeams()) {
      for (const m of teamChannelMembers(team)) {
        candidates.push({ session: m.sessionName, name: m.name });
        localSessions.add(m.sessionName);
      }
    }
    const hit = candidates.find((c) => c.name.toLowerCase() === wanted || c.session.toLowerCase() === wanted);
    if (!hit) {
      return { ok: false, reason: 'unknown_agent', candidates: [...new Set(candidates.map((c) => c.name))].slice(0, 20) };
    }

    const local = this.deps.isLocalAgent?.(localAgentSession(hit.session)) ?? localSessions.has(hit.session);
    if (local) {
      await this.routeInbound({
        id: slackTs,
        type: 'message',
        text: original.content,
        userId,
        channelId: mapping.slackChannelId,
        ...(threadTs ? { threadTs } : {}),
        ts: slackTs,
        teamId: '',
        eventTs: slackTs,
        source: 'cloud',
        handoffTo: localAgentSession(hit.session),
      });
      this.logger.info('Room message handed to a local agent', { agentSession: hit.session, slackChannel: mapping.slackChannelName });
      return { ok: true, agentSession: localAgentSession(hit.session), displayName: hit.name, via: 'here' };
    }
    if (!this.deps.handoffViaCloud) return { ok: false, reason: 'cloud_unavailable' };
    await this.deps.handoffViaCloud({
      agentSession: hit.session,
      event: {
        channel: mapping.slackChannelId,
        ts: slackTs,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        text: original.content,
        ...(userId ? { user: userId } : {}),
      },
    });
    this.logger.info('Room message handed to an agent on another machine', { agentSession: hit.session, slackChannel: mapping.slackChannelName });
    return { ok: true, agentSession: hit.session, displayName: hit.name, via: 'cloud' };
  }

  /**
   * A room-join request from another machine (via Cloud): link the existing
   * Slack channel here with the given LOCAL agents as members, so they are in
   * the room and show up in this machine's heartbeat `rooms`.
   *
   * Sessions that are not agents of this machine are rejected and reported,
   * never silently dropped. A channel that is a team's channel is refused.
   *
   * @param input - Slack channel and the sessions Cloud addressed to this machine
   * @returns Which sessions joined and which were rejected
   */
  async joinRoomFromCloud(input: {
    slackChannelId: string;
    slackChannelName: string;
    sessions: string[];
  }): Promise<{ ok: boolean; joined: string[]; rejected: string[]; error?: string }> {
    await this.load();
    const local = new Set<string>();
    for (const team of await this.deps.storage.getTeams()) {
      for (const m of teamChannelMembers(team)) local.add(m.sessionName);
    }
    const wanted = [...new Set((input.sessions ?? []).map((s) => localAgentSession(String(s))).filter(Boolean))];
    const joined = wanted.filter((s) => local.has(s));
    const rejected = wanted.filter((s) => !local.has(s));
    if (rejected.length > 0) {
      this.logger.warn('Room join: sessions are not agents of this machine', { slackChannel: input.slackChannelId, rejected });
    }
    if (joined.length === 0) return { ok: false, joined, rejected, error: 'no_local_members' };
    const existing = (this.store?.mappings ?? []).find((m) => m.slackChannelId === input.slackChannelId);
    if (existing && !isAdhocMapping(existing)) {
      return { ok: false, joined: [], rejected: wanted, error: 'channel_belongs_to_a_team' };
    }
    try {
      await this.ensureAgentChannel({
        name: input.slackChannelName,
        purpose: '',
        memberSessions: joined,
        existingChannelId: input.slackChannelId,
        applyPrefix: false,
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.warn('Room join failed', { slackChannel: input.slackChannelId, error });
      return { ok: false, joined: [], rejected: wanted, error };
    }
    this.logger.info('Joined a room created on another machine', { slackChannel: input.slackChannelId, name: input.slackChannelName, agents: joined });
    return { ok: true, joined, rejected };
  }

  /**
   * Every Slack channel this machine maps — team channels and ad-hoc rooms —
   * with the local agents in it. What the delivery audit reads Slack for.
   *
   * @returns Channel id, name and local member sessions
   */
  async listMappedRooms(): Promise<Array<{ slackChannelId: string; slackChannelName: string; members: string[] }>> {
    await this.load();
    const teams = await this.deps.storage.getTeams();
    return (this.store?.mappings ?? []).map((m) => {
      const team = isAdhocMapping(m) ? undefined : teams.find((t) => t.id === m.teamId);
      const members = team ? teamChannelRoster(team, m, teams).map((x) => x.sessionName) : [...(m.members ?? [])];
      return { slackChannelId: m.slackChannelId, slackChannelName: m.slackChannelName, members };
    });
  }

  /**
   * The ad-hoc rooms this machine's agents are in, for the Cloud heartbeat —
   * Cloud builds each room's cross-machine roster from these.
   *
   * @returns Slack channel → local member sessions
   */
  async listRooms(): Promise<Array<{ channelId: string; agents: string[] }>> {
    await this.load();
    return (this.store?.mappings ?? [])
      .filter((m) => isAdhocMapping(m) && (m.members ?? []).length > 0)
      .map((m) => ({ channelId: m.slackChannelId, agents: [...(m.members ?? [])] }));
  }

  /**
   * Local agents Cloud's envelope names in a channel: @-mentioned by name
   * (`mentionedAgentSessions`) or listed as this machine's members of the
   * room (`room.members`). The orchestrator is never a room member.
   *
   * @param message - The inbound message (a Cloud-routed copy)
   * @param local - Sessions of this machine's team members
   * @returns Named local sessions, in envelope order
   */
  private async localNamedByCloud(message: SlackIncomingMessage, local: readonly string[]): Promise<string[]> {
    if (message.channelId.startsWith('D')) return [];
    const me = message.room && this.deps.resolveInstanceId ? await this.deps.resolveInstanceId().catch(() => null) : null;
    const named: string[] = [];
    const add = (raw: string): void => {
      const s = localAgentSession(raw);
      if (local.includes(s) && !named.includes(s)) named.push(s);
    };
    for (const s of message.mentionedAgentSessions ?? []) add(s);
    // `local` already restricts to this machine's team members (session names are unique across the account); the instance id only guards against a stale snapshot naming the same agent elsewhere.
    for (const m of message.room?.members ?? []) {
      if ((!me || m.instanceId === me) && m.verified !== false) add(m.agentSession);
    }
    return named;
  }

  /**
   * The local agent whose own app delivered this copy, if any.
   *
   * A direct message is never a room: an agent's DM is handled by the DM
   * service, and anything that falls through from there belongs to the
   * orchestrator path, not to an ad-hoc huddle.
   *
   * @param message - The inbound message
   * @returns The agent's session name, or null
   */
  private async localReceivingAgent(message: SlackIncomingMessage): Promise<string | null> {
    const session = message.receivedVia ?? message.agentSession;
    if (!session || message.channelId.startsWith('D')) return null;
    if (this.deps.isLocalAgent) return this.deps.isLocalAgent(session) ? session : null;
    const teams = await this.deps.storage.getTeams();
    return teams.some((t) => teamChannelMembers(t).some((m) => m.sessionName === session)) ? session : null;
  }

  /**
   * Put 👀 on the message — one per agent that will receive it.
   *
   * It used to be a single reaction meaning "Crewly got this". The owner
   * reads it as "how many agents saw this", and with several agents in a
   * room that is the more useful answer: three agents who will each weigh a
   * message should show three eyes, and an agent that was not handed the
   * message should show none, so the count is honest rather than "everyone
   * in the channel". Each agent reacts with its own bot.
   *
   * When nobody in particular receives it, or no receiving agent has a bot
   * of its own, one reaction still goes on so the owner can see the message
   * arrived — the 2026-09-21 lesson: no eyes reads as nothing arrived.
   *
   * @param message - The inbound message
   * @param mapping - Its channel mapping
   * @param mentions - Agents @'d in it
   * @param planned - Who will receive it, from the dispatcher; null when unknown
   */
  private async acknowledgeSeen(
    message: SlackIncomingMessage,
    mapping: SlackTeamChannelMapping,
    mentions: readonly string[],
    planned: Map<string, 'required' | 'optional'> | null,
  ): Promise<void> {
    const react = (token?: string) =>
      this.deps.slack.addReaction(message.channelId, message.ts, SLACK_TEAM_CHANNEL_CONSTANTS.INBOUND_REACTION, token);

    let seen = 0;
    const absent: string[] = [];
    for (const session of planned?.keys() ?? []) {
      const token = this.deps.identities?.getInstalled(session)?.botToken;
      if (!token) continue;
      try {
        await react(token);
        seen += 1;
      } catch (err: unknown) {
        const code = describeSlackError(err).code;
        if (code === 'channel_not_found' || code === 'not_in_channel') absent.push(session);
      }
    }
    if (absent.length > 0) {
      // The agent still gets the message; its bot is just not in the room
      // (removed from a private channel after it joined the roster, say).
      this.logger.info('Agent bot not in the channel — no eyes from it', {
        slackChannel: mapping.slackChannelName ?? message.channelId,
        agents: absent,
      });
      // In an ad-hoc room a bot that was never invited is invited now, so
      // the agent's reply can post. One the owner removed stays out.
      if (isAdhocMapping(mapping)) await this.inviteUninvitedBots(mapping, absent);
    }
    if (seen > 0) return;

    // Nobody in particular, or nobody with a bot of their own. In an ad-hoc
    // (often private) channel the master bot may not be a member, so try the
    // agents' bots — @'d ones first — and the master bot last. Only a
    // not-a-member failure is worth another identity: already-reacted, rate
    // limits and a bad ts fail identically for every bot.
    const fallback: Array<string | undefined> = isAdhocMapping(mapping)
      ? [
          ...new Set(
            [...mentions, ...(mapping.members ?? [])]
              .map((m) => this.deps.identities?.getInstalled(m)?.botToken)
              .filter((t): t is string => !!t),
          ),
          undefined,
        ]
      : [undefined];
    let lastError = '';
    for (const token of fallback) {
      try {
        await react(token);
        return;
      } catch (err: unknown) {
        lastError = describeSlackError(err).code;
        if (lastError !== 'channel_not_found') break;
      }
    }
    // Swallowing this outright cost an evening (2026-09-21): cosmetic, so
    // non-fatal, but never silent.
    this.logger.warn('Could not acknowledge the message with a reaction', {
      slackChannel: mapping.slackChannelName ?? message.channelId,
      adhoc: isAdhocMapping(mapping),
      identitiesTried: fallback.length,
      error: lastError,
    });
  }

  /**
   * Any Slack channel becomes routable the moment a local agent's bot is
   * @'d in it, or a message reaches us through a local agent's own app
   * (Slack only delivers to apps that are members, so that proves the bot
   * is in the channel). The owner invited agents from different teams into
   * a private channel, say: a huddle is created for the channel with those
   * agents as members and mapped under the synthetic team id
   * `adhoc:<channel>`. Anything else is left to the caller (orchestrator
   * path).
   *
   * @param message - The inbound message
   * @returns The new mapping, or null when no local agent was @'d
   */
  private async ensureAdhocChannel(message: SlackIncomingMessage): Promise<SlackTeamChannelMapping | null> {
    const teams = await this.deps.storage.getTeams();
    const members = teams.flatMap((t) => teamChannelMembers(t));
    if (members.length === 0) return null;
    if (this.deps.identities) await this.deps.identities.load();
    const candidates: MentionCandidate[] = members.map((m) => ({
      name: m.name,
      sessionName: m.sessionName,
      botUserId: this.deps.identities?.get(m.sessionName)?.botUserId,
    }));
    // Only a real Slack mention of an agent's bot user counts here — a bare
    // "@name" in some unrelated channel must not hijack it.
    const botIds = new Set(candidates.map((c) => c.botUserId).filter((id): id is string => !!id));
    const text = message.text ?? '';
    const mentionedBots = [...text.matchAll(/<@([A-Z0-9]+)>/g)].map((m) => m[1]).filter((id) => botIds.has(id));
    const sessions = candidates.filter((c) => c.botUserId && mentionedBots.includes(c.botUserId)).map((c) => c.sessionName);
    // The copy came through a local agent's own app: that agent's bot is in
    // this channel, which makes the channel a room it belongs to even if
    // nobody has addressed it yet.
    const receiving = await this.localReceivingAgent(message);
    if (receiving && !sessions.includes(receiving)) sessions.push(receiving);
    // An agent with no Slack app of its own is never @'d by bot id and no
    // copy ever comes through its app: Cloud's envelope names it instead
    // (@-mentioned by name, or a member of the room on this machine). Without
    // this the Lead's machine never had #ce-x-wang-law and dropped every
    // owner reply routed to it for nine days (2026-10-23, crewly#1430).
    for (const s of await this.localNamedByCloud(message, candidates.map((c) => c.sessionName))) if (!sessions.includes(s)) sessions.push(s);
    if (sessions.length === 0) return null;

    // The master bot is usually not in this channel (private); the name is
    // best-effort and falls back to the id.
    const info = await this.deps.slack.getChannelInfo(message.channelId).catch(() => null);
    const channelName = info?.name || message.channelId;
    const huddle = this.deps.chat.createHuddle({
      name: `#${channelName}`,
      purpose: `Slack channel #${channelName}`,
      memberSessions: sessions,
      principal: { userId: 'system', source: 'oss' },
    });
    const mapping: SlackTeamChannelMapping = {
      teamId: `${SLACK_TEAM_CHANNEL_CONSTANTS.ADHOC_TEAM_PREFIX}${message.channelId}`,
      slackChannelId: message.channelId,
      slackChannelName: channelName,
      chatChannelId: huddle.id,
      createdAt: (this.deps.now?.() ?? new Date()).toISOString(),
      autoCreated: false,
      members: sessions,
    };
    const store = await this.load();
    store.mappings.push(mapping);
    await this.save();
    this.deps.onRoomsChanged?.();
    this.logger.info('Ad-hoc Slack channel linked (agents @\'d outside a team channel)', {
      slackChannel: `#${channelName}`,
      huddle: huddle.id,
      agents: sessions,
    });
    // An @'d agent's bot is usually not in a channel the owner just made.
    // Private channel: its first post gets `channel_not_found` and the
    // owner's question goes unanswered (Atlas in #normandy, 2026-10-28). The
    // team-channel path invites every member's bot; do the same here. The
    // agent whose own app delivered this copy is a member already.
    await this.inviteUninvitedBots(
      mapping,
      sessions.filter((s) => s !== receiving),
    );
    return mapping;
  }

  /**
   * Invite the installed bots of `sessions` into a room's Slack channel,
   * skipping any already invited there. A bot the owner later removed is
   * not re-invited: the invite is remembered on the identity record.
   *
   * @param mapping - The room
   * @param sessions - Agents whose bots should be in the channel
   */
  private async inviteUninvitedBots(mapping: SlackTeamChannelMapping, sessions: readonly string[]): Promise<void> {
    const identities = this.deps.identities;
    if (!identities || sessions.length === 0) return;
    for (const session of sessions) {
      const record = identities.get(session);
      if (record?.status !== 'installed' || !record.botUserId) continue;
      if (record.invitedTo.includes(mapping.slackChannelId)) continue;
      await this.inviteBot(mapping, session, record.botUserId);
    }
  }

  // -------------------------------------------------------------------------
  // Outbound (huddle → Slack)
  // -------------------------------------------------------------------------

  /**
   * Post an agent's huddle message to the mapped Slack channel under the
   * agent's identity. Called for every chat-v2 `chat_message`; ignores
   * anything that is not an agent message in a mapped huddle.
   *
   * @param dto - The chat-v2 message
   * @returns True when a Slack post was attempted
   */
  async mirrorOutbound(dto: ChatMessageDTO): Promise<boolean> {
    return (await this.mirrorOutboundDetailed(dto)).attempted;
  }

  /**
   * {@link mirrorOutbound} with the outcome: the Slack channel + ts the reply
   * landed at (also stored on the chat message), or Slack's error.
   *
   * @param dto - The chat-v2 message
   * @returns Whether a post was attempted, and its delivery (null when not meant for Slack)
   */
  async mirrorOutboundDetailed(dto: ChatMessageDTO): Promise<{ attempted: boolean; delivery: SlackOutboundDelivery | null }> {
    const skipped: { attempted: boolean; delivery: SlackOutboundDelivery | null } = { attempted: false, delivery: null };
    let mappedForFailure: SlackTeamChannelMapping | null = null;
    try {
      // Every reason a reply does not reach Slack is logged. Until now all
      // four were silent `return false`, so an agent could answer, be told
      // the reply was delivered, and leave the owner staring at an unanswered
      // thread with nothing in the log to explain it (2026-09-19, #think-tank).
      const skip = (reason: string): typeof skipped => {
        this.logger.info('Agent reply not mirrored to Slack', {
          reason,
          channelId: dto.channelId,
          sender: dto.senderId,
        });
        return skipped;
      };
      if (dto.senderType === 'user' && isOwnerTypedInCrewly(dto) && !isDriveModeRow(dto)) {
        await this.load();
        const room = this.findByChatChannelId(dto.channelId);
        if (room) return { attempted: !!(await this.postOwnerMessageOnce(room, dto)), delivery: null };
      }
      // A colleague agent on another machine: its post was made in Slack by
      // that machine and reached this one from Slack, stored as a user turn on
      // purpose (so it dispatches to the local agents it @'d). Mirroring it
      // would post it twice, so it is skipped — say so instead of the
      // misleading "senderType=user" (Rex, 2026-10-11).
      if (dto.senderType === 'user' && typeof dto.metadata?.[OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION] === 'string') {
        return skip('remote-agent-already-in-slack');
      }
      if (dto.senderType !== 'agent') return skip(`senderType=${dto.senderType}`);
      if (dto.metadata?.source === 'slack') return skip('inbound-from-slack');
      // attach-file: the upload already is the Slack post; this row is history only.
      if (dto.metadata?.slackAlreadyPosted === true) return skip('already-posted-to-slack');
      // Drive mode is a voice conversation on the phone, not a Slack one: its
      // replies (and anything answered under a Drive mode thread) stay off
      // Slack. Its recap is posted by Drive mode itself.
      if (isDriveModeRow(dto) || (dto.threadId && isDriveModeRow(this.deps.chat.getMessageForBridge(dto.threadId)))) return skip('drive-mode');
      await this.load();
      const mapping = this.findByChatChannelId(dto.channelId);
      if (!mapping) return skip('channel-not-mapped-to-slack');
      mappedForFailure = mapping;

      // Agent-to-agent coordination (crewly#1340). Agents on this machine
      // talking to each other stay inside Crewly: the owner had 20+ unread
      // top-level posts in 90 minutes from three agents on his own Mac
      // (2026-10-16, #content-team). Decided before the Slack check, since
      // inside Crewly needs no Slack.
      const coordination = await this.coordinate(mapping, dto);
      if (coordination.handled) return skip(coordination.reason);
      if (!this.deps.slack.isConnected()) return skip('slack-not-connected');

      // A reply under a top-level post that is still being sent waits for
      // that post's Slack ts (recorded on the root by recordSlackRoot).
      const pendingRoot = dto.threadId ? this.rootPosts.get(dto.threadId) : undefined;
      if (pendingRoot) await pendingRoot;
      const resolvedTs = this.resolveOutboundThreadTs(mapping, dto);
      if (resolvedTs === null) return skip('thread-key-names-another-channel');
      // Agents on other machines can only be reached through Slack: in the
      // room's coordination thread of the day, not as a new top-level post.
      const threadTs = resolvedTs || (coordination.addressing === 'cross-machine' ? this.coordinationThreadTs(mapping) : undefined);
      if (!threadTs) {
        const posted = await this.postTopLevel(mapping, dto);
        if (coordination.addressing === 'cross-machine') this.rememberCoordinationThread(mapping, dto);
        return posted;
      }
      if (!resolvedTs) {
        this.logger.info('Agent-to-agent message across machines posted in the room\'s coordination thread', {
          slackChannel: mapping.slackChannelName,
          sender: dto.senderId,
          threadTs,
        });
      }
      const member = await this.findPostingMember(mapping, dto.senderId);
      // A real bot user (Cloud-provisioned identity) beats the cosmetic
      // username/icon override.
      const installed = this.deps.identities?.getInstalled(dto.senderId) ?? null;
      const identity = installed ? { botToken: installed.botToken } : slackIdentityFor(member, dto.senderId);

      const text = await this.linkAgentMentions(toSlackMrkdwn(await this.withoutTicketIds(dto.content)), mapping.slackChannelId);
      if (this.deps.typing) {
        const typingKey = { agentSession: dto.senderId, slackChannelId: mapping.slackChannelId, ...(threadTs ? { threadTs } : {}) };
        const typingIdentity = installed
          ? { botToken: installed.botToken, displayName: member?.name ?? dto.senderId }
          : { displayName: member?.name ?? dto.senderId, ...slackIdentityFor(member, dto.senderId) };
        // An interim note ("got it — here is the plan"): the agent is still
        // working, so the working-on-it placeholder goes back under it and
        // the real answer replaces that one (owner, 2026-09-24). Done in the
        // same step as the resolve: as two steps, a final answer landing in
        // between found nothing to replace and the re-opened placeholder then
        // stayed under it (2026-09-28).
        let postedTs = '';
        const onMessageTs = (ts: string): void => { postedTs = ts; };
        if (isInterim(dto)) await this.deps.typing.resolve(typingKey, text, typingIdentity, { reopen: 'typing', onMessageTs });
        else await this.deps.typing.resolve(typingKey, text, typingIdentity, { onMessageTs });
        const delivery = this.recordDelivery(dto, mapping.slackChannelId, postedTs, threadTs);
        this.logger.info('Agent reply mirrored to Slack', {
          slackChannel: mapping.slackChannelName,
          sender: dto.senderId,
          threaded: Boolean(threadTs),
          via: 'typing-placeholder',
          ts: postedTs || undefined,
        });
        return { attempted: true, delivery };
      }

      const sentTs = await this.deps.slack.sendMessage({
        channelId: mapping.slackChannelId,
        text,
        threadTs,
        skipChatV2Mirror: true,
        senderSession: dto.senderId,
        ...identity,
        ...(isInterim(dto) ? { notAnAnswer: true } : {}),
      });
      const delivery = this.recordDelivery(dto, mapping.slackChannelId, sentTs, threadTs);
      this.logger.info('Agent reply mirrored to Slack', {
        slackChannel: mapping.slackChannelName,
        sender: dto.senderId,
        threaded: Boolean(threadTs),
        ts: sentTs || undefined,
      });
      return { attempted: true, delivery };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      // A helper whose bot is not in this Slack channel (Sam in #content-team,
      // `channel_not_found` on every post, 2026-10-16) does not fail and is
      // not retried: its reply goes to the agent that asked it, who is in the
      // room and posts the update (crewly#1340).
      if (mappedForFailure && dto.senderType === 'agent' && isNotInChannelError(err)) {
        if (await this.handBackUnpostable(mappedForFailure, dto, describeSlackError(err).code)) return skipped;
      }
      this.logger.warn('Outbound mirror to Slack failed', {
        channelId: dto.channelId,
        sender: dto.senderId,
        error,
      });
      // The post was attempted for a Slack-mapped room and failed: the
      // reply call tells the agent instead of reporting success.
      const mapped = this.findByChatChannelId(dto.channelId);
      return {
        attempted: true,
        delivery: mapped ? { delivered: false, slackChannelId: mapped.slackChannelId, error } : null,
      };
    }
  }

  // -------------------------------------------------------------------------
  // Agent-to-agent coordination (crewly#1340)
  // -------------------------------------------------------------------------

  /**
   * Decide what happens to an agent's room post that addresses other agents.
   *
   * The model is a company group chat: whoever the room asked is its one
   * voice; it asks its helpers privately and posts one update when their
   * result is in. So a post that @'s only agents on this machine — no
   * person, no name nobody knows, not inside a thread a person is in — is
   * delivered inside Crewly (the same dispatcher prompt the Slack round-trip
   * produced) and never posted to Slack. A reply in such an internal thread
   * stays internal too, and goes to the thread's other agents when it @'s
   * nobody. Everything else is left to the Slack path; posts that reach an
   * agent on another machine are threaded there.
   *
   * Until now a local colleague heard such a post only through the Slack
   * round-trip (its bot copy came back in and was dispatched from a
   * transient `slack-echo-…` turn), so every one of them was a Slack post —
   * and a colleague whose bot is not in the channel could not answer: its
   * reply named that transient thread and was refused.
   *
   * @param mapping - The room
   * @param dto - The agent's post
   * @returns Handled here (with the reason it is not posted), or the addressing for the Slack path
   */
  private async coordinate(
    mapping: SlackTeamChannelMapping,
    dto: ChatMessageDTO,
  ): Promise<{ handled: true; reason: string } | { handled: false; addressing: AgentAddressing }> {
    const unchanged = { handled: false as const, addressing: 'other' as AgentAddressing };
    if (!this.deps.isLocalAgent) return unchanged;
    try {
      const root = dto.threadId ? this.deps.chat.getMessageForBridge(dto.threadId) : null;
      const internalThread = typeof root?.metadata?.[AGENT_COORDINATION_CONSTANTS.INTERNAL_METADATA_KEY] === 'string';
      // A thread a person started or spoke in is theirs to read: agents
      // answering there stay visible.
      if (dto.threadId && !internalThread && this.personInThread(dto.channelId, dto.threadId, root)) return unchanged;
      // Nothing @'d and no internal thread to continue: nothing to decide.
      if (!internalThread && !(dto.content ?? '').includes('@')) return unchanged;
      const addressing = await this.agentAddressing(dto);
      let kind = addressing.kind;
      let recipients = addressing.local;
      const addressesNobody =
        addressing.local.length === 0 && addressing.remote.length === 0 && addressing.others.length === 0 && !addressing.addressesPeople;
      if (internalThread && root && addressesNobody) {
        recipients = this.internalThreadAgents(root, dto.senderId);
        kind = recipients.length > 0 ? 'local-only' : 'other';
      }
      if (kind !== 'local-only') return { handled: false, addressing: kind };
      if (!(await this.roomHears(mapping, recipients))) return unchanged;
      // "Working on it" from a colleague to a colleague: nobody needs it.
      if (isInterim(dto)) return { handled: true, reason: 'agent-to-agent-local-interim' };
      const now = (this.deps.now?.() ?? new Date()).getTime();
      if (this.coordinationDedupe.isRepeat(mapping.chatChannelId, dto.senderId, recipients, dto.content, now)) {
        this.markInternal(dto, 'agent-to-agent-duplicate');
        this.logger.info('Agent-to-agent message dropped — the same agent sent these colleagues the same message recently', {
          slackChannel: mapping.slackChannelName,
          sender: dto.senderId,
          recipients,
          messageId: dto.id,
        });
        return { handled: true, reason: 'agent-to-agent-duplicate' };
      }
      const delivered = await this.deliverInternally(mapping, dto, recipients, 'agent-to-agent-local');
      // No dispatcher (start-up): Slack is the only way left — never lost.
      if (!delivered) return unchanged;
      return { handled: true, reason: 'agent-to-agent-local' };
    } catch (err) {
      this.logger.warn('Agent-to-agent routing failed — posting to Slack as before', {
        messageId: dto.id,
        error: err instanceof Error ? err.message : String(err),
      });
      return unchanged;
    }
  }

  /**
   * Whom an agent post @'s: agents on this machine, agents on other machines
   * (Cloud's room roster and the directory), and anything else — a person,
   * a broadcast, a name nobody knows (each of which keeps the post in Slack).
   *
   * @param dto - The agent's post
   * @returns The resolved names and their class
   */
  private async agentAddressing(dto: ChatMessageDTO): Promise<{
    kind: AgentAddressing;
    local: string[];
    remote: string[];
    others: string[];
    addressesPeople: boolean;
  }> {
    const text = dto.content ?? '';
    const teams = await this.deps.storage.getTeams();
    if (this.deps.identities) await this.deps.identities.load();
    // The room's own members first: with two local agents of one name
    // ("Ella" of two teams), the one in this room is meant.
    const roster = new Set((this.deps.chat.getChannelForBridge(dto.channelId)?.members ?? []).map((m) => m.sessionName));
    const candidates: MentionCandidate[] = teams
      .flatMap((t) => teamChannelMembers(t))
      .sort((a, b) => Number(roster.has(b.sessionName)) - Number(roster.has(a.sessionName)))
      .map((m) => ({ name: m.name, sessionName: m.sessionName, botUserId: this.deps.identities?.get(m.sessionName)?.botUserId }));
    const resolved = resolveSlackMentions(text, candidates);
    const isLocal = (s: string): boolean => this.deps.isLocalAgent?.(s) ?? false;
    const local = resolved.mentions.filter((s) => s !== dto.senderId && isLocal(s));
    const others: string[] = resolved.mentions.filter((s) => s !== dto.senderId && !isLocal(s));
    const remote: string[] = [];
    const localBots = new Set(candidates.map((c) => c.botUserId).filter((id): id is string => !!id));
    const nativeOthers = extractNativeMentionIds(text).filter((id) => !localBots.has(id));
    if (resolved.unknown.length > 0 || nativeOthers.length > 0) {
      const elsewhere = await this.agentsElsewhere(dto.channelId);
      for (const u of resolved.unknown) {
        const key = u.token.toLowerCase();
        const hit = this.humanNames.has(key) ? undefined : elsewhere.byName.get(key);
        if (hit) remote.push(hit);
        else others.push(u.token);
      }
      for (const id of nativeOthers) {
        const hit = elsewhere.byBot.get(id);
        if (hit) remote.push(hit);
        else others.push(id);
      }
    }
    // "Steve, …" with no @ is still addressed to Steve.
    const ownerName = this.ownerName ?? (await this.ownerDisplayName());
    const people = [ownerName, ownerName.split(/\s+/u)[0], ...this.humanNames.keys()].filter((n) => n && n !== 'Owner').map((name) => ({ name }));
    const addressesPeople = SLACK_BROADCAST_MENTION_RE.test(text) || (people.length > 0 && !!leadingNameMention(text, people));
    return {
      kind: classifyAgentAddressing({ localAgents: local, remoteAgents: remote, others, addressesPeople }),
      local: [...new Set(local)],
      remote: [...new Set(remote)],
      others,
      addressesPeople,
    };
  }

  /**
   * Agents of this account on other machines that may be in a room, by
   * (lower-case) name and bot id: Cloud's last room roster for the channel,
   * then the directory (cached). Never throws.
   *
   * @param chatChannelId - The room's chat channel
   * @returns Name → session, bot id → session
   */
  private async agentsElsewhere(chatChannelId: string): Promise<{ byName: Map<string, string>; byBot: Map<string, string> }> {
    const byName = new Map<string, string>();
    const byBot = new Map<string, string>();
    const isLocal = (s: string): boolean => this.deps.isLocalAgent?.(localAgentSession(s)) ?? false;
    const addName = (name: string | null | undefined, session: string): void => {
      const full = (name ?? '').trim().toLowerCase();
      if (!full) return;
      if (!byName.has(full)) byName.set(full, session);
      const bare = full.replace(/\s*\([^)]*\)\s*$/u, '').trim();
      if (bare && !byName.has(bare)) byName.set(bare, session);
    };
    const mapping = this.findByChatChannelId(chatChannelId);
    for (const m of (mapping ? this.lastRooms.get(mapping.slackChannelId)?.members : undefined) ?? []) {
      if (!isLocal(m.agentSession)) addName(m.displayName, m.agentSession);
    }
    try {
      const directory = getSlackDirectoryService();
      const entries = directory
        ? await withinMs(directory.list(mapping?.slackChannelId), AGENT_COORDINATION_CONSTANTS.DIRECTORY_LOOKUP_MS, [] as Awaited<ReturnType<typeof directory.list>>)
        : [];
      for (const e of entries) {
        if (e.kind !== 'agent' || e.source === 'this-machine' || !e.agentSession || isLocal(e.agentSession)) continue;
        addName(e.name, e.agentSession);
        if (e.botUserId) byBot.set(e.botUserId, e.agentSession);
      }
    } catch {
      /* the room roster alone */
    }
    return { byName, byBot };
  }

  /**
   * Whether a person started a chat thread or spoke in it.
   *
   * @param chatChannelId - The room's chat channel
   * @param threadId - Thread root id
   * @param root - The root row, when known
   * @returns True when a person is part of the thread
   */
  private personInThread(chatChannelId: string, threadId: string, root: ChatMessageDTO | null): boolean {
    const isPerson = (m: ChatMessageDTO): boolean => m.senderType === 'user' && !isAgentAuthoredRow(m);
    if (!root) return true;
    if (isPerson(root)) return true;
    const rows = this.deps.chat.listThreadForBridge?.(chatChannelId, threadId) ?? [];
    return rows.some(isPerson);
  }

  /**
   * The agents of an internal coordination thread other than the sender:
   * whoever wrote in it and whoever it @'d.
   *
   * @param root - The thread root
   * @param sender - The agent posting now
   * @returns Local agent sessions
   */
  private internalThreadAgents(root: ChatMessageDTO, sender: string): string[] {
    const rows = [root, ...(this.deps.chat.listThreadForBridge?.(root.channelId, root.id) ?? []).filter((m) => m.id !== root.id)];
    const out = new Set<string>();
    for (const m of rows) {
      const author = m.senderType === 'agent' ? m.senderId : agentAuthorSession(m);
      if (author) out.add(author);
      for (const s of m.mentions ?? []) out.add(s);
    }
    out.delete(sender);
    return [...out].filter((s) => this.deps.isLocalAgent?.(s) ?? false);
  }

  /**
   * Make sure every recipient is on the room's roster, so the dispatcher
   * delivers to it: an ad-hoc room grows by an explicit @ (as it does for a
   * Slack message); a team channel does not, so a colleague of another team
   * keeps today's path (its own bot hears the Slack post).
   *
   * @param mapping - The room
   * @param recipients - Agents to deliver to
   * @returns True when all of them are on the roster
   */
  private async roomHears(mapping: SlackTeamChannelMapping, recipients: readonly string[]): Promise<boolean> {
    if (recipients.length === 0) return false;
    const room = this.deps.chat.getChannelForBridge(mapping.chatChannelId);
    if (!room || room.archivedAt) return false;
    const roster = new Set((room.members ?? []).map((m) => m.sessionName));
    const missing = recipients.filter((s) => !roster.has(s));
    if (missing.length === 0) return true;
    if (!isAdhocMapping(mapping)) return false;
    const next = [...new Set([...(mapping.members ?? []), ...roster, ...missing])];
    mapping.members = next;
    if (mapping.excluded) {
      mapping.excluded = mapping.excluded.filter((s) => !next.includes(s));
      if (mapping.excluded.length === 0) delete mapping.excluded;
    }
    this.deps.chat.setHuddleMembers(mapping.chatChannelId, next);
    await this.save();
    this.deps.onRoomsChanged?.();
    return true;
  }

  /**
   * Remember on the chat row that it stayed inside Crewly, so replies in its
   * thread stay inside too (and a later reader knows why Slack never had it).
   *
   * @param dto - The agent's post
   * @param reason - Why
   */
  private markInternal(dto: ChatMessageDTO, reason: string): void {
    const patch = { [AGENT_COORDINATION_CONSTANTS.INTERNAL_METADATA_KEY]: reason };
    try {
      this.deps.chat.updateMessageMetadata?.(dto.id, patch);
    } catch {
      /* routing hint only */
    }
    dto.metadata = { ...(dto.metadata ?? {}), ...patch };
  }

  /**
   * Deliver an agent's post to colleagues on this machine without Slack:
   * the dispatcher gets it as a colleague's turn — exactly what the Slack
   * round-trip produced — but threaded on the real chat row, so their
   * replies find it (the transient `slack-echo-…` id of the round-trip did
   * not exist, and those replies were refused).
   *
   * @param mapping - The room
   * @param dto - The agent's post
   * @param recipients - Local agents it is for
   * @param reason - Logged and stored on the row
   * @param note - A line put before the text (a hand-back)
   * @returns False when there is no dispatcher to deliver with
   */
  private async deliverInternally(
    mapping: SlackTeamChannelMapping,
    dto: ChatMessageDTO,
    recipients: readonly string[],
    reason: string,
    note?: string,
  ): Promise<boolean> {
    const dispatcher = this.deps.getDispatcher();
    const channel = this.deps.chat.getChannelForBridge(mapping.chatChannelId);
    if (!dispatcher || !channel) return false;
    this.markInternal(dto, reason);
    const name = (await this.findPostingMember(mapping, dto.senderId))?.name ?? dto.senderId;
    const turn: ChatMessageDTO = {
      ...dto,
      senderType: 'user',
      senderId: `${name} (agent)`,
      content: note ? `${note}\n\n${dto.content}` : dto.content,
      mentions: [...recipients],
      metadata: {
        ...(dto.metadata ?? {}),
        [OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION]: dto.senderId,
        [AGENT_COORDINATION_CONSTANTS.INTERNAL_METADATA_KEY]: reason,
      },
    };
    const now = (this.deps.now?.() ?? new Date()).getTime();
    for (const r of recipients) this.noteAskedBy(mapping.chatChannelId, r, dto.senderId, now);
    const result = await dispatcher.dispatchMessage(channel, turn, {
      threadId: dto.threadId ?? dto.id,
      replyVia: 'reply-channel',
      excludeSessions: [dto.senderId],
    });
    const log = result.dispatched ? this.logger.info.bind(this.logger) : this.logger.warn.bind(this.logger);
    log('Agent-to-agent message delivered inside Crewly — not posted to Slack', {
      reason,
      slackChannel: mapping.slackChannelName,
      sender: dto.senderId,
      recipients,
      dispatched: result.dispatched,
      messageId: dto.id,
    });
    return true;
  }

  /**
   * Remember who asked a helper something in a room.
   *
   * @param chatChannelId - The room
   * @param helper - The agent asked
   * @param asker - The agent that asked
   * @param now - Time (ms)
   */
  private noteAskedBy(chatChannelId: string, helper: string, asker: string, now: number): void {
    if (helper === asker) return;
    const key = `${chatChannelId}:${helper}`;
    this.askedBy.delete(key);
    this.askedBy.set(key, { asker, at: now });
    if (this.askedBy.size > AGENT_COORDINATION_CONSTANTS.ASKED_BY_MAX) {
      const oldest = this.askedBy.keys().next().value;
      if (oldest !== undefined) this.askedBy.delete(oldest);
    }
  }

  /**
   * A helper's reply its bot could not post in the room (not a member of the
   * Slack channel): handed to the agent that asked it — the thread root's
   * author, else the agent that last @'d it here, else the room's lead —
   * who is in the room and posts the update. Logged either way.
   *
   * @param mapping - The room
   * @param dto - The helper's reply
   * @param code - Slack's error code
   * @returns True when someone here got it
   */
  private async handBackUnpostable(mapping: SlackTeamChannelMapping, dto: ChatMessageDTO, code: string): Promise<boolean> {
    try {
      const isLocal = (s: string | null | undefined): s is string => !!s && s !== dto.senderId && (this.deps.isLocalAgent?.(s) ?? false);
      const root = dto.threadId ? this.deps.chat.getMessageForBridge(dto.threadId) : null;
      const rootAuthor = root ? (root.senderType === 'agent' ? root.senderId : agentAuthorSession(root)) : null;
      const now = (this.deps.now?.() ?? new Date()).getTime();
      const asked = this.askedBy.get(`${mapping.chatChannelId}:${dto.senderId}`);
      const recentAsker = asked && now - asked.at <= AGENT_COORDINATION_CONSTANTS.ASKED_BY_TTL_MS ? asked.asker : null;
      let requester: string | null = null;
      let source = '';
      if (isLocal(rootAuthor)) {
        requester = rootAuthor;
        source = 'thread-root';
      } else if (isLocal(recentAsker)) {
        requester = recentAsker;
        source = 'last-asker';
      } else {
        const lead = await this.localRoomLead(mapping, dto.threadId);
        if (isLocal(lead)) {
          requester = lead;
          source = 'room-lead';
        }
      }
      if (!requester) {
        this.logger.warn('Helper cannot post in this Slack room and nobody here asked it — reply not handed on', {
          slackChannel: mapping.slackChannelName,
          sender: dto.senderId,
          code,
        });
        return false;
      }
      if (source === 'room-lead') {
        this.logger.warn('Helper cannot post in this Slack room and who asked it is unknown — handing its reply to the room lead', {
          slackChannel: mapping.slackChannelName,
          sender: dto.senderId,
          lead: requester,
        });
      }
      if (!(await this.roomHears(mapping, [requester]))) return false;
      const name = (await this.findPostingMember(mapping, dto.senderId))?.name ?? dto.senderId;
      const note = `[Sent to you only: ${name} cannot post in #${mapping.slackChannelName}. You are the voice of this room — put what matters into your own update there.]`;
      const ok = await this.deliverInternally(mapping, dto, [requester], 'helper-not-in-slack-channel', note);
      if (ok) {
        this.logger.info('Helper reply handed to the agent that asked it (its bot is not in the Slack channel)', {
          slackChannel: mapping.slackChannelName,
          sender: dto.senderId,
          requester,
          source,
          code,
        });
      }
      return ok;
    } catch (err) {
      this.logger.warn('Could not hand a helper reply back to the agent that asked it', {
        sender: dto.senderId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /**
   * The Slack ts of the room's cross-machine coordination thread today
   * (UTC), if one was started.
   *
   * @param mapping - The room
   * @returns Thread ts, or undefined
   */
  private coordinationThreadTs(mapping: SlackTeamChannelMapping): string | undefined {
    return this.coordinationThreads.get(this.coordinationKey(mapping));
  }

  /**
   * Make a top-level cross-machine post the room's coordination thread for
   * today: later ones go under it.
   *
   * @param mapping - The room
   * @param dto - The post (its Slack ts was recorded by recordSlackRoot)
   */
  private rememberCoordinationThread(mapping: SlackTeamChannelMapping, dto: ChatMessageDTO): void {
    const ts = dto.metadata?.slackThreadTs;
    if (typeof ts !== 'string' || !ts) return;
    this.coordinationThreads.set(this.coordinationKey(mapping), ts);
    if (this.coordinationThreads.size > AGENT_COORDINATION_CONSTANTS.COORDINATION_THREADS_MAX) {
      const oldest = this.coordinationThreads.keys().next().value;
      if (oldest !== undefined) this.coordinationThreads.delete(oldest);
    }
  }

  /** `slackChannelId:YYYY-MM-DD` (UTC). */
  private coordinationKey(mapping: SlackTeamChannelMapping): string {
    return `${mapping.slackChannelId}:${(this.deps.now?.() ?? new Date()).toISOString().slice(0, 10)}`;
  }

  /**
   * An agent's text without internal ticket ids (tickets are the harness's
   * bookkeeping; the owner never sees their ids). Never throws.
   *
   * @param text - The agent's text
   * @returns The text for Slack
   */
  private async withoutTicketIds(text: string): Promise<string> {
    try {
      const now = Date.now();
      if (!this.ticketPrefixCache || now - this.ticketPrefixCache.at > AGENT_COORDINATION_CONSTANTS.TICKET_PREFIX_CACHE_MS) {
        const prefixes = this.deps.ticketPrefixes ? await this.deps.ticketPrefixes() : [];
        this.ticketPrefixCache = { at: now, prefixes: [AGENT_COORDINATION_CONSTANTS.REQUEST_TICKET_PREFIX, ...prefixes] };
      }
      return stripTicketIds(text, this.ticketPrefixCache.prefixes);
    } catch {
      return text;
    }
  }

  /**
   * Store where a mirrored reply landed on its chat message, in the shape
   * inbound messages use, so the Slack side can be audited from our store.
   *
   * @param dto - The mirrored message
   * @param slackChannelId - Slack channel posted to
   * @param ts - Slack ts of the message that carries the reply ('' when unknown)
   * @param threadTs - Thread the reply is in
   * @returns The delivery
   */
  private recordDelivery(dto: ChatMessageDTO, slackChannelId: string, ts: string, threadTs?: string | null): SlackOutboundDelivery {
    const delivery: SlackOutboundDelivery = {
      delivered: true,
      slackChannelId,
      ...(ts ? { ts } : {}),
      ...(threadTs ? { threadTs } : {}),
    };
    try {
      this.deps.chat.updateMessageMetadata?.(dto.id, {
        [SLACK_DELIVERY_METADATA_KEY]: { slackChannelId, ts: ts || null, threadTs: threadTs ?? null },
      });
    } catch (err) {
      this.logger.warn('Could not store the Slack ts on the mirrored message', {
        messageId: dto.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return delivery;
  }

  /**
   * Post a message the owner typed in Crewly into the room's Slack channel,
   * so people and agents on other machines see it. Posted by the workspace
   * (Crewly) bot as `*<owner>* (from Crewly): …`; in a private room the
   * workspace bot is not in, a member's bot posts it instead. Threads follow
   * the chat thread's Slack root. The Slack copy is remembered as already
   * seen, so its echo is never dispatched: the original is delivered once, by
   * {@link routeOwnerPost} (or by the chat-v2 dispatcher when that declines).
   *
   * @param mapping - The room
   * @param dto - The owner's chat row
   * @returns Where Slack put it, or null when Slack did not take it
   */
  private async mirrorOwnerPost(mapping: SlackTeamChannelMapping, dto: ChatMessageDTO): Promise<OwnerSlackPost | null> {
    if (!this.deps.slack.isConnected()) return null;
    const pendingRoot = dto.threadId ? this.rootPosts.get(dto.threadId) : undefined;
    if (pendingRoot) await pendingRoot;
    const threadTs = this.resolveOutboundThreadTs(mapping, dto);
    if (threadTs === null) return null;
    let done: () => void = () => undefined;
    if (!threadTs) this.rootPosts.set(dto.id, new Promise<void>((resolve) => (done = resolve)));
    try {
      const owner = await this.ownerDisplayName();
      // Attached files are posted as files; a path on this machine means nothing in Slack.
      const said = splitOwnerFiles(dto.content ?? '', ownerFilesDir());
      const words = [said.text, ...said.files.map((f) => `📎 ${f.name}`)].filter(Boolean).join('\n');
      const body = await this.linkAgentMentions(toSlackMrkdwn(words), mapping.slackChannelId);
      const text = `*${owner}* (from ${productName()}): ${body}`;
      const send = (botToken?: string) =>
        this.deps.slack.sendMessage({
          channelId: mapping.slackChannelId,
          text,
          ...(threadTs ? { threadTs, ...(dto.metadata?.[ALSO_IN_CHANNEL_METADATA_KEY] === true ? { replyBroadcast: true } : {}) } : {}),
          skipChatV2Mirror: true,
          notAnAnswer: true,
          ...(botToken ? { botToken } : {}),
        });
      let ts = '';
      let lastError = '';
      let postedWith: string | undefined;
      if (this.deps.identities) await this.deps.identities.load();
      for (const token of [undefined, ...this.memberTokens(mapping)]) {
        try {
          ts = await send(token);
          postedWith = token;
          break;
        } catch (err) {
          lastError = describeSlackError(err).code;
          if (lastError !== 'not_in_channel' && lastError !== 'channel_not_found') break;
        }
      }
      if (!ts) {
        this.logger.warn('Owner message from Crewly not posted to Slack', { slackChannel: mapping.slackChannelName, error: lastError });
        return null;
      }
      // The echo of this post (through any app in the room) is a repeat.
      this.seenInbound.set(`${mapping.slackChannelId}:${ts}`, dto);
      if (!threadTs) this.recordSlackRoot(dto, mapping, ts);
      this.logger.info('Owner message from Crewly posted to Slack', { slackChannel: mapping.slackChannelName, threaded: Boolean(threadTs) });
      // Not waited for: agents here already have the files, and a big one takes a while.
      if (said.files.length > 0) void this.postOwnerFiles(mapping, said.files, threadTs ?? ts, postedWith);
      return { ts, ...(threadTs ? { threadTs } : {}) };
    } finally {
      done();
      this.rootPosts.delete(dto.id);
    }
  }

  /**
   * Put the files of an owner's portal message into its Slack thread, one
   * after the other. Never throws: the message itself is already there and
   * names each file.
   *
   * @param mapping - The room
   * @param files - The files, on this machine
   * @param threadTs - The Slack thread of the message (its own ts for a top-level post)
   * @param botToken - The bot that posted the message; undefined = the workspace bot
   */
  private async postOwnerFiles(mapping: SlackTeamChannelMapping, files: readonly OwnerMessageFile[], threadTs: string, botToken?: string): Promise<void> {
    for (const f of files) {
      try {
        await this.deps.slack.uploadFile({ channelId: mapping.slackChannelId, filePath: f.path, filename: f.name, title: f.name, threadTs, notAnAnswer: true, ...(botToken ? { botToken } : {}) });
      } catch (err) {
        this.logger.warn('A file of an owner message from Crewly was not posted to Slack', { slackChannel: mapping.slackChannelName, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  /**
   * {@link mirrorOwnerPost}, once per chat row: the chat listener and
   * {@link routeOwnerPost} both ask, and Slack gets one post.
   *
   * @param mapping - The room (ad-hoc mapping)
   * @param dto - The owner's chat row
   * @returns Where Slack put it, or null when Slack did not take it
   */
  private postOwnerMessageOnce(mapping: SlackTeamChannelMapping, dto: ChatMessageDTO): Promise<OwnerSlackPost | null> {
    let post = this.ownerPosts.get(dto.id);
    if (!post) {
      post = this.mirrorOwnerPost(mapping, dto).catch((err: unknown) => {
        this.logger.warn('Owner message from Crewly not posted to Slack', {
          slackChannel: mapping.slackChannelName,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      });
      this.ownerPosts.set(dto.id, post);
      if (this.ownerPosts.size > SLACK_TEAM_CHANNEL_CONSTANTS.SEEN_INBOUND_MAX) {
        const oldest = this.ownerPosts.keys().next().value;
        if (oldest !== undefined) this.ownerPosts.delete(oldest);
      }
    }
    return post;
  }

  /**
   * Route a message the owner typed in Crewly (dashboard, portal, phone) into
   * a room that matches a Slack channel exactly as if the owner had written
   * it in that Slack channel.
   *
   * The message is first posted to Slack (`*<owner>* (from Crewly): …`, once),
   * then handed to the Slack inbound path as the owner's message with the ts
   * of that post: the same responder is chosen, the same 👀 / "working on it"
   * / ticket / unanswered watch apply, the chosen agent is recorded on the
   * row (`roomResponders`), and the agent's `reply-channel` answer lands in
   * this chat thread and in the Slack thread under the post. The row is not
   * recorded twice, and Slack's echo of the post stays a repeat.
   *
   * Until this existed the row only went to the chat dispatcher with no room
   * rules: at most the lead of one team got it as optional reading, with no
   * thread, no sign in Slack that anyone had it, and nobody watching for an
   * answer (2026-12-22, #daily-info: a link the owner sent from the portal
   * was mirrored to Slack and never answered). A team's own Slack channel is
   * such a room too: left out at first, it had the same hole (2026-12-24,
   * #pro-media-team).
   *
   * @param dto - The chat row just written
   * @returns True when the room's Slack routing has taken the message — the
   *   caller must then NOT dispatch it (or file its ticket) itself. False
   *   when it is not such a message, or Slack could not take it: the caller
   *   delivers it the way it always did.
   */
  async routeOwnerPost(dto: ChatMessageDTO): Promise<boolean> {
    if (dto.senderType !== 'user') return false;
    if (this.ownerPostsRouted.has(dto.id)) return true;
    // The listener may already have posted it and stamped the Slack ids on
    // the row, which is what isOwnerTypedInCrewly looks at.
    const known = this.ownerPosts.has(dto.id);
    if (!known && (!isOwnerTypedInCrewly(dto) || isDriveModeRow(dto))) return false;
    await this.load();
    const room = this.findByChatChannelId(dto.channelId);
    if (!room) return false;
    const owner = this.deps.getOwnerUserId?.() ?? null;
    if (!owner) {
      // Without the owner's Slack id the inbound path cannot treat it as the
      // owner's (no ticket, no watch): the chat dispatcher keeps it.
      this.logger.info('Owner message from Crewly not routed through the room — the owner\'s Slack user is unknown here', {
        slackChannel: `#${room.slackChannelName}`,
        messageId: dto.id,
      });
      return false;
    }
    const posted = await this.postOwnerMessageOnce(room, dto);
    if (!posted) return false;
    if (this.ownerPostsRouted.has(dto.id)) return true;
    this.ownerPostsRouted.add(dto.id);
    if (this.ownerPostsRouted.size > SLACK_TEAM_CHANNEL_CONSTANTS.SEEN_INBOUND_MAX) {
      const oldest = this.ownerPostsRouted.values().next().value;
      if (oldest !== undefined) this.ownerPostsRouted.delete(oldest);
    }
    const inbound: SlackIncomingMessage = {
      id: ownerPostInboundId(dto.id),
      type: 'message',
      text: dto.content ?? '',
      userId: owner,
      channelId: room.slackChannelId,
      ts: posted.ts,
      ...(posted.threadTs ? { threadTs: posted.threadTs } : {}),
      teamId: '',
      eventTs: posted.ts,
    };
    this.ownerPostsToRoute.set(inbound.id, dto);
    if (this.ownerPostsToRoute.size > SLACK_TEAM_CHANNEL_CONSTANTS.SEEN_INBOUND_MAX) {
      const oldest = this.ownerPostsToRoute.keys().next().value;
      if (oldest !== undefined) this.ownerPostsToRoute.delete(oldest);
    }
    this.logger.info('Owner message from Crewly handed to the room\'s Slack routing', {
      slackChannel: `#${room.slackChannelName}`,
      messageId: dto.id,
      ts: posted.ts,
      threaded: Boolean(posted.threadTs),
    });
    if (this.deps.deliverInbound) {
      this.deps.deliverInbound(inbound);
    } else {
      void this.routeInbound(inbound).catch((err: unknown) => {
        this.logger.warn('Owner message from Crewly could not be routed in its room', {
          slackChannel: `#${room.slackChannelName}`,
          messageId: dto.id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return true;
  }

  /**
   * The row of an owner message typed in Crewly, as the inbound path routes
   * it: the Slack facts of its copy (ts, thread, the owner's Slack id, who it
   * addresses) are added to the stored row and to the copy that is
   * dispatched, and the agents it names are added to its mentions. Its
   * `source` stays what it was: it was not written in Slack.
   *
   * @param row - The owner's chat row
   * @param mentions - Local agents the text addresses
   * @param slackFacts - Metadata the inbound path would have recorded
   * @returns The row to dispatch
   */
  private adoptOwnerPost(row: ChatMessageDTO, mentions: readonly string[], slackFacts: Record<string, unknown>): ChatMessageDTO {
    const facts = Object.fromEntries(Object.entries(slackFacts).filter(([key, value]) => key !== 'source' && value !== undefined));
    try {
      this.deps.chat.updateMessageMetadata?.(row.id, facts);
    } catch (err) {
      this.logger.warn('Could not store the Slack ids on the owner\'s message from Crewly', {
        messageId: row.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return {
      ...row,
      mentions: [...new Set([...(row.mentions ?? []), ...mentions])],
      metadata: { ...(row.metadata ?? {}), ...facts },
    };
  }

  /** The owner's Slack name (cached), or "Owner". */
  private async ownerDisplayName(): Promise<string> {
    if (this.ownerName) return this.ownerName;
    const owner = this.deps.getOwnerUserId?.() ?? null;
    if (owner && this.deps.slack.getUserInfo) {
      try {
        const info = await this.deps.slack.getUserInfo(owner);
        this.ownerName = info.realName || info.name || null;
      } catch {
        /* fall through */
      }
    }
    return this.ownerName ?? 'Owner';
  }

  /**
   * Post an agent message that belongs to no thread as a new top-level
   * Slack post.
   *
   * It used to go into the channel's latest Slack thread — whatever the owner
   * last started — and through the "working on it" placeholder there: every
   * nightly "Crewly 日报" from Dana landed inside an unrelated owner thread
   * (`threaded:true, via:typing-placeholder`, 2026-09-26 → 10-03), as did
   * other scheduled reports in #pro-ce, #pro-think-tank and the ad-hoc rooms.
   * A top-level post never settles or replaces a placeholder: placeholders
   * live in the thread of the message they answer, and only a reply in that
   * thread may take one down.
   *
   * The Slack ts is recorded on the chat row, so a later reply in its chat
   * thread (a report's detail under its summary) goes under this post.
   *
   * @param mapping - Channel mapping
   * @param dto - The agent message (no thread)
   * @returns The attempt and its delivery (Slack's ts is stored on the chat row)
   */
  private async postTopLevel(
    mapping: SlackTeamChannelMapping,
    dto: ChatMessageDTO,
  ): Promise<{ attempted: boolean; delivery: SlackOutboundDelivery | null }> {
    let done: () => void = () => undefined;
    this.rootPosts.set(dto.id, new Promise<void>((resolve) => (done = resolve)));
    try {
      const member = await this.findPostingMember(mapping, dto.senderId);
      const installed = this.deps.identities?.getInstalled(dto.senderId) ?? null;
      const identity = installed ? { botToken: installed.botToken } : slackIdentityFor(member, dto.senderId);
      const text = await this.linkAgentMentions(toSlackMrkdwn(await this.withoutTicketIds(dto.content)), mapping.slackChannelId);
      const ts = await this.deps.slack.sendMessage({
        channelId: mapping.slackChannelId,
        text,
        skipChatV2Mirror: true,
        senderSession: dto.senderId,
        ...identity,
      });
      if (ts) this.recordSlackRoot(dto, mapping, ts);
      const delivery = this.recordDelivery(dto, mapping.slackChannelId, ts);
      this.logger.info('Agent reply mirrored to Slack', {
        slackChannel: mapping.slackChannelName,
        sender: dto.senderId,
        threaded: false,
        via: 'top-level',
        messageId: dto.id,
      });
      return { attempted: true, delivery };
    } finally {
      done();
      this.rootPosts.delete(dto.id);
    }
  }

  /**
   * Remember the Slack ts of an agent's top-level post on its chat row, so
   * chat replies under it and Slack replies to it find each other.
   *
   * @param dto - The chat row that was posted
   * @param mapping - Its channel mapping
   * @param ts - The Slack message ts
   */
  private recordSlackRoot(dto: ChatMessageDTO, mapping: SlackTeamChannelMapping, ts: string): void {
    try {
      this.deps.chat.updateMessageMetadata?.(dto.id, { slackThreadTs: ts, slackChannelId: mapping.slackChannelId });
      // Callers holding the DTO (tests, the same event's other listeners) see it too.
      dto.metadata = { ...(dto.metadata ?? {}), slackThreadTs: ts, slackChannelId: mapping.slackChannelId };
    } catch (err) {
      this.logger.warn('Could not record the Slack ts of a top-level agent post', {
        messageId: dto.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * The team member an agent posts as in a channel.
   *
   * A team channel looks in its own team. An ad-hoc room (`adhoc:<channel>`)
   * belongs to no team, so the agent is looked up across every local team:
   * without that it posted under its session name, which Cloud could not
   * match to a roster display name, so other agents never heard it.
   *
   * @param mapping - Channel mapping the post goes to
   * @param sessionName - Posting agent's session
   * @returns The member, or undefined when the session is not on a local team
   */
  private async findPostingMember(mapping: SlackTeamChannelMapping, sessionName: string): Promise<TeamMember | undefined> {
    const teams = await this.deps.storage.getTeams();
    const own = teams.find((t) => t.id === mapping.teamId)?.members.find((m) => m.sessionName === sessionName);
    if (own) return own;
    for (const team of teams) {
      const member = team.members.find((m) => m.sessionName === sessionName);
      if (member) return member;
    }
    return undefined;
  }

  /**
   * Turn `@Name` in an agent's reply into a real Slack mention of that
   * agent's bot user, for every agent of the account with an installed bot
   * — including agents on other machines (the identity cache holds the
   * whole account). Names nobody owns are left as typed.
   *
   * @param text - Reply text
   * @param channelId - Slack channel the text goes to; when two agents share
   *   a first name, the one in this channel is meant
   * @returns Text with `<@Uxxx>` mentions
   */
  async linkAgentMentions(text: string, channelId?: string): Promise<string> {
    if (!text || !text.includes('@')) return text;
    text = await this.linkHumanMentions(text);
    if (!this.deps.identities) return text;
    const store = await this.deps.identities.load();
    const byName = new Map<string, string>();
    // A duplicated first name carries its team in the bot's display name —
    // "Ella (Crewly Marketing)" — while agents write "@Ella" (2026-09-25:
    // Atlas's "@Ella" stayed plain text). Index the bare name too, but only
    // when exactly one agent has it; an ambiguous bare name stays unlinked.
    const bareOwners = new Map<string, Set<string>>();
    const fullNames: Array<{ name: string; id: string }> = [];
    // Agents on OTHER machines of the account with a bot of their own: Cloud
    // knows them only by <@BOTID>, and the local identity file holds this
    // machine's bots only. The channel directory names them (CREW-860).
    const known = new Set(store.identities.map((r) => r.botUserId).filter((id): id is string => !!id));
    const remote = channelId
      ? ((await getSlackDirectoryService()?.list(channelId).catch(() => [])) ?? [])
          .filter((e) => e.kind === 'agent' && e.source === 'this-account' && e.inChannel && !!e.botUserId && !known.has(e.botUserId))
          .map((e) => ({ status: 'installed' as const, botUserId: e.botUserId, displayName: e.name, agentSession: e.agentSession ?? '' }))
      : [];
    for (const r of [...store.identities, ...remote]) {
      if (r.status !== 'installed' || !r.botUserId || !r.displayName) continue;
      const full = r.displayName.trim();
      byName.set(full.toLowerCase(), r.botUserId);
      const bare = full.replace(/\s*\([^)]*\)\s*$/u, '').trim();
      if (bare && bare !== full) {
        fullNames.push({ name: full, id: r.botUserId });
        const set = bareOwners.get(bare.toLowerCase()) ?? new Set<string>();
        set.add(r.botUserId);
        bareOwners.set(bare.toLowerCase(), set);
      }
    }
    for (const [bare, ids] of bareOwners) {
      if (byName.has(bare)) continue;
      if (ids.size === 1) {
        byName.set(bare, [...ids][0]);
        continue;
      }
      // Two Ellas (Crewly Marketing / Personal Assistant Team): the one in
      // this channel is meant. Only asked when the text names her.
      if (!channelId || !new RegExp(`@${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'iu').test(text)) continue;
      // First the room's own roster (agents Crewly put in this channel —
      // no Slack scope needed; agent bots can't read private-channel
      // members), then Slack's member list.
      await this.load();
      const roster = this.rosterBotIds(channelId, store.identities);
      let here = [...ids].filter((id) => roster.has(id));
      if (here.length !== 1) {
        const members = await this.membersOf(channelId);
        here = [...ids].filter((id) => members?.has(id));
      }
      if (here.length === 1) byName.set(bare, here[0]);
    }
    if (byName.size === 0) return text;
    // "@Ella (Crewly Marketing)" written out in full — longest names first.
    for (const { name, id } of fullNames.sort((a, b) => b.name.length - a.name.length)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      text = text.replace(new RegExp(`(?<![\\w<@])@${escaped}`, 'giu'), `<@${id}>`);
    }
    return text.replace(/(?<![\w<@])@([\p{L}\p{N}_.-]+)/gu, (whole, name: string) => {
      const id = byName.get(name.replace(/[.-]+$/u, '').toLowerCase());
      return id ? `<@${id}>` : whole;
    });
  }

  /**
   * Agent sessions on the Crewly room mapped to a Slack channel — the agents
   * that are in that channel. Empty when the channel isn't mapped (or the
   * store hasn't loaded yet).
   *
   * @param slackChannelId - Slack channel id
   * @returns Agent session names
   */
  rosterSessions(slackChannelId: string): string[] {
    const mapping = this.findBySlackChannelId(slackChannelId);
    const room = mapping ? this.deps.chat.getChannelForBridge(mapping.chatChannelId) : null;
    return (room?.members ?? []).map((m) => m.sessionName);
  }

  /**
   * Bot user ids of the agents on the Crewly room mapped to a Slack channel.
   *
   * @param slackChannelId - Slack channel id
   * @param identities - The account's agent identities
   * @returns Bot user ids (empty when the channel isn't mapped)
   */
  private rosterBotIds(
    slackChannelId: string,
    identities: ReadonlyArray<{ agentSession: string; botUserId?: string | null }>,
  ): Set<string> {
    const sessions = new Set(this.rosterSessions(slackChannelId));
    const ids = new Set<string>();
    for (const r of identities) if (r.botUserId && sessions.has(r.agentSession)) ids.add(r.botUserId);
    return ids;
  }

  /**
   * Members of a Slack channel, cached briefly. Null when Slack can't say.
   *
   * @param channelId - Slack channel id
   * @returns Member user ids, or null
   */
  private async membersOf(channelId: string): Promise<Set<string> | null> {
    const cached = this.channelMembers.get(channelId);
    if (cached && Date.now() - cached.at < SLACK_TEAM_CHANNEL_CONSTANTS.MEMBER_CACHE_TTL_MS) return cached.ids;
    if (!this.deps.slack.listChannelMembers) return null;
    try {
      const ids = new Set(await this.deps.slack.listChannelMembers(channelId));
      this.channelMembers.set(channelId, { at: Date.now(), ids });
      return ids;
    } catch (err) {
      this.logger.warn('Could not list channel members to pick between same-named agents', {
        channelId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * The people (not Crewly agents) a message @'s.
   *
   * A native `<@U…>` mention is not a person when the id is a local agent's
   * own bot (any team), the orchestrator's bot, the connected master bot, or
   * a bot the directory lists (agents on other machines, other accounts'
   * agents, other bots in the channel). The directory is the same cached
   * list the roster line reads, so no extra Slack call is made per message.
   * Every other id is a person — someone the agents were not asked to answer
   * for.
   *
   * A plain `@Name` that matched no agent but is a person who has spoken in
   * a mapped channel is a person too, and is taken out of
   * `resolved.unknown` so nobody is offered a "did you mean" for it.
   *
   * @param message - The inbound message
   * @param resolved - Agent mentions already resolved (its `unknown` is pruned)
   * @param teams - Every local team
   * @returns People's user ids and plain names
   */
  private async peopleMentions(
    message: SlackIncomingMessage,
    resolved: ResolvedSlackMentions,
    teams: Team[],
  ): Promise<{ userIds: string[]; names: string[] }> {
    const names: string[] = [];
    resolved.unknown = resolved.unknown.filter((u) => {
      if (!this.humanNames.has(u.token.toLowerCase())) return true;
      names.push(u.token);
      return false;
    });

    let pending = extractNativeMentionIds(message.text ?? '');
    if (pending.length === 0) return { userIds: [], names };
    const agentIds = new Set<string>();
    if (this.deps.identities) {
      for (const m of teams.flatMap((t) => teamChannelMembers(t))) {
        const id = this.deps.identities.get(m.sessionName)?.botUserId;
        if (id) agentIds.add(id);
      }
      const orc = this.deps.identities.getInstalled(CREWLY_CONSTANTS.SESSIONS.ORCHESTRATOR_NAME)?.botUserId;
      if (orc) agentIds.add(orc);
    }
    const masterBot = await this.deps.slack.getBotUserId?.().catch(() => null);
    if (masterBot) agentIds.add(masterBot);
    pending = pending.filter((id) => !agentIds.has(id));
    if (pending.length > 0) {
      const directory = await getSlackDirectoryService()?.list(message.channelId).catch(() => null);
      // Any bot it knows — our agents on other machines, another account's
      // agents, other vendors' bots — is not a person; we only stay quiet
      // for people.
      const directoryBots = new Set(
        (directory ?? []).filter((e) => e.kind !== 'human' && e.botUserId).map((e) => e.botUserId as string),
      );
      pending = pending.filter((id) => !directoryBots.has(id));
    }
    return { userIds: pending, names };
  }

  /**
   * Whether a message with no addressee of its own continues a
   * person-to-person exchange (specs/slack-room-presence.md "Follow-ups of a
   * person-to-person exchange"). Reads the huddle rows already recorded, so it
   * holds across restarts.
   *
   * - In a thread: walking back from the newest row, agents' posts and human
   *   rows with no addressee (or an inherited one) are skipped; the first
   *   human row with an addressee decides. An agent (here or on another
   *   machine) or `@here` → no inheritance; the most recent people-only row
   *   older than that is returned as `recent`, for the prompt backstop.
   *   People only → inherit them (or `recent`, for a direct request by
   *   someone other than those people). Either way only while that @ is
   *   within the person-exchange window: an exchange that went quiet is over,
   *   and nothing is returned.
   * - At the top level: the channel's previous top-level row, when it came
   *   within the follow-up window and was addressed to people only — inherited
   *   when the same person wrote it, `recent` otherwise.
   *
   * `request` marks a `recent` exchange whose new message reads as a direct
   * request ({@link isDirectRequest}) from someone the exchange did not address.
   *
   * @param message - The inbound message (no addressee of its own)
   * @param chatChannelId - Its huddle
   * @param threadId - Its huddle thread root, when the Slack thread is known here
   * @returns Inherited people (with why), people of a recent exchange, and whether the message is a request
   */
  private personExchangeOf(
    message: SlackIncomingMessage,
    chatChannelId: string,
    threadId: string | undefined,
  ): { inherit: { people: string[]; reason: 'same-sender-followup' | 'person-exchange' } | null; recent: string[]; request: boolean } {
    const none = { inherit: null, recent: [] as string[], request: false };
    const peopleOf = (m: ChatMessageDTO): string[] => {
      const v = m.metadata?.[SLACK_TEAM_CHANNEL_CONSTANTS.PEOPLE_MENTIONS_METADATA_KEY];
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
    };
    const isHuman = (m: ChatMessageDTO): boolean =>
      m.senderType === 'user' && !m.metadata?.[OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION];
    const addressesAgent = (m: ChatMessageDTO): boolean => {
      const elsewhere = m.metadata?.[SLACK_TEAM_CHANNEL_CONSTANTS.AGENT_MENTIONS_METADATA_KEY];
      return (
        (m.mentions?.length ?? 0) > 0 ||
        (Array.isArray(elsewhere) && elsewhere.length > 0) ||
        SLACK_BROADCAST_MENTION_RE.test(m.content ?? '')
      );
    };
    const seconds = (ts: unknown): number => (typeof ts === 'string' ? Number.parseFloat(ts) : Number.NaN);
    const within = (m: ChatMessageDTO, windowMs: number): boolean => {
      const gapMs = (seconds(message.ts) - seconds(m.metadata?.slackTs)) * 1000;
      return Number.isFinite(gapMs) && gapMs >= 0 && gapMs <= windowMs;
    };
    const withinWindow = (m: ChatMessageDTO): boolean =>
      within(m, this.windowMs(SLACK_TEAM_CHANNEL_CONSTANTS.PEOPLE_FOLLOWUP_WINDOW_ENV, SLACK_TEAM_CHANNEL_CONSTANTS.PEOPLE_FOLLOWUP_WINDOW_MS));
    const withinExchange = (m: ChatMessageDTO): boolean =>
      within(m, this.windowMs(SLACK_TEAM_CHANNEL_CONSTANTS.PERSON_EXCHANGE_WINDOW_ENV, SLACK_TEAM_CHANNEL_CONSTANTS.PERSON_EXCHANGE_WINDOW_MS));
    const sameSender = (m: ChatMessageDTO): boolean => !!message.userId && m.metadata?.slackUserId === message.userId;
    // Worded as a request, by someone other than the people the exchange
    // addressed: the room's human asking for something, not a continuation
    // (2026-10-02, #personal-assistant-team: "帮我设置一下下周…").
    const asksForSomething = (people: readonly string[]): boolean =>
      isDirectRequest(message.text ?? '') && !(message.userId && people.includes(message.userId));
    const recentOf = (people: string[]) => ({ inherit: null, recent: people, request: asksForSomething(people) });

    if (message.threadTs) {
      if (!threadId || !this.deps.chat.listThreadForBridge) return none;
      const rows = this.deps.chat.listThreadForBridge(chatChannelId, threadId);
      let agentAddressed = false;
      for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (!isHuman(row) || row.metadata?.slackTs === message.ts) continue;
        // An inherited addressee is not an @: the exchange is timed from
        // the last explicit human-to-human @.
        if (row.metadata?.[SLACK_TEAM_CHANNEL_CONSTANTS.ADDRESSEE_INHERITED_METADATA_KEY]) continue;
        const people = peopleOf(row);
        if (addressesAgent(row)) {
          agentAddressed = true;
          continue;
        }
        if (people.length === 0) continue;
        // An exchange that went quiet is over: the normal rules apply again,
        // and the prompt says nothing about it either (2026-10-02: a request
        // 77 min after the last human-to-human @ was told to stay silent).
        if (!withinExchange(row)) return none;
        if (agentAddressed) return recentOf(people);
        if (sameSender(row) && withinWindow(row)) return { inherit: { people, reason: 'same-sender-followup' }, recent: [], request: false };
        if (asksForSomething(people)) return recentOf(people);
        return { inherit: { people, reason: 'person-exchange' }, recent: [], request: false };
      }
      return none;
    }

    const previous = this.deps.chat.findLatestSlackRoot(chatChannelId);
    if (!previous || !isHuman(previous) || addressesAgent(previous) || !withinWindow(previous)) return none;
    const people = peopleOf(previous);
    if (people.length === 0) return none;
    return sameSender(previous)
      ? { inherit: { people, reason: 'same-sender-followup' }, recent: [], request: false }
      : recentOf(people);
  }

  /**
   * A time window, from its env override when that is a non-negative number,
   * else the default.
   *
   * @param envVar - Env var holding milliseconds
   * @param fallbackMs - Default
   * @returns Milliseconds
   */
  private windowMs(envVar: string, fallbackMs: number): number {
    const raw = process.env[envVar];
    const parsed = raw !== undefined && raw.trim() !== '' ? Number(raw) : Number.NaN;
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackMs;
  }

  /**
   * How to name people in an agent's prompt: `Name (<@U…>)` when a name is
   * known (someone who spoke in a mapped channel, the owner, or a channel
   * member the cached directory lists), else the bare mention. Plain typed
   * names are kept as `@Name`.
   *
   * @param people - Slack user ids and/or typed names
   * @param slackChannelId - Channel, for the directory lookup
   * @returns One label per person
   */
  private async personLabels(people: readonly string[], slackChannelId: string): Promise<string[]> {
    const names = new Map<string, string>();
    if (people.some((p) => /^[UW][A-Z0-9]+$/.test(p))) {
      const directory = await getSlackDirectoryService()?.list(slackChannelId).catch(() => null);
      for (const e of directory ?? []) {
        const id = /^<@([UW][A-Z0-9]+)>$/.exec(e.mention ?? '')?.[1];
        if (id && e.kind === 'human' && e.name && !names.has(id)) names.set(id, e.name);
      }
    }
    // Names people were seen under (lower-cased), for anyone the directory missed.
    for (const [name, id] of this.humanNames) if (!names.has(id)) names.set(id, name);
    return people.map((p) => {
      if (!/^[UW][A-Z0-9]+$/.test(p)) return `@${p}`;
      const name = names.get(p);
      return name ? `${name} (<@${p}>)` : `<@${p}>`;
    });
  }

  /**
   * Remember a person's names so an agent writing `@Their Name` reaches them.
   *
   * @param userId - Slack user id
   * @param names - Real name, handle, … (blanks ignored)
   */
  rememberHuman(userId: string, names: ReadonlyArray<string | undefined>): void {
    for (const n of names) {
      const key = (n ?? '').trim().toLowerCase();
      if (key && key !== userId.toLowerCase()) this.humanNames.set(key, userId);
    }
  }

  /**
   * Turn `@Steve Huang` (a person, possibly a multi-word name) into a real
   * Slack mention. Agents wrote the owner's name and Slack showed plain text —
   * no notification — because only agent bots were ever linked, and only
   * single-word names (2026-09-24). The owner's names are looked up once; any
   * other person is known once they have spoken in a mapped channel.
   *
   * @param text - Reply text
   * @returns Text with `<@Uxxx>` for known people
   */
  private async linkHumanMentions(text: string): Promise<string> {
    if (!this.ownerNamesLoaded) {
      this.ownerNamesLoaded = true;
      const owner = this.deps.getOwnerUserId?.() ?? null;
      if (owner && this.deps.slack.getUserInfo) {
        try {
          const info = await this.deps.slack.getUserInfo(owner);
          this.rememberHuman(owner, [info.realName, info.name]);
        } catch {
          this.ownerNamesLoaded = false; // try again next reply
        }
      }
    }
    if (this.humanNames.size === 0) return text;
    // Longest names first, so "Steve Huang" wins over a person called "Steve".
    const names = [...this.humanNames.keys()].sort((a, b) => b.length - a.length);
    let out = text;
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?<![\\w<@])@${escaped}(?![\\p{L}\\p{N}_])`, 'giu');
      out = out.replace(re, `<@${this.humanNames.get(name)}>`);
    }
    return out;
  }

  /**
   * Show "<agent> is working on it…" in the thread, at the agent's request.
   *
   * Agents that must answer get this placeholder the moment the message
   * arrives. Agents that were only *told* — a message nobody addressed to
   * them, passed along so they can judge whether it concerns them — get none,
   * because a placeholder promises a reply and most of them will not send
   * one. When one of them does decide to answer, it calls this, so the owner
   * sees who has taken the message on: two agents deciding to answer show two
   * placeholders, which is exactly the signal the owner asked for.
   *
   * The key matches the one the reply is mirrored under, so the agent's
   * actual answer replaces the placeholder rather than landing beside it.
   *
   * @param input - Chat channel and thread the agent is answering in
   * @returns Whether a placeholder is now showing, or why not
   */
  async beginWorkingForAgent(input: {
    chatChannelId: string;
    agentSession: string;
    threadId?: string;
  }): Promise<{ ok: true; slackChannelId: string; threadTs?: string } | { ok: false; reason: string }> {
    const mapping = (this.store?.mappings ?? []).find((m) => m.chatChannelId === input.chatChannelId);
    if (!mapping) return { ok: false, reason: 'not_a_slack_channel' };
    if (!this.deps.typing) return { ok: false, reason: 'placeholders_unavailable' };
    if (!this.deps.slack.isConnected()) return { ok: false, reason: 'slack_not_connected' };

    const resolvedTs = this.resolveOutboundThreadTs(mapping, {
      channelId: input.chatChannelId,
      senderId: input.agentSession,
      ...(input.threadId ? { threadId: input.threadId } : {}),
    } as ChatMessageDTO);
    if (resolvedTs === null) return { ok: false, reason: 'thread_not_in_this_channel' };
    // A placeholder answers a message, in that message's thread. With no
    // thread named there is nothing it stands for, and a top-level one would
    // be replaced by the agent's next unrelated top-level post.
    if (!resolvedTs) return { ok: false, reason: 'no_thread' };
    const threadTs = resolvedTs;

    // Match on every name the member may run under (sessionName, agentId, the
    // derived name) — a sessionName-only match fell back to the raw session id
    // in the placeholder ("think-tank-atlas-b4e166f6 is working on it…").
    const isAgent = (t: Team, m: TeamMember): boolean =>
      m.sessionName === input.agentSession || m.agentId === input.agentSession || resolveMemberSessionName(t.name, m) === input.agentSession;
    const team = (await this.deps.storage.getTeams()).find((t) => (t.members ?? []).some((m) => isAgent(t, m)));
    const member = team?.members.find((m) => isAgent(team, m));
    const installed = this.deps.identities?.getInstalled(input.agentSession) ?? null;
    const displayName = member?.name ?? input.agentSession;
    const identity = installed
      ? { botToken: installed.botToken, displayName }
      : { displayName, ...slackIdentityFor(member, input.agentSession) };

    await this.deps.typing.begin(
      { agentSession: input.agentSession, slackChannelId: mapping.slackChannelId, ...(threadTs ? { threadTs } : {}) },
      identity,
      'typing',
    );
    this.logger.info('Agent took a message on', {
      agentSession: input.agentSession,
      slackChannel: mapping.slackChannelName,
      threaded: Boolean(threadTs),
    });
    return { ok: true, slackChannelId: mapping.slackChannelId, ...(threadTs ? { threadTs } : {}) };
  }

  /**
   * Put a file into the Slack channel an agent is replying in.
   *
   * Agents reply through `reply-channel`, which posts a chat-v2 message that
   * the outbound mirror turns into Slack text. That path carries words and
   * nothing else, so an agent asked for a PDF had no way to hand one over:
   * it uploaded to Drive and pasted a link, and when asked why, correctly
   * reported that the interface it was told to use only sends text.
   *
   * This gives it the other half. The agent names the chat channel it
   * already knows — it has no reason to know Slack channel ids — and we
   * resolve the Slack channel, the thread its reply belongs in, and its own
   * bot token, so the file arrives from the same identity as its words
   * rather than from the workspace app.
   *
   * @param input - Chat channel, agent, file and optional caption/thread
   * @returns What was uploaded, or why it could not be
   */
  async attachFileForAgent(input: {
    chatChannelId: string;
    agentSession: string;
    filePath: string;
    filename?: string;
    title?: string;
    comment?: string;
    threadId?: string;
    /**
     * Where the agent's current work answers (the `reply` resolver,
     * work-item-destination.wiring). Used when no thread is named; null/absent
     * = no known place → top level, never "the latest thread in the channel".
     */
    destination?: { slackChannelId: string; threadTs?: string; topic?: string } | null;
  }): Promise<
    | { ok: true; slackChannelId: string; threadTs?: string; fileId?: string; asAgentBot: boolean }
    | { ok: false; reason: string }
  > {
    const mapping = (this.store?.mappings ?? []).find((m) => m.chatChannelId === input.chatChannelId);
    if (!mapping) return { ok: false, reason: 'not_a_slack_channel' };
    if (!this.deps.slack.isConnected()) return { ok: false, reason: 'slack_not_connected' };

    // A thread the agent named wins. Otherwise the file goes where its reply
    // goes — the work's origin, the same resolver as `reply` — and only when
    // that place is in this channel. It used to fall back to the channel's
    // latest Slack thread: Atlas's answer to a #morning-brief question landed
    // in the owner's unrelated Blender-video thread (2026-10-01).
    let threadTs: string | undefined;
    let topic: string | undefined;
    if (input.threadId) {
      const resolvedTs = this.resolveOutboundThreadTs(mapping, {
        channelId: input.chatChannelId,
        senderId: input.agentSession,
        threadId: input.threadId,
      } as ChatMessageDTO);
      if (resolvedTs === null) return { ok: false, reason: 'thread_not_in_this_channel' };
      threadTs = resolvedTs;
    } else if (input.destination && input.destination.slackChannelId === mapping.slackChannelId) {
      threadTs = input.destination.threadTs;
      if (!threadTs) topic = input.destination.topic;
    }
    const comment = topic ? withTopicLine(topic, input.comment ?? '').trim() : input.comment;

    const installed = this.deps.identities?.getInstalled(input.agentSession) ?? null;
    // No bot of its own: an image still goes out under the agent's name.
    let persona: { username: string; iconEmoji?: string; iconUrl?: string } | undefined;
    if (!installed) {
      const id = slackIdentityFor(await this.findPostingMember(mapping, input.agentSession).catch(() => undefined), input.agentSession);
      persona = { username: id.username ?? input.agentSession, ...(id.iconEmoji ? { iconEmoji: id.iconEmoji } : {}), ...(id.iconUrl ? { iconUrl: id.iconUrl } : {}) };
    }

    try {
      const result = await this.deps.slack.uploadFile({
        channelId: mapping.slackChannelId,
        filePath: input.filePath,
        ...(input.filename ? { filename: input.filename } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(comment ? { initialComment: comment } : {}),
        ...(threadTs ? { threadTs } : {}),
        ...(installed ? { botToken: installed.botToken } : {}),
        ...(persona ? { persona } : {}),
      });
      // The file is the agent answering in that thread: no "working on it"
      // may be left there (2026-09-28).
      await this.deps.typing?.dropThread?.({
        agentSession: input.agentSession,
        slackChannelId: mapping.slackChannelId,
        ...(threadTs ? { threadTs } : {}),
      }).catch(() => 0);
      this.logger.info('Agent attached a file to its Slack channel', {
        agentSession: input.agentSession,
        slackChannel: mapping.slackChannelName,
        threaded: Boolean(threadTs),
        asAgentBot: Boolean(installed),
      });
      return {
        ok: true,
        slackChannelId: mapping.slackChannelId,
        ...(threadTs ? { threadTs } : {}),
        ...(result.fileId ? { fileId: result.fileId } : {}),
        asAgentBot: Boolean(installed),
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.logger.warn('Agent file attach failed', { agentSession: input.agentSession, reason });
      return { ok: false, reason };
    }
  }

  /**
   * The Slack thread an outbound agent message belongs to.
   *
   * Only what the message itself names counts: a Slack thread key, or its
   * chat thread root's `slackThreadTs`. A message with no thread is a
   * top-level post. There is no "latest Slack thread in the channel"
   * fallback any more — it put every scheduled report into whatever thread
   * the owner last started (specs/2026-10-02-harness-owned-routing.md:
   * "Never: … latest root").
   *
   * @param mapping - Channel mapping
   * @param dto - The outbound message (thread reference / metadata)
   * @returns Slack thread ts, undefined for top level, null when the named thread key is another channel's (do not post)
   */
  private resolveOutboundThreadTs(mapping: SlackTeamChannelMapping, dto: ChatMessageDTO): string | undefined | null {
    // A Slack thread key the agent named (`--thread <channel>:<ts>`), on the
    // row or as the thread reference itself — only for this channel.
    const named =
      parseSlackThreadKey(dto.metadata?.[SLACK_THREAD_KEY_CONSTANTS.METADATA_KEY]) ?? parseSlackThreadKey(dto.threadId);
    if (named && named.slackChannelId === mapping.slackChannelId) return named.threadTs;
    if (dto.threadId && !named) {
      const root = this.deps.chat.getMessageForBridge(dto.threadId);
      const ts = root?.metadata?.slackThreadTs;
      if (typeof ts === 'string' && ts) return ts;
      // The root never reached Slack (or predates recordSlackRoot): no
      // thread to put this in. Top level beats someone else's thread.
      this.logger.info('Chat thread root has no Slack thread — posting top level', {
        slackChannel: mapping.slackChannelName,
        sender: dto.senderId,
        threadId: dto.threadId,
      });
      return undefined;
    }
    // A thread key for another channel is not replaced by this channel's
    // latest thread or a top-level post (specs/2026-10-02-harness-owned-routing.md §1 — the
    // reply paths resolve such keys before a row is written).
    if (named) {
      this.logger.warn('Outbound thread key names another Slack channel — not guessing a thread here', {
        slackChannel: mapping.slackChannelName,
        namedChannel: named.slackChannelId,
        sender: dto.senderId,
      });
      return null;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Agent identities (real bot users)
  // -------------------------------------------------------------------------

  /**
   * Give every member of a mapped team a real Slack identity: ask Cloud for
   * one where missing, announce the owner's install links in the team's
   * channel (once per agent per channel), and invite installed bots into the
   * channel (once). Silent no-op when identities are unavailable (no Cloud
   * login) or the owner has not stored a config token yet.
   *
   * @param team - The team
   * @param mapping - Its channel mapping
   * @returns Counts, for logging and the REST surface
   */
  async ensureIdentities(
    team: Team,
    mapping: SlackTeamChannelMapping,
  ): Promise<{ provisioned: number; announced: number; invited: number; skipped: string | null }> {
    const identities = this.deps.identities;
    const result = { provisioned: 0, announced: 0, invited: 0, skipped: null as string | null };
    if (!identities || !identities.isAvailable()) {
      result.skipped = 'identities unavailable';
      return result;
    }
    await identities.load();
    const pendingLinks: Array<{ name: string; url: string; session: string }> = [];
    for (const member of teamChannelMembers(team)) {
      let record = identities.get(member.sessionName);
      if (!record || record.status !== 'installed') {
        try {
          record = await identities.provision(member.sessionName, member.name, brand`${member.name} — ${member.role} on ${team.name} (Crewly)`);
          result.provisioned += 1;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // A missing/invalid config token stops the whole pass — every
          // member would fail the same way. Anything else is per-member.
          if (/config_token|not_configured|not_logged_in/i.test(message) || /config(uration)? token/i.test(message)) {
            this.logger.info('Agent identities skipped', { reason: message });
            result.skipped = message;
            break;
          }
          warnUnlessOfflineRepeat(this.logger, 'slack-identity-provision', 'Could not provision Slack identity', { agent: member.sessionName, error: message });
          continue;
        }
      }
      if (record.status === 'pending_install' && record.installUrl && !record.announcedIn.includes(mapping.slackChannelId)) {
        pendingLinks.push({ name: member.name, url: record.installUrl, session: member.sessionName });
      }
      if (record.status === 'installed' && record.botUserId && !record.invitedTo.includes(mapping.slackChannelId)) {
        if (await this.inviteBot(mapping, member.sessionName, record.botUserId)) result.invited += 1;
      }
    }
    if (pendingLinks.length > 0) {
      const lines = pendingLinks.map((p) => `• *${p.name}* → <${p.url}|Install ${p.name}>`);
      await this.deps.slack
        .sendMessage({
          channelId: mapping.slackChannelId,
          text: [
            `:id: Created Slack identities for ${pendingLinks.length} member${pendingLinks.length === 1 ? '' : 's'} of *${team.name}*. Tap to install each one (once per member):`,
            ...lines,
            '_Once installed, each shows up in the member list under its own name and can be @-mentioned._',
          ].join('\n'),
          skipChatV2Mirror: true,
        })
        .then(async () => {
          for (const p of pendingLinks) await identities.markChannel(p.session, { announcedIn: mapping.slackChannelId });
          result.announced = pendingLinks.length;
        })
        .catch((err: unknown) => {
          this.logger.warn('Could not announce install links', { error: err instanceof Error ? err.message : String(err) });
        });
    }
    return result;
  }

  /**
   * Invite a newly installed agent bot into every channel of every team it
   * belongs to. Runs from the identity service's `onInstalled` hook.
   *
   * @param agentSession - The agent that just got its bot user
   */
  async inviteInstalledEverywhere(agentSession: string): Promise<void> {
    const identities = this.deps.identities;
    if (!identities) return;
    const record = identities.get(agentSession);
    if (!record?.botUserId) return;
    await this.load();
    const teams = await this.deps.storage.getTeams();
    for (const team of teams) {
      if (!teamChannelMembers(team).some((m) => m.sessionName === agentSession)) continue;
      const mapping = this.findByTeamId(team.id);
      if (!mapping || record.invitedTo.includes(mapping.slackChannelId)) continue;
      await this.inviteBot(mapping, agentSession, record.botUserId);
    }
    // Rooms the agent is a member of: channels Crewly created for a set of
    // agents (ensureAgentChannel), and Slack channels the owner added it to
    // from Crewly before its bot existed.
    for (const mapping of this.store?.mappings ?? []) {
      const inIt = isAdhocMapping(mapping) ? (mapping.members ?? []).includes(agentSession) : (mapping.guestSessions ?? []).includes(agentSession);
      if (!inIt || record.invitedTo.includes(mapping.slackChannelId)) continue;
      await this.inviteBot(mapping, agentSession, record.botUserId);
    }
  }

  /** Invite one bot user into a mapped channel and remember it. */
  private async inviteBot(mapping: SlackTeamChannelMapping, agentSession: string, botUserId: string): Promise<boolean> {
    try {
      await this.deps.slack.inviteToChannel(mapping.slackChannelId, [botUserId]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = describeSlackError(err).code;
      const alreadyIn = /already_in_channel/.test(message) || code === 'already_in_channel';
      // The workspace bot is usually not in a private room the owner made;
      // another member's own bot can invite instead.
      if (!alreadyIn && !(await this.inviteViaMemberBot(mapping, agentSession, botUserId))) {
        this.logger.warn('Could not invite agent bot into channel', { agentSession, channel: mapping.slackChannelName, error: message });
        return false;
      }
    }
    await this.deps.identities?.markChannel(agentSession, { invitedTo: mapping.slackChannelId });
    this.logger.info('Agent bot invited into team channel', { agentSession, channel: `#${mapping.slackChannelName}` });
    return true;
  }

  /**
   * Invite a bot with another room member's own bot token (the workspace bot
   * is not in the room). Tries each member that has a bot until one works.
   *
   * @returns True when the bot is now in the channel
   */
  private async inviteViaMemberBot(mapping: SlackTeamChannelMapping, agentSession: string, botUserId: string): Promise<boolean> {
    const ops = this.deps.channelOps;
    if (!ops || !isAdhocMapping(mapping)) return false;
    for (const token of this.memberTokens(mapping, [agentSession])) {
      const res = await ops.invite(mapping.slackChannelId, botUserId, token);
      if (res.ok || res.error === 'already_in_channel') return true;
    }
    return false;
  }

  /** Installed bot tokens of an ad-hoc room's members, minus `except`. */
  private memberTokens(mapping: SlackTeamChannelMapping, except: readonly string[] = []): string[] {
    return [
      ...new Set(
        (mapping.members ?? [])
          .filter((s) => !except.includes(s))
          .map((s) => this.deps.identities?.getInstalled(s)?.botToken)
          .filter((t): t is string => !!t),
      ),
    ];
  }

  /**
   * Take an agent's bot out of a room's Slack channel: the workspace bot
   * removes it (`conversations.kick`), else the agent's own bot leaves.
   *
   * @returns True when the bot is out (or was never in)
   */
  private async removeBot(mapping: SlackTeamChannelMapping, agentSession: string): Promise<boolean> {
    const installed = this.deps.identities?.getInstalled(agentSession) ?? null;
    if (!installed) return false;
    if (this.deps.slack.kickFromChannel && this.deps.slack.isConnected()) {
      try {
        await this.deps.slack.kickFromChannel(mapping.slackChannelId, installed.botUserId);
        return true;
      } catch (err) {
        if (describeSlackError(err).code === 'not_in_channel') return true;
      }
    }
    const ops = this.deps.channelOps;
    if (!ops) return false;
    const res = await ops.leave(mapping.slackChannelId, installed.botToken);
    return res.ok || res.error === 'not_in_channel' || res.error === 'channel_not_found';
  }

  // -------------------------------------------------------------------------
  // Crewly channels (specs/2026-10-07-crewly-channels.md): ad-hoc rooms
  // managed from Crewly — members, name, archive — and kept in step with Slack.
  // -------------------------------------------------------------------------

  /**
   * Add an agent of another team to a team's channel as a guest: it hears
   * the channel, can be @'d and answers there, and stays through team saves.
   * Its bot is invited when it has one.
   *
   * @param teamId - The channel's team
   * @param session - The agent's session name
   * @returns The channel's guests, and whether the bot was invited
   * @throws Error when the team has no channel, or the session is not an agent of this machine
   */
  async addTeamChannelGuest(teamId: string, session: string): Promise<{ guests: string[]; added: boolean; invited: boolean }> {
    return this.serialised(teamId, async () => {
      await this.load();
      const mapping = this.findByTeamId(teamId);
      const teams = await this.deps.storage.getTeams();
      const team = teams.find((t) => t.id === teamId);
      if (!mapping || !team) throw new Error(`No Slack channel is linked to this team: ${teamId}`);
      const wanted = session.trim();
      if (teamChannelMembers(team).some((m) => m.sessionName === wanted)) {
        throw new Error(`${wanted} is a member of this team, not a guest`);
      }
      if (!teams.some((t) => teamChannelMembers(t).some((m) => m.sessionName === wanted))) {
        throw new Error(`Not an agent of this machine: ${wanted}`);
      }
      const before = mapping.guestSessions ?? [];
      if (before.includes(wanted)) return { guests: [...before], added: false, invited: false };
      mapping.guestSessions = [...before, wanted];
      await this.save();
      const roster = teamChannelRoster(team, mapping, teams).map((m) => m.sessionName);
      this.deps.chat.setHuddleMembers(mapping.chatChannelId, roster);
      if (this.deps.identities) await this.deps.identities.load();
      const record = this.deps.identities?.get(wanted);
      const invited = record?.status === 'installed' && record.botUserId ? await this.inviteBot(mapping, wanted, record.botUserId) : false;
      this.deps.onRoomsChanged?.();
      this.logger.info('Guest added to a team channel', { teamId, slackChannel: `#${mapping.slackChannelName}`, session: wanted, invited });
      return { guests: [...mapping.guestSessions], added: true, invited };
    });
  }

  /**
   * Take a guest out of a team's channel. Its bot stays in the Slack
   * channel (the owner removes it there if wanted); it is no longer on the
   * roster, so it is neither told nor resolved by name.
   *
   * @param teamId - The channel's team
   * @param session - The guest's session name
   * @returns The remaining guests, and whether the session was one
   * @throws Error when the team has no channel
   */
  async removeTeamChannelGuest(teamId: string, session: string): Promise<{ guests: string[]; removed: boolean }> {
    return this.serialised(teamId, async () => {
      await this.load();
      const mapping = this.findByTeamId(teamId);
      const teams = await this.deps.storage.getTeams();
      const team = teams.find((t) => t.id === teamId);
      if (!mapping || !team) throw new Error(`No Slack channel is linked to this team: ${teamId}`);
      const wanted = session.trim();
      const before = mapping.guestSessions ?? [];
      if (!before.includes(wanted)) return { guests: [...before], removed: false };
      const next = before.filter((s) => s !== wanted);
      if (next.length > 0) mapping.guestSessions = next;
      else delete mapping.guestSessions;
      await this.save();
      const roster = teamChannelRoster(team, mapping, teams).map((m) => m.sessionName);
      if (roster.length > 0) this.deps.chat.setHuddleMembers(mapping.chatChannelId, roster);
      this.deps.onRoomsChanged?.();
      this.logger.info('Guest removed from a team channel', { teamId, slackChannel: `#${mapping.slackChannelName}`, session: wanted });
      return { guests: next, removed: true };
    });
  }

  /**
   * Set an ad-hoc room's members from Crewly. Added agents' bots are invited
   * into the Slack channel; removed agents' bots are taken out. Removed
   * agents are remembered (`excluded`) so they are not added back
   * automatically if Slack refused to take their bot out.
   *
   * @param slackChannelId - The room's Slack channel
   * @param sessions - The complete desired roster
   * @returns The diff and what Slack did with it
   * @throws Error when the channel is not an ad-hoc room
   */
  async setRoomMembers(slackChannelId: string, sessions: string[]): Promise<RoomMembershipChange> {
    return this.serialised(`room:${slackChannelId}`, async () => {
      await this.load();
      const mapping = this.findBySlackChannelId(slackChannelId);
      if (!mapping || !isAdhocMapping(mapping)) throw new Error(brand`Not a Crewly channel: ${slackChannelId}`);
      const wanted = [...new Set(sessions.map((x) => x.trim()).filter(Boolean))];
      const before = mapping.members ?? [];
      const added = wanted.filter((x) => !before.includes(x));
      const removed = before.filter((x) => !wanted.includes(x));
      const change: RoomMembershipChange = { added, removed, invited: [], notInvited: [], removedFromSlack: [], stillInSlack: [] };
      if (added.length === 0 && removed.length === 0) return change;
      if (this.deps.identities) await this.deps.identities.load();
      // Remove first, with the roster as it was: a leaving bot's token can
      // still help, and the remaining members' tokens can invite.
      for (const session of removed) {
        (await this.removeBot(mapping, session) ? change.removedFromSlack : change.stillInSlack).push(session);
      }
      mapping.members = wanted;
      const excluded = new Set([...(mapping.excluded ?? []).filter((x) => !added.includes(x)), ...removed]);
      if (excluded.size > 0) mapping.excluded = [...excluded];
      else delete mapping.excluded;
      this.deps.chat.setHuddleMembers(mapping.chatChannelId, wanted);
      await this.save();
      for (const session of added) {
        const record = this.deps.identities?.get(session);
        const ok = record?.status === 'installed' && record.botUserId ? await this.inviteBot(mapping, session, record.botUserId) : false;
        (ok ? change.invited : change.notInvited).push(session);
      }
      this.deps.onRoomsChanged?.();
      this.logger.info('Channel members changed from Crewly', { slackChannel: `#${mapping.slackChannelName}`, ...change });
      return change;
    });
  }

  /**
   * Rename an ad-hoc room's Slack channel from Crewly. The name is
   * normalised the way Slack wants it (lower case, no spaces, at most 80
   * characters); the name Slack applied is stored and returned, so Crewly
   * shows exactly what Slack shows.
   *
   * @param slackChannelId - The room's Slack channel
   * @param name - The name the owner typed
   * @returns The applied channel name (without `#`)
   * @throws Error when the room is unknown or Slack refused (name taken, no permission)
   */
  async renameRoom(slackChannelId: string, name: string): Promise<string> {
    return this.serialised(`room:${slackChannelId}`, async () => {
      await this.load();
      const mapping = this.findBySlackChannelId(slackChannelId);
      if (!mapping || !isAdhocMapping(mapping)) throw new Error(brand`Not a Crewly channel: ${slackChannelId}`);
      const desired = slackChannelNameFor(name);
      if (desired === mapping.slackChannelName) return desired;
      let applied: string | null = null;
      let lastError = 'rename_failed';
      if (this.deps.slack.isConnected()) applied = await this.deps.slack.renameChannel(slackChannelId, desired).catch(() => null);
      if (!applied && this.deps.channelOps) {
        if (this.deps.identities) await this.deps.identities.load();
        for (const token of this.memberTokens(mapping)) {
          const res = await this.deps.channelOps.rename(slackChannelId, desired, token);
          if (res.ok) {
            applied = res.name;
            break;
          }
          lastError = res.error;
          if (res.error === 'name_taken' || res.error === 'invalid_name') break;
        }
      }
      if (!applied) throw new Error(`Slack did not rename #${mapping.slackChannelName}: ${lastError}`);
      this.applyRoomName(mapping, applied);
      await this.save();
      this.logger.info('Channel renamed from Crewly', { slackChannelId, to: applied });
      return applied;
    });
  }

  /**
   * Archive an ad-hoc room from Crewly: the mapping and huddle go; the Slack
   * channel is archived when `archiveSlackChannel`, otherwise the members'
   * bots leave it (so it is not found again as a room).
   *
   * @param slackChannelId - The room's Slack channel
   * @param options - `archiveSlackChannel` for a channel Crewly created
   * @returns True when a room existed
   */
  async archiveRoom(slackChannelId: string, options: { archiveSlackChannel?: boolean } = {}): Promise<boolean> {
    const mapping = this.findBySlackChannelId(slackChannelId);
    if (!mapping || !isAdhocMapping(mapping)) return false;
    if (!options.archiveSlackChannel) {
      if (this.deps.identities) await this.deps.identities.load();
      for (const session of mapping.members ?? []) await this.removeBot(mapping, session);
    }
    const done = await this.unlinkTeam(mapping.teamId, { archiveSlackChannel: !!options.archiveSlackChannel });
    if (done) this.deps.onRoomsChanged?.();
    return done;
  }

  /**
   * Bring names and ad-hoc rosters in from Slack.
   *
   * - Every mapped channel (team and ad-hoc): a rename in Slack is shown in
   *   Crewly (mapping name and huddle name). A team channel's `derivedName`
   *   is left alone, so the owner's Slack name is not renamed back on the
   *   next team save.
   * - Ad-hoc rooms: local agents whose bot is in the Slack channel join the
   *   roster, unless the owner removed them in Crewly. (Leaving is handled by
   *   {@link pruneAdhocMembers}.)
   *
   * Reads with the room members' own bots first (the workspace bot is
   * usually not in a private room), then the workspace bot. Nothing changes
   * on a read that fails.
   *
   * @returns What changed
   */
  async syncRoomsFromSlack(): Promise<RoomSyncResult> {
    await this.load();
    const result: RoomSyncResult = { renamed: [], joined: [] };
    if (this.deps.identities) await this.deps.identities.load();
    const teams = await this.deps.storage.getTeams();
    const local = teams
      .flatMap((t) => teamChannelMembers(t))
      .filter((m) => this.deps.isLocalAgent?.(m.sessionName) ?? true);
    let changed = false;
    let roomsChanged = false;
    for (const mapping of this.store?.mappings ?? []) {
      let liveName: string | null = null;
      let inChannel: Set<string> | null = null;
      if (isAdhocMapping(mapping)) {
        for (const token of this.memberTokens(mapping)) {
          if (!liveName && this.deps.channelOps) {
            const info = await this.deps.channelOps.info(mapping.slackChannelId, token);
            if (info.ok && info.name) liveName = info.name;
          }
          if (!inChannel && this.deps.listChannelMembers) {
            const list = await this.deps.listChannelMembers(mapping.slackChannelId, token);
            if (list.ok) inChannel = new Set(list.members);
          }
          if (liveName && (inChannel || !this.deps.listChannelMembers)) break;
        }
      }
      if (!liveName && this.deps.slack.isConnected()) {
        const info = await this.deps.slack.getChannelInfo(mapping.slackChannelId).catch(() => null);
        if (info?.name) liveName = info.name;
      }
      if (!liveName && isAdhocMapping(mapping) && mapping.slackChannelName === mapping.slackChannelId && !mapping.crewlyAppHintAt) {
        if (await this.askForCrewlyApp(mapping)) changed = true;
      }
      if (liveName && liveName !== mapping.slackChannelName) {
        result.renamed.push({ slackChannelId: mapping.slackChannelId, from: mapping.slackChannelName, to: liveName });
        this.applyRoomName(mapping, liveName);
        changed = true;
      }
      if (inChannel && isAdhocMapping(mapping)) {
        const members = mapping.members ?? [];
        const excluded = mapping.excluded ?? [];
        const joined = local
          .filter((m) => !members.includes(m.sessionName) && !excluded.includes(m.sessionName))
          .filter((m) => {
            const botUserId = this.deps.identities?.getInstalled(m.sessionName)?.botUserId;
            return !!botUserId && inChannel!.has(botUserId);
          })
          .map((m) => m.sessionName);
        if (joined.length > 0) {
          mapping.members = [...members, ...joined];
          this.deps.chat.setHuddleMembers(mapping.chatChannelId, mapping.members);
          result.joined.push({ slackChannelId: mapping.slackChannelId, added: joined });
          changed = true;
          roomsChanged = true;
        }
      }
    }
    if (changed) await this.save();
    if (roomsChanged) this.deps.onRoomsChanged?.();
    if (result.renamed.length || result.joined.length) this.logger.info('Rooms synced from Slack', { ...result });
    return result;
  }

  /**
   * A room whose name nobody can read (agent bots have no `*:read` scopes;
   * the workspace bot is not in the private channel) shows in Crewly as its
   * id, and renames / member changes cannot reach Slack. Ask once, in the
   * channel, as a member agent's bot, for the Crewly app to be added — after
   * that the workspace bot reads and manages it.
   *
   * @returns True when the ask was posted (the mapping changed)
   */
  private async askForCrewlyApp(mapping: SlackTeamChannelMapping): Promise<boolean> {
    const ops = this.deps.channelOps;
    if (!ops) return false;
    const text =
      brandText('Crewly can\'t read this channel\'s name, so it shows as an id in Crewly and renames or member changes made in Crewly can\'t reach Slack. ') +
      brandText('Add the Crewly app here once to keep them in sync: type `/invite @Crewly` in this channel.');
    for (const token of this.memberTokens(mapping)) {
      const res = await ops.post(mapping.slackChannelId, text, token);
      if (res.ok) {
        mapping.crewlyAppHintAt = (this.deps.now?.() ?? new Date()).toISOString();
        this.logger.info('Asked for the Crewly app in a room whose name is unreadable', { slackChannelId: mapping.slackChannelId });
        return true;
      }
    }
    return false;
  }

  /** Record a channel's Slack name on its mapping and huddle (`#name`). */
  private applyRoomName(mapping: SlackTeamChannelMapping, name: string): void {
    mapping.slackChannelName = name;
    if (isAdhocMapping(mapping) && mapping.autoCreated) mapping.derivedName = name;
    this.deps.chat.renameChannelForBridge?.(mapping.chatChannelId, `#${name}`);
  }

  // -------------------------------------------------------------------------
  // Slack-side messages
  // -------------------------------------------------------------------------

  private async postWelcome(
    mapping: SlackTeamChannelMapping,
    team: Team,
    members: TeamMember[],
  ): Promise<void> {
    const roster =
      members.length > 0
        ? members.map((m) => `• *${m.name}* (${m.role}) — \`@${m.name}\``).join('\n')
        : '_(No members yet. They are added here automatically when they join.)_';
    const text = [
      `:tada: The channel for team *${team.name}* is ready.`,
      '',
      'Members:',
      roster,
      '',
      'Post here and the whole team sees it; `@Name` asks that agent to answer. Each agent replies in the thread under its own name.',
    ].join('\n');
    await this.deps.slack
      .sendMessage({ channelId: mapping.slackChannelId, text, skipChatV2Mirror: true })
      .catch((err: unknown) => {
        this.logger.debug('Welcome message failed (non-critical)', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private async postUnknownMentionHint(
    message: SlackIncomingMessage,
    unknown: Array<{ token: string; suggestions: string[] }>,
    candidates: MentionCandidate[],
  ): Promise<void> {
    const lines = unknown.map((u) =>
      u.suggestions.length > 0
        ? `No member is called \`@${u.token}\`. Did you mean ${u.suggestions.map((s) => `\`@${s}\``).join(' / ')}?`
        : `No member is called \`@${u.token}\`.`,
    );
    const rosterHint =
      candidates.length > 0
        ? `Members of this channel: ${candidates.map((c) => `\`@${c.name}\``).join(' ')}`
        : 'This channel has no members yet.';
    await this.deps.slack
      .sendMessage({
        channelId: message.channelId,
        threadTs: message.threadTs || message.ts,
        text: `${lines.join('\n')}\n${rosterHint}\n_(Your message went to the whole team; only members @-mentioned correctly are asked to answer.)_`,
        skipChatV2Mirror: true,
        notAnAnswer: true,
      })
      .catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** Run `fn` after any in-flight operation for the same team finishes. */
  private serialised<T>(teamId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.inflight.get(teamId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.inflight.set(teamId, next);
    const cleanup = (): void => {
      if (this.inflight.get(teamId) === next) this.inflight.delete(teamId);
    };
    // `then(cleanup, cleanup)` rather than `finally`: a rejected `next` is
    // returned to the caller, and a second derived promise must not turn
    // that same rejection into an unhandled one.
    next.then(cleanup, cleanup);
    return next;
  }
}

/** Where the Slack copy of a message the owner typed in Crewly landed. */
interface OwnerSlackPost {
  /** Slack ts of the copy */
  ts: string;
  /** Thread it was posted in; absent for a top-level post */
  threadTs?: string;
}

/**
 * The id of the inbound message made for an owner row typed in Crewly. Slack
 * never produces such an id, so only {@link SlackTeamChannelService.routeOwnerPost}'s
 * hand-over is routed for the row.
 *
 * @param chatMessageId - The owner's chat row id
 * @returns The inbound message id
 */
export function ownerPostInboundId(chatMessageId: string): string {
  return `crewly-owner-post-${chatMessageId}`;
}

/**
 * Hand an owner's chat row to its room's Slack routing, when it has one
 * ({@link SlackTeamChannelService.routeOwnerPost}). Never throws.
 *
 * @param dto - The chat row just written
 * @returns True when the room took it and the caller must not dispatch it
 */
export async function routeOwnerPostThroughRoom(dto: ChatMessageDTO): Promise<boolean> {
  try {
    return (await getSlackTeamChannelService()?.routeOwnerPost(dto)) ?? false;
  } catch {
    return false;
  }
}

/**
 * A row the owner typed in Crewly (dashboard, phone, Talk) — not a Slack
 * message recorded here and not an agent writing as a user turn.
 *
 * @param dto - A `user` chat row
 * @returns True when it should be mirrored to the room's Slack channel
 */
export function isOwnerTypedInCrewly(dto: ChatMessageDTO): boolean {
  const md = dto.metadata ?? {};
  if (md.source !== undefined && md.source !== 'cloud-talk') return false;
  if (md[OWNER_EVIDENCE_METADATA.AUTHOR_AGENT_SESSION] || md[OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION]) return false;
  return typeof md.slackTs !== 'string' && typeof md.slackChannelId !== 'string';
}

/**
 * Whether a chat row was written by an agent (as a colleague's user turn).
 *
 * @param dto - A chat row
 * @returns True for an agent-authored row
 */
function isAgentAuthoredRow(dto: ChatMessageDTO): boolean {
  return agentAuthorSession(dto) !== null;
}

/**
 * The agent that wrote a user-turn row (a colleague on this or another
 * machine), or null for a person's row.
 *
 * @param dto - A chat row
 * @returns Agent session, or null
 */
function agentAuthorSession(dto: ChatMessageDTO): string | null {
  const md = dto.metadata ?? {};
  const author = md[OWNER_EVIDENCE_METADATA.AUTHOR_AGENT_SESSION] ?? md[OWNER_EVIDENCE_METADATA.REMOTE_AGENT_SESSION];
  return typeof author === 'string' && author ? author : null;
}

/**
 * Whether Slack refused a post because the posting bot is not in the
 * channel (`not_in_channel`, or `channel_not_found` for a private channel
 * it cannot see).
 *
 * @param err - The thrown error
 * @returns True for "this bot cannot post here"
 */
function isNotInChannelError(err: unknown): boolean {
  const code = describeSlackError(err).code;
  if (code === 'not_in_channel' || code === 'channel_not_found') return true;
  return /\b(?:not_in_channel|channel_not_found)\b/.test(err instanceof Error ? err.message : String(err));
}

/** Type guard for persisted mapping rows. */
/**
 * A promise's value, or `fallback` when it takes longer than `ms`.
 *
 * @param promise - What to wait for
 * @param ms - Longest wait
 * @param fallback - Value on timeout
 * @returns The value, or the fallback
 */
async function withinMs<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isMapping(value: unknown): value is SlackTeamChannelMapping {
  const v = value as Partial<SlackTeamChannelMapping> | null;
  return (
    !!v &&
    typeof v.teamId === 'string' &&
    typeof v.slackChannelId === 'string' &&
    typeof v.chatChannelId === 'string'
  );
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let instance: SlackTeamChannelService | null = null;

/**
 * Install the process-wide instance (composition root).
 *
 * @param service - The configured service
 */
export function setSlackTeamChannelService(service: SlackTeamChannelService | null): void {
  instance = service;
}

/**
 * The process-wide instance, or null before the composition root wires it
 * (e.g. Slack not configured).
 *
 * @returns The service or null
 */
export function getSlackTeamChannelService(): SlackTeamChannelService | null {
  return instance;
}

/**
 * A non-empty string field of a metadata object.
 *
 * @param meta - Message metadata
 * @param field - Field name
 * @returns The value, or undefined
 */
function stringField(meta: unknown, field: string): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const v = (meta as Record<string, unknown>)[field];
  return typeof v === 'string' && v ? v : undefined;
}
