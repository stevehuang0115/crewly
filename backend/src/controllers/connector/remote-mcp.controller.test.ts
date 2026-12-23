/**
 * Tests for the remote MCP API: owner-only, masked listing, add / rename /
 * remove, the test action, OAuth detection on add / test with the phone
 * sign-in link, the authorize action, and no URL in any response — plus the
 * catalog, the check that stores nothing, connect-after-a-passing-check
 * (GitHub token, Supabase project), in-place updates, the persisted check
 * and identity, and "restart to apply".
 *
 * @module controllers/connector/remote-mcp.controller.test
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import request from 'supertest';
import express, { type Application } from 'express';
import { createConnectorRouter } from './connector.routes.js';
import { ConnectorAccessService } from '../../services/connector/connector-access.service.js';
import { RemoteMcpService } from '../../services/connector/remote-mcp.service.js';
import { ownerUnlessAgentForTests } from '../../middleware/caller-identity.testing.js';
import { RemoteMcpAuthService } from '../../services/connector/remote-mcp-auth.service.js';
import type { OAuthFetch } from '../../services/connector/remote-mcp-oauth.js';

jest.mock('../../services/core/logger.service.js', () => ({
  LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() }) }) },
}));
jest.mock('../../services/connector/remote-mcp-probe.service.js', () => ({ probeRemoteMcp: jest.fn() }));
// The real report reads the machine's teams; the real sync edits agy's config under $HOME.
jest.mock('../../services/connector/remote-mcp-apply.service.js', () => ({ getRemoteMcpApplyReport: jest.fn() }));
jest.mock('../../services/connector/remote-mcp-antigravity-bridge.js', () => ({ syncAntigravityMcpBridge: jest.fn(() => 'unchanged') }));

import { probeRemoteMcp } from '../../services/connector/remote-mcp-probe.service.js';
import { getRemoteMcpApplyReport, type RemoteMcpApplyReport } from '../../services/connector/remote-mcp-apply.service.js';
import { syncAntigravityMcpBridge } from '../../services/connector/remote-mcp-antigravity-bridge.js';

const mockProbe = probeRemoteMcp as jest.MockedFunction<typeof probeRemoteMcp>;
const mockReport = getRemoteMcpApplyReport as jest.MockedFunction<typeof getRemoteMcpApplyReport>;
const mockSync = syncAntigravityMcpBridge as jest.MockedFunction<typeof syncAntigravityMcpBridge>;
const EMPTY_REPORT: RemoteMcpApplyReport = { servers: [], agents: [], roles: [], needsRestart: 0 };
const GITHUB_TOKEN = 'github_pat_TOPSECRETTOKEN0123456789';
const CHALLENGE = 'Bearer resource_metadata="https://crm-600.zohomcp.com/.well-known/oauth-protected-resource"';
const ZOHO_URL = 'https://crm-600.zohomcp.com/mcp/SECRETKEY123/message';

let home: string;
let app: Application;
let access: ConnectorAccessService;
let store: RemoteMcpService;
let auth: RemoteMcpAuthService;
/** Whether the fake Zoho asks for OAuth. */
let zohoWantsOAuth: boolean;

const CLOUD = 'https://api.crewlyai.com';
/** Fake Zoho MCP + authorization server + Crewly Cloud broker (no network). */
const fakeFetch: OAuthFetch = async (url, init) => {
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
    status, ok: status >= 200 && status < 300, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => JSON.stringify(body),
  });
  const key = `${init.method} ${url.split('?')[0]}`;
  if (key === `POST ${ZOHO_URL}`) {
    return zohoWantsOAuth ? reply(401, {}, { 'www-authenticate': 'Bearer resource_metadata="https://crm-600.zohomcp.com/.well-known/oauth-protected-resource"' }) : reply(200, {});
  }
  if (key === 'GET https://crm-600.zohomcp.com/.well-known/oauth-protected-resource') return reply(200, { authorization_servers: ['https://accounts.zoho.com'] });
  if (key === 'GET https://accounts.zoho.com/.well-known/oauth-authorization-server') {
    return reply(200, { authorization_endpoint: 'https://accounts.zoho.com/oauth/v2/auth', token_endpoint: 'https://accounts.zoho.com/oauth/v2/token', registration_endpoint: 'https://accounts.zoho.com/oauth/v2/register' });
  }
  if (key === 'POST https://accounts.zoho.com/oauth/v2/register') return reply(201, { client_id: 'cid' });
  if (key === `GET ${CLOUD}/api/cloud/mcp-oauth/config`) return reply(200, { success: true, data: { redirectUri: `${CLOUD}/api/cloud/mcp-oauth/callback` } });
  if (key === `POST ${CLOUD}/api/cloud/mcp-oauth/sessions`) return reply(201, { success: true, data: { state: 's1', url: `${CLOUD}/api/cloud/mcp-oauth/go/T1`, expiresAt: new Date(Date.now() + 86_400_000).toISOString() } });
  if (key.startsWith(`GET ${CLOUD}/api/cloud/mcp-oauth/sessions/`)) return reply(200, { success: true, data: { status: 'waiting' } });
  return reply(404, {});
};

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-mcp-api-'));
  access = new ConnectorAccessService(home);
  store = new RemoteMcpService(home, access);
  jest.spyOn(RemoteMcpService, 'getInstance').mockReturnValue(store);
  jest.spyOn(ConnectorAccessService, 'getInstance').mockReturnValue(access);
  zohoWantsOAuth = false;
  auth = new RemoteMcpAuthService({
    crewlyHome: home,
    fetchImpl: fakeFetch,
    cloud: { getToken: () => 'cloud-token', getCloudUrl: () => CLOUD },
    setTimer: () => undefined,
    clearTimer: () => undefined,
  });
  jest.spyOn(RemoteMcpAuthService, 'getInstance').mockReturnValue(auth);
  mockProbe.mockReset();
  // A server that answers; the fake Zoho asks for OAuth when told to.
  mockProbe.mockImplementation(async () => (zohoWantsOAuth
    ? { ok: false, error: 'The server wants you to sign in (OAuth).', needsAuth: true, wwwAuthenticate: CHALLENGE }
    : { ok: true, toolCount: 3, tools: ['a', 'b', 'c'], serverName: 'fake' }));
  mockReport.mockReset();
  mockReport.mockResolvedValue(EMPTY_REPORT);
  mockSync.mockClear();

  app = express();
  app.use(ownerUnlessAgentForTests);
  app.use(express.json());
  app.use('/api/connectors', createConnectorRouter());
});

afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

const add = () => request(app).post('/api/connectors/remote-mcp').send({ label: 'Zoho', url: ZOHO_URL, provider: 'zoho' });

describe('owner only', () => {
  it.each([
    ['get', '/api/connectors/remote-mcp'],
    ['post', '/api/connectors/remote-mcp'],
    ['patch', '/api/connectors/remote-mcp/zoho'],
    ['delete', '/api/connectors/remote-mcp/zoho'],
    ['post', '/api/connectors/remote-mcp/zoho/test'],
    ['post', '/api/connectors/remote-mcp/zoho/rename'],
    ['post', '/api/connectors/remote-mcp/zoho/remove'],
    ['post', '/api/connectors/remote-mcp/zoho/access'],
    ['post', '/api/connectors/remote-mcp/zoho/authorize'],
    ['post', '/api/connectors/remote-mcp/zoho/update'],
    ['post', '/api/connectors/remote-mcp/check'],
    ['get', '/api/connectors/remote-mcp/catalog'],
    ['get', '/api/connectors/remote-mcp/agents'],
  ] as const)('%s %s refuses an agent', async (method, url) => {
    const res = await request(app)[method](url).set('X-Agent-Session', 'dev-1').send({ label: 'x', url: ZOHO_URL });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('owner_only');
  });

  it('agents cannot add a server', async () => {
    await request(app).post('/api/connectors/remote-mcp').set('X-Agent-Session', 'dev-1').send({ label: 'x', url: ZOHO_URL });
    expect(await store.list()).toEqual([]);
  });
});

describe('add / list / rename / remove', () => {
  it('adds and lists with the URL masked, saying when it applies', async () => {
    const created = await add();
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ id: 'zoho', label: 'Zoho', provider: 'zoho', urlMasked: 'https://crm-600.zohomcp.com/…', connectorId: 'mcp:zoho' });
    expect(created.body.note).toContain('next time they start');

    const listed = await request(app).get('/api/connectors/remote-mcp');
    expect(listed.body.data).toHaveLength(1);
    for (const body of [created.body, listed.body]) expect(JSON.stringify(body)).not.toContain('SECRETKEY');

    // It shows up in the access map, open by default.
    const accessRes = await request(app).get('/api/connectors/access');
    expect(accessRes.body.data['mcp:zoho']).toEqual({ allowedRoles: [] });
  });

  it('400s on a bad URL without echoing it', async () => {
    const res = await request(app).post('/api/connectors/remote-mcp').send({ label: 'Zoho', url: 'http://evil.example.com/SECRETKEY' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('SECRETKEY');
    expect((await request(app).post('/api/connectors/remote-mcp').send({ url: ZOHO_URL })).status).toBe(400);
  });

  it('renames and removes, 404 for unknown ids', async () => {
    await add();
    const renamed = await request(app).patch('/api/connectors/remote-mcp/zoho').send({ label: 'Zoho CRM' });
    expect(renamed.body.data).toMatchObject({ id: 'zoho', label: 'Zoho CRM' });
    expect((await request(app).patch('/api/connectors/remote-mcp/zoho').send({ label: '' })).status).toBe(400);
    expect((await request(app).patch('/api/connectors/remote-mcp/nope').send({ label: 'x' })).status).toBe(404);

    await access.setAllowedRoles('mcp:zoho', ['sales']);
    expect((await request(app).delete('/api/connectors/remote-mcp/zoho')).body).toMatchObject({ success: true });
    expect(await store.list()).toEqual([]);
    expect(await access.list()).toEqual({});
    expect((await request(app).delete('/api/connectors/remote-mcp/zoho')).status).toBe(404);
  });
});

describe('POST twins (the relay forwards GET/POST only)', () => {
  it('renames and removes via POST, 404 for unknown ids', async () => {
    await add();
    const renamed = await request(app).post('/api/connectors/remote-mcp/zoho/rename').send({ label: 'Zoho CRM' });
    expect(renamed.body.data).toMatchObject({ id: 'zoho', label: 'Zoho CRM' });
    expect(JSON.stringify(renamed.body)).not.toContain('SECRETKEY');
    expect((await request(app).post('/api/connectors/remote-mcp/nope/rename').send({ label: 'x' })).status).toBe(404);

    expect((await request(app).post('/api/connectors/remote-mcp/zoho/remove')).body).toMatchObject({ success: true });
    expect(await store.list()).toEqual([]);
    expect((await request(app).post('/api/connectors/remote-mcp/zoho/remove')).status).toBe(404);
  });

  it('sets a server\'s role allowlist, only for a server that exists', async () => {
    await add();
    const res = await request(app).post('/api/connectors/remote-mcp/zoho/access').send({ allowedRoles: ['Sales', 'orchestrator'] });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ connectorId: 'mcp:zoho', allowedRoles: ['sales', 'orchestrator'] });
    expect(res.body.note).toContain('next time they start');
    expect(await access.list()).toEqual({ 'mcp:zoho': { allowedRoles: ['sales', 'orchestrator'] } });

    expect((await request(app).post('/api/connectors/remote-mcp/zoho/access').send({ allowedRoles: 'sales' })).status).toBe(400);
    expect((await request(app).post('/api/connectors/remote-mcp/nope/access').send({ allowedRoles: [] })).status).toBe(404);
    expect(await access.list()).toEqual({ 'mcp:zoho': { allowedRoles: ['sales', 'orchestrator'] } });
  });
});

describe('test action', () => {
  it('returns the tool count and names from the probe', async () => {
    expect((await add()).body).toMatchObject({ success: true });
    mockProbe.mockResolvedValue({ ok: true, toolCount: 2, tools: ['ZohoCRM_getRecords', 'ZohoMail_sendMail'] });
    const res = await request(app).post('/api/connectors/remote-mcp/zoho/test');
    expect(res.body).toMatchObject({ success: true, data: { ok: true, toolCount: 2, tools: ['ZohoCRM_getRecords', 'ZohoMail_sendMail'] } });
    expect(res.body.authorize).toBeUndefined();
    expect(mockProbe.mock.calls.at(-1)?.[0]).toMatchObject({ url: ZOHO_URL });
    expect(JSON.stringify(res.body)).not.toContain('SECRETKEY');
  });

  it('keeps the result and its time on the server', async () => {
    await add();
    mockProbe.mockResolvedValue({ ok: true, toolCount: 2, tools: ['x', 'y'], serverName: 'Zoho MCP' });
    const res = await request(app).post('/api/connectors/remote-mcp/zoho/test');
    expect(res.body.server.lastCheck).toMatchObject({ ok: true, toolCount: 2, tools: ['x', 'y'], at: expect.any(String) });
    expect(res.body.server.identity).toMatchObject({ kind: 'server_name', value: 'Zoho MCP' });
    mockProbe.mockResolvedValue({ ok: false, error: 'The server did not answer in time.' });
    await request(app).post('/api/connectors/remote-mcp/zoho/test');
    const listed = await request(app).get('/api/connectors/remote-mcp');
    expect(listed.body.data[0].lastCheck).toMatchObject({ ok: false, error: 'The server did not answer in time.' });
    // The identity of the last passing check stays.
    expect(listed.body.data[0].identity).toMatchObject({ value: 'Zoho MCP' });
  });

  it('passes a failure through and 404s for an unknown id', async () => {
    await add();
    mockProbe.mockResolvedValue({ ok: false, error: 'The server refused the request (401).' });
    expect((await request(app).post('/api/connectors/remote-mcp/zoho/test')).body.data).toEqual({ ok: false, host: 'crm-600.zohomcp.com', error: 'The server refused the request (401).' });
    expect((await request(app).post('/api/connectors/remote-mcp/nope/test')).status).toBe(404);
  });
});

describe('OAuth servers (Zoho MCP answers 401 + resource_metadata)', () => {
  it('detects OAuth on add and returns the phone sign-in link, never the server URL', async () => {
    zohoWantsOAuth = true;
    const created = await add();
    expect(created.status).toBe(201);
    expect(created.body.authorize).toEqual({ url: `${CLOUD}/api/cloud/mcp-oauth/go/T1`, expiresAt: expect.any(String), posted: false });
    expect(created.body.data.auth).toMatchObject({ mode: 'oauth', status: 'needs_auth', authorizeUrl: `${CLOUD}/api/cloud/mcp-oauth/go/T1`, authorizationServer: 'accounts.zoho.com' });
    expect(JSON.stringify(created.body)).not.toContain('SECRETKEY');

    const listed = await request(app).get('/api/connectors/remote-mcp');
    expect(listed.body.data[0].auth.status).toBe('needs_auth');
  });

  it('adds a static-key server without any auth state', async () => {
    const created = await add();
    expect(created.body.authorize).toBeUndefined();
    expect(created.body.data.auth).toBeUndefined();
  });

  it('turns a 401 on test into a sign-in link', async () => {
    await add();
    zohoWantsOAuth = true;
    mockProbe.mockResolvedValue({ ok: false, error: 'x', needsAuth: true, wwwAuthenticate: CHALLENGE });
    const res = await request(app).post('/api/connectors/remote-mcp/zoho/test');
    expect(res.body.data).toMatchObject({ ok: false, needsAuth: true });
    expect(res.body.data.wwwAuthenticate).toBeUndefined();
    expect(res.body.authorize.url).toBe(`${CLOUD}/api/cloud/mcp-oauth/go/T1`);
    expect(res.body.server.auth.status).toBe('needs_auth');
  });

  it('authorize returns the link (and 409s for a server that never asked)', async () => {
    zohoWantsOAuth = true;
    await add();
    const res = await request(app).post('/api/connectors/remote-mcp/zoho/authorize').send({});
    expect(res.body).toMatchObject({ success: true, data: { url: `${CLOUD}/api/cloud/mcp-oauth/go/T1`, posted: false } });
    expect((await request(app).post('/api/connectors/remote-mcp/nope/authorize')).status).toBe(404);

    zohoWantsOAuth = false;
    await store.add({ label: 'Plain', url: 'https://plain.example/mcp' });
    const plain = await request(app).post('/api/connectors/remote-mcp/plain/authorize');
    expect(plain.status).toBe(409);
  });

  it('forgets the sign-in when the server is removed', async () => {
    zohoWantsOAuth = true;
    await add();
    expect(await auth.usesOAuth('zoho')).toBe(true);
    await request(app).delete('/api/connectors/remote-mcp/zoho');
    expect(await auth.usesOAuth('zoho')).toBe(false);
  });
});

describe('catalog', () => {
  it('lists GitHub, Supabase and custom MCP with their rules', async () => {
    const res = await request(app).get('/api/connectors/remote-mcp/catalog');
    expect(res.status).toBe(200);
    const providers = res.body.data.providers as Array<{ id: string; readOnly: { default: boolean; forced: boolean }; authMethods: Array<{ id: string }>; fields: Array<{ key: string; required: boolean }> }>;
    expect(providers.map((p) => p.id)).toEqual(['github', 'supabase', 'custom']);
    expect(providers[0].readOnly).toMatchObject({ default: true, forced: false });
    expect(providers[0].authMethods.map((m) => m.id)).toEqual(['token']);
    expect(providers[1].readOnly).toMatchObject({ default: true, forced: true });
    expect(providers[1].fields.find((f) => f.key === 'projectRef')?.required).toBe(true);
    expect(res.body.data.runtimes.supported).toEqual(['claude-code', 'codex-cli', 'antigravity-cli']);
    expect(res.body.data.scoping.by).toBe('role');
    expect(res.body.data.limits.maxConnections).toBe(30);
  });
});

describe('check (stores nothing)', () => {
  it('returns the identity and tool count for a GitHub token and keeps nothing', async () => {
    mockProbe.mockResolvedValue({ ok: true, toolCount: 41, tools: ['get_me', 'search_code'], serverName: 'github-mcp-server', identity: 'octocat' });
    const res = await request(app).post('/api/connectors/remote-mcp/check').send({ provider: 'github', token: GITHUB_TOKEN });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ ok: true, host: 'api.githubcopilot.com', toolCount: 41, readOnly: true, identity: { kind: 'github_login', value: 'octocat' } });
    expect(JSON.stringify(res.body)).not.toContain(GITHUB_TOKEN);
    // Read-only by default: the read-only endpoint and header, the token as a Bearer, treated as a pasted token.
    expect(mockProbe).toHaveBeenCalledWith(
      { url: 'https://api.githubcopilot.com/mcp/readonly', headers: { 'X-MCP-Readonly': 'true', Authorization: `Bearer ${GITHUB_TOKEN}` } },
      undefined,
      { identityTool: 'get_me', staticToken: true },
    );
    expect(await store.list()).toEqual([]);
    await expect(fs.stat(store.getFilePath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('says so when the token is refused, without echoing it', async () => {
    mockProbe.mockResolvedValue({ ok: false, error: 'The server refused the token (401).', tokenRejected: true });
    const res = await request(app).post('/api/connectors/remote-mcp/check').send({ provider: 'github', token: GITHUB_TOKEN, readOnly: false });
    expect(res.body.data).toMatchObject({ ok: false, tokenRejected: true, readOnly: false });
    expect(mockProbe.mock.calls.at(-1)?.[0]).toMatchObject({ url: 'https://api.githubcopilot.com/mcp/' });
    expect(JSON.stringify(res.body)).not.toContain(GITHUB_TOKEN);
  });

  it('400s on a Supabase check without a project ref, and on turning read-only off', async () => {
    expect((await request(app).post('/api/connectors/remote-mcp/check').send({ provider: 'supabase' })).status).toBe(400);
    expect((await request(app).post('/api/connectors/remote-mcp/check').send({ provider: 'supabase', projectRef: 'abcdefghijklmnopqrst', readOnly: false })).status).toBe(400);
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it('tests a change to an existing connection without saving it', async () => {
    await request(app).post('/api/connectors/remote-mcp').send({ provider: 'github', token: GITHUB_TOKEN });
    const before = await fs.readFile(store.getFilePath(), 'utf8');
    mockProbe.mockResolvedValue({ ok: true, toolCount: 90, tools: [], identity: 'octocat' });
    const res = await request(app).post('/api/connectors/remote-mcp/check').send({ id: 'github', readOnly: false });
    expect(res.body.data).toMatchObject({ ok: true, readOnly: false, toolCount: 90 });
    expect(mockProbe.mock.calls.at(-1)?.[0]).toEqual({ url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: `Bearer ${GITHUB_TOKEN}` } });
    expect(await fs.readFile(store.getFilePath(), 'utf8')).toBe(before);
    expect((await request(app).post('/api/connectors/remote-mcp/check').send({ id: 'nope', readOnly: false })).status).toBe(404);
  });
});

describe('connect from the catalog', () => {
  it('stores GitHub only after a passing check, read-only, with the identity — never the token', async () => {
    mockProbe.mockResolvedValue({ ok: true, toolCount: 41, tools: ['get_me'], identity: 'octocat' });
    const res = await request(app).post('/api/connectors/remote-mcp').send({ provider: 'github', token: GITHUB_TOKEN, allowedRoles: ['Developer', 'tech-lead'] });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      id: 'github',
      label: 'GitHub',
      provider: 'github',
      host: 'api.githubcopilot.com',
      readOnly: true,
      hasToken: true,
      authMethod: 'token',
      headerNames: ['X-MCP-Readonly'],
      identity: { kind: 'github_login', value: 'octocat' },
      lastCheck: { ok: true, toolCount: 41 },
      access: { allowedRoles: ['developer', 'tech-lead'], everyAgent: false },
    });
    expect(res.body.check).toMatchObject({ ok: true, toolCount: 41 });
    expect(JSON.stringify(res.body)).not.toContain(GITHUB_TOKEN);
    // On disk: encrypted, 0600.
    const raw = await fs.readFile(store.getFilePath(), 'utf8');
    expect(raw).not.toContain(GITHUB_TOKEN);
    expect(raw).toContain('tokenEnc');
    expect((await fs.stat(store.getFilePath())).mode & 0o777).toBe(0o600);
    // The proxy still gets a usable header.
    expect((await store.get('github'))?.headers).toEqual({ 'X-MCP-Readonly': 'true', Authorization: `Bearer ${GITHUB_TOKEN}` });
    const listed = await request(app).get('/api/connectors/remote-mcp');
    expect(JSON.stringify(listed.body)).not.toContain(GITHUB_TOKEN);
  });

  it('stores nothing when the check fails (422), unless forced', async () => {
    mockProbe.mockResolvedValue({ ok: false, error: 'The server refused the token (401).', tokenRejected: true });
    const res = await request(app).post('/api/connectors/remote-mcp').send({ provider: 'github', token: GITHUB_TOKEN });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ success: false, error: 'check_failed', check: { ok: false, tokenRejected: true } });
    expect(JSON.stringify(res.body)).not.toContain(GITHUB_TOKEN);
    expect(await store.list()).toEqual([]);

    const forced = await request(app).post('/api/connectors/remote-mcp').send({ provider: 'github', token: GITHUB_TOKEN, force: true });
    expect(forced.status).toBe(201);
    expect(forced.body.data.lastCheck).toMatchObject({ ok: false });
    expect(forced.body.data.identity).toBeUndefined();
  });

  it('GitHub needs a token; writes are an explicit switch', async () => {
    expect((await request(app).post('/api/connectors/remote-mcp').send({ provider: 'github' })).status).toBe(400);
    const res = await request(app).post('/api/connectors/remote-mcp').send({ provider: 'github', token: GITHUB_TOKEN, readOnly: false });
    expect(res.body.data).toMatchObject({ readOnly: false, headerNames: [] });
    expect((await store.get('github'))?.url).toBe('https://api.githubcopilot.com/mcp/');
  });

  it('Supabase is always read-only and one project; no project ref, no connection', async () => {
    expect((await request(app).post('/api/connectors/remote-mcp').send({ provider: 'supabase' })).status).toBe(400);
    expect((await request(app).post('/api/connectors/remote-mcp').send({ provider: 'supabase', projectRef: 'abcdefghijklmnopqrst', readOnly: false, token: 'sbp_0123456789abcdef' })).status).toBe(400);
    expect(await store.list()).toEqual([]);

    const res = await request(app).post('/api/connectors/remote-mcp').send({ provider: 'supabase', projectRef: 'abcdefghijklmnopqrst', token: 'sbp_0123456789abcdef' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ provider: 'supabase', readOnly: true, projectRef: 'abcdefghijklmnopqrst', host: 'mcp.supabase.com', identity: { kind: 'supabase_project', value: 'abcdefghijklmnopqrst' } });
    expect((await store.list())[0].url).toBe('https://mcp.supabase.com/mcp?project_ref=abcdefghijklmnopqrst&read_only=true');
  });

  it('refuses GitHub\'s or Supabase\'s server added as a custom one', async () => {
    for (const url of ['https://api.githubcopilot.com/mcp/', 'https://mcp.supabase.com/mcp?project_ref=abcdefghijklmnopqrst']) {
      const res = await request(app).post('/api/connectors/remote-mcp').send({ provider: 'custom', label: 'Sneaky', url });
      expect(res.status).toBe(400);
    }
    expect(await store.list()).toEqual([]);
  });
});

describe('update in place', () => {
  const connect = () => request(app).post('/api/connectors/remote-mcp').send({ provider: 'github', token: GITHUB_TOKEN });

  it('moves the read-only switch after a passing check, keeping the id', async () => {
    mockProbe.mockResolvedValue({ ok: true, toolCount: 41, tools: [], identity: 'octocat' });
    await connect();
    const res = await request(app).post('/api/connectors/remote-mcp/github/update').send({ readOnly: false });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: 'github', readOnly: false, headerNames: [], hasToken: true });
    expect(res.body.check).toMatchObject({ ok: true, readOnly: false });
    const stored = await store.get('github');
    expect(stored).toMatchObject({ url: 'https://api.githubcopilot.com/mcp/', rev: 2, headers: { Authorization: `Bearer ${GITHUB_TOKEN}` } });
    expect(JSON.stringify(res.body)).not.toContain(GITHUB_TOKEN);
  });

  it('changes the token only when the new one passes', async () => {
    mockProbe.mockResolvedValue({ ok: true, toolCount: 41, tools: [], identity: 'octocat' });
    await connect();
    const NEW = 'github_pat_NEWSECRET000000000000';
    mockProbe.mockResolvedValue({ ok: false, error: 'The server refused the token (401).', tokenRejected: true });
    const bad = await request(app).post('/api/connectors/remote-mcp/github/update').send({ token: NEW });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).not.toContain(NEW);
    expect((await store.get('github'))?.headers?.Authorization).toBe(`Bearer ${GITHUB_TOKEN}`);

    mockProbe.mockResolvedValue({ ok: true, toolCount: 41, tools: [], identity: 'hubot' });
    const good = await request(app).post('/api/connectors/remote-mcp/github/update').send({ token: NEW });
    expect(good.status).toBe(200);
    expect(good.body.data.identity).toMatchObject({ value: 'hubot' });
    expect((await store.get('github'))?.headers?.Authorization).toBe(`Bearer ${NEW}`);
    expect(await fs.readFile(store.getFilePath(), 'utf8')).not.toContain(NEW);
  });

  it('changes roles and the name without a check', async () => {
    await connect();
    mockProbe.mockClear();
    const res = await request(app).post('/api/connectors/remote-mcp/github/update').send({ label: 'GitHub (work)', allowedRoles: ['developer'] });
    expect(res.body.data).toMatchObject({ id: 'github', label: 'GitHub (work)', access: { allowedRoles: ['developer'], everyAgent: false } });
    expect(res.body.check).toBeUndefined();
    expect(mockProbe).not.toHaveBeenCalled();
    expect((await request(app).post('/api/connectors/remote-mcp/github/update').send({ allowedRoles: 'developer' })).status).toBe(400);
  });

  it('refuses what would make it another connection, or break a forced setting', async () => {
    await connect();
    await request(app).post('/api/connectors/remote-mcp').send({ provider: 'supabase', projectRef: 'abcdefghijklmnopqrst', token: 'sbp_0123456789abcdef' });
    expect((await request(app).post('/api/connectors/remote-mcp/github/update').send({ url: 'https://evil.example/mcp' })).status).toBe(400);
    expect((await request(app).post('/api/connectors/remote-mcp/github/update').send({ removeToken: true })).status).toBe(400);
    expect((await request(app).post('/api/connectors/remote-mcp/supabase-abcdefghijklmnopqrst/update').send({ readOnly: false })).status).toBe(400);
    expect((await request(app).post('/api/connectors/remote-mcp/supabase-abcdefghijklmnopqrst/update').send({ projectRef: 'zzzzzzzzzzzzzzzzzzzz' })).status).toBe(400);
    expect((await request(app).post('/api/connectors/remote-mcp/nope/update').send({ label: 'x' })).status).toBe(404);
    expect((await store.list()).map((s) => s.settings)).toEqual([{ readOnly: true }, { readOnly: true, projectRef: 'abcdefghijklmnopqrst' }]);
  });
});

describe('restart to apply', () => {
  const report: RemoteMcpApplyReport = {
    servers: [{
      id: 'zoho',
      eligible: 3,
      current: 1,
      pending: [
        { sessionName: 'dev-1', name: 'Dev', role: 'developer', runtimeType: 'claude-code', workingStatus: 'idle', reason: 'missing' },
        { sessionName: 'dev-2', name: 'Dev 2', role: 'developer', runtimeType: 'antigravity-cli', workingStatus: 'in_progress', reason: 'outdated' },
      ],
      pendingIdle: 1,
      unsupported: [{ sessionName: 'g-1', name: 'Gem', role: 'developer', runtimeType: 'gemini-cli' }],
    }],
    agents: [],
    roles: [{ role: 'developer', agents: 4, running: 4 }],
    needsRestart: 2,
  };

  it('the list says how many running agents still need a restart', async () => {
    await add();
    mockReport.mockResolvedValue(report);
    const listed = await request(app).get('/api/connectors/remote-mcp');
    expect(listed.body.data[0].restart).toEqual({ eligible: 3, current: 1, pending: 2, pendingIdle: 1, agents: report.servers[0].pending, unsupported: report.servers[0].unsupported });
  });

  it('GET /agents returns the whole report and restarts nothing', async () => {
    mockReport.mockResolvedValue(report);
    const res = await request(app).get('/api/connectors/remote-mcp/agents');
    expect(res.body).toMatchObject({ success: true, data: { needsRestart: 2, roles: [{ role: 'developer', agents: 4, running: 4 }] } });
    expect(res.body.note).toContain('next time they start');
  });

  it('the list still answers when the report cannot be built', async () => {
    await add();
    mockReport.mockRejectedValue(new Error('teams unreadable'));
    const listed = await request(app).get('/api/connectors/remote-mcp');
    expect(listed.status).toBe(200);
    expect(listed.body.data[0].restart).toBeUndefined();
  });

  it('takes the Antigravity bridge entry out when the last connection is removed', async () => {
    await add();
    await request(app).post('/api/connectors/remote-mcp/zoho/remove');
    expect(mockSync).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });
});
