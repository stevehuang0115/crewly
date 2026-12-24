/**
 * Tests for talking MCP to a command: the check that starts it, lists its
 * tools and always stops it; and the pool that keeps one running copy per
 * agent behind the proxy. A real program is started each time (a small
 * Node script), so spawning, pipes and signals are the real ones.
 *
 * @module services/connector/remote-mcp-stdio.service.test
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { REMOTE_MCP_CONSTANTS } from '../../constants.js';
import { StdioMcpClient, StdioMcpPool, probeStdioMcp, type StdioPoolServer, type StdioRpcMessage } from './remote-mcp-stdio.service.js';
import { processAlive, writeFakeStdioMcpServer } from './remote-mcp-stdio.testing.js';

jest.mock('../core/logger.service.js', () => ({
  LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() }) }) },
}));

const NODE = process.execPath;
let dir: string;
let script: string;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stdio-mcp-'));
  script = await writeFakeStdioMcpServer(dir);
});

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** The value a tool of the fake server answered with. */
function toolValue(answer: StdioRpcMessage | undefined): unknown {
  const content = (answer?.result?.content ?? []) as Array<{ text: string }>;
  return JSON.parse(content[0].text);
}

/** Wait until a process is gone (it was sent SIGTERM). */
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && processAlive(pid); i++) await new Promise((r) => setTimeout(r, 20));
  return !processAlive(pid);
}

describe('probeStdioMcp — the check', () => {
  it('starts the command, lists its tools, and stops it', async () => {
    const result = await probeStdioMcp({ command: NODE, args: [script], env: {} });
    expect(result).toEqual({ ok: true, toolCount: 4, tools: ['argv', 'env', 'pid', 'crash'], serverName: 'fake-stdio' });
  });

  it('skips lines on stdout that are not the protocol', async () => {
    const result = await probeStdioMcp({ command: NODE, args: [script, '--mode=banner'], env: {} });
    expect(result.ok).toBe(true);
  });

  it('says so when the program does not exist', async () => {
    const result = await probeStdioMcp({ command: 'crewly-no-such-program-xyz', args: [], env: {} });
    expect(result).toEqual({ ok: false, error: '"crewly-no-such-program-xyz" was not found on this computer. Install it, or give its full path.' });
  });

  it('reports an early exit with what the program said, minus its keys', async () => {
    const result = await probeStdioMcp({ command: NODE, args: [script, '--mode=die'], env: { FAKE_KEY: 'sk-SUPERSECRET-123' } });
    expect(result.ok).toBe(false);
    const error = (result as { error: string }).error;
    expect(error).toContain('exit code 2');
    expect(error).toContain('bad key (hidden)');
    expect(error).not.toContain('SUPERSECRET');
  });

  it('gives up on a program that never answers, within the timeout, and stops it', async () => {
    const pids: number[] = [];
    const { spawn } = jest.requireActual('child_process') as typeof import('child_process');
    const started = Date.now();
    const result = await probeStdioMcp(
      { command: NODE, args: [script, '--mode=silent'], env: {} },
      { timeoutMs: 400, spawnImpl: (cmd, args, opts) => {
        const child = spawn(cmd, args, opts);
        pids.push(child.pid as number);
        return child;
      } },
    );
    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/did not answer within 0 s\..*try again/);
    expect(pids).toHaveLength(1);
    expect(await gone(pids[0])).toBe(true);
  });
});

describe('StdioMcpClient — how the program is started', () => {
  it('passes arguments as they are, never through a shell', async () => {
    const marker = path.join(dir, 'shell-ran');
    const tricky = [`; touch ${marker}`, `$(touch ${marker})`, '`id`', '| cat', '*', 'two words'];
    const client = new StdioMcpClient({ command: NODE, args: [script, ...tricky], env: {} });
    client.start();
    try {
      const answer = await client.request({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'argv' } }, 5000);
      expect(toolValue(answer)).toEqual(tricky);
      await expect(fs.access(marker)).rejects.toThrow();
    } finally {
      client.close();
    }
  });

  it('gives the program the owner\'s variables and not the backend\'s secrets', async () => {
    process.env.CREWLY_TEST_BACKEND_SECRET = 'backend-only';
    const client = new StdioMcpClient({ command: NODE, args: [script], env: { MY_API_KEY: 'k-123' } });
    client.start();
    try {
      const mine = toolValue(await client.request({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'env', arguments: { name: 'MY_API_KEY' } } }, 5000)) as { names: string[]; value?: string };
      expect(mine.value).toBe('k-123');
      expect(mine.names).toContain('PATH');
      expect(mine.names).not.toContain('CREWLY_TEST_BACKEND_SECRET');
    } finally {
      delete process.env.CREWLY_TEST_BACKEND_SECRET;
      client.close();
    }
  });

  it('fails a waiting request when the program stops', async () => {
    const client = new StdioMcpClient({ command: NODE, args: [script], env: {} });
    client.start();
    await expect(client.request({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'crash' } }, 5000)).rejects.toMatchObject({ kind: 'exited', message: expect.stringContaining('exit code 3') });
    expect(client.alive).toBe(false);
    await expect(client.request({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 5000)).rejects.toMatchObject({ kind: 'exited' });
  });
});

describe('StdioMcpPool — what agents reach through the proxy', () => {
  let pool: StdioMcpPool;
  let now: number;
  const server = (over: Partial<StdioPoolServer> = {}): StdioPoolServer => ({ id: 'files', label: 'Files', command: NODE, args: [script], env: {}, ...over });
  const call = (id: number, name: string): StdioRpcMessage => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name } });
  const pidOf = async (srv: StdioPoolServer, session: string): Promise<number> => toolValue((await pool.forward(srv, session, [call(99, 'pid')], false)).body as StdioRpcMessage) as number;

  beforeEach(() => {
    now = 1_000_000;
    pool = new StdioMcpPool(undefined, () => now);
  });

  afterEach(() => {
    pool.closeAll();
  });

  it('starts the program on the first call and does the handshake for the agent', async () => {
    const out = await pool.forward(server(), 'ella', [{ jsonrpc: '2.0', id: 7, method: 'tools/list' }], false);
    expect(out.status).toBe(200);
    expect((out.body as StdioRpcMessage).id).toBe(7);
    expect(((out.body as StdioRpcMessage).result?.tools as unknown[]).length).toBe(4);
    expect(pool.size).toBe(1);
  });

  it('passes the agent\'s own initialize through, on a fresh program', async () => {
    const before = await pidOf(server(), 'ella');
    const init = await pool.forward(server(), 'ella', [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } } }], false);
    expect((init.body as StdioRpcMessage).result?.serverInfo).toEqual({ name: 'fake-stdio', version: '1.0.0' });
    expect(await pool.forward(server(), 'ella', [{ jsonrpc: '2.0', method: 'notifications/initialized' }], false)).toEqual({ status: 202 });
    const after = await pidOf(server(), 'ella');
    expect(after).not.toBe(before);
    expect(await gone(before)).toBe(true);
    expect(pool.size).toBe(1);
  });

  it('keeps one program per agent and reuses it', async () => {
    const ella = await pidOf(server(), 'ella');
    const rex = await pidOf(server(), 'rex');
    expect(rex).not.toBe(ella);
    expect(await pidOf(server(), 'ella')).toBe(ella);
    expect(pool.size).toBe(2);
  });

  it('answers a batch in the order asked', async () => {
    const out = await pool.forward(server(), 'ella', [call(1, 'pid'), { jsonrpc: '2.0', method: 'notifications/progress' }, call(2, 'argv'), call(3, 'nope')], true);
    const body = out.body as StdioRpcMessage[];
    expect(body.map((m) => m.id)).toEqual([1, 2, 3]);
    expect(body[2].error?.message).toBe('unknown tool');
  });

  it('starts the program again after it stopped, without the agent doing anything', async () => {
    const first = await pidOf(server(), 'ella');
    const crashed = await pool.forward(server(), 'ella', [call(5, 'crash')], false);
    expect((crashed.body as StdioRpcMessage).error?.message).toMatch(/^Files: The command stopped \(exit code 3\)/);
    const second = await pidOf(server(), 'ella');
    expect(second).not.toBe(first);
  });

  it('answers with an error the agent can read when the program cannot start', async () => {
    const out = await pool.forward(server({ command: 'crewly-no-such-program-xyz' }), 'ella', [call(1, 'pid')], false);
    expect(out).toEqual({ status: 200, body: { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Files: "crewly-no-such-program-xyz" was not found on this computer. Install it, or give its full path.' } } });
    expect(pool.size).toBe(0);
  });

  it('starts a new program when the command\'s variables changed', async () => {
    const before = await pidOf(server({ env: { KEY: 'old' } }), 'ella');
    const after = await pidOf(server({ env: { KEY: 'new' } }), 'ella');
    expect(after).not.toBe(before);
    expect(await gone(before)).toBe(true);
  });

  it('stops a connection\'s programs when it is changed or removed, and one agent\'s on request', async () => {
    const ella = await pidOf(server(), 'ella');
    const rex = await pidOf(server(), 'rex');
    const other = await pidOf(server({ id: 'notes' }), 'ella');
    pool.closeSession('files', 'rex');
    expect(await gone(rex)).toBe(true);
    expect(processAlive(ella)).toBe(true);
    pool.closeServer('files');
    expect(await gone(ella)).toBe(true);
    expect(processAlive(other)).toBe(true);
    expect(pool.size).toBe(1);
  });

  it('stops programs nobody has called for a while', async () => {
    const ella = await pidOf(server(), 'ella');
    now += REMOTE_MCP_CONSTANTS.STDIO.IDLE_MS - 1000;
    const rex = await pidOf(server(), 'rex');
    now += 2000;
    expect(pool.sweep()).toBe(1);
    expect(await gone(ella)).toBe(true);
    expect(processAlive(rex)).toBe(true);
  });

  it('never runs more than the cap: the least recently used goes first', async () => {
    const pids: number[] = [];
    for (let i = 0; i < REMOTE_MCP_CONSTANTS.STDIO.MAX_RUNNING + 1; i++) {
      now += 10;
      pids.push(await pidOf(server(), `agent-${i}`));
    }
    expect(pool.size).toBe(REMOTE_MCP_CONSTANTS.STDIO.MAX_RUNNING);
    expect(await gone(pids[0])).toBe(true);
    expect(processAlive(pids[1])).toBe(true);
  }, 30_000);
});
