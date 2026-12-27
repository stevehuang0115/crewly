import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { LocalSessionService, cloudAccountOf, loadOrCreateSessionSecret, signHs256 } from './local-session.service.js';

describe('LocalSessionService', () => {
  let home: string;
  let now: number;
  const identity = async () => ({ deviceId: 'dev-1', deviceName: 'My Mac.lan', createdAt: '2026-01-01T00:00:00.000Z' });
  const make = (h = home) => new LocalSessionService({ home: h, identity, now: () => now, username: () => 'sam' });
  const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-local-session-'));
    now = Date.parse('2026-12-26T00:00:00Z');
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('keeps the secret in CREWLY_HOME with mode 600 and reuses it', () => {
    const first = loadOrCreateSessionSecret(home);
    const file = path.join(home, IDE_LOCAL_CONSTANTS.HOME_DIR, IDE_LOCAL_CONSTANTS.SECRET_FILE);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(loadOrCreateSessionSecret(home).equals(first)).toBe(true);
    fs.chmodSync(file, 0o644);
    loadOrCreateSessionSecret(home);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('mints a JWT-shaped pair with a stable sub and at least 30 days of life', async () => {
    const pair = await make().mint();
    expect(pair.user).toEqual({ id: 'local-dev-1', email: 'sam@My-Mac.lan', displayName: 'sam', plan: 'local', createdAt: '2026-01-01T00:00:00.000Z', avatarVersion: null });
    const access = claimsOf(pair.accessToken);
    expect(JSON.parse(Buffer.from(pair.accessToken.split('.')[0], 'base64url').toString('utf8'))).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(access).toMatchObject({ sub: 'local-dev-1', type: 'access', client: 'portal', email: 'sam@My-Mac.lan', name: 'sam' });
    expect(access.exp - access.iat).toBeGreaterThanOrEqual(30 * 24 * 60 * 60);
    expect(claimsOf(pair.refreshToken).type).toBe('refresh');
    expect((await make().mint()).user.id).toBe(pair.user.id);
  });

  it('verifies its own tokens across restarts and only as the right kind', async () => {
    const pair = await make().mint();
    const again = make();
    expect(again.verify(pair.accessToken, 'access')?.sub).toBe('local-dev-1');
    expect(again.verify(pair.accessToken, 'refresh')).toBeNull();
    expect(again.verify(pair.refreshToken, 'access')).toBeNull();
  });

  it('refuses a forged, foreign, altered, unsigned or expired token', async () => {
    const service = make();
    const pair = await service.mint();
    const [h, p, s] = pair.accessToken.split('.');
    const altered = Buffer.from(JSON.stringify({ ...claimsOf(pair.accessToken), sub: 'someone' })).toString('base64url');
    expect(service.verify(`${h}.${altered}.${s}`, 'access')).toBeNull();
    expect(service.verify(signHs256(claimsOf(pair.accessToken), Buffer.from('another secret, long enough to count')), 'access')).toBeNull();
    const none = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    expect(service.verify(`${none}.${p}.`, 'access')).toBeNull();
    expect(service.verify('not-a-token', 'access')).toBeNull();
    expect(service.verify(undefined, 'access')).toBeNull();
    const otherHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-local-session-'));
    try {
      expect(make(otherHome).verify(pair.accessToken, 'access')).toBeNull();
    } finally {
      fs.rmSync(otherHome, { recursive: true, force: true });
    }
    now += (IDE_LOCAL_CONSTANTS.ACCESS_TTL_S + 1) * 1000;
    expect(service.verify(pair.accessToken, 'access')).toBeNull();
  });

  it('refreshes with a refresh token only, rotating when asked', async () => {
    const service = make();
    const pair = await service.mint();
    expect(await service.refresh(pair.accessToken, true)).toBeNull();
    expect(await service.refresh('junk', false)).toBeNull();
    const plain = await service.refresh(pair.refreshToken, false);
    expect(service.verify(plain?.accessToken, 'access')?.sub).toBe('local-dev-1');
    expect(plain?.refreshToken).toBeUndefined();
    const rotated = await service.refresh(pair.refreshToken, true);
    expect(service.verify(rotated?.refreshToken, 'refresh')?.sub).toBe('local-dev-1');
  });

  it("names the owner by their Crewly Cloud account when this computer is signed in, by the OS account otherwise", async () => {
    const jwt = (claims: Record<string, unknown>): string => `${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
    let token: string | null = null;
    const svc = new LocalSessionService({ home, identity, now: () => now, username: () => 'sam', account: () => cloudAccountOf(token) });
    const local = await svc.user();
    expect(local.displayName).toBe('sam');

    token = jwt({ sub: 'g-1', name: 'Sam Rivera', email: 'sam@example.com', plan: 'pro' });
    const signedIn = await svc.user();
    expect(signedIn).toMatchObject({ displayName: 'Sam Rivera', email: 'sam@example.com', id: local.id, plan: local.plan });

    token = jwt({ sub: 'g-1', name: '', email: 'sam.r@example.com' });
    expect((await svc.user()).displayName).toBe('sam.r');

    for (const bad of ['not-a-token', 'a.b.c', jwt({ sub: 'g-1' }), jwt({ name: 42, email: 'nope' })]) {
      token = bad;
      expect(await svc.user()).toMatchObject({ displayName: 'sam', email: local.email });
    }
    const broken = new LocalSessionService({ home, identity, now: () => now, username: () => 'sam', account: () => { throw new Error('boom'); } });
    expect((await broken.user()).displayName).toBe('sam');
  });

  it('does not refresh a token minted for another computer', async () => {
    const pair = await make().mint();
    const moved = new LocalSessionService({ home, identity: async () => ({ deviceId: 'dev-2', deviceName: 'other' }), now: () => now, username: () => 'sam' });
    expect(await moved.refresh(pair.refreshToken, true)).toBeNull();
  });

  it("names the version of the owner's picture, and stays null when there is none or it cannot be told", async () => {
    const identity = async () => ({ deviceId: 'dev-1', deviceName: 'My Mac' });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'local-session-avatar-'));
    try {
      expect((await new LocalSessionService({ home, identity, avatarVersion: () => 'v3' }).user()).avatarVersion).toBe('v3');
      expect((await new LocalSessionService({ home, identity, avatarVersion: () => null }).user()).avatarVersion).toBeNull();
      expect((await new LocalSessionService({ home, identity, avatarVersion: () => { throw new Error('disk'); } }).user()).avatarVersion).toBeNull();
      expect((await new LocalSessionService({ home, identity }).user()).avatarVersion).toBeNull();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
