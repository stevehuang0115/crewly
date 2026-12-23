/**
 * Tests for StorageService.updateTeam / getTeamsWithStatus and the membership
 * merge in saveTeam, against a real temp directory
 * (specs/2026-11-27-move-team-member.md "Consistency").
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { StorageService, type StorageEvent } from './storage.service.js';
import type { Team, TeamMember } from '../../types/index.js';

const NOW = '2026-12-01T00:00:00.000Z';
const member = (id: string, over: Partial<TeamMember> = {}): TeamMember =>
  ({ id, name: id, sessionName: `s-${id}`, role: 'developer', systemPrompt: '', agentStatus: 'inactive', workingStatus: 'idle', runtimeType: 'claude-code', createdAt: NOW, updatedAt: NOW, ...over }) as TeamMember;
const team = (id: string, members: TeamMember[], over: Partial<Team> = {}): Team =>
  ({ id, name: id, members, projectIds: [], createdAt: NOW, updatedAt: NOW, ...over }) as Team;

describe('StorageService team writes on a fresh read', () => {
  let home: string;
  let storage: StorageService;
  const read = async (id: string): Promise<Team> => (await storage.getTeams()).find((t) => t.id === id) as Team;
  const ids = async (id: string): Promise<string[]> => (await read(id)).members.map((m) => m.id);

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-update-team-'));
    StorageService.clearInstance();
    storage = new StorageService(home);
    await storage.saveTeam(team('t', [member('a'), member('b')]));
  });

  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  describe('updateTeam', () => {
    it('hands the mutator the stored team, saves the change and tells listeners', async () => {
      const events: StorageEvent[] = [];
      storage.onStorageEvent((e) => {
        events.push(e);
      });

      const saved = await storage.updateTeam('t', (t) => {
        (t.members[0] as { agentStatus: string }).agentStatus = 'active';
      });

      expect(saved?.members[0].agentStatus).toBe('active');
      expect((await read('t')).members[0].agentStatus).toBe('active');
      expect(events.map((e) => e.kind)).toEqual(['team-saved']);
    });

    it('writes nothing when the mutator says so, and answers null for an unknown team', async () => {
      const before = fs.statSync(path.join(home, 'teams', 't', 'config.json')).mtimeMs;

      const unchanged = await storage.updateTeam('t', () => false);

      expect(unchanged?.id).toBe('t');
      expect(fs.statSync(path.join(home, 'teams', 't', 'config.json')).mtimeMs).toBe(before);
      expect(await storage.updateTeam('nope', () => undefined)).toBeNull();
    });

    it('never loses one of two concurrent changes to different members', async () => {
      await Promise.all([
        storage.updateTeam('t', (t) => {
          (t.members.find((m) => m.id === 'a') as { workingStatus: string }).workingStatus = 'in_progress';
        }),
        storage.updateTeam('t', (t) => {
          t.members = t.members.filter((m) => m.id !== 'b');
        }),
      ]);

      const after = await read('t');
      expect(after.members.map((m) => m.id)).toEqual(['a']);
      expect(after.members[0].workingStatus).toBe('in_progress');
    });
  });

  describe('updateTeam with a mutator that is not synchronous', () => {
    it('refuses it and writes nothing, because the team lock is held while it runs', async () => {
      const file = path.join(home, 'teams', 't', 'config.json');
      const before = fs.readFileSync(file, 'utf-8');
      const asyncMutator = (async (t: Team) => {
        t.members = [];
      }) as unknown as (t: Team) => void;

      await expect(storage.updateTeam('t', asyncMutator)).rejects.toThrow('must be synchronous');

      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
      // The lock was released: the next change goes through.
      const next = await storage.updateTeam('t', (t) => {
        t.name = 'renamed';
      });
      expect(next?.name).toBe('renamed');
    });
  });

  describe('saveTeam of a copy read earlier', () => {
    it('keeps a member that was added on disk meanwhile and does not put back one that was removed', async () => {
      const stale = await read('t');
      await storage.updateTeam('t', (t) => {
        t.members = [...t.members.filter((m) => m.id !== 'b'), member('c')];
      });

      (stale.members[0] as { agentStatus: string }).agentStatus = 'active';
      await storage.saveTeam(stale);

      expect(await ids('t')).toEqual(['a', 'c']);
      expect((await read('t')).members[0].agentStatus).toBe('active');
      // The object the caller holds now matches what is stored.
      expect(stale.members.map((m) => m.id)).toEqual(['a', 'c']);
    });

    it('trims the links to a member that left, and keeps those of one that arrived', async () => {
      await storage.saveTeam(team('h', [member('lead', { subordinateIds: ['x'] }), member('x', { parentMemberId: 'lead' })], { leaderIds: ['lead', 'x'] }));
      const stale = await read('h');
      await storage.updateTeam('h', (t) => {
        t.members = t.members.filter((m) => m.id !== 'x');
        t.members[0].subordinateIds = ['y'];
        t.members.push(member('y', { parentMemberId: 'lead' }));
        t.leaderIds = ['lead'];
      });

      await storage.saveTeam(stale);

      const after = await read('h');
      expect(after.members.map((m) => m.id)).toEqual(['lead', 'y']);
      expect(after.members[0].subordinateIds).toEqual(['y']);
      expect(after.leaderIds).toEqual(['lead']);
    });

    it('applies the caller\'s own additions and removals, and writes a new object as given', async () => {
      const copy = await read('t');
      copy.members = [copy.members[0], member('z')];
      await storage.saveTeam(copy);
      expect(await ids('t')).toEqual(['a', 'z']);

      await storage.saveTeam(team('t', [member('only')]));
      expect(await ids('t')).toEqual(['only']);
    });
  });

  describe('getTeamsWithStatus', () => {
    it('says the read is complete when every team config was read', async () => {
      const result = await storage.getTeamsWithStatus();
      expect(result.complete).toBe(true);
      expect(result.teams.map((t) => t.id)).toEqual(['t']);
    });

    it('says it is not when a team config could not be read, and still returns the others', async () => {
      await storage.saveTeam(team('u', [member('q')]));
      fs.writeFileSync(path.join(home, 'teams', 'u', 'config.json'), '{ "id": "u", "members": [');

      const result = await storage.getTeamsWithStatus();

      expect(result.complete).toBe(false);
      expect(result.teams.map((t) => t.id)).toEqual(['t']);
      expect((await storage.getTeams()).map((t) => t.id)).toEqual(['t']);
    });
  });
});
