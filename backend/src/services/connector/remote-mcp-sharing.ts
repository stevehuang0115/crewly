/**
 * Moving a connection from this computer to all of the owner's, and using a
 * shared one as if it were here.
 *
 * - {@link shareConnection} gives Cloud what it needs to call the server
 *   (address, headers, token or OAuth sign-in) and forgets it here. A
 *   command (a tool installed on this computer) stays: Cloud learns its name
 *   and where it is, never its command, arguments or variables.
 * - {@link resolveSharedServer} turns a shared entry into a server with an
 *   address and an `Authorization` header, asked of Cloud at that moment.
 * - {@link saveSharedServer} replaces what Cloud holds after a change that
 *   was checked here (a new token, the read-only switch).
 * - {@link afterSignIn} runs when the owner has signed in: a connection made
 *   to be shared is shared, and a shared one that needed a new sign-in gets it.
 *
 * @module services/connector/remote-mcp-sharing
 */

import { SHARED_CONNECTIONS_CONSTANTS } from '../../constants.js';
import { LoggerService } from '../core/logger.service.js';
import { ConnectorAccessService } from './connector-access.service.js';
import { RemoteMcpService, RemoteMcpValidationError, isCommandServer, remoteMcpConnectorId, type RemoteMcpServer } from './remote-mcp.service.js';
import { staticHeadersOf, storedTokenOf } from './remote-mcp-connect.service.js';
import { RemoteMcpAuthService, type RemoteMcpOAuthRecord } from './remote-mcp-auth.service.js';
import { SharedConnectionError, SharedConnectionsService } from './shared-connections.service.js';
import type { SharedMachines } from './shared-connections.contract.js';

const logger = LoggerService.getInstance().createComponentLogger('RemoteMcpSharing');

/** What {@link shareConnection} may be told. */
export interface ShareOptions {
  /** Which computers get it; left out = all. */
  machines?: SharedMachines;
  /** A tool installed here: other computers may use it; left out = yes. */
  relay?: boolean;
}

/** Collaborators (tests inject). */
export interface SharingDeps {
  store: () => Pick<RemoteMcpService, 'listOwn' | 'remove' | 'changeId' | 'get'>;
  auth: () => Pick<RemoteMcpAuthService, 'getRecord' | 'forget'>;
  shared: () => Pick<SharedConnectionsService, 'put' | 'credential' | 'get'>;
  access: () => Pick<ConnectorAccessService, 'allowedRoles'>;
}

const defaults: SharingDeps = {
  store: () => RemoteMcpService.getInstance(),
  auth: () => RemoteMcpAuthService.getInstance(),
  shared: () => SharedConnectionsService.getInstance(),
  access: () => ConnectorAccessService.getInstance(),
};

/**
 * The OAuth sign-in in the shape Cloud keeps it.
 *
 * @param record - This computer's record
 * @returns The body's `oauth`, or undefined when it is not signed in
 */
function oauthBody(record: RemoteMcpOAuthRecord | undefined): Record<string, unknown> | undefined {
  if (!record?.tokens || !record.client || !record.discovered) return undefined;
  let host = '';
  try {
    host = new URL(record.discovered.metadata.authorization_endpoint).host;
  } catch {
    /* shown as unknown */
  }
  return {
    client: record.client,
    tokenEndpoint: record.discovered.metadata.token_endpoint,
    authorizationServer: host,
    ...(record.discovered.resource ? { resource: record.discovered.resource } : {}),
    tokens: { accessToken: record.tokens.accessToken, ...(record.tokens.refreshToken ? { refreshToken: record.tokens.refreshToken } : {}), expiresAt: record.tokens.expiresAt, ...(record.tokens.scope ? { scope: record.tokens.scope } : {}) },
  };
}

/**
 * Whether only this computer can reach a server.
 *
 * @param url - Its address
 * @returns True for this computer's own addresses
 */
export function isOnlyHere(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Let all of the owner's computers use a connection made here.
 *
 * @param id - Its id on this computer
 * @param options - Which computers
 * @param deps - Collaborators (tests)
 * @returns The id it has now (another when its name was taken)
 * @throws RemoteMcpValidationError when it cannot be shared, SharedConnectionError when Cloud refuses
 */
export async function shareConnection(id: string, options: ShareOptions = {}, deps: SharingDeps = defaults): Promise<string> {
  const server = (await deps.store().listOwn()).find((s) => s.id === id);
  if (!server) throw new RemoteMcpValidationError('No such connection on this computer.');
  const command = isCommandServer(server);
  if (!command && isOnlyHere(server.url)) throw new RemoteMcpValidationError('Its address only works on this computer, so other computers cannot use it.');
  const record = command ? undefined : await deps.auth().getRecord(id);
  const oauth = oauthBody(record);
  if (record && !oauth && !server.hasToken) throw new RemoteMcpValidationError('Sign in to it first, then it can be used on all computers.');
  const roles = await deps.access().allowedRoles(remoteMcpConnectorId(id));
  const token = storedTokenOf(server);
  const headers = staticHeadersOf(server);
  const body: Record<string, unknown> = {
    label: server.label,
    provider: server.provider ?? 'custom',
    kind: command ? 'local' : 'remote',
    roles: roles.length > 0 ? roles : null,
    ...(options.machines ? { machines: options.machines } : {}),
    ...(server.settings ? { settings: server.settings } : {}),
    ...(server.identity ? { identity: server.identity } : {}),
    ...(server.lastCheck ? { lastCheck: server.lastCheck } : {}),
    ...(command ? { relay: options.relay ?? true } : { url: server.url, ...(headers ? { headers } : {}), ...(server.hasToken && token ? { token } : oauth ? { oauth } : {}) }),
  };
  // Another computer may have shared a different one under the same name.
  const base = id.replace(/_/g, '-').slice(0, 44);
  let shared = base;
  for (let n = 2; ; n++) {
    try {
      // A tool keeps its name on both sides: it is found by it when another computer calls.
      if (command && shared !== id) await deps.store().changeId(id, shared);
      await deps.shared().put(shared, body);
      break;
    } catch (err) {
      const taken = err instanceof SharedConnectionError && err.code === 'exists';
      if (command && shared !== id) await deps.store().changeId(shared, id);
      if (!taken || n > SHARED_CONNECTIONS_CONSTANTS.MAX_ID_TRIES) throw err;
      shared = `${base}-${n}`;
    }
  }
  if (!command) {
    // Cloud has it: this computer keeps no copy that could be renewed behind Cloud's back.
    await deps.store().remove(id, { keepRule: shared === id });
    await deps.auth().forget(id);
  }
  logger.info('Connection shared with all computers', { id: shared, kind: command ? 'local' : 'remote', ...(shared !== id ? { was: id } : {}) });
  return shared;
}

/**
 * A shared connection with its address and `Authorization` header.
 *
 * @param server - The entry from the list
 * @param options - `force`: the last credential was refused; `role`: the agent's; `signedOut`: an address is enough (to sign in again)
 * @param deps - Collaborators (tests)
 * @returns A server that can be called
 * @throws SharedConnectionError `needs_auth` when the owner must sign in, …
 */
export async function resolveSharedServer(server: RemoteMcpServer, options: { force?: boolean; role?: string; signedOut?: boolean } = {}, deps: { shared: () => Pick<SharedConnectionsService, 'credential'> } = defaults): Promise<RemoteMcpServer> {
  try {
    const c = await deps.shared().credential(server.id, { ...(options.force ? { force: true } : {}), ...(options.role ? { role: options.role } : {}) });
    return { ...server, url: c.url, headers: { ...c.headers, ...(c.bearer ? { Authorization: `Bearer ${c.bearer}` } : {}) } };
  } catch (err) {
    const url = err instanceof SharedConnectionError && err.code === 'needs_auth' ? err.data?.url : undefined;
    if (!options.signedOut || typeof url !== 'string') throw err;
    return { ...server, url, headers: (err as SharedConnectionError).data?.headers as Record<string, string> | undefined };
  }
}

/**
 * Replace what Cloud holds for a shared connection.
 *
 * @param server - The connection as it is now (address, headers and token included)
 * @param oauth - Its new sign-in, when it signs in with OAuth
 * @param deps - Collaborators (tests)
 */
export async function saveSharedServer(server: RemoteMcpServer, oauth?: Record<string, unknown>, deps: Pick<SharingDeps, 'shared'> = defaults): Promise<void> {
  const token = oauth ? undefined : storedTokenOf(server);
  const headers = staticHeadersOf(oauth ? { ...server, hasToken: true } : server);
  await deps.shared().put(server.id, {
    replace: true,
    label: server.label,
    provider: server.provider ?? 'custom',
    kind: 'remote',
    url: server.url,
    ...(headers ? { headers } : {}),
    ...(token ? { token } : {}),
    ...(oauth ? { oauth } : {}),
    ...(server.settings ? { settings: server.settings } : {}),
    ...(server.identity ? { identity: server.identity } : {}),
    ...(server.lastCheck ? { lastCheck: server.lastCheck } : {}),
  });
}

/**
 * The owner signed in to a connection. Never throws: the sign-in itself
 * worked, and a connection that could not be shared works here as before.
 *
 * @param id - Its id
 * @param deps - Collaborators (tests)
 */
export async function afterSignIn(id: string, deps: SharingDeps = defaults): Promise<void> {
  try {
    const own = (await deps.store().listOwn()).find((s) => s.id === id);
    if (own) {
      if (own.autoShare) await shareConnection(id, {}, deps);
      return;
    }
    const record = await deps.auth().getRecord(id);
    const oauth = oauthBody(record);
    const server = await deps.store().get(id);
    if (!server?.shared || !record?.reshare || !oauth) return;
    await saveSharedServer({ ...server, url: record.reshare.url, headers: record.reshare.headers }, oauth, deps);
    await deps.auth().forget(id);
    logger.info('Shared connection signed in again', { id });
  } catch (err) {
    logger.warn('Signed in, but not shared with the other computers', { id, error: err instanceof Error ? err.message : String(err) });
  }
}
