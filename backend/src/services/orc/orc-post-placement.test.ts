/**
 * Tests for the orchestrator post placement (conversation + thread).
 */

import { planOrcPostPlacement, placeOrcPostInDecisionThread, resolveOrcDecisionTarget, DecisionPlacementError, type OrcDecisionPlacementDeps } from './orc-post-placement.js';
import { ORC_REPLY_ROUTE_CONSTANTS } from '../../constants.js';
import type { WorkItem } from '../../types/v2/work-item.types.js';

const NOW = 1_800_000_000_000;
const fresh = (over = {}) => ({ conversationId: 'room-content', slackChannelId: 'C0CT', slackThreadTs: '1790.1', slackThreadKey: 'C0CT:1790.1', receivedAt: NOW - 60_000, ...over });
const stale = (over = {}) => fresh({ receivedAt: NOW - ORC_REPLY_ROUTE_CONSTANTS.ORIGIN_TTL_MS - 1000, ...over });

function workItemFrom(over: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'wi-1',
    title: 'MCP page',
    status: 'running',
    target: 'ce-owen',
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    startedAt: new Date(NOW - 3_000_000).toISOString(),
    metadata: { origin: { kind: 'owner', conversationId: 'room-ce', slackChannelId: 'C0CE', threadTs: '1780.9' } },
    ...over,
  } as unknown as WorkItem;
}

describe('planOrcPostPlacement', () => {
  it('keeps a Slack thread the caller named', () => {
    const p = planOrcPostPlacement({ requestedSlackThread: 'C0X:1.2', routedConversationId: 'room-x', origin: fresh(), ownerDmConversationId: 'dm', now: NOW });
    expect(p).toEqual(expect.objectContaining({ via: 'named-thread', conversationId: 'room-x', slackThread: 'C0X:1.2' }));
  });

  it('a relay of a work item goes to the work item\'s owner thread, not the last origin', () => {
    const p = planOrcPostPlacement({ routedConversationId: 'room-content', origin: stale(), workItem: workItemFrom(), ownerDmConversationId: 'dm', now: NOW });
    expect(p.via).toBe('work-item');
    expect(p.conversationId).toBe('room-ce');
    expect(p.slackThread).toBe('C0CE:1780.9');
  });

  it('answers in the fresh turn origin\'s Slack thread (it used to land top-level)', () => {
    const p = planOrcPostPlacement({ routedConversationId: 'room-content', origin: fresh(), ownerDmConversationId: 'dm', now: NOW });
    expect(p).toEqual(expect.objectContaining({ via: 'origin-thread', conversationId: 'room-content', slackThread: 'C0CT:1790.1' }));
  });

  it('a stale origin with nothing named goes to the owner DM, not the last active channel', () => {
    const p = planOrcPostPlacement({ routedConversationId: 'room-content', origin: stale(), ownerDmConversationId: 'dm', now: NOW });
    expect(p).toEqual(expect.objectContaining({ via: 'owner-dm', conversationId: 'dm' }));
    expect(p.slackThread).toBeUndefined();
  });

  it('a stale origin that already is the owner DM stays', () => {
    const p = planOrcPostPlacement({ routedConversationId: 'dm', origin: stale({ conversationId: 'dm' }), ownerDmConversationId: 'dm', now: NOW });
    expect(p.via).toBe('unchanged');
  });

  it('a conversation the caller named is never swapped for the DM, and takes no stale thread', () => {
    const p = planOrcPostPlacement({ requestedConversationId: 'room-content', routedConversationId: 'room-content', origin: stale(), ownerDmConversationId: 'dm', now: NOW });
    expect(p).toEqual({ conversationId: 'room-content', via: 'unchanged', reason: expect.any(String) });
  });

  it('without a known owner DM a stale origin is left as routed', () => {
    const p = planOrcPostPlacement({ routedConversationId: 'room-content', origin: stale(), ownerDmConversationId: null, now: NOW });
    expect(p.via).toBe('unchanged');
  });
});

describe('placeOrcPostInDecisionThread (D-890, 2026-10-19)', () => {
  const card = { id: 'D-890', asker: 'crewly-orc', slackChannelId: 'D0ORC', threadTs: '111.1' };
  const deps = (over: Partial<OrcDecisionPlacementDeps> = {}): OrcDecisionPlacementDeps => ({
    promptReference: () => ({ reference: { decisionId: 'D-890' }, marker: '[DECISION D-890]' }),
    lastDelivered: () => '[DECISION D-890] The owner chose "a" …',
    decision: async (id) => (id === 'D-890' ? card : null),
    conversationOfSlackThread: async (ch) => (ch === 'D0ORC' ? { conversationId: 'orc-dm' } : null),
    ...over,
  });

  it('puts the answer to the decision just delivered in the card thread, not the previous turn\'s room', async () => {
    expect(await placeOrcPostInDecisionThread({ session: 'crewly-orc' }, deps())).toEqual({ conversationId: 'orc-dm', thread: 'D0ORC:111.1', decisionId: 'D-890' });
  });

  it('follows a decision the post names (reply --decision), whatever was delivered last', async () => {
    const d = deps({ promptReference: () => undefined, lastDelivered: () => '[CHAT:x] hi' });
    expect((await placeOrcPostInDecisionThread({ session: 'crewly-orc', decisionId: 'd-890' }, d))?.thread).toBe('D0ORC:111.1');
  });

  it('leaves the post alone when something else arrived after the decision note, or it is a cross-post', async () => {
    expect(await placeOrcPostInDecisionThread({ session: 'crewly-orc' }, deps({ lastDelivered: () => '[CHAT:abc] owner: next topic' }))).toBeNull();
    expect(await placeOrcPostInDecisionThread({ session: 'crewly-orc', crossPost: true }, deps())).toBeNull();
  });

  it('never uses a decision the orchestrator did not ask, or one with no card thread', async () => {
    expect(await placeOrcPostInDecisionThread({ session: 'crewly-orc' }, deps({ decision: async () => ({ ...card, asker: 'pia', requestedBy: 'pia' }) }))).toBeNull();
    expect(await placeOrcPostInDecisionThread({ session: 'crewly-orc' }, deps({ decision: async () => ({ id: 'D-890', asker: 'crewly-orc' }) }))).toBeNull();
    expect(await placeOrcPostInDecisionThread({ session: 'crewly-orc' }, deps({ conversationOfSlackThread: async () => null }))).toBeNull();
  });
});

describe('a post that NAMES a decision is never placed anywhere but its card thread (2026-12-02)', () => {
  const card = { id: 'D-178', asker: 'crewly-orc', slackChannelId: 'D0ORC', threadTs: '222.2' };
  const deps = (over: Partial<OrcDecisionPlacementDeps> = {}): OrcDecisionPlacementDeps => ({
    promptReference: () => undefined,
    lastDelivered: () => '[CHAT:colleague-crewly-orc-1] hello',
    decision: async (id) => (id === 'D-178' ? card : null),
    conversationOfSlackThread: async (ch) => (ch === 'D0ORC' ? { conversationId: 'orc-dm' } : null),
    ...over,
  });
  const named = { session: 'crewly-orc', decisionId: 'D-178' };

  it('refuses a card that does not exist', async () => {
    await expect(placeOrcPostInDecisionThread({ ...named, decisionId: 'D-999' }, deps())).rejects.toBeInstanceOf(DecisionPlacementError);
  });

  it('refuses a card someone else asked', async () => {
    await expect(placeOrcPostInDecisionThread(named, deps({ decision: async () => ({ ...card, asker: 'pia' }) }))).rejects.toThrow(/not asked by you/);
  });

  it('refuses a card with no thread of its own', async () => {
    await expect(placeOrcPostInDecisionThread(named, deps({ decision: async () => ({ id: 'D-178', asker: 'crewly-orc' }) }))).rejects.toThrow(/no Slack thread/);
  });

  it('refuses a card whose thread is not tied to a conversation, instead of falling back', async () => {
    await expect(placeOrcPostInDecisionThread(named, deps({ conversationOfSlackThread: async () => null }))).rejects.toThrow(/NOT delivered/);
  });

  it('a lookup that fails refuses too', async () => {
    await expect(placeOrcPostInDecisionThread(named, deps({ decision: async () => { throw new Error('boom'); } }))).rejects.toBeInstanceOf(DecisionPlacementError);
  });

  it('places a good card in its own thread', async () => {
    expect(await placeOrcPostInDecisionThread(named, deps())).toEqual({ conversationId: 'orc-dm', thread: 'D0ORC:222.2', decisionId: 'D-178' });
  });

  it('resolveOrcDecisionTarget: a thread with no conversation still gives the Slack thread', async () => {
    const t = await resolveOrcDecisionTarget('d-178', 'crewly-orc', deps({ conversationOfSlackThread: async () => null }));
    expect(t).toEqual({ ok: true, decisionId: 'D-178', slackChannelId: 'D0ORC', threadTs: '222.2', thread: 'D0ORC:222.2' });
  });
});
