/**
 * The connection catalog: what the owner can connect (GitHub, Supabase, or
 * any streamable-HTTP MCP server) and the rules each one is held to.
 *
 * The catalog is data the web renders from (`GET /api/connectors/remote-mcp/catalog`)
 * and the single place a connection request becomes a stored server:
 * {@link buildConnectionDraft} turns `{ provider, token, readOnly, projectRef, … }`
 * into the URL, headers and settings — so a forced setting (Supabase is always
 * read-only and always one project) cannot be skipped by the caller.
 *
 * @module services/connector/remote-mcp-catalog
 */

import { REMOTE_MCP_CONSTANTS } from '../../constants.js';
import {
  RemoteMcpValidationError,
  normalizeRemoteMcpLabel,
  validateRemoteMcpHeaders,
  validateRemoteMcpUrl,
  type RemoteMcpProvider,
  type RemoteMcpSettings,
} from './remote-mcp.service.js';
import { validateRemoteMcpCommand, type RemoteMcpCommandSpec } from './remote-mcp-command.js';

const C = REMOTE_MCP_CONSTANTS;

/** How a connection authenticates. */
export type RemoteMcpAuthMethodId = 'token' | 'oauth' | 'headers' | 'none';

/** One way to authenticate, as the catalog offers it. */
export interface RemoteMcpCatalogAuthMethod {
  id: RemoteMcpAuthMethodId;
  /** Short name. */
  label: string;
  /** What the owner does, in plain words. */
  description: string;
  /** Page where the owner creates the token. */
  tokenUrl?: string;
}

/** One input the connect form asks for. */
export interface RemoteMcpCatalogField {
  /** Key in the request body. */
  key: 'label' | 'url' | 'token' | 'projectRef' | 'readOnly' | 'headers' | 'oauthClientId' | 'oauthClientSecret' | 'command' | 'args' | 'env';
  label: string;
  type: 'text' | 'url' | 'secret' | 'boolean' | 'headers';
  required: boolean;
  help?: string;
  placeholder?: string;
  /** Default for a boolean. */
  default?: boolean;
}

/** A setting the owner cannot change. */
export interface RemoteMcpCatalogFixed {
  setting: 'url' | 'readOnly' | 'projectScope' | 'transport';
  value: string | boolean;
  /** Why it is fixed. */
  note: string;
}

/** One catalog entry. */
export interface RemoteMcpCatalogEntry {
  id: RemoteMcpProvider;
  name: string;
  /** What it lets agents do, in plain words. */
  description: string;
  /** Host agents will reach (fixed providers only). */
  host?: string;
  authMethods: RemoteMcpCatalogAuthMethod[];
  fields: RemoteMcpCatalogField[];
  fixed: RemoteMcpCatalogFixed[];
  /** Read-only behaviour: the default, and whether the owner may turn it off. */
  readOnly: { supported: boolean; default: boolean; forced: boolean; onNote?: string; offNote?: string };
  /** The identity a passing check reports. */
  identity: string;
  docsUrl?: string;
}

/** What a connect / check request may carry. */
export interface ConnectionInput {
  provider?: unknown;
  label?: unknown;
  url?: unknown;
  headers?: unknown;
  token?: unknown;
  readOnly?: unknown;
  projectRef?: unknown;
  /** Same as `label` (the name the owner gives the connection). */
  name?: unknown;
  /** Custom, command way: the program to run. */
  command?: unknown;
  /** Custom, command way: its arguments (a list, or one line). */
  args?: unknown;
  /** Custom, command way: environment variables `{ NAME: value }`. */
  env?: unknown;
}

/** A validated connection, ready to probe or store. */
export interface ConnectionDraft {
  provider: RemoteMcpProvider;
  label: string;
  /** Effective endpoint (carries the forced query / path). */
  url: string;
  /** Static, non-token headers. */
  headers?: Record<string, string>;
  settings: RemoteMcpSettings;
  /** Pasted token (sent as `Authorization: Bearer`); stored encrypted. */
  token?: string;
  /** MCP tool whose answer names the connected account. */
  identityTool?: string;
  /** A command this machine runs instead of an address (`url` is then empty). */
  command?: RemoteMcpCommandSpec;
}

const WHO_FIELD_NOTE = 'Sent as an Authorization header. Stored encrypted on this machine; agents never see it and it is not shown again.';

/** The catalog, in display order. */
export const REMOTE_MCP_CATALOG: readonly RemoteMcpCatalogEntry[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'Read code, issues and pull requests. With writes allowed, agents can also open pull requests, comment and edit issues.',
    host: 'api.githubcopilot.com',
    authMethods: [
      {
        id: 'token',
        label: 'Personal access token',
        description: 'Create a fine-grained token on GitHub (the link pre-selects read access to code, issues and pull requests), pick the repositories agents may see, and paste the token here.',
        tokenUrl: C.GITHUB_TOKEN_URL,
      },
    ],
    fields: [
      { key: 'token', label: 'GitHub token', type: 'secret', required: true, placeholder: 'github_pat_…', help: WHO_FIELD_NOTE },
      { key: 'readOnly', label: 'Read-only', type: 'boolean', required: false, default: true, help: 'On: agents can read code, issues and pull requests and change nothing.' },
      { key: 'label', label: 'Name', type: 'text', required: false, placeholder: 'GitHub' },
    ],
    fixed: [
      { setting: 'url', value: C.GITHUB_URL, note: 'GitHub\'s own hosted MCP server.' },
      { setting: 'transport', value: 'streamable-http', note: 'Agents reach it through this machine\'s proxy.' },
    ],
    readOnly: {
      supported: true,
      default: true,
      forced: false,
      onNote: 'Agents can read code, issues and pull requests and change nothing.',
      offNote: 'Agents can open pull requests, comment and edit issues, within what the token allows.',
    },
    identity: 'GitHub login',
    docsUrl: C.GITHUB_DOCS_URL,
  },
  {
    id: 'supabase',
    name: 'Supabase',
    description: 'Query one Supabase project: data, table structure, logs, migrations and docs. Read-only.',
    host: 'mcp.supabase.com',
    authMethods: [
      { id: 'oauth', label: 'Sign in', description: 'Leave the token empty: Crewly opens Supabase\'s sign-in (the link also works on a phone) and renews access on its own.' },
      { id: 'token', label: 'Personal access token', description: 'Create an access token in your Supabase account and paste it here.', tokenUrl: C.SUPABASE_TOKEN_URL },
    ],
    fields: [
      { key: 'projectRef', label: 'Project ref', type: 'text', required: true, placeholder: 'abcdefghijklmnopqrst', help: 'The id in the project\'s URL (Project Settings → General). The connection is limited to this project.' },
      { key: 'token', label: 'Access token (optional)', type: 'secret', required: false, placeholder: 'sbp_…', help: `Empty = sign in instead. ${WHO_FIELD_NOTE}` },
      { key: 'label', label: 'Name', type: 'text', required: false, placeholder: 'Supabase' },
    ],
    fixed: [
      { setting: 'url', value: C.SUPABASE_URL, note: 'Supabase\'s own hosted MCP server.' },
      { setting: 'readOnly', value: true, note: 'Always read-only: queries run as a read-only database user.' },
      { setting: 'projectScope', value: true, note: 'Always limited to one project; account-wide tools are off.' },
    ],
    readOnly: { supported: true, default: true, forced: true, onNote: 'Agents can query data and cannot change tables or delete anything.' },
    identity: 'Supabase project ref',
    docsUrl: C.SUPABASE_DOCS_URL,
  },
  {
    id: 'custom',
    name: 'Custom connection (MCP)',
    description: 'Any tool that gives you an MCP address (streamable HTTP), or one you start with a command on this computer. Paste the address and Crewly works out whether it wants a sign-in or a key; or give the command and its keys.',
    authMethods: [
      { id: 'oauth', label: 'Sign in', description: 'When the server asks for it, Crewly opens its sign-in page (the link also works on a phone).' },
      { id: 'token', label: 'Key or token', description: 'Paste the key the tool gave you; it is sent as a Bearer token.' },
      { id: 'headers', label: 'Custom headers', description: 'For a server that wants its key in a header of its own.' },
      { id: 'none', label: 'Key in the address', description: 'Some tools put the key in the address itself; nothing else is needed.' },
    ],
    fields: [
      { key: 'url', label: 'Connection address', type: 'url', required: true, placeholder: 'https://…', help: 'Look for "MCP" or "AI connection" in the tool\'s settings.' },
      { key: 'label', label: 'Name', type: 'text', required: true },
      { key: 'token', label: 'Key (optional)', type: 'secret', required: false, help: WHO_FIELD_NOTE },
      { key: 'headers', label: 'Headers (optional)', type: 'headers', required: false },
      { key: 'oauthClientId', label: 'OAuth client ID (optional)', type: 'text', required: false, help: 'Only for a server that does not register clients on its own.' },
      { key: 'oauthClientSecret', label: 'OAuth client secret (optional)', type: 'secret', required: false },
      // The other way to reach a tool: a command run on this computer (send
      // these instead of `url`). `url` stays marked required for readers
      // that only know the address way; with a `command` it is not needed.
      { key: 'command', label: 'Command', type: 'text', required: false, placeholder: 'npx', help: 'The program only (npx, uvx, python3, or a full path). It runs on this computer, never through a shell.' },
      { key: 'args', label: 'Arguments', type: 'text', required: false, placeholder: '-y @modelcontextprotocol/server-filesystem /Users/me/Documents', help: 'Everything after the program, on one line. Use quotes around a part with spaces. Keys do not go here: add them as environment variables.' },
      { key: 'env', label: 'Environment variables', type: 'headers', required: false, help: 'The tool\'s keys, as NAME and value. Stored encrypted on this computer; never shown again and never given to agents.' },
    ],
    fixed: [{ setting: 'transport', value: 'streamable-http', note: 'An address must be a streamable-HTTP server starting with https://. A command talks MCP over stdio and runs on this computer.' }],
    readOnly: { supported: false, default: false, forced: false },
    identity: 'The server\'s own name',
  },
];

/**
 * One catalog entry.
 *
 * @param id - Provider id
 * @returns The entry, or undefined
 */
export function catalogEntry(id: string): RemoteMcpCatalogEntry | undefined {
  return REMOTE_MCP_CATALOG.find((e) => e.id === id);
}

/**
 * Validate a pasted token.
 *
 * @param raw - Token input
 * @returns The trimmed token, or undefined when none was given
 * @throws RemoteMcpValidationError when it is not single-line printable text (never echoes it)
 */
export function validateRemoteMcpToken(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const token = typeof raw === 'string' ? raw.trim().replace(/^Bearer\s+/i, '') : '';
  if (!token || !C.TOKEN_PATTERN.test(token)) throw new RemoteMcpValidationError('That does not look like a token — paste only the token, with no spaces.');
  return token;
}

/**
 * Validate a Supabase project ref.
 *
 * @param raw - Input
 * @returns The ref
 * @throws RemoteMcpValidationError when missing or malformed
 */
export function validateSupabaseProjectRef(raw: unknown): string {
  const ref = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!ref) throw new RemoteMcpValidationError('Supabase needs a project ref: a connection is always limited to one project.');
  if (!C.SUPABASE_PROJECT_REF_PATTERN.test(ref)) throw new RemoteMcpValidationError('That is not a Supabase project ref (the id in the project URL, letters and digits only).');
  return ref;
}

/**
 * The Supabase endpoint for one project, read-only.
 *
 * @param projectRef - Validated project ref
 * @returns `https://mcp.supabase.com/mcp?project_ref=<ref>&read_only=true`
 */
export function supabaseUrl(projectRef: string): string {
  return `${C.SUPABASE_URL}?project_ref=${encodeURIComponent(projectRef)}&read_only=true`;
}

/**
 * GitHub's endpoint and static headers for a read-only or read-write connection.
 *
 * @param readOnly - Read-only?
 * @returns URL and headers
 */
export function githubTarget(readOnly: boolean): { url: string; headers?: Record<string, string> } {
  return readOnly ? { url: C.GITHUB_READONLY_URL, headers: { [C.GITHUB_READONLY_HEADER]: 'true' } } : { url: C.GITHUB_URL };
}

/**
 * The catalog provider that owns a host, so its rules cannot be skipped by
 * adding the same server as "custom".
 *
 * @param url - A validated URL
 * @returns `github`, `supabase`, or undefined
 */
export function providerOwningUrl(url: string): 'github' | 'supabase' | undefined {
  // `api.githubcopilot.com.` (a fully-qualified name) is the same server as
  // `api.githubcopilot.com`, so hosts are compared without trailing dots.
  const hostOf = (value: string): string => new URL(value).hostname.toLowerCase().replace(/\.+$/, '');
  let host = '';
  try {
    host = hostOf(url);
  } catch {
    return undefined;
  }
  if (host === hostOf(C.GITHUB_URL)) return 'github';
  if (host === hostOf(C.SUPABASE_URL)) return 'supabase';
  return undefined;
}

/**
 * Turn a connect / check request into a validated connection.
 *
 * - GitHub: token required; read-only unless `readOnly` is exactly `false`.
 * - Supabase: `projectRef` required; always read-only (a request to turn it
 *   off is refused, not ignored); token optional (none = sign in).
 * - Custom / Zoho: URL required; optional token and headers. A GitHub or
 *   Supabase address is refused here so their rules cannot be bypassed.
 *
 * @param input - Request body
 * @returns The draft
 * @throws RemoteMcpValidationError on anything unusable (never echoes a secret)
 */
export function buildConnectionDraft(input: ConnectionInput): ConnectionDraft {
  const provider = typeof input.provider === 'string' && C.PROVIDERS.includes(input.provider) ? (input.provider as RemoteMcpProvider) : 'custom';
  const token = validateRemoteMcpToken(input.token);
  const labelOr = (fallback: string): string => normalizeRemoteMcpLabel(typeof input.label === 'string' && input.label.trim() ? input.label : fallback);

  const hasUrl = typeof input.url === 'string' && input.url.trim().length > 0;
  const hasCommand = input.command !== undefined && input.command !== null && input.command !== '';
  if (hasCommand) {
    if (provider !== 'custom') throw new RemoteMcpValidationError('Only a custom connection can be a command.');
    if (hasUrl) throw new RemoteMcpValidationError('Give either an address or a command, not both.');
    if (token || input.headers !== undefined) throw new RemoteMcpValidationError('A command takes its keys as environment variables, not as a token or headers.');
    return { provider, label: labelOr(typeof input.name === 'string' ? input.name : ''), url: '', settings: {}, command: validateRemoteMcpCommand({ command: input.command, args: input.args, env: input.env }) };
  }
  if (input.args !== undefined || input.env !== undefined) throw new RemoteMcpValidationError('Arguments and environment variables belong to a command: give the command too.');
  if (provider === 'github') {
    if (!token) throw new RemoteMcpValidationError('GitHub needs a personal access token.');
    if (input.readOnly !== undefined && typeof input.readOnly !== 'boolean') throw new RemoteMcpValidationError('readOnly must be true or false.');
    const readOnly = input.readOnly !== false;
    return { provider, label: labelOr('GitHub'), ...githubTarget(readOnly), settings: { readOnly }, token, identityTool: C.GITHUB_IDENTITY_TOOL };
  }

  if (provider === 'supabase') {
    const projectRef = validateSupabaseProjectRef(input.projectRef);
    if (input.readOnly === false) throw new RemoteMcpValidationError('Supabase connections are always read-only.');
    return { provider, label: labelOr(`Supabase ${projectRef}`), url: supabaseUrl(projectRef), settings: { readOnly: true, projectRef }, ...(token ? { token } : {}) };
  }

  const url = validateRemoteMcpUrl(input.url);
  const owner = providerOwningUrl(url);
  if (owner) {
    throw new RemoteMcpValidationError(`That is ${owner === 'github' ? 'GitHub' : 'Supabase'}'s server — connect it from the catalog so its safety settings apply.`);
  }
  const headers = validateRemoteMcpHeaders(input.headers);
  if (token && headers && Object.keys(headers).some((h) => h.toLowerCase() === 'authorization')) {
    throw new RemoteMcpValidationError('Give either a key or an Authorization header, not both.');
  }
  return { provider, label: labelOr(typeof input.name === 'string' ? input.name : ''), url, ...(headers ? { headers } : {}), settings: {}, ...(token ? { token } : {}) };
}
