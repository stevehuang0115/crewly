/**
 * Every approval check reads the owner's words through one reader. These tests
 * run each check against a real store: the same words count with the
 * verified-owner mark and are refused without it.
 */

import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { ChatV2Service } from './chat-v2.service.js';
import { openChatDatabase } from './sqlite/chat-db.js';
import { loadChatV2Config } from './config.js';
import { decideDraftSend } from '../whatsapp/whatsapp-draft-gate.js';
import { decideBatchSend } from '../google/docs-comment-gate.js';
import { isOwnerInstallApproval } from '../skill-setup/skill-install-job.service.js';
import { isMoveApproval } from '../../controllers/team-move/team-move.controller.js';
import { isOwnerLoginRequestEvidence } from '../harness/owner-login-request.js';
import { evaluateColdLaunch } from '../orchestrator/commitment-approval-guard.js';

describe('approval checks need the verified-owner mark', () => {
  let db: ReturnType<typeof openChatDatabase>;
  let chat: ChatV2Service;

  beforeEach(() => {
    db = openChatDatabase({ dbPath: ':memory:', inMemory: true, skipIntegrityCheck: true });
    chat = new ChatV2Service({ config: loadChatV2Config({}), db });
  });

  afterEach(() => db.close());

  const say = (content: string, ownerVerified: boolean): void => {
    const channel = chat.ensureChannelForLegacyConversation({ conversationId: 'conv-gate', agentSession: 'crewly-orc' });
    chat.recordTurn({ channelId: channel.id, senderType: 'user', senderId: 'owner', content, ownerVerified, metadata: { source: 'slack', slackUserId: 'U0OWNER' } });
  };
  const reader = (since: number): string[] => chat.getRecentOwnerMessageContents(since);

  const gates: Array<[string, string, () => boolean]> = [
    ['WhatsApp send', '发 W7', () => decideDraftSend({ draft: { seq: 7, code: 'W7', createdAt: Date.now() - 1000, text: 'hi' } as never, agentSession: 'some-agent', now: Date.now(), ownerMessagesSince: reader }).allowed],
    ['Docs comment send', '发 C3', () => decideBatchSend({ batch: { code: 'C3', items: [], updatedAt: Date.now() - 1000, createdAt: 0 } as never, agentSession: 'some-agent', now: Date.now(), ownerMessagesSince: reader }).allowed],
    ['skill install', 'yes, install pdf-tools', () => reader(0).some((m) => isOwnerInstallApproval(m, { id: 'pdf-tools' }))],
    ['harness sign-in', 'log in to claude code', () => reader(0).some((m) => isOwnerLoginRequestEvidence(m, 'claude-code'))],
    ['team move', 'yes, move the team', () => reader(0).some(isMoveApproval)],
    ['team cold launch', 'go ahead', () => evaluateColdLaunch({ team: { members: [{ agentStatus: 'inactive' }] }, recentOwnerMessages: reader(0) }).allowed],
  ];

  it.each(gates)('%s: refuses an unmarked row and takes a marked one', (_name, words, allowed) => {
    say(words, false);
    expect(allowed()).toBe(false);
    say(words, true);
    expect(allowed()).toBe(true);
  });

  it('only the two non-approval readers ask for unverified rows', () => {
    const root = path.resolve(__dirname, '../..');
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    const asking = files.filter((f) => readFileSync(path.join(root, f), 'utf-8').includes('includeUnverified: true'));
    expect(files.length).toBeGreaterThan(500);
    expect(asking.sort()).toEqual(['services/onboarding/onboarding-checklist.factory.ts', 'services/orc/owner-completion-report.wiring.ts']);
  });
});
