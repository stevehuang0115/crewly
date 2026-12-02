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
  keysyncApproveCommand, keysyncEnableCommand, keysyncLeaveCommand, keysyncRejectCommand, keysyncRevokeCommand, keysyncStatusCommand, printStatus,
  type KeysyncStatusData,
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
  beforeEach(() => {
    jest.clearAllMocks();
    out = [];
    jest.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
    process.exitCode = undefined;
  });
  afterEach(() => { jest.restoreAllMocks(); process.exitCode = undefined; });

  it('status prints state, fingerprints, machines and the exact approve command with the fingerprint to compare', async () => {
    mockGet.mockResolvedValue({ data: { success: true, data: status } });
    await keysyncStatusCommand();
    const text = out.join('\n');
    expect(mockGet.mock.calls[0][0]).toBe('http://localhost:3000/api/keysync/status');
    expect(text).toContain('AAAA-BBBB-CCCC-DDDD');
    expect(text).toContain('MacBook [pending]');
    expect(text).toContain('crewly keysync approve B --fingerprint JJJJ-KKKK-LLLL-MMMM');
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

  it('shows the changed-circle state loudly', () => {
    printStatus({ ...status, state: 'circle-changed' });
    expect(out.join('\n')).toContain('NOT TRUSTED');
  });
});
