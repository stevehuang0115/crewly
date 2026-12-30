import { getIdeLocalCanvasActions, getIdeLocalPluginScreens, resetIdeLocal, startIdeLocalCanvasActions, toLocalInstanceView, toLocalRoster } from './ide-local.wiring.js';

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

describe('toLocalRoster', () => {
  it('lists every agent the registration names, with who is running', () => {
    const roster = toLocalRoster({
      deviceName: 'Studio',
      relayQueueId: 'q',
      teams: [{ teamId: 't1', name: 'Web', agents: ['dev-ella', 'crewly-orc@dev-1'] }],
      rooms: [{ channelId: 'C1', agents: ['qa-sam'] }],
      roster: [{ agentSession: 'dev-ella', displayName: 'Ella' }],
      awakeAgents: ['dev-ella'],
      crewlyVersion: '1.2.3',
    });
    expect(roster).toEqual({
      deviceName: 'Studio',
      agents: [{ agentSession: 'dev-ella', displayName: 'Ella' }, { agentSession: 'dev-ella' }, { agentSession: 'crewly-orc@dev-1' }, { agentSession: 'qa-sam' }],
      awake: ['dev-ella'],
    });
  });

  it('asks the sessions who is running when it can, whatever the registration says', () => {
    const payload = {
      deviceName: 'Studio',
      relayQueueId: 'q',
      teams: [{ teamId: 't1', name: 'Web', agents: ['dev-ella', 'crewly-orc@dev-1', 'qa-sam'] }],
      awakeAgents: [] as string[],
      crewlyVersion: '1.2.3',
    };
    const live = new Set(['dev-ella', 'crewly-orc']);
    expect(toLocalRoster(payload, (s) => live.has(s)).awake).toEqual(['dev-ella', 'crewly-orc@dev-1']);
    // Sessions cannot be asked yet: what the registration says stands
    expect(toLocalRoster({ ...payload, awakeAgents: ['qa-sam'] }, () => null).awake).toEqual(['qa-sam']);
  });

  it('leaves awake out when the computer did not report it', () => {
    expect(toLocalRoster({ deviceName: 'Studio', relayQueueId: 'q', teams: [], crewlyVersion: '1' })).toEqual({ deviceName: 'Studio', agents: [] });
  });
});

describe('startIdeLocalCanvasActions', () => {
  const saved = process.env['CREWLY_BOARD_PUSH'];
  afterEach(() => {
    resetIdeLocal();
    if (saved === undefined) delete process.env['CREWLY_BOARD_PUSH'];
    else process.env['CREWLY_BOARD_PUSH'] = saved;
  });

  it('starts the actions once', () => {
    delete process.env['CREWLY_BOARD_PUSH'];
    expect(getIdeLocalCanvasActions()).toBeNull();
    startIdeLocalCanvasActions({ webPort: 1, teams: async () => [] });
    const first = getIdeLocalCanvasActions();
    expect(first).not.toBeNull();
    startIdeLocalCanvasActions({ webPort: 1, teams: async () => [] });
    expect(getIdeLocalCanvasActions()).toBe(first);
  });

  it('stays off under the board kill switch, as the Cloud path does', () => {
    process.env['CREWLY_BOARD_PUSH'] = '0';
    startIdeLocalCanvasActions({ webPort: 1, teams: async () => [] });
    expect(getIdeLocalCanvasActions()).toBeNull();
  });
});

describe('getIdeLocalPluginScreens', () => {
  afterEach(() => resetIdeLocal());

  it('is one set of screens until the services are forgotten', () => {
    const first = getIdeLocalPluginScreens();
    expect(getIdeLocalPluginScreens()).toBe(first);
    resetIdeLocal();
    expect(getIdeLocalPluginScreens()).not.toBe(first);
  });

  it('does not open a screen for an app no installed plugin has', async () => {
    await expect(getIdeLocalPluginScreens().openScreen('not-an-app')).rejects.toMatchObject({ status: 400, code: 'validation' });
  });
});
