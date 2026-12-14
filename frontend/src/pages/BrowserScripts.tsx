/**
 * Browser scripts: the fixed page scripts Crewly runs on a schedule in your
 * Chrome, with no agent involved. This is where a submitted script is read
 * and approved, where a running one is paused or run by hand, and where each
 * run can be traced: its steps and timings, what the script logged, the line
 * that threw, the page console.
 *
 * @module pages/BrowserScripts
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { FileCode2 } from 'lucide-react';
import { Button, EmptyState, PageHeader, StatusLabel, type StatusTone } from '@crewly/ui';
import { ROUTES } from '../constants/routes.constants';
import {
	actOnBrowserScript,
	approveBrowserScript,
	fetchBrowserScriptRuns,
	fetchBrowserScripts,
	setBrowserScriptsStopped,
	type BrowserScript,
	type BrowserScriptList,
	type BrowserScriptRun,
} from '../services/browser-scripts.service';
import { setVisibleInterval } from '../utils/visible-interval';

const POLL_MS = 5000;

const STATUS: Record<BrowserScript['status'], { label: string; tone: StatusTone }> = {
	pending: { label: 'Waiting for your approval', tone: 'attention' },
	approved: { label: 'Approved', tone: 'success' },
	paused: { label: 'Paused', tone: 'neutral' },
	rejected: { label: 'Not approved', tone: 'neutral' },
};

const OUTCOME_TONE = (outcome: string): StatusTone =>
	outcome === 'success' ? 'success' : outcome === 'nothing_new' || outcome === 'stopped' || outcome === 'daily_limit' ? 'neutral' : 'danger';

const words = (s: string): string => s.replace(/_/g, ' ');
const when = (iso: string | undefined): string => (iso ? new Date(iso).toLocaleString() : '');

/** One run, opened up. */
const RunDetail: React.FC<{ run: BrowserScriptRun }> = ({ run }) => (
	<div className="mt-2 space-y-2 rounded-[0.5rem] border border-border-soft bg-bg px-3 py-2 text-xs" data-testid={`run-detail-${run.runId}`}>
		<p className="text-text-2">
			Run {run.runId} · version {run.version} · {run.trigger === 'schedule' ? `scheduled${run.slot ? ` for ${run.slot}` : ''}` : 'run by hand'} · {run.timezone} ·{' '}
			{(run.durationMs / 1000).toFixed(1)} s
		</p>
		{run.error && (
			<div className="rounded-[0.5rem] border border-danger/40 px-2 py-1.5" data-testid="run-error">
				<p className="font-semibold text-danger">
					{run.error.name ? `${run.error.name}: ` : ''}{run.error.message}
					{run.error.line ? ` (script line ${run.error.line})` : ''}
				</p>
				{run.error.source && <pre className="mt-1 overflow-x-auto font-mono text-text">{run.error.source}</pre>}
				{run.error.stack && <pre className="mt-1 overflow-x-auto font-mono text-text-2">{run.error.stack}</pre>}
			</div>
		)}
		{run.failedChecks && run.failedChecks.length > 0 && (
			<ul className="list-disc pl-4 text-danger">{run.failedChecks.map((c) => <li key={c}>{c}</li>)}</ul>
		)}
		<table className="w-full">
			<tbody>
				{run.steps.map((s, i) => (
					<tr key={`${s.name}-${i}`} className="align-top">
						<td className="w-16 pr-2 text-right font-mono text-text-2">+{(s.at / 1000).toFixed(1)}s</td>
						<td className={`pr-2 ${s.ok ? 'text-text' : 'font-semibold text-danger'}`}>{s.ok ? '' : 'Failed: '}{s.name}</td>
						<td className="w-14 pr-2 text-right font-mono text-text-2">{s.ms} ms</td>
						<td className="break-all text-text-2">{s.detail}</td>
					</tr>
				))}
			</tbody>
		</table>
		{run.logs.length > 0 && (
			<pre className="max-h-48 overflow-auto rounded-[0.5rem] bg-surface-2 p-2 font-mono" data-testid="run-logs">
				{run.logs.map((l) => `${l.source === 'console' ? `[page console${l.level ? ` ${l.level}` : ''}]` : '[script]'} ${l.text}`).join('\n')}
			</pre>
		)}
		{run.urls.length > 0 && <p className="break-all text-text-2">Pages: {run.urls.join(' → ')}</p>}
		{run.resultFile && <p className="break-all text-text-2">Result file: {run.resultFile}</p>}
		{run.screenshotFile && <p className="break-all text-text-2">Screenshot at the failure: {run.screenshotFile}</p>}
	</div>
);

/** One script. */
const ScriptCard: React.FC<{ script: BrowserScript; onChanged: () => Promise<void>; onError: (m: string | null) => void }> = ({ script, onChanged, onError }) => {
	const [busy, setBusy] = useState(false);
	const [showCode, setShowCode] = useState(script.status === 'pending');
	const [runs, setRuns] = useState<BrowserScriptRun[] | null>(null);
	const [openRun, setOpenRun] = useState<string | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);

	const act = async (fn: () => Promise<unknown>): Promise<void> => {
		setBusy(true);
		onError(null);
		try {
			await fn();
		} catch (err) {
			onError(err instanceof Error ? err.message : 'That did not work');
		} finally {
			setBusy(false);
			await onChanged();
			if (runs) setRuns(await fetchBrowserScriptRuns(script.id).catch(() => runs));
		}
	};

	const toggleRuns = async (): Promise<void> => {
		if (runs) {
			setRuns(null);
			return;
		}
		setRuns(await fetchBrowserScriptRuns(script.id).catch(() => []));
	};

	const status = STATUS[script.status];
	const flaggedLines = new Set(script.flags.map((f) => f.line));

	return (
		<article className="rounded-2xl border border-border bg-surface p-4" data-testid={`script-${script.id}`}>
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0">
					<h2 className="text-base font-bold text-text">{script.name} <span className="font-normal text-text-2">· version {script.version}</span></h2>
					<p className="mt-0.5 text-sm text-text-2">{script.description}</p>
				</div>
				<StatusLabel tone={script.running ? 'primary' : status.tone}>{script.running ? 'Running now' : status.label}</StatusLabel>
			</div>

			<dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-1 text-[13px] sm:grid-cols-[auto_1fr]">
				<dt className="text-text-2">May go to</dt><dd className="break-all text-text">{script.allowedUrls.join(', ')}</dd>
				<dt className="text-text-2">When</dt><dd className="text-text">{script.scheduleText}, at most {script.maxRunsPerDay} runs a day{script.nextRunAt ? ` · next ${when(script.nextRunAt)}` : ''}</dd>
				<dt className="text-text-2">Result goes to</dt><dd className="text-text">{script.deliverTo.kind === 'owner' ? 'You' : `Agent ${script.deliverTo.session}`}</dd>
				<dt className="text-text-2">Submitted by</dt><dd className="text-text">{script.submittedBy}</dd>
				{script.lastRun && (
					<>
						<dt className="text-text-2">Last run</dt>
						<dd className="text-text" data-testid="script-last-run">{when(script.lastRun.startedAt)} · {words(script.lastRun.outcome)} · {script.lastRun.message}</dd>
					</>
				)}
				{script.pausedReason && (<><dt className="text-text-2">Paused because</dt><dd className="text-text">{script.pausedReason}</dd></>)}
			</dl>

			{script.status === 'pending' && (
				<div className="mt-3 rounded-[0.5rem] border border-attention/40 bg-attention-soft px-3 py-2 text-[13px]" data-testid="script-review">
					{script.flags.length === 0 ? (
						<p>The review found no clicks, typing, requests or cookie use in this version. It is a pattern check and can be fooled: read the code below before you approve.</p>
					) : (
						<>
							<p className="font-semibold">Read these lines before you approve. The review found:</p>
							<ul className="mt-1 list-disc pl-4">
								{script.flags.map((f) => <li key={`${f.line}-${f.kind}`}>Line {f.line}: {f.note}</li>)}
							</ul>
						</>
					)}
					<p className="mt-1 text-text-2">It runs in your Chrome with your signed-in accounts. Approval covers this exact version; any change asks you again.</p>
				</div>
			)}

			{showCode && (
				<pre className="mt-3 max-h-96 overflow-auto rounded-[0.5rem] bg-surface-2 p-3 font-mono text-xs" data-testid="script-code">
					{script.code.split('\n').map((line, i) => (
						<div key={i} className={flaggedLines.has(i + 1) ? 'bg-attention-soft' : undefined}>
							<span className="mr-3 inline-block w-6 select-none text-right text-text-2">{i + 1}</span>{line || ' '}
						</div>
					))}
				</pre>
			)}

			<div className="mt-3 flex flex-wrap gap-2">
				{script.status === 'pending' && (
					<>
						<Button size="sm" disabled={busy} onClick={() => void act(() => approveBrowserScript(script))} data-testid="script-approve">Approve this version</Button>
						<Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => actOnBrowserScript(script.id, 'reject'))} data-testid="script-reject">Don't approve</Button>
					</>
				)}
				{script.status === 'approved' && script.approved && (
					<>
						<Button size="sm" variant="secondary" disabled={busy || script.running} onClick={() => void act(() => actOnBrowserScript(script.id, 'run'))} data-testid="script-run">Run now</Button>
						<Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => actOnBrowserScript(script.id, 'pause'))} data-testid="script-pause">Pause</Button>
					</>
				)}
				{script.status === 'paused' && (
					<Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => actOnBrowserScript(script.id, 'resume'))} data-testid="script-resume">Resume</Button>
				)}
				<Button size="sm" variant="ghost" onClick={() => setShowCode((v) => !v)} data-testid="script-toggle-code">{showCode ? 'Hide code' : 'See code'}</Button>
				<Button size="sm" variant="ghost" onClick={() => void toggleRuns()} data-testid="script-toggle-runs">{runs ? 'Hide runs' : 'Runs'}</Button>
				{confirmDelete ? (
					<Button size="sm" variant="danger" disabled={busy} onClick={() => void act(() => actOnBrowserScript(script.id, 'delete'))} data-testid="script-delete-confirm">Remove for good</Button>
				) : (
					<Button size="sm" variant="danger-ghost" onClick={() => setConfirmDelete(true)} data-testid="script-delete">Remove</Button>
				)}
			</div>

			{runs && (
				<div className="mt-3" data-testid="script-runs">
					{runs.length === 0 && <p className="text-[13px] text-text-2">It has not run yet.</p>}
					<ul className="space-y-1">
						{runs.map((run) => (
							<li key={run.runId}>
								<button
									type="button"
									className="flex w-full flex-wrap items-center gap-2 rounded-[0.5rem] px-2 py-1.5 text-left text-[13px] hover:bg-surface-2"
									onClick={() => setOpenRun((id) => (id === run.runId ? null : run.runId))}
									data-testid={`run-${run.runId}`}
								>
									<StatusLabel tone={OUTCOME_TONE(run.outcome)}>{words(run.outcome)}</StatusLabel>
									<span className="text-text-2">{when(run.startedAt)}</span>
									<span className="min-w-0 flex-1 truncate text-text">{run.message}</span>
								</button>
								{openRun === run.runId && <RunDetail run={run} />}
							</li>
						))}
					</ul>
				</div>
			)}
		</article>
	);
};

/**
 * The Browser scripts page.
 *
 * @returns Page
 */
export const BrowserScripts: React.FC = () => {
	const [list, setList] = useState<BrowserScriptList | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			setList(await fetchBrowserScripts());
			setLoadError(null);
		} catch (err) {
			setLoadError(err instanceof Error ? err.message : 'Could not load the scripts');
		}
	}, []);

	useEffect(() => {
		void load();
		const id = setVisibleInterval(() => void load(), POLL_MS);
		return () => clearInterval(id);
	}, [load]);

	const flipStop = async (): Promise<void> => {
		if (!list) return;
		setError(null);
		try {
			await setBrowserScriptsStopped(!list.stopped);
		} catch (err) {
			setError(err instanceof Error ? err.message : 'That did not work');
		}
		await load();
	};

	const waiting = list?.scripts.filter((s) => s.status === 'pending').length ?? 0;

	return (
		<div className="max-w-4xl" data-testid="browser-scripts-page">
			<PageHeader
				eyebrow={<Link to={ROUTES.browser} className="text-[13px] text-text-2 hover:text-text">← Browser</Link>}
				title="Browser scripts"
				subtitle="Fixed scripts you approved, run on a schedule in a Chrome tab of their own. No agent takes part in a run."
				actions={list ? (
					<Button variant={list.stopped ? 'primary' : 'danger'} size="sm" onClick={() => void flipStop()} data-testid="scripts-stop-all">
						{list.stopped ? 'Let scripts run again' : 'Stop all scripts'}
					</Button>
				) : undefined}
			/>

			{list?.stopped && (
				<p className="mb-3 rounded-[0.5rem] border border-danger/40 px-3 py-2 text-sm text-danger" role="status" data-testid="scripts-stopped-note">
					All scripts are stopped. Nothing runs until you let them run again.
				</p>
			)}
			{waiting > 0 && (
				<p className="mb-3 text-sm text-attention" data-testid="scripts-waiting">{waiting === 1 ? '1 script is waiting for your approval.' : `${waiting} scripts are waiting for your approval.`}</p>
			)}
			{(error || loadError) && <p className="mb-3 text-sm text-danger" role="alert" data-testid="scripts-error">{error ?? loadError}</p>}
			{!list && !loadError && <p className="text-sm text-text-2">Loading…</p>}

			{list && list.scripts.length === 0 && (
				<EmptyState
					icon={FileCode2}
					title="No browser scripts yet."
					description="An agent can write one and submit it; it shows up here for you to read and approve. Times are this machine's local time."
				/>
			)}

			<div className="space-y-3">
				{list?.scripts.map((script) => <ScriptCard key={`${script.id}-${script.hash}`} script={script} onChanged={load} onError={setError} />)}
			</div>
			{list && list.scripts.length > 0 && <p className="mt-4 text-xs text-text-2">Times are this machine's local time ({list.timezone}).</p>}
		</div>
	);
};

export default BrowserScripts;
