/**
 * The org chart ("canvas") for the IDE on this computer: this computer's own
 * board snapshot turned into the Cloud's `CanvasView`, the way the Cloud
 * turns the snapshots computers upload into one view. One computer, always
 * online; each agent carries its recent steps and what the owner can do.
 *
 * Stopping an agent and its terminal are offered when this computer can run
 * them itself (`canvas-local.actions`) and the agent's own row says so; when
 * it cannot, they are reported as not available (`hasTerminal` / `canStop`
 * false), never offered and failing.
 *
 * @module services/ide-local/canvas-local.view
 */

import { createHash } from 'crypto';
import type { BoardAgent, BoardSnapshot } from '../board/board.types.js';
import type { AgentCapabilities, StepEvent } from '../board/canvas/canvas.types.js';

/** Steps shown per agent in the view, as on the Cloud. */
export const CANVAS_VIEW_STEPS = 50;

/** A `messaging` line not heard of for this long is not live, as on the Cloud (ms). */
export const CANVAS_MESSAGING_LIVE_MS = 10 * 60 * 1000;

/** Which browser an agent is using. */
type BrowserKind = 'chrome' | 'headless';

/** An agent of the view (`CanvasAgent`). */
export type LocalCanvasAgent = BoardAgent & {
  steps: StepEvent[];
  capabilities: AgentCapabilities;
  browser?: { kind: BrowserKind; page?: string; sessionId?: string };
  terminalOpen: boolean;
};

/** `CanvasView`, as far as its top level goes; the rest is the snapshot's own. */
export interface LocalCanvasView {
  generatedAt: string;
  machines: Array<{ instanceId: string; machineName: string; crewlyVersion: string; supported: true; online: true; lastSeenAt: string }>;
  outcomes: Record<string, unknown>;
  teams: Array<Record<string, unknown> & { instanceId: string; machineName: string; offline: false; agents: LocalCanvasAgent[] }>;
  links?: Array<Record<string, unknown>>;
}

/** The owner's actions this computer can run for the IDE. */
export interface LocalCanvasActionsView {
  /** Whether the owner has this agent's terminal open */
  terminalIsOpen: (session: string) => boolean;
}

/**
 * Build one agent as the Cloud's canvas does from a row that says what it can do.
 *
 * @param agent - The snapshot's row
 * @param recent - Its recent steps, oldest first
 * @param actions - Stop and terminal on this computer; absent when it cannot run them
 * @returns The canvas agent
 */
export function toLocalCanvasAgent(agent: BoardAgent, recent: StepEvent[], actions?: LocalCanvasActionsView | null): LocalCanvasAgent {
  // A step still "running" under an agent that is not working is shown finished.
  const working = agent.state === 'working';
  const steps = recent.map((s) => (s.status === 'running' && !working ? { ...s, status: 'done' as const } : s));
  const row = agent.capabilities;
  let kind: BrowserKind | undefined;
  let page: string | undefined;
  if (row?.hasBrowser) {
    kind = row.browserKind ?? 'chrome';
    page = [...steps].reverse().find((s) => s.kind === 'browse')?.target ?? (agent.activity?.type === 'browsing' ? agent.activity.detail : undefined);
  }
  const capabilities: AgentCapabilities = {
    hasBrowser: kind !== undefined,
    ...(kind ? { browserKind: kind } : {}),
    ...(row?.browserSessionId ? { browserSessionId: row.browserSessionId } : {}),
    hasTerminal: !!actions && row?.hasTerminal === true,
    canMessage: row ? row.canMessage : true,
    canStop: !!actions && row?.canStop === true,
  };
  return {
    ...agent,
    steps,
    capabilities,
    ...(kind ? { browser: { kind, ...(page ? { page } : {}), ...(row?.browserSessionId ? { sessionId: row.browserSessionId } : {}) } } : {}),
    terminalOpen: actions ? actions.terminalIsOpen(agent.session) : false,
  };
}

/**
 * Build the view from this computer's snapshot.
 *
 * @param snapshot - The board snapshot this computer would upload
 * @param stepsOf - An agent's recent steps, oldest first
 * @param now - Current time (ms)
 * @param actions - Stop and terminal on this computer; absent when it cannot run them
 * @returns The view
 */
export function toLocalCanvasView(
  snapshot: BoardSnapshot,
  stepsOf: (session: string) => StepEvent[],
  now: number,
  actions?: LocalCanvasActionsView | null,
): LocalCanvasView {
  const nowIso = new Date(now).toISOString();
  const own = { instanceId: snapshot.instanceId, machineName: snapshot.machineName, offline: false as const };
  const teams = snapshot.teams
    .map((team) => ({ ...team, ...own, agents: team.agents.map((a) => toLocalCanvasAgent(a, stepsOf(a.session), actions)) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Lines: both ends named `<session>@<instanceId>`, only between agents that are shown.
  const shown = new Set<string>();
  for (const t of teams) for (const a of t.agents) shown.add(`${a.session}@${snapshot.instanceId}`);
  const qualify = (end: string): string => (end.lastIndexOf('@') > 0 ? end : `${end}@${snapshot.instanceId}`);
  const seenAt = snapshot.generatedAt;
  const links = snapshot.links
    ?.map((l) => {
      let from = qualify(l.from);
      let to = qualify(l.to);
      if (l.kind === 'same_task' && from > to) [from, to] = [to, from];
      const active = l.active && !(l.kind === 'messaging' && now - Date.parse(seenAt) > CANVAS_MESSAGING_LIVE_MS);
      return { ...l, from, to, active, seenAt };
    })
    .filter((l) => shown.has(l.from) && shown.has(l.to) && l.from !== l.to);

  const o = snapshot.outcomes;
  return {
    generatedAt: nowIso,
    machines: [
      { instanceId: snapshot.instanceId, machineName: snapshot.machineName, crewlyVersion: snapshot.crewlyVersion, supported: true, online: true, lastSeenAt: nowIso },
    ],
    outcomes: {
      doneToday: o.doneToday.map((d) => ({ ...d, ...own })),
      doneTodaySummary: o.doneTodaySummary,
      waitingOnOwner: o.waitingOnOwner.map((w) => ({ ...w, ...own })),
      stuck: o.stuck.map((s) => ({ ...s, ...own })),
      spend: o.spend,
    },
    teams,
    ...(links ? { links } : {}),
  };
}

/** `BoardView` (`GET /api/cloud/board`): the same view with the snapshot's own agent rows. */
export type LocalBoardView = Omit<LocalCanvasView, 'teams'> & {
  teams: Array<Record<string, unknown> & { instanceId: string; machineName: string; offline: false; agents: BoardAgent[] }>;
};

/**
 * Build the board (`GET /api/cloud/board`) from this computer's snapshot: what
 * the org chart shows, with each agent as the snapshot has it (no steps, no
 * owner actions).
 *
 * @param snapshot - The board snapshot this computer would upload
 * @param now - Current time (ms)
 * @returns The board
 */
export function toLocalBoardView(snapshot: BoardSnapshot, now: number): LocalBoardView {
  const view = toLocalCanvasView(snapshot, () => [], now);
  const rows = new Map<string, BoardAgent>();
  for (const t of snapshot.teams) for (const a of t.agents) rows.set(`${t.teamId}/${a.session}`, a);
  return {
    ...view,
    teams: view.teams.map((t) => ({ ...t, agents: t.agents.map((a) => rows.get(`${String(t['teamId'])}/${a.session}`) ?? a) })),
  };
}

/**
 * The view's ETag, as the Cloud computes it: the view without the times that
 * change on every read.
 *
 * @param view - The view
 * @returns A quoted ETag
 */
export function canvasEtag(view: LocalCanvasView | LocalBoardView): string {
  const { generatedAt: _generatedAt, ...rest } = view;
  const stable = {
    ...rest,
    machines: view.machines.map((m) => ({ ...m, lastSeenAt: undefined })),
    links: view.links?.map((l) => ({ ...l, seenAt: undefined })),
  };
  return `"${createHash('sha1').update(JSON.stringify(stable)).digest('hex').slice(0, 20)}"`;
}

/**
 * One agent's steps after a step the caller already has
 * (`GET /canvas/agents/:instanceId/:session/steps`).
 *
 * @param recent - The agent's recent steps, oldest first
 * @param since - Step id the caller has
 * @returns Steps and the cursor to send next time
 */
export function stepsSince(recent: StepEvent[], since?: string): { steps: StepEvent[]; cursor: string | null } {
  const at = since ? recent.findIndex((s) => s.id === since) : -1;
  const steps = at >= 0 ? recent.slice(at + 1) : recent;
  const last = steps[steps.length - 1] ?? recent[recent.length - 1];
  return { steps, cursor: last ? last.id : (since ?? null) };
}
