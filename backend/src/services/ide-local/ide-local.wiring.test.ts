import { toLocalInstanceView } from './ide-local.wiring.js';

describe('toLocalInstanceView', () => {
  const machine = { instanceId: 'dev-1', queueId: 'dev-1', deviceName: 'My Mac', createdAt: '2026-01-01T00:00:00.000Z' };
  const now = '2026-12-26T00:00:00.000Z';

  it('lists this computer as the live primary on the local relay queue', () => {
    const view = toLocalInstanceView(
      {
        deviceName: 'Studio',
        relayQueueId: 'cloud-queue-9',
        teams: [],
        awakeAgents: ['dev-agent'],
        capabilities: ['talk_message'],
        roster: [{ agentSession: 'dev-agent' }],
        crewlyVersion: '1.2.3',
      },
      machine,
      now,
    );
    expect(view).toEqual({
      instanceId: 'dev-1',
      deviceName: 'Studio',
      relayQueueId: 'dev-1',
      primary: true,
      slackTeamId: null,
      teams: [],
      rooms: [],
      awakeAgents: ['dev-agent'],
      capabilities: ['talk_message'],
      crewlyVersion: '1.2.3',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastSeenAt: now,
      live: true,
    });
  });

  it('falls back to the identity name and leaves out what the computer did not report', () => {
    const view = toLocalInstanceView({ deviceName: '', relayQueueId: '', teams: [], crewlyVersion: '1.2.3' }, { ...machine, createdAt: '' }, now);
    expect(view.deviceName).toBe('My Mac');
    expect(view.createdAt).toBe(now);
    expect(view).not.toHaveProperty('awakeAgents');
    expect(view).not.toHaveProperty('capabilities');
  });
});
