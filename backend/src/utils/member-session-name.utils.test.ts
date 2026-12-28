import { deriveMemberSessionName, resolveMemberSessionName, memberAgentId, memberNameFromSession } from './member-session-name.utils.js';
import { validateSessionName } from './security.js';

describe('deriveMemberSessionName', () => {
  it('matches the team controller formula', () => {
    expect(deriveMemberSessionName('Think Tank', 'Sage', 'c1d2e3f4-0000-4000-8000-000000000000')).toBe('think-tank-sage-c1d2e3f4');
  });
});

describe('deriveMemberSessionName with any team name create-team accepts', () => {
  const ID = 'c1d2e3f4-0000-4000-8000-000000000000';

  it.each([
    '王律师增长团队',
    'Équipe Éclair',
    'R&D Team',
    "St. John's",
    'R&D',
    'A/B Test',
    'Sales 🚀',
    '团队（增长）',
    '!!!',
    "Steve's Team (v2.0)",
    '市场（增长）团队！',
    'Growth 🚀 / Sales\u200b 👨‍👩‍👧',
    '../..;$(id)`x`',
    'long '.repeat(60),
    '长'.repeat(150),
    '𠀋'.repeat(150),
    '\u0301accent',
    '',
  ])('yields a name the validator accepts for %j', (teamName) => {
    const name = deriveMemberSessionName(teamName, teamName, ID);
    expect(validateSessionName(name)).toEqual({ isValid: true });
    expect(name.endsWith('-c1d2e3f4')).toBe(true);
  });

  it('leaves a name that already passed byte-identical', () => {
    expect(deriveMemberSessionName('王律师增长团队', 'Lead', '4c55a743-x')).toBe('王律师增长团队-lead-4c55a743');
  });
});

describe('resolveMemberSessionName', () => {
  it('keeps a stored session name and derives one for an idle member', () => {
    expect(resolveMemberSessionName('Think Tank', { sessionName: 'think-tank-kai-75d30ac6', name: 'Kai', id: '75d30ac6-x' })).toBe('think-tank-kai-75d30ac6');
    expect(resolveMemberSessionName('Think Tank', { sessionName: '', name: 'Sage', id: 'c1d2e3f4-x' })).toBe('think-tank-sage-c1d2e3f4');
  });
});

describe('memberAgentId (permanent agent id)', () => {
  it('prefers the stored id, so a rename does not move the agent', () => {
    expect(memberAgentId('Crewly Marketing', { agentId: 'crewly-marketing-self-watch-scribe-45506487', name: 'Dana', id: '45506487-1b63' })).toBe(
      'crewly-marketing-self-watch-scribe-45506487',
    );
  });

  it('falls back to the running session, then the derived name', () => {
    expect(memberAgentId('Think Tank', { sessionName: 'think-tank-atlas-b4e166f6', name: 'Atlas 2', id: 'b4e166f6-2b85' })).toBe('think-tank-atlas-b4e166f6');
    expect(memberAgentId('Think Tank', { sessionName: '', name: 'Sage', id: 'c1d2e3f4-aaaa' })).toBe('think-tank-sage-c1d2e3f4');
  });

  it('resolveMemberSessionName uses the agent id when the member is not running', () => {
    expect(resolveMemberSessionName('Crewly Marketing', { sessionName: '', agentId: 'mkt-dana-45506487', name: 'Dana Renamed', id: '45506487-1b63' })).toBe('mkt-dana-45506487');
  });
});

describe('memberNameFromSession', () => {
  it('turns a member session into its name', () => {
    expect(memberNameFromSession('edu-game-milo-13e8d3ca')).toBe('Milo');
    expect(memberNameFromSession('think-tank-atlas-b4e166f6')).toBe('Atlas');
  });
  it('leaves other names alone', () => {
    expect(memberNameFromSession('crewly-orc')).toBe('crewly-orc');
  });
});
