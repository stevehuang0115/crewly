import { IDE_LOCAL_CONSTANTS } from '../../constants.js';
import { ChatV2RelayAdapter } from '../chat-v2/chat-v2.relay-adapter.service.js';
import type { ChatV2Service } from '../chat-v2/chat-v2.service.js';
import { MobileApiRelayService } from '../cloud/mobile-api-relay.service.js';
import { RelayLoopbackService } from './relay-loopback.service.js';

const quiet = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as never;
const MACHINE = { queueId: 'machine-1', deviceName: 'My Mac' };
const inner = (payload: string) => JSON.parse(payload) as { type: string; data: Record<string, unknown>; fromDeviceName: string };

describe('RelayLoopbackService', () => {
  let relay: RelayLoopbackService;
  beforeEach(() => {
    relay = new RelayLoopbackService({ machine: async () => MACHINE });
  });

  describe('register', () => {
    it('pairs the browser with this computer, keeping the id it asks for', async () => {
      expect(await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' })).toEqual({ queueId: 'browser-1', peerQueueId: 'machine-1', state: 'paired' });
      const fresh = await relay.register({ role: 'agent', pairingCode: 'abc' });
      expect(fresh.queueId).toMatch(/^[0-9a-f-]{36}$/);
      expect(relay.queueCount()).toBe(2);
    });

    it('refuses a bad body like the relay', async () => {
      await expect(relay.register({ role: 'agent' })).rejects.toMatchObject({ status: 400, error: 'Missing pairingCode' });
      await expect(relay.register({ role: 'boss', pairingCode: 'x' })).rejects.toMatchObject({ status: 400 });
      await expect(relay.register({ role: 'agent', pairingCode: 'x', deviceId: 'no spaces' })).rejects.toMatchObject({ status: 400, error: 'invalid_device_id' });
      await expect(relay.register({ role: 'agent', pairingCode: 'x', deviceId: 'machine-1' })).rejects.toMatchObject({ status: 403 });
    });
  });

  it('lists exactly one computer, online, and the browser paired with it', async () => {
    expect((await relay.devices()).map((d) => [d.sessionId, d.state])).toEqual([['machine-1', 'waiting']]);
    await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
    const devices = await relay.devices();
    expect(devices.filter((d) => d.role === 'orchestrator')).toEqual([
      expect.objectContaining({ sessionId: 'machine-1', state: 'paired', pairedWith: 'browser-1', deviceName: 'My Mac', deviceId: 'machine-1' }),
    ]);
    expect(Date.now() - Date.parse(devices[0].lastHeartbeatAt)).toBeLessThan(5000);
    expect(devices[1]).toMatchObject({ sessionId: 'browser-1', role: 'agent', state: 'paired', pairedWith: 'machine-1' });
  });

  describe('api_request through the real handler', () => {
    const start = (fetchImpl: jest.Mock) => {
      const service = new MobileApiRelayService({ cloudSync: relay as never, webPort: 18788, fetchImpl: fetchImpl as never, logger: quiet });
      service.start();
      return service;
    };

    it('answers an allowed request in the browser queue', async () => {
      const fetchImpl = jest.fn(async () => ({ status: 200, json: async () => ({ success: true, data: [{ id: 't1' }] }) }));
      start(fetchImpl);
      await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
      const waiting = relay.poll('browser-1', undefined, 5000);
      const messageId = await relay.ownerRequest({ targetQueueId: 'machine-1', replyTo: 'browser-1', type: 'api_request', payload: { id: 'r1', method: 'GET', path: '/teams' } });
      expect(typeof messageId).toBe('string');
      const { messages, peerQueueId } = await waiting;
      expect(peerQueueId).toBe('machine-1');
      expect(messages).toHaveLength(1);
      expect(inner(messages[0].payload)).toEqual({ type: 'api_response', data: { id: 'r1', status: 200, body: { success: true, data: [{ id: 't1' }] } }, encrypted: false, fromDeviceName: 'My Mac' });
      expect(fetchImpl).toHaveBeenCalledWith('http://127.0.0.1:18788/api/teams', expect.objectContaining({ method: 'GET' }));
    });

    it('refuses a request outside the allowlist without calling the API', async () => {
      const fetchImpl = jest.fn();
      start(fetchImpl);
      await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
      await relay.ownerRequest({ targetQueueId: 'machine-1', replyTo: 'browser-1', type: 'api_request', payload: { id: 'r2', method: 'POST', path: '/settings/api-token/rotate' } });
      const { messages } = await relay.poll('browser-1', undefined, 2000);
      expect(inner(messages[0].payload).data).toMatchObject({ id: 'r2', status: 403, body: { success: false } });
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  it('runs a chat_request through the real chat adapter and pushes chat events', async () => {
    let broadcast: (channelId: string, event: unknown) => void = () => undefined;
    const service = { listChannels: jest.fn(() => [{ id: 'c1' }]) } as unknown as ChatV2Service;
    const adapter = new ChatV2RelayAdapter({
      service,
      gateway: { onBroadcast: (l) => ((broadcast = l), () => undefined) },
      cloudSync: relay as never,
      logger: quiet,
    });
    adapter.start();
    await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
    await relay.ownerRequest({ targetQueueId: 'machine-1', replyTo: 'browser-1', type: 'chat_request', payload: { id: 'c-req', method: 'listChannels', params: {} } });
    const first = await relay.poll('browser-1', undefined, 2000);
    expect(inner(first.messages[0].payload)).toMatchObject({ type: 'chat_response', data: { id: 'c-req', result: { channels: [{ id: 'c1' }], nextCursor: null } } });
    relay.ack({ queueId: 'browser-1', messageIds: [first.messages[0].id] });

    const held = relay.poll('browser-1', first.messages[0].createdAt, 5000);
    broadcast('c1', { type: 'message', message: { id: 'm1' } });
    const pushed = await held;
    expect(inner(pushed.messages[0].payload)).toMatchObject({ type: 'chat_event', data: { channelId: 'c1', event: { type: 'message' } } });
    adapter.stop();
  });

  it('takes the same requests on /queue/send, answering the queue named in the wrapper', async () => {
    const seen: unknown[] = [];
    relay.on('message', (m) => seen.push(m));
    await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
    await relay.send({ peerQueueId: 'machine-1', payload: JSON.stringify({ type: 'chat_request', data: { id: 'x' }, fromDeviceName: 'browser-1' }) });
    await relay.send({ peerQueueId: 'machine-1', payload: JSON.stringify({ type: 'command', data: {}, fromDeviceName: 'browser-1' }) });
    await relay.send({ peerQueueId: 'machine-1', payload: 'not json' });
    expect(seen).toEqual([expect.objectContaining({ type: 'chat_request', from: '', fromDeviceName: 'browser-1', payload: { id: 'x' } })]);
    await expect(relay.send({ peerQueueId: 'elsewhere', payload: 'x' })).rejects.toMatchObject({ status: 404 });
  });

  describe('owner-request validation', () => {
    it('refuses another machine, a bad type or a bad payload', async () => {
      const ok = { targetQueueId: 'machine-1', replyTo: 'browser-1', type: 'api_request', payload: { id: '1' } };
      await expect(relay.ownerRequest({ ...ok, targetQueueId: 'other' })).rejects.toMatchObject({ status: 404, code: 'machine_not_found' });
      await expect(relay.ownerRequest({ ...ok, type: 'connection_call' })).rejects.toMatchObject({ status: 400, code: 'validation' });
      await expect(relay.ownerRequest({ ...ok, payload: [] })).rejects.toMatchObject({ status: 400 });
      await expect(relay.ownerRequest({ ...ok, replyTo: 'bad id' })).rejects.toMatchObject({ status: 400 });
    });

    it('gives the answer somewhere to land when the queue is not registered yet', async () => {
      relay.on('message', (m: { fromDeviceName: string }) => void relay.sendToPeerQueueId(m.fromDeviceName, 'api_response', { id: '1' }));
      await relay.ownerRequest({ targetQueueId: 'machine-1', replyTo: 'browser-9', type: 'api_request', payload: { id: '1' } });
      expect((await relay.poll('browser-9', undefined, 1000)).messages).toHaveLength(1);
    });
  });

  describe('long poll', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('holds an empty poll without spinning and wakes the moment a message lands', async () => {
      await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
      let settled = false;
      const held = relay.poll('browser-1', undefined, 20_000).then((r) => ((settled = true), r));
      await jest.advanceTimersByTimeAsync(10_000);
      expect(settled).toBe(false);
      expect(relay.waiterCount()).toBe(1);
      expect(jest.getTimerCount()).toBe(1);
      await relay.sendToPeerQueueId('browser-1', 'api_response', { id: 'a' });
      const result = await held;
      expect(result.messages).toHaveLength(1);
      expect(relay.waiterCount()).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('answers empty at the deadline, clamped to the relay ceiling', async () => {
      await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
      let settled = false;
      const held = relay.poll('browser-1', undefined, 10 * 60_000).then((r) => ((settled = true), r));
      await jest.advanceTimersByTimeAsync(IDE_LOCAL_CONSTANTS.MAX_LONG_POLL_MS - 1);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(2);
      expect((await held).messages).toEqual([]);
    });

    it('lets go when the browser goes away', async () => {
      await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
      const gone = new AbortController();
      const held = relay.poll('browser-1', undefined, 20_000, gone.signal);
      await jest.advanceTimersByTimeAsync(10);
      gone.abort();
      expect((await held).messages).toEqual([]);
      expect(relay.waiterCount()).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('answers at once when wait is 0 or something already waits', async () => {
      await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
      expect((await relay.poll('browser-1', undefined, 0)).messages).toEqual([]);
      await relay.sendToPeerQueueId('browser-1', 'api_response', { id: 'a' });
      expect((await relay.poll('browser-1', undefined, 20_000)).messages).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe('queue', () => {
    it('gives each message of a burst its own cursor, so `since` skips none', async () => {
      await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
      for (const id of ['a', 'b', 'c']) await relay.sendToPeerQueueId('browser-1', 'api_response', { id });
      const all = (await relay.poll('browser-1', undefined, 0)).messages;
      expect(new Set(all.map((m) => m.createdAt)).size).toBe(3);
      const after = (await relay.poll('browser-1', all[0].createdAt, 0)).messages;
      expect(after.map((m) => inner(m.payload).data.id)).toEqual(['b', 'c']);
    });

    it('keeps a message until it is acknowledged', async () => {
      await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
      await relay.sendToPeerQueueId('browser-1', 'api_response', { id: 'a' });
      const [m] = (await relay.poll('browser-1', undefined, 0)).messages;
      expect((await relay.poll('browser-1', undefined, 0)).messages).toHaveLength(1);
      expect(relay.ack({ queueId: 'browser-1', messageIds: [m.id] })).toBe(1);
      expect((await relay.poll('browser-1', undefined, 0)).messages).toEqual([]);
    });

    it('answers like the relay for unknown queues and bad acks', async () => {
      await expect(relay.poll('nobody', undefined, 0)).rejects.toMatchObject({ status: 404, error: 'Queue not found' });
      await expect(relay.poll('', undefined, 0)).rejects.toMatchObject({ status: 400 });
      expect(() => relay.ack({ queueId: 'nobody', messageIds: ['x'] })).toThrow('Queue not found');
      expect(() => relay.ack({ queueId: 'x', messageIds: [] })).toThrow('Missing or empty messageIds');
      await expect(relay.sendToPeerQueueId('nobody', 'api_response', {})).rejects.toThrow('Peer queue not found');
      await expect(relay.sendToPeerQueueId('nobody', 'chat_event', {})).resolves.toBeUndefined();
    });

    it('caps a queue nobody reads and forgets idle queues', async () => {
      let now = 1_000_000;
      relay = new RelayLoopbackService({ machine: async () => MACHINE, now: () => now });
      await relay.register({ role: 'agent', pairingCode: 'abc', deviceId: 'browser-1' });
      for (let i = 0; i < IDE_LOCAL_CONSTANTS.MAX_QUEUE_MESSAGES + 5; i++) await relay.sendToPeerQueueId('browser-1', 'chat_event', { i });
      expect((await relay.poll('browser-1', undefined, 0)).messages).toHaveLength(IDE_LOCAL_CONSTANTS.MAX_QUEUE_MESSAGES);
      now += IDE_LOCAL_CONSTANTS.QUEUE_IDLE_MS + 1;
      expect((await relay.devices()).map((d) => d.sessionId)).toEqual(['machine-1']);
    });
  });
});
