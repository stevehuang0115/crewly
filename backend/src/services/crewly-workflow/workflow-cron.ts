/**
 * Lets a schedule start a workflow by itself (no agent reads a prompt and
 * runs a command). The schedule names the workflow and the values of its
 * inputs; the team is the schedule's team.
 *
 * A slot is passed over, quietly, while the run the schedule started before
 * is still going. Anything else that keeps the run from starting is told to
 * the owner once per slot, because nobody is at the keyboard to see it.
 */

import type { CronTask } from '../../types/cron-task.types.js';
import type { WorkflowCronOutcome, WorkflowCronStarter } from '../workflow/cron-task.service.js';
import type { LoadedWorkflow } from './workflow.types.js';
import { WorkflowRunError, type WorkflowRun, type WorkflowRunService } from './workflow-run.service.js';

/** Reasons kept on the schedule as `lastSkipReason`. */
export const WORKFLOW_CRON_SKIP = {
  STILL_RUNNING: 'workflow_still_running',
  NOT_FOUND: 'workflow_not_found',
  NOT_VALID: 'workflow_not_valid',
  TEAM_NOT_FOUND: 'workflow_team_not_found',
  NOT_READY: 'workflow_team_not_ready',
  BAD_INPUT: 'workflow_bad_input',
  FAILED: 'workflow_start_failed',
} as const;

/** What the starter needs from the machine. */
export interface WorkflowCronDeps {
  runs: Pick<WorkflowRunService, 'start' | 'listRuns'>;
  get(id: string): Promise<LoadedWorkflow | undefined>;
  /** Tells the owner; failures of the notice itself are ignored. */
  notify(notice: { title: string; message: string; urgent: boolean }): Promise<unknown>;
  now?: () => Date;
}

/**
 * Whether a run still counts as going: not closed and its time not over.
 * A run left open past its deadline does not hold the schedule back for ever.
 *
 * @param run - The run
 * @param now - The current time
 * @returns True while the run is going
 */
export function runStillGoing(run: WorkflowRun, now: Date): boolean {
  if (run.closedAt) return false;
  const deadline = Date.parse(run.deadline);
  return Number.isNaN(deadline) || deadline > now.getTime();
}

/**
 * Builds what a workflow schedule calls when its time comes.
 *
 * @param deps - Run service, workflow lookup and the owner notice
 * @returns The starter for CronTaskService.setWorkflowStarter
 */
export function createWorkflowCronStarter(deps: WorkflowCronDeps): WorkflowCronStarter {
  const tell = async (task: CronTask, reason: string, detail: string): Promise<WorkflowCronOutcome> => {
    await deps
      .notify({
        title: 'A scheduled workflow did not start',
        message: `Schedule ${task.id} could not start the workflow "${task.workflow?.id}" for team ${task.targetTeamId}: ${detail}`,
        urgent: false,
      })
      .catch(() => null);
    return { started: false, reason };
  };

  return async (task) => {
    const wanted = task.workflow;
    if (!wanted) return { started: false, reason: WORKFLOW_CRON_SKIP.NOT_FOUND };
    const now = (deps.now ?? (() => new Date()))();

    const going = (await deps.runs.listRuns()).find(
      (run) => run.workflowId === wanted.id && run.teamId === task.targetTeamId && runStillGoing(run, now),
    );
    if (going) return { started: false, reason: WORKFLOW_CRON_SKIP.STILL_RUNNING };

    const workflow = await deps.get(wanted.id);
    if (!workflow) return tell(task, WORKFLOW_CRON_SKIP.NOT_FOUND, 'this machine has no such workflow.');
    if (!workflow.definition) return tell(task, WORKFLOW_CRON_SKIP.NOT_VALID, 'the workflow file is not valid.');

    try {
      const { run } = await deps.runs.start(workflow.definition, task.targetTeamId, wanted.inputs ?? {}, workflow.bundledSkills);
      return { started: true, runId: run.runId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof WorkflowRunError) {
        const reason =
          error.code === 'team-not-found' ? WORKFLOW_CRON_SKIP.TEAM_NOT_FOUND
          : error.code === 'not-ready' ? WORKFLOW_CRON_SKIP.NOT_READY
          : error.code === 'bad-input' ? WORKFLOW_CRON_SKIP.BAD_INPUT
          : WORKFLOW_CRON_SKIP.FAILED;
        return tell(task, reason, `${message}.`);
      }
      return tell(task, WORKFLOW_CRON_SKIP.FAILED, `${message}.`);
    }
  };
}
