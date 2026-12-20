/**
 * One run of a workflow (`/marketplace/workflows/:id/runs/:runId`,
 * specs/2026-12-20-crewly-workflow-v1.md): where the run is, step by step, and
 * the tasks the team handed out for each step. The page only reads; it asks
 * again every few seconds while the run is open.
 *
 * @module pages/WorkflowRun
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Workflow } from 'lucide-react';
import { Alert, PageHeader, StatusLabel, type StatusTone } from '@crewly/ui';
import { Button } from '@crewly/ui/Button';
import { EmptyState } from '@crewly/ui/EmptyState';
import { LoadingSpinner } from '@crewly/ui/LoadingSpinner';
import { LINKS } from '../constants/routes.constants';
import {
	fetchWorkflowRun,
	WorkflowsApiError,
	type WorkflowRun as WorkflowRunData,
	type WorkflowRunStep,
	type WorkflowRunTask,
	type WorkflowRunView,
} from '../services/workflows.service';

/** How often an open run is read again. */
export const WORKFLOW_RUN_REFRESH_MS = 10_000;

const RUN_STATE: Record<WorkflowRunView['state'], { tone: StatusTone; label: string }> = {
	running: { tone: 'primary', label: 'Running' },
	'waiting-owner': { tone: 'attention', label: 'Waiting for you' },
	stuck: { tone: 'danger', label: 'Stuck' },
	'time-up': { tone: 'attention', label: 'Time is up' },
	done: { tone: 'success', label: 'Done' },
	cancelled: { tone: 'neutral', label: 'Cancelled' },
	unknown: { tone: 'neutral', label: 'Request not found' },
};

const STEP_STATE: Record<WorkflowRunStep['state'], { tone: StatusTone; label: string }> = {
	'not-started': { tone: 'neutral', label: 'Not started' },
	working: { tone: 'primary', label: 'In progress' },
	stuck: { tone: 'danger', label: 'Stuck' },
	done: { tone: 'success', label: 'Done' },
};

const TASK_STATE: Record<WorkflowRunTask['state'], { tone: StatusTone; label: string }> = {
	waiting: { tone: 'neutral', label: 'Waiting to start' },
	working: { tone: 'primary', label: 'Working' },
	'handed-in': { tone: 'attention', label: 'Handed in, not yet accepted' },
	done: { tone: 'success', label: 'Done' },
	'sent-back': { tone: 'attention', label: 'Sent back' },
	stuck: { tone: 'danger', label: 'Stuck' },
	dropped: { tone: 'neutral', label: 'Dropped' },
};

/**
 * Whether a run can still change, so the page keeps asking.
 *
 * @param state - Run state
 * @returns True for every state but done and cancelled
 */
export function isRunOpen(state: WorkflowRunView['state']): boolean {
	return state !== 'done' && state !== 'cancelled';
}

/**
 * The state of a run as far as the list of runs knows it (the list carries no request).
 *
 * @param run - A run from the list
 * @returns Label and tone
 */
export function runListState(run: Pick<WorkflowRunData, 'closedAt' | 'timeUpSentAt'>): { tone: StatusTone; label: string } {
	if (run.closedAt) return { tone: 'neutral', label: 'Closed' };
	if (run.timeUpSentAt) return { tone: 'attention', label: 'Time is up' };
	return { tone: 'primary', label: 'Open' };
}

/**
 * A length of time in words.
 *
 * @param from - Start (ISO)
 * @param to - End (ISO)
 * @returns e.g. "under a minute", "12 min", "2 h 5 min"
 */
export function formatSpan(from: string, to: string): string {
	const minutes = Math.round((new Date(to).getTime() - new Date(from).getTime()) / 60_000);
	if (!Number.isFinite(minutes) || minutes < 1) return 'under a minute';
	if (minutes < 60) return `${minutes} min`;
	const rest = minutes % 60;
	return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`;
}

const time = (iso: string): string => new Date(iso).toLocaleString();

/** One delegated task: who has it, where it stands, how long it took. */
const TaskRow: React.FC<{ task: WorkflowRunTask }> = ({ task }) => (
	<li className="flex flex-col gap-0.5 py-2" data-testid={`workflow-run-task-${task.id}`}>
		<span className="flex flex-wrap items-center gap-x-3 gap-y-1">
			<span className="text-[13px] font-semibold text-text">{task.member ?? task.session ?? 'Nobody yet'}</span>
			<StatusLabel tone={TASK_STATE[task.state].tone} size="sm">
				{TASK_STATE[task.state].label}
			</StatusLabel>
		</span>
		<span className="break-words text-[13px] leading-snug text-text-2">{task.title}</span>
		<span className="text-xs text-text-3">
			Handed out {time(task.createdAt)}
			{task.startedAt && task.endedAt ? ` · took ${formatSpan(task.startedAt, task.endedAt)}` : task.startedAt ? ` · started ${time(task.startedAt)}` : ''}
		</span>
		{task.reason && <span className="text-xs leading-snug text-danger">{task.reason}</span>}
	</li>
);

/** One step with its tasks. */
const StepCard: React.FC<{ step: WorkflowRunStep; index: number }> = ({ step, index }) => (
	<li className="rounded-lg border border-border-soft bg-surface px-4 py-3" data-testid={`workflow-run-step-${step.id}`}>
		<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
			<span className="text-sm font-semibold text-text">
				{index + 1}. {step.id}
			</span>
			<span className="text-[13px] text-text-2">{step.agent}</span>
			<StatusLabel tone={STEP_STATE[step.state].tone} size="sm">
				{STEP_STATE[step.state].label}
			</StatusLabel>
		</div>
		<p className="mt-1 text-[13px] leading-snug text-text">{step.does}</p>
		{step.tasks.length > 0 ? (
			<ul className="mt-1 flex flex-col divide-y divide-border-soft">
				{step.tasks.map((task) => (
					<TaskRow key={task.id} task={task} />
				))}
			</ul>
		) : (
			<p className="mt-1 text-xs text-text-3">
				{step.inferred ? 'No task was recorded for this step. A later step has started, so it is counted as done.' : 'No task has been handed out for this step yet.'}
			</p>
		)}
		{step.ownerGate && <p className="mt-1 text-xs font-semibold text-text-2">After this step the run waits for your yes.</p>}
	</li>
);

/** The run page. */
export const WorkflowRun: React.FC = () => {
	const { id = '', runId = '' } = useParams<{ id: string; runId: string }>();
	const [view, setView] = useState<WorkflowRunView | null>(null);
	const [error, setError] = useState<{ message: string; missing: boolean } | null>(null);

	const load = useCallback(async () => {
		try {
			setView(await fetchWorkflowRun(runId));
			setError(null);
		} catch (e) {
			setError({ message: (e as Error).message, missing: e instanceof WorkflowsApiError && e.status === 404 });
		}
	}, [runId]);

	useEffect(() => {
		void load();
	}, [load]);

	const open = view ? isRunOpen(view.state) : false;
	useEffect(() => {
		if (!open) return;
		const timer = setInterval(() => void load(), WORKFLOW_RUN_REFRESH_MS);
		return () => clearInterval(timer);
	}, [open, load]);

	const back = (
		<Link to={LINKS.workflow(id)} className="inline-flex items-center gap-1 text-[13px] text-text-2 hover:text-text">
			<ArrowLeft size={14} aria-hidden="true" /> Workflow
		</Link>
	);

	if (error && !view) {
		return (
			<div className="max-w-3xl">
				{back}
				<EmptyState
					icon={Workflow}
					title={error.missing ? 'This run is not on this machine' : 'Could not load the run'}
					description={error.message}
					action={error.missing ? undefined : <Button onClick={() => void load()}>Try again</Button>}
				/>
			</div>
		);
	}
	if (!view) return <LoadingSpinner />;

	const { run } = view;
	const taskCount = view.steps.reduce((n, s) => n + s.tasks.length, 0) + view.otherTasks.length;
	return (
		<div className="flex max-w-3xl flex-col gap-6">
			<div>
				{back}
				<PageHeader
					title={view.request?.title ?? run.workflowName ?? run.workflowId}
					subtitle={[run.workflowName ?? run.workflowId, run.teamName, `started ${time(run.startedAt)}`].filter(Boolean).join(' · ')}
				/>
				<div className="-mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-text-2" data-testid="workflow-run-summary">
					<StatusLabel tone={RUN_STATE[view.state].tone}>{RUN_STATE[view.state].label}</StatusLabel>
					<span>Time limit {time(run.deadline)}</span>
					<span>Last change {time(view.lastActivityAt)}</span>
					{view.request && (
						<Link to={LINKS.request(view.request.id)} className="font-semibold underline">
							Open the request
						</Link>
					)}
				</div>
			</div>

			{error && <Alert variant="warning">Could not refresh: {error.message}</Alert>}
			{!run.briefDelivered && (
				<Alert variant="warning" title="The brief was not delivered when the run started">
					{run.decomposerName || run.decomposerSession || 'The decomposer'} could not be reached then. The brief is in the request.
				</Alert>
			)}
			{open && taskCount === 0 && (
				<p className="text-[13px] leading-snug text-text-2" data-testid="workflow-run-empty">
					Nothing has been handed out yet. {run.decomposerName || run.decomposerSession || 'The decomposer'} has the brief and breaks the job down first.
				</p>
			)}

			<section aria-labelledby="workflow-run-steps-heading">
				<h2 id="workflow-run-steps-heading" className="mb-2 text-[15px] font-bold text-text">
					Steps
				</h2>
				{view.steps.length > 0 ? (
					<ol className="flex flex-col gap-2" data-testid="workflow-run-steps">
						{view.steps.map((step, i) => (
							<StepCard key={step.id} step={step} index={i} />
						))}
					</ol>
				) : (
					<p className="text-[13px] text-text-2">The steps of this run are not known: it started before runs kept them, and its workflow file is no longer here.</p>
				)}
			</section>

			{view.otherTasks.length > 0 && (
				<section aria-labelledby="workflow-run-other-heading" data-testid="workflow-run-other">
					<h2 id="workflow-run-other-heading" className="mb-1 text-[15px] font-bold text-text">
						Tasks that name no step
					</h2>
					<p className="mb-1 text-xs text-text-3">These were handed out under this run, but their title does not start with a step in square brackets.</p>
					<ul className="flex flex-col divide-y divide-border-soft rounded-lg border border-border-soft bg-surface px-4">
						{view.otherTasks.map((task) => (
							<TaskRow key={task.id} task={task} />
						))}
					</ul>
				</section>
			)}

			<p className="text-xs text-text-3">
				This page shows what was handed out and where each task stands. Scores and the reasons for a rework are in the request and the tasks themselves.
			</p>
		</div>
	);
};

export default WorkflowRun;
