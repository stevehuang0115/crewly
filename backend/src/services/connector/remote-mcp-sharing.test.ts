import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ConnectorAccessService } from './connector-access.service.js';
import { RemoteMcpService } from './remote-mcp.service.js';
import { afterSignIn, resolveSharedServer, shareConnection, type SharingDeps } from './remote-mcp-sharing.js';
import type { RemoteMcpOAuthRecord } from './remote-mcp-auth.service.js';
import { SharedConnectionError } from './shared-connections.service.js';
import type { SharedConnection } from './shared-connections.contract.js';

jest.mock('../core/logger.service.js', () => ({ LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() }) }) } }));

const signedIn: RemoteMcpOAuthRecord = {
  status: 'connected',
  client: { clientId: 'cid', tokenAuthMethod: 'none', redirectUri: 'https://cloud/cb' },
  discovered: { issuer: 'https://as.test', resource: 'https://mcp.test/', metadata: { authorization_endpoint: 'https://as.test/auth', token_endpoint: 'https://as.test/token' } } as unknown as RemoteMcpOAuthRecord['discovered'],
  tokens: { accessToken: 'AT', refreshToken: 'RT', expiresAt: 5 } as RemoteMcpOAuthRecord['tokens'],
};

describe('sharing a connection', () => {
  let home: string;
  let access: ConnectorAccessService;
  let store: RemoteMcpService;
  let cloud: SharedConnection[];
  let record: RemoteMcpOAuthRecord | undefined;
  let put: jest.Mock;
  let forget: jest.Mock;
  let credential: jest.Mock;
  let deps: SharingDeps;
  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'sharing-'));
    access = new ConnectorAccessService(home);
    cloud = [];
    store = new RemoteMcpService(home, access, async () => ({ connections: cloud, here: 'mini' }));
    record = undefined;
    put = jest.fn(async (id: string, body: Record<string, unknown>) => {
      cloud = [...cloud.filter((c) => c.id !== id), { id, label: String(body.label), provider: 'custom', kind: body.kind as 'remote', host: 'mcp.test', machines: { mode: 'all' }, roles: null, rev: 1, createdAt: 'now', ...(body.kind === 'local' ? { hostInstanceId: 'mini' } : { signIn: { mode: 'oauth', status: 'ok' } }) }];
    });
    forget = jest.fn(async () => undefined);
    credential = jest.fn();
    deps = { store: () => store, auth: () => ({ getRecord: async () => record, forget }), shared: () => ({ put, credential, get: async (id: string) => cloud.find((c) => c.id === id) }), access: () => access };
  });
  afterEach(() => fs.rm(home, { recursive: true, force: true }));

  it('hands the sign-in to Cloud and keeps no copy that could be renewed here', async () => {
    const s = await store.add({ label: 'CRM', url: 'https://mcp.test/KEY', provider: 'custom' });
    await access.setAllowedRoles('mcp:crm', ['sales']);
    record = signedIn;
    expect(await shareConnection(s.id, {}, deps)).toBe('crm');
    expect(put).toHaveBeenCalledWith('crm', expect.objectContaining({ kind: 'remote', url: 'https://mcp.test/KEY', roles: ['sales'], oauth: expect.objectContaining({ tokenEndpoint: 'https://as.test/token', authorizationServer: 'as.test', tokens: { accessToken: 'AT', refreshToken: 'RT', expiresAt: 5 } }) }));
    expect(await store.listOwn()).toEqual([]);
    expect(forget).toHaveBeenCalledWith('crm');
    // Agents here still have it, now as a shared one, under the same rule.
    expect((await store.list())[0]).toMatchObject({ id: 'crm', url: '', shared: { here: false } });
    expect(await access.isAllowed('mcp:crm', 'developer')).toBe(false);
  });

  it('a tool installed here stays here: Cloud hears its name, never how it is started', async () => {
    const s = await store.add({ label: 'Footage', command: { command: 'footage', args: ['--key', 'SECRET'], env: { TOKEN: 'SECRET' } } });
    await shareConnection(s.id, {}, deps);
    const body = put.mock.calls[0][1] as Record<string, unknown>;
    expect(body).toMatchObject({ kind: 'local', relay: true });
    expect(JSON.stringify(body)).not.toMatch(/SECRET|--key|TOKEN/);
    expect((await store.list())[0]).toMatchObject({ command: 'footage', args: ['--key', 'SECRET'], shared: { here: true } });
  });

  it('takes another name when a different connection has it, on both sides for a tool', async () => {
    const s = await store.add({ label: 'Footage', command: { command: 'footage', args: [], env: {} } });
    put.mockRejectedValueOnce(new SharedConnectionError('exists', 'taken'));
    expect(await shareConnection(s.id, {}, deps)).toBe('footage-2');
    expect((await store.listOwn()).map((x) => x.id)).toEqual(['footage-2']);
  });

  it('nothing is lost when Cloud refuses, and what cannot work elsewhere is not shared', async () => {
    const s = await store.add({ label: 'CRM', url: 'https://mcp.test/KEY', provider: 'custom' });
    put.mockRejectedValueOnce(new SharedConnectionError('unreachable', 'away'));
    await expect(shareConnection(s.id, {}, deps)).rejects.toMatchObject({ code: 'unreachable' });
    expect(await store.listOwn()).toHaveLength(1);
    expect(forget).not.toHaveBeenCalled();
    record = { status: 'needs_auth' };
    await expect(shareConnection(s.id, {}, deps)).rejects.toThrow(/Sign in/);
    const local = await store.add({ label: 'Dev', url: 'http://localhost:3000/mcp', provider: 'custom' });
    await expect(shareConnection(local.id, {}, deps)).rejects.toThrow(/only works on this computer/);
  });

  it('after a sign-in shares only what was made to be shared, and renews a shared one in Cloud', async () => {
    record = signedIn;
    await store.add({ label: 'Old', url: 'https://old.test/', provider: 'custom' });
    await afterSignIn('old', deps);
    expect(put).not.toHaveBeenCalled();
    await store.add({ label: 'New', url: 'https://new.test/', provider: 'custom', autoShare: true });
    await afterSignIn('new', deps);
    expect(put).toHaveBeenCalledTimes(1);
    record = { ...signedIn, reshare: { url: 'https://new.test/', headers: { Authorization: 'Bearer OLD', 'X-A': '1' } } };
    await afterSignIn('new', deps);
    expect(put.mock.calls[1]).toEqual(['new', expect.objectContaining({ replace: true, url: 'https://new.test/', headers: { 'X-A': '1' }, oauth: expect.anything() })]);
  });

  it('a shared one is called with what Cloud gives at that moment; signed out, its address is enough to sign in again', async () => {
    const server = { id: 'crm', label: 'CRM', url: '', createdAt: '' };
    credential.mockResolvedValueOnce({ url: 'https://mcp.test/KEY', headers: { 'X-A': '1' }, bearer: 'AT' });
    expect(await resolveSharedServer(server, {}, deps)).toMatchObject({ url: 'https://mcp.test/KEY', headers: { 'X-A': '1', Authorization: 'Bearer AT' } });
    credential.mockRejectedValue(new SharedConnectionError('needs_auth', 'Sign in', { url: 'https://mcp.test/KEY' }));
    await expect(resolveSharedServer(server, {}, deps)).rejects.toMatchObject({ code: 'needs_auth' });
    expect(await resolveSharedServer(server, { signedOut: true }, deps)).toMatchObject({ url: 'https://mcp.test/KEY' });
  });
});
