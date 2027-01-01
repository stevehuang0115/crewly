/**
 * Slack Instance Registry Service — tells Crewly Cloud what this instance
 * can handle, so Slack traffic reaches the right machine.
 *
 * Several OSS instances of one Crewly account may run at once (laptop,
 * VPS, …). Cloud receives every Slack event for the account's workspace and
 * routes it by a registry: which instance owns which team channel and which
 * agent sessions, and which instance is the **primary** (DMs to the master
 * bot and unmapped channels). This service keeps that registry fresh:
 *
 *  - `PUT /api/cloud/slack/instances/:instanceId` on boot, on every team
 *    save (debounced) and every 5 minutes, with the team → channel mapping
 *    from `SlackTeamChannelService` and each team's member session names;
 *  - `POST /api/cloud/slack/agents/sync` with the team roster on boot and
 *    when a team is created, so Cloud provisions the per-agent apps; the
 *    returned `installUrls` (agents still needing their one-time install
 *    click) are kept for Settings.
 *
 * `instanceId` is the Cloud device id (`DeviceIdentityService`), the relay
 * `queueId` comes from `CloudSyncService`, and `primary` is
 * `CREWLY_SLACK_PRIMARY=1` or the persisted Settings toggle
 * (`~/.crewly/slack-instance.json`).
 *
 * @module services/slack/slack-instance-registry.service
 */

import { brandText } from '../../../../config/brand.js';
import * as path from 'path';
import { promises as fs } from 'fs';
import type { Team } from '../../types/index.js';
import type {
  CloudRoutingDecision,
  SlackAgentsSyncPayload,
  SlackAgentsSyncResult,
  SlackInstanceRegistryPayload,
  SlackInstanceSettingsFile,
  SlackPendingInstall,
  SlackTeamChannelMapping,
} from '../../types/slack.types.js';
import type { StorageEvent } from '../core/storage.service.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import {
  pickDefaultPrimary,
  primaryTakenByAnother,
  toAccountInstance,
  type AccountInstance,
} from './slack-request-scope.js';
import { atomicWriteJson, safeReadJson } from '../../utils/file-io.utils.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { NetworkStatusService, warnUnlessOfflineRepeat } from '../core/network-status.service.js';
import { SLACK_CLOUD_CONSTANTS } from '../../constants.js';
import { SlackIdentityCloudError, type IdentityCloudClient } from './slack-agent-identity.service.js';
import { teamChannelLeader, teamChannelMembers, orchestratorSyncEntry } from './slack-team-channel.service.js';
import { buildAgentRoster } from '../cloud/agent-roster.utils.js';
import { setOrcMachineSource, type OrcMachineInfo } from './orc-machine-tag.js';

/** The slice of DeviceIdentityService this service needs. */
export interface RegistryDeviceIdentity {
  getOrCreateIdentity(): Promise<{ deviceId: string; deviceName: string }>;
}

/** The slice of CloudSyncService this service needs. */
export interface RegistryCloudSync {
  getQueueId(): string | null;
  /** Why the relay refused the queue, when it did. */
  getQueueError?(): string | null;
}

/** The slice of StorageService this service needs. */
export interface RegistryStorage {
  getTeams(): Promise<Team[]>;
  onStorageEvent(listener: (event: StorageEvent) => Promise<void> | void): () => void;
}

/** The slice of SlackTeamChannelService this service needs. */
export interface RegistryTeamChannels {
  findByTeamId(teamId: string): SlackTeamChannelMapping | null;
  /** Ad-hoc rooms and their local members; optional for older wiring and tests. */
  listRooms?(): Promise<Array<{ channelId: string; agents: string[] }>>;
}

/** Constructor dependencies. */
export interface SlackInstanceRegistryServiceDeps {
  cloud: IdentityCloudClient;
  identity: RegistryDeviceIdentity;
  sync: RegistryCloudSync;
  storage: RegistryStorage;
  /** Resolved lazily — the team-channel service is built after Slack connects. */
  getTeamChannels: () => RegistryTeamChannels | null;
  /**
   * The Slack workspace this instance is actually serving (the Cloud config
   * it connected with). Agent apps are created with that workspace's config
   * token. Falls back to the saved workspace choice when omitted.
   */
  getBoundWorkspaceId?: () => string | null;
  /**
   * Whether an agent is running right now. Reported to Cloud so a room
   * message that addresses nobody reaches the agents already awake on every
   * machine, and only one machine wakes someone when nobody is.
   */
  isAgentAwake?: (agentSession: string) => boolean;
  /**
   * What this machine handles right now (e.g. `talk_message` once the Cloud
   * Talk handler runs). Reported with every heartbeat.
   */
  capabilities?: () => string[];
  /** Crewly version reported to Cloud; read from package.json when omitted. */
  version?: string;
  /** Settings path; defaults to `<CREWLY_HOME>/slack-instance.json`. */
  settingsPath?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

/**
 * Read the Crewly version from package.json (best-effort).
 *
 * @returns Version string or 'unknown'
 */
async function readCrewlyVersion(): Promise<string> {
  try {
    const raw = await fs.readFile(path.join(process.cwd(), 'package.json'), 'utf-8');
    const pkg = JSON.parse(raw) as { version?: string };
    return pkg.version || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Service — see module docs.
 */
export class SlackInstanceRegistryService {
  private readonly logger: ComponentLogger;
  private readonly deps: SlackInstanceRegistryServiceDeps;
  private readonly settingsPath: string;
  private readonly fetchImpl: typeof fetch;
  private settings: SlackInstanceSettingsFile | null = null;
  private instanceId: string | null = null;
  /** Last synced roster per team, so a deleted team's bots can still be removed. */
  private readonly lastRoster = new Map<string, string[]>();
  private deviceName: string | null = null;
  private version: string | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeStorage: (() => void) | null = null;
  private pendingInstalls: SlackPendingInstall[] = [];
  /** The account's machines as of the last read from Cloud */
  private accountInstances: AccountInstance[] = [];
  /** A primary flag set locally that Cloud has not been told yet: do not give it up meanwhile */
  private pendingPrimaryClaim = false;
  private lastHeartbeatAt: string | null = null;
  private lastError: string | null = null;
  private started = false;
  /** Consecutive heartbeats skipped because the relay queue was not registered yet */
  private queueWaitRetries = 0;

  constructor(deps: SlackInstanceRegistryServiceDeps) {
    this.deps = deps;
    this.settingsPath =
      deps.settingsPath ?? path.join(getCrewlyHomePath(), SLACK_CLOUD_CONSTANTS.INSTANCE_SETTINGS_FILENAME);
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.logger = LoggerService.getInstance().createComponentLogger('SlackInstanceRegistry');
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Boot: heartbeat + agent sync now, then heartbeat every 5 minutes and on
   * every team save. Idempotent; never throws (Cloud failures are logged).
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.unsubscribeStorage = this.deps.storage.onStorageEvent((event) => this.handleStorageEvent(event));
    const setI = this.deps.setInterval ?? setInterval;
    this.heartbeatTimer = setI(() => this.tick(), SLACK_CLOUD_CONSTANTS.REGISTRY_HEARTBEAT_INTERVAL_MS);
    (this.heartbeatTimer as { unref?: () => void }).unref?.();
    await this.heartbeat();
    await this.syncAgents();
  }

  /**
   * One scheduled round: heartbeat, and the roster sync until it lands.
   *
   * Boot races Cloud. `syncAgents` gives up silently when Cloud is not
   * connected yet, and nothing else ever calls it — a team save does, but a
   * machine whose teams are quiet never gets one. An instance sat for half
   * an hour with a healthy heartbeat, no error, and an agent app Cloud had
   * never been asked to create (owner's MacBook Air, 2026-09-21). The
   * heartbeat already retried on this timer; the sync now rides along.
   *
   * @returns When the round is done
   */
  private async tick(): Promise<void> {
    await this.heartbeat();
    if (!this.syncedOnce) await this.syncAgents();
  }

  /** Undo {@link start}. */
  stop(): void {
    if (!this.started) return;
    this.unsubscribeStorage?.();
    this.unsubscribeStorage = null;
    if (this.heartbeatTimer) {
      (this.deps.clearInterval ?? clearInterval)(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.debounceTimer) {
      (this.deps.clearTimeout ?? clearTimeout)(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.started = false;
  }

  /**
   * React to team lifecycle: every save re-registers (debounced — status
   * writes fire this too); a created team also provisions its agents.
   *
   * @param event - Storage event
   */
  async handleStorageEvent(event: StorageEvent): Promise<void> {
    if (event.kind === 'team-saved') {
      // Created: provision. Updated: a member may have been renamed or
      // removed — the sync renames / prunes on Cloud. Debounced by the
      // heartbeat schedule so a burst of status writes does not spam Cloud.
      this.scheduleAgentSync();
    } else if (event.kind === 'team-deleted') {
      await this.removeTeamAgents(event.teamId);
    }
    this.scheduleHeartbeat();
  }

  /** Whether a roster sync has reached Cloud since start; see the heartbeat timer. */
  private syncedOnce = false;
  /** So the "Cloud not connected yet" note is logged once, not every tick. */
  private warnedUnavailable = false;

  private agentSyncTimer: ReturnType<typeof setTimeout> | null = null;

  /** Coalesce team saves into one agent sync a few seconds later. */
  private scheduleAgentSync(): void {
    if (this.agentSyncTimer) return;
    const setT = this.deps.setTimeout ?? setTimeout;
    this.agentSyncTimer = setT(() => {
      this.agentSyncTimer = null;
      void this.syncAgents();
    }, SLACK_CLOUD_CONSTANTS.TEAM_SAVED_DEBOUNCE_MS);
    (this.agentSyncTimer as { unref?: () => void }).unref?.();
  }

  /**
   * A deleted team's agents lose their Slack apps. The team is gone from
   * storage, so the pruning sync cannot see it; the sessions are remembered
   * from the last registry payload instead.
   *
   * @param teamId - The deleted team
   */
  async removeTeamAgents(teamId: string): Promise<void> {
    const sessions = this.lastRoster.get(teamId) ?? [];
    this.lastRoster.delete(teamId);
    if (!this.isAvailable() || sessions.length === 0) return;
    for (const agentSession of sessions) {
      try {
        await this.cloudRequest('DELETE', `${SLACK_CLOUD_CONSTANTS.AGENTS_PATH}/${encodeURIComponent(agentSession)}`, undefined);
        this.logger.info('Slack agent app removed for deleted team', { teamId, agentSession });
      } catch (err) {
        this.logger.warn('Could not remove a deleted team\'s Slack agent app', {
          teamId,
          agentSession,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Cloud calls
  // -------------------------------------------------------------------------

  /**
   * Build the registry payload from the current teams, channel mappings
   * and settings.
   *
   * @returns The `PUT /instances/:id` body
   */
  async buildPayload(): Promise<SlackInstanceRegistryPayload> {
    const [{ deviceName }, teams, primary, version, slackTeamId] = await Promise.all([
      this.resolveIdentity(),
      this.deps.storage.getTeams(),
      this.isPrimary(),
      this.resolveVersion(),
      this.getWorkspaceId(),
    ]);
    const teamChannels = this.deps.getTeamChannels();
    // The Orchestrator Team is assembled by the teams API for display and is
    // never stored, so it is absent from `getTeams()` and has to be added by
    // hand — without it Cloud has no roster entry for this machine's orc and
    // every DM to its bot is stranded.
    const orc = orchestratorSyncEntry(deviceName, this.instanceId ?? undefined);
    const rooms = teamChannels?.listRooms ? await teamChannels.listRooms().catch(() => undefined) : undefined;
    const isAwake = this.deps.isAgentAwake;
    const awakeAgents = isAwake
      ? [...new Set(teams.flatMap((t) => teamChannelMembers(t).map((m) => m.sessionName)))].filter((s) => isAwake(s))
      : undefined;
    const capabilities = this.deps.capabilities?.();
    return {
      deviceName,
      relayQueueId: this.deps.sync.getQueueId() ?? '',
      primary,
      ...(slackTeamId ? { slackTeamId } : {}),
      teams: teams.map((team) => {
        const channelId = teamChannels?.findByTeamId(team.id)?.slackChannelId;
        const members = teamChannelMembers(team);
        const leader = teamChannelLeader(team, members);
        return {
          teamId: team.id,
          name: team.name,
          ...(channelId ? { channelId } : {}),
          agents: members.map((m) => m.sessionName),
          ...(leader ? { leader: leader.sessionName } : {}),
        };
      }).concat(orc ? [{ teamId: orc.teamId, name: orc.name, agents: [orc.agentSession] }] : []),
      ...(rooms ? { rooms } : {}),
      ...(awakeAgents ? { awakeAgents } : {}),
      // Every agent with its name, under local session names (Cloud Talk).
      roster: buildAgentRoster(teams),
      ...(capabilities ? { capabilities } : {}),
      crewlyVersion: version,
    };
  }

  /**
   * `PUT /api/cloud/slack/instances/:instanceId`. Skipped (false) when not
   * signed in to Cloud or before the relay queue is registered.
   *
   * @returns True when Cloud accepted the registration
   */
  async heartbeat(): Promise<boolean> {
    if (!this.isAvailable()) return false;
    if (!this.deps.sync.getQueueId()) {
      // Cloud Sync registers its queue asynchronously right after login;
      // retry on the short debounce a few times, then leave it to the
      // 5-minute cadence (and team saves).
      this.logger.debug('Relay queue not registered yet — skipping Slack registry heartbeat');
      if (this.started && this.queueWaitRetries < SLACK_CLOUD_CONSTANTS.QUEUE_WAIT_MAX_RETRIES) {
        this.queueWaitRetries += 1;
        this.scheduleHeartbeat();
      }
      return false;
    }
    try {
      const { deviceId } = await this.resolveIdentity();
      await this.reconcilePrimary(deviceId);
      const payload = await this.buildPayload();
      await this.cloudRequest('PUT', `${SLACK_CLOUD_CONSTANTS.INSTANCES_PATH}/${encodeURIComponent(deviceId)}`, payload);
      this.pendingPrimaryClaim = false;
      this.queueWaitRetries = 0;
      this.lastHeartbeatAt = new Date(this.now()).toISOString();
      this.lastError = null;
      this.logger.debug('Slack instance registered', {
        instanceId: deviceId,
        teams: payload.teams.length,
        primary: payload.primary,
      });
      return true;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      warnUnlessOfflineRepeat(this.logger, 'slack-registry-heartbeat', 'Slack instance registry heartbeat failed', { error: this.lastError });
      return false;
    }
  }

  /**
   * `POST /api/cloud/slack/agents/sync` with every team's roster; keeps the
   * returned pending install links.
   *
   * @returns Cloud's answer, or null when skipped / failed
   */
  async syncAgents(): Promise<SlackAgentsSyncResult | null> {
    if (!this.isAvailable()) {
      // Said out loud, once: the silence is what made the lost boot sync so
      // hard to see — a healthy instance with no error and no roster.
      if (!this.warnedUnavailable) {
        this.warnedUnavailable = true;
        this.logger.info('Agent sync skipped: Cloud not connected yet — retrying on the next heartbeat');
      }
      return null;
    }
    try {
      const teams = await this.deps.storage.getTeams();
      // The orchestrator is named after this machine, so two machines in one
      // Slack workspace get two bots instead of sharing the master one.
      const { deviceName } = await this.resolveIdentity();
      const orc = orchestratorSyncEntry(deviceName, this.instanceId ?? undefined);
      // Every member of every team gets a bot (owner's call, 2026-09-18: an
      // agent must be @-able like a colleague even before its team has a
      // channel). Renames and removals follow through on each sync.
      const payload: SlackAgentsSyncPayload = {
        teams: teams.map((team) => {
          const members = teamChannelMembers(team);
          this.lastRoster.set(team.id, members.map((m) => m.sessionName));
          return {
            teamId: team.id,
            name: team.name,
            agents: members.map((m) => ({
              agentSession: m.sessionName,
              displayName: m.name || m.sessionName,
              ...(m.avatar ? { avatar: m.avatar } : {}),
            })),
          };
        }).concat(
          orc
            ? [{ teamId: orc.teamId, name: orc.name, agents: [{ agentSession: orc.agentSession, displayName: orc.displayName }] }]
            : [],
        ),
        prune: true,
      };
      const slackTeamId = this.deps.getBoundWorkspaceId?.() ?? (await this.getWorkspaceId());
      if (slackTeamId) payload.slackTeamId = slackTeamId;
      const result = await this.cloudRequest<SlackAgentsSyncResult>('POST', SLACK_CLOUD_CONSTANTS.AGENTS_SYNC_PATH, payload);
      // Slack rate-limits app creation, so a roster larger than about a dozen
      // comes back part-done with the rest reported as errors. Treating that
      // as finished stranded two agents off Cloud until the next restart
      // (2026-09-20), so only a clean sync stops the heartbeat retrying.
      const failures = Array.isArray(result?.errors) ? result.errors : [];
      this.syncedOnce = failures.length === 0;
      if (failures.length > 0) {
        this.logger.warn('Slack agent sync only partly applied — retrying on the next heartbeat', {
          failed: failures.length,
          agents: failures.slice(0, 5).map((f) => f.agentSession),
          firstError: failures[0]?.error,
        });
      }
      this.pendingInstalls = Array.isArray(result?.installUrls)
        ? result.installUrls.filter((u) => u && typeof u.agentSession === 'string' && typeof u.url === 'string')
        : [];
      this.lastError = null;
      if (this.pendingInstalls.length > 0) {
        this.logger.info('Slack agent apps waiting for their install click', {
          agents: this.pendingInstalls.map((p) => p.agentSession),
        });
      }
      return { installUrls: [...this.pendingInstalls] };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      warnUnlessOfflineRepeat(this.logger, 'slack-registry-sync', 'Slack agent sync failed', { error: this.lastError });
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Primary flag
  // -------------------------------------------------------------------------

  /**
   * Whether this instance is the account's primary: `CREWLY_SLACK_PRIMARY`
   * (`1`/`true`) wins, otherwise the persisted Settings toggle.
   *
   * @returns True when primary
   */
  async isPrimary(): Promise<boolean> {
    const raw = ((this.deps.env ?? process.env)[SLACK_CLOUD_CONSTANTS.PRIMARY_ENV_VAR] ?? '').trim().toLowerCase();
    if (raw === '1' || raw === 'true') return true;
    const settings = await this.loadSettings();
    return settings.primary;
  }

  /**
   * Make this machine the account's primary, or stop being it.
   *
   * The primary is an account setting kept by Cloud: the change is sent to
   * Cloud (`PUT /primary`), which moves it at once for every machine. Giving
   * it up returns the account to Cloud's default choice. Against a Cloud that
   * does not have the setting yet, the old way applies: the flag is kept
   * locally and declared in the heartbeat.
   *
   * @param primary - True to take the role, false to give it up
   */
  async setPrimary(primary: boolean): Promise<void> {
    const settings = await this.loadSettings();
    const { deviceId } = await this.resolveIdentity();
    if (await this.putAccountPrimary(primary ? deviceId : null)) {
      settings.primary = this.accountInstances.find((i) => i.instanceId === deviceId)?.primary === true;
      delete settings.primaryAuto;
      await this.saveSettings(settings);
      return;
    }
    settings.primary = primary;
    delete settings.primaryAuto;
    this.pendingPrimaryClaim = primary;
    await this.saveSettings(settings);
    await this.heartbeat();
  }

  /**
   * Choose the account's primary machine by name or id (any machine of the
   * account, not only this one), or clear the choice.
   *
   * @param machine - A machine's name or instance id; null lets Cloud pick the default
   * @returns The account's machines after the change
   * @throws Error when the machine is not one of the account's, or Cloud does not have the setting yet
   */
  async setAccountPrimary(machine: string | null): Promise<AccountInstance[]> {
    let instanceId: string | null = null;
    if (machine !== null) {
      const list = await this.refreshAccountInstances();
      const wanted = machine.trim().toLowerCase();
      const short = (name: string): string => name.toLowerCase().replace(/\.(lan|local)$/, '');
      const found =
        list.find((i) => i.instanceId === machine.trim()) ??
        list.find((i) => i.deviceName.toLowerCase() === wanted) ??
        list.find((i) => short(i.deviceName) === short(wanted));
      if (!found) {
        throw new Error(`No machine named "${machine}" on this account. Machines: ${list.map((i) => i.deviceName).join(', ') || 'none'}.`);
      }
      instanceId = found.instanceId;
    }
    if (!(await this.putAccountPrimary(instanceId))) {
      throw new Error(brandText('Crewly Cloud does not keep the primary machine as an account setting yet; set it on that machine instead.'));
    }
    const settings = await this.loadSettings();
    const self = this.instanceId ? this.accountInstances.find((i) => i.instanceId === this.instanceId) : undefined;
    if (self && settings.primary !== self.primary) {
      settings.primary = self.primary;
      delete settings.primaryAuto;
      await this.saveSettings(settings);
    }
    return this.getAccountInstances();
  }

  /**
   * `PUT /api/cloud/slack/primary`.
   *
   * @param instanceId - The machine to make primary, or null to clear the choice
   * @returns True when Cloud applied it; false when this Cloud has no such setting (404)
   * @throws SlackIdentityCloudError on any other failure
   */
  private async putAccountPrimary(instanceId: string | null): Promise<boolean> {
    try {
      const data = await this.cloudRequest<unknown>('PUT', SLACK_CLOUD_CONSTANTS.PRIMARY_PATH, { instanceId });
      this.accountInstances = (Array.isArray(data) ? data : [])
        .map((raw) => toAccountInstance(raw))
        .filter((i): i is AccountInstance => i !== null);
      this.logger.info('Account primary machine set through Cloud', { instanceId });
      return true;
    } catch (err) {
      if (err instanceof SlackIdentityCloudError && err.status === 404 && err.code !== 'not_found') return false;
      throw err;
    }
  }

  /**
   * Keep the account at one primary machine, before each registration:
   *
   *  - this machine holds the flag locally but Cloud lists another live
   *    machine as primary (it claimed later) → give the flag up, so the two
   *    do not take it from each other on every heartbeat;
   *  - nobody holds it → the machine every instance agrees on
   *    ({@link pickDefaultPrimary}) claims it. Without this a DM to the
   *    account's Crewly bot went to whichever machine had the most recent
   *    heartbeat, a different one each time (2026-11-19, four machines).
   *
   * `CREWLY_SLACK_PRIMARY` is the operator's word and is left alone. Any
   * failure to read the list leaves things as they are.
   *
   * @param deviceId - This machine's instance id
   */
  private async reconcilePrimary(deviceId: string): Promise<void> {
    let list: AccountInstance[];
    try {
      list = await this.refreshAccountInstances();
    } catch (err) {
      this.logger.debug('Could not list the account machines; primary left as is', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const settings = await this.loadSettings();
    // Cloud owns the setting (its list says who set the primary): machines
    // neither claim it nor give it up. The local file only mirrors Cloud, so
    // Settings shows the truth.
    if (list.some((i) => i.primarySetBy !== undefined)) {
      const mine = list.find((i) => i.instanceId === deviceId)?.primary === true;
      if (settings.primary !== mine || settings.primaryAuto) {
        settings.primary = mine;
        delete settings.primaryAuto;
        await this.saveSettings(settings);
      }
      return;
    }
    const raw = ((this.deps.env ?? process.env)[SLACK_CLOUD_CONSTANTS.PRIMARY_ENV_VAR] ?? '').trim().toLowerCase();
    if (raw === '1' || raw === 'true') return;
    if (settings.primary) {
      if (!this.pendingPrimaryClaim && primaryTakenByAnother(list, deviceId)) {
        settings.primary = false;
        delete settings.primaryAuto;
        await this.saveSettings(settings);
        this.logger.info('Another machine is now the account primary; this one gave the flag up', { instanceId: deviceId });
      }
      return;
    }
    if (pickDefaultPrimary(list, SLACK_CLOUD_CONSTANTS.DEFAULT_PRIMARY_MIN_VERSION) !== deviceId) return;
    settings.primary = true;
    settings.primaryAuto = true;
    await this.saveSettings(settings);
    this.pendingPrimaryClaim = true;
    this.logger.info('The account had no primary machine; this one takes it by default', {
      instanceId: deviceId,
      machines: list.length,
    });
  }

  /**
   * Read the account's machines from Cloud and cache them.
   *
   * @returns The machines
   * @throws SlackIdentityCloudError when Cloud cannot be reached
   */
  async refreshAccountInstances(): Promise<AccountInstance[]> {
    const data = await this.cloudRequest<unknown>('GET', SLACK_CLOUD_CONSTANTS.INSTANCES_PATH, undefined);
    const list = (Array.isArray(data) ? data : [])
      .map((raw) => toAccountInstance(raw))
      .filter((i): i is AccountInstance => i !== null);
    this.accountInstances = list;
    return list;
  }

  /**
   * The account's machines as of the last heartbeat (every 5 minutes).
   *
   * @returns Copies; empty before the first successful read
   */
  getAccountInstances(): AccountInstance[] {
    return this.accountInstances.map((i) => ({ ...i, teams: [...i.teams] }));
  }

  /**
   * What the orchestrator post tag needs (`orc-machine-tag.ts`): this
   * machine's name and how many machines the account has, from what is
   * already cached (no network, no await).
   *
   * @returns The values, or null before the machine's name is known
   */
  orcMachineInfo(): OrcMachineInfo | null {
    if (!this.deviceName) return null;
    return { deviceName: this.deviceName, machineCount: this.accountInstances.length };
  }

  /**
   * This machine's name and instance id, for text shown to agents.
   *
   * @returns The name ('' when unknown) and the id (null before it resolves)
   */
  async describeSelf(): Promise<{ deviceName: string; instanceId: string | null }> {
    try {
      const { deviceName, deviceId } = await this.resolveIdentity();
      return { deviceName, instanceId: deviceId };
    } catch {
      return { deviceName: '', instanceId: this.instanceId };
    }
  }

  // -------------------------------------------------------------------------
  // Read model
  // -------------------------------------------------------------------------

  /**
   * Agents still needing their one-time install click (from the last sync).
   *
   * @returns Copies
   */
  getPendingInstalls(): SlackPendingInstall[] {
    return this.pendingInstalls.map((p) => ({ ...p }));
  }

  /** @returns The Cloud device id once resolved */
  getInstanceId(): string | null {
    return this.instanceId;
  }

  /**
   * Resolve (and cache) the Cloud device id now, without a heartbeat.
   *
   * @returns The device id, or null when the identity store is unavailable
   */
  async resolveInstanceId(): Promise<string | null> {
    try {
      return (await this.resolveIdentity()).deviceId;
    } catch {
      return null;
    }
  }

  /** @returns ISO timestamp of the last accepted heartbeat */
  getLastHeartbeatAt(): string | null {
    return this.lastHeartbeatAt;
  }

  /** @returns Last Cloud failure, if the most recent call failed */
  getLastError(): string | null {
    return this.lastError;
  }

  /**
   * The relay queue this instance polls, and why it has none.
   *
   * Without a queue id the heartbeat is skipped silently, Cloud marks the
   * instance stale, and every inbound Slack event is queued instead of
   * delivered — while the machine reports no error at all (2026-09-21).
   *
   * @returns The queue id and the last registration failure
   */
  getRelayQueue(): { queueId: string | null; error: string | null } {
    return {
      queueId: this.deps.sync.getQueueId(),
      error: this.deps.sync.getQueueError?.() ?? null,
    };
  }

  /**
   * Whether Cloud can be reached.
   *
   * @returns True when signed in with a token and url
   */
  isAvailable(): boolean {
    return this.deps.cloud.isConnected() && !!this.deps.cloud.getToken() && !!this.deps.cloud.getCloudUrl();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Tell Cloud about a change soon (debounced), not at the next 5-minute
   * heartbeat — an ad-hoc room gained a member, say.
   */
  requestHeartbeat(): void {
    this.scheduleHeartbeat();
  }

  /**
   * Ask Cloud to deliver a room message to an agent on another machine.
   *
   * @param body - The agent and the Slack message
   * @throws {SlackIdentityCloudError} when Cloud refuses or cannot be reached
   */
  async handoff(body: {
    agentSession: string;
    event: { channel: string; ts: string; thread_ts?: string; text?: string; user?: string };
  }): Promise<void> {
    const slackTeamId = await this.getWorkspaceId();
    await this.cloudRequest('POST', SLACK_CLOUD_CONSTANTS.HANDOFF_PATH, { ...body, ...(slackTeamId ? { slackTeamId } : {}) });
  }

  /**
   * Ask Cloud to put agents of ANOTHER machine in an existing Slack channel.
   * Cloud pushes a `roomJoin` envelope to that machine (crewly-services#101: POST /api/cloud/slack/rooms/join; 400 bad request, 403 other account, 429 rate limit).
   *
   * @param body - Channel, target machine and the sessions on it
   * @throws {SlackIdentityCloudError} when Cloud refuses or cannot be reached
   */
  async requestRoomJoin(body: {
    slackChannelId: string;
    slackChannelName: string;
    targetInstanceId: string;
    sessions: string[];
  }): Promise<void> {
    // Cloud cannot tell which instance is calling from the token alone.
    const { deviceId } = await this.resolveIdentity();
    await this.cloudRequest('POST', SLACK_CLOUD_CONSTANTS.ROOM_JOIN_PATH, { ...body, requesterInstanceId: deviceId });
  }

  /**
   * Report what became of a room-join request Cloud relayed to this machine,
   * so the asking machine (and through it the owner) hears about a failure
   * instead of waiting on a room that never formed (crewly#1430).
   *
   * @param body - Channel, the asking machine and the outcome
   * @throws {SlackIdentityCloudError} when Cloud refuses or cannot be reached
   */
  async reportRoomJoin(body: { slackChannelId: string; slackChannelName: string; requesterInstanceId: string; ok: boolean; joined: string[]; rejected: string[]; error?: string }): Promise<void> {
    const { deviceId } = await this.resolveIdentity();
    await this.cloudRequest('POST', SLACK_CLOUD_CONSTANTS.ROOM_JOIN_RESULT_PATH, { ...body, instanceId: deviceId });
  }

  /**
   * The account's Slack routing log for one channel: which machines each
   * message was pushed to, and why (Cloud keeps 14 days).
   *
   * @param query - Slack channel and the oldest time wanted
   * @returns Decisions, newest first
   * @throws {SlackIdentityCloudError} when Cloud refuses or cannot be reached
   */
  async routingDecisions(query: { channel: string; since: Date; limit?: number }): Promise<CloudRoutingDecision[]> {
    const params = new URLSearchParams({ channel: query.channel, since: query.since.toISOString(), limit: String(query.limit ?? 200) });
    const data = await this.cloudRequest<CloudRoutingDecision[]>('GET', `${SLACK_CLOUD_CONSTANTS.ROUTING_DECISIONS_PATH}?${params.toString()}`, undefined);
    return Array.isArray(data) ? data : [];
  }

  private scheduleHeartbeat(): void {
    if (this.debounceTimer) return;
    const setT = this.deps.setTimeout ?? setTimeout;
    this.debounceTimer = setT(() => {
      this.debounceTimer = null;
      void this.heartbeat();
    }, SLACK_CLOUD_CONSTANTS.TEAM_SAVED_DEBOUNCE_MS);
    (this.debounceTimer as { unref?: () => void }).unref?.();
  }

  private async resolveIdentity(): Promise<{ deviceId: string; deviceName: string }> {
    if (this.instanceId && this.deviceName) return { deviceId: this.instanceId, deviceName: this.deviceName };
    const identity = await this.deps.identity.getOrCreateIdentity();
    this.instanceId = identity.deviceId;
    this.deviceName = identity.deviceName;
    return identity;
  }

  private async resolveVersion(): Promise<string> {
    if (this.version) return this.version;
    this.version = this.deps.version ?? (await readCrewlyVersion());
    return this.version;
  }

  /**
   * Persist the settings file.
   *
   * @param settings - The settings to write
   */
  private async saveSettings(settings: SlackInstanceSettingsFile): Promise<void> {
    await fs.mkdir(path.dirname(this.settingsPath), { recursive: true });
    await atomicWriteJson(this.settingsPath, settings);
  }

  private async loadSettings(): Promise<SlackInstanceSettingsFile> {
    if (this.settings) return this.settings;
    const raw = await safeReadJson<Partial<SlackInstanceSettingsFile> | null>(this.settingsPath, null);
    this.settings = {
      version: 1,
      primary: raw?.primary === true,
      ...(raw?.primary === true && raw?.primaryAuto === true ? { primaryAuto: true } : {}),
      ...(typeof raw?.slackTeamId === 'string' && raw.slackTeamId ? { slackTeamId: raw.slackTeamId } : {}),
    };
    return this.settings;
  }

  /**
   * The workspace this instance chose to serve (Settings), when the account
   * has several. Null = let Cloud decide (its binding, or the only one).
   *
   * @returns Slack team id or null
   */
  async getWorkspaceId(): Promise<string | null> {
    return (await this.loadSettings()).slackTeamId ?? null;
  }

  /**
   * Persist the workspace choice and re-register at once so Cloud re-binds
   * this instance; the next config refresh then serves that workspace.
   *
   * @param slackTeamId - Slack team id to serve
   */
  async setWorkspaceId(slackTeamId: string): Promise<void> {
    const settings = await this.loadSettings();
    settings.slackTeamId = slackTeamId;
    await fs.mkdir(path.dirname(this.settingsPath), { recursive: true });
    await atomicWriteJson(this.settingsPath, settings);
    await this.heartbeat();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private async cloudRequest<T = unknown>(method: 'GET' | 'PUT' | 'POST' | 'DELETE', suffix: string, body: unknown): Promise<T> {
    const token = this.deps.cloud.getToken();
    const base = this.deps.cloud.getCloudUrl();
    if (!token || !base) {
      throw new SlackIdentityCloudError(401, 'not_logged_in', brandText('Not logged in to Crewly Cloud'));
    }
    const url = `${base.replace(/\/$/, '')}${SLACK_CLOUD_CONSTANTS.CLOUD_PATH}${suffix}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SLACK_CLOUD_CONSTANTS.REQUEST_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      NetworkStatusService.getInstance().recordSuccess('slack-registry');
      const text = await res.text();
      let parsed: { success?: boolean; data?: T; error?: string; code?: string } = {};
      try {
        parsed = JSON.parse(text) as typeof parsed;
      } catch {
        parsed = {};
      }
      if (!res.ok || parsed.success !== true) {
        throw new SlackIdentityCloudError(
          res.status,
          parsed.code ?? `http_${res.status}`,
          parsed.error ?? `Cloud request failed (${res.status})`,
        );
      }
      return parsed.data as T;
    } catch (err) {
      if (err instanceof SlackIdentityCloudError) throw err;
      // The raw fetch error carries the DNS/route code; the wrapped one below
      // does not, so the offline breaker hears about it here.
      NetworkStatusService.getInstance().recordFailure('slack-registry', err);
      const message = err instanceof Error ? err.message : String(err);
      throw new SlackIdentityCloudError(502, 'network', `Cloud unreachable: ${message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

let instance: SlackInstanceRegistryService | null = null;

/**
 * Install the process-wide instance (composition root).
 *
 * @param service - The service or null
 */
export function setSlackInstanceRegistryService(service: SlackInstanceRegistryService | null): void {
  instance = service;
  setOrcMachineSource(service ? () => service.orcMachineInfo() : null);
}

/**
 * The process-wide instance, or null before wiring.
 *
 * @returns The service or null
 */
export function getSlackInstanceRegistryService(): SlackInstanceRegistryService | null {
  return instance;
}
