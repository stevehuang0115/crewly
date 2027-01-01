/**
 * Tests for MobileApiRelayService — allowlist, proxying, reply round-trip,
 * and resilience (never hangs the phone).
 *
 * @module services/cloud/mobile-api-relay.service.test
 */

import {
  MobileApiRelayService,
  isAllowedMobileApiCall,
  pathForLog,
  type MobileRelayIncomingMessage,
  type IMobileRelayCloudSync,
} from './mobile-api-relay.service.js';
import { verifyInternalCredential } from '../core/owner-auth.service.js';

const SILENT = {
  info() {},
  warn() {},
  error() {},
  debug() {},
} as unknown as ConstructorParameters<typeof MobileApiRelayService>[0]['logger'];

/** In-memory cloud-sync stub that captures replies + lets tests inject messages. */
function makeSync() {
  const handlers: Array<(msg: MobileRelayIncomingMessage) => void> = [];
  const sent: Array<{ to: string; type: string; payload: unknown }> = [];
  const sync: IMobileRelayCloudSync = {
    on: (_e, h) => { handlers.push(h); },
    off: (_e, h) => { const i = handlers.indexOf(h); if (i >= 0) handlers.splice(i, 1); },
    sendMessage: async (to, type, payload) => { sent.push({ to, type, payload }); },
  };
  const emit = (msg: MobileRelayIncomingMessage) => { for (const h of [...handlers]) h(msg); };
  return { sync, sent, emit, handlers };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('isAllowedMobileApiCall', () => {
  it('allows the portal to open a message file, and nothing else under /chat/messages', () => {
    expect(isAllowedMobileApiCall('POST', '/chat/messages/m-1/files/open')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/chat/messages/m-1/delete')).toBe(false);
  });

  it("allows reading one agent's board timeline (with a time range), and nothing else under /board", () => {
    expect(isAllowedMobileApiCall('GET', '/board/agents/ce-cole-member-1/timeline')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/board/agents/ce-cole-member-1/timeline?since=2026-12-01T00:00:00Z&until=1796083200000')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/board/agents/ce-cole-member-1/timeline')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/board')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/board/agents/ce-cole-member-1')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/board/agents/ce-cole-member-1/timeline/extra')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/board/agents/a/b/timeline')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/board/agents/ce-cole-member-1/timeline?x=/../../decisions')).toBe(false);
  });

  it('allows a team\'s profile and its lead, and no other team route', () => {
    expect(isAllowedMobileApiCall('GET', '/teams/5ad0642a-66dd/profile')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/teams/5ad0642a-66dd/profile')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/teams/5ad0642a-66dd/lead')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/teams/members/by-session/pa-aria-9/start')).toBe(true);
    for (const path of ['/teams/members/by-session/pa-aria-9/delete', '/teams/members/by-session/a/b/start', '/teams/members/by-session//start', '/teams/members/by-session/pa-aria-9/start?x=1']) {
      expect(isAllowedMobileApiCall('POST', path)).toBe(false);
    }
    for (const path of ['/teams', '/teams/a', '/teams/a/archive', '/teams/a/members', '/teams/a/members/b/profile', '/teams/a/profile/x', '/teams/a/profile?x=1']) {
      expect(isAllowedMobileApiCall('POST', path)).toBe(false);
    }
  });

  it('allows the owner controls of a team and an agent, each by its whole path', () => {
    for (const path of ['/teams/a/start', '/teams/a/stop', '/teams/a/pause', '/teams/a/resume', '/teams/a/permission-level', '/teams/members/by-session/pa-aria-9/stop', '/teams/members/by-session/pa-aria-9/permission-level', '/teams/members/by-session/pa-aria-9/name']) {
      expect(isAllowedMobileApiCall('POST', path)).toBe(true);
    }
    for (const path of ['/teams/a/stop/x', '/teams/a/b/stop', '/teams/a/stop?x=1', '/teams/a/members/b/stop', '/teams/a/members/b', '/teams/members/by-session/a/b/stop', '/teams/a/delete']) {
      expect(isAllowedMobileApiCall('POST', path)).toBe(false);
    }
  });

  it('allows the computer settings, and nothing else of the settings', () => {
    expect(isAllowedMobileApiCall('GET', '/settings/computer')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/settings/computer')).toBe(true);
    for (const path of ['/settings', '/settings/', '/settings/computer/x', '/settings/computer?x=1', '/settings/api-key/anthropic', '/settings/reset']) {
      expect(isAllowedMobileApiCall('GET', path)).toBe(false);
      expect(isAllowedMobileApiCall('POST', path)).toBe(false);
    }
  });

  it('allows reading roles, and no change to one', () => {
    expect(isAllowedMobileApiCall('GET', '/settings/roles')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/settings/roles/frontend-developer')).toBe(true);
    for (const path of ['/settings/roles', '/settings/roles/x', '/settings/roles/x/skills', '/settings/roles/x/reset', '/settings/roles/x/set-default', '/settings/roles/refresh']) {
      expect(isAllowedMobileApiCall('POST', path)).toBe(false);
    }
    for (const path of ['/settings/roles/x/has-override', '/settings/roles?search=a', '/settings/roles/../api-key']) {
      expect(isAllowedMobileApiCall('GET', path)).toBe(false);
    }
  });

  it('allows reading the approval history and the change log, and no write under them', () => {
    expect(isAllowedMobileApiCall('GET', '/security/approvals')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/security/approvals?days=30')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/activity')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/activity?limit=50&action=team.paused')).toBe(true);
    for (const path of ['/security/approvals?days=9999', '/security/approvals/x', '/security/audit', '/activity/x', '/activity?x=/../settings']) {
      expect(isAllowedMobileApiCall('GET', path)).toBe(false);
    }
    expect(isAllowedMobileApiCall('POST', '/security/approvals')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/activity')).toBe(false);
  });

  it('allows connecting and disconnecting Telegram, Discord and Google Chat, and no sending as them', () => {
    expect(isAllowedMobileApiCall('GET', '/messengers/status')).toBe(true);
    for (const platform of ['telegram', 'discord', 'google-chat']) {
      expect(isAllowedMobileApiCall('POST', `/messengers/${platform}/connect`)).toBe(true);
      expect(isAllowedMobileApiCall('POST', `/messengers/${platform}/disconnect`)).toBe(true);
      expect(isAllowedMobileApiCall('POST', `/messengers/${platform}/send`)).toBe(false);
    }
    for (const path of ['/messengers/slack/connect', '/messengers/slack/disconnect', '/messengers/google-chat/pull', '/messengers/google-chat/test-send', '/messengers/google-chat/reaction', '/messengers/telegram/connect/x', '/messengers/status/x']) {
      expect(isAllowedMobileApiCall('POST', path)).toBe(false);
    }
    expect(isAllowedMobileApiCall('GET', '/messengers/google-chat/status')).toBe(false);
  });

  it('allows reading and setting agent avatars, and nothing else under that name', () => {
    expect(isAllowedMobileApiCall('GET', '/agent-avatars')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/agent-avatars')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/agent-avatars/other')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/agent-avatars-old')).toBe(false);
    for (const p of ['/team-goals/t1', '/team-goals/t1/g1', '/team-goals/t1/g1/results', '/team-goals/t1/g1/results/r1']) expect(isAllowedMobileApiCall('POST', p)).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/team-goals/t1')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/team-goals/t1/g1/other')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/team-goals/t1/g1/confirm')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/team-goals/t1/confirm/confirm/x')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/missions')).toBe(false);
  });

  it('allows the owner Upgrade / Restart controls but not other system mutations', () => {
    expect(isAllowedMobileApiCall('GET', '/system/update-status')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/upgrade')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/restart')).toBe(true);
    expect(isAllowedMobileApiCall('PATCH', '/system/config')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/system/config/default')).toBe(false);
  });

  it('allows the usage breakdown read and nothing else about usage', () => {
    expect(isAllowedMobileApiCall('GET', '/usage/breakdown')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/usage/breakdown?period=7d&by=task')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/usage/breakdown')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/usage/breakdown/extra')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/system/usage')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/system/usage/boost')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/usage-ledger/report')).toBe(false);
  });

  it('allows Talk voice transcription (status, clip, setup) and nothing else under /talk', () => {
    expect(isAllowedMobileApiCall('GET', '/talk/transcribe/status')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/talk/transcribe')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/talk/transcribe/setup')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/talk/other')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/talk/other')).toBe(false);
  });

  it('allows Drive mode: the briefing queue, its four actions and the live token', () => {
    expect(isAllowedMobileApiCall('GET', '/briefing')).toBe(true);
    for (const action of ['answer', 'skip', 'later', 'ask']) {
      expect(isAllowedMobileApiCall('POST', `/briefing/d%3AD-7/${action}`)).toBe(true);
    }
    expect(isAllowedMobileApiCall('GET', '/talk/live-token/status')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/talk/live-token')).toBe(true);
    // Nothing else under those paths.
    expect(isAllowedMobileApiCall('POST', '/briefing')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/briefing/d%3AD-7/delete')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/briefing//answer')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/briefing/../decisions/answer')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/briefing/extra')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/talk/live-token/other')).toBe(false);
  });

  it('allows the read surface', () => {
    expect(isAllowedMobileApiCall('GET', '/teams')).toBe(true);
    // Portal-driven Slack team channel management.
    expect(isAllowedMobileApiCall('GET', '/slack/team-channels')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/slack/team-channels')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/slack/cloud/status')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/slack/cloud/workspace')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/escalations')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/task-pool/items')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/requests?status=running')).toBe(true);
  });

  it('carries the owner driving a browser they took over, but not the agent driving endpoints', () => {
    expect(isAllowedMobileApiCall('POST', '/browser/sessions/pia/take-control')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/browser/sessions/pia/input')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/browser/click')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/browser/navigate')).toBe(false);
  });

  it('carries the read-only browser connection status, and nothing else under /browser', () => {
    expect(isAllowedMobileApiCall('GET', '/browser/status')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/browser/status')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/browser/status/extra')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/browser/instances')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/browser/proxy/connect')).toBe(false);
  });

  it('carries project tickets but not the v1 migration', () => {
    expect(isAllowedMobileApiCall('GET', '/project-tickets/p1')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/project-tickets/p1/APP-1/transition')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/project-tickets-migrate/p1')).toBe(false);
  });

  it('allows reading an agent timeline, not writing to it', () => {
    expect(isAllowedMobileApiCall('GET', '/chat/agents/ella/timeline?limit=50')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/chat/agents/ella/timeline')).toBe(false);
  });

  it('allows only the human-in-the-loop mutations', () => {
    expect(isAllowedMobileApiCall('POST', '/escalations/abc/resolve')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/approvals/xyz/approve')).toBe(true);
    // Ticket loop: read the board, and "不用记" from the phone.
    expect(isAllowedMobileApiCall('GET', '/tickets?column=todo')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/tickets/abc/dismiss')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/teams')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/task-pool/add')).toBe(false);
    // WhatsApp reply drafts: review / send / discard from the phone; the inbox itself stays local.
    expect(isAllowedMobileApiCall('GET', '/whatsapp/drafts?status=pending')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/whatsapp/drafts/W3/send')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/whatsapp/inbox')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/whatsapp/send')).toBe(false);
  });

  it('allows the device-code Cloud pairing routes, but not the token-carrying connect', () => {
    expect(isAllowedMobileApiCall('POST', '/cloud/device/start')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/cloud/device/status')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/cloud/device/cancel')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/cloud/device/start')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/cloud/connect')).toBe(false);
  });

  it('rejects traversal, non-rooted, and odd methods', () => {
    expect(isAllowedMobileApiCall('GET', '/teams/../settings')).toBe(false);
    expect(isAllowedMobileApiCall('GET', 'teams')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '//evil')).toBe(false);
    expect(isAllowedMobileApiCall('DELETE', '/teams')).toBe(false);
  });
});

describe('MobileApiRelayService', () => {
  it('refuses the order over the Cloud relay and carries it for the IDE the computer serves', async () => {
    const body = { runtimeChains: { 'claude-code': ['claude-code@work', 'claude-code'] } };
    const far = makeSync();
    const farFetch = jest.fn() as unknown as typeof fetch;
    new MobileApiRelayService({ cloudSync: far.sync, webPort: 8787, fetchImpl: farFetch, logger: SILENT }).start();
    far.emit({ type: 'api_request', from: 'phone-1', payload: { id: 'r1', method: 'POST', path: '/system/runtime-fallback/settings', body } });
    await flush();
    expect(farFetch).not.toHaveBeenCalled();
    expect((far.sent[0].payload as { status: number }).status).toBe(403);

    const near = makeSync();
    const nearFetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, data: {} }), { status: 200 })) as unknown as typeof fetch;
    new MobileApiRelayService({ cloudSync: near.sync, webPort: 8787, fetchImpl: nearFetch, logger: SILENT, atComputer: true }).start();
    near.emit({ type: 'api_request', from: 'browser-1', payload: { id: 'r2', method: 'POST', path: '/system/runtime-fallback/settings', body } });
    await flush();
    const call = (nearFetch as unknown as jest.Mock).mock.calls[0];
    expect(call[0]).toBe('http://127.0.0.1:8787/api/system/runtime-fallback/settings');
    expect(JSON.parse(call[1].body)).toEqual(body);
    // The IDE's own credential, not the relay's: the computer can tell its owner is at it.
    expect(String(call[1].headers['x-crewly-internal'])).toMatch(/^ide\./);
    expect((near.sent[0].payload as { status: number }).status).toBe(200);
  });

  it('proxies an allowed GET to the local API and replies api_response', async () => {
    const { sync, sent, emit } = makeSync();
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: [{ id: 't1' }] }), { status: 200 }),
    ) as unknown as typeof fetch;
    const svc = new MobileApiRelayService({ cloudSync: sync, webPort: 8787, fetchImpl, logger: SILENT });
    svc.start();

    emit({ type: 'api_request', from: 'phone-1', payload: { id: 'r1', method: 'GET', path: '/teams' } });
    await flush();

    expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:8787/api/teams', expect.objectContaining({ method: 'GET' }));
    // Marks the call as the phone's (tickets it files are `mobile`).
    expect((fetchImpl as unknown as jest.Mock).mock.calls[0][1].headers).toMatchObject({ 'x-crewly-client': 'mobile' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'phone-1', type: 'api_response' });
    const payload = sent[0].payload as { id: string; status: number; body: { success: boolean } };
    expect(payload.id).toBe('r1');
    expect(payload.status).toBe(200);
    expect(payload.body.success).toBe(true);
  });

  it('replies to a portal sender (queue id in fromDeviceName, no device id) via sendToPeerQueueId', async () => {
    const { sync, sent, emit } = makeSync();
    const viaQueue: Array<{ to: string; type: string }> = [];
    (sync as IMobileRelayCloudSync).sendToPeerQueueId = async (to, type) => { viaQueue.push({ to, type }); };
    const fetchImpl = jest.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, data: {} }), { status: 200 })) as unknown as typeof fetch;
    const svc = new MobileApiRelayService({ cloudSync: sync, webPort: 8787, fetchImpl, logger: SILENT });
    svc.start();

    emit({ type: 'api_request', fromDeviceName: 'portal-queue-1', payload: { id: 'p1', method: 'GET', path: '/slack/team-channels' } });
    await flush();

    expect(viaQueue).toEqual([{ to: 'portal-queue-1', type: 'api_response' }]);
    expect(sent).toHaveLength(0);
  });

  it('forwards POST bodies for allowed mutations', async () => {
    const { sync, sent, emit } = makeSync();
    const fetchImpl = jest.fn().mockResolvedValue(new Response('{"success":true}', { status: 200 })) as unknown as typeof fetch;
    const svc = new MobileApiRelayService({ cloudSync: sync, webPort: 8787, fetchImpl, logger: SILENT });
    svc.start();

    emit({
      type: 'api_request',
      from: 'phone-1',
      payload: { id: 'r2', method: 'POST', path: '/escalations/e1/resolve', body: { resolution: 'approve' } },
    });
    await flush();

    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:8787/api/escalations/e1/resolve',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ resolution: 'approve' }),
        // Relayed calls are the Cloud-authenticated owner's: they present the owner token.
        headers: expect.objectContaining({ 'x-crewly-token': expect.any(String) }),
      }),
    );
    // …and the in-memory relay credential, which makes the call `relay-owner` (#999).
    const relayHeaders = (fetchImpl as unknown as jest.Mock).mock.calls[0][1].headers as Record<string, string>;
    expect(verifyInternalCredential(relayHeaders['x-crewly-internal'])).toBe('relay');
    expect((sent[0].payload as { status: number }).status).toBe(200);
  });

  it('replies 403 (never silent-drops) for a blocked path', async () => {
    const { sync, sent, emit } = makeSync();
    const fetchImpl = jest.fn() as unknown as typeof fetch;
    const svc = new MobileApiRelayService({ cloudSync: sync, webPort: 8787, fetchImpl, logger: SILENT });
    svc.start();

    emit({ type: 'api_request', from: 'phone-1', payload: { id: 'r3', method: 'POST', path: '/settings' } });
    await flush();

    expect(fetchImpl).not.toHaveBeenCalled();
    expect((sent[0].payload as { status: number }).status).toBe(403);
  });

  it('replies 502 when the local API is unreachable', async () => {
    const { sync, sent, emit } = makeSync();
    const fetchImpl = jest.fn().mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    const svc = new MobileApiRelayService({ cloudSync: sync, webPort: 8787, fetchImpl, logger: SILENT });
    svc.start();

    emit({ type: 'api_request', from: 'phone-1', payload: { id: 'r4', method: 'GET', path: '/teams' } });
    await flush();

    expect((sent[0].payload as { status: number; body: { error: string } }).status).toBe(502);
  });

  it('ignores non-api_request messages and missing sender', async () => {
    const { sync, sent, emit } = makeSync();
    const fetchImpl = jest.fn() as unknown as typeof fetch;
    const svc = new MobileApiRelayService({ cloudSync: sync, webPort: 8787, fetchImpl, logger: SILENT });
    svc.start();

    emit({ type: 'chat_request', from: 'phone-1', payload: { id: 'x' } });
    emit({ type: 'api_request', payload: { id: 'r5', method: 'GET', path: '/teams' } }); // no sender
    await flush();

    expect(sent).toHaveLength(0);
  });

  it('start is idempotent and stop detaches', async () => {
    const { sync, emit, sent, handlers } = makeSync();
    const fetchImpl = jest.fn().mockResolvedValue(new Response('{}', { status: 200 })) as unknown as typeof fetch;
    const svc = new MobileApiRelayService({ cloudSync: sync, webPort: 8787, fetchImpl, logger: SILENT });
    svc.start();
    svc.start();
    expect(handlers).toHaveLength(1);
    svc.stop();
    emit({ type: 'api_request', from: 'p', payload: { id: 'r6', method: 'GET', path: '/teams' } });
    await flush();
    expect(sent).toHaveLength(0);
  });
});

describe('allowlist additions — projects/wiki/chat reads', () => {
  it('allows the new mobile read surfaces', () => {
    expect(isAllowedMobileApiCall('GET', '/projects')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/projects/abc/stats')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/wiki/vaults')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/wiki/page?vaultPath=/x&relativePath=a.md')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/chat/channels/c1/messages?limit=30&cursor=abc')).toBe(true);
  });

  it('still blocks writes to those surfaces', () => {
    expect(isAllowedMobileApiCall('POST', '/projects')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/wiki/ingest')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/c1/messages')).toBe(false);
  });
});

describe('allowlist additions — harness setup from the phone', () => {
  it('lets the phone read status and drive install, orc choice and login', () => {
    expect(isAllowedMobileApiCall('GET', '/harness')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/harness/install/job-1')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/harness/login/s1')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/harness/orc')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/harness/claude-code/install')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/harness/codex-cli/login')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/harness/login/s1/input')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/harness/login/s1/cancel')).toBe(true);
  });

  it('keeps API keys off the relay', () => {
    expect(isAllowedMobileApiCall('POST', '/harness/claude-code/api-key')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/harness/codex-cli/api-key')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/harness/opencode-cli/install')).toBe(false);
    // Antigravity can be installed from the phone; its Gemini key is never relayed.
    expect(isAllowedMobileApiCall('POST', '/harness/antigravity-cli/install')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/harness/antigravity-cli/api-key')).toBe(false);
  });
});

describe('allowlist additions — first-run checklist from the phone', () => {
  it('lets the phone read the checklist and drive the owner choices', () => {
    expect(isAllowedMobileApiCall('GET', '/onboarding/checklist')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/onboarding/starters')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/onboarding/checklist/dismiss')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/onboarding/starter-team')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/onboarding/first-task')).toBe(true);
  });

  it('keeps the Cloud Portal onboarding sessions and cloud connect off the relay', () => {
    expect(isAllowedMobileApiCall('GET', '/onboarding/sessions')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/onboarding/provision')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/onboarding/checklist')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/cloud/connect')).toBe(false);
  });
});

describe('allowlist additions — solution bundles from the phone', () => {
  it('lets the phone list bundles, read one, deploy it and watch the job', () => {
    expect(isAllowedMobileApiCall('GET', '/bundles')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/bundles/smb-marketing-team')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/bundles/apply/bundle-123')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/bundles/apply')).toBe(true);
  });

  it('allows no other bundle mutation and no traversal', () => {
    expect(isAllowedMobileApiCall('POST', '/bundles/smb-marketing-team')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/bundles')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/bundles/../harness/claude-code/api-key')).toBe(false);
  });
});

describe('allowlist additions — Cloud Portal Marketplace', () => {
  it('lets the portal list templates on this machine and deploy one as a team', () => {
    expect(isAllowedMobileApiCall('GET', '/templates')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/templates/research-team')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/templates/research-team/deploy')).toBe(true);
  });

  it('allows no other template mutation', () => {
    expect(isAllowedMobileApiCall('POST', '/templates/research-team/create-team')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/templates/research-team')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/templates/deploy')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/templates//deploy')).toBe(false); // no id between prefix and suffix
    expect(isAllowedMobileApiCall('POST', '/templates/../settings/deploy')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/templates/x/deploy?force=1')).toBe(false);
  });

  it('lets the portal read the skill catalogue, install, watch the job and remove', () => {
    expect(isAllowedMobileApiCall('GET', '/skill-setup/catalog')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/skill-setup/jobs/job-1')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/skill-setup/install')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/skill-setup/uninstall')).toBe(true);
  });

  it('lets the portal list, install and remove plugins and watch the job, and nothing else', () => {
    expect(isAllowedMobileApiCall('GET', '/crewly-plugins')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/crewly-plugins/clip-board')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/crewly-plugins/jobs/6f1c-22')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/crewly-plugins/clip-board/install')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/crewly-plugins/clip-board/uninstall')).toBe(true);
  });

  it('lets the owner read and answer decision cards, but not ask, cancel or clear them all', () => {
    expect(isAllowedMobileApiCall('GET', '/decisions')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/decisions?status=open')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/decisions/dec_8f2c-1')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/choose')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/remind')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/skip')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/decisions')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/skip-all')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/cancel')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/choose/extra')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/decisions/dec_8f2c-1/anything')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/decisions-export')).toBe(false);
    // "知道了" on an interrupted answer: that one action, POST only.
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/follow-up/ack')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/decisions/D-12/follow-up/ack')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/decisions/dec_8f2c-1/follow-up/ack')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/follow-up')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/follow-up/')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/follow-up/ack/extra')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/follow-up/retry')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/follow-upXack')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/ack')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/follow-up/ack')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/skip-all/follow-up/ack')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/dec_8f2c-1/follow-up/ack?x=1')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/decisions/../decisions/dec_8f2c-1/follow-up/ack')).toBe(false);
  });

  it('lets the portal read schedules, pause one and start it again, and nothing else', () => {
    expect(isAllowedMobileApiCall('GET', '/triggers')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/triggers?status=active')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/cron-tasks')).toBe(true);
    const trigger = 'faff6514-5c84-4ec1-8009-a3302a3a59f9';
    expect(isAllowedMobileApiCall('POST', `/triggers/${trigger}/pause`)).toBe(true);
    expect(isAllowedMobileApiCall('POST', `/triggers/${trigger}/resume`)).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/cron-tasks/cron-9e518855/pause')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/cron-tasks/cron-9e518855/resume')).toBe(true);

    // Create, cancel, delete, edit.
    expect(isAllowedMobileApiCall('POST', '/triggers')).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/triggers/${trigger}`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/triggers/${trigger}/cancel`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/triggers/${trigger}/delete`)).toBe(false);
    expect(isAllowedMobileApiCall('DELETE', `/triggers/${trigger}`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/cron-tasks')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/cron-tasks/cron-9e518855')).toBe(false);
    expect(isAllowedMobileApiCall('PATCH', '/cron-tasks/cron-9e518855')).toBe(false);
    expect(isAllowedMobileApiCall('DELETE', '/cron-tasks/cron-9e518855')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/cron-tasks/cron-9e518855/delete')).toBe(false);
    // Look-alikes: extra segments, empty ids, a query string, a longer word.
    expect(isAllowedMobileApiCall('POST', `/triggers/${trigger}/pause/extra`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/triggers/a/b/pause`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/triggers//pause')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/triggers/pause')).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/triggers/${trigger}/pause?force=1`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/triggers/${trigger}/resume-all`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/triggers-admin/${trigger}/pause`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/cron-tasks/cron-9e518855/resume/extra')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/cron-tasks/a/b/resume')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/cron-tasks//resume')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/cron-tasks/a%2Fb/pause')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/teams/t1/cron-tasks/cron-9e518855/pause')).toBe(false);
  });

  it('lets the portal list the Crewly channels, and nothing else under /channels', () => {
    expect(isAllowedMobileApiCall('GET', '/channels')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/channels?member=ce-owen-1')).toBe(true);
    // One channel by ref, the notes, and every change stay on the machine.
    expect(isAllowedMobileApiCall('GET', '/channels/education')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/channels/')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/channels-admin')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/channels?x=/../teams')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/channels')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/channels/refresh')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/channels/education/archive')).toBe(false);
  });

  it('lets the portal post in a team channel and make sure one exists, and no other chat write', () => {
    const channel = '2d169a5e-4e7c-45b5-95f9-13799ca7c08d';
    expect(isAllowedMobileApiCall('GET', '/chat/channels?type=channel&teamId=cb2b36a9')).toBe(true);
    expect(isAllowedMobileApiCall('GET', `/chat/channels/${channel}/messages`)).toBe(true);
    expect(isAllowedMobileApiCall('POST', `/chat/channels/${channel}/messages`)).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/team/ensure')).toBe(true);

    // The other writes under /chat/channels.
    expect(isAllowedMobileApiCall('POST', '/chat/channels')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/dm/ensure')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/huddle')).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/chat/channels/${channel}`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/chat/channels/${channel}/read`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/chat/channels/${channel}/unread`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/chat/channels/${channel}/members`)).toBe(false);
    expect(isAllowedMobileApiCall('DELETE', `/chat/channels/${channel}`)).toBe(false);
    expect(isAllowedMobileApiCall('PATCH', `/chat/channels/${channel}`)).toBe(false);
    // Look-alikes.
    expect(isAllowedMobileApiCall('POST', '/chat/channels/team/ensure/extra')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/team/ensure?x=1')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/team')).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/chat/channels/${channel}/messages/extra`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/chat/channels/${channel}/extra/messages`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/chat/channels/${channel}/messages?as=agent`)).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels//messages')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/messages')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/team/messages')).toBe(false);
    // Rooms whose ids are not a team channel's: another company, a colleague exchange, a Slack DM.
    expect(isAllowedMobileApiCall('POST', '/chat/channels/external-abc123/messages')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/colleague-pia-leo/messages')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/channels/slack-D0AC7NF5/messages')).toBe(false);
    expect(isAllowedMobileApiCall('POST', `/chat/channels/${channel.toUpperCase()}/messages`)).toBe(false);
    // The legacy chat writes stay off too.
    expect(isAllowedMobileApiCall('POST', '/chat/send')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/chat/reply')).toBe(false);
  });

  it('lets the portal see what a team can run, start a run, look at it and stop it, and nothing else of workflows', () => {
    expect(isAllowedMobileApiCall('GET', '/workflows')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/workflows/teams/8f2c-team_1')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/workflows/runs/0b1e7c52-aa10-4c1e-9c0e-1f2a3b4c5d6e')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/workflows/runs/0b1e7c52-aa10-4c1e-9c0e-1f2a3b4c5d6e/stop')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/workflows/content-production/run')).toBe(true);

    // The standard: read it, confirm it, and say what the owner decided about a run. Saving and calibrating stay on the machine.
    expect(isAllowedMobileApiCall('GET', '/workflows/content-production/standard?teamId=8f2c-team_1')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/workflows/content-production/standard/confirm')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/workflows/runs/0b1e7c52-aa10-4c1e-9c0e-1f2a3b4c5d6e/owner-verdict')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/workflows/content-production/standard')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/workflows/content-production/standard?teamId=t1&x=1')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/workflows/content-production/standard/calibrate')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/workflows/content-production/standard/research')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/workflows/runs/a/b/owner-verdict')).toBe(false);

    expect(isAllowedMobileApiCall('POST', '/workflows/content-production/plan')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/workflows/content-production/fit')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/workflows/content-production')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/workflows/runs')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/workflows/runs/a/b')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/workflows/teams/a/b')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/workflows/a/b/run')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/workflows')).toBe(false);
  });

  it('keeps plugin settings, prompts and owner off the relay', () => {
    for (const m of ['GET', 'POST'] as const) {
      expect(isAllowedMobileApiCall(m, '/crewly-plugins/clip-board/settings')).toBe(false);
      expect(isAllowedMobileApiCall(m, '/crewly-plugins/clip-board/prompts')).toBe(false);
      expect(isAllowedMobileApiCall(m, '/crewly-plugins/clip-board/prompts/main')).toBe(false);
      expect(isAllowedMobileApiCall(m, '/crewly-plugins/clip-board/owner')).toBe(false);
    }
    expect(isAllowedMobileApiCall('POST', '/crewly-plugins/clip-board')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/crewly-plugins')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/crewly-plugins/clip-board/install')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/crewly-plugins/jobs/x')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/crewly-plugins//install')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/crewly-plugins/x/y/install')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/crewly-plugins/x/install?force=1')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/crewly-plugins/../settings/install')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/crewly-plugins/x/settings?a=/install')).toBe(false);
  });

  it('lets the portal use a Marketplace app template on this machine, and nothing else of the template surface', () => {
    expect(isAllowedMobileApiCall('POST', '/apps/templates/tpl-abcdefghij/use')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/apps/templates//use')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/apps/templates/tpl-abcdefghij/unlist')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/apps/abcdefghij/template-request')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/apps/publish')).toBe(false);
  });

  it('keeps the rest of the skill and marketplace surface off the relay', () => {
    expect(isAllowedMobileApiCall('GET', '/skill-setup/find?query=x')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/marketplace/submit')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/marketplace/x/install')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/skills/x/execute')).toBe(false);
  });
});

describe('remote MCP servers over the relay', () => {
  const SECRET_URL = 'https://crm-600.zohomcp.com/mcp/SECRETKEY123/message';

  it('allows list, add, test, rename, remove and the per-server allowlist', () => {
    expect(isAllowedMobileApiCall('GET', '/connectors/remote-mcp')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/connectors/access')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/connectors/remote-mcp')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/connectors/remote-mcp/catalog')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/connectors/remote-mcp/agents')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/connectors/remote-mcp/check')).toBe(true);
    for (const action of ['test', 'rename', 'remove', 'access', 'authorize', 'update']) {
      expect(isAllowedMobileApiCall('POST', `/connectors/remote-mcp/zoho/${action}`)).toBe(true);
    }
  });

  it('does not open anything else under /connectors', () => {
    // The connector-wide allowlist (Google, Canva, …) stays machine-only.
    expect(isAllowedMobileApiCall('POST', '/connectors/access/google')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/connectors/access/mcp:zoho')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/connectors/access/x')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/connectors/remote-mcp/zoho')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/connectors/remote-mcp//test')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/connectors/remote-mcp/zoho/other')).toBe(false);
    // The agent proxy is agents-only and never reachable over the relay.
    expect(isAllowedMobileApiCall('POST', '/connectors/remote-mcp/zoho/mcp')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/connectors/remote-mcpx')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/connectors/google/token')).toBe(false);
  });

  it('drops the query string of a connector path in logs', () => {
    expect(pathForLog('/connectors/remote-mcp?url=SECRET')).toBe('/connectors/remote-mcp');
    expect(pathForLog('/teams?x=1')).toBe('/teams?x=1');
  });

  it('forwards the add body but never logs it', async () => {
    const lines: unknown[] = [];
    const capture = (...args: unknown[]) => { lines.push(args); };
    const logger = { info: capture, warn: capture, error: capture, debug: capture } as unknown as typeof SILENT;
    const { sync, sent, emit } = makeSync();
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: { id: 'zoho', urlMasked: 'https://crm-600.zohomcp.com/…' } }), { status: 201 }))
      .mockRejectedValueOnce(new Error('ECONNREFUSED')) as unknown as typeof fetch;
    const svc = new MobileApiRelayService({ cloudSync: sync, webPort: 8787, fetchImpl, logger });
    svc.start();

    const body = { label: 'Zoho', url: SECRET_URL, provider: 'zoho' };
    emit({ type: 'api_request', from: 'portal', payload: { id: 'm1', method: 'POST', path: '/connectors/remote-mcp', body } });
    await flush();
    // Local API unreachable on the second add: the failure is logged, the body is not.
    emit({ type: 'api_request', from: 'portal', payload: { id: 'm2', method: 'POST', path: '/connectors/remote-mcp', body } });
    await flush();
    // Blocked, with the secret in the query string.
    emit({ type: 'api_request', from: 'portal', payload: { id: 'm3', method: 'GET', path: `/connectors/other?url=${SECRET_URL}`, body } });
    await flush();

    expect((fetchImpl as unknown as jest.Mock).mock.calls[0][1].body).toBe(JSON.stringify(body));
    expect(sent.map((m) => (m.payload as { status: number }).status)).toEqual([201, 502, 403]);
    expect(lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(lines)).not.toContain('SECRETKEY');
  });
});

describe('isAllowedMobileApiCall — runtime logins (portal Limits page)', () => {
  it('lets the owner see logins, add one, sign it in, cancel and remove', () => {
    expect(isAllowedMobileApiCall('GET', '/system/runtime-fallback')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/claude-accounts')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/claude-accounts/work/login')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/claude-accounts/work/remove')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/runtime-accounts')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/runtime-accounts/codex-cli/work/login')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/runtime-accounts/codex-cli/work/remove')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/system/runtime-fallback/logins/claude-code/work')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/logins/claude-code/_main')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/logins/claude-code/work/code')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/logins/claude-code/work/cancel')).toBe(true);
  });

  it('carries an API key (sealed: the routes refuse one in the open) and what to seal it with', () => {
    expect(isAllowedMobileApiCall('GET', '/system/runtime-fallback/key-box')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/claude-accounts/work/api-key')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/antigravity-api-key')).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/system/runtime-fallback/key-box/x')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/antigravity-api-key/x')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/settings/api-key/anthropic')).toBe(false);
  });

  it("lists the computer's own Ollama models, and calls no other address for a page", () => {
    expect(isAllowedMobileApiCall('GET', '/settings/ollama-models')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/limits/check')).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/limits/check/x')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/settings/ollama-models?baseUrl=http://169.254.169.254')).toBe(false);
  });

  it('keeps settings and smoke tests at the machine', () => {
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/settings')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-smoke-test')).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/logins/claude-code/work/code/extra')).toBe(false);
    expect(isAllowedMobileApiCall('GET', '/system/runtime-fallback/settings')).toBe(false);
  });

  it('lets the IDE the computer serves save a key and the order, and nothing else new', () => {
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/claude-accounts/work/api-key', true)).toBe(true);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/settings', true)).toBe(true);
    expect(isAllowedMobileApiCall('GET', '/system/runtime-fallback/settings', true)).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/settings/extra', true)).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/claude-accounts/a/b/api-key', true)).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-smoke-test', true)).toBe(false);
    expect(isAllowedMobileApiCall('POST', '/system/runtime-fallback/claude-accounts/../settings', true)).toBe(false);
  });
});
