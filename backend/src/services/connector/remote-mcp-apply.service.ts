/**
 * "Restart to apply": which running agents do not yet have the current set
 * of connections.
 *
 * A change in Connections reaches an agent the next time it starts. Every
 * launch records what the session was handed (`delivered.json`, see
 * remote-mcp-launch.service); this compares that with what the agent's role
 * should have now:
 *
 * - `missing`  — a server the role may use that the session was not handed
 *   (connected, or opened to the role, after the agent started);
 * - `outdated` — a server it was handed at an older revision (the read-only
 *   switch moved, so the agent's tool list is stale);
 * - `extra`    — a server it was handed and may no longer use (removed, or
 *   the role was taken off). The proxy already refuses those calls, so this
 *   does not need a restart to be safe.
 *
 * Nothing here restarts anything: it only reports.
 *
 * @module services/connector/remote-mcp-apply.service
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { StorageService } from '../core/storage.service.js';
import { ORCHESTRATOR_ROLE, REMOTE_MCP_CONSTANTS } from '../../constants.js';
import { ConnectorAccessService } from './connector-access.service.js';
import { RemoteMcpService, remoteMcpConnectorId, type RemoteMcpServer } from './remote-mcp.service.js';
import { remoteMcpSessionDir, type RemoteMcpDeliveredRecord } from './remote-mcp-launch.service.js';

const C = REMOTE_MCP_CONSTANTS;

/** An agent on this machine. */
export interface RunningAgent {
  /** Its process is up (not inactive or suspended). Only running agents can be behind. */
  running: boolean;
  sessionName: string;
  /** Display name. */
  name: string;
  role: string;
  /** Configured runtime. */
  runtimeType: string;
  workingStatus?: 'idle' | 'in_progress';
  teamId?: string;
  teamName?: string;
}

/** One running agent against the current connections. */
export interface AgentApplyStatus extends RunningAgent {
  /** Its runtime receives connections at all. */
  supported: boolean;
  /** Server ids its role may use now. */
  wanted: string[];
  /** Server ids it was handed at its last start. */
  delivered: string[];
  missing: string[];
  outdated: string[];
  extra: string[];
  /** It must restart to see the current set (`missing` or `outdated` is not empty). */
  needsRestart: boolean;
  /** ISO time of the launch the record is from. */
  deliveredAt?: string;
}

/** One connection against the running agents. */
export interface ServerApplyStatus {
  id: string;
  /** Running agents whose role may use it, on a runtime that receives connections. */
  eligible: number;
  /** Of those, how many already have it at the current revision. */
  current: number;
  /** Of those, the ones that need a restart. */
  pending: Array<{ sessionName: string; name: string; role: string; runtimeType: string; workingStatus?: 'idle' | 'in_progress'; reason: 'missing' | 'outdated' }>;
  /** Of the pending ones, how many are idle right now. */
  pendingIdle: number;
  /** Running agents whose role may use it but whose runtime does not receive connections. */
  unsupported: Array<{ sessionName: string; name: string; role: string; runtimeType: string }>;
}

/** The whole report. */
export interface RemoteMcpApplyReport {
  servers: ServerApplyStatus[];
  agents: AgentApplyStatus[];
  /** Agents per role, and how many of them are running (for "who can use it"). */
  roles: Array<{ role: string; agents: number; running: number }>;
  /** Agents that need a restart, over every server. */
  needsRestart: number;
}

/** Collaborators (tests inject). */
export interface RemoteMcpApplyDeps {
  crewlyHome?: string;
  servers?: () => Promise<RemoteMcpServer[]>;
  isAllowed?: (serverId: string, role: string) => Promise<boolean>;
  agents?: () => Promise<RunningAgent[]>;
}

/**
 * Every agent in the store — team members with a session, plus the
 * orchestrator — marked running unless inactive or suspended.
 *
 * @param storage - Storage service
 * @returns Agents
 */
export async function listAgentsFromStorage(storage: Pick<StorageService, 'getTeams' | 'getOrchestratorStatus'> = StorageService.getInstance()): Promise<RunningAgent[]> {
  const down = new Set(['inactive', 'suspended']);
  const out: RunningAgent[] = [];
  const orc = await storage.getOrchestratorStatus().catch(() => null);
  if (orc && orc.sessionName) {
    out.push({ running: !down.has(orc.agentStatus), sessionName: orc.sessionName, name: 'Orchestrator', role: ORCHESTRATOR_ROLE, runtimeType: orc.runtimeType, workingStatus: orc.workingStatus });
  }
  for (const team of await storage.getTeams()) {
    for (const member of team.members ?? []) {
      if (!member.sessionName) continue;
      out.push({
        running: !down.has(member.agentStatus),
        sessionName: member.sessionName,
        name: member.name,
        role: member.role,
        runtimeType: member.runtimeType,
        workingStatus: member.workingStatus,
        teamId: team.id,
        teamName: team.name,
      });
    }
  }
  return out;
}

/**
 * What a session was handed at its last launch. Sessions started before
 * `delivered.json` existed are read from their launch files instead (Claude
 * Code's config, Codex's per-server files), at revision 1.
 *
 * @param crewlyHome - CREWLY_HOME
 * @param sessionName - Session
 * @returns The record, or null when the session was handed nothing
 */
export async function readDelivered(crewlyHome: string, sessionName: string): Promise<RemoteMcpDeliveredRecord | null> {
  const dir = remoteMcpSessionDir(crewlyHome, sessionName);
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, C.DELIVERED_FILE), 'utf8')) as Partial<RemoteMcpDeliveredRecord>;
    if (parsed && parsed.servers && typeof parsed.servers === 'object') {
      const servers: Record<string, number> = {};
      for (const [id, rev] of Object.entries(parsed.servers)) servers[id] = typeof rev === 'number' ? rev : 1;
      return {
        sessionName,
        role: typeof parsed.role === 'string' ? parsed.role : '',
        runtimeType: typeof parsed.runtimeType === 'string' ? parsed.runtimeType : '',
        at: typeof parsed.at === 'string' ? parsed.at : '',
        servers,
      };
    }
  } catch {
    /* no record: fall back to the launch files */
  }
  try {
    const claude = JSON.parse(await fs.readFile(path.join(dir, C.CLAUDE_CONFIG_FILE), 'utf8')) as { mcpServers?: Record<string, unknown> };
    const ids = Object.keys(claude.mcpServers ?? {});
    if (ids.length > 0) return { sessionName, role: '', runtimeType: 'claude-code', at: '', servers: Object.fromEntries(ids.map((id) => [id, 1])) };
  } catch {
    /* not a Claude Code session */
  }
  try {
    const ids = (await fs.readdir(dir)).map((f) => /^codex-(.+)-url\.toml$/.exec(f)?.[1]).filter((id): id is string => !!id);
    if (ids.length > 0) return { sessionName, role: '', runtimeType: 'codex-cli', at: '', servers: Object.fromEntries(ids.map((id) => [id, 1])) };
  } catch {
    /* no launch dir */
  }
  return null;
}

/**
 * Compare what each running agent should have with what it was handed.
 *
 * @param servers - Every connection
 * @param all - Agents, each with the server ids its role may use and its launch record
 * @returns The report (per-agent and per-server parts cover running agents only)
 */
export function computeApplyReport(
  servers: Array<Pick<RemoteMcpServer, 'id' | 'rev'>>,
  all: Array<{ agent: RunningAgent; allowed: string[]; delivered: RemoteMcpDeliveredRecord | null }>,
): RemoteMcpApplyReport {
  const revOf = new Map(servers.map((s) => [s.id, s.rev ?? 1]));
  const statuses: AgentApplyStatus[] = all.filter(({ agent }) => agent.running).map(({ agent, allowed, delivered }) => {
    // The runtime it actually launched on (a fallback may have moved it) decides.
    const runtimeType = delivered?.runtimeType || agent.runtimeType;
    const supported = C.DELIVERY_RUNTIMES.includes(runtimeType);
    const had = delivered?.servers ?? {};
    const wanted = allowed.filter((id) => revOf.has(id));
    const missing = supported ? wanted.filter((id) => !(id in had)) : [];
    const outdated = supported ? wanted.filter((id) => id in had && had[id] < (revOf.get(id) ?? 1)) : [];
    const extra = Object.keys(had).filter((id) => !wanted.includes(id));
    return {
      ...agent,
      runtimeType,
      supported,
      wanted,
      delivered: Object.keys(had),
      missing,
      outdated,
      extra,
      needsRestart: missing.length > 0 || outdated.length > 0,
      ...(delivered?.at ? { deliveredAt: delivered.at } : {}),
    };
  });

  const perServer: ServerApplyStatus[] = servers.map((s) => {
    const users = statuses.filter((a) => a.wanted.includes(s.id));
    const eligible = users.filter((a) => a.supported);
    const pending = eligible
      .filter((a) => a.missing.includes(s.id) || a.outdated.includes(s.id))
      .map((a) => ({
        sessionName: a.sessionName,
        name: a.name,
        role: a.role,
        runtimeType: a.runtimeType,
        ...(a.workingStatus ? { workingStatus: a.workingStatus } : {}),
        reason: (a.missing.includes(s.id) ? 'missing' : 'outdated') as 'missing' | 'outdated',
      }));
    return {
      id: s.id,
      eligible: eligible.length,
      current: eligible.length - pending.length,
      pending,
      pendingIdle: pending.filter((p) => p.workingStatus === 'idle').length,
      unsupported: users.filter((a) => !a.supported).map((a) => ({ sessionName: a.sessionName, name: a.name, role: a.role, runtimeType: a.runtimeType })),
    };
  });

  const byRole = new Map<string, { agents: number; running: number }>();
  for (const { agent } of all) {
    const entry = byRole.get(agent.role) ?? { agents: 0, running: 0 };
    entry.agents += 1;
    if (agent.running) entry.running += 1;
    byRole.set(agent.role, entry);
  }
  return {
    servers: perServer,
    agents: statuses,
    roles: [...byRole.entries()].map(([role, n]) => ({ role, ...n })).sort((a, b) => a.role.localeCompare(b.role)),
    needsRestart: statuses.filter((a) => a.needsRestart).length,
  };
}

/**
 * Build the report from the live store.
 *
 * @param deps - Overrides (tests)
 * @returns Which running agents have, or still need, each connection
 */
export async function getRemoteMcpApplyReport(deps: RemoteMcpApplyDeps = {}): Promise<RemoteMcpApplyReport> {
  const crewlyHome = deps.crewlyHome || getCrewlyHomePath();
  const servers = await (deps.servers ?? (() => RemoteMcpService.getInstance().list()))();
  const isAllowed = deps.isAllowed ?? ((serverId: string, role: string) => ConnectorAccessService.getInstance().isAllowed(remoteMcpConnectorId(serverId), role || 'unknown'));
  const agents = await (deps.agents ?? (() => listAgentsFromStorage()))();
  const all = await Promise.all(
    agents.map(async (agent) => {
      const allowed: string[] = [];
      for (const s of servers) if (await isAllowed(s.id, agent.role)) allowed.push(s.id);
      return { agent, allowed, delivered: agent.running && servers.length > 0 ? await readDelivered(crewlyHome, agent.sessionName) : null };
    }),
  );
  return computeApplyReport(servers, all);
}
