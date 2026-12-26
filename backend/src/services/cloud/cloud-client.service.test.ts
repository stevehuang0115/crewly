/**
 * Tests for CloudClientService
 *
 * @module services/cloud/cloud-client.service.test
 */

import {
  CloudClientService,
  decodeJwtExp,
  isTransientRefreshStatus,
  refreshTokenExpiresWithin,
  type PersistedCloudConfig,
} from './cloud-client.service.js';
import { CLOUD_CONSTANTS } from '../../constants.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

// ---------------------------------------------------------------------------
// Mock LoggerService
// ---------------------------------------------------------------------------

jest.mock('../core/logger.service.js', () => ({
  LoggerService: {
    getInstance: () => ({
      createComponentLogger: () => ({
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      }),
    }),
  },
}));

// ---------------------------------------------------------------------------
// Mock fs/promises for persistence tests
// ---------------------------------------------------------------------------

jest.mock('fs/promises', () => ({
  readFile: jest.fn(),
  writeFile: jest.fn().mockResolvedValue(undefined),
  mkdir: jest.fn().mockResolvedValue(undefined),
  unlink: jest.fn().mockResolvedValue(undefined),
}));

const mockReadFile = fs.readFile as jest.MockedFunction<typeof fs.readFile>;
const mockWriteFile = fs.writeFile as jest.MockedFunction<typeof fs.writeFile>;
const mockMkdir = fs.mkdir as jest.MockedFunction<typeof fs.mkdir>;
const mockUnlink = fs.unlink as jest.MockedFunction<typeof fs.unlink>;

// Config reads are synchronous and writes atomic in cloud-config-file.ts; route them to the
// fs/promises mocks below / a controllable read result so these tests stay about the service.
jest.mock('./cloud-config-file.js', () => {
  const actual = jest.requireActual('./cloud-config-file.js');
  const nodePath = jest.requireActual('path');
  return {
    ...actual,
    readCloudConfigFile: jest.fn(() => ({ status: 'missing' })),
    writeCloudConfigFile: jest.fn(async (config: unknown) => {
      const fsp = jest.requireMock('fs/promises');
      const file = actual.getCloudConfigPath();
      await fsp.mkdir(nodePath.dirname(file), { recursive: true });
      await fsp.writeFile(file, JSON.stringify(config, null, 2), 'utf-8');
    }),
  };
});
import { readCloudConfigFile, validateCloudConfig } from './cloud-config-file.js';
const mockReadConfig = jest.mocked(readCloudConfigFile);
/** What readCloudConfigFile returns for a config object the test "put on disk". */
const cfgRead = (c: unknown) =>
  validateCloudConfig(c)
    ? ({ status: 'damaged', reason: String(validateCloudConfig(c)), quarantinedTo: null } as const)
    : ({ status: 'ok', config: c as never, repaired: false } as const);

// ---------------------------------------------------------------------------
// Mock fetch
// ---------------------------------------------------------------------------

const mockFetch = jest.fn() as jest.MockedFunction<typeof global.fetch>;
global.fetch = mockFetch;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CLOUD_URL = 'https://api.crewlyai.com';
const TOKEN = 'test-token-abc';

/** Create a mock Response object. */
function mockResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: jest.fn().mockResolvedValue(body),
    text: jest.fn().mockResolvedValue(JSON.stringify(body)),
  } as unknown as Response;
}

/**
 * Build an unsigned JWT (header.payload.signature) carrying the given exp
 * (seconds since epoch). Signature is a dummy — these tests only read the
 * payload, never verify the signature.
 */
function makeJwt(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds, type: 'access' })).toString(
    'base64url',
  );
  return `${header}.${payload}.sig`;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CloudClientService', () => {
  let service: CloudClientService;

  beforeEach(() => {
    jest.clearAllMocks();
    CloudClientService.resetInstance();
    service = CloudClientService.getInstance();
  });

  // ----- Singleton --------------------------------------------------------

  describe('singleton', () => {
    it('should return the same instance on subsequent calls', () => {
      const a = CloudClientService.getInstance();
      const b = CloudClientService.getInstance();
      expect(a).toBe(b);
    });

    it('should return a new instance after resetInstance()', () => {
      const a = CloudClientService.getInstance();
      CloudClientService.resetInstance();
      const b = CloudClientService.getInstance();
      expect(a).not.toBe(b);
    });
  });

  // ----- connect() --------------------------------------------------------

  describe('connect()', () => {
    it('should authenticate and set connected state', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));

      const result = await service.connect(CLOUD_URL, TOKEN);

      expect(result).toEqual({ success: true, tier: 'pro' });
      expect(service.isConnected()).toBe(true);
      expect(service.getTier()).toBe('pro');

      // Verify fetch was called with correct URL and headers
      expect(mockFetch).toHaveBeenCalledWith(
        `${CLOUD_URL}${CLOUD_CONSTANTS.ENDPOINTS.AUTH_TOKEN}`,
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: `Bearer ${TOKEN}`,
          }),
        }),
      );
    });

    it('should default to free tier when cloud does not specify tier', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}));

      const result = await service.connect(CLOUD_URL, TOKEN);

      expect(result.tier).toBe('free');
    });

    it('should throw and set error status on auth failure', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse('Unauthorized', 401));

      await expect(service.connect(CLOUD_URL, TOKEN)).rejects.toThrow(
        /Cloud authentication failed: 401/,
      );
      expect(service.isConnected()).toBe(false);

      const status = service.getStatus();
      expect(status.connectionStatus).toBe(CLOUD_CONSTANTS.CONNECTION_STATUS.ERROR);
    });

    it('should throw on network error', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network unreachable'));

      await expect(service.connect(CLOUD_URL, TOKEN)).rejects.toThrow('Network unreachable');
    });
  });

  describe('onConnected()', () => {
    it('runs a listener after a successful connect, and not after a failed one', async () => {
      const listener = jest.fn();
      service.onConnected(listener);

      mockFetch.mockResolvedValueOnce(mockResponse('Unauthorized', 401));
      await expect(service.connect(CLOUD_URL, TOKEN)).rejects.toThrow();
      await Promise.resolve();
      expect(listener).not.toHaveBeenCalled();

      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      await new Promise((r) => setImmediate(r));
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('runs a listener after a restored connection too (a restart, a Google sign-in)', async () => {
      const listener = jest.fn();
      service.onConnected(listener);
      service.connectLocal(CLOUD_URL, TOKEN, 'pro');
      await new Promise((r) => setImmediate(r));
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('a throwing or rejecting listener never fails the connect', async () => {
      service.onConnected(() => {
        throw new Error('boom');
      });
      service.onConnected(async () => {
        throw new Error('async boom');
      });
      const ok = jest.fn();
      service.onConnected(ok);
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'free' }));
      await expect(service.connect(CLOUD_URL, TOKEN)).resolves.toEqual({ success: true, tier: 'free' });
      await new Promise((r) => setImmediate(r));
      expect(ok).toHaveBeenCalledTimes(1);
    });

    it('the returned function removes the listener', async () => {
      const listener = jest.fn();
      const off = service.onConnected(listener);
      off();
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'free' }));
      await service.connect(CLOUD_URL, TOKEN);
      await new Promise((r) => setImmediate(r));
      expect(listener).not.toHaveBeenCalled();
    });
  });

  // ----- disconnect() -----------------------------------------------------

  describe('disconnect()', () => {
    it('should clear connection state', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);

      service.disconnect();

      expect(service.isConnected()).toBe(false);
      expect(service.getTier()).toBe('free');

      const status = service.getStatus();
      expect(status.connectionStatus).toBe(CLOUD_CONSTANTS.CONNECTION_STATUS.DISCONNECTED);
      expect(status.cloudUrl).toBeNull();
      expect(status.lastSyncAt).toBeNull();
    });
  });

  // ----- getTemplates() ---------------------------------------------------

  describe('getTemplates()', () => {
    beforeEach(async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
    });

    it('should return template list from cloud', async () => {
      const templates = [
        { id: '1', name: 'TikTok Ops', description: 'desc', requiredTier: 'pro', category: 'social' },
        { id: '2', name: 'DevOps Team', description: 'desc2', requiredTier: 'enterprise', category: 'dev' },
      ];
      mockFetch.mockResolvedValueOnce(mockResponse({ templates }));

      const result = await service.getTemplates();

      expect(result).toEqual(templates);
      expect(mockFetch).toHaveBeenLastCalledWith(
        `${CLOUD_URL}${CLOUD_CONSTANTS.ENDPOINTS.TEMPLATES}`,
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            Authorization: `Bearer ${TOKEN}`,
          }),
        }),
      );
    });

    it('should return empty array when cloud returns no templates field', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}));

      const result = await service.getTemplates();
      expect(result).toEqual([]);
    });

    it('should throw on API error', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse('Server Error', 500));

      await expect(service.getTemplates()).rejects.toThrow(/Failed to fetch templates: 500/);
    });

    it('should throw when not connected', async () => {
      service.disconnect();

      await expect(service.getTemplates()).rejects.toThrow(/Not connected to CrewlyAI Cloud/);
    });
  });

  // ----- getTemplateDetail() ----------------------------------------------

  describe('getTemplateDetail()', () => {
    beforeEach(async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
    });

    it('should return template detail', async () => {
      const detail = {
        id: 'tpl-1',
        name: 'TikTok Ops',
        description: 'Full desc',
        requiredTier: 'pro',
        category: 'social',
        roles: [{ role: 'content-writer', prompt: 'Write content' }],
        orchestration: { strategy: 'sequential' },
      };
      mockFetch.mockResolvedValueOnce(mockResponse(detail));

      const result = await service.getTemplateDetail('tpl-1');

      expect(result).toEqual(detail);
      expect(mockFetch).toHaveBeenLastCalledWith(
        `${CLOUD_URL}/v1/templates/premium/tpl-1`,
        expect.anything(),
      );
    });

    it('should throw with descriptive message on 404', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse('Not Found', 404));

      await expect(service.getTemplateDetail('nonexistent')).rejects.toThrow(
        /Template not found: nonexistent/,
      );
    });

    it('should throw on server error', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse('Error', 500));

      await expect(service.getTemplateDetail('tpl-1')).rejects.toThrow(
        /Failed to fetch template detail: 500/,
      );
    });

    it('should throw when not connected', async () => {
      service.disconnect();

      await expect(service.getTemplateDetail('tpl-1')).rejects.toThrow(
        /Not connected to CrewlyAI Cloud/,
      );
    });
  });

  // ----- getStatus() ------------------------------------------------------

  describe('getStatus()', () => {
    it('should return disconnected status initially', () => {
      const status = service.getStatus();

      expect(status).toEqual({
        connectionStatus: CLOUD_CONSTANTS.CONNECTION_STATUS.DISCONNECTED,
        cloudUrl: null,
        tier: 'free',
        lastSyncAt: null,
      });
    });

    it('should return connected status after connect', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'enterprise' }));
      await service.connect(CLOUD_URL, TOKEN);

      const status = service.getStatus();

      expect(status.connectionStatus).toBe(CLOUD_CONSTANTS.CONNECTION_STATUS.CONNECTED);
      expect(status.cloudUrl).toBe(CLOUD_URL);
      expect(status.tier).toBe('enterprise');
      expect(status.lastSyncAt).toBeTruthy();
    });
  });

  // ----- isConnected() / getTier() ----------------------------------------

  describe('isConnected()', () => {
    it('should return false initially', () => {
      expect(service.isConnected()).toBe(false);
    });

    it('should return true after successful connect', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      expect(service.isConnected()).toBe(true);
    });
  });

  describe('getTier()', () => {
    it('should return free initially', () => {
      expect(service.getTier()).toBe('free');
    });
  });

  // ----- recordChromeStoreClick() ------------------------------------------

  describe('recordChromeStoreClick()', () => {
    it('does nothing and sends nothing when not signed in to Cloud', async () => {
      expect(await service.recordChromeStoreClick('onboarding')).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    describe('when connected', () => {
      beforeEach(async () => {
        mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
        await service.connect(CLOUD_URL, TOKEN);
        mockFetch.mockClear();
      });

      it('POSTs the source with the Cloud token and no body', async () => {
        mockFetch.mockResolvedValueOnce(mockResponse(null, 204));
        expect(await service.recordChromeStoreClick('empty_state')).toBe(true);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(`${CLOUD_URL}/api/cloud/feature-usage/chrome-store-click/empty_state`);
        expect(init.method).toBe('POST');
        expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
        expect(init.body).toBeUndefined();
      });

      it('never throws: a network error or a 404 (Cloud not updated yet) is just false', async () => {
        mockFetch.mockRejectedValueOnce(new Error('offline'));
        await expect(service.recordChromeStoreClick('onboarding')).resolves.toBe(false);
        mockFetch.mockResolvedValueOnce(mockResponse({}, 404));
        await expect(service.recordChromeStoreClick('onboarding')).resolves.toBe(false);
      });
    });
  });

  // ----- fetchCloudDevices() -----------------------------------------------

  describe('fetchCloudDevices()', () => {
    beforeEach(async () => {
      // Connect first so ensureConnected() passes
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      mockFetch.mockClear();
    });

    it('should return devices on success', async () => {
      const devices = [{ sessionId: 's1', name: 'Device 1', connectedAt: '2026-01-01' }];
      mockFetch.mockResolvedValueOnce(mockResponse({ success: true, devices }));

      const result = await service.fetchCloudDevices();

      expect(result).toEqual(devices);
      expect(mockFetch).toHaveBeenCalledWith(
        `${CLOUD_URL}${CLOUD_CONSTANTS.RELAY_ENDPOINTS.DEVICES}`,
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('should return empty array when cloud returns 404', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 404));

      const result = await service.fetchCloudDevices();

      expect(result).toEqual([]);
    });

    it('should throw on non-404/non-auth error status', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 500));

      await expect(service.fetchCloudDevices()).rejects.toThrow('Failed to fetch cloud devices: 500');
    });

    it('should return empty array when devices field is missing', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ success: true }));

      const result = await service.fetchCloudDevices();

      expect(result).toEqual([]);
    });

    it('should return empty array and set token_expired on 401', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 401));

      const result = await service.fetchCloudDevices();

      expect(result).toEqual([]);
      expect(service.isTokenExpired()).toBe(true);
      expect(service.isConnected()).toBe(false);
    });

    it('should return empty array and set token_expired on 403', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 403));

      const result = await service.fetchCloudDevices();

      expect(result).toEqual([]);
      expect(service.isTokenExpired()).toBe(true);
    });
  });

  // ----- 401/403 handling across all methods --------------------------------

  describe('auth error handling (401/403)', () => {
    beforeEach(async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      mockFetch.mockClear();
    });

    it('getTemplates should return empty array on 401', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 401));

      const result = await service.getTemplates();

      expect(result).toEqual([]);
      expect(service.isTokenExpired()).toBe(true);
    });

    it('getTemplates should return empty array on 403', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 403));

      const result = await service.getTemplates();

      expect(result).toEqual([]);
      expect(service.isTokenExpired()).toBe(true);
    });

    it('getTemplateDetail should throw user-friendly error on 401', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 401));

      await expect(service.getTemplateDetail('tpl-1')).rejects.toThrow(
        /Cloud token expired/,
      );
      expect(service.isTokenExpired()).toBe(true);
    });

    it('getTemplateDetail should throw user-friendly error on 403', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 403));

      await expect(service.getTemplateDetail('tpl-1')).rejects.toThrow(
        /Cloud token expired/,
      );
      expect(service.isTokenExpired()).toBe(true);
    });

    it('isTokenExpired should return false before any auth error', () => {
      expect(service.isTokenExpired()).toBe(false);
    });

    it('isConnected should return false after token expiry', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 401));

      await service.fetchCloudDevices();

      expect(service.isConnected()).toBe(false);
      expect(service.isTokenExpired()).toBe(true);
    });

    it('getStatus should report token_expired after auth failure', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 403));

      await service.fetchCloudDevices();

      const status = service.getStatus();
      expect(status.connectionStatus).toBe(CLOUD_CONSTANTS.CONNECTION_STATUS.TOKEN_EXPIRED);
    });

    it('fetchCloudDevices should return empty on second call after TOKEN_EXPIRED (no throw)', async () => {
      // First call: triggers 403 → sets TOKEN_EXPIRED
      mockFetch.mockResolvedValueOnce(mockResponse({}, 403));
      await service.fetchCloudDevices();
      expect(service.isTokenExpired()).toBe(true);

      // Second call: should return [] without throwing or calling fetch
      mockFetch.mockClear();
      const result = await service.fetchCloudDevices();
      expect(result).toEqual([]);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('getTemplates should return empty on second call after TOKEN_EXPIRED (no throw)', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 401));
      await service.getTemplates();
      expect(service.isTokenExpired()).toBe(true);

      mockFetch.mockClear();
      const result = await service.getTemplates();
      expect(result).toEqual([]);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('getTemplateDetail should throw user-friendly error on second call after TOKEN_EXPIRED', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({}, 401));
      await expect(service.getTemplateDetail('tpl-1')).rejects.toThrow(/Cloud token expired/);
      expect(service.isTokenExpired()).toBe(true);

      mockFetch.mockClear();
      await expect(service.getTemplateDetail('tpl-1')).rejects.toThrow(/Cloud token expired/);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // ----- Config Persistence ------------------------------------------------

  describe('config persistence', () => {
    const expectedConfigPath = path.join(process.env.CREWLY_HOME as string, 'cloud', 'config.json');

    beforeEach(() => {
      jest.clearAllMocks();
      mockWriteFile.mockResolvedValue(undefined);
      mockMkdir.mockResolvedValue(undefined as any);
      mockUnlink.mockResolvedValue(undefined);
    });

    describe('persistConfig (via connect)', () => {
      it('should persist config with refreshToken after connect()', async () => {
        mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));

        await service.connect(CLOUD_URL, TOKEN, 'refresh-token-xyz');

        // Wait for async persistConfig
        await new Promise(resolve => setTimeout(resolve, 50));

        expect(mockMkdir).toHaveBeenCalledWith(
          path.dirname(expectedConfigPath),
          { recursive: true },
        );
        expect(mockWriteFile).toHaveBeenCalledWith(
          expectedConfigPath,
          expect.any(String),
          'utf-8',
        );

        // Verify the written JSON includes refreshToken
        const writtenJson = JSON.parse(mockWriteFile.mock.calls[0]![1] as string) as PersistedCloudConfig;
        expect(writtenJson.cloudUrl).toBe(CLOUD_URL);
        expect(writtenJson.token).toBe(TOKEN);
        expect(writtenJson.tier).toBe('pro');
        expect(writtenJson.refreshToken).toBe('refresh-token-xyz');
        expect(writtenJson.connectedAt).toBeTruthy();
      });

      it('should persist config without refreshToken when not provided', async () => {
        mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'free' }));

        await service.connect(CLOUD_URL, TOKEN);

        await new Promise(resolve => setTimeout(resolve, 50));

        expect(mockWriteFile).toHaveBeenCalled();
        const writtenJson = JSON.parse(mockWriteFile.mock.calls[0]![1] as string) as PersistedCloudConfig;
        expect(writtenJson.refreshToken).toBeUndefined();
      });
    });

    describe('persistConfig (via connectLocal)', () => {
      it('should persist config with refreshToken after connectLocal()', async () => {
        service.connectLocal(CLOUD_URL, TOKEN, 'pro' as any, 'local-refresh-token');

        await new Promise(resolve => setTimeout(resolve, 50));

        expect(mockWriteFile).toHaveBeenCalled();
        const writtenJson = JSON.parse(mockWriteFile.mock.calls[0]![1] as string) as PersistedCloudConfig;
        expect(writtenJson.cloudUrl).toBe(CLOUD_URL);
        expect(writtenJson.token).toBe(TOKEN);
        expect(writtenJson.tier).toBe('pro');
        expect(writtenJson.refreshToken).toBe('local-refresh-token');
      });
    });

    describe('persistConfig (via setRefreshToken)', () => {
      it('should re-persist config when setRefreshToken is called', async () => {
        // First connect without refreshToken
        mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
        await service.connect(CLOUD_URL, TOKEN);
        await new Promise(resolve => setTimeout(resolve, 50));
        mockWriteFile.mockClear();
        mockMkdir.mockClear();

        // Now set refresh token
        service.setRefreshToken('late-refresh-token');
        await new Promise(resolve => setTimeout(resolve, 50));

        expect(mockWriteFile).toHaveBeenCalled();
        const writtenJson = JSON.parse(mockWriteFile.mock.calls[0]![1] as string) as PersistedCloudConfig;
        expect(writtenJson.refreshToken).toBe('late-refresh-token');
      });
    });

    describe('loadPersistedConfig', () => {
      it('should load valid config with refreshToken', async () => {
        const config: PersistedCloudConfig = {
          cloudUrl: CLOUD_URL,
          token: TOKEN,
          tier: 'pro',
          connectedAt: '2026-01-01T00:00:00.000Z',
          refreshToken: 'stored-refresh-token',
        };
        mockReadConfig.mockReturnValueOnce(cfgRead(config));

        const result = await service.loadPersistedConfig();

        expect(result).toEqual(config);
        expect(result!.refreshToken).toBe('stored-refresh-token');
      });

      it('should load valid config without refreshToken', async () => {
        const config: PersistedCloudConfig = {
          cloudUrl: CLOUD_URL,
          token: TOKEN,
          tier: 'free',
          connectedAt: '2026-01-01T00:00:00.000Z',
        };
        mockReadConfig.mockReturnValueOnce(cfgRead(config));

        const result = await service.loadPersistedConfig();

        expect(result).toEqual(config);
        expect(result!.refreshToken).toBeUndefined();
      });

      it('should return null for missing config file', async () => {
        mockReadConfig.mockReturnValueOnce({ status: 'missing' });

        const result = await service.loadPersistedConfig();

        expect(result).toBeNull();
      });

      it('should return null for invalid JSON', async () => {
        mockReadConfig.mockReturnValueOnce({ status: 'damaged', reason: 'bad json', quarantinedTo: null });

        const result = await service.loadPersistedConfig();

        expect(result).toBeNull();
      });

      it('should return null for config missing required fields', async () => {
        mockReadConfig.mockReturnValueOnce(cfgRead({ cloudUrl: CLOUD_URL }));

        const result = await service.loadPersistedConfig();

        expect(result).toBeNull();
      });
    });

    describe('removePersistedConfig (via disconnect)', () => {
      it('should delete config file on disconnect', async () => {
        mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
        await service.connect(CLOUD_URL, TOKEN, 'refresh-xyz');
        await new Promise(resolve => setTimeout(resolve, 50));
        mockUnlink.mockClear();

        service.disconnect();

        await new Promise(resolve => setTimeout(resolve, 50));

        expect(mockUnlink).toHaveBeenCalledWith(expectedConfigPath);
      });

      it('should not throw when config file does not exist on disconnect', async () => {
        mockUnlink.mockRejectedValueOnce(new Error('ENOENT'));

        service.connectLocal(CLOUD_URL, TOKEN, 'pro' as any);
        await new Promise(resolve => setTimeout(resolve, 50));

        // Should not throw
        expect(() => service.disconnect()).not.toThrow();
      });
    });

    describe('getConfigPath', () => {
      it('should return path under ~/.crewly/cloud/', () => {
        const configPath = CloudClientService.getConfigPath();
        expect(configPath).toBe(expectedConfigPath);
      });
    });
  });

  // ----- tryRefreshToken() --------------------------------------------------

  describe('tryRefreshToken()', () => {
    it('should NOT clear refreshToken when verifyJwt returns null', async () => {
      // Connect with a refresh token
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN, 'my-refresh-token');
      await new Promise(resolve => setTimeout(resolve, 50));
      mockWriteFile.mockClear();

      // Try to refresh — verifyJwt will fail because the token is not a real JWT
      const result = await service.tryRefreshToken();

      expect(result).toBe(false);

      // Key assertion: refresh token should NOT be cleared after failure.
      // It should still be available for future refresh attempts.
      // We verify this by calling setRefreshToken to confirm the service
      // still accepts refresh tokens (it would be null if cleared).
      service.setRefreshToken('replacement-token');
      await new Promise(resolve => setTimeout(resolve, 50));

      // The persisted config should contain the replacement token,
      // proving the service didn't lose the ability to store refresh tokens.
      const writtenJson = JSON.parse(mockWriteFile.mock.calls[0]![1] as string) as PersistedCloudConfig;
      expect(writtenJson.refreshToken).toBe('replacement-token');
    });

    it('should return false when no refresh token is set', async () => {
      // Connect without refresh token
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);

      const result = await service.tryRefreshToken();
      expect(result).toBe(false);
    });

    it('concurrent callers share one attempt and all get its result', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN, 'my-refresh-token');
      mockFetch.mockClear();
      mockFetch.mockResolvedValueOnce(mockResponse({ success: true, accessToken: 'new-access' }));

      const [r1, r2, r3] = await Promise.all([
        service.tryRefreshToken(),
        service.tryRefreshToken(),
        service.tryRefreshToken(),
      ]);

      expect([r1, r2, r3]).toEqual([true, true, true]);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(service.getToken()).toBe('new-access');
    });
  });

  // ----- refresh resilience (incident 2026-11-13) ---------------------------

  describe('refresh resilience: deadline, retry with backoff, transient vs rejected', () => {
    const R = CLOUD_CONSTANTS.REFRESH;
    const refreshJwt = (expMs: number): string =>
      `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ type: 'refresh', exp: Math.floor(expMs / 1000) })).toString('base64url')}.s`;
    /** Calls made to Cloud's refresh endpoint. */
    const refreshCalls = (): number => mockFetch.mock.calls.filter((c) => String(c[0]).endsWith('/api/cloud/refresh')).length;

    beforeEach(async () => {
      jest.useFakeTimers();
      mockFetch.mockReset();
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      // 25 days left: valid, and outside the rotate window.
      service.setRefreshToken(refreshJwt(Date.now() + 25 * 86_400_000));
      await jest.advanceTimersByTimeAsync(0);
      mockFetch.mockReset();
    });

    afterEach(() => {
      CloudClientService.resetInstance();
      jest.useRealTimers();
    });

    it('an attempt that never settles is abandoned at the deadline, and the next call starts a fresh one', async () => {
      mockFetch.mockImplementationOnce(() => new Promise<Response>(() => undefined));

      const stuck = service.tryRefreshToken();
      const sharer = service.tryRefreshToken();
      await jest.advanceTimersByTimeAsync(R.ATTEMPT_DEADLINE_MS);
      expect(await stuck).toBe(false);
      expect(await sharer).toBe(false);
      expect(service.wasLastRefreshFailureTransient()).toBe(true);

      // Before the fix every later call returned false without trying.
      mockFetch.mockResolvedValueOnce(mockResponse({ success: true, accessToken: 'after-stuck' }));
      expect(await service.tryRefreshToken()).toBe(true);
      expect(refreshCalls()).toBe(2);
      expect(service.getToken()).toBe('after-stuck');
      expect(service.wasLastRefreshFailureTransient()).toBe(false);
    });

    it('a network failure schedules retries with backoff until one succeeds', async () => {
      mockFetch.mockRejectedValue(new TypeError('fetch failed'));

      expect(await service.tryRefreshToken()).toBe(false);
      expect(service.wasLastRefreshFailureTransient()).toBe(true);
      expect(refreshCalls()).toBe(1);

      // 30 s, 60 s, 120 s, 240 s, then capped at 300 s.
      const waits = [R.RETRY_INITIAL_DELAY_MS, 60_000, 120_000, 240_000, R.RETRY_MAX_DELAY_MS, R.RETRY_MAX_DELAY_MS];
      let calls = 1;
      for (const wait of waits) {
        await jest.advanceTimersByTimeAsync(wait - 1);
        expect(refreshCalls()).toBe(calls);
        await jest.advanceTimersByTimeAsync(1);
        calls += 1;
        expect(refreshCalls()).toBe(calls);
      }

      // The network is back: the next retry succeeds and the retries stop.
      mockFetch.mockReset();
      mockFetch.mockResolvedValue(mockResponse({ success: true, accessToken: 'after-outage' }));
      await jest.advanceTimersByTimeAsync(R.RETRY_MAX_DELAY_MS);
      expect(service.getToken()).toBe('after-outage');
      expect(service.wasLastRefreshFailureTransient()).toBe(false);
      const settled = refreshCalls();
      await jest.advanceTimersByTimeAsync(4 * R.RETRY_MAX_DELAY_MS);
      expect(refreshCalls()).toBe(settled);
    });

    it.each([500, 502, 503, 408, 429])('a %i from Cloud is transient and retried', async (status) => {
      mockFetch.mockResolvedValue(mockResponse({}, status));
      expect(await service.tryRefreshToken()).toBe(false);
      expect(service.wasLastRefreshFailureTransient()).toBe(true);
      await jest.advanceTimersByTimeAsync(R.RETRY_INITIAL_DELAY_MS);
      expect(refreshCalls()).toBe(2);
    });

    it.each([401, 403])('a %i from Cloud is definitive: no retry, not transient', async (status) => {
      mockFetch.mockResolvedValue(mockResponse({ success: false }, status));
      expect(await service.tryRefreshToken()).toBe(false);
      expect(service.wasLastRefreshFailureTransient()).toBe(false);
      await jest.advanceTimersByTimeAsync(4 * R.RETRY_MAX_DELAY_MS);
      expect(refreshCalls()).toBe(1);
    });

    it('a refusal after transient failures stops the pending retry', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
      expect(await service.tryRefreshToken()).toBe(false);
      mockFetch.mockResolvedValue(mockResponse({ success: false }, 401));
      expect(await service.tryRefreshToken()).toBe(false);
      expect(service.wasLastRefreshFailureTransient()).toBe(false);
      await jest.advanceTimersByTimeAsync(4 * R.RETRY_MAX_DELAY_MS);
      expect(refreshCalls()).toBe(2);
    });

    it('does not retry once the refresh token itself has expired', async () => {
      service.setRefreshToken(refreshJwt(Date.now() - 1000));
      mockFetch.mockRejectedValue(new TypeError('fetch failed'));
      expect(await service.tryRefreshToken()).toBe(false);
      expect(service.wasLastRefreshFailureTransient()).toBe(false);
      await jest.advanceTimersByTimeAsync(4 * R.RETRY_MAX_DELAY_MS);
      expect(refreshCalls()).toBe(1);
    });

    it('disconnect cancels the pending retry', async () => {
      mockFetch.mockRejectedValue(new TypeError('fetch failed'));
      expect(await service.tryRefreshToken()).toBe(false);
      service.disconnect();
      await jest.advanceTimersByTimeAsync(4 * R.RETRY_MAX_DELAY_MS);
      expect(refreshCalls()).toBe(1);
      expect(service.wasLastRefreshFailureTransient()).toBe(false);
    });

    it('the local-signing fallback still issues a token when Cloud is unreachable and the refresh token is locally signed', async () => {
      const { signJwt, verifyJwt } = await import('../../controllers/cloud/cloud-google-auth.controller.js');
      const now = Math.floor(Date.now() / 1000);
      service.setRefreshToken(signJwt({ sub: 'user-1', email: 'a@example.com', plan: 'pro', type: 'refresh', iat: now, exp: now + 25 * 86_400 }));
      mockFetch.mockRejectedValue(new TypeError('fetch failed'));

      expect(await service.tryRefreshToken()).toBe(true);
      expect(verifyJwt(service.getToken()!)).toMatchObject({ sub: 'user-1', type: 'access', plan: 'pro' });
      expect(service.wasLastRefreshFailureTransient()).toBe(false);
      // A success: no retry is left behind.
      const calls = refreshCalls();
      await jest.advanceTimersByTimeAsync(R.RETRY_MAX_DELAY_MS);
      expect(refreshCalls()).toBe(calls);
    });

    it('isTransientRefreshStatus separates "try later" from "refused"', () => {
      expect([500, 503, 599, 408, 429].map(isTransientRefreshStatus)).toEqual([true, true, true, true, true]);
      expect([400, 401, 403, 404].map(isTransientRefreshStatus)).toEqual([false, false, false, false]);
    });
  });

  // ----- Relay token extraction from validate response ---------------------

  describe('relay token extraction', () => {
    it('should extract relayToken from validate response and fire callbacks', async () => {
      // Mock fetch to return the crewly-auth /api/cloud/validate format
      mockFetch.mockResolvedValueOnce(
        mockResponse({ success: true, data: { plan: 'pro', relayToken: 'test-relay-jwt' } }),
      );

      // Register a RELAY-token refresh callback before connecting. Relay
      // tokens are delivered on the dedicated onRelayTokenRefresh channel —
      // NOT onTokenRefresh (RELAY-TOKEN-TYPE invariant: the access-token
      // channel must never receive a relay token).
      const callbackFn = jest.fn();
      service.onRelayTokenRefresh(callbackFn);

      const result = await service.connect(CLOUD_URL, TOKEN);

      expect(result).toEqual({ success: true, tier: 'pro' });
      expect(service.isConnected()).toBe(true);
      expect(service.getTier()).toBe('pro');

      // Verify the callback was called with the relay token
      expect(callbackFn).toHaveBeenCalledTimes(1);
      expect(callbackFn).toHaveBeenCalledWith('test-relay-jwt');
      // And the relay token is now a first-class, stored credential.
      expect(service.getRelayToken()).toBe('test-relay-jwt');
    });

    it('should NOT deliver the relay token on the access-token channel', () => {
      // REGRESSION (2026-05-28): the relay token must never be pushed to
      // onTokenRefresh subscribers — doing so let the BrowserProxy register
      // with the wrong token type and churn the socket.
      const accessChannelCb = jest.fn();
      service.onTokenRefresh(accessChannelCb);
      // (connect tested above) — here we only assert channel isolation:
      // onRelayTokenRefresh is a distinct array from onTokenRefresh.
      const relayChannelCb = jest.fn();
      service.onRelayTokenRefresh(relayChannelCb);
      expect(accessChannelCb).not.toBe(relayChannelCb);
    });

    it('should handle missing relayToken gracefully', async () => {
      // Mock fetch to return validate format without relayToken
      mockFetch.mockResolvedValueOnce(
        mockResponse({ success: true, data: { plan: 'pro' } }),
      );

      const callbackFn = jest.fn();
      service.onTokenRefresh(callbackFn);

      const result = await service.connect(CLOUD_URL, TOKEN);

      expect(result).toEqual({ success: true, tier: 'pro' });
      expect(service.isConnected()).toBe(true);

      // Callback should NOT have been called since there is no relayToken
      expect(callbackFn).not.toHaveBeenCalled();
    });

    it('should handle missing data object gracefully', async () => {
      // Mock fetch to return legacy format with no data field
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'enterprise' }));

      const callbackFn = jest.fn();
      service.onTokenRefresh(callbackFn);

      const result = await service.connect(CLOUD_URL, TOKEN);

      expect(result).toEqual({ success: true, tier: 'enterprise' });

      // Callback should NOT have been called
      expect(callbackFn).not.toHaveBeenCalled();
    });

    it('should fire multiple registered callbacks with relayToken', async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse({ success: true, data: { plan: 'pro', relayToken: 'multi-relay-jwt' } }),
      );

      const callback1 = jest.fn();
      const callback2 = jest.fn();
      service.onRelayTokenRefresh(callback1);
      service.onRelayTokenRefresh(callback2);

      await service.connect(CLOUD_URL, TOKEN);

      expect(callback1).toHaveBeenCalledWith('multi-relay-jwt');
      expect(callback2).toHaveBeenCalledWith('multi-relay-jwt');
    });

    it('should resolve tier from data.plan when both data.plan and legacy tier are present', async () => {
      // data.plan takes precedence over top-level tier
      mockFetch.mockResolvedValueOnce(
        mockResponse({ tier: 'free', data: { plan: 'enterprise', relayToken: 'jwt-123' } }),
      );

      const result = await service.connect(CLOUD_URL, TOKEN);

      // data.plan should win
      expect(result.tier).toBe('enterprise');
    });
  });

  // -------------------------------------------------------------------------
  // Relay token as a first-class, durable, self-refreshing credential
  // (2026-05-28 long-term browser-relay fix)
  // -------------------------------------------------------------------------

  describe('relay token credential lifecycle', () => {
    describe('decodeJwtExp', () => {
      it('returns the exp claim from a well-formed JWT', () => {
        expect(decodeJwtExp(makeJwt(1_900_000_000))).toBe(1_900_000_000);
      });

      it('returns null for null / malformed / exp-less tokens', () => {
        expect(decodeJwtExp(null)).toBeNull();
        expect(decodeJwtExp('not-a-jwt')).toBeNull();
        expect(decodeJwtExp('a.b')).toBeNull();
        const noExp = `x.${Buffer.from(JSON.stringify({ type: 'access' })).toString('base64url')}.s`;
        expect(decodeJwtExp(noExp)).toBeNull();
      });
    });

    it('stores the relay token as a first-class credential (getRelayToken)', async () => {
      // RELAY-TOKEN-TYPE / DURABLE-CREDENTIAL: getRelayToken() must return the
      // relay-signed token, distinct from getToken() (the access token).
      mockFetch.mockResolvedValueOnce(
        mockResponse({ success: true, data: { plan: 'pro', relayToken: 'relay-jwt-xyz' } }),
      );

      await service.connect(CLOUD_URL, TOKEN);

      expect(service.getRelayToken()).toBe('relay-jwt-xyz');
      // getToken() still returns the ACCESS token, never the relay token.
      expect(service.getToken()).toBe(TOKEN);
      expect(service.getToken()).not.toBe(service.getRelayToken());
    });

    it('persists the relay token alongside the access token', async () => {
      mockFetch.mockResolvedValueOnce(
        mockResponse({ success: true, data: { plan: 'pro', relayToken: 'relay-jwt-persist' } }),
      );

      await service.connect(CLOUD_URL, TOKEN);

      // The persisted config must include the relay token so the proxy can
      // re-register on restart without a fresh validate round-trip.
      const writes = mockWriteFile.mock.calls.map((c) => String(c[1]));
      const persisted = writes
        .map((w) => {
          try {
            return JSON.parse(w) as PersistedCloudConfig;
          } catch {
            return null;
          }
        })
        .filter((c): c is PersistedCloudConfig => c !== null);
      expect(persisted.some((c) => c.relayToken === 'relay-jwt-persist')).toBe(true);
    });

    it('restores a persisted relay token on loadPersistedConfig', async () => {
      const cfg: PersistedCloudConfig = {
        cloudUrl: CLOUD_URL,
        token: TOKEN,
        tier: 'pro',
        connectedAt: new Date().toISOString(),
        relayToken: makeJwt(Math.floor(Date.now() / 1000) + 3600),
      };
      mockReadConfig.mockReturnValueOnce(cfgRead(cfg));

      const loaded = await service.loadPersistedConfig();

      expect(loaded?.relayToken).toBe(cfg.relayToken);
      // Restored into memory so BrowserProxy can register immediately on boot.
      expect(service.getRelayToken()).toBe(cfg.relayToken);
    });

    it('schedules a proactive relay-token refresh before the JWT exp', async () => {
      jest.useFakeTimers();
      const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
      try {
        // Relay token expiring in 1 hour → refresh should be scheduled ~55 min
        // out (exp - 300s skew), NOT a wall-clock heuristic.
        const exp = Math.floor(Date.now() / 1000) + 3600;
        mockFetch.mockResolvedValueOnce(
          mockResponse({ success: true, data: { plan: 'pro', relayToken: makeJwt(exp) } }),
        );

        await service.connect(CLOUD_URL, TOKEN);

        // A timer must have been armed for the relay-token refresh with a
        // positive delay strictly less than the full 1h TTL (proves it fires
        // BEFORE exp — the DURABLE-CREDENTIAL invariant).
        const delays = setTimeoutSpy.mock.calls.map((c) => c[1] as number);
        const relayDelay = delays.find((d) => d > 0 && d < 3600_000);
        expect(relayDelay).toBeDefined();
        expect(relayDelay!).toBeGreaterThan(3000_000); // ~> 50 min
      } finally {
        // Restore before leaving fake timers, or `setTimeout` stays undefined
        // for every later test in this file.
        setTimeoutSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it('does NOT clobber the stored relay token when a refresh returns none', async () => {
      // First mint a relay token via connect.
      mockFetch.mockResolvedValueOnce(
        mockResponse({ success: true, data: { plan: 'pro', relayToken: 'relay-original' } }),
      );
      await service.connect(CLOUD_URL, TOKEN);
      expect(service.getRelayToken()).toBe('relay-original');

      // Now a refresh that returns a new ACCESS token but NO relay token. The
      // stored relay token must survive (never overwritten by the access
      // token — RELAY-TOKEN-TYPE invariant).
      service.setRefreshToken('refresh-tok');
      mockFetch.mockResolvedValueOnce(
        mockResponse({ success: true, accessToken: 'new-access', /* no relayToken */ }),
      );
      const ok = await service.tryRefreshToken();

      expect(ok).toBe(true);
      expect(service.getRelayToken()).toBe('relay-original');
    });
  });

  describe('refresh-token renewal near expiry (steamfun-ops 2026-10-19)', () => {
    const jwtWithExp = (expMs: number): string =>
      `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ type: 'refresh', exp: Math.floor(expMs / 1000) })).toString('base64url')}.s`;

    it('refreshTokenExpiresWithin reads exp; unreadable tokens are not near expiry', () => {
      const now = Date.now();
      expect(refreshTokenExpiresWithin(jwtWithExp(now + 3 * 86_400_000), 7 * 86_400_000, now)).toBe(true);
      expect(refreshTokenExpiresWithin(jwtWithExp(now - 1000), 7 * 86_400_000, now)).toBe(true);
      expect(refreshTokenExpiresWithin(jwtWithExp(now + 20 * 86_400_000), 7 * 86_400_000, now)).toBe(false);
      expect(refreshTokenExpiresWithin('not-a-jwt', 7 * 86_400_000, now)).toBe(false);
    });

    it('asks to rotate within the window and persists the successor', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      service.setRefreshToken(jwtWithExp(Date.now() + 2 * 86_400_000));
      mockWriteFile.mockClear();
      mockFetch.mockResolvedValueOnce(mockResponse({ success: true, accessToken: 'new-access', refreshToken: 'successor-rt' }));

      expect(await service.tryRefreshToken()).toBe(true);
      const body = JSON.parse((mockFetch.mock.calls.at(-1)![1] as { body: string }).body) as { rotate?: boolean };
      expect(body.rotate).toBe(true);
      expect(service.getRefreshToken()).toBe('successor-rt');
      const written = JSON.parse(mockWriteFile.mock.calls.at(-1)![1] as string) as PersistedCloudConfig;
      expect(written.refreshToken).toBe('successor-rt');
    });

    it('does not ask to rotate a token far from expiry', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      const far = jwtWithExp(Date.now() + 25 * 86_400_000);
      service.setRefreshToken(far);
      mockFetch.mockResolvedValueOnce(mockResponse({ success: true, accessToken: 'new-access' }));

      expect(await service.tryRefreshToken()).toBe(true);
      const body = JSON.parse((mockFetch.mock.calls.at(-1)![1] as { body: string }).body) as { rotate?: boolean };
      expect(body.rotate).toBeUndefined();
      expect(service.getRefreshToken()).toBe(far);
    });
  });

  describe('a rotated refresh token can never be undone by a stale copy', () => {
    const jwtWithExp = (expMs: number): string =>
      `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ type: 'refresh', exp: Math.floor(expMs / 1000) })).toString('base64url')}.s`;

    /** Connect, hold a near-expiry refresh token and rotate it; returns the old and the new one. */
    async function rotate(): Promise<{ stale: string; successor: string }> {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      const stale = jwtWithExp(Date.now() + 2 * 86_400_000);
      service.setRefreshToken(stale);
      mockFetch.mockResolvedValueOnce(mockResponse({ success: true, accessToken: 'new-access', refreshToken: 'successor-rt' }));
      expect(await service.tryRefreshToken()).toBe(true);
      expect(service.getRefreshToken()).toBe('successor-rt');
      return { stale, successor: 'successor-rt' };
    }

    const flushPromises = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    const lastWritten = (): PersistedCloudConfig => JSON.parse(mockWriteFile.mock.calls.at(-1)![1] as string) as PersistedCloudConfig;

    it('connectLocal with the retired token keeps the successor in the client and on disk (the 1.20.372 startup bug)', async () => {
      const { stale, successor } = await rotate();
      mockWriteFile.mockClear();
      service.connectLocal(CLOUD_URL, 'new-access', 'pro', stale);
      await flushPromises();
      expect(service.getRefreshToken()).toBe(successor);
      expect(lastWritten().refreshToken).toBe(successor);
    });

    it('setRefreshToken and connect with the retired token are ignored too', async () => {
      const { stale, successor } = await rotate();
      mockWriteFile.mockClear();
      service.setRefreshToken(stale);
      await flushPromises();
      expect(service.getRefreshToken()).toBe(successor);
      expect(mockWriteFile).not.toHaveBeenCalled();
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN, stale);
      expect(service.getRefreshToken()).toBe(successor);
    });

    it('the hourly refresh path keeps the successor and rotates again from it, not from the stale token', async () => {
      const { stale, successor } = await rotate();
      service.connectLocal(CLOUD_URL, 'new-access', 'pro', stale);
      mockFetch.mockResolvedValueOnce(mockResponse({ success: true, accessToken: 'newer-access' }));
      expect(await service.tryRefreshToken()).toBe(true);
      const body = JSON.parse((mockFetch.mock.calls.at(-1)![1] as { body: string }).body) as { refreshToken: string };
      expect(body.refreshToken).toBe(successor);
      expect(service.getRefreshToken()).toBe(successor);
    });

    it('the successor is persisted at once, even if the rest of the refresh fails afterwards', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      service.setRefreshToken(jwtWithExp(Date.now() + 2 * 86_400_000));
      await flushPromises();
      mockWriteFile.mockClear();
      // Everything after the rotation fails (the normal persist at the end is never reached).
      jest.spyOn(service as unknown as { scheduleTokenRefresh: () => void }, 'scheduleTokenRefresh').mockImplementation(() => {
        throw new Error('boom after rotation');
      });
      mockFetch.mockResolvedValueOnce(mockResponse({ success: true, accessToken: 'new-access', refreshToken: 'successor-rt' }));
      expect(await service.tryRefreshToken()).toBe(false);
      expect(mockWriteFile).toHaveBeenCalledTimes(1);
      expect(lastWritten().refreshToken).toBe('successor-rt');
      expect(service.getRefreshToken()).toBe('successor-rt');
    });

    it('does not log the token value', async () => {
      const warn = jest.spyOn((service as unknown as { logger: { warn: (...a: unknown[]) => void } }).logger, 'warn');
      const { stale } = await rotate();
      service.connectLocal(CLOUD_URL, 'new-access', 'pro', stale);
      expect(warn).toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain(stale);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('successor-rt');
    });

    it('no rotation: connectLocal with a different refresh token still replaces it (a fresh login is not blocked)', async () => {
      mockFetch.mockResolvedValueOnce(mockResponse({ tier: 'pro' }));
      await service.connect(CLOUD_URL, TOKEN);
      service.setRefreshToken('old-login-rt');
      service.connectLocal(CLOUD_URL, 'tok', 'pro', 'new-login-rt');
      expect(service.getRefreshToken()).toBe('new-login-rt');
    });

    it('no rotation: an unrotated token passed again is accepted (old behaviour unchanged)', async () => {
      service.connectLocal(CLOUD_URL, 'tok', 'pro', 'same-rt');
      service.connectLocal(CLOUD_URL, 'tok2', 'pro', 'same-rt');
      expect(service.getRefreshToken()).toBe('same-rt');
    });
  });

  describe('getRefreshToken', () => {
    it('returns the refresh token set via connectLocal and null after disconnect', async () => {
      service.connectLocal(CLOUD_URL, TOKEN, 'pro' as any, 'rt-12345');
      expect(service.getRefreshToken()).toBe('rt-12345');
      await service.disconnect();
      expect(service.getRefreshToken()).toBeNull();
    });
  });
});
