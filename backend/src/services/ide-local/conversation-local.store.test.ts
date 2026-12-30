import type { IngestUpsert } from '../cloud/conversation-ingest.contract.js';
import { LocalConversationStore, localAgentSession, parseBefore, toLocalMessage } from './conversation-local.store.js';

const up = (over: Partial<IngestUpsert> = {}): IngestUpsert => ({
  localId: 'm1',
  op: 'upsert',
  channel: { localId: 'ch1', kind: 'dm', name: 'Ella' },
  agentSession: 'dev-ella',
  source: 'crewly-chat',
  direction: 'in',
  senderKind: 'owner',
  sender: { id: 'dev-user-001' },
  text: 'hello',
  contentType: 'text',
  attachments: [],
  createdAt: 1_000,
  localSeq: 0,
  ...over,
});

describe('toLocalMessage', () => {
  it('builds the read-API message the Cloud would from an upload row', () => {
    const m = toLocalMessage(
      up({ mentions: ['dev-ella', 'dev-sam', 'dev-sam'], threadLocalId: 't1', attachments: [{ kind: 'image', mime: 'image/png', size: 3 }] }),
      'inst',
      7,
      2_000,
    );
    expect(m).toEqual({
      id: 'm1',
      agentKey: 'inst:dev-ella',
      agentKeys: ['inst:dev-ella', 'inst:dev-sam'],
      instanceId: 'inst',
      localId: 'm1',
      localSeq: 0,
      channel: { localId: 'ch1', kind: 'dm', name: 'Ella' },
      threadLocalId: 't1',
      source: 'crewly-chat',
      direction: 'in',
      senderKind: 'owner',
      sender: { id: 'dev-user-001', name: '' },
      text: 'hello',
      contentType: 'text',
      attachments: [{ kind: 'image', mime: 'image/png', size: 3, name: '' }],
      createdAt: '1970-01-01T00:00:01.000Z',
      receivedAt: '1970-01-01T00:00:02.000Z',
      cseq: 7,
    });
  });

  it('marks the owner\'s message from the IDE as delivered and cuts very long text', () => {
    const m = toLocalMessage(up({ source: 'cloud-talk', clientMessageId: 'c1', text: 'x'.repeat(70_000) }), 'inst', 1, 1);
    expect(m.delivery).toEqual({ state: 'delivered', at: '1970-01-01T00:00:01.000Z' });
    expect(m.clientMessageId).toBe('c1');
    expect(m.text).toHaveLength(64 * 1024);
    expect(m.truncated).toBe(true);
  });

  it('reads registry names and cursors as the Cloud does', () => {
    expect(localAgentSession('crewly-orc@abc')).toBe('crewly-orc');
    expect(localAgentSession('dev-ella')).toBe('dev-ella');
    expect(parseBefore('1500')).toBe(1500);
    expect(parseBefore('1970-01-01T00:00:01.000Z')).toBe(1000);
    expect(parseBefore('nope')).toBeUndefined();
    expect(parseBefore(undefined)).toBeUndefined();
  });
});

describe('LocalConversationStore', () => {
  let clock: number;
  let store: LocalConversationStore;
  beforeEach(() => {
    clock = 10_000;
    store = new LocalConversationStore('inst', () => clock);
  });

  it('pages a timeline newest first with the Cloud\'s cursor', () => {
    for (let i = 1; i <= 5; i++) store.upsert(up({ localId: `m${i}`, createdAt: i <= 2 ? 100 : i * 100 }), i, true);
    store.upsert(up({ localId: 'other', agentSession: 'dev-sam', createdAt: 900 }), 9, true);
    const first = store.timeline('inst:dev-ella', { limit: 2 });
    expect(first.messages.map((m) => m.id)).toEqual(['m5', 'm4']);
    expect(first.next).toEqual({ before: '1970-01-01T00:00:00.400Z', beforeId: 'm4' });
    const second = store.timeline('inst:dev-ella', { ...first.next!, limit: 2 });
    // m1 and m2 share a millisecond: the position breaks the tie.
    expect(second.messages.map((m) => m.id)).toEqual(['m3', 'm2']);
    const third = store.timeline('inst:dev-ella', { ...second.next!, limit: 2 });
    expect(third.messages.map((m) => m.id)).toEqual(['m1']);
    expect(third.next).toBeNull();
    expect(store.timeline('inst:nobody').messages).toEqual([]);
    expect(store.timeline('inst:dev-ella', { limit: 9999 }).messages).toHaveLength(5);
  });

  it('files a message under every agent it mentions and filters by source', () => {
    store.upsert(up({ localId: 'a', mentions: ['dev-sam'], source: 'slack' }), 1, true);
    store.upsert(up({ localId: 'b', createdAt: 2_000 }), 2, true);
    expect(store.timeline('inst:dev-sam').messages.map((m) => m.id)).toEqual(['a']);
    expect(store.timeline('inst:dev-ella', { sources: ['slack'] }).messages.map((m) => m.id)).toEqual(['a']);
    expect(store.channelMessages('inst', 'ch1').messages.map((m) => m.id)).toEqual(['b', 'a']);
    expect(store.channelMessages('elsewhere', 'ch1').messages).toEqual([]);
    expect(store.latestByAgent().get('inst:dev-ella')?.id).toBe('b');
    expect(store.latestByAgent().get('inst:dev-sam')?.id).toBe('a');
  });

  it('answers a stream with no cursor at once with where it is', async () => {
    expect(await store.stream(undefined, 20_000)).toEqual({ events: [], cseq: 10_000, more: false });
  });

  it('returns what changed after the cursor, oldest first, and replaces an edited message', async () => {
    const m1 = store.upsert(up({ localId: 'm1', clientMessageId: 'c1', source: 'cloud-talk' }), 1);
    clock += 5;
    store.upsert(up({ localId: 'm2' }), 2);
    const all = await store.stream(0, 0);
    expect(all.events.map((e) => [e.type, e.cseq])).toEqual([
      ['message', m1.cseq],
      ['message', 10_005],
    ]);
    expect(all.events[0]).toMatchObject({ clientMessageId: 'c1', message: { id: 'm1' } });
    expect(all.cseq).toBe(10_005);
    clock += 5;
    store.upsert(up({ localId: 'm1', text: 'edited' }), 1);
    const after = await store.stream(all.cseq, 0);
    expect(after.events).toHaveLength(1);
    expect(after.events[0]).toMatchObject({ type: 'message', message: { id: 'm1', text: 'edited' } });
    expect(store.size()).toBe(2);
  });

  it('never hands out a position twice in one millisecond', () => {
    const a = store.upsert(up({ localId: 'a' }), 1);
    const b = store.upsert(up({ localId: 'b' }), 2);
    expect(b.cseq).toBe(a.cseq + 1);
  });

  it('holds a poll until something changes, without spinning', async () => {
    jest.useFakeTimers();
    try {
      const held = store.stream(store.head(), 20_000);
      let done = false;
      void held.then(() => (done = true));
      await jest.advanceTimersByTimeAsync(5_000);
      expect(done).toBe(false);
      expect(jest.getTimerCount()).toBe(1);
      clock += 5_000;
      store.upsert(up({ localId: 'new' }), 3);
      const r = await held;
      expect(r.events.map((e) => (e as { message: { id: string } }).message.id)).toEqual(['new']);
      expect(jest.getTimerCount()).toBe(0);
      expect(store.listenerCount('change')).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('gives the cursor back unchanged at the deadline and when the browser leaves', async () => {
    jest.useFakeTimers();
    try {
      const held = store.stream(99_999_999, 60_000);
      await jest.advanceTimersByTimeAsync(25_000);
      expect(await held).toEqual({ events: [], cseq: 99_999_999, more: false });
      const gone = new AbortController();
      const dropped = store.stream(store.head(), 20_000, gone.signal);
      gone.abort();
      expect(await dropped).toEqual({ events: [], cseq: store.head(), more: false });
      expect(store.listenerCount('change')).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('streams a deletion and other events in order', async () => {
    store.upsert(up({ localId: 'm1', mentions: ['dev-sam'] }), 1);
    const since = store.head();
    expect(store.remove('m1')).toBe(true);
    expect(store.remove('m1')).toBe(false);
    store.pushEvent({ type: 'waiting', op: 'remove', itemId: 'w1' });
    const r = await store.stream(since, 0);
    expect(r.events).toEqual([
      { type: 'delete', cseq: since + 1, instanceId: 'inst', localId: 'm1', agentKeys: ['inst:dev-ella', 'inst:dev-sam'] },
      { type: 'waiting', op: 'remove', itemId: 'w1', cseq: since + 2 },
    ]);
    expect(store.timeline('inst:dev-ella').messages).toEqual([]);
  });

  it('pages a long stream and limits held polls', async () => {
    for (let i = 0; i < 205; i++) store.upsert(up({ localId: `m${i}` }), i);
    const first = await store.stream(0, 0);
    expect(first.events).toHaveLength(200);
    expect(first.more).toBe(true);
    const rest = await store.stream(first.cseq, 0);
    expect(rest.events).toHaveLength(5);
    expect(rest.more).toBe(false);
    const slots = [store.acquire(), store.acquire(), store.acquire(), store.acquire()];
    expect(slots.every(Boolean)).toBe(true);
    expect(store.acquire()).toBeNull();
    slots[0]!();
    slots[0]!();
    expect(store.acquire()).not.toBeNull();
    expect(store.acquire()).toBeNull();
  });

  it('lets a cursor kept from before a restart catch up on loaded history', async () => {
    store.upsert(up({ localId: 'old', createdAt: 5_000 }), 1, true);
    store.upsert(up({ localId: 'newer', createdAt: 9_000 }), 2, true);
    const r = await store.stream(6_000, 0);
    expect(r.events.map((e) => (e as { message: { id: string } }).message.id)).toEqual(['newer']);
    expect(store.findByClientMessageId('nope')).toBeUndefined();
  });
});
