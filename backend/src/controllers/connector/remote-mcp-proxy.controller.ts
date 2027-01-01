/**
 * Agent → remote MCP proxy: `/api/connectors/remote-mcp/:id/mcp`.
 *
 * Agents' MCP configs point here instead of at the server, so the server's
 * URL (Zoho's carries its key) and OAuth tokens never sit in an agent's
 * config. Each request:
 *
 * 1. must come from an agent (its badge or session header — the owner and
 *    anonymous callers are refused with 403, never 401: a 401 would make
 *    Claude Code start its own localhost OAuth flow against us);
 * 2. passes the server's `mcp:<id>` role allowlist;
 * 3. is forwarded with the server's static headers plus a fresh
 *    `Authorization: Bearer` for OAuth servers — streamable HTTP as is:
 *    JSON or `text/event-stream` responses stream through, `Mcp-Session-Id`,
 *    `MCP-Protocol-Version` and `Last-Event-ID` pass both ways;
 * 4. on an upstream 401 the token is refreshed once and the request
 *    retried; when that fails the owner gets a sign-in card (throttled) and
 *    the agent gets a JSON-RPC error saying so.
 *
 * 5. for servers with a per-tool deny list (CREW-400: no agent sends Zoho
 *    mail) a denied `tools/call` — alone or inside a batch — is refused
 *    without reaching the server, and denied tools are removed from
 *    `tools/list`.
 *
 * 6. a command (stdio) server has no address to forward to: the request is
 *    carried to that agent's own running copy of the command (started on
 *    the first call, see remote-mcp-stdio.service) and its answer comes
 *    back as plain JSON. POST only; a GET (no server-to-agent stream) is
 *    405 and a DELETE stops the agent's copy.
 *
 * 7. a connection shared by all of the owner's computers has its address and
 *    sign-in in Cloud: they are asked for here (and once more on a 401). A
 *    tool installed on another computer is called there, through Cloud.
 *
 * Nothing about the URL, token or body is logged.
 *
 * @module controllers/connector/remote-mcp-proxy.controller
 */

import { brand, brandText } from '../../../../config/brand.js';
import type { Request, Response } from 'express';
import { Readable } from 'stream';
import { LoggerService } from '../../services/core/logger.service.js';
import { getCallerIdentity } from '../../middleware/caller-identity.middleware.js';
import { resolveAgentCaller } from '../../utils/agent-caller.utils.js';
import { ConnectorAccessService } from '../../services/connector/connector-access.service.js';
import { getConnectorUseAudit } from '../../services/connector/connector-use-audit.service.js';
import { actorFromRequest } from '../../services/activity/activity-log.service.js';
import { RemoteMcpService, isCommandServer, remoteMcpConnectorId, type RemoteMcpServer } from '../../services/connector/remote-mcp.service.js';
import { StdioMcpPool, type StdioRpcMessage } from '../../services/connector/remote-mcp-stdio.service.js';
import { RemoteMcpAuthService } from '../../services/connector/remote-mcp-auth.service.js';
import { resolveSharedServer } from '../../services/connector/remote-mcp-sharing.js';
import { SharedConnectionError, SharedConnectionsService } from '../../services/connector/shared-connections.service.js';
import { REMOTE_MCP_CONSTANTS } from '../../constants.js';
import { isAbortError } from '../../utils/unhandled-rejection.utils.js';
import { deniedToolsFor, parseRpc, isDeniedCall, isToolsList, isToolCall, filterToolsBody } from './remote-mcp-tool-policy.js';

const logger = LoggerService.getInstance().createComponentLogger('RemoteMcpProxy');
const C = REMOTE_MCP_CONSTANTS;

/** Request headers passed upstream. */
const FORWARD_REQUEST = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
/** Response headers passed back. */
const FORWARD_RESPONSE = ['content-type', 'mcp-session-id', 'mcp-protocol-version', 'cache-control'];

/** Upstream response shape the proxy needs (fetch's Response). */
export interface UpstreamResponse {
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
}

/** Collaborators (tests inject). */
export interface ProxyDeps {
  servers: () => Pick<RemoteMcpService, 'get'>;
  auth: () => Pick<RemoteMcpAuthService, 'usesOAuth' | 'getAccessToken' | 'onUnauthorized' | 'view'>;
  access: () => Pick<ConnectorAccessService, 'isAllowed' | 'allowedRoles'>;
  fetchImpl: (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<UpstreamResponse>;
  /** The running command (stdio) servers. */
  stdio: () => Pick<StdioMcpPool, 'forward' | 'closeSession'>;
  /** Connections shared by all computers. */
  shared: () => Pick<SharedConnectionsService, 'credential' | 'call'>;
}

let deps: ProxyDeps = {
  servers: () => RemoteMcpService.getInstance(),
  auth: () => RemoteMcpAuthService.getInstance(),
  access: () => ConnectorAccessService.getInstance(),
  fetchImpl: (url, init) => fetch(url, init) as unknown as Promise<UpstreamResponse>,
  stdio: () => StdioMcpPool.getInstance(),
  shared: () => SharedConnectionsService.getInstance(),
};

/**
 * Replace collaborators (tests).
 *
 * @param next - Partial overrides
 */
export function setRemoteMcpProxyDeps(next: Partial<ProxyDeps>): void {
  deps = { ...deps, ...next };
}

/**
 * The JSON-RPC id of a request body, if it is a request (not a notification).
 *
 * @param body - Raw body
 * @returns The id, or undefined
 */
export function rpcIdOf(body: string | undefined): string | number | null | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as { id?: string | number | null } | Array<{ id?: string | number | null }>;
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    return first && 'id' in first ? first.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Answer the agent without reaching the server.
 *
 * @param res - Response
 * @param body - Raw request body (decides JSON-RPC error vs plain)
 * @param message - What the agent should know
 * @param httpStatus - Status when it is not a JSON-RPC request
 */
function refuse(res: Response, body: string | undefined, message: string, httpStatus: number, rpcCode = -32000): void {
  const id = rpcIdOf(body);
  if (id !== undefined) {
    res.status(200).json({ jsonrpc: '2.0', id, error: { code: rpcCode, message } });
    return;
  }
  res.status(httpStatus).json({ success: false, error: message });
}

/**
 * ALL /api/connectors/remote-mcp/:id/mcp
 *
 * Never rejects. Express 4 does not catch a rejected async handler, so a
 * rejection here would reach the process-level `unhandledRejection` handler
 * and shut the backend down. That happened on 2026-11-13: an agent hung up
 * while a filtered `tools/list` body was still arriving, the abort rejected
 * the body read, and nothing caught it. An agent that went away is logged at
 * debug and dropped; any other failure answers the agent with a 502.
 *
 * @param req - Agent request (JSON-RPC over streamable HTTP)
 * @param res - The server's answer, streamed
 */
export async function proxyRemoteMcp(req: Request, res: Response): Promise<void> {
  try {
    await forwardRemoteMcp(req, res);
  } catch (err) {
    const id = String(req.params.id ?? '');
    const error = err instanceof Error ? err.name : 'unknown';
    if (isAbortError(err) || res.destroyed) {
      logger.debug('Remote MCP proxy: agent went away mid-request', { id, error });
      return;
    }
    logger.warn('Remote MCP proxy: request failed', { id, error });
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    const raw = (req as Request & { rawBody?: string }).rawBody;
    refuse(res, req.method === 'POST' ? raw : undefined, C.PROXY_FAILED_MESSAGE, 502);
  }
}

/**
 * Check, authorise and forward one agent request, streaming the answer back.
 * May reject (an aborted body read, a collaborator that throws);
 * {@link proxyRemoteMcp} is the only caller and catches everything.
 *
 * @param req - Agent request (JSON-RPC over streamable HTTP)
 * @param res - The server's answer, streamed
 */
async function forwardRemoteMcp(req: Request, res: Response): Promise<void> {
  const id = String(req.params.id ?? '');
  const raw = (req as Request & { rawBody?: string }).rawBody;
  let body = req.method === 'POST' ? (raw ?? (req.body && Object.keys(req.body as object).length ? JSON.stringify(req.body) : undefined)) : undefined;

  const identity = getCallerIdentity(req);
  if (identity.kind !== 'agent') {
    res.status(403).json({ success: false, error: 'agents_only', message: brandText('This endpoint is for Crewly agents. The owner manages servers in Connections.') });
    return;
  }
  const caller = await resolveAgentCaller(req);
  let server: RemoteMcpServer | undefined;
  try {
    server = await deps.servers().get(id);
  } catch {
    server = undefined;
  }
  if (!server) {
    refuse(res, body, 'No such remote MCP server on this machine.', 404);
    return;
  }
  if (!(await deps.access().isAllowed(remoteMcpConnectorId(server.id), caller.role || 'unknown'))) {
    const allowed = await deps.access().allowedRoles(remoteMcpConnectorId(server.id)).catch(() => [] as string[]);
    logger.warn('Remote MCP proxy: role not allowed', { id, session: caller.session, role: caller.role, allowed });
    getConnectorUseAudit().refused({ connectorId: remoteMcpConnectorId(server.id), actor: actorFromRequest(req), actingFor: null, reason: 'role_not_allowed', allowedRoles: allowed });
    refuse(res, body, `Your role (${caller.role}) may not use ${server.label}. The owner limited it to: ${allowed.join(', ')}.`, 403);
    return;
  }
  // Issue #969: who used which server (once an hour per agent). A use is a
  // tool call; the initialize / tools/list handshake every session starts
  // with is not one, or each restart would write a line per agent.
  const calls = req.method === 'POST' ? (parseRpc(body)?.messages.filter(isToolCall) ?? []) : [];
  if (calls.length > 0) {
    const names = calls.map((m) => (typeof m.params?.name === 'string' ? m.params.name : 'tool'));
    getConnectorUseAudit().allowed({ connectorId: remoteMcpConnectorId(server.id), actor: actorFromRequest(req), actingFor: null, what: names.join(',') });
  }

  // Per-tool deny list: inspect what we forward, and forward exactly that
  // (re-serialised), so a parser difference upstream cannot disagree with us.
  const denied = deniedToolsFor(server);
  let filterList = false;
  if (denied.size > 0 && req.method === 'POST') {
    const rpc = parseRpc(body);
    if (!rpc) {
      refuse(res, undefined, 'Only JSON-RPC requests are accepted for this server.', 400);
      return;
    }
    if (rpc.messages.some((m) => isDeniedCall(m, denied))) {
      const names = rpc.messages.filter((m) => isDeniedCall(m, denied)).map((m) => String(m.params?.name));
      logger.warn('Remote MCP proxy: denied tool call refused', { id, session: caller.session, tool: names.join(',') });
      const error = { code: -32000, message: C.DENIED_TOOL_MESSAGE };
      const answers = rpc.messages.filter((m) => m.id !== undefined).map((m) => ({ jsonrpc: '2.0', id: m.id, error }));
      if (answers.length === 0) res.status(403).json({ success: false, error: C.DENIED_TOOL_MESSAGE });
      else res.status(200).json(rpc.batch ? answers : answers[0]);
      return;
    }
    filterList = rpc.messages.some(isToolsList);
    body = JSON.stringify(rpc.parsed);
  }

  if (isCommandServer(server)) {
    await forwardToCommand(req, res, server, caller.session || 'unknown', body, filterList ? denied : null);
    return;
  }
  if (server.shared?.kind === 'local') {
    await forwardToOtherComputer(req, res, server, { session: caller.session || 'unknown', role: caller.role || 'unknown' }, body, filterList ? denied : null);
    return;
  }
  const auth = deps.auth();
  const shared = Boolean(server.shared);
  const oauth = !shared && (await auth.usesOAuth(server.id));
  const needsSignIn = async (): Promise<void> => {
    // A shared one needs its address before a sign-in can start.
    const target = shared ? resolveSharedServer(server!, { signedOut: true }, { shared: deps.shared }) : Promise.resolve(server!);
    void target.then((s) => auth.onUnauthorized(s, caller.session)).catch(() => undefined);
    logger.info('Remote MCP proxy: owner sign-in needed', { id, session: caller.session });
    refuse(
      res,
      body,
      `${server!.label} needs the owner to sign in once. A sign-in link was sent to the owner in Slack (and is on the Connections page). Tell the owner, then try again after they authorize.`,
      503,
      C.PROXY_NEEDS_AUTH_RPC_CODE,
    );
  };

  let token: string | null = null;
  if (oauth) {
    token = await auth.getAccessToken(server.id);
    if (!token) {
      await needsSignIn();
      return;
    }
  }

  if (shared) {
    try {
      server = await resolveSharedServer(server, { ...(caller.role ? { role: caller.role } : {}) }, { shared: deps.shared });
    } catch (err) {
      if (err instanceof SharedConnectionError && err.code === 'needs_auth') return needsSignIn();
      logger.warn('Remote MCP proxy: no credential for a shared connection', { id, code: err instanceof SharedConnectionError ? err.code : 'unknown' });
      refuse(res, body, err instanceof SharedConnectionError && err.code === 'not_allowed' ? `${server.label} is not offered to this computer.` : brand`${server.label} cannot be used right now: Crewly Cloud did not give access. Try again in a minute.`, 502);
      return;
    }
  }

  const controller = new AbortController();
  // `close` on the response fires when the agent goes away (or we finish).
  res.on('close', () => controller.abort());

  const send = (bearer: string | null): Promise<UpstreamResponse> => {
    const headers: Record<string, string> = { ...(server!.headers ?? {}) };
    for (const name of FORWARD_REQUEST) {
      const v = req.headers[name];
      if (typeof v === 'string' && v) headers[name] = v;
    }
    if (!headers['accept']) headers['accept'] = 'application/json, text/event-stream';
    if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
    return deps.fetchImpl(server!.url, { method: req.method, headers, ...(body !== undefined ? { body } : {}), signal: controller.signal });
  };

  let upstream: UpstreamResponse;
  try {
    upstream = await send(token);
    if (upstream.status === 401 && oauth) {
      await upstream.text().catch(() => '');
      const fresh = await auth.getAccessToken(server.id, { force: true });
      if (!fresh) {
        await needsSignIn();
        return;
      }
      upstream = await send(fresh);
      if (upstream.status === 401) {
        await upstream.text().catch(() => '');
        await needsSignIn();
        return;
      }
    } else if (upstream.status === 401 && shared) {
      await upstream.text().catch(() => '');
      try {
        server = await resolveSharedServer(server, { force: true, ...(caller.role ? { role: caller.role } : {}) }, { shared: deps.shared });
      } catch (err) {
        if (err instanceof SharedConnectionError && err.code === 'needs_auth') return needsSignIn();
        throw err;
      }
      upstream = await send(null);
      if (upstream.status === 401) {
        await upstream.text().catch(() => '');
        refuse(res, body, `${server.label} refused the request (401). The owner should check it in Connections.`, 502);
        return;
      }
    } else if (upstream.status === 401) {
      // A static-key server refused: the URL/key is wrong, or it moved to OAuth.
      await upstream.text().catch(() => '');
      logger.warn('Remote MCP proxy: upstream refused a static-key server', { id });
      refuse(res, body, `${server.label} refused the request (401). The owner should press Test on it in Connections.`, 502);
      return;
    }
  } catch (err) {
    if (controller.signal.aborted) return;
    logger.warn('Remote MCP proxy: upstream unreachable', { id, error: err instanceof Error ? err.name : 'unknown' });
    refuse(res, body, `${server.label} is unreachable right now.`, 502);
    return;
  }

  if (filterList && upstream.status === 200) {
    const type = upstream.headers.get('content-type') ?? '';
    let listBody: string;
    try {
      listBody = await upstream.text();
    } catch (err) {
      // The agent hung up while the list was still arriving: nothing to answer.
      if (controller.signal.aborted) return;
      logger.warn('Remote MCP proxy: upstream body unreadable', { id, error: err instanceof Error ? err.name : 'unknown' });
      refuse(res, body, `${server.label} is unreachable right now.`, 502);
      return;
    }
    const text = filterToolsBody(listBody, type, denied);
    for (const name of FORWARD_RESPONSE) {
      const v = upstream.headers.get(name);
      if (v) res.setHeader(name, v);
    }
    res.status(200).send(text);
    return;
  }

  res.status(upstream.status);
  for (const name of FORWARD_RESPONSE) {
    const v = upstream.headers.get(name);
    if (v) res.setHeader(name, v);
  }
  if ((upstream.headers.get('content-type') ?? '').includes('text/event-stream')) {
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
  }
  if (!upstream.body) {
    res.end();
    return;
  }
  const stream = Readable.fromWeb(upstream.body as unknown as import('stream/web').ReadableStream);
  stream.on('error', () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
}

/**
 * Carry one agent request to a command (stdio) server.
 *
 * @param req - Agent request
 * @param res - Response
 * @param server - The command server
 * @param session - The agent's session (each agent has its own running copy)
 * @param body - Raw request body
 * @param denied - Tools to take out of a `tools/list` answer, or null
 */
async function forwardToCommand(req: Request, res: Response, server: RemoteMcpServer & { command: string }, session: string, body: string | undefined, denied: Set<string> | null): Promise<void> {
  if (req.method === 'DELETE') {
    deps.stdio().closeSession(server.id, session);
    res.status(200).json({ success: true });
    return;
  }
  if (req.method !== 'POST') {
    // No stream from the server to the agent: the spec's answer is 405.
    res.setHeader('Allow', 'POST, DELETE');
    res.status(405).json({ success: false, error: 'This server answers POST requests only.' });
    return;
  }
  const rpc = parseRpc(body);
  if (!rpc || rpc.messages.length === 0) {
    refuse(res, undefined, 'Only JSON-RPC requests are accepted for this server.', 400);
    return;
  }
  const out = await deps.stdio().forward(
    { id: server.id, label: server.label, command: server.command, args: server.args ?? [], env: server.env ?? {} },
    session,
    rpc.messages as StdioRpcMessage[],
    rpc.batch,
  );
  if (res.destroyed || res.writableEnded) return; // the agent went away while the command worked
  if (out.status === 202 || out.body === undefined) {
    res.status(202).end();
    return;
  }
  const text = JSON.stringify(out.body);
  res.status(200).type('application/json').send(denied ? filterToolsBody(text, 'application/json', denied) : text);
}

/** What an agent is told when a tool on another computer could not be used. */
const ELSEWHERE_MESSAGE: Record<string, string> = {
  host_offline: 'the computer it is installed on is not online',
  relay_off: 'it is not offered to other computers',
  not_allowed: 'it is not offered to this computer or role',
  timeout: 'the computer it is installed on did not answer in time',
  too_large: 'the request is too large to pass between computers',
};

/**
 * Carry one agent request to a tool installed on another computer.
 *
 * @param req - Agent request
 * @param res - Response
 * @param server - The shared connection
 * @param from - The calling agent
 * @param body - Raw request body
 * @param denied - Tools to take out of a `tools/list` answer, or null
 */
async function forwardToOtherComputer(req: Request, res: Response, server: RemoteMcpServer, from: { session: string; role: string }, body: string | undefined, denied: Set<string> | null): Promise<void> {
  // Its copy there stops by itself when nobody calls it any more.
  if (req.method === 'DELETE') {
    res.status(200).json({ success: true });
    return;
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, DELETE');
    res.status(405).json({ success: false, error: 'This server answers POST requests only.' });
    return;
  }
  const rpc = parseRpc(body);
  if (!rpc || rpc.messages.length === 0) {
    refuse(res, undefined, 'Only JSON-RPC requests are accepted for this server.', 400);
    return;
  }
  let out: { status: number; body?: unknown };
  try {
    out = await deps.shared().call(server.id, from, rpc.messages, rpc.batch);
  } catch (err) {
    if (res.destroyed || res.writableEnded) return;
    const code = err instanceof SharedConnectionError ? err.code : 'unknown';
    logger.info('Remote MCP proxy: a tool on another computer was not reached', { id: server.id, code });
    const why = ELSEWHERE_MESSAGE[code] ?? (code === 'tool_failed' && err instanceof Error ? err.message : brandText('Crewly Cloud could not pass the request on'));
    refuse(res, body, `${server.label} cannot be used right now: ${why.replace(/\.$/, '')}.`, 502);
    return;
  }
  if (res.destroyed || res.writableEnded) return;
  if (out.status === 202 || out.body === undefined) {
    res.status(202).end();
    return;
  }
  const text = JSON.stringify(out.body);
  res.status(200).type('application/json').send(denied ? filterToolsBody(text, 'application/json', denied) : text);
}
