/**
 * Tests for the workflow page and the Marketplace › Workflows list.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { WorkflowDetail, needsOf } from './WorkflowDetail';
import { WorkflowList, workflowRolesLine, workflowSourceLabel } from '../components/Marketplace/WorkflowList';
import type { WorkflowDetail as WorkflowDetailData, WorkflowFit, WorkflowSummary } from '../services/workflows.service';

vi.mock('../services/workflows.service', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../services/workflows.service')>();
	return { ...actual, fetchWorkflows: vi.fn(), fetchWorkflow: vi.fn(), fetchWorkflowFit: vi.fn(), fetchWorkflowRuns: vi.fn(), startWorkflowRun: vi.fn(), installLibrarySkill: vi.fn() };
});
vi.mock('../services/api.service', () => ({ apiService: { getTeams: vi.fn() } }));
import { fetchWorkflow, fetchWorkflowFit, fetchWorkflowRuns, fetchWorkflows, installLibrarySkill, startWorkflowRun, WorkflowsApiError } from '../services/workflows.service';
import { apiService } from '../services/api.service';

const AGENTS = [
	{ id: 'planner', role: 'team-leader', count: 1 },
	{ id: 'writer', role: 'content-strategist', count: 2 },
	{ id: 'judge', role: 'content-strategist', count: 2 },
];

function workflow(over: Partial<WorkflowDetailData> = {}): WorkflowDetailData {
	return {
		id: 'content-production',
		source: 'builtin',
		valid: true,
		errorCount: 0,
		name: 'Content production with a judge',
		description: 'Turn a topic card into drafts that two judges score.',
		version: '1.0.0',
		category: 'content',
		tags: [],
		agents: AGENTS,
		stepCount: 3,
		file: '/pkg/config/workflows/content-production/workflow.yaml',
		validation: { valid: true, errors: [], warnings: [], examined: { agents: 3, steps: 3, tiers: 3, skills: 2, humanGates: 1 } },
		definition: {
			id: 'content-production',
			name: 'Content production with a judge',
			description: 'Turn a topic card into drafts that two judges score.',
			version: '1.0.0',
			inputs: [
				{ id: 'topic', label: 'Topic card', type: 'text', required: true },
				{ id: 'platform', label: 'Platform and format', type: 'choice', required: true, options: ['x-short-post', 'xhs-image-post'] },
			],
			agents: [
				{ id: 'planner', role: 'team-leader', count: 1, needs: { skills: ['delegate-task'], model: { tier: 'standard' } } },
				{ id: 'writer', role: 'content-strategist', count: 2 },
				{ id: 'judge', role: 'content-strategist', count: 2, needs: { skills: ['content-judge'], model: { tier: 'strong' } } },
			],
			steps: [
				{ id: 'plan', agent: 'planner', does: 'Split the topic card.', consumes: ['topic'], produces: ['assignments'], next: ['write'] },
				{ id: 'write', agent: 'writer', does: 'Write the draft.', forEach: 'assignments', consumes: ['assignments'], produces: ['draft'], next: ['judge'] },
				{ id: 'judge', agent: 'judge', does: 'Score the draft.', consumes: ['draft'], produces: ['scorecard'] },
			],
			decomposer: 'planner',
			verifier: { method: 'scored', agent: 'judge', step: 'judge', skill: 'content-judge' },
			humanGates: [{ id: 'owner-approval', after: 'judge' }],
		},
		rules: [
			{ id: 'fit', text: 'A run starts only when every position has a member.', keptBy: 'crewly' },
			{ id: 'tier:keep-revising', text: 'Below 80: goes back to the writer, up to 3 times.', keptBy: 'agents' },
		],
		readme: null,
		...over,
	};
}

function fit(ready: boolean): WorkflowFit {
	return {
		workflowId: 'content-production',
		teamId: 't1',
		teamName: 'Marketing',
		ready,
		agents: [
			{ agentId: 'planner', role: 'team-leader', count: 1, status: 'ready', members: [{ id: 'm1', name: 'Ella', sessionName: 'team-ella' }], gaps: [], notes: [] },
			{
				agentId: 'judge',
				role: 'content-strategist',
				count: 2,
				status: ready ? 'ready' : 'needs',
				members: [{ id: 'm2', name: 'Luna', sessionName: 'team-luna' }],
				gaps: ready ? [] : ['skill "content-judge" is not installed for any "content-strategist" member'],
				notes: [],
			},
		],
	};
}

function renderPage() {
	return render(
		<MemoryRouter initialEntries={['/marketplace/workflows/content-production']}>
			<Routes>
				<Route path="/marketplace/workflows/:id" element={<WorkflowDetail />} />
			</Routes>
		</MemoryRouter>,
	);
}

describe('WorkflowDetail', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(apiService.getTeams).mockResolvedValue([{ id: 't1', name: 'Marketing' }] as never);
		vi.mocked(fetchWorkflow).mockResolvedValue(workflow());
		vi.mocked(fetchWorkflowRuns).mockResolvedValue([]);
	});

	it('lists the runs of the workflow, each linking to its page', async () => {
		vi.mocked(fetchWorkflowRuns).mockResolvedValue([
			{ runId: 'r2', workflowId: 'content-production', teamId: 't1', teamName: 'Marketing', requestId: 'q2', decomposerSession: 'team-ella', startedAt: '2026-12-20T12:00:00.000Z', deadline: '2026-12-20T16:00:00.000Z', briefDelivered: true },
			{ runId: 'r1', workflowId: 'content-production', teamId: 't1', requestId: 'q1', decomposerSession: 'team-ella', startedAt: '2026-12-19T12:00:00.000Z', deadline: '2026-12-19T16:00:00.000Z', briefDelivered: true, closedAt: '2026-12-19T13:00:00.000Z' },
		]);
		renderPage();
		const open = await screen.findByTestId('workflow-run-row-r2');
		expect(within(open).getByText('Open')).toBeTruthy();
		expect(within(open).getByText('Marketing')).toBeTruthy();
		expect(within(open).getByRole('link').getAttribute('href')).toBe('/marketplace/workflows/content-production/runs/r2');
		expect(within(screen.getByTestId('workflow-run-row-r1')).getByText('Closed')).toBeTruthy();
		expect(fetchWorkflowRuns).toHaveBeenCalledWith('content-production');
	});

	it('shows no Runs section when there are none', async () => {
		renderPage();
		await screen.findByTestId('workflow-steps');
		expect(screen.queryByTestId('workflow-runs')).toBeNull();
	});

	it('shows who does what, the steps, and the rules split by who keeps them', async () => {
		renderPage();
		expect(await screen.findByRole('heading', { name: 'Content production with a judge' })).toBeTruthy();
		expect(within(screen.getByTestId('workflow-agent-planner')).getByText('Breaks the job down')).toBeTruthy();
		expect(within(screen.getByTestId('workflow-agent-judge')).getByText('Accepts the work')).toBeTruthy();
		expect(within(screen.getByTestId('workflow-agent-judge')).getByText('Needs: skill content-judge, strong model')).toBeTruthy();
		expect(within(screen.getByTestId('workflow-agent-writer')).getByText('Needs nothing extra')).toBeTruthy();
		expect(within(screen.getByTestId('workflow-step-write')).getByText('writer, once for each of assignments')).toBeTruthy();
		expect(within(screen.getByTestId('workflow-step-judge')).getByText('Then it waits for your yes.')).toBeTruthy();
		expect(within(screen.getByTestId('workflow-rules-crewly')).getByText('A run starts only when every position has a member.')).toBeTruthy();
		const told = screen.getByTestId('workflow-rules-agents');
		expect(within(told).getByText('Below 80: goes back to the writer, up to 3 times.')).toBeTruthy();
		expect(within(told).getByText(/Crewly does not check them yet/)).toBeTruthy();
	});

	it('shows what a team is missing and offers no Run button', async () => {
		vi.mocked(fetchWorkflowFit).mockResolvedValue(fit(false));
		renderPage();
		fireEvent.change(await screen.findByLabelText('Team'), { target: { value: 't1' } });
		expect(await screen.findByText('Marketing is not ready yet')).toBeTruthy();
		expect(within(screen.getByTestId('workflow-fit-judge')).getByText(/Missing: skill "content-judge"/)).toBeTruthy();
		expect(screen.queryByTestId('workflow-run-button')).toBeNull();
		expect(fetchWorkflowFit).toHaveBeenCalledWith('content-production', 't1');
	});

	it('installs a library skill on a tap, then checks the team again', async () => {
		const lacking = fit(false);
		lacking.agents[lacking.agents.length - 1].skills = [{ id: 'content-judge', state: 'installable', where: 'library', version: '1.2' }];
		vi.mocked(fetchWorkflowFit).mockResolvedValueOnce(lacking).mockResolvedValueOnce(fit(true));
		vi.mocked(installLibrarySkill).mockResolvedValue(undefined);
		renderPage();
		fireEvent.change(await screen.findByLabelText('Team'), { target: { value: 't1' } });
		fireEvent.click(await screen.findByTestId('workflow-install-skill-judge-content-judge'));
		expect(await screen.findByText('Marketing is ready for this workflow')).toBeTruthy();
		expect(installLibrarySkill).toHaveBeenCalledWith('content-judge');
		expect(fetchWorkflowFit).toHaveBeenCalledTimes(2);
		expect(screen.queryByTestId('workflow-install-skill-judge-content-judge')).toBeNull();
	});

	it('offers no install for a skill that is not in the library, and shows a failed install', async () => {
		const priv = fit(false);
		priv.agents[priv.agents.length - 1].skills = [{ id: 'content-judge', state: 'missing', privatePlaces: ['/work/skills/content-judge'] }];
		vi.mocked(fetchWorkflowFit).mockResolvedValueOnce(priv);
		renderPage();
		fireEvent.change(await screen.findByLabelText('Team'), { target: { value: 't1' } });
		await screen.findByText('Marketing is not ready yet');
		expect(screen.queryByText('Install content-judge')).toBeNull();

		const lacking = fit(false);
		lacking.agents[lacking.agents.length - 1].skills = [{ id: 'content-judge', state: 'installable' }];
		vi.mocked(fetchWorkflowFit).mockResolvedValue(lacking);
		vi.mocked(installLibrarySkill).mockRejectedValue(new Error('Only the owner can install this skill'));
		fireEvent.change(screen.getByLabelText('Team'), { target: { value: '' } });
		fireEvent.change(screen.getByLabelText('Team'), { target: { value: 't1' } });
		fireEvent.click(await screen.findByText('Install content-judge'));
		expect(within(await screen.findByTestId('workflow-install-error')).getByText('Only the owner can install this skill')).toBeTruthy();
		expect(screen.getByText('Marketing is not ready yet')).toBeTruthy();
	});

	it('runs on a ready team once the required inputs are filled in', async () => {
		vi.mocked(fetchWorkflowFit).mockResolvedValue(fit(true));
		vi.mocked(startWorkflowRun).mockResolvedValue({
			fit: fit(true),
			run: { runId: 'r1', workflowId: 'content-production', teamId: 't1', requestId: 'req-1', decomposerSession: 'team-ella', startedAt: '2026-12-20T12:00:00.000Z', deadline: '2026-12-20T16:00:00.000Z', briefDelivered: true },
		});
		renderPage();
		fireEvent.change(await screen.findByLabelText('Team'), { target: { value: 't1' } });
		const button = (await screen.findByTestId('workflow-run-button')) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		expect(screen.getByText('Fill in: Topic card, Platform and format')).toBeTruthy();
		fireEvent.change(screen.getByLabelText('Topic card'), { target: { value: 'Why small teams ship faster' } });
		fireEvent.change(screen.getByLabelText('Platform and format'), { target: { value: 'x-short-post' } });
		expect(button.disabled).toBe(false);
		fireEvent.click(button);
		await waitFor(() => expect(startWorkflowRun).toHaveBeenCalledWith('content-production', 't1', { topic: 'Why small teams ship faster', platform: 'x-short-post' }));
		const started = await screen.findByTestId('workflow-run-started');
		expect(within(started).getByText(/The brief went to team-ella/)).toBeTruthy();
		expect(within(started).getByRole('link', { name: 'Watch the run' }).getAttribute('href')).toBe('/marketplace/workflows/content-production/runs/r1');
		expect(screen.queryByTestId('workflow-run-button')).toBeNull();
	});

	it('shows the server\'s reason and the fit when a run is refused', async () => {
		vi.mocked(fetchWorkflowFit).mockResolvedValue(fit(true));
		vi.mocked(startWorkflowRun).mockRejectedValue(new WorkflowsApiError('The team "Marketing" is not ready for this workflow', 409, { fit: fit(false) }));
		renderPage();
		fireEvent.change(await screen.findByLabelText('Team'), { target: { value: 't1' } });
		fireEvent.change(await screen.findByLabelText('Topic card'), { target: { value: 'T' } });
		fireEvent.change(screen.getByLabelText('Platform and format'), { target: { value: 'x-short-post' } });
		fireEvent.click(screen.getByTestId('workflow-run-button'));
		expect(await screen.findByText('The team "Marketing" is not ready for this workflow')).toBeTruthy();
		expect(screen.getByText('Marketing is not ready yet')).toBeTruthy();
	});

	it('shows the problems of a file that is not valid, and nothing to run', async () => {
		vi.mocked(fetchWorkflow).mockResolvedValue(
			workflow({
				valid: false,
				errorCount: 1,
				definition: null,
				rules: [],
				validation: { valid: false, errors: [{ field: 'stop', message: 'is required: a workflow without a stop rule cannot be installed' }], warnings: [], examined: { agents: 3, steps: 3, tiers: 3, skills: 2, humanGates: 1 } },
			}),
		);
		renderPage();
		const alert = await screen.findByTestId('workflow-invalid');
		expect(within(alert).getByText(/a workflow without a stop rule cannot be installed/)).toBeTruthy();
		expect(screen.queryByTestId('workflow-run')).toBeNull();
		expect(screen.queryByTestId('workflow-agents')).toBeNull();
	});

	it('says so when the workflow is not on this machine', async () => {
		vi.mocked(fetchWorkflow).mockRejectedValue(new WorkflowsApiError('There is no workflow "content-production"', 404));
		renderPage();
		expect(await screen.findByText('This workflow is not on this machine')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
	});
});

describe('WorkflowList', () => {
	beforeEach(() => vi.clearAllMocks());

	it('lists workflows with a link, and marks a file with problems', async () => {
		const full = workflow();
		const summary: WorkflowSummary = { id: full.id, source: full.source, valid: full.valid, errorCount: full.errorCount, name: full.name, description: full.description, version: full.version, category: full.category, tags: full.tags, agents: full.agents, stepCount: full.stepCount };
		vi.mocked(fetchWorkflows).mockResolvedValue([summary, { ...summary, id: 'broken', name: 'broken', valid: false, errorCount: 2, source: 'local', agents: [], stepCount: 0, version: '', description: '' }]);
		render(
			<MemoryRouter>
				<WorkflowList />
			</MemoryRouter>,
		);
		const row = await screen.findByTestId('workflow-row-content-production');
		expect(row.getAttribute('href')).toBe('/marketplace/workflows/content-production');
		expect(within(row).getByText('Built in · v1.0.0 · 1 team-leader · 2 content-strategist · 3 steps')).toBeTruthy();
		expect(within(screen.getByTestId('workflow-row-broken')).getByText('File has 2 problems')).toBeTruthy();
	});

	it('explains what a workflow is when there are none', async () => {
		vi.mocked(fetchWorkflows).mockResolvedValue([]);
		render(
			<MemoryRouter>
				<WorkflowList />
			</MemoryRouter>,
		);
		expect(await screen.findByText('No workflows yet')).toBeTruthy();
	});

	it('shows the error when the list cannot be loaded', async () => {
		vi.mocked(fetchWorkflows).mockRejectedValue(new Error('backend is down'));
		render(
			<MemoryRouter>
				<WorkflowList />
			</MemoryRouter>,
		);
		expect(await screen.findByText('backend is down')).toBeTruthy();
	});
});

describe('workflow helpers', () => {
	it('names where a workflow comes from', () => {
		expect(workflowSourceLabel({ source: 'builtin' })).toBe('Built in');
		expect(workflowSourceLabel({ source: 'local' })).toBe('On this machine');
		expect(workflowSourceLabel({ source: 'project', projectPath: '/work/marketing' })).toBe('Private to a project');
		expect(workflowSourceLabel({ source: 'plugin', pluginId: 'video-studio' })).toBe('From the video-studio plugin');
	});

	it('counts a role once when several positions share its members', () => {
		expect(workflowRolesLine(AGENTS)).toBe('1 team-leader · 2 content-strategist');
	});

	it('lists what a position needs', () => {
		expect(needsOf({ id: 'a', role: 'r', needs: { skills: ['s1'], connectors: ['slack'], tools: [{ name: 'ffmpeg' }], model: { tier: 'fast' }, runtime: 'codex-cli' } })).toEqual([
			'skill s1',
			'slack connection',
			'ffmpeg tool',
			'fast model',
			'codex-cli runtime',
		]);
		expect(needsOf({ id: 'a', role: 'r', needs: { runtime: 'any' } })).toEqual([]);
		expect(needsOf({ id: 'a', role: 'r', needs: { skills: ['mine', { id: 'theirs', minVersion: '2.0' }, 'other'] } }, ['mine', 'theirs'])).toEqual([
			'skill mine (comes with this workflow)',
			'skill theirs 2.0 or newer (comes with this workflow)',
			'skill other',
		]);
		expect(needsOf({ id: 'a', role: 'r', needs: { skills: [{ id: 's1', minVersion: '1.1' }, { id: 's2' }] } })).toEqual(['skill s1 1.1 or newer', 'skill s2']);
	});
});
