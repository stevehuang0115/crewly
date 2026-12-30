import type { ComponentLogger } from '../core/logger.service.js';
import type { TicketListItem } from '../v3/ticket-intake.service.js';
import { LocalConversationStore } from './conversation-local.store.js';
import { LocalWaitingError, validateWaitingAction, WaitingLocalService } from './waiting-local.service.js';

const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as ComponentLogger;

const ticket = (over: Record<string, unknown> = {}): TicketListItem =>
  ({
    id: 'req-1',
    tkt: 'TKT-7',
    title: 'Ship the page',
    description: '',
    column: 'to_review',
    assignee: 'dev-ella',
    reply: { by: 'dev-ella', excerpt: 'Done, see the preview.' },
    submittedAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:00:05.000Z',
    autoAcceptAt: '2026-12-27T10:00:00.000Z',
    rejectCount: 1,
    origin: { threadRef: 'chatv2:ch1:m1' },
    ...over,
  }) as unknown as TicketListItem;

function setup() {
  const state = { clock: 1_800_000_000_000, rows: [ticket()] as TicketListItem[] };
  const store = new LocalConversationStore('inst', () => state.clock);
  const review = {
    verify: jest.fn(async (): Promise<{ ok: true; ticket: never } | { ok: false; reason: 'open_work' }> => ({ ok: true, ticket: {} as never })),
    reject: jest.fn(async (): Promise<{ ok: true; ticket: never } | { ok: false; reason: 'open_work' }> => ({ ok: true, ticket: {} as never })),
  };
  let change: (() => void) | null = null;
  const service = new WaitingLocalService({
    instanceId: 'inst',
    deviceName: async () => 'My Mac',
    listWaiting: async () => state.rows,
    agentNames: async () => new Map([['dev-ella', 'Ella']]),
    review: () => review as never,
    store,
    onTicketChange: (l) => {
      change = l;
      return () => (change = null);
    },
    now: () => state.clock,
    logger: quiet,
  });
  return { state, store, review, service, fire: () => change?.(), subscribed: () => change !== null };
}
const settle = () => new Promise((r) => setImmediate(r));

describe('WaitingLocalService', () => {
  it('lists what is waiting in the Cloud\'s shape', async () => {
    const h = setup();
    h.state.rows.push(ticket({ id: 'req-2', tkt: 'TKT-8', submittedAt: '2026-12-26T11:00:00.000Z', reply: null, assignee: null, origin: null, autoAcceptAt: null }));
    h.state.rows.push(ticket({ id: 'req-3', column: 'doing' }));
    const items = await h.service.list();
    expect(items.map((i) => i.id)).toEqual(['req-2', 'req-1']);
    expect(items[1]).toEqual({
      id: 'req-1',
      instanceId: 'inst',
      deviceName: 'My Mac',
      ticketId: 'req-1',
      tkt: 'TKT-7',
      title: 'Ship the page',
      excerpt: 'Done, see the preview.',
      agentSession: 'dev-ella',
      agentName: 'Ella',
      agentKey: 'inst:dev-ella',
      since: '2026-12-26T10:00:00.000Z',
      autoAcceptAt: '2026-12-27T10:00:00.000Z',
      rejectCount: 1,
      updatedAt: '2026-12-26T10:00:05.000Z',
      threadRef: 'chatv2:ch1:m1',
      stale: false,
      actionable: true,
      action: null,
      cseq: expect.any(Number),
    });
    expect(items[0]).toMatchObject({ agentSession: null, agentName: null, agentKey: null, threadRef: null, autoAcceptAt: null, excerpt: '' });
    // The first read is a listing, not news.
    expect((await h.store.stream(0, 0)).events).toEqual([]);
  });

  it('tells an open stream when a ticket arrives, changes or goes', async () => {
    const h = setup();
    h.service.start();
    h.service.start();
    await h.service.list();
    const since = h.store.head();
    h.state.rows = [ticket({ rejectCount: 2 }), ticket({ id: 'req-9', tkt: 'TKT-9' })];
    h.fire();
    await settle();
    const r = await h.store.stream(since, 0);
    expect(r.events).toHaveLength(2);
    expect(r.events[0]).toMatchObject({ type: 'waiting', op: 'upsert', item: { id: 'req-1', rejectCount: 2 } });
    expect((r.events[0] as unknown as { item: { cseq: number } }).item.cseq).toBe(r.events[0]!.cseq);
    expect(r.events[1]).toMatchObject({ type: 'waiting', op: 'upsert', item: { id: 'req-9' } });
    h.state.rows = [ticket({ rejectCount: 2 })];
    h.fire();
    await settle();
    const gone = await h.store.stream(r.cseq, 0);
    expect(gone.events).toEqual([{ type: 'waiting', op: 'remove', itemId: 'req-9', instanceId: 'inst', ticketId: 'req-9', reason: 'gone', cseq: expect.any(Number) }]);
    // Nothing changed: no news.
    h.fire();
    await settle();
    expect((await h.store.stream(gone.cseq, 0)).events).toEqual([]);
    h.service.stop();
    expect(h.subscribed()).toBe(false);
  });

  it('does not read tickets on a change before anyone has looked', async () => {
    const h = setup();
    const listWaiting = jest.fn(async () => h.state.rows);
    const service = new WaitingLocalService({ instanceId: 'inst', deviceName: async () => 'My Mac', listWaiting, review: () => null, store: h.store, onTicketChange: (l) => (l(), () => undefined), logger: quiet });
    service.start();
    await settle();
    expect(listWaiting).not.toHaveBeenCalled();
  });

  it('accepts a ticket through the review service and reports it resolved', async () => {
    const h = setup();
    await h.service.list();
    const since = h.store.head();
    h.review.verify.mockImplementation(async () => {
      h.state.rows = [];
      return { ok: true, ticket: {} as never };
    });
    const done = await h.service.act('req-1', { kind: 'accept', clientActionId: 'a-1' });
    expect(h.review.verify).toHaveBeenCalledWith('req-1');
    expect(done.action).toEqual({ id: expect.any(String), kind: 'accept', state: 'sent', at: new Date(h.state.clock).toISOString(), clientActionId: 'a-1' });
    expect(done.item).toMatchObject({ id: 'req-1', action: done.action });
    await settle();
    const r = await h.store.stream(since, 0);
    expect(r.events).toEqual([{ type: 'waiting', op: 'remove', itemId: 'req-1', instanceId: 'inst', ticketId: 'req-1', reason: 'resolved', cseq: expect.any(Number) }]);
    expect(await h.service.list()).toEqual([]);
    await expect(h.service.act('req-1', { kind: 'accept' })).rejects.toMatchObject({ status: 404, code: 'item_not_found' });
  });

  it('sends a ticket back with the owner\'s reason', async () => {
    const h = setup();
    const done = await h.service.act('req-1', { kind: 'send_back', reason: 'the header is off' });
    expect(h.review.reject).toHaveBeenCalledWith('req-1', 'the header is off', 'board');
    expect(done.action).toMatchObject({ kind: 'send_back', state: 'sent' });
  });

  it('shows why when the ticket refuses, and keeps it waiting', async () => {
    const h = setup();
    await h.service.list();
    const since = h.store.head();
    h.review.verify.mockResolvedValueOnce({ ok: false, reason: 'open_work' });
    const refused = await h.service.act('req-1', { kind: 'accept' });
    expect(refused.action).toMatchObject({ state: 'failed', error: 'Work on this is still running on My Mac. Try again when it has finished.' });
    const r = await h.store.stream(since, 0);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ type: 'waiting', op: 'upsert', item: { id: 'req-1', action: { state: 'failed' } } });
    expect((await h.service.list())[0]!.action).toMatchObject({ state: 'failed' });
    // It can be tried again.
    await expect(h.service.act('req-1', { kind: 'accept' })).resolves.toMatchObject({ action: { state: 'sent' } });
  });

  it('answers "try again" while tickets cannot be read', async () => {
    const h = setup();
    const service = new WaitingLocalService({ instanceId: 'inst', deviceName: async () => 'My Mac', listWaiting: async () => Promise.reject(new Error('ticket service is not ready')), review: () => null, store: h.store, logger: quiet });
    await expect(service.list()).rejects.toMatchObject({ status: 503, code: 'not_ready' });
  });

  it('refuses when it is not waiting or tickets are not ready', async () => {
    const h = setup();
    await expect(h.service.act('nope', { kind: 'accept' })).rejects.toBeInstanceOf(LocalWaitingError);
    const notReady = new WaitingLocalService({ instanceId: 'inst', deviceName: async () => 'My Mac', listWaiting: async () => [ticket()], review: () => null, store: h.store, logger: quiet });
    await expect(notReady.act('req-1', { kind: 'accept' })).rejects.toMatchObject({ status: 503, code: 'not_ready' });
  });
});

describe('validateWaitingAction', () => {
  it('validates as the Cloud does', () => {
    expect(validateWaitingAction('accept', undefined)).toEqual({ ok: true, kind: 'accept' });
    expect(validateWaitingAction('accept', { clientActionId: 'a.1' })).toEqual({ ok: true, kind: 'accept', clientActionId: 'a.1' });
    expect(validateWaitingAction('accept', { clientActionId: 'bad id' })).toEqual({ ok: false, error: 'clientActionId must be 1-128 chars of A-Z a-z 0-9 . _ : -' });
    expect(validateWaitingAction('send_back', {})).toEqual({ ok: false, error: 'reason is required' });
    expect(validateWaitingAction('send_back', { reason: '  fix it ' })).toEqual({ ok: true, kind: 'send_back', reason: 'fix it' });
    expect(validateWaitingAction('send_back', { reason: 'x'.repeat(2001) })).toEqual({ ok: false, error: 'reason must be at most 2000 characters' });
  });
});
