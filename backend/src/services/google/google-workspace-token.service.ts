/**
 * Google Workspace Token Service
 *
 * Crewly Cloud holds the owner's Google OAuth grant; this service asks Cloud
 * (`/api/cloud/google/workspace/token`) for a short-lived access token and
 * caches it until shortly before expiry, so Gmail / Calendar calls made by
 * this instance never carry the refresh token and mail content never passes
 * through Cloud.
 *
 * Cloud auth reuses the Crewly Cloud session already held by
 * `CloudClientService` (its access JWT as Bearer) — no separate login.
 *
 * @module services/google/google-workspace-token.service
 */

import { brand, brandText } from '../../../../config/brand.js';
import { CloudClientService } from '../cloud/cloud-client.service.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { GOOGLE_WORKSPACE_CONSTANTS, PEOPLE_CONSTANTS, type GoogleProduct } from '../../constants.js';
import { actingForHeaders, actorCacheSuffix } from '../people/acting-for.service.js';
import { GOOGLE_PRODUCT_LABELS, notPermittedMessage, readNotPermitted, type GrantOwnership, type GrantSharing } from '../people/grant-sharing.js';

/** The slice of CloudClientService this service needs. */
export interface GoogleWorkspaceCloudClient {
  isConnected(): boolean;
  getToken(): string | null;
  getCloudUrl(): string | null;
}

/** Constructor dependencies (all optional — defaults are the real singletons). */
export interface GoogleWorkspaceTokenServiceDeps {
  cloud?: GoogleWorkspaceCloudClient;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Cloud's `/status` payload, plus whether this instance is signed in to Cloud at all. */
/** One connected Google account and what it may be used for. */
export interface GoogleConnection extends GrantOwnership {
  email: string;
  /** Products the grant covers, derived by Cloud from the granted scopes. */
  products: GoogleProduct[];
  scopes: string[];
  /**
   * Optional scopes the grant lacks for products it covers (Cloud auth >=
   * 1.10.9; absent on an older Cloud). E.g. `gmail.compose`: reads and sends
   * work, drafts need a reconnect.
   */
  missingScopes?: string[];
  grantedAt: string;
  /** True for the account used when a caller names none. */
  isDefault: boolean;
}

export interface GoogleWorkspaceStatus {
  /** True when Cloud holds at least one live Workspace grant */
  connected: boolean;
  /** True when this instance is signed in to Crewly Cloud */
  cloudConnected: boolean;
  /** Every connected Google account; empty when none. */
  connections: GoogleConnection[];
  /** The default connection's details — kept for callers written before multi-account. */
  email?: string;
  scopes?: string[];
  grantedAt?: string;
}

/** Cloud's `/token` payload. */
interface CloudTokenPayload {
  accessToken: string;
  expiresAt: string;
  scopes?: string[];
  email?: string;
  products?: GoogleProduct[];
}

/** Cloud's `/status` payload. `connections` is absent on an older Cloud. */
interface CloudStatusPayload {
  connected: boolean;
  connections?: GoogleConnection[];
  email?: string;
  scopes?: string[];
  grantedAt?: string;
}

/**
 * Error raised for every Cloud / Google failure. `status` is the HTTP status
 * the OSS controller should answer with and `code` is one of
 * {@link GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES} (or `http_<n>` for anything
 * unmapped), so the controller and the skills can branch without parsing text.
 */
/** Structured context on a {@link GoogleWorkspaceError}. */
export interface GoogleWorkspaceErrorDetails {
  /** For `not_permitted`: who owns the grant (issue #968) */
  authorizedBy?: string;
  /**
   * Why, when the code alone is not enough: `insufficient_scope` (Google
   * 403, the grant lacks a scope this call needs) or `grant_revoked` (the
   * refresh token is dead — expired or revoked; Cloud deleted the grant).
   */
  reason?: 'insufficient_scope' | 'grant_revoked';
  /** Product the failing call was for */
  product?: GoogleProduct;
  /** Google account the failing call acted as, when known */
  account?: string;
}

export class GoogleWorkspaceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: GoogleWorkspaceErrorDetails,
  ) {
    super(message);
    this.name = 'GoogleWorkspaceError';
  }
}

/**
 * Map a Cloud workspace-endpoint failure to the status/code this instance
 * answers with. 404 (no grant) and 409 (grant revoked) both mean "not
 * connected — go through the consent flow again"; 503 means Cloud itself has
 * no Google client; 502 is Google refusing Cloud.
 *
 * @param httpStatus - Status Cloud answered with
 * @param code - `code` (or `error`) field from Cloud's body, if any
 * @param message - Human message from Cloud's body, if any
 * @returns The error to throw
 */
export function mapCloudFailure(
  httpStatus: number,
  code: string | undefined,
  message: string | undefined,
  details?: { email?: unknown },
): GoogleWorkspaceError {
  const CODES = GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES;
  if (httpStatus === 401 || httpStatus === 403) {
    return new GoogleWorkspaceError(401, CODES.NOT_LOGGED_IN, brandText('Crewly Cloud session expired. Sign in to Crewly Cloud again.'));
  }
  // Google refused the stored refresh token (expired or revoked) and Cloud
  // deleted the grant. Still "not connected", but it was connected a moment
  // ago — which is what lets the harness offer the owner a one-tap reconnect
  // instead of a first-time setup.
  if (code === 'grant_revoked') {
    const account = typeof details?.email === 'string' && details.email ? details.email : undefined;
    return new GoogleWorkspaceError(409, CODES.NOT_CONNECTED, 'Google access expired or was revoked; the owner must reconnect it.', {
      reason: 'grant_revoked',
      ...(account ? { account } : {}),
    });
  }
  if (httpStatus === 404 || httpStatus === 409 || code === CODES.NOT_CONNECTED || code === 'grant_revoked') {
    return new GoogleWorkspaceError(409, CODES.NOT_CONNECTED, brandText('Google Workspace is not connected for this Crewly Cloud account.'));
  }
  if (httpStatus === 503 || code === CODES.NOT_CONFIGURED) {
    return new GoogleWorkspaceError(503, CODES.NOT_CONFIGURED, brandText('Crewly Cloud is not configured for Google Workspace.'));
  }
  if (httpStatus === 502 || code === CODES.GOOGLE_ERROR) {
    return new GoogleWorkspaceError(502, CODES.GOOGLE_ERROR, message || 'Google rejected the token request.');
  }
  return new GoogleWorkspaceError(502, code ?? `http_${httpStatus}`, message || `Cloud request failed (${httpStatus})`);
}

/**
 * Fetches, caches and refreshes the Google access token that Cloud mints
 * from the owner's stored grant.
 *
 * @example
 * ```ts
 * const token = await GoogleWorkspaceTokenService.getInstance().getAccessToken();
 * ```
 */
export class GoogleWorkspaceTokenService {
  private static instance: GoogleWorkspaceTokenService | null = null;

  private readonly logger: ComponentLogger;
  private readonly cloud: GoogleWorkspaceCloudClient;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;

  /**
   * Cached token per Google account (`''` = whichever Cloud calls default).
   *
   * Keyed, not single, because one Crewly account may have several Google
   * accounts connected and their tokens are unrelated — a single slot made
   * the second account evict the first on every call.
   */
  private readonly cached = new Map<
    string,
    { accessToken: string; expiresAtMs: number; email?: string; scopes?: string[]; products?: GoogleProduct[] }
  >();
  /** The refresh currently on the wire per account, so concurrent callers share it. */
  private readonly inflight = new Map<string, Promise<string>>();

  /**
   * @param deps - Cloud client slice, fetch and clock overrides (tests)
   */
  constructor(deps: GoogleWorkspaceTokenServiceDeps = {}) {
    this.logger = LoggerService.getInstance().createComponentLogger('GoogleWorkspaceToken');
    this.cloud = deps.cloud ?? CloudClientService.getInstance();
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  /**
   * Process-wide instance bound to the real CloudClientService.
   *
   * @returns The singleton
   */
  static getInstance(): GoogleWorkspaceTokenService {
    if (!GoogleWorkspaceTokenService.instance) {
      GoogleWorkspaceTokenService.instance = new GoogleWorkspaceTokenService();
    }
    return GoogleWorkspaceTokenService.instance;
  }

  /**
   * Drop the singleton (tests).
   */
  static resetInstance(): void {
    GoogleWorkspaceTokenService.instance = null;
  }

  /**
   * Whether this instance is signed in to Crewly Cloud (prerequisite for
   * everything else here).
   *
   * @returns True when a Cloud URL and access JWT are available
   */
  isCloudAvailable(): boolean {
    return this.cloud.isConnected() && !!this.cloud.getToken() && !!this.cloud.getCloudUrl();
  }

  /**
   * A Google access token that is valid for at least the refresh margin.
   * Served from cache when possible; otherwise one Cloud round-trip shared
   * by every concurrent caller.
   *
   * @returns Bearer token for Gmail / Calendar
   * @throws GoogleWorkspaceError — not_logged_in / not_connected / not_configured / google_error / network
   */
  async getAccessToken(options: { account?: string; product?: GoogleProduct } = {}): Promise<string> {
    // Per person too (issue #968): a token Cloud released for one person is
    // never handed to a call made for another.
    const key = `${options.account ?? ''}${actorCacheSuffix()}`;
    const margin = GOOGLE_WORKSPACE_CONSTANTS.TOKEN_REFRESH_MARGIN_MS;
    const entry = this.cached.get(key);
    if (entry && entry.expiresAtMs - margin > this.nowFn()) {
      // Checked against the cache too, not just on the Cloud round-trip: a
      // token cached for Calendar would otherwise be handed to a Drive call
      // and fail at Google with an opaque 403.
      this.assertProduct(entry.products, options.product, entry.email ?? options.account);
      return entry.accessToken;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const task = this.refresh(options).finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  /**
   * Scopes on the cached token for this account and the person the current
   * call acts for (the same key {@link getAccessToken} caches under).
   *
   * @param options - Google account; omit for the default one
   * @returns The scopes Cloud reported, or undefined when nothing is cached
   */
  grantedScopes(options: { account?: string } = {}): string[] | undefined {
    return this.cached.get(`${options.account ?? ''}${actorCacheSuffix()}`)?.scopes;
  }

  /**
   * Refuse a token that does not cover the product the caller needs.
   *
   * @param granted - Products the grant covers, when Cloud reported them
   * @param wanted - Product the caller needs, if it named one
   * @param email - Google account, for the message
   * @throws GoogleWorkspaceError not_connected, naming what to connect
   */
  private assertProduct(granted: GoogleProduct[] | undefined, wanted?: GoogleProduct, email?: string): void {
    if (!wanted || !granted || granted.includes(wanted)) return;
    throw new GoogleWorkspaceError(
      404,
      GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.NOT_CONNECTED,
      `${email ?? 'This Google account'} is not connected for ${wanted}. Ask the owner to connect ${wanted} (google-connect skill).`,
    );
  }

  /**
   * Forget cached tokens so the next call refreshes (used after Google
   * answers 401, or when a grant is revoked).
   *
   * @param account - Only this Google account; omit to clear every one
   */
  clearCache(account?: string): void {
    if (account === undefined) {
      this.cached.clear();
      return;
    }
    for (const key of [...this.cached.keys()]) {
      if (key === account || key.startsWith(`${account}\0`)) this.cached.delete(key);
    }
  }

  /**
   * Forget the cached tokens of exactly one Google account — the one a failed
   * call acted as — and leave every other account's untouched.
   *
   * Unlike {@link clearCache}, `undefined` does not mean "everything": it
   * means the default connection (the cache slot an unqualified call uses),
   * so a 401 or a missing-scope answer on the default account does not make
   * every other connected account re-fetch its token.
   *
   * @param account - The Google account; undefined for the default connection
   */
  clearCacheFor(account: string | undefined): void {
    for (const key of [...this.cached.keys()]) {
      const slot = key.split('\0')[0];
      if (slot === (account ?? '')) this.cached.delete(key);
    }
  }

  /**
   * Whether Cloud holds a Workspace grant, and for which email.
   * Never throws for the two "not there" cases (no Cloud session / no grant);
   * those come back as `connected: false`.
   *
   * @returns Connection status
   * @throws GoogleWorkspaceError for Cloud outages / misconfiguration
   */
  async status(): Promise<GoogleWorkspaceStatus> {
    if (!this.isCloudAvailable()) {
      return { connected: false, cloudConnected: false, connections: [] };
    }
    try {
      const data = await this.cloudRequest<CloudStatusPayload>('GET', GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.STATUS);
      if (!data.connected) this.clearCache();
      return {
        connected: !!data.connected,
        cloudConnected: true,
        // An older Cloud reports no `connections`; synthesise the single one
        // it does describe so callers only ever handle the list shape.
        connections:
          data.connections ??
          (data.connected && data.email
            ? [{ email: data.email, products: [], scopes: data.scopes ?? [], grantedAt: data.grantedAt ?? '', isDefault: true }]
            : []),
        ...(data.email ? { email: data.email } : {}),
        ...(data.scopes ? { scopes: data.scopes } : {}),
        ...(data.grantedAt ? { grantedAt: data.grantedAt } : {}),
      };
    } catch (err) {
      if (err instanceof GoogleWorkspaceError && err.code === GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.NOT_CONNECTED) {
        this.clearCache();
        return { connected: false, cloudConnected: true, connections: [] };
      }
      throw err;
    }
  }

  /**
   * Ask Cloud to revoke the grant and forget it; also drops the local cache.
   *
   * @returns Whether Cloud had a grant to remove
   * @throws GoogleWorkspaceError when not signed in to Cloud or Cloud fails
   */
  async disconnect(options: { account?: string } = {}): Promise<{ removed: boolean }> {
    this.clearCache(options.account);
    const suffix = options.account
      ? `${GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.DISCONNECT}?email=${encodeURIComponent(options.account)}`
      : GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.DISCONNECT;
    const data = await this.cloudRequest<{ removed?: boolean }>('DELETE', suffix);
    return { removed: !!data.removed };
  }

  /**
   * Choose which connected Google account answers a call that names none.
   *
   * @param account - The Google account to make default
   * @returns `{ updated }`
   * @throws GoogleWorkspaceError when not signed in to Cloud, or no such grant
   */
  async setDefaultAccount(account: string): Promise<{ updated: boolean }> {
    const data = await this.cloudRequest<{ updated?: boolean }>(
      'POST',
      GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.DEFAULT,
      { email: account },
    );
    // The default decides which grant an unqualified call lands on, so every
    // cached token is now potentially for the wrong account.
    this.clearCache();
    return { updated: !!data.updated };
  }

  /**
   * The Cloud consent-start URL for the browser: carries the current Cloud
   * access JWT (Cloud accepts `?token=` because a top-level navigation cannot
   * set a Bearer header) and where to land afterwards.
   *
   * @param returnUrl - Absolute dashboard URL Cloud redirects back to
   * @returns Absolute URL to open
   * @throws GoogleWorkspaceError(401, not_logged_in) when not signed in to Cloud
   */
  /**
   * A connect link that is safe to put in a Slack message.
   *
   * {@link buildConnectUrl} puts the Cloud session token in the query
   * string. That is fine for a link the owner opens from their own browser,
   * but a Slack card is a message: the token would sit in the channel, and
   * it expires within the hour, leaving a dead button behind. Cloud mints a
   * single-use ticket instead — no authority of its own, fifteen minutes,
   * refused on a second click.
   *
   * @param options - Products to ask for, and where to confirm in Slack
   * @returns The button URL and when it stops working
   * @throws GoogleWorkspaceError not_logged_in / mapped Cloud failures
   */
  async buildSlackConnectUrl(options: {
    products?: readonly GoogleProduct[];
    /** Google account to reconnect; Google preselects it (Cloud auth >= 1.10.9, ignored before). */
    email?: string;
    slackUserId?: string;
    slackChannelId?: string;
    slackThreadTs?: string;
  } = {}): Promise<{ url: string; expiresAt: string }> {
    return this.cloudRequest<{ url: string; expiresAt: string }>(
      'POST',
      GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.CONNECT_TICKET,
      {
        ...(options.products?.length ? { products: [...options.products] } : {}),
        ...(options.email ? { email: options.email } : {}),
        ...(options.slackUserId ? { slackUserId: options.slackUserId } : {}),
        ...(options.slackChannelId ? { slackChannelId: options.slackChannelId } : {}),
        ...(options.slackThreadTs ? { slackThreadTs: options.slackThreadTs } : {}),
      },
    );
  }

  buildConnectUrl(
    returnUrl: string,
    options: { products?: readonly GoogleProduct[]; loginHint?: string; chooseAccount?: boolean; replace?: boolean; authorizedBy?: string } = {},
  ): string {
    const token = this.cloud.getToken();
    const base = this.cloud.getCloudUrl();
    if (!this.isCloudAvailable() || !token || !base) {
      throw new GoogleWorkspaceError(401, GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.NOT_LOGGED_IN, brandText('Sign in to Crewly Cloud first.'));
    }
    const url = new URL(
      `${base.replace(/\/$/, '')}${GOOGLE_WORKSPACE_CONSTANTS.CLOUD_PATH}${GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.START}`,
    );
    url.searchParams.set('token', token);
    url.searchParams.set('returnUrl', returnUrl);
    if (options.products?.length) url.searchParams.set('products', options.products.join(','));
    // Without a hint Google reuses the session the browser is already signed
    // in to, so "add another account" would silently re-consent the same one.
    if (options.loginHint) url.searchParams.set('loginHint', options.loginHint);
    if (options.chooseAccount) url.searchParams.set('chooseAccount', '1');
    // Narrowing a grant rather than widening it — see the Cloud side.
    if (options.replace) url.searchParams.set('replace', '1');
    // Who is connecting it: the grant is theirs alone until shared (issue #968).
    if (options.authorizedBy) url.searchParams.set('authorizedBy', options.authorizedBy);
    return url.toString();
  }

  /**
   * One Cloud `/token` round-trip; updates the cache.
   *
   * @returns The fresh access token
   */
  private async refresh(options: { account?: string; product?: GoogleProduct } = {}): Promise<string> {
    const key = `${options.account ?? ''}${actorCacheSuffix()}`;
    const query = new URLSearchParams();
    if (options.account) query.set('email', options.account);
    // Cloud is the authority on whether the grant covers this product; asking
    // for it here turns "Google said 403" into "Gmail is not connected".
    if (options.product) query.set('product', options.product);
    const suffix = query.size
      ? `${GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.TOKEN}?${query.toString()}`
      : GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.TOKEN;
    try {
      const data = await this.cloudRequest<CloudTokenPayload>('GET', suffix);
      if (!data.accessToken) {
        throw new GoogleWorkspaceError(502, GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.GOOGLE_ERROR, 'Cloud returned no access token.');
      }
      const expiresAtMs = Date.parse(data.expiresAt);
      this.cached.set(key, {
        accessToken: data.accessToken,
        // An unparseable expiry is treated as already stale so we refresh next time.
        expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : this.nowFn(),
        ...(data.email ? { email: data.email } : {}),
        ...(data.scopes ? { scopes: data.scopes } : {}),
        ...(data.products ? { products: data.products } : {}),
      });
      this.logger.debug('Google access token refreshed', { expiresAt: data.expiresAt, account: data.email });
      return data.accessToken;
    } catch (err) {
      this.cached.delete(key);
      if (err instanceof GoogleWorkspaceError && err.code === PEOPLE_CONSTANTS.NOT_PERMITTED_CODE) {
        const what = options.product ? GOOGLE_PRODUCT_LABELS[options.product] ?? 'Google account' : 'Google account';
        throw new GoogleWorkspaceError(403, err.code, notPermittedMessage(what, err.details?.authorizedBy), err.details);
      }
      if (err instanceof GoogleWorkspaceError && err.details?.reason === 'grant_revoked') {
        // Name what the call was for, so the reconnect card asks for it.
        const account = err.details.account ?? options.account;
        throw new GoogleWorkspaceError(err.status, err.code, err.message, {
          ...err.details,
          ...(options.product ? { product: options.product } : {}),
          ...(account ? { account } : {}),
        });
      }
      throw err;
    }
  }

  /**
   * Change who owns a Google grant and who it is shared with (issue #968).
   * Owner action; Cloud stores it and enforces it on every token request.
   *
   * @param email - The Google account
   * @param change - New owner and/or sharing
   * @returns The connection as Cloud now reports it
   * @throws GoogleWorkspaceError when not signed in, no such grant, or Cloud refuses
   */
  async setSharing(email: string, change: { authorizedBy?: string; sharing?: GrantSharing }): Promise<GrantOwnership> {
    const data = await this.cloudRequest<GrantOwnership>('POST', GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.SHARING, { email, ...change });
    // Who may get a token changed: forget every cached one for this account.
    this.clearCache(email);
    return data;
  }

  /**
   * Authenticated call to a Cloud workspace endpoint using the Cloud session
   * JWT. Unwraps the auth service's `{ success, data }` envelope.
   *
   * @param method - HTTP verb
   * @param suffix - Path under CLOUD_PATH
   * @returns The `data` payload
   * @throws GoogleWorkspaceError mapped via {@link mapCloudFailure}
   */
  private async cloudRequest<T>(method: 'GET' | 'DELETE' | 'POST', suffix: string, body?: unknown): Promise<T> {
    const token = this.cloud.getToken();
    const base = this.cloud.getCloudUrl();
    if (!this.isCloudAvailable() || !token || !base) {
      throw new GoogleWorkspaceError(401, GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.NOT_LOGGED_IN, brandText('Not signed in to Crewly Cloud.'));
    }
    const url = `${base.replace(/\/$/, '')}${GOOGLE_WORKSPACE_CONSTANTS.CLOUD_PATH}${suffix}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          // The person this request acts for — set by the backend, never by an agent.
          ...actingForHeaders(),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(GOOGLE_WORKSPACE_CONSTANTS.REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new GoogleWorkspaceError(502, GOOGLE_WORKSPACE_CONSTANTS.ERROR_CODES.NETWORK, brand`Crewly Cloud unreachable: ${message}`);
    }
    const text = await res.text();
    let parsed: { success?: boolean; data?: T; error?: string; code?: string; message?: string; details?: { email?: unknown } } = {};
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      parsed = {};
    }
    const refused = !res.ok ? readNotPermitted(parsed) : null;
    if (refused) {
      // Cloud refused: the person this call acts for may not use the grant.
      throw new GoogleWorkspaceError(403, PEOPLE_CONSTANTS.NOT_PERMITTED_CODE, notPermittedMessage('Google account', refused.authorizedBy), refused);
    }
    // Crewly Cloud from before per-person access (auth < 1.10) has no sharing
    // endpoint: a bare 404 (no error code). Say so instead of "not connected".
    if (res.status === 404 && suffix === GOOGLE_WORKSPACE_CONSTANTS.CLOUD_ENDPOINTS.SHARING && !parsed.code && !parsed.error) {
      throw new GoogleWorkspaceError(501, PEOPLE_CONSTANTS.CLOUD_UPDATE_REQUIRED_CODE, PEOPLE_CONSTANTS.CLOUD_UPDATE_REQUIRED_MESSAGE);
    }
    if (!res.ok || parsed.success !== true) {
      throw mapCloudFailure(res.status, parsed.code ?? parsed.error, parsed.error, parsed.details);
    }
    return (parsed.data ?? {}) as T;
  }
}
