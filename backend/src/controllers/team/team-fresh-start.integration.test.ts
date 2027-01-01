/**
 * Stop, then start with `freshSession: true`, through the real HTTP routes with
 * real session persistence and a real last-conversations file (CREW-2232).
 * Only the PTY launch itself is replaced: it runs the real conversation plan.
 *
 * @module controllers/team/team-fresh-start.integration.test
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import express from 'express';
import request from 'supertest';
import { createTeamRouter } from './team.routes.js';
import { AgentRegistrationService } from '../../services/agent/agent-registration.service.js';
import { getSessionStatePersistence, resetSessionStatePersistence } from '../../services/session/index.js';
import { claudeTranscriptPath } from '../../services/agent/runtime-session-recovery.js';
import { RUNTIME_TYPES } from '../../constants.js';

// A temp user home, so the transcript below is the one the launch finds and
// nothing of the real home is read. (os.homedir() ignores jest's process.env.)
// var: imports call homedir() before a let would be initialised.
var mockUserHome: string | undefined;
jest.mock('os', () => {
	const actual = jest.requireActual('os');
	return { ...actual, homedir: () => mockUserHome || actual.homedir() };
});

describe('freshSession after a stop, through the start route (CREW-2232)', () => {
	const NAME = 'fresh-ella-member-1';
	const OLD = '2e5e8041-9bf1-47d2-80f0-88459b63088c';
	let home: string;
	let previousHome: string | undefined;

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-start-'));
		previousHome = process.env['CREWLY_HOME'];
		process.env['CREWLY_HOME'] = home;
		mockUserHome = home;
		resetSessionStatePersistence();
	});
	afterEach(() => {
		mockUserHome = '';
		if (previousHome === undefined) delete process.env['CREWLY_HOME'];
		else process.env['CREWLY_HOME'] = previousHome;
		resetSessionStatePersistence();
		fs.rmSync(home, { recursive: true, force: true });
	});

	it('launches a new conversation and drops the remembered id', async () => {
		const persistence = getSessionStatePersistence();
		const lastFile = persistence.lastConversationsFile();
		expect(lastFile.startsWith(home)).toBe(true);
		persistence.registerSession(NAME, { cwd: home, command: 'zsh', args: [] }, RUNTIME_TYPES.CLAUDE_CODE, 'developer');
		persistence.updateSessionId(NAME, OLD);
		// The agent's own conversation, on disk: without freshSession it resumes.
		const transcript = claudeTranscriptPath({ sessionId: OLD, cwd: home });
		expect(transcript.startsWith(home)).toBe(true);
		fs.mkdirSync(path.dirname(transcript), { recursive: true });
		fs.writeFileSync(transcript, JSON.stringify({ type: 'agent-setting', agentSetting: NAME }));

		const team = {
			id: 't1',
			name: 'Fresh',
			projectIds: [],
			members: [{ id: 'member-1', name: 'Ella', sessionName: NAME, role: 'developer', runtimeType: 'claude-code', agentStatus: 'active', workingStatus: 'idle', systemPrompt: '' },
				// An awake colleague: an agent may not cold-start a dormant team.
				{ id: 'member-2', name: 'Lead', sessionName: 'crewly-fresh-lead-member-2', role: 'team-leader', runtimeType: 'claude-code', agentStatus: 'active', workingStatus: 'idle', systemPrompt: '' }],
		};
		const storage = {
			getTeams: async () => [team],
			saveTeam: async () => undefined,
			updateTeam: async () => undefined,
			updateAgentStatus: async () => undefined,
			updateMemberStatus: async () => undefined,
			getProjects: async () => [],
		};
		const service = new AgentRegistrationService({}, home, storage as never);
		const plans: Array<{ resumeSessionId: string | null }> = [];
		const internals = service as unknown as {
			_createAgentSessionImpl: (config: { sessionName: string }) => Promise<unknown>;
			planSessionRecovery: (name: string, runtime: string, flags: string[], cwd: string) => Promise<{ resumeSessionId: string | null }>;
		};
		const launched: string[] = [];
		internals._createAgentSessionImpl = async (config) => {
			launched.push(config.sessionName);
			plans.push(await internals.planSessionRecovery(config.sessionName, RUNTIME_TYPES.CLAUDE_CODE, [], home));
			return { success: true, sessionName: config.sessionName };
		};
		service.terminateAgentSession = async (name: string) => {
			persistence.unregisterSession(name);
			return { success: true };
		};
		const app = express();
		app.use(express.json());
		app.use('/api/teams', createTeamRouter({ storageService: storage, agentRegistrationService: service } as never));

		await request(app).post('/api/teams/t1/members/member-1/stop').expect(200);
		expect(JSON.parse(fs.readFileSync(lastFile, 'utf-8'))[NAME].sessionId).toBe(OLD);

		await request(app)
			.post('/api/teams/t1/members/member-1/start')
			.set('X-Agent-Session', 'crewly-orc')
			.send({ freshSession: true });

		expect(plans).toHaveLength(1);
		expect(launched).toEqual([NAME]);
		expect(plans[0].resumeSessionId).toBeNull();
		expect(fs.readFileSync(lastFile, 'utf-8')).not.toContain(OLD);
	});
});
