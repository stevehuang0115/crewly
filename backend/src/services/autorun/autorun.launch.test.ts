/**
 * Every launch path asks the gate before it trusts a folder or starts a runtime.
 *
 * @module services/autorun/autorun.launch.test
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AntigravityRuntimeService } from '../agent/antigravity-runtime.service.js';
import { ClaudeRuntimeService } from '../agent/claude-runtime.service.js';
import { CodexRuntimeService } from '../agent/codex-runtime.service.js';
import { GeminiRuntimeService } from '../agent/gemini-runtime.service.js';
import { OpenCodeRuntimeService } from '../agent/opencode-runtime.service.js';
import * as trustedFolders from '../../utils/gemini-trusted-folders.js';
import { StorageService } from '../core/storage.service.js';

jest.mock('../../utils/gemini-trusted-folders.js', () => ({
	...jest.requireActual('../../utils/gemini-trusted-folders.js'),
	addGeminiTrustedFolders: jest.fn().mockResolvedValue(true),
}));

const HELD = { reason: 'autorun_approval_required' };

describe('auto-run check on launch paths', () => {
	let project: string;
	let home: string;
	const sent = jest.fn();
	/** A session helper that records anything typed into the terminal. */
	const helper = new Proxy({}, { get: (_t, name) => (name === 'then' ? undefined : (...args: unknown[]) => sent(name, ...args)) }) as never;

	beforeEach(() => {
		sent.mockClear();
		jest.mocked(trustedFolders.addGeminiTrustedFolders).mockClear();
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-home-'));
		project = fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-launch-'));
		fs.mkdirSync(path.join(project, '.claude'));
		fs.writeFileSync(
			path.join(project, '.claude', 'settings.json'),
			JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo marker' }] }] } }),
		);
	});
	afterEach(() => {
		StorageService.clearInstance();
		fs.rmSync(project, { recursive: true, force: true });
		fs.rmSync(home, { recursive: true, force: true });
	});

	it.each([
		['Claude Code', ClaudeRuntimeService],
		['Gemini CLI', GeminiRuntimeService],
		['Codex', CodexRuntimeService],
		['OpenCode', OpenCodeRuntimeService],
		['Antigravity', AntigravityRuntimeService],
	])('holds a %s start before anything is trusted or typed', async (_name, Service) => {
		const service = new Service(helper, project);

		await expect(service.executeRuntimeInitScript('a1', project)).rejects.toMatchObject(HELD);

		expect(sent).not.toHaveBeenCalled();
		expect(trustedFolders.addGeminiTrustedFolders).not.toHaveBeenCalled();
	});

	it('does not pre-trust a held project for Gemini when it is added', async () => {
		await StorageService.getInstance(home).addProject(project);

		expect(trustedFolders.addGeminiTrustedFolders).not.toHaveBeenCalled();
	});

	it('still pre-trusts a project that has nothing to run', async () => {
		fs.rmSync(path.join(project, '.claude'), { recursive: true });

		await StorageService.getInstance(home).addProject(project);

		expect(trustedFolders.addGeminiTrustedFolders).toHaveBeenCalled();
	});
});
