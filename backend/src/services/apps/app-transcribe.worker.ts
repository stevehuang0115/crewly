/**
 * App voice input (`crewly.transcribe`, crewly-services apps SPEC §22): this
 * machine's half. An app page cannot reach this computer, so while it can
 * transcribe, it long-polls Cloud for clips of its account, turns each into
 * text with the same local whisper Talk uses, and posts the text back.
 *
 * The audio is only held by the transcribe service's temp directory for the
 * run. Neither audio nor transcript is logged.
 *
 * @module services/apps/app-transcribe.worker
 */

import { CREWLY_APPS_CONSTANTS } from '../../constants.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { TalkTranscribeError, type TalkTranscribeService } from '../talk/talk-transcribe.service.js';
import type { AppsCloudClient } from './apps-cloud.client.js';
import { AppsCloudError } from './apps-cloud.client.js';

const T = CREWLY_APPS_CONSTANTS.TRANSCRIBE;
const JOB_ID_RE = /^[a-f0-9]{24}$/;

/** A clip as Cloud hands it out. */
export interface AppTranscriptionJob {
	id: string;
	appId: string;
	mimeType: string;
	language: string;
	audio: string;
}

/** Constructor dependencies. */
export interface AppTranscribeWorkerDeps {
	client: Pick<AppsCloudClient, 'isAvailable' | 'request'>;
	/** Whether this machine has any Crewly App (no apps, nothing to poll for) */
	hasApps: () => Promise<boolean>;
	talk: Pick<TalkTranscribeService, 'getStatus' | 'transcribe'>;
	logger?: ComponentLogger;
}

export class AppTranscribeWorker {
	private readonly logger: ComponentLogger;
	private timer: NodeJS.Timeout | null = null;
	private running = false;
	private failures = 0;
	private generation = 0;

	constructor(private readonly deps: AppTranscribeWorkerDeps) {
		this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('AppTranscribeWorker');
	}

	/** Start the loop (idempotent). */
	start(): void {
		if (this.running) return;
		this.running = true;
		this.schedule(T.ERROR_BACKOFF_MS, ++this.generation);
	}

	/** Stop the loop. A clip already being transcribed still gets its answer. */
	stop(): void {
		this.running = false;
		this.generation++;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/**
	 * One pass: wait for a clip and answer it.
	 *
	 * @returns How long to wait before the next pass (ms)
	 */
	async tick(): Promise<number> {
		try {
			if (!this.deps.client.isAvailable() || !(await this.deps.hasApps())) return T.IDLE_MS;
			// Only a machine that can transcribe takes clips; another one of the account may.
			if (!(await this.deps.talk.getStatus()).whisperReady) return T.IDLE_MS;
			const data = await this.deps.client.request<{ job: AppTranscriptionJob | null }>('GET', '/transcriptions/next', {
				query: { wait: T.WAIT_S },
				timeoutMs: T.POLL_TIMEOUT_MS,
			});
			this.failures = 0;
			if (data?.job) await this.answer(data.job);
			return T.NEXT_MS;
		} catch (error) {
			if (error instanceof AppsCloudError && error.status === 404) return T.UNSUPPORTED_MS;
			this.failures++;
			this.logger.debug('App transcription poll failed', { error: error instanceof Error ? error.message : String(error) });
			return Math.min(T.ERROR_BACKOFF_MS * 2 ** (this.failures - 1), T.MAX_BACKOFF_MS);
		}
	}

	private async answer(job: AppTranscriptionJob): Promise<void> {
		if (!JOB_ID_RE.test(job.id)) return;
		let body: { text: string } | { error: { code: string; message: string } };
		try {
			const result = await this.deps.talk.transcribe(
				{ audio: job.audio, mimeType: job.mimeType, language: job.language },
				{ maxAudioBytes: T.MAX_AUDIO_BYTES, maxDurationSec: T.MAX_DURATION_SEC, requestTimeoutMs: T.DEADLINE_MS },
			);
			body = { text: result.text };
		} catch (error) {
			body =
				error instanceof TalkTranscribeError
					? { error: { code: error.code, message: error.message } }
					: { error: { code: 'failed', message: 'Transcription failed' } };
		}
		await this.deps.client.request('POST', `/transcriptions/${job.id}/result`, { body });
		this.logger.info('App clip answered', { appId: job.appId, ok: 'text' in body });
	}

	private schedule(delayMs: number, generation: number): void {
		this.timer = setTimeout(() => {
			void this.tick().then((next) => {
				if (this.running && generation === this.generation) this.schedule(next, generation);
			});
		}, delayMs);
		this.timer.unref?.();
	}
}
