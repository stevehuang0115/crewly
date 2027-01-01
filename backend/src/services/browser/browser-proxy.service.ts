/**
 * Browser Proxy Service
 *
 * Connects to the Cloud Relay as an 'agent' and provides addressed messaging
 * to browser instances. Any Crewly agent can call browser tools through this
 * service without needing relay pairing.
 *
 * Architecture:
 *   Agent → /api/browser/* → BrowserProxyService → Cloud Relay → Extension
 *   Extension → Cloud Relay → BrowserProxyService → HTTP response → Agent
 *
 * @module services/browser/browser-proxy.service
 */

import { brand } from '../../../../config/brand.js';
import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { NetworkStatusService } from '../core/network-status.service.js';
import type { BrowserCommandResponse } from './browser-bridge.service.js';
import { BROWSER_BRIDGE_CONSTANTS, BROWSER_PROXY_CONSTANTS } from '../../constants.js';
import { getRegisteredBridge, registerProxyAccessor } from './browser-services.registry.js';
import { chooseBrowser, type BrowserPinStore } from './browser-target.js';
import { getBrowserLive, isLivePayload } from './browser-live.service.js';
import { handleBrowserStreamEvent } from './browser-stream-events.js';
import { getBrowserSessions } from './browser-session.service.js';

/** Minimal info about a connected browser instance. */
export interface BrowserInstanceInfo {
  /** Persistent UUID of the extension install */
  instanceId: string;
  /** User-set friendly name */
  instanceName: string;
  /** Relay session ID */
  sessionId: string;
  /** ISO timestamp of last activity (heartbeat, command, or event) */
  lastSeenAt: string;
  /**
   * Optional stable identifier of the physical device the extension runs on.
   * Used to dedup re-install events that produce a fresh `instanceId` UUID
   * for the same underlying browser. Backward compatible: if absent on either
   * side of a comparison, dedup is skipped — older ext builds that do not
   * emit this field continue to behave exactly as before.
   *
   * Spec: `.crewly/specs/browser-ext-stale-status-fix-2026-04-30.md`.
   */
  deviceFingerprint?: string;
  /**
   * Optional observability tag from the relay registry: the device the
   * BROWSER (extension) registered from. Surfaced in /api/browser/status so
   * the UI can render "drivable from device X". Observability only — never a
   * routing input (DEVICE-OBSERVABILITY-NOT-ROUTING invariant).
   */
  deviceId?: string;
}

/** Pending command waiting for a relay response. */
interface PendingProxyCommand {
  /** Resolve the promise with the response */
  resolve: (value: BrowserCommandResponse) => void;
  /** Reject the promise on timeout/error */
  reject: (reason: Error) => void;
  /** Timeout timer handle */
  timer: ReturnType<typeof setTimeout>;
  /** Browser instance the command was addressed to */
  instanceId?: string;
  /** Tool the command runs, for error messages */
  tool?: string;
}

/** Connection state of the proxy to the cloud relay. */
export type ProxyConnectionState = 'disconnected' | 'connecting' | 'connected';

/** Default relay WebSocket URL. */
const DEFAULT_RELAY_URL = 'wss://api.crewlyai.com/relay';

/**
 * Decode the `sub` (account id) claim from a JWT WITHOUT verifying the
 * signature — used only to derive a stable load-balancer stickiness key
 * (`?rk=`), never for any auth decision. Stable across token refreshes
 * (the `sub` doesn't change when the token rotates), which is exactly what
 * the sticky-by-account routing needs.
 *
 * @param token - a JWT (relay-signed access token), or null
 * @returns the `sub` string, or null if absent/unparseable
 */
export function decodeJwtSub(token: string | null): string | null {
  if (!token) return null;
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const json = Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const sub = (JSON.parse(json) as { sub?: unknown }).sub;
    return typeof sub === 'string' && sub.length > 0 ? sub : null;
  } catch {
    return null;
  }
}

/** Heartbeat interval to keep the relay connection alive (ms). */
const HEARTBEAT_INTERVAL_MS = 25_000;

/** Reconnect delay after disconnection (ms). */
const RECONNECT_DELAY_MS = 5_000;

/** Maximum reconnect delay for exponential backoff (ms). */
const MAX_RECONNECT_DELAY_MS = 60_000;

/** Delay before retrying reconnect when no auth token is available (ms). */
const NO_TOKEN_RETRY_DELAY_MS = 30_000;

/**
 * Function type for resolving fresh auth tokens.
 * Used to fetch updated JWT from CloudClientService on reconnect.
 *
 * @returns Fresh JWT token string, or null if unavailable
 */
export type TokenResolver = () => string | null;

/**
 * BrowserProxyService connects to the Cloud Relay and routes browser commands
 * to specific extension instances using addressed messaging (relay_to).
 *
 * Singleton — one relay connection per backend instance.
 */
export class BrowserProxyService {
  private static instance: BrowserProxyService | null = null;
  private readonly logger: ComponentLogger;

  /** WebSocket connection to cloud relay */
  private ws: WebSocket | null = null;
  /** Current relay session ID (assigned after registration) */
  private sessionId: string | null = null;
  /** Connection state */
  private state: ProxyConnectionState = 'disconnected';
  /** Map of commandId → pending command awaiting response */
  private pendingCommands: Map<string, PendingProxyCommand> = new Map();
  /** Known browser instances from relay browser_list + browser_event */
  private instances: Map<string, BrowserInstanceInfo> = new Map();
  /** Command counter for unique IDs */
  private commandCounter = 0;
  /** Heartbeat interval timer */
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** Reconnect timer */
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Heartbeat tick counter. Resets on each `startHeartbeat()` call (i.e. on
   * fresh registration). Used to fire a defensive `list_browsers` re-issue
   * every {@link BROWSER_PROXY_CONSTANTS.LIST_REFRESH_EVERY_N_HEARTBEATS}
   * ticks so the local `instances` Map stays bounded against the 5-min
   * sweep purge even when the cloud relay drops `browser_event:updated`
   * pushes (observed during 2026-04-30 SteamFun customer demo).
   */
  private heartbeatTickCounter = 0;
  /**
   * Wall-clock TTL sweep timer. Runs every {@link BROWSER_PROXY_CONSTANTS.SWEEP_INTERVAL_MS}
   * and purges any `BrowserInstanceInfo` whose `lastSeenAt` exceeds
   * {@link BROWSER_PROXY_CONSTANTS.STALE_PURGE_THRESHOLD_MS}. Independent of
   * the heartbeat — guards against the relay dropping a `disconnected` event.
   */
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Auth token for relay registration */
  private authToken: string | null = null;
  /** Relay WebSocket URL */
  private relayUrl: string = DEFAULT_RELAY_URL;
  /** Whether auto-reconnect is enabled */
  private autoReconnect = true;
  /** Guard flag to prevent double handleDisconnect calls */
  private disconnecting = false;
  /** Consecutive reconnect attempt counter (for exponential backoff) */
  private reconnectAttempts = 0;
  /** Callback to resolve a fresh token on reconnect (avoids stale JWT) */
  private tokenResolver: TokenResolver | null = null;
  /**
   * Stable device identity tag attached to register frames for OBSERVABILITY
   * only (so the relay/UI can render "drivable from: macbookpro.lan"). Never
   * used for routing — DEVICE-OBSERVABILITY-NOT-ROUTING invariant. Loaded
   * lazily from DeviceIdentityService on first connect; falls back to a
   * synthesized id if identity lookup fails.
   */
  private deviceId: string | null = null;
  /** Remembered browser choices (per agent, plus a machine default). */
  private pinStore: BrowserPinStore | null = null;
  /**
   * Heartbeat-ack watchdog timer. Armed when a `heartbeat` is sent and cleared
   * when the matching `heartbeat_ack` arrives. If it fires (no ack within
   * {@link BROWSER_PROXY_CONSTANTS.HEARTBEAT_ACK_DEADLINE_MS}) the relay socket
   * is treated as dead/half-open and the proxy reconnects proactively rather
   * than riding the socket until the relay's 180s 4002 eviction. LIVENESS
   * invariant — see the long-term browser-relay fix design.
   */
  private heartbeatAckTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Event bus for browser-instance lifecycle. Subscribers (currently the
   * BrowserRelayAdapter) listen here for `instance_connected` and
   * `instance_disconnected` so they can mirror the proxy's instances Map
   * without re-implementing the relay listener.
   *
   * Why this exists (2026-05-23): the adapter previously listened to
   * CloudSyncService device events to learn about extensions, but Sync
   * only tracks orchestrators — never browser-role devices. As a result
   * BrowserBridge.getStatus() reported `relayDeviceId: null` even when the
   * proxy was actively talking to a paired extension, and agent dispatch
   * via the bridge silently failed. Routing through this emitter lets the
   * adapter learn from the proxy's direct relay channel (the canonical
   * source of truth for browser presence) instead of from Sync.
   *
   * Events:
   *   - `instance_connected({ instanceId, instanceName, sessionId? })`
   *   - `instance_disconnected({ instanceId, instanceName? })`
   *
   * Both events fire from `handleBrowserEvent` and from `handleBrowserList`
   * diff (in case the relay drops a `browser_event` push and only resends
   * the full list).
   */
  public readonly events = new EventEmitter();

  private constructor() {
    this.logger = LoggerService.getInstance().createComponentLogger('BrowserProxy');
    // Avoid noisy `MaxListenersExceededWarning` under aggressive reconnect /
    // adapter rebind cycles. Realistic subscriber count is 1–2 (adapter +
    // possible future telemetry); 20 is comfortable headroom.
    this.events.setMaxListeners(20);
  }

  /**
   * Get the singleton instance.
   *
   * @returns BrowserProxyService instance
   */
  static getInstance(): BrowserProxyService {
    if (!BrowserProxyService.instance) {
      BrowserProxyService.instance = new BrowserProxyService();
      // Let the bridge reach this singleton without importing this module
      // (that would be a cycle) and without `require()` (which throws in the
      // ESM build). See browser-services.registry.ts.
      registerProxyAccessor(() => BrowserProxyService.getInstance());
    }
    return BrowserProxyService.instance;
  }

  /**
   * Reset singleton instance (for testing).
   */
  static resetInstance(): void {
    BrowserProxyService.instance = null;
  }

  /**
   * Register a token resolver function that provides fresh JWTs on reconnect.
   * This avoids reconnect loops caused by stale expired tokens.
   *
   * Typically called once during server startup with:
   *   `proxy.setTokenResolver(() => CloudClientService.getInstance().getToken())`
   *
   * @param resolver - Function returning a fresh JWT or null
   */
  setTokenResolver(resolver: TokenResolver): void {
    this.tokenResolver = resolver;
  }

  /**
   * Build the relay register frame for role 'agent'.
   *
   * Attaches the stable {@link deviceId} for observability (so the relay and
   * UI can show which device a backend is reachable from) and a `pairingCode`
   * derived from the deviceId rather than a throwaway `Date.now()` value, so
   * the same backend presents a consistent identity across re-registers.
   *
   * @returns The register message object to send to the relay
   */
  private buildRegisterFrame(): Record<string, unknown> {
    const pairingCode = this.deviceId
      ? `backend-proxy-${this.deviceId}`
      : `backend-proxy-${Date.now()}`;
    return {
      type: 'register',
      role: 'agent',
      pairingCode,
      token: this.authToken,
      // Never consulted for routing to a BROWSER (the relay scopes those by
      // userId; see DEVICE-OBSERVABILITY-NOT-ROUTING). It is how the owner's
      // portal addresses this machine on the live browser channel
      // (`relay_peer`, same account only).
      ...(this.deviceId ? { deviceId: this.deviceId } : {}),
    };
  }

  /**
   * Lazily resolve and cache the stable device id from DeviceIdentityService.
   * Best-effort: on failure leaves {@link deviceId} null and register frames
   * simply omit the observability tag (backward compatible).
   */
  private async ensureDeviceId(): Promise<void> {
    if (this.deviceId) return;
    try {
      const { DeviceIdentityService } = await import('../cloud/device-identity.service.js');
      this.deviceId = await DeviceIdentityService.getInstance().getDeviceId();
    } catch (err) {
      this.logger.debug('Could not resolve deviceId for relay register (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Called externally when the auth token has been refreshed (e.g., by CloudClientService).
   * Updates the stored token so the next heartbeat/reconnect uses the fresh one.
   *
   * Behavior depends on current state:
   * - **connected**: re-registers with the relay using the new token immediately
   *   to prevent the relay from closing the connection due to an expired token.
   * - **disconnected** (with autoReconnect): triggers a reconnect using the fresh
   *   token. This handles the case where handleDisconnect gave up because no
   *   valid token was available at the time of disconnection.
   * - **connecting**: does nothing extra — the ongoing connection attempt will
   *   pick up the new token.
   *
   * @param newToken - Fresh JWT auth token
   */
  updateToken(newToken: string): void {
    const oldToken = this.authToken;
    this.authToken = newToken;

    if (oldToken === newToken) return;

    this.logger.info('Auth token updated', { state: this.state });

    // If currently connected, force a re-register so the relay accepts the new JWT.
    // The relay should respond with a new 'registered' message without dropping
    // the existing session, but if it does close, handleDisconnect will auto-reconnect.
    if (this.state === 'connected' && this.ws?.readyState === WebSocket.OPEN) {
      this.sendRaw(this.buildRegisterFrame());
      return;
    }

    // If disconnected and auto-reconnect is enabled but no reconnect is pending,
    // use the fresh token to reconnect now. This covers the scenario where
    // handleDisconnect stopped retrying because the token was stale/null.
    if (this.state === 'disconnected' && this.autoReconnect && !this.reconnectTimer) {
      this.logger.info('Triggering reconnect with fresh token after disconnect');
      this.reconnectAttempts = 0; // Reset backoff since we have a fresh token
      this.connect(this.authToken);
    }
  }

  /**
   * Connect to the cloud relay WebSocket server.
   *
   * Registers as role 'agent' with a pairing code matching the backend identity.
   * After connection, requests the browser instance list and subscribes to events.
   *
   * @param token - JWT auth token for relay registration
   * @param relayUrl - Optional relay URL override
   */
  /**
   * Append the account-stickiness key (`?rk=<userId>`) to the relay URL.
   *
   * The cloud relay runs as 2+ nodes behind an nginx `hash $arg_rk consistent`
   * upstream. browserRegistry is per-process in-memory (no cross-node sharing),
   * so a backend agent and its account's browser MUST land on the SAME node to
   * pair. We pin by account: derive the userId from the relay JWT's `sub` claim
   * (stable across token refreshes — unlike the rotating token itself) and pass
   * it as `?rk=`. The Chrome extension passes the SAME key, so both pin to one
   * node. If the token can't be decoded, we omit `rk` (nginx hashes empty → all
   * keyless clients co-locate, still consistent). The `ws` lib strips the query
   * before matching path '/relay', so this is transparent to the relay server.
   *
   * @param baseUrl - the relay wss URL (e.g. wss://api.crewlyai.com/relay)
   * @param token - the relay-signed JWT whose `sub` is the account id
   * @returns the URL with `?rk=<sub>` appended when derivable, else baseUrl
   */
  private buildStickyRelayUrl(baseUrl: string, token: string | null): string {
    const rk = decodeJwtSub(token);
    if (!rk) return baseUrl;
    const sep = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${sep}rk=${encodeURIComponent(rk)}`;
  }

  connect(token: string, relayUrl?: string): void {
    if (this.state !== 'disconnected') {
      this.logger.warn('Already connected or connecting to relay');
      return;
    }

    this.authToken = token;
    if (relayUrl) this.relayUrl = relayUrl;
    this.state = 'connecting';
    this.autoReconnect = true;
    this.disconnecting = false;

    this.logger.info('Connecting to cloud relay for browser proxy', {
      url: this.relayUrl,
      attempt: this.reconnectAttempts,
    });

    // Close stale WS reference if any (prevents leaked event listeners)
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }

    this.ws = new WebSocket(this.buildStickyRelayUrl(this.relayUrl, this.authToken));

    this.ws.on('open', () => {
      NetworkStatusService.getInstance().recordSuccess('relay');
      this.logger.info('Relay WebSocket connected, registering as agent');
      // Register synchronously so liveness/registration is not delayed by the
      // (async) device-identity lookup. The deviceId observability tag is
      // included if already cached; otherwise the frame omits it (backward
      // compatible) and a background ensureDeviceId() primes it so subsequent
      // re-registers (token refresh / reconnect) carry the tag.
      const socket = this.ws;
      const registeredWithDeviceId = this.deviceId !== null;
      this.sendRaw(this.buildRegisterFrame());
      // The live browser channel reaches this backend by its deviceId
      // (`relay_peer`). A first registration sent before the id was known
      // would leave the portal unable to find this machine until the next
      // token refresh, so register again on the same socket once it is.
      void this.ensureDeviceId().then(() => {
        if (!registeredWithDeviceId && this.deviceId && this.ws === socket && socket?.readyState === WebSocket.OPEN) {
          this.sendRaw(this.buildRegisterFrame());
        }
      });
    });

    this.ws.on('message', (data: Buffer | string) => {
      this.handleMessage(typeof data === 'string' ? data : data.toString('utf8'));
    });

    this.ws.on('close', (code: number, reason: Buffer) => {
      this.logger.info('Relay WebSocket closed', { code, reason: reason.toString() });
      this.handleDisconnect(code);
    });

    this.ws.on('error', (err: Error) => {
      // A DNS/route failure here is the earliest sign the machine is offline
      // (the relay reconnects every minute). Report it, and once the breaker
      // has tripped keep one line per 10 minutes instead of one per retry.
      const net = NetworkStatusService.getInstance();
      net.recordFailure('relay', err);
      if (net.shouldLog('relay')) {
        this.logger.error('Relay WebSocket error', {
          error: err.message,
          ...(net.isOffline() ? { offlineMinutes: net.offlineMinutes() } : {}),
        });
      } else {
        this.logger.debug('Relay WebSocket error (repeat while offline)', { error: err.message });
      }
      // Don't call handleDisconnect here — 'close' event always fires after 'error'
      // and handleDisconnect is called from the close handler.
    });
  }

  /**
   * Disconnect from the cloud relay.
   */
  disconnect(): void {
    this.autoReconnect = false;
    this.reconnectAttempts = 0;
    this.cleanup();
  }

  /**
   * Check if the proxy is connected to the relay and has browser instances available.
   *
   * @returns True if connected and at least one browser instance is known
   */
  isAvailable(): boolean {
    return this.state === 'connected' && this.instances.size > 0;
  }

  /**
   * Check if the proxy has a live relay connection (even if no browsers registered yet).
   *
   * @returns True if WebSocket to relay is connected
   */
  isConnected(): boolean {
    return this.state === 'connected';
  }

  /**
   * Get the current connection state.
   *
   * @returns Connection state string
   */
  getState(): ProxyConnectionState {
    return this.state;
  }

  /**
   * Get the list of known browser instances.
   *
   * @returns Array of browser instance info
   */
  getInstances(): BrowserInstanceInfo[] {
    return Array.from(this.instances.values());
  }

  /**
   * Get this backend's stable device id, when resolved.
   *
   * Observability only — surfaced in /api/browser/status so the UI can show
   * which device a browser is "drivable from". Never a routing input.
   *
   * @returns The device id, or null if not yet resolved
   */
  getDeviceId(): string | null {
    return this.deviceId;
  }

  /**
   * Get the session id the relay assigned this backend, when registered.
   *
   * Observability only — logged with each browser dispatch so a relay
   * re-registration can be lined up against the commands around it.
   *
   * @returns The relay session id, or null while not registered
   */
  getSessionId(): string | null {
    return this.sessionId;
  }

  /**
   * Send a browser command to a specific instance (or the only connected one).
   *
   * Routes via relay_to addressed messaging. The command is forwarded by the
   * relay server to the matching browser extension, which executes the tool
   * and returns the response via relay_response.
   *
   * @param tool - Tool name (e.g. 'navigate', 'screenshot', 'getTabs')
   * @param params - Tool parameters
   * @param instance - Target instance name or ID (optional if only 1 connected)
   * @param timeoutMs - Command timeout in milliseconds
   * @param agentName - Agent name for extension banner display
   * @param agentSession - Owning agent session (per-tab binding lookup)
   * @param agentGoal - What the agent is trying to accomplish (banner display)
   * @returns Response from the Chrome Extension
   * @throws Error if no instances available, target not found, or timeout
   */
  async sendCommand(
    tool: string,
    params?: Record<string, unknown>,
    instance?: string,
    timeoutMs: number = BROWSER_BRIDGE_CONSTANTS.COMMAND_TIMEOUT_MS,
    agentName?: string,
    agentSession?: string,
    agentGoal?: string,
  ): Promise<BrowserCommandResponse> {
    if (this.state !== 'connected' || !this.ws) {
      throw new Error('Browser proxy not connected to relay');
    }

    // The agent's bound tab decides the browser: a tab id only means
    // something in the Chrome that opened it.
    // Lazy import to avoid a circular dep at module-load time.
    const binding = agentSession
      ? (await import('./browser-bridge.service.js')).BrowserBridgeService.getInstance().getBinding(agentSession)
      : undefined;
    // Owner input and the live view name a bound tab but no agent: they
    // follow that tab's browser too, when exactly one binding holds it.
    const tabOwner = !binding && !instance ? this.browserHoldingTab((params as { tabId?: unknown } | undefined)?.tabId) : undefined;
    const targetInstance = this.targetFor(instance ?? tabOwner, agentSession, binding?.instanceId);

    // Issue #384 — inject the bound tabId when the call names none, so the
    // extension never falls back to the owner's focused tab. Explicit
    // tabId still wins.
    let resolvedParams = params ?? {};
    if (binding && typeof (resolvedParams as { tabId?: unknown }).tabId !== 'number') {
      resolvedParams = { ...resolvedParams, tabId: binding.tabId };
      this.logger.debug('Injected bound tabId on proxy path (#384)', {
        agentSession,
        tabId: binding.tabId,
        tool,
      });
    }

    const id = `proxy-${++this.commandCounter}-${Date.now()}`;
    // The extension records this as the owner of tabs we bind, and refuses
    // another backend's commands on them (extension >= 0.4.20). Resolved at
    // relay registration; read synchronously so sending stays synchronous.
    if (!this.deviceId) void this.ensureDeviceId();
    const payload = JSON.stringify({
      id,
      tool,
      params: resolvedParams,
      agentName,
      ...(this.deviceId ? { clientId: this.deviceId } : {}),
      agentGoal,
    });

    return new Promise<BrowserCommandResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(id);
        reject(new Error(`Browser command '${tool}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingCommands.set(id, { resolve, reject, timer, instanceId: targetInstance.instanceId, tool });

      this.sendRaw({
        type: 'relay_to',
        // By id: several browsers can share a name, and the relay would
        // deliver to whichever of them registered first.
        targetInstance: targetInstance.instanceId,
        payload,
        // Echoed by the relay on BROWSER_NOT_FOUND / BROWSER_UNAVAILABLE, so
        // this command fails at once instead of waiting out its timeout.
        ref: id,
      });

      this.logger.debug('Command sent via relay_to', {
        id,
        tool,
        target: targetInstance.instanceName,
      });
    });
  }

  /**
   * Fail commands still waiting on an instance that just disconnected, instead
   * of leaving the caller to wait out the full timeout. The relay closes the
   * extension's socket (1009) when a result frame exceeds its 1 MiB limit, so a
   * screenshot that never answers is nearly always this; say so.
   *
   * @param instanceId - The instance that disconnected
   */
  private failPendingForInstance(instanceId: string): void {
    for (const [id, pending] of this.pendingCommands) {
      if (pending.instanceId !== instanceId) continue;
      clearTimeout(pending.timer);
      this.pendingCommands.delete(id);
      const tool = pending.tool ?? 'command';
      const imageTool = /screenshot/i.test(tool);
      pending.reject(
        new Error(
          imageTool
            ? brand`Browser extension disconnected while capturing '${tool}': the result was probably too large for the relay's 1 MiB frame limit. Update the Crewly Chrome extension to 0.4.24 or newer and retry.`
            : `Browser extension disconnected while running '${tool}'. Retry once it reconnects.`,
        ),
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Private methods
  // ---------------------------------------------------------------------------

  /**
   * Choose the browser a command goes to (see `browser-target.ts` for the
   * rules). An agent caller is never given a guess when several browsers
   * are connected.
   *
   * @param explicit - Browser the call named (name, id or id prefix)
   * @param agentSession - The calling agent, if any
   * @param boundInstanceId - Browser holding the agent's bound tab, if any
   * @returns The chosen browser
   * @throws BrowserTargetError when none fits or the choice must not be guessed
   */
  targetFor(explicit?: string, agentSession?: string, boundInstanceId?: string): BrowserInstanceInfo {
    const pin = this.pinStore?.pinFor(agentSession);
    return chooseBrowser({
      instances: this.getInstances(),
      ...(explicit ? { explicit } : {}),
      ...(boundInstanceId ? { boundInstanceId } : {}),
      ...(pin ? { pinnedInstanceId: pin.instanceId } : {}),
      requireChoice: Boolean(agentSession),
    });
  }

  /**
   * The browser whose bound tab has this id, when exactly one connected
   * browser does (tab ids are only unique inside one Chrome).
   *
   * @param tabId - Tab id from the command's params
   * @returns That browser's id, or undefined
   */
  private browserHoldingTab(tabId: unknown): string | undefined {
    if (typeof tabId !== 'number') return undefined;
    const holders = new Set<string>();
    for (const b of getRegisteredBridge()?.listBindings() ?? []) {
      if (b.tabId === tabId && b.instanceId && this.instances.has(b.instanceId)) holders.add(b.instanceId);
    }
    return holders.size === 1 ? [...holders][0] : undefined;
  }

  /**
   * Install the store of remembered browser choices.
   *
   * @param store - The pin store
   */
  setPinStore(store: BrowserPinStore): void {
    this.pinStore = store;
  }

  /**
   * The store of remembered browser choices, when wired.
   *
   * @returns The pin store, or null
   */
  getPinStore(): BrowserPinStore | null {
    return this.pinStore;
  }

  /**
   * Handle incoming WebSocket message from the relay.
   *
   * @param raw - Raw JSON string
   */
  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      this.logger.warn('Non-JSON relay message ignored');
      return;
    }

    const type = msg.type as string;

    switch (type) {
      case 'registered':
        this.sessionId = msg.sessionId as string;
        this.state = 'connected';
        this.reconnectAttempts = 0; // Reset backoff on successful registration
        this.startHeartbeat();
        this.startSweepTimer();
        this.logger.info('Registered with relay', { sessionId: this.sessionId });
        // Request browser instance list
        this.sendRaw({ type: 'list_browsers' });
        break;

      case 'browser_list':
        this.handleBrowserList(msg.instances as BrowserInstanceInfo[]);
        break;

      case 'browser_event':
        this.handleBrowserEvent(msg as Record<string, unknown>);
        break;

      case 'relay': {
        // Response from a browser instance — update lastSeenAt
        const senderSessionId = msg.senderSessionId as string | undefined;
        if (senderSessionId) {
          for (const inst of this.instances.values()) {
            if (inst.sessionId === senderSessionId) {
              inst.lastSeenAt = new Date().toISOString();
              break;
            }
          }
        }
        const payload = msg.payload as string;
        this.handleRelayPayload(payload, senderSessionId);
        break;
      }

      case 'heartbeat_ack':
        // Heartbeat acknowledged — connection is healthy. Clear the watchdog
        // so it does not fire a false reconnect. (LIVENESS invariant.)
        this.clearHeartbeatAckWatchdog();
        break;

      case 'error':
        this.handleRelayError(msg);
        break;

      default:
        this.logger.debug('Unhandled relay message', { type });
    }
  }

  /**
   * Handle relay error messages. AUTH_FAILED errors trigger an immediate
   * token refresh attempt before the relay closes the connection.
   *
   * @param msg - Error message from relay
   */
  private handleRelayError(msg: Record<string, unknown>): void {
    const code = msg.code as string;
    const message = msg.message as string;

    this.logger.warn('Relay error', { code, message });

    if (code === 'AUTH_FAILED') {
      // Token is expired/invalid OR the user's plan claim is stale (for
      // example, admin just upgraded the account from free → pro but the
      // in-memory JWT still carries plan:"free"). Try fast path first
      // (cached resolver), then fall back to an active refresh which
      // exchanges the refresh token against /api/cloud/refresh so the
      // new access + relay tokens carry the latest plan from MongoDB.
      const freshToken = this.tokenResolver?.();
      if (freshToken && freshToken !== this.authToken) {
        this.authToken = freshToken;
        this.logger.info('Fetched fresh token after AUTH_FAILED, will use on next reconnect');
        return;
      }

      // No cached fresh token — actively refresh. The tokenRefreshCallbacks
      // in CloudClientService will push the new relay/access token back to
      // this proxy via updateToken() once the refresh completes, so the next
      // reconnect attempt uses the post-plan-change token.
      this.logger.info('No cached fresh token; triggering active refresh after AUTH_FAILED');
      import('../cloud/cloud-client.service.js')
        .then(({ CloudClientService }) => CloudClientService.getInstance().tryRefreshToken())
        .then((ok) => {
          this.logger.info('Active refresh after AUTH_FAILED complete', { refreshed: ok });
        })
        .catch((err) => {
          this.logger.warn('Active refresh after AUTH_FAILED threw', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    } else if (code === 'BROWSER_NOT_FOUND' || code === 'BROWSER_UNAVAILABLE') {
      this.logger.warn('Browser not reachable via relay', { code });
      // The relay names the command it could not deliver (`ref`); without
      // this the caller sat through the whole command timeout for an answer
      // that was never coming.
      const ref = typeof msg.ref === 'string' ? msg.ref : undefined;
      const pending = ref ? this.pendingCommands.get(ref) : undefined;
      if (ref && pending) {
        clearTimeout(pending.timer);
        this.pendingCommands.delete(ref);
        pending.reject(new Error(`Browser command '${pending.tool}' could not be delivered: ${message || code}`));
      }
    }
  }

  /**
   * Handle browser_list message from relay.
   *
   * Behavior:
   * 1. Clear and rebuild the local instance Map from the relay snapshot.
   *    `deviceFingerprint`, when present on incoming entries, is preserved
   *    via the spread so the dedup pass below can use it.
   * 2. Group entries by `deviceFingerprint`. For each group with more than
   *    one entry (relay snapshot contains a ghost row alongside the live
   *    row, e.g. extension was reinstalled and the relay still caches the
   *    previous session), invoke `dedupByFingerprint` with the freshest
   *    entry in the group — the freshest "wins" and older rows are removed.
   *
   * @param instances - Array of browser instance info from relay
   */
  private handleBrowserList(instances: BrowserInstanceInfo[]): void {
    const now = new Date().toISOString();
    // Capture the prior snapshot so we can compute connect/disconnect deltas
    // for the event emitter — needed because relay sometimes resends the full
    // list instead of (or in addition to) browser_event push messages, and
    // subscribers like BrowserRelayAdapter need to see those transitions.
    const previousIds = new Set(this.instances.keys());
    const previousInfo = new Map(this.instances);
    this.instances.clear();
    for (const inst of instances) {
      this.instances.set(inst.instanceId, {
        ...inst,
        lastSeenAt: inst.lastSeenAt || now,
      });
    }

    // Emit add/remove transitions so the BrowserRelayAdapter (and any future
    // subscribers) can mirror the proxy's view without re-implementing the
    // relay listener. Same source of truth, single channel.
    for (const inst of this.instances.values()) {
      if (!previousIds.has(inst.instanceId)) {
        this.events.emit('instance_connected', {
          instanceId: inst.instanceId,
          instanceName: inst.instanceName,
          sessionId: inst.sessionId,
        });
      }
    }
    for (const oldId of previousIds) {
      if (!this.instances.has(oldId)) {
        const prev = previousInfo.get(oldId);
        this.events.emit('instance_disconnected', {
          instanceId: oldId,
          instanceName: prev?.instanceName,
        });
      }
    }

    // Dedup pass: for each fingerprint group with >1 entries, keep the
    // freshest by lastSeenAt and let dedupByFingerprint delete the rest.
    const fingerprintGroups = new Map<string, BrowserInstanceInfo[]>();
    for (const inst of this.instances.values()) {
      const fp = inst.deviceFingerprint;
      if (typeof fp !== 'string' || fp.length === 0) continue;
      const group = fingerprintGroups.get(fp);
      if (group) {
        group.push(inst);
      } else {
        fingerprintGroups.set(fp, [inst]);
      }
    }
    for (const group of fingerprintGroups.values()) {
      if (group.length < 2) continue;
      let freshest = group[0];
      let freshestTs = Date.parse(freshest.lastSeenAt);
      if (!Number.isFinite(freshestTs)) freshestTs = 0;
      for (let i = 1; i < group.length; i++) {
        const ts = Date.parse(group[i].lastSeenAt);
        const tsNum = Number.isFinite(ts) ? ts : 0;
        // `>=` (not `>`) so that ties resolve to the later-inserted entry,
        // matching Map iteration order semantics callers may rely on.
        if (tsNum >= freshestTs) {
          freshestTs = tsNum;
          freshest = group[i];
        }
      }
      this.dedupByFingerprint(freshest);
    }

    this.logger.info('Browser instances updated', {
      count: this.instances.size,
      names: instances.map((i) => i.instanceName),
    });
  }

  /**
   * Lazily reach BrowserBridgeService, which owns the per-agent tab bindings.
   *
   * The bridge reaches this proxy the same way (see its
   * `tryGetProxyInstance`), so a static import in either direction would be a
   * cycle. Both sides go through the registry instead of `require()`: the
   * shipped backend is ESM, where a bare `require` throws, and the old
   * try/catch turned that into a silent null.
   *
   * @returns The bridge singleton, or null when the bridge has not been
   *   initialised in this process (tests that stub the module, or an install
   *   that never started the bridge)
   */
  private resolveBridge(): {
    handleTabInventory: (
      tabs: Array<{ tabId: number; crewlyOwned?: boolean }>,
      instanceId?: string,
    ) => { orphans: number[] };
    handleTabRemoved: (tabId: number) => void;
  } | null {
    return getRegisteredBridge();
  }

  /**
   * Handle browser_event (connected/disconnected/updated) from relay.
   *
   * On `connected`, propagates the optional `deviceFingerprint` from the
   * relay payload onto the new entry, then runs `dedupByFingerprint` so
   * an older entry with the same fingerprint (e.g. previous install of
   * the extension on this device) is collapsed in favor of the new one.
   *
   * @param msg - Event message
   */
  private handleBrowserEvent(msg: Record<string, unknown>): void {
    const event = msg.event as string;
    const instanceId = msg.instanceId as string;
    const instanceName = msg.instanceName as string;
    const rawFingerprint = msg.deviceFingerprint;
    const deviceFingerprint =
      typeof rawFingerprint === 'string' && rawFingerprint.length > 0
        ? rawFingerprint
        : undefined;
    const rawDeviceId = msg.deviceId;
    const deviceId =
      typeof rawDeviceId === 'string' && rawDeviceId.length > 0 ? rawDeviceId : undefined;

    const now = new Date().toISOString();

    switch (event) {
      case 'connected': {
        const isNew = !this.instances.has(instanceId);
        const incoming: BrowserInstanceInfo = {
          instanceId,
          instanceName,
          sessionId: '', // Will be populated by next list_browsers
          lastSeenAt: now,
          deviceFingerprint,
          deviceId,
        };
        this.instances.set(instanceId, incoming);
        this.dedupByFingerprint(incoming);
        this.logger.info('Browser instance connected', {
          instanceId,
          instanceName,
          hasFingerprint: deviceFingerprint !== undefined,
        });
        if (isNew) {
          this.events.emit('instance_connected', {
            instanceId,
            instanceName,
            sessionId: '',
          });
        }
        // Refresh full list to get sessionId
        this.sendRaw({ type: 'list_browsers' });
        break;
      }

      case 'disconnected': {
        const existed = this.instances.delete(instanceId);
        this.logger.info('Browser instance disconnected', { instanceId, instanceName });
        this.failPendingForInstance(instanceId);
        if (existed) {
          this.events.emit('instance_disconnected', { instanceId, instanceName });
        }
        break;
      }

      case 'updated': {
        // Update name and lastSeenAt
        const existing = this.instances.get(instanceId);
        if (existing) {
          existing.instanceName = instanceName;
          existing.lastSeenAt = now;
        }
        break;
      }

      // The Extension pushes tabInventory / tabRemoved so the bridge can keep
      // its per-agent tab bindings honest. On a direct LAN socket the bridge
      // receives those frames itself; over the relay they arrive here, re-wrapped
      // as browser_event, and this is the only path to the bridge. Until these
      // cases existed the relay path silently never reconciled: a binding whose
      // tab the user closed lived on until the next command failed against it.
      case 'tab_inventory': {
        const bridge = this.resolveBridge();
        if (!bridge) break;
        const rawTabs = Array.isArray(msg.tabs) ? (msg.tabs as unknown[]) : [];
        const tabs = rawTabs.filter(
          (t): t is { tabId: number; crewlyOwned?: boolean } =>
            typeof t === 'object' && t !== null && typeof (t as { tabId?: unknown }).tabId === 'number',
        );
        const { orphans } = bridge.handleTabInventory(tabs, instanceId);
        // Same sweep the bridge performs on the direct path, addressed to the
        // browser that reported the inventory. Best-effort: a failure only means
        // the tab lingers, and the user can close it.
        for (const tabId of orphans) {
          this.sendCommand('unbindTab', { tabId }, instanceId).catch((err: unknown) => {
            this.logger.warn('Failed to send orphan unbindTab via relay', {
              instanceId,
              tabId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        break;
      }

      case 'tab_removed': {
        const bridge = this.resolveBridge();
        if (!bridge) break;
        if (typeof msg.tabId === 'number') bridge.handleTabRemoved(msg.tabId);
        break;
      }
    }
  }

  /**
   * Handle a relay payload: a command response or a screencast event from a
   * browser instance, or a live-channel message from the owner's portal.
   *
   * @param payload - JSON string
   * @param senderSessionId - Relay session that sent it, when the relay said
   */
  private handleRelayPayload(payload: string, senderSessionId?: string): void {
    let response: BrowserCommandResponse;
    try {
      response = JSON.parse(payload) as BrowserCommandResponse;
    } catch {
      this.logger.warn('Failed to parse relay payload as command response');
      return;
    }

    if (isLivePayload(response)) {
      if (senderSessionId) getBrowserLive().handle(senderSessionId, response);
      return;
    }
    if (handleBrowserStreamEvent(response)) return;

    if (!response.id) return;

    const pending = this.pendingCommands.get(response.id);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingCommands.delete(response.id);
      // Tell the caller which browser answered, so a binding can be tied to it.
      pending.resolve(pending.instanceId ? { ...response, instanceId: pending.instanceId } : response);
      this.logger.debug('Command response received', {
        id: response.id,
        success: response.success,
      });
    }
  }

  /**
   * Send a payload to one relay session — a live viewer of the browser view.
   *
   * @param sessionId - The viewer's relay session id
   * @param payload - JSON string
   * @returns False when the relay connection is not open
   */
  sendToSession(sessionId: string, payload: string): boolean {
    if (this.state !== 'connected' || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.sendRaw({ type: 'relay_response', senderSessionId: sessionId, payload });
    return true;
  }

  /**
   * Send a raw JSON message to the relay WebSocket.
   *
   * @param msg - Message object to serialize and send
   */
  private sendRaw(msg: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  /**
   * Start heartbeat interval to keep relay connection alive.
   *
   * Beyond the basic relay keepalive, every Nth tick (controlled by
   * {@link BROWSER_PROXY_CONSTANTS.LIST_REFRESH_EVERY_N_HEARTBEATS}) we
   * re-issue `list_browsers` so the local `instances` Map is refreshed
   * even if the cloud relay drops `browser_event:updated` pushes. This
   * is a defensive sync against a real bug observed during the 2026-04-30
   * SteamFun customer demo where ext registrations were correctly synced
   * on initial connect but `lastSeenAt` was never refreshed by ongoing
   * heartbeats — leading to the 5-min sweep purging live ext entries and
   * surfacing 503 NO_BROWSER_CLIENT to callers.
   *
   * Resets the tick counter so a re-`start` (e.g. after reconnect) does
   * not accidentally fire the refresh on the very first tick post-reset.
   */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTickCounter = 0;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws?.readyState !== WebSocket.OPEN) {
        // WS not open but heartbeat still running — stop and trigger reconnect.
        this.logger.warn('Heartbeat firing but WS not open, triggering disconnect');
        this.stopHeartbeat();
        this.handleDisconnect();
        return;
      }

      this.sendRaw({ type: 'heartbeat' });
      // Arm the ack watchdog: the relay must reply with heartbeat_ack within
      // HEARTBEAT_ACK_DEADLINE_MS or we treat the socket as half-open and
      // reconnect proactively (instead of riding it until the relay's 180s
      // 4002 eviction, which produced the observed ~3min churn loop).
      this.armHeartbeatAckWatchdog();
      this.heartbeatTickCounter += 1;

      if (
        this.heartbeatTickCounter % BROWSER_PROXY_CONSTANTS.LIST_REFRESH_EVERY_N_HEARTBEATS
        === 0
      ) {
        // Defensive resync — refresh the local instances Map from the relay
        // snapshot. Idempotent on the relay side and on `handleBrowserList`
        // (which clears + rebuilds the Map). Logged at debug to avoid noise.
        this.logger.debug('Re-issuing list_browsers (periodic resync)', {
          tick: this.heartbeatTickCounter,
        });
        this.sendRaw({ type: 'list_browsers' });
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  /**
   * Stop heartbeat interval and disarm the ack watchdog.
   */
  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearHeartbeatAckWatchdog();
  }

  /**
   * Arm the heartbeat-ack watchdog if it is not already armed.
   *
   * Crucially, this does NOT reset an already-running watchdog: the deadline
   * is anchored to the FIRST un-acked heartbeat. If it reset on every
   * heartbeat send, a half-open socket (where sends silently succeed into the
   * void) would keep pushing the deadline forward and the watchdog would never
   * fire — re-opening the exact half-open-socket churn this guards against.
   * A received `heartbeat_ack` clears the watchdog, after which the next
   * heartbeat re-arms it fresh.
   */
  private armHeartbeatAckWatchdog(): void {
    if (this.heartbeatAckTimer) return;
    this.heartbeatAckTimer = setTimeout(() => {
      this.heartbeatAckTimer = null;
      this.logger.warn(
        'No heartbeat_ack within deadline — relay socket presumed half-open, reconnecting',
        { deadlineMs: BROWSER_PROXY_CONSTANTS.HEARTBEAT_ACK_DEADLINE_MS },
      );
      this.stopHeartbeat();
      this.handleDisconnect();
    }, BROWSER_PROXY_CONSTANTS.HEARTBEAT_ACK_DEADLINE_MS);
    if (this.heartbeatAckTimer.unref) this.heartbeatAckTimer.unref();
  }

  /**
   * Clear the heartbeat-ack watchdog timer if armed. Safe to call when no
   * timer is running (null guard).
   */
  private clearHeartbeatAckWatchdog(): void {
    if (this.heartbeatAckTimer) {
      clearTimeout(this.heartbeatAckTimer);
      this.heartbeatAckTimer = null;
    }
  }

  /**
   * Start the wall-clock TTL sweep timer.
   *
   * Independent of the heartbeat. Every
   * {@link BROWSER_PROXY_CONSTANTS.SWEEP_INTERVAL_MS} (default 60s) it walks
   * `this.instances` and deletes any entry whose `lastSeenAt` is older than
   * {@link BROWSER_PROXY_CONSTANTS.STALE_PURGE_THRESHOLD_MS} (default 5 min).
   *
   * Why: the relay is supposed to push a `browser_event:disconnected` when
   * an extension drops, but in practice that event is occasionally lost
   * (network blip, ext crash without graceful close). Without a sweep, the
   * `instances` Map accumulates phantom entries that the Cloud Portal then
   * renders as "Online" even though their `lastSeenAt` is hours stale.
   *
   * Idempotent: calls `stopSweepTimer()` first to avoid stacking intervals
   * on an already-running proxy (e.g. on reconnect).
   */
  private startSweepTimer(): void {
    this.stopSweepTimer();
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const [instanceId, info] of this.instances) {
        const lastSeenMs = Date.parse(info.lastSeenAt);
        if (!Number.isFinite(lastSeenMs)) {
          // Bad timestamp — treat as stale to drain garbage rather than keep
          // a row we cannot reason about.
          this.instances.delete(instanceId);
          this.events.emit('instance_disconnected', {
            instanceId,
            instanceName: info.instanceName,
          });
          this.logger.info('Purged browser instance with unparseable lastSeenAt', {
            instanceId,
            instanceName: info.instanceName,
            lastSeenAt: info.lastSeenAt,
          });
          continue;
        }
        if (now - lastSeenMs > BROWSER_PROXY_CONSTANTS.STALE_PURGE_THRESHOLD_MS) {
          this.instances.delete(instanceId);
          this.events.emit('instance_disconnected', {
            instanceId,
            instanceName: info.instanceName,
          });
          this.logger.info('Purged stale browser instance', {
            instanceId,
            instanceName: info.instanceName,
            lastSeenAt: info.lastSeenAt,
          });
        }
      }
    }, BROWSER_PROXY_CONSTANTS.SWEEP_INTERVAL_MS);
  }

  /**
   * Stop the wall-clock TTL sweep timer. Safe to call when no timer is
   * running (no-op via the null guard).
   */
  private stopSweepTimer(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * Collapse older entries in `this.instances` that share a `deviceFingerprint`
   * with the incoming entry.
   *
   * Use case: a user reinstalls / updates the Chrome extension. The fresh
   * install generates a new `instanceId` UUID and registers via the relay.
   * Without dedup, the Cloud Portal would show two rows for the same
   * physical browser — the new live one and the old phantom one — until
   * the TTL sweep eventually purges the old row 5 min later.
   *
   * Backward compatible: if `incoming.deviceFingerprint` is falsy or empty,
   * this is a no-op. Older ext builds that do not yet emit `deviceFingerprint`
   * therefore continue to behave exactly as before — the TTL sweep alone
   * still cleans them up over the 5-min threshold.
   *
   * @param incoming - Entry that was just registered/refreshed
   */
  private dedupByFingerprint(incoming: BrowserInstanceInfo): void {
    const fp = incoming.deviceFingerprint;
    if (typeof fp !== 'string' || fp.length === 0) return;

    for (const [otherId, other] of this.instances) {
      if (otherId === incoming.instanceId) continue;
      if (other.deviceFingerprint === fp) {
        this.instances.delete(otherId);
        this.logger.info('Deduped older instance by fingerprint', {
          keptInstanceId: incoming.instanceId,
          removedInstanceId: otherId,
          deviceFingerprint: fp,
        });
      }
    }
  }

  /**
   * Handle disconnection — clean up and optionally reconnect with backoff.
   *
   * Protected against double-invocation (e.g. error + close events) via
   * the `disconnecting` guard flag.
   *
   * @param closeCode - WebSocket close code (if available)
   */
  private handleDisconnect(closeCode?: number): void {
    // Guard against double-invocation from error + close events
    if (this.disconnecting) return;
    this.disconnecting = true;

    const previousState = this.state;
    this.state = 'disconnected';
    this.sessionId = null;
    // Screencasts started over this connection send their frames to a relay
    // session that no longer exists; they are started again after reconnect.
    getBrowserSessions().resetStreams();
    this.stopHeartbeat();
    this.stopSweepTimer();

    // Clean up old WebSocket reference
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        if (this.ws.readyState !== WebSocket.CLOSED && this.ws.readyState !== WebSocket.CLOSING) {
          this.ws.close();
        }
      } catch {
        // Ignore
      }
      this.ws = null;
    }

    // Reject all pending commands
    for (const [id, pending] of this.pendingCommands) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Relay connection lost'));
      this.pendingCommands.delete(id);
    }

    // Auto-reconnect with exponential backoff
    if (this.autoReconnect) {
      // Resolve a fresh token — either from the resolver or the stored one
      let token = this.tokenResolver?.() ?? this.authToken;

      // If AUTH_FAILED (4003), the stored token is stale — only reconnect if we got a fresh one
      if (closeCode === 4003 && token === this.authToken) {
        // Token hasn't been refreshed — resolver returned same stale token.
        // Still attempt reconnect (CloudClient's proactive refresh may succeed soon).
        this.logger.warn('AUTH_FAILED but no fresh token available yet, will retry with backoff');
      }

      if (token) {
        this.authToken = token;
        this.reconnectAttempts++;

        // Exponential backoff: 5s, 10s, 20s, 40s, capped at 60s
        const delay = Math.min(
          RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempts - 1),
          MAX_RECONNECT_DELAY_MS,
        );

        this.logger.info('Scheduling reconnect', {
          attempt: this.reconnectAttempts,
          delayMs: delay,
          previousState,
          closeCode,
        });

        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.disconnecting = false;

          // Resolve token again right before connecting (may have been refreshed during backoff)
          const latestToken = this.tokenResolver?.() ?? this.authToken;
          if (latestToken) {
            this.authToken = latestToken;
          }

          this.connect(this.authToken!);
        }, delay);
      } else {
        // No token available right now. Schedule a single delayed retry.
        // If updateToken() receives a fresh token before this timer fires,
        // the timer will pick it up via this.authToken (already updated).
        // If updateToken() arrives after this timer fires with still-null token,
        // it will trigger connect() directly via the !this.reconnectTimer path.
        this.logger.warn('No auth token available for reconnect — will retry in 30s or when token arrives');
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.disconnecting = false;

          const latestToken = this.tokenResolver?.() ?? this.authToken;
          if (latestToken) {
            this.authToken = latestToken;
            this.reconnectAttempts = 0;
            this.connect(this.authToken);
          } else {
            this.logger.warn('Still no auth token after delayed retry — staying disconnected until token refresh');
          }
        }, NO_TOKEN_RETRY_DELAY_MS);
        this.disconnecting = false;
      }
    } else {
      this.disconnecting = false;
    }
  }

  /**
   * Full cleanup — close WebSocket, stop timers, clear state.
   */
  private cleanup(): void {
    this.stopHeartbeat();
    this.stopSweepTimer();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Reject all pending commands
    for (const [id, pending] of this.pendingCommands) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Browser proxy shutting down'));
    }
    this.pendingCommands.clear();

    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close(1000, 'Proxy shutdown');
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }

    this.state = 'disconnected';
    this.sessionId = null;
    this.instances.clear();
    this.disconnecting = false;
    this.reconnectAttempts = 0;
  }
}
