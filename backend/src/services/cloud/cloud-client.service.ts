/**
 * Cloud Client Service
 *
 * Singleton service responsible for all interactions with CrewlyAI Cloud.
 * Handles authentication, premium template fetching, and subscription
 * status synchronization.
 *
 * Premium templates are loaded into memory only — never written to disk
 * to prevent IP leakage.
 *
 * @module services/cloud/cloud-client.service
 */

import { unlink } from 'fs/promises';
import {
  getCloudConfigPath,
  readCloudConfigFile,
  writeCloudConfigFile,
  type PersistedCloudConfig,
} from './cloud-config-file.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import {
  CLOUD_CONSTANTS,
  AUTH_CONSTANTS,
  type CloudTier,
  type CloudConnectionStatus,
} from '../../constants.js';

export type { PersistedCloudConfig };

/**
 * Decode the `exp` (expiry, seconds since epoch) claim from a JWT without
 * verifying its signature. Returns null when the token is malformed or has
 * no `exp`. Used to schedule proactive relay-token refresh before expiry so
 * a continuously-open relay socket never carries an expired token.
 *
 * @param token - JWT string (may be null)
 * @returns The `exp` claim in seconds, or null when unavailable
 */
export function decodeJwtExp(token: string | null): number | null {
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
      exp?: number;
    };
    return typeof payload.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Summary of a premium template returned by the cloud listing endpoint. */
export interface CloudTemplateSummary {
  /** Unique template identifier */
  id: string;
  /** Human-readable template name */
  name: string;
  /** Short description */
  description: string;
  /** Minimum subscription tier required */
  requiredTier: CloudTier;
  /** Category tag (e.g. "dev-team", "marketing") */
  category: string;
}

/** Full detail for a single premium template (in-memory only). */
export interface CloudTemplateDetail {
  /** Unique template identifier */
  id: string;
  /** Human-readable template name */
  name: string;
  /** Full description */
  description: string;
  /** Minimum subscription tier required */
  requiredTier: CloudTier;
  /** Category tag */
  category: string;
  /** Team member role definitions */
  roles: Array<{ role: string; prompt: string }>;
  /** Task orchestration config */
  orchestration: Record<string, unknown>;
}

/** A relay device returned by the Cloud devices API. */
export interface CloudRelayDevice {
  /** Device/session ID */
  sessionId: string;
  /** Device role */
  role: 'orchestrator' | 'agent';
  /** Device state */
  state: 'waiting' | 'paired' | 'disconnected';
  /** Paired peer device ID */
  pairedWith: string | null;
  /** ISO registration timestamp */
  registeredAt: string;
  /** ISO last heartbeat timestamp */
  lastHeartbeatAt: string;
  /** Human-readable device name (legacy field) */
  name?: string;
  /** Human-readable device name returned by Cloud API */
  deviceName?: string;
  /** Unique device identifier */
  deviceId?: string;
}

/** Current cloud connection state exposed by getStatus(). */
export interface CloudStatus {
  /** Whether the client is currently connected */
  connectionStatus: CloudConnectionStatus;
  /** Cloud API base URL (set after connect) */
  cloudUrl: string | null;
  /** Current subscription tier */
  tier: CloudTier;
  /** ISO timestamp of last successful sync */
  lastSyncAt: string | null;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * CloudClientService singleton.
 *
 * Manages the lifecycle of the connection between a local Crewly instance
 * and CrewlyAI Cloud. All cloud API calls are made via native fetch with
 * bearer-token authentication.
 */
export class CloudClientService {
  private static instance: CloudClientService | null = null;
  private readonly logger: ComponentLogger;

  /** Cloud API base URL (e.g. "https://api.crewlyai.com") */
  private cloudUrl: string | null = null;
  /** Bearer token obtained during connect() */
  private token: string | null = null;
  /** Refresh token for auto-renewing expired access tokens */
  private refreshToken: string | null = null;
  /** Current connection status */
  private connectionStatus: CloudConnectionStatus = CLOUD_CONSTANTS.CONNECTION_STATUS.DISCONNECTED;
  /** Subscription tier reported by cloud */
  private tier: CloudTier = CLOUD_CONSTANTS.TIERS.FREE;
  /** Timestamp of the most recent successful cloud API call */
  private lastSyncAt: string | null = null;
  /** Timer for proactive token refresh (fires 5 min before expiry) */
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** The refresh attempt that is running now; concurrent callers share it */
  private refreshInFlight: Promise<boolean> | null = null;
  /** Timer for the next retry after a transient refresh failure */
  private refreshRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Wait before the next retry; doubles up to a cap, reset on success */
  private refreshRetryDelayMs: number = CLOUD_CONSTANTS.REFRESH.RETRY_INITIAL_DELAY_MS;
  /** Why the most recent refresh attempt failed; null when it succeeded or none ran */
  private lastRefreshFailure: RefreshFailureKind | null = null;
  /**
   * Refresh tokens Cloud has retired by rotating them for a successor. Kept in
   * memory only. A caller that still holds one (a stale copy read before the
   * rotation) must never put it back: Cloud rejects it, so every later refresh
   * would fail and the user would have to log in again.
   */
  private retiredRefreshTokens: string[] = [];
  /** Callbacks run after each successful connect (see onConnected). */
  private connectListeners = new Set<() => void | Promise<void>>();
  /** Callbacks invoked when the access token is refreshed */
  private tokenRefreshCallbacks: Array<(newToken: string) => void> = [];
  /**
   * Relay-signed access JWT used by BrowserProxyService to register with the
   * Cloud Relay as role 'agent'. First-class, stored credential — distinct
   * from the access `token` and decoupled from socket lifetime. NEVER the
   * Google/Supabase access token (RELAY-TOKEN-TYPE invariant).
   */
  private relayToken: string | null = null;
  /** Parsed `exp` (seconds) of {@link relayToken}, for proactive refresh. */
  private relayTokenExp: number | null = null;
  /** Timer for proactive relay-token refresh (fires SKEW before exp). */
  private relayRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** Callbacks invoked when the relay token is refreshed (distinct channel). */
  private relayTokenRefreshCallbacks: Array<(newRelayToken: string) => void> = [];

  private constructor() {
    this.logger = LoggerService.getInstance().createComponentLogger('CloudClientService');
  }

  /**
   * Get the singleton instance.
   *
   * @returns CloudClientService instance
   */
  static getInstance(): CloudClientService {
    if (!CloudClientService.instance) {
      CloudClientService.instance = new CloudClientService();
    }
    return CloudClientService.instance;
  }

  /**
   * Reset the singleton (for testing). Cancels the old instance's pending
   * refresh retry so it cannot fire into a later test.
   */
  static resetInstance(): void {
    CloudClientService.instance?.cancelRefreshRetry();
    CloudClientService.instance = null;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Connect to CrewlyAI Cloud by verifying the provided token.
   *
   * Calls the cloud auth endpoint to validate credentials and retrieve
   * the subscription tier. On success the service transitions to
   * "connected" status.
   *
   * @param cloudUrl - Base URL of the CrewlyAI Cloud API
   * @param token - Authentication token (API key or JWT)
   * @returns Object with connection result
   * @throws Error when the auth request fails or token is invalid
   *
   * @example
   * ```ts
   * const client = CloudClientService.getInstance();
   * await client.connect('https://api.crewlyai.com', 'sk-abc123');
   * ```
   */
  async connect(cloudUrl: string, token: string, refreshToken?: string): Promise<{ success: boolean; tier: CloudTier }> {
    this.logger.info('Connecting to CrewlyAI Cloud', { cloudUrl });

    const url = `${cloudUrl}${CLOUD_CONSTANTS.ENDPOINTS.AUTH_TOKEN}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(CLOUD_CONSTANTS.TIMEOUTS.CONNECT),
    });

    if (!response.ok) {
      this.connectionStatus = CLOUD_CONSTANTS.CONNECTION_STATUS.ERROR;
      const errorText = await response.text().catch(() => 'Unknown error');
      this.logger.error('Cloud connection failed', { status: response.status, errorText });
      throw new Error(`Cloud authentication failed: ${response.status} ${errorText}`);
    }

    // crewly-auth /api/cloud/validate returns { success, data: { plan, relayToken, ... } }
    // Also accept legacy { tier } format for forward compatibility
    const data = (await response.json()) as { tier?: string; data?: { plan?: string; relayToken?: string } };
    this.logger.debug('Cloud validate response', { hasData: !!data.data, hasPlan: !!data.data?.plan, hasRelayToken: !!data.data?.relayToken, dataKeys: data.data ? Object.keys(data.data) : [] });
    const resolvedTier = data.data?.plan || data.tier;

    this.cloudUrl = cloudUrl;
    this.token = token;
    this.refreshToken = this.acceptIncomingRefreshToken(refreshToken) || this.refreshToken;
    this.tier = (resolvedTier as CloudTier) || CLOUD_CONSTANTS.TIERS.FREE;
    this.connectionStatus = CLOUD_CONSTANTS.CONNECTION_STATUS.CONNECTED;
    this.lastSyncAt = new Date().toISOString();

    // Use relay token from Cloud validate response for BrowserProxyService.
    // Store it as a first-class credential (not a transient callback arg) so
    // it can be persisted, refreshed proactively, and re-fed on restart.
    if (data.data?.relayToken) {
      this.logger.info('Relay token received from Cloud');
      this.storeRelayToken(data.data.relayToken);
    }

    this.logger.info('Connected to CrewlyAI Cloud', { tier: this.tier, hasRelayToken: !!data.data?.relayToken });

    // Schedule proactive token refresh
    this.scheduleTokenRefresh(token);

    // Persist credentials for auto-reconnect on restart
    this.persistConfig().catch((err) => {
      this.logger.warn('Failed to persist cloud config (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    this.notifyConnected();

    return { success: true, tier: this.tier };
  }

  /**
   * Registers a callback that runs after every successful `connect()` (sign-in
   * or restore). Used to retry work that waited for sign-in, e.g. plugin sidecar
   * publishing. A throwing or rejecting listener is logged and never fails the connect.
   *
   * @param listener - Callback to run after sign-in
   * @returns A function that removes the listener
   */
  onConnected(listener: () => void | Promise<void>): () => void {
    this.connectListeners.add(listener);
    return () => {
      this.connectListeners.delete(listener);
    };
  }

  /** Runs the connect listeners; their failures are logged, not thrown. */
  private notifyConnected(): void {
    for (const listener of this.connectListeners) {
      Promise.resolve()
        .then(() => listener())
        .catch((err) => {
          this.logger.warn('Cloud connect listener failed (non-fatal)', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  }

  /**
   * Remember a refresh token that Cloud has replaced with a successor.
   *
   * @param retired - The refresh token that was just rotated away
   */
  private retireRefreshToken(retired: string | null): void {
    if (!retired || this.retiredRefreshTokens.includes(retired)) return;
    this.retiredRefreshTokens.push(retired);
    if (this.retiredRefreshTokens.length > CLOUD_CONSTANTS.RETIRED_REFRESH_TOKENS_KEPT) this.retiredRefreshTokens.shift();
  }

  /**
   * Decide which refresh token a connect call may store: the one it was given,
   * unless that one was already rotated away in this process. A rotation can
   * therefore never be undone by a stale copy (startup restore, the connect
   * endpoint, the Google auth endpoints).
   *
   * @param incoming - Refresh token the caller passed in (may be undefined)
   * @returns The token to store, or undefined to keep the current one
   */
  private acceptIncomingRefreshToken(incoming?: string | null): string | undefined {
    if (!incoming) return undefined;
    if (this.retiredRefreshTokens.includes(incoming)) {
      this.logger.warn('Ignored a stale Cloud refresh token that was already rotated; keeping the current one');
      return undefined;
    }
    return incoming;
  }

  /**
   * Connect using a locally verified JWT (no remote API call needed).
   *
   * Used when the JWT was issued by this same instance or the JWT secret
   * is shared between OSS and Cloud. Avoids the round-trip to the cloud
   * auth endpoint.
   *
   * @param cloudUrl - Base URL of the CrewlyAI Cloud API
   * @param token - JWT access token (already verified locally)
   * @param tier - Subscription tier extracted from the JWT payload
   * @param refreshToken - Optional refresh token for auto-renewal
   */
  connectLocal(cloudUrl: string, token: string, tier: CloudTier, refreshToken?: string): void {
    this.cloudUrl = cloudUrl;
    this.token = token;
    this.refreshToken = this.acceptIncomingRefreshToken(refreshToken) || this.refreshToken;
    this.tier = tier || CLOUD_CONSTANTS.TIERS.FREE;
    this.connectionStatus = CLOUD_CONSTANTS.CONNECTION_STATUS.CONNECTED;
    this.lastSyncAt = new Date().toISOString();

    this.logger.info('Connected to CrewlyAI Cloud (local verification)', { tier: this.tier });

    // Schedule proactive token refresh
    this.scheduleTokenRefresh(token);

    // Persist credentials for auto-reconnect on restart
    this.persistConfig().catch((err) => {
      this.logger.warn('Failed to persist cloud config (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    // Fetch relay token asynchronously (non-blocking)
    // connectLocal skips Cloud API, but relay token requires Cloud-signed JWT
    this.fetchRelayTokenFromValidate().catch((err) => {
      this.logger.debug('Relay token fetch after connectLocal failed (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    // This is how every restart and every Google sign-in connects: work that
    // waits for a connection (plugin screens to publish again) starts here too.
    this.notifyConnected();
  }

  /**
   * Disconnect from CrewlyAI Cloud.
   *
   * Clears stored credentials and resets the connection state.
   */
  disconnect(): void {
    this.logger.info('Disconnecting from CrewlyAI Cloud');
    this.cloudUrl = null;
    this.token = null;
    this.refreshToken = null;
    this.connectionStatus = CLOUD_CONSTANTS.CONNECTION_STATUS.DISCONNECTED;
    this.tier = CLOUD_CONSTANTS.TIERS.FREE;
    this.lastSyncAt = null;
    this.relayToken = null;
    this.relayTokenExp = null;
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
    this.cancelRefreshRetry();
    this.lastRefreshFailure = null;
    if (this.relayRefreshTimer) { clearTimeout(this.relayRefreshTimer); this.relayRefreshTimer = null; }

    // Remove persisted config
    this.removePersistedConfig().catch((err) => {
      this.logger.warn('Failed to remove persisted cloud config (non-fatal)', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  // -------------------------------------------------------------------------
  // Config Persistence
  // -------------------------------------------------------------------------

  /**
   * Path to the persisted cloud config file. Resolved through CREWLY_HOME so
   * tests (which isolate CREWLY_HOME) can never overwrite the real login.
   */
  static getConfigPath(): string {
    return getCloudConfigPath();
  }

  /**
   * Load persisted cloud config from disk.
   * Returns null if file doesn't exist or is invalid.
   */
  async loadPersistedConfig(): Promise<PersistedCloudConfig | null> {
    try {
      const read = readCloudConfigFile(this.logger);
      if (read.status === 'damaged') {
        this.logger.error('Cloud sign-in data is damaged and could not be repaired; acting as signed out until the owner signs in again', {
          reason: read.reason,
          backup: read.quarantinedTo,
        });
        return null;
      }
      if (read.status === 'ok') {
        const config = read.config;
        // Restore the persisted relay token immediately so BrowserProxy can
        // re-register on restart without waiting for a fresh validate
        // round-trip. fetchRelayTokenFromValidate (kicked off by connectLocal)
        // will refresh it shortly after. Do not broadcast here — connect/
        // connectLocal own the wiring of subscribers; this just primes state.
        if (config.relayToken) {
          this.relayToken = config.relayToken;
          this.relayTokenExp = decodeJwtExp(config.relayToken);
          this.scheduleRelayTokenRefresh();
        }
        return config;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Persist current cloud connection config to disk for auto-reconnect.
   */
  private async persistConfig(): Promise<void> {
    if (!this.cloudUrl || !this.token) return;

    const config: PersistedCloudConfig = {
      cloudUrl: this.cloudUrl,
      token: this.token,
      tier: this.tier,
      connectedAt: new Date().toISOString(),
      ...(this.refreshToken && { refreshToken: this.refreshToken }),
      ...(this.relayToken && { relayToken: this.relayToken }),
    };

    await writeCloudConfigFile(config);
    this.logger.debug('Persisted cloud config to disk');
  }

  /**
   * Remove persisted cloud config from disk (on disconnect).
   */
  private async removePersistedConfig(): Promise<void> {
    try {
      await unlink(CloudClientService.getConfigPath());
      this.logger.debug('Removed persisted cloud config');
    } catch {
      // File may not exist — not an error
    }
  }

  // -------------------------------------------------------------------------
  // Template Fetching
  // -------------------------------------------------------------------------

  /**
   * Fetch the list of premium templates available on CrewlyAI Cloud.
   *
   * Requires an active cloud connection.
   *
   * @returns Array of template summaries
   * @throws Error when not connected or fetch fails
   *
   * @example
   * ```ts
   * const templates = await client.getTemplates();
   * console.log(templates.map(t => t.name));
   * ```
   */
  async getTemplates(): Promise<CloudTemplateSummary[]> {
    // If token is already known to be expired, return empty without hitting the API
    if (this.isTokenExpired()) return [];
    this.ensureConnected();

    const url = `${this.cloudUrl}${CLOUD_CONSTANTS.ENDPOINTS.TEMPLATES}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(CLOUD_CONSTANTS.TIMEOUTS.FETCH_TEMPLATES),
    });

    if (!response.ok) {
      // 401/403 means token expired or revoked — return empty list + update status
      if (this.isAuthError(response.status)) {
        this.handleAuthFailure('getTemplates', response.status);
        return [];
      }
      this.logger.error('Failed to fetch templates', { status: response.status });
      throw new Error(`Failed to fetch templates: ${response.status}`);
    }

    const data = (await response.json()) as { templates: CloudTemplateSummary[] };
    this.lastSyncAt = new Date().toISOString();
    return data.templates || [];
  }

  /**
   * Fetch full detail for a single premium template.
   *
   * The returned data is held in memory only and must never be
   * persisted to disk.
   *
   * @param id - Template identifier
   * @returns Template detail object
   * @throws Error when not connected, template not found, or fetch fails
   *
   * @example
   * ```ts
   * const detail = await client.getTemplateDetail('tpl-tiktok-ops');
   * ```
   */
  async getTemplateDetail(id: string): Promise<CloudTemplateDetail> {
    // If token is already known to be expired, throw user-friendly error
    if (this.isTokenExpired()) {
      throw new Error('Cloud token expired. Please reconnect to CrewlyAI Cloud.');
    }
    this.ensureConnected();

    const endpoint = CLOUD_CONSTANTS.ENDPOINTS.TEMPLATE_DETAIL.replace(':id', id);
    const url = `${this.cloudUrl}${endpoint}`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(CLOUD_CONSTANTS.TIMEOUTS.FETCH_TEMPLATE_DETAIL),
    });

    if (!response.ok) {
      // 401/403 means token expired or revoked
      if (this.isAuthError(response.status)) {
        this.handleAuthFailure('getTemplateDetail', response.status);
        throw new Error('Cloud token expired. Please reconnect to CrewlyAI Cloud.');
      }
      if (response.status === 404) {
        throw new Error(`Template not found: ${id}`);
      }
      this.logger.error('Failed to fetch template detail', { id, status: response.status });
      throw new Error(`Failed to fetch template detail: ${response.status}`);
    }

    const data = (await response.json()) as CloudTemplateDetail;
    this.lastSyncAt = new Date().toISOString();
    return data;
  }

  /**
   * Get the stored cloud API base URL (set during connect).
   *
   * @returns Cloud URL or null if not connected
   */
  getCloudUrl(): string | null {
    return this.cloudUrl;
  }

  /**
   * Get the current cloud connection status and subscription tier.
   *
   * @returns Current status snapshot
   */
  getStatus(): CloudStatus {
    return {
      connectionStatus: this.connectionStatus,
      cloudUrl: this.cloudUrl,
      tier: this.tier,
      lastSyncAt: this.lastSyncAt,
    };
  }

  /**
   * Check whether the client is currently connected to cloud.
   *
   * @returns true if connected
   */
  isConnected(): boolean {
    return this.connectionStatus === CLOUD_CONSTANTS.CONNECTION_STATUS.CONNECTED;
  }

  /**
   * Count one click on an install-Crewly-in-Chrome button in Cloud feature usage.
   *
   * No-op unless this machine is signed in to Cloud with a live token. Never
   * throws: a failed report is only logged, so it cannot affect the click.
   *
   * @param source - Which button was clicked ('onboarding' or 'empty_state')
   * @returns true when Cloud accepted the report
   */
  async recordChromeStoreClick(source: 'onboarding' | 'empty_state'): Promise<boolean> {
    if (!this.token || !this.cloudUrl || this.isTokenExpired()) return false;
    try {
      const response = await fetch(`${this.cloudUrl.replace(/\/$/, '')}/api/cloud/feature-usage/chrome-store-click/${source}`, {
        method: 'POST',
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(CLOUD_CONSTANTS.TIMEOUTS.CHROME_STORE_CLICK),
      });
      if (!response.ok && this.isAuthError(response.status)) {
        this.handleAuthFailure('recordChromeStoreClick', response.status);
      }
      return response.ok;
    } catch (error) {
      this.logger.debug('Chrome install click not reported', { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /**
   * Check whether the cloud token has expired (401/403 from cloud API).
   *
   * @returns true if the token has expired
   */
  isTokenExpired(): boolean {
    return this.connectionStatus === CLOUD_CONSTANTS.CONNECTION_STATUS.TOKEN_EXPIRED;
  }

  /**
   * Get the current subscription tier.
   *
   * @returns Current tier value
   */
  getTier(): CloudTier {
    return this.tier;
  }

  /**
   * Fetch the list of devices registered to this user from Cloud.
   *
   * Proxies GET /api/v1/relay/devices on crewlyai.com and returns
   * the device list for the authenticated user.
   *
   * @returns Array of cloud relay devices
   * @throws Error when not connected or fetch fails
   */
  async fetchCloudDevices(): Promise<CloudRelayDevice[]> {
    // If token is already known to be expired, return empty without hitting the API
    if (this.isTokenExpired()) return [];
    this.ensureConnected();

    const url = `${this.cloudUrl}/api/v1/relay/devices`;

    const response = await fetch(url, {
      method: 'GET',
      headers: this.authHeaders(),
      signal: AbortSignal.timeout(CLOUD_CONSTANTS.TIMEOUTS.FETCH_TEMPLATES),
    });

    if (!response.ok) {
      // 401/403 means token expired or revoked — return empty list + update status
      if (this.isAuthError(response.status)) {
        this.handleAuthFailure('fetchCloudDevices', response.status);
        return [];
      }
      // 404 means the cloud devices endpoint is not yet available — return empty list gracefully
      if (response.status === 404) {
        this.logger.warn('Cloud devices endpoint not available (404), returning empty list');
        return [];
      }
      this.logger.error('Failed to fetch cloud devices', { status: response.status });
      throw new Error(`Failed to fetch cloud devices: ${response.status}`);
    }

    const data = (await response.json()) as { success: boolean; devices?: CloudRelayDevice[] };

    if (!data.success) {
      throw new Error('Cloud devices API returned unsuccessful response');
    }

    this.lastSyncAt = new Date().toISOString();
    return data.devices ?? [];
  }

  // -------------------------------------------------------------------------
  // Token Auto-Refresh
  // -------------------------------------------------------------------------

  /**
   * Set the refresh token for auto-renewal.
   *
   * Called by the connect controller after OAuth login provides a refresh token.
   *
   * @param refreshToken - Refresh token string
   */
  setRefreshToken(refreshToken: string): void {
    const accepted = this.acceptIncomingRefreshToken(refreshToken);
    if (!accepted) return;
    this.refreshToken = accepted;
    // Re-persist config with the new refresh token
    this.persistConfig().catch(() => {});
    this.logger.debug('Refresh token stored');
  }

  /**
   * Get the current access token (for CloudSyncService token updates).
   *
   * @returns Current access token or null
   */
  getToken(): string | null {
    return this.token;
  }

  /**
   * Get the persisted refresh token (long-lived), or null when absent.
   * Used by mobile-pair so the phone can auto-renew its adopted session.
   */
  getRefreshToken(): string | null {
    return this.refreshToken;
  }

  /**
   * Register a callback to be invoked whenever the access token is refreshed.
   * Used by BrowserProxyService to update its relay auth token in real-time.
   *
   * @param callback - Function receiving the new access token string
   */
  onTokenRefresh(callback: (newToken: string) => void): void {
    this.tokenRefreshCallbacks.push(callback);
  }

  /**
   * Get the current relay-signed token (for BrowserProxyService registration).
   *
   * This is DISTINCT from {@link getToken} (the access/HTTP token). The
   * BrowserProxy must register with the relay token, never the access token —
   * see the RELAY-TOKEN-TYPE invariant. Returns null until a relay token has
   * been minted by the Cloud validate/refresh endpoint.
   *
   * @returns Current relay token or null
   */
  getRelayToken(): string | null {
    return this.relayToken;
  }

  /**
   * Register a callback invoked whenever the relay token is refreshed.
   *
   * Distinct subscription channel from {@link onTokenRefresh}: subscribers
   * here (BrowserProxyService) receive the relay-signed token, never the
   * access token. Decoupling the channels prevents the proxy from ever being
   * fed the wrong token type on refresh.
   *
   * @param callback - Function receiving the new relay token string
   */
  onRelayTokenRefresh(callback: (newRelayToken: string) => void): void {
    this.relayTokenRefreshCallbacks.push(callback);
  }

  /**
   * Store a freshly-minted relay token as a first-class credential, parse its
   * expiry, schedule proactive refresh, persist it, and notify subscribers.
   *
   * Centralizes relay-token handling so every code path that obtains one
   * (connect, refresh, validate) treats it identically. Persistence is
   * fire-and-forget; a persist failure must not break the refresh chain.
   *
   * @param relayToken - The relay-signed access JWT from Cloud
   */
  private storeRelayToken(relayToken: string): void {
    this.relayToken = relayToken;
    this.relayTokenExp = decodeJwtExp(relayToken);

    // Schedule proactive refresh before this relay token's real exp so a
    // continuously-open relay socket never carries an expired token.
    this.scheduleRelayTokenRefresh();

    // Persist alongside the access token for restart resilience.
    this.persistConfig().catch(() => {});

    // Notify subscribers (BrowserProxyService) on the relay-token channel.
    for (const callback of this.relayTokenRefreshCallbacks) {
      try {
        callback(relayToken);
      } catch {
        // Non-fatal — one bad callback must not break the refresh chain.
      }
    }
  }

  /**
   * Attempt to refresh the access token using the stored refresh token.
   *
   * Asks Cloud first; when Cloud cannot give a token, falls back to signing
   * one locally (works only when this install shares Cloud's JWT secret).
   *
   * Concurrent callers share one attempt and all get its result. The attempt
   * has an overall deadline, so a call that never settles cannot block later
   * refreshes. A transient failure (network error, timeout, 5xx) schedules a
   * retry with backoff; a refusal of the refresh token (401/403) does not.
   * Never rejects.
   *
   * @returns true if refresh succeeded, false if no refresh token or refresh failed
   *
   * @example
   * ```typescript
   * if (await client.tryRefreshToken()) retryTheRequest();
   * else if (client.wasLastRefreshFailureTransient()) waitForTheNetwork();
   * ```
   */
  async tryRefreshToken(): Promise<boolean> {
    if (this.refreshInFlight) {
      this.logger.debug('Token refresh already in progress, sharing its result');
      return this.refreshInFlight;
    }
    if (!this.refreshToken) {
      this.logger.debug('No refresh token available for auto-refresh');
      return false;
    }

    const attempt = this.refreshWithDeadline();
    this.refreshInFlight = attempt;
    try {
      return await attempt;
    } finally {
      if (this.refreshInFlight === attempt) this.refreshInFlight = null;
    }
  }

  /**
   * Whether the most recent refresh attempt failed for a reason that says
   * nothing about the refresh token: Cloud could not be reached, timed out
   * or answered 5xx. Callers use it to keep waiting instead of declaring the
   * login dead; a retry is already scheduled.
   *
   * @returns True when the last attempt failed transiently; false after a
   *   success, a refusal by Cloud, or when no attempt has run
   */
  wasLastRefreshFailureTransient(): boolean {
    return this.lastRefreshFailure === CLOUD_CONSTANTS.REFRESH.FAILURE_TRANSIENT;
  }

  /**
   * Run one refresh attempt under an overall deadline.
   *
   * The HTTP call has its own timeout, but the steps around it (config
   * write, dynamic imports, callbacks) do not. Past the deadline the attempt
   * is abandoned as a transient failure. If it still completes later, its
   * result is applied as usual (a late token is a valid token).
   *
   * @returns The attempt's result, or false when the deadline passed first
   */
  private async refreshWithDeadline(): Promise<boolean> {
    const DEADLINE = Symbol('refresh-deadline');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof DEADLINE>((resolve) => {
      timer = setTimeout(() => resolve(DEADLINE), CLOUD_CONSTANTS.REFRESH.ATTEMPT_DEADLINE_MS);
      if (timer.unref) timer.unref();
    });
    try {
      const result = await Promise.race([this.performRefresh(), deadline]);
      if (result === DEADLINE) {
        this.logger.warn('Token refresh did not finish within its deadline; abandoning this attempt', {
          deadlineMs: CLOUD_CONSTANTS.REFRESH.ATTEMPT_DEADLINE_MS,
        });
        this.onRefreshFailed(CLOUD_CONSTANTS.REFRESH.FAILURE_TRANSIENT);
        return false;
      }
      return result;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Record why a refresh attempt failed and, when the cause is transient and
   * the refresh token has not expired, schedule a retry.
   *
   * @param kind - Transient (Cloud unreachable) or rejected (token refused)
   */
  private onRefreshFailed(kind: RefreshFailureKind): void {
    const expired = refreshTokenExpiresWithin(this.refreshToken, 0);
    if (kind === CLOUD_CONSTANTS.REFRESH.FAILURE_REJECTED || !this.refreshToken || expired) {
      this.lastRefreshFailure = CLOUD_CONSTANTS.REFRESH.FAILURE_REJECTED;
      this.cancelRefreshRetry();
      return;
    }
    this.lastRefreshFailure = CLOUD_CONSTANTS.REFRESH.FAILURE_TRANSIENT;
    this.scheduleRefreshRetry();
  }

  /**
   * Schedule the next refresh retry, unless one is already waiting. Each
   * retry waits longer than the last, up to a cap.
   */
  private scheduleRefreshRetry(): void {
    if (this.refreshRetryTimer) return;
    const { RETRY_BACKOFF_FACTOR, RETRY_MAX_DELAY_MS } = CLOUD_CONSTANTS.REFRESH;
    const delayMs = this.refreshRetryDelayMs;
    this.refreshRetryDelayMs = Math.min(delayMs * RETRY_BACKOFF_FACTOR, RETRY_MAX_DELAY_MS);

    this.logger.warn('Token refresh failed for a transient reason; the refresh token is still valid, will retry', {
      retryInSeconds: Math.round(delayMs / 1000),
    });
    this.refreshRetryTimer = setTimeout(() => {
      this.refreshRetryTimer = null;
      this.logger.info('Retrying token refresh after a transient failure');
      this.tryRefreshToken().catch(() => {});
    }, delayMs);
    // Unref so the timer doesn't keep the process alive
    if (this.refreshRetryTimer.unref) this.refreshRetryTimer.unref();
  }

  /**
   * Drop the pending refresh retry and start the backoff over.
   */
  private cancelRefreshRetry(): void {
    if (this.refreshRetryTimer) {
      clearTimeout(this.refreshRetryTimer);
      this.refreshRetryTimer = null;
    }
    this.refreshRetryDelayMs = CLOUD_CONSTANTS.REFRESH.RETRY_INITIAL_DELAY_MS;
  }

  /**
   * One refresh attempt: Cloud first, then the local-signing fallback, then
   * store, persist and announce the new token. Never rejects; records the
   * outcome through {@link onRefreshFailed} or by clearing the failure state.
   *
   * @returns true when a new access token is in place
   */
  private async performRefresh(): Promise<boolean> {
    if (!this.refreshToken) return false;
    try {
      // Try Cloud-side refresh first (gets a token signed with the Cloud's secret,
      // which is accepted by all Cloud services without needing CREWLY_JWT_SECRET locally).
      const cloudUrl = this.cloudUrl || CLOUD_CONSTANTS.DEFAULT_CLOUD_URL;
      const cloudRefreshUrl = `${cloudUrl}/api/cloud/refresh`;
      let newAccessToken: string | null = null;
      let relayToken: string | null = null;
      const rotate = refreshTokenExpiresWithin(this.refreshToken, CLOUD_CONSTANTS.REFRESH_ROTATE_WITHIN_MS);
      let rotated = false;
      // What Cloud said about the refresh token. Stays transient unless Cloud
      // actually answered: a network error or timeout judges nothing.
      let cloudFailure: RefreshFailureKind = CLOUD_CONSTANTS.REFRESH.FAILURE_TRANSIENT;
      let cloudStatus: number | undefined;

      try {
        const response = await fetch(cloudRefreshUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: this.refreshToken, ...(rotate ? { rotate: true } : {}) }),
          signal: AbortSignal.timeout(CLOUD_CONSTANTS.REFRESH.REQUEST_TIMEOUT_MS),
        });
        cloudStatus = response.status;

        if (response.ok) {
          const data = await response.json() as { success?: boolean; accessToken?: string; relayToken?: string; refreshToken?: string };
          if (data.success && data.accessToken) {
            newAccessToken = data.accessToken;
            relayToken = data.relayToken ?? null;
            // A successor refresh token (sliding expiry) when we asked to rotate; persisted below.
            if (typeof data.refreshToken === 'string' && data.refreshToken) {
              // The old token is retired at Cloud now: remember it so no stale copy can put it back.
              this.retireRefreshToken(this.refreshToken);
              this.refreshToken = data.refreshToken;
              rotated = true;
              this.logger.info('Refresh token renewed via Cloud (was near expiry)');
            }
            this.logger.info('Token refreshed via Cloud auth service');
          } else {
            // Cloud answered but issued nothing: not something a retry fixes.
            cloudFailure = CLOUD_CONSTANTS.REFRESH.FAILURE_REJECTED;
          }
        } else if (!isTransientRefreshStatus(response.status)) {
          cloudFailure = CLOUD_CONSTANTS.REFRESH.FAILURE_REJECTED;
        }
      } catch (err) {
        this.logger.debug('Cloud refresh unavailable, falling back to local refresh', {
          error: err instanceof Error ? err.name : 'unknown',
        });
      }

      // Persist the successor at once. Cloud has already retired the old refresh
      // token, so if the process stopped before the normal persist below, the
      // file would hold a dead token and the next start could not refresh.
      if (rotated) {
        await this.persistConfig().catch((err) => {
          this.logger.warn('Failed to persist the renewed Cloud refresh token', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }

      // Fallback: local refresh (requires CREWLY_JWT_SECRET to match Cloud)
      // NOTE: locally-signed tokens may not be accepted by Cloud relay if the
      // JWT secret doesn't match. If Cloud refresh failed, warn the user.
      if (!newAccessToken) {
        this.logger.warn('Cloud token refresh failed — locally-signed token may not work with Cloud relay. Re-login with `crewly cloud login` to get a Cloud-signed refresh token.', {
          cloud: cloudFailure,
          ...(cloudStatus !== undefined ? { status: cloudStatus } : {}),
        });

        const { verifyJwt, signJwt } = await import('../../controllers/cloud/cloud-google-auth.controller.js');
        const payload = verifyJwt(this.refreshToken);
        if (!payload || payload.type !== 'refresh') {
          // The fallback only works when this install shares Cloud's secret.
          // Whether the user must log in again depends on what Cloud said:
          // a refusal is final, an outage is not.
          if (cloudFailure === CLOUD_CONSTANTS.REFRESH.FAILURE_REJECTED) {
            this.logger.warn('Refresh token verification failed — cannot auto-refresh. Please re-login with `crewly cloud login`.');
          }
          this.onRefreshFailed(cloudFailure);
          return false;
        }

        let deviceId: string | undefined;
        try {
          const { DeviceIdentityService } = await import('./device-identity.service.js');
          const identity = await DeviceIdentityService.getInstance().getOrCreateIdentity();
          deviceId = identity.deviceId;
        } catch {
          deviceId = payload.deviceId as string | undefined;
        }

        const now = Math.floor(Date.now() / 1000);
        newAccessToken = signJwt({
          sub: payload.sub,
          email: payload.email || '',
          name: payload.name || '',
          plan: payload.plan || 'free',
          ...(deviceId && { deviceId }),
          iat: now,
          exp: now + AUTH_CONSTANTS.JWT.ACCESS_TOKEN_EXPIRY_S,
          iss: AUTH_CONSTANTS.JWT.ISSUER,
          type: 'access',
        });
        this.logger.info('Token refreshed locally (fallback)');
      }

      // Update service state
      this.token = newAccessToken;
      this.connectionStatus = CLOUD_CONSTANTS.CONNECTION_STATUS.CONNECTED;
      this.lastSyncAt = new Date().toISOString();

      // Schedule next refresh
      this.scheduleTokenRefresh(newAccessToken);

      // Persist new token
      await this.persistConfig();

      // Update CloudSyncService with the new token (if running)
      try {
        const { CloudSyncService } = await import('./cloud-sync.service.js');
        const syncService = CloudSyncService.getInstance();
        if (syncService.isStarted()) {
          syncService.updateToken(newAccessToken);
        }
      } catch {
        // CloudSyncService may not be available — non-fatal
      }

      // Notify access-token refresh subscribers with the ACCESS token only.
      // The relay token has its own channel (storeRelayToken below) — never
      // substitute the access token for the relay token (RELAY-TOKEN-TYPE
      // invariant). Subscribers on this channel that need the relay token
      // should subscribe via onRelayTokenRefresh instead.
      for (const callback of this.tokenRefreshCallbacks) {
        try {
          callback(newAccessToken);
        } catch {
          // Non-fatal — don't let one bad callback break the refresh chain
        }
      }

      // Store the relay token as a first-class credential when the refresh
      // returned one. If none was returned, keep the existing stored relay
      // token rather than clobbering it with the access token — a continuing
      // socket keeps working on its still-valid relay token until its own
      // proactive refresh fires.
      if (relayToken) {
        this.storeRelayToken(relayToken);
      }

      this.logger.info('Access token auto-refreshed successfully', { hasRelayToken: !!relayToken });

      this.lastRefreshFailure = null;
      this.cancelRefreshRetry();
      return true;
    } catch (error) {
      this.logger.warn('Token auto-refresh failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      // Something on this machine failed (config write, a callback); the
      // refresh token itself was not refused, so try again later.
      this.onRefreshFailed(CLOUD_CONSTANTS.REFRESH.FAILURE_TRANSIENT);
      return false;
    }
  }

  /**
   * Schedule a proactive token refresh 5 minutes before expiry.
   *
   * Parses the JWT `exp` claim and sets a timer. If the token has
   * less than 5 minutes remaining, refreshes immediately.
   *
   * @param token - JWT access token to extract expiry from
   */
  private scheduleTokenRefresh(token: string): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }

    if (!this.refreshToken) return;

    try {
      // Decode JWT payload to get exp (without verifying — just need the timestamp)
      const parts = token.split('.');
      if (parts.length !== 3) return;
      const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
      const exp = payload.exp as number;
      if (!exp) return;

      const now = Math.floor(Date.now() / 1000);
      // Refresh a few minutes before expiry
      const refreshAt = exp - CLOUD_CONSTANTS.REFRESH.SKEW_S;
      const delayMs = Math.max(0, (refreshAt - now) * 1000);

      if (delayMs <= 0) {
        // Token already near expiry — refresh immediately
        this.logger.info('Access token near expiry, refreshing immediately');
        this.tryRefreshToken().catch(() => {});
        return;
      }

      this.refreshTimer = setTimeout(() => {
        this.logger.info('Proactive token refresh triggered');
        this.tryRefreshToken().catch(() => {});
      }, delayMs);

      // Unref so the timer doesn't keep the process alive
      if (this.refreshTimer.unref) this.refreshTimer.unref();

      const minutesUntilRefresh = Math.round(delayMs / 60_000);
      this.logger.debug('Token refresh scheduled', { minutesUntilRefresh });
    } catch {
      this.logger.debug('Could not schedule token refresh (non-fatal)');
    }
  }

  /**
   * Schedule a proactive relay-token refresh `RELAY_REFRESH_SKEW_S` seconds
   * before the relay token's real `exp`.
   *
   * The relay token (~60min TTL) is decoupled from the access token, so it
   * needs its own refresh schedule. When the timer fires it calls
   * {@link fetchRelayTokenFromValidate}, which re-mints a relay token and
   * stores it (re-arming this timer). This keeps a continuously-open relay
   * socket from ever carrying an expired token — the DURABLE-CREDENTIAL
   * invariant. Driven by the JWT `exp` claim, not a wall-clock heuristic.
   */
  private scheduleRelayTokenRefresh(): void {
    if (this.relayRefreshTimer) {
      clearTimeout(this.relayRefreshTimer);
      this.relayRefreshTimer = null;
    }

    if (!this.relayTokenExp) return;

    const now = Math.floor(Date.now() / 1000);
    // Refresh 5 minutes (300s) before expiry — same skew as the access token.
    const refreshAt = this.relayTokenExp - 300;
    const delayMs = Math.max(0, (refreshAt - now) * 1000);

    if (delayMs <= 0) {
      // Already near expiry — refresh immediately.
      this.logger.info('Relay token near expiry, refreshing immediately');
      this.fetchRelayTokenFromValidate().catch(() => {});
      return;
    }

    this.relayRefreshTimer = setTimeout(() => {
      this.logger.info('Proactive relay-token refresh triggered');
      this.fetchRelayTokenFromValidate().catch(() => {});
    }, delayMs);

    // Unref so the timer doesn't keep the process alive.
    if (this.relayRefreshTimer.unref) this.relayRefreshTimer.unref();

    const minutesUntilRefresh = Math.round(delayMs / 60_000);
    this.logger.debug('Relay token refresh scheduled', { minutesUntilRefresh });
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Fetch relay token by calling Cloud validate endpoint.
   * Used after connectLocal() to get a Cloud-signed relay JWT
   * without blocking the connection flow.
   *
   * @returns Promise that resolves when relay token is fetched (or skipped)
   */
  private async fetchRelayTokenFromValidate(): Promise<void> {
    if (!this.token || !this.cloudUrl) return;

    const url = `${this.cloudUrl}${CLOUD_CONSTANTS.ENDPOINTS.AUTH_TOKEN}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      this.logger.debug('Relay token validate call failed', { status: response.status });
      return;
    }

    const data = await response.json() as { data?: { relayToken?: string } };
    if (data.data?.relayToken) {
      this.logger.info('Relay token received from Cloud validate (after connectLocal)');
      this.storeRelayToken(data.data.relayToken);
    }
  }

  /**
   * Throw if the client is not in a connected state.
   *
   * @throws Error when not connected
   */
  private ensureConnected(): void {
    if (!this.isConnected() || !this.cloudUrl || !this.token) {
      throw new Error('Not connected to CrewlyAI Cloud. Call connect() first.');
    }
  }

  /**
   * Build the standard authorization headers for cloud API requests.
   *
   * @returns Headers object with Authorization and Content-Type
   */
  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': 'application/json',
    };
  }

  /**
   * Check if an HTTP status code indicates an authentication/authorization failure.
   *
   * @param status - HTTP status code
   * @returns true if the status is 401 or 403
   */
  private isAuthError(status: number): boolean {
    return status === 401 || status === 403;
  }

  /**
   * Handle a 401/403 response from the cloud API by transitioning
   * the connection status to TOKEN_EXPIRED. This signals the frontend
   * to show a reconnect prompt instead of a raw error.
   *
   * @param context - Description of the failed operation (for logging)
   * @param status - HTTP status code from the cloud API
   */
  private handleAuthFailure(context: string, status: number): void {
    this.logger.warn(`Cloud token expired or revoked during ${context}`, { status });
    this.connectionStatus = CLOUD_CONSTANTS.CONNECTION_STATUS.TOKEN_EXPIRED;

    // Attempt auto-refresh in background if refresh token is available
    if (this.refreshToken) {
      this.tryRefreshToken().then((refreshed) => {
        if (refreshed) {
          this.logger.info(`Token auto-refreshed after ${context} auth failure`);
        }
      }).catch(() => {});
    }
  }
}

/** Why a refresh attempt failed: Cloud could not be asked, or Cloud refused the token. */
export type RefreshFailureKind = typeof CLOUD_CONSTANTS.REFRESH.FAILURE_TRANSIENT | typeof CLOUD_CONSTANTS.REFRESH.FAILURE_REJECTED;

/**
 * Whether a non-2xx status from Cloud's refresh endpoint means "try again
 * later" (5xx, 408, 429) and not "this refresh token is refused".
 *
 * @param status - HTTP status of the refresh response
 * @returns True when a retry may succeed with the same refresh token
 *
 * @example
 * ```typescript
 * isTransientRefreshStatus(503); // true
 * isTransientRefreshStatus(401); // false
 * ```
 */
export function isTransientRefreshStatus(status: number): boolean {
  const { SERVER_ERROR_MIN_STATUS, TRANSIENT_CLIENT_STATUSES } = CLOUD_CONSTANTS.REFRESH;
  return status >= SERVER_ERROR_MIN_STATUS || (TRANSIENT_CLIENT_STATUSES as readonly number[]).includes(status);
}

/**
 * Whether a JWT refresh token expires within `withinMs` (unreadable or
 * missing `exp`: no).
 *
 * @param token - The refresh token
 * @param withinMs - Window
 * @param now - Clock (epoch ms)
 * @returns True when it expires within the window (or already has)
 */
export function refreshTokenExpiresWithin(token: string | null, withinMs: number, now: number = Date.now()): boolean {
  const exp = decodeJwtExp(token);
  return exp !== null && exp * 1000 - now <= withinMs;
}
