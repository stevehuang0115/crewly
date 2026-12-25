import { randomBytes } from 'crypto';
import { SHARED_CONNECTIONS_CONSTANTS } from '../../constants.js';
import { SharedConnectionsInbound, packResult, type SharedConnectionsInboundDeps } from './shared-connections-inbound.service.js';
import type { SharedConnection } from './shared-connections.contract.js';

const listed: SharedConnection = { id: 'footage', label: 'Footage', provider: 'custom', kind: 'local', host: '', machines: { mode: 'all' }, roles: null, hostInstanceId: 'mini', relay: true, rev: 1, createdAt: '' };
const call = { v: 1, callId: 'a'.repeat(32), connectionId: 'footage', fromInstanceId: 'book', session: 'remy', role: 'editor', messages: [{ jsonrpc: '2.0', id: 1, method: 'tools/call' }], batch: false };

describe('SharedConnectionsInbound', () => {
  let shared: SharedConnection | undefined;
  let forward: jest.Mock;
  let send: jest.Mock;
  let sync: jest.Mock;
  let inbound: SharedConnectionsInbound;
  beforeEach(() => {
    shared = { ...listed };
    forward = jest.fn(async () => ({ status: 200, body: { id: 1, result: 'ok' } }));
    send = jest.fn(async () => undefined);
    sync = jest.fn(async () => undefined);
    inbound = new SharedConnectionsInbound({
      relay: { on: jest.fn(), off: jest.fn(), sendToPeerQueueId: send },
      shared: { sync, onResult: () => true, get: async () => shared, thisInstance: async () => 'mini' },
      servers: { get: async () => ({ id: 'footage', label: 'Footage', url: '', transport: 'stdio', command: 'footage', args: ['serve'], env: {}, createdAt: '' }) },
      stdio: { forward } as unknown as SharedConnectionsInboundDeps['stdio'],
      logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } as never,
    });
  });
  const answered = () => send.mock.calls[0][2] as { status: number; error?: string; body?: unknown };

  it('runs the tool for the calling agent, with a copy of its own, and answers where the signed call says', async () => {
    await inbound.handle({ type: 'connection_call', payload: call, fromDeviceName: 'queue-book' });
    expect(forward).toHaveBeenCalledWith(expect.objectContaining({ command: 'footage' }), 'book/remy', call.messages, false);
    expect(send).toHaveBeenCalledWith('queue-book', 'connection_result', { v: 1, callId: call.callId, status: 200, body: { id: 1, result: 'ok' } });
  });

  it.each([
    ['the owner turned relaying off', { relay: false }],
    ['the calling computer is not on the list', { machines: { mode: 'some' as const, instanceIds: ['air'] } }],
    ['it is installed on another computer', { hostInstanceId: 'air' }],
    ['it is not a tool of this kind', { kind: 'remote' as const }],
  ])('runs nothing when %s, whatever was signed', async (_why, over) => {
    shared = { ...listed, ...over };
    await inbound.handle({ type: 'connection_call', payload: call, fromDeviceName: 'q' });
    expect(forward).not.toHaveBeenCalled();
    expect(answered()).toMatchObject({ status: 403 });
  });

  it('a failure and an answer too large are said, not left hanging', async () => {
    forward.mockRejectedValueOnce(new Error('boom /secret/path'));
    await inbound.handle({ type: 'connection_call', payload: call, fromDeviceName: 'q' });
    expect(answered().error).toBeTruthy();
    expect(answered().error).not.toContain('secret');
    const packed = packResult('c', { status: 200, body: 'x'.repeat(SHARED_CONNECTIONS_CONSTANTS.PACK_OVER_BYTES + 1) });
    expect(packed.gz).toBeTruthy();
    expect(packResult('c', { status: 200, body: randomBytes(1_000_000).toString('hex') })).toMatchObject({ status: 413 });
  });

  it('ignores what is not a call, and reads the list again when Cloud says it changed', async () => {
    await inbound.handle({ type: 'connection_call', payload: { ...call, callId: 'x' }, fromDeviceName: 'q' });
    await inbound.handle({ type: 'connection_call', payload: call });
    expect(send).not.toHaveBeenCalled();
    await inbound.handle({ type: 'connections_changed', payload: { v: 1 } });
    expect(sync).toHaveBeenCalledTimes(1);
  });
});
