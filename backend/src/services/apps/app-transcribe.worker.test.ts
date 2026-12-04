/**
 * This machine's half of `crewly.transcribe`: what it asks Cloud for, what it
 * answers, and when it stays quiet.
 */
import { CREWLY_APPS_CONSTANTS } from '../../constants.js';
import { TalkTranscribeError } from '../talk/talk-transcribe.service.js';
import { AppsCloudError } from './apps-cloud.client.js';
import { AppTranscribeWorker } from './app-transcribe.worker.js';

const T = CREWLY_APPS_CONSTANTS.TRANSCRIBE;
const JOB = { id: 'a'.repeat(24), appId: 'abcde12345', mimeType: 'audio/webm', language: 'zh', audio: 'AAAA' };
const logger = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() };

function make(over: { job?: unknown; ready?: boolean; apps?: boolean; signedIn?: boolean; pollError?: Error; transcribeError?: Error } = {}) {
	const request = jest.fn(async (method: string) => {
		if (method !== 'GET') return {};
		if (over.pollError) throw over.pollError;
		return { job: over.job ?? null };
	});
	const transcribe = jest.fn(async () => {
		if (over.transcribeError) throw over.transcribeError;
		return { text: '聊这个选题' };
	});
	const worker = new AppTranscribeWorker({
		client: { isAvailable: () => over.signedIn ?? true, request } as never,
		hasApps: async () => over.apps ?? true,
		talk: { getStatus: async () => ({ whisperReady: over.ready ?? true }), transcribe } as never,
		logger: logger as never,
	});
	return { worker, request, transcribe };
}

beforeEach(() => jest.clearAllMocks());

describe('AppTranscribeWorker', () => {
	it('long-polls, transcribes with the app limits and posts the text back', async () => {
		const { worker, request, transcribe } = make({ job: JOB });
		expect(await worker.tick()).toBe(T.NEXT_MS);
		expect(request).toHaveBeenNthCalledWith(1, 'GET', '/transcriptions/next', { query: { wait: T.WAIT_S }, timeoutMs: T.POLL_TIMEOUT_MS });
		expect(transcribe).toHaveBeenCalledWith(
			{ audio: 'AAAA', mimeType: 'audio/webm', language: 'zh' },
			{ maxAudioBytes: T.MAX_AUDIO_BYTES, maxDurationSec: T.MAX_DURATION_SEC, requestTimeoutMs: T.DEADLINE_MS },
		);
		expect(request).toHaveBeenNthCalledWith(2, 'POST', `/transcriptions/${JOB.id}/result`, { body: { text: '聊这个选题' } });
		expect(JSON.stringify(Object.values(logger).map((f) => f.mock.calls))).not.toMatch(/聊这个选题|AAAA/);
	});

	it('answers a failed clip with its code so the page can say why', async () => {
		const { worker, request } = make({ job: JOB, transcribeError: new TalkTranscribeError('too_long', 'The clip is longer than 180 s') });
		await worker.tick();
		expect(request).toHaveBeenLastCalledWith('POST', `/transcriptions/${JOB.id}/result`, { body: { error: { code: 'too_long', message: 'The clip is longer than 180 s' } } });
		const other = make({ job: JOB, transcribeError: new Error('/private/path exploded') });
		await other.worker.tick();
		expect(other.request).toHaveBeenLastCalledWith('POST', `/transcriptions/${JOB.id}/result`, { body: { error: { code: 'failed', message: 'Transcription failed' } } });
	});

	it('asks for nothing when signed out, without apps, or when whisper is not ready', async () => {
		for (const over of [{ signedIn: false }, { apps: false }, { ready: false }]) {
			const { worker, request } = make({ ...over, job: JOB });
			expect(await worker.tick()).toBe(T.IDLE_MS);
			expect(request).not.toHaveBeenCalled();
		}
	});

	it('does nothing with an empty poll or a malformed job id', async () => {
		const empty = make();
		expect(await empty.worker.tick()).toBe(T.NEXT_MS);
		const bad = make({ job: { ...JOB, id: '../../apps' } });
		await bad.worker.tick();
		expect(bad.transcribe).not.toHaveBeenCalled();
		expect(bad.request).toHaveBeenCalledTimes(1);
	});

	it('backs off on errors and goes slow against a Cloud without the route', async () => {
		const missing = make({ pollError: new AppsCloudError(404, 'not_found', 'Not found') });
		expect(await missing.worker.tick()).toBe(T.UNSUPPORTED_MS);
		const down = make({ pollError: new AppsCloudError(502, 'network', 'down') });
		expect(await down.worker.tick()).toBe(T.ERROR_BACKOFF_MS);
		expect(await down.worker.tick()).toBe(T.ERROR_BACKOFF_MS * 2);
	});

	it('runs on its timer after start and stops on stop', async () => {
		jest.useFakeTimers();
		try {
			const { worker, request } = make();
			worker.start();
			await jest.advanceTimersByTimeAsync(T.ERROR_BACKOFF_MS);
			expect(request).toHaveBeenCalled();
			worker.stop();
			const calls = request.mock.calls.length;
			await jest.advanceTimersByTimeAsync(T.MAX_BACKOFF_MS);
			expect(request).toHaveBeenCalledTimes(calls);
		} finally {
			jest.useRealTimers();
		}
	});
});
