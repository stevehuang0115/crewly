/**
 * Tests for who asks the owner about a ticket (specs/2026-10-01-decision-cards.md §2).
 */
import { chatRefOfSlackPlace, pickTicketAsker, teamOfSession, trackedClosedReason, type ChatPlaceLookups, belongsToTurn } from './decision-routing.js';
import type { TurnTrigger } from '../trace/turn-trigger.js';
import type { Team, TeamMember } from '../../types/index.js';

function member(id: string, sessionName: string, role = 'developer'): TeamMember {
  return { id, name: id, sessionName, role, systemPrompt: '', agentStatus: 'active', workingStatus: 'idle', runtimeType: 'claude-code', createdAt: '', updatedAt: '' } as TeamMember;
}

const teamA = { id: 'team-a', name: 'A', members: [member('lead-a', 'tl-sam', 'team-leader'), member('dev-a', 'dev-ann')], leadId: 'lead-a', projectIds: ['p1'] } as unknown as Team;
const teamB = { id: 'team-b', name: 'B', members: [member('lead-b', 'tl-bo', 'team-leader'), member('dev-b', 'dev-bea')], leadId: 'lead-b', projectIds: ['p1'] } as unknown as Team;

describe('pickTicketAsker', () => {
  it('the assignee asks when it is a team member', () => {
    expect(pickTicketAsker({ assignee: 'dev-bea', team: 'team-a' }, [teamA, teamB])).toEqual({ session: 'dev-bea', teamId: 'team-b', why: 'assignee' });
  });

  it('never the orchestrator: its ticket goes to the ticket team lead', () => {
    expect(pickTicketAsker({ assignee: 'crewly-orc', team: 'team-b' }, [teamA, teamB])).toEqual({ session: 'tl-bo', teamId: 'team-b', why: 'ticket_team_lead' });
  });

  it('no assignee and no team → the first project team lead', () => {
    expect(pickTicketAsker({ assignee: null, team: null }, [teamA, teamB])).toEqual({ session: 'tl-sam', teamId: 'team-a', why: 'project_team_lead' });
  });

  it('an assignee outside the teams falls back to a lead', () => {
    expect(pickTicketAsker({ assignee: 'Steve', team: 'team-a' }, [teamA])?.session).toBe('tl-sam');
  });

  it('null when no team has a lead', () => {
    expect(pickTicketAsker({ assignee: null, team: null }, [{ id: 't', name: 't', members: [] } as unknown as Team])).toBeNull();
  });
});

describe('teamOfSession', () => {
  it('finds the team of a session', () => {
    expect(teamOfSession('dev-ann', [teamA, teamB])).toBe('team-a');
    expect(teamOfSession('nobody', [teamA, teamB])).toBeUndefined();
  });
});

describe('trackedClosedReason (specs/2026-10-02-decision-card-thread-answers.md §3)', () => {
  const reply = { requestRef: { requestId: 'r1', itemId: 'q-1' } };
  const req = (status: string, itemStatus = 'open') => ({ status, openItems: [{ id: 'q-1', status: itemStatus }] });

  it('a card whose open item / Request is still open needs its answer', () => {
    expect(trackedClosedReason(reply, { request: req('awaiting_followup') })).toBeNull();
    expect(trackedClosedReason(reply, {})).toBeNull(); // unreadable: never withdraw on a guess
  });

  it('names why a reply-question card is moot', () => {
    expect(trackedClosedReason(reply, { request: req('awaiting_followup', 'superseded') })).toBe('already handled in this thread');
    expect(trackedClosedReason(reply, { request: req('awaiting_followup', 'expired') })).toBe('no longer needed');
    expect(trackedClosedReason(reply, { request: req('done', 'resolved') })).toBe('ticket done');
    expect(trackedClosedReason(reply, { request: req('cancelled') })).toBe('ticket cancelled');
    // Not found / unreadable is unknown: the card stays open.
    expect(trackedClosedReason(reply, { request: null })).toBeNull();
  });

  it('an explicit ask-owner card stays open when its ticket is done (#1241)', () => {
    const ticket = { ticket: { projectId: 'p', projectPath: '/p', id: 'CE-7', title: 't' } };
    expect(trackedClosedReason(ticket, { ticketStatus: 'in_progress' })).toBeNull();
    expect(trackedClosedReason(ticket, { ticketStatus: 'done' })).toBeNull();
  });

  it('a cancelled ticket still withdraws its explicit card', () => {
    const ticket = { ticket: { projectId: 'p', projectPath: '/p', id: 'CE-7', title: 't' } };
    expect(trackedClosedReason(ticket, { ticketStatus: 'cancelled' })).toBe('ticket cancelled');
  });

  it('a derived card (requestRef) of a ticket whose request is done is still withdrawn', () => {
    const derived = { ...reply, ticket: { projectId: 'p', projectPath: '/p', id: 'CE-7', title: 't' } };
    expect(trackedClosedReason(derived, { request: req('done'), ticketStatus: 'done' })).toBe('ticket done');
  });
});

describe('chatRefOfSlackPlace', () => {
  const lookups: ChatPlaceLookups = {
    dmChannelOf: (c) => (c === 'D-ANN' ? 'chat-dm-ann' : null),
    teamChannelOf: (c) => (c === 'C-TEAM' ? 'chat-team-a' : null),
    threadRootOf: (channel, ts) => (channel === 'chat-team-a' && ts === '111.0001' ? 'msg-root-1' : null),
  };

  it("names this machine's channel of a team channel, and the thread's first message when recorded", () => {
    expect(chatRefOfSlackPlace({ slackChannelId: 'C-TEAM' }, lookups)).toEqual({ channelId: 'chat-team-a', kind: 'channel' });
    expect(chatRefOfSlackPlace({ slackChannelId: 'C-TEAM', threadTs: '111.0001' }, lookups)).toEqual({ channelId: 'chat-team-a', kind: 'channel', threadId: 'msg-root-1' });
    // A thread this machine never recorded: the channel alone.
    expect(chatRefOfSlackPlace({ slackChannelId: 'C-TEAM', threadTs: '999.9' }, lookups)).toEqual({ channelId: 'chat-team-a', kind: 'channel' });
  });

  it("names an agent's DM as a dm, and nothing for a conversation that is not mirrored", () => {
    expect(chatRefOfSlackPlace({ slackChannelId: 'D-ANN' }, lookups)).toEqual({ channelId: 'chat-dm-ann', kind: 'dm' });
    expect(chatRefOfSlackPlace({ slackChannelId: 'C-OTHER', threadTs: '111.0001' }, lookups)).toBeNull();
  });
});

describe('belongsToTurn', () => {
  const steamfun = { slackChannelId: 'C-STEAM', threadTs: '1.1' };
  const ctx = { ownChannel: 'C-FLOPOST', conversationOf: (c: string) => (c === 'C-STEAM' ? 'chat-steam' : null) };
  const from = (over: Partial<TurnTrigger>): TurnTrigger => ({ triggerKind: 'agent_message', rootKind: 'agent_message', viaAgents: [], at: 0, ...over });

  it("a colleague's message does not send its question into another team's thread (Pia, 2026-12-25)", () => {
    expect(belongsToTurn(steamfun, from({ remote: true }), ctx)).toBe(false);
    expect(belongsToTurn(steamfun, from({ rootKind: 'owner_message', rootRef: 'chat-other' }), ctx)).toBe(false);
    expect(belongsToTurn(steamfun, from({ route: { kind: 'owner', conversationId: 'chat-other', thread: 'C-X:9.9' } }), ctx)).toBe(false);
  });

  it('a message that comes from that thread may ask there', () => {
    expect(belongsToTurn(steamfun, from({ rootKind: 'owner_message', rootRef: 'chat-steam' }), ctx)).toBe(true);
    expect(belongsToTurn(steamfun, from({ route: { kind: 'owner', conversationId: 'chat-steam', thread: 'C-STEAM:1.1' } }), ctx)).toBe(true);
  });

  it("the owner's own message, the asker's team channel and its DM are always fine", () => {
    expect(belongsToTurn(steamfun, from({ triggerKind: 'owner_message' }), ctx)).toBe(true);
    expect(belongsToTurn(steamfun, null, ctx)).toBe(true);
    expect(belongsToTurn({ slackChannelId: 'C-FLOPOST', threadTs: '2.2' }, from({}), ctx)).toBe(true);
    expect(belongsToTurn({ slackChannelId: 'D-PIA' }, from({}), ctx)).toBe(true);
  });
});
