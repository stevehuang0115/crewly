/**
 * Tests for the FYI detector and the held-FYI formatting.
 *
 * Chinese fixtures are copied from real agent-to-agent messages in the
 * 2026-11-28 usage audit (allowed exception to the English-only rule).
 */
import { describe, it, expect } from '@jest/globals';
import {
	detectFyi,
	stripNameLabel,
	weightedLength,
	formatFyiBlock,
	withFyiBlock,
	FYI_BLOCK_HEADER,
	FYI_STANDALONE_HEADER,
} from './fyi-message.js';

describe('detectFyi', () => {
	describe('real messages from the audit are FYIs', () => {
		it.each([
			['G1：SALT 结果收到。这两篇不用再看。不用回。', 'no-reply-marker'],
			['收到，谢谢。没回不再追问。', 'pure-ack'],
			['Theo：收到并已记下。', 'pure-ack'],
			['已收到', 'pure-ack'],
			['好的', 'pure-ack'],
			['谢谢！', 'pure-ack'],
			['Got it', 'pure-ack'],
			['Thanks!', 'pure-ack'],
			['Noted, thanks.', 'pure-ack'],
			['Ack.', 'pure-ack'],
			['Acknowledged.', 'pure-ack'],
		])('%s', (text, reason) => {
			expect(detectFyi(text)).toBe(reason);
		});
	});

	describe('explicit no-reply markers', () => {
		it.each([
			'部署完成，已经切到新版本，无需回复。',
			'第三批数据已经同步到表里了，不必回。',
			'旧的两个分支我已删掉，这件事无需再做。',
			'第二版文案已经发给 Steve，不用回复',
			'Deploy of 1.2.3 finished, all checks green. No reply needed.',
			'Merged #42 and cut the release notes; no need to reply.',
			'FYI: the staging DB is being migrated tonight, expect a short outage.',
			'fyi the cron moved to 02:00 UTC',
		])('%s', (text) => {
			expect(detectFyi(text)).toBe('no-reply-marker');
		});

		it('long messages start a turn even when they carry a marker', () => {
			const long = `Weekly numbers: ${'signups up 12%, churn flat, '.repeat(10)}no reply needed.`;
			expect(detectFyi(long)).toBeNull();
		});

		it('a work hand-over that ends with 不用回 starts a turn', () => {
			const handover =
				'G1：SALT 结果收到。两篇已经过了复核，可以发布。现在待你审的是 posts 第 3、4、5 篇，' +
				'第 3 篇的图片还缺一张正文图，第 4 篇的标题要再改短一点，第 5 篇的官方链接我补了两个，' +
				'审完直接在线程里标 PASS 就行，发布我这边会接着做。不用回。';
			expect(detectFyi(handover)).toBeNull();
		});
	});

	describe('messages that must start a turn', () => {
		it.each([
			// questions disqualify, even with an ack or a marker
			'收到，能帮我看一下 PR #42 吗？',
			'收到。下一步是什么?',
			'Thanks! Is the deploy done?',
			'FYI: the build is red — can you take a look?',
			'不用回，但请今天把 PR #42 合了',
			'Thanks, please rebase onto main before merging.',
			'Got it. Could you also update the changelog',
			'收到，麻烦再跑一次测试',
			// substantive messages that open with an ack word
			'收到，我这边发现 X 有问题，需要修改 Y 配置后再跑一次全量测试，结果出来再同步',
			'Thanks. I looked at the failing job: the cache key changed in #41, so every run misses it. I am reverting that line now and will re-run.',
			// "回" inside a longer word is not a no-reply marker
			'不用回滚，直接在新分支上修复并重新部署到 staging 环境验证完再说',
			// ordinary work
			'PR #42 is ready for review',
			'Here is the brief for the landing page: three sections, hero first.',
			'',
		])('%s', (text) => {
			expect(detectFyi(text)).toBeNull();
		});

		it('is null for a non-string', () => {
			expect(detectFyi(undefined as unknown as string)).toBeNull();
		});
	});

	it('strips the sender name label before judging', () => {
		expect(detectFyi('Atlas: thanks', 'Atlas')).toBe('pure-ack');
		expect(detectFyi('Pia：收到', 'Pia')).toBe('pure-ack');
	});
});

describe('stripNameLabel', () => {
	it('removes a short leading label', () => {
		expect(stripNameLabel('Theo：收到并已记下')).toBe('收到并已记下');
		expect(stripNameLabel('G1: done')).toBe('done');
	});

	it('keeps a label that is itself an acknowledgement', () => {
		expect(stripNameLabel('收到：三件事都记下了')).toBe('收到：三件事都记下了');
		expect(stripNameLabel('Thanks: will do')).toBe('Thanks: will do');
	});

	it('keeps a label longer than the limit unless it is the sender name', () => {
		const label = 'x'.repeat(30);
		expect(stripNameLabel(`${label}: hi`)).toBe(`${label}: hi`);
		expect(stripNameLabel(`${label}: hi`, label)).toBe('hi');
	});

	it('leaves text without a label alone (trimmed)', () => {
		expect(stripNameLabel('  hello world  ')).toBe('hello world');
	});
});

describe('weightedLength', () => {
	it('counts CJK characters twice and collapses whitespace', () => {
		expect(weightedLength('收到')).toBe(4);
		expect(weightedLength('ok  ok')).toBe(5);
		expect(weightedLength('收到，ok')).toBe(8);
	});
});

describe('held FYI formatting', () => {
	it('formats nothing as empty', () => {
		expect(formatFyiBlock([])).toBe('');
		expect(withFyiBlock('hello', [])).toBe('hello');
	});

	it('puts the FYIs after the message, oldest first, under one header', () => {
		const out = withFyiBlock('[MESSAGE from A] do X', ['[MESSAGE from B] 收到', '[MESSAGE from C] FYI deployed']);
		expect(out.startsWith('[MESSAGE from A] do X')).toBe(true);
		expect(out).toContain(FYI_BLOCK_HEADER);
		expect(out.indexOf('收到')).toBeLessThan(out.indexOf('FYI deployed'));
		expect(out.split(FYI_BLOCK_HEADER)).toHaveLength(2);
	});

	it('uses the standalone header when nothing else is delivered', () => {
		const out = formatFyiBlock(['a', 'b'], true);
		expect(out.startsWith(FYI_STANDALONE_HEADER)).toBe(true);
		expect(out).toBe(`${FYI_STANDALONE_HEADER}\n---\na\n---\nb`);
	});
});
