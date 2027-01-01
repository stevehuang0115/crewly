/**
 * Talking MCP to a command (stdio) server.
 *
 * - {@link StdioMcpClient}: one running program. JSON-RPC messages go to its
 *   stdin one per line and come back on its stdout one per line (the MCP
 *   stdio transport). Started with an argument array, never through a shell.
 * - {@link probeStdioMcp}: the check. Start it, `initialize`, `tools/list`,
 *   stop it; bounded by a timeout, whatever the program does.
 * - {@link StdioMcpPool}: what the agent proxy uses. One running program per
 *   (connection, agent): MCP's stdio transport has one client per process.
 *   An agent talks streamable HTTP to the proxy; the pool carries each
 *   request to that agent's program and hands the answer back. A program
 *   that is not running (first call, idle stop, backend restart, crash) is
 *   started and initialised again on the next call without the agent
 *   noticing. Idle programs are stopped.
 *
 * Nothing a program writes is logged: its stdout is the protocol and its
 * stderr may quote its keys. An error shown to the owner carries the end of
 * stderr with the environment values removed.
 *
 * @module services/connector/remote-mcp-stdio.service
 */

import { brandText } from '../../../../config/brand.js';
import { spawn, type ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import * as os from 'os';
import { LoggerService } from '../core/logger.service.js';
import { REMOTE_MCP_CONSTANTS } from '../../constants.js';
import { commandEnvironment, commandProgramName, commandSecrets, type RemoteMcpCommandSpec } from './remote-mcp-command.js';
import { maskSecrets } from './remote-mcp.service.js';
import type { RemoteMcpProbeResult } from './remote-mcp-probe.service.js';

const C = REMOTE_MCP_CONSTANTS;
const S = C.STDIO;

/** A JSON-RPC message, loosely. */
export interface StdioRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

/** How a program is started (tests inject). */
export type SpawnLike = (command: string, args: readonly string[], options: { env: Record<string, string>; cwd: string; shell: false; stdio: ['pipe', 'pipe', 'pipe']; windowsHide: true }) => ChildProcess;

/** Why a request to a program did not get an answer. */
export class StdioMcpError extends Error {
  /**
   * @param kind - `not_found` (no such program), `denied` (not executable), `exited`, `timeout`, `failed`
   * @param message - Owner-facing text (already scrubbed)
   */
  constructor(public readonly kind: 'not_found' | 'denied' | 'exited' | 'timeout' | 'failed', message: string) {
    super(message);
    this.name = 'StdioMcpError';
  }
}

/**
 * One running command server.
 */
export class StdioMcpClient {
  private child: ChildProcess | null = null;
  private buffer = '';
  private stderr = '';
  private ended: StdioMcpError | null = null;
  private killTimer: NodeJS.Timeout | null = null;
  private readonly pending = new Map<string, { resolve: (m: StdioRpcMessage) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  /**
   * @param spec - The command
   * @param spawnImpl - Process starter (tests)
   */
  constructor(private readonly spec: RemoteMcpCommandSpec, private readonly spawnImpl: SpawnLike = spawn as unknown as SpawnLike) {}

  /** Is the program running? */
  get alive(): boolean {
    return this.child !== null && this.ended === null;
  }

  /**
   * Start the program. A failure to start (no such program) surfaces on the
   * first request, not here.
   */
  start(): void {
    if (this.child) return;
    let child: ChildProcess;
    try {
      child = this.spawnImpl(this.spec.command, this.spec.args, {
        env: commandEnvironment(this.spec.env),
        cwd: os.homedir(),
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.end(this.startError(err));
      return;
    }
    this.child = child;
    child.on('error', (err) => this.end(this.startError(err)));
    child.on('exit', (code, signal) => {
      this.end(new StdioMcpError('exited', this.withStderr(`The command stopped (${signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`}).`)));
    });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4 * S.STDERR_TAIL_CHARS);
    });
    // A program that closed its stdin must not take the backend down with EPIPE.
    child.stdin?.on('error', () => undefined);
    child.stdout?.on('error', () => undefined);
    child.stderr?.on('error', () => undefined);
  }

  /**
   * Send a request and wait for its answer.
   *
   * @param message - JSON-RPC request (must carry an `id`)
   * @param timeoutMs - Longest wait
   * @returns The program's response
   * @throws StdioMcpError when it stops, cannot start, or does not answer in time
   */
  request(message: StdioRpcMessage, timeoutMs: number): Promise<StdioRpcMessage> {
    return new Promise<StdioRpcMessage>((resolve, reject) => {
      if (this.ended) return reject(this.ended);
      const key = JSON.stringify(message.id ?? null);
      if (this.pending.has(key)) return reject(new StdioMcpError('failed', 'A request with this id is already waiting.'));
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new StdioMcpError('timeout', this.withStderr(`The command did not answer within ${Math.round(timeoutMs / 1000)} s.`)));
      }, timeoutMs);
      this.pending.set(key, { resolve, reject, timer });
      this.write(message);
    });
  }

  /**
   * Send a notification (nothing comes back).
   *
   * @param message - JSON-RPC notification
   */
  notify(message: StdioRpcMessage): void {
    if (!this.ended) this.write(message);
  }

  /**
   * Stop the program: stdin closed and SIGTERM now, SIGKILL after a grace
   * period if it is still there. Requests still waiting are rejected.
   */
  close(): void {
    const child = this.child;
    this.end(new StdioMcpError('exited', 'The command was stopped.'));
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.stdin?.end();
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    if (this.killTimer) return;
    this.killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }, S.KILL_GRACE_MS);
    this.killTimer.unref?.();
    child.once('exit', () => {
      if (this.killTimer) clearTimeout(this.killTimer);
    });
  }

  /**
   * Write one message as a line.
   *
   * @param message - JSON-RPC message
   */
  private write(message: StdioRpcMessage): void {
    try {
      this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* the exit handler reports it */
    }
  }

  /**
   * Take in stdout: every complete line that is a JSON-RPC message.
   *
   * @param chunk - Text read
   */
  private onStdout(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > S.MAX_LINE_BYTES) {
      this.buffer = '';
      this.close();
      return;
    }
    let nl = this.buffer.indexOf('\n');
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line.startsWith('{')) this.onLine(line);
      nl = this.buffer.indexOf('\n');
    }
  }

  /**
   * Handle one message from the program: an answer to a waiting request, or
   * a request of its own. There is no channel to carry the program's own
   * requests to the agent, so `ping` is answered here and anything else
   * (sampling, roots) is declined, which keeps the program from waiting.
   * Its notifications are dropped.
   *
   * @param line - One line of stdout
   */
  private onLine(line: string): void {
    let msg: StdioRpcMessage;
    try {
      msg = JSON.parse(line) as StdioRpcMessage;
    } catch {
      return; // a banner or a log line on stdout
    }
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.method === 'string') {
      if (msg.id === undefined || msg.id === null) return;
      if (msg.method === 'ping') this.write({ jsonrpc: '2.0', id: msg.id, result: {} });
      else this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: brandText('Not supported through Crewly.') } });
      return;
    }
    const waiting = this.pending.get(JSON.stringify(msg.id ?? null));
    if (!waiting) return;
    this.pending.delete(JSON.stringify(msg.id ?? null));
    clearTimeout(waiting.timer);
    waiting.resolve(msg);
  }

  /**
   * The program is gone (or never started): fail everything waiting.
   *
   * @param error - Why
   */
  private end(error: StdioMcpError): void {
    if (!this.ended) this.ended = error;
    for (const [key, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.reject(this.ended);
      this.pending.delete(key);
    }
  }

  /**
   * A start failure, worded for the owner.
   *
   * @param err - What spawn reported
   * @returns The error
   */
  private startError(err: unknown): StdioMcpError {
    const code = (err as NodeJS.ErrnoException)?.code;
    const program = commandProgramName(this.spec.command);
    if (code === 'ENOENT') return new StdioMcpError('not_found', `"${program}" was not found on this computer. Install it, or give its full path.`);
    if (code === 'EACCES') return new StdioMcpError('denied', `"${program}" could not be started: it is not an executable file.`);
    return new StdioMcpError('failed', `"${program}" could not be started${code ? ` (${code})` : ''}.`);
  }

  /**
   * Add the end of the program's stderr to a message, without its secrets.
   *
   * @param message - What happened
   * @returns The message, plus what the program last said
   */
  private withStderr(message: string): string {
    const lines = maskSecrets(this.stderr, commandSecrets(this.spec)).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const tail = lines.slice(-3).join(' · ').slice(-S.STDERR_TAIL_CHARS);
    return tail ? `${message} It said: ${tail}` : message;
  }
}

/** The handshake an MCP client opens with. */
function initializeRequest(id: string | number): StdioRpcMessage {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: C.PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'crewly', version: '1.0.0' } },
  };
}

/**
 * Check a command: start it, `initialize`, `tools/list`, stop it. Always
 * ends within `timeoutMs` and always stops the program it started.
 *
 * @param spec - The command (validated)
 * @param options - `timeoutMs` (default {@link REMOTE_MCP_CONSTANTS.STDIO.CHECK_TIMEOUT_MS}) and a process starter for tests
 * @returns The same result an address check gives
 *
 * @example
 * ```typescript
 * const r = await probeStdioMcp({ command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], env: {} });
 * if (r.ok) console.log(r.toolCount, r.tools);
 * ```
 */
export async function probeStdioMcp(spec: RemoteMcpCommandSpec, options: { timeoutMs?: number; spawnImpl?: SpawnLike } = {}): Promise<RemoteMcpProbeResult> {
  const timeoutMs = options.timeoutMs ?? S.CHECK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const left = (): number => Math.max(1, deadline - Date.now());
  const client = new StdioMcpClient(spec, options.spawnImpl);
  try {
    client.start();
    const init = await client.request(initializeRequest('crewly-check-1'), left());
    if (init.error) return { ok: false, error: `The command refused to start a session: ${String(init.error.message ?? 'error').slice(0, 200)}` };
    client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const serverInfo = (init.result?.serverInfo ?? {}) as { name?: unknown };
    const serverName = typeof serverInfo.name === 'string' && serverInfo.name ? serverInfo.name.slice(0, 100) : undefined;
    const hasTools = Boolean((init.result?.capabilities as { tools?: unknown } | undefined)?.tools);
    let names: string[] = [];
    if (hasTools) {
      const list = await client.request({ jsonrpc: '2.0', id: 'crewly-check-2', method: 'tools/list', params: {} }, left());
      if (list.error) return { ok: false, error: `The command could not list its tools: ${String(list.error.message ?? 'error').slice(0, 200)}` };
      const tools = Array.isArray(list.result?.tools) ? (list.result?.tools as Array<{ name?: unknown }>) : [];
      names = tools.map((t) => (typeof t?.name === 'string' ? t.name : '')).filter(Boolean);
    }
    return { ok: true, toolCount: names.length, tools: names.slice(0, C.MAX_TOOL_NAMES), ...(serverName ? { serverName } : {}) };
  } catch (err) {
    if (err instanceof StdioMcpError) {
      const hint = err.kind === 'timeout' ? ' A first run that has to download the tool can take longer: try again.' : '';
      return { ok: false, error: `${err.message}${hint}` };
    }
    return { ok: false, error: 'The command could not be checked.' };
  } finally {
    client.close();
  }
}

/** What the proxy gets back for one agent request. */
export interface StdioForwardResult {
  /** 200 with `body`, or 202 when the request carried only notifications. */
  status: 200 | 202;
  /** The JSON-RPC answer(s). */
  body?: StdioRpcMessage | StdioRpcMessage[];
}

/** A connection as the pool needs it. */
export interface StdioPoolServer extends RemoteMcpCommandSpec {
  id: string;
  label: string;
}

interface PoolEntry {
  client: StdioMcpClient;
  serverId: string;
  fingerprint: string;
  lastUsed: number;
  /** Resolves once the program has been initialised. */
  ready: Promise<void>;
}

/**
 * The running command servers, one per (connection, agent).
 */
export class StdioMcpPool {
  private static instance: StdioMcpPool | null = null;
  private readonly entries = new Map<string, PoolEntry>();
  private sweeper: NodeJS.Timeout | null = null;
  private seq = 0;
  private readonly logger = LoggerService.getInstance().createComponentLogger('RemoteMcpStdio');

  /**
   * @param spawnImpl - Process starter (tests)
   * @param now - Clock (tests)
   */
  constructor(private readonly spawnImpl?: SpawnLike, private readonly now: () => number = () => Date.now()) {}

  static getInstance(): StdioMcpPool {
    if (!StdioMcpPool.instance) {
      StdioMcpPool.instance = new StdioMcpPool();
      // Children must not outlive the backend.
      process.once('exit', () => StdioMcpPool.instance?.closeAll());
    }
    return StdioMcpPool.instance;
  }

  /** Stop everything and forget the singleton (tests). */
  static resetInstance(): void {
    StdioMcpPool.instance?.closeAll();
    StdioMcpPool.instance = null;
  }

  /** How many programs are running. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Carry one agent request (a message or a batch) to that agent's program.
   *
   * - A batch with `initialize` starts the program afresh and passes the
   *   agent's own handshake through.
   * - Anything else uses the running program, or starts one and performs
   *   the handshake for the agent first.
   * - A failure (cannot start, stopped, no answer in time) is answered as a
   *   JSON-RPC error per request, so the agent sees why.
   *
   * @param server - The connection (with its secrets)
   * @param agentSession - Whose program
   * @param messages - JSON-RPC messages from the agent
   * @param batch - The agent sent an array
   * @returns Status and body for the HTTP answer
   */
  async forward(server: StdioPoolServer, agentSession: string, messages: StdioRpcMessage[], batch: boolean): Promise<StdioForwardResult> {
    const requests = messages.filter((m) => typeof m.method === 'string' && m.id !== undefined && m.id !== null);
    const answerAll = (error: StdioMcpError | Error): StdioForwardResult => {
      const message = error instanceof StdioMcpError ? `${server.label}: ${error.message}` : `${server.label} could not be reached.`;
      const answers = requests.map((m) => ({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message } }));
      return answers.length === 0 ? { status: 202 } : { status: 200, body: batch ? answers : answers[0] };
    };

    let entry: PoolEntry;
    try {
      entry = await this.entryFor(server, agentSession, messages.some((m) => m.method === 'initialize'));
    } catch (err) {
      this.logger.warn('Command server could not be started for an agent', { id: server.id, session: agentSession, kind: err instanceof StdioMcpError ? err.kind : 'failed' });
      return answerAll(err as Error);
    }
    entry.lastUsed = this.now();

    const answers: StdioRpcMessage[] = [];
    await Promise.all(messages.map(async (m) => {
      if (typeof m.method !== 'string') return; // an answer to a request we never passed on
      if (m.id === undefined || m.id === null) {
        entry.client.notify(m);
        return;
      }
      try {
        answers.push(await entry.client.request(m, m.method === 'initialize' ? S.START_TIMEOUT_MS : S.CALL_TIMEOUT_MS));
      } catch (err) {
        const message = err instanceof StdioMcpError ? `${server.label}: ${err.message}` : `${server.label} could not be reached.`;
        answers.push({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message } });
      }
    }));
    entry.lastUsed = this.now();
    if (answers.length === 0) return { status: 202 };
    // In the order asked.
    const order = new Map(requests.map((m, i) => [JSON.stringify(m.id), i]));
    answers.sort((a, b) => (order.get(JSON.stringify(a.id)) ?? 0) - (order.get(JSON.stringify(b.id)) ?? 0));
    return { status: 200, body: batch ? answers : answers[0] };
  }

  /**
   * Stop one agent's program for a connection (the agent ended its session).
   *
   * @param serverId - Connection id
   * @param agentSession - Whose program
   */
  closeSession(serverId: string, agentSession: string): void {
    this.drop(this.keyOf(serverId, agentSession));
  }

  /**
   * Stop every program of a connection (it was changed or removed).
   *
   * @param serverId - Connection id
   */
  closeServer(serverId: string): void {
    for (const [key, entry] of this.entries) if (entry.serverId === serverId) this.drop(key);
  }

  /** Stop everything. */
  closeAll(): void {
    for (const key of [...this.entries.keys()]) this.drop(key);
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  /**
   * Stop programs nobody has called for {@link REMOTE_MCP_CONSTANTS.STDIO.IDLE_MS}.
   *
   * @returns How many were stopped
   */
  sweep(): number {
    let stopped = 0;
    for (const [key, entry] of this.entries) {
      if (!entry.client.alive || this.now() - entry.lastUsed > S.IDLE_MS) {
        this.drop(key);
        stopped++;
      }
    }
    if (this.entries.size === 0 && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    return stopped;
  }

  private keyOf(serverId: string, agentSession: string): string {
    return `${serverId}\n${agentSession}`;
  }

  private drop(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.client.close();
  }

  /**
   * The running, initialised program of an agent — started when needed.
   *
   * @param server - The connection
   * @param agentSession - Whose program
   * @param fresh - The agent is opening a session itself: start anew, no handshake on its behalf
   * @returns The entry
   * @throws StdioMcpError when it cannot be started or initialised
   */
  private async entryFor(server: StdioPoolServer, agentSession: string, fresh: boolean): Promise<PoolEntry> {
    const key = this.keyOf(server.id, agentSession);
    const fingerprint = createHash('sha256').update(JSON.stringify([server.command, server.args, server.env])).digest('hex');
    const existing = this.entries.get(key);
    if (existing && !fresh && existing.client.alive && existing.fingerprint === fingerprint) {
      await existing.ready;
      return existing;
    }
    if (existing) this.drop(key);

    // Room for one more: the least recently used goes first.
    while (this.entries.size >= S.MAX_RUNNING) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      this.drop(oldest[0]);
    }

    const client = new StdioMcpClient({ command: server.command, args: server.args, env: server.env }, this.spawnImpl);
    client.start();
    const ready = fresh
      ? Promise.resolve()
      : client.request(initializeRequest(`crewly-init-${++this.seq}`), S.START_TIMEOUT_MS).then((init) => {
          if (init.error) throw new StdioMcpError('failed', `it refused to start a session: ${String(init.error.message ?? 'error').slice(0, 200)}`);
          client.notify({ jsonrpc: '2.0', method: 'notifications/initialized' });
        });
    const entry: PoolEntry = { client, serverId: server.id, fingerprint, lastUsed: this.now(), ready };
    this.entries.set(key, entry);
    if (!this.sweeper) {
      this.sweeper = setInterval(() => this.sweep(), S.SWEEP_MS);
      this.sweeper.unref?.();
    }
    this.logger.info('Command server started for an agent', { id: server.id, session: agentSession, program: commandProgramName(server.command), running: this.entries.size });
    try {
      await ready;
    } catch (err) {
      if (this.entries.get(key) === entry) this.drop(key);
      throw err;
    }
    return entry;
  }
}
