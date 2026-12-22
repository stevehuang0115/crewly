/**
 * Tests for the cron task pause / resume handlers and their routes.
 *
 * @module controllers/system/cron-task.controller.test
 */

import type { Request, Response, Router } from 'express';
import { pauseCronTask, resumeCronTask } from './cron-task.controller.js';
import { registerCronTaskRoutes } from '../../routes/modules/cron-task.routes.js';
import { CronTaskService } from '../../services/workflow/cron-task.service.js';

jest.mock('../../services/workflow/cron-task.service.js', () => ({
	CronTaskService: { getInstance: jest.fn() },
}));

const update = jest.fn();

/**
 * A response double that records status and body.
 *
 * @returns The double
 */
function mockRes(): Response & { statusCode: number; body: unknown } {
	const res = { statusCode: 200, body: undefined as unknown } as Response & { statusCode: number; body: unknown };
	res.status = jest.fn((code: number) => {
		res.statusCode = code;
		return res;
	}) as unknown as Response['status'];
	res.json = jest.fn((body: unknown) => {
		res.body = body;
		return res;
	}) as unknown as Response['json'];
	return res;
}

/**
 * A request for one cron task.
 *
 * @param body - Body the caller sent
 * @returns The request
 */
function mockReq(body: unknown = {}): Request {
	return { params: { id: 'cron-9e518855' }, body } as unknown as Request;
}

describe('cron task pause / resume', () => {
	beforeEach(() => {
		update.mockReset();
		(CronTaskService.getInstance as jest.Mock).mockReturnValue({ update });
	});

	it('pause turns the task off and returns it', async () => {
		update.mockResolvedValue({ id: 'cron-9e518855', enabled: false });
		const res = mockRes();
		await pauseCronTask(mockReq(), res);
		expect(update).toHaveBeenCalledWith('cron-9e518855', { enabled: false });
		expect(res.statusCode).toBe(200);
		expect(res.body).toEqual({ success: true, data: { id: 'cron-9e518855', enabled: false } });
	});

	it('resume turns the task on and returns it', async () => {
		update.mockResolvedValue({ id: 'cron-9e518855', enabled: true });
		const res = mockRes();
		await resumeCronTask(mockReq(), res);
		expect(update).toHaveBeenCalledWith('cron-9e518855', { enabled: true });
		expect(res.body).toEqual({ success: true, data: { id: 'cron-9e518855', enabled: true } });
	});

	it('changes nothing but the enabled flag, whatever the body says', async () => {
		update.mockResolvedValue({ id: 'cron-9e518855', enabled: false });
		const body = {
			enabled: true,
			taskDescription: 'do something else',
			cronExpression: '* * * * *',
			timezone: 'UTC',
			workflowInputs: { a: 'b' },
			targetAgent: 'someone-else',
		};
		await pauseCronTask(mockReq(body), mockRes());
		expect(update).toHaveBeenCalledTimes(1);
		expect(update).toHaveBeenCalledWith('cron-9e518855', { enabled: false });

		await resumeCronTask(mockReq({ ...body, enabled: false }), mockRes());
		expect(update).toHaveBeenLastCalledWith('cron-9e518855', { enabled: true });
	});

	it('answers 404 for a task that does not exist', async () => {
		update.mockResolvedValue(null);
		const res = mockRes();
		await pauseCronTask(mockReq(), res);
		expect(res.statusCode).toBe(404);
		expect(res.body).toEqual({ success: false, error: 'Cron task cron-9e518855 not found' });
	});

	it('answers 500 when the store fails', async () => {
		update.mockRejectedValue(new Error('disk full'));
		const res = mockRes();
		await resumeCronTask(mockReq(), res);
		expect(res.statusCode).toBe(500);
		expect(res.body).toEqual({ success: false, error: 'disk full' });
	});

	it('are registered as POST /cron-tasks/:id/pause and /resume', () => {
		const post = jest.fn();
		const router = { post, get: jest.fn(), patch: jest.fn(), delete: jest.fn() } as unknown as Router;
		registerCronTaskRoutes(router);
		expect(post).toHaveBeenCalledWith('/cron-tasks/:id/pause', pauseCronTask);
		expect(post).toHaveBeenCalledWith('/cron-tasks/:id/resume', resumeCronTask);
	});
});
