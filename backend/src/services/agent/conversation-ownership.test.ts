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
		expect(readTranscriptOwnership(file)).toEqual({ agent: 'sage', accountUuid: 'latest', unproven: false });
	});

	it('ignores the same words quoted inside a message, and a missing file', () => {
		const file = write('t.jsonl', [{ type: 'user', agentSetting: 'sage', accountUuid: 'a', message: 'quoted' }]);
		expect(readTranscriptOwnership(file)).toEqual({ agent: null, accountUuid: null, unproven: false });
		expect(readTranscriptOwnership(path.join(dir, 'gone'))).toEqual({ agent: null, accountUuid: null, unproven: false });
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

	describe("copies of another agent's conversation (CREW-2232 review)", () => {
		const setting = (agentSetting: string) => ({ type: 'agent-setting', agentSetting });
		/** A copy with a large carried-over block that `runner` has since run. */
		const copy = (id: string, source: string, runner: string): string =>
			write(`${id}.jsonl`, [
				...Array.from({ length: 12 }, () => ({ forkedFrom: { sessionId: source }, type: 'user', t: 'y'.repeat(100000) })),
				setting('sage'),
				{ type: 'user', t: 'z'.repeat(1100000) },
				setting(runner),
			]);
		const refusal = (id: string, sessionName = 'ella'): string | null =>
			conversationRefusal({ sessionName, sessionId: id, transcript: path.join(dir, `${id}.jsonl`), claimedByOthers: new Map() });
		const resumeFor = (id: string): { id: string; refusal: string | null } => {
			const next = latestOwnCopy({ sessionName: 'ella', sessionId: id, transcript: path.join(dir, `${id}.jsonl`) });
			return { id: next, refusal: refusal(next) };
		};

		it('original on file: its copies are not followed', () => {
			write('orig.jsonl', [setting('sage')]);
			copy('c1', 'orig', 'ella');
			expect(resumeFor('orig')).toEqual({ id: 'orig', refusal: 'the conversation belongs to sage' });
		});

		it('copy on file: owned by its source', () => {
			write('orig.jsonl', [setting('sage')]);
			copy('c1', 'orig', 'ella');
			expect(resumeFor('c1').refusal).toBe('the conversation belongs to sage');
		});

		it('copy of a copy: followed back to the first source', () => {
			write('orig.jsonl', [setting('sage')]);
			copy('c1', 'orig', 'ella');
			copy('c2', 'c1', 'ella');
			expect(resumeFor('c2').refusal).toBe('the conversation belongs to sage');
		});

		it('source gone and only the end names an agent: unproven, not resumed', () => {
			write('c1.jsonl', [{ forkedFrom: { sessionId: 'gone' }, type: 'user', t: 'y'.repeat(1100000) }, setting('ella')]);
			expect(resumeFor('c1').refusal).toBe('nothing proves which agent made the conversation');
		});

		it("an agent's own copy with a large start still resumes", () => {
			write('orig.jsonl', [setting('ella')]);
			copy('c1', 'orig', 'ella');
			expect(resumeFor('orig')).toEqual({ id: 'c1', refusal: null });
			expect(resumeFor('c1')).toEqual({ id: 'c1', refusal: null });
		});
	});
});
