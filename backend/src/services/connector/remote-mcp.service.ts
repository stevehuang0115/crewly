/**
 * Remote MCP servers — streamable-HTTP MCP servers the owner connects once
 * (Zoho MCP first, any other server the same way) and Crewly hands to every
 * agent whose role may use them.
 *
 * Stored at `<CREWLY_HOME>/remote-mcp-servers.json` with mode 0600. The URL
 * (Zoho's carries the server's API key) and any headers are secrets: they
 * are never logged, never returned in full by {@link toView}, and never
 * written into a project directory (a project `.mcp.json` would be
 * committed). Agents get them through per-session files under CREWLY_HOME
 * (see remote-mcp-launch.service).
 *
 * A pasted token (GitHub / Supabase personal access token, a custom
 * server's key) is kept apart from the headers: encrypted with the install's
 * master key (`tokenEnc`, AES-256-GCM) and turned back into an
 * `Authorization: Bearer` header only in memory, by {@link RemoteMcpService.list}
 * and {@link RemoteMcpService.get}.
 *
 * Each server also carries what the owner needs to see without a secret:
 * its settings (read-only, Supabase project), the identity its last passing
 * check connected as, and that check's result and time.
 *
 * A custom connection can also be a command this machine runs (MCP over
 * stdio, see remote-mcp-command): `transport: 'stdio'`, no URL. Its
 * arguments and environment values are encrypted together (`commandEnc`)
 * and, like a token, exist in the clear only in memory.
 *
 * Connections shared by all of the owner's computers (see
 * shared-connections.service) are listed here beside this computer's own,
 * marked `shared`, so every reader of the list serves them alike. Their
 * address and sign-in are not on file: remote-mcp-sharing asks Cloud when
 * one is used.
 *
 * Each server is a gated connector `mcp:<id>` in
 * {@link ConnectorAccessService}: open to every agent until the owner picks
 * roles.
 *
 * @module services/connector/remote-mcp.service
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { REMOTE_MCP_CONSTANTS } from '../../constants.js';
import { ConnectorAccessService } from './connector-access.service.js';
import { decrypt, encrypt, ensureMasterKey } from '../../utils/encryption.utils.js';
import { commandProgramName, validateRemoteMcpCommand } from './remote-mcp-command.js';
import { SharedConnectionsService } from './shared-connections.service.js';
import type { SharedConnection } from './shared-connections.contract.js';

const C = REMOTE_MCP_CONSTANTS;

/** Catalog preset a server was added from. */
export type RemoteMcpProvider = 'zoho' | 'github' | 'supabase' | 'custom';

/** Non-secret settings of a connection. */
export interface RemoteMcpSettings {
  /** Agents can only read (GitHub: owner's choice; Supabase: always). */
  readOnly?: boolean;
  /** The one Supabase project the connection is limited to. */
  projectRef?: string;
}

/** Who a passing check connected as. */
export interface RemoteMcpIdentity {
  kind: 'github_login' | 'supabase_project' | 'server_name';
  /** e.g. the GitHub login. */
  value: string;
  /** ISO time of the check that saw it. */
  checkedAt: string;
}

/** The last check of a connection (no secrets). */
export interface RemoteMcpLastCheck {
  ok: boolean;
  /** ISO time. */
  at: string;
  toolCount?: number;
  /** Tool names (bounded). */
  tools?: string[];
  serverName?: string;
  /** Owner-facing failure (already scrubbed of the URL and token). */
  error?: string;
  /** The server wants a sign-in. */
  needsAuth?: boolean;
}

/** One stored server (secrets included — never send this to a client). */
export interface RemoteMcpServer {
  /** Stable id; also the MCP server name agents see and the `mcp:<id>` access key. */
  id: string;
  /** Owner-facing name. */
  label: string;
  /** Streamable-HTTP endpoint (secret). Empty for a command server. */
  url: string;
  /** `stdio` for a command this machine runs; absent = streamable HTTP. */
  transport?: 'stdio';
  /** Command server: the program (a name on PATH or an absolute path). */
  command?: string;
  /** Command server: its arguments (kept secret: they can carry a key). */
  args?: string[];
  /** Command server: extra environment variables (secret values). */
  env?: Record<string, string>;
  /** Extra request headers (secret values). */
  headers?: Record<string, string>;
  /** Catalog preset. */
  provider?: RemoteMcpProvider;
  /** ISO time it was added. */
  createdAt: string;
  /** ISO time of the last change to its settings or credentials. */
  updatedAt?: string;
  /** Read-only / project scope. */
  settings?: RemoteMcpSettings;
  /** A pasted token is on file (it arrives in `headers.Authorization`). */
  hasToken?: boolean;
  /** Who the last passing check connected as. */
  identity?: RemoteMcpIdentity;
  /** The last check. */
  lastCheck?: RemoteMcpLastCheck;
  /**
   * Bumped when what an agent sees of this server changes (its tool set:
   * the read-only switch). An agent launched on an older revision needs a
   * restart to see the current tools.
   */
  rev?: number;
  /** Shared by all of the owner's computers; absent for one that is only here. */
  shared?: SharedConnection & {
    /** `local`: the tool is installed on this computer. */
    here: boolean;
  };
  /** Made to be shared: it is as soon as its sign-in is done. */
  autoShare?: boolean;
}

/** On disk: the token is encrypted, never in `headers`. */
type StoredRemoteMcpServer = Omit<RemoteMcpServer, 'hasToken' | 'args' | 'env' | 'shared'> & {
  /** base64 of the AES-256-GCM token blob. */
  tokenEnc?: string;
  /** Command server: base64 of the AES-256-GCM blob of `{ args, env }`. */
  commandEnc?: string;
  /** Command server: the names of its environment variables (values are in `commandEnc`). */
  envNames?: string[];
  /** Command server: how many arguments it has. */
  argCount?: number;
};

/** What the API returns: no secrets. */
export interface RemoteMcpServerView {
  id: string;
  label: string;
  provider: RemoteMcpProvider;
  /** Scheme + host only, e.g. `https://crm-123.zohomcp.com/…`. Empty for a command server. */
  urlMasked: string;
  /** How agents' calls reach it: an address, or a command run on this machine. */
  transport: 'http' | 'stdio';
  /** Command server: the program's name (no directory, no arguments). */
  command?: string;
  /** Command server: how many arguments it is started with (their text is never returned). */
  argCount?: number;
  /** Command server: names of its environment variables (values are never returned). */
  envNames?: string[];
  /** Header names (values withheld). */
  headerNames: string[];
  createdAt: string;
  /** Key of its role allowlist in connector access. */
  connectorId: string;
  /** Host agents' calls go to, e.g. `api.githubcopilot.com`. */
  host: string;
  /** Read-only connection? Undefined when the server has no such switch. */
  readOnly?: boolean;
  /** Supabase project the connection is limited to. */
  projectRef?: string;
  /** A pasted token is on file (its value is never returned). */
  hasToken: boolean;
  /** Who the last passing check connected as. */
  identity?: RemoteMcpIdentity;
  /** The last check: result, time, tool count and names. */
  lastCheck?: RemoteMcpLastCheck;
  updatedAt?: string;
  /** All of the owner's computers can have it (absent on a Crewly older than shared connections). */
  shared: boolean;
  /** `local`: a tool installed on one computer. */
  kind: 'remote' | 'local';
  /** `local` and shared: the computer it is installed on. */
  hostInstanceId?: string;
}

/** Input for {@link RemoteMcpService.add}. */
export interface AddRemoteMcpInput {
  label: string;
  /** The endpoint; leave out for a command server. */
  url?: string;
  /** Command server: `{ command, args, env }` instead of a URL. */
  command?: { command: string; args?: string[]; env?: Record<string, string> };
  headers?: Record<string, string>;
  provider?: string;
  settings?: RemoteMcpSettings;
  /** Pasted token; stored encrypted and sent as `Authorization: Bearer`. */
  token?: string;
  /** A check that already passed for exactly this input. */
  lastCheck?: RemoteMcpLastCheck;
  identity?: RemoteMcpIdentity;
  /** See {@link RemoteMcpServer.autoShare}. */
  autoShare?: boolean;
}

/** Changes {@link RemoteMcpService.update} applies; an absent key is left alone. */
export interface UpdateRemoteMcpPatch {
  label?: string;
  /** New endpoint (the read-only switch moves GitHub's). */
  url?: string;
  /** Replaces the static headers; `null` clears them. */
  headers?: Record<string, string> | null;
  /** Replaces the token; `null` removes it. */
  token?: string | null;
  settings?: RemoteMcpSettings;
  lastCheck?: RemoteMcpLastCheck;
  /** `null` forgets the identity (the credential changed and was not checked). */
  identity?: RemoteMcpIdentity | null;
  /** Command server: replaces its arguments. */
  args?: string[];
  /** Command server: replaces its environment variables (`{}` clears them). */
  env?: Record<string, string>;
}

/** A validation failure the API turns into a 400. */
export class RemoteMcpValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteMcpValidationError';
  }
}

/**
 * The connector-access id of a server.
 *
 * @param id - Server id
 * @returns `mcp:<id>`
 */
export function remoteMcpConnectorId(id: string): string {
  return `${C.CONNECTOR_PREFIX}${id}`;
}

/**
 * Show a URL without its secret parts: scheme and host only.
 *
 * @param url - Stored URL
 * @returns e.g. `https://crm-123.zohomcp.com/…`, or `(hidden)` when it does not parse
 */
export function maskRemoteMcpUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return '(hidden)';
  }
}

/**
 * Is this host a link-local address or a cloud metadata service? Those hand
 * out machine credentials to anything that can reach them, and no MCP server
 * lives there. Loopback and private LAN ranges are not matched: an owner's
 * self-hosted server on their own network is a normal thing to connect.
 *
 * Works on the hostname as `URL` normalises it (IPv4 in dotted decimal
 * whatever notation was pasted, IPv6 lower-cased, compressed, in brackets).
 * It does not resolve DNS names.
 *
 * @param hostname - `URL.hostname`
 * @returns True for 169.254.0.0/16, fe80::/10, the IPv4-mapped form of the
 *   former, AWS's IPv6 metadata address, and the metadata hostnames
 */
export function isLinkLocalOrMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if ((C.BLOCKED_METADATA_HOSTS as readonly string[]).includes(host)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (!host.startsWith('[')) return false;
  const v6 = host.slice(1, -1);
  if (/^fe[89ab][0-9a-f]:/.test(v6)) return true; // fe80::/10
  if (/^::ffff:a9fe:[0-9a-f]{1,4}$/.test(v6)) return true; // ::ffff:169.254.x.x
  return v6 === 'fd00:ec2::254'; // AWS instance metadata over IPv6
}

/**
 * Validate a server URL: https (http only for localhost), no whitespace,
 * quotes or backslashes (it is embedded in launch files), bounded length,
 * and never a link-local or cloud-metadata address.
 *
 * @param raw - Pasted URL
 * @returns The trimmed URL
 * @throws RemoteMcpValidationError when it is not usable (message never echoes the URL)
 */
export function validateRemoteMcpUrl(raw: unknown): string {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!url) throw new RemoteMcpValidationError('Paste the server URL.');
  if (url.length > C.MAX_URL_LENGTH) throw new RemoteMcpValidationError('That URL is too long.');
  if (/[\s"'`\\<>]/.test(url) || /[\u0000-\u001f\u007f]/.test(url)) {
    throw new RemoteMcpValidationError('That URL contains spaces or quotes — paste only the URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RemoteMcpValidationError('That is not a valid URL.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    throw new RemoteMcpValidationError('The URL must start with https://');
  }
  if (isLinkLocalOrMetadataHost(parsed.hostname)) {
    throw new RemoteMcpValidationError('That address is a link-local or cloud metadata address, not an MCP server — it cannot be connected.');
  }
  return url;
}

/**
 * Validate optional headers: token-shaped names, single-line values.
 *
 * @param raw - Headers object or undefined
 * @returns Clean headers, or undefined when none
 * @throws RemoteMcpValidationError on a bad name or value
 */
export function validateRemoteMcpHeaders(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RemoteMcpValidationError('headers must be an object of name → value.');
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name)) throw new RemoteMcpValidationError(`Header name "${name.slice(0, 64)}" is not valid.`);
    if (typeof value !== 'string' || /[\r\n\u0000]/.test(value) || value.length > 4096) {
      throw new RemoteMcpValidationError(`Header "${name}" needs a single-line text value.`);
    }
    out[name] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Clean a label.
 *
 * @param raw - Label input
 * @returns Trimmed label
 * @throws RemoteMcpValidationError when empty
 */
export function normalizeRemoteMcpLabel(raw: unknown): string {
  const label = (typeof raw === 'string' ? raw : '').replace(/\s+/g, ' ').trim().slice(0, C.MAX_LABEL_LENGTH);
  if (!label) throw new RemoteMcpValidationError('Give the server a name.');
  return label;
}

/**
 * Derive an id (MCP server name) from a label: lowercase slug, unique.
 *
 * @param label - Label
 * @param taken - Ids already in use
 * @returns e.g. `zoho`, `zoho-2`
 */
export function deriveRemoteMcpId(label: string, taken: Set<string>): string {
  let base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  if (!base || !/^[a-z0-9]/.test(base)) base = 'mcp';
  let id = base;
  const used = (candidate: string): boolean => taken.has(candidate) || C.RESERVED_IDS.includes(candidate);
  for (let n = 2; used(id); n++) id = `${base}-${n}`;
  return id;
}

/**
 * The host of a server URL, for display.
 *
 * @param url - Stored URL
 * @returns e.g. `api.githubcopilot.com`, or `(hidden)` when it does not parse
 */
export function remoteMcpHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '(hidden)';
  }
}

/**
 * Remove every occurrence of a secret from a message.
 *
 * @param message - Text that may quote the secret
 * @param secrets - Tokens / header values
 * @returns The text with each secret replaced by `(hidden)`
 */
export function maskSecrets(message: string, secrets: Array<string | undefined>): string {
  let out = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join('(hidden)');
  }
  return out;
}

/**
 * Is this a command (stdio) server?
 *
 * @param server - A server
 * @returns True when this machine runs it as a command
 */
export function isCommandServer(server: Pick<RemoteMcpServer, 'transport' | 'command'>): server is Pick<RemoteMcpServer, 'transport'> & { command: string } {
  return server.transport === 'stdio' && typeof server.command === 'string' && server.command.length > 0;
}

/**
 * Turn a stored server into its API shape.
 *
 * @param server - Stored server
 * @returns The view (no URL, no header values)
 */
export function toView(server: RemoteMcpServer): RemoteMcpServerView {
  // The Authorization header a token was hydrated into is reported as `hasToken`, not as a header.
  const headerNames = Object.keys(server.headers ?? {}).filter((n) => !(server.hasToken && n.toLowerCase() === 'authorization'));
  const stdio = isCommandServer(server);
  const kind = server.shared?.kind ?? (stdio ? 'local' : 'remote');
  return {
    id: server.id,
    label: server.label,
    provider: server.provider ?? 'custom',
    urlMasked: kind === 'local' ? '' : server.shared ? (server.shared.host ? `https://${server.shared.host}/…` : '') : maskRemoteMcpUrl(server.url),
    transport: kind === 'local' ? 'stdio' : 'http',
    ...(stdio
      ? { command: commandProgramName(server.command ?? ''), argCount: (server.args ?? []).length, envNames: Object.keys(server.env ?? {}) }
      : {}),
    headerNames,
    createdAt: server.createdAt,
    connectorId: remoteMcpConnectorId(server.id),
    host: kind === 'local' ? C.STDIO.HOST_LABEL : server.shared ? server.shared.host : remoteMcpHost(server.url),
    ...(server.settings?.readOnly !== undefined ? { readOnly: server.settings.readOnly } : {}),
    ...(server.settings?.projectRef ? { projectRef: server.settings.projectRef } : {}),
    hasToken: Boolean(server.hasToken),
    ...(server.identity ? { identity: server.identity } : {}),
    ...(server.lastCheck ? { lastCheck: server.lastCheck } : {}),
    ...(server.updatedAt ? { updatedAt: server.updatedAt } : {}),
    shared: Boolean(server.shared),
    kind,
    ...(server.shared?.hostInstanceId ? { hostInstanceId: server.shared.hostInstanceId } : {}),
  };
}

/**
 * Reads and writes the remote MCP server store.
 */
export class RemoteMcpService {
  private static instance: RemoteMcpService | null = null;
  private readonly logger: ComponentLogger;
  private readonly filePath: string;
  private readonly masterKeyPath: string;
  private readonly access: () => ConnectorAccessService;
  private readonly sharedOnes: () => Promise<{ connections: SharedConnection[]; here: string }>;
  private writeChain: Promise<unknown> = Promise.resolve();

  /**
   * @param crewlyHome - Override the home directory (tests)
   * @param access - Connector access service (tests)
   * @param shared - The shared connections and this computer's id (tests; none when only the home is overridden)
   */
  constructor(crewlyHome?: string, access?: ConnectorAccessService, shared?: () => Promise<{ connections: SharedConnection[]; here: string }>) {
    this.logger = LoggerService.getInstance().createComponentLogger('RemoteMcp');
    this.filePath = path.join(crewlyHome || getCrewlyHomePath(), C.STORE_FILE);
    this.masterKeyPath = path.join(crewlyHome || getCrewlyHomePath(), C.OAUTH_MASTER_KEY_FILE);
    this.access = () => access ?? ConnectorAccessService.getInstance();
    this.sharedOnes =
      shared ??
      (crewlyHome
        ? async () => ({ connections: [], here: '' })
        : async () => {
            const service = SharedConnectionsService.getInstance();
            const connections = await service.list();
            return { connections, here: connections.length > 0 ? await service.thisInstance() : '' };
          });
  }

  static getInstance(): RemoteMcpService {
    if (!RemoteMcpService.instance) RemoteMcpService.instance = new RemoteMcpService();
    return RemoteMcpService.instance;
  }

  /** Reset the singleton (tests). */
  static resetInstance(): void {
    RemoteMcpService.instance = null;
  }

  /** Absolute path of the store file. */
  getFilePath(): string {
    return this.filePath;
  }

  /**
   * Every connection this computer has: its own, with secrets (a stored
   * token is decrypted into `headers.Authorization`; unreadable entries are
   * dropped), then the shared ones, without. A tool installed here that is
   * shared is one entry with both.
   *
   * @returns Servers in the order they were added
   */
  async list(): Promise<RemoteMcpServer[]> {
    const own = await this.listOwn();
    const { connections, here } = await this.sharedOnes();
    const byId = new Map(connections.map((c) => [c.id, c]));
    const out: RemoteMcpServer[] = own.map((s) => {
      const c = byId.get(s.id);
      return c && c.kind === 'local' && c.hostInstanceId === here && isCommandServer(s) ? { ...s, label: c.label, shared: { ...c, here: true } } : s;
    });
    const taken = new Set(own.map((s) => s.id));
    for (const c of connections) {
      // Its own entry of that name comes first until it is shared itself; a tool of this computer without its program is gone.
      if (taken.has(c.id) || (c.kind === 'local' && c.hostInstanceId === here)) continue;
      out.push({
        id: c.id,
        label: c.label,
        url: '',
        provider: c.provider,
        createdAt: c.createdAt,
        ...(c.updatedAt ? { updatedAt: c.updatedAt } : {}),
        ...(c.settings ? { settings: c.settings } : {}),
        ...(c.identity ? { identity: c.identity } : {}),
        ...(c.lastCheck ? { lastCheck: c.lastCheck } : {}),
        rev: c.rev,
        ...(c.signIn?.mode === 'token' ? { hasToken: true } : {}),
        shared: { ...c, here: false },
      });
    }
    return out;
  }

  /**
   * This computer's own connections only, with secrets.
   *
   * @returns Servers in the order they were added
   */
  async listOwn(): Promise<RemoteMcpServer[]> {
    return Promise.all((await this.readStored()).map((s) => this.hydrate(s)));
  }

  /**
   * A stored server as the rest of the backend uses it: the encrypted token
   * becomes an in-memory `Authorization: Bearer` header. A token that cannot
   * be decrypted (the master key changed) leaves the header out — the next
   * check fails and the owner pastes the token again.
   *
   * @param stored - Server as on disk
   * @returns Server with usable headers and `hasToken`
   */
  private async hydrate(stored: StoredRemoteMcpServer): Promise<RemoteMcpServer> {
    const { tokenEnc, commandEnc, envNames: _envNames, argCount: _argCount, ...rest } = stored;
    if (rest.transport === 'stdio') {
      let secret: { args?: unknown; env?: unknown } = {};
      if (commandEnc) {
        try {
          secret = JSON.parse(await decrypt(Buffer.from(commandEnc, 'base64'), this.masterKeyPath)) as { args?: unknown; env?: unknown };
        } catch {
          this.logger.error('Command server arguments could not be decrypted — remove it and connect it again', { id: stored.id });
        }
      }
      const args = Array.isArray(secret.args) ? secret.args.filter((a): a is string => typeof a === 'string') : [];
      const env = secret.env && typeof secret.env === 'object'
        ? Object.fromEntries(Object.entries(secret.env as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'))
        : {};
      return { ...rest, args, env };
    }
    if (!tokenEnc) return rest;
    let token: string | null = null;
    try {
      token = await decrypt(Buffer.from(tokenEnc, 'base64'), this.masterKeyPath);
    } catch {
      this.logger.error('Remote MCP token could not be decrypted — paste the token again in Connections', { id: stored.id });
    }
    return { ...rest, hasToken: true, ...(token ? { headers: { ...(rest.headers ?? {}), Authorization: `Bearer ${token}` } } : {}) };
  }

  /**
   * Encrypt a token for the store.
   *
   * @param token - Plain token
   * @returns base64 blob
   */
  private async seal(token: string): Promise<string> {
    await ensureMasterKey(this.masterKeyPath);
    return (await encrypt(token, this.masterKeyPath)).toString('base64');
  }

  /**
   * The store as written (tokens still encrypted).
   *
   * @returns Stored servers
   */
  private async readStored(): Promise<StoredRemoteMcpServer[]> {
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.logger.error('Remote MCP store is not valid JSON — treating it as empty', { file: this.filePath });
      return [];
    }
    const servers = (parsed as { servers?: unknown })?.servers;
    if (!Array.isArray(servers)) return [];
    return servers.filter((s): s is StoredRemoteMcpServer =>
      !!s && typeof s.id === 'string' && C.ID_PATTERN.test(s.id) && typeof s.url === 'string' && typeof s.label === 'string'
      // A command server is only usable with its program; a hand-edited entry without one is dropped.
      && (s.transport === undefined || (s.transport === 'stdio' && typeof s.command === 'string' && s.command.length > 0)));
  }

  /**
   * One server, with secrets.
   *
   * @param id - Server id
   * @returns The server or undefined
   */
  async get(id: string): Promise<RemoteMcpServer | undefined> {
    return (await this.list()).find((s) => s.id === id);
  }

  /**
   * Add a server.
   *
   * @param input - Label, URL, optional headers and provider
   * @returns The stored server
   * @throws RemoteMcpValidationError on bad input or a full store
   */
  async add(input: AddRemoteMcpInput): Promise<RemoteMcpServer> {
    if (input.command) return this.addCommand(input, input.command);
    const label = normalizeRemoteMcpLabel(input.label);
    const url = validateRemoteMcpUrl(input.url);
    const headers = validateRemoteMcpHeaders(input.headers);
    const provider: RemoteMcpProvider = input.provider && C.PROVIDERS.includes(input.provider) ? (input.provider as RemoteMcpProvider) : 'custom';
    const tokenEnc = input.token ? await this.seal(input.token) : undefined;
    const settings = cleanSettings(input.settings);
    const taken = (await this.sharedOnes()).connections.map((c) => c.id);
    const stored = await this.mutate(async (servers) => {
      if (servers.length >= C.MAX_SERVERS) throw new RemoteMcpValidationError(`At most ${C.MAX_SERVERS} servers.`);
      if (servers.some((s) => s.transport !== 'stdio' && sameEndpoint(s.url, url))) throw new RemoteMcpValidationError('That server is already connected.');
      const id = deriveRemoteMcpId(label, new Set([...servers.map((s) => s.id), ...taken]));
      const server: StoredRemoteMcpServer = {
        id,
        label,
        url,
        ...(headers ? { headers } : {}),
        provider,
        createdAt: new Date().toISOString(),
        ...(settings ? { settings } : {}),
        ...(tokenEnc ? { tokenEnc } : {}),
        ...(input.identity ? { identity: input.identity } : {}),
        ...(input.lastCheck ? { lastCheck: input.lastCheck } : {}),
        rev: 1,
        ...(input.autoShare ? { autoShare: true } : {}),
      };
      this.logger.info('Remote MCP server added', { id, provider, host: maskRemoteMcpUrl(url), hasToken: Boolean(tokenEnc) });
      return { servers: [...servers, server], result: server };
    });
    return this.hydrate(stored);
  }

  /**
   * Add a command (stdio) server. Validated again here, so nothing reaches
   * the store that {@link validateRemoteMcpCommand} would refuse.
   *
   * @param input - Label and check result
   * @param raw - The command
   * @returns The stored server
   * @throws RemoteMcpValidationError on bad input or a full store
   */
  private async addCommand(input: AddRemoteMcpInput, raw: NonNullable<AddRemoteMcpInput['command']>): Promise<RemoteMcpServer> {
    const label = normalizeRemoteMcpLabel(input.label);
    const spec = validateRemoteMcpCommand(raw);
    const commandEnc = await this.sealCommand(spec.args, spec.env);
    const taken = (await this.sharedOnes()).connections.map((c) => c.id);
    const stored = await this.mutate(async (servers) => {
      if (servers.length >= C.MAX_SERVERS) throw new RemoteMcpValidationError(`At most ${C.MAX_SERVERS} servers.`);
      const id = deriveRemoteMcpId(label, new Set([...servers.map((s) => s.id), ...taken]));
      const server: StoredRemoteMcpServer = {
        id,
        label,
        url: '',
        transport: 'stdio',
        command: spec.command,
        commandEnc,
        envNames: Object.keys(spec.env),
        argCount: spec.args.length,
        provider: 'custom',
        createdAt: new Date().toISOString(),
        ...(input.identity ? { identity: input.identity } : {}),
        ...(input.lastCheck ? { lastCheck: input.lastCheck } : {}),
        rev: 1,
      };
      // The program's name only: arguments and environment are never logged.
      this.logger.info('Command MCP server added', { id, program: commandProgramName(spec.command), args: spec.args.length, env: Object.keys(spec.env).length });
      return { servers: [...servers, server], result: server };
    });
    return this.hydrate(stored);
  }

  /**
   * Encrypt a command's arguments and environment for the store.
   *
   * @param args - Arguments
   * @param env - Environment variables
   * @returns base64 blob
   */
  private async sealCommand(args: string[], env: Record<string, string>): Promise<string> {
    return this.seal(JSON.stringify({ args, env }));
  }

  /**
   * Change a server in place: its name, token, static headers, endpoint or
   * settings. The id — and so its MCP name, allowlist and agents' configs —
   * stays. `rev` is bumped when the read-only switch moves, because agents
   * then see a different tool set.
   *
   * @param id - Server id
   * @param patch - What to change (absent keys are left alone)
   * @returns The updated server, or undefined when there is none
   * @throws RemoteMcpValidationError on a bad value, or an endpoint another server already uses
   */
  async update(id: string, patch: UpdateRemoteMcpPatch): Promise<RemoteMcpServer | undefined> {
    const label = patch.label !== undefined ? normalizeRemoteMcpLabel(patch.label) : undefined;
    const url = patch.url !== undefined ? validateRemoteMcpUrl(patch.url) : undefined;
    const headers = patch.headers === null ? null : patch.headers !== undefined ? validateRemoteMcpHeaders(patch.headers) ?? null : undefined;
    const tokenEnc = typeof patch.token === 'string' ? await this.seal(patch.token) : undefined;
    const settings = patch.settings !== undefined ? cleanSettings(patch.settings) : undefined;
    // A command server's arguments and environment are sealed together, so
    // changing one needs the other as it is now.
    let commandChange: { commandEnc: string; envNames: string[]; argCount: number } | undefined;
    if (patch.args !== undefined || patch.env !== undefined) {
      const current = await this.get(id);
      if (current && isCommandServer(current)) {
        const spec = validateRemoteMcpCommand({ command: current.command, args: patch.args ?? current.args, env: patch.env ?? current.env });
        commandChange = { commandEnc: await this.sealCommand(spec.args, spec.env), envNames: Object.keys(spec.env), argCount: spec.args.length };
      }
    }
    const stored = await this.mutate(async (servers) => {
      const idx = servers.findIndex((s) => s.id === id);
      if (idx < 0) return { servers, result: undefined };
      if (url !== undefined && servers.some((s, i) => i !== idx && s.transport !== 'stdio' && sameEndpoint(s.url, url))) {
        throw new RemoteMcpValidationError('Another connection already uses that server.');
      }
      const current = servers[idx];
      const next: StoredRemoteMcpServer = { ...current };
      if (label !== undefined) next.label = label;
      if (url !== undefined) next.url = url;
      if (headers === null) delete next.headers;
      else if (headers !== undefined) next.headers = headers;
      if (patch.token === null) delete next.tokenEnc;
      else if (tokenEnc) next.tokenEnc = tokenEnc;
      if (patch.settings !== undefined) {
        if (settings) next.settings = settings;
        else delete next.settings;
      }
      if (patch.lastCheck !== undefined) next.lastCheck = patch.lastCheck;
      if (patch.identity === null) delete next.identity;
      else if (patch.identity !== undefined) next.identity = patch.identity;
      if (commandChange && next.transport === 'stdio') {
        Object.assign(next, commandChange);
        // Agents hold the old program's tool list until they restart.
        next.rev = (current.rev ?? 1) + 1;
      }
      if ((current.settings?.readOnly ?? undefined) !== (next.settings?.readOnly ?? undefined)) next.rev = (current.rev ?? 1) + 1;
      next.updatedAt = new Date().toISOString();
      const nextServers = [...servers];
      nextServers[idx] = next;
      this.logger.info('Remote MCP server updated', {
        id,
        changed: Object.keys(patch).filter((k) => (patch as Record<string, unknown>)[k] !== undefined),
        readOnly: next.settings?.readOnly,
      });
      return { servers: nextServers, result: next };
    });
    return stored ? this.hydrate(stored) : undefined;
  }

  /**
   * Remember a check's result (and the identity it saw) on a server.
   *
   * @param id - Server id
   * @param lastCheck - The result
   * @param identity - Who it connected as, when the check found out
   * @returns The updated server, or undefined when there is none
   */
  async recordCheck(id: string, lastCheck: RemoteMcpLastCheck, identity?: RemoteMcpIdentity): Promise<RemoteMcpServer | undefined> {
    const stored = await this.mutate(async (servers) => {
      const idx = servers.findIndex((s) => s.id === id);
      if (idx < 0) return { servers, result: undefined };
      const next = [...servers];
      next[idx] = { ...next[idx], lastCheck, ...(identity ? { identity } : {}) };
      return { servers: next, result: next[idx] };
    });
    return stored ? this.hydrate(stored) : undefined;
  }

  /**
   * Rename a server (its id, and so its MCP name and allowlist, stay).
   *
   * @param id - Server id
   * @param label - New label
   * @returns The updated server, or undefined when there is none
   */
  async rename(id: string, label: string): Promise<RemoteMcpServer | undefined> {
    const clean = normalizeRemoteMcpLabel(label);
    const stored = await this.mutate(async (servers) => {
      const idx = servers.findIndex((s) => s.id === id);
      if (idx < 0) return { servers, result: undefined };
      const next = [...servers];
      next[idx] = { ...next[idx], label: clean };
      this.logger.info('Remote MCP server renamed', { id });
      return { servers: next, result: next[idx] };
    });
    return stored ? this.hydrate(stored) : undefined;
  }

  /**
   * Remove a server and its allowlist.
   *
   * @param id - Server id
   * @param options - `keepRule`: it goes on as a shared connection, whose rule is this one now
   * @returns True when it existed
   */
  async remove(id: string, options: { keepRule?: boolean } = {}): Promise<boolean> {
    const removed = await this.mutate(async (servers) => {
      const next = servers.filter((s) => s.id !== id);
      return { servers: next, result: next.length !== servers.length };
    });
    if (removed) {
      if (!options.keepRule) await this.access().removeRule(remoteMcpConnectorId(id));
      this.logger.info('Remote MCP server removed', { id });
    }
    return removed;
  }

  /**
   * Give a server another id (another computer's shared connection has its
   * name), its allowlist with it.
   *
   * @param id - Server id
   * @param next - New id
   */
  async changeId(id: string, next: string): Promise<void> {
    await this.mutate(async (servers) => ({ servers: servers.map((s) => (s.id === id ? { ...s, id: next } : s)), result: undefined }));
    const roles = await this.access().allowedRoles(remoteMcpConnectorId(id));
    if (roles.length > 0) await this.access().setAllowedRoles(remoteMcpConnectorId(next), roles);
    await this.access().removeRule(remoteMcpConnectorId(id));
  }

  /**
   * Servers an agent role may use (its `mcp:<id>` allowlist passes).
   *
   * @param role - Agent role
   * @returns Allowed servers, with secrets
   */
  async serversForRole(role: string): Promise<RemoteMcpServer[]> {
    const servers = await this.list();
    const out: RemoteMcpServer[] = [];
    for (const s of servers) {
      // An empty role must not read as "the owner" here: launch always has one.
      if (await this.access().isAllowed(remoteMcpConnectorId(s.id), role || 'unknown')) out.push(s);
    }
    return out;
  }

  /**
   * Serialised read-modify-write; the file is written 0600.
   *
   * @param fn - Change to apply
   * @returns The change's result
   */
  private async mutate<T>(fn: (servers: StoredRemoteMcpServer[]) => Promise<{ servers: StoredRemoteMcpServer[]; result: T }>): Promise<T> {
    const run = this.writeChain.then(async () => {
      const { servers, result } = await fn(await this.readStored());
      await writeSecretJson(this.filePath, { servers });
      return result;
    });
    this.writeChain = run.catch(() => undefined);
    return run;
  }
}

/**
 * Keep only the settings this store knows, dropping empty ones.
 *
 * @param raw - Settings input
 * @returns Clean settings, or undefined when there are none
 */
function cleanSettings(raw: RemoteMcpSettings | undefined): RemoteMcpSettings | undefined {
  if (!raw) return undefined;
  const out: RemoteMcpSettings = {};
  if (typeof raw.readOnly === 'boolean') out.readOnly = raw.readOnly;
  if (typeof raw.projectRef === 'string' && raw.projectRef) out.projectRef = raw.projectRef;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Do two URLs name the same connection? GitHub's read-only path is the same
 * server as its read-write one, so only one GitHub connection can exist.
 *
 * @param a - A stored URL
 * @param b - Another URL
 * @returns True when they are the same endpoint
 */
function sameEndpoint(a: string, b: string): boolean {
  const norm = (u: string): string => (u === C.GITHUB_READONLY_URL ? C.GITHUB_URL : u);
  return norm(a) === norm(b);
}

/**
 * Write JSON readable only by the owner (0600), atomically.
 *
 * @param filePath - Destination
 * @param data - JSON value
 */
export async function writeSecretJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
