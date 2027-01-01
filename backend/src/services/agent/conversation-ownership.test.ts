/**
 * Tests for Conversation Ownership
 *
 * @module services/agent/conversation-ownership.test
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { conversationRefusal, latestOwnCopy, readLoginAccountUuid, readTranscriptOwnership } from './conversation-ownership.js';

describe('conversation-ownership', () => {
	let dir: string;
	const write = (name: string, lines: unknown[]): string => {
		const file = path.join(dir, name);
		fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n'));
		return file;
	};

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownership-'));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it('reads the first agent and the latest account, past a very large middle', () => {
		const file = write('t.jsonl', [
			{ type: 'agent-setting', agentSetting: 'sage' },
			{ type: 'session-owner', accountUuid: 'first' },
			{ type: 'user', message: 'x'.repeat(3 * 1024 * 1024) },
			{ type: 'agent-setting', agentSetting: 'ella' },
			{ type: 'session-owner', accountUuid: 'latest' },
		]);
		expect(readTranscriptOwnership(file)).toEqual({ agent: 'sage', accountUuid: 'latest' });
	});

	it('ignores the same words quoted inside a message, and a missing file', () => {
		const file = write('t.jsonl', [{ type: 'user', agentSetting: 'sage', accountUuid: 'a', message: 'quoted' }]);
		expect(readTranscriptOwnership(file)).toEqual({ agent: null, accountUuid: null });
		expect(readTranscriptOwnership(path.join(dir, 'gone'))).toEqual({ agent: null, accountUuid: null });
	});

	it('reads the account of the default login and of an account home', () => {
		fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'main' } }));
		const other = path.join(dir, 'other');
		fs.mkdirSync(other);
		fs.writeFileSync(path.join(other, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'second' } }));
		expect(readLoginAccountUuid(undefined, dir)).toBe('main');
		expect(readLoginAccountUuid(path.join(dir, '.claude'), dir)).toBe('main');
		expect(readLoginAccountUuid(other, dir)).toBe('second');
		expect(readLoginAccountUuid(path.join(dir, 'none'), dir)).toBeNull();
	});

	it('refuses another agent\'s conversation and allows an unclaimed unknown one', () => {
		const transcript = write('t.jsonl', [{ type: 'agent-setting', agentSetting: 'sage' }]);
		const none = new Map<string, string>();
		expect(conversationRefusal({ sessionName: 'ella', sessionId: 'c', transcript, claimedByOthers: none })).toContain('sage');
		expect(conversationRefusal({ sessionName: 'ella', sessionId: 'c', transcript: null, claimedByOthers: none })).toBeNull();
		expect(conversationRefusal({ sessionName: 'ella', sessionId: 'c', transcript: null, claimedByOthers: new Map([['c', 'sage']]) })).toContain('sage');
	});

	describe('latestOwnCopy', () => {
		const copyOf = (id: string, source: string, agents: string[], account = 'new'): void => {
			const file = write(`${id}.jsonl`, [
				{ forkedFrom: { sessionId: source, messageUuid: 'm' }, type: 'user' },
				...agents.map((agentSetting) => ({ type: 'agent-setting', agentSetting })),
				{ type: 'session-owner', accountUuid: account },
			]);
			const at = new Date(Date.now() + Number(id.slice(1)) * 1000);
			fs.utimesSync(file, at, at);
		};
		const follow = (): string =>
			latestOwnCopy({ sessionName: 'ella', sessionId: 'c0', transcript: path.join(dir, 'c0.jsonl'), loginAccountUuid: 'new' });

		beforeEach(() => {
			write('c0.jsonl', [{ type: 'agent-setting', agentSetting: 'ella' }, { type: 'session-owner', accountUuid: 'old' }]);
		});

		it('follows copies of copies to the newest one', () => {
			copyOf('c1', 'c0', ['ella']);
			copyOf('c2', 'c1', ['ella']);
			expect(follow()).toBe('c2');
		});

		it('skips a copy another agent ran, and one made on another account', () => {
			copyOf('c1', 'c0', ['ella']);
			copyOf('c2', 'c0', ['ella', 'sage']);
			copyOf('c3', 'c0', ['sage']);
			copyOf('c4', 'c0', ['ella'], 'third');
			expect(follow()).toBe('c1');
		});

		it('follows a copy that names its agent only after a very large start', () => {
			write('c1.jsonl', [
				{ forkedFrom: { sessionId: 'c0' }, type: 'user', message: 'x'.repeat(2 * 1024 * 1024) },
				{ type: 'agent-setting', agentSetting: 'ella' },
				{ type: 'session-owner', accountUuid: 'new' },
			]);
			expect(follow()).toBe('c1');
		});

		it('keeps the id on file when there is no copy', () => {
			copyOf('c9', 'someone-else', ['ella']);
			expect(follow()).toBe('c0');
		});
	});
});
