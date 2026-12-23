/**
 * Tests for moving an agent between teams
 * (specs/2026-11-27-move-team-member.md). Team configs, prompt files and cron
 * stores are the real services over a temporary CREWLY_HOME.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StorageService } from '../core/storage.service.js';
import { CronTaskService } from '../workflow/cron-task.service.js';
import type { Team, TeamMember } from '../../types/index.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';
import type { Trigger } from '../../types/v2/trigger.types.js';
import { setTeamLead, getTeamLeadIds } from '../../utils/team.utils.js';
import { createProductionBoardSources } from '../board/board.sources.js';
import { leadersOf, reportsToOf } from '../board/board-snapshot.builder.js';
import { findMembersInTwoTeams, moveTeamMember, MoveRefusedError, type MemberRunState, type MoveMemberDeps } from './team-member-move.service.js';

const NOW = '2026-11-27T00:00:00.000Z';
const SESSION = 'ce-nova-aaaa1111';

const member = (over: Partial<TeamMember> & Pick<TeamMember, 'id' | 'name'>): TeamMember => ({
  sessionName: `s-${over.id}`,
  role: 'developer',
  systemPrompt: '',
  agentStatus: 'inactive',
  workingStatus: 'idle',
  runtimeType: 'claude-code',
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

const team = (id: string, name: string, members: TeamMember[], over: Partial<Team> = {}): Team => ({
  id,
  name,
  members,
  projectIds: [],
  createdAt: NOW,
  updatedAt: NOW,
  ...over,
});

const workItem = (id: string, over: Partial<WorkItem>): WorkItem =>
  ({ id, status: 'queued', target: SESSION, metadata: { teamId: 'from' }, ...over }) as unknown as WorkItem;

const trigger = (id: string, over: Partial<Trigger>): Trigger =>
  ({ id, name: id, teamId: 'from', action: {}, createdBy: 'agent', ...over }) as unknown as Trigger;

describe('moveTeamMember', () => {
  let home: string;
  let storage: StorageService;
  let cron: CronTaskService;
  let items: WorkItem[];
  let triggers: Trigger[];
  let state: MemberRunState;
  let deps: MoveMemberDeps;
  let reassigned: Array<[string[], string, string]>;
  let sessionTeams: Array<[string, string]>;

  const nova = (): TeamMember =>
    member({
      id: 'm-nova',
      name: 'Nova',
      sessionName: SESSION,
      modelId: 'opus',
      reasoningEffort: 'high',
      systemPrompt: 'You are Nova, a developer on the Core team.',
    });
  const teamById = async (id: string): Promise<Team> => (await storage.getTeams()).find((t) => t.id === id) as Team;
  const ids = async (id: string): Promise<string[]> => (await teamById(id)).members.map((m) => m.id);
  const move = (over: Partial<Parameters<typeof moveTeamMember>[1]> = {}) =>
    moveTeamMember(deps, { fromTeamId: 'from', memberId: 'm-nova', toTeamId: 'to', ...over });
  const refusal = async (promise: Promise<unknown>): Promise<string> => {
    const error = await promise.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(MoveRefusedError);
    return (error as MoveRefusedError).code;
  };

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'move-member-'));
    StorageService.clearInstance();
    storage = new StorageService(home);
    cron = new CronTaskService(home);
    await storage.saveTeam(team('from', 'Core', [member({ id: 'm-lead', name: 'Ada', role: 'team-leader' }), nova()], { leaderIds: ['m-lead'] }));
    await storage.saveTeam(team('to', 'Growth', [member({ id: 'm-boss', name: 'Bo', role: 'team-leader' })], { leaderIds: ['m-boss'] }));
    items = [];
    triggers = [];
    state = 'stopped';
    reassigned = [];
    sessionTeams = [];
    deps = {
      storage,
      runState: async () => state,
      // The same code path set-team-lead uses; only its activity entry is skipped.
      makeLead: async (t, memberId, mode) => {
        setTeamLead(t, memberId, mode);
        await storage.saveTeam(t);
      },
      workItems: {
        getAllItems: async () => items,
        patchMetadata: async (id, key, value) => {
          const wi = items.find((i) => i.id === id);
          if (wi) wi.metadata = { ...wi.metadata, [key]: value };
          return wi ?? null;
        },
      },
      triggers: {
        list: () => triggers,
        moveToTeam: async (id, teamId) => {
          const t = triggers.find((x) => x.id === id);
          if (t) t.teamId = teamId;
          return Boolean(t);
        },
      },
      cron,
      decisions: {
        reassignTeam: async (sessions, from, to) => {
          reassigned.push([[...sessions], from, to]);
          return ['D-1'];
        },
      },
      sessionState: {
        setTeamId: (session, teamId) => {
          sessionTeams.push([session, teamId]);
          return true;
        },
      },
    };
  });

  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('moves the same entry: id, session, agent id, role and model settings', async () => {
    const result = await move();

    expect(await ids('from')).toEqual(['m-lead']);
    expect(await ids('to')).toEqual(['m-boss', 'm-nova']);
    const moved = (await teamById('to')).members[1];
    expect(moved).toMatchObject({
      id: 'm-nova',
      name: 'Nova',
      role: 'developer',
      sessionName: SESSION,
      agentId: SESSION,
      runtimeType: 'claude-code',
      modelId: 'opus',
      reasoningEffort: 'high',
    });
    expect(result.member.sessionName).toBe(SESSION);
    expect(result.restartRequired).toBe(false);
  });

  it('leaves the agent directory, keyed by session name, untouched', async () => {
    const memory = path.join(home, 'agents', SESSION, 'memory.json');
    fs.mkdirSync(path.dirname(memory), { recursive: true });
    fs.writeFileSync(memory, '{"keep":true}');

    await move();

    expect(fs.readFileSync(memory, 'utf-8')).toBe('{"keep":true}');
    expect(fs.readdirSync(path.join(home, 'agents'))).toEqual([SESSION]);
  });

  it('pins the agent id of a member stored without one, from the source team name', async () => {
    // A config written before agent ids existed: saveTeam would fill one in, so edit the file.
    const file = path.join(home, 'teams', 'from', 'config.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Team;
    const stored = raw.members.find((m) => m.id === 'm-nova') as TeamMember;
    stored.sessionName = '';
    delete stored.agentId;
    fs.writeFileSync(file, JSON.stringify(raw));

    const result = await move();

    // Derived from "Core", the team it was created in, not from "Growth".
    expect(result.member.sessionName).toMatch(/^core-nova-/);
    expect((await teamById('to')).members[1].agentId).toBe(result.member.sessionName);
  });

  it('moves the prompt file and renames only the generated team sentence', async () => {
    await storage.saveMemberPrompt('from', 'm-nova', 'You are Nova, a developer on the Core team.\nAlways run the Core team checks.');

    await move();

    expect(await storage.getMemberPrompt('to', 'm-nova')).toBe('You are Nova, a developer on the Growth team.\nAlways run the Core team checks.');
    expect(await storage.getMemberPrompt('from', 'm-nova')).toBeNull();
  });

  it('retargets only the member\'s open work', async () => {
    items = [
      workItem('open', {}),
      workItem('done', { status: 'done' as WorkItem['status'] }),
      workItem('other-agent', { target: 's-m-lead' }),
      workItem('third-team', { metadata: { teamId: 'elsewhere' } }),
    ];

    const result = await move();

    expect(result.updated.workItems).toEqual(['open']);
    expect(items.map((i) => i.metadata?.['teamId'])).toEqual(['to', 'from', 'from', 'elsewhere']);
  });

  it('moves the member\'s followups and keeps the team\'s own schedules', async () => {
    items = [workItem('open', {})];
    triggers = [
      trigger('aimed', { action: { createWorkItem: { target: SESSION } } }),
      trigger('message', { action: { sendMessage: { target: SESSION, message: 'hi' } } }),
      trigger('own', { createdBySession: SESSION }),
      trigger('wakes', { action: { wakeWorkItemId: 'open' } }),
      trigger('for-lead', { createdBySession: SESSION, action: { sendMessage: { target: 's-m-lead', message: 'hi' } } }),
      trigger('spec', { managedBy: 'team-spec', action: { createWorkItem: { target: SESSION } } }),
    ];

    const result = await move();

    expect(result.updated.triggers).toEqual(['aimed', 'message', 'own', 'wakes']);
    expect(triggers.filter((t) => t.teamId === 'from').map((t) => t.id)).toEqual(['for-lead', 'spec']);
    expect(result.warnings.join('\n')).toContain('team schedule "spec"');
  });

  it('moves the member\'s cron tasks with the same ids', async () => {
    const mine = await cron.create({ cronExpression: '0 9 * * *', targetAgent: SESSION, targetTeamId: 'from', taskDescription: 'daily', createdBy: 'user' });
    const leads = await cron.create({ cronExpression: '0 9 * * *', targetAgent: 's-m-lead', targetTeamId: 'from', taskDescription: 'lead', createdBy: 'user' });

    const result = await move();

    expect(result.updated.cronTasks).toEqual([mine.id]);
    expect((await cron.getByTeam('to')).map((t) => [t.id, t.targetTeamId])).toEqual([[mine.id, 'to']]);
    expect((await cron.getByTeam('from')).map((t) => t.id)).toEqual([leads.id]);
  });

  it('updates decisions and session restore state under every name of the member', async () => {
    const result = await move();

    expect(reassigned).toEqual([[[SESSION, 'm-nova'], 'from', 'to']]);
    expect(sessionTeams).toEqual([[SESSION, 'to']]);
    expect(result.updated.decisions).toEqual(['D-1']);
    expect(result.updated.sessionState).toBe(true);
  });

  it('puts the member under the lead of a hierarchical target', async () => {
    const target = await teamById('to');
    target.hierarchical = true;
    await storage.saveTeam(target);

    await move();

    const after = await teamById('to');
    expect(after.members[1]).toMatchObject({ parentMemberId: 'm-boss', canDelegate: false });
    expect(after.members[0].subordinateIds).toEqual(['m-nova']);
  });

  it('asks for a restart when the member is running and idle', async () => {
    state = 'idle';
    expect((await move()).restartRequired).toBe(true);
  });

  it.each(['busy', 'starting'] as const)('refuses a member that is %s and changes nothing', async (running) => {
    state = running;
    expect(await refusal(move())).toBe('member_busy');
    expect(await ids('from')).toEqual(['m-lead', 'm-nova']);
    expect(await ids('to')).toEqual(['m-boss']);
  });

  it('refuses the source lead unless allowed', async () => {
    expect(await refusal(move({ memberId: 'm-lead' }))).toBe('member_is_lead');
    expect(await ids('from')).toEqual(['m-lead', 'm-nova']);

    const result = await move({ memberId: 'm-lead', allowLead: true });

    expect(await ids('from')).toEqual(['m-nova']);
    expect((await teamById('from')).leaderIds ?? []).not.toContain('m-lead');
    expect(result.warnings.join('\n')).toContain('has no lead now');
  });

  it('moves the source lead when the target already names it lead', async () => {
    const target = await teamById('to');
    target.leaderIds = ['m-lead'];
    deps.storage = {
      getTeams: async () => (await storage.getTeams()).map((t) => (t.id === 'to' && !t.members.some((m) => m.id === 'm-lead') ? { ...t, leaderIds: ['m-lead'] } : t)),
      updateTeam: (id, mutate) => storage.updateTeam(id, mutate),
      getMemberPrompt: (a, b) => storage.getMemberPrompt(a, b),
      removeMemberPrompt: (a, b) => storage.removeMemberPrompt(a, b),
    };

    await move({ memberId: 'm-lead' });

    expect(await ids('to')).toContain('m-lead');
  });

  describe('asLead', () => {
    /** Ada and Nova both lead Core, as two co-leads do. */
    const coLeads = async (): Promise<void> => {
      const source = await teamById('from');
      source.leaderIds = ['m-lead', 'm-nova'];
      await storage.saveTeam(source);
    };

    it('moves a co-lead into an empty team as its lead, without allowLead', async () => {
      await coLeads();
      await storage.saveTeam(team('new', 'Studio', []));

      const result = await move({ toTeamId: 'new', asLead: true });

      const created = await teamById('new');
      expect(created.leaderIds).toEqual(['m-nova']);
      expect(created.members).toEqual([expect.objectContaining({ id: 'm-nova', agentId: SESSION, canDelegate: true })]);
      expect(getTeamLeadIds(await teamById('from'))).toEqual(['m-lead']);
      expect(result.leadOfTarget).toBe(true);
      expect(result.warnings.join('\n')).toContain('"Core" is now led by Ada');
    });

    it('replaces the lead of a hierarchical target and keeps the hierarchy consistent', async () => {
      const target = await teamById('to');
      target.hierarchical = true;
      await storage.saveTeam(target);

      const result = await move({ asLead: true });

      const after = await teamById('to');
      const [boss, nova] = after.members;
      expect(after.leaderIds).toEqual(['m-nova']);
      expect(nova).toMatchObject({ canDelegate: true, hierarchyLevel: 1, subordinateIds: ['m-boss'] });
      expect(nova.parentMemberId).toBeUndefined();
      expect(boss).toMatchObject({ canDelegate: false, parentMemberId: 'm-nova', subordinateIds: [] });
      expect(result.warnings).toContain('Nova replaced Bo as lead of "Growth".');
    });

    it('still needs allowLead for the sole lead', async () => {
      expect(await refusal(move({ memberId: 'm-lead', asLead: true }))).toBe('member_is_lead');
      expect(await ids('from')).toEqual(['m-lead', 'm-nova']);

      const result = await move({ memberId: 'm-lead', asLead: true, allowLead: true });

      expect(result.leadOfTarget).toBe(true);
      expect((await teamById('to')).leaderIds).toEqual(['m-lead']);
    });

    it('still refuses a co-lead without asLead or allowLead', async () => {
      await coLeads();
      expect(await refusal(move())).toBe('member_is_lead');
    });

    it('keeps the move and says so when the lead change fails', async () => {
      deps.makeLead = async () => {
        throw new Error('disk full');
      };

      const result = await move({ asLead: true });

      expect(result.leadOfTarget).toBe(false);
      expect(await ids('to')).toContain('m-nova');
      expect(result.warnings.join('\n')).toContain('NOT made lead of "Growth" (disk full)');
    });

    it('leaves the lead alone without asLead', async () => {
      const result = await move();
      expect(result.leadOfTarget).toBe(false);
      expect((await teamById('to')).leaderIds).toEqual(['m-boss']);
    });
  });

  it('refuses the team it is already on, so a repeated move duplicates nothing', async () => {
    await move();

    expect(await refusal(move())).toBe('same_team');
    expect(await refusal(move({ fromTeamId: 'to' }))).toBe('same_team');
    expect(await ids('to')).toEqual(['m-boss', 'm-nova']);
  });

  it.each([
    ['source_not_found', { fromTeamId: 'nope' }],
    ['target_not_found', { toTeamId: 'nope' }],
    ['member_not_found', { memberId: 'nope' }],
    ['orchestrator', { toTeamId: 'orchestrator' }],
    ['orchestrator', { fromTeamId: 'orchestrator' }],
  ])('refuses with %s', async (code, input) => {
    expect(await refusal(move(input))).toBe(code);
    expect(await ids('from')).toEqual(['m-lead', 'm-nova']);
  });

  it('refuses an archived target', async () => {
    const target = await teamById('to');
    target.archived = true;
    await storage.saveTeam(target);

    expect(await refusal(move())).toBe('target_archived');
  });

  it('refuses a temporary member', async () => {
    const source = await teamById('from');
    source.members[1].temporary = { createdBy: 's-m-lead', createdAt: NOW, reason: 'busy', expiresAt: NOW };
    await storage.saveTeam(source);

    expect(await refusal(move())).toBe('member_is_temporary');
  });

  it('refuses a different entry in the target with the same session, and never advises deleting it', async () => {
    const target = await teamById('to');
    target.members.push(member({ id: 'm-twin', name: 'Twin', sessionName: SESSION }));
    await storage.saveTeam(target);

    const error = await move().then(() => null, (e: unknown) => e as MoveRefusedError);

    expect(error?.code).toBe('already_in_target');
    expect(error?.message).toContain('Do not delete either one');
    expect(error?.message).not.toMatch(/Remove the duplicate/);
    expect(await ids('from')).toEqual(['m-lead', 'm-nova']);
  });

  describe('a member listed in both teams', () => {
    /** Nova as a finished target write and an unfinished source write leave her. */
    const listedInBoth = async (): Promise<void> => {
      const source = await teamById('from');
      await storage.updateTeam('to', (t) => {
        t.members.push({ ...source.members[1], role: 'qa' });
      });
    };

    it('is reported, without changing anything', async () => {
      expect(findMembersInTwoTeams(await storage.getTeams())).toEqual([]);
      await listedInBoth();

      expect(findMembersInTwoTeams(await storage.getTeams())).toEqual([
        { memberId: 'm-nova', name: 'Nova', sessionName: SESSION, teams: [{ id: 'from', name: 'Core' }, { id: 'to', name: 'Growth' }] },
      ]);
      expect(await ids('from')).toEqual(['m-lead', 'm-nova']);
    });

    it('is repaired by moving it again: out of the source, the target entry untouched, records brought over', async () => {
      await listedInBoth();
      items.push(workItem('wi-1', {}));
      await cron.create({ cronExpression: '0 9 * * *', targetAgent: SESSION, targetTeamId: 'from', taskDescription: 'daily', createdBy: 'user' });

      const result = await move();

      expect(result.resumed).toBe(true);
      expect(await ids('from')).toEqual(['m-lead']);
      expect(await ids('to')).toEqual(['m-boss', 'm-nova']);
      // The entry the target had is kept as it was.
      expect((await teamById('to')).members[1].role).toBe('qa');
      expect(result.updated.workItems).toEqual(['wi-1']);
      expect(result.updated.cronTasks).toHaveLength(1);
      expect(sessionTeams).toEqual([[SESSION, 'to']]);
      expect(result.warnings.join(' ')).toContain('was listed in both');
      expect(findMembersInTwoTeams(await storage.getTeams())).toEqual([]);
    });

    it('is repaired even when it is working', async () => {
      await listedInBoth();
      state = 'busy';

      const result = await move();

      expect(result.resumed).toBe(true);
      expect(result.restartRequired).toBe(true);
      expect(await ids('from')).toEqual(['m-lead']);
    });
  });

  it('undoes the target write when the source cannot be saved', async () => {
    const real = storage.updateTeam.bind(storage);
    jest.spyOn(storage, 'updateTeam').mockImplementation(async (id, mutate) => {
      if (id === 'from') throw new Error('disk full');
      return real(id, mutate);
    });

    await expect(move()).rejects.toThrow('Move failed, nothing changed: disk full');

    expect(await ids('from')).toEqual(['m-lead', 'm-nova']);
    expect(await ids('to')).toEqual(['m-boss']);
    expect(sessionTeams).toEqual([]);
  });

  it('says to move again, not to delete, when the undo fails too', async () => {
    const real = storage.updateTeam.bind(storage);
    let writes = 0;
    jest.spyOn(storage, 'updateTeam').mockImplementation(async (id, mutate) => {
      writes += 1;
      if (writes > 1) throw new Error('disk full');
      return real(id, mutate);
    });

    const error = await move().then(() => null, (e: unknown) => e as Error);

    expect(error?.message).toContain('may be listed in both "Growth" and the team it came from');
    expect(error?.message).toContain('Run the same move again');
    expect(error?.message).toContain('Do not delete the member');
  });

  describe('a writer that read a team before the move', () => {
    it('does not put the member back into the source (status write through saveTeam)', async () => {
      const stale = await teamById('from');
      await move();

      stale.members[1].agentStatus = 'active';
      await storage.saveTeam(stale);

      expect(await ids('from')).toEqual(['m-lead']);
      expect(await ids('to')).toEqual(['m-boss', 'm-nova']);
      expect(findMembersInTwoTeams(await storage.getTeams())).toEqual([]);
    });

    it('does not drop the member from the target (status write through saveTeam)', async () => {
      const stale = await teamById('to');
      await move();

      stale.members[0].workingStatus = 'in_progress';
      await storage.saveTeam(stale);

      expect(await ids('to')).toEqual(['m-boss', 'm-nova']);
      // The stale writer's own change still landed.
      expect((await teamById('to')).members[0].workingStatus).toBe('in_progress');
    });

    it('does not drop a moved-in lead, or its lead, from the target', async () => {
      const stale = await teamById('to');
      await move({ asLead: true, allowLead: true });

      await storage.saveTeam(stale);

      const after = await teamById('to');
      expect(after.members.map((m) => m.id)).toEqual(['m-boss', 'm-nova']);
      expect(getTeamLeadIds(after)).toContain('m-nova');
    });

    it('lands between the two writes of the move, in either team, and the move still ends right', async () => {
      const staleFrom = await teamById('from');
      const staleTo = await teamById('to');
      const real = storage.updateTeam.bind(storage);
      let raced = false;
      jest.spyOn(storage, 'updateTeam').mockImplementation(async (id, mutate) => {
        const written = await real(id, mutate);
        if (!raced) {
          // Right after the target got the member: both stale copies are saved.
          raced = true;
          await storage.saveTeam(staleTo);
          await storage.saveTeam(staleFrom);
        }
        return written;
      });

      await move();

      expect(await ids('from')).toEqual(['m-lead']);
      expect(await ids('to')).toEqual(['m-boss', 'm-nova']);
    });

    it('a status update by session name changes only that member, on the stored team', async () => {
      await move();
      // The member list a monitor would have read before the move is not involved at all.
      await storage.updateAgentStatus(SESSION, 'active');

      expect(await ids('from')).toEqual(['m-lead']);
      expect((await teamById('to')).members[1].agentStatus).toBe('active');
    });

    it('still lets a caller add and remove members on the copy it read', async () => {
      const copy = await teamById('to');
      copy.members.push(member({ id: 'm-new', name: 'New' }));
      await storage.saveTeam(copy);
      expect(await ids('to')).toEqual(['m-boss', 'm-new']);

      copy.members = copy.members.filter((m) => m.id !== 'm-boss');
      await storage.saveTeam(copy);
      expect(await ids('to')).toEqual(['m-new']);
    });
  });

  describe('cron tasks while the minute tick is running', () => {
    /** Make every task of a team's store due now. */
    const makeDue = (teamId: string): void => {
      const file = cron.getStoreFile(teamId);
      const store = JSON.parse(fs.readFileSync(file, 'utf-8')) as { tasks: Array<{ nextRunAt: string }> };
      for (const t of store.tasks) t.nextRunAt = '2020-01-01T00:00:00.000Z';
      fs.writeFileSync(file, JSON.stringify(store));
    };
    const taskIds = async (teamId: string): Promise<string[]> => (await cron.getByTeam(teamId)).map((t) => t.id).sort();

    it('a tick that read the old store before the move does not put the tasks back, and they fire once', async () => {
      const mine = await cron.create({ cronExpression: '0 9 * * *', targetAgent: SESSION, targetTeamId: 'from', taskDescription: 'daily', createdBy: 'user' });
      const leads = await cron.create({ cronExpression: '0 9 * * *', targetAgent: 's-m-lead', targetTeamId: 'from', taskDescription: 'lead', createdBy: 'user' });
      makeDue('from');
      const fired: string[] = [];
      let movedDuringTick = false;
      cron.setExecutionCallback(async (task) => {
        fired.push(task.id);
        // The move lands while the tick holds the store it read.
        if (!movedDuringTick) {
          movedDuringTick = true;
          await cron.moveMemberTasks(SESSION, 'from', 'to');
        }
      });

      await cron.evaluateTasks();
      await cron.evaluateTasks();

      expect(await taskIds('from')).toEqual([leads.id]);
      expect(await taskIds('to')).toEqual([mine.id]);
      expect(fired.filter((id) => id === mine.id)).toHaveLength(1);
      expect(fired.filter((id) => id === leads.id)).toHaveLength(1);
      // The run is recorded where the task lives now.
      const moved = (await cron.getByTeam('to'))[0];
      expect(moved.targetTeamId).toBe('to');
      expect(moved.lastRunAt).toBeTruthy();
      expect(new Date(moved.nextRunAt as string).getTime()).toBeGreaterThan(Date.now());
    });

    it('a tick that read the new store before the move does not drop the tasks that arrived', async () => {
      const mine = await cron.create({ cronExpression: '0 9 * * *', targetAgent: SESSION, targetTeamId: 'from', taskDescription: 'daily', createdBy: 'user' });
      const boss = await cron.create({ cronExpression: '0 9 * * *', targetAgent: 's-m-boss', targetTeamId: 'to', taskDescription: 'boss', createdBy: 'user' });
      makeDue('to');
      let movedDuringTick = false;
      cron.setExecutionCallback(async (task) => {
        if (task.id === boss.id && !movedDuringTick) {
          movedDuringTick = true;
          await cron.moveMemberTasks(SESSION, 'from', 'to');
        }
      });

      await cron.evaluateTasks();

      expect(movedDuringTick).toBe(true);
      expect(await taskIds('to')).toEqual([boss.id, mine.id].sort());
      expect(await taskIds('from')).toEqual([]);
      expect((await cron.getByTeam('to')).find((t) => t.id === boss.id)?.lastRunAt).toBeTruthy();
    });
  });

  it('reports a record that could not be updated and keeps the move', async () => {
    deps.cron = { moveMemberTasks: async () => { throw new Error('unreadable'); } };

    const result = await move();

    expect(result.warnings).toContain('Could not update cron tasks: unreadable');
    expect(await ids('to')).toContain('m-nova');
  });

  it('serialises two moves of the same member', async () => {
    const [first, second] = await Promise.allSettled([move(), move()]);

    expect(first.status).toBe('fulfilled');
    expect(second.status).toBe('rejected');
    expect(await ids('to')).toEqual(['m-boss', 'm-nova']);
  });

  describe('who the member reports to', () => {
    /** Nova reports to Ada, and Kit reports to Nova, on a flat team. */
    const reportingLines = async (): Promise<void> => {
      const source = await teamById('from');
      source.members.push(member({ id: 'm-kit', name: 'Kit', parentMemberId: 'm-nova' }));
      const [ada, novaEntry] = source.members;
      novaEntry.parentMemberId = 'm-lead';
      novaEntry.subordinateIds = ['m-kit'];
      ada.subordinateIds = ['m-nova'];
      await storage.saveTeam(source);
    };

    it('drops the manager left behind, and the reports left behind lose theirs', async () => {
      await reportingLines();

      const result = await move();

      const moved = (await teamById('to')).members.find((m) => m.id === 'm-nova') as TeamMember;
      expect(moved.parentMemberId).toBeUndefined();
      expect(moved.subordinateIds).toBeUndefined();
      const [ada, kit] = (await teamById('from')).members;
      expect(ada.subordinateIds).toEqual([]);
      expect(kit.parentMemberId).toBeUndefined();
      expect(result.warnings.join('\n')).toContain('Kit reported to Nova and now have no manager');
    });

    it('reports to the member of the target named in parentMemberId', async () => {
      const target = await teamById('to');
      target.members.push(member({ id: 'm-sub', name: 'Sol' }));
      await storage.saveTeam(target);

      await move({ parentMemberId: 'm-sub' });

      const after = await teamById('to');
      expect(after.members.find((m) => m.id === 'm-nova')?.parentMemberId).toBe('m-sub');
      expect(after.members.find((m) => m.id === 'm-sub')?.subordinateIds).toEqual(['m-nova']);
    });

    it.each([
      ['someone still on the old team', { parentMemberId: 'm-lead' }],
      ['itself', { parentMemberId: 'm-nova' }],
      ['anyone when it moves in as lead', { parentMemberId: 'm-boss', asLead: true }],
    ])('refuses to report to %s and changes nothing', async (_who, over) => {
      const error = await move(over).then(() => null, (e: unknown) => e as MoveRefusedError);

      expect(error).toMatchObject({ code: 'invalid_parent', status: 400 });
      expect(await ids('from')).toEqual(['m-lead', 'm-nova']);
      expect(await ids('to')).toEqual(['m-boss']);
    });
  });

  describe('leads on both sides', () => {
    it('leaves the old team with consistent lead fields when one of two leads moves out', async () => {
      const source = await teamById('from');
      source.leaderIds = ['m-nova', 'm-lead'];
      source.leaderId = 'm-nova';
      await storage.saveTeam(source);

      await move({ allowLead: true });

      const after = await teamById('from');
      expect(after.leaderIds).toEqual(['m-lead']);
      expect(after.leaderId).toBe('m-lead');
    });

    it('names nobody that left when the only named lead moves out', async () => {
      const source = await teamById('from');
      source.leaderIds = ['m-nova'];
      source.leaderId = 'm-nova';
      await storage.saveTeam(source);

      const result = await move({ allowLead: true });

      // No stale id is left in either field; Ada has a lead role, so the role
      // rule (which the team save writes back) names her again.
      const after = await teamById('from');
      expect([after.leaderId, ...(after.leaderIds ?? [])]).not.toContain('m-nova');
      expect(after.leaderId === undefined || after.leaderId === 'm-lead').toBe(true);
      expect(getTeamLeadIds(after)).toEqual(['m-lead']);
      expect(result.warnings).toContain('"Core" is now led by Ada.');
    });

    it('joins the leads of the target with leadMode add', async () => {
      const result = await move({ asLead: true, leadMode: 'add' });

      const after = await teamById('to');
      expect(after.leaderIds).toEqual(['m-boss', 'm-nova']);
      expect(after.leaderId).toBe('m-boss');
      expect(result.leadOfTarget).toBe(true);
      expect(result.warnings).toContain('Nova now leads "Growth" together with Bo.');
    });
  });

  it('keeps an unmarked old row the team spec names, and moves a recheck of moved work', async () => {
    const source = await teamById('from');
    source.triggers = [{ name: 'weekly-kickoff' } as NonNullable<Team['triggers']>[number]];
    await storage.saveTeam(source);
    items = [workItem('open', {})];
    triggers = [
      trigger('weekly-kickoff', { managedBy: undefined, action: { createWorkItem: { target: SESSION } } }),
      trigger('recheck', { forWorkItemId: 'open', createdBy: 'system' }),
      trigger('recheck-of-other-work', { forWorkItemId: 'someone-elses' }),
    ];

    const result = await move();

    expect(result.updated.triggers).toEqual(['recheck']);
    expect(triggers.map((t) => t.teamId)).toEqual(['from', 'to', 'from']);
    expect(result.warnings.join('\n')).toContain('team schedule "weekly-kickoff"');
  });

  describe('tickets', () => {
    type TicketRow = { id: string; status: string; assignee: string | null; team: string | null };
    let rows: Record<string, TicketRow[]>;
    let notes: string[];

    beforeEach(async () => {
      for (const [id, projectIds] of [['from', ['p-app', 'p-site']], ['to', ['p-app']]] as const) {
        const t = await teamById(id);
        t.projectIds = [...projectIds];
        await storage.saveTeam(t);
      }
      rows = {
        '/p/app': [
          { id: 'APP-1', status: 'in_progress', assignee: SESSION, team: 'from' },
          { id: 'APP-2', status: 'done', assignee: SESSION, team: 'from' },
          { id: 'APP-3', status: 'ready', assignee: 's-m-lead', team: 'from' },
          { id: 'APP-4', status: 'review', assignee: SESSION, team: null },
          { id: 'APP-5', status: 'cancelled', assignee: SESSION, team: 'from' },
        ],
        '/p/site': [{ id: 'SITE-1', status: 'ready', assignee: SESSION, team: 'from' }],
        '/p/other': [{ id: 'OTH-1', status: 'ready', assignee: SESSION, team: 'from' }],
      };
      notes = [];
      deps.tickets = {
        projects: async () => [
          { id: 'p-app', name: 'App', path: '/p/app' },
          { id: 'p-site', name: 'Site', path: '/p/site' },
          { id: 'p-other', name: 'Other', path: '/p/other' },
        ],
        list: async (projectPath) => rows[projectPath],
        setTeam: async (projectPath, ticketId, teamId, note) => {
          (rows[projectPath].find((t) => t.id === ticketId) as TicketRow).team = teamId;
          notes.push(note);
        },
      };
    });

    it('hands the member\'s open tickets to the new team when it works on the project', async () => {
      const result = await move();

      expect(result.updated.tickets).toEqual(['APP-1']);
      expect(rows['/p/app'].map((t) => t.team)).toEqual(['to', 'from', 'from', null, 'from']);
      expect(notes).toEqual(['Nova moved from Core to Growth; the ticket follows.']);
    });

    it('leaves a ticket of a project the new team does not work on, and says so', async () => {
      const result = await move();

      expect(rows['/p/site'][0].team).toBe('from');
      expect(rows['/p/other'][0].team).toBe('from');
      expect(result.warnings.join('\n')).toContain('SITE-1 is assigned to Nova but still filed under "Core"');
      expect(result.warnings.join('\n')).not.toContain('OTH-1');
    });

    it('keeps the move when the tickets cannot be read', async () => {
      (deps.tickets as NonNullable<MoveMemberDeps['tickets']>).list = async () => {
        throw new Error('disk');
      };

      const result = await move();

      expect(result.warnings).toContain('Could not update tickets: disk');
      expect(await ids('to')).toContain('m-nova');
    });
  });

  it('shows on the board: the member under its new team, its lead and who it reports to', async () => {
    const parent = await teamById('from');
    const child = team('child', 'Core Posts', [], { parentTeamId: 'from' });
    await storage.saveTeam(child);
    parent.members.push(member({ id: 'm-kit', name: 'Kit' }));
    await storage.saveTeam(parent);

    await move({ toTeamId: 'child', asLead: true });
    await move({ memberId: 'm-kit', toTeamId: 'child', parentMemberId: 'm-nova' });

    const board = await createProductionBoardSources({ storage }).teams();
    const core = board.find((t) => t.teamId === 'from');
    const posts = board.find((t) => t.teamId === 'child') as (typeof board)[number];
    expect(core?.members.map((m) => m.id)).toEqual(['m-lead']);
    expect(posts.parentTeamId).toBe('from');
    expect(posts.members.map((m) => m.session)).toEqual([SESSION, 's-m-kit']);
    expect(leadersOf(posts)).toEqual([SESSION]);
    expect(reportsToOf(posts.members[1], posts)).toBe(SESSION);
    expect(reportsToOf(posts.members[0], posts)).toBeUndefined();
  });
});
