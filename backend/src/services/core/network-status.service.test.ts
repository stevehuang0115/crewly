const warn = jest.fn();
const info = jest.fn();
jest.mock('./logger.service.js', () => ({
	LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info, debug: jest.fn(), warn, error: jest.fn() }) }) },
}));

import { NETWORK_STATUS_CONSTANTS } from '../../constants.js';
import { NetworkStatusService, extractOfflineErrorCode, warnUnlessOfflineRepeat } from './network-status.service.js';

/** undici's shape: `TypeError: fetch failed` with the real code on `cause`. */
function fetchFailed(code: string): Error {
	const cause = Object.assign(new Error(`getaddrinfo ${code} api.crewlyai.com`), { code });
	return Object.assign(new TypeError('fetch failed'), { cause });
}

describe('extractOfflineErrorCode', () => {
	it('reads the code off the error itself (ws style)', () => {
		expect(extractOfflineErrorCode(Object.assign(new Error('getaddrinfo ENOTFOUND x'), { code: 'ENOTFOUND' }))).toBe('ENOTFOUND');
	});

	it('follows the cause chain (undici style)', () => {
		expect(extractOfflineErrorCode(fetchFailed('EAI_AGAIN'))).toBe('EAI_AGAIN');
	});

	it('falls back to the message text and to plain strings', () => {
		expect(extractOfflineErrorCode(new Error('Cloud unreachable: getaddrinfo ENOTFOUND api.crewlyai.com'))).toBe('ENOTFOUND');
		expect(extractOfflineErrorCode('ENETUNREACH')).toBe('ENETUNREACH');
	});

	it('ignores errors that mean the server, not the network, is down', () => {
		expect(extractOfflineErrorCode(new TypeError('fetch failed'))).toBeNull();
		expect(extractOfflineErrorCode(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toBeNull();
		expect(extractOfflineErrorCode({ status: 503 })).toBeNull();
		expect(extractOfflineErrorCode(null)).toBeNull();
	});
});

describe('NetworkStatusService', () => {
	let svc: NetworkStatusService;
	let clock = 0;

	beforeEach(() => {
		NetworkStatusService.resetInstance();
		svc = NetworkStatusService.getInstance();
		clock = 1_000_000;
		svc.now = () => clock;
		warn.mockClear();
		info.mockClear();
	});

	it('is online until enough consecutive offline-class failures arrive', () => {
		const n = NETWORK_STATUS_CONSTANTS.OFFLINE_AFTER_FAILURES;
		for (let i = 1; i < n; i++) {
			expect(svc.recordFailure('relay', fetchFailed('ENOTFOUND'))).toBe(true);
			expect(svc.isOffline()).toBe(false);
		}
		svc.recordFailure('cloud-sync', fetchFailed('ENOTFOUND'));
		expect(svc.isOffline()).toBe(true);
		expect(svc.getStatus()).toMatchObject({
			offline: true,
			offlineSince: new Date(clock).toISOString(),
			consecutiveFailures: n,
			lastFailureSource: 'cloud-sync',
			lastErrorCode: 'ENOTFOUND',
		});
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it('does not count server-side failures, so a Cloud outage never trips it', () => {
		for (let i = 0; i < 10; i++) {
			expect(svc.recordFailure('cloud-sync', new TypeError('fetch failed'))).toBe(false);
			svc.recordFailure('cloud-sync', { status: 502 });
		}
		expect(svc.isOffline()).toBe(false);
		expect(svc.getStatus().consecutiveFailures).toBe(0);
	});

	it('resets on success and reports the outage length', () => {
		const offline = jest.fn();
		const online = jest.fn();
		svc.on('offline', offline);
		svc.on('online', online);
		for (let i = 0; i < NETWORK_STATUS_CONSTANTS.OFFLINE_AFTER_FAILURES; i++) svc.recordFailure('relay', fetchFailed('ENOTFOUND'));
		expect(offline).toHaveBeenCalledTimes(1);
		clock += 25 * 60_000;
		expect(svc.offlineMinutes()).toBe(25);
		svc.recordSuccess('relay');
		expect(svc.isOffline()).toBe(false);
		expect(online).toHaveBeenCalledWith(25 * 60_000);
		expect(info).toHaveBeenCalledWith('Network is back', { source: 'relay', offlineMinutes: 25 });
		expect(svc.getStatus()).toEqual({ offline: false, consecutiveFailures: 0 });
	});

	it('a success between failures keeps the count from accumulating', () => {
		svc.recordFailure('relay', fetchFailed('ENOTFOUND'));
		svc.recordFailure('relay', fetchFailed('ENOTFOUND'));
		svc.recordSuccess('cloud-sync');
		svc.recordFailure('relay', fetchFailed('ENOTFOUND'));
		expect(svc.isOffline()).toBe(false);
		expect(svc.getStatus().consecutiveFailures).toBe(1);
	});

	describe('shouldLog', () => {
		it('always logs while online', () => {
			expect(svc.shouldLog('relay')).toBe(true);
			expect(svc.shouldLog('relay')).toBe(true);
		});

		it('throttles each source to one line per interval while offline, independently', () => {
			for (let i = 0; i < NETWORK_STATUS_CONSTANTS.OFFLINE_AFTER_FAILURES; i++) svc.recordFailure('relay', fetchFailed('ENOTFOUND'));
			expect(svc.shouldLog('relay')).toBe(true);
			expect(svc.shouldLog('relay')).toBe(false);
			expect(svc.shouldLog('cloud-sync')).toBe(true);
			clock += NETWORK_STATUS_CONSTANTS.REPEAT_LOG_INTERVAL_MS - 1;
			expect(svc.shouldLog('relay')).toBe(false);
			clock += 1;
			expect(svc.shouldLog('relay')).toBe(true);
		});

		it('forgets the throttle once the network is back', () => {
			for (let i = 0; i < NETWORK_STATUS_CONSTANTS.OFFLINE_AFTER_FAILURES; i++) svc.recordFailure('relay', fetchFailed('ENOTFOUND'));
			svc.shouldLog('relay');
			svc.recordSuccess('relay');
			expect(svc.shouldLog('relay')).toBe(true);
		});
	});

	describe('warnUnlessOfflineRepeat', () => {
		it('warns every time while online, warns once then debugs while offline, with the outage length', () => {
			const logger = { warn: jest.fn(), debug: jest.fn() };
			warnUnlessOfflineRepeat(logger, 'slack-registry', 'heartbeat failed', { error: 'x' });
			warnUnlessOfflineRepeat(logger, 'slack-registry', 'heartbeat failed', { error: 'x' });
			expect(logger.warn).toHaveBeenCalledTimes(2);
			expect(logger.warn).toHaveBeenLastCalledWith('heartbeat failed', { error: 'x' });
			expect(logger.debug).not.toHaveBeenCalled();

			for (let i = 0; i < NETWORK_STATUS_CONSTANTS.OFFLINE_AFTER_FAILURES; i++) svc.recordFailure('relay', fetchFailed('ENOTFOUND'));
			clock += 120_000;
			warnUnlessOfflineRepeat(logger, 'slack-registry', 'heartbeat failed', { error: 'x' });
			expect(logger.warn).toHaveBeenCalledTimes(3);
			expect(logger.warn).toHaveBeenLastCalledWith('heartbeat failed', { error: 'x', offlineMinutes: 2 });
			warnUnlessOfflineRepeat(logger, 'slack-registry', 'heartbeat failed', { error: 'x' });
			expect(logger.warn).toHaveBeenCalledTimes(3);
			expect(logger.debug).toHaveBeenCalledWith('heartbeat failed (repeat while offline)', { error: 'x' });
		});
	});
});

describe('NetworkStatusService fetch pool rebuild', () => {
	let svc: NetworkStatusService;
	let clock = 0;
	let reset: jest.Mock;
	const N = NETWORK_STATUS_CONSTANTS.POOL_RESET_AFTER_FAILURES;

	/** undici's shape for a dead pooled connection: `fetch failed`, code on the cause. */
	const poolFailure = (code = 'UND_ERR_SOCKET'): Error =>
		Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed https://api.crewlyai.com/x?token=abc'), { code }) });

	beforeEach(() => {
		NetworkStatusService.resetInstance();
		svc = NetworkStatusService.getInstance();
		clock = 1_000_000;
		svc.now = () => clock;
		reset = jest.fn(() => true);
		Object.assign(svc, { poolReset: reset });
		warn.mockClear();
	});

	it('rebuilds the fetch pool after N transport failures, so the next call uses a fresh one', () => {
		for (let i = 0; i < N - 1; i++) svc.recordFailure('cloud-sync', poolFailure());
		expect(reset).not.toHaveBeenCalled();
		svc.recordFailure('cloud-sync', poolFailure());
		expect(reset).toHaveBeenCalledTimes(1);
	});

	it('rebuilds the pool when it keeps handing out a destroyed HTTP/2 session', () => {
		const h2 = (): Error =>
			Object.assign(new TypeError('fetch failed'), {
				cause: Object.assign(new Error('The session has been destroyed'), { code: 'ERR_HTTP2_INVALID_SESSION' }),
			});
		for (let i = 0; i < N; i++) svc.recordFailure('cloud-sync', h2());
		expect(reset).toHaveBeenCalledTimes(1);
	});

	it('counts a bare "fetch failed" with no code', () => {
		for (let i = 0; i < N; i++) svc.recordFailure('relay', new TypeError('fetch failed'));
		expect(reset).toHaveBeenCalledTimes(1);
	});

	it('does not count a lost network, a refused connection or an HTTP error', () => {
		for (let i = 0; i < N + 2; i++) {
			svc.recordFailure('cloud-sync', poolFailure('ENOTFOUND'));
			svc.recordFailure('cloud-sync', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
			svc.recordFailure('cloud-sync', { status: 502 });
		}
		expect(reset).not.toHaveBeenCalled();
	});

	it('forgets failures older than the window and after a success', () => {
		for (let i = 0; i < N - 1; i++) svc.recordFailure('cloud-sync', poolFailure());
		clock += NETWORK_STATUS_CONSTANTS.POOL_RESET_WINDOW_MS + 1;
		svc.recordFailure('cloud-sync', poolFailure());
		expect(reset).not.toHaveBeenCalled();
		for (let i = 0; i < N - 2; i++) svc.recordFailure('cloud-sync', poolFailure());
		svc.recordSuccess('cloud-sync');
		svc.recordFailure('cloud-sync', poolFailure());
		expect(reset).not.toHaveBeenCalled();
	});

	it('waits out the cooldown before rebuilding again', () => {
		for (let i = 0; i < N; i++) svc.recordFailure('cloud-sync', poolFailure());
		for (let i = 0; i < N; i++) svc.recordFailure('cloud-sync', poolFailure());
		expect(reset).toHaveBeenCalledTimes(1);
		clock += NETWORK_STATUS_CONSTANTS.POOL_RESET_COOLDOWN_MS;
		for (let i = 0; i < N; i++) svc.recordFailure('cloud-sync', poolFailure());
		expect(reset).toHaveBeenCalledTimes(2);
	});

	it('logs the real cause code and message without the URL', () => {
		svc.recordFailure('cloud-sync', poolFailure('UND_ERR_CONNECT_TIMEOUT'));
		const call = warn.mock.calls.find((c) => c[0] === 'Fetch failed');
		expect(call?.[1]).toMatchObject({ source: 'cloud-sync', code: 'UND_ERR_CONNECT_TIMEOUT' });
		expect(JSON.stringify(call?.[1])).not.toContain('crewlyai.com');
		expect(JSON.stringify(call?.[1])).not.toContain('token');
	});
});
