/**
 * Tests for currentTeamIdOf: the team an agent is on now, whatever was noted
 * when its session started.
 */
import type { Team } from '../types/index.js';
import { currentTeamIdOf } from './member-team.utils.js';

const team = (id: string, name: string, members: Array<{ id: string; name: string; sessionName?: string; agentId?: string }>): Team =>
  ({ id, name, members }) as unknown as Team;

describe('currentTeamIdOf', () => {
  const nova = { id: 'm-nova', name: 'Nova', sessionName: 'ce-nova-1' };

  it('follows an agent that moved, by member id or by session name', () => {
    const teams = [team('old', 'Old', []), team('new', 'New', [nova])];
    expect(currentTeamIdOf(teams, 'ce-nova-1', 'm-nova', 'old')).toBe('new');
    expect(currentTeamIdOf(teams, 'ce-nova-1', undefined, 'old')).toBe('new');
  });

  it('finds a stopped member (no stored session name) by its permanent agent id', () => {
    const teams = [team('new', 'New', [{ id: 'm-x', name: 'Nova', sessionName: '', agentId: 'ce-nova-1' }])];
    expect(currentTeamIdOf(teams, 'ce-nova-1', undefined, 'old')).toBe('new');
  });

  it('keeps the recorded team while it still lists the agent, also when a second team does', () => {
    const teams = [team('new', 'New', [nova]), team('old', 'Old', [nova])];
    expect(currentTeamIdOf(teams, 'ce-nova-1', 'm-nova', 'old')).toBe('old');
  });

  it('keeps the recorded team when no team lists the agent (an empty or failed read)', () => {
    expect(currentTeamIdOf([], 'ce-nova-1', 'm-nova', 'old')).toBe('old');
    expect(currentTeamIdOf([team('other', 'Other', [])], 'ce-nova-1', 'm-nova', undefined)).toBeUndefined();
  });
});
