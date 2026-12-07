/**
 * Tests for the coordination view: the status-relay heuristic (fixtures
 * copied from the CE team's messages, 2026-12-03 … 12-07), edges, hub.
 */

import { classifyStatusRelay, edgeTotals, fileKey, filePathsIn, findHub, hubRoute, relayLabel, slug, type CoordinationMessage } from './audit-coordination.js';

describe('classifyStatusRelay', () => {
	it.each([
		['Otto：队列行已在 2026-12-05/publish-queue.md（第 2 行），请发。', { topic: 'queue', kind: 'request', file: 'publish-queue.md' }],
		['Wren：已发：0fa159f4…队列行已改，live.md 已记', { topic: 'publish', kind: 'report', file: 'live.md' }],
		['请入队（sha 1a2b3c4），我再 dry、发', { topic: 'queue', kind: 'request' }],
		['second review please: .crewly/specs/posts-daily/2026-12-05/h1b-fee.md, sha 3f9e2a1', { topic: 'review', kind: 'request', file: 'specs/posts-daily/<date>/' }],
		['Queued row 4 in publish-queue.md, please publish.', { topic: 'queue', kind: 'request', file: 'publish-queue.md' }],
		['Published 0fa159f4, live.md updated.', { topic: 'publish', kind: 'report', file: 'live.md' }],
		['[TRACE:tr-9] 复核 PASS，已写入 2026-12-06/review-h1b.md', { topic: 'status', kind: 'report', file: 'review-h1b.md' }],
	])('flags %s', (body, want) => {
		expect(classifyStatusRelay(body)).toEqual(want);
	});

	it.each([
		// A problem is new information
		['publish-queue.md 第 2 行发布失败：API 返回 403，帮我看下'],
		['Row 3 in publish-queue.md is blocked: the image link is broken'],
		// Review comments are content, not a pointer to a file
		['Draft 3 review: the second paragraph says the fee applies to renewals; the source says only new petitions. Please fix and resend.'],
		// A brief that names an input file but reports no state
		["Please write today's post on the OPT extension, picks.json item 3, angle: what changes for STEM students."],
		// Acknowledgements and plain chat
		['收到'],
		['done'],
		['Please review PR #123 when you can'],
		// A URL is not a shared repo file
		['See https://example.com/feed.json, updated'],
		// Too long to be a relay
		[`已发 live.md ${'细节'.repeat(250)}`],
	])('does not flag %s', (body) => {
		expect(classifyStatusRelay(body)).toBeNull();
	});
});

describe('file helpers', () => {
	it('finds repo paths and skips URLs', () => {
		expect(filePathsIn('队列行已在 2026-12-05/publish-queue.md（第 2 行），live.md 已记')).toEqual(['2026-12-05/publish-queue.md', 'live.md']);
		expect(filePathsIn('https://x.com/a.json and ./b.yaml')).toEqual(['./b.yaml']);
	});

	it('groups queue files by name and review files by folder', () => {
		expect(fileKey('2026-12-05/publish-queue.md', 'queue')).toBe('publish-queue.md');
		expect(fileKey('posts-daily/2026-12-05/drafts/a.md', 'review')).toBe('posts-daily/<date>/drafts/');
		expect(fileKey('a.md', 'review')).toBe('a.md');
	});

	it('makes slugs and labels', () => {
		expect(slug('publish-queue.md')).toBe('publish-queue');
		expect(slug('specs/posts-daily/<date>/')).toBe('specs-posts-daily');
		expect(slug('数据')).toBe('shared');
		expect(relayLabel('queue')).toBe('queued / please publish');
		expect(relayLabel('status')).toBe('status update');
	});
});

describe('edges and hub', () => {
	const msgs = (from: string, to: string, n: number, tokens = 10): CoordinationMessage[] => Array.from({ length: n }, () => ({ from, to, tokens }));

	it('totals edges, busiest first', () => {
		const e = edgeTotals([...msgs('wren', 'otto', 3), ...msgs('otto', 'wren', 1, 100), ...msgs('vera', 'wren', 2)]);
		expect(e.map((x) => [x.from, x.to, x.messages, x.tokens])).toEqual([
			['otto', 'wren', 1, 100],
			['wren', 'otto', 3, 30],
			['vera', 'wren', 2, 20],
		]);
	});

	it('names a hub only above the share, with enough messages and members', () => {
		const team = [...msgs('wren', 'otto', 12), ...msgs('vera', 'wren', 8), ...msgs('vera', 'otto', 3)];
		expect(findHub(team)).toMatchObject({ session: 'wren', messages: 20, share: 0.87 });
		expect(findHub(team.slice(0, 10))).toBeNull(); // too few messages
		expect(findHub(msgs('wren', 'otto', 30))).toBeNull(); // two members: both are in every message
		expect(findHub([...msgs('a', 'b', 10), ...msgs('c', 'd', 10), ...msgs('e', 'f', 10)])).toBeNull(); // nobody above 50%
	});

	it('finds the busiest route through the hub between two other members', () => {
		const edges = edgeTotals([...msgs('vera', 'wren', 8), ...msgs('wren', 'otto', 12), ...msgs('wren', 'vera', 20)]);
		expect(hubRoute('wren', edges)).toMatchObject({ into: { from: 'vera' }, out: { to: 'otto' }, passThrough: 8 });
		expect(hubRoute('wren', edgeTotals(msgs('wren', 'vera', 5)))).toBeNull();
	});
});
