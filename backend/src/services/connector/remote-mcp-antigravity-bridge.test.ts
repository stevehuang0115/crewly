/**
 * Tests for the Antigravity bridge: the one `crewly-connections` entry in
 * agy's MCP config (other servers untouched), and the generated script run
 * for real under Node against a fake backend proxy — tools named
 * `<server>__<tool>`, calls forwarded with the session's identity, and no
 * tools for a session Crewly handed nothing.
 *
 * @module services/connector/remote-mcp-antigravity-bridge.test
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import type { AddressInfo } from 'net';
import {
  antigravityBridgeEntry,
  antigravityBridgeScriptPath,
  antigravityBridgeSource,
  antigravityMcpConfigPath,
  syncAntigravityMcpBridge,
  writeAntigravityBridgeScript,
} from './remote-mcp-antigravity-bridge.js';

let crewlyHome: string;
let homeDir: string;

beforeEach(() => {
  crewlyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-crewly-'));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-home-'));
});

afterEach(() => {
  fs.rmSync(crewlyHome, { recursive: true, force: true });
  fs.rmSync(homeDir, { recursive: true, force: true });
});

const readConfig = (): { mcpServers: Record<string, unknown>; [key: string]: unknown } => JSON.parse(fs.readFileSync(antigravityMcpConfigPath(homeDir), 'utf8'));

describe('agy MCP config', () => {
  it('lives at ~/.gemini/config/mcp_config.json', () => {
    expect(antigravityMcpConfigPath('/h')).toBe('/h/.gemini/config/mcp_config.json');
    expect(antigravityBridgeScriptPath('/c')).toBe('/c/runtime/remote-mcp/antigravity-bridge.cjs');
  });

  it('creates the file (0600) with one stdio entry and writes the script (0700)', () => {
    expect(syncAntigravityMcpBridge({ enabled: true, crewlyHome, homeDir, nodePath: '/usr/bin/node' })).toBe('written');
    const script = antigravityBridgeScriptPath(crewlyHome);
    expect(readConfig()).toEqual({ mcpServers: { 'crewly-connections': { command: '/usr/bin/node', args: [script, path.join(crewlyHome, 'runtime', 'remote-mcp')] } } });
    expect(fs.statSync(antigravityMcpConfigPath(homeDir)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(script).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(script, 'utf8')).toBe(antigravityBridgeSource());
    expect(syncAntigravityMcpBridge({ enabled: true, crewlyHome, homeDir, nodePath: '/usr/bin/node' })).toBe('unchanged');
  });

  it('keeps the owner\'s own servers, other keys and the file mode', () => {
    const file = antigravityMcpConfigPath(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { mine: { url: 'https://mine.example/mcp', headers: { Authorization: 'Bearer MINE' } } }, other: 1 }), { mode: 0o644 });
    expect(syncAntigravityMcpBridge({ enabled: true, crewlyHome, homeDir })).toBe('written');
    expect(readConfig()).toMatchObject({ other: 1, mcpServers: { mine: { url: 'https://mine.example/mcp', headers: { Authorization: 'Bearer MINE' } }, 'crewly-connections': { command: process.execPath } } });
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);

    expect(syncAntigravityMcpBridge({ enabled: false, crewlyHome, homeDir })).toBe('removed');
    expect(readConfig()).toEqual({ mcpServers: { mine: { url: 'https://mine.example/mcp', headers: { Authorization: 'Bearer MINE' } } }, other: 1 });
    expect(syncAntigravityMcpBridge({ enabled: false, crewlyHome, homeDir })).toBe('unchanged');
  });

  it('removing from a missing file creates nothing', () => {
    expect(syncAntigravityMcpBridge({ enabled: false, crewlyHome, homeDir })).toBe('unchanged');
    expect(fs.existsSync(antigravityMcpConfigPath(homeDir))).toBe(false);
  });

  it('treats an empty file as {} and leaves alone what it cannot parse', () => {
    const file = antigravityMcpConfigPath(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    expect(syncAntigravityMcpBridge({ enabled: true, crewlyHome, homeDir })).toBe('written');

    for (const body of ['// a comment\n{ "mcpServers": {} }', '[1,2]', '{"mcpServers": []}']) {
      fs.writeFileSync(file, body);
      expect(syncAntigravityMcpBridge({ enabled: true, crewlyHome, homeDir })).toBe('skipped-not-object');
      expect(fs.readFileSync(file, 'utf8')).toBe(body);
    }
  });

  it('writes through a symlinked config instead of replacing the link', () => {
    const file = antigravityMcpConfigPath(homeDir);
    const real = path.join(homeDir, 'dotfiles-mcp.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(real, '{}');
    fs.symlinkSync(real, file);
    expect(syncAntigravityMcpBridge({ enabled: true, crewlyHome, homeDir })).toBe('written');
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(real, 'utf8')).mcpServers['crewly-connections']).toBeDefined();
  });

  it('the entry holds no secret and no session: only the script and the runtime dir', () => {
    const entry = antigravityBridgeEntry(crewlyHome, '/usr/bin/node');
    expect(entry).toEqual({ command: '/usr/bin/node', args: [antigravityBridgeScriptPath(crewlyHome), path.join(crewlyHome, 'runtime', 'remote-mcp')] });
  });
});

interface ProxyCall { path: string; headers: http.IncomingHttpHeaders; body: { id?: number; method: string; params?: Record<string, unknown> } }

/**
 * A fake backend proxy: two MCP servers, one answering in SSE.
 *
 * @param calls - Where each request is recorded
 * @returns The HTTP server
 */
function fakeProxy(calls: ProxyCall[]): http.Server {
  return http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw) as ProxyCall['body'];
      calls.push({ path: req.url ?? '', headers: req.headers, body });
      const id = (req.url ?? '').split('/')[4];
      if (id === 'denied') {
        res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ success: false, error: 'not_allowed' }));
        return;
      }
      if (body.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: unknown = {};
      if (body.method === 'initialize') result = { protocolVersion: '2025-03-26', serverInfo: { name: id } };
      if (body.method === 'tools/list') result = { tools: id === 'github' ? [{ name: 'get_me', description: 'Who am I', inputSchema: { type: 'object' } }, { name: 'search_code', inputSchema: { type: 'object' } }] : [{ name: 'list_tables', description: 'Tables', inputSchema: { type: 'object' } }] };
      if (body.method === 'tools/call') result = { content: [{ type: 'text', text: `${id}:${String(body.params?.name)}:${JSON.stringify(body.params?.arguments)}` }] };
      const payload = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
      if (id === 'supabase') res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sb-1' }).end(`event: message\ndata: ${payload}\n\n`);
      else res.writeHead(200, { 'content-type': 'application/json' }).end(payload);
    });
  });
}

/**
 * Talk to a running bridge over stdio.
 *
 * @param child - The bridge process
 * @returns `request(method, params)` resolving with the JSON-RPC reply
 */
function client(child: ChildProcessWithoutNullStreams): (method: string, params?: unknown) => Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const waiting = new Map<number, (m: { result?: Record<string, unknown>; error?: { code: number; message: string } }) => void>();
  let buffer = '';
  let next = 1;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  return (method, params) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`);
  });
}

describe('the bridge script, run under Node', () => {
  const calls: ProxyCall[] = [];
  let proxy: http.Server;
  let base: string;
  const children: ChildProcessWithoutNullStreams[] = [];

  beforeEach(async () => {
    calls.length = 0;
    proxy = fakeProxy(calls);
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/api/connectors/remote-mcp`;
  });

  afterEach(async () => {
    for (const child of children.splice(0)) child.kill();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  });

  /**
   * Start the bridge as agy would: script + runtime dir, identity in the env.
   *
   * @param session - CREWLY_SESSION_NAME (empty = agy run outside Crewly)
   * @returns The process
   */
  function start(session: string): ChildProcessWithoutNullStreams {
    const script = writeAntigravityBridgeScript(crewlyHome);
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, ...(session ? { CREWLY_SESSION_NAME: session, CREWLY_AGENT_BADGE: 'badge-of-' + session } : {}) };
    const child = spawn(process.execPath, [script, path.join(crewlyHome, 'runtime', 'remote-mcp')], { env });
    children.push(child);
    return child;
  }

  /**
   * Write a session's bridge file, as the launch does.
   *
   * @param session - Session name
   * @param ids - Server ids
   */
  function handOver(session: string, ids: string[]): void {
    const dir = path.join(crewlyHome, 'runtime', 'remote-mcp', session);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'antigravity-bridge.json'), JSON.stringify({ servers: ids.map((id) => ({ id, label: id === 'github' ? 'GitHub' : id, url: `${base}/${id}/mcp` })) }));
  }

  it('lists every server\'s tools under its id and forwards calls with the agent\'s identity', async () => {
    handOver('team-dev-1', ['github', 'supabase']);
    const request = client(start('team-dev-1'));

    const init = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'agy', version: '1' } });
    expect(init.result).toMatchObject({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'crewly-connections' } });
    // agy 1.6 asks this first; an MCP server that does not know it says so.
    expect((await request('server/discover')).error?.code).toBe(-32601);
    expect((await request('ping')).result).toEqual({});

    const listed = await request('tools/list', {});
    const tools = listed.result?.tools as Array<{ name: string; description: string; inputSchema: unknown }>;
    expect(tools.map((t) => t.name)).toEqual(['github__get_me', 'github__search_code', 'supabase__list_tables']);
    expect(tools[0]).toMatchObject({ description: '[GitHub] Who am I', inputSchema: { type: 'object' } });
    expect(tools[1].description).toBe('[GitHub] ');

    const called = await request('tools/call', { name: 'supabase__list_tables', arguments: { schema: 'public' } });
    expect(called.result).toEqual({ content: [{ type: 'text', text: 'supabase:list_tables:{"schema":"public"}' }] });

    for (const call of calls) {
      expect(call.headers['x-agent-session']).toBe('team-dev-1');
      expect(call.headers['x-agent-badge']).toBe('badge-of-team-dev-1');
    }
    const toSupabase = calls.filter((c) => c.path.includes('/supabase/'));
    expect(toSupabase.map((c) => c.body.method)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
    // The upstream MCP session and protocol version are carried after initialize.
    expect(toSupabase[0].headers['mcp-session-id']).toBeUndefined();
    expect(toSupabase[3].headers['mcp-session-id']).toBe('sb-1');
    expect(toSupabase[3].headers['mcp-protocol-version']).toBe('2025-03-26');
    expect(toSupabase[3].body.params).toEqual({ name: 'list_tables', arguments: { schema: 'public' } });
  }, 20000);

  it('a server the proxy refuses just has no tools; the others still work', async () => {
    handOver('team-dev-1', ['denied', 'github']);
    const request = client(start('team-dev-1'));
    await request('initialize', {});
    const tools = (await request('tools/list', {})).result?.tools as Array<{ name: string }>;
    expect(tools.map((t) => t.name)).toEqual(['github__get_me', 'github__search_code']);
    const refused = await request('tools/call', { name: 'denied__anything', arguments: {} });
    expect(refused.error?.message).toContain('403');
    expect((await request('tools/call', { name: 'nowhere__x', arguments: {} })).error?.code).toBe(-32602);
  }, 20000);

  it('serves no tools to a session that was handed nothing, or to agy run outside Crewly', async () => {
    handOver('team-dev-1', ['github']);
    for (const session of ['team-sales-1', '']) {
      const request = client(start(session));
      expect((await request('initialize', {})).result).toMatchObject({ serverInfo: { name: 'crewly-connections' } });
      expect((await request('tools/list', {})).result).toEqual({ tools: [] });
    }
    expect(calls).toEqual([]);
  }, 20000);

  it('holds no secret: the script and the session file carry proxy URLs only', () => {
    handOver('team-dev-1', ['github']);
    const source = antigravityBridgeSource();
    expect(source).not.toMatch(/Bearer [A-Za-z0-9]/);
    expect(source).toContain('X-Agent-Badge');
    expect(fs.readFileSync(path.join(crewlyHome, 'runtime', 'remote-mcp', 'team-dev-1', 'antigravity-bridge.json'), 'utf8')).toContain('127.0.0.1');
  });
});
