/**
 * The Limits view: every login the owner's agents can run on (a subscription
 * or an API key), in the order they use them, with what is known about how
 * much each has left.
 *
 * What is known differs per vendor, and the view does not blur it:
 *
 * - a Claude Code or Codex **subscription** has the vendor's own figures
 *   (`reading`: percent used per window and when it resets), read from files
 *   those runtimes produce (limit-readings.ts);
 * - an **API key** has no figure a local program can read, so it carries what
 *   Crewly counted its agents spending this month (`spend`), next to a limit
 *   the owner typed, if any. Use of the same key outside Crewly is not in it;
 * - an Antigravity subscription has figures only from an on-demand check.
 *
 * On top of the files, every subscription can be asked directly
 * (limit-checks.ts); the newer of the two is shown. A check also tells which
 * account a login is on, so two logins on one account are marked (`sameAs`).
 *
 * Whether a login works right now comes from the runtime fallback, which is
 * what moves agents off a login that ran out.
 *
 * @module services/limits/limits.service
 */

import { accountOf, baseRuntimeOf } from '../harness/claude-accounts.js';
import { RUNTIME_TYPES } from '../../constants.js';
import type { LimitCheck } from './limit-checks.js';
import type { CodexReading } from './limit-readings.js';
import type { LimitGroup, LimitLogin, LimitReading, LimitsView } from './limits.types.js';

/** The part of the runtime fallback's snapshot the view reads. */
export interface LimitsFallbackSnapshot {
	settings: { chain: readonly string[]; runtimeChains?: Readonly<Record<string, readonly string[]>> };
	runtimes: ReadonlyArray<{ runtime: string; label: string; selectable: boolean; reason?: string }>;
	exhausted: ReadonlyArray<{ runtime: string; until?: string; kind?: string }>;
	overrides: ReadonlyArray<{ sessionName: string; runtime: string; primary: string; since: string }>;
}

/** Dependencies (tests inject fakes). */
export interface LimitsDeps {
	snapshot: () => Promise<LimitsFallbackSnapshot>;
	/** The owner's other Claude Code accounts */
	claudeAccounts: () => ReadonlyArray<{ target: string; kind: 'subscription' | 'api_key' | 'local' }>;
	/** The owner's other Codex / Antigravity accounts and Crewly Agent profiles */
	runtimeAccounts: () => ReadonlyArray<{ target: string; kind: 'subscription' | 'api_key' | 'local' }>;
	teams: () => Promise<ReadonlyArray<{ members: ReadonlyArray<{ sessionName: string; runtimeType: string; agentStatus: string }> }>>;
	/** Latest Claude Code reading by account name ('' = the default login) */
	claudeReadings: (nowMs: number) => Promise<Map<string, LimitReading>>;
	/** Codex session records Crewly follows, with the agent session each belongs to */
	codexRecords: () => ReadonlyArray<{ session: string; file: string }>;
	codexReading: (file: string, nowMs: number) => Promise<CodexReading | null>;
	/** Estimated USD per login since a time (key: runtime target) */
	spendSince: (since: Date) => Map<string, number>;
	/** The owner's monthly limits by runtime target (USD) */
	budgets: () => Record<string, number>;
	/** The last on-demand check per runtime target (limit-checks.ts) */
	checks?: (nowMs: number) => Promise<Record<string, LimitCheck>>;
	now?: () => number;
}

/** Targets that are pay-per-use whatever the account lists say. */
const API_KEY_TARGETS: readonly string[] = ['antigravity-cli@api', RUNTIME_TYPES.CREWLY_AGENT];

/** Member states that count as running. */
const RUNNING: readonly string[] = ['active', 'started'];

/**
 * The calendar month a time is in, on this computer's clock.
 *
 * @param nowMs - A time
 * @returns Its first moment, and the next month's
 */
export function monthOf(nowMs: number): { start: Date; end: Date } {
	const start = new Date(nowMs);
	start.setDate(1);
	start.setHours(0, 0, 0, 0);
	const end = new Date(start);
	end.setMonth(end.getMonth() + 1);
	return { start, end };
}

/**
 * Builds the view.
 */
export class LimitsService {
	/**
	 * @param deps - Where the facts come from
	 */
	constructor(private readonly deps: LimitsDeps) {}

	/**
	 * The latest Codex reading per login. A session record says nothing about
	 * which login ran it, so a reading goes to the login its agent was on when
	 * it was taken: the one it was moved to, once moved; its own before that.
	 *
	 * @param snap - Fallback snapshot
	 * @param nowMs - Now (ms)
	 * @returns Reading by runtime target
	 */
	private async codexReadings(snap: LimitsFallbackSnapshot, nowMs: number): Promise<Map<string, CodexReading>> {
		const out = new Map<string, CodexReading>();
		const overrides = new Map(snap.overrides.map((o) => [o.sessionName, o]));
		for (const { session, file } of this.deps.codexRecords()) {
			const reading = await this.deps.codexReading(file, nowMs).catch(() => null);
			if (!reading) continue;
			const moved = overrides.get(session);
			const target = moved && Date.parse(reading.at) >= Date.parse(moved.since) ? moved.runtime : (moved?.primary ?? RUNTIME_TYPES.CODEX_CLI);
			if (baseRuntimeOf(target) !== RUNTIME_TYPES.CODEX_CLI) continue;
			const prev = out.get(target);
			if (!prev || Date.parse(prev.at) < Date.parse(reading.at)) out.set(target, reading);
		}
		return out;
	}

	/**
	 * Build the view.
	 *
	 * @returns Logins by runtime, in the order agents use them
	 */
	async view(): Promise<LimitsView> {
		const nowMs = (this.deps.now ?? Date.now)();
		const snap = await this.deps.snapshot();
		const kinds = new Map<string, 'subscription' | 'api_key' | 'local'>();
		for (const a of [...this.deps.claudeAccounts(), ...this.deps.runtimeAccounts()]) kinds.set(a.target, a.kind);
		const kindOf = (target: string): 'subscription' | 'api_key' | 'local' => kinds.get(target) ?? (API_KEY_TARGETS.includes(target) ? 'api_key' : 'subscription');

		const [claude, codex, teams, checks] = await Promise.all([
			this.deps.claudeReadings(nowMs).catch(() => new Map<string, LimitReading>()),
			this.codexReadings(snap, nowMs),
			this.deps.teams().catch(() => []),
			(this.deps.checks ? this.deps.checks(nowMs) : Promise.resolve<Record<string, LimitCheck>>({})).catch((): Record<string, LimitCheck> => ({})),
		]);
		const { start: monthStart, end: monthEnd } = monthOf(nowMs);
		const spend = this.deps.spendSince(monthStart);
		const budgets = this.deps.budgets();

		const overrides = new Map(snap.overrides.map((o) => [o.sessionName, o.runtime]));
		const agents = new Map<string, number>();
		for (const team of teams) {
			for (const m of team.members) {
				if (!m.sessionName || !RUNNING.includes(m.agentStatus)) continue;
				const target = overrides.get(m.sessionName) ?? m.runtimeType;
				agents.set(target, (agents.get(target) ?? 0) + 1);
			}
		}
		const out = new Map(snap.exhausted.map((e) => [e.runtime, e]));

		// A runtime shows when the owner can use one of its logins, or put one in the order.
		const shown = snap.runtimes.filter((r) => r.selectable || snap.settings.chain.includes(r.runtime));
		const bases = [...new Set(shown.map((r) => baseRuntimeOf(r.runtime)))];
		const groups: LimitGroup[] = [];
		for (const base of bases) {
			const own = snap.settings.runtimeChains?.[base];
			const order = (own && own.length > 0 ? own : snap.settings.chain).filter((t) => baseRuntimeOf(t) === base);
			const targets = shown.filter((r) => baseRuntimeOf(r.runtime) === base);
			const rank = (t: string): number => (order.includes(t) ? order.indexOf(t) : order.length + (t === base ? 0 : 1));
			const logins: LimitLogin[] = [...targets]
				.sort((a, b) => rank(a.runtime) - rank(b.runtime) || a.runtime.localeCompare(b.runtime))
				.map((r, i) => {
					const kind = kindOf(r.runtime);
					const gone = out.get(r.runtime);
					const fromFiles =
						kind !== 'subscription' ? undefined
						: base === RUNTIME_TYPES.CLAUDE_CODE ? claude.get(accountOf(r.runtime) ?? '')
						: base === RUNTIME_TYPES.CODEX_CLI ? codex.get(r.runtime)
						: undefined;
					const checked = kind === 'subscription' ? checks[r.runtime] : undefined;
					// The newer of the two; a check's windows that have reset since are left out.
					const useCheck = checked && (!fromFiles || Date.parse(checked.at) >= Date.parse(fromFiles.at));
					const reading = useCheck ? { at: checked.at, meters: checked.meters.filter((m) => Date.parse(m.resetsAt) > nowMs) } : fromFiles;
					const plan = (fromFiles as CodexReading | undefined)?.plan ?? checked?.plan;
					const limitUsd = budgets[r.runtime];
					return {
						target: r.runtime,
						name: accountOf(r.runtime) ?? '',
						kind,
						...(plan ? { plan } : {}),
						position: i + 1,
						state: gone ? (gone.kind === 'login' ? 'signed_out' : 'out') : r.selectable ? 'working' : 'not_set_up',
						...(gone?.until && gone.kind !== 'login' ? { until: gone.until } : {}),
						...(gone?.kind === 'budget' ? { byLimit: true } : {}),
						...(!gone && !r.selectable && r.reason ? { reason: r.reason } : {}),
						agents: agents.get(r.runtime) ?? 0,
						...(reading ? { reading: { at: reading.at, meters: reading.meters } } : {}),
						...(kind === 'api_key'
							? { spend: { monthUsd: Math.round((spend.get(r.runtime) ?? 0) * 100) / 100, ...(limitUsd ? { limitUsd } : {}), resetsAt: monthEnd.toISOString() } }
							: {}),
					} satisfies LimitLogin as LimitLogin;
				});
			// Two logins on one account share one allowance: the later one says so.
			const firstOf = new Map<string, string>();
			for (const login of logins) {
				const key = login.kind === 'subscription' ? checks[login.target]?.accountKey : undefined;
				if (!key) continue;
				const first = firstOf.get(key);
				if (first) login.sameAs = first;
				else firstOf.set(key, login.target);
			}
			const label = snap.runtimes.find((r) => r.runtime === base)?.label ?? base;
			groups.push({ runtime: base, label, logins });
		}
		return { checkedAt: new Date(nowMs).toISOString(), groups };
	}
}
