import { BackendStartError, ensureLocalBackend, isBackendUp } from './ensure-local-backend.js';

const up = { ok: true } as Response;
const down = (): Promise<Response> => Promise.reject(new Error('ECONNREFUSED'));

describe('isBackendUp', () => {
	it('asks /health on the base URL', async () => {
		const fetchImpl = jest.fn().mockResolvedValue(up);
		expect(await isBackendUp('http://127.0.0.1:9', fetchImpl as unknown as typeof fetch)).toBe(true);
		expect(fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:9/health');
	});

	it('is false when nothing answers or it answers an error', async () => {
		expect(await isBackendUp('http://x', jest.fn(down) as unknown as typeof fetch)).toBe(false);
		expect(await isBackendUp('http://x', jest.fn().mockResolvedValue({ ok: false }) as unknown as typeof fetch)).toBe(false);
	});
});

describe('ensureLocalBackend', () => {
	it('does not start anything when the backend already answers', async () => {
		const startDetached = jest.fn();
		const outcome = await ensureLocalBackend({ baseUrl: 'http://x', fetchImpl: jest.fn().mockResolvedValue(up) as unknown as typeof fetch, startDetached });
		expect(outcome).toBe('running');
		expect(startDetached).not.toHaveBeenCalled();
	});

	it('starts it once and waits until it answers', async () => {
		const fetchImpl = jest.fn().mockImplementationOnce(down).mockImplementationOnce(down).mockResolvedValue(up);
		const startDetached = jest.fn().mockReturnValue('/log');
		const sleep = jest.fn().mockResolvedValue(undefined);
		const outcome = await ensureLocalBackend({ baseUrl: 'http://x', fetchImpl: fetchImpl as unknown as typeof fetch, startDetached, sleep, pollMs: 5 });
		expect(outcome).toBe('started');
		expect(startDetached).toHaveBeenCalledTimes(1);
		expect(sleep).toHaveBeenCalledTimes(2);
	});

	it('gives up after the timeout and names the log file', async () => {
		let t = 0;
		const promise = ensureLocalBackend({
			baseUrl: 'http://x',
			fetchImpl: jest.fn(down) as unknown as typeof fetch,
			startDetached: () => '/home/me/.crewly/logs/connect-start.log',
			sleep: async (ms) => {
				t += ms;
			},
			now: () => t,
			timeoutMs: 3_000,
			pollMs: 1_000,
		});
		await expect(promise).rejects.toBeInstanceOf(BackendStartError);
		await expect(promise).rejects.toThrow(/did not answer on http:\/\/x within 3s.*connect-start\.log/);
	});

	it('reports a start that could not be attempted', async () => {
		await expect(
			ensureLocalBackend({
				baseUrl: 'http://x',
				fetchImpl: jest.fn(down) as unknown as typeof fetch,
				startDetached: () => {
					throw new Error('spawn ENOENT');
				},
			}),
		).rejects.toThrow('Could not start Crewly: spawn ENOENT');
	});
});
