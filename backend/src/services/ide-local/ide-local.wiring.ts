/**
 * Puts the local IDE layer together: one set of services per backend, this
 * computer as "the instance", and the relay handlers listening on the
 * in-process relay (the same classes the Cloud relay path uses).
 *
 * @module services/ide-local/ide-local.wiring
 */

import { LoggerService } from '../core/logger.service.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { DeviceIdentityService } from '../cloud/device-identity.service.js';
import { MobileApiRelayService } from '../cloud/mobile-api-relay.service.js';
import { ChatV2RelayAdapter, type ChatV2RelayAdapterOptions } from '../chat-v2/chat-v2.relay-adapter.service.js';
import type { SlackInstanceRegistryPayload } from '../../types/slack.types.js';
import { LocalSessionService, cloudAccountOf } from './local-session.service.js';
import { CloudClientService } from '../cloud/cloud-client.service.js';
import { RelayLoopbackService } from './relay-loopback.service.js';
import { UiPrefsStore } from './ui-prefs.store.js';
import { WaitingLocalService, type WaitingLocalDeps } from './waiting-local.service.js';
import { ConversationsLocalService, type ConversationsLocalDeps, type LocalRoster } from './conversations-local.service.js';
import { CanvasLocalActions } from './canvas-local.actions.js';
import { PluginScreenLocalService } from './plugin-screen-local.service.js';
import { runningPackageRoot } from '../../utils/package-root.js';
import { API_SECURITY_CONSTANTS } from '../../constants.js';
import type { Team } from '../../types/index.js';
import { isBoardPushDisabled } from '../board/board-push.service.js';
import { createSecretsProvider, createStopAgent } from '../board/canvas/canvas-wiring.js';
import { buildAgentRoster } from '../cloud/agent-roster.utils.js';
import { getApiToken } from '../core/api-token.service.js';
import { internalCredentialHeaders } from '../core/owner-auth.service.js';
import type { ConnectionRouteDeps } from '../../controllers/ide-local/cloud-compat.connections.routes.js';
import { GoogleWorkspaceTokenService } from '../google/google-workspace-token.service.js';
import { getSlackCloudConfigService } from '../slack/slack-cloud-config.service.js';
import { getSlackService } from '../slack/slack.service.js';
import type { Server as HttpServer } from 'node:http';
import { getBrowserLive } from '../browser/browser-live.service.js';
import { IdeRelayLocalGateway } from '../../websocket/ide-relay-local.gateway.js';
import { OwnerAvatarLocalService } from './owner-avatar-local.service.js';
import { getSessionBackendSync } from '../session/session-backend.factory.js';
import { localAgentSession } from './conversation-local.store.js';

const logger = LoggerService.getInstance().createComponentLogger('IdeLocal');

/** The services behind `/cloud-compat`. */
export interface IdeLocalServices {
  /** The owner's picture, kept from Crewly Cloud */
  avatar: OwnerAvatarLocalService;
  sessions: LocalSessionService;
  relay: RelayLoopbackService;
  prefs: UiPrefsStore;
}

let services: IdeLocalServices | null = null;
let apiRelay: MobileApiRelayService | null = null;
let chatRelay: ChatV2RelayAdapter | null = null;
let chatOptions: Omit<ChatV2RelayAdapterOptions, 'cloudSync'> | null = null;
let conversations: ConversationsLocalService | null = null;
let conversationDeps: IdeLocalConversationDeps | null = null;
let waiting: WaitingLocalService | null = null;
let waitingDeps: IdeLocalWaitingDeps | null = null;
let canvasActions: CanvasLocalActions | null = null;
let pluginScreens: PluginScreenLocalService | null = null;

/**
 * This computer's identity as the IDE sees a machine.
 *
 * @returns Instance id (also its relay queue id) and name
 */
export async function localMachine(): Promise<{ instanceId: string; queueId: string; deviceName: string; createdAt: string }> {
  const identity = await DeviceIdentityService.getInstance().getOrCreateIdentity();
  return { instanceId: identity.deviceId, queueId: identity.deviceId, deviceName: identity.deviceName, createdAt: identity.createdAt };
}

/**
 * The process-wide services (created on first use).
 *
 * @returns Sessions, relay and preferences
 */
export function getIdeLocalServices(): IdeLocalServices {
  if (!services) {
    const home = getCrewlyHomePath();
    const avatar = new OwnerAvatarLocalService({
      home,
      cloud: () => {
        const cloud = CloudClientService.getInstance();
        const token = cloud.getToken();
        const url = cloud.getCloudUrl();
        const account = cloudAccountOf(token);
        const who = account?.email ?? account?.name;
        return cloud.isConnected() && token && url && who ? { url, token, account: who } : null;
      },
    });
    services = {
      avatar,
      sessions: new LocalSessionService({
        home,
        identity: async () => DeviceIdentityService.getInstance().getOrCreateIdentity(),
        account: () => cloudAccountOf(CloudClientService.getInstance().getToken()),
        avatarVersion: () => avatar.version(),
      }),
      relay: new RelayLoopbackService({ machine: localMachine }),
      prefs: new UiPrefsStore(home),
    };
  }
  return services;
}

/**
 * This computer as the Cloud lists an instance (`SlackInstanceView`), from
 * the registration the computer would send the Cloud.
 *
 * @param payload - The computer's registration (`PUT /slack/instances/:id` body)
 * @param machine - Its identity
 * @param nowIso - Current time
 * @returns The view; always the primary, always live
 */
export function toLocalInstanceView(
  payload: SlackInstanceRegistryPayload,
  machine: { instanceId: string; queueId: string; deviceName: string; createdAt: string },
  nowIso: string,
): Record<string, unknown> {
  return {
    instanceId: machine.instanceId,
    deviceName: payload.deviceName || machine.deviceName,
    // The queue the local relay answers on (not the Cloud relay's, if this computer also has one).
    relayQueueId: machine.queueId,
    primary: true,
    slackTeamId: payload.slackTeamId ?? null,
    teams: payload.teams,
    rooms: payload.rooms ?? [],
    ...(payload.awakeAgents ? { awakeAgents: payload.awakeAgents } : {}),
    ...(payload.capabilities ? { capabilities: payload.capabilities } : {}),
    crewlyVersion: payload.crewlyVersion,
    createdAt: machine.createdAt || nowIso,
    lastSeenAt: nowIso,
    live: true,
  };
}

/**
 * This computer as the account's only instance.
 *
 * @returns The `SlackInstanceView` of this computer
 */
export async function localInstanceView(): Promise<Record<string, unknown>> {
  // The registry builds what the computer registers with the Cloud; building it needs no Cloud.
  const { ensureSlackInstanceRegistry } = await import('../slack/slack-initializer.js');
  const [payload, machine] = await Promise.all([(await ensureSlackInstanceRegistry()).buildPayload(), localMachine()]);
  return toLocalInstanceView(payload, machine, new Date().toISOString());
}

/**
 * Turn the local IDE's relay on: the allowlisted REST passthrough of the
 * Cloud relay path answers the IDE's `api_request`s on the in-process relay,
 * and the chat adapter joins as soon as the chat service is up. Idempotent.
 *
 * @param webPort - Port this backend's REST API listens on
 */
export function startIdeLocalApiRelay(webPort: number): void {
  if (apiRelay) return;
  apiRelay = new MobileApiRelayService({ cloudSync: getIdeLocalServices().relay, webPort, atComputer: true });
  apiRelay.start();
  logger.info('Local IDE relay: REST passthrough started');
  startChatRelayIfReady();
  void startConversationsIfReady();
}

/**
 * Answer the IDE's `chat_request`s and push `chat_event`s: the chat adapter
 * of the Cloud relay path, on the in-process relay. Does nothing until the
 * local IDE is on ({@link startIdeLocalApiRelay}). Idempotent.
 *
 * @param options - The adapter's options, without the relay
 */
export function startIdeLocalChatRelay(options: Omit<ChatV2RelayAdapterOptions, 'cloudSync'>): void {
  chatOptions = options;
  startChatRelayIfReady();
}

function startChatRelayIfReady(): void {
  if (chatRelay || !apiRelay || !chatOptions) return;
  chatRelay = new ChatV2RelayAdapter({ ...chatOptions, cloudSync: getIdeLocalServices().relay as unknown as ChatV2RelayAdapterOptions['cloudSync'] });
  chatRelay.start();
  logger.info('Local IDE relay: chat adapter started');
}

/**
 * Answer the Cloud relay's socket on this backend, so the IDE's Browser page
 * gets its live view (frames pushed, taps and keys back) without the Cloud.
 * Idempotent.
 *
 * @param httpServer - The backend's HTTP server
 */
export async function startIdeLocalLive(httpServer: HttpServer): Promise<void> {
  if (IdeRelayLocalGateway.current()) return;
  try {
    const machine = await localMachine();
    if (IdeRelayLocalGateway.current()) return;
    new IdeRelayLocalGateway({
      deviceId: machine.instanceId,
      verify: (token) => getIdeLocalServices().sessions.verify(token, 'access') !== null,
      onLive: (viewerId, msg) => getBrowserLive().handle(viewerId, msg),
    }).attach(httpServer);
  } catch (error) {
    logger.warn('Local IDE relay socket not started', { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Slack and Google as this computer has them, for the IDE's Connections page.
 *
 * @returns What the connections routes read
 */
export function localConnections(): ConnectionRouteDeps {
  return {
    slack: () => {
      const config = getSlackCloudConfigService()?.getConfig();
      if (config) {
        const { slackTeamId, slackTeamName, botUserId } = config.workspace;
        return {
          workspace: { slackTeamId, slackTeamName, botUserId },
          agents: config.agents.map((a) => ({ agentSession: a.agentSession, displayName: a.displayName, ...(a.teamId ? { teamId: a.teamId } : {}) })),
        };
      }
      // Slack through this computer's own app: connected, with no workspace record to name.
      return getSlackService().isConnected() ? { workspace: {}, agents: [] } : null;
    },
    google: async () => (await GoogleWorkspaceTokenService.getInstance().status()).connections,
  };
}

/** What the conversations need from the running backend. */
export type IdeLocalConversationDeps = Pick<ConversationsLocalDeps, 'chat' | 'rows' | 'deliver'>;

/**
 * This computer's agents, from the registration it would send the Cloud.
 *
 * Who is running is asked of the sessions themselves when that can be done:
 * the registration only knows it on a computer whose Slack runs through the
 * Cloud, and the menu must agree with the board, which asks the sessions too.
 *
 * @param payload - The registration
 * @param running - Whether a session is running; null when that cannot be told
 * @returns Device name, every agent, and who is running
 */
export function toLocalRoster(payload: SlackInstanceRegistryPayload, running?: (session: string) => boolean | null): LocalRoster {
  const agents: LocalRoster['agents'] = [...(payload.roster ?? []).map((r) => ({ agentSession: r.agentSession, displayName: r.displayName }))];
  for (const team of payload.teams) for (const agentSession of team.agents ?? []) agents.push({ agentSession });
  for (const room of payload.rooms ?? []) for (const agentSession of room.agents ?? []) agents.push({ agentSession });
  let awake = payload.awakeAgents;
  if (running) {
    const asked = [...new Set(agents.map((a) => a.agentSession))].map((s) => ({ s, on: running(localAgentSession(s)) }));
    if (asked.length > 0 && asked.every((a) => a.on !== null)) awake = asked.filter((a) => a.on).map((a) => a.s);
  }
  return { deviceName: payload.deviceName, agents, ...(awake ? { awake } : {}) };
}

/**
 * Whether an agent's session is running on this computer right now.
 *
 * @param session - Session name
 * @returns True or false; null before sessions can be asked
 */
export function localSessionRunning(session: string): boolean | null {
  try {
    const backend = getSessionBackendSync();
    return backend ? backend.sessionExists(session) : null;
  } catch {
    return null;
  }
}

/**
 * Serve the IDE's conversations from this computer's chat database. Does
 * nothing until the local IDE is on ({@link startIdeLocalApiRelay}). Idempotent.
 *
 * @param deps - The chat service, its upload reads, and how a message reaches its agent
 */
export function startIdeLocalConversations(deps: IdeLocalConversationDeps): void {
  conversationDeps = deps;
  void startConversationsIfReady();
}

async function startConversationsIfReady(): Promise<void> {
  if (conversations || !apiRelay || !conversationDeps) return;
  const deps = conversationDeps;
  conversationDeps = null;
  try {
    const machine = await localMachine();
    const service = new ConversationsLocalService({
      ...deps,
      home: getCrewlyHomePath(),
      instanceId: machine.instanceId,
      roster: async () => {
        const { ensureSlackInstanceRegistry } = await import('../slack/slack-initializer.js');
        return toLocalRoster(await (await ensureSlackInstanceRegistry()).buildPayload(), localSessionRunning);
      },
    });
    service.start();
    conversations = service;
    await startWaitingIfReady();
  } catch (error) {
    logger.warn('Local IDE conversations not started', { error: error instanceof Error ? error.message : String(error) });
  }
}

/** What "waiting on you" needs from the running backend. */
export type IdeLocalWaitingDeps = Pick<WaitingLocalDeps, 'listWaiting' | 'agentNames' | 'review' | 'onTicketChange'>;

/**
 * Serve the IDE's "waiting on you" from this computer's tickets. Starts once
 * the conversations are up (its changes travel on their stream). Idempotent.
 *
 * @param deps - The tickets in review, and the review service that answers them
 */
export function startIdeLocalWaiting(deps: IdeLocalWaitingDeps): void {
  waitingDeps = deps;
  void startWaitingIfReady();
}

async function startWaitingIfReady(): Promise<void> {
  if (waiting || !conversations || !waitingDeps) return;
  const deps = waitingDeps;
  waitingDeps = null;
  try {
    const machine = await localMachine();
    const service = new WaitingLocalService({
      ...deps,
      instanceId: machine.instanceId,
      deviceName: async () => (await localMachine()).deviceName,
      store: conversations.store,
    });
    service.start();
    waiting = service;
  } catch (error) {
    logger.warn('Local IDE "waiting on you" not started', { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * The IDE's "waiting on you", once up.
 *
 * @returns The service, or null before then
 */
export function getIdeLocalWaiting(): WaitingLocalService | null {
  return waiting;
}

/**
 * The IDE's conversations, once loaded.
 *
 * @returns The service, or null before the chat service is up
 */
export function getIdeLocalConversations(): ConversationsLocalService | null {
  return conversations;
}

/** What the org-chart actions need from the backend. */
export interface IdeLocalCanvasActionDeps {
  /** The port this backend listens on (the stop goes through its own API, as the Cloud's does) */
  webPort: number;
  /** The teams on this computer */
  teams: () => Promise<Team[]>;
}

/**
 * Let the IDE on this computer stop an agent and open its terminal, with the
 * pieces the Cloud path runs (`createStopAgent`, the masked terminal stream).
 * The board's kill switch (`CREWLY_BOARD_PUSH=0`) keeps them off here as it
 * keeps them off for Cloud. Idempotent.
 *
 * @param deps - The port and the teams
 */
export function startIdeLocalCanvasActions(deps: IdeLocalCanvasActionDeps): void {
  if (canvasActions || isBoardPushDisabled()) return;
  canvasActions = new CanvasLocalActions({
    agentExists: async (session) => buildAgentRoster(await deps.teams()).some((a) => a.agentSession === session),
    stopAgent: createStopAgent({
      webPort: deps.webPort,
      teams: deps.teams,
      headers: () => {
        let token: string | null = null;
        try {
          token = getApiToken();
        } catch {
          token = null;
        }
        return { ...(token ? { [API_SECURITY_CONSTANTS.TOKEN_HEADER]: token } : {}), ...internalCredentialHeaders('relay') };
      },
    }),
    capture: (session, lines) => getSessionBackendSync()?.captureOutput(session, lines) ?? null,
    exists: (session) => getSessionBackendSync()?.sessionExists(session) === true,
    secrets: createSecretsProvider(),
    identity: async () => {
      const m = await localMachine();
      return { instanceId: m.instanceId, deviceName: m.deviceName };
    },
  });
  logger.info('Org-chart actions are available to the IDE on this computer');
}

/**
 * The org-chart actions, once started.
 *
 * @returns The actions, or null when this computer does not run them
 */
export function getIdeLocalCanvasActions(): CanvasLocalActions | null {
  return canvasActions;
}

/**
 * Plugins' own screens for the IDE on this computer, built on first use: the
 * installed plugins' files, and app data through this computer's Apps client.
 *
 * @returns The screens
 */
export function getIdeLocalPluginScreens(): PluginScreenLocalService {
  pluginScreens ??= new PluginScreenLocalService({
    installed: async () => (await (await import('../marketplace/marketplace.service.js')).loadManifest()).items,
    apps: async (method, path, opts) => {
      // The Apps client names this computer by its instance; that registry is built on first use.
      await (await import('../slack/slack-initializer.js')).ensureSlackInstanceRegistry();
      return (await import('../apps/apps.wiring.js')).getAppsParts().client.request<unknown>(method, path, opts ?? {});
    },
    ownerWrote: (appId, write) => {
      void import('../apps/apps.wiring.js').then((m) => m.noteLocalOwnerAppWrite(appId, write)).catch(() => undefined);
    },
    packageRoot: runningPackageRoot,
  });
  return pluginScreens;
}

/** Stop the relay handlers and forget the services (shutdown, tests). */
export function resetIdeLocal(): void {
  pluginScreens = null;
  canvasActions?.stopAll();
  canvasActions = null;
  apiRelay?.stop();
  chatRelay?.stop();
  apiRelay = null;
  chatRelay = null;
  chatOptions = null;
  conversations?.stop();
  conversations = null;
  conversationDeps = null;
  waiting?.stop();
  waiting = null;
  waitingDeps = null;
  services = null;
}
