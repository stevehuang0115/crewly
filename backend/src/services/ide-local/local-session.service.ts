/**
 * Sign-in of the IDE on this computer's own Crewly.
 *
 * The IDE signs in to Crewly Cloud with a pair of JWTs. Locally there is no
 * Cloud: the owner's browser (already recognised by the owner session cookie)
 * is handed a pair of the same shape, signed with a secret that lives in
 * CREWLY_HOME, and every `/cloud-compat` route checks that signature.
 *
 * @module services/ide-local/local-session.service
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';

/** The local owner, in the shape the IDE's `AuthContext` keeps (`CloudUser`). */
export interface LocalUser {
  id: string;
  email: string;
  displayName: string;
  plan: string;
  createdAt: string;
  /** Version of the owner's picture; null: there is none. */
  avatarVersion: string | null;
}

/** Which of the pair a token is. */
export type LocalTokenType = 'access' | 'refresh';

/** Claims of a local session token. */
export interface LocalTokenClaims {
  sub: string;
  email: string;
  name: string;
  plan: string;
  type: LocalTokenType;
  client: string;
  iss: string;
  iat: number;
  exp: number;
  jti: string;
}

/** What `POST /api/cloud/local-session` answers. */
export interface LocalSessionPair {
  accessToken: string;
  refreshToken: string;
  user: LocalUser;
}

/** Dependencies (injectable for tests). */
export interface LocalSessionDeps {
  /** CREWLY_HOME */
  home?: string;
  /** This computer's device identity */
  identity: () => Promise<{ deviceId: string; deviceName: string; createdAt?: string }>;
  /** Clock (epoch ms) */
  now?: () => number;
  /** The OS account's name */
  username?: () => string;
  /** The owner's Crewly Cloud account, when this computer is signed in to it (read from what it already holds, no request) */
  account?: () => { name?: string; email?: string } | null;
  /** Version of the owner's picture this backend can serve; null when it has none (answers at once, never asks the network) */
  avatarVersion?: () => string | null;
}

/**
 * The owner's name and email as the Crewly Cloud token this computer holds
 * says them. Nothing is checked: the token is this computer's own, and the
 * name is only shown.
 *
 * @param token - The Cloud access token, or null when not signed in
 * @returns The account, or null when the token names nobody
 *
 * @example
 * cloudAccountOf(cloud.getToken()); // { name: 'Steve', email: 'steve@example.com' }
 */
export function cloudAccountOf(token: string | null | undefined): { name?: string; email?: string } | null {
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const claims = JSON.parse(Buffer.from(parts[1] as string, 'base64url').toString('utf8')) as { name?: unknown; email?: unknown };
    const text = (v: unknown, max: number): string | undefined => {
      const t = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
      return t && t.length <= max ? t : undefined;
    };
    const name = text(claims.name, 80);
    const email = text(claims.email, 254);
    return name || email ? { ...(name ? { name } : {}), ...(email && /^[^@\s]+@[^@\s]+$/.test(email) ? { email } : {}) } : null;
  } catch {
    return null;
  }
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

/**
 * Sign claims as an HS256 JWT.
 *
 * @param claims - Token payload
 * @param secret - HMAC secret
 * @returns The JWT
 */
export function signHs256(claims: Record<string, unknown>, secret: Buffer): string {
  const head = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}`;
  return `${head}.${createHmac('sha256', secret).update(head).digest('base64url')}`;
}

/**
 * Read the session secret, creating it (mode 600) the first time.
 *
 * @param home - CREWLY_HOME
 * @returns The secret
 */
export function loadOrCreateSessionSecret(home: string): Buffer {
  const dir = path.join(home, IDE_LOCAL_CONSTANTS.HOME_DIR);
  const file = path.join(dir, IDE_LOCAL_CONSTANTS.SECRET_FILE);
  const read = (): Buffer | null => {
    try {
      const secret = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64url');
      return secret.length >= 32 ? secret : null;
    } catch {
      return null;
    }
  };
  const existing = read();
  if (existing) {
    // A secret somebody made readable is tightened again, never trusted less.
    try {
      if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
    } catch {
      /* not ours to change: still usable */
    }
    return existing;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const secret = randomBytes(IDE_LOCAL_CONSTANTS.SECRET_BYTES);
  try {
    // `wx`: two backends starting at once must end up with one secret.
    fs.writeFileSync(file, `${secret.toString('base64url')}\n`, { mode: 0o600, flag: 'wx' });
    return secret;
  } catch (error) {
    const other = (error as NodeJS.ErrnoException).code === 'EEXIST' ? read() : null;
    if (other) return other;
    // An unreadable leftover: replace it.
    fs.writeFileSync(file, `${secret.toString('base64url')}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    return secret;
  }
}

/** Mints and checks the local session tokens. */
export class LocalSessionService {
  private readonly home: string;
  private readonly now: () => number;
  private secret: Buffer | null = null;

  /** @param deps - Home folder, device identity, clock */
  constructor(private readonly deps: LocalSessionDeps) {
    this.home = deps.home ?? getCrewlyHomePath();
    this.now = deps.now ?? Date.now;
  }

  private key(): Buffer {
    this.secret ??= loadOrCreateSessionSecret(this.home);
    return this.secret;
  }

  /**
   * The owner of this computer's Crewly, as the IDE's user.
   *
   * @returns The user; its id is the same on every call on this computer
   */
  async user(): Promise<LocalUser> {
    const identity = await this.deps.identity();
    let name = 'owner';
    try {
      name = (this.deps.username ?? (() => os.userInfo().username))() || name;
    } catch {
      /* no OS account name (some containers) */
    }
    const host = (identity.deviceName || 'localhost').replace(/[^A-Za-z0-9.-]/g, '-');
    // Signed in to Crewly Cloud: the owner is who that account says, not the OS account's short name.
    let account: { name?: string; email?: string } | null = null;
    try {
      account = this.deps.account?.() ?? null;
    } catch {
      /* the OS name stands */
    }
    let avatarVersion: string | null = null;
    try {
      avatarVersion = this.deps.avatarVersion?.() ?? null;
    } catch {
      /* no picture: the IDE shows the initial */
    }
    return {
      id: `${IDE_LOCAL_CONSTANTS.USER_ID_PREFIX}${identity.deviceId}`,
      email: account?.email ?? `${name}@${host}`,
      displayName: account?.name ?? account?.email?.split('@')[0] ?? name,
      plan: IDE_LOCAL_CONSTANTS.PLAN,
      createdAt: identity.createdAt ?? '',
      avatarVersion,
    };
  }

  private sign(user: LocalUser, type: LocalTokenType): string {
    const iat = Math.floor(this.now() / 1000);
    const claims: LocalTokenClaims = {
      sub: user.id,
      email: user.email,
      name: user.displayName,
      plan: user.plan,
      type,
      client: IDE_LOCAL_CONSTANTS.TOKEN_CLIENT,
      iss: IDE_LOCAL_CONSTANTS.TOKEN_ISSUER,
      iat,
      exp: iat + (type === 'access' ? IDE_LOCAL_CONSTANTS.ACCESS_TTL_S : IDE_LOCAL_CONSTANTS.REFRESH_TTL_S),
      jti: randomUUID(),
    };
    return signHs256({ ...claims }, this.key());
  }

  /**
   * A new token pair for the owner.
   *
   * @returns Tokens and the user
   */
  async mint(): Promise<LocalSessionPair> {
    const user = await this.user();
    return { accessToken: this.sign(user, 'access'), refreshToken: this.sign(user, 'refresh'), user };
  }

  /**
   * Check a token's signature, issuer, kind and expiry.
   *
   * @param token - The JWT
   * @param type - The kind it must be
   * @returns Its claims, or null when it is not a valid token of that kind
   */
  verify(token: string | null | undefined, type: LocalTokenType): LocalTokenClaims | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
      const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { alg?: unknown };
      if (header.alg !== 'HS256') return null;
      const expected = createHmac('sha256', this.key()).update(`${parts[0]}.${parts[1]}`).digest();
      const given = Buffer.from(parts[2], 'base64url');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Partial<LocalTokenClaims>;
      if (claims.iss !== IDE_LOCAL_CONSTANTS.TOKEN_ISSUER || claims.type !== type) return null;
      if (typeof claims.sub !== 'string' || !claims.sub) return null;
      if (typeof claims.exp !== 'number' || claims.exp * 1000 <= this.now()) return null;
      return claims as LocalTokenClaims;
    } catch {
      return null;
    }
  }

  /**
   * A new access token for a refresh token (`/api/cloud/refresh`).
   *
   * @param refreshToken - The refresh token
   * @param rotate - Also issue its successor
   * @returns The tokens, or null when the refresh token is not valid
   */
  async refresh(refreshToken: string | null | undefined, rotate: boolean): Promise<{ accessToken: string; refreshToken?: string } | null> {
    const claims = this.verify(refreshToken, 'refresh');
    if (!claims) return null;
    const user = await this.user();
    // A token of another computer's Crewly (a copied home folder) is not this owner's.
    if (claims.sub !== user.id) return null;
    return { accessToken: this.sign(user, 'access'), ...(rotate ? { refreshToken: this.sign(user, 'refresh') } : {}) };
  }
}
