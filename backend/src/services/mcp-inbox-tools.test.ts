import { inboxFingerprint, McpInboxTools, readInbox } from './mcp-inbox-tools.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');

const TEAMS = [
  {
    id: 't1',
    name: 'CE',
    members: [
      { name: 'Owen', sessionName: 'ce-owen' },
      { name: 'Mia', sessionName: 'ce-mia', loginRequired: { since: 'x' } },
    ],
  },
  { id: 't2', name: 'Build and review (run)', members: [{ name: 'Lead', sessionName: 'run-lead', usageLimited: true }] },
];
const DECISIONS = [
  {
    id: 'D-1',
    status: 'open',
    question: 'Ship the two cards?',
    options: [
      { key: 'a', label: 'Ship', detail: 'Both today' },
      { key: 'b', label: 'Not yet' },
    ],
    defaultKey: 'b',
    deadline: '2026-12-21T17:00:00.000Z',
    sensitive: 'deploy',
    context: { runtimeChanges: 'A new version goes out.', checked: 'Looked in the chat history.', link: 'https://example.com/x', ownerLastSaid: 'private words' },
    asker: 'ce-owen',
    teamId: 't1',
    createdAt: '2026-12-21T03:00:00.000Z',
  },
  { id: 'D-2', status: 'parked', question: 'Later?', options: [], teamId: 't1' },
  { id: 'D-3', status: 'open', question: 'Which name?', options: [{ key: 'a', label: 'One' }], requestedBy: 'gone-session', teamId: 't2' },
  { id: 'D-4', status: 'chosen', question: 'Old', options: [], teamId: 't1' },
];
const RUNS = [
  { runId: 'r-open', workflowId: 'build-and-review', workflowName: 'Build and review', teamId: 't2', teamName: 'Build and review (run)', startedAt: '2026-12-21T11:00:00.000Z' },
  { runId: 'r-working', workflowId: 'build-and-review', teamId: 't1', teamName: 'CE', startedAt: '2026-12-21T10:00:00.000Z' },
  { runId: 'r-old', workflowId: 'content', teamId: 't1', startedAt: '2026-12-18T10:00:00.000Z', closedAt: '2026-12-19T10:00:00.000Z' },
];
const VIEWS: Record<string, unknown> = {
  'r-open': { state: 'waiting-owner', lastActivityAt: '2026-12-21T11:30:00.000Z' },
  'r-working': { state: 'running' },
  'r-old': { state: 'done' },
};

function backend(overrides: Record<string, (init?: RequestInit) => Response> = {}) {
  const calls: Array<{ key: string; init?: RequestInit }> = [];
  const json = (data: unknown, status = 200) => new Response(JSON.stringify({ success: true, data }), { status });
  const fetchApi = async (apiPath: string, init?: RequestInit): Promise<Response> => {
    const key = `${init?.method ?? 'GET'} ${apiPath}`;
    calls.push({ key, init });
    if (overrides[key]) return overrides[key](init);
    if (key === 'GET /api/decisions') return json(DECISIONS);
    if (key === 'GET /api/workflows/runs') return json(RUNS);
    if (key === 'GET /api/teams') return json(TEAMS);
    const run = /^GET \/api\/workflows\/runs\/(.+)$/.exec(key);
    if (run && VIEWS[run[1]]) return json(VIEWS[run[1]]);
    return new Response(JSON.stringify({ success: false, error: 'not found' }), { status: 404 });
  };
  return { fetchApi, calls };
}

describe('readInbox', () => {
  it('lists open decisions with who asked, runs the owner should hear about, and agents that cannot work', async () => {
    const { fetchApi, calls } = backend();
    const inbox = await readInbox(fetchApi, {}, NOW);
    expect(inbox.decisions).toEqual([
      {
        decisionId: 'D-1',
        question: 'Ship the two cards?',
        options: [
          { key: 'a', label: 'Ship', detail: 'Both today' },
          { key: 'b', label: 'Not yet' },
        ],
        defaultOption: 'b (Not yet)',
        deadline: '2026-12-21T17:00:00.000Z',
        askedBy: 'Owen',
        team: 'CE',
        askedAt: '2026-12-21T03:00:00.000Z',
        sensitive: 'deploy',
        whatChanges: 'A new version goes out.',
        checkedFirst: 'Looked in the chat history.',
        link: 'https://example.com/x',
      },
      { decisionId: 'D-3', question: 'Which name?', options: [{ key: 'a', label: 'One' }], askedBy: 'gone-session', team: 'Build and review (run)' },
    ]);
    expect(inbox.parkedDecisions).toBe(1);
    // A run still working is not news; one closed more than a day ago is not looked at.
    expect(inbox.runs).toEqual([{ runId: 'r-open', workflow: 'Build and review', team: 'Build and review (run)', state: 'waiting-owner', lastActivityAt: '2026-12-21T11:30:00.000Z' }]);
    expect(calls.map((c) => c.key)).not.toContain('GET /api/workflows/runs/r-old');
    expect(inbox.agentsBlocked).toEqual([
      { agent: 'Mia', team: 'CE', why: 'needs a sign-in' },
      { agent: 'Lead', team: 'Build and review (run)', why: 'its login is out of usage' },
    ]);
  });

  it('narrows to one run and its team, or to one team', async () => {
    const byRun = await readInbox(backend().fetchApi, { runId: 'r-open' }, NOW);
    expect(byRun.decisions.map((d) => d.decisionId)).toEqual(['D-3']);
    expect(byRun.runs.map((r) => r.runId)).toEqual(['r-open']);
    expect(byRun.agentsBlocked.map((a) => a.agent)).toEqual(['Lead']);
    expect(byRun.parkedDecisions).toBe(0);
    const byTeam = await readInbox(backend().fetchApi, { teamId: 't1' }, NOW);
    expect(byTeam.decisions.map((d) => d.decisionId)).toEqual(['D-1']);
    expect(byTeam.runs).toEqual([]);
  });

  it('is empty, not broken, when a list cannot be read', async () => {
    const down = () => new Response('{}', { status: 500 });
    const inbox = await readInbox(backend({ 'GET /api/decisions': down, 'GET /api/workflows/runs': down, 'GET /api/teams': down }).fetchApi, {}, NOW);
    expect(inbox).toEqual({ decisions: [], parkedDecisions: 0, runs: [], agentsBlocked: [] });
  });

  it('has a fingerprint that changes with a new decision or a run changing state', async () => {
    const a = await readInbox(backend().fetchApi, {}, NOW);
    const b = { ...a, decisions: a.decisions.slice(1) };
    const c = { ...a, runs: [{ ...a.runs[0], state: 'done' }] };
    expect(new Set([inboxFingerprint(a), inboxFingerprint(b), inboxFingerprint(c)]).size).toBe(3);
    expect(inboxFingerprint(a)).toBe(inboxFingerprint({ ...a, decisions: [...a.decisions].reverse() }));
  });
});

describe('McpInboxTools', () => {
  it('says what to do with the inbox', async () => {
    const full = (await new McpInboxTools({ fetch: backend().fetchApi, now: () => NOW }).inbox({})) as { ok: true; data: { next: string; decisions: unknown[] } };
    expect(full.data.decisions).toHaveLength(2);
    expect(full.data.next).toContain('Never choose for them');
    const none = () => new Response(JSON.stringify({ success: true, data: [] }));
    const empty = (await new McpInboxTools({ fetch: backend({ 'GET /api/decisions': none, 'GET /api/workflows/runs': none, 'GET /api/teams': none }).fetchApi }).inbox({})) as { ok: true; data: { next: string } };
    expect(empty.data.next).toBe('Nothing is waiting for the owner.');
  });

  it('passes the choice on with the owner token', async () => {
    const chosen = { ...DECISIONS[0], status: 'chosen' };
    const { fetchApi, calls } = backend({ 'POST /api/decisions/D-1/choose': () => new Response(JSON.stringify({ success: true, data: chosen })) });
    const out = await new McpInboxTools({ fetch: fetchApi, ownerToken: () => 'tok-123' }).answer({ decisionId: 'D-1', option: 'a' });
    expect(out).toEqual({ ok: true, data: { decisionId: 'D-1', status: 'chosen', chosen: 'a (Ship)', note: 'The agent that asked has been told and goes on from there.' } });
    const call = calls.find((c) => c.key === 'POST /api/decisions/D-1/choose');
    expect((call?.init?.headers as Record<string, string>).Authorization).toBe('Bearer tok-123');
    expect(JSON.parse(String(call?.init?.body))).toEqual({ option: 'a' });
  });

  it('never answers from inside a Crewly agent session, and never without a token', async () => {
    const { fetchApi, calls } = backend();
    const agent = await new McpInboxTools({ fetch: fetchApi, ownerToken: () => 'tok', agentSession: () => 'ce-owen' }).answer({ decisionId: 'D-1', option: 'a' });
    expect(agent).toMatchObject({ ok: false });
    expect((agent as { error: string }).error).toContain('Only the owner answers decisions');
    const noToken = await new McpInboxTools({ fetch: fetchApi, ownerToken: () => null }).answer({ decisionId: 'D-1', option: 'a' });
    expect((noToken as { error: string }).error).toContain('crewly token');
    expect(calls).toEqual([]);
  });

  it('asks for both the decision and the option', async () => {
    const tools = new McpInboxTools({ fetch: backend().fetchApi, ownerToken: () => 'tok' });
    await expect(tools.answer({ option: 'a' })).resolves.toMatchObject({ ok: false });
    await expect(tools.answer({ decisionId: 'D-1' })).resolves.toMatchObject({ ok: false });
  });

  it('says why an answer was refused', async () => {
    const refuse = (status: number, body: unknown) => backend({ 'POST /api/decisions/D-1/choose': () => new Response(JSON.stringify(body), { status }) }).fetchApi;
    const answer = (fetchApi: ReturnType<typeof refuse>) => new McpInboxTools({ fetch: fetchApi, ownerToken: () => 'tok' }).answer({ decisionId: 'D-1', option: 'z' }) as Promise<{ error: string }>;
    expect((await answer(refuse(400, { success: false, error: '"z" is not an option of D-1 (a, b)' }))).error).toBe('Could not answer D-1: "z" is not an option of D-1 (a, b)');
    expect((await answer(refuse(401, { message: 'Reload this page' }))).error).toContain("did not accept this machine's owner token");
    expect((await answer(refuse(403, { success: false, error: 'Only the owner answers decisions.' }))).error).toBe('Could not answer D-1: Only the owner answers decisions.');
  });
});
