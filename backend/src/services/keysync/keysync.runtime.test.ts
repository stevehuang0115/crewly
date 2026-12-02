import { accountIdFromToken, getKeysyncService, resetKeysyncRuntime, startKeysyncIfEnabled } from './keysync.runtime.js';

const mockSettings = { getSettings: jest.fn() };
const mockCloud = { getToken: jest.fn(), isConnected: jest.fn(), getCloudUrl: jest.fn(), tryRefreshToken: jest.fn() };

jest.mock('../settings/settings.service.js', () => ({ getSettingsService: () => mockSettings }));
jest.mock('../cloud/cloud-client.service.js', () => ({ CloudClientService: { getInstance: () => mockCloud } }));
jest.mock('../cloud/device-identity.service.js', () => ({
  DeviceIdentityService: { getInstance: () => ({ getOrCreateIdentity: async () => ({ deviceId: 'dev-1', deviceName: 'Mac' }) }) },
}));

const jwt = (payload: object): string => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;

describe('keysync.runtime', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetKeysyncRuntime();
  });

  it('reads the account id from the token sub and refuses anything odd', () => {
    expect(accountIdFromToken(jwt({ sub: 'user_123' }))).toBe('user_123');
    expect(accountIdFromToken(jwt({ sub: '../etc' }))).toBeNull();
    expect(accountIdFromToken(jwt({}))).toBeNull();
    expect(accountIdFromToken('not-a-jwt')).toBeNull();
    expect(accountIdFromToken(null)).toBeNull();
  });

  it('has no service when not signed in', async () => {
    mockCloud.getToken.mockReturnValue(null);
    mockCloud.isConnected.mockReturnValue(false);
    expect(await getKeysyncService()).toBeNull();
  });

  it('builds one service per account and reuses it', async () => {
    mockCloud.getToken.mockReturnValue(jwt({ sub: 'acct-1' }));
    mockCloud.isConnected.mockReturnValue(true);
    const a = await getKeysyncService();
    expect(a).not.toBeNull();
    expect(await getKeysyncService()).toBe(a);
    mockCloud.getToken.mockReturnValue(jwt({ sub: 'acct-2' }));
    expect(await getKeysyncService()).not.toBe(a);
  });

  it('start-up does nothing while the flag is off (default) and never touches Cloud', async () => {
    mockSettings.getSettings.mockResolvedValue({ keySync: { enabled: false } });
    expect(await startKeysyncIfEnabled({ attempts: 1, delayMs: 1 })).toBe(false);
    expect(mockCloud.getToken).not.toHaveBeenCalled();
  });

  it('start-up gives up quietly when Cloud never connects, and never throws', async () => {
    mockSettings.getSettings.mockResolvedValue({ keySync: { enabled: true } });
    mockCloud.getToken.mockReturnValue(null);
    mockCloud.isConnected.mockReturnValue(false);
    expect(await startKeysyncIfEnabled({ attempts: 2, delayMs: 1 })).toBe(false);
    expect(mockCloud.getToken).toHaveBeenCalledTimes(2);
    mockSettings.getSettings.mockRejectedValue(new Error('boom'));
    expect(await startKeysyncIfEnabled({ attempts: 1, delayMs: 1 })).toBe(false);
  });
});
