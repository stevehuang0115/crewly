/**
 * Tests for "restart to apply": which running agents lack the current
 * connections, read from what each launch recorded. Reports only.
 *
 * @module services/connector/remote-mcp-apply.service.test
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { computeApplyReport, getRemoteMcpApplyReport, listAgentsFromStorage, readDelivered, type RunningAgent } from './remote-mcp-apply.service.js';
import { remoteMcpSessionDir, type RemoteMcpDeliveredRecord } from './remote-mcp-launch.service.js';
import type { RemoteMcpServer } from './remote-mcp.service.js';

jest.mock('../core/logger.service.js', () => ({
  LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() }) }) },
}));

let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-mcp-apply-'));
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

const agent = (sessionName: string, role: string, runtimeType = 'claude-code', extra: Partial<RunningAgent> = {}): RunningAgent => ({ running: true, sessionName, name: sessionName, role, runtimeType, workingStatus: 'idle', ...extra });
const record = (sessionName: string, runtimeType: string, servers: Record<string, number>): RemoteMcpDeliveredRecord => ({ sessionName, role: 'developer', runtimeType, at: '2026-12-23T09:00:00.000Z', servers });
const server = (id: string, rev = 1): RemoteMcpServer => ({ id, label: id, url: `https://${id}.example/mcp`, createdAt: '', rev });

/**
 * Write a file into a session's launch dir.
 *
 * @param sessionName - Session
 * @param file - File name
 * @param body - Contents
 */
async function put(sessionName: string, file: string, body: string): Promise<void> {
  const dir = remoteMcpSessionDir(home, sessionName);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, file), body);
}

describe('computeApplyReport', () => {
  it('tells missing from outdated from extra, per agent and per server', () => {
    const report = computeApplyReport([server('github', 2), server('supabase')], [
      { agent: agent('dev-1', 'developer'), allowed: ['github', 'supabase'], delivered: record('dev-1', 'claude-code', { github: 2, supabase: 1 }) },
      { agent: agent('dev-2', 'developer', 'codex-cli', { workingStatus: 'in_progress' }), allowed: ['github', 'supabase'], delivered: record('dev-2', 'codex-cli', { github: 1 }) },
      { agent: agent('dev-3', 'developer', 'antigravity-cli'), allowed: ['github', 'supabase'], delivered: null },
      { agent: agent('sales-1', 'sales'), allowed: [], delivered: record('sales-1', 'claude-code', { github: 2, gone: 1 }) },
    ]);
    const by = Object.fromEntries(report.agents.map((a) => [a.sessionName, a]));
    expect(by['dev-1']).toMatchObject({ missing: [], outdated: [], extra: [], needsRestart: false, deliveredAt: '2026-12-23T09:00:00.000Z' });
    expect(by['dev-2']).toMatchObject({ missing: ['supabase'], outdated: ['github'], needsRestart: true });
    expect(by['dev-3']).toMatchObject({ supported: true, missing: ['github', 'supabase'], delivered: [], needsRestart: true });
    // Handed something it may no longer use: the proxy refuses it; no restart needed.
    expect(by['sales-1']).toMatchObject({ wanted: [], extra: ['github', 'gone'], needsRestart: false });
    expect(report.needsRestart).toBe(2);

    expect(report.servers[0]).toEqual({
      id: 'github',
      eligible: 3,
      current: 1,
      pending: [
        { sessionName: 'dev-2', name: 'dev-2', role: 'developer', runtimeType: 'codex-cli', workingStatus: 'in_progress', reason: 'outdated' },
        { sessionName: 'dev-3', name: 'dev-3', role: 'developer', runtimeType: 'antigravity-cli', workingStatus: 'idle', reason: 'missing' },
      ],
      pendingIdle: 1,
      unsupported: [],
    });
    expect(report.servers[1]).toMatchObject({ id: 'supabase', eligible: 3, current: 1, pendingIdle: 1 });
  });

  it('agents on a runtime that receives nothing are listed apart, never as "restart"', () => {
    const report = computeApplyReport([server('github')], [{ agent: agent('gem-1', 'developer', 'gemini-cli'), allowed: ['github'], delivered: null }]);
    expect(report.agents[0]).toMatchObject({ supported: false, missing: [], needsRestart: false });
    expect(report.servers[0]).toMatchObject({ eligible: 0, pending: [], unsupported: [{ sessionName: 'gem-1', name: 'gem-1', role: 'developer', runtimeType: 'gemini-cli' }] });
    expect(report.needsRestart).toBe(0);
  });

  it('goes by the runtime the session actually launched on', () => {
    const report = computeApplyReport([server('github')], [{ agent: agent('dev-1', 'developer', 'gemini-cli'), allowed: ['github'], delivered: record('dev-1', 'claude-code', { github: 1 }) }]);
    expect(report.agents[0]).toMatchObject({ runtimeType: 'claude-code', supported: true, needsRestart: false });
  });

  it('stopped agents count for roles only', () => {
    const report = computeApplyReport([server('github')], [
      { agent: agent('dev-1', 'developer'), allowed: ['github'], delivered: record('dev-1', 'claude-code', { github: 1 }) },
      { agent: agent('dev-2', 'developer', 'claude-code', { running: false }), allowed: ['github'], delivered: null },
      { agent: agent('orc', 'orchestrator', 'claude-code', { running: false }), allowed: ['github'], delivered: null },
    ]);
    expect(report.agents.map((a) => a.sessionName)).toEqual(['dev-1']);
    expect(report.roles).toEqual([{ role: 'developer', agents: 2, running: 1 }, { role: 'orchestrator', agents: 1, running: 0 }]);
    expect(report.servers[0]).toMatchObject({ eligible: 1, current: 1, pending: [] });
  });
});

describe('readDelivered', () => {
  it('reads the launch record', async () => {
    await put('dev-1', 'delivered.json', JSON.stringify(record('dev-1', 'antigravity-cli', { github: 3 })));
    expect(await readDelivered(home, 'dev-1')).toEqual(record('dev-1', 'antigravity-cli', { github: 3 }));
  });

  it('falls back to the launch files of a session started before the record existed', async () => {
    await put('claude-1', 'claude-mcp.json', JSON.stringify({ mcpServers: { zoho: {}, github: {} } }));
    expect(await readDelivered(home, 'claude-1')).toMatchObject({ runtimeType: 'claude-code', servers: { zoho: 1, github: 1 } });
    await put('codex-1', 'codex-zoho-url.toml', 'x');
    await put('codex-1', 'codex-zoho-headers.toml', 'x');
    expect(await readDelivered(home, 'codex-1')).toMatchObject({ runtimeType: 'codex-cli', servers: { zoho: 1 } });
  });

  it('is null for a session that was handed nothing, or a broken record', async () => {
    expect(await readDelivered(home, 'nobody')).toBeNull();
    await put('broken', 'delivered.json', '{not json');
    expect(await readDelivered(home, 'broken')).toBeNull();
  });
});

describe('listAgentsFromStorage', () => {
  it('lists the orchestrator and every member with a session, marking who is running', async () => {
    const storage = {
      getOrchestratorStatus: jest.fn().mockResolvedValue({ sessionName: 'crewly-orc', agentStatus: 'active', workingStatus: 'idle', runtimeType: 'claude-code' }),
      getTeams: jest.fn().mockResolvedValue([
        {
          id: 't1',
          name: 'Core',
          members: [
            { sessionName: 'dev-1', name: 'Dev', role: 'developer', runtimeType: 'antigravity-cli', agentStatus: 'active', workingStatus: 'in_progress' },
            { sessionName: 'dev-2', name: 'Dev 2', role: 'developer', runtimeType: 'codex-cli', agentStatus: 'inactive', workingStatus: 'idle' },
            { sessionName: '', name: 'No session', role: 'qa', runtimeType: 'claude-code', agentStatus: 'active', workingStatus: 'idle' },
          ],
        },
      ]),
    } as unknown as Parameters<typeof listAgentsFromStorage>[0];
    expect(await listAgentsFromStorage(storage)).toEqual([
      { running: true, sessionName: 'crewly-orc', name: 'Orchestrator', role: 'orchestrator', runtimeType: 'claude-code', workingStatus: 'idle' },
      { running: true, sessionName: 'dev-1', name: 'Dev', role: 'developer', runtimeType: 'antigravity-cli', workingStatus: 'in_progress', teamId: 't1', teamName: 'Core' },
      { running: false, sessionName: 'dev-2', name: 'Dev 2', role: 'developer', runtimeType: 'codex-cli', workingStatus: 'idle', teamId: 't1', teamName: 'Core' },
    ]);
  });
});

describe('getRemoteMcpApplyReport', () => {
  it('puts the store, the role allowlist and the launch records together', async () => {
    await put('dev-1', 'delivered.json', JSON.stringify(record('dev-1', 'claude-code', { github: 1 })));
    const report = await getRemoteMcpApplyReport({
      crewlyHome: home,
      servers: async () => [server('github', 2), server('supabase')],
      isAllowed: async (id, role) => id === 'github' || role === 'developer',
      agents: async () => [agent('dev-1', 'developer'), agent('sales-1', 'sales')],
    });
    expect(report.agents.find((a) => a.sessionName === 'dev-1')).toMatchObject({ wanted: ['github', 'supabase'], outdated: ['github'], missing: ['supabase'], needsRestart: true });
    expect(report.agents.find((a) => a.sessionName === 'sales-1')).toMatchObject({ wanted: ['github'], missing: ['github'] });
    expect(report.needsRestart).toBe(2);
  });

  it('with no connections nobody needs a restart, and roles are still listed', async () => {
    const report = await getRemoteMcpApplyReport({ crewlyHome: home, servers: async () => [], isAllowed: async () => true, agents: async () => [agent('dev-1', 'developer')] });
    expect(report).toMatchObject({ servers: [], needsRestart: 0, roles: [{ role: 'developer', agents: 1, running: 1 }] });
  });
});
