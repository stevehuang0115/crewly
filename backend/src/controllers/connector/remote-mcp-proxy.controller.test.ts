/**
 * Tests for the agent → remote MCP proxy: agents only (403, never 401),
 * role allowlist, static headers + Bearer injection, refresh-and-retry on
 * 401, the owner-sign-in JSON-RPC error, and streamable-HTTP passthrough
 * (SSE body, Mcp-Session-Id both ways) against a real upstream server.
 *
 * @module controllers/connector/remote-mcp-proxy.controller.test
 */

import * as http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import express, { type Application } from 'express';
import { ownerUnlessAgentForTests } from '../../middleware/caller-identity.testing.js';
import { proxyRemoteMcp, rpcIdOf, setRemoteMcpProxyDeps, type ProxyDeps } from './remote-mcp-proxy.controller.js';
import type { RemoteMcpServer } from '../../services/connector/remote-mcp.service.js';
import { ConnectorUseAuditService, setConnectorUseAuditForTesting } from '../../services/connector/connector-use-audit.service.js';
import { SharedConnectionError } from '../../services/connector/shared-connections.service.js';
import type { ActivityEntryInput } from '../../services/activity/activity-log.service.js';

const logs: unknown[][] = [];
jest.mock('../../services/core/logger.service.js', () => {
  const log = (...args: unknown[]) => logs.push(args);
  return { LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: log, warn: log, debug: log, error: log }) }) } };
});
jest.mock('../../services/core/storage.service.js', () => ({
  StorageService: { getInstance: () => ({ findMemberBySessionName: async (s: string) => (s === 'sales-1' ? { member: { role: 'sales' } } : s === 'dev-1' ? { member: { role: 'developer' } } : null) }) },
}));

/** Upstream MCP server double. */
let upstream: http.Server;
let upstreamUrl: string;
let seen: Array<{ method: string; headers: http.IncomingHttpHeaders; body: string }>;
let respond: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', headers: req.headers, body });
      respond(req, res, body);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp/SECRETKEY123/message`;
});

afterAll(async () => {
  await new Promise<void>((r) => upstream.close(() => r()));
});

let server: RemoteMcpServer;
let tokens: string[];
let oauth: boolean;
let allowed: boolean;
let auth: { usesOAuth: jest.Mock; getAccessToken: jest.Mock; onUnauthorized: jest.Mock; view: jest.Mock };
let app: Application;

beforeEach(() => {
  logs.length = 0;
  seen = [];
  respond = (_req, res, body) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' });
    const id = (JSON.parse(body || '{}') as { id?: number }).id ?? null;
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true } }));
  };
  server = { id: 'zoho', label: 'Zoho', url: upstreamUrl, headers: { 'X-Static': 'static-value' }, createdAt: '' };
  tokens = ['AT-1'];
  oauth = true;
  allowed = true;
  auth = {
    usesOAuth: jest.fn(async () => oauth),
    getAccessToken: jest.fn(async () => tokens.shift() ?? null),
    onUnauthorized: jest.fn(async () => undefined),
    view: jest.fn(),
  };
  setRemoteMcpProxyDeps({
    servers: () => ({ get: async (id: string) => (id === 'zoho' ? server : undefined) }),
    auth: () => auth as unknown as ReturnType<ProxyDeps['auth']>,
    access: () => ({ isAllowed: async () => allowed, allowedRoles: async () => ['sales'] }),
    fetchImpl: (url, init) => fetch(url, init) as unknown as ReturnType<ProxyDeps['fetchImpl']>,
  });
  app = express();
  app.use(ownerUnlessAgentForTests);
  app.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: string }).rawBody = buf.toString('utf8'); } }));
  app.all('/api/connectors/remote-mcp/:id/mcp', proxyRemoteMcp);
});

const rpc = (body: unknown, session = 'dev-1') =>
  request(app).post('/api/connectors/remote-mcp/zoho/mcp').set('X-Agent-Session', session).set('Content-Type', 'application/json').set('Accept', 'application/json, text/event-stream').send(JSON.stringify(body));

describe('audit log of connector use (issue #969)', () => {
  let written: ActivityEntryInput[];
  beforeEach(() => {
    written = [];
    setConnectorUseAuditForTesting(new ConnectorUseAuditService({ record: (e) => written.push(e) }));
  });
  afterEach(() => setConnectorUseAuditForTesting(null));

  it('counts a tool call as a use, named after the tool, and not the session handshake', async () => {
    await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(written).toHaveLength(0);
    await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_leads', arguments: {} } });
    await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_leads', arguments: {} } });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ action: 'connector.use.allowed', actor: { type: 'agent' }, target: { type: 'connector', id: 'mcp:zoho' }, after: { what: 'search_leads' } });
  });

  it('writes a refusal with the allowed roles when the role may not use the server', async () => {
    allowed = false;
    await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ action: 'connector.use.refused', target: { type: 'connector', id: 'mcp:zoho' }, after: { reason: 'role_not_allowed', allowedRoles: ['sales'] } });
  });
});

it('refuses the owner and anonymous callers with 403 (never 401)', async () => {
  const res = await request(app).post('/api/connectors/remote-mcp/zoho/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(res.status).toBe(403);
  expect(seen).toHaveLength(0);
});

it('forwards with static headers and a Bearer token, passing Mcp-Session-Id both ways', async () => {
  const res = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/list' }).set('Mcp-Session-Id', 'sess-0').set('MCP-Protocol-Version', '2025-03-26');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ jsonrpc: '2.0', id: 7, result: { ok: true } });
  expect(res.headers['mcp-session-id']).toBe('sess-1');
  expect(seen[0].headers['authorization']).toBe('Bearer AT-1');
  expect(seen[0].headers['x-static']).toBe('static-value');
  expect(seen[0].headers['mcp-session-id']).toBe('sess-0');
  expect(seen[0].headers['mcp-protocol-version']).toBe('2025-03-26');
  expect(seen[0].headers['x-agent-session']).toBeUndefined();
  expect(JSON.parse(seen[0].body)).toEqual({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
});

it('enforces the role allowlist', async () => {
  allowed = false;
  const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(res.body.error.message).toContain('may not use Zoho');
  expect(seen).toHaveLength(0);
});

it('refreshes once on 401 and retries', async () => {
  tokens = ['AT-OLD', 'AT-NEW'];
  respond = (req, res, body) => {
    if (req.headers['authorization'] === 'Bearer AT-OLD') {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(body).id, result: {} }));
  };
  const res = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call' });
  expect(res.body).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
  expect(auth.getAccessToken).toHaveBeenLastCalledWith('zoho', { force: true });
  expect(seen.map((s) => s.headers['authorization'])).toEqual(['Bearer AT-OLD', 'Bearer AT-NEW']);
});

it('asks the owner to sign in when there is no token, answering a JSON-RPC error', async () => {
  tokens = [];
  const res = await rpc({ jsonrpc: '2.0', id: 9, method: 'initialize' });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ jsonrpc: '2.0', id: 9, error: { code: -32001 } });
  expect(res.body.error.message).toContain('sign in once');
  expect(auth.onUnauthorized).toHaveBeenCalledWith(server, 'dev-1');
  expect(seen).toHaveLength(0);
});

it('asks the owner when the refreshed token is refused too', async () => {
  tokens = ['AT-1', 'AT-2'];
  respond = (_req, res) => {
    res.writeHead(401);
    res.end();
  };
  const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(res.body.error.code).toBe(-32001);
  expect(auth.onUnauthorized).toHaveBeenCalledTimes(1);
});

it('streams an SSE response through', async () => {
  respond = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-sse' });
    res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
    setTimeout(() => {
      res.end('event: message\ndata: {"jsonrpc":"2.0","id":5,"result":{"done":true}}\n\n');
    }, 20);
  };
  const res = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call' }).buffer(true).parse((r, cb) => {
    let data = '';
    r.on('data', (c: Buffer) => (data += c.toString()));
    r.on('end', () => cb(null, data));
  });
  expect(res.headers['content-type']).toContain('text/event-stream');
  expect(res.headers['mcp-session-id']).toBe('sess-sse');
  expect(res.body).toContain('notifications/progress');
  expect(res.body).toContain('"done":true');
});

it('passes a GET (server-to-client stream) and a DELETE (end session)', async () => {
  tokens = ['AT-1', 'AT-1'];
  respond = (req, res) => {
    res.writeHead(req.method === 'GET' ? 405 : 204);
    res.end();
  };
  expect((await request(app).get('/api/connectors/remote-mcp/zoho/mcp').set('X-Agent-Session', 'dev-1')).status).toBe(405);
  expect((await request(app).delete('/api/connectors/remote-mcp/zoho/mcp').set('X-Agent-Session', 'dev-1').set('Mcp-Session-Id', 's')).status).toBe(204);
  expect(seen.map((s) => s.method)).toEqual(['GET', 'DELETE']);
});

it('works for a static-key server without a token', async () => {
  oauth = false;
  await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  expect(seen[0].headers['authorization']).toBeUndefined();
  expect(auth.getAccessToken).not.toHaveBeenCalled();
});

it('answers 404 for an unknown server', async () => {
  const res = await request(app).post('/api/connectors/remote-mcp/nope/mcp').set('X-Agent-Session', 'dev-1').send({ jsonrpc: '2.0', id: 1, method: 'x' });
  expect(res.body.error.message).toContain('No such remote MCP server');
});

it('never logs the URL or a token', async () => {
  tokens = [];
  await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  tokens = ['AT-SECRET'];
  await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const logged = JSON.stringify(logs);
  expect(logged).not.toContain('SECRETKEY');
  expect(logged).not.toContain('AT-SECRET');
});

describe('rpcIdOf', () => {
  it('reads request ids and ignores notifications', () => {
    expect(rpcIdOf('{"id":3}')).toBe(3);
    expect(rpcIdOf('[{"id":"a"}]')).toBe('a');
    expect(rpcIdOf('{"method":"notifications/initialized"}')).toBeUndefined();
    expect(rpcIdOf('nope')).toBeUndefined();
  });
});

describe('CREW-400: agents may not send mail through the Zoho connector', () => {
  beforeEach(() => auth.getAccessToken.mockResolvedValue('AT-1'));
  const call = (name: string, id: unknown = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });

  it.each(['ZohoMail_sendEmail', 'ZohoMail_sendReplyEmail', 'zohomail_SENDEMAIL', '  ZohoMail_sendEmail '])('refuses %s and never calls upstream', async (name) => {
    const res = await rpc(call(name, 5));
    expect(res.body).toEqual({ jsonrpc: '2.0', id: 5, error: { code: -32000, message: 'sending mail is not allowed for agents; save a draft instead' } });
    expect(seen).toHaveLength(0);
    expect(logs.some((l) => String(l[0]).includes('denied tool call refused') && JSON.stringify(l[1]).includes('dev-1'))).toBe(true);
  });

  it('refuses a batch that contains a send, forwarding nothing', async () => {
    const res = await rpc([call('ZohoMail_listEmails', 1), call('ZohoMail_sendEmail', 2)]);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.every((m: { error?: unknown }) => m.error)).toBe(true);
    expect(seen).toHaveLength(0);
  });

  it('passes read tools through', async () => {
    for (const name of ['ZohoMail_getMailAccounts', 'ZohoMail_listEmails', 'ZohoMail_getMessageContent']) {
      const res = await rpc(call(name, 3));
      expect(res.body).toEqual({ jsonrpc: '2.0', id: 3, result: { ok: true } });
    }
    expect(seen).toHaveLength(3);
  });

  it('hides denied tools from tools/list (JSON and SSE)', async () => {
    const tools = [{ name: 'ZohoMail_sendEmail' }, { name: 'ZohoMail_sendReplyEmail' }, { name: 'ZohoMail_listEmails' }, { name: 'ZohoMail_getMailAccounts' }];
    respond = (_r, res, b) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(b).id, result: { tools } }));
    };
    const res = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    expect(res.body.result.tools.map((t: { name: string }) => t.name)).toEqual(['ZohoMail_listEmails', 'ZohoMail_getMailAccounts']);

    respond = (_r, res, b) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(b).id, result: { tools } })}\n\n`);
    };
    const sse = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/list' }).buffer(true).parse((r, cb) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => cb(null, d)); });
    expect(sse.body).toContain('ZohoMail_listEmails');
    expect(sse.body).not.toContain('sendEmail');
  });

  it('does not restrict a server that has no deny list', async () => {
    server = { ...server, id: 'other' };
    setRemoteMcpProxyDeps({ servers: () => ({ get: async () => server }) });
    const res = await request(app).post('/api/connectors/remote-mcp/other/mcp').set('X-Agent-Session', 'dev-1').set('Content-Type', 'application/json').send(JSON.stringify(call('ZohoMail_sendEmail', 8)));
    expect(res.body.result).toEqual({ ok: true });
  });
});

describe('client disconnect mid-request (incident 2026-11-13: the abort shut the server down)', () => {
  let proxy: http.Server;
  let proxyPort: number;
  let rejections: unknown[];
  const onRejection = (reason: unknown): void => {
    rejections.push(reason);
  };
  /** Let the close event, the abort and any rejection it causes run. */
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 100));

  beforeEach(async () => {
    rejections = [];
    process.on('unhandledRejection', onRejection);
    auth.getAccessToken.mockResolvedValue('AT-1');
    proxy = http.createServer(app);
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
    proxyPort = (proxy.address() as AddressInfo).port;
  });

  afterEach(async () => {
    process.off('unhandledRejection', onRejection);
    proxy.closeAllConnections();
    await new Promise<void>((r) => proxy.close(() => r()));
  });

  /**
   * POST a JSON-RPC body as an agent and hang up once the upstream server
   * has started (but not finished) its answer.
   *
   * @param body - JSON-RPC request
   * @param upstreamStarted - Resolves when the upstream double has sent its first bytes
   */
  async function postAndHangUp(body: unknown, upstreamStarted: Promise<void>): Promise<void> {
    const payload = JSON.stringify(body);
    const client = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'POST',
      path: '/api/connectors/remote-mcp/zoho/mcp',
      headers: { 'X-Agent-Session': 'dev-1', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(payload) },
    });
    client.on('error', () => undefined);
    client.on('response', (r) => r.on('error', () => undefined).resume());
    client.end(payload);
    await upstreamStarted;
    await new Promise<void>((r) => setTimeout(r, 30));
    client.destroy();
    await settle();
  }

  it('a filtered tools/list whose agent hangs up while the upstream body is still arriving rejects nothing', async () => {
    let started!: () => void;
    const upstreamStarted = new Promise<void>((r) => (started = r));
    let upstreamClosed = false;
    respond = (_req, res) => {
      res.on('close', () => (upstreamClosed = true));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"jsonrpc":"2.0","id":4,"result":{"tools":[');
      started();
      // Never ends: the agent goes away first.
    };
    await postAndHangUp({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, upstreamStarted);
    expect(rejections).toEqual([]);
    // The upstream request was cancelled, not left running.
    expect(upstreamClosed).toBe(true);
  });

  it('a streamed answer whose agent hangs up mid-stream rejects nothing and cancels upstream', async () => {
    let started!: () => void;
    const upstreamStarted = new Promise<void>((r) => (started = r));
    let upstreamClosed = false;
    respond = (_req, res) => {
      res.on('close', () => (upstreamClosed = true));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
      started();
    };
    await postAndHangUp({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ZohoMail_listEmails', arguments: {} } }, upstreamStarted);
    expect(rejections).toEqual([]);
    expect(upstreamClosed).toBe(true);
  });

  it('an agent that hangs up before the upstream answers rejects nothing', async () => {
    let started!: () => void;
    const upstreamStarted = new Promise<void>((r) => (started = r));
    respond = () => started();
    await postAndHangUp({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'ZohoMail_listEmails', arguments: {} } }, upstreamStarted);
    expect(rejections).toEqual([]);
  });

  it('a failure that is not a disconnect still answers the agent instead of rejecting', async () => {
    setRemoteMcpProxyDeps({
      fetchImpl: async () => ({
        status: 200,
        headers: { get: (n: string) => (n === 'content-type' ? 'application/json' : null) },
        body: null,
        text: async () => {
          throw new Error('upstream body broke');
        },
      }),
    });
    const res = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
    await settle();
    expect(res.body).toEqual({ jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'Zoho is unreachable right now.' } });
    expect(rejections).toEqual([]);
  });

  it('a collaborator that throws answers 502 instead of rejecting', async () => {
    auth.usesOAuth.mockRejectedValue(new Error('token store unreadable'));
    const res = await rpc({ jsonrpc: '2.0', id: 8, method: 'tools/list' });
    await settle();
    expect(res.body).toEqual({ jsonrpc: '2.0', id: 8, error: { code: -32000, message: 'The remote MCP proxy could not complete this request. Try again.' } });
    expect(rejections).toEqual([]);
  });
});

describe('command (stdio) servers', () => {
  let forward: jest.Mock;
  let closeSession: jest.Mock;
  const files: RemoteMcpServer = { id: 'files', label: 'Files', url: '', transport: 'stdio', command: '/usr/bin/files-mcp', args: ['--root', '/data'], env: { API_KEY: 'sk-COMMANDSECRET' }, createdAt: '' };
  const post = (payload: unknown, session = 'dev-1') =>
    request(app).post('/api/connectors/remote-mcp/files/mcp').set('X-Agent-Session', session).set('Content-Type', 'application/json').send(JSON.stringify(payload));

  beforeEach(() => {
    forward = jest.fn(async (_server, _session, messages: Array<{ id?: number }>, batch: boolean) => {
      const answers = messages.filter((m) => m.id !== undefined).map((m) => ({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'read_file' }] } }));
      return answers.length === 0 ? { status: 202 } : { status: 200, body: batch ? answers : answers[0] };
    });
    closeSession = jest.fn();
    setRemoteMcpProxyDeps({
      servers: () => ({ get: async (id: string) => (id === 'files' ? files : undefined) }),
      stdio: () => ({ forward, closeSession }),
    });
  });

  it('carries a request to that agent\'s copy of the command and answers with plain JSON', async () => {
    const res = await post({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({ jsonrpc: '2.0', id: 4, result: { tools: [{ name: 'read_file' }] } });
    expect(forward).toHaveBeenCalledWith(
      { id: 'files', label: 'Files', command: '/usr/bin/files-mcp', args: ['--root', '/data'], env: { API_KEY: 'sk-COMMANDSECRET' } },
      'dev-1',
      [{ jsonrpc: '2.0', id: 4, method: 'tools/list' }],
      false,
    );
    // Nothing went to an address, no OAuth was looked up, and no secret was logged.
    expect(seen).toHaveLength(0);
    expect(auth.usesOAuth).not.toHaveBeenCalled();
    expect(JSON.stringify(logs)).not.toContain('COMMANDSECRET');
  });

  it('answers 202 to notifications and keeps a batch a batch', async () => {
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    const batch = await post([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
    expect(batch.body.map((m: { id: number }) => m.id)).toEqual([1, 2]);
    expect(forward).toHaveBeenLastCalledWith(expect.anything(), 'dev-1', expect.any(Array), true);
  });

  it('each agent has its own copy', async () => {
    await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'sales-1');
    expect(forward.mock.calls[0][1]).toBe('sales-1');
  });

  it('still checks the caller and the role before anything runs', async () => {
    const owner = await request(app).post('/api/connectors/remote-mcp/files/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(owner.status).toBe(403);
    allowed = false;
    const refused = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(refused.body.error.message).toMatch(/may not use Files/);
    expect(forward).not.toHaveBeenCalled();
  });

  it('has no stream to open (GET is 405), and DELETE stops the agent\'s copy', async () => {
    const get = await request(app).get('/api/connectors/remote-mcp/files/mcp').set('X-Agent-Session', 'dev-1').set('Accept', 'text/event-stream');
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe('POST, DELETE');
    const del = await request(app).delete('/api/connectors/remote-mcp/files/mcp').set('X-Agent-Session', 'dev-1');
    expect(del.status).toBe(200);
    expect(closeSession).toHaveBeenCalledWith('files', 'dev-1');
    expect(forward).not.toHaveBeenCalled();
  });

  it('refuses a body that is not JSON-RPC', async () => {
    const res = await request(app).post('/api/connectors/remote-mcp/files/mcp').set('X-Agent-Session', 'dev-1').set('Content-Type', 'application/json').send('[]');
    expect(res.status).toBe(400);
    expect(forward).not.toHaveBeenCalled();
  });

  it('answers the agent with a 502 when carrying the request throws', async () => {
    forward.mockRejectedValueOnce(new Error('boom /usr/bin/files-mcp sk-COMMANDSECRET'));
    const res = await post({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'read_file' } });
    expect(res.body).toEqual({ jsonrpc: '2.0', id: 9, error: { code: -32000, message: 'The remote MCP proxy could not complete this request. Try again.' } });
    expect(JSON.stringify(logs)).not.toContain('COMMANDSECRET');
  });
});

describe('connections shared by all of the owner\'s computers', () => {
  const shared = (over: object) => ({ shared: { id: 'zoho', label: 'Zoho', provider: 'zoho', kind: 'remote', host: 'x', machines: { mode: 'all' }, roles: null, rev: 1, createdAt: '', here: false, ...over } }) as unknown as Partial<RemoteMcpServer>;
  let credential: jest.Mock;
  let call: jest.Mock;
  beforeEach(() => {
    server = { ...server, url: '', headers: undefined, ...shared({}) };
    credential = jest.fn(async (_id: string, o: { force?: boolean }) => ({ url: upstreamUrl, headers: { 'X-A': '1' }, bearer: o.force ? 'NEW' : 'OLD' }));
    call = jest.fn(async () => ({ status: 200, body: { jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'find' }] } } }));
    setRemoteMcpProxyDeps({ shared: () => ({ credential, call }) as never });
  });

  it('are called with what Cloud gives, and once more with a new one after a 401', async () => {
    const good = respond;
    respond = (req, res, body) => (req.headers.authorization === 'Bearer OLD' ? (res.writeHead(401), res.end()) : good(req, res, body));
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(200);
    expect(seen.map((s) => s.headers.authorization)).toEqual(['Bearer OLD', 'Bearer NEW']);
    expect(seen[1].headers['x-a']).toBe('1');
    expect(credential).toHaveBeenLastCalledWith('zoho', { force: true, role: 'developer' });
    // This computer's own sign-ins are not asked.
    expect(auth.getAccessToken).not.toHaveBeenCalled();
  });

  it('ask the owner to sign in when Cloud has no valid sign-in', async () => {
    credential.mockRejectedValue(new SharedConnectionError('needs_auth', 'x', { url: upstreamUrl }));
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.body.error.code).toBe(-32001);
    await new Promise((r) => setTimeout(r, 5));
    expect(auth.onUnauthorized).toHaveBeenCalledWith(expect.objectContaining({ url: upstreamUrl }), 'dev-1');
  });

  it('a tool on another computer is used there, and the agent is told when that computer is off', async () => {
    server = { ...server, ...shared({ kind: 'local', hostInstanceId: 'mini' }) };
    const ok = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(ok.body.result.tools).toEqual([{ name: 'find' }]);
    expect(call).toHaveBeenCalledWith('zoho', { session: 'dev-1', role: 'developer' }, [expect.objectContaining({ method: 'tools/list' })], false);
    expect(seen).toEqual([]);
    call.mockRejectedValue(new SharedConnectionError('host_offline', 'x'));
    const off = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'find' } });
    expect(off.body.error.message).toMatch(/not online/);
  });
});
