/**
 * Tests for the agent avatar store and its checks.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AGENT_AVATAR_CONSTANTS } from '../../constants.js';
import { AgentAvatarError, AgentAvatarService, cleanAgentAvatar, isSingleEmoji } from './agent-avatar.service.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function refusal(fn: () => unknown): AgentAvatarError {
	try {
		fn();
	} catch (err) {
		if (err instanceof AgentAvatarError) return err;
		throw err;
	}
	throw new Error('expected a refusal');
}

describe('isSingleEmoji', () => {
	it('takes one emoji, joined ones and flags included', () => {
		for (const ok of ['🦊', '👩‍💻', '👨‍👩‍👧‍👦', '🇨🇦', '❤️', '👍🏽']) expect(isSingleEmoji(ok)).toBe(true);
	});

	it('refuses text, several emoji, and nothing', () => {
		for (const bad of ['', 'A', 'ok', '🦊🦊', '🦊a', '1', ' ', '<b>', '🦊 🦊']) expect(isSingleEmoji(bad)).toBe(false);
	});
});

describe('cleanAgentAvatar', () => {
	it('keeps an emoji, a colour (lower case) and an image', () => {
		expect(cleanAgentAvatar({ type: 'emoji', value: ' 🦊 ' })).toEqual({ type: 'emoji', value: '🦊' });
		expect(cleanAgentAvatar({ type: 'color', value: '#2563EB' })).toEqual({ type: 'color', value: '#2563eb' });
		expect(cleanAgentAvatar({ type: 'image', value: PNG })).toEqual({ type: 'image', value: PNG });
	});

	it('keeps only its own fields', () => {
		expect(cleanAgentAvatar({ type: 'emoji', value: '🦊', extra: 'x' })).toEqual({ type: 'emoji', value: '🦊' });
	});

	it('refuses an unknown type or a missing value', () => {
		expect(refusal(() => cleanAgentAvatar({ type: 'url', value: 'https://example.com/a.png' })).code).toBe('invalid');
		expect(refusal(() => cleanAgentAvatar({ type: 'emoji' })).code).toBe('invalid');
		expect(refusal(() => cleanAgentAvatar('🦊')).code).toBe('invalid');
		expect(refusal(() => cleanAgentAvatar(null)).code).toBe('invalid');
	});

	it('refuses a colour that is not #rrggbb', () => {
		for (const bad of ['red', '#fff', '#12345g', 'rgb(1,2,3)', '#2563eb;background:url(x)']) {
			expect(refusal(() => cleanAgentAvatar({ type: 'color', value: bad })).code).toBe('invalid');
		}
	});

	it('refuses an image that is not a PNG, JPEG or WebP data URL', () => {
		for (const bad of [
			'https://example.com/a.png',
			'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
			'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
			'data:text/html;base64,PGI+',
			'data:image/png;base64,',
			'data:image/png;base64,ab cd',
			'data:image/png,plain',
		]) {
			expect(refusal(() => cleanAgentAvatar({ type: 'image', value: bad })).code).toBe('invalid');
		}
	});

	it('refuses an image over the size limit with 413', () => {
		const big = `data:image/jpeg;base64,${'A'.repeat(AGENT_AVATAR_CONSTANTS.IMAGE_MAX_CHARS)}`;
		const err = refusal(() => cleanAgentAvatar({ type: 'image', value: big }));
		expect(err.code).toBe('too_large');
		expect(err.status).toBe(413);
	});
});

describe('AgentAvatarService', () => {
	let dir: string;
	let file: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-avatars-'));
		file = path.join(dir, 'agent-avatars.json');
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('has nothing before anything is set', async () => {
		expect(await new AgentAvatarService({ filePath: file }).list()).toEqual({});
	});

	it('sets, replaces and lists avatars by session', async () => {
		const svc = new AgentAvatarService({ filePath: file });
		expect(await svc.set('mkt-ella', { type: 'emoji', value: '🦊' })).toEqual({ type: 'emoji', value: '🦊' });
		await svc.set('mkt-luna', { type: 'image', value: PNG });
		await svc.set('mkt-ella', { type: 'color', value: '#DC2626' });
		expect(await svc.list()).toEqual({ 'mkt-ella': { type: 'color', value: '#dc2626' }, 'mkt-luna': { type: 'image', value: PNG } });
		// Another instance (a restart) reads the same file.
		expect(Object.keys(await new AgentAvatarService({ filePath: file }).list())).toEqual(['mkt-ella', 'mkt-luna']);
	});

	it('goes back to the default with null', async () => {
		const svc = new AgentAvatarService({ filePath: file });
		await svc.set('mkt-ella', { type: 'emoji', value: '🦊' });
		expect(await svc.set('mkt-ella', null)).toBeNull();
		expect(await svc.list()).toEqual({});
		// Taking away one that was never set is fine.
		expect(await svc.set('mkt-none', null)).toBeNull();
	});

	it('refuses a bad session and a bad avatar, and keeps what it had', async () => {
		const svc = new AgentAvatarService({ filePath: file });
		await svc.set('mkt-ella', { type: 'emoji', value: '🦊' });
		await expect(svc.set('../etc', { type: 'emoji', value: '🦊' })).rejects.toMatchObject({ code: 'invalid' });
		await expect(svc.set(undefined, { type: 'emoji', value: '🦊' })).rejects.toMatchObject({ code: 'invalid' });
		await expect(svc.set('mkt-ella', { type: 'emoji', value: 'fox' })).rejects.toMatchObject({ code: 'invalid' });
		expect(await svc.list()).toEqual({ 'mkt-ella': { type: 'emoji', value: '🦊' } });
	});

	it('refuses an agent this machine does not have, but still lets its avatar be taken away', async () => {
		const svc = new AgentAvatarService({ filePath: file, isKnownAgent: async (s) => s === 'mkt-ella' });
		await expect(svc.set('mkt-ghost', { type: 'emoji', value: '🦊' })).rejects.toMatchObject({ code: 'unknown_agent', status: 404 });
		await svc.set('mkt-ella', { type: 'emoji', value: '🦊' });
		expect(await svc.set('mkt-ghost', null)).toBeNull();
		expect(Object.keys(await svc.list())).toEqual(['mkt-ella']);
	});

	it('leaves out entries of a hand-edited file that are not avatars', async () => {
		fs.writeFileSync(file, JSON.stringify({ 'mkt-ella': { type: 'emoji', value: '🦊' }, 'mkt-luna': { type: 'image', value: 'javascript:alert(1)' }, 'bad session!': { type: 'emoji', value: '🦊' }, 'mkt-max': 'x' }));
		expect(await new AgentAvatarService({ filePath: file }).list()).toEqual({ 'mkt-ella': { type: 'emoji', value: '🦊' } });
	});

	it('reads a broken file as empty', async () => {
		fs.writeFileSync(file, '[1,2,3]');
		expect(await new AgentAvatarService({ filePath: file }).list()).toEqual({});
	});

	it('stops at the most avatars a machine keeps', async () => {
		const full: Record<string, unknown> = {};
		for (let i = 0; i < AGENT_AVATAR_CONSTANTS.MAX_AGENTS; i++) full[`a-${i}`] = { type: 'color', value: '#2563eb' };
		fs.writeFileSync(file, JSON.stringify(full));
		const svc = new AgentAvatarService({ filePath: file });
		await expect(svc.set('one-more', { type: 'emoji', value: '🦊' })).rejects.toMatchObject({ code: 'full', status: 409 });
		// One that already has an avatar can still change it.
		expect(await svc.set('a-0', { type: 'emoji', value: '🦊' })).toEqual({ type: 'emoji', value: '🦊' });
	});
});
