/**
 * Marketplace › Workflows: the workflows on this machine
 * (specs/2026-12-20-crewly-workflow-v1.md). A row opens the workflow's page.
 *
 * @module components/Marketplace/WorkflowList
 */
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Workflow } from 'lucide-react';
import { Alert, StatusLabel } from '@crewly/ui';
import { EmptyState } from '@crewly/ui/EmptyState';
import { LoadingSpinner } from '@crewly/ui/LoadingSpinner';
import { LINKS } from '../../constants/routes.constants';
import { fetchWorkflows, type WorkflowSummary } from '../../services/workflows.service';

/** Where a workflow file comes from, in words. */
export function workflowSourceLabel(workflow: Pick<WorkflowSummary, 'source' | 'pluginId' | 'projectPath'>): string {
	if (workflow.source === 'builtin') return 'Built in';
	if (workflow.source === 'plugin') return `From the ${workflow.pluginId ?? 'a'} plugin`;
	if (workflow.source === 'project') return 'Private to a project';
	return 'On this machine';
}

/** The positions of a workflow as one line: "1 team-leader · 4 content-strategist". */
export function workflowRolesLine(agents: WorkflowSummary['agents']): string {
	const byRole = new Map<string, number>();
	for (const agent of agents) byRole.set(agent.role, Math.max(byRole.get(agent.role) ?? 0, agent.count));
	return [...byRole].map(([role, count]) => `${count} ${role}`).join(' · ');
}

/** The Workflows tab of the Marketplace. */
export const WorkflowList: React.FC = () => {
	const [workflows, setWorkflows] = useState<WorkflowSummary[] | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		fetchWorkflows()
			.then((list) => {
				if (!cancelled) setWorkflows(list);
			})
			.catch((e: Error) => {
				if (!cancelled) setError(e.message);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	if (error) return <Alert variant="error" title="Could not load workflows">{error}</Alert>;
	if (!workflows) return <LoadingSpinner />;
	if (workflows.length === 0) {
		return (
			<EmptyState
				icon={Workflow}
				title="No workflows yet"
				description={
					<>
						A workflow is a file that says how several agents work together on one kind of job. Add one with <code>crewly workflow install &lt;folder&gt;</code>.
					</>
				}
			/>
		);
	}

	return (
		<div className="flex flex-col gap-3">
			<p className="text-[13px] text-text-2">A workflow says how several agents work together on one kind of job: who does what, who accepts the work, and when it stops.</p>
			<ul className="flex flex-col divide-y divide-border-soft rounded-lg border border-border-soft bg-surface" data-testid="workflow-list">
				{workflows.map((workflow) => (
					<li key={workflow.id}>
						<Link
							to={LINKS.workflow(workflow.id)}
							className="flex flex-col gap-1 px-4 py-3 hover:bg-surface-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
							data-testid={`workflow-row-${workflow.id}`}
						>
							<span className="flex flex-wrap items-center gap-x-3 gap-y-1">
								<span className="text-sm font-semibold text-text">{workflow.name}</span>
								{!workflow.valid && (
									<StatusLabel tone="danger" size="sm">
										File has {workflow.errorCount} {workflow.errorCount === 1 ? 'problem' : 'problems'}
									</StatusLabel>
								)}
							</span>
							{workflow.description && <span className="text-[13px] leading-snug text-text-2">{workflow.description}</span>}
							<span className="text-xs text-text-3">
								{[workflowSourceLabel(workflow), workflow.version && `v${workflow.version}`, workflowRolesLine(workflow.agents), workflow.stepCount > 0 && `${workflow.stepCount} steps`]
									.filter(Boolean)
									.join(' · ')}
							</span>
						</Link>
					</li>
				))}
			</ul>
		</div>
	);
};

export default WorkflowList;
