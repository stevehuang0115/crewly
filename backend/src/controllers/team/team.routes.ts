import { Router } from 'express';
import type { ApiContext } from '../types.js';
import { getTeamProfile, setTeamProfile } from './team-profile.controller.js';
import { listTeamCronTasks } from '../system/cron-task.controller.js';
import { cacheResponse, invalidateCache } from '../../middleware/cache.middleware.js';
import { REDIS_CONSTANTS } from '../../../../config/constants.js';
import {
  createTeam,
  getTeams,
  getTeam,
  updateTeam,
  startTeam,
  stopTeam,
  getTeamWorkload,
  deleteTeam,
  getTeamMemberSession,
  addTeamMember,
  updateTeamMember,
  deleteTeamMember,
  startTeamMember,
  stopTeamMember,
  reportMemberReady,
  registerMemberStatus,
  generateMemberContext,
  injectContextIntoSession,
  refreshMemberContext,
  getTeamActivityStatus,
  updateTeamMemberRuntime,
  archiveTeam,
  setTeamLeadHandler
} from './team.controller.js';
import { createStartMemberBySession } from './member-start-by-session.controller.js';
import { createOwnerControls } from './owner-controls.controller.js';
import { setTeamCharter } from './team-charter.controller.js';
import { exportTeam, importTeam } from './team-export.controller.js';
import { getTeamLeadShare, recordLeadSelfWork } from './team-lead-share.controller.js';
import { getTeamModelTiers, proposeTierChange, startTeamModelTierReview, updateTeamModelTiers } from './team-model-tiers.controller.js';
import { hidePausedTeamsFromAgents, pauseTeamHandler, resumeTeamHandler } from './team-pause.controller.js';
import { addTeamTempMember, getTeamTempMembers, removeTeamTempMember, requestTeamSeat } from './team-temp-members.controller.js';
import { membersInTwoTeamsHandler, moveTeamMemberHandler } from './team-member-move.controller.js';

/**
 * Creates team router with all team-related endpoints
 * @param context - API context with services
 * @returns Express router configured with team routes
 */
export function createTeamRouter(context: ApiContext): Router {
  const router = Router();

  // Cache keys for invalidation on mutations
  const teamsCacheKeys = [REDIS_CONSTANTS.KEYS.TEAMS_LIST];

  // Team CRUD operations
  router.post('/', invalidateCache(teamsCacheKeys), createTeam.bind(context));
  // Paused teams are hidden from agents (except the orc) — before the cache,
  // so a cached body is filtered per caller too (specs/2026-10-04-team-pause.md).
  router.get('/', hidePausedTeamsFromAgents, cacheResponse(REDIS_CONSTANTS.KEYS.TEAMS_LIST, REDIS_CONSTANTS.TTL.TEAMS_LIST), getTeams.bind(context));
  router.get('/members-in-two-teams', membersInTwoTeamsHandler.bind(context));
  router.get('/:id', getTeam.bind(context));
  router.put('/:id', invalidateCache(teamsCacheKeys), updateTeam.bind(context));
  router.patch('/:id', invalidateCache(teamsCacheKeys), updateTeam.bind(context));
  router.delete('/:id', invalidateCache(teamsCacheKeys), deleteTeam.bind(context));

  // Team lifecycle management
  router.post('/:id/start', invalidateCache(teamsCacheKeys), startTeam.bind(context));
  router.post('/:id/stop', invalidateCache(teamsCacheKeys), stopTeam.bind(context));
  router.post('/:id/archive', invalidateCache(teamsCacheKeys), archiveTeam.bind(context));
  // Temporary pause, owner only (specs/2026-10-04-team-pause.md)
  router.post('/:id/pause', invalidateCache(teamsCacheKeys), pauseTeamHandler.bind(context));
  router.post('/:id/resume', invalidateCache(teamsCacheKeys), resumeTeamHandler.bind(context));
  // Who leads the team (owner / orchestrator) — specs/2026-09-30-team-lead-rule.md
  router.post('/:id/lead', invalidateCache(teamsCacheKeys), setTeamLeadHandler.bind(context));
  // Name, description and the team above it, for the owner (the portal's team panel)
  router.get('/:id/profile', getTeamProfile.bind(context));
  router.post('/:id/profile', invalidateCache(teamsCacheKeys), setTeamProfile.bind(context));
  // What the team is responsible for, written by its lead (specs/2026-10-10-team-roster.md)
  router.put('/:id/charter', invalidateCache(teamsCacheKeys), setTeamCharter);
  router.get('/:id/workload', getTeamWorkload.bind(context));
  // Lead share of team tokens + "no member fits" records (crewly#1083)
  router.get('/:id/lead-share', getTeamLeadShare);
  router.post('/lead-self-work', recordLeadSelfWork);
  // Model tiers + "Optimize usage" (crewly#1173)
  router.get('/:id/model-tiers', getTeamModelTiers);
  router.put('/:id/model-tiers', invalidateCache(teamsCacheKeys), updateTeamModelTiers);
  router.post('/:id/model-tiers/review', startTeamModelTierReview);
  router.post('/model-tiers/proposals', proposeTierChange);
  // Temporary members + permanent seat requests, by the team's lead (specs/2026-11-26-temp-members-seat-requests.md)
  router.get('/:id/temp-members', getTeamTempMembers);
  router.post('/:id/temp-members', invalidateCache(teamsCacheKeys), addTeamTempMember);
  router.delete('/:id/temp-members/:member', invalidateCache(teamsCacheKeys), removeTeamTempMember);
  router.post('/:id/seat-requests', requestTeamSeat);

  // Team member management
  router.post('/:id/members', invalidateCache(teamsCacheKeys), addTeamMember.bind(context));
  router.post('/:id/members/:memberId/move', invalidateCache(teamsCacheKeys), moveTeamMemberHandler.bind(context));
  router.put('/:teamId/members/:memberId', invalidateCache(teamsCacheKeys), updateTeamMember.bind(context));
  router.patch('/:teamId/members/:memberId', invalidateCache(teamsCacheKeys), updateTeamMember.bind(context));
  router.delete('/:teamId/members/:memberId', invalidateCache(teamsCacheKeys), deleteTeamMember.bind(context));

  // Team member lifecycle
  // The owner starts a stopped agent by its session name (the portal, over the relay).
  router.post('/members/by-session/:sessionName/start', createStartMemberBySession().bind(context));
  // The owner stops one agent, and sets how much an agent or a team may do without asking (the portal, over the relay).
  const ownerControls = createOwnerControls();
  router.post('/members/by-session/:sessionName/stop', invalidateCache(teamsCacheKeys), ownerControls.stopMemberBySession.bind(context));
  router.post('/members/by-session/:sessionName/permission-level', invalidateCache(teamsCacheKeys), ownerControls.setMemberLevelBySession.bind(context));
  router.post('/members/by-session/:sessionName/name', invalidateCache(teamsCacheKeys), ownerControls.setMemberNameBySession.bind(context));
  router.post('/:id/permission-level', invalidateCache(teamsCacheKeys), ownerControls.setTeamLevel.bind(context));
  router.post('/:teamId/members/:memberId/start', startTeamMember.bind(context));
  router.post('/:teamId/members/:memberId/stop', stopTeamMember.bind(context));

  // Team member sessions and monitoring
  router.get('/:teamId/members/:memberId/session', getTeamMemberSession.bind(context));
  router.post('/members/ready', reportMemberReady.bind(context));
  router.post('/members/register', registerMemberStatus.bind(context));

  // Context management
  router.get('/:teamId/members/:memberId/context', generateMemberContext.bind(context));
  router.post('/:teamId/members/:memberId/context/inject', injectContextIntoSession.bind(context));
  router.post('/:teamId/members/:memberId/context/refresh', refreshMemberContext.bind(context));

  // Team-scoped cron tasks
  router.get('/:id/cron-tasks', listTeamCronTasks);

  // Team activity monitoring
  router.get('/activity-status', getTeamActivityStatus.bind(context));

  // Runtime management
  router.put('/:teamId/members/:memberId/runtime', updateTeamMemberRuntime.bind(context));

  // Team export/import
  router.get('/:teamId/export', exportTeam.bind(context));
  router.post('/import', importTeam.bind(context));

  return router;
}