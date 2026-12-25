/**
 * Model Pricing Table
 *
 * List prices for the runtimes Crewly drives, used to turn raw token counts
 * into a cost figure for the Usage dashboard.
 *
 * Two things to keep in mind when reading a cost produced from this table:
 *
 * 1. These are pay-as-you-go API list prices. An agent running under a Max
 *    subscription does not generate a bill at these rates — the number is an
 *    API-equivalent, useful for comparing agents against each other and for
 *    spotting runaway context, not for reconciling an invoice.
 * 2. Cache reads are far cheaper than fresh input and cache writes are dearer,
 *    so a cost computed without splitting them out is wrong by an order of
 *    magnitude for a long-lived agent. Every rate here is cache-aware and
 *    {@link calculateCost} requires the split.
 *
 * When a model is not listed by name we fall back to its family (the `opus` /
 * `sonnet` / `haiku` substring) and finally to the sonnet tier. The resolved
 * rate carries a `source` so callers can mark an estimated cost as estimated
 * rather than presenting a guess as a measurement.
 *
 * @module services/monitoring/model-pricing
 */

/** Per-token USD rates for one model, split by how the tokens were billed. */
export interface ModelRate {
	/** USD per fresh (uncached) input token */
	input: number;
	/** USD per output token */
	output: number;
	/** USD per token read from the prompt cache */
	cacheRead: number;
	/** USD per token written to the prompt cache */
	cacheWrite: number;
	/**
	 * A second rate card for long prompts, when the model has one (Claude
	 * Haiku 5.5: 5x above 100K prompt tokens). It applies to a round-trip
	 * whose prompt (fresh input + cache reads + cache writes) is larger than
	 * `aboveTokens`.
	 */
	longPrompt?: { aboveTokens: number; rate: Omit<ModelRate, 'longPrompt'> };
}

/** A {@link ModelRate} plus how confidently it was matched to the model. */
export interface ResolvedModelRate extends ModelRate {
	/**
	 * `exact` — the model id is listed by name.
	 * `family` — matched on a family substring (`opus`/`sonnet`/`haiku`/
	 *   `fable`, `deepseek`, `gpt-5`, `gemini-2.5-pro|flash`).
	 * `default` — nothing matched; the sonnet tier was assumed.
	 *
	 * Anything other than `exact` means the cost is an estimate.
	 */
	source: 'exact' | 'family' | 'default';
}

/** Builds a per-token rate from the per-million-token list prices. */
function perMillion(input: number, output: number, cacheRead: number, cacheWrite: number): ModelRate {
	return {
		input: input / 1_000_000,
		output: output / 1_000_000,
		cacheRead: cacheRead / 1_000_000,
		cacheWrite: cacheWrite / 1_000_000,
	};
}

/** DeepSeek Flash, peak hours: $0.30 miss / $0.006 hit / $1.20 output per 1M tokens. */
export const DEEPSEEK_FLASH_TIER = perMillion(0.3, 1.2, 0.006, 0.3);
/** DeepSeek V4 Pro, peak hours: $1.32 miss / $0.044 hit / $3.96 output per 1M tokens. */
export const DEEPSEEK_PRO_TIER = perMillion(1.32, 3.96, 0.044, 1.32);
/**
 * Opus-class list price (USD per 1M tokens) of the 4.6–5 generation; also
 * the rate for an unlisted opus model.
 */
export const OPUS_TIER = perMillion(5, 25, 0.5, 6.25);
/** Claude Opus 5.5: cheaper than Opus 5, and cache reads are 0.05x input. */
export const OPUS_5_5_TIER = perMillion(4, 20, 0.2, 5);
/** Opus 4.0/4.1 and older, before the 4.6 price cut. */
const OPUS_LEGACY_TIER = perMillion(15, 75, 1.5, 18.75);
/**
 * Sonnet-class list price (USD per 1M tokens) of the 5 / 5.5 generation;
 * also the rate for an unlisted sonnet model.
 */
export const SONNET_TIER = perMillion(2, 10, 0.2, 2.5);
/** Sonnet 4.x list price. */
const SONNET_4_TIER = perMillion(3, 15, 0.3, 3.75);
/**
 * Claude Haiku 5.5 (USD per 1M tokens) for prompts up to 100K tokens; a
 * longer prompt is billed at 5x. Also the rate for an unlisted haiku model.
 */
export const HAIKU_TIER: ModelRate = {
	...perMillion(0.1, 0.5, 0.01, 0.125),
	longPrompt: { aboveTokens: 100_000, rate: perMillion(0.5, 2.5, 0.05, 0.625) },
};
/** Haiku 4.5 list price. */
const HAIKU_4_5_TIER = perMillion(1, 5, 0.1, 1.25);
/**
 * Claude Fable 5.1 (USD per 1M tokens); cache reads are 0.025x input. Also
 * the rate for an unlisted fable model.
 */
export const FABLE_TIER = perMillion(10, 50, 0.25, 12.5);

/** Gemini 4 Neon: $3 input / $0.15 cache read / $15 output (thinking included) per 1M tokens. */
const GEMINI_4_NEON_TIER = perMillion(3, 15, 0.15, 3);

/**
 * Per-model rates, keyed by the exact model id the runtime reports.
 * Source: Anthropic first-party API list prices (checked 2026-10-21).
 */
const EXACT_RATES: Record<string, ModelRate> = {
	'claude-fable-5-1': FABLE_TIER,
	'claude-mythos-5-1': FABLE_TIER,
	// Fable 5 has the same token prices, but cache reads at $1, not $0.25.
	'claude-fable-5': perMillion(10, 50, 1, 12.5),
	'claude-opus-5-5': OPUS_5_5_TIER,
	'claude-opus-5': OPUS_TIER,
	'claude-opus-4-8': OPUS_TIER,
	'claude-opus-4-7': OPUS_TIER,
	'claude-opus-4-6': OPUS_TIER,
	'claude-opus-4-20250514': OPUS_LEGACY_TIER,
	'claude-sonnet-5-5': SONNET_TIER,
	'claude-sonnet-5': SONNET_TIER,
	'claude-sonnet-4-6': SONNET_4_TIER,
	'claude-sonnet-4-20250514': SONNET_4_TIER,
	'claude-haiku-5-5': HAIKU_TIER,
	'claude-haiku-4-5-20251001': HAIKU_4_5_TIER,
	'claude-haiku-4-5': HAIKU_4_5_TIER,
	// The 4.0 generation of Haiku was a quarter of the 4.5 price.
	'claude-haiku-4-20250506': perMillion(0.25, 1.25, 0.025, 0.3125),
	// DeepSeek, used by the in-process crewly-agent runtime.
	// Peak-hour list prices from api-docs.deepseek.com (off-peak is half). DeepSeek
	// has no cache-write fee, so the write rate is the cache-miss input rate.
	// Legacy names are billed as the Flash model they now resolve to.
	'deepseek/deepseek-flash': DEEPSEEK_FLASH_TIER,
	'deepseek-flash': DEEPSEEK_FLASH_TIER,
	'deepseek/deepseek-v4-flash': DEEPSEEK_FLASH_TIER,
	'deepseek/deepseek-v4-pro': DEEPSEEK_PRO_TIER,
	'deepseek-v4-pro': DEEPSEEK_PRO_TIER,
	'deepseek/deepseek-chat': DEEPSEEK_FLASH_TIER,
	'deepseek-chat': DEEPSEEK_FLASH_TIER,
	'deepseek/deepseek-reasoner': DEEPSEEK_FLASH_TIER,
	'deepseek-reasoner': DEEPSEEK_FLASH_TIER,
	// Hosted open models. Only prices the vendors' pricing pages state (read
	// 2026-12-15): https://docs.z.ai/guides/overview/pricing (GLM cached input
	// $0.26 / $0.11 per 1M; cache storage is free for now, so cacheWrite is 0) and
	// https://platform.minimax.io/docs/guides/pricing-paygo (MiniMax-M4 cached
	// input $0.05 per 1M; no cache-write price stated). Others fall back to the default.
	'glm/glm-5.4': perMillion(1.4, 4.4, 0.26, 0),
	'glm/glm-4.7': perMillion(0.6, 2.2, 0.11, 0),
	'minimax/minimax-m4': perMillion(0.8, 3.1, 0.05, 0),
};

/** Substring → tier, tried in order when no exact id matches. */
const FAMILY_RATES: ReadonlyArray<readonly [string, ModelRate]> = [
	['opus', OPUS_TIER],
	['fable', FABLE_TIER],
	['mythos', FABLE_TIER],
	['sonnet', SONNET_TIER],
	['haiku', HAIKU_TIER],
	['deepseek', DEEPSEEK_FLASH_TIER],
	// OpenAI (Codex CLI) and Google (Antigravity / Gemini CLI) list prices,
	// so the Usage page's "Estimated cost (API prices)" compares runtimes
	// fairly instead of pricing them at the Sonnet default. Their transcripts
	// record cached input on top of fresh input, which is what this
	// cache-aware table expects. Most specific first.
	// gpt-5.1-codex-mini (Codex CLI's small model) is the gpt-5-mini price,
	// and must match before the broader `gpt-5` entry.
	['codex-mini', perMillion(0.25, 2, 0.025, 0.25)],
	['gpt-5-nano', perMillion(0.05, 0.4, 0.005, 0.05)],
	['gpt-5-mini', perMillion(0.25, 2, 0.025, 0.25)],
	['gpt-5', perMillion(1.25, 10, 0.125, 1.25)],
	// Gemini 4 and 3.x Flash (ai.google.dev pricing, read 2026-12-25). Caching is
	// implicit with no write fee, so a write is the input price. The CLI names a
	// model with its effort (`gemini-4-neon-medium`). 3.6 / 3.8 Flash: the price
	// from 2027-01-01 (half of it until then).
	['gemini-4-neon', GEMINI_4_NEON_TIER],
	['gemini-4-carbon', perMillion(4, 20, 0.2, 4)],
	['gemini-4-hydrogen', perMillion(1.5, 7.5, 0.075, 1.5)],
	['gemini-3.8-flash', perMillion(1.5, 7.5, 0.15, 1.5)],
	['gemini-3.6-flash', perMillion(1.5, 7.5, 0.15, 1.5)],
	// Steps read from Antigravity's own files, which do not name the model: its default is Neon.
	['antigravity-cli-default', GEMINI_4_NEON_TIER],
	['gemini-2.5-pro', perMillion(1.25, 10, 0.31, 1.25)],
	['gemini-2.5-flash', perMillion(0.3, 2.5, 0.075, 0.3)],
];

/**
 * Resolves the billing rate for a model id.
 *
 * @param model - Model id as the runtime reported it (e.g. `claude-opus-5`)
 * @returns The rate plus how it was matched; never throws, never returns null
 *
 * @example
 * ```typescript
 * const rate = resolveRate('claude-opus-5');   // source: 'exact'
 * const guess = resolveRate('claude-opus-9');   // source: 'family'
 * ```
 */
export function resolveRate(model: string): ResolvedModelRate {
	// Antigravity also reports display names: `Gemini 4 Neon (Medium)`.
	const id = (model || '').toLowerCase().replace(/\s+/g, '-');

	const exact = EXACT_RATES[id];
	if (exact) return { ...exact, source: 'exact' };

	for (const [needle, rate] of FAMILY_RATES) {
		if (id.includes(needle)) return { ...rate, source: 'family' };
	}

	return { ...SONNET_TIER, source: 'default' };
}

/** The four token counts that make up one model round-trip. */
export interface TokenSplit {
	/** Fresh input tokens (not served from cache) */
	input: number;
	/** Output tokens */
	output: number;
	/** Input tokens served from the prompt cache */
	cacheRead: number;
	/** Input tokens written into the prompt cache */
	cacheWrite: number;
}

/**
 * Computes the cache-aware cost of one or more model round-trips.
 *
 * @param split - The four token counts of ONE round-trip (the long-prompt
 *   rate card is chosen from its prompt size); pass 0 for any the runtime omits
 * @param model - Model id as the runtime reported it
 * @returns Cost in USD, and whether the rate was an exact match
 *
 * @example
 * ```typescript
 * const { cost, estimated } = calculateCost(
 *   { input: 500, output: 200, cacheRead: 690_000, cacheWrite: 0 },
 *   'claude-opus-5',
 * );
 * ```
 */
export function calculateCost(
	split: TokenSplit,
	model: string,
): { cost: number; estimated: boolean; rateSource: ResolvedModelRate['source'] } {
	const resolved = resolveRate(model);
	const prompt = split.input + split.cacheRead + split.cacheWrite;
	const rate = resolved.longPrompt && prompt > resolved.longPrompt.aboveTokens ? resolved.longPrompt.rate : resolved;
	const cost =
		split.input * rate.input +
		split.output * rate.output +
		split.cacheRead * rate.cacheRead +
		split.cacheWrite * rate.cacheWrite;
	return { cost, estimated: resolved.source !== 'exact', rateSource: resolved.source };
}
