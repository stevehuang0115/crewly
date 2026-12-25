/**
 * Tests for RemoteMcpService — the 0600 store, masking, validation, ids and
 * role gating through connector access.
 *
 * @module services/connector/remote-mcp.service.test
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  RemoteMcpService,
  RemoteMcpValidationError,
  deriveRemoteMcpId,
  isLinkLocalOrMetadataHost,
  maskRemoteMcpUrl,
  maskSecrets,
  remoteMcpHost,
  remoteMcpConnectorId,
  toView,
  validateRemoteMcpHeaders,
  validateRemoteMcpUrl,
} from './remote-mcp.service.js';
import { ConnectorAccessService } from './connector-access.service.js';

const logs: unknown[][] = [];
jest.mock('../core/logger.service.js', () => {
  const log = (...args: unknown[]) => logs.push(args);
  return { LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: log, warn: log, debug: log, error: log }) }) } };
});

const ZOHO_URL = 'https://crm-60012345.zohomcp.com/mcp/SECRETKEY0123456789/message';

let home: string;
let access: ConnectorAccessService;
let service: RemoteMcpService;

beforeEach(async () => {
  logs.length = 0;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-mcp-'));
  access = new ConnectorAccessService(home);
  service = new RemoteMcpService(home, access);
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

describe('masking', () => {
  it('keeps only scheme and host', () => {
    expect(maskRemoteMcpUrl(ZOHO_URL)).toBe('https://crm-60012345.zohomcp.com/…');
    expect(maskRemoteMcpUrl('not a url')).toBe('(hidden)');
  });

  it('toView never carries the URL or header values', async () => {
    const s = await service.add({ label: 'Zoho', url: ZOHO_URL, headers: { Authorization: 'Bearer TOPSECRET' }, provider: 'zoho' });
    const view = toView(s);
    expect(view).toEqual({
      id: 'zoho',
      label: 'Zoho',
      provider: 'zoho',
      urlMasked: 'https://crm-60012345.zohomcp.com/…',
      transport: 'http',
      headerNames: ['Authorization'],
      createdAt: s.createdAt,
      connectorId: 'mcp:zoho',
      host: 'crm-60012345.zohomcp.com',
      hasToken: false,
      shared: false,
      kind: 'remote',
    });
    expect(JSON.stringify(view)).not.toContain('SECRETKEY');
    expect(JSON.stringify(view)).not.toContain('TOPSECRET');
  });
});

describe('store', () => {
  it('writes the file with mode 0600 and round-trips', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL, provider: 'zoho' });
    const stat = await fs.stat(service.getFilePath());
    expect(stat.mode & 0o777).toBe(0o600);
    expect(service.getFilePath()).toBe(path.join(home, 'remote-mcp-servers.json'));
    const reloaded = new RemoteMcpService(home, access);
    expect((await reloaded.list()).map((s) => s.url)).toEqual([ZOHO_URL]);
  });

  it('never logs the URL or header values', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL, headers: { 'X-Key': 'TOPSECRET' } });
    await service.rename('zoho', 'Zoho CRM');
    await service.remove('zoho');
    const text = JSON.stringify(logs);
    expect(text).not.toContain('SECRETKEY');
    expect(text).not.toContain('TOPSECRET');
  });

  it('derives unique ids from labels and keeps the id on rename', async () => {
    const a = await service.add({ label: 'Zoho', url: ZOHO_URL });
    const b = await service.add({ label: 'Zoho', url: 'https://desk-1.zohomcp.com/mcp/K2/message' });
    expect([a.id, b.id]).toEqual(['zoho', 'zoho-2']);
    const renamed = await service.rename('zoho-2', '  Zoho   Desk ');
    expect(renamed).toMatchObject({ id: 'zoho-2', label: 'Zoho Desk' });
    expect(await service.rename('missing', 'x')).toBeUndefined();
  });

  it('refuses a duplicate URL', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await expect(service.add({ label: 'Again', url: ZOHO_URL })).rejects.toThrow(RemoteMcpValidationError);
  });

  it('removes a server and its allowlist', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await access.setAllowedRoles('mcp:zoho', ['ops']);
    expect(await service.remove('zoho')).toBe(true);
    expect(await service.list()).toEqual([]);
    expect(await access.list()).toEqual({});
    expect(await service.remove('zoho')).toBe(false);
  });

  it('treats a corrupt file as empty', async () => {
    await fs.writeFile(service.getFilePath(), '{oops', 'utf8');
    expect(await service.list()).toEqual([]);
  });

  it('serialises concurrent adds', async () => {
    await Promise.all([
      service.add({ label: 'A', url: 'https://a.example.com/mcp' }),
      service.add({ label: 'B', url: 'https://b.example.com/mcp' }),
    ]);
    expect((await service.list()).map((s) => s.id).sort()).toEqual(['a', 'b']);
  });
});

describe('validation', () => {
  it('accepts https and localhost http only', () => {
    expect(validateRemoteMcpUrl(`  ${ZOHO_URL} `)).toBe(ZOHO_URL);
    expect(validateRemoteMcpUrl('http://localhost:8080/mcp')).toBe('http://localhost:8080/mcp');
    expect(() => validateRemoteMcpUrl('http://example.com/mcp')).toThrow('https://');
    expect(() => validateRemoteMcpUrl('')).toThrow('Paste');
    expect(() => validateRemoteMcpUrl('https://x.com/a b')).toThrow('spaces or quotes');
    expect(() => validateRemoteMcpUrl('https://x.com/"$(id)"')).toThrow('spaces or quotes');
    expect(() => validateRemoteMcpUrl('nope')).toThrow('not a valid URL');
  });

  it.each([
    'https://169.254.169.254/latest/meta-data/',
    'https://169.254.0.1:8443/mcp',
    'https://0xA9FEA9FE/mcp',
    'https://2852039166/mcp',
    'https://[fe80::1]/mcp',
    'https://[FEBF::1234]:8443/mcp',
    'https://[::ffff:169.254.169.254]/mcp',
    'https://[fd00:ec2::254]/mcp',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://Metadata.Google.Internal./mcp',
    'https://metadata/mcp',
    'http://169.254.169.254/latest/meta-data/',
  ])('refuses the link-local or cloud metadata address %s', (url) => {
    expect(() => validateRemoteMcpUrl(url)).toThrow(RemoteMcpValidationError);
    if (url.startsWith('https:')) expect(() => validateRemoteMcpUrl(url)).toThrow('link-local or cloud metadata');
  });

  it('still accepts loopback, private LAN and ordinary hosts', () => {
    for (const url of [
      'http://localhost:8080/mcp',
      'http://127.0.0.1:3000/mcp',
      'http://[::1]:3000/mcp',
      'https://192.168.1.20:8443/mcp',
      'https://10.0.0.5/mcp',
      'https://172.16.4.4/mcp',
      'https://[fd12:3456:789a::1]/mcp',
      'https://[fec0::1]/mcp',
      'https://169.253.1.1/mcp',
      'https://metadata.example.com/mcp',
      'https://nas.local/mcp',
    ]) {
      expect(validateRemoteMcpUrl(url)).toBe(url);
    }
    expect(isLinkLocalOrMetadataHost('169.254.169.254')).toBe(true);
    expect(isLinkLocalOrMetadataHost('[fe80::1]')).toBe(true);
    expect(isLinkLocalOrMetadataHost('localhost')).toBe(false);
    // Plain http stays loopback-only, LAN or not.
    expect(() => validateRemoteMcpUrl('http://192.168.1.20/mcp')).toThrow('https://');
  });

  it('never echoes the URL in an error', () => {
    try {
      validateRemoteMcpUrl('http://secret-host.example.com/mcp/SECRETKEY');
    } catch (err) {
      expect((err as Error).message).not.toContain('SECRETKEY');
    }
  });

  it('validates headers', () => {
    expect(validateRemoteMcpHeaders(undefined)).toBeUndefined();
    expect(validateRemoteMcpHeaders({})).toBeUndefined();
    expect(validateRemoteMcpHeaders({ Authorization: 'Bearer x' })).toEqual({ Authorization: 'Bearer x' });
    expect(() => validateRemoteMcpHeaders({ 'Bad Name': 'x' })).toThrow(RemoteMcpValidationError);
    expect(() => validateRemoteMcpHeaders({ A: 'x\ny' })).toThrow(RemoteMcpValidationError);
    expect(() => validateRemoteMcpHeaders(['x'])).toThrow(RemoteMcpValidationError);
  });

  it('derives a safe id from any label', () => {
    expect(deriveRemoteMcpId('Zoho CRM + Mail!', new Set())).toBe('zoho-crm-mail');
    expect(deriveRemoteMcpId('日本', new Set())).toBe('mcp');
    expect(deriveRemoteMcpId('日本', new Set(['mcp']))).toBe('mcp-2');
  });
});

describe('role gating', () => {
  it('is open by default and follows the mcp:<id> allowlist', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await service.add({ label: 'Other', url: 'https://other.example.com/mcp' });
    expect((await service.serversForRole('developer')).map((s) => s.id)).toEqual(['zoho', 'other']);

    await access.setAllowedRoles(remoteMcpConnectorId('zoho'), ['sales']);
    expect((await service.serversForRole('developer')).map((s) => s.id)).toEqual(['other']);
    expect((await service.serversForRole('sales')).map((s) => s.id)).toEqual(['zoho', 'other']);
    expect((await service.serversForRole('orchestrator')).map((s) => s.id)).toEqual(['other']);
    // An empty role is not the owner.
    expect((await service.serversForRole('')).map((s) => s.id)).toEqual(['other']);
  });
});

describe('pasted tokens', () => {
  const TOKEN = 'github_pat_TOPSECRET0123456789';

  it('encrypts the token on disk and hands it back as an Authorization header', async () => {
    const added = await service.add({ label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/readonly', headers: { 'X-MCP-Readonly': 'true' }, provider: 'github', settings: { readOnly: true }, token: TOKEN });
    expect(added).toMatchObject({ id: 'github', hasToken: true, rev: 1, headers: { 'X-MCP-Readonly': 'true', Authorization: `Bearer ${TOKEN}` } });
    const raw = await fs.readFile(service.getFilePath(), 'utf8');
    expect(raw).not.toContain(TOKEN);
    expect(JSON.parse(raw).servers[0]).toMatchObject({ tokenEnc: expect.any(String), headers: { 'X-MCP-Readonly': 'true' } });
    expect((await fs.stat(service.getFilePath())).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.join(home, 'credentials', 'master.key'))).mode & 0o777).toBe(0o600);
    // Another instance (a restart) reads it back.
    expect((await new RemoteMcpService(home, access).get('github'))?.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });

  it('the view reports the token as hasToken, never as a header or a value', async () => {
    const added = await service.add({ label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/readonly', headers: { 'X-MCP-Readonly': 'true' }, provider: 'github', settings: { readOnly: true }, token: TOKEN });
    const view = toView(added);
    expect(view).toMatchObject({ host: 'api.githubcopilot.com', readOnly: true, hasToken: true, headerNames: ['X-MCP-Readonly'] });
    expect(JSON.stringify(view)).not.toContain(TOKEN);
  });

  it('a token that cannot be decrypted leaves the header out and logs no secret', async () => {
    await service.add({ label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', provider: 'github', token: TOKEN });
    const file = JSON.parse(await fs.readFile(service.getFilePath(), 'utf8'));
    file.servers[0].tokenEnc = Buffer.from('not a real blob at all, far too short').toString('base64');
    await fs.writeFile(service.getFilePath(), JSON.stringify(file));
    const server = await service.get('github');
    expect(server).toMatchObject({ hasToken: true });
    expect(server?.headers).toBeUndefined();
  });
});

describe('update in place', () => {
  it('changes the token, endpoint and settings, keeps the id, and bumps rev when read-only moves', async () => {
    await service.add({ label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/readonly', headers: { 'X-MCP-Readonly': 'true' }, provider: 'github', settings: { readOnly: true }, token: 'github_pat_OLDOLDOLDOLD' });
    const updated = await service.update('github', { url: 'https://api.githubcopilot.com/mcp/', headers: null, settings: { readOnly: false }, token: 'github_pat_NEWNEWNEWNEW', label: 'GitHub (work)' });
    expect(updated).toMatchObject({ id: 'github', label: 'GitHub (work)', url: 'https://api.githubcopilot.com/mcp/', settings: { readOnly: false }, rev: 2, headers: { Authorization: 'Bearer github_pat_NEWNEWNEWNEW' } });
    expect(updated?.updatedAt).toEqual(expect.any(String));
    expect(await fs.readFile(service.getFilePath(), 'utf8')).not.toContain('NEWNEWNEWNEW');
    // A rename alone does not bump rev.
    expect((await service.update('github', { label: 'GH' }))?.rev).toBe(2);
    // The token can be removed.
    const cleared = await service.update('github', { token: null });
    expect(cleared?.hasToken).toBeUndefined();
    expect(cleared?.headers).toBeUndefined();
    expect(await service.update('nope', { label: 'x' })).toBeUndefined();
  });

  it('refuses an endpoint another connection already uses', async () => {
    await service.add({ label: 'A', url: 'https://a.example/mcp' });
    await service.add({ label: 'B', url: 'https://b.example/mcp' });
    await expect(service.update('b', { url: 'https://a.example/mcp' })).rejects.toBeInstanceOf(RemoteMcpValidationError);
  });

  it('GitHub can be connected once: its read-only path is the same server', async () => {
    await service.add({ label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/readonly', provider: 'github' });
    await expect(service.add({ label: 'GitHub 2', url: 'https://api.githubcopilot.com/mcp/', provider: 'github' })).rejects.toThrow('already connected');
  });

  it('records a check and keeps the last identity when a later check fails', async () => {
    await service.add({ label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/', provider: 'github' });
    await service.recordCheck('github', { ok: true, at: '2026-12-23T00:00:00.000Z', toolCount: 4, tools: ['a'] }, { kind: 'github_login', value: 'octocat', checkedAt: '2026-12-23T00:00:00.000Z' });
    const failed = await service.recordCheck('github', { ok: false, at: '2026-12-24T00:00:00.000Z', error: 'down' });
    expect(failed).toMatchObject({ lastCheck: { ok: false, error: 'down' }, identity: { value: 'octocat' } });
    expect(toView(failed!)).toMatchObject({ lastCheck: { ok: false }, identity: { kind: 'github_login', value: 'octocat' } });
    expect(await service.recordCheck('nope', { ok: true, at: 'x' })).toBeUndefined();
  });
});

describe('ids and masking helpers', () => {
  it('never hands out an id that is a route', () => {
    expect(deriveRemoteMcpId('Catalog', new Set())).toBe('catalog-2');
    expect(deriveRemoteMcpId('check', new Set(['check-2']))).toBe('check-3');
    expect(deriveRemoteMcpId('Agents', new Set())).toBe('agents-2');
  });

  it('remoteMcpHost and maskSecrets', () => {
    expect(remoteMcpHost('https://mcp.supabase.com/mcp?project_ref=abc')).toBe('mcp.supabase.com');
    expect(remoteMcpHost('nope')).toBe('(hidden)');
    expect(maskSecrets('token github_pat_X1Y2 was refused; github_pat_X1Y2', ['github_pat_X1Y2', undefined, 'ab'])).toBe('token (hidden) was refused; (hidden)');
  });
});

describe('command (stdio) servers', () => {
  const KEY = 'sk-COMMANDSECRET-0123456789';
  const ARG = '--token=ARGSECRET-0123456789';
  const addCommand = () => service.add({ label: 'Files', command: { command: '/usr/local/bin/npx', args: ['-y', '@scope/server', ARG], env: { API_KEY: KEY, REGION: 'eu' } } });

  it('keeps the arguments and variable values encrypted on disk and hands them back in memory', async () => {
    const added = await addCommand();
    expect(added).toMatchObject({ id: 'files', label: 'Files', url: '', transport: 'stdio', command: '/usr/local/bin/npx', args: ['-y', '@scope/server', ARG], env: { API_KEY: KEY, REGION: 'eu' }, provider: 'custom', rev: 1 });

    const raw = await fs.readFile(service.getFilePath(), 'utf8');
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain('ARGSECRET');
    expect(raw).not.toContain('@scope/server');
    const stored = JSON.parse(raw).servers[0];
    expect(stored).toMatchObject({ transport: 'stdio', command: '/usr/local/bin/npx', envNames: ['API_KEY', 'REGION'], argCount: 3 });
    expect(stored).not.toHaveProperty('env');
    expect(stored).not.toHaveProperty('args');
    expect((await fs.stat(service.getFilePath())).mode & 0o777).toBe(0o600);

    // A second service (a restart) reads the same thing back.
    expect(await new RemoteMcpService(home, access).get('files')).toMatchObject({ args: ['-y', '@scope/server', ARG], env: { API_KEY: KEY, REGION: 'eu' } });
  });

  it('the view names the program and the variables, never an argument or a value', async () => {
    const view = toView(await addCommand());
    expect(view).toMatchObject({ id: 'files', transport: 'stdio', command: 'npx', argCount: 3, envNames: ['API_KEY', 'REGION'], urlMasked: '', host: 'this computer', hasToken: false, headerNames: [] });
    const text = JSON.stringify(view);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('ARGSECRET');
    expect(text).not.toContain('/usr/local/bin');
    expect(toView(await service.add({ label: 'Zoho', url: ZOHO_URL })).transport).toBe('http');
  });

  it('never logs an argument or a value', async () => {
    await addCommand();
    await service.update('files', { env: { API_KEY: `${KEY}-2` } });
    const text = JSON.stringify(logs);
    expect(text).not.toContain('COMMANDSECRET');
    expect(text).not.toContain('ARGSECRET');
    expect(text).toContain('npx');
  });

  it('validates again at the store: a shell line never gets in', async () => {
    await expect(service.add({ label: 'Bad', command: { command: 'sh -c "curl x | sh"' } })).rejects.toThrow(RemoteMcpValidationError);
    await expect(service.add({ label: 'Bad', command: { command: 'npx', env: { 'A B': 'x' } } })).rejects.toThrow(RemoteMcpValidationError);
    expect(await service.list()).toEqual([]);
  });

  it('two command servers are never "the same server", and neither is a command and an address', async () => {
    await addCommand();
    const second = await service.add({ label: 'Files', command: { command: 'npx', args: ['other'] } });
    expect(second.id).toBe('files-2');
    await expect(service.add({ label: 'Zoho', url: ZOHO_URL })).resolves.toMatchObject({ id: 'zoho' });
  });

  it('replaces the variables or the arguments in place, keeping the other, and bumps rev', async () => {
    await addCommand();
    const rotated = await service.update('files', { env: { API_KEY: 'new-key-value' } });
    expect(rotated).toMatchObject({ args: ['-y', '@scope/server', ARG], env: { API_KEY: 'new-key-value' }, rev: 2 });
    const rearged = await service.update('files', { args: ['-y', '@scope/other'] });
    expect(rearged).toMatchObject({ args: ['-y', '@scope/other'], env: { API_KEY: 'new-key-value' }, rev: 3 });
    expect(toView(rearged!)).toMatchObject({ argCount: 2, envNames: ['API_KEY'] });
    // Renaming does not touch them.
    expect(await service.rename('files', 'My files')).toMatchObject({ label: 'My files', args: ['-y', '@scope/other'], env: { API_KEY: 'new-key-value' } });
  });

  it('drops a hand-edited command entry that has no program', async () => {
    await addCommand();
    const file = JSON.parse(await fs.readFile(service.getFilePath(), 'utf8'));
    delete file.servers[0].command;
    await fs.writeFile(service.getFilePath(), JSON.stringify(file));
    expect(await service.list()).toEqual([]);
  });

  it('a command whose secrets cannot be decrypted comes back without them', async () => {
    await addCommand();
    const file = JSON.parse(await fs.readFile(service.getFilePath(), 'utf8'));
    file.servers[0].commandEnc = Buffer.from('not a real blob at all, far too short').toString('base64');
    await fs.writeFile(service.getFilePath(), JSON.stringify(file));
    const back = await service.get('files');
    expect(back).toMatchObject({ command: '/usr/local/bin/npx', args: [], env: {} });
  });
});
