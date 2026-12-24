/**
 * Checking a connection and changing one in place.
 *
 * - {@link toCheckOutcome} turns a probe result into what the owner sees
 *   ("connected as stevehuang0115 · 42 tools · read-only") and what is kept
 *   on the server (`lastCheck`, `identity`).
 * - {@link planUpdate} turns an update request (`{ token, readOnly, label,
 *   headers }`) into a store patch plus the exact target to check before it
 *   is saved — so a new token or a moved read-only switch is tested first,
 *   and a provider's forced settings cannot be changed on the way.
 *
 * Pure functions: the controller supplies the probe and the store.
 *
 * @module services/connector/remote-mcp-connect.service
 */

import { REMOTE_MCP_CONSTANTS } from '../../constants.js';
import { githubTarget, validateRemoteMcpToken } from './remote-mcp-catalog.js';
import type { RemoteMcpProbeOptions, RemoteMcpProbeResult } from './remote-mcp-probe.service.js';
import { validateCommandArgs, validateCommandEnv, type RemoteMcpCommandSpec } from './remote-mcp-command.js';
import {
  RemoteMcpValidationError,
  isCommandServer,
  normalizeRemoteMcpLabel,
  remoteMcpHost,
  validateRemoteMcpHeaders,
  type RemoteMcpIdentity,
  type RemoteMcpLastCheck,
  type RemoteMcpProvider,
  type RemoteMcpServer,
  type RemoteMcpSettings,
  type UpdateRemoteMcpPatch,
} from './remote-mcp.service.js';

const C = REMOTE_MCP_CONSTANTS;

/** What a check tells the owner (no secrets). */
export interface ConnectionCheckView {
  ok: boolean;
  /** Host the check reached. */
  host: string;
  toolCount?: number;
  tools?: string[];
  serverName?: string;
  /** Who it connected as. */
  identity?: RemoteMcpIdentity;
  readOnly?: boolean;
  projectRef?: string;
  /** The server wants a sign-in (OAuth) before it can be checked. */
  needsAuth?: boolean;
  /** The pasted token was refused. */
  tokenRejected?: boolean;
  error?: string;
}

/** A check's result, in its three uses. */
export interface ConnectionCheckOutcome {
  view: ConnectionCheckView;
  lastCheck: RemoteMcpLastCheck;
  identity?: RemoteMcpIdentity;
  /** The server's Bearer challenge, when it wants OAuth (not for clients). */
  wwwAuthenticate?: string;
}

/** What to probe. */
export interface ConnectionTarget {
  provider: RemoteMcpProvider;
  url: string;
  /** Every header to send, the token's `Authorization` included. */
  headers?: Record<string, string>;
  settings?: RemoteMcpSettings;
  /** A pasted token is among the headers. */
  hasToken: boolean;
  /** A command this machine runs instead of an address (`url` is then empty). */
  command?: RemoteMcpCommandSpec;
}

/** An update request body. */
export interface UpdateConnectionInput {
  label?: unknown;
  token?: unknown;
  removeToken?: unknown;
  readOnly?: unknown;
  headers?: unknown;
  projectRef?: unknown;
  url?: unknown;
  provider?: unknown;
  /** Command server: refused (a different program is a different connection). */
  command?: unknown;
  /** Command server: new arguments (a list, or one line). */
  args?: unknown;
  /** Command server: new environment variables; replaces them all. */
  env?: unknown;
}

/** What {@link planUpdate} decided. */
export interface UpdatePlan {
  patch: UpdateRemoteMcpPatch;
  /** The connection as it would be after the patch. */
  target: ConnectionTarget;
  /** The credential or endpoint changes, so it must be checked before saving. */
  needsCheck: boolean;
  /** Names of what changes, for the activity log (no values). */
  changed: string[];
}

/**
 * Probe options for a provider.
 *
 * @param provider - Catalog provider
 * @param hasToken - The request carries a pasted token
 * @returns Identity tool and pasted-token handling
 */
export function probeOptionsFor(provider: RemoteMcpProvider, hasToken: boolean): RemoteMcpProbeOptions {
  return {
    ...(provider === 'github' ? { identityTool: C.GITHUB_IDENTITY_TOOL } : {}),
    ...(hasToken ? { staticToken: true } : {}),
  };
}

/**
 * A server's headers without the `Authorization` its stored token was turned into.
 *
 * @param server - Server from the store
 * @returns Static headers, or undefined when there are none
 */
export function staticHeadersOf(server: Pick<RemoteMcpServer, 'headers' | 'hasToken'>): Record<string, string> | undefined {
  const entries = Object.entries(server.headers ?? {}).filter(([name]) => !(server.hasToken && name.toLowerCase() === 'authorization'));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * The stored token of a server (from the header it was turned into).
 *
 * @param server - Server from the store
 * @returns The token, or undefined
 */
export function storedTokenOf(server: Pick<RemoteMcpServer, 'headers' | 'hasToken'>): string | undefined {
  if (!server.hasToken) return undefined;
  const value = Object.entries(server.headers ?? {}).find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  return value ? value.replace(/^Bearer\s+/i, '') : undefined;
}

/**
 * The probe target of a stored server.
 *
 * @param server - Server from the store
 * @returns Target
 */
export function targetOfServer(server: RemoteMcpServer): ConnectionTarget {
  if (isCommandServer(server)) {
    return { provider: 'custom', url: '', hasToken: false, command: { command: server.command, args: server.args ?? [], env: server.env ?? {} } };
  }
  return {
    provider: server.provider ?? 'custom',
    url: server.url,
    ...(server.headers ? { headers: server.headers } : {}),
    ...(server.settings ? { settings: server.settings } : {}),
    hasToken: Boolean(server.hasToken),
  };
}

/**
 * Turn a probe result into the check the owner sees and the record kept.
 *
 * Identity: GitHub's login from its `get_me` tool; for Supabase the project
 * the connection is limited to; otherwise the server's own name.
 *
 * @param target - What was probed
 * @param result - Probe result
 * @param now - Clock (tests)
 * @returns View, `lastCheck`, identity
 */
export function toCheckOutcome(target: ConnectionTarget, result: RemoteMcpProbeResult, now: () => Date = () => new Date()): ConnectionCheckOutcome {
  const at = now().toISOString();
  const base = {
    host: target.command ? C.STDIO.HOST_LABEL : remoteMcpHost(target.url),
    ...(target.settings?.readOnly !== undefined ? { readOnly: target.settings.readOnly } : {}),
    ...(target.settings?.projectRef ? { projectRef: target.settings.projectRef } : {}),
  };
  if (!result.ok) {
    return {
      view: { ok: false, ...base, error: result.error, ...(result.needsAuth ? { needsAuth: true } : {}), ...(result.tokenRejected ? { tokenRejected: true } : {}) },
      lastCheck: { ok: false, at, error: result.error, ...(result.needsAuth ? { needsAuth: true } : {}) },
      ...(result.wwwAuthenticate ? { wwwAuthenticate: result.wwwAuthenticate } : {}),
    };
  }
  let identity: RemoteMcpIdentity | undefined;
  if (target.provider === 'github' && result.identity) identity = { kind: 'github_login', value: result.identity, checkedAt: at };
  else if (target.provider === 'supabase' && target.settings?.projectRef) identity = { kind: 'supabase_project', value: target.settings.projectRef, checkedAt: at };
  else if (result.serverName) identity = { kind: 'server_name', value: result.serverName, checkedAt: at };
  const seen = { toolCount: result.toolCount, tools: result.tools, ...(result.serverName ? { serverName: result.serverName } : {}) };
  return {
    view: { ok: true, ...base, ...seen, ...(identity ? { identity } : {}) },
    lastCheck: { ok: true, at, ...seen },
    ...(identity ? { identity } : {}),
  };
}

/**
 * Plan an in-place change.
 *
 * - `label` — rename.
 * - `token` — replace the token (a stored static `Authorization` header, in any letter case, is dropped with it); `removeToken: true` drops it (not for GitHub, which has no other sign-in).
 * - `readOnly` — GitHub only: moves the endpoint between its read-only and read-write forms. Supabase is always read-only.
 * - `headers` — custom servers only: replaces the static headers (`null` clears them).
 * - `projectRef`, `url`, `provider` — refused: that is a different connection.
 *
 * @param server - The stored server
 * @param input - Request body
 * @returns Patch, the target to check, and whether a check is required
 * @throws RemoteMcpValidationError on anything not allowed (never echoes a secret)
 */
export function planUpdate(server: RemoteMcpServer, input: UpdateConnectionInput): UpdatePlan {
  const provider = server.provider ?? 'custom';
  if (input.projectRef !== undefined || input.url !== undefined || input.provider !== undefined) {
    throw new RemoteMcpValidationError('A connection\'s server, provider and project cannot be changed — connect a new one instead.');
  }
  if (isCommandServer(server)) return planCommandUpdate(server, input);
  if (input.command !== undefined || input.args !== undefined || input.env !== undefined) {
    throw new RemoteMcpValidationError('This connection is an address, not a command.');
  }
  const patch: UpdateRemoteMcpPatch = {};
  const changed: string[] = [];
  let url = server.url;
  let headers = staticHeadersOf(server);
  let settings = server.settings;
  let token = storedTokenOf(server);
  let needsCheck = false;

  if (input.label !== undefined) {
    patch.label = normalizeRemoteMcpLabel(input.label);
    if (patch.label !== server.label) changed.push('label');
  }

  const newToken = validateRemoteMcpToken(input.token);
  if (newToken && input.removeToken === true) throw new RemoteMcpValidationError('Give a new token or remove it, not both.');
  if (newToken) {
    patch.token = newToken;
    token = newToken;
    needsCheck = true;
    changed.push('token');
    // A connection that authenticated with its own `Authorization` header
    // (any letter case) now has a token instead: the token's header replaces
    // it, so the two are never sent together.
    const kept = Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== 'authorization');
    if (kept.length !== Object.keys(headers ?? {}).length) {
      headers = kept.length > 0 ? Object.fromEntries(kept) : undefined;
      patch.headers = headers ?? null;
      changed.push('headers');
    }
  } else if (input.removeToken === true) {
    if (provider === 'github') throw new RemoteMcpValidationError('GitHub needs a personal access token.');
    if (server.hasToken) {
      patch.token = null;
      token = undefined;
      needsCheck = true;
      changed.push('token');
    }
  }

  if (input.readOnly !== undefined) {
    if (typeof input.readOnly !== 'boolean') throw new RemoteMcpValidationError('readOnly must be true or false.');
    if (provider === 'supabase') {
      if (!input.readOnly) throw new RemoteMcpValidationError('Supabase connections are always read-only.');
    } else if (provider === 'github') {
      if (input.readOnly !== (server.settings?.readOnly ?? true)) {
        const next = githubTarget(input.readOnly);
        url = next.url;
        headers = next.headers;
        settings = { ...(server.settings ?? {}), readOnly: input.readOnly };
        patch.url = url;
        patch.headers = headers ?? null;
        patch.settings = settings;
        needsCheck = true;
        changed.push('readOnly');
      }
    } else {
      throw new RemoteMcpValidationError('This connection has no read-only switch.');
    }
  }

  if (input.headers !== undefined) {
    if (provider === 'github' || provider === 'supabase') throw new RemoteMcpValidationError('This connection\'s headers are fixed.');
    const next = input.headers === null ? undefined : validateRemoteMcpHeaders(input.headers);
    if (token && next && Object.keys(next).some((h) => h.toLowerCase() === 'authorization')) {
      throw new RemoteMcpValidationError('Give either a key or an Authorization header, not both.');
    }
    headers = next;
    patch.headers = next ?? null;
    needsCheck = true;
    if (!changed.includes('headers')) changed.push('headers');
  }

  // A credential that was not checked must not keep the old identity.
  if (changed.includes('token')) patch.identity = null;

  const allHeaders = { ...(headers ?? {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  return {
    patch,
    target: {
      provider,
      url,
      ...(Object.keys(allHeaders).length > 0 ? { headers: allHeaders } : {}),
      ...(settings ? { settings } : {}),
      hasToken: Boolean(token),
    },
    needsCheck,
    changed,
  };
}

/**
 * Plan an in-place change to a command server: its name, its arguments
 * (`args`) and its environment variables (`env`, which replaces them all, so
 * a key can be rotated). New arguments or variables are checked before they
 * are saved. The program itself cannot be changed, and a command has no
 * token, headers or read-only switch.
 *
 * @param server - The stored command server
 * @param input - Request body
 * @returns Patch, the target to check, and whether a check is required
 * @throws RemoteMcpValidationError on anything not allowed (never echoes a secret)
 */
function planCommandUpdate(server: RemoteMcpServer & { command: string }, input: UpdateConnectionInput): UpdatePlan {
  if (input.command !== undefined) throw new RemoteMcpValidationError('A connection\'s command cannot be changed — connect a new one instead.');
  if (input.token !== undefined || input.removeToken !== undefined || input.headers !== undefined) {
    throw new RemoteMcpValidationError('A command takes its keys as environment variables, not as a token or headers.');
  }
  if (input.readOnly !== undefined) throw new RemoteMcpValidationError('This connection has no read-only switch.');
  const patch: UpdateRemoteMcpPatch = {};
  const changed: string[] = [];
  if (input.label !== undefined) {
    patch.label = normalizeRemoteMcpLabel(input.label);
    if (patch.label !== server.label) changed.push('label');
  }
  let args = server.args ?? [];
  let env = server.env ?? {};
  if (input.args !== undefined) {
    args = validateCommandArgs(input.args);
    patch.args = args;
    changed.push('args');
  }
  if (input.env !== undefined) {
    env = validateCommandEnv(input.env);
    patch.env = env;
    changed.push('env');
  }
  const needsCheck = changed.includes('args') || changed.includes('env');
  // What was checked is no longer what runs.
  if (needsCheck) patch.identity = null;
  return { patch, target: { provider: 'custom', url: '', hasToken: false, command: { command: server.command, args, env } }, needsCheck, changed };
}
