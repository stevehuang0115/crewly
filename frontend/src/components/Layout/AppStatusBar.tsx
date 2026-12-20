/**
 * AppStatusBar — the app's one system status line (specs/2026-10-02-ui-redesign.md
 * §SystemStatusBar). Replaces the separate stacked banners: it shows only
 * when something is wrong, the most severe item first, the rest behind
 * "+N more". Each source keeps its own wording, actions and dismiss:
 *
 * - orchestrator down / starting   (`useOrchestratorStatusItem`)
 * - an agent needs a sign-in       (`usePendingLoginsItem`, with the per-session chips)
 * - a runtime is out of usage      (`useRuntimeUsageItem`, below)
 * - a Crewly update is available   (`useUpdateStatusItem`)
 *
 * When the orchestrator is down because its runtime is signed out, the two
 * lines become one that says so and links to the sign-in, instead of a red
 * "check the application logs".
 *
 * @module components/Layout/AppStatusBar
 */
import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Gauge } from 'lucide-react';
import { SystemStatusBar, type SystemStatusItem } from '@crewly/ui';
import { useOrchestratorStatusItem } from '../OrchestratorStatusBanner';
import { usePendingLoginsItem } from '../PendingLoginsBanner';
import { useUpdateStatusItem } from '../UpdateBanner';
import { runtimeFallbackService, type RuntimeFallbackState } from '../../services/runtime-fallback.service';
import { exhaustedPhrase, formatResetTime } from '../Settings/RuntimeFallbackPanel';
import { LINKS } from '../../constants/routes.constants';
import { setVisibleInterval } from '../../utils/visible-interval';

/** How often the runtime-usage state is re-read (ms). */
export const RUNTIME_USAGE_POLL_MS = 60_000;

/**
 * One sentence per exhausted runtime — same wording as Settings › Runtimes.
 *
 * @param state - Runtime fallback state
 * @returns Lines, one per runtime out of usage
 */
export function runtimeUsageLines(state: Pick<RuntimeFallbackState, 'exhausted' | 'overrides' | 'runtimes'>): string[] {
	const labelOf = (runtime: string): string => state.runtimes.find((r) => r.runtime === runtime)?.label ?? runtime;
	return state.exhausted.map((e) => {
		const on = state.overrides.filter((o) => o.primary === e.runtime);
		const head = `${labelOf(e.runtime)} ${exhaustedPhrase(e)}${e.until ? ` (resets ~${formatResetTime(e.until)})` : ''}.`;
		const tail =
			on.length > 0
				? `${on.length} agent${on.length === 1 ? '' : 's'} on ${[...new Set(on.map((o) => o.runtimeLabel))].join(' / ')} until then.`
				: e.noFallback
					? 'No fallback runtime is available.'
					: 'Agents switch when they next get work.';
		return `${head} ${tail}`;
	});
}

/**
 * The "runtime out of usage" item, or null when every runtime has usage
 * left (or the set shown was dismissed — it comes back when it changes).
 *
 * @param pollMs - Refresh interval
 * @returns Item for `SystemStatusBar`
 */
export function useRuntimeUsageItem(pollMs: number = RUNTIME_USAGE_POLL_MS): SystemStatusItem | null {
	return useRuntimeUsage(pollMs).item;
}

/**
 * The runtime-usage item plus the runtimes that are signed out (kept when
 * the item is dismissed: the orchestrator line still needs to know).
 *
 * @param pollMs - Refresh interval
 * @returns The item and the labels of signed-out runtimes
 */
function useRuntimeUsage(pollMs: number = RUNTIME_USAGE_POLL_MS): { item: SystemStatusItem | null; signedOut: string[] } {
	const [state, setState] = useState<RuntimeFallbackState | null>(null);
	const [dismissedKey, setDismissedKey] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		const load = async (): Promise<void> => {
			try {
				const next = await runtimeFallbackService.getState();
				if (!cancelled) setState(next);
			} catch {
				/* non-critical: keep the last known state */
			}
		};
		void load();
		const timer = setVisibleInterval(() => void load(), pollMs);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [pollMs]);

	const exhausted = state?.exhausted ?? [];
	const key = useMemo(() => exhausted.map((e) => `${e.runtime}|${e.since}`).sort().join(';'), [exhausted]);
	if (!state || exhausted.length === 0) return { item: null, signedOut: [] };
	const labelOf = (runtime: string): string => state.runtimes.find((r) => r.runtime === runtime)?.label ?? runtime;
	const signedOut = exhausted.filter((e) => e.kind === 'login').map((e) => labelOf(e.runtime));
	if (dismissedKey === key) return { item: null, signedOut };

	const lines = runtimeUsageLines(state);
	const item: SystemStatusItem = {
		id: 'runtime-usage',
		tone: 'attention',
		icon: Gauge,
		title: exhausted.length === 1 ? `${labelOf(exhausted[0].runtime)} ${exhaustedPhrase(exhausted[0])}` : `${exhausted.length} runtimes are out of usage`,
		// One runtime: the title already names it, so the message starts at the reset time / what happens next.
		message: exhausted.length === 1 ? lines[0].replace(`${labelOf(exhausted[0].runtime)} ${exhaustedPhrase(exhausted[0])}`, '').replace(/^\.\s*/, '').trim() : lines.join(' '),
		actions: (
			<Link to={LINKS.settingsTab('runtimes')} className="px-2 text-[13px] font-semibold text-primary-text hover:underline" data-testid="runtime-usage-link">
				Runtimes
			</Link>
		),
		onDismiss: () => setDismissedKey(key),
		dismissLabel: 'Dismiss runtime usage notice',
	};
	return { item, signedOut };
}

/**
 * The orchestrator line for "down because nobody is signed in": says what
 * to do and where, in place of the generic "not running" line.
 *
 * @param orchestrator - The orchestrator's own item
 * @param signedOut - Labels of the signed-out runtimes
 * @returns The item to show
 */
export function signInToStartItem(orchestrator: SystemStatusItem, signedOut: string[]): SystemStatusItem {
	return {
		...orchestrator,
		tone: 'attention',
		title: `Sign in to ${signedOut.join(' / ')} to start the orchestrator`,
		message: 'The orchestrator starts once you are signed in.',
		actions: (
			<Link to={LINKS.settingsTab('runtimes')} className="px-2 text-[13px] font-semibold text-primary-text hover:underline" data-testid="orchestrator-sign-in-link">
				Sign in
			</Link>
		),
	};
}

/**
 * The system status bar for the app shell.
 *
 * @returns The bar, or nothing when all is well
 */
export const AppStatusBar: React.FC = () => {
	const orchestratorItem = useOrchestratorStatusItem();
	const logins = usePendingLoginsItem();
	const { item: usageItem, signedOut } = useRuntimeUsage();
	const update = useUpdateStatusItem();
	// Down (not just starting) with a signed-out runtime: one line that names the cause.
	const blockedBySignIn = orchestratorItem?.tone === 'danger' && signedOut.length > 0;
	const orchestrator = orchestratorItem && blockedBySignIn ? signInToStartItem(orchestratorItem, signedOut) : orchestratorItem;
	const usage = blockedBySignIn ? null : usageItem;
	const items = [orchestrator, logins, usage, update].filter((i): i is SystemStatusItem => i !== null);
	return <SystemStatusBar items={items} />;
};

export default AppStatusBar;
