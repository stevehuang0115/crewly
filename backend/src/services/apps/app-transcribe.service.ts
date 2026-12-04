/**
 * App voice input (`crewly.transcribe`, crewly-services apps SPEC §22): this
 * machine's half. Cloud nudges over the relay when one of the owner's app
 * pages sends a clip; if this machine can transcribe, it fetches the clip
 * once, turns it into text with the same local whisper Talk uses, and posts
 * the text back. Nothing runs between nudges.
 *
 * The audio is only held by the transcribe service's temp directory for the
 * run. Neither audio nor transcript is logged.
 *
 * @module services/apps/app-transcribe.service
 */

import { CREWLY_APPS_CONSTANTS } from '../../constants.js';
import { LoggerService, type ComponentLogger } from '../core/logger.service.js';
import { TalkTranscribeError, type TalkTranscribeService } from '../talk/talk-transcribe.service.js';
import type { AppsCloudClient } from './apps-cloud.client.js';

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
export interface AppTranscribeDeps {
	client: Pick<AppsCloudClient, 'isAvailable' | 'request'>;
	talk: Pick<TalkTranscribeService, 'getStatus' | 'transcribe'>;
	logger?: ComponentLogger;
}

export class AppTranscribeService {
	private readonly logger: ComponentLogger;
	private busy: Promise<void> | null = null;
	private again = false;

	constructor(private readonly deps: AppTranscribeDeps) {
		this.logger = deps.logger ?? LoggerService.getInstance().createComponentLogger('AppTranscribe');
	}

	/**
	 * A clip is waiting. Nudges that arrive while one is being worked on are
	 * folded into one more look. Never rejects.
	 *
	 * @returns Resolves when there is nothing left to take
	 */
	onNudge(): Promise<void> {
		if (this.busy) {
			this.again = true;
			return this.busy;
		}
		this.busy = (async () => {
			do {
				this.again = false;
				await this.takeWaiting();
			} while (this.again);
		})().finally(() => {
			this.busy = null;
		});
		return this.busy;
	}

	private async takeWaiting(): Promise<void> {
		try {
			if (!this.deps.client.isAvailable()) return;
			// Only a machine that can transcribe takes clips; another one of the account may.
			if (!(await this.deps.talk.getStatus()).whisperReady) return;
			for (let i = 0; i < T.MAX_PER_NUDGE; i++) {
				const data = await this.deps.client.request<{ job: AppTranscriptionJob | null }>('GET', '/transcriptions/next');
				if (!data?.job || !JOB_ID_RE.test(data.job.id)) return;
				await this.answer(data.job);
			}
		} catch (error) {
			this.logger.warn('App clip not handled', { error: error instanceof Error ? error.message : String(error) });
		}
	}

	private async answer(job: AppTranscriptionJob): Promise<void> {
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
}
