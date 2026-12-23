/**
 * Tests for the launch-time injection of remote MCP servers: Claude Code
 * `--mcp-config`, Codex `-c mcp_servers.*`, role gating, 0600 files under
 * CREWLY_HOME, every server through the backend proxy (no server URL, key
 * or token in any launch file) and nothing secret on the command line —
 * plus Antigravity's bridge (session file + one entry in agy's MCP config)
 * and the record of what each launch handed over.
 *
 * @module services/connector/remote-mcp-launch.service.test
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import {
  buildClaudeMcpConfig,
  buildRemoteMcpLaunchFlags,
  remoteMcpProxyUrl,
  remoteMcpSessionDir,
  toTomlInlineTable,
} from './remote-mcp-launch.service.js';
import { verifyAgentBadge } from '../core/owner-auth.service.js';
import { RemoteMcpService } from './remote-mcp.service.js';
import { ConnectorAccessService } from './connector-access.service.js';
import { injectRuntimeFlags } from '../../utils/runtime-model-flags.utils.js';

const logs: unknown[][] = [];
jest.mock('../core/logger.service.js', () => {
  const log = (...args: unknown[]) => logs.push(args);
  return { LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: log, warn: log, debug: log, error: log }) }) } };
});

const ZOHO_URL = 'https://crm-600.zohomcp.com/mcp/SECRETKEY123/message';
const API = 'http://localhost:8787';

let home: string;
/** The HOME agy would run with (never the real one). */
let agyHome: string;
let access: ConnectorAccessService;
let service: RemoteMcpService;

beforeEach(async () => {
  logs.length = 0;
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-mcp-launch-'));
  agyHome = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-mcp-launch-agy-'));
  access = new ConnectorAccessService(home);
  service = new RemoteMcpService(home, access);
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
  await fs.rm(agyHome, { recursive: true, force: true });
});

const launch = (runtimeType: string, role = 'developer', sessionName = 'team-dev-1') =>
  buildRemoteMcpLaunchFlags({ sessionName, role, runtimeType, crewlyHome: home, homeDir: agyHome, service, apiBaseUrl: API });

describe('Claude Code', () => {
  it('writes a 0600 --mcp-config file under CREWLY_HOME and passes only its path', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL, provider: 'zoho' });
    const result = await launch('claude-code');
    const file = path.join(remoteMcpSessionDir(home, 'team-dev-1'), 'claude-mcp.json');
    expect(result).toEqual({ flags: ['--mcp-config', `'${file}'`], servers: ['zoho'] });
    const config = JSON.parse(await fs.readFile(file, 'utf8')) as { mcpServers: { zoho: { type: string; url: string; headers: Record<string, string> } } };
    expect(config.mcpServers.zoho).toMatchObject({ type: 'http', url: `${API}/api/connectors/remote-mcp/zoho/mcp` });
    expect(config.mcpServers.zoho.headers['X-Agent-Session']).toBe('team-dev-1');
    expect(verifyAgentBadge(config.mcpServers.zoho.headers['X-Agent-Badge'])).toBe('team-dev-1');
    expect(await fs.readFile(file, 'utf8')).not.toContain('SECRETKEY');
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect(file.startsWith(home)).toBe(true);

    // Lands right after the binary, keeps the rest (no --strict-mcp-config).
    const cmd = injectRuntimeFlags('claude --dangerously-skip-permissions', 'claude-code', result.flags);
    expect(cmd).toBe(`claude --mcp-config '${file}' --dangerously-skip-permissions`);
    expect(cmd).not.toContain('SECRETKEY');
    expect(cmd).not.toContain('--strict-mcp-config');
  });

  it('never puts a server\'s own headers in the config (the proxy adds them)', () => {
    const config = buildClaudeMcpConfig([{ id: 'x', label: 'X', url: 'https://x.dev/mcp', headers: { Authorization: 'Bearer STATIC' }, createdAt: '' }], 's', API);
    expect(config.mcpServers.x.url).toBe(remoteMcpProxyUrl(API, 'x'));
    expect(JSON.stringify(config)).not.toContain('STATIC');
  });
});

describe('Codex', () => {
  it('passes -c overrides whose values the shell reads from 0600 files', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await service.add({ label: 'Other', url: 'https://other.dev/mcp', headers: { Authorization: 'Bearer TOK"EN' } });
    const result = await launch('codex-cli');
    expect(result.servers).toEqual(['zoho', 'other']);
    const flagStr = result.flags.join(' ');
    expect(flagStr).not.toContain('SECRETKEY');
    expect(flagStr).not.toContain('TOK');
    expect(result.flags.filter((f) => f === '-c')).toHaveLength(4);

    // What the shell hands Codex after expansion: proxy URLs + identity headers only.
    const argv = execFileSync('bash', ['-c', `for a in ${flagStr}; do printf '%s\\n' "$a"; done`], { encoding: 'utf8' })
      .split('\n').filter(Boolean);
    expect(argv.filter((a) => a !== '-c')).toEqual([
      `mcp_servers.zoho.url="${API}/api/connectors/remote-mcp/zoho/mcp"`,
      expect.stringMatching(/^mcp_servers\.zoho\.http_headers=\{ "X-Agent-Session" = "team-dev-1", "X-Agent-Badge" = ".+" \}$/),
      `mcp_servers.other.url="${API}/api/connectors/remote-mcp/other/mcp"`,
      expect.stringMatching(/^mcp_servers\.other\.http_headers=/),
    ]);
    expect(argv.join(' ')).not.toContain('TOK');
    const dir = remoteMcpSessionDir(home, 'team-dev-1');
    for (const f of await fs.readdir(dir)) expect((await fs.stat(path.join(dir, f))).mode & 0o777).toBe(0o600);

    const cmd = injectRuntimeFlags('codex -a never -s danger-full-access', 'codex-cli', result.flags);
    expect(cmd.startsWith(`codex ${flagStr} -a never`)).toBe(true);
  });

  it('builds TOML inline tables from headers', () => {
    expect(toTomlInlineTable({ 'X-A': 'b', C: 'd"e' })).toBe('{ "X-A" = "b", "C" = "d\\"e" }');
  });
});

describe('gating and skips', () => {
  it('adds nothing for a role outside the allowlist and clears stale files', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await launch('claude-code', 'developer');
    await access.setAllowedRoles('mcp:zoho', ['sales']);
    expect(await launch('claude-code', 'developer')).toEqual({ flags: [], servers: [], skipped: 'no-servers' });
    await expect(fs.stat(remoteMcpSessionDir(home, 'team-dev-1'))).rejects.toThrow();
    expect((await launch('claude-code', 'sales')).servers).toEqual(['zoho']);
  });

  it('adds nothing when there are no servers', async () => {
    expect(await launch('claude-code')).toEqual({ flags: [], servers: [], skipped: 'no-servers' });
  });

  it.each(['gemini-cli', 'opencode-cli', 'crewly-agent'])('skips %s with a log line', async (runtime) => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    expect(await launch(runtime)).toEqual({ flags: [], servers: [], skipped: 'unsupported-runtime' });
    expect(JSON.stringify(logs)).toContain('not supported for this runtime');
  });

  it('never throws and never logs the URL', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    const broken = { serversForRole: jest.fn().mockRejectedValue(new Error('disk')) } as unknown as RemoteMcpService;
    expect(await buildRemoteMcpLaunchFlags({ sessionName: 's', role: 'r', runtimeType: 'claude-code', crewlyHome: home, service: broken }))
      .toEqual({ flags: [], servers: [], skipped: 'error' });
    await launch('claude-code');
    await launch('codex-cli');
    expect(JSON.stringify(logs)).not.toContain('SECRETKEY');
  });

  it('sanitises the session name into a directory under CREWLY_HOME', () => {
    const dir = remoteMcpSessionDir(home, '../../etc');
    expect(path.dirname(dir)).toBe(path.join(home, 'runtime/remote-mcp'));
    expect(path.basename(dir)).not.toMatch(/^\./);
  });
});

describe('Antigravity', () => {
  const agyConfig = () => path.join(agyHome, '.gemini', 'config', 'mcp_config.json');

  it('writes the session\'s bridge file (proxy URLs only) and one entry in agy\'s MCP config; no flags', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL, provider: 'zoho' });
    await service.add({ label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/readonly', provider: 'github', token: 'github_pat_TOPSECRET0123456789' });
    const result = await launch('antigravity-cli');
    expect(result).toEqual({ flags: [], servers: ['zoho', 'github'] });

    const dir = remoteMcpSessionDir(home, 'team-dev-1');
    const file = path.join(dir, 'antigravity-bridge.json');
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
      servers: [
        { id: 'zoho', label: 'Zoho', url: `${API}/api/connectors/remote-mcp/zoho/mcp` },
        { id: 'github', label: 'GitHub', url: `${API}/api/connectors/remote-mcp/github/mcp` },
      ],
    });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);

    const config = JSON.parse(await fs.readFile(agyConfig(), 'utf8')) as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(Object.keys(config.mcpServers)).toEqual(['crewly-connections']);
    expect(config.mcpServers['crewly-connections'].args).toEqual([path.join(home, 'runtime', 'remote-mcp', 'antigravity-bridge.cjs'), path.join(home, 'runtime', 'remote-mcp')]);
    await expect(fs.stat(config.mcpServers['crewly-connections'].args[0])).resolves.toBeDefined();

    // Nothing secret anywhere agy can read.
    for (const f of [file, agyConfig(), config.mcpServers['crewly-connections'].args[0]]) {
      const text = await fs.readFile(f, 'utf8');
      expect(text).not.toContain('SECRETKEY');
      expect(text).not.toContain('TOPSECRET');
    }
  });

  it('only the role\'s servers reach the session; a role with none gets no file', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await access.setAllowedRoles('mcp:zoho', ['sales']);
    expect(await launch('antigravity-cli', 'developer')).toEqual({ flags: [], servers: [], skipped: 'no-servers' });
    await expect(fs.stat(remoteMcpSessionDir(home, 'team-dev-1'))).rejects.toThrow();
    // Something is still connected, so the entry is not touched (and none was written).
    await expect(fs.stat(agyConfig())).rejects.toThrow();
    expect((await launch('antigravity-cli', 'sales', 'team-sales-1')).servers).toEqual(['zoho']);
  });

  it('takes its entry out again once nothing is connected, keeping the owner\'s servers', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await launch('antigravity-cli');
    const config = JSON.parse(await fs.readFile(agyConfig(), 'utf8'));
    config.mcpServers.mine = { url: 'https://mine.example/mcp' };
    await fs.writeFile(agyConfig(), JSON.stringify(config));
    await service.remove('zoho');
    expect(await launch('antigravity-cli')).toEqual({ flags: [], servers: [], skipped: 'no-servers' });
    expect(JSON.parse(await fs.readFile(agyConfig(), 'utf8'))).toEqual({ mcpServers: { mine: { url: 'https://mine.example/mcp' } } });
  });

  it('leaves a config it cannot parse alone and starts the agent without connections', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await fs.mkdir(path.dirname(agyConfig()), { recursive: true });
    await fs.writeFile(agyConfig(), '// mine\n{}');
    expect(await launch('antigravity-cli')).toEqual({ flags: [], servers: [], skipped: 'error' });
    expect(await fs.readFile(agyConfig(), 'utf8')).toBe('// mine\n{}');
    await expect(fs.stat(remoteMcpSessionDir(home, 'team-dev-1'))).rejects.toThrow();
  });
});

describe('what a launch handed over (delivered.json)', () => {
  it.each(['claude-code', 'codex-cli', 'antigravity-cli'])('%s records each server and its revision', async (runtime) => {
    await service.add({ label: 'GitHub', url: 'https://api.githubcopilot.com/mcp/readonly', provider: 'github', settings: { readOnly: true } });
    await service.update('github', { url: 'https://api.githubcopilot.com/mcp/', settings: { readOnly: false } });
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await launch(runtime);
    const file = path.join(remoteMcpSessionDir(home, 'team-dev-1'), 'delivered.json');
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ sessionName: 'team-dev-1', role: 'developer', runtimeType: runtime, at: expect.any(String), servers: { github: 2, zoho: 1 } });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  it('is gone after a launch that hands over nothing', async () => {
    await service.add({ label: 'Zoho', url: ZOHO_URL });
    await launch('claude-code');
    await access.setAllowedRoles('mcp:zoho', ['sales']);
    await launch('claude-code');
    await expect(fs.stat(path.join(remoteMcpSessionDir(home, 'team-dev-1'), 'delivered.json'))).rejects.toThrow();
  });
});
