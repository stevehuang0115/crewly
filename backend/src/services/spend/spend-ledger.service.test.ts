import { TokenUsageService } from '../monitoring/token-usage.service.js';
import { SpendLedger, percentile, runtimeOfEvent, runtimeOfModel } from './spend-ledger.service.js';

/** Local time on 2026-10-0d at hh:mm. */
function at(day: number, hh: number, mm = 0): Date {
  return new Date(2026, 9, day, hh, mm, 0, 0);
}

describe('SpendLedger (tokens)', () => {
  let usage: TokenUsageService;
  let now: Date;
  let ledger: SpendLedger;

  beforeEach(() => {
    usage = new TokenUsageService('/tmp/spend-ledger-test-unused');
    now = at(2, 15);
    ledger = new SpendLedger(usage, () => now);
  });

  /** A DeepSeek in-process run: cachedInput is part of input. */
  function deepseekRun(session: string, when: Date, input = 70_000, cached = 60_000, output = 500): void {
    usage.recordUsage(session, session, input, output, 'deepseek/deepseek-flash', undefined, { cachedInput: cached, timestamp: when.toISOString() });
  }

  /** A Claude Code transcript turn: input is fresh only; cachedInput = read + write on top. */
  function claudeTurn(session: string, when: Date, fresh = 10, read = 100_000, write = 2_000, output = 400): void {
    usage.recordUsage(session, session, fresh, output, 'claude-opus-5-5', undefined, { cachedInput: read + write, cacheWrite: write, timestamp: when.toISOString() });
  }

  /** A Codex rollout call: fresh input with cached on top, runtime recorded. */
  function codexCall(session: string, when: Date, fresh = 2_337, cached = 11_648, output = 209): void {
    usage.recordUsage(session, session, fresh, output, 'gpt-6-sol', undefined, { cachedInput: cached, timestamp: when.toISOString(), runtime: 'codex-cli' });
  }

  const ORC_RUN = 70_000 + 500; // cached is inside input
  const ELLA_TURN = 10 + 102_000 + 400; // cached on top
  const NOVA_CALL = 2_337 + 11_648 + 209;
  // Budget (cost-weighted) figures: cache reads x0.1 (DeepSeek Flash x0.02), cache writes x1.25 (Claude).
  const ORC_RUN_BUDGET = 10_000 + 500 + 60_000 * 0.02; // 11_700
  const ELLA_TURN_BUDGET = 10 + 400 + 100_000 * 0.1 + 2_000 * 1.25; // 12_920
  const NOVA_CALL_BUDGET = Math.round(2_337 + 209 + 11_648 * 0.1); // unknown model: Claude weights

  it('aggregates every source in one unit per agent, runtime and local day', () => {
    deepseekRun('crewly-orc', at(2, 9));
    deepseekRun('crewly-orc', at(1, 23, 59));
    claudeTurn('ella', at(2, 10));
    claudeTurn('ella', at(2, 0, 1));
    codexCall('nova', at(2, 11));

    const s = ledger.summarize(7);
    expect(s.today).toBe('2026-10-02');
    expect(s.days.map((d) => d.date)).toEqual(['2026-09-26', '2026-09-27', '2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02']);
    const today = s.days[6];
    // Caps compare the weighted figure ...
    expect(today.byAgent['crewly-orc']).toBe(ORC_RUN_BUDGET);
    expect(s.days[5].byAgent['crewly-orc']).toBe(ORC_RUN_BUDGET);
    expect(today.byAgent.ella).toBe(2 * ELLA_TURN_BUDGET);
    expect(today.byRuntime).toEqual({ 'crewly-agent': ORC_RUN_BUDGET, 'claude-code': 2 * ELLA_TURN_BUDGET, 'codex-cli': NOVA_CALL_BUDGET });
    expect(s.todayTokens).toBe(Math.round(ORC_RUN_BUDGET + 2 * ELLA_TURN_BUDGET + NOVA_CALL_BUDGET));
    expect(s.totalTokens).toBe(Math.round(2 * ORC_RUN_BUDGET + 2 * ELLA_TURN_BUDGET + NOVA_CALL_BUDGET));
    // ... and the raw total is reported beside it.
    expect(s.rawTodayTokens).toBe(ORC_RUN + 2 * ELLA_TURN + NOVA_CALL);
    expect(s.rawTotalTokens).toBe(2 * ORC_RUN + 2 * ELLA_TURN + NOVA_CALL);
    expect(s.totalTokens).toBeLessThan(s.rawTotalTokens);
    expect(s.cachedTokens).toBe(2 * 60_000 + 2 * 102_000 + 11_648);
    const ella = s.agents.find((a) => a.session === 'ella')!;
    expect(ella.runtimes).toEqual(['claude-code']);
    expect(ella.todayTokens).toBe(2 * ELLA_TURN_BUDGET);
    expect(ella.windowRawTokens).toBe(2 * ELLA_TURN);
    expect(s.agents[0].session).toBe('ella'); // most budget tokens first (2 Claude turns outweigh one DeepSeek run, whose cache reads are cheap)
  });

  it('usedToday matches getSessionUsageSince(...).budgetTokens from local midnight (the autopilot computation)', () => {
    deepseekRun('crewly-orc', at(1, 23, 0));
    deepseekRun('crewly-orc', at(2, 1, 0));
    claudeTurn('crewly-orc', at(2, 2, 0));
    const u = usage.getSessionUsageSince('crewly-orc', at(2, 0));
    expect(u.totalTokens).toBe(ORC_RUN + ELLA_TURN); // raw, for reporting
    const expected = u.budgetTokens;
    expect(expected).toBe(Math.round(ORC_RUN_BUDGET + ELLA_TURN_BUDGET));
    expect(ledger.usedToday('crewly-orc')).toBe(expected);
    expect(ledger.totalToday()).toBe(expected);
    claudeTurn('ella', at(2, 3, 0));
    expect(ledger.groupToday(['crewly-orc', 'ella', 'ella'])).toBe(expected + ELLA_TURN_BUDGET);
  });

  it('caches the all-agents total briefly and recomputes after invalidate()', () => {
    deepseekRun('a', at(2, 9));
    const first = ledger.totalToday();
    deepseekRun('b', at(2, 10));
    expect(ledger.totalToday()).toBe(first);
    ledger.invalidate();
    expect(ledger.totalToday()).toBe(first * 2);
  });

  it('computes the p90 of agent-days with usage', () => {
    for (let d = 26; d <= 30; d++) deepseekRun('x', new Date(2026, 8, d, 12));
    expect(ledger.summarize(7).p90AgentDayTokens).toBe(Math.round(ORC_RUN_BUDGET));
  });

  it('clamps the window', () => {
    expect(ledger.summarize(0).days).toHaveLength(1);
    expect(ledger.summarize(1000).days).toHaveLength(31);
  });
});

describe('runtimeOfEvent', () => {
  it('prefers the recorded runtime', () => {
    expect(runtimeOfEvent({ model: 'gpt-6-sol', runtime: 'codex-cli' })).toBe('codex-cli');
    expect(runtimeOfEvent({ model: 'antigravity-cli-default' })).toBe('antigravity-cli');
    expect(runtimeOfEvent({ model: 'claude-opus-5-5' })).toBe('claude-code');
  });
});

describe('runtimeOfModel', () => {
  it.each([
    ['deepseek/deepseek-flash', 'crewly-agent'],
    ['google/gemini-3-flash-preview', 'crewly-agent'],
    ['claude-opus-5-5', 'claude-code'],
    ['claude-fable-5-1', 'claude-code'],
    ['<synthetic>', 'claude-code'],
    ['codex-cli-default', 'codex-cli'],
    ['gpt-5', 'codex-cli'],
    ['gemini-2.0-flash', 'gemini-cli'],
    ['mystery', 'other'],
  ])('%s → %s', (model, runtime) => {
    expect(runtimeOfModel(model)).toBe(runtime);
  });
});

describe('percentile', () => {
  it('nearest-rank percentile', () => {
    expect(percentile([], 90)).toBe(0);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(percentile([5], 90)).toBe(5);
  });
});
