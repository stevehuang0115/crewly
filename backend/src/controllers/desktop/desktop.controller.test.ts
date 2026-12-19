/**
 * Tests for the desktop HTTP surface.
 *
 * These routes are reachable from the relay, so the question they have to
 * answer correctly is not "does it work" but "what can the internet ask this
 * Mac to do". An allowlist that leaks one acting verb is worse than no route
 * at all.
 */

import type { Request, Response } from 'express';
import { checkAction, parseSkillJson, DESKTOP_READ_ACTIONS, DESKTOP_ACT_ACTIONS, isLocalRequest, desktopConfirmationCheck } from './desktop.controller';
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
