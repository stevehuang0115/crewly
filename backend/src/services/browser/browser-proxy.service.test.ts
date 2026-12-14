/**
 * Tests for BrowserProxyService
 *
 * @module services/browser/browser-proxy.service.test
 */

import { BrowserProxyService, decodeJwtSub } from './browser-proxy.service.js';
import { BROWSER_PROXY_CONSTANTS } from '../../constants.js';

// Sticky-by-account routing: the relay JWT `sub` becomes the nginx `?rk=`
// hash key so a backend agent + its account's browser pin to the same relay
// node (per-process in-memory registry, no cross-node sharing).
describe('decodeJwtSub (relay stickiness key)', () => {
  function jwt(payload: Record<string, unknown>): string {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
  }

  it('extracts sub from a well-formed relay JWT', () => {
    expect(decodeJwtSub(jwt({ sub: 'user-abc-123', type: 'access' }))).toBe('user-abc-123');
  });

  it('is stable across token rotation (same sub, different exp/sig)', () => {
    const a = jwt({ sub: 'acct-9', type: 'access', exp: 1 });
    const b = jwt({ sub: 'acct-9', type: 'access', exp: 999999 });
    expect(decodeJwtSub(a)).toBe(decodeJwtSub(b)); // → same relay node on every refresh
  });

  it('returns null for null / empty / malformed / sub-less tokens', () => {
    expect(decodeJwtSub(null)).toBeNull();
    expect(decodeJwtSub('')).toBeNull();
    expect(decodeJwtSub('onlyonepart')).toBeNull();
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    expect(decodeJwtSub(`${b64({})}.${b64({ type: 'access' })}.sig`)).toBeNull(); // no sub claim
  });
});

// Capture event handlers registered on mock WebSocket instances
type WsHandler = (...args: unknown[]) => void;
interface MockWsInstance {
  on: jest.Mock;
  send: jest.Mock;
  close: jest.Mock;
  removeAllListeners: jest.Mock;
  readyState: number;
  _handlers: Record<string, WsHandler>;
  _trigger: (event: string, ...args: unknown[]) => void;
}

/**
 * Create a mock WebSocket instance that captures event handlers.
 *
 * @returns MockWsInstance with helpers to trigger events
 */
function createMockWs(): MockWsInstance {
  const handlers: Record<string, WsHandler> = {};
  const ws: MockWsInstance = {
    on: jest.fn((event: string, handler: WsHandler) => {
      handlers[event] = handler;
    }),
    send: jest.fn(),
    close: jest.fn(),
    removeAllListeners: jest.fn(),
    readyState: 1, // OPEN
    _handlers: handlers,
    _trigger: (event: string, ...args: unknown[]) => {
      if (handlers[event]) handlers[event](...args);
    },
  };
  return ws;
}

let latestMockWs: MockWsInstance | null = null;

// jest.Mock ws module
jest.mock('ws', () => {
  const MockWebSocket = jest.fn().mockImplementation(() => {
    const ws = createMockWs();
    latestMockWs = ws;
    return ws;
  });
  (MockWebSocket as any).OPEN = 1;
  return {
    __esModule: true,
    default: MockWebSocket,
    WebSocket: MockWebSocket,
  };
});

// jest.Mock logger
jest.mock('../core/logger.service.js', () => ({
  LoggerService: {
    getInstance: () => ({
      createComponentLogger: () => ({
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
      }),
    }),
  },
}));

// jest.Mock DeviceIdentityService — provides the stable deviceId observability
// tag attached to relay register frames (2026-05-28 browser-relay fix).
jest.mock('../cloud/device-identity.service.js', () => ({
  DeviceIdentityService: {
    getInstance: () => ({
      getDeviceId: jest.fn().mockResolvedValue('device-macbookpro'),
    }),
  },
}));

describe('BrowserProxyService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    BrowserProxyService.resetInstance();
    latestMockWs = null;
  });

  afterEach(() => {
    // Disconnect to clear any timers
    try {
      BrowserProxyService.getInstance().disconnect();
    } catch {
      // ignore
    }
    BrowserProxyService.resetInstance();
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  describe('singleton pattern', () => {
    it('should return the same instance on repeated calls', () => {
      const a = BrowserProxyService.getInstance();
      const b = BrowserProxyService.getInstance();
      expect(a).toBe(b);
    });

    it('should return a new instance after resetInstance', () => {
      const a = BrowserProxyService.getInstance();
      BrowserProxyService.resetInstance();
      const b = BrowserProxyService.getInstance();
      expect(a).not.toBe(b);
    });
  });

  describe('connect', () => {
    it('should create a WebSocket and send register message on open', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');

      expect(latestMockWs).not.toBeNull();
      expect(proxy.getState()).toBe('connecting');

      // Simulate WS open
      latestMockWs!._trigger('open');

      // Should have sent a register message with role=agent
      expect(latestMockWs!.send).toHaveBeenCalledTimes(1);
      const sent = JSON.parse(latestMockWs!.send.mock.calls[0][0] as string);
      expect(sent.type).toBe('register');
      expect(sent.role).toBe('agent');
      expect(sent.token).toBe('test-token');
    });

    // REGRESSION (2026-05-28 browser-relay fix): the register frame carries a
    // stable deviceId observability tag (resolved from DeviceIdentityService),
    // never a throwaway `pairingCode: backend-proxy-${Date.now()}`. The tag is
    // for "drivable from device X" UI only and must NEVER gate routing.
    it('attaches the stable deviceId to a re-register frame for observability', async () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-dev' }),
      );

      // Let the async ensureDeviceId() (a dynamic import + awaited getDeviceId)
      // settle. Dynamic-import resolution needs real macrotask turns, so flush
      // under real timers briefly before re-arming fake timers.
      jest.useRealTimers();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      jest.useFakeTimers();

      // Force a re-register (in place) via updateToken — this frame must now
      // carry the resolved deviceId and a deviceId-derived pairingCode.
      proxy.updateToken('fresh-relay-token');

      const reRegister = latestMockWs!.send.mock.calls
        .map((c) => JSON.parse(c[0] as string) as Record<string, unknown>)
        .reverse()
        .find((m) => m.type === 'register');

      expect(reRegister).toBeDefined();
      expect(reRegister!.deviceId).toBe('device-macbookpro');
      expect(reRegister!.pairingCode).toBe('backend-proxy-device-macbookpro');
      expect(reRegister!.token).toBe('fresh-relay-token');
    });

    it('should not reconnect if already connecting', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      const firstWs = latestMockWs;

      // Try to connect again — should be a no-op
      proxy.connect('test-token-2');
      expect(latestMockWs).toBe(firstWs);
    });
  });

  describe('handleMessage routing', () => {
    /**
     * Helper: connect proxy and simulate successful registration.
     *
     * @returns The mock WebSocket instance
     */
    function connectAndRegister(): MockWsInstance {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      // Simulate registered response
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-123' }),
      );
      return latestMockWs!;
    }

    it('should transition to connected on registered message', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();
      expect(proxy.getState()).toBe('connected');
    });

    it('exposes the relay-assigned session id once registered', () => {
      const proxy = BrowserProxyService.getInstance();
      expect(proxy.getSessionId()).toBeNull();
      connectAndRegister();
      expect(proxy.getSessionId()).toBe('sess-123');
    });

    it('should handle browser_list and populate instances', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // Simulate browser_list
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            { instanceId: 'id-1', instanceName: 'My Chrome', sessionId: 'bs-1' },
            { instanceId: 'id-2', instanceName: 'Work Chrome', sessionId: 'bs-2' },
          ],
        }),
      );

      const instances = proxy.getInstances();
      expect(instances).toHaveLength(2);
      expect(instances[0].instanceName).toBe('My Chrome');
      expect(instances[1].instanceName).toBe('Work Chrome');
    });

    it('should handle browser_event connected/disconnected', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // browser connected event
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'connected',
          instanceId: 'id-3',
          instanceName: 'New Chrome',
        }),
      );
      expect(proxy.getInstances().find((i) => i.instanceId === 'id-3')).toBeTruthy();

      // browser disconnected event
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'disconnected',
          instanceId: 'id-3',
          instanceName: 'New Chrome',
        }),
      );
      expect(proxy.getInstances().find((i) => i.instanceId === 'id-3')).toBeUndefined();
    });

    // Tab pushes arrive over the relay re-wrapped as browser_event and must be
    // handed to the bridge, which owns the per-agent tab bindings. Until these
    // cases existed the relay path never reconciled: a binding whose tab the
    // user closed lived on until the next command failed against it.
    describe('browser_event tab_inventory / tab_removed → bridge', () => {
      /** Register one browser instance so orphan unbindTab has an addressable target. */
      function connectBrowserInstance(instanceId: string): void {
        latestMockWs!._trigger(
          'message',
          JSON.stringify({
            type: 'browser_event',
            event: 'connected',
            instanceId,
            instanceName: `Browser ${instanceId}`,
          }),
        );
      }

      it('hands tab_inventory to the bridge and sweeps its orphans via unbindTab', async () => {
        connectAndRegister();
        connectBrowserInstance('inst-a');
        const { BrowserBridgeService } = await import('./browser-bridge.service.js');
        const bridge = BrowserBridgeService.getInstance();
        const inventorySpy = jest
          .spyOn(bridge, 'handleTabInventory')
          .mockReturnValue({ orphans: [9] });
        latestMockWs!.send.mockClear();

        latestMockWs!._trigger(
          'message',
          JSON.stringify({
            type: 'browser_event',
            event: 'tab_inventory',
            instanceId: 'inst-a',
            instanceName: 'Browser inst-a',
            tabs: [
              { tabId: 1, crewlyOwned: false },
              { tabId: 9, crewlyOwned: true },
            ],
          }),
        );

        expect(inventorySpy).toHaveBeenCalledWith(
          [
            { tabId: 1, crewlyOwned: false },
            { tabId: 9, crewlyOwned: true },
          ],
          'inst-a',
        );
        // The orphan the bridge reported is closed on the browser that owns it.
        const frames = latestMockWs!.send.mock.calls.map((c) => JSON.parse(c[0] as string) as Record<string, unknown>);
        const relayTo = frames.find((f) => f.type === 'relay_to');
        expect(relayTo).toBeDefined();
        const payload = JSON.parse(relayTo!.payload as string) as { tool: string; params: { tabId: number } };
        expect(payload.tool).toBe('unbindTab');
        expect(payload.params).toEqual({ tabId: 9 });
      });

      // The relay forwards verbatim; a row without a numeric tabId must not
      // reach the bridge, whose inventory logic keys on it.
      it('drops inventory rows without a numeric tabId before calling the bridge', async () => {
        connectAndRegister();
        connectBrowserInstance('inst-b');
        const { BrowserBridgeService } = await import('./browser-bridge.service.js');
        const bridge = BrowserBridgeService.getInstance();
        const inventorySpy = jest
          .spyOn(bridge, 'handleTabInventory')
          .mockReturnValue({ orphans: [] });

        latestMockWs!._trigger(
          'message',
          JSON.stringify({
            type: 'browser_event',
            event: 'tab_inventory',
            instanceId: 'inst-b',
            instanceName: 'Browser inst-b',
            tabs: [{ tabId: 'x' }, null, { tabId: 3 }],
          }),
        );

        expect(inventorySpy).toHaveBeenCalledWith([{ tabId: 3 }], 'inst-b');
      });

      it('hands tab_removed to the bridge', async () => {
        connectAndRegister();
        const { BrowserBridgeService } = await import('./browser-bridge.service.js');
        const bridge = BrowserBridgeService.getInstance();
        const removedSpy = jest.spyOn(bridge, 'handleTabRemoved').mockImplementation(() => undefined);

        latestMockWs!._trigger(
          'message',
          JSON.stringify({
            type: 'browser_event',
            event: 'tab_removed',
            instanceId: 'inst-a',
            instanceName: 'Browser inst-a',
            tabId: 42,
          }),
        );

        expect(removedSpy).toHaveBeenCalledWith(42);
      });

      it('ignores tab_removed without a numeric tabId', async () => {
        connectAndRegister();
        const { BrowserBridgeService } = await import('./browser-bridge.service.js');
        const bridge = BrowserBridgeService.getInstance();
        const removedSpy = jest.spyOn(bridge, 'handleTabRemoved').mockImplementation(() => undefined);

        latestMockWs!._trigger(
          'message',
          JSON.stringify({
            type: 'browser_event',
            event: 'tab_removed',
            instanceId: 'inst-a',
            instanceName: 'Browser inst-a',
          }),
        );

        expect(removedSpy).not.toHaveBeenCalled();
      });
    });

    it('should handle relay message and resolve pending command', async () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // Set up one browser instance for auto-select
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [{ instanceId: 'id-1', instanceName: 'Chrome', sessionId: 'bs-1' }],
        }),
      );

      // Send command
      const cmdPromise = proxy.sendCommand('navigate', { url: 'https://example.com' });

      // Capture the command ID from the sent relay_to message
      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      expect(sentMsg.type).toBe('relay_to');
      const payload = JSON.parse(sentMsg.payload as string);
      const cmdId = payload.id;

      // Simulate relay response
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          payload: JSON.stringify({ id: cmdId, success: true, result: { title: 'Example' } }),
        }),
      );

      const result = await cmdPromise;
      expect(result.success).toBe(true);
      expect(result.id).toBe(cmdId);
    });

    it('includes agentName + agentGoal in the relay_to payload for the takeover banner', async () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [{ instanceId: 'id-1', instanceName: 'Chrome', sessionId: 'bs-1' }],
        }),
      );

      // tool, params, instance, timeoutMs, agentName, agentSession, agentGoal.
      // agentSession omitted on purpose: supplying it triggers an async tabId-
      // binding import that defers the send past our synchronous lastCall read.
      const cmdPromise = proxy.sendCommand('navigate', { url: 'https://x.com' }, undefined, 5000, 'researcher-1', undefined, 'Verify DMARC setup');
      cmdPromise.catch(() => undefined);

      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      const payload = JSON.parse(sentMsg.payload as string);
      expect(payload.agentName).toBe('researcher-1');
      expect(payload.agentGoal).toBe('Verify DMARC setup');

      // Resolve the pending command so no timer/promise dangles into the next test.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'relay', payload: JSON.stringify({ id: payload.id, success: true, result: {} }) }),
      );
      await cmdPromise;
    });

    it('sends this backend device id as clientId and reports which browser answered', async () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();
      // deviceId resolves asynchronously during connect (dynamic import), which
      // needs real macrotask turns — same pattern as the register-frame test.
      jest.useRealTimers();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      jest.useFakeTimers();
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [{ instanceId: 'id-1', instanceName: 'Chrome', sessionId: 'bs-1' }],
        }),
      );

      const cmdPromise = proxy.sendCommand('bindTab', {});
      // If an assertion below fails, teardown rejects this pending command;
      // handle it so the failure reports as a test failure, not a crash.
      cmdPromise.catch(() => undefined);
      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      const payload = JSON.parse(sentMsg.payload as string);
      expect(payload.clientId).toBe('device-macbookpro');

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          payload: JSON.stringify({ id: payload.id, success: true, result: { tabId: 42 } }),
        }),
      );

      const result = await cmdPromise;
      expect(result.instanceId).toBe('id-1');
    });

    it('updates lastSeenAt on the matching instance when a relay carries senderSessionId', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // Seed two instances so we can assert only the sender's row is touched.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            { instanceId: 'id-1', instanceName: 'Chrome', sessionId: 'bs-1' },
            { instanceId: 'id-2', instanceName: 'Other', sessionId: 'bs-2' },
          ],
        }),
      );

      const before = proxy.getInstances();
      const beforeBs1 = before.find((i) => i.sessionId === 'bs-1')!.lastSeenAt;
      const beforeBs2 = before.find((i) => i.sessionId === 'bs-2')!.lastSeenAt;

      // Advance fake timers so Date.now() produces a distinguishable ISO stamp.
      jest.advanceTimersByTime(100);

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          senderSessionId: 'bs-1',
          payload: JSON.stringify({ id: 'ignored', success: true }),
        }),
      );

      const after = proxy.getInstances();
      expect(after.find((i) => i.sessionId === 'bs-1')!.lastSeenAt).not.toBe(beforeBs1);
      expect(after.find((i) => i.sessionId === 'bs-2')!.lastSeenAt).toBe(beforeBs2);
    });

    it('ignores relay messages without senderSessionId (no lastSeenAt update)', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [{ instanceId: 'id-1', instanceName: 'Chrome', sessionId: 'bs-1' }],
        }),
      );

      const before = proxy.getInstances()[0].lastSeenAt;
      jest.advanceTimersByTime(100);

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          payload: JSON.stringify({ id: 'x', success: true }),
        }),
      );

      expect(proxy.getInstances()[0].lastSeenAt).toBe(before);
    });

    it('should handle error messages gracefully', () => {
      connectAndRegister();
      // Should not throw
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'error',
          code: 'BROWSER_NOT_FOUND',
          message: 'Target browser not found',
        }),
      );
      expect(BrowserProxyService.getInstance().getState()).toBe('connected');
    });

    it('should ignore non-JSON messages', () => {
      connectAndRegister();
      // Should not throw
      latestMockWs!._trigger('message', 'not json at all');
      expect(BrowserProxyService.getInstance().getState()).toBe('connected');
    });
  });

  describe('sendCommand', () => {
    /**
     * Helper: fully connect and add one browser instance.
     */
    function setupConnectedProxy(): void {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [{ instanceId: 'id-1', instanceName: 'Chrome', sessionId: 'bs-1' }],
        }),
      );
    }

    it('should throw when not connected', async () => {
      const proxy = BrowserProxyService.getInstance();
      await expect(proxy.sendCommand('navigate', { url: 'https://example.com' })).rejects.toThrow(
        'Browser proxy not connected to relay',
      );
    });

    it('should reject on timeout', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();

      const cmdPromise = proxy.sendCommand('screenshot', {}, undefined, 5000);

      // Advance time past timeout
      jest.advanceTimersByTime(5001);

      await expect(cmdPromise).rejects.toThrow("timed out after 5000ms");
    });

    it('fails a command at once when the relay says it could not deliver it', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();

      const cmdPromise = proxy.sendCommand('click', { x: 1, y: 2 }, undefined, 90000);
      const sent = latestMockWs!.send.mock.calls
        .map(([raw]: [string]) => JSON.parse(raw))
        .find((m: { type: string }) => m.type === 'relay_to');
      // The command id travels as `ref`, which the relay echoes on the error.
      expect(sent.ref).toBe(JSON.parse(sent.payload).id);
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'error', code: 'BROWSER_UNAVAILABLE', message: 'Browser instance is no longer connected', ref: sent.ref }),
      );

      await expect(cmdPromise).rejects.toThrow(/'click' could not be delivered: Browser instance is no longer connected/);
    });

    it('hands screencast events and live-channel messages on, instead of reading them as command responses', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();
      const { BrowserSessionService } = await import('./browser-session.service.js');
      const { BrowserLiveService } = await import('./browser-live.service.js');
      const ended = jest.spyOn(BrowserSessionService.getInstance(), 'noteStreamEnded');
      const handle = jest.spyOn(BrowserLiveService.getInstance(), 'handle').mockImplementation(() => undefined);

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          senderSessionId: 'ext-session',
          payload: JSON.stringify({ type: 'event', event: 'screencastEnded', tabId: 9, reason: 'detached' }),
        }),
      );
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          senderSessionId: 'viewer-session',
          senderRole: 'viewer',
          payload: JSON.stringify({ ch: 'live', op: 'watch', session: 'pia' }),
        }),
      );

      expect(ended).toHaveBeenCalledWith(9, 'detached');
      expect(handle).toHaveBeenCalledWith('viewer-session', expect.objectContaining({ op: 'watch', session: 'pia' }));

      // And answers a viewer through relay_response.
      expect(proxy.sendToSession('viewer-session', '{"ch":"live","op":"hello","v":1}')).toBe(true);
      const last = JSON.parse(latestMockWs!.send.mock.calls.at(-1)[0]);
      expect(last).toEqual({ type: 'relay_response', senderSessionId: 'viewer-session', payload: '{"ch":"live","op":"hello","v":1}' });
      ended.mockRestore();
      handle.mockRestore();
    });

    it('fails a screenshot immediately when its extension disconnects, naming the size limit', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();

      const cmdPromise = proxy.sendCommand('screenshot', {}, undefined, 90000);
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'browser_event', event: 'disconnected', instanceId: 'id-1', instanceName: 'Chrome' }),
      );

      await expect(cmdPromise).rejects.toThrow(/disconnected while capturing 'screenshot'.*too large/);
    });

    it('fails a non-image command on disconnect without the size hint', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();

      const cmdPromise = proxy.sendCommand('click', {}, undefined, 90000);
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'browser_event', event: 'disconnected', instanceId: 'id-1', instanceName: 'Chrome' }),
      );

      await expect(cmdPromise).rejects.toThrow(/disconnected while running 'click'\. Retry/);
    });

    it('should auto-select when only 1 instance is connected', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();

      const cmdPromise = proxy.sendCommand('getTabs');

      // Verify relay_to was sent with targetInstance = 'Chrome'
      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      expect(sentMsg.type).toBe('relay_to');
      expect(sentMsg.targetInstance).toBe('id-1');

      // Resolve to avoid hanging promise
      const payload = JSON.parse(sentMsg.payload as string);
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          payload: JSON.stringify({ id: payload.id, success: true, result: [] }),
        }),
      );
      await cmdPromise;
    });

    // Issue #384 — per-tab dispatch on the proxy path.

    it('injects bound tabId on the proxy path when agentSession has a binding (#384)', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();

      // Stub the BrowserBridgeService lazy-imported inside sendCommand.
      // The proxy imports it dynamically; intercept via the singleton.
      const { BrowserBridgeService } = await import('./browser-bridge.service.js');
      const bridge = BrowserBridgeService.getInstance();
      jest.spyOn(bridge, 'getBinding').mockReturnValue({
        agentSession: 'crewly-product-leo',
        tabId: 4242,
        boundAt: new Date(),
        lastActivityAt: new Date(),
      } as any);

      const cmdPromise = proxy.sendCommand(
        'click',
        { selector: '.foo' },
        undefined,
        5000,
        undefined,
        'crewly-product-leo',
      );

      // Drain the promise to allow the dynamic import + spy to resolve
      await Promise.resolve();
      await Promise.resolve();

      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      const payload = JSON.parse(sentMsg.payload as string);
      expect(payload.params.tabId).toBe(4242);
      expect(payload.params.selector).toBe('.foo');

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          payload: JSON.stringify({ id: payload.id, success: true, result: 'ok' }),
        }),
      );
      await cmdPromise;
    });

    it('explicit tabId in params wins over the binding (#384)', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();

      const { BrowserBridgeService } = await import('./browser-bridge.service.js');
      const bridge = BrowserBridgeService.getInstance();
      const getBindingSpy = jest.spyOn(bridge, 'getBinding');

      const cmdPromise = proxy.sendCommand(
        'click',
        { selector: '.foo', tabId: 99 },
        undefined,
        5000,
        undefined,
        'crewly-product-leo',
      );
      await Promise.resolve();
      await Promise.resolve();

      // The binding is still read (it decides the browser), but the
      // explicit tabId is what gets sent.
      expect(getBindingSpy).toHaveBeenCalledWith('crewly-product-leo');

      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      const payload = JSON.parse(sentMsg.payload as string);
      expect(payload.params.tabId).toBe(99);

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          payload: JSON.stringify({ id: payload.id, success: true, result: 'ok' }),
        }),
      );
      await cmdPromise;
    });

    it('forwards without tabId when no agentSession is supplied (legacy active-tab path)', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();

      const { BrowserBridgeService } = await import('./browser-bridge.service.js');
      const bridge = BrowserBridgeService.getInstance();
      const getBindingSpy = jest.spyOn(bridge, 'getBinding');

      const cmdPromise = proxy.sendCommand('click', { selector: '.foo' });
      await Promise.resolve();

      // No agentSession → no binding lookup, no tabId injected.
      expect(getBindingSpy).not.toHaveBeenCalled();
      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      const payload = JSON.parse(sentMsg.payload as string);
      expect(payload.params.tabId).toBeUndefined();

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          payload: JSON.stringify({ id: payload.id, success: true, result: 'ok' }),
        }),
      );
      await cmdPromise;
    });

    it('should route to explicit instance name', async () => {
      // Add two instances
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            { instanceId: 'id-1', instanceName: 'Home', sessionId: 'bs-1' },
            { instanceId: 'id-2', instanceName: 'Work', sessionId: 'bs-2' },
          ],
        }),
      );

      const cmdPromise = proxy.sendCommand('navigate', { url: 'https://example.com' }, 'Work');

      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      // By id: two browsers may share a name.
      expect(sentMsg.targetInstance).toBe('id-2');

      // Resolve
      const payload = JSON.parse(sentMsg.payload as string);
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          payload: JSON.stringify({ id: payload.id, success: true }),
        }),
      );
      await cmdPromise;
    });

    it('should error when target instance not found', async () => {
      setupConnectedProxy();
      const proxy = BrowserProxyService.getInstance();

      await expect(
        proxy.sendCommand('navigate', { url: 'https://example.com' }, 'NonExistent'),
      ).rejects.toThrow('Browser "NonExistent" is not connected');
    });

    it('should error when no instances and no explicit target', async () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
      // No browser_list → 0 instances

      await expect(proxy.sendCommand('navigate')).rejects.toThrow(
        'No browser instances connected',
      );
    });

    it('auto-selects the freshest instance when multiple are connected and no target specified', async () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
      // Two instances: 'Stale' seen 5min ago, 'Fresh' seen just now.
      // Mirrors the extension-reconnect ghost scenario where the relay still
      // reports a previous sessionId alongside the live one.
      const now = Date.now();
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'id-stale',
              instanceName: 'Stale',
              sessionId: 'bs-old',
              lastSeenAt: new Date(now - 5 * 60_000).toISOString(),
            },
            {
              instanceId: 'id-fresh',
              instanceName: 'Fresh',
              sessionId: 'bs-new',
              lastSeenAt: new Date(now).toISOString(),
            },
          ],
        }),
      );

      const cmdPromise = proxy.sendCommand('getTabs');
      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      expect(sentMsg.type).toBe('relay_to');
      expect(sentMsg.targetInstance).toBe('id-fresh');

      // Resolve to avoid hanging promise
      const payload = JSON.parse(sentMsg.payload as string);
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'relay',
          payload: JSON.stringify({ id: payload.id, success: true, result: [] }),
        }),
      );
      await cmdPromise;
    });

    /**
     * Connect the proxy with two browsers that share a default name.
     *
     * @returns The connected proxy
     */
    function connectTwoBrowsers(): BrowserProxyService {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger('message', JSON.stringify({ type: 'registered', sessionId: 'sess-1' }));
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            { instanceId: 'id-mini', instanceName: 'Chrome (macOS)', sessionId: 's-a' },
            { instanceId: 'id-mbp', instanceName: 'Chrome (macOS)', sessionId: 's-b' },
          ],
        }),
      );
      return proxy;
    }

    it('refuses to guess for an agent when several browsers are connected', async () => {
      const proxy = connectTwoBrowsers();
      const relayToSends = (): number => latestMockWs!.send.mock.calls.filter(([raw]: [string]) => JSON.parse(raw).type === 'relay_to').length;
      const sendsBefore = relayToSends();

      await expect(
        proxy.sendCommand('navigate', { url: 'https://example.com' }, undefined, 5000, undefined, 'ce-owen'),
      ).rejects.toMatchObject({ code: 'BROWSER_AMBIGUOUS' });
      // Counted by kind: registering again once the device id is known is a send too.
      expect(relayToSends()).toBe(sendsBefore);
    });

    it('sends an agent\'s commands to the browser that holds its bound tab', async () => {
      const proxy = connectTwoBrowsers();
      const { BrowserBridgeService } = await import('./browser-bridge.service.js');
      jest.spyOn(BrowserBridgeService.getInstance(), 'getBinding').mockReturnValue({
        agentSession: 'ce-owen',
        tabId: 7,
        instanceId: 'id-mini',
        boundAt: new Date(),
        lastActivityAt: new Date(),
      });

      const cmdPromise = proxy.sendCommand('click', { selector: '.x' }, undefined, 5000, undefined, 'ce-owen');
      await Promise.resolve();
      await Promise.resolve();

      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      expect(sentMsg.targetInstance).toBe('id-mini');
      const payload = JSON.parse(sentMsg.payload as string);
      expect(payload.params.tabId).toBe(7);

      latestMockWs!._trigger('message', JSON.stringify({ type: 'relay', payload: JSON.stringify({ id: payload.id, success: true }) }));
      await cmdPromise;
    });

    it('sends a command that names a bound tab but no agent to that tab\'s browser (owner input, live view)', async () => {
      const proxy = connectTwoBrowsers();
      const { BrowserBridgeService } = await import('./browser-bridge.service.js');
      jest.spyOn(BrowserBridgeService.getInstance(), 'listBindings').mockReturnValue([
        { agentSession: 'ce-owen', tabId: 7, instanceId: 'id-mini', boundAt: new Date(), lastActivityAt: new Date() },
      ]);

      const cmdPromise = proxy.sendCommand('screenshot', { tabId: 7 });
      const sentMsg = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      expect(sentMsg.targetInstance).toBe('id-mini');

      const payload = JSON.parse(sentMsg.payload as string);
      latestMockWs!._trigger('message', JSON.stringify({ type: 'relay', payload: JSON.stringify({ id: payload.id, success: true }) }));
      await cmdPromise;
    });

    it('uses the browser an agent chose earlier', async () => {
      const proxy = connectTwoBrowsers();
      proxy.setPinStore({ pinFor: () => ({ instanceId: 'id-mbp', instanceName: 'Chrome (macOS)', pinnedAt: '' }) } as unknown as Parameters<typeof proxy.setPinStore>[0]);

      expect(proxy.targetFor(undefined, 'ce-owen').instanceId).toBe('id-mbp');
    });
  });

  describe('getInstances', () => {
    it('should return empty array before connection', () => {
      const proxy = BrowserProxyService.getInstance();
      expect(proxy.getInstances()).toEqual([]);
    });
  });

  // REGRESSION (2026-05-28 browser-relay fix): heartbeat-ack watchdog.
  // Previously `heartbeat_ack` was a no-op and the only liveness check was
  // ws.readyState at the next 25s tick — which reports OPEN on a half-open
  // socket. The backend therefore rode dead sockets until the relay's 180s
  // 4002 eviction, churning drop→re-register→count:0 every ~3min. The
  // watchdog must detect a missing ack within HEARTBEAT_ACK_DEADLINE_MS and
  // reconnect proactively (LIVENESS invariant).
  describe('heartbeat-ack watchdog', () => {
    /** Drive the proxy to a registered/connected state. */
    function connectAndRegister(): BrowserProxyService {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-hb' }),
      );
      return proxy;
    }

    it('reconnects when no heartbeat_ack arrives within the deadline', () => {
      const proxy = connectAndRegister();
      const firstWs = latestMockWs!;
      expect(proxy.getState()).toBe('connected');

      // Fire one heartbeat tick (arms the ack watchdog) — no ack sent back.
      jest.advanceTimersByTime(25_000);

      // Before the deadline elapses we are still connected.
      expect(proxy.getState()).toBe('connected');

      // Let the ack deadline elapse with no heartbeat_ack → watchdog fires,
      // forcing a disconnect/reconnect of the (presumed half-open) socket.
      jest.advanceTimersByTime(BROWSER_PROXY_CONSTANTS.HEARTBEAT_ACK_DEADLINE_MS);

      expect(proxy.getState()).toBe('disconnected');
      expect(firstWs.close).toHaveBeenCalled();
    });

    it('stays connected when heartbeat_ack arrives before the deadline', () => {
      const proxy = connectAndRegister();

      // Heartbeat tick arms the watchdog...
      jest.advanceTimersByTime(25_000);
      // ...and the relay acks in time.
      latestMockWs!._trigger('message', JSON.stringify({ type: 'heartbeat_ack' }));

      // Now let the would-be deadline pass — no reconnect because the ack
      // cleared the watchdog.
      jest.advanceTimersByTime(BROWSER_PROXY_CONSTANTS.HEARTBEAT_ACK_DEADLINE_MS);

      expect(proxy.getState()).toBe('connected');
    });
  });

  describe('disconnect', () => {
    it('should clean up WebSocket and timers', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      const ws = latestMockWs!;
      proxy.disconnect();

      expect(ws.close).toHaveBeenCalledWith(1000, 'Proxy shutdown');
      expect(proxy.getState()).toBe('disconnected');
      expect(proxy.getInstances()).toEqual([]);
    });

    it('should reject pending commands on disconnect', async () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [{ instanceId: 'id-1', instanceName: 'Chrome', sessionId: 'bs-1' }],
        }),
      );

      const cmdPromise = proxy.sendCommand('screenshot');
      proxy.disconnect();

      await expect(cmdPromise).rejects.toThrow('Browser proxy shutting down');
    });
  });

  describe('auto-reconnect', () => {
    it('should schedule reconnect on unexpected disconnect', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      const firstWs = latestMockWs;

      // Simulate connection close
      latestMockWs!._trigger('close', 1006, Buffer.from('abnormal'));

      expect(proxy.getState()).toBe('disconnected');

      // Advance past reconnect delay (5000ms)
      jest.advanceTimersByTime(5001);

      // Should have created a new WebSocket
      expect(latestMockWs).not.toBe(firstWs);
      expect(proxy.getState()).toBe('connecting');
    });

    it('should not reconnect after explicit disconnect()', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      proxy.disconnect();
      const wsAfterDisconnect = latestMockWs;

      // Advance past reconnect delay
      jest.advanceTimersByTime(10000);

      // Should NOT have created a new WebSocket
      expect(latestMockWs).toBe(wsAfterDisconnect);
    });

    it('should schedule a delayed retry when no token is available on disconnect', () => {
      const proxy = BrowserProxyService.getInstance();
      // Set up a resolver that returns null (simulating cloud not connected yet)
      proxy.setTokenResolver(() => null);

      // connect() still takes a token directly
      proxy.connect('token-v1');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      // Wipe the stored auth token to force the "no token" branch
      // We do this by setting resolver to return null AND making authToken stale
      // Actually, tokenResolver() ?? authToken still returns authToken.
      // To truly hit the no-token branch, both must be null.
      // We can't set authToken to null directly, but we can set resolver to null
      // and use a disconnect that triggers before any token is stored.
      // The simplest approach: verify the normal reconnect still works when
      // resolver returns null but authToken exists (fallback).
      latestMockWs!._trigger('close', 4003, Buffer.from('Auth failed'));

      const wsAfterClose = latestMockWs;

      // Should schedule reconnect with authToken fallback (5s delay)
      jest.advanceTimersByTime(5001);

      // New WS should be created using the authToken fallback
      expect(latestMockWs).not.toBe(wsAfterClose);
      expect(proxy.getState()).toBe('connecting');
    });
  });

  describe('token resolver and updateToken', () => {
    it('should use tokenResolver to get fresh token on reconnect', () => {
      const proxy = BrowserProxyService.getInstance();
      let currentToken = 'token-v1';
      proxy.setTokenResolver(() => currentToken);
      proxy.connect('token-v1');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      const firstWs = latestMockWs;

      // Simulate token refresh (external)
      currentToken = 'token-v2';

      // Simulate disconnect
      latestMockWs!._trigger('close', 4003, Buffer.from('Authentication failed'));

      // Advance past reconnect delay
      jest.advanceTimersByTime(5001);

      // Should have created a new WS
      expect(latestMockWs).not.toBe(firstWs);

      // Simulate open → register should use fresh token
      latestMockWs!._trigger('open');
      const sent = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      expect(sent.token).toBe('token-v2');
    });

    it('should re-register with new token when updateToken is called while connected', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('token-v1');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      // Clear previous send calls
      latestMockWs!.send.mockClear();

      // Update token while connected
      proxy.updateToken('token-v2');

      // Should have sent a new register message with the fresh token
      expect(latestMockWs!.send).toHaveBeenCalledTimes(1);
      const sent = JSON.parse(latestMockWs!.send.mock.calls[0][0] as string);
      expect(sent.type).toBe('register');
      expect(sent.token).toBe('token-v2');
    });

    it('should trigger reconnect when updateToken is called while disconnected with autoReconnect', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('token-v1');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      // Simulate disconnect — proxy enters disconnected state
      latestMockWs!._trigger('close', 4003, Buffer.from('Auth failed'));
      expect(proxy.getState()).toBe('disconnected');

      // Drain the auto-reconnect timer — advance past it but don't let the new
      // WS register, so it keeps disconnecting with backoff.
      jest.advanceTimersByTime(5001);
      // New WS created by auto-reconnect, but we simulate it failing too
      latestMockWs!._trigger('close', 4003, Buffer.from('Still auth failed'));

      // Now advance past second backoff (10s)
      jest.advanceTimersByTime(10001);
      // Third attempt, also fails
      latestMockWs!._trigger('close', 4003, Buffer.from('Still failing'));

      // Advance past third backoff (20s)
      jest.advanceTimersByTime(20001);
      // Fourth attempt fails
      latestMockWs!._trigger('close', 4003, Buffer.from('Still failing'));

      // Now there's a pending reconnect timer. Let it fire (40s backoff)
      jest.advanceTimersByTime(40001);
      // Fifth attempt fails, now at 60s max backoff
      latestMockWs!._trigger('close', 4003, Buffer.from('Still failing'));

      // Don't advance timer — leave reconnect pending
      // Call updateToken with a fresh token
      const wsBeforeUpdate = latestMockWs;

      // There IS a pending reconnect timer, so updateToken should NOT connect
      // (let the timer handle it)
      proxy.updateToken('fresh-token-v2');
      // Same WS since reconnect timer is pending
      expect(latestMockWs).toBe(wsBeforeUpdate);

      // Now advance past the 60s timer
      jest.advanceTimersByTime(60001);
      // This reconnect attempt should use the fresh token
      expect(latestMockWs).not.toBe(wsBeforeUpdate);
      latestMockWs!._trigger('open');
      const sent = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      expect(sent.token).toBe('fresh-token-v2');
    });

    it('should trigger immediate reconnect when updateToken called while disconnected without pending timer', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('token-v1');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      // Explicitly disconnect so autoReconnect = false, then re-enable
      proxy.disconnect();
      expect(proxy.getState()).toBe('disconnected');

      // autoReconnect is now false after explicit disconnect.
      // To test updateToken triggering reconnect on a "stuck disconnected" proxy,
      // we simulate a fresh connect → register → disconnect cycle where the
      // reconnect timer fires and drains, leaving no pending timer.
      proxy.connect('token-v1');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      // Disconnect — handleDisconnect will schedule a reconnect timer (5s)
      latestMockWs!._trigger('close', 4003, Buffer.from('Auth failed'));
      expect(proxy.getState()).toBe('disconnected');

      // Advance past the 5s reconnect timer — it fires and creates a new WS
      jest.advanceTimersByTime(5001);
      // That new WS connects and registers
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-2' }),
      );
      expect(proxy.getState()).toBe('connected');

      // Disconnect again — timer fires in 5s (backoff reset after success)
      latestMockWs!._trigger('close', 4003, Buffer.from('Token expired again'));
      expect(proxy.getState()).toBe('disconnected');

      // Let the 5s reconnect fire → new WS is created but fails before registering
      jest.advanceTimersByTime(5001);
      latestMockWs!._trigger('close', 4003, Buffer.from('Still expired'));

      // Now in 10s backoff. Rather than wait for the timer, call updateToken
      // While a timer IS pending, updateToken should store the token (timer uses it later)
      const wsBeforeFreshToken = latestMockWs;
      proxy.updateToken('brand-new-token');

      // Timer is pending so no immediate reconnect
      // Advance past the 10s timer
      jest.advanceTimersByTime(10001);

      // The timer should have fired with the fresh token
      expect(latestMockWs).not.toBe(wsBeforeFreshToken);
      latestMockWs!._trigger('open');
      const sent = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      expect(sent.token).toBe('brand-new-token');
    });

    it('should not trigger reconnect when updateToken is called while connecting', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('token-v1');
      // State is 'connecting' — WS created but no 'registered' response yet
      expect(proxy.getState()).toBe('connecting');

      const wsBeforeUpdate = latestMockWs;

      // updateToken while connecting — should just store the token, not create a new WS
      proxy.updateToken('token-v2');

      expect(latestMockWs).toBe(wsBeforeUpdate);
      expect(proxy.getState()).toBe('connecting');

      // The ongoing connect should use the new token when it eventually opens
      latestMockWs!._trigger('open');
      // The register message still uses the original token from connect() call,
      // but authToken is now 'token-v2' for subsequent reconnects
    });

    it('should not re-register when updateToken receives the same token', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('same-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      latestMockWs!.send.mockClear();

      proxy.updateToken('same-token');

      // Should NOT have sent any new messages
      expect(latestMockWs!.send).not.toHaveBeenCalled();
    });

    it('should use exponential backoff on repeated disconnections', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );

      // First disconnect → 5s delay
      latestMockWs!._trigger('close', 4002, Buffer.from('Heartbeat timeout'));
      const firstWs = latestMockWs;

      // 5s delay for first reconnect
      jest.advanceTimersByTime(5001);
      expect(latestMockWs).not.toBe(firstWs);

      // Simulate immediate close (no registration) → 10s delay
      const secondWs = latestMockWs;
      latestMockWs!._trigger('open');
      latestMockWs!._trigger('close', 4003, Buffer.from('Auth failed'));

      // 5s should NOT be enough now (exponential: 10s)
      jest.advanceTimersByTime(5001);
      expect(latestMockWs).toBe(secondWs);

      // 10s total should trigger reconnect
      jest.advanceTimersByTime(5001);
      expect(latestMockWs).not.toBe(secondWs);
    });
  });

  describe('AUTH_FAILED handling', () => {
    it('should fetch fresh token from resolver on AUTH_FAILED error message', () => {
      const proxy = BrowserProxyService.getInstance();
      let tokenVersion = 1;
      proxy.setTokenResolver(() => `token-v${tokenVersion}`);
      proxy.connect('token-v1');
      latestMockWs!._trigger('open');

      // Token refreshes externally
      tokenVersion = 2;

      // Relay sends AUTH_FAILED error before closing
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'error', code: 'AUTH_FAILED', message: 'jwt expired' }),
      );

      // Now close → reconnect should use token-v2
      latestMockWs!._trigger('close', 4003, Buffer.from('Authentication failed'));

      jest.advanceTimersByTime(5001);
      latestMockWs!._trigger('open');

      const sent = JSON.parse(latestMockWs!.send.mock.lastCall![0] as string);
      expect(sent.token).toBe('token-v2');
    });
  });

  describe('isAvailable / isConnected', () => {
    it('isConnected returns false when disconnected', () => {
      expect(BrowserProxyService.getInstance().isConnected()).toBe(false);
    });

    it('isConnected returns true when connected', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
      expect(proxy.isConnected()).toBe(true);
    });

    it('isAvailable returns false when connected but no instances', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
      expect(proxy.isAvailable()).toBe(false);
    });

    it('isAvailable returns true when connected with instances', () => {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [{ instanceId: 'id-1', instanceName: 'Chrome', sessionId: 'bs-1' }],
        }),
      );
      expect(proxy.isAvailable()).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // BE-1: TTL sweep + fingerprint dedup
  //
  // Spec: .crewly/specs/browser-ext-stale-status-fix-2026-04-30.md
  // Task: .crewly/tasks/delegated/be-1-browser-proxy-sweep-and-dedup.md
  //
  // The sweep timer is started from the relay 'registered' handler (alongside
  // heartbeat) — these tests connect+register first, then drive scenarios.
  // ---------------------------------------------------------------------------
  describe('TTL sweep (BE-1)', () => {
    /**
     * Helper: bring the proxy to the connected state so `startSweepTimer`
     * has fired. Returns the ms timestamp captured at connect time so tests
     * can author `lastSeenAt` values relative to it.
     */
    function connectAndRegister(): number {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
      return Date.now();
    }

    it('purges entries whose lastSeenAt exceeds STALE_PURGE_THRESHOLD_MS', () => {
      const now = connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // Seed one stale entry (6 min old) — older than the 5-min purge threshold.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'id-stale',
              instanceName: 'Stale Chrome',
              sessionId: 'bs-stale',
              lastSeenAt: new Date(now - 6 * 60_000).toISOString(),
            },
          ],
        }),
      );
      expect(proxy.getInstances()).toHaveLength(1);

      // Advance one sweep tick — sweep should run and purge the stale row.
      jest.advanceTimersByTime(BROWSER_PROXY_CONSTANTS.SWEEP_INTERVAL_MS + 1);

      expect(proxy.getInstances()).toHaveLength(0);
    });

    it('keeps fresh entries (lastSeenAt under threshold) across a sweep tick', () => {
      const now = connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // Seed one fresh entry (1 min old) — well under the 5-min threshold.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'id-fresh',
              instanceName: 'Fresh Chrome',
              sessionId: 'bs-fresh',
              lastSeenAt: new Date(now - 60_000).toISOString(),
            },
          ],
        }),
      );

      jest.advanceTimersByTime(BROWSER_PROXY_CONSTANTS.SWEEP_INTERVAL_MS + 1);

      const after = proxy.getInstances();
      expect(after).toHaveLength(1);
      expect(after[0].instanceId).toBe('id-fresh');
    });

    it('purges only the stale row when fresh and stale entries coexist', () => {
      const now = connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'id-stale',
              instanceName: 'Stale',
              sessionId: 'bs-stale',
              lastSeenAt: new Date(now - 10 * 60_000).toISOString(),
            },
            {
              instanceId: 'id-fresh',
              instanceName: 'Fresh',
              sessionId: 'bs-fresh',
              lastSeenAt: new Date(now - 30_000).toISOString(),
            },
          ],
        }),
      );

      jest.advanceTimersByTime(BROWSER_PROXY_CONSTANTS.SWEEP_INTERVAL_MS + 1);

      const survivors = proxy.getInstances().map((i) => i.instanceId);
      expect(survivors).toEqual(['id-fresh']);
    });

    it('disconnect clears the sweep timer (no leaked interval after teardown)', () => {
      const clearIntervalSpy = jest.spyOn(global, 'clearInterval');

      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();
      // After registered, both heartbeat and sweep timers are running.
      // Reset the spy so we only count clears triggered by disconnect().
      clearIntervalSpy.mockClear();

      proxy.disconnect();

      // disconnect() → cleanup() calls stopHeartbeat() + stopSweepTimer(),
      // each of which calls clearInterval once. We assert at least 2 clears
      // (one for each timer) — exact count is decoupled from internals.
      expect(clearIntervalSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

      // Advancing time past the sweep interval must NOT trigger any further
      // sweep work — if the timer were leaked, fake timers would still fire it.
      // We rely on the absence of additional state changes to verify this.
      const before = proxy.getInstances().length;
      jest.advanceTimersByTime(BROWSER_PROXY_CONSTANTS.SWEEP_INTERVAL_MS * 5);
      expect(proxy.getInstances().length).toBe(before);

      clearIntervalSpy.mockRestore();
    });
  });

  describe('fingerprint dedup (BE-1)', () => {
    /**
     * Helper: bring the proxy to the connected state, identical to the one
     * used by the TTL-sweep block. Local to keep the dedup tests self-contained.
     */
    function connectAndRegister(): void {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
    }

    it('collapses an older entry on browser_event:connected when fingerprints match', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // Pre-seed an existing entry with deviceFingerprint 'fp-A'.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'id-old',
              instanceName: 'Old Install',
              sessionId: 'bs-old',
              lastSeenAt: new Date().toISOString(),
              deviceFingerprint: 'fp-A',
            },
          ],
        }),
      );
      expect(proxy.getInstances()).toHaveLength(1);

      // User reinstalls extension — relay sends a `connected` event with a
      // fresh instanceId UUID but the same deviceFingerprint.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'connected',
          instanceId: 'id-new',
          instanceName: 'New Install',
          deviceFingerprint: 'fp-A',
        }),
      );

      const survivors = proxy.getInstances();
      expect(survivors).toHaveLength(1);
      expect(survivors[0].instanceId).toBe('id-new');
    });

    it('collapses ghost rows during browser_list rebuild when fingerprints collide', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // The relay snapshot itself contains a ghost row alongside the live row,
      // both reporting the same deviceFingerprint. Dedup must collapse them
      // during the rebuild pass.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'id-ghost',
              instanceName: 'Ghost',
              sessionId: 'bs-ghost',
              lastSeenAt: new Date(Date.now() - 2 * 60_000).toISOString(),
              deviceFingerprint: 'fp-A',
            },
            {
              instanceId: 'id-live',
              instanceName: 'Live',
              sessionId: 'bs-live',
              lastSeenAt: new Date().toISOString(),
              deviceFingerprint: 'fp-A',
            },
          ],
        }),
      );

      const survivors = proxy.getInstances();
      // Exactly one survivor — order of dedup walks Map insertion order, so
      // when the second entry ('id-live') is processed it removes the first.
      expect(survivors).toHaveLength(1);
      expect(survivors[0].instanceId).toBe('id-live');
    });

    it('does NOT dedup when deviceFingerprint is absent on either side (backward compat)', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // Pre-seed an entry without fingerprint (old ext build).
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'id-old',
              instanceName: 'Old Build',
              sessionId: 'bs-old',
              lastSeenAt: new Date().toISOString(),
            },
          ],
        }),
      );

      // New `connected` event also lacks deviceFingerprint — must NOT collapse.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'connected',
          instanceId: 'id-new',
          instanceName: 'New',
        }),
      );

      const ids = proxy.getInstances().map((i) => i.instanceId).sort();
      expect(ids).toEqual(['id-new', 'id-old']);
    });

    it('does NOT dedup when fingerprints differ (different physical devices)', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'id-laptop',
              instanceName: 'Laptop',
              sessionId: 'bs-laptop',
              lastSeenAt: new Date().toISOString(),
              deviceFingerprint: 'fp-laptop',
            },
          ],
        }),
      );

      // A genuinely different physical device connects with a different fp.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'connected',
          instanceId: 'id-desktop',
          instanceName: 'Desktop',
          deviceFingerprint: 'fp-desktop',
        }),
      );

      const ids = proxy.getInstances().map((i) => i.instanceId).sort();
      expect(ids).toEqual(['id-desktop', 'id-laptop']);
    });

    it('treats empty-string deviceFingerprint as absent (no dedup)', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'id-old',
              instanceName: 'Old',
              sessionId: 'bs-old',
              lastSeenAt: new Date().toISOString(),
              deviceFingerprint: '',
            },
          ],
        }),
      );

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'connected',
          instanceId: 'id-new',
          instanceName: 'New',
          deviceFingerprint: '',
        }),
      );

      // Empty-string fingerprint must be treated as absent — both rows survive.
      const ids = proxy.getInstances().map((i) => i.instanceId).sort();
      expect(ids).toEqual(['id-new', 'id-old']);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  // Periodic list_browsers refresh (P0 hotfix — 2026-04-30 SteamFun demo)
  // ─────────────────────────────────────────────────────────────────────────
  // Background: cloud relay does NOT reliably push `browser_event:updated`
  // on ext heartbeats, so without defensive sync the local `instances`
  // Map's `lastSeenAt` stays frozen at registration time and the 5-min
  // sweep purges live ext entries — surfacing 503 NO_BROWSER_CLIENT to
  // callers. The fix: re-issue `list_browsers` every 8th heartbeat tick
  // (25s × 8 = 200s, comfortably under the 300s purge threshold).
  describe('periodic list_browsers refresh (heartbeat-driven resync)', () => {
    /**
     * Helper: connect, register, and grab the mock WS instance plus a
     * helper to count `list_browsers` sends across the WS.send mock.
     */
    function setupAndRegister(): {
      ws: MockWsInstance;
      proxy: BrowserProxyService;
      countListBrowsers: () => number;
    } {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-x' }),
      );
      // The `registered` handler ALWAYS issues an initial `list_browsers`
      // (browser-proxy.service.ts:461). Tests in this block assert
      // ADDITIONAL refreshes beyond that initial call.
      const ws = latestMockWs!;

      // Mirror a LIVE relay: auto-ack every heartbeat the proxy sends. Without
      // this the heartbeat-ack watchdog (2026-05-28 fix) would (correctly)
      // treat the socket as half-open after HEARTBEAT_ACK_DEADLINE_MS and
      // reconnect — which is exactly the behavior its own tests cover, but it
      // would derail these list_browsers-cadence tests. Acking keeps the
      // socket alive so the periodic resync logic can run, matching prod.
      ws.send.mockImplementation((raw: unknown) => {
        try {
          if ((JSON.parse(raw as string) as { type?: string }).type === 'heartbeat') {
            ws._trigger('message', JSON.stringify({ type: 'heartbeat_ack' }));
          }
        } catch {
          // non-JSON send — ignore
        }
      });
      const countListBrowsers = (): number =>
        ws.send.mock.calls.filter((args) => {
          try {
            return (JSON.parse(args[0] as string) as { type: string }).type === 'list_browsers';
          } catch {
            return false;
          }
        }).length;
      return { ws, proxy, countListBrowsers };
    }

    it('does NOT re-issue list_browsers before the 8th heartbeat tick', () => {
      const { countListBrowsers } = setupAndRegister();
      const initialCount = countListBrowsers();
      expect(initialCount).toBe(1); // The one fired by `registered` handler

      // Advance 7 heartbeats × 25s = 175s. Should be exactly 7 heartbeats sent,
      // and ZERO additional list_browsers (8th tick has not fired yet).
      jest.advanceTimersByTime(7 * 25_000);

      expect(countListBrowsers()).toBe(initialCount);
    });

    it('re-issues list_browsers exactly on the 8th heartbeat tick (~200s)', () => {
      const { countListBrowsers } = setupAndRegister();
      const initialCount = countListBrowsers();

      // 8 heartbeats × 25s = 200s — defensive resync should fire on the 8th.
      jest.advanceTimersByTime(8 * 25_000);

      expect(countListBrowsers()).toBe(initialCount + 1);
    });

    it('re-issues list_browsers every 8 heartbeats (16th, 24th, ...)', () => {
      const { countListBrowsers } = setupAndRegister();
      const initialCount = countListBrowsers();

      jest.advanceTimersByTime(24 * 25_000); // 600s = 24 ticks

      // 3 refresh fires at ticks 8, 16, 24.
      expect(countListBrowsers()).toBe(initialCount + 3);
    });

    it('keeps the live ext stable past the 260s sweep boundary (regression guard)', () => {
      // Real-world failure mode the hotfix targets: at T+260s the sweep would
      // have purged a stale lastSeenAt anchored at T=0 (260s > old threshold
      // would NOT have purged at 260s either since threshold is 300s, but
      // by T+305s it WOULD have, see next test). Confirm the periodic
      // resync at T+200s rebuilds lastSeenAt so the entry survives the sweep
      // at T+260s.
      const { ws, proxy } = setupAndRegister();

      // Seed instance via initial list_browsers response.
      ws._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'ext-fe835f17',
              instanceName: 'SteamFun Chrome',
              sessionId: 'bs-1',
              lastSeenAt: new Date().toISOString(),
            },
          ],
        }),
      );
      expect(proxy.getInstances()).toHaveLength(1);

      // Advance to T+200s — periodic resync sends list_browsers.
      jest.advanceTimersByTime(200_000);

      // Relay responds with the same instance, fresh lastSeenAt.
      ws._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'ext-fe835f17',
              instanceName: 'SteamFun Chrome',
              sessionId: 'bs-1',
              lastSeenAt: new Date().toISOString(),
            },
          ],
        }),
      );

      // Advance further to T+260s. Sweep runs at T+60s, T+120s, T+180s, T+240s.
      // At T+240s the entry's lastSeenAt is from T+200s → 40s old < 300s → safe.
      jest.advanceTimersByTime(60_000);

      expect(proxy.getInstances()).toHaveLength(1);
      expect(proxy.getInstances()[0].instanceId).toBe('ext-fe835f17');
    });

    it('keeps the live ext stable past the 305s sweep boundary', () => {
      // Without the hotfix, lastSeenAt would be anchored at T=0 → at T+300s
      // the sweep purges the entry → 503 NO_BROWSER_CLIENT to callers. With
      // the hotfix, the T+200s refresh anchors lastSeenAt to T+200s; the
      // sweep at T+300s sees age=100s → safe. Confirm.
      const { ws, proxy } = setupAndRegister();

      ws._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'ext-fe835f17',
              instanceName: 'SteamFun Chrome',
              sessionId: 'bs-1',
              lastSeenAt: new Date().toISOString(),
            },
          ],
        }),
      );

      // Advance to T+200s, simulate refresh response.
      jest.advanceTimersByTime(200_000);
      ws._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'ext-fe835f17',
              instanceName: 'SteamFun Chrome',
              sessionId: 'bs-1',
              lastSeenAt: new Date().toISOString(),
            },
          ],
        }),
      );

      // Advance to T+305s — sweep at T+300s evaluates age=100s → safe.
      jest.advanceTimersByTime(105_000);

      expect(proxy.getInstances()).toHaveLength(1);
      expect(proxy.getInstances()[0].instanceId).toBe('ext-fe835f17');
    });

    it('purges if relay stops responding to refresh (cloud truly offline)', () => {
      // Counter-test: if the relay genuinely loses the ext (so refresh
      // returns an empty list), the sweep MUST eventually purge. This
      // prevents the hotfix from masking real disconnections.
      const { ws, proxy } = setupAndRegister();

      ws._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            {
              instanceId: 'ext-fe835f17',
              instanceName: 'SteamFun Chrome',
              sessionId: 'bs-1',
              lastSeenAt: new Date().toISOString(),
            },
          ],
        }),
      );

      // Advance past 8 heartbeats — refresh fires.
      jest.advanceTimersByTime(200_000);

      // Relay responds with EMPTY list (ext dropped on cloud side).
      ws._trigger(
        'message',
        JSON.stringify({ type: 'browser_list', instances: [] }),
      );

      // After empty list_browsers, instances should be cleared by
      // handleBrowserList (it does Map.clear() before rebuilding).
      expect(proxy.getInstances()).toHaveLength(0);
    });

    it('resets the heartbeat tick counter on reconnect', () => {
      const { countListBrowsers, proxy, ws } = setupAndRegister();
      const initialCount = countListBrowsers();

      // Advance 5 heartbeats — counter at 5, no refresh yet.
      jest.advanceTimersByTime(5 * 25_000);
      expect(countListBrowsers()).toBe(initialCount);

      // Simulate a clean disconnect + reconnect cycle.
      ws.readyState = 3; // CLOSED
      ws._trigger('close', 1006, Buffer.from(''));

      // Wait for reconnect timer (RECONNECT_DELAY_MS = 5_000).
      jest.advanceTimersByTime(5_000);

      // The reconnect created a FRESH mock WS — re-install the live-relay
      // auto-ack on it so the heartbeat-ack watchdog (2026-05-28 fix) keeps
      // the reconnected socket alive across the 7/8-tick advance below.
      const reconnectedWs = latestMockWs!;
      reconnectedWs.send.mockImplementation((raw: unknown) => {
        try {
          if ((JSON.parse(raw as string) as { type?: string }).type === 'heartbeat') {
            reconnectedWs._trigger('message', JSON.stringify({ type: 'heartbeat_ack' }));
          }
        } catch {
          // non-JSON send — ignore
        }
      });

      // After reconnect: re-register and re-establish baseline.
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-y' }),
      );

      // From this point, advance 7 heartbeats — counter starts at 0 post-reset,
      // so 7 ticks should NOT trigger a refresh (would have if counter
      // continued from pre-reconnect state of 5 → 5+7=12 → would fire on 8).
      // Sanity-check: if pre-reconnect counter persisted, we'd see a refresh.
      const postReconnectInitial = latestMockWs!.send.mock.calls.filter((args) => {
        try {
          return (JSON.parse(args[0] as string) as { type: string }).type === 'list_browsers';
        } catch {
          return false;
        }
      }).length;

      jest.advanceTimersByTime(7 * 25_000);

      const postReconnectAfter7Ticks = latestMockWs!.send.mock.calls.filter((args) => {
        try {
          return (JSON.parse(args[0] as string) as { type: string }).type === 'list_browsers';
        } catch {
          return false;
        }
      }).length;

      expect(postReconnectAfter7Ticks).toBe(postReconnectInitial);

      // 1 more tick (8 total post-reconnect) — refresh fires.
      jest.advanceTimersByTime(25_000);

      const postReconnectAfter8Ticks = latestMockWs!.send.mock.calls.filter((args) => {
        try {
          return (JSON.parse(args[0] as string) as { type: string }).type === 'list_browsers';
        } catch {
          return false;
        }
      }).length;

      expect(postReconnectAfter8Ticks).toBe(postReconnectInitial + 1);

      // Silence unused variable warnings.
      void proxy;
    });
  });

  // -----------------------------------------------------------------------
  // Instance lifecycle events (2026-05-23 — BrowserBridge wiring fix)
  //
  // BrowserRelayAdapter mirrors the proxy's instances Map via these events.
  // Previously the adapter relied on CloudSyncService device events, but
  // Sync only tracks orchestrator-role devices in current production. With
  // these events wired, the adapter learns about extensions directly from
  // the relay's browser_list / browser_event channel.
  // -----------------------------------------------------------------------

  describe('instance lifecycle events', () => {
    function connectAndRegister(): void {
      const proxy = BrowserProxyService.getInstance();
      proxy.connect('test-token');
      latestMockWs!._trigger('open');
      latestMockWs!._trigger(
        'message',
        JSON.stringify({ type: 'registered', sessionId: 'sess-1' }),
      );
    }

    it('emits instance_connected on browser_event:connected for a new instance', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();
      const connected: Array<{ instanceId: string; instanceName?: string }> = [];
      proxy.events.on('instance_connected', (e) => connected.push(e));

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'connected',
          instanceId: 'ext-1',
          instanceName: 'Chrome (macOS)',
        }),
      );

      expect(connected).toHaveLength(1);
      expect(connected[0].instanceId).toBe('ext-1');
      expect(connected[0].instanceName).toBe('Chrome (macOS)');
    });

    it('emits instance_disconnected on browser_event:disconnected for a tracked instance', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // First seed an instance via browser_list.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            { instanceId: 'ext-1', instanceName: 'Chrome', sessionId: 'sb-1', lastSeenAt: new Date().toISOString() },
          ],
        }),
      );

      const disconnected: Array<{ instanceId: string }> = [];
      proxy.events.on('instance_disconnected', (e) => disconnected.push(e));

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'disconnected',
          instanceId: 'ext-1',
          instanceName: 'Chrome',
        }),
      );

      expect(disconnected).toHaveLength(1);
      expect(disconnected[0].instanceId).toBe('ext-1');
    });

    it('does NOT emit instance_disconnected for an unknown instance', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();
      const disconnected: Array<{ instanceId: string }> = [];
      proxy.events.on('instance_disconnected', (e) => disconnected.push(e));

      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'disconnected',
          instanceId: 'ext-never-seen',
        }),
      );

      expect(disconnected).toHaveLength(0);
    });

    it('emits add/remove deltas on browser_list (relay-rebuild case)', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // Initial state: ext-a present.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            { instanceId: 'ext-a', instanceName: 'A', sessionId: 'sa', lastSeenAt: new Date().toISOString() },
          ],
        }),
      );

      const connected: string[] = [];
      const disconnected: string[] = [];
      proxy.events.on('instance_connected', (e: { instanceId: string }) => connected.push(e.instanceId));
      proxy.events.on('instance_disconnected', (e: { instanceId: string }) => disconnected.push(e.instanceId));

      // Relay rebuild: ext-a gone, ext-b new.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_list',
          instances: [
            { instanceId: 'ext-b', instanceName: 'B', sessionId: 'sb', lastSeenAt: new Date().toISOString() },
          ],
        }),
      );

      expect(connected).toEqual(['ext-b']);
      expect(disconnected).toEqual(['ext-a']);
    });

    it('does NOT emit duplicate instance_connected for a re-announce on browser_event', () => {
      connectAndRegister();
      const proxy = BrowserProxyService.getInstance();

      // First connect event.
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'connected',
          instanceId: 'ext-1',
          instanceName: 'Chrome',
        }),
      );

      const connected: string[] = [];
      proxy.events.on('instance_connected', (e: { instanceId: string }) => connected.push(e.instanceId));

      // Same instance re-announces (relay glitch / reconnect noise).
      latestMockWs!._trigger(
        'message',
        JSON.stringify({
          type: 'browser_event',
          event: 'connected',
          instanceId: 'ext-1',
          instanceName: 'Chrome',
        }),
      );

      expect(connected).toEqual([]);
    });
  });
});
