/**
 * Cloud Sync Service
 *
 * Singleton service that replaces the WebSocket Relay pairing model with a
 * simpler heartbeat + polling architecture. All devices under the same Cloud
 * account are automatically visible and can exchange messages.
 *
 * Responsibilities:
 * - Heartbeat: periodically uploads device status to Cloud
 * - Device poll: periodically fetches the device list for the account
 * - Message poll: periodically fetches pending messages for this device
 * - Send: posts messages to specific devices via Cloud
 *
 * @see docs/cloud-sync-design.md
 * @module services/cloud/cloud-sync.service
 */

import { EventEmitter } from 'events';
import { promises as fsp } from 'fs';
import { atomicWriteJson } from '../../utils/file-io.utils.js';
import { RelaySignatureGate } from './relay-signature.js';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { randomUUID } from 'crypto';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { NetworkStatusService, warnUnlessOfflineRepeat } from '../core/network-status.service.js';
import { StorageService } from '../core/storage.service.js';
import { CLOUD_SYNC_CONSTANTS, RELAY_SIGNATURE_CONSTANTS } from '../../constants.js';
import type {
  CloudSyncConfig,
  CloudSyncHealth,
  CloudSyncState,
  SyncDevice,
  SyncTeamSummary,
  SyncAgentInfo,
  HeartbeatPayload,
  IncomingMessage,
  MessageType,
} from './cloud-sync.types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Read the Crewly version from package.json (best-effort).
 *
 * @returns Version string or 'unknown'
 */
async function readVersion(): Promise<string> {
  try {
    const { readFile } = await import('fs/promises');
    const { join } = await import('path');
    const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf-8'));
    return (pkg.version as string) || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Gather active team summaries from StorageService.
 * Includes agent session details for cross-device routing.
 *
 * @returns Array of team summaries for heartbeat payload
 */
async function gatherTeamSummaries(): Promise<SyncTeamSummary[]> {
  try {
    const storage = StorageService.getInstance();
    const teams = await storage.getTeams();
    return teams.map((team) => {
      const members = team.members ?? [];
      const activeMembers = members.filter((m: any) => m.agentStatus === 'active');

      // Include session details for active agents so remote devices can route messages
      const agents: SyncAgentInfo[] = activeMembers
        .filter((m: any) => m.sessionName)
        .map((m: any) => ({
          sessionName: m.sessionName as string,
          role: (m.role as string) || 'agent',
          workingStatus: (m.workingStatus as string) || 'idle',
        }));

      return {
        id: team.id,
        name: team.name,
        memberCount: members.length,
        activeAgents: activeMembers.length,
        agents,
      };
    });
  } catch {
    return [];
  }
}

/**
 * Gap before the next queue registration after `failures` consecutive
 * failures: REGISTER_RETRY_BACKOFF_MS in order, then its last value forever.
 *
 * @param failures - Consecutive failures so far (>= 1)
 * @returns Delay in ms
 */
export function registerRetryDelay(failures: number): number {
  const steps = CLOUD_SYNC_CONSTANTS.REGISTER_RETRY_BACKOFF_MS;
  return steps[Math.min(Math.max(failures, 1), steps.length) - 1];
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * CloudSyncService singleton.
 *
 * Manages heartbeat, device discovery, and message polling for the
 * Cloud Sync system. Extends EventEmitter to notify consumers of
 * device and message changes.
 *
 * Events:
 * - `devices_updated` — Fired when the device list changes. Payload: SyncDevice[]
 * - `message` — Fired for each incoming message. Payload: IncomingMessage
 * - `device_online` — Fired when a device comes online. Payload: SyncDevice
 * - `device_offline` — Fired when a device goes offline. Payload: SyncDevice
 *
 * @example
 * ```typescript
 * const sync = CloudSyncService.getInstance();
 * sync.start({ cloudUrl, token, deviceId, deviceName });
 * sync.on('message', (msg) => console.log('Received:', msg));
 * sync.on('devices_updated', (devices) => console.log('Devices:', devices));
 * ```
 */
/** The relay refused a queue id because it belongs to another account. */
class QueueForbiddenError extends Error {}

/** The relay answered 429 with a Retry-After: per-account rate or daily limit. */
export class RelayRateLimitedError extends Error {
  /**
   * @param message - English description including the status and body
   * @param retryAfterMs - How long the relay asked us to wait (0 when unknown)
   */
  constructor(message: string, readonly retryAfterMs: number) {
    super(message);
    this.name = 'RelayRateLimitedError';
  }
}

/**
 * Build the error for a failed relay response. A 429 becomes a
 * {@link RelayRateLimitedError} carrying the relay's `Retry-After` header
 * (seconds) or, failing that, the body's `retryAfter` / `retry_after`.
 *
 * @param response - The non-ok response
 * @param what - Message prefix, e.g. `Queue registration failed`
 * @returns The error to throw
 */
async function relayFailure(response: Response, what: string): Promise<Error> {
  const errorText = await response.text().catch(() => '');
  const message = `${what}: ${response.status} ${errorText}`;
  if (response.status !== 429) return new Error(message);
  let seconds = Number.parseInt(response.headers?.get?.('retry-after') ?? '', 10);
  if (!Number.isFinite(seconds)) {
    try {
      const body = JSON.parse(errorText) as { retryAfter?: unknown; retry_after?: unknown };
      seconds = Number(body.retryAfter ?? body.retry_after);
    } catch {
      seconds = NaN;
    }
  }
  const retryAfterMs = Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, CLOUD_SYNC_CONSTANTS.RETRY_AFTER_MAX_MS)
    : 0;
  return new RelayRateLimitedError(message, retryAfterMs);
}

export class CloudSyncService extends EventEmitter {
  private static instance: CloudSyncService | null = null;
  private readonly logger: ComponentLogger;

  /** Current service state */
  private state: CloudSyncState = 'stopped';
  /** Configuration (set on start) */
  private config: CloudSyncConfig | null = null;
  /** Cached device list from last poll */
  private devices: SyncDevice[] = [];
  /** Cached Crewly version */
  private version = 'unknown';

  /** Heartbeat timer handle */
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** Device poll timer handle */
  private devicePollTimer: ReturnType<typeof setInterval> | null = null;
  /** Message poll timer handle (self-rescheduling long-poll loop). */
  private messagePollTimer: ReturnType<typeof setTimeout> | null = null;
  /** Guards against overlapping self-scheduled message-poll cycles. */
  private messagePollRunning = false;
  /** When the last message-poll cycle finished (watchdog input). */
  private lastMessagePollAt = 0;
  /**
   * Next queue registration (self-scheduling): every REGISTER_INTERVAL_MS
   * while registered (lets the relay evict stale Portal pairs), on the
   * REGISTER_RETRY_BACKOFF_MS schedule while registration fails.
   */
  private registerTimer: ReturnType<typeof setTimeout> | null = null;
  /** Consecutive failed queue registrations */
  private queueFailures = 0;
  /** Epoch ms of the first failure in the current registration failure streak */
  private queueFailingSince: number | null = null;
  /**
   * When this machine began having NO queue at all (epoch ms); null while it
   * has one. Unlike {@link queueFailingSince}, a failed re-registration while
   * an earlier queue is still being polled does not start a gap — nothing is
   * missed then.
   */
  private inboundGapSince: number | null = null;
  /** The current inbound gap was already announced (`queue-outage`). */
  private queueOutageNotified = false;
  /** Epoch ms of the next scheduled registration */
  private nextQueueAttemptAt: number | null = null;
  /**
   * Bumped by start() and stop(). An attempt that started under an older
   * generation must not touch state or files — a stop() (or a test's
   * cleanup) can land while a registration is still in flight.
   */
  private generation = 0;
  /**
   * Crewly home, resolved once at start(). Resolving it at write time let a
   * write that outlived its caller land in a different home (a test that
   * had already restored CREWLY_HOME wrote a random id into the owner's
   * real ~/.crewly — 2026-10-02).
   */
  private crewlyHome: string | null = null;
  /** Peer reported by the last registration, so a repeat is not logged at info. */
  private lastLoggedPeer: string | null = null;

  /** Consecutive heartbeat failure count */
  private heartbeatFailures = 0;
  /** Consecutive device poll failure count */
  private devicePollFailures = 0;
  /** Consecutive message poll failure count */
  private messagePollFailures = 0;
  /** Error recovery timer handle */
  private errorRecoveryTimer: ReturnType<typeof setInterval> | null = null;
  /** Consecutive error recovery attempts (reset on success or stop) */
  private errorRecoveryAttempts = 0;
  /** Our assigned queue ID from Cloud relay queue registration (for message polling) */
  private queueId: string | null = null;
  /** Checks Cloud's signature on relayed messages */
  private readonly signatureGate = new RelaySignatureGate({
    accountId: () => this.accountIdFromToken(),
    queueIds: () => [this.queueId, this.config?.deviceId].filter((id): id is string => !!id),
    storeFile: () => join(this.crewlyHome ?? process.env['CREWLY_HOME'] ?? join(homedir(), '.crewly'), 'cloud', RELAY_SIGNATURE_CONSTANTS.SEEN_FILENAME),
    logger: LoggerService.getInstance().createComponentLogger('RelaySignature'),
  });
  /** Why the last queue registration failed, for /cloud/status. */
  private queueError: string | null = null;

  /**
   * Recently processed message IDs to prevent re-delivery when ackMessages fails.
   * Keeps the last 500 IDs; pruned on overflow.
   */
  private processedMessageIds = new Set<string>();
  /**
   * Learned from the last poll answer: the relay takes acknowledgements on a
   * poll (`?ack=`), so they ride on the next one instead of a call of their own.
   */
  private relayAcksInPoll = false;
  /** Messages handled and not acknowledged yet; they ride on the next poll. */
  private owedAcks: string[] = [];
  /** Epoch ms of the last request Cloud answered successfully (0 = never) */
  private lastContactAt = 0;
  /** Epoch ms of the last start() (0 = never started) */
  private startedAt = 0;
  /** True when Cloud's last answer was 401/403 and the token refresh failed */
  private authRejected = false;
  /** Maximum size of the processedMessageIds dedup set */
  private static readonly MAX_DEDUP_IDS = 500;

  private constructor() {
    super();
    this.logger = LoggerService.getInstance().createComponentLogger('CloudSyncService');
  }

  /**
   * Get the singleton instance.
   *
   * @returns CloudSyncService instance
   */
  static getInstance(): CloudSyncService {
    if (!CloudSyncService.instance) {
      CloudSyncService.instance = new CloudSyncService();
    }
    return CloudSyncService.instance;
  }

  /**
   * Reset the singleton (for testing).
   */
  static resetInstance(): void {
    if (CloudSyncService.instance) {
      CloudSyncService.instance.stop();
    }
    CloudSyncService.instance = null;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Start the Cloud Sync service.
   *
   * Begins heartbeat, device polling, and message polling timers.
   * Performs an immediate heartbeat and device poll on start.
   *
   * @param config - Cloud connection configuration
   */
  start(config: CloudSyncConfig): void {
    if (this.state === 'syncing') {
      this.logger.warn('CloudSyncService already running, ignoring start()');
      return;
    }
    // A re-login while in `error` / `auth_expired` (Settings, `crewly cloud
    // login`, the disconnect notice): the error state keeps its heartbeat and
    // poll timers, so starting on top of it would run two sets. Reset first.
    if (this.state === 'error' || this.state === 'auth_expired') {
      this.stop();
    }

    this.config = config;
    this.state = 'syncing';
    this.startedAt = Date.now();
    this.generation += 1;
    this.crewlyHome = process.env['CREWLY_HOME'] ?? join(homedir(), '.crewly');
    // The queue is re-chosen per start (a re-login may be another account).
    this.queueId = null;
    this.queueError = null;
    this.queueFailures = 0;
    this.queueFailingSince = null;
    this.inboundGapSince = null;
    this.queueOutageNotified = false;
    this.lastLoggedPeer = null;
    this.authRejected = false;
    this.heartbeatFailures = 0;
    this.devicePollFailures = 0;
    this.messagePollFailures = 0;

    this.logger.info('Starting Cloud Sync', {
      cloudUrl: config.cloudUrl,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
    });

    // Read version once at startup
    readVersion().then((v) => { this.version = v; }).catch(() => {});

    // Register with Cloud message queue for inter-device messaging.
    // This gets us a queueId used for message polling and makes us
    // discoverable by peer devices with the same pairing code. Retries on
    // its own schedule until it succeeds (see runRegisterCycle).
    void this.runRegisterCycle(this.generation);

    // Perform initial sync immediately
    this.sendHeartbeat().catch(() => {});
    this.pollDevices().catch(() => {});

    // Start periodic timers
    this.heartbeatTimer = setInterval(
      () => {
        this.sendHeartbeat().catch(() => {});
        this.checkMessagePollAlive();
      },
      CLOUD_SYNC_CONSTANTS.HEARTBEAT_INTERVAL_MS
    );
    this.devicePollTimer = setInterval(
      () => { this.pollDevices().catch(() => {}); },
      CLOUD_SYNC_CONSTANTS.DEVICE_POLL_INTERVAL_MS
    );
    // Message polling is a self-rescheduling loop (not a fixed interval) so a
    // held long-poll never overlaps the next request. Kicks off immediately;
    // each cycle picks its own next gap (see runMessagePollCycle).
    this.scheduleNextMessagePoll(0);
    // Unref timers so they don't keep the process alive (messagePollTimer and
    // registerTimer are unref'd where they are scheduled).
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
    if (this.devicePollTimer.unref) this.devicePollTimer.unref();
  }

  /**
   * Stop the Cloud Sync service.
   *
   * Clears all timers and resets state. Safe to call multiple times.
   */
  stop(): void {
    if (this.state === 'stopped') return;

    this.logger.info('Stopping Cloud Sync');

    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.devicePollTimer) { clearInterval(this.devicePollTimer); this.devicePollTimer = null; }
    if (this.messagePollTimer) { clearTimeout(this.messagePollTimer); this.messagePollTimer = null; }
    if (this.registerTimer) { clearTimeout(this.registerTimer); this.registerTimer = null; }
    this.nextQueueAttemptAt = null;
    // No poll is coming to carry them. Sent while the settings are still here.
    this.flushOwedAcks();
    this.generation += 1;
    if (this.errorRecoveryTimer) { clearInterval(this.errorRecoveryTimer); this.errorRecoveryTimer = null; }

    this.state = 'stopped';
    this.config = null;
    this.devices = [];
    this.heartbeatFailures = 0;
    this.devicePollFailures = 0;
    this.messagePollFailures = 0;
    this.errorRecoveryAttempts = 0;
    this.processedMessageIds.clear();
  }

  /**
   * Check if the sync service has been started.
   *
   * @returns True if the service is currently syncing
   */
  isStarted(): boolean {
    return this.state === 'syncing';
  }

  /**
   * Get the current service state.
   *
   * @returns Current CloudSyncState
   */
  getState(): CloudSyncState {
    return this.state;
  }

  /**
   * Connection health for the disconnect monitor: the state, when Cloud last
   * answered, when sync was started and whether Cloud refused the sign-in.
   *
   * @returns Health snapshot (times are epoch ms, null when never)
   */
  getHealth(): CloudSyncHealth {
    return {
      state: this.state,
      lastContactAt: this.lastContactAt || null,
      startedAt: this.startedAt || null,
      authRejected: this.authRejected,
      relayQueue: {
        queueId: this.queueId,
        error: this.queueError,
        failingSince: this.queueFailingSince,
        failures: this.queueFailures,
        nextAttemptAt: this.nextQueueAttemptAt,
      },
    };
  }

  /** Record a request Cloud answered successfully. */
  private markContact(): void {
    this.lastContactAt = Date.now();
    this.authRejected = false;
  }

  /**
   * Get all cached devices for this Cloud account.
   *
   * @returns Array of SyncDevice objects (may include offline devices)
   */
  getDevices(): SyncDevice[] {
    return [...this.devices];
  }

  /**
   * Update the authentication token used for Cloud API requests.
   *
   * Called by CloudClientService after a successful token refresh
   * so that heartbeat, device poll, and message poll use the new token.
   *
   * @param newToken - New JWT access token
   */
  updateToken(newToken: string): void {
    if (this.config) {
      this.config = { ...this.config, token: newToken };
      this.logger.info('CloudSyncService token updated');
    }
  }

  /**
   * Get only online devices (excluding this device).
   *
   * @returns Array of online SyncDevice objects
   */
  getOnlineDevices(): SyncDevice[] {
    return this.devices.filter((d) => d.status === 'online' && !d.isLocal);
  }

  /**
   * Send a message to another device via the Cloud message queue.
   *
   * @param toDeviceId - Target device identifier
   * @param type - Message type
   * @param payload - Message payload (must be JSON-serializable)
   * @throws Error when not started or API call fails
   *
   * @example
   * ```typescript
   * await sync.sendMessage('dev-456', 'command', {
   *   action: 'delegate-task',
   *   content: 'Implement feature X'
   * });
   * ```
   */
  async sendMessage(toDeviceId: string, type: MessageType, payload: unknown): Promise<void> {
    if (!this.config) {
      throw new Error('CloudSyncService not started. Call start() first.');
    }

    // Resolve the target device's sessionId (peerQueueId) from the cached
    // device list. The Cloud API queue/send endpoint routes by sessionId,
    // not deviceId.
    const targetDevice = this.devices.find(d => d.deviceId === toDeviceId);
    if (!targetDevice) {
      throw new Error(`Device not found in cache: ${toDeviceId}. Available: ${this.devices.map(d => d.deviceName).join(', ')}`);
    }
    if (!targetDevice.sessionId) {
      throw new Error(`Device ${targetDevice.deviceName} has no sessionId — cannot route message`);
    }

    const url = `${this.config.cloudUrl}${CLOUD_SYNC_CONSTANTS.ENDPOINTS.MESSAGES}`;

    const wrappedPayload = JSON.stringify({
      type,
      data: payload,
      encrypted: false,
      fromDeviceName: this.config.deviceName,
    });

    const response = await fetch(url, {
      method: 'POST',
      headers: this.authHeaders(),
      body: JSON.stringify({
        peerQueueId: targetDevice.sessionId,
        payload: wrappedPayload,
      }),
      signal: AbortSignal.timeout(CLOUD_SYNC_CONSTANTS.REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw await relayFailure(response, 'Failed to send message');
    }

    this.logger.info('Message sent via Cloud Sync', { to: toDeviceId, type, peerSessionId: targetDevice.sessionId });
  }

  /**
   * Send a message directly to a peer queueId, bypassing the device cache.
   *
   * Used by `ChatV2RelayAdapter` for routing `chat_response` back to a
   * Portal browser whose deviceId may not yet have propagated to the
   * 30s-interval device poll. The production relay's `/queue/send`
   * endpoint accepts a raw `peerQueueId`, so when the target identifier
   * IS already a queueId (which Portal's wrapper.fromDeviceName field
   * carries — see `chat-v2.relay-adapter.service.ts:handleRequest`),
   * we can skip the cache lookup entirely and avoid the race.
   *
   * Falls back to `sendMessage(...)` semantics on the wire (same JSON
   * wrapper) so the receiver's CloudSyncService normalizes it identically.
   *
   * @param peerQueueId - The relay queueId to route to (no cache lookup)
   * @param type - MessageType for the wrapper
   * @param payload - JSON-serializable inner data
   * @throws Error when not started or the HTTP send fails
   */
  async sendToPeerQueueId(
    peerQueueId: string,
    type: MessageType,
    payload: unknown,
  ): Promise<void> {
    if (!this.config) {
      throw new Error('CloudSyncService not started. Call start() first.');
    }
    if (!peerQueueId) {
      throw new Error('sendToPeerQueueId requires a non-empty peerQueueId');
    }
    const url = `${this.config.cloudUrl}${CLOUD_SYNC_CONSTANTS.ENDPOINTS.MESSAGES}`;
    const wrappedPayload = JSON.stringify({
      type,
      data: payload,
      encrypted: false,
      fromDeviceName: this.config.deviceName,
    });
    const response = await fetch(url, {
      method: 'POST',
      headers: this.authHeaders(),
      body: JSON.stringify({ peerQueueId, payload: wrappedPayload }),
      signal: AbortSignal.timeout(CLOUD_SYNC_CONSTANTS.REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw await relayFailure(response, 'Failed to send message (queueId path)');
    }
    this.logger.info('Message sent via Cloud Sync (queueId path)', { peerQueueId, type });
  }

  // -------------------------------------------------------------------------
  // Internal: Queue Registration
  // -------------------------------------------------------------------------

  /**
   * One registration attempt, then schedule the next: the keep-alive
   * interval after a success, the backoff after a failure. Never gives up —
   * a machine without a queue is deaf to Cloud and Slack, and on 2026-10-02
   * one sat like that for half an hour after a single 429 at boot.
   *
   * @param gen - Generation this cycle belongs to (a stale cycle exits)
   */
  private async runRegisterCycle(gen: number): Promise<void> {
    if (gen !== this.generation || !this.config) return;
    let delay: number = CLOUD_SYNC_CONSTANTS.REGISTER_INTERVAL_MS;
    try {
      await this.registerQueue(gen);
      if (gen !== this.generation) return;
      if (this.queueFailures > 0) {
        this.logger.info('Queue registration succeeded after failing', {
          failures: this.queueFailures,
          queueId: this.queueId,
        });
      }
      this.queueFailures = 0;
      this.queueFailingSince = null;
      this.noteQueueRecovered();
    } catch (err) {
      if (gen !== this.generation) return;
      this.queueError = err instanceof Error ? err.message : String(err);
      this.queueFailures += 1;
      this.queueFailingSince ??= Date.now();
      delay = registerRetryDelay(this.queueFailures);
      this.noteQueueFailed();
      // The relay told us when to come back (per-account limit): never earlier.
      if (err instanceof RelayRateLimitedError) delay = Math.max(delay, err.retryAfterMs);
      // Not "may not work": without a queue id the Slack instance heartbeat
      // is skipped, so Cloud marks this machine stale and every inbound
      // Slack event is queued instead of delivered (2026-09-21).
      const detail = { error: this.queueError, attempt: this.queueFailures, retryInMs: delay };
      if (this.queueId === null) {
        this.logger.error('Queue registration failed — this machine will not receive Cloud or Slack messages until it succeeds', detail);
      } else {
        // Offline, the re-registration fails every minute for the whole outage
        // (38 lines on 2026-10-25); one line per 10 min says the same.
        warnUnlessOfflineRepeat(this.logger, 'cloud-sync-register', 'Queue re-registration failed — still polling the queue registered earlier', detail);
      }
    }
    this.scheduleRegister(gen, delay);
  }

  /**
   * Outage bookkeeping after a failed registration. Only a machine with no
   * queue at all is deaf (Slack events pile up in Cloud); `queue-outage` fires
   * once when that outlasts QUEUE_OUTAGE_NOTIFY_AFTER_MS.
   *
   * Events: `queue-outage` ({ since, error }), `inbound-gap-recovered` ({ since }).
   */
  private noteQueueFailed(): void {
    if (this.queueId !== null) return;
    const now = Date.now();
    this.inboundGapSince ??= now;
    if (!this.queueOutageNotified && now - this.inboundGapSince >= CLOUD_SYNC_CONSTANTS.QUEUE_OUTAGE_NOTIFY_AFTER_MS) {
      this.queueOutageNotified = true;
      this.emit('queue-outage', { since: this.inboundGapSince, error: this.queueError });
    }
  }

  /**
   * The first success after an inbound gap: tell the Slack backfill where the
   * gap began so it can read what Cloud could not deliver.
   */
  private noteQueueRecovered(): void {
    if (this.inboundGapSince === null || !this.queueId) return;
    const since = this.inboundGapSince;
    this.inboundGapSince = null;
    this.queueOutageNotified = false;
    this.logger.info('Queue registration recovered after an inbound gap', { since: new Date(since).toISOString() });
    this.emit('inbound-gap-recovered', { since });
  }

  /**
   * Schedule the next registration attempt.
   *
   * @param gen - Generation the attempt belongs to
   * @param delayMs - Gap before it
   */
  private scheduleRegister(gen: number, delayMs: number): void {
    if (gen !== this.generation) return;
    if (this.registerTimer) clearTimeout(this.registerTimer);
    this.nextQueueAttemptAt = Date.now() + delayMs;
    this.registerTimer = setTimeout(() => {
      this.registerTimer = null;
      this.nextQueueAttemptAt = null;
      void this.runRegisterCycle(gen);
    }, delayMs);
    this.registerTimer.unref?.();
  }

  /**
   * Register with the Cloud relay message queue.
   *
   * Calls POST /api/v1/relay/queue/register with a deterministic pairing code
   * derived from the JWT user ID. This allows both devices of the same user
   * to auto-discover each other's queueId for message routing.
   *
   * Which id to claim, in order:
   * 1. the queue this process already registered — a running machine never
   *    switches queues (each switch left the old queue behind and used up
   *    the relay's per-user quota: f68e1995 → a8eeab1d → d5c4ebc2 in one
   *    day, all on one MacBook, when something rewrote the id file);
   * 2. on boot, the device id — it is the id Cloud, the portal and other
   *    machines address this machine by, so a queue under any other id is
   *    only reached by peers that learned it from this machine;
   * 3. the id remembered in `<crewlyHome>/cloud/relay-queue.json`, used only
   *    when the relay refuses the device id (another account holds it).
   *
   * Trying the device id first also brings a machine home after a 403 that
   * was misread as "another account": on 2026-11-06 an expired JWT moved the
   * owner's MacBook from f4b6f0db to 072d309a, and for days the portal's
   * browser page and the Air's colleague messages kept landing in f4b6f0db,
   * which nothing polled.
   *
   * @param gen - Generation of the calling cycle
   * @throws Error when registration fails (the caller retries)
   */
  private async registerQueue(gen: number): Promise<void> {
    if (!this.config) throw new Error('Cloud Sync is not running');

    // Derive deterministic pairing code from JWT user ID
    const pairingCode = await this.derivePairingCode();
    if (!pairingCode) {
      throw new Error('Cannot register queue: unable to derive pairing code from token');
    }

    // The relay uses deviceId as the queue id, and refuses to hand a queue to
    // a different account than the one that created it — correct, but it
    // strands a machine whose owner signs in under another account: the
    // queue id is the machine's, and the 403 repeats on every boot. One
    // MacBook sat deaf to Slack for two hours this way (2026-09-21). On a
    // 403 take a fresh queue (persisted, so we do not mint one per restart
    // and eat the quota). A 403 means the queue is not ours, so minting a
    // replacement never orphans a queue of ours.
    const deviceId = this.config.deviceId;
    const remembered = await this.readFallbackQueueId();
    const candidates = this.queueId
      ? [this.queueId]
      : [...new Set([deviceId, remembered].filter((id): id is string => !!id))];
    for (const candidate of candidates) {
      try {
        await this.registerQueueAs(candidate, pairingCode, gen);
        await this.syncFallbackFile(candidate, remembered, deviceId, gen);
        return;
      } catch (err) {
        if (!(err instanceof QueueForbiddenError)) throw err;
        this.logger.warn('Relay refused our queue (it belongs to another account)', {
          queueId: candidate,
          deviceId,
        });
      }
    }
    const fresh = randomUUID();
    await this.registerQueueAs(fresh, pairingCode, gen);
    await this.writeFallbackQueueId(fresh, gen);
  }

  /**
   * Keep the id file in step with the queue we actually hold, so the next
   * boot claims the same queue instead of creating another: rewrite it when
   * it names a different queue, remove it when we hold the device-id queue
   * (the file is only for the fallback case).
   *
   * @param registered - The id just registered
   * @param remembered - What the file said before this attempt
   * @param deviceId - This machine's device id
   * @param gen - Generation of the calling cycle
   */
  private async syncFallbackFile(registered: string, remembered: string | null, deviceId: string, gen: number): Promise<void> {
    if (remembered === registered || gen !== this.generation) return;
    if (registered !== deviceId) {
      this.logger.warn('Relay queue id file did not match the queue in use — restoring it', {
        inUse: registered,
        inFile: remembered,
      });
      await this.writeFallbackQueueId(registered, gen);
      return;
    }
    if (remembered !== null) {
      this.logger.warn('Relay queue id file named a queue this machine does not use — removing it', {
        inUse: registered,
        inFile: remembered,
      });
      await fsp.rm(this.fallbackQueueFile(), { force: true }).catch(() => {});
    }
  }

  /**
   * One registration attempt against a specific queue id.
   *
   * @param queueId - The id to claim
   * @param pairingCode - Deterministic code derived from the signed-in user
   * @param gen - Generation of the calling cycle
   * @throws {QueueForbiddenError} When the relay says the queue is someone else's
   * @throws Error on any other failure, or when Cloud Sync stopped meanwhile
   */
  private async registerQueueAs(queueId: string, pairingCode: string, gen: number): Promise<void> {
    if (!this.config || gen !== this.generation) throw new Error('Cloud Sync stopped during queue registration');
    const url = `${this.config.cloudUrl}/api/v1/relay/queue/register`;
    const response = await fetch(url, {
      method: 'POST',
      headers: this.authHeaders(),
      body: JSON.stringify({
        deviceId: queueId,
        deviceName: this.config.deviceName,
        role: 'orchestrator',
        pairingCode,
      }),
      signal: AbortSignal.timeout(CLOUD_SYNC_CONSTANTS.REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      const failure = await relayFailure(response, 'Queue registration failed');
      if (response.status === 403) {
        // The relay answers 403 both for a queue held by another account and
        // for a token it rejects (an expired JWT after the Mac slept). Only
        // the first is a reason to take a fresh queue; the second is a token
        // refresh, then a retry of the same queue.
        if (failure.message.includes(CLOUD_SYNC_CONSTANTS.RELAY_FOREIGN_QUEUE_ERROR)) {
          throw new QueueForbiddenError(failure.message);
        }
        await this.handleAuthError(response.status);
      }
      throw failure;
    }

    const data = await response.json() as { success: boolean; queueId?: string; peerQueueId?: string | null };
    if (gen !== this.generation) throw new Error('Cloud Sync stopped during queue registration');
    if (!data.queueId) throw new Error('Queue registration failed: the relay returned no queue id');

    // Re-registered every minute to keep the queue alive; only a change is
    // worth an info line (it was 1,442 identical lines a day).
    const peer = data.peerQueueId ?? 'none (waiting for peer)';
    const changed = data.queueId !== this.queueId || peer !== this.lastLoggedPeer || this.queueError !== null;
    this.queueId = data.queueId;
    this.queueError = null;
    this.lastLoggedPeer = peer;
    this.logger[changed ? 'info' : 'debug']('Registered with Cloud message queue', {
      queueId: this.queueId,
      peerQueueId: peer,
    });
  }

  /**
   * The id the relay knows this machine by: the queue we actually poll.
   *
   * The relay attaches handshake metadata (name, teams) to the queue named by
   * `deviceId`, and the portal lists machines from that. After a 403 the
   * machine polls a fresh queue, so a handshake still naming the device id
   * kept the OLD queue looking alive — with all our teams — while nothing
   * read it. The portal picked it and every request went unanswered
   * ("Couldn't load your agents", 2026-09-27). Until registration has
   * settled, the device id is all we have.
   *
   * @returns The polled queue id, else the device id
   */
  private relayDeviceId(): string {
    return this.queueId ?? this.config?.deviceId ?? '';
  }

  /** Where a queue id taken after a 403 is remembered (home resolved at start()). */
  private fallbackQueueFile(): string {
    const home = this.crewlyHome ?? process.env['CREWLY_HOME'] ?? join(homedir(), '.crewly');
    return join(home, 'cloud', 'relay-queue.json');
  }

  /**
   * The queue id this machine fell back to previously, if any.
   *
   * @returns The stored id, or null when we have never needed one
   */
  private async readFallbackQueueId(): Promise<string | null> {
    try {
      const raw = await fsp.readFile(this.fallbackQueueFile(), 'utf-8');
      const id = (JSON.parse(raw) as { queueId?: unknown }).queueId;
      return typeof id === 'string' && id ? id : null;
    } catch {
      return null;
    }
  }

  /**
   * Remember a queue id so later boots reuse it rather than minting one each
   * time — the relay caps queues per user.
   *
   * @param queueId - The id that was accepted
   * @param gen - Generation of the calling cycle (a stale one writes nothing)
   */
  private async writeFallbackQueueId(queueId: string, gen: number): Promise<void> {
    if (gen !== this.generation) return;
    const file = this.fallbackQueueFile();
    try {
      await fsp.mkdir(dirname(file), { recursive: true });
      await atomicWriteJson(file, { queueId, takenAt: new Date().toISOString() }, { mode: 0o600 });
    } catch (err) {
      this.logger.warn('Could not persist the fallback queue id — a restart will take another', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** The account id in this machine's own session token. */
  private accountIdFromToken(): string | null {
    try {
      const part = this.config?.token.split('.')[1];
      const sub = part ? (JSON.parse(Buffer.from(part, 'base64url').toString()) as { sub?: unknown }).sub : null;
      return typeof sub === 'string' && sub ? sub : null;
    } catch {
      return null;
    }
  }

  /**
   * Derive a deterministic pairing code from the JWT token's user ID.
   * Both devices of the same user will produce the same code.
   */
  private async derivePairingCode(): Promise<string | null> {
    if (!this.config?.token) return null;
    try {
      // Decode JWT payload without verification (we just need the sub claim)
      const parts = this.config.token.split('.');
      if (parts.length < 2) return null;
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
      const userId = payload.sub;
      if (!userId) return null;

      const crypto = await import('crypto');
      return crypto.createHash('sha256').update(`crewly-pair-${userId}`).digest('hex').slice(0, 12);
    } catch {
      return null;
    }
  }

  /**
   * Get the queue ID assigned by Cloud registration.
   * Returns null if not yet registered.
   */
  getQueueId(): string | null {
    return this.queueId;
  }

  /**
   * Why the last queue registration failed, or null when it succeeded.
   *
   * Surfaced in Slack's `/cloud/status`: a missing queue id silently skips
   * the Slack instance heartbeat, and that machine then looks healthy while
   * receiving nothing.
   *
   * @returns The failure message, or null
   */
  getQueueError(): string | null {
    return this.queueError;
  }

  // -------------------------------------------------------------------------
  // Internal: Heartbeat
  // -------------------------------------------------------------------------

  /**
   * Send a heartbeat to the Cloud server with current device state.
   * Called periodically by the heartbeat timer.
   *
   * Posts to the Cloud Relay handshake endpoint (/api/v1/relay/handshake)
   * which registers/updates the device with enriched metadata.
   */
  async sendHeartbeat(): Promise<void> {
    if (!this.config || this.state === 'error') return;

    try {
      const teams = await gatherTeamSummaries();

      // Cloud Relay handshake expects: { deviceId, deviceName, teams, version, timestamp }
      const payload: HeartbeatPayload = {
        deviceId: this.relayDeviceId(),
        deviceName: this.config.deviceName,
        status: 'online',
        version: this.version,
        capabilities: ['orchestrator', 'agent-runner'],
        teams,
        timestamp: new Date().toISOString(),
      };

      const url = `${this.config.cloudUrl}${CLOUD_SYNC_CONSTANTS.ENDPOINTS.HEARTBEAT}`;

      const response = await fetch(url, {
        method: 'POST',
        headers: this.authHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(CLOUD_SYNC_CONSTANTS.REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        // On 401/403, attempt token refresh before counting as failure
        if (response.status === 401 || response.status === 403) {
          const refreshed = await this.handleAuthError(response.status);
          if (refreshed) {
            this.logger.info('Heartbeat will retry with refreshed token on next cycle');
            return;
          }
        }
        throw new Error(`Heartbeat failed: ${response.status}`);
      }

      this.heartbeatFailures = 0;
      NetworkStatusService.getInstance().recordSuccess('cloud-sync');
      this.markContact();
    } catch (error) {
      this.heartbeatFailures++;
      // Offline-class codes (ENOTFOUND on `cause`) count toward the breaker; a Cloud outage does not.
      NetworkStatusService.getInstance().recordFailure('cloud-sync', error);
      this.logger.warn('Heartbeat failed', {
        error: error instanceof Error ? error.message : String(error),
        failures: this.heartbeatFailures,
      });
      this.checkErrorThreshold();
    }
  }

  // -------------------------------------------------------------------------
  // Internal: Device Polling
  // -------------------------------------------------------------------------

  /**
   * Poll the Cloud server for the current device list.
   * Updates the cached device list and emits events on changes.
   *
   * The Cloud server returns devices in relay format:
   * `{ sessionId, role, state, pairedWith, registeredAt, lastHeartbeatAt, name }`
   * which we normalize to the SyncDevice shape used by the frontend.
   */
  async pollDevices(): Promise<void> {
    if (!this.config || this.state === 'error') return;

    try {
      const url = `${this.config.cloudUrl}${CLOUD_SYNC_CONSTANTS.ENDPOINTS.DEVICES}`;

      const response = await fetch(url, {
        method: 'GET',
        headers: {
          ...this.authHeaders(),
          // Send the real local deviceId so the Cloud auto-register uses
          // THIS machine's identity, not the (potentially stale) JWT deviceId.
          'X-Device-Id': this.config.deviceId,
        },
        signal: AbortSignal.timeout(CLOUD_SYNC_CONSTANTS.REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        // On 401/403, attempt token refresh before counting as failure
        if (response.status === 401 || response.status === 403) {
          const refreshed = await this.handleAuthError(response.status);
          if (refreshed) {
            this.logger.info('Device poll will retry with refreshed token on next cycle');
            return;
          }
        }
        throw new Error(`Device poll failed: ${response.status}`);
      }

      const data = await response.json() as { success?: boolean; data?: any[]; devices?: any[] };

      // Cloud /api/v1/relay/devices returns { success, devices: Device[] }
      // Legacy endpoints returned { success, data: Device[] }
      // Support both formats for forward/backward compatibility
      const rawDevices = data.data || data.devices;

      if (!rawDevices) {
        // Empty response is valid when no other devices are online
        this.devices = [];
        this.devicePollFailures = 0;
        this.emit('devices_updated', this.getDevices());
        return;
      }

      const previousOnlineIds = new Set(
        this.devices.filter((d) => d.status === 'online').map((d) => d.deviceId)
      );

      // Normalize Cloud device records to SyncDevice format.
      // Cloud /api/devices returns: { deviceId, deviceName, email, teams, lastSeenAt }
      // Legacy relay returns: { sessionId, role, state, pairedWith, registeredAt, lastHeartbeatAt, name }
      // We need:              { deviceId, deviceName, status, lastHeartbeatAt, isLocal, ... }
      const offlineThreshold = CLOUD_SYNC_CONSTANTS.OFFLINE_THRESHOLD_MS;
      const now = Date.now();
      const updatedDevices: SyncDevice[] = rawDevices.map((d: any) => {
        const deviceId = d.deviceId || d.sessionId || '';
        const lastSeen = d.lastSeenAt || d.lastHeartbeatAt || d.registeredAt || new Date().toISOString();
        // Determine online/offline from heartbeat recency, explicit status, or relay state
        const isOnline = d.status === 'online' ||
          d.online === true ||
          d.state === 'paired' ||
          d.state === 'waiting' ||
          (now - new Date(lastSeen).getTime() <= offlineThreshold);

        // IMPORTANT: don't synthesize a fake `deviceName` like
        // `Device ${prefix}` when the upstream is missing one. The
        // frontend's Connected-Devices filter keys off whether
        // `deviceName` is a real hostname to distinguish Crewly OSS
        // installations (which always set it) from Portal browser
        // sessions (which can't — browsers don't have a hostname).
        // A synthesized placeholder defeats that filter and surfaces
        // Portal sessions as fake "Device 85b41885" rows. The device
        // card UI has its own display-time fallback for missing names.
        return {
          deviceId,
          deviceName: d.deviceName || d.name || undefined,
          status: isOnline ? 'online' as const : 'offline' as const,
          lastHeartbeatAt: lastSeen,
          isLocal: deviceId === this.config!.deviceId,
          version: d.version,
          capabilities: d.capabilities,
          // Preserve extra fields for the frontend
          ...(d.role && { role: d.role }),
          ...(d.state && { state: d.state }),
          ...(d.registeredAt && { registeredAt: d.registeredAt }),
          ...(d.sessionId && { sessionId: d.sessionId }),
          ...(d.email && { email: d.email }),
          ...(d.teams && { teams: d.teams }),
        } as SyncDevice;
      });

      // Detect online/offline transitions
      const newOnlineIds = new Set(
        updatedDevices.filter((d) => d.status === 'online').map((d) => d.deviceId)
      );

      for (const device of updatedDevices) {
        if (device.status === 'online' && !previousOnlineIds.has(device.deviceId) && !device.isLocal) {
          this.emit('device_online', device);
        }
      }
      for (const prevId of previousOnlineIds) {
        if (!newOnlineIds.has(prevId) && prevId !== this.config.deviceId) {
          const offlineDevice = this.devices.find((d) => d.deviceId === prevId);
          if (offlineDevice) {
            this.emit('device_offline', { ...offlineDevice, status: 'offline' });
          }
        }
      }

      // Deduplicate by deviceId — the Cloud API may return multiple records
      // for the same physical device (e.g., from relay handshake and device
      // heartbeat endpoints). Keep the entry with the most recent heartbeat.
      const deduped = new Map<string, SyncDevice>();
      for (const device of updatedDevices) {
        if (!device.deviceId) {
          // No deviceId — cannot deduplicate, keep as-is with a generated key
          deduped.set(`__no_id_${deduped.size}`, device);
          continue;
        }
        const existing = deduped.get(device.deviceId);
        if (!existing) {
          deduped.set(device.deviceId, device);
        } else {
          // Keep the one with the more recent heartbeat, or prefer online status
          const existingTime = new Date(existing.lastHeartbeatAt).getTime();
          const newTime = new Date(device.lastHeartbeatAt).getTime();
          if (newTime > existingTime || (device.status === 'online' && existing.status !== 'online')) {
            deduped.set(device.deviceId, device);
          }
        }
      }

      this.devices = Array.from(deduped.values());
      this.devicePollFailures = 0;
      NetworkStatusService.getInstance().recordSuccess('cloud-sync');
      this.emit('devices_updated', this.getDevices());
    } catch (error) {
      this.devicePollFailures++;
      NetworkStatusService.getInstance().recordFailure('cloud-sync', error);
      this.logger.warn('Device poll failed', {
        error: error instanceof Error ? error.message : String(error),
        failures: this.devicePollFailures,
      });
      this.checkErrorThreshold();
    }
  }

  // -------------------------------------------------------------------------
  // Internal: Message Polling
  // -------------------------------------------------------------------------

  /**
   * Poll the Cloud server for pending messages addressed to this device.
   * Emits 'message' event for each received message, then acknowledges.
   *
   * The Cloud Sync message poll endpoint uses `deviceId` query param.
   * Cloud returns messages as: `{ id, from, fromDeviceName, type, payload, encrypted, sentAt }`.
   */
  async pollMessages(): Promise<number> {
    if (!this.config || this.state === 'error') return 0;

    try {
      // Cloud Relay queue/poll requires the queueId assigned during queue registration.
      // If we haven't registered yet, skip polling.
      const pollQueueId = this.queueId || this.config.deviceId;
      if (!this.queueId) {
        // Not yet registered — skip silently (registration is async)
        return 0;
      }
      // Long-poll: ask the relay to hold the connection until a message lands
      // (or its deadline) so we pick up Portal chat_requests near-instantly.
      // The relay falls back to an immediate empty return if it's older; the
      // poll loop auto-degrades to the fixed interval in that case.
      const longPollMs = CLOUD_SYNC_CONSTANTS.MESSAGE_LONGPOLL_WAIT_MS;
      const waitQuery = longPollMs > 0 ? `&wait=${longPollMs}` : '';
      // Acknowledge what the last poll brought on this one: one call fewer for every message handled.
      const riding = this.relayAcksInPoll ? this.owedAcks.slice(0, CLOUD_SYNC_CONSTANTS.MAX_ACKS_PER_POLL) : [];
      const ackQuery = riding.length > 0 ? `&ack=${riding.map(encodeURIComponent).join(',')}` : '';
      const url = `${this.config.cloudUrl}${CLOUD_SYNC_CONSTANTS.ENDPOINTS.MESSAGES_POLL}?queueId=${encodeURIComponent(pollQueueId)}${waitQuery}${ackQuery}`;

      // The request timeout MUST exceed the long-poll hold so we don't abort
      // the held connection before the relay returns it.
      const timeoutMs = longPollMs > 0
        ? CLOUD_SYNC_CONSTANTS.MESSAGE_LONGPOLL_TIMEOUT_MS
        : CLOUD_SYNC_CONSTANTS.REQUEST_TIMEOUT_MS;
      const response = await fetch(url, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        // On 401/403, attempt token refresh before counting as failure
        if (response.status === 401 || response.status === 403) {
          const refreshed = await this.handleAuthError(response.status);
          if (refreshed) {
            this.logger.info('Message poll will retry with refreshed token on next cycle');
            return 0;
          }
        }
        throw new Error(`Message poll failed: ${response.status}`);
      }

      const data = await response.json() as { success?: boolean; messages?: any[]; data?: any[]; ackInPoll?: boolean };

      const takesAcks = data.ackInPoll === true;
      if (riding.length > 0) {
        this.owedAcks = this.owedAcks.filter((id) => !riding.includes(id));
        // Answered by a relay node that does not take them on a poll (one not
        // updated yet): they go in a call of their own, as before.
        if (!takesAcks) await this.ackMessages(riding);
      }
      this.relayAcksInPoll = takesAcks;

      // Support both { messages: [...] } and { data: [...] } response formats
      const rawMessages = data.messages || data.data;

      if (!rawMessages || rawMessages.length === 0) {
        this.messagePollFailures = 0;
        // The usual outcome of a poll: an answer, so the network is up.
        NetworkStatusService.getInstance().recordSuccess('cloud-sync');
        this.markContact();
        return 0;
      }

      // Normalize Cloud Relay message format to IncomingMessage shape.
      // Cloud returns: { id, fromDeviceId, payload (string), createdAt }.
      // The payload may be a JSON string wrapping { type, data, encrypted, fromDeviceName }
      // (sent by our sendMessage), or a raw string from legacy senders.
      const messageIds: string[] = [];
      for (const raw of rawMessages) {
        let msgType: MessageType = 'relay';
        let msgPayload: unknown = raw.payload;
        let msgEncrypted = false;
        let msgFromDeviceName = '';
        // A wrapper the relay marked as sent by ANOTHER account (see
        // FOREIGN_ACCOUNT_ENVELOPE_KEY). Read only from the top level of the
        // wrapper, never from `data`.
        let fromAnotherAccount = false;
        let msgSigned: unknown;

        // Try to unwrap our wrapped payload format
        try {
          const parsed = typeof raw.payload === 'string' ? JSON.parse(raw.payload) : raw.payload;
          if (parsed && typeof parsed === 'object' && 'type' in parsed && 'data' in parsed) {
            msgType = parsed.type || 'relay';
            msgPayload = parsed.data;
            msgEncrypted = parsed.encrypted ?? false;
            msgFromDeviceName = parsed.fromDeviceName || '';
            msgSigned = parsed.signed;
            fromAnotherAccount = Object.prototype.hasOwnProperty.call(parsed, CLOUD_SYNC_CONSTANTS.FOREIGN_ACCOUNT_ENVELOPE_KEY);
          }
        } catch {
          // Not JSON or not our format — use raw payload as-is
        }

        const msgId: string = raw.id;

        // Dedup: skip messages we already processed (guards against ack failure re-delivery)
        if (this.processedMessageIds.has(msgId)) {
          this.logger.debug('Skipping already-processed message', { messageId: msgId });
          messageIds.push(msgId); // Still ack so Cloud removes it
          continue;
        }

        // Every handler of 'message' treats the sender as this account's
        // owner, so a message from another account is acked and dropped.
        if (fromAnotherAccount) {
          this.logger.warn('Dropped a relay message sent by another account', { messageId: msgId, type: msgType });
          messageIds.push(msgId);
          this.processedMessageIds.add(msgId);
          continue;
        }

        const verdict = this.signatureGate.check(msgType, msgSigned);
        if (verdict.action === 'drop') {
          messageIds.push(msgId);
          this.processedMessageIds.add(msgId);
          continue;
        }
        if (verdict.action === 'use') {
          msgPayload = verdict.data;
          // A signed request names the portal to answer; nothing outer is trusted.
          if (verdict.replyTo) msgFromDeviceName = verdict.replyTo;
        }

        const msg: IncomingMessage = {
          id: msgId,
          from: verdict.action === 'use' && verdict.replyTo ? '' : raw.fromDeviceId || raw.from || '',
          fromDeviceName: msgFromDeviceName,
          type: msgType,
          payload: msgPayload,
          encrypted: msgEncrypted,
          sentAt: raw.createdAt || raw.sentAt || new Date().toISOString(),
        };
        this.emit('message', msg);
        messageIds.push(msg.id);

        // Track processed ID for dedup
        this.processedMessageIds.add(msgId);
        if (this.processedMessageIds.size > CloudSyncService.MAX_DEDUP_IDS) {
          // Prune oldest half (Set preserves insertion order)
          const iter = this.processedMessageIds.values();
          const pruneCount = Math.floor(CloudSyncService.MAX_DEDUP_IDS / 2);
          for (let i = 0; i < pruneCount; i++) {
            const val = iter.next().value;
            if (val !== undefined) this.processedMessageIds.delete(val);
          }
        }
      }

      // Acknowledge processed messages: on the next poll when the relay takes
      // them there (it follows within MESSAGE_LONGPOLL_GAP_MS), else now.
      if (this.relayAcksInPoll) this.owedAcks.push(...messageIds);
      else await this.ackMessages(messageIds);

      this.messagePollFailures = 0;
      // Any answer from Cloud ends an offline episode, so the breaker never
      // stays tripped while the polls already succeed.
      NetworkStatusService.getInstance().recordSuccess('cloud-sync');
      this.markContact();
      this.logger.debug('Polled and processed messages', { count: rawMessages.length });
      return rawMessages.length;
    } catch (error) {
      this.messagePollFailures++;
      // The fastest Cloud caller (every few seconds): with it the breaker trips
      // within seconds of a DNS outage instead of waiting for the recovery loop.
      NetworkStatusService.getInstance().recordFailure('cloud-sync', error);
      this.logger.warn('Message poll failed', {
        error: error instanceof Error ? error.message : String(error),
        failures: this.messagePollFailures,
      });
      this.checkErrorThreshold();
      // Signal an error to the loop via a sentinel so it backs off to the
      // fixed interval rather than re-opening immediately.
      return -1;
    }
  }

  /**
   * One iteration of the self-rescheduling message-poll loop. Runs a
   * (possibly long-held) {@link pollMessages}, then schedules the next cycle
   * with a gap chosen from the outcome:
   *
   *  - **error** (`count < 0`) → back off to {@link CLOUD_SYNC_CONSTANTS.MESSAGE_POLL_INTERVAL_MS}.
   *  - **long-poll disabled** → fixed interval (legacy cadence).
   *  - **message received** (`count > 0`) → re-open right away to drain more.
   *  - **held then empty** (elapsed ≥ half the wait) → short gap; this is the
   *    normal continuous long-poll.
   *  - **empty too fast** (elapsed < half the wait) → the relay likely ignores
   *    `wait=`; degrade to the fixed interval so we don't hot-loop against an
   *    un-upgraded relay.
   *
   * Re-entrancy is guarded so a delayed timer can never overlap an in-flight
   * cycle. No-op once stopped.
   */
  private async runMessagePollCycle(): Promise<void> {
    if (this.state === 'stopped' || this.messagePollRunning) return;
    this.messagePollRunning = true;
    const longPollMs = CLOUD_SYNC_CONSTANTS.MESSAGE_LONGPOLL_WAIT_MS;
    const startedAt = Date.now();
    let count = 0;
    try {
      count = await this.pollMessages();
    } catch {
      // pollMessages handles its own errors and returns -1; this guards any
      // unexpected throw so the loop always reschedules.
      count = -1;
    } finally {
      this.messagePollRunning = false;
      this.lastMessagePollAt = Date.now();
    }

    // `stop()` may have run during the await — re-read the (widened) state.
    if ((this.state as CloudSyncState) === 'stopped' || !this.config) return;

    let gap: number;
    if (count < 0 || longPollMs <= 0) {
      gap = CLOUD_SYNC_CONSTANTS.MESSAGE_POLL_INTERVAL_MS;
    } else {
      const heldLongEnough = Date.now() - startedAt >= longPollMs / 2;
      gap = count > 0 || heldLongEnough
        ? CLOUD_SYNC_CONSTANTS.MESSAGE_LONGPOLL_GAP_MS
        : CLOUD_SYNC_CONSTANTS.MESSAGE_POLL_INTERVAL_MS;
    }
    this.scheduleNextMessagePoll(gap);
  }

  /**
   * Restart the message-poll loop if it has stopped completing cycles.
   *
   * 2026-09-23: the loop went silent for ~50 minutes while heartbeats and
   * queue re-registration carried on, so Cloud kept pushing Slack events
   * into this machine's relay queue and nothing picked them up — agents
   * "didn't reply". A cycle ends within the long-poll timeout; one that
   * hasn't in {@link CLOUD_SYNC_CONSTANTS.MESSAGE_POLL_STALL_MS} is stuck
   * (a hung request or a lost timer), so start a fresh loop.
   *
   * @returns True when the loop was restarted
   */
  checkMessagePollAlive(now: number = Date.now()): boolean {
    if (this.state !== 'syncing' || !this.config || this.lastMessagePollAt === 0) return false;
    const idleMs = now - this.lastMessagePollAt;
    if (idleMs < CLOUD_SYNC_CONSTANTS.MESSAGE_POLL_STALL_MS) return false;
    this.logger.warn('Message poll loop stalled — restarting it', {
      idleMs,
      inFlight: this.messagePollRunning,
    });
    if (this.messagePollTimer) {
      clearTimeout(this.messagePollTimer);
      this.messagePollTimer = null;
    }
    this.messagePollRunning = false;
    this.lastMessagePollAt = now;
    this.scheduleNextMessagePoll(0);
    return true;
  }

  /**
   * Schedule the next message-poll cycle. Stores the (unref'd) timer handle so
   * `stop()` can cancel a pending cycle. No-op once stopped.
   *
   * @param delayMs - Delay before the next {@link runMessagePollCycle}
   */
  private scheduleNextMessagePoll(delayMs: number): void {
    if (this.state === 'stopped') return;
    this.messagePollTimer = setTimeout(() => {
      void this.runMessagePollCycle();
    }, delayMs);
    if (this.messagePollTimer.unref) this.messagePollTimer.unref();
  }

  /**
   * Send the acknowledgements still owed in a call of their own, for when no
   * poll is coming to carry them. Does not wait for the answer.
   */
  private flushOwedAcks(): void {
    if (this.owedAcks.length === 0) return;
    const ids = this.owedAcks;
    this.owedAcks = [];
    void this.ackMessages(ids);
  }

  /**
   * Acknowledge processed messages so Cloud can remove them from the queue.
   * Uses `queueId` in body to identify the target message queue (fallback
   * when JWT has no deviceId claim).
   *
   * @param messageIds - Array of message IDs to acknowledge
   */
  private async ackMessages(messageIds: string[]): Promise<void> {
    if (!this.config || messageIds.length === 0) return;

    try {
      const url = `${this.config.cloudUrl}${CLOUD_SYNC_CONSTANTS.ENDPOINTS.MESSAGES_ACK}`;

      await fetch(url, {
        method: 'POST',
        headers: this.authHeaders(),
        body: JSON.stringify({
          queueId: this.queueId || this.config.deviceId,
          messageIds,
        }),
        signal: AbortSignal.timeout(CLOUD_SYNC_CONSTANTS.REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      this.logger.warn('Message ACK failed (non-fatal)', {
        error: error instanceof Error ? error.message : String(error),
        messageIds,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Internal: Error Handling
  // -------------------------------------------------------------------------

  /**
   * Check if any failure counter has exceeded the threshold.
   * If so, transition to error state and schedule a recovery attempt.
   */
  private checkErrorThreshold(): void {
    if (this.state === 'error') return; // Already in error state, don't log repeatedly
    const max = CLOUD_SYNC_CONSTANTS.MAX_CONSECUTIVE_FAILURES;
    if (
      this.heartbeatFailures >= max ||
      this.devicePollFailures >= max ||
      this.messagePollFailures >= max
    ) {
      this.logger.error('Cloud Sync entering error state after repeated failures — scheduling recovery', {
        heartbeatFailures: this.heartbeatFailures,
        devicePollFailures: this.devicePollFailures,
        messagePollFailures: this.messagePollFailures,
      });
      this.state = 'error';
      this.scheduleErrorRecovery();
    }
  }

  /**
   * Schedule periodic recovery attempts when in error state.
   *
   * Tries a single heartbeat every ERROR_RECOVERY_INTERVAL_MS (60s by default).
   * If the heartbeat succeeds, resets all failure counters and resumes normal
   * polling. After MAX_ERROR_RECOVERY_ATTEMPTS consecutive auth failures (401/403),
   * transitions to 'auth_expired' terminal state and emits 'auth_expired'.
   */
  private scheduleErrorRecovery(): void {
    if (this.errorRecoveryTimer) return; // Already scheduled

    this.errorRecoveryAttempts = 0;
    const recoveryInterval = CLOUD_SYNC_CONSTANTS.ERROR_RECOVERY_INTERVAL_MS ?? 60_000;
    const maxAttempts = CLOUD_SYNC_CONSTANTS.MAX_ERROR_RECOVERY_ATTEMPTS ?? 5;

    this.errorRecoveryTimer = setInterval(async () => {
      if (this.state !== 'error' || !this.config) {
        if (this.errorRecoveryTimer) {
          clearInterval(this.errorRecoveryTimer);
          this.errorRecoveryTimer = null;
        }
        return;
      }

      this.errorRecoveryAttempts++;
      this.logger.info('Attempting Cloud Sync error recovery...', {
        attempt: this.errorRecoveryAttempts,
        maxAttempts,
      });

      try {
        const url = `${this.config.cloudUrl}${CLOUD_SYNC_CONSTANTS.ENDPOINTS.HEARTBEAT}`;
        const teams = await gatherTeamSummaries();

        const payload: HeartbeatPayload = {
          deviceId: this.relayDeviceId(),
          deviceName: this.config.deviceName,
          status: 'online',
          version: this.version,
          capabilities: ['orchestrator', 'agent-runner'],
          teams,
          timestamp: new Date().toISOString(),
        };

        const response = await fetch(url, {
          method: 'POST',
          headers: this.authHeaders(),
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(CLOUD_SYNC_CONSTANTS.REQUEST_TIMEOUT_MS),
        });

        if (response.ok) {
          NetworkStatusService.getInstance().recordSuccess('cloud-sync');
          this.logger.info('Cloud Sync recovery succeeded — resuming normal polling');
          this.heartbeatFailures = 0;
          this.devicePollFailures = 0;
          this.messagePollFailures = 0;
          this.errorRecoveryAttempts = 0;
          this.state = 'syncing';
          this.markContact();

          if (this.errorRecoveryTimer) {
            clearInterval(this.errorRecoveryTimer);
            this.errorRecoveryTimer = null;
          }

          this.pollDevices().catch(() => {});
        } else if (response.status === 401 || response.status === 403) {
          const refreshed = await this.handleAuthError(response.status);
          if (refreshed) {
            this.logger.info('Token refreshed during recovery — will retry next cycle');
            this.errorRecoveryAttempts--;
          } else if (this.refreshFailedTransiently) {
            this.logger.warn('Token refresh could not reach Cloud during recovery — not counted, will retry next cycle', {
              status: response.status,
            });
            this.errorRecoveryAttempts--;
          } else if (this.errorRecoveryAttempts >= maxAttempts) {
            this.enterAuthExpiredState();
          } else {
            this.logger.warn('Recovery heartbeat auth failed, will retry', {
              status: response.status,
              attempt: this.errorRecoveryAttempts,
              remaining: maxAttempts - this.errorRecoveryAttempts,
            });
          }
        } else {
          this.logger.warn('Recovery heartbeat failed, will retry', { status: response.status });
        }
      } catch (error) {
        // `fetch failed` carries the real code (ENOTFOUND, …) on `cause`; the
        // breaker reads it and, once offline, this line drops to debug.
        const net = NetworkStatusService.getInstance();
        net.recordFailure('cloud-sync', error);
        const detail = {
          error: error instanceof Error ? error.message : String(error),
          ...(net.isOffline() ? { offlineMinutes: net.offlineMinutes() } : {}),
        };
        if (net.shouldLog('cloud-sync')) {
          this.logger.warn('Recovery attempt failed, will retry', detail);
        } else {
          this.logger.debug('Recovery attempt failed, will retry (repeat while offline)', detail);
        }
      }
    }, recoveryInterval);

    if (this.errorRecoveryTimer.unref) this.errorRecoveryTimer.unref();
  }

  /**
   * Transition to the terminal auth_expired state.
   * Clears all timers and emits 'auth_expired' for frontend notification.
   */
  private enterAuthExpiredState(): void {
    this.logger.error(
      'Cloud Sync authentication permanently failed — user must re-login',
      { attempts: this.errorRecoveryAttempts },
    );

    if (this.errorRecoveryTimer) { clearInterval(this.errorRecoveryTimer); this.errorRecoveryTimer = null; }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.devicePollTimer) { clearInterval(this.devicePollTimer); this.devicePollTimer = null; }
    if (this.messagePollTimer) { clearTimeout(this.messagePollTimer); this.messagePollTimer = null; }
    if (this.registerTimer) { clearInterval(this.registerTimer); this.registerTimer = null; }

    this.state = 'auth_expired';
    this.emit('auth_expired');
  }

  /** Guard to prevent concurrent token refresh attempts */
  private tokenRefreshInProgress = false;
  /**
   * True when the latest handleAuthError() failed only because Cloud could
   * not be reached for the refresh. Such a failure must not count toward
   * the "user must re-login" limit (incident 2026-11-13: a network outage
   * ended in auth_expired with a refresh token valid for 29 more days).
   */
  private refreshFailedTransiently = false;

  /**
   * Check if an HTTP status code indicates an authentication failure (401/403).
   * If so, attempt to refresh the token via CloudClientService.
   * On success, updates this service's config with the new token.
   *
   * @param status - HTTP status code from a Cloud API response
   * @returns true if the token was refreshed successfully
   */
  private async handleAuthError(status: number): Promise<boolean> {
    if (status !== 401 && status !== 403) return false;
    if (this.tokenRefreshInProgress) return false;

    this.tokenRefreshInProgress = true;
    this.refreshFailedTransiently = false;
    try {
      const { CloudClientService } = await import('./cloud-client.service.js');
      const client = CloudClientService.getInstance();

      const refreshed = await client.tryRefreshToken();
      if (refreshed) {
        const newToken = client.getToken();
        if (newToken && this.config) {
          this.config = { ...this.config, token: newToken };
          this.logger.info('CloudSyncService token refreshed after auth error');
        }
        return true;
      }

      // Cloud could not be asked (network down, timeout, 5xx): the login is
      // not judged, and the client is already retrying with backoff. Only a
      // refresh Cloud refused marks the login as rejected.
      if (typeof client.wasLastRefreshFailureTransient === 'function' && client.wasLastRefreshFailureTransient()) {
        this.refreshFailedTransiently = true;
        this.logger.warn('CloudSyncService token refresh could not reach Cloud — will retry, login not affected', { status });
        return false;
      }

      this.logger.warn('CloudSyncService token refresh failed — API returned auth error', { status });
      this.authRejected = true;
      return false;
    } catch (err) {
      this.logger.warn('CloudSyncService token refresh attempt threw', {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      this.tokenRefreshInProgress = false;
    }
  }

  // -------------------------------------------------------------------------
  // Internal: Helpers
  // -------------------------------------------------------------------------

  /**
   * Build authorization headers for Cloud API requests.
   *
   * @returns Headers with Bearer token and Content-Type
   */
  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config?.token ?? ''}`,
      'Content-Type': 'application/json',
    };
  }
}
