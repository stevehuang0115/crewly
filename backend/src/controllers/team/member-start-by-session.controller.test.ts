import { describe, it, expect, jest } from '@jest/globals';
import type { Request, Response } from 'express';
import type { ApiContext } from '../types.js';
import { deriveMemberSessionName } from '../../utils/member-session-name.utils.js';
import { createStartMemberBySession, findMemberBySession, START_BY_SESSION_OWNER_ONLY } from './member-start-by-session.controller.js';

const TEAMS = [
  { id: 't1', members: [{ id: 'm1', sessionName: 'ce-owen-1' }, { id: 'm2' }] },
  { id: 't2', members: [{ id: 'm3', sessionName: 'pa-aria-9' }] },
];

function response(): { res: Response; status: jest.Mock; json: jest.Mock } {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  return { res: { status, json } as unknown as Response, status, json };
}

function context(): ApiContext {
  return { storageService: { getTeams: jest.fn(async () => TEAMS) } } as unknown as ApiContext;
}

describe('findMemberBySession', () => {
  it('finds the team and member of a session', () => {
    expect(findMemberBySession(TEAMS, 'pa-aria-9')).toEqual({ teamId: 't2', memberId: 'm3' });
  });

  it('finds a stopped agent, whose stored session name was cleared, by its agent id or the name it would run under', () => {
    const teams = [
      { id: 't9', name: 'Personal Assistant Team', members: [
        { id: 'c88d41e0-7685-4e47-9a63-23b2deefc1de', name: 'Aria', sessionName: '' },
        { id: 'aaaa1111-0000-0000-0000-000000000000', name: 'Ben', sessionName: '', agentId: 'pa-ben-fixed' },
        { id: 'bbbb2222-0000-0000-0000-000000000000', name: 'Cy', sessionName: 'running-elsewhere' },
      ] },
    ] as unknown as Parameters<typeof findMemberBySession>[0];
    expect(findMemberBySession(teams, deriveMemberSessionName('Personal Assistant Team', 'Aria', 'c88d41e0-7685-4e47-9a63-23b2deefc1de'))).toEqual({ teamId: 't9', memberId: 'c88d41e0-7685-4e47-9a63-23b2deefc1de' });
    expect(findMemberBySession(teams, 'pa-ben-fixed')).toEqual({ teamId: 't9', memberId: 'aaaa1111-0000-0000-0000-000000000000' });
    // A running agent is found only by the name it runs under, never by the one it would have had.
    expect(findMemberBySession(teams, deriveMemberSessionName('Personal Assistant Team', 'Cy', 'bbbb2222-0000-0000-0000-000000000000'))).toBeNull();
  });

  it('finds nothing for an unknown or empty session', () => {
    expect(findMemberBySession(TEAMS, 'nobody')).toBeNull();
    expect(findMemberBySession(TEAMS, '')).toBeNull();
  });
});

describe('startMemberBySession', () => {
  it('refuses anyone but the owner, before reading the teams', async () => {
    const start = jest.fn(async () => undefined);
    const ctx = context();
    const { res, status, json } = response();
    await createStartMemberBySession({ isOwner: () => false, start }).call(ctx, { params: { sessionName: 'pa-aria-9' } } as unknown as Request, res);
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: START_BY_SESSION_OWNER_ONLY }));
    expect(ctx.storageService.getTeams).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('answers 404 for a session no member has', async () => {
    const start = jest.fn(async () => undefined);
    const { res, status } = response();
    await createStartMemberBySession({ isOwner: () => true, start }).call(context(), { params: { sessionName: 'nobody' } } as unknown as Request, res);
    expect(status).toHaveBeenCalledWith(404);
    expect(start).not.toHaveBeenCalled();
  });

  it('hands the owner\'s start to the member start with the ids filled in', async () => {
    const seen: Array<Record<string, string>> = [];
    const start = jest.fn(async function (this: ApiContext, req: Request) {
      seen.push({ ...req.params });
    });
    const ctx = context();
    const { res, status } = response();
    await createStartMemberBySession({ isOwner: () => true, start }).call(ctx, { params: { sessionName: 'pa-aria-9' } } as unknown as Request, res);
    expect(seen).toEqual([{ sessionName: 'pa-aria-9', teamId: 't2', memberId: 'm3' }]);
    expect(start.mock.contexts[0]).toBe(ctx);
    expect(status).not.toHaveBeenCalled();
  });
});
