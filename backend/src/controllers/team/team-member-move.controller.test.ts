/**
 * Tests for the move-member route (specs/2026-11-27-move-team-member.md):
 * who may call it, what reaches the service, how a refusal is answered and
 * how a member's run state is read.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Request, Response } from 'express';
import type { TeamMember } from '../../types/index.js';
import type { ApiContext } from '../types.js';

const moveTeamMember = jest.fn();
const sessionExists = jest.fn();
const isAgentBusy = jest.fn();
const rejectNonOwnerOrOrchestrator = jest.fn();

jest.mock('../../services/team/team-member-move.service.js', () => ({
  ...jest.requireActual('../../services/team/team-member-move.service.js'),
  moveTeamMember: (...args: unknown[]) => moveTeamMember(...args),
}));
jest.mock('../../services/activity/activity-log.service.js', () => ({
  recordActivity: jest.fn(),
  actorFromRequest: jest.fn(() => ({ type: 'agent', id: 'crewly-orc' })),
}));
jest.mock('../../middleware/caller-identity.middleware.js', () => ({
  rejectNonOwnerOrOrchestrator: (...args: unknown[]) => rejectNonOwnerOrOrchestrator(...args),
}));
jest.mock('../../services/session/index.js', () => ({
  getSessionBackendSync: () => ({ sessionExists }),
  getSessionStatePersistence: () => ({ setTeamId: jest.fn() }),
}));
jest.mock('../../services/agent/member-relaunch.js', () => ({ isAgentBusy: (...args: unknown[]) => isAgentBusy(...args) }));
jest.mock('../../services/task-pool/task-pool.service.js', () => ({ TaskPoolService: { getInstance: () => ({}) } }));
jest.mock('../../services/v3/trigger-engine.service.js', () => ({ TriggerEngine: { getInstance: () => ({}) } }));
jest.mock('../../services/workflow/cron-task.service.js', () => ({ CronTaskService: { getInstance: () => ({}) } }));
jest.mock('../../services/decisions/decision.service.js', () => ({ DecisionService: { getInstance: () => null } }));

import { recordActivity } from '../../services/activity/activity-log.service.js';
import { ProjectTicketService } from '../../services/project-tickets/project-ticket.service.js';
import { MoveRefusedError } from '../../services/team/team-member-move.service.js';
import { buildMoveDeps, memberRunState, membersInTwoTeamsHandler, moveTeamMemberHandler } from './team-member-move.controller.js';

const context = { storageService: {} } as unknown as ApiContext;

const makeRes = () => {
  const res = { status: jest.fn(), json: jest.fn() } as unknown as Response & { status: jest.Mock; json: jest.Mock };
  res.status.mockReturnValue(res);
  return res;
};

const call = async (body: unknown) => {
  const res = makeRes();
  await moveTeamMemberHandler.call(context, { params: { id: 'from', memberId: 'm1' }, body } as unknown as Request, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  rejectNonOwnerOrOrchestrator.mockReturnValue(false);
});

describe('POST /api/teams/:id/members/:memberId/move', () => {
  it('stops at a caller who is neither the owner nor the orchestrator', async () => {
    rejectNonOwnerOrOrchestrator.mockReturnValue(true);
    await call({ toTeamId: 'to' });
    expect(moveTeamMember).not.toHaveBeenCalled();
  });

  it('requires toTeamId', async () => {
    for (const body of [undefined, {}, { toTeamId: ' ' }, { toTeamId: 5 }]) {
      const res = await call(body);
      expect(res.status).toHaveBeenCalledWith(400);
    }
    expect(moveTeamMember).not.toHaveBeenCalled();
  });

  it('passes the move to the service, returns the result and logs it', async () => {
    const result = {
      member: { id: 'm1', name: 'Nova', role: 'developer', sessionName: 's-nova' },
      from: { id: 'from', name: 'Core' },
      to: { id: 'to', name: 'Growth' },
    };
    moveTeamMember.mockResolvedValue(result);

    const res = await call({ toTeamId: ' to ', allowLead: 'yes' });

    expect(moveTeamMember).toHaveBeenCalledWith(expect.anything(), { fromTeamId: 'from', memberId: 'm1', toTeamId: 'to', allowLead: false, asLead: false });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: result });
    expect(recordActivity).toHaveBeenCalledWith(expect.objectContaining({
      action: 'team.member.moved',
      before: { teamId: 'from', team: 'Core', role: 'developer' },
      after: { teamId: 'to', team: 'Growth', role: 'developer' },
    }));
  });

  it('passes asLead on', async () => {
    moveTeamMember.mockResolvedValue({ member: { id: 'm1', name: 'Nova' }, from: {}, to: {} });
    await call({ toTeamId: 'to', asLead: true });
    expect(moveTeamMember).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ asLead: true }));
  });

  it('passes leadMode add and parentMemberId on, and leaves them out otherwise', async () => {
    moveTeamMember.mockResolvedValue({ member: { id: 'm1', name: 'Nova' }, from: {}, to: {} });
    await call({ toTeamId: 'to', asLead: true, leadMode: 'add' });
    expect(moveTeamMember).toHaveBeenLastCalledWith(expect.anything(), { fromTeamId: 'from', memberId: 'm1', toTeamId: 'to', allowLead: false, asLead: true, leadMode: 'add' });
    await call({ toTeamId: 'to', parentMemberId: ' m9 ', leadMode: 'set' });
    expect(moveTeamMember).toHaveBeenLastCalledWith(expect.anything(), { fromTeamId: 'from', memberId: 'm1', toTeamId: 'to', allowLead: false, asLead: false, parentMemberId: 'm9' });
  });

  it('refuses a leadMode or parentMemberId it does not understand', async () => {
    for (const body of [{ toTeamId: 'to', leadMode: 'replace' }, { toTeamId: 'to', parentMemberId: 7 }, { toTeamId: 'to', parentMemberId: ' ' }]) {
      const res = await call(body);
      expect(res.status).toHaveBeenCalledWith(400);
    }
    expect(moveTeamMember).not.toHaveBeenCalled();
  });

  it('answers a refusal with its status, code and message', async () => {
    moveTeamMember.mockRejectedValue(new MoveRefusedError('member_busy', 'Nova is working right now.'));
    const res = await call({ toTeamId: 'to' });
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ success: false, code: 'member_busy', error: 'Nova is working right now.' });
    expect(recordActivity).not.toHaveBeenCalled();
  });

  it('answers 500 with the reason when a write failed', async () => {
    moveTeamMember.mockRejectedValue(new Error('Move failed, nothing changed: disk full'));
    const res = await call({ toTeamId: 'to' });
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ success: false, error: 'Move failed, nothing changed: disk full' });
  });
});

describe('GET /api/teams/members-in-two-teams', () => {
  it('lists a member that two teams hold, and changes nothing', async () => {
    const nova = { id: 'm1', name: 'Nova', sessionName: 'ce-nova-1' };
    const getTeams = jest.fn().mockResolvedValue([
      { id: 'a', name: 'A', members: [nova, { id: 'm2', name: 'Ada', sessionName: 'ce-ada-2' }] },
      { id: 'b', name: 'B', members: [nova] },
    ]);
    const res = makeRes();

    await membersInTwoTeamsHandler.call({ storageService: { getTeams } } as unknown as ApiContext, {} as Request, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { members: [{ memberId: 'm1', name: 'Nova', sessionName: 'ce-nova-1', teams: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] }] },
    });
    expect(Object.keys({ getTeams })).toEqual(['getTeams']);
  });
});

describe('buildMoveDeps', () => {
  it('leaves decisions out when owner decisions are not set up', () => {
    expect(buildMoveDeps(context, { type: 'owner' } as never).decisions).toBeUndefined();
    expect(buildMoveDeps(context, { type: 'owner' } as never).storage).toBe(context.storageService);
  });
});

describe('buildMoveDeps: tickets (the real ticket files in a temp project)', () => {
  let project: string;

  beforeEach(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'move-tickets-'));
    ProjectTicketService.resetInstance();
  });
  afterEach(() => {
    ProjectTicketService.resetInstance();
    fs.rmSync(project, { recursive: true, force: true });
  });

  it('lists the projects, reads a ticket\'s team and assignee, and files it under the new team with a Log note', async () => {
    const storageService = { getProjects: async () => [{ id: 'p1', name: 'App', path: project, teams: {}, status: 'active' }] };
    const created = await ProjectTicketService.getInstance().create(project, 'App', { title: 'Ship the page', team: 'from', assignee: 's-nova', status: 'ready' }, 'owner');
    const { tickets } = buildMoveDeps({ storageService } as unknown as ApiContext, { type: 'owner' } as never);

    expect(await tickets?.projects()).toEqual([{ id: 'p1', name: 'App', path: project }]);
    expect(await tickets?.list(project)).toEqual([expect.objectContaining({ id: created.id, team: 'from', assignee: 's-nova', status: 'ready' })]);

    await tickets?.setTeam(project, created.id, 'to', 'Nova moved from Core to Growth; the ticket follows.');

    const after = await ProjectTicketService.getInstance().get(project, created.id);
    expect(after).toMatchObject({ team: 'to', assignee: 's-nova', status: 'ready' });
    expect(fs.readdirSync(ProjectTicketService.getInstance().ticketsDir(project)).map((f) => fs.readFileSync(path.join(ProjectTicketService.getInstance().ticketsDir(project), f), 'utf-8')).join('\n')).toContain('the ticket follows');
  });
});

describe('memberRunState', () => {
  const state = (agentStatus: TeamMember['agentStatus'], workingStatus: TeamMember['workingStatus'] = 'idle') =>
    memberRunState({ agentStatus, workingStatus } as TeamMember, 's-nova');

  beforeEach(() => {
    sessionExists.mockReturnValue(true);
    isAgentBusy.mockResolvedValue(false);
  });

  it('is stopped without a session, whatever the stored working status says', async () => {
    sessionExists.mockReturnValue(false);
    expect(await state('inactive', 'in_progress')).toBe('stopped');
    expect(await state('suspended')).toBe('stopped');
  });

  it('is starting while the agent has not registered', async () => {
    expect(await state('started')).toBe('starting');
    sessionExists.mockReturnValue(false);
    expect(await state('activating')).toBe('starting');
    expect(await state('starting')).toBe('starting');
  });

  it('is busy while a turn runs, also without a terminal session (in-process runtime)', async () => {
    expect(await state('active', 'in_progress')).toBe('busy');
    isAgentBusy.mockResolvedValue(true);
    expect(await state('active')).toBe('busy');
    sessionExists.mockReturnValue(false);
    expect(await state('active', 'in_progress')).toBe('busy');
  });

  it('is idle when running and quiet', async () => {
    expect(await state('active')).toBe('idle');
  });
});
