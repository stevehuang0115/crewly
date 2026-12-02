import {
	GLOBAL_DISPATCHER_SLOT,
	GLOBAL_DISPATCHER_SLOT_V2,
	describeFetchFailure,
	isFetchTransportFailure,
	resetFetchDispatcher,
} from './fetch-pool-reset.js';

const failed = (code?: string, message = 'boom'): Error =>
	Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(message), code ? { code } : {}) });

describe('describeFetchFailure', () => {
	it('reads the code and message off the cause', () => {
		expect(describeFetchFailure(failed('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error'))).toEqual({
			code: 'UND_ERR_CONNECT_TIMEOUT',
			message: 'Connect Timeout Error',
		});
	});

	it('removes every URL and caps the length', () => {
		const info = describeFetchFailure(failed('X', `bad https://api.crewlyai.com/a?token=secret and wss://relay.example/y ${'z'.repeat(500)}`));
		expect(info.message).not.toContain('secret');
		expect(info.message).not.toContain('crewlyai');
		expect(info.message).toContain('<url>');
		expect(info.message.length).toBeLessThanOrEqual(200);
	});

	it('handles a plain string, null and an error with no cause', () => {
		expect(describeFetchFailure('oops')).toEqual({ message: 'oops' });
		expect(describeFetchFailure(null)).toEqual({ message: '' });
		expect(describeFetchFailure(new TypeError('fetch failed'))).toEqual({ message: 'fetch failed' });
	});
});

describe('isFetchTransportFailure', () => {
	it('is true for undici codes, reset/timeout codes and a bare fetch failed', () => {
		expect(isFetchTransportFailure(failed('UND_ERR_SOCKET'))).toBe(true);
		expect(isFetchTransportFailure(failed('ECONNRESET'))).toBe(true);
		expect(isFetchTransportFailure(failed('ETIMEDOUT'))).toBe(true);
		expect(isFetchTransportFailure(failed('ERR_HTTP2_INVALID_SESSION', 'The session has been destroyed'))).toBe(true);
		expect(isFetchTransportFailure(failed('ERR_HTTP2_GOAWAY_SESSION'))).toBe(true);
		expect(isFetchTransportFailure(new TypeError('fetch failed'))).toBe(true);
		expect(isFetchTransportFailure(failed())).toBe(true);
	});

	it('is false for a lost network, a refused connection, other errors and non-errors', () => {
		expect(isFetchTransportFailure(failed('ENOTFOUND'))).toBe(false);
		expect(isFetchTransportFailure(failed('ECONNREFUSED'))).toBe(false);
		expect(isFetchTransportFailure(new Error('HTTP 502'))).toBe(false);
		expect(isFetchTransportFailure({ status: 502 })).toBe(false);
		expect(isFetchTransportFailure(null)).toBe(false);
		expect(isFetchTransportFailure('fetch failed')).toBe(false);
	});
});

describe('resetFetchDispatcher', () => {
	it('puts a fresh dispatcher of the same class in the slot and closes the old one', () => {
		const close = jest.fn(async () => undefined);
		class FakeAgent {
			close = close;
		}
		const old = new FakeAgent();
		const holder: Record<symbol, unknown> = { [GLOBAL_DISPATCHER_SLOT]: old };
		expect(resetFetchDispatcher(holder)).toBe(true);
		const fresh = holder[GLOBAL_DISPATCHER_SLOT];
		expect(fresh).toBeInstanceOf(FakeAgent);
		expect(fresh).not.toBe(old);
		expect(close).toHaveBeenCalledTimes(1);
	});

	it('rebuilds the slot-2 dispatcher on Node 26 and leaves the slot-1 wrapper alone', () => {
		class FakeAgent {}
		const wrapper = { wraps: 'old agent' };
		const old = new FakeAgent();
		const holder: Record<symbol, unknown> = { [GLOBAL_DISPATCHER_SLOT_V2]: old, [GLOBAL_DISPATCHER_SLOT]: wrapper };
		expect(resetFetchDispatcher(holder)).toBe(true);
		expect(holder[GLOBAL_DISPATCHER_SLOT_V2]).toBeInstanceOf(FakeAgent);
		expect(holder[GLOBAL_DISPATCHER_SLOT_V2]).not.toBe(old);
		expect(holder[GLOBAL_DISPATCHER_SLOT]).toBe(wrapper);
	});

	it('does nothing when no fetch has run yet', () => {
		const holder: Record<symbol, unknown> = {};
		expect(resetFetchDispatcher(holder)).toBe(false);
		expect(holder[GLOBAL_DISPATCHER_SLOT]).toBeUndefined();
	});

	it('reports false when a new one cannot be built, and survives a failing close', () => {
		const holder: Record<symbol, unknown> = { [GLOBAL_DISPATCHER_SLOT]: { constructor: function () { throw new Error('no'); } } };
		expect(resetFetchDispatcher(holder)).toBe(false);
		const failingClose: Record<symbol, unknown> = { [GLOBAL_DISPATCHER_SLOT]: new (class { close = async () => { throw new Error('x'); }; })() };
		expect(resetFetchDispatcher(failingClose)).toBe(true);
	});

	it('works on the real global slot after a fetch has set it up', () => {
		const g = globalThis as unknown as Record<symbol, unknown>;
		const slot = g[GLOBAL_DISPATCHER_SLOT_V2] ? GLOBAL_DISPATCHER_SLOT_V2 : GLOBAL_DISPATCHER_SLOT;
		const real = g[slot];
		if (!real) return; // the slots are created lazily on the first fetch
		const holder: Record<symbol, unknown> = { [slot]: real };
		expect(resetFetchDispatcher(holder)).toBe(true);
		expect(holder[slot]).not.toBe(real);
	});
});
