/**
 * This machine's half of `crewly.transcribe`: what a nudge makes it ask Cloud
 * for, what it answers, and that nothing happens without a nudge.
 */
import { CREWLY_APPS_CONSTANTS } from '../../constants.js';
import { TalkTranscribeError } from '../talk/talk-transcribe.service.js';
import { AppsCloudError } from './apps-cloud.client.js';
import { AppTranscribeService } from './app-transcribe.service.js';

const T = CREWLY_APPS_CONSTANTS.TRANSCRIBE;
const JOB = { id: 'a'.repeat(24), appId: 'abcde12345', mimeType: 'audio/webm', language: 'zh', audio: 'QVVESU8=' };
const logger = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() };

function make(over: { jobs?: unknown[]; ready?: boolean; signedIn?: boolean; getError?: Error; transcribeError?: Error } = {}) {
	const waiting = [...(over.jobs ?? [JOB])];
	const request = jest.fn(async (method: string) => {
		if (method !== 'GET') return {};
		if (over.getError) throw over.getError;
		return { job: waiting.shift() ?? null };
	});
	const transcribe = jest.fn(async () => {
		if (over.transcribeError) throw over.transcribeError;
		return { text: '聊这个选题' };
	});
	const service = new AppTranscribeService({
		client: { isAvailable: () => over.signedIn ?? true, request } as never,
		talk: { getStatus: async () => ({ whisperReady: over.ready ?? true }), transcribe } as never,
		logger: logger as never,
	});
	const posts = () => (request.mock.calls as unknown[][]).filter((c) => c[0] === 'POST');
	return { service, request, transcribe, posts, waiting };
}

beforeEach(() => jest.clearAllMocks());

describe('AppTranscribeService', () => {
	it('asks for the clip, transcribes with the app limits, posts the text and logs neither', async () => {
		const { service, request, transcribe, posts } = make();
		expect(request).not.toHaveBeenCalled();
		await service.onNudge();
		expect(request).toHaveBeenNthCalledWith(1, 'GET', '/transcriptions/next');
		expect(transcribe).toHaveBeenCalledWith(
			{ audio: JOB.audio, mimeType: 'audio/webm', language: 'zh' },
			{ maxAudioBytes: T.MAX_AUDIO_BYTES, maxDurationSec: T.MAX_DURATION_SEC, requestTimeoutMs: T.DEADLINE_MS },
		);
		expect(posts()).toEqual([['POST', `/transcriptions/${JOB.id}/result`, { body: { text: '聊这个选题' } }]]);
		expect(JSON.stringify(Object.values(logger).map((f) => f.mock.calls))).not.toMatch(/聊这个选题|QVVESU8/);
	});

	it('answers a failed clip with its code and never leaks other error text', async () => {
		const long = make({ transcribeError: new TalkTranscribeError('too_long', 'The clip is longer than 180 s') });
		await long.service.onNudge();
		expect(long.posts()[0]![2]).toEqual({ body: { error: { code: 'too_long', message: 'The clip is longer than 180 s' } } });
		const other = make({ transcribeError: new Error('/private/path exploded') });
		await other.service.onNudge();
		expect(other.posts()[0]![2]).toEqual({ body: { error: { code: 'failed', message: 'Transcription failed' } } });
	});

	it('takes nothing when signed out or whisper is not ready', async () => {
		for (const over of [{ signedIn: false }, { ready: false }]) {
			const { service, request } = make(over);
			await service.onNudge();
			expect(request).not.toHaveBeenCalled();
		}
	});

	it('folds a nudge that arrives while busy into one more look, one clip at a time', async () => {
		const second = { ...JOB, id: 'b'.repeat(24) };
		const { service, posts } = make();
		const first = service.onNudge();
		expect(service.onNudge()).toBe(first);
		await first;
		expect(posts()).toHaveLength(1);
		const two = make({ jobs: [JOB, second] });
		await two.service.onNudge();
		expect(two.posts().map((c) => c[1])).toEqual([`/transcriptions/${JOB.id}/result`, `/transcriptions/${second.id}/result`]);
	});

	it('ignores a malformed job id and survives a Cloud error', async () => {
		const bad = make({ jobs: [{ ...JOB, id: '../../apps' }] });
		await bad.service.onNudge();
		expect(bad.transcribe).not.toHaveBeenCalled();
		const down = make({ getError: new AppsCloudError(502, 'network', 'down') });
		await expect(down.service.onNudge()).resolves.toBeUndefined();
		await down.service.onNudge();
		expect(down.request).toHaveBeenCalledTimes(2);
	});
});
