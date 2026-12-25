/**
 * Remote MCP servers — owner-only API behind the "Remote MCP servers" card
 * in Connections.
 *
 * - GET    /api/connectors/remote-mcp           — list: non-secret settings, who can use it, last check, identity, agents still to restart
 * - GET    /api/connectors/remote-mcp/catalog   — what can be connected (GitHub, Supabase, custom MCP) and each one's rules
 * - GET    /api/connectors/remote-mcp/agents    — "restart to apply": which running agents lack the current set
 * - POST   /api/connectors/remote-mcp/check     — test a connection (new, or a change to one) without storing anything
 * - POST   /api/connectors/remote-mcp           — connect `{ provider, token?, readOnly?, projectRef?, label?, url?, headers?, allowedRoles?, force? }`; stored only after a passing check unless `force`.
 *                                                 A custom connection may be a command instead of an address: `{ provider: 'custom', label (or name), command, args?, env?, timeoutMs? }` (see remote-mcp-command)
 * - POST   /api/connectors/remote-mcp/:id/update — change in place `{ label?, token?, removeToken?, readOnly?, headers?, allowedRoles?, force? }`
 * - PATCH  /api/connectors/remote-mcp/:id       — rename `{ label }`
 * - DELETE /api/connectors/remote-mcp/:id       — remove (and its allowlist)
 * - POST   /api/connectors/remote-mcp/:id/test  — MCP initialize + tools/list
 * - POST   /api/connectors/remote-mcp/:id/rename — same as PATCH (relay: GET/POST only)
 * - POST   /api/connectors/remote-mcp/:id/remove — same as DELETE (relay: GET/POST only)
 * - POST   /api/connectors/remote-mcp/:id/access — `{ allowedRoles }` for this server only
 * - POST   /api/connectors/remote-mcp/:id/authorize — start (or reuse) an OAuth sign-in → `{ url, expiresAt, posted }`
 *
 * OAuth servers (Zoho MCP answers 401 + `resource_metadata`) are detected on
 * add and on test: the response then carries `authorize: { url, expiresAt }`
 * — a single-use Crewly Cloud link the owner can open on a phone — and the
 * owner gets the same link as a Slack card. Each server's view carries
 * `auth` (needs_auth / connected / error, scopes, expiry).
 *
 * Which agents get a server is its `mcp:<id>` allowlist
 * (`PUT /api/connectors/access/mcp:<id>`). Changes reach an agent the next
 * time it starts.
 *
 * @module controllers/connector/remote-mcp.controller
 */

import type { Request, Response } from 'express';
import { LoggerService } from '../../services/core/logger.service.js';
import { rejectNonOwner } from '../../middleware/caller-identity.middleware.js';
import { RemoteMcpService, RemoteMcpValidationError, remoteMcpConnectorId, toView } from '../../services/connector/remote-mcp.service.js';
import { ConnectorAccessService } from '../../services/connector/connector-access.service.js';
import { probeRemoteMcp, type RemoteMcpProbeResult } from '../../services/connector/remote-mcp-probe.service.js';
import { StdioMcpPool, probeStdioMcp } from '../../services/connector/remote-mcp-stdio.service.js';
import { commandProgramName } from '../../services/connector/remote-mcp-command.js';
import { REMOTE_MCP_CATALOG, buildConnectionDraft, type ConnectionDraft, type RemoteMcpAuthMethodId } from '../../services/connector/remote-mcp-catalog.js';
import {
  planUpdate,
  probeOptionsFor,
  targetOfServer,
  toCheckOutcome,
  type ConnectionCheckOutcome,
  type ConnectionTarget,
} from '../../services/connector/remote-mcp-connect.service.js';
import { getRemoteMcpApplyReport, type RemoteMcpApplyReport, type ServerApplyStatus } from '../../services/connector/remote-mcp-apply.service.js';
import { syncAntigravityMcpBridge } from '../../services/connector/remote-mcp-antigravity-bridge.js';
import { getCrewlyHomePath } from '../../services/core/crewly-home.utils.js';
import { REMOTE_MCP_CONSTANTS } from '../../constants.js';
import { RemoteMcpAuthError, RemoteMcpAuthService, type RemoteMcpAuthView } from '../../services/connector/remote-mcp-auth.service.js';
import { parseWwwAuthenticate } from '../../services/connector/remote-mcp-oauth.js';
import type { RemoteMcpServer, RemoteMcpServerView } from '../../services/connector/remote-mcp.service.js';
import { actorFromRequest, recordActivity, summarizeChange } from '../../services/activity/activity-log.service.js';

const logger = LoggerService.getInstance().createComponentLogger('RemoteMcpController');

import { resolveSharedServer, saveSharedServer, shareConnection } from '../../services/connector/remote-mcp-sharing.js';
import { SharedConnectionError, SharedConnectionsService } from '../../services/connector/shared-connections.service.js';
import type { SharedMachines } from '../../services/connector/shared-connections.contract.js';
/** Told to the owner after every change. */
export const NEXT_LAUNCH_NOTE = 'Agents pick this up the next time they start (restart an agent to apply it now).';

/** 403 body for an agent. */
const AGENT_REFUSAL = { success: false, error: 'owner_only', message: 'Only the owner can manage remote MCP servers (Connections).' };

/**
 * Send a failure without leaking anything from the error.
 *
 * @param res - Response
 * @param err - Error
 * @param what - Action for the log
 */
function fail(res: Response, err: unknown, what: string): void {
  if (err instanceof RemoteMcpValidationError) {
    res.status(400).json({ success: false, error: 'validation', message: err.message });
    return;
  }
  if (err instanceof SharedConnectionError) {
    logger.warn(`Remote MCP: ${what} refused by Cloud`, { code: err.code });
    const status = err.code === 'needs_auth' || err.code === 'duplicate' || err.code === 'full' || err.code === 'exists' ? 409 : 502;
    res.status(status).json({ success: false, error: err.code, message: err.message, ...(typeof err.data?.id === 'string' ? { id: err.data.id } : {}) });
    return;
  }
  // Store errors are fs errors (paths, codes) — never the URL.
  logger.error(`Remote MCP: ${what} failed`, { error: err instanceof Error ? err.message : String(err) });
  res.status(500).json({ success: false, error: 'internal', message: `Could not ${what} the remote MCP server` });
}

/** Told to the owner when a server needs a sign-in before it can be tested. */
const SIGN_IN_FIRST = 'This server wants you to sign in once. Save it and open the sign-in link (it works on your phone); it is tested right after.';

/** Who may use a connection. */
export interface RemoteMcpAccessView {
  /** Roles allowed; empty = every agent. */
  allowedRoles: string[];
  everyAgent: boolean;
}

/** How many running agents have a connection, and which still need a restart. */
export interface RemoteMcpRestartView {
  /** Running agents whose role may use it (on a runtime that receives connections). */
  eligible: number;
  /** Of those, already on the current set. */
  current: number;
  /** Of those, still to restart. */
  pending: number;
  /** Of the pending ones, idle right now. */
  pendingIdle: number;
  agents: ServerApplyStatus['pending'];
  /** Running agents of an allowed role on a runtime that does not receive connections. */
  unsupported: ServerApplyStatus['unsupported'];
}

/** What the list returns per connection (no secrets). */
export type RemoteMcpConnectionView = RemoteMcpServerView & {
  auth?: RemoteMcpAuthView;
  authMethod: RemoteMcpAuthMethodId;
  access: RemoteMcpAccessView;
  restart?: RemoteMcpRestartView;
};

/**
 * A connection's restart summary out of the report.
 *
 * @param report - Apply report (undefined when it could not be built)
 * @param id - Server id
 * @returns The summary, or undefined
 */
function restartOf(report: RemoteMcpApplyReport | undefined, id: string): RemoteMcpRestartView | undefined {
  const s = report?.servers.find((x) => x.id === id);
  if (!s) return undefined;
  return { eligible: s.eligible, current: s.current, pending: s.pending.length, pendingIdle: s.pendingIdle, agents: s.pending, unsupported: s.unsupported };
}

/**
 * The apply report, or undefined when the agent list cannot be read (the
 * list still answers).
 *
 * @returns The report
 */
async function applyReport(): Promise<RemoteMcpApplyReport | undefined> {
  try {
    return await getRemoteMcpApplyReport();
  } catch (err) {
    logger.warn('Remote MCP: could not work out which agents need a restart', { error: err instanceof Error ? err.message : String(err) });
    return undefined;
  }
}

/**
 * A server's view plus its sign-in state, who may use it, and which agents
 * still need a restart.
 *
 * @param server - Stored server
 * @param report - Apply report, when the caller already has one
 * @returns The full view (no secrets)
 */
async function viewWithAuth(server: RemoteMcpServer, report?: RemoteMcpApplyReport): Promise<RemoteMcpConnectionView> {
  const view = toView(server);
  const own = await RemoteMcpAuthService.getInstance().view(server.id).catch(() => undefined);
  const signIn = server.shared?.signIn;
  // A shared one's sign-in is Cloud's to report; a new sign-in under way here adds its link.
  const auth: RemoteMcpAuthView | undefined =
    signIn?.mode === 'oauth'
      ? {
          mode: 'oauth',
          status: signIn.status === 'ok' ? 'connected' : 'needs_auth',
          ...(signIn.authorizationServer ? { authorizationServer: signIn.authorizationServer } : {}),
          ...(signIn.error ? { error: signIn.error } : {}),
          ...(own?.authorizeUrl ? { authorizeUrl: own.authorizeUrl, authorizeExpiresAt: own.authorizeExpiresAt } : {}),
        }
      : server.shared
        ? undefined
        : own;
  const allowedRoles = await ConnectorAccessService.getInstance().allowedRoles(view.connectorId).catch(() => [] as string[]);
  const authMethod: RemoteMcpAuthMethodId = view.hasToken ? 'token' : auth ? 'oauth' : view.headerNames.length > 0 ? 'headers' : 'none';
  const restart = restartOf(report, server.id);
  return {
    ...view,
    ...(auth ? { auth } : {}),
    authMethod,
    access: { allowedRoles, everyAgent: allowedRoles.length === 0 },
    ...(restart ? { restart } : {}),
  };
}

/**
 * Probe a target; an OAuth server's token is added (and refreshed once on 401).
 *
 * @param target - What to probe
 * @param oauthId - Server id whose OAuth sign-in to use, when it has no pasted token
 * @returns Probe result
 */
async function probeTarget(target: ConnectionTarget, oauthId?: string, timeoutMs?: number): Promise<RemoteMcpProbeResult> {
  // A command: started for the length of the check, then stopped.
  if (target.command) return probeStdioMcp(target.command, timeoutMs !== undefined ? { timeoutMs } : {});
  const options = probeOptionsFor(target.provider, target.hasToken);
  const plain = { url: target.url, ...(target.headers ? { headers: target.headers } : {}) };
  const auth = RemoteMcpAuthService.getInstance();
  if (target.hasToken || !oauthId || !(await auth.usesOAuth(oauthId))) return probeRemoteMcp(plain, undefined, options);
  const run = async (token: string | null) => probeRemoteMcp({ url: target.url, headers: { ...(target.headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, undefined, options);
  const token = await auth.getAccessToken(oauthId);
  if (!token) return { ok: false, error: 'Sign in to this server first.', needsAuth: true };
  const first = await run(token);
  if (first.ok || !first.needsAuth) return first;
  const fresh = await auth.getAccessToken(oauthId, { force: true });
  return fresh ? run(fresh) : first;
}

/**
 * A connection ready to be checked or changed: a shared one with the address
 * and sign-in Cloud has for it.
 *
 * @param id - Its id
 * @param signedOut - An address is enough (to sign in again)
 * @returns The server, or undefined when there is none
 */
async function loadUsable(id: string, signedOut = false): Promise<RemoteMcpServer | undefined> {
  const server = await RemoteMcpService.getInstance().get(id);
  return server?.shared?.kind === 'remote' ? resolveSharedServer(server, { signedOut }) : server;
}

/** A shared connection is changed for every computer, in Crewly Cloud. */
const MANAGED_IN_CLOUD = { success: false, error: 'managed_in_cloud', message: 'This connection is used by all your computers. Change it on crewlyai.com, in Settings → Connections.' };

/** A tool installed on another computer is checked and changed there. */
const ON_ANOTHER_COMPUTER = { success: false, error: 'on_another_computer', message: 'This tool is installed on another computer. Check or change it there.' };

/** Whether a shared entry is a tool that is not installed here. */
const isElsewhere = (server: RemoteMcpServer): boolean => server.shared?.kind === 'local' && !server.shared.here;

/**
 * What to probe for a validated draft.
 *
 * @param draft - The draft
 * @returns The target (a command, or an address with every header to send)
 */
function targetOfDraft(draft: ConnectionDraft): ConnectionTarget {
  if (draft.command) return { provider: draft.provider, url: '', hasToken: false, command: draft.command };
  return {
    provider: draft.provider,
    url: draft.url,
    headers: { ...(draft.headers ?? {}), ...(draft.token ? { Authorization: `Bearer ${draft.token}` } : {}) },
    settings: draft.settings,
    hasToken: Boolean(draft.token),
  };
}

/**
 * How long a command's check may take, from the request's `timeoutMs`.
 * Ignored for an address.
 *
 * @param raw - Body value
 * @returns The bounded timeout, or undefined for the default
 * @throws RemoteMcpValidationError when it is not a number in range
 */
function checkTimeoutFromBody(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const S = REMOTE_MCP_CONSTANTS.STDIO;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < S.CHECK_TIMEOUT_MIN_MS || raw > S.CHECK_TIMEOUT_MAX_MS) {
    throw new RemoteMcpValidationError(`timeoutMs must be a number from ${S.CHECK_TIMEOUT_MIN_MS} to ${S.CHECK_TIMEOUT_MAX_MS}.`);
  }
  return Math.round(raw);
}

/**
 * Read `allowedRoles` out of a body.
 *
 * @param raw - Body value
 * @returns Roles, or undefined when the body does not set them
 * @throws RemoteMcpValidationError when it is not an array
 */
function rolesFromBody(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new RemoteMcpValidationError('allowedRoles must be an array of role names (empty = every agent)');
  return raw.map((r) => String(r));
}

/**
 * The server wants OAuth: record it and start the sign-in.
 *
 * @param server - Stored server
 * @param outcome - The check that saw the challenge
 * @returns The sign-in link, or why it could not start
 */
async function beginOAuth(server: RemoteMcpServer, outcome: ConnectionCheckOutcome): Promise<Awaited<ReturnType<typeof startSignIn>>> {
  const auth = RemoteMcpAuthService.getInstance();
  try {
    const challenge = (await auth.detect(server)) ?? (outcome.wwwAuthenticate !== undefined ? parseWwwAuthenticate(outcome.wwwAuthenticate) ?? {} : {});
    await auth.markOAuth(server, challenge);
    return await startSignIn(server, undefined, true);
  } catch (err) {
    return { error: err instanceof RemoteMcpAuthError ? err.message : 'Could not work out how to sign in to this server.' };
  }
}

/**
 * Start a sign-in and describe the outcome for a response.
 *
 * @param server - Stored server
 * @param challenge - Raw `WWW-Authenticate`, when a probe saw one
 * @param notify - Post the Slack card too
 * @returns `{ url, expiresAt, posted }`, or `{ error }`
 */
async function startSignIn(server: RemoteMcpServer, challenge: string | undefined, notify: boolean): Promise<{ url: string; expiresAt: string; posted: boolean } | { error: string }> {
  try {
    return await RemoteMcpAuthService.getInstance().startAuthorization(server, {
      notify,
      ...(challenge !== undefined ? { challenge: parseWwwAuthenticate(challenge) } : {}),
    });
  } catch (err) {
    const message = err instanceof RemoteMcpAuthError ? err.message : 'Could not start the sign-in.';
    logger.warn('Remote MCP: sign-in not started', { id: server.id, error: message });
    return { error: message };
  }
}

/**
 * GET /api/connectors/remote-mcp
 *
 * @param req - Request
 * @param res - `{ success, data: RemoteMcpServerView[] }`
 */
export async function listRemoteMcp(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const servers = await RemoteMcpService.getInstance().list();
    const report = servers.length > 0 ? await applyReport() : undefined;
    res.json({ success: true, data: await Promise.all(servers.map((s) => viewWithAuth(s, report))) });
  } catch (err) {
    fail(res, err, 'list');
  }
}

/**
 * GET /api/connectors/remote-mcp/catalog — what can be connected and each
 * provider's rules, for the web to render from.
 *
 * @param req - Request
 * @param res - `{ success, data: { providers, limits, scoping, runtimes, applies } }`
 */
export async function getRemoteMcpCatalog(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  res.json({
    success: true,
    data: {
      providers: REMOTE_MCP_CATALOG,
      limits: { maxConnections: REMOTE_MCP_CONSTANTS.MAX_SERVERS },
      scoping: { by: 'role', note: 'A connection is open to every agent, or limited to the roles you pick.' },
      runtimes: { supported: REMOTE_MCP_CONSTANTS.DELIVERY_RUNTIMES, note: REMOTE_MCP_CONSTANTS.UNSUPPORTED_RUNTIME_NOTE },
      applies: NEXT_LAUNCH_NOTE,
    },
  });
}

/**
 * GET /api/connectors/remote-mcp/agents — which running agents do not yet
 * have the current set of connections. Reports only; nothing is restarted.
 *
 * @param req - Request
 * @param res - `{ success, data: RemoteMcpApplyReport, note }`
 */
export async function getRemoteMcpAgents(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    res.json({ success: true, data: await getRemoteMcpApplyReport(), note: NEXT_LAUNCH_NOTE });
  } catch (err) {
    fail(res, err, 'list the agents of');
  }
}

/**
 * POST /api/connectors/remote-mcp/check — test a connection and store
 * nothing. Body: the same as connect (`{ provider, token?, readOnly?,
 * projectRef?, url?, headers? }`), or `{ id, … }` with the same fields as
 * update to test a change to an existing connection before saving it.
 *
 * A command (`{ provider: 'custom', command, args?, env? }`) is started,
 * asked for its tools and stopped again, all within `timeoutMs` (default
 * 8 s, 2–60 s); it is never left running by a check.
 *
 * @param req - Request
 * @param res - `{ success, data: { ok, host, toolCount?, tools?, identity?, readOnly?, projectRef?, needsAuth?, tokenRejected?, error? } }`
 */
export async function checkRemoteMcp(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let target: ConnectionTarget;
    let oauthId: string | undefined;
    if (body.id !== undefined) {
      const server = await loadUsable(String(body.id));
      if (!server) {
        res.status(404).json({ success: false, error: 'not_found', message: 'No such remote MCP server' });
        return;
      }
      if (isElsewhere(server)) {
        res.status(409).json(ON_ANOTHER_COMPUTER);
        return;
      }
      const { id: _id, timeoutMs: _timeoutMs, ...changes } = body;
      target = planUpdate(server, changes).target;
      if (!server.shared) oauthId = server.id;
    } else {
      target = targetOfDraft(buildConnectionDraft(body));
    }
    const outcome = toCheckOutcome(target, await probeTarget(target, oauthId, checkTimeoutFromBody(body.timeoutMs)));
    logger.info('Remote MCP check (nothing stored)', { provider: target.provider, transport: target.command ? 'stdio' : 'http', ok: outcome.view.ok, toolCount: outcome.view.toolCount, needsAuth: Boolean(outcome.view.needsAuth) });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: outcome.view.needsAuth ? { ...outcome.view, error: SIGN_IN_FIRST } : outcome.view });
  } catch (err) {
    fail(res, err, 'check');
  }
}

/**
 * Give a connection just made to all of the owner's computers. When that is
 * not possible (no Cloud sign-in, Cloud away, an address only this computer
 * reaches) it stays here and works here.
 *
 * @param server - The new connection
 * @returns The connection as it is now, or the shared one it duplicates
 */
async function shareNew(server: RemoteMcpServer): Promise<{ server: RemoteMcpServer; duplicateOf?: string }> {
  try {
    const id = await shareConnection(server.id);
    return { server: (await RemoteMcpService.getInstance().get(id)) ?? server };
  } catch (err) {
    if (err instanceof SharedConnectionError && err.code === 'duplicate') return { server, duplicateOf: typeof err.data?.id === 'string' ? err.data.id : server.id };
    logger.info('Remote MCP: kept on this computer only', { id: server.id, reason: err instanceof SharedConnectionError ? err.code : err instanceof Error ? err.message : 'unknown' });
    return { server };
  }
}

/**
 * POST /api/connectors/remote-mcp/:id/share — let all of the owner's
 * computers use a connection made here. Body `{ machines?, relay? }`.
 *
 * @param req - Request
 * @param res - `{ success, data: { shared: true, id } }`; 400 when it cannot be shared, 409 / 502 with Cloud's reason
 */
export async function shareRemoteMcp(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const id = String(req.params.id ?? '');
    const server = await RemoteMcpService.getInstance().get(id);
    if (!server) {
      res.status(404).json({ success: false, error: 'not_found', message: 'No such remote MCP server' });
      return;
    }
    if (server.shared) {
      res.json({ success: true, data: { shared: true, id } });
      return;
    }
    const body = (req.body ?? {}) as { machines?: unknown; relay?: unknown };
    const machines = machinesFromBody(body.machines);
    const shared = await shareConnection(id, { ...(machines ? { machines } : {}), ...(typeof body.relay === 'boolean' ? { relay: body.relay } : {}) });
    recordActivity({ actor: actorFromRequest(req), action: 'connector.remote_mcp.shared', target: { type: 'connector', id: remoteMcpConnectorId(shared), name: server.label } });
    res.json({ success: true, data: { shared: true, id: shared } });
  } catch (err) {
    fail(res, err, 'share');
  }
}

/**
 * Read `machines` out of a body.
 *
 * @param raw - Body value
 * @returns The computers, or undefined when the body does not say
 * @throws RemoteMcpValidationError when it is not a choice of computers
 */
function machinesFromBody(raw: unknown): SharedMachines | undefined {
  if (raw === undefined) return undefined;
  const m = raw as { mode?: unknown; instanceIds?: unknown } | null;
  if (m?.mode === 'all') return { mode: 'all' };
  if (m?.mode === 'some' && Array.isArray(m.instanceIds) && m.instanceIds.every((i) => typeof i === 'string')) return { mode: 'some', instanceIds: m.instanceIds as string[] };
  throw new RemoteMcpValidationError('machines must be { mode: "all" } or { mode: "some", instanceIds: [...] }');
}

/**
 * POST /api/connectors/remote-mcp — connect. Body `{ provider, token?,
 * readOnly?, projectRef?, label?, url?, headers?, oauthClientId?,
 * oauthClientSecret?, allowedRoles?, force? }`.
 *
 * The connection is checked first and stored only when the check passes —
 * or when the server wants a sign-in (there is nothing to check until the
 * owner signs in), or with `force: true`. A failed check answers 422 and
 * stores nothing.
 *
 * @param req - Request
 * @param res - 201 `{ success, data: view, check, authorize?, note }`; 422 `{ success: false, error: 'check_failed', message, check }`
 */
export async function addRemoteMcp(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const clientId = typeof body.oauthClientId === 'string' ? body.oauthClientId.trim() : '';
    const clientSecret = typeof body.oauthClientSecret === 'string' ? body.oauthClientSecret.trim() : '';
    if ((clientId && !/^[\x21-\x7e]{1,256}$/.test(clientId)) || (clientSecret && !/^[\x21-\x7e]{1,512}$/.test(clientSecret))) {
      res.status(400).json({ success: false, error: 'validation', message: 'The OAuth client ID / secret must be single-line text.' });
      return;
    }
    const draft = buildConnectionDraft(body);
    const roles = rolesFromBody(body.allowedRoles);
    const target = targetOfDraft(draft);
    const outcome = toCheckOutcome(target, await probeTarget(target, undefined, checkTimeoutFromBody(body.timeoutMs)));
    if (!outcome.view.ok && !outcome.view.needsAuth && body.force !== true) {
      logger.info('Remote MCP: not connected — the check failed', { provider: draft.provider, tokenRejected: Boolean(outcome.view.tokenRejected) });
      res.status(422).json({ success: false, error: 'check_failed', message: outcome.view.error ?? 'The connection could not be checked.', check: outcome.view });
      return;
    }
    let server = await RemoteMcpService.getInstance().add({
      label: draft.label,
      ...(draft.command ? { command: draft.command } : { url: draft.url }),
      ...(draft.headers ? { headers: draft.headers } : {}),
      provider: draft.provider,
      settings: draft.settings,
      ...(draft.token ? { token: draft.token } : {}),
      lastCheck: outcome.lastCheck,
      ...(outcome.identity ? { identity: outcome.identity } : {}),
      autoShare: true,
    });
    if (roles) await ConnectorAccessService.getInstance().setAllowedRoles(remoteMcpConnectorId(server.id), roles);
    // Does it want OAuth? (Zoho MCP, Supabase without a token: 401 +
    // resource_metadata.) Then start the sign-in right away and send the
    // owner the phone link.
    const auth = RemoteMcpAuthService.getInstance();
    if (clientId) await auth.setManualClient(server.id, { clientId, ...(clientSecret ? { clientSecret } : {}) });
    const authorize = outcome.view.needsAuth ? await beginOAuth(server, outcome) : undefined;
    // Connect once, use it on every computer. One that still needs a sign-in is shared when that is done.
    if (outcome.view.ok) {
      const shared = await shareNew(server);
      if (shared.duplicateOf) {
        await RemoteMcpService.getInstance().remove(server.id);
        res.status(409).json({ success: false, error: 'duplicate', message: 'This is already connected for all your computers.', id: shared.duplicateOf });
        return;
      }
      server = shared.server;
    }
    recordActivity({
      actor: actorFromRequest(req),
      action: 'connector.remote_mcp.added',
      target: { type: 'connector', id: remoteMcpConnectorId(server.id), name: server.label },
      after: {
        // A command: the program's name and the names of its variables, never arguments or values.
        ...(draft.command
          ? { transport: 'stdio', command: commandProgramName(draft.command.command), args: draft.command.args.length, env: Object.keys(draft.command.env) }
          : { url: draft.url }),
        ...(server.provider ? { provider: server.provider } : {}),
        oauth: Boolean(outcome.view.needsAuth),
        manualClient: Boolean(clientId),
        hasToken: Boolean(server.hasToken),
        ...(server.settings?.readOnly !== undefined ? { readOnly: server.settings.readOnly } : {}),
        checked: outcome.view.ok,
        ...(roles ? { allowedRoles: roles } : {}),
      },
    });
    res.status(201).json({
      success: true,
      data: await viewWithAuth(server, await applyReport()),
      check: outcome.view.needsAuth ? { ...outcome.view, error: SIGN_IN_FIRST } : outcome.view,
      ...(authorize ? { authorize } : {}),
      note: NEXT_LAUNCH_NOTE,
    });
  } catch (err) {
    fail(res, err, 'add');
  }
}

/**
 * POST /api/connectors/remote-mcp/:id/update — change a connection in place.
 * Body `{ label?, token?, removeToken?, readOnly?, headers?, allowedRoles?,
 * force? }`. A new token, a moved read-only switch or new headers are
 * checked before anything is saved; a failed check answers 422 and changes
 * nothing (unless `force: true`). A command server takes `{ label?, args?,
 * env?, allowedRoles?, force?, timeoutMs? }` instead: `env` replaces every
 * variable, and its running copies are stopped so agents get the new one.
 *
 * @param req - Request
 * @param res - `{ success, data: view, check?, authorize?, note }`; 404 when unknown; 422 `check_failed`
 */
export async function updateRemoteMcp(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const store = RemoteMcpService.getInstance();
    const server = await loadUsable(String(req.params.id ?? ''));
    if (!server) {
      res.status(404).json({ success: false, error: 'not_found', message: 'No such remote MCP server' });
      return;
    }
    if (isElsewhere(server)) {
      res.status(409).json(ON_ANOTHER_COMPUTER);
      return;
    }
    const { allowedRoles, force, timeoutMs, ...changes } = (req.body ?? {}) as Record<string, unknown>;
    const plan = planUpdate(server, changes);
    const roles = rolesFromBody(allowedRoles);
    let outcome: ConnectionCheckOutcome | undefined;
    if (plan.needsCheck) {
      outcome = toCheckOutcome(plan.target, await probeTarget(plan.target, server.shared ? undefined : server.id, checkTimeoutFromBody(timeoutMs)));
      if (!outcome.view.ok && !outcome.view.needsAuth && force !== true) {
        logger.info('Remote MCP: not updated — the check failed', { id: server.id, changed: plan.changed, tokenRejected: Boolean(outcome.view.tokenRejected) });
        res.status(422).json({ success: false, error: 'check_failed', message: outcome.view.error ?? 'The connection could not be checked.', check: outcome.view });
        return;
      }
      plan.patch.lastCheck = outcome.lastCheck;
      if (outcome.identity) plan.patch.identity = outcome.identity;
    }
    if (server.shared?.kind === 'remote') {
      // Its name and who may use it are changed in Cloud; here only what had to be checked is.
      if (roles || !plan.needsCheck || !outcome?.view.ok || (server.shared.signIn?.mode === 'oauth' && !plan.changed.includes('token'))) {
        res.status(409).json(MANAGED_IN_CLOUD);
        return;
      }
      await saveSharedServer({ ...server, url: plan.target.url, headers: plan.target.headers, hasToken: plan.target.hasToken, ...(plan.target.settings ? { settings: plan.target.settings } : {}), lastCheck: outcome.lastCheck, ...(outcome.identity ? { identity: outcome.identity } : {}) });
      recordActivity({ actor: actorFromRequest(req), action: 'connector.remote_mcp.updated', target: { type: 'connector', id: remoteMcpConnectorId(server.id), name: server.label }, after: { changed: plan.changed, checked: true } });
      res.json({ success: true, data: await viewWithAuth((await store.get(server.id)) ?? server, await applyReport()), check: outcome.view, note: NEXT_LAUNCH_NOTE });
      return;
    }
    const updated = Object.keys(plan.patch).length > 0 ? ((await store.update(server.id, plan.patch)) ?? server) : server;
    // A command whose arguments or variables changed: stop the running copies; each agent's next call starts the new one.
    if (plan.patch.args !== undefined || plan.patch.env !== undefined) StdioMcpPool.getInstance().closeServer(server.id);
    const auth = RemoteMcpAuthService.getInstance();
    // A pasted token replaces an OAuth sign-in (the proxy would otherwise keep sending the OAuth one).
    if (typeof plan.patch.token === 'string') await auth.forget(server.id).catch(() => undefined);
    const authorize = outcome?.view.needsAuth ? await beginOAuth(updated, outcome) : undefined;
    const connectorId = remoteMcpConnectorId(server.id);
    if (roles) {
      const access = ConnectorAccessService.getInstance();
      const previous = await access.allowedRoles(connectorId).catch(() => [] as string[]);
      const rule = await access.setAllowedRoles(connectorId, roles);
      recordActivity({
        actor: actorFromRequest(req),
        action: 'connector.access.updated',
        target: { type: 'connector', id: connectorId, name: updated.label },
        ...summarizeChange({ allowedRoles: previous }, { allowedRoles: rule.allowedRoles }),
      });
    }
    if (plan.changed.length > 0) {
      recordActivity({
        actor: actorFromRequest(req),
        action: 'connector.remote_mcp.updated',
        target: { type: 'connector', id: connectorId, name: updated.label },
        after: {
          changed: plan.changed,
          ...(updated.settings?.readOnly !== undefined ? { readOnly: updated.settings.readOnly } : {}),
          ...(outcome ? { checked: outcome.view.ok } : {}),
        },
      });
    }
    res.json({
      success: true,
      data: await viewWithAuth(updated, await applyReport()),
      ...(outcome ? { check: outcome.view.needsAuth ? { ...outcome.view, error: SIGN_IN_FIRST } : outcome.view } : {}),
      ...(authorize ? { authorize } : {}),
      note: NEXT_LAUNCH_NOTE,
    });
  } catch (err) {
    fail(res, err, 'update');
  }
}

/**
 * PATCH /api/connectors/remote-mcp/:id — body `{ label }`.
 *
 * @param req - Request
 * @param res - `{ success, data: view, note }`, 404 when unknown
 */
export async function renameRemoteMcp(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const label = (req.body as { label?: unknown } | undefined)?.label;
    if ((await RemoteMcpService.getInstance().get(String(req.params.id ?? '')))?.shared) {
      res.status(409).json(MANAGED_IN_CLOUD);
      return;
    }
    const server = await RemoteMcpService.getInstance().rename(String(req.params.id ?? ''), typeof label === 'string' ? label : '');
    if (!server) {
      res.status(404).json({ success: false, error: 'not_found', message: 'No such remote MCP server' });
      return;
    }
    recordActivity({
      actor: actorFromRequest(req),
      action: 'connector.remote_mcp.renamed',
      target: { type: 'connector', id: remoteMcpConnectorId(server.id), name: server.label },
      after: { label: server.label },
    });
    res.json({ success: true, data: toView(server), note: NEXT_LAUNCH_NOTE });
  } catch (err) {
    fail(res, err, 'rename');
  }
}

/**
 * DELETE /api/connectors/remote-mcp/:id
 *
 * @param req - Request
 * @param res - `{ success, note }`, 404 when unknown
 */
export async function removeRemoteMcp(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const id = String(req.params.id ?? '');
    const shared = (await RemoteMcpService.getInstance().get(id))?.shared;
    if (shared && !shared.here) {
      res.status(409).json(MANAGED_IN_CLOUD);
      return;
    }
    // A tool installed here: the other computers lose it too.
    if (shared) await SharedConnectionsService.getInstance().remove(id);
    const removed = await RemoteMcpService.getInstance().remove(id);
    if (removed) await RemoteMcpAuthService.getInstance().forget(id).catch(() => undefined);
    // A removed command must not keep running for the agents that had it.
    if (removed) StdioMcpPool.getInstance().closeServer(id);
    if (!removed) {
      res.status(404).json({ success: false, error: 'not_found', message: 'No such remote MCP server' });
      return;
    }
    recordActivity({ actor: actorFromRequest(req), action: 'connector.remote_mcp.removed', target: { type: 'connector', id: remoteMcpConnectorId(id) } });
    // The last connection is gone: take Crewly's bridge out of Antigravity's MCP config.
    try {
      if ((await RemoteMcpService.getInstance().list()).length === 0) syncAntigravityMcpBridge({ enabled: false, crewlyHome: getCrewlyHomePath() });
    } catch (err) {
      logger.warn('Remote MCP: could not remove the Antigravity bridge entry', { error: err instanceof Error ? err.message : String(err) });
    }
    res.json({ success: true, note: NEXT_LAUNCH_NOTE });
  } catch (err) {
    fail(res, err, 'remove');
  }
}

/**
 * POST /api/connectors/remote-mcp/:id/test — connect and list its tools.
 *
 * @param req - Request
 * @param res - `{ success, data: { ok, host, toolCount?, tools?, serverName?, identity?, readOnly?, projectRef? } | { ok: false, host, error, needsAuth? }, authorize?, server: view }`; the result is kept on the server as `lastCheck`
 */
export async function testRemoteMcp(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const server = await loadUsable(String(req.params.id ?? ''), true);
    if (!server) {
      res.status(404).json({ success: false, error: 'not_found', message: 'No such remote MCP server' });
      return;
    }
    if (isElsewhere(server)) {
      res.status(409).json(ON_ANOTHER_COMPUTER);
      return;
    }
    const target = targetOfServer(server);
    let result = await probeTarget(target, server.shared?.kind === 'remote' ? undefined : server.id, checkTimeoutFromBody((req.body as { timeoutMs?: unknown } | undefined)?.timeoutMs));
    let authorize: Awaited<ReturnType<typeof startSignIn>> | undefined;
    if (!result.ok && result.needsAuth) {
      authorize = await startSignIn(server, result.wwwAuthenticate, true);
      result = { ok: false, needsAuth: true, error: 'The server wants you to sign in once. Open the authorize link (it works on your phone).' };
    }
    logger.info('Remote MCP test', { id: server.id, ok: result.ok, toolCount: result.ok ? result.toolCount : undefined, needsAuth: !result.ok && !!result.needsAuth });
    // Kept on the server: the result, its time, and who it connected as. Never the raw challenge.
    const outcome = toCheckOutcome(target, result);
    if (server.shared) await SharedConnectionsService.getInstance().recordCheck(server.id, { lastCheck: outcome.lastCheck, ...(outcome.identity ? { identity: outcome.identity } : {}) }).catch(() => undefined);
    if (!server.shared || server.shared.here) await RemoteMcpService.getInstance().recordCheck(server.id, outcome.lastCheck, outcome.identity);
    const checked = (await RemoteMcpService.getInstance().get(server.id)) ?? server;
    res.json({ success: true, data: outcome.view, ...(authorize ? { authorize } : {}), server: await viewWithAuth(checked, await applyReport()) });
  } catch (err) {
    fail(res, err, 'test');
  }
}

/**
 * POST /api/connectors/remote-mcp/:id/authorize — body `{ notify? }`.
 * Starts (or reuses) an OAuth sign-in and returns its phone-friendly link;
 * `notify: true` also posts it to the owner in Slack.
 *
 * @param req - Request
 * @param res - `{ success, data: { url, expiresAt, posted } }`
 */
export async function authorizeRemoteMcp(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const server = await loadUsable(String(req.params.id ?? ''), true);
    if (!server) {
      res.status(404).json({ success: false, error: 'not_found', message: 'No such remote MCP server' });
      return;
    }
    const notify = (req.body as { notify?: unknown } | undefined)?.notify === true;
    const out = await startSignIn(server, undefined, notify);
    if ('error' in out) {
      res.status(409).json({ success: false, error: 'authorize_failed', message: out.error });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: out });
  } catch (err) {
    fail(res, err, 'authorize');
  }
}

/**
 * POST /api/connectors/remote-mcp/:id/access — body `{ allowedRoles: string[] }`
 * (empty = every agent). The same rule as `PUT /api/connectors/access/mcp:<id>`,
 * scoped to an existing remote MCP server so the relay can reach it without
 * opening every connector's allowlist to the portal.
 *
 * @param req - Request
 * @param res - `{ success, data: { connectorId, allowedRoles }, note }`, 404 when unknown
 */
export async function setRemoteMcpAccess(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, AGENT_REFUSAL)) return;
  try {
    const body = (req.body ?? {}) as { allowedRoles?: unknown };
    if (!Array.isArray(body.allowedRoles)) {
      res.status(400).json({ success: false, error: 'validation', message: 'allowedRoles must be an array of role names (empty = every agent)' });
      return;
    }
    const server = await RemoteMcpService.getInstance().get(String(req.params.id ?? ''));
    if (!server) {
      res.status(404).json({ success: false, error: 'not_found', message: 'No such remote MCP server' });
      return;
    }
    if (server.shared) {
      res.status(409).json(MANAGED_IN_CLOUD);
      return;
    }
    const connectorId = remoteMcpConnectorId(server.id);
    const access = ConnectorAccessService.getInstance();
    const previous = ((await access.list().catch(() => ({}))) as Record<string, { allowedRoles?: string[] } | undefined>)[connectorId]?.allowedRoles ?? [];
    const rule = await access.setAllowedRoles(connectorId, body.allowedRoles.map((r) => String(r)));
    recordActivity({
      actor: actorFromRequest(req),
      action: 'connector.access.updated',
      target: { type: 'connector', id: connectorId, name: server.label },
      ...summarizeChange({ allowedRoles: previous }, { allowedRoles: rule.allowedRoles }),
    });
    const restart = restartOf(await applyReport(), server.id);
    res.json({ success: true, data: { connectorId, ...rule }, ...(restart ? { restart } : {}), note: NEXT_LAUNCH_NOTE });
  } catch (err) {
    fail(res, err, 'update access for');
  }
}
