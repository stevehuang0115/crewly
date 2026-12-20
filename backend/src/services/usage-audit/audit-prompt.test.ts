import { bodyHash, classifyPrompt, isAcknowledgement, isMarkedNoReply, PROMPT_KINDS, promptText, unwrapPrompt } from './audit-prompt.js';

const HEADER =
	'[MESSAGE from Wren (CE) — a colleague, not the owner. Answer with send-message --to ce-wren-member-1; do not post it in an owner thread. It concerns work item wi-42 {route: work-item wi-42}; Wren answers the owner on it.]';

describe('audit-prompt', () => {
	describe('promptText', () => {
		it('reads a string prompt and text blocks', () => {
			expect(promptText('hi')).toBe('hi');
			expect(promptText([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }])).toBe('a\nb');
		});

		it('is null for a tool result or no text', () => {
			expect(promptText([{ type: 'tool_result', content: 'x' }])).toBeNull();
			expect(promptText([{ type: 'image' }])).toBeNull();
			expect(promptText(undefined)).toBeNull();
		});
	});

	it('unwraps the paste wrapper', () => {
		expect(unwrapPrompt('\n\n<pasted_content id="107e">\n\n[SYSTEM] x')).toBe('[SYSTEM] x');
	});

	describe('classifyPrompt', () => {
		it('reads sender, work item and body of a colleague message', () => {
			const c = classifyPrompt(`${HEADER}\nWren: please review draft 3 and send all comments at once.`);
			expect(c).toMatchObject({ kind: 'colleague', sender: 'ce-wren-member-1', workItemId: 'wi-42', ack: false, noReply: false });
			expect(c.body).toBe('Wren: please review draft 3 and send all comments at once.');
			expect(c.bodyHash).toHaveLength(40);
		});

		it('reads a cross-machine colleague message', () => {
			const c = classifyPrompt('[Message from colleague Lead (team 王律师增长团队, machine m.lan) — id abc. Reply with: message-colleague --to Lead --reply-to abc]\n好,等 Otto 的包。');
			expect(c).toMatchObject({ kind: 'colleague', sender: 'remote:Lead', ack: true });
		});

		it('flags acknowledgements and no-reply messages', () => {
			expect(classifyPrompt(`${HEADER}\nOtto：收到，CE-845 完成。`).ack).toBe(true);
			expect(classifyPrompt(`${HEADER}\nVera：两个出处已写进页面。无需回复。`).noReply).toBe(true);
		});

		it('sees through the paste wrapper', () => {
			expect(classifyPrompt(`\n\n<pasted_content id="1">\n${HEADER}\nGot it`).kind).toBe('colleague');
		});

		it.each([
			['[CHAT:abc] <owner> hi', 'owner'],
			['[SLACK:C1] hi', 'owner'],
			['[DECISION D-7] The owner chose "Yes"', 'owner'],
			['[CREWLY-DISPATCH] WorkItem 1 queued for you', 'dispatch'],
			['WorkItem 77975e16-fb60-4c32 — New task from Team Leader (priority: high)', 'dispatch'],
			['[SYSTEM]\nStatus from x', 'harness'],
			['[FOLLOW-UP TKT-128] You promised', 'harness'],
			['<artifact-content-authored-by-others/>\nThis session is being continued from a previous conversation that ran out of context.', 'compaction'],
			['Worktree with unmerged work: /tmp/x', 'other'],
		])('classifies %j as %s', (text, kind) => {
			expect(classifyPrompt(text).kind).toBe(kind);
		});

		it('lists every kind once', () => {
			expect(new Set(PROMPT_KINDS).size).toBe(PROMPT_KINDS.length);
		});
	});

	describe('isAcknowledgement', () => {
		it.each(['收到。', '好的', 'Got it, thanks!', 'Thanks', 'Wren：收到，#78 标题保持不变，不再动。', 'G1：收到。'])('%j is an acknowledgement', (body) => {
			expect(isAcknowledgement(body)).toBe(true);
		});

		it.each(['Please publish 6ed2a3d3 now.', '好奇一下，这篇为什么没发？', `收到。${'细节'.repeat(60)}`])('%j is not', (body) => {
			expect(isAcknowledgement(body)).toBe(false);
		});
	});

	it('finds no-reply markers', () => {
		expect(isMarkedNoReply('Cole 通报（不用回复）：x')).toBe(true);
		expect(isMarkedNoReply('FYI: the batch is live')).toBe(true);
		expect(isMarkedNoReply('No reply needed.')).toBe(true);
		expect(isMarkedNoReply('Please reply with the sha')).toBe(false);
	});

	it('hashes bodies without routing tags or spacing', () => {
		expect(bodyHash('done  [TRACE:tr-1]')).toBe(bodyHash('done [TRACE:tr-2]'));
		expect(bodyHash('done')).not.toBe(bodyHash('not done'));
	});
});
