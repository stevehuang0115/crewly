import { brand, brandText } from '../../../config/brand.js';
/**
 * The inbox tools of the Crewly MCP server: what is waiting for the owner
 * (`crewly_inbox`) and answering a decision an agent asked (`crewly_answer`).
 *
 * Crewly cannot interrupt the owner's coding agent, so that agent asks: it
 * reads the inbox while work runs, tells the owner what is waiting, and
 * passes the owner's answer back.
 *
 * @module services/mcp-inbox-tools
 */

/** Limits of the inbox answer. */
export const INBOX_LIMITS = {
  /** Open runs looked at in one call. */
  MAX_RUNS: 8,
  /** A closed run is still listed for this long. */
  CLOSED_RUN_WINDOW_MS: 24 * 60 * 60 * 1000,
  /** Characters of each part of a decision's context that are returned. */
  CONTEXT_CHARS: 1200,
} as const;

/** Run states the owner has to know about. */
const RUN_STATES_TO_REPORT = new Set(['waiting-owner', 'stuck', 'time-up', 'done', 'cancelled']);

/** Result of one tool call: data for the caller, or an error message. */
export type InboxToolOutcome = { ok: true; data: unknown } | { ok: false; error: string };

/** What the tools need from the MCP server. */
export interface InboxToolDeps {
  /** Calls the local backend (`/api/...`). Throws when it cannot be reached. */
  fetch(apiPath: string, init?: RequestInit): Promise<Response>;
  /** The owner's API token on this machine, or null when there is none. */
  ownerToken?(): string | null;
  /** The Crewly agent session this process runs inside, if any. */
  agentSession?(): string | undefined;
  now?(): number;
}

interface DecisionOption {
  key: string;
  label: string;
  detail?: string;
}

interface DecisionData {
  id: string;
  status: string;
  question: string;
  options?: DecisionOption[];
  defaultKey?: string;
  deadline?: string;
  sensitive?: string;
  /** `{ runtimeChanges?, link?, checked?, ownerLastSaid? }` */
  context?: Record<string, unknown>;
  asker?: string;
  requestedBy?: string;
  teamId?: string;
  createdAt?: string;
  chosen?: { key?: string; label?: string };
}

interface RunData {
  runId: string;
  workflowId: string;
  workflowName?: string;
  teamId: string;
  teamName?: string;
  startedAt: string;
  closedAt?: string;
}

interface TeamData {
  id: string;
  name: string;
  members?: Array<{ name: string; sessionName?: string; loginRequired?: unknown; usageLimited?: unknown }>;
}

/** One thing waiting for the owner. */
export interface InboxDecision {
  decisionId: string;
  question: string;
  options: DecisionOption[];
  /** What happens when nobody answers by the deadline. */
  defaultOption?: string;
  deadline?: string;
  askedBy: string;
  team?: string;
  askedAt?: string;
  sensitive?: string;
  /** What the asker said changes if the owner agrees. */
  whatChanges?: string;
  /** Where the asker looked before asking. */
  checkedFirst?: string;
  link?: string;
}

/** A run in a state the owner should hear about. */
export interface InboxRun {
  runId: string;
  workflow: string;
  team?: string;
  state: string;
  lastActivityAt?: string;
}

/** The inbox. */
export interface Inbox {
  decisions: InboxDecision[];
  /** Decisions the owner put aside ("remind me later"). */
  parkedDecisions: number;
  runs: InboxRun[];
  /** Agents that cannot work until the owner signs in, or whose login ran out of usage. */
  agentsBlocked: Array<{ agent: string; team: string; why: string }>;
}

/** A short stable description of an inbox, to tell when it changed. */
export function inboxFingerprint(inbox: Inbox): string {
  return [
    ...inbox.decisions.map((d) => `d:${d.decisionId}`),
    ...inbox.runs.map((r) => `r:${r.runId}:${r.state}`),
    ...inbox.agentsBlocked.map((a) => `a:${a.team}/${a.agent}:${a.why}`),
  ]
    .sort()
    .join('|');
}

/** The parts of a decision's context worth showing, each capped in length. */
function contextOf(context: unknown): Pick<InboxDecision, 'whatChanges' | 'checkedFirst' | 'link'> {
  if (!context || typeof context !== 'object') return {};
  const c = context as Record<string, unknown>;
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, INBOX_LIMITS.CONTEXT_CHARS) : undefined);
  return {
    ...(text(c.runtimeChanges) ? { whatChanges: text(c.runtimeChanges) } : {}),
    ...(text(c.checked) ? { checkedFirst: text(c.checked) } : {}),
    ...(text(c.link) ? { link: text(c.link) } : {}),
  };
}

async function getData<T>(fetchApi: InboxToolDeps['fetch'], apiPath: string): Promise<T | null> {
  const response = await fetchApi(apiPath);
  const body = (await response.json().catch(() => ({}))) as { success?: boolean; data?: T };
  if (!response.ok || body.success === false) return null;
  // Some endpoints answer with the bare value.
  return (body.data ?? (body as unknown as T)) as T;
}

/**
 * Reads what is waiting for the owner from the local backend.
 *
 * @param fetchApi - Calls the local backend
 * @param filter - Only one run (its team's decisions and that run) or one team
 * @param now - Current time (ms)
 * @returns The inbox
 * @throws When the backend cannot be reached
 */
export async function readInbox(fetchApi: InboxToolDeps['fetch'], filter: { runId?: string; teamId?: string } = {}, now: number = Date.now()): Promise<Inbox> {
  const [decisionsRaw, runsRaw, teamsRaw] = await Promise.all([
    getData<DecisionData[]>(fetchApi, '/api/decisions'),
    getData<RunData[]>(fetchApi, '/api/workflows/runs'),
    getData<TeamData[]>(fetchApi, '/api/teams'),
  ]);
  const teams = Array.isArray(teamsRaw) ? teamsRaw : [];
  const allRuns = Array.isArray(runsRaw) ? runsRaw : [];
  const run = filter.runId ? allRuns.find((r) => r.runId === filter.runId) : undefined;
  const teamId = filter.teamId ?? run?.teamId;

  const teamName = (id?: string): string | undefined => teams.find((t) => t.id === id)?.name;
  const agentName = (session?: string): string => {
    for (const team of teams) {
      const member = (team.members ?? []).find((m) => m.sessionName === session);
      if (member) return member.name;
    }
    return session ?? 'an agent';
  };

  const all = (Array.isArray(decisionsRaw) ? decisionsRaw : []).filter((d) => !teamId || d.teamId === teamId);
  const decisions: InboxDecision[] = all
    .filter((d) => d.status === 'open')
    .map((d) => {
      const fallback = (d.options ?? []).find((o) => o.key === d.defaultKey);
      return {
        decisionId: d.id,
        question: d.question,
        options: (d.options ?? []).map((o) => ({ key: o.key, label: o.label, ...(o.detail ? { detail: o.detail } : {}) })),
        ...(fallback ? { defaultOption: `${fallback.key} (${fallback.label})` } : {}),
        ...(d.deadline ? { deadline: d.deadline } : {}),
        askedBy: agentName(d.asker ?? d.requestedBy),
        ...(teamName(d.teamId) ? { team: teamName(d.teamId) } : {}),
        ...(d.createdAt ? { askedAt: d.createdAt } : {}),
        ...(d.sensitive ? { sensitive: d.sensitive } : {}),
        ...contextOf(d.context),
      };
    });

  const wanted = allRuns
    .filter((r) => (filter.runId ? r.runId === filter.runId : !teamId || r.teamId === teamId))
    .filter((r) => !r.closedAt || now - new Date(r.closedAt).getTime() < INBOX_LIMITS.CLOSED_RUN_WINDOW_MS)
    .slice(0, INBOX_LIMITS.MAX_RUNS);
  const runs: InboxRun[] = [];
  for (const r of wanted) {
    const view = await getData<{ state?: string; lastActivityAt?: string }>(fetchApi, `/api/workflows/runs/${encodeURIComponent(r.runId)}`).catch(() => null);
    const state = view?.state ?? 'unknown';
    if (!RUN_STATES_TO_REPORT.has(state)) continue;
    runs.push({
      runId: r.runId,
      workflow: r.workflowName ?? r.workflowId,
      ...(r.teamName ? { team: r.teamName } : {}),
      state,
      ...(view?.lastActivityAt ? { lastActivityAt: view.lastActivityAt } : {}),
    });
  }

  const agentsBlocked: Inbox['agentsBlocked'] = [];
  for (const team of teams.filter((t) => !teamId || t.id === teamId)) {
    for (const member of team.members ?? []) {
      if (member.loginRequired) agentsBlocked.push({ agent: member.name, team: team.name, why: 'needs a sign-in' });
      else if (member.usageLimited) agentsBlocked.push({ agent: member.name, team: team.name, why: 'its login is out of usage' });
    }
  }

  return { decisions, parkedDecisions: all.filter((d) => d.status === 'parked').length, runs, agentsBlocked };
}

/**
 * The inbox tools.
 *
 * @example
 * const tools = new McpInboxTools({ fetch: (p, init) => fetch(`http://localhost:8787${p}`, init), ownerToken: () => token });
 * await tools.inbox({});
 * await tools.answer({ decisionId: 'D-12', option: 'a' });
 */
export class McpInboxTools {
  constructor(private readonly deps: InboxToolDeps) {}

  /**
   * crewly_inbox: decisions agents are waiting on, runs that finished or are
   * stuck, and agents that cannot work.
   *
   * @param args - { runId?, teamId? }
   * @returns The inbox and what to do with it
   */
  async inbox(args: Record<string, unknown>): Promise<InboxToolOutcome> {
    const runId = typeof args.runId === 'string' && args.runId.trim() ? args.runId.trim() : undefined;
    const teamId = typeof args.teamId === 'string' && args.teamId.trim() ? args.teamId.trim() : undefined;
    const inbox = await readInbox(this.deps.fetch, { ...(runId ? { runId } : {}), ...(teamId ? { teamId } : {}) }, (this.deps.now ?? Date.now)());
    const nothing = inbox.decisions.length === 0 && inbox.runs.length === 0 && inbox.agentsBlocked.length === 0;
    return {
      ok: true,
      data: {
        ...inbox,
        next: nothing
          ? 'Nothing is waiting for the owner.'
          : inbox.decisions.length > 0
            ? 'Put each decision to the owner in their words, with its options. Pass their choice on with crewly_answer. Never choose for them.'
            : 'Tell the owner what finished, what is stuck and which agent cannot work.',
      },
    };
  }

  /**
   * crewly_answer: pass the owner's choice on a decision to the agent that asked.
   *
   * Refused inside a Crewly agent session: agents do not answer decisions.
   *
   * @param args - { decisionId, option } — `option` is a key or a label
   * @returns The decision as it now stands
   */
  async answer(args: Record<string, unknown>): Promise<InboxToolOutcome> {
    const decisionId = typeof args.decisionId === 'string' ? args.decisionId.trim() : '';
    const option = typeof args.option === 'string' ? args.option.trim() : '';
    if (!decisionId) return { ok: false, error: 'decisionId is required (from crewly_inbox)' };
    if (!option) return { ok: false, error: 'option is required: the key of the option the owner chose' };
    if (this.deps.agentSession?.()) return { ok: false, error: brandText('Only the owner answers decisions. This session is a Crewly agent; it asks with ask-owner and waits.') };
    const token = this.deps.ownerToken?.() ?? null;
    if (!token) return { ok: false, error: 'There is no owner API token on this machine yet. Run `crewly token` once, then try again.' };

    const response = await this.deps.fetch(`/api/decisions/${encodeURIComponent(decisionId)}/choose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ option }),
    });
    const body = (await response.json().catch(() => ({}))) as { success?: boolean; data?: DecisionData; error?: string; message?: string } & Partial<DecisionData>;
    if (response.status === 401) {
      return { ok: false, error: brand`Could not answer ${decisionId}: the backend did not accept this machine's owner token. Check it with \`crewly token\`, or answer in the Crewly dashboard.` };
    }
    if (response.status === 403) {
      return { ok: false, error: `Could not answer ${decisionId}: ${body.error ?? 'only the owner answers decisions'}` };
    }
    if (!response.ok || body.success === false) {
      return { ok: false, error: `Could not answer ${decisionId}: ${body.error ?? body.message ?? `HTTP ${response.status}`}` };
    }
    const decision = body.data ?? (body as DecisionData);
    const chosen = (decision.options ?? []).find((o) => o.key === option || o.label.toLowerCase() === option.toLowerCase());
    return {
      ok: true,
      data: {
        decisionId,
        status: decision.status,
        chosen: chosen ? `${chosen.key} (${chosen.label})` : option,
        note: 'The agent that asked has been told and goes on from there.',
      },
    };
  }
}
