import express from 'express';
import request from 'supertest';
import { GOOGLE_WORKSPACE_CONSTANTS, IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { CONNECT_ON_CLOUD_MESSAGE, connectionRoutes, type LocalGoogleAccount, type LocalSlackState } from './cloud-compat.connections.routes.js';

describe('cloud-compat connections routes', () => {
  let slack: LocalSlackState | null = null;
  let google: jest.Mock<Promise<LocalGoogleAccount[]>, []>;
  let clock = 0;
  let app: express.Express;
  const ok = { Authorization: 'Bearer ok' };

  beforeEach(() => {
    slack = null;
    clock = 1_000_000;
    google = jest.fn(async () => []);
    app = express();
    app.use(express.json());
    const router = express.Router();
    connectionRoutes({ slack: () => slack, google, now: () => clock })(router, (req, res, next) => {
      if (req.headers.authorization === 'Bearer ok') next();
      else res.status(401).json({ success: false, code: 'unauthenticated' });
    });
    app.use('/cloud-compat', router);
  });

  it('says nothing is connected when Slack is not connected here', async () => {
    expect((await request(app).get('/cloud-compat/api/cloud/slack/workspaces').set(ok)).body).toEqual({ success: true, data: [] });
    expect((await request(app).get('/cloud-compat/api/cloud/slack/agents').set(ok)).body).toEqual({ success: true, data: [] });
    expect((await request(app).get('/cloud-compat/api/cloud/slack/workspaces')).status).toBe(401);
  });

  it("lists this computer's Slack workspace and the agents with a bot", async () => {
    slack = {
      workspace: { slackTeamId: 'T1', slackTeamName: 'Acme', botUserId: 'U1' },
      agents: [{ agentSession: 'dev-ella', displayName: 'Ella', teamId: 't1' }, { agentSession: 'qa-sam', displayName: 'Sam' }],
    };
    expect((await request(app).get('/cloud-compat/api/cloud/slack/workspaces').set(ok)).body.data).toEqual([
      { connected: true, slackTeamId: 'T1', slackTeamName: 'Acme', botUserId: 'U1', agentIdentities: 2 },
    ]);
    expect((await request(app).get('/cloud-compat/api/cloud/slack/agents').set(ok)).body.data).toEqual([
      { agentSession: 'dev-ella', displayName: 'Ella', crewlyTeamId: 't1', status: 'installed' },
      { agentSession: 'qa-sam', displayName: 'Sam', status: 'installed' },
    ]);
  });

  it('never carries a token, whatever the state holds', async () => {
    slack = { workspace: { slackTeamId: 'T1', slackTeamName: 'Acme', botToken: 'xoxb-secret' } as LocalSlackState['workspace'], agents: [{ agentSession: 'a', displayName: 'A', botToken: 'xoxb-agent' } as LocalSlackState['agents'][number]] };
    const both = JSON.stringify([(await request(app).get('/cloud-compat/api/cloud/slack/workspaces').set(ok)).body, (await request(app).get('/cloud-compat/api/cloud/slack/agents').set(ok)).body]);
    expect(both).not.toContain('xoxb');
  });

  it('names a Slack set up with this computer own app without inventing a workspace', async () => {
    slack = { workspace: {}, agents: [] };
    expect((await request(app).get('/cloud-compat/api/cloud/slack/workspaces').set(ok)).body.data).toEqual([
      { connected: true, slackTeamId: 'this-computer', slackTeamName: 'Slack app set up on this computer', agentIdentities: 0 },
    ]);
  });

  it('answers the Add to Slack link with a page that says where it is done', async () => {
    const res = await request(app).get('/cloud-compat/api/cloud/slack/install?token=x&returnUrl=' + encodeURIComponent('http://127.0.0.1:1/portal/next/home?a=<b>')).set('Host', '127.0.0.1:1');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('crewlyai.com');
    expect(res.text).toContain(IDE_LOCAL_CONSTANTS.CONNECTIONS.CLOUD_PAGE);
    expect(res.text).toContain('Back');
    expect(res.text).not.toContain('<b>');
    // A return address elsewhere is not offered
    const other = await request(app).get('/cloud-compat/api/cloud/slack/install?returnUrl=' + encodeURIComponent('https://evil.example/x')).set('Host', '127.0.0.1:1');
    expect(other.text).not.toContain('evil.example');
    expect(other.text).not.toContain('Back');
  });

  it('lists the Google accounts and asks again only after a while', async () => {
    google.mockResolvedValue([
      { email: 'a@x.test', products: ['gmail'], scopes: [GOOGLE_WORKSPACE_CONSTANTS.DRIVE_FULL_SCOPE], grantedAt: '2026-01-01T00:00:00.000Z', isDefault: true },
      { email: 'b@x.test', products: ['drive'], scopes: [], grantedAt: '2026-01-02T00:00:00.000Z' },
    ]);
    const first = await request(app).get('/cloud-compat/api/cloud/google/workspace/connections').set(ok);
    expect(first.body.data.accounts).toEqual([
      { email: 'a@x.test', products: ['gmail'], missing: {}, fullDrive: true, isDefault: true, grantedAt: '2026-01-01T00:00:00.000Z' },
      { email: 'b@x.test', products: ['drive'], missing: {}, fullDrive: false, isDefault: false, grantedAt: '2026-01-02T00:00:00.000Z' },
    ]);
    await request(app).get('/cloud-compat/api/cloud/google/workspace/connections').set(ok);
    expect(google).toHaveBeenCalledTimes(1);
    clock += IDE_LOCAL_CONSTANTS.CONNECTIONS.GOOGLE_TTL_MS + 1;
    await request(app).get('/cloud-compat/api/cloud/google/workspace/connections').set(ok);
    expect(google).toHaveBeenCalledTimes(2);
  });

  it('keeps the last Google answer when the Cloud does not answer, and claims nothing before one', async () => {
    google.mockRejectedValueOnce(new Error('down'));
    expect((await request(app).get('/cloud-compat/api/cloud/google/workspace/connections').set(ok)).body).toEqual({ success: true, data: { accounts: [] } });
    google.mockResolvedValueOnce([{ email: 'a@x.test', products: [], scopes: [], grantedAt: '' }]);
    expect((await request(app).get('/cloud-compat/api/cloud/google/workspace/connections').set(ok)).body.data.accounts).toHaveLength(1);
    clock += IDE_LOCAL_CONSTANTS.CONNECTIONS.GOOGLE_TTL_MS + 1;
    google.mockRejectedValueOnce(new Error('down'));
    expect((await request(app).get('/cloud-compat/api/cloud/google/workspace/connections').set(ok)).body.data.accounts).toHaveLength(1);
  });

  it('says in words that Google is connected on crewlyai.com', async () => {
    const res = await request(app).post('/cloud-compat/api/cloud/google/workspace/connect-url').set(ok).send({ products: ['gmail'] });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ success: false, code: 'connect_on_cloud', error: 'connect_on_cloud', message: CONNECT_ON_CLOUD_MESSAGE.google });
  });
});
