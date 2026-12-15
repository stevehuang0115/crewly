/**
 * Tests for the runtime-fallback wiring helpers (handover file).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildCrewlyAgentTargets, carryClaudeConversation, claudeHomeOfTarget, crewlyAgentModelsInUse, writeRuntimeHandover } from './runtime-fallback.wiring.js';

describe('writeRuntimeHandover', () => {
	let home: string;
	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-handover-'));
	});
	afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

	it('writes a switch handover with the WorkItem under CREWLY_HOME/handover', () => {
		const file = writeRuntimeHandover(
			home,
			{ sessionName: 'dev-1', from: 'codex-cli', to: 'crewly-agent', direction: 'switch', conversationId: null, workItem: { id: 'wi-1', title: 'Ship it' } },
			undefined,
			new Date(Date.UTC(2026, 9, 1, 12)),
		);
		expect(path.dirname(file)).toBe(path.join(home, 'handover'));
		const text = fs.readFileSync(file, 'utf-8');
		expect(text).toContain('You were running on Codex. It ran out of usage, so Crewly moved you to Crewly Agent until it resets.');
		expect(text).toContain('WorkItem wi-1 ("Ship it")');
		expect(text).toContain('is not readable here');
	});

	it('carries the previous handover forward when the source conversation is unreadable', () => {
		const first = writeRuntimeHandover(
			home,
			{ sessionName: 'dev-1', from: 'codex-cli', to: 'antigravity-cli', direction: 'switch', conversationId: null, workItem: null },
			undefined,
			new Date(Date.UTC(2026, 9, 1, 12)),
		);
		// A readable first handover, as the Claude -> Antigravity hop would write.
		fs.writeFileSync(first, '# Handover: runtime change\n\n### You — earlier\nThe three-video plan: intro, demo, wrap-up.\n');
		const second = writeRuntimeHandover(
			home,
			{ sessionName: 'dev-1', from: 'antigravity-cli', to: 'crewly-agent', direction: 'switch', conversationId: null, workItem: null },
			undefined,
			new Date(Date.UTC(2026, 9, 1, 13)),
		);
		const text = fs.readFileSync(second, 'utf-8');
		expect(text).toContain('is not readable here');
		expect(text).toContain('The three-video plan: intro, demo, wrap-up.');
		expect(text).toContain(first);
	});

	it('includes the end of a Claude Code transcript when there is one', () => {
		const cwd = path.join(home, 'proj');
		const claudeHome = path.join(os.homedir(), '.claude');
		const slug = path.resolve(cwd).replace(/[/.]/g, '-');
		const dir = path.join(claudeHome, 'projects', slug);
		fs.mkdirSync(dir, { recursive: true });
		const transcript = path.join(dir, 'conv-1.jsonl');
		fs.writeFileSync(
			transcript,
			`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Please fix the login page' } })}\n` +
				`${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on the login page fix now.' }] } })}\n`,
		);
		try {
			const file = writeRuntimeHandover(
				home,
				{ sessionName: 'dev-1', from: 'claude-code', to: 'crewly-agent', direction: 'switch', conversationId: 'conv-1', workItem: null },
				cwd,
			);
			const text = fs.readFileSync(file, 'utf-8');
			expect(text).toContain('You were running on Claude Code.');
			expect(text).not.toContain('is not readable here');
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads the transcript of another Claude Code account from that account's config dir (#942)", () => {
		const previous = process.env.CREWLY_HOME;
		process.env.CREWLY_HOME = home;
		try {
			const cwd = path.join(home, 'proj');
			const slug = path.resolve(cwd).replace(/[/.]/g, '-');
			const dir = path.join(home, 'claude-accounts', 'b', 'projects', slug);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(
				path.join(dir, 'conv-b.jsonl'),
				`${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Deploy the site' } })}\n` +
					`${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Deploying now.' }] } })}\n`,
			);
			const file = writeRuntimeHandover(
				home,
				{ sessionName: 'dev-1', from: 'claude-code@b', to: 'crewly-agent', direction: 'switch', conversationId: 'conv-b', workItem: null },
				cwd,
			);
			const text = fs.readFileSync(file, 'utf-8');
			expect(text).toContain('You were running on Claude Code (b).');
			expect(text).not.toContain('is not readable here');
		} finally {
			if (previous === undefined) delete process.env.CREWLY_HOME;
			else process.env.CREWLY_HOME = previous;
		}
	});

	it('words a revert', () => {
		const file = writeRuntimeHandover(home, { sessionName: 'dev-1', from: 'crewly-agent', to: 'claude-code', direction: 'revert', conversationId: null, workItem: null }, undefined);
		expect(fs.readFileSync(file, 'utf-8')).toContain('Claude Code is back, so Crewly moved you back.');
	});

	it('words a move to a better fallback', () => {
		const file = writeRuntimeHandover(home, { sessionName: 'crewly-orc', from: 'claude-code@b', to: 'claude-code', direction: 'upgrade', conversationId: null, workItem: null }, undefined);
		expect(fs.readFileSync(file, 'utf-8')).toContain('You were running on Claude Code (b). Claude Code has usage again and comes first in your fallback order, so Crewly moved you there.');
	});
});

describe('carryClaudeConversation (account switch keeps the conversation, crewly#1344)', () => {
	let home: string;
	let previous: string | undefined;
	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-carry-'));
		previous = process.env.CREWLY_HOME;
		process.env.CREWLY_HOME = home;
	});
	afterEach(() => {
		if (previous === undefined) delete process.env.CREWLY_HOME;
		else process.env.CREWLY_HOME = previous;
		fs.rmSync(home, { recursive: true, force: true });
	});

	it("copies the transcript from one account's config dir into the other's, under the same cwd slug", () => {
		const cwd = path.join(home, 'proj');
		fs.mkdirSync(cwd);
		const slug = path.resolve(cwd).replace(/[/.]/g, '-');
		const fromDir = path.join(claudeHomeOfTarget('claude-code@a'), 'projects', slug);
		fs.mkdirSync(fromDir, { recursive: true });
		fs.writeFileSync(path.join(fromDir, 'conv-1.jsonl'), '{"type":"user","message":{"content":"hello"}}\n');

		expect(carryClaudeConversation({ sessionName: 'dev-1', from: 'claude-code@a', to: 'claude-code@b', conversationId: 'conv-1', cwd })).toBe(true);
		expect(fs.readFileSync(path.join(claudeHomeOfTarget('claude-code@b'), 'projects', slug, 'conv-1.jsonl'), 'utf8')).toContain('hello');
		expect(claudeHomeOfTarget('claude-code@b')).toBe(path.join(home, 'claude-accounts', 'b'));
		expect(claudeHomeOfTarget('claude-code')).toBe(path.join(os.homedir(), '.claude'));
	});

	it('is true for the same account on both sides, false with no cwd or no transcript', () => {
		const cwd = path.join(home, 'proj');
		fs.mkdirSync(cwd);
		expect(carryClaudeConversation({ sessionName: 'dev-1', from: 'claude-code@a', to: 'claude-code@a', conversationId: 'x', cwd })).toBe(true);
		expect(carryClaudeConversation({ sessionName: 'dev-1', from: 'claude-code@a', to: 'claude-code@b', conversationId: 'x', cwd: undefined })).toBe(false);
		expect(carryClaudeConversation({ sessionName: 'dev-1', from: 'claude-code@a', to: 'claude-code@b', conversationId: 'missing', cwd })).toBe(false);
	});
});

describe('crewlyAgentModelsInUse', () => {
	it('lists each provider the Crewly Agent runtime uses (orchestrator + members), once', async () => {
		const storage = {
			getOrchestratorStatus: async () => ({ runtimeType: 'crewly-agent', modelId: 'deepseek/deepseek-chat' }),
			getProjects: async () => [],
			getTeams: async () => [
				{
					id: 't1',
					name: 'T',
					projectIds: [],
					members: [
						{ id: 'm1', name: 'A', role: 'dev', sessionName: 'a', runtimeType: 'crewly-agent', modelId: 'deepseek/deepseek-reasoner' },
						{ id: 'm2', name: 'B', role: 'dev', sessionName: 'b', runtimeType: 'claude-code', modelId: 'opus' },
						{ id: 'm3', name: 'C', role: 'dev', sessionName: 'c', runtimeType: 'crewly-agent' },
					],
				},
			],
		};
		await expect(crewlyAgentModelsInUse(storage)).resolves.toEqual([
			{ provider: 'deepseek', model: 'deepseek-chat' },
			{ provider: 'google' },
		]);
	});
});

describe('buildCrewlyAgentTargets (probe targets carry the base URL the agent runs with)', () => {
	const getApiKey = async (p: string) => (p === 'kimi' || p === 'qwen' ? 'sk-x' : undefined);

	it('prefers the Settings base URL, then the env var, and omits it when neither is set', async () => {
		const targets = await buildCrewlyAgentTargets({
			models: [
				{ provider: 'kimi', model: 'kimi-k2' },
				{ provider: 'qwen', model: 'qwen-plus' },
			],
			savedBaseUrls: { kimi: ' https://my.kimi.test/v1 ' },
			getApiKey: getApiKey as never,
			env: { QWEN_BASE_URL: 'https://qwen.env.test/v1', KIMI_BASE_URL: 'https://ignored.test' },
		});
		expect(targets).toEqual([
			{ provider: 'kimi', apiKey: 'sk-x', model: 'kimi-k2', baseUrl: 'https://my.kimi.test/v1' },
			{ provider: 'qwen', apiKey: 'sk-x', model: 'qwen-plus', baseUrl: 'https://qwen.env.test/v1' },
		]);
		const none = await buildCrewlyAgentTargets({ models: [{ provider: 'kimi', model: 'm' }], savedBaseUrls: {}, getApiKey: getApiKey as never, env: {} });
		expect('baseUrl' in none[0]).toBe(false);
	});

	it('skips a provider with no saved key', async () => {
		const targets = await buildCrewlyAgentTargets({ models: [{ provider: 'glm', model: 'm' }], savedBaseUrls: {}, getApiKey: getApiKey as never, env: {} });
		expect(targets).toEqual([]);
	});
});
