/**
 * The words of a model-tier card: what changes, from what to what, in the
 * owner's language; and that they are still there once it is answered.
 */

import { tierCardWords, type TierCardInput } from './model-tier.wording.js';
import { renderSettledCard } from '../decisions/decision-card.js';
import type { OwnerDecision, TierChangeEntry } from '../../types/decision.types.js';

const vera = { memberId: 'v', memberName: 'Vera', from: 'strong', fromModel: 'opus', to: 'mid', toModel: 'sonnet', reason: '主要是整理日报' } as TierChangeEntry;
const RULE = 'CE 每晚的日报 -> Vera 做，Owen 只审稿';
const card = (over: Partial<TierCardInput>): TierCardInput => ({ card: 'ask', team: 'CE', lead: 'Owen', changes: [], routing: [], saving: null, windowDays: 7, lang: 'zh', ...over });

describe('tierCardWords', () => {
	it('a card with only routing rules says so, and that no model changes', () => {
		const w = tierCardWords(card({ routing: [RULE] }));
		expect(w.title).toBe('派工规则 · CE');
		expect(w.question).toBe('Owen 想给 CE 加 1 条派工规则，谁的模型都不变。可以吗？');
		expect(w.body.join('\n')).toContain(`• ${RULE}`);
		expect(w.apply).toEqual({ label: '可以', detail: '以后按这个派工' });
		const en = tierCardWords(card({ routing: ['nightly report -> Vera'], lang: null }));
		expect(en.title).toBe('Work routing — CE');
		expect(en.question).toBe("Add 1 work routing rule for CE? Owen proposes it. Nobody's model changes.");
	});

	it('names who moves, from which tier and model to which', () => {
		const w = tierCardWords(card({ changes: [vera], routing: [RULE], saving: 3.2 }));
		expect(w.title).toBe('模型档位 · CE');
		expect(w.question).toBe('Owen 想调整 CE 的模型档位，可以吗？Vera：高档（opus） → 中档（sonnet）。另有 1 条派工规则。');
		expect(w.body[0]).toBe('• *Vera* 高档（opus） → 中档（sonnet）。原因：主要是整理日报');
		expect(w.body.join('\n')).toContain('估计每周省约 $3.20');
		expect(tierCardWords(card({ changes: [vera, vera, vera, vera] })).question).toContain('一共 4 人，见下面');
	});

	it('is still said on the card after the owner answered', () => {
		const w = tierCardWords(card({ routing: [RULE] }));
		const d = { id: 'D-681', question: w.question, title: w.title, body: w.body, options: [{ key: 'a', ...w.apply }], status: 'resolved', chosenKey: 'a', answeredVia: 'button', ownerLanguage: 'zh', tierChange: { teamId: 't' }, resolvedAt: '2026-12-25T18:34:33.000Z', updatedAt: '2026-12-25T18:34:33.000Z', deadline: '2026-12-28T18:00:00.000Z' } as unknown as OwnerDecision;
		const text = JSON.stringify(renderSettledCard(d, 'Steve', new Date('2026-12-25T19:00:00Z')));
		expect(text).toContain(RULE);
		expect(text).toContain('Steve 选了');
	});
});
