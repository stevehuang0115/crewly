/**
 * What Crewly Cloud says about connections shared by all of the owner's
 * computers, and what computers say to each other when one uses a tool
 * installed on another. No secret is in any of these except
 * {@link SharedCredential}, which is only ever held in memory.
 *
 * @module services/connector/shared-connections.contract
 */

import type { RemoteMcpIdentity, RemoteMcpLastCheck, RemoteMcpProvider, RemoteMcpSettings } from './remote-mcp.service.js';

/** Which computers may use a connection. */
export type SharedMachines = { mode: 'all' } | { mode: 'some'; instanceIds: string[] };

/** One shared connection, as Cloud lists it. */
export interface SharedConnection {
  id: string;
  label: string;
  provider: RemoteMcpProvider;
  /** `remote`: a tool with an address. `local`: a command installed on one computer. */
  kind: 'remote' | 'local';
  host: string;
  machines: SharedMachines;
  /** null = every agent. */
  roles: string[] | null;
  settings?: RemoteMcpSettings;
  signIn?: { mode: 'oauth' | 'token' | 'none'; status: 'ok' | 'needs_auth'; authorizationServer?: string; error?: string };
  /** `local`: the computer it is installed on. */
  hostInstanceId?: string;
  /** `local`: other computers may use it. */
  relay?: boolean;
  identity?: RemoteMcpIdentity;
  lastCheck?: RemoteMcpLastCheck;
  rev: number;
  createdAt: string;
  updatedAt?: string;
}

/** How to call a shared remote connection right now. */
export interface SharedCredential {
  url: string;
  headers: Record<string, string>;
  bearer?: string;
  /** Epoch ms after which `bearer` stops working. */
  expiresAt?: number;
  rev?: number;
}

/** A tool call on its way to the computer that has the tool (signed by Cloud). */
export interface ConnectionCallData {
  v: 1;
  callId: string;
  connectionId: string;
  fromInstanceId: string;
  fromDeviceName?: string;
  session: string;
  role: string;
  messages: unknown[];
  batch: boolean;
}

/** Its answer, sent straight back over the relay. */
export interface ConnectionResultData {
  v: 1;
  callId: string;
  /** 200 with a body, 202 without, or a failure. */
  status: number;
  body?: unknown;
  /** The body as base64 of gzipped JSON, when it is large. */
  gz?: string;
  error?: string;
}

const PROVIDERS: readonly string[] = ['zoho', 'github', 'supabase', 'custom'];
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max = 200): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);

/**
 * Read one connection of Cloud's list; anything malformed is dropped rather
 * than half used.
 *
 * @param raw - One entry
 * @returns The connection, or null
 */
export function parseSharedConnection(raw: unknown): SharedConnection | null {
  if (!isRecord(raw)) return null;
  const id = text(raw.id, 48);
  const label = text(raw.label);
  if (!id || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(id) || !label || (raw.kind !== 'remote' && raw.kind !== 'local')) return null;
  const hostInstanceId = text(raw.hostInstanceId);
  if (raw.kind === 'local' && !hostInstanceId) return null;
  const machines = raw.machines;
  return {
    id,
    label,
    provider: PROVIDERS.includes(String(raw.provider)) ? (raw.provider as RemoteMcpProvider) : 'custom',
    kind: raw.kind,
    host: text(raw.host, 253) ?? '',
    machines: isRecord(machines) && machines.mode === 'some' && Array.isArray(machines.instanceIds) ? { mode: 'some', instanceIds: machines.instanceIds.filter((i): i is string => typeof i === 'string') } : { mode: 'all' },
    roles: Array.isArray(raw.roles) ? raw.roles.filter((r): r is string => typeof r === 'string') : null,
    ...(isRecord(raw.settings) ? { settings: raw.settings as RemoteMcpSettings } : {}),
    ...(isRecord(raw.signIn) ? { signIn: raw.signIn as unknown as SharedConnection['signIn'] } : {}),
    ...(hostInstanceId ? { hostInstanceId } : {}),
    ...(typeof raw.relay === 'boolean' ? { relay: raw.relay } : {}),
    ...(isRecord(raw.identity) ? { identity: raw.identity as unknown as RemoteMcpIdentity } : {}),
    ...(isRecord(raw.lastCheck) ? { lastCheck: raw.lastCheck as unknown as RemoteMcpLastCheck } : {}),
    rev: typeof raw.rev === 'number' && Number.isFinite(raw.rev) ? raw.rev : 1,
    createdAt: text(raw.createdAt) ?? '',
    ...(text(raw.updatedAt) ? { updatedAt: raw.updatedAt as string } : {}),
  };
}

/**
 * Read a call pushed by Cloud.
 *
 * @param raw - The signed data
 * @returns The call, or null when it is not one
 */
export function parseConnectionCall(raw: unknown): ConnectionCallData | null {
  if (!isRecord(raw) || raw.v !== 1) return null;
  const callId = text(raw.callId, 64);
  const connectionId = text(raw.connectionId, 48);
  const fromInstanceId = text(raw.fromInstanceId, 128);
  const session = text(raw.session, 200);
  if (!callId || !/^[0-9a-f]{32,64}$/.test(callId) || !connectionId || !fromInstanceId || !session || !Array.isArray(raw.messages) || raw.messages.length === 0) return null;
  return { v: 1, callId, connectionId, fromInstanceId, session, role: text(raw.role) ?? 'unknown', messages: raw.messages, batch: raw.batch === true, ...(text(raw.fromDeviceName) ? { fromDeviceName: raw.fromDeviceName as string } : {}) };
}
