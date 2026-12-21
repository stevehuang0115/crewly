/**
 * Tests for installing a library skill from the workflow page.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { installLibrarySkill } from './workflows.service';

function answers(...list: Array<{ status?: number; body: unknown }>): ReturnType<typeof vi.fn> {
	const mock = vi.fn();
	for (const a of list) mock.mockResolvedValueOnce({ ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body });
	vi.stubGlobal('fetch', mock);
	return mock;
}
const noWait = async (): Promise<void> => undefined;

describe('installLibrarySkill', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('starts the install and waits until the job has succeeded', async () => {
		const fetchMock = answers(
			{ status: 202, body: { success: true, data: { jobId: 'j1', state: 'running' } } },
			{ body: { success: true, data: { jobId: 'j1', state: 'running' } } },
			{ body: { success: true, data: { jobId: 'j1', state: 'succeeded' } } },
		);
		await installLibrarySkill('content-judge', noWait);
		expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/skill-setup/install', '/api/skill-setup/jobs/j1', '/api/skill-setup/jobs/j1']);
		expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ id: 'content-judge' });
	});

	it('returns at once when the skill is already set up', async () => {
		const fetchMock = answers({ body: { success: true, data: { state: 'already-ready' } } });
		await installLibrarySkill('x', noWait);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('fails with the job message, and with the server words when refused', async () => {
		answers({ status: 202, body: { success: true, data: { jobId: 'j1', state: 'running' } } }, { body: { success: true, data: { state: 'failed', message: 'ffmpeg could not be installed' } } });
		await expect(installLibrarySkill('x', noWait)).rejects.toThrow('ffmpeg could not be installed');
		answers({ status: 403, body: { success: false, error: 'The owner has to approve this skill first' } });
		await expect(installLibrarySkill('x', noWait)).rejects.toThrow('The owner has to approve this skill first');
	});
});
