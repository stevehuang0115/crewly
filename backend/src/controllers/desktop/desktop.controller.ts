/**
 * Desktop control over HTTP.
 *
 * Phase 6 of docs/research/computer-use-capability-assessment.md. Until now
 * desktop control was reachable only by a process on the machine itself: an
 * agent in a shell, running the skill. Nothing at the portal, on the phone,
 * or on another Mac could see or touch it, so "check what that machine is
 * doing" meant walking over to it.
 *
 * This is the same shape `/api/browser/*` already has, deliberately. It does
 * not invent a transport: the REST-over-relay path the mobile app uses
 * carries these routes once they are allowlisted, so the portal and the phone
 * reach a machine's desktop through machinery that already exists and is
 * already authenticated.
 *
 * Every route shells out to the computer-use skill. That keeps the safety
 * rails — permissions, stop switch, pause, desktop lock, destructive-key and
 * password-field refusals, the banner, the audit log — in one place. A second
 * implementation behind an HTTP route would be a second thing to keep in
 * step, and it would be the one reachable from the internet.
 *
 * @module controllers/desktop/desktop.controller
 */

import { resolveScriptShell } from '../../utils/agent-shell.utils.js';
import { spawn } from 'child_process';
import * as path from 'path';
import type { Request, Response } from 'express';
import { LoggerService, type ComponentLogger } from '../../services/core/logger.service.js';
import { DesktopRemoteService, type DesktopRemoteInput } from '../../services/desktop/desktop-remote.service.js';
import { callerAgentSession, isOwnerCaller, rejectNonOwner } from '../../middleware/caller-identity.middleware.js';
import { getDesktopApprovals, issueOwnerPass, takeOwnerPass } from '../../services/desktop/desktop-approval.service.js';
import { isLoopbackRequest } from '../../middleware/api-token.middleware.js';
import { DesktopPermissionsService, getDesktopPermissions, isDesktopPermission } from '../../services/desktop/desktop-permissions.service.js';

let logger: ComponentLogger | null = null;
function log(): ComponentLogger {
  logger ??= LoggerService.getInstance().createComponentLogger('DesktopController');
  return logger;
}

/** How long one desktop action may take. */
const TIMEOUT_MS = 60_000;

/**
 * Actions this route will run.
 *
 * An allowlist rather than a pass-through: these routes are reachable from
 * the relay, so the set of things the internet can ask a Mac to do should be
 * written down in one visible place rather than inferred from whatever the
 * skill happens to support today.
 *
 * `read` actions are safe to expose broadly. `act` actions move the mouse and
 * keyboard, so they are gated separately below.
 */
export const DESKTOP_READ_ACTIONS = new Set([
  'check-permissions', 'displays', 'screenshot', 'snapshot', 'resolve', 'ocr', 'list-apps', 'find', 'wait-for',
]);

export const DESKTOP_ACT_ACTIONS = new Set([
  'click', 'move', 'scroll', 'drag', 'type', 'key', 'focus', 'open-url', 'click-text', 'click-ref', 'fill-ref',
]);

/** Where the skill lives. */
function skillPath(): string {
  const installDir = process.env['CREWLY_INSTALL_DIR'] ?? process.cwd();
  return path.join(installDir, 'config', 'skills', 'agent', 'computer-use', 'execute.sh');
}

/**
 * Run the skill and return whatever JSON it printed.
 *
 * The skill's own refusals are passed through untouched: they already name
 * the reason and what to do about it, and rewording them at this layer would
 * blur the one thing a caller needs.
 *
 * @param input - Skill payload
 * @param agentSession - Who is asking, for the audit log and the banner
 * @param opts - `byOwner`: the owner is acting (owner-only routes), so an irreversible action is not held
 * @returns The parsed reply and the HTTP status to send it with
 */
export async function runDesktopAction(
  input: Record<string, unknown>,
  agentSession?: string,
  opts: { byOwner?: boolean } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const script = skillPath();
  const raw = await new Promise<string>((resolve) => {
    const child = spawn(resolveScriptShell(), [script, JSON.stringify(input)], {
      env: {
        ...process.env,
        ...(agentSession ? { CREWLY_SESSION_NAME: agentSession } : {}),
        // The owner's own action: a one-time pass, so the skill does not ask
        // the owner to approve what the owner is doing.
        ...(opts.byOwner ? { CREWLY_DESKTOP_OWNER_PASS: issueOwnerPass() } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(JSON.stringify({ success: false, reason: 'timeout', message: `No answer within ${TIMEOUT_MS / 1000}s.` }));
    }, TIMEOUT_MS);
    child.stdout.on('data', (c) => { out += String(c); });
    child.stderr.on('data', (c) => { err += String(c); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve(JSON.stringify({ success: false, reason: 'skill_unavailable', message: e.message, script }));
    });
    child.on('close', () => { clearTimeout(timer); resolve(out || err); });
  });

  const body = parseSkillJson(raw);
  // A refusal is a 409: the request was well formed and the machine simply
  // will not do it right now (locked, paused, another agent holds it). That
  // is a different thing from a bad request, and a caller retries it.
  const refused = body['success'] === false;
  const status = refused ? (body['reason'] === 'permission_required' ? 503 : 409) : 200;
  return { status, body };
}

/**
 * Parse the skill's output, which is one JSON object possibly preceded by a
 * shell warning.
 *
 * @param raw - Captured stdout/stderr
 * @returns The object, or a described failure
 */
export function parseSkillJson(raw: string): Record<string, unknown> {
  const text = (raw ?? '').trim();
  // Last JSON line first. The shared skill runner prints a warning line when
  // CREWLY_SESSION_NAME is unset, and parsing from the first `{` swallowed
  // that warning plus the real answer into one unparsable string — which
  // would have made every call from an unnamed caller fail.
  const lines = text.split('\n').filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith('{')) continue;
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      // Not it — keep looking backwards.
    }
  }
  // jq pretty-prints by default, so the object may span every line.
  const start = text.indexOf('{');
  if (start >= 0) {
    try {
      return JSON.parse(text.slice(start)) as Record<string, unknown>;
    } catch {
      // Fall through to the described failure.
    }
  }
  return { success: false, reason: 'unparsable', message: text.slice(0, 300) || 'The skill produced no output.' };
}

/**
 * Decide whether an action may run, and say why not.
 *
 * @param action - Requested action
 * @param allowActing - Whether mouse/keyboard actions are permitted here
 * @returns null when allowed, otherwise the refusal body
 */
export function checkAction(action: string, allowActing: boolean): Record<string, unknown> | null {
  if (!action) return { success: false, reason: 'validation', message: 'action is required' };
  if (DESKTOP_READ_ACTIONS.has(action)) return null;
  if (DESKTOP_ACT_ACTIONS.has(action)) {
    return allowActing
      ? null
      : {
          success: false,
          reason: 'read_only',
          message:
            `"${action}" moves the mouse or keyboard, which this caller may not do. ` +
            'Reading the screen is allowed.',
        };
  }
  return {
    success: false,
    reason: 'unknown_action',
    message: `No desktop action called "${action}".`,
    actions: [...DESKTOP_READ_ACTIONS, ...DESKTOP_ACT_ACTIONS].sort(),
  };
}

/** Who is asking. */
function agentOf(req: Request): string | undefined {
  const header = req.get('X-Agent-Session');
  const body = (req.body ?? {}) as { agentSession?: unknown };
  const raw = header || (typeof body.agentSession === 'string' ? body.agentSession : '');
  return raw.trim() || undefined;
}

/**
 * POST /api/desktop/act — run one desktop action.
 *
 * @param req - Body is the skill payload, `{ action, … }`
 * @param res - The skill's own JSON
 */
export async function desktopAct(req: Request, res: Response): Promise<void> {
  const input = (req.body ?? {}) as Record<string, unknown>;
  const action = typeof input['action'] === 'string' ? input['action'] : '';
  const refusal = checkAction(action, true);
  if (refusal) {
    res.status(refusal['reason'] === 'validation' ? 400 : 403).json(refusal);
    return;
  }
  const agent = agentOf(req);
  log().info('Desktop action requested', { action, agent });
  const { status, body } = await runDesktopAction(input, agent, { byOwner: isOwnerCaller(req) });
  res.status(status).json(body);
}

/** A string field of a request body. */
function field(body: Record<string, unknown>, name: string): string {
  const v = body[name];
  return typeof v === 'string' ? v : '';
}

/**
 * POST /api/desktop/confirmations/check — the computer-use skill asks whether
 * an irreversible action (send, delete, pay…) may run.
 *
 * The answer is `allowed` only when the owner approved this agent's same
 * action and the approval has not been used, or when the call carries a pass
 * issued to the owner's own action. Nothing in the request can approve it.
 *
 * @param req - Body `{ action, target, where?, matched, fingerprint, ownerPass? }`
 * @param res - `{ data: { state, id?, message } }`
 */
export async function desktopConfirmationCheck(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (takeOwnerPass(field(body, 'ownerPass'))) {
    res.json({ success: true, data: { state: 'allowed', message: "The owner's own action." } });
    return;
  }
  const target = field(body, 'target');
  const fingerprint = field(body, 'fingerprint');
  if (!target || !fingerprint) {
    res.status(400).json({ success: false, reason: 'validation', message: 'target and fingerprint are required' });
    return;
  }
  const agentSession = callerAgentSession(req);
  const approvals = getDesktopApprovals();
  if (!agentSession || !approvals) {
    res.json({
      success: true,
      data: {
        state: 'unavailable',
        message: agentSession
          ? 'The owner cannot be asked right now.'
          : 'This call is not from a known agent, so there is nobody to ask the owner for.',
      },
    });
    return;
  }
  const result = await approvals.check({
    agentSession,
    action: field(body, 'action'),
    target,
    where: field(body, 'where'),
    matched: field(body, 'matched'),
    fingerprint,
  });
  res.json({ success: true, data: result });
}

/**
 * POST /api/desktop/look — the reading half, for callers that may watch but
 * not touch (the portal showing what a machine is doing, say).
 *
 * @param req - Body is the skill payload
 * @param res - The skill's own JSON
 */
export async function desktopLook(req: Request, res: Response): Promise<void> {
  const input = (req.body ?? {}) as Record<string, unknown>;
  const action = typeof input['action'] === 'string' ? input['action'] : '';
  const refusal = checkAction(action, false);
  if (refusal) {
    res.status(refusal['reason'] === 'validation' ? 400 : 403).json(refusal);
    return;
  }
  const { status, body } = await runDesktopAction(input, agentOf(req));
  res.status(status).json(body);
}

/**
 * GET /api/desktop/status — is desktop control usable, and is anyone using it.
 *
 * The one call the portal needs to show a machine's state, and the one that
 * must work even when everything else is refused.
 *
 * @param _req - Unused
 * @param res - Permissions, presence, and whether it is paused or stopped
 */
export async function desktopStatus(_req: Request, res: Response): Promise<void> {
  const permissions = await runDesktopAction({ action: 'check-permissions' });
  const presence = await readPresence();
  res.json({
    success: true,
    data: {
      permissions: permissions.body,
      ...presence,
    },
  });
}

/**
 * POST /api/desktop/stop — halt everything, from anywhere.
 *
 * The remote twin of the ⌃⌥⌘. hotkey, so an owner who is not at the machine
 * can still take the mouse back. Deliberately not gated behind the acting
 * allowlist: stopping is always allowed.
 *
 * @param req - Body `{ resume: true }` to lift it instead
 * @param res - The new state
 */
export async function desktopStop(req: Request, res: Response): Promise<void> {
  const { promises: fs } = await import('fs');
  const home = process.env['CREWLY_HOME'] ?? path.join(process.env['HOME'] ?? '.', '.crewly');
  const stopFile = path.join(home, 'desktop.stop');
  const resume = ((req.body ?? {}) as { resume?: unknown }).resume === true;
  try {
    if (resume) {
      await fs.unlink(stopFile).catch(() => undefined);
    } else {
      await fs.mkdir(home, { recursive: true });
      await fs.writeFile(stopFile, 'remote\n');
    }
    log().info(resume ? 'Desktop control resumed remotely' : 'Desktop control stopped remotely');
    res.json({ success: true, data: { stopped: !resume } });
  } catch (err) {
    res.status(500).json({ success: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** What the banner is showing, if anything. */
async function readPresence(): Promise<Record<string, unknown>> {
  const { promises: fs } = await import('fs');
  const home = process.env['CREWLY_HOME'] ?? path.join(process.env['HOME'] ?? '.', '.crewly');
  const exists = async (name: string) =>
    fs.access(path.join(home, name)).then(() => true).catch(() => false);
  let presence: Record<string, unknown> | null = null;
  try {
    presence = JSON.parse(await fs.readFile(path.join(home, 'desktop-presence.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    presence = null;
  }
  return {
    busy: presence !== null,
    ...(presence ? { agent: presence['agent'], goal: presence['goal'] } : {}),
    paused: await exists('desktop.pause'),
    stopped: await exists('desktop.stop'),
  };
}

/** The remote desktop service, wired to this controller's skill runner. */
function remote(): DesktopRemoteService {
  // The remote service is the owner's own hands (its routes are owner-only).
  return DesktopRemoteService.getInstance((input, agentSession) => runDesktopAction(input, agentSession, { byOwner: true }));
}

/** 403 for an agent on the owner's remote-desktop controls (#999). */
const OWNER_ONLY_DESKTOP_REMOTE = Object.freeze({
  success: false,
  reason: 'owner_only',
  message: 'Only the owner can use or switch remote desktop control. Agents use the desktop skill.',
});

/**
 * Whether a request came from this machine itself.
 *
 * @param req - Request
 * @returns True for a loopback caller
 */
export function isLocalRequest(req: Request): boolean {
  // Anything forwarded (a proxy, the relay adapter) is not "at the machine".
  return isLoopbackRequest(req);
}

/**
 * GET /api/desktop/remote — is remote control allowed on this machine.
 *
 * @param _req - Unused
 * @param res - `{ enabled }`
 */
export async function desktopRemoteGet(_req: Request, res: Response): Promise<void> {
  res.json({ success: true, data: { enabled: await remote().isEnabled() } });
}

/**
 * PUT /api/desktop/remote — allow or forbid remote control.
 *
 * Only from the machine itself: someone at the Mac says yes before its
 * screen can be watched and its mouse moved from the internet. This route is
 * not on the relay allowlist either; the loopback check is the second lock.
 *
 * @param req - Body `{ enabled: boolean }`
 * @param res - `{ enabled }`
 */
export async function desktopRemoteSet(req: Request, res: Response): Promise<void> {
  // Owner only (#999): an agent is on loopback too, so "local" alone let any
  // agent switch remote control on.
  if (rejectNonOwner(req, res, OWNER_ONLY_DESKTOP_REMOTE)) return;
  if (!isLocalRequest(req)) {
    res.status(403).json({ success: false, reason: 'local_only', message: 'Remote control can only be switched on at the machine itself.' });
    return;
  }
  const enabled = ((req.body ?? {}) as { enabled?: unknown }).enabled === true;
  await remote().setEnabled(enabled);
  res.json({ success: true, data: { enabled } });
}

/**
 * POST /api/desktop/remote/frame — the owner's live view.
 *
 * @param req - Body `{ maxWidth? }`
 * @param res - `{ data: { base64, mimeType, width, height, capturedAt } }`, or a refusal
 */
export async function desktopRemoteFrame(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, OWNER_ONLY_DESKTOP_REMOTE)) return;
  const maxWidth = Number(((req.body ?? {}) as { maxWidth?: unknown }).maxWidth) || undefined;
  const frame = await remote().frame(maxWidth);
  if ('success' in frame && frame.success === false) {
    res.status(frame.reason === 'remote_disabled' ? 403 : 409).json(frame);
    return;
  }
  res.json({ success: true, data: frame });
}

/**
 * POST /api/desktop/remote/input — the owner's click, typing, key or scroll.
 *
 * @param req - Body: a {@link DesktopRemoteInput}
 * @param res - The skill's answer, or a refusal
 */
export async function desktopRemoteInput(req: Request, res: Response): Promise<void> {
  // The owner's own hands; agents act through /desktop/act and its guardrails.
  if (rejectNonOwner(req, res, OWNER_ONLY_DESKTOP_REMOTE)) return;
  const result = await remote().input((req.body ?? {}) as DesktopRemoteInput);
  if (result['success'] === false) {
    const reason = String(result['reason'] ?? '');
    res.status(reason === 'remote_disabled' ? 403 : reason === 'validation' ? 400 : 409).json(result);
    return;
  }
  res.json({ success: true, data: result });
}

/** 403 for an agent on the owner's computer-control setup. */
const OWNER_ONLY_DESKTOP_SETUP = Object.freeze({
  success: false,
  reason: 'owner_only',
  message: 'Only the owner can set up computer control.',
});

/**
 * The setup service. Startup wires the full one (owner notices, agent
 * messages); before that, or if that wiring failed, the page still works with
 * one that only reads the switches and runs the test.
 *
 * @returns The service
 */
function permissionsService(): DesktopPermissionsService {
  const wired = getDesktopPermissions();
  if (wired) return wired;
  const home = process.env['CREWLY_HOME'] ?? path.join(process.env['HOME'] ?? '.', '.crewly');
  const fallback = new DesktopPermissionsService({ runSkill: (input) => runDesktopAction(input), crewlyHome: home });
  DesktopPermissionsService.setInstance(fallback);
  return fallback;
}

/**
 * GET /api/desktop/permissions — the two macOS switches, the app to switch
 * on, and the agents waiting on one.
 *
 * @param req - Owner only
 * @param res - `{ data: DesktopPermissionStatus }`
 */
export async function desktopPermissionsGet(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, OWNER_ONLY_DESKTOP_SETUP)) return;
  const svc = permissionsService();
  res.json({ success: true, data: await svc.status() });
}

/**
 * POST /api/desktop/permissions/open — open System Settings on a switch's
 * page. Only from the machine itself: it opens a window on this Mac.
 *
 * @param req - Body `{ permission: 'accessibility' | 'screen-recording' }`
 * @param res - `{ data: { opened, requested } }`
 */
export async function desktopPermissionsOpen(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, OWNER_ONLY_DESKTOP_SETUP)) return;
  if (!isLocalRequest(req)) {
    res.status(403).json({ success: false, reason: 'local_only', message: 'System Settings can only be opened from the Mac itself.' });
    return;
  }
  const svc = permissionsService();
  const permission = ((req.body ?? {}) as { permission?: unknown }).permission;
  if (!isDesktopPermission(permission)) {
    res.status(400).json({ success: false, reason: 'validation', message: "permission must be 'accessibility' or 'screen-recording'" });
    return;
  }
  if (!svc.supported) {
    res.status(409).json({ success: false, reason: 'unsupported_platform', message: 'Computer control is macOS only for now.' });
    return;
  }
  res.json({ success: true, data: await svc.openSettings(permission) });
}

/**
 * POST /api/desktop/permissions/test — look at the screen, read a window,
 * move the pointer and put it back. Nothing is clicked.
 *
 * @param req - Owner only
 * @param res - `{ data: { ok, checks } }`
 */
export async function desktopPermissionsTest(req: Request, res: Response): Promise<void> {
  if (rejectNonOwner(req, res, OWNER_ONLY_DESKTOP_SETUP)) return;
  const svc = permissionsService();
  if (!svc.supported) {
    res.status(409).json({ success: false, reason: 'unsupported_platform', message: 'Computer control is macOS only for now.' });
    return;
  }
  res.json({ success: true, data: await svc.runTest() });
}

/**
 * POST /api/desktop/permissions/blocked — the computer-use skill was refused
 * for a missing switch. The owner is told; the agent is told to retry once
 * the switch is on. The agent is the verified caller, never a name in the body.
 *
 * @param req - Body `{ permission, task? }`
 * @param res - `{ data: { ownerTold } }`
 */
export async function desktopPermissionsBlocked(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const permission = body['permission'];
  if (!isDesktopPermission(permission)) {
    res.status(400).json({ success: false, reason: 'validation', message: "permission must be 'accessibility' or 'screen-recording'" });
    return;
  }
  const agentSession = callerAgentSession(req);
  const svc = permissionsService();
  if (!agentSession) {
    res.json({ success: true, data: { ownerTold: false } });
    return;
  }
  res.json({ success: true, data: await svc.reportBlocked({ agentSession, permission, task: field(body, 'task') }) });
}
