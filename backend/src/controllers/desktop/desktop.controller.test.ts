/**
 * Tests for the desktop HTTP surface.
 *
 * These routes are reachable from the relay, so the question they have to
 * answer correctly is not "does it work" but "what can the internet ask this
 * Mac to do". An allowlist that leaks one acting verb is worse than no route
 * at all.
 */

import type { Request, Response } from 'express';
import { checkAction, parseSkillJson, DESKTOP_READ_ACTIONS, DESKTOP_ACT_ACTIONS, isLocalRequest, desktopConfirmationCheck, desktopPermissionsGet, desktopPermissionsOpen, desktopPermissionsTest, desktopPermissionsBlocked } from './desktop.controller';
import { DesktopPermissionsService } from '../../services/desktop/desktop-permissions.service';
import { setCallerIdentity, type CallerIdentity } from '../../middleware/caller-identity.middleware';
import { DesktopApprovalService, issueOwnerPass } from '../../services/desktop/desktop-approval.service';
import { isAllowedMobileApiCall } from '../../services/cloud/mobile-api-relay.service';

describe('action allowlist', () => {
  it('lets a read-only caller look but not touch', () => {
    expect(checkAction('snapshot', false)).toBeNull();
    expect(checkAction('ocr', false)).toBeNull();
    const refusal = checkAction('click', false);
    expect(refusal).toMatchObject({ reason: 'read_only' });
    expect(String(refusal!.message)).toContain('Reading the screen is allowed');
  });

  it('lets an acting caller do both', () => {
    expect(checkAction('snapshot', true)).toBeNull();
    expect(checkAction('click', true)).toBeNull();
  });

  it('names the actions it knows when asked for one it does not', () => {
    const refusal = checkAction('rm -rf', true);
    expect(refusal).toMatchObject({ reason: 'unknown_action' });
    expect(refusal!.actions).toContain('snapshot');
  });

  it('requires an action at all', () => {
    expect(checkAction('', true)).toMatchObject({ reason: 'validation' });
  });

  it('keeps reading and acting disjoint, so neither set can quietly grow into the other', () => {
    for (const action of DESKTOP_ACT_ACTIONS) {
      // Named in the message via the loop variable — jest's expect takes no
      // second argument the way vitest's does.
      expect({ action, inBothSets: DESKTOP_READ_ACTIONS.has(action) }).toEqual({ action, inBothSets: false });
    }
    // Everything that moves something must be in the acting set.
    for (const action of ['click', 'type', 'key', 'drag', 'fill-ref', 'click-ref']) {
      expect({ action, canAct: DESKTOP_ACT_ACTIONS.has(action) }).toEqual({ action, canAct: true });
    }
  });
});

describe('what the relay may reach', () => {
  it('lets the owner watch a machine and take it back', () => {
    expect(isAllowedMobileApiCall('GET', '/desktop/status')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/desktop/look')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/desktop/stop')).toBe(true);
  });

  it('does not let it drive the mouse', () => {
    // /desktop/act moves a real keyboard on a real Mac. Reaching it from the
    // internet because the phone app can reach everything else here would be
    // the single worst thing in this feature.
    expect(isAllowedMobileApiCall('POST', '/desktop/act')).toBe(false);
  });

  it('is not fooled by a path that merely starts the same way', () => {
    expect(isAllowedMobileApiCall('POST', '/desktop/../desktop/act')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/desktop')).toBe(false);
    expect(isAllowedMobileApiCall('DELETE', '/desktop/stop')).toBe(false);
  });
});

describe('parseSkillJson', () => {
  it('takes the answer, not the warning that came before it', () => {
    // The shared runner warns on its own line when CREWLY_SESSION_NAME is
    // unset; the real reply is the last JSON line, not the first.
    expect(parseSkillJson('{"warning":"no session name"}\n{"success":true}')).toEqual({ success: true });
    expect(parseSkillJson('warning line\n{"success":true,"action":"click"}')).toEqual({ success: true, action: 'click' });
  });

  it('reads jq pretty-printed output, which spans every line', () => {
    expect(parseSkillJson('{\n  "success": false,\n  "reason": "paused"\n}')).toEqual({ success: false, reason: 'paused' });
  });

  it('describes the failure rather than throwing on junk', () => {
    expect(parseSkillJson('bash: not found')).toMatchObject({ success: false, reason: 'unparsable' });
    expect(parseSkillJson('')).toMatchObject({ reason: 'unparsable' });
  });
});

describe('isLocalRequest — remote control is switched on at the machine only', () => {
  const req = (addr: string, forwarded?: string) =>
    ({ socket: { remoteAddress: addr }, headers: forwarded ? { 'x-forwarded-for': forwarded } : {} }) as never;

  it('accepts loopback and nothing else', () => {
    expect(isLocalRequest(req('127.0.0.1'))).toBe(true);
    expect(isLocalRequest(req('::1'))).toBe(true);
    expect(isLocalRequest(req('::ffff:127.0.0.1'))).toBe(true);
    expect(isLocalRequest(req('192.168.1.20'))).toBe(false);
    expect(isLocalRequest(req('127.0.0.1', '8.8.8.8'))).toBe(false);
  });
});

describe('the relay reaches the remote view and hands, never the on-switch', () => {
  it('allows the frame, input and status, and refuses PUT /desktop/remote', () => {
    expect(isAllowedMobileApiCall('POST', '/desktop/remote/frame')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/desktop/remote/input')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/desktop/remote')).toBe(true);
    expect(isAllowedMobileApiCall('PUT', '/desktop/remote')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/browser/extension/reload')).toBe(true);
  });
});

describe('POST /desktop/confirmations/check — may an irreversible action run', () => {
  const BODY = { action: 'click-ref', target: 'click "Send"', where: 'Mail', matched: 'send', fingerprint: 'fp' };

  /** A request from a given caller, and the response it got. */
  async function call(identity: CallerIdentity, body: Record<string, unknown>) {
    const req = { body, headers: {}, get: () => undefined } as unknown as Request;
    setCallerIdentity(req, identity);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await desktopConfirmationCheck(req, res as unknown as Response);
    return { status: res.status.mock.calls[0]?.[0] as number | undefined, body: res.json.mock.calls[0]?.[0] as { data?: { state?: string } } };
  }

  const check = jest.fn();
  beforeEach(() => {
    check.mockReset().mockResolvedValue({ state: 'pending', id: 'desktop:1', message: 'asked' });
    DesktopApprovalService.setInstance({ check } as unknown as DesktopApprovalService);
  });
  afterEach(() => DesktopApprovalService.setInstance(null));

  it('asks for the verified agent, never for a name in the body', async () => {
    const r = await call({ kind: 'agent', via: 'agent-badge', session: 'vera-1' }, { ...BODY, agentSession: 'someone-else' });
    expect(r.body.data).toMatchObject({ state: 'pending', id: 'desktop:1' });
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ agentSession: 'vera-1', target: 'click "Send"', fingerprint: 'fp' }));
  });

  it.each([['confirmed'], ['approved'], ['state'], ['allowed']])('a "%s" field in the body approves nothing', async (name) => {
    const r = await call({ kind: 'agent', via: 'agent-badge', session: 'vera-1' }, { ...BODY, [name]: true });
    expect(r.body.data?.state).toBe('pending');
  });

  it('a made-up owner pass is not a pass', async () => {
    const r = await call({ kind: 'agent', via: 'agent-badge', session: 'vera-1' }, { ...BODY, ownerPass: 'guess' });
    expect(r.body.data?.state).toBe('pending');
  });

  it('a pass issued to the owner\'s own action is allowed, once', async () => {
    const pass = issueOwnerPass();
    const first = await call({ kind: 'anonymous', via: 'none' }, { ...BODY, ownerPass: pass });
    expect(first.body.data?.state).toBe('allowed');
    expect(check).not.toHaveBeenCalled();
    const second = await call({ kind: 'anonymous', via: 'none' }, { ...BODY, ownerPass: pass });
    expect(second.body.data?.state).toBe('unavailable');
  });

  it('a caller that is not a known agent gets no card and no pass', async () => {
    const r = await call({ kind: 'anonymous', via: 'none' }, BODY);
    expect(r.body.data?.state).toBe('unavailable');
    expect(check).not.toHaveBeenCalled();
  });

  it('says unavailable before the approval service is wired', async () => {
    DesktopApprovalService.setInstance(null);
    const r = await call({ kind: 'agent', via: 'agent-badge', session: 'vera-1' }, BODY);
    expect(r.body.data?.state).toBe('unavailable');
  });

  it('needs to know what the action is', async () => {
    const r = await call({ kind: 'agent', via: 'agent-badge', session: 'vera-1' }, { action: 'click' });
    expect(r.status).toBe(400);
    expect(check).not.toHaveBeenCalled();
  });

  it('is not reachable from the relay', () => {
    expect(isAllowedMobileApiCall('POST', '/desktop/confirmations/check')).toBe(false);
  });
});

describe('computer control setup routes', () => {
  const OWNER: CallerIdentity = { kind: 'owner', via: 'owner-session' } as CallerIdentity;
  const AGENT: CallerIdentity = { kind: 'agent', via: 'agent-badge', session: 'lyra-1' };
  const ANON: CallerIdentity = { kind: 'anonymous', via: 'none' };

  type Handler = (req: Request, res: Response) => Promise<void>;
  async function call(handler: Handler, identity: CallerIdentity, body: Record<string, unknown> = {}, addr = '127.0.0.1') {
    const req = { body, headers: {}, socket: { remoteAddress: addr }, get: () => undefined, originalUrl: '/api/desktop/permissions' } as unknown as Request;
    setCallerIdentity(req, identity);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), set: jest.fn().mockReturnThis(), setHeader: jest.fn() };
    await handler(req, res as unknown as Response);
    return { status: (res.status.mock.calls[0]?.[0] as number | undefined) ?? 200, body: res.json.mock.calls[0]?.[0] as Record<string, any> };
  }

  const svc = {
    supported: true,
    status: jest.fn(),
    openSettings: jest.fn(),
    runTest: jest.fn(),
    reportBlocked: jest.fn(),
  };
  beforeEach(() => {
    svc.supported = true;
    svc.status.mockReset().mockResolvedValue({ supported: true, accessibility: true, screenRecording: false, grantTo: { name: 'Terminal', source: 'ancestor' }, blocked: [] });
    svc.openSettings.mockReset().mockResolvedValue({ opened: true, requested: true });
    svc.runTest.mockReset().mockResolvedValue({ ok: true, checks: [] });
    svc.reportBlocked.mockReset().mockResolvedValue({ ownerTold: true });
    DesktopPermissionsService.setInstance(svc as unknown as DesktopPermissionsService);
  });
  afterEach(() => DesktopPermissionsService.setInstance(null));

  it('shows the owner the switches and the app to switch on', async () => {
    const r = await call(desktopPermissionsGet, OWNER);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ accessibility: true, screenRecording: false, grantTo: { name: 'Terminal' } });
  });

  it.each([
    ['status', desktopPermissionsGet],
    ['open', desktopPermissionsOpen],
    ['test', desktopPermissionsTest],
  ] as const)('%s is the owner\'s: an agent gets 403, a stranger is asked to sign in', async (_name, handler) => {
    const agent = await call(handler, AGENT, { permission: 'accessibility' });
    expect(agent.status).toBe(403);
    expect(agent.body).toMatchObject({ reason: 'owner_only' });
    const anon = await call(handler, ANON, { permission: 'accessibility' });
    expect(anon.status).toBe(401);
    expect(svc.status).not.toHaveBeenCalled();
    expect(svc.openSettings).not.toHaveBeenCalled();
    expect(svc.runTest).not.toHaveBeenCalled();
  });

  it('opens System Settings for a known switch', async () => {
    const r = await call(desktopPermissionsOpen, OWNER, { permission: 'screen-recording' });
    expect(r.body).toEqual({ success: true, data: { opened: true, requested: true } });
    expect(svc.openSettings).toHaveBeenCalledWith('screen-recording');
  });

  it('opens nothing for a switch it does not know', async () => {
    const r = await call(desktopPermissionsOpen, OWNER, { permission: 'camera' });
    expect(r.status).toBe(400);
    expect(svc.openSettings).not.toHaveBeenCalled();
  });

  it('opens System Settings only from the Mac itself', async () => {
    const r = await call(desktopPermissionsOpen, OWNER, { permission: 'accessibility' }, '192.168.1.20');
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ reason: 'local_only' });
    expect(svc.openSettings).not.toHaveBeenCalled();
  });

  it('says macOS only on another platform', async () => {
    svc.supported = false;
    const open = await call(desktopPermissionsOpen, OWNER, { permission: 'accessibility' });
    expect(open.status).toBe(409);
    expect(open.body).toMatchObject({ reason: 'unsupported_platform', message: 'Computer control is macOS only for now.' });
    const test = await call(desktopPermissionsTest, OWNER);
    expect(test.status).toBe(409);
    expect(svc.runTest).not.toHaveBeenCalled();
  });

  it('runs the test for the owner', async () => {
    const r = await call(desktopPermissionsTest, OWNER);
    expect(r.body).toEqual({ success: true, data: { ok: true, checks: [] } });
  });

  it('a blocked report is for the verified agent, never a name in the body', async () => {
    const r = await call(desktopPermissionsBlocked, AGENT, { permission: 'accessibility', task: 'Move the invoices', agentSession: 'someone-else' });
    expect(r.body.data).toEqual({ ownerTold: true });
    expect(svc.reportBlocked).toHaveBeenCalledWith({ agentSession: 'lyra-1', permission: 'accessibility', task: 'Move the invoices' });
  });

  it('a blocked report from nobody tells nobody', async () => {
    const r = await call(desktopPermissionsBlocked, ANON, { permission: 'accessibility' });
    expect(r.body.data).toEqual({ ownerTold: false });
    expect(svc.reportBlocked).not.toHaveBeenCalled();
  });

  it('a blocked report names a known switch', async () => {
    const r = await call(desktopPermissionsBlocked, AGENT, { permission: 'everything' });
    expect(r.status).toBe(400);
  });

  it('the relay reaches none of it', () => {
    expect(isAllowedMobileApiCall('GET', '/desktop/permissions')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/desktop/permissions/open')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/desktop/permissions/test')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/desktop/permissions/blocked')).toBe(false);
  });
});
