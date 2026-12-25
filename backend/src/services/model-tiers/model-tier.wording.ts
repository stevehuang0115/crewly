/**
 * What the owner reads on a model-tier card: who moves from which tier and
 * model to which, and which work goes to whom. A card with only routing rules
 * says so, and that nobody's model changes: "Change model tiers?" over a rule
 * told the owner nothing (D-681, 2026-12-25).
 *
 * @module services/model-tiers/model-tier.wording
 */

import type { DecisionLanguage, TierChangeEntry } from '../../types/decision.types.js';
import type { ModelTier } from '../../types/index.js';


/** Which card. */
export type TierCard = 'ask' | 'revert' | 'applied' | 'reverted';

/** What a card's words are made of. */
export interface TierCardInput {
  card: TierCard;
  team: string;
  /** The lead's name */
  lead: string;
  changes: readonly TierChangeEntry[];
  /** New routing rules */
  routing: readonly string[];
  /** Estimated USD a week saved (negative = added), or null */
  saving: number | null;
  /** Days the estimate looks back */
  windowDays: number;
  lang: DecisionLanguage | null | undefined;
}

/** The words of a card. */
export interface TierCardWords {
  title: string;
  question: string;
  body: string[];
  apply: { label: string; detail: string };
  keep: { label: string; detail: string };
}

/** With more members than this the question only counts them. */
const MOVES_IN_QUESTION = 3;

const TIER_ZH: Record<ModelTier, string> = { strong: '高档', mid: '中档', weak: '低档' };

/**
 * A tier with its model: `mid (sonnet)` / `中档（sonnet）`.
 *
 * @param tier - Tier, or null when the member has none
 * @param model - Model it runs, when known
 * @param zh - Chinese
 * @returns Text
 */
function tierWords(tier: ModelTier | null, model: string | undefined, zh: boolean): string {
  if (!zh) return `${tier ?? 'no tier'}${model ? ` (${model})` : ''}`;
  const name = model === 'runtime default' ? '默认模型' : model;
  return `${tier ? TIER_ZH[tier] : '没定档'}${name ? `（${name}）` : ''}`;
}

/**
 * The words of a model-tier card in the owner's language.
 *
 * @param x - What the card is about
 * @returns Title, question, body lines and the two buttons
 */
export function tierCardWords(x: TierCardInput): TierCardWords {
  const zh = x.lang === 'zh';
  const move = (c: TierChangeEntry): string => `${tierWords(c.from, c.fromModel, zh)} → ${tierWords(c.clearTier ? null : c.to, c.toModel, zh)}`;
  // A few members are named in the question itself; more than that are counted, and listed under it.
  const moves =
    x.changes.length > MOVES_IN_QUESTION
      ? zh ? `一共 ${x.changes.length} 人，见下面` : `${x.changes.length} members, listed below`
      : x.changes.map((c) => (zh ? `${c.memberName}：${move(c)}` : `${c.memberName}: ${move(c)}`)).join(zh ? '；' : '; ');
  const only = x.changes.length === 0;
  const n = x.routing.length;

  const fixed = (c: TierChangeEntry): string => {
    if (c.clearsModelId && x.card === 'applied') return zh ? `（原来单独指定的模型 \`${c.clearsModelId}\` 已取消）` : ` (its fixed model \`${c.clearsModelId}\` was cleared)`;
    if (c.clearsModelId) return zh ? `（原来单独指定的模型 \`${c.clearsModelId}\` 会取消）` : ` (clears the fixed model \`${c.clearsModelId}\`)`;
    if (c.restoreModelId) return zh ? `（恢复单独指定的模型 \`${c.restoreModelId}\`）` : ` (restores the fixed model \`${c.restoreModelId}\`)`;
    return '';
  };
  const body = x.changes.map((c) => (zh ? `• *${c.memberName}* ${move(c)}${fixed(c)}。原因：${c.reason}` : `• *${c.memberName}*: ${move(c)}${fixed(c)} — ${c.reason}`));
  if (n) body.push(`${zh ? '*派工规则* ' : '*Who does what from now on* '}\n${x.routing.map((r) => `• ${r}`).join('\n')}`);
  if (x.saving !== null) {
    const usd = `$${Math.abs(x.saving).toFixed(2)}`;
    body.push(
      zh
        ? `估计每周${x.saving >= 0 ? '省' : '多花'}约 ${usd}（按 API 官方价，看最近 ${x.windowDays} 天的用量）。`
        : `Estimated change: ${x.saving >= 0 ? 'saves' : 'adds'} about ${usd} a week at API list price (from the last ${x.windowDays} days).`,
    );
  }

  const title = zh
    ? x.card === 'revert' || x.card === 'reverted' ? `模型档位 · 质量检查 · ${x.team}` : only ? `派工规则 · ${x.team}` : `模型档位 · ${x.team}`
    : x.card === 'revert' || x.card === 'reverted' ? `Model tiers — quality check, ${x.team}` : only ? `Work routing — ${x.team}` : `Model tiers — ${x.team}`;

  const rulesToo = n > 0 && !only ? (zh ? `另有 ${n} 条派工规则。` : ` Also ${n} routing rule${n === 1 ? '' : 's'}.`) : '';
  switch (x.card) {
    case 'revert':
      return {
        title,
        question: zh ? `换档后质量变差了，要换回去吗？${moves}` : `Quality dropped after the change. Move back? ${moves}`,
        body,
        apply: zh ? { label: '换回去', detail: '空闲的 agent 马上换，忙着的下次启动时换' } : { label: 'Move back', detail: 'idle members switch now, busy ones at their next start' },
        keep: zh ? { label: '不换', detail: '保持现在这样' } : { label: 'Keep as is', detail: 'nothing changes' },
      };
    case 'reverted': {
      const c = x.changes[0];
      return {
        title,
        question: zh
          ? `${c.memberName} 换到${tierWords(c.from, c.fromModel, zh)}以后，被打回的工作变多了，已经换回${tierWords(c.clearTier ? null : c.to, c.toModel, zh)}。`
          : `${c.memberName}'s work was sent back more often on ${tierWords(c.from, c.fromModel, zh)}, so it was moved back to ${tierWords(c.clearTier ? null : c.to, c.toModel, zh)}.`,
        body: [`${c.reason[0].toUpperCase()}${c.reason.slice(1)}${zh ? '' : '.'}`],
        apply: zh ? { label: '还是用低一档', detail: `把 ${c.memberName} 再换过去` } : { label: 'Keep the lower tier', detail: `moves ${c.memberName} there again` },
        keep: zh ? { label: '好的', detail: '就按换回来的' } : { label: 'OK', detail: 'leave it moved back' },
      };
    }
    case 'applied':
      return {
        title,
        question: only
          ? zh ? `${x.lead} 给 ${x.team} 定了 ${n} 条派工规则，谁的模型都没变。` : `${x.lead} set ${n} work routing rule${n === 1 ? '' : 's'} for ${x.team}. Nobody's model changed.`
          : zh ? `${x.lead} 调整了 ${x.team} 的模型档位。${moves}。${rulesToo}` : `${x.lead} changed model tiers for ${x.team}. ${moves}.${rulesToo}`,
        body,
        apply: zh ? { label: '撤销', detail: '恢复成原来那样' } : { label: 'Undo', detail: 'puts these back as they were' },
        keep: zh ? { label: '保留', detail: '不用再做什么' } : { label: 'Keep', detail: 'nothing more to do' },
      };
    default:
      return {
        title,
        question: only
          ? zh ? `${x.lead} 想给 ${x.team} 加 ${n} 条派工规则，谁的模型都不变。可以吗？` : `Add ${n} work routing rule${n === 1 ? '' : 's'} for ${x.team}? ${x.lead} proposes it. Nobody's model changes.`
          : zh ? `${x.lead} 想调整 ${x.team} 的模型档位，可以吗？${moves}。${rulesToo}` : `Change model tiers for ${x.team}? ${x.lead} proposes ${moves}.${rulesToo}`,
        body,
        apply: only
          ? zh ? { label: '可以', detail: '以后按这个派工' } : { label: 'Apply', detail: 'new work is routed this way' }
          : zh ? { label: '可以', detail: '空闲的 agent 马上换，忙着的下次启动时换' } : { label: 'Apply', detail: 'idle members switch now, busy ones at their next start' },
        keep: zh ? { label: '先不改', detail: '保持现在这样' } : { label: 'Keep as is', detail: 'nothing changes' },
      };
  }
}
