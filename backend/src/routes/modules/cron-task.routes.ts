import { Router } from 'express';
import * as cronTaskHandlers from '../../controllers/system/cron-task.controller.js';

export function registerCronTaskRoutes(router: Router): void {
	router.post('/cron-tasks', cronTaskHandlers.createCronTask);
	router.get('/cron-tasks', cronTaskHandlers.listCronTasks);
	router.patch('/cron-tasks/:id', cronTaskHandlers.updateCronTask);
	// Pause / resume only flip `enabled`: these two, not the PATCH, are what
	// the Cloud relay carries (mobile-api-relay.service.ts).
	router.post('/cron-tasks/:id/pause', cronTaskHandlers.pauseCronTask);
	router.post('/cron-tasks/:id/resume', cronTaskHandlers.resumeCronTask);
	router.delete('/cron-tasks/:id', cronTaskHandlers.deleteCronTask);
}
