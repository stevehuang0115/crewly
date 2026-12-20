/**
 * One workflow (`/marketplace/workflows/:id`,
 * specs/2026-12-20-crewly-workflow-v1.md): who does what, the steps, the rules
 * in plain words with who keeps each one, and "Run on a team": pick a team,
 * see whether it fits, fill in the inputs, start the run.
 *
 * @module pages/WorkflowDetail
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, Workflow } from 'lucide-react';
import { Alert, PageHeader, StatusLabel, type StatusTone } from '@crewly/ui';
import { Button } from '@crewly/ui/Button';
import { EmptyState } from '@crewly/ui/EmptyState';
import { FormLabel, FormSelect, FormTextarea } from '@crewly/ui';
import { LoadingSpinner } from '@crewly/ui/LoadingSpinner';
import { LINKS } from '../constants/routes.constants';
import { apiService } from '../services/api.service';
import { workflowSourceLabel } from '../components/Marketplace/WorkflowList';
import {
	fetchWorkflow,
	fetchWorkflowFit,
	fetchWorkflowRuns,
	installLibrarySkill,
	startWorkflowRun,
	WorkflowsApiError,
	type WorkflowAgentFit,
	type WorkflowDefinition,
	type WorkflowDetail as WorkflowDetailData,
	type WorkflowFit,
	type WorkflowRule,
	type WorkflowRun,
} from '../services/workflows.service';
import { runListState } from './WorkflowRun';

/** Runs shown on the workflow page; the rest are older. */
export const WORKFLOW_RUNS_SHOWN = 10;

const FIT_STATUS: Record<WorkflowAgentFit['status'], { tone: StatusTone; label: string }> = {
	ready: { tone: 'success', label: 'Ready' },
	needs: { tone: 'attention', label: 'Missing something' },
	'no-member': { tone: 'danger', label: 'No member with this role' },
};

/**
 * What one position needs, as short phrases.
 *
 * @param agent - A workflow position
 * @returns e.g. ["skill content-judge", "strong model"]
 */
export function needsOf(agent: WorkflowDefinition['agents'][number], bundled: readonly string[] = []): string[] {
	const needs = agent.needs;
	if (!needs) return [];
	const own = (id: string): string => (bundled.includes(id) ? ' (comes with this workflow)' : '');
	return [
		...(needs.skills ?? []).map((s) => (typeof s === 'string' ? `skill ${s}${own(s)}` : `skill ${s.id}${s.minVersion ? ` ${s.minVersion} or newer` : ''}${own(s.id)}`)),
		...(needs.connectors ?? []).map((c) => `${c} connection`),
		...(needs.tools ?? []).map((t) => `${t.name} tool`),
		needs.model ? `${needs.model.tier} model` : '',
		needs.runtime && needs.runtime !== 'any' ? `${needs.runtime} runtime` : '',
	].filter(Boolean);
}

const SectionHeading: React.FC<{ id: string; children: React.ReactNode }> = ({ id, children }) => (
	<h2 id={id} className="mb-2 text-[15px] font-bold text-text">
		{children}
	</h2>
);

const Tag: React.FC<{ children: React.ReactNode }> = ({ children }) => (
	<span className="rounded border border-border-soft bg-surface-2 px-1.5 py-0.5 text-[11px] font-semibold text-text-2">{children}</span>
);

/** The positions of the workflow, with who breaks the job down and who accepts it. */
const Agents: React.FC<{ def: WorkflowDefinition; bundled: readonly string[] }> = ({ def, bundled }) => (
	<section aria-labelledby="workflow-agents-heading">
		<SectionHeading id="workflow-agents-heading">Who does what</SectionHeading>
		<ul className="flex flex-col divide-y divide-border-soft rounded-lg border border-border-soft bg-surface" data-testid="workflow-agents">
			{def.agents.map((agent) => {
				const needs = needsOf(agent, bundled);
				return (
					<li key={agent.id} className="flex flex-col gap-1 px-4 py-3" data-testid={`workflow-agent-${agent.id}`}>
						<span className="flex flex-wrap items-center gap-2">
							<span className="text-sm font-semibold text-text">{agent.id}</span>
							<span className="text-[13px] text-text-2">
								{agent.count ?? 1} × {agent.role}
							</span>
							{agent.id === def.decomposer && <Tag>Breaks the job down</Tag>}
							{agent.id === def.verifier.agent && <Tag>Accepts the work</Tag>}
						</span>
						{agent.description && <span className="text-[13px] leading-snug text-text-2">{agent.description}</span>}
						<span className="text-xs text-text-3">{needs.length > 0 ? `Needs: ${needs.join(', ')}` : 'Needs nothing extra'}</span>
					</li>
				);
			})}
		</ul>
	</section>
);

/** The steps in order, each with its hand-off. */
const Steps: React.FC<{ def: WorkflowDefinition }> = ({ def }) => (
	<section aria-labelledby="workflow-steps-heading">
		<SectionHeading id="workflow-steps-heading">Steps</SectionHeading>
		<ol className="flex flex-col gap-2" data-testid="workflow-steps">
			{def.steps.map((step, i) => {
				const gate = (def.humanGates ?? []).find((g) => g.after === step.id);
				return (
					<li key={step.id} className="rounded-lg border border-border-soft bg-surface px-4 py-3" data-testid={`workflow-step-${step.id}`}>
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-sm font-semibold text-text">
								{i + 1}. {step.id}
							</span>
							<span className="text-[13px] text-text-2">
								{step.agent}
								{step.forEach ? `, once for each of ${step.forEach}` : ''}
							</span>
							{step.id === def.verifier.step && <Tag>Acceptance</Tag>}
						</div>
						<p className="mt-1 text-[13px] leading-snug text-text">{step.does}</p>
						<p className="mt-1 text-xs text-text-3">
							{[
								step.consumes?.length ? `Takes ${step.consumes.join(', ')}` : '',
								step.produces?.length ? `hands over ${step.produces.join(', ')}` : '',
								step.next?.length ? `then ${step.next.join(', ')}` : step.id === def.verifier.step ? 'then the score decides' : 'last step',
							]
								.filter(Boolean)
								.join(' · ')}
						</p>
						{gate && <p className="mt-1 text-xs font-semibold text-text-2">Then it waits for your yes.</p>}
					</li>
				);
			})}
		</ol>
	</section>
);

/** The rules, split by who keeps them, so an instruction never reads as a guarantee. */
const Rules: React.FC<{ rules: WorkflowRule[] }> = ({ rules }) => {
	const groups: Array<{ key: WorkflowRule['keptBy']; title: string; hint: string }> = [
		{ key: 'crewly', title: 'Crewly checks these', hint: 'Code checks or acts on them.' },
		{ key: 'agents', title: 'The agents are told to follow these', hint: 'They are written into the brief. Crewly does not check them yet.' },
	];
	return (
		<section aria-labelledby="workflow-rules-heading">
			<SectionHeading id="workflow-rules-heading">Rules</SectionHeading>
			<div className="flex flex-col gap-4">
				{groups.map((group) => {
					const list = rules.filter((r) => r.keptBy === group.key);
					if (list.length === 0) return null;
					return (
						<div key={group.key} data-testid={`workflow-rules-${group.key}`}>
							<h3 className="text-[13px] font-semibold text-text">{group.title}</h3>
							<p className="mb-1.5 text-xs text-text-3">{group.hint}</p>
							<ul className="flex list-disc flex-col gap-1 pl-5 text-[13px] leading-snug text-text">
								{list.map((rule) => (
									<li key={rule.id}>{rule.text}</li>
								))}
							</ul>
						</div>
					);
				})}
			</div>
		</section>
	);
};

/** Fit of each position against the chosen team. */
const FitList: React.FC<{ fit: WorkflowFit; installing: string | null; onInstall: (skillId: string) => void }> = ({ fit, installing, onInstall }) => (
	<ul className="flex flex-col divide-y divide-border-soft rounded-lg border border-border-soft bg-surface" data-testid="workflow-fit">
		{fit.agents.map((agent) => (
			<li key={agent.agentId} className="flex flex-col gap-1 px-4 py-3" data-testid={`workflow-fit-${agent.agentId}`}>
				<span className="flex flex-wrap items-center gap-x-3 gap-y-1">
					<span className="text-sm font-semibold text-text">{agent.agentId}</span>
					<StatusLabel tone={FIT_STATUS[agent.status].tone} size="sm">
						{FIT_STATUS[agent.status].label}
					</StatusLabel>
				</span>
				<span className="text-[13px] text-text-2">
					{agent.members.length > 0 ? agent.members.map((m) => m.name).join(', ') : `Needs ${agent.count} × ${agent.role}`}
				</span>
				{agent.gaps.map((gap) => (
					<span key={gap} className="text-[13px] leading-snug text-danger">
						Missing: {gap}
					</span>
				))}
				{(agent.skills ?? [])
					.filter((skill) => skill.state === 'installable')
					.map((skill) => (
						<span key={skill.id}>
							<Button
								variant="secondary"
								size="sm"
								onClick={() => onInstall(skill.id)}
								loading={installing === skill.id}
								disabled={installing !== null && installing !== skill.id}
								data-testid={`workflow-install-skill-${agent.agentId}-${skill.id}`}
							>
								Install {skill.id}
							</Button>
						</span>
					))}
				{agent.notes.map((note) => (
					<span key={note} className="text-xs text-text-3">
						Note: {note}
					</span>
				))}
			</li>
		))}
	</ul>
);

/** Pick a team, see the fit, fill in the inputs, start the run. */
const RunOnTeam: React.FC<{ def: WorkflowDefinition }> = ({ def }) => {
	const [teams, setTeams] = useState<Array<{ id: string; name: string }> | null>(null);
	const [teamId, setTeamId] = useState('');
	const [fit, setFit] = useState<WorkflowFit | null>(null);
	const [fitError, setFitError] = useState<string | null>(null);
	const [checking, setChecking] = useState(false);
	const [values, setValues] = useState<Record<string, string>>({});
	const [starting, setStarting] = useState(false);
	const [runError, setRunError] = useState<string | null>(null);
	const [run, setRun] = useState<WorkflowRun | null>(null);
	const [installing, setInstalling] = useState<string | null>(null);
	const [installError, setInstallError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		apiService
			.getTeams()
			.then((list) => {
				if (!cancelled) setTeams(list.map((t) => ({ id: t.id, name: t.name })));
			})
			.catch(() => {
				if (!cancelled) setTeams([]);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => {
		setFit(null);
		setFitError(null);
		setRun(null);
		setRunError(null);
		setInstallError(null);
		if (!teamId) return;
		let cancelled = false;
		setChecking(true);
		fetchWorkflowFit(def.id, teamId)
			.then((result) => {
				if (!cancelled) setFit(result);
			})
			.catch((e: Error) => {
				if (!cancelled) setFitError(e.message);
			})
			.finally(() => {
				if (!cancelled) setChecking(false);
			});
		return () => {
			cancelled = true;
		};
	}, [def.id, teamId]);

	const inputs = def.inputs ?? [];
	const missing = inputs.filter((input) => input.required && !(values[input.id] ?? '').trim());

	/** Installs a library skill the owner tapped, then checks the fit again. */
	const install = async (skillId: string): Promise<void> => {
		setInstalling(skillId);
		setInstallError(null);
		try {
			await installLibrarySkill(skillId);
			setFit(await fetchWorkflowFit(def.id, teamId));
		} catch (e) {
			setInstallError((e as Error).message);
		} finally {
			setInstalling(null);
		}
	};

	const start = async (): Promise<void> => {
		setStarting(true);
		setRunError(null);
		try {
			const result = await startWorkflowRun(def.id, teamId, values);
			setRun(result.run);
			setFit(result.fit);
		} catch (e) {
			if (e instanceof WorkflowsApiError && e.data?.fit) setFit(e.data.fit);
			setRunError((e as Error).message);
		} finally {
			setStarting(false);
		}
	};

	return (
		<section aria-labelledby="workflow-run-heading" data-testid="workflow-run">
			<SectionHeading id="workflow-run-heading">Run on a team</SectionHeading>
			<div className="flex max-w-xl flex-col gap-4">
				<div>
					<FormLabel htmlFor="workflow-team">Team</FormLabel>
					<FormSelect id="workflow-team" value={teamId} onChange={(e) => setTeamId(e.target.value)} disabled={!teams || starting}>
						<option value="">{teams ? 'Choose a team' : 'Loading teams…'}</option>
						{(teams ?? []).map((team) => (
							<option key={team.id} value={team.id}>
								{team.name}
							</option>
						))}
					</FormSelect>
					<p className="mt-1 text-xs text-text-3">Choosing a team only checks whether it fits. Nothing is installed and nobody is added.</p>
				</div>

				{checking && <LoadingSpinner />}
				{fitError && <Alert variant="error">{fitError}</Alert>}
				{fit && (
					<div className="flex flex-col gap-2">
						<StatusLabel tone={fit.ready ? 'success' : 'attention'}>
							{fit.ready ? `${fit.teamName} is ready for this workflow` : `${fit.teamName} is not ready yet`}
						</StatusLabel>
						<FitList fit={fit} installing={installing} onInstall={(skillId) => void install(skillId)} />
						{installError && (
							<div data-testid="workflow-install-error">
								<Alert variant="error" title="The skill was not installed">
									{installError}
								</Alert>
							</div>
						)}
					</div>
				)}

				{fit?.ready && !run && (
					<>
						{inputs.map((input) => (
							<div key={input.id}>
								<FormLabel htmlFor={`workflow-input-${input.id}`}>
									{input.label ?? input.id}
									{input.required ? '' : ' (optional)'}
								</FormLabel>
								{input.type === 'choice' ? (
									<FormSelect
										id={`workflow-input-${input.id}`}
										value={values[input.id] ?? ''}
										onChange={(e) => setValues((v) => ({ ...v, [input.id]: e.target.value }))}
										disabled={starting}
									>
										<option value="">Choose one</option>
										{(input.options ?? []).map((option) => (
											<option key={option} value={option}>
												{option}
											</option>
										))}
									</FormSelect>
								) : (
									<FormTextarea
										id={`workflow-input-${input.id}`}
										rows={input.type === 'text' ? 4 : 1}
										value={values[input.id] ?? ''}
										onChange={(e) => setValues((v) => ({ ...v, [input.id]: e.target.value }))}
										disabled={starting}
									/>
								)}
							</div>
						))}
						<div className="flex flex-wrap items-center gap-3">
							<Button variant="primary" onClick={() => void start()} disabled={missing.length > 0} loading={starting} data-testid="workflow-run-button">
								Run
							</Button>
							{missing.length > 0 && <span className="text-xs text-text-3">Fill in: {missing.map((i) => i.label ?? i.id).join(', ')}</span>}
						</div>
					</>
				)}

				{runError && <Alert variant="error" title="The run did not start">{runError}</Alert>}
				{run && (
					<Alert variant={run.briefDelivered ? 'success' : 'warning'} title="Run started" data-testid="workflow-run-started">
						{run.briefDelivered
							? `The brief went to ${run.decomposerName || run.decomposerSession || 'the decomposer'}.`
							: `The request was created, but the brief could not be delivered to ${run.decomposerName || run.decomposerSession || 'the decomposer'} right now. It is in the request.`}{' '}
						Time limit: {new Date(run.deadline).toLocaleString()}.{' '}
						<Link to={LINKS.workflowRun(def.id, run.runId)} className="font-semibold underline" data-testid="workflow-run-watch">
							Watch the run
						</Link>
					</Alert>
				)}
			</div>
		</section>
	);
};

/** Runs of this workflow started on this machine, newest first. */
const Runs: React.FC<{ workflowId: string }> = ({ workflowId }) => {
	const [runs, setRuns] = useState<WorkflowRun[]>([]);
	useEffect(() => {
		let cancelled = false;
		fetchWorkflowRuns(workflowId)
			.then((list) => {
				if (!cancelled) setRuns(list);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [workflowId]);
	if (runs.length === 0) return null;
	return (
		<section aria-labelledby="workflow-runs-heading">
			<SectionHeading id="workflow-runs-heading">Runs</SectionHeading>
			<ul className="flex flex-col divide-y divide-border-soft rounded-lg border border-border-soft bg-surface" data-testid="workflow-runs">
				{runs.slice(0, WORKFLOW_RUNS_SHOWN).map((run) => {
					const state = runListState(run);
					return (
						<li key={run.runId} data-testid={`workflow-run-row-${run.runId}`}>
							<Link to={LINKS.workflowRun(workflowId, run.runId)} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 hover:bg-surface-2">
								<span className="text-[13px] font-semibold text-text">{new Date(run.startedAt).toLocaleString()}</span>
								{run.teamName && <span className="text-[13px] text-text-2">{run.teamName}</span>}
								<StatusLabel tone={state.tone} size="sm">
									{state.label}
								</StatusLabel>
							</Link>
						</li>
					);
				})}
			</ul>
			{runs.length > WORKFLOW_RUNS_SHOWN && <p className="mt-1 text-xs text-text-3">Showing the newest {WORKFLOW_RUNS_SHOWN} of {runs.length}.</p>}
		</section>
	);
};

/** The workflow page. */
export const WorkflowDetail: React.FC = () => {
	const { id = '' } = useParams<{ id: string }>();
	const [workflow, setWorkflow] = useState<WorkflowDetailData | null>(null);
	const [error, setError] = useState<{ message: string; missing: boolean } | null>(null);

	const load = useCallback(async () => {
		setError(null);
		try {
			setWorkflow(await fetchWorkflow(id));
		} catch (e) {
			setError({ message: (e as Error).message, missing: e instanceof WorkflowsApiError && e.status === 404 });
		}
	}, [id]);

	useEffect(() => {
		void load();
	}, [load]);

	const back = (
		<Link to={LINKS.workflows()} className="inline-flex items-center gap-1 text-[13px] text-text-2 hover:text-text">
			<ArrowLeft size={14} aria-hidden="true" /> Workflows
		</Link>
	);

	if (error) {
		return (
			<div className="max-w-3xl">
				{back}
				<EmptyState
					icon={Workflow}
					title={error.missing ? 'This workflow is not on this machine' : 'Could not load the workflow'}
					description={error.message}
					action={error.missing ? undefined : <Button onClick={() => void load()}>Try again</Button>}
				/>
			</div>
		);
	}
	if (!workflow) return <LoadingSpinner />;

	const def = workflow.definition;
	return (
		<div className="flex max-w-3xl flex-col gap-6">
			<div>
				{back}
				<PageHeader
					title={workflow.name}
					subtitle={[workflowSourceLabel(workflow), workflow.version && `v${workflow.version}`, workflow.id].filter(Boolean).join(' · ')}
				/>
				{workflow.description && <p className="-mt-2 text-sm leading-relaxed text-text">{workflow.description}</p>}
			</div>

			{!workflow.validation.valid && (
				<Alert variant="error" title="This workflow file has problems and cannot run" data-testid="workflow-invalid">
					<ul className="list-disc pl-5">
						{workflow.validation.errors.map((issue, i) => (
							<li key={`${issue.field}-${i}`}>
								{issue.field ? <code>{issue.field}</code> : null}
								{issue.field ? ': ' : ''}
								{issue.message}
							</li>
						))}
					</ul>
				</Alert>
			)}

			{def && (
				<>
					<Agents def={def} bundled={(workflow.bundledSkills ?? []).map((s) => s.id)} />
					<Steps def={def} />
					<Rules rules={workflow.rules} />
					<RunOnTeam def={def} />
				</>
			)}
			<Runs workflowId={workflow.id} />

			<p className="break-all text-xs text-text-3" data-testid="workflow-file">
				File: {workflow.file}
			</p>
		</div>
	);
};

export default WorkflowDetail;
