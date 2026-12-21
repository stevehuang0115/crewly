/**
 * Tests for the workflow run page.
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { WorkflowRun, WORKFLOW_RUN_REFRESH_MS, formatSpan, isRunOpen, runListState } from './WorkflowRun';
import type { WorkflowRunView } from '../services/workflows.service';

vi.mock('../services/workflows.service', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../services/workflows.service')>();
	return { ...actual, fetchWorkflowRun: vi.fn() };
});
import { fetchWorkflowRun, WorkflowsApiError } from '../services/workflows.service';

function view(over: Partial<WorkflowRunView> = {}): WorkflowRunView {
	return {
		run: {
			runId: 'r1',
			workflowId: 'content-production',
			workflowName: 'Content production with a judge',
			teamId: 't1',
			teamName: 'Marketing',
			requestId: 'req-1',
			decomposerSession: 'team-ella',
			startedAt: '2026-12-20T12:00:00.000Z',
			deadline: '2026-12-20T16:00:00.000Z',
			briefDelivered: true,
		},
		state: 'running',
		request: { id: 'req-1', title: 'Content production with a judge: small teams', status: 'running' },
		steps: [
			{ id: 'plan', agent: 'planner', does: 'Split the topic card.', state: 'done', inferred: true, tasks: [] },
			{
				id: 'write',
				agent: 'writer',
				does: 'Write the draft.',
				state: 'working',
				tasks: [
					{ id: 't1', title: '[write] Draft A', member: 'Luna', session: 'team-luna', state: 'handed-in', status: 'done_by_worker', createdAt: '2026-12-20T12:05:00.000Z', startedAt: '2026-12-20T12:06:00.000Z', endedAt: '2026-12-20T12:31:00.000Z' },
					{ id: 't2', title: '[write] Draft B', session: 'team-dana', state: 'stuck', status: 'blocked', createdAt: '2026-12-20T12:05:30.000Z', reason: 'Waiting on the source link' },
				],
			},
			{ id: 'judge', agent: 'judge', does: 'Score the draft.', state: 'not-started', ownerGate: true, tasks: [] },
		],
		otherTasks: [{ id: 't9', title: 'Look up last month numbers', member: 'Lyra', state: 'working', status: 'running', createdAt: '2026-12-20T12:10:00.000Z' }],
		lastActivityAt: '2026-12-20T12:31:00.000Z',
		...over,
	};
}

function renderPage() {
	return render(
		<MemoryRouter initialEntries={['/marketplace/workflows/content-production/runs/r1']}>
			<Routes>
				<Route path="/marketplace/workflows/:id/runs/:runId" element={<WorkflowRun />} />
			</Routes>
		</MemoryRouter>,
	);
}

describe('WorkflowRun', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('shows the run state, each step with its tasks, and tasks that name no step', async () => {
		vi.mocked(fetchWorkflowRun).mockResolvedValue(view());
		renderPage();
		expect(await screen.findByRole('heading', { name: 'Content production with a judge: small teams' })).toBeTruthy();
		const summary = screen.getByTestId('workflow-run-summary');
		expect(within(summary).getByText('Running')).toBeTruthy();
		expect(within(summary).getByRole('link', { name: 'Open the request' }).getAttribute('href')).toBe('/tickets/requests/req-1');

		const plan = screen.getByTestId('workflow-run-step-plan');
		expect(within(plan).getByText('Done')).toBeTruthy();
		expect(within(plan).getByText(/No task was recorded for this step/)).toBeTruthy();

		const write = screen.getByTestId('workflow-run-step-write');
		expect(within(write).getByText('In progress')).toBeTruthy();
		const handedIn = within(write).getByTestId('workflow-run-task-t1');
		expect(within(handedIn).getByText('Luna')).toBeTruthy();
		expect(within(handedIn).getByText('Handed in, not yet accepted')).toBeTruthy();
		expect(within(handedIn).getByText(/took 25 min/)).toBeTruthy();
		const stuck = within(write).getByTestId('workflow-run-task-t2');
		expect(within(stuck).getByText('team-dana')).toBeTruthy();
		expect(within(stuck).getByText('Waiting on the source link')).toBeTruthy();

		const judge = screen.getByTestId('workflow-run-step-judge');
		expect(within(judge).getByText('Not started')).toBeTruthy();
		expect(within(judge).getByText('No task has been handed out for this step yet.')).toBeTruthy();
		expect(within(judge).getByText('After this step the run waits for your yes.')).toBeTruthy();

		expect(within(screen.getByTestId('workflow-run-other')).getByText('Look up last month numbers')).toBeTruthy();
		expect(screen.queryByTestId('workflow-run-empty')).toBeNull();
		expect(fetchWorkflowRun).toHaveBeenCalledWith('r1');
	});

	it('says nothing was handed out yet, and that the brief did not arrive', async () => {
		const empty = view({ otherTasks: [] });
		empty.steps.forEach((s) => {
			s.tasks = [];
			s.state = 'not-started';
			delete s.inferred;
		});
		empty.run.briefDelivered = false;
		vi.mocked(fetchWorkflowRun).mockResolvedValue(empty);
		renderPage();
		expect((await screen.findByTestId('workflow-run-empty')).textContent).toContain('Nothing has been handed out yet.');
		expect(screen.getByText('The brief was not delivered when the run started')).toBeTruthy();
	});

	it('reads an open run again after a while, and stops once it is done', async () => {
		vi.useFakeTimers();
		vi.mocked(fetchWorkflowRun).mockResolvedValueOnce(view()).mockResolvedValue(view({ state: 'done' }));
		renderPage();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		expect(fetchWorkflowRun).toHaveBeenCalledTimes(1);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(WORKFLOW_RUN_REFRESH_MS);
		});
		expect(fetchWorkflowRun).toHaveBeenCalledTimes(2);
		expect(within(screen.getByTestId('workflow-run-summary')).getByText('Done')).toBeTruthy();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(WORKFLOW_RUN_REFRESH_MS * 3);
		});
		expect(fetchWorkflowRun).toHaveBeenCalledTimes(2);
	});

	it('keeps the last view and says so when a refresh fails', async () => {
		vi.useFakeTimers();
		vi.mocked(fetchWorkflowRun).mockResolvedValueOnce(view()).mockRejectedValue(new Error('Request failed (500)'));
		renderPage();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(0);
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(WORKFLOW_RUN_REFRESH_MS);
		});
		expect(screen.getByText('Could not refresh: Request failed (500)')).toBeTruthy();
		expect(screen.getByTestId('workflow-run-step-write')).toBeTruthy();
	});

	it('says so when the run is not on this machine', async () => {
		vi.mocked(fetchWorkflowRun).mockRejectedValue(new WorkflowsApiError('There is no run "r1"', 404));
		renderPage();
		expect(await screen.findByText('This run is not on this machine')).toBeTruthy();
		expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
	});
});

describe('run helpers', () => {
	it('keeps asking for every state but done and cancelled', () => {
		expect(['running', 'waiting-owner', 'stuck', 'time-up', 'unknown', 'done', 'cancelled'].map((s) => isRunOpen(s as never))).toEqual([true, true, true, true, true, false, false]);
	});
	it('names a run in the list from what the list knows', () => {
		expect(runListState({}).label).toBe('Open');
		expect(runListState({ timeUpSentAt: 'x' }).label).toBe('Time is up');
		expect(runListState({ timeUpSentAt: 'x', closedAt: 'y' }).label).toBe('Closed');
	});
	it('writes a length of time in words', () => {
		expect(formatSpan('2026-12-20T12:00:00Z', '2026-12-20T12:00:20Z')).toBe('under a minute');
		expect(formatSpan('2026-12-20T12:00:00Z', '2026-12-20T12:25:00Z')).toBe('25 min');
		expect(formatSpan('2026-12-20T12:00:00Z', '2026-12-20T14:00:00Z')).toBe('2 h');
		expect(formatSpan('2026-12-20T12:00:00Z', '2026-12-20T14:05:00Z')).toBe('2 h 5 min');
	});
});
