jest.mock('../constants.js', () => ({ DEFAULT_WEB_PORT: 3000 }));
jest.mock('chalk', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => { const fn = (s: string) => s; return new Proxy(fn, { get: () => fn, apply: (_t: unknown, _this: unknown, a: string[]) => a[0] }); } }),
}));
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: (...a: unknown[]) => mockGet(...a), post: (...a: unknown[]) => mockPost(...a), isAxiosError: (e: { isAxios?: boolean }) => !!e?.isAxios },
}));

import {
  keysyncApproveCommand, keysyncEnableCommand, keysyncLeaveCommand, keysyncRejectCommand, keysyncRestoreReplacedCommand, keysyncRevokeCommand, keysyncStatusCommand, printStatus,
  backendUrl, type KeysyncStatusData,
} from './keysync.js';

const status: KeysyncStatusData = {
  state: 'active', fingerprint: 'AAAA-BBBB-CCCC-DDDD', genesis: { deviceName: 'Mac mini', fingerprint: 'EEEE-FFFF-GGGG-HHHH' },
  machines: [
    { machineId: 'A', deviceName: 'Mac mini', state: 'this-machine', fingerprint: 'AAAA-BBBB-CCCC-DDDD', isGenesis: true },
    { machineId: 'B', deviceName: 'MacBook', state: 'pending', fingerprint: 'JJJJ-KKKK-LLLL-MMMM', isGenesis: false },
  ],
  updatesMissing: true, replacedCount: 2, lastError: 'send: 502',
};

describe('crewly keysync', () => {
  let out: string[];
  const savedPort = process.env.WEB_PORT;
  beforeEach(() => {
    delete process.env.WEB_PORT; // tests must not depend on the port of the shell they run in
    jest.clearAllMocks();
    out = [];
    jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
    process.exitCode = undefined;
  });
  afterEach(() => { jest.restoreAllMocks(); process.exitCode = undefined; if (savedPort === undefined) delete process.env.WEB_PORT; else process.env.WEB_PORT = savedPort; });

  it('status prints state, fingerprints, machines and the exact approve command with the fingerprint to compare', async () => {
    mockGet.mockResolvedValue({ data: { success: true, data: status } });
    await keysyncStatusCommand();
    const text = out.join('\n');
    expect(mockGet.mock.calls[0][0]).toBe('http://localhost:3000/api/keysync/status');
    expect(text).toContain('AAAA-BBBB-CCCC-DDDD');
    expect(text).toContain('MacBook [pending]');
    expect(text).toContain('crewly keysync approve B --fingerprint <the fingerprint shown on MacBook>');
    expect(text).not.toContain('JJJJ-KKKK-LLLL-MMMM'); // the waiting machine's fingerprint is read on ITS screen, never printed here
    expect(text).toContain('updates are missing');
    expect(text).toContain('2 local key(s)');
    expect(text).toContain('send: 502');
  });

  it('enable posts and prints the status', async () => {
    mockPost.mockResolvedValue({ data: { success: true, data: { ...status, state: 'waiting', machines: [] } } });
    await keysyncEnableCommand();
    expect(mockPost.mock.calls[0][0]).toBe('http://localhost:3000/api/keysync/enable');
    expect(out.join('\n')).toContain('waiting for approval');
  });

  it('approve refuses to run without the fingerprint, and sends it when given', async () => {
    await keysyncApproveCommand('B', {});
    expect(mockPost).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    mockPost.mockResolvedValue({ data: { success: true, data: status } });
    await keysyncApproveCommand('B', { fingerprint: 'JJJJ-KKKK-LLLL-MMMM' });
    expect(mockPost.mock.calls[0]).toEqual(['http://localhost:3000/api/keysync/approve', { machineId: 'B', fingerprint: 'JJJJ-KKKK-LLLL-MMMM' }, expect.anything()]);
  });

  it('revoke reminds the owner to rotate provider keys; reject and leave confirm', async () => {
    mockPost.mockResolvedValue({ data: { success: true, data: status } });
    await keysyncRevokeCommand('B');
    expect(out.join('\n')).toContain('rotate the provider keys');
    await keysyncRejectCommand('B');
    await keysyncLeaveCommand();
    expect(out.join('\n')).toContain('Rejected B');
    expect(out.join('\n')).toContain('Your local keys were not touched');
  });

  it('prints a plain message when Crewly is not running, and an API error otherwise, with exit code 1', async () => {
    mockGet.mockRejectedValueOnce({ isAxios: true, code: 'ECONNREFUSED', message: 'x' });
    await keysyncStatusCommand();
    expect(out.join('\n')).toContain('crewly start');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    mockPost.mockRejectedValueOnce({ isAxios: true, response: { data: { error: 'Sign in to Crewly Cloud first (crewly cloud login).' } }, message: 'x' });
    await keysyncEnableCommand();
    expect(out.join('\n')).toContain('crewly cloud login');
    expect(process.exitCode).toBe(1);
  });

  describe('which backend it talks to', () => {
    it('uses WEB_PORT when set, the default port otherwise', () => {
      expect(backendUrl({})).toBe('http://localhost:3000');
      expect(backendUrl({ WEB_PORT: '' })).toBe('http://localhost:3000');
      expect(backendUrl({ WEB_PORT: '8801' })).toBe('http://localhost:8801');
    });

    it('a WEB_PORT that is not a port number is an error, never the default', () => {
      for (const bad of ['abc', '0', '70000', '88 01', '-1', '8801x']) expect(() => backendUrl({ WEB_PORT: bad })).toThrow(/not a port number/);
    });

    it('commands call the non-default port, and with a bad WEB_PORT they call nothing and fail', async () => {
      process.env.WEB_PORT = '8802';
      mockGet.mockResolvedValue({ data: { success: true, data: status } });
      await keysyncStatusCommand();
      expect(mockGet.mock.calls[0][0]).toBe('http://localhost:8802/api/keysync/status');
      mockGet.mockClear();
      process.env.WEB_PORT = 'nope';
      await keysyncStatusCommand();
      expect(mockGet).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(out.join('\n')).toContain('not a port number');
    });
  });

  describe('restore-replaced', () => {
    const items = [
      { id: 'apiKeys.global.openai@t1', provider: 'openai', scope: 'global', replacedAt: '2026-12-02T14:05:00.000Z', expiresAt: '2026-12-09T14:05:00.000Z' },
      { id: 'apiKeys.runtimeOverrides.codex.gemini@t1', provider: 'gemini', scope: 'runtime', name: 'codex', replacedAt: '2026-12-02T14:05:00.000Z', expiresAt: '2026-12-09T14:05:00.000Z' },
    ];

    it('--list prints provider, place and dates only and restores nothing', async () => {
      mockGet.mockResolvedValue({ data: { success: true, data: items } });
      await keysyncRestoreReplacedCommand({ list: true });
      const text = out.join('\n');
      expect(text).toContain('openai (global)');
      expect(text).toContain('gemini (runtime codex)');
      expect(text).toContain('2026-12-02 14:05');
      expect(mockPost).not.toHaveBeenCalled();
    });

    it('asks which, confirms, then restores only the chosen ids', async () => {
      mockGet.mockResolvedValue({ data: { success: true, data: items } });
      mockPost.mockResolvedValue({ data: { success: true, data: { restored: 1 } } });
      const answers = ['2', 'y'];
      await keysyncRestoreReplacedCommand({}, async () => answers.shift() ?? '');
      expect(mockPost.mock.calls[0][1]).toEqual({ ids: ['apiKeys.runtimeOverrides.codex.gemini@t1'] });
      expect(out.join('\n')).toContain('Restored 1');
    });

    it('cancel (empty answer, or no at the confirmation) restores nothing; --yes skips the confirmation; bad numbers fail', async () => {
      mockGet.mockResolvedValue({ data: { success: true, data: items } });
      await keysyncRestoreReplacedCommand({}, async () => '');
      const a = ['1', 'n'];
      await keysyncRestoreReplacedCommand({}, async () => a.shift() ?? '');
      expect(mockPost).not.toHaveBeenCalled();
      await keysyncRestoreReplacedCommand({}, async () => '9');
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
      mockPost.mockResolvedValue({ data: { success: true, data: { restored: 2 } } });
      await keysyncRestoreReplacedCommand({ yes: true }, async () => 'all');
      expect(mockPost.mock.calls[0][1]).toEqual({ ids: items.map((i) => i.id) });
    });

    it('says so when nothing is kept', async () => {
      mockGet.mockResolvedValue({ data: { success: true, data: [] } });
      await keysyncRestoreReplacedCommand({ list: true });
      expect(out.join('\n')).toContain('Nothing to restore');
    });
  });

  it('tells the owner about a machine approved by a removed one and about another machine that already started sync', () => {
    printStatus({ ...status, approvedByRemoved: ['B'], circleHint: 'started-elsewhere' });
    const text = out.join('\n');
    expect(text).toContain('MacBook was approved by a machine that was removed');
    expect(text).toContain('Another machine already started key sync');
  });

  it('shows the changed-circle state loudly', () => {
    printStatus({ ...status, state: 'circle-changed' });
    expect(out.join('\n')).toContain('NOT TRUSTED');
  });
});
