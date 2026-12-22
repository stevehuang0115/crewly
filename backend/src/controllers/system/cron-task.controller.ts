/**
 * Cron Task API Controller
 *
 * Handlers for cron task CRUD operations.
 * All responses follow standard ApiResponse format: { success, data?, error? }
 *
 * @module controllers/system/cron-task.controller
 */

import type { Request, Response } from 'express';
import { CronTaskService } from '../../services/workflow/cron-task.service.js';
import type { CronTaskWorkflow } from '../../types/cron-task.types.js';

/**
 * Reads the `workflow` field of a create request.
 *
 * @param raw - The field as sent
 * @returns The workflow, undefined when the field is absent, 'bad' when it is not usable
 */
function readWorkflow(raw: unknown): CronTaskWorkflow | undefined | 'bad' {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== 'object' || Array.isArray(raw)) return 'bad';
	const { id, inputs } = raw as { id?: unknown; inputs?: unknown };
	if (typeof id !== 'string' || !id.trim()) return 'bad';
	const clean = readInputs(inputs);
	if (clean === 'bad') return 'bad';
	return { id: id.trim(), ...(clean ? { inputs: clean } : {}) };
}

/**
 * Reads input values by input id.
 *
 * @param raw - The values as sent
 * @returns The values, undefined when absent, 'bad' when one is not text
 */
function readInputs(raw: unknown): Record<string, string> | undefined | 'bad' {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== 'object' || Array.isArray(raw)) return 'bad';
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (typeof value !== 'string') return 'bad';
		out[key] = value;
	}
	return out;
}

/**
 * POST /api/cron-tasks — Create a new cron task.
 */
export async function createCronTask(req: Request, res: Response): Promise<void> {
	try {
		const { cronExpression, timezone, targetAgent, targetTeamId, taskDescription, createdBy } = req.body;
		const workflow = readWorkflow(req.body.workflow);
		if (workflow === 'bad') {
			res.status(400).json({ success: false, error: 'workflow must be { id, inputs? } with text values' });
			return;
		}

		// A workflow schedule starts the workflow itself, so it needs no agent and no prompt.
		if (!cronExpression || !targetTeamId || (!workflow && (!targetAgent || !taskDescription))) {
			res.status(400).json({
				success: false,
				error: workflow
					? 'Missing required fields: cronExpression, targetTeamId'
					: 'Missing required fields: cronExpression, targetAgent, targetTeamId, taskDescription',
			});
			return;
		}

		const task = await CronTaskService.getInstance().create({
			cronExpression,
			timezone,
			targetAgent,
			targetTeamId,
			taskDescription,
			createdBy: createdBy || 'user',
			...(workflow ? { workflow } : {}),
		});

		res.status(201).json({ success: true, data: task });
	} catch (error) {
		res.status(500).json({
			success: false,
			error: error instanceof Error ? error.message : 'Failed to create cron task',
		});
	}
}

/**
 * GET /api/cron-tasks — List cron tasks, optionally filtered.
 */
export async function listCronTasks(req: Request, res: Response): Promise<void> {
	try {
		const targetAgent = req.query.targetAgent as string | undefined;
		const enabled = req.query.enabled !== undefined
			? req.query.enabled === 'true'
			: undefined;

		const tasks = await CronTaskService.getInstance().list({ targetAgent, enabled });
		res.json({ success: true, data: tasks });
	} catch (error) {
		res.status(500).json({
			success: false,
			error: error instanceof Error ? error.message : 'Failed to list cron tasks',
		});
	}
}

/**
 * PATCH /api/cron-tasks/:id — Update a cron task.
 */
export async function updateCronTask(req: Request, res: Response): Promise<void> {
	try {
		const { id } = req.params;
		const { cronExpression, timezone, taskDescription, enabled } = req.body;
		const workflowInputs = readInputs(req.body.workflowInputs);
		if (workflowInputs === 'bad') {
			res.status(400).json({ success: false, error: 'workflowInputs must be text values by input id' });
			return;
		}

		const task = await CronTaskService.getInstance().update(id, {
			cronExpression,
			timezone,
			taskDescription,
			enabled,
			...(workflowInputs ? { workflowInputs } : {}),
		});

		if (!task) {
			res.status(404).json({ success: false, error: `Cron task ${id} not found` });
			return;
		}

		res.json({ success: true, data: task });
	} catch (error) {
		res.status(500).json({
			success: false,
			error: error instanceof Error ? error.message : 'Failed to update cron task',
		});
	}
}

/**
 * Turn one cron task on or off, and nothing else. The request body is never
 * read, so a caller that may only pause cannot also change a prompt or a
 * schedule on the way.
 *
 * @param enabled - The state to set
 * @returns The handler
 */
function setCronTaskEnabled(enabled: boolean) {
	return async (req: Request, res: Response): Promise<void> => {
		try {
			const { id } = req.params;
			const task = await CronTaskService.getInstance().update(id, { enabled });
			if (!task) {
				res.status(404).json({ success: false, error: `Cron task ${id} not found` });
				return;
			}
			res.json({ success: true, data: task });
		} catch (error) {
			res.status(500).json({
				success: false,
				error: error instanceof Error ? error.message : `Failed to ${enabled ? 'resume' : 'pause'} cron task`,
			});
		}
	};
}

/**
 * POST /api/cron-tasks/:id/pause — Stop a cron task from running (`enabled: false`). Idempotent.
 */
export const pauseCronTask = setCronTaskEnabled(false);

/**
 * POST /api/cron-tasks/:id/resume — Let a paused cron task run again (`enabled: true`). Idempotent.
 */
export const resumeCronTask = setCronTaskEnabled(true);

/**
 * GET /api/teams/:teamId/cron-tasks — List cron tasks for a specific team.
 */
export async function listTeamCronTasks(req: Request, res: Response): Promise<void> {
	try {
		const teamId = req.params.teamId || req.params.id;
		const targetAgent = req.query.targetAgent as string | undefined;
		const enabled = req.query.enabled !== undefined
			? req.query.enabled === 'true'
			: undefined;

		const tasks = await CronTaskService.getInstance().getByTeam(teamId, { targetAgent, enabled });
		res.json({ success: true, data: tasks });
	} catch (error) {
		res.status(500).json({
			success: false,
			error: error instanceof Error ? error.message : 'Failed to list team cron tasks',
		});
	}
}

/**
 * DELETE /api/cron-tasks/:id — Delete a cron task (user/orchestrator only).
 */
export async function deleteCronTask(req: Request, res: Response): Promise<void> {
	try {
		const { id } = req.params;
		const deleted = await CronTaskService.getInstance().delete(id);

		if (!deleted) {
			res.status(404).json({ success: false, error: `Cron task ${id} not found` });
			return;
		}

		res.json({ success: true, data: { id } });
	} catch (error) {
		res.status(500).json({
			success: false,
			error: error instanceof Error ? error.message : 'Failed to delete cron task',
		});
	}
}
