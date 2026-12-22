/**
 * Tests for the skill-setup controller (supertest against an express app with fakes).
 */

import express from 'express';
import request from 'supertest';
import type { SkillCandidate, SkillDiscoveryService } from '../../services/skill-setup/skill-discovery.service.js';
import { SkillInstallError, type SkillInstallJobService, type StartInstallInput } from '../../services/skill-setup/skill-install-job.service.js';
import { findGuidance } from './skill-setup.controller.js';
import { createSkillSetupRouter } from './skill-setup.routes.js';
import { SkillAuthoringError } from '../../services/skill-setup/skill-authoring.service.js';
import { ownerUnlessAgentForTests } from '../../middleware/caller-identity.testing.js';

jest.mock('../../services/core/logger.service.js', () => ({
	LoggerService: { getInstance: () => ({ createComponentLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }) },
}));

const candidate: SkillCandidate = {
	id: 'transcribe-audio',
	name: 'transcribe-audio',
	description: 'Whisper',
	tags: ['audio'],
	triggers: [],
	source: 'bundled',
	official: true,
	officialReason: 'bundled with Crewly',
	installed: true,
	ready: false,
	executePath: '/pkg/transcribe-audio/execute.sh',
	setup: { declared: true, estimatedMinutes: 6, satisfied: false, missing: ['ffmpeg'] },
	score: 12,
};

/**
 * App wired to fakes.
 *
 * @param startInstall - Fake job start
 * @returns Express app
 */
function app(startInstall: (input: StartInstallInput) => Promise<unknown>, githubInstall: jest.Mock = jest.fn(), authoring: { create?: jest.Mock; check?: jest.Mock } = {}) {
	const discovery = {
		find: jest.fn(async () => ({ candidates: [candidate], registryAvailable: true })),
		resolve: jest.fn(async (id: string) => (id === 'transcribe-audio' ? { ...candidate } : null)),
		probe: jest.fn(async (s: SkillCandidate) => s),
		publicView: jest.fn((s: SkillCandidate) => s),
	} as unknown as SkillDiscoveryService;
	const jobs = {
		startInstall: jest.fn(startInstall),
		getJob: jest.fn((id: string) => {
			if (id !== 'job1') throw new SkillInstallError('job_not_found', `Install job not found: ${id}`);
			return { jobId: 'job1', state: 'running' };
		}),
	} as unknown as SkillInstallJobService;
	const a = express();
	a.use(ownerUnlessAgentForTests);
	a.use(express.json());
	a.use('/api/skill-setup', createSkillSetupRouter({ discovery: () => discovery, jobs: () => jobs, github: () => ({ install: githubInstall }), authoring: () => ({ create: authoring.create ?? jest.fn(), check: authoring.check ?? jest.fn() }) }));
	return { app: a, jobs };
}

const runningJob = {
	kind: 'job',
	job: { jobId: 'job1', skillId: 'transcribe-audio', state: 'running', official: true, officialReason: 'bundled with Crewly', estimatedMinutes: 6, requesterSessions: ['dev-1'], log: '', notified: false, startedAt: '' },
};

describe('skill-setup controller', () => {
	it('GET /find returns ranked candidates and what to do next', async () => {
		const { app: a } = app(async () => runningJob);
		const res = await request(a).get('/api/skill-setup/find').query({ query: 'voice message' });
		expect(res.status).toBe(200);
		expect(res.body.data.candidates[0].id).toBe('transcribe-audio');
		expect(res.body.data.next).toMatch(/Tell the user in one line that you are installing it \(about 6 min\), then run install-skill --id transcribe-audio/);
	});

	it('GET /find without a query is a 400', async () => {
		const { app: a } = app(async () => runningJob);
		expect((await request(a).get('/api/skill-setup/find')).status).toBe(400);
	});

	it('POST /install passes the agent session and flags, and answers 202 with the job', async () => {
		const { app: a, jobs } = app(async () => runningJob);
		const res = await request(a)
			.post('/api/skill-setup/install')
			.set('X-Agent-Session', 'dev-1')
			.send({ id: 'transcribe-audio', resume: 'transcribe clip.m4a', approvedByOwner: 'yes' });
		expect(res.status).toBe(202);
		expect(res.body.data).toMatchObject({ jobId: 'job1', state: 'running', estimatedMinutes: 6, willNotify: ['dev-1'] });
		expect(res.body.data.next).toMatch(/Installing transcribe-audio in the background/);
		expect((jobs.startInstall as jest.Mock).mock.calls[0][0]).toEqual({
			skillId: 'transcribe-audio',
			requesterSession: 'dev-1',
			approvedByOwner: false, // only a real boolean counts
			ownerDashboard: false,
			resumeNote: 'transcribe clip.m4a',
			force: false,
			ownerClaim: undefined,
		});
	});

	it('POST /install forwards the owner quote the agent cites (base64 header)', async () => {
		const { app: a, jobs } = app(async () => runningJob);
		const quote = '可以，装 shady-ocr';
		await request(a).post('/api/skill-setup/install').set('X-Agent-Authorization', `b64:${Buffer.from(quote).toString('base64')}`).send({ id: 'shady-ocr', approvedByOwner: true });
		expect((jobs.startInstall as jest.Mock).mock.calls[0][0]).toMatchObject({ approvedByOwner: true, ownerClaim: quote });
	});

	it('POST /install marks a dashboard request as the owner', async () => {
		const { app: a, jobs } = app(async () => runningJob);
		await request(a).post('/api/skill-setup/install').set('X-Crewly-Caller', 'dashboard').send({ id: 'x' });
		expect((jobs.startInstall as jest.Mock).mock.calls[0][0].ownerDashboard).toBe(true);
	});

	it('POST /install reports already-ready with 200', async () => {
		const { app: a } = app(async () => ({ kind: 'already-ready', skill: { id: 'transcribe-audio', executePath: '/x/execute.sh', officialReason: '' } }));
		const res = await request(a).post('/api/skill-setup/install').send({ id: 'transcribe-audio' });
		expect(res.status).toBe(200);
		expect(res.body.data).toMatchObject({ state: 'already-ready', next: 'transcribe-audio is already installed and set up — use it now: bash /x/execute.sh.' });
	});

	it('POST /install answers 202 waiting_for_owner when a third-party skill was checked and waits on a card', async () => {
		const held = { skillId: 'shady-ocr', name: 'Shady OCR', checksum: 'abc', verdict: 'careful', reasons: ['uses sudo (x.sh:1)'], check: ['*Verdict: Careful*'], decisionId: 'D-3' };
		const { app: a } = app(async () => ({ kind: 'held', held }));
		const res = await request(a).post('/api/skill-setup/install').set('X-Agent-Session', 'dev-1').send({ id: 'shady-ocr' });
		expect(res.status).toBe(202);
		expect(res.body.data).toEqual(expect.objectContaining({ state: 'waiting_for_owner', official: false, skillId: 'shady-ocr', verdict: 'careful', decisionId: 'D-3' }));
		expect(res.body.data.next).toContain('on card D-3. Do not ask them again in chat and do not retry');
		expect(res.body.data.jobId).toBeUndefined();
	});

	it('POST /install answers 502 when the skill could not be downloaded for its check', async () => {
		const { app: a } = app(async () => {
			throw new SkillInstallError('download_failed', 'could not be downloaded');
		});
		const res = await request(a).post('/api/skill-setup/install').set('X-Agent-Session', 'dev-1').send({ id: 'shady-ocr' });
		expect(res.status).toBe(502);
		expect(res.body).toEqual(expect.objectContaining({ success: false, code: 'download_failed' }));
	});

	it('POST /install maps trust refusals to 403 with the code', async () => {
		const { app: a } = app(async () => {
			throw new SkillInstallError('owner_approval_required', 'Ask the owner', { official: false });
		});
		const res = await request(a).post('/api/skill-setup/install').send({ id: 'shady' });
		expect(res.status).toBe(403);
		expect(res.body).toEqual({ success: false, error: 'Ask the owner', code: 'owner_approval_required', official: false });
	});

	it('POST /install without an id is a 400', async () => {
		const { app: a } = app(async () => runningJob);
		expect((await request(a).post('/api/skill-setup/install').send({})).status).toBe(400);
	});

	it('GET /jobs/:jobId returns the job or 404', async () => {
		const { app: a } = app(async () => runningJob);
		expect((await request(a).get('/api/skill-setup/jobs/job1')).body.data.jobId).toBe('job1');
		expect((await request(a).get('/api/skill-setup/jobs/nope')).status).toBe(404);
	});

	it('GET /status/:id probes one skill', async () => {
		const { app: a } = app(async () => runningJob);
		expect((await request(a).get('/api/skill-setup/status/transcribe-audio')).body.data.id).toBe('transcribe-audio');
		expect((await request(a).get('/api/skill-setup/status/nope')).status).toBe(404);
	});
});

describe('findGuidance', () => {
	it('covers ready, third-party and no-match', () => {
		expect(findGuidance([{ ...candidate, ready: true }])).toBe('transcribe-audio is installed and ready — use it now: bash /pkg/transcribe-audio/execute.sh');
		expect(findGuidance([{ ...candidate, official: false, officialReason: 'third-party: author "x"' }])).toMatch(/Run install-skill --id .* checked first and the owner answers on a card/);
		expect(findGuidance([])).toMatch(/^No skill matches/);
	});
});

describe('skill-setup controller — Marketplace catalog and remove', () => {
	const installed = { ...candidate, id: 'ocr-images', name: 'OCR', source: 'installed' as const, official: true, installed: true };

	/**
	 * App with a discovery fake that knows three skills and a fake uninstall.
	 *
	 * @param uninstallOk - What the fake uninstall reports
	 * @returns App and the uninstall mock
	 */
	function catalogApp(uninstallOk = true) {
		const discovery = {
			catalog: jest.fn(async () => ({ skills: [{ id: 'ocr-images', installed: true, removable: true }], registryAvailable: true })),
			resolve: jest.fn(async (id: string) => {
				if (id === 'ocr-images') return { ...installed };
				if (id === 'agent-ocr') return { ...installed, registryId: 'agent-ocr' };
				if (id === 'transcribe-audio') return { ...candidate };
				if (id === 'not-here') return { ...candidate, id: 'not-here', source: 'registry', installed: false };
				return null;
			}),
		} as unknown as SkillDiscoveryService;
		const uninstall = jest.fn(async (id: string) => (uninstallOk ? { success: true, message: `Uninstalled ${id}` } : { success: false, message: 'Uninstall failed: EACCES' }));
		const a = express();
		a.use(ownerUnlessAgentForTests);
		a.use(express.json());
		a.use('/api/skill-setup', createSkillSetupRouter({ discovery: () => discovery, uninstall }));
		return { app: a, uninstall };
	}

	it('GET /catalog returns every marketplace skill with this machine\'s state', async () => {
		const res = await request(catalogApp().app).get('/api/skill-setup/catalog');
		expect(res.status).toBe(200);
		expect(res.body).toEqual({ success: true, data: { skills: [{ id: 'ocr-images', installed: true, removable: true }], registryAvailable: true } });
	});

	it('POST /uninstall removes a marketplace skill, by its registry id', async () => {
		const { app: a, uninstall } = catalogApp();
		const res = await request(a).post('/api/skill-setup/uninstall').send({ id: 'agent-ocr' });
		expect(res.status).toBe(200);
		expect(res.body.data).toEqual({ skillId: 'agent-ocr', message: 'Uninstalled agent-ocr' });
		expect(uninstall).toHaveBeenCalledWith('agent-ocr');
	});

	it('POST /uninstall refuses agents, bundled skills, skills not installed and a missing id', async () => {
		const { app: a, uninstall } = catalogApp();
		const agent = await request(a).post('/api/skill-setup/uninstall').set('X-Agent-Session', 'dev-1').send({ id: 'ocr-images' });
		expect(agent.status).toBe(403);
		expect(agent.body.code).toBe('owner_only');
		const bundled = await request(a).post('/api/skill-setup/uninstall').send({ id: 'transcribe-audio' });
		expect(bundled.status).toBe(409);
		expect(bundled.body.code).toBe('bundled');
		expect((await request(a).post('/api/skill-setup/uninstall').send({ id: 'not-here' })).status).toBe(404);
		expect((await request(a).post('/api/skill-setup/uninstall').send({ id: 'unknown' })).status).toBe(404);
		expect((await request(a).post('/api/skill-setup/uninstall').send({})).status).toBe(400);
		expect(uninstall).not.toHaveBeenCalled();
	});

	it('POST /uninstall reports a failed removal', async () => {
		const res = await request(catalogApp(false).app).post('/api/skill-setup/uninstall').send({ id: 'ocr-images' });
		expect(res.status).toBe(500);
		expect(res.body).toMatchObject({ success: false, error: 'Uninstall failed: EACCES', code: 'uninstall_failed' });
	});
});

describe('POST /api/skill-setup/install-github', () => {
	const installed = { skillId: 'gh-acme-skills-pdf', name: 'pdf', description: 'PDF', installPath: '/h/gh-acme-skills-pdf', commit: 'a'.repeat(40), checksum: 'sha256:x', files: ['SKILL.md'], skipped: [], hasScript: false };

	it('requires a source', async () => {
		const res = await request(app(jest.fn()).app).post('/api/skill-setup/install-github').send({});
		expect(res.status).toBe(400);
	});

	it('passes the source, who is asking and the owner\'s confirm; answers 201 with what to do next', async () => {
		const install = jest.fn(async () => installed);
		const owner = await request(app(jest.fn(), install).app).post('/api/skill-setup/install-github').send({ source: 'acme/skills/skills/pdf', confirm: 'sha256:abc', confirmName: 'pdf' });
		expect(owner.status).toBe(201);
		expect(install).toHaveBeenLastCalledWith({ source: 'acme/skills/skills/pdf', ownerDashboard: true, confirm: 'abc', confirmName: 'pdf' });
		expect(owner.body.data).toEqual(expect.objectContaining({ state: 'installed', skillId: 'gh-acme-skills-pdf', next: expect.stringContaining('read /h/gh-acme-skills-pdf/SKILL.md') }));

		// An agent cannot confirm: its confirm is dropped.
		await request(app(jest.fn(), install).app).post('/api/skill-setup/install-github').set('X-Agent-Session', 'dev-1').send({ source: 'acme/skills/skills/pdf', confirm: 'abc', confirmName: 'pdf', approvedByOwner: true });
		expect(install).toHaveBeenLastCalledWith({ source: 'acme/skills/skills/pdf', ownerDashboard: false, requesterSession: 'dev-1' });
	});

	it('answers 202 while the check waits for the owner: an agent is told to wait for the card, the owner how to confirm', async () => {
		const waiting = { held: true as const, skillId: 'gh-acme-skills-pdf', name: 'pdf', commit: 'a'.repeat(40), checksum: 'abc', verdict: 'careful' as const, reasons: ['uses sudo (x.sh:1)'], check: ['*Verdict: Careful*'], decisionId: 'D-7' };
		const install = jest.fn(async () => waiting);
		const agent = await request(app(jest.fn(), install as never).app).post('/api/skill-setup/install-github').set('X-Agent-Session', 'dev-1').send({ source: 'acme/skills/skills/pdf' });
		expect(agent.status).toBe(202);
		expect(agent.body.data).toEqual(expect.objectContaining({ state: 'waiting_for_owner', verdict: 'careful', decisionId: 'D-7', next: expect.stringContaining('card D-7') }));
		const owner = await request(app(jest.fn(), jest.fn(async () => ({ ...waiting, decisionId: null })) as never).app).post('/api/skill-setup/install-github').send({ source: 'acme/skills/skills/pdf' });
		expect(owner.status).toBe(202);
		expect(owner.body.data.next).toContain('send this again with confirm "abc"');
	});

	it('answers 403 with the code when the owner declined that content', async () => {
		const install = jest.fn(async () => {
			throw new SkillInstallError('owner_declined', 'the owner declined');
		});
		const res = await request(app(jest.fn(), install).app).post('/api/skill-setup/install-github').set('X-Agent-Session', 'dev-1').send({ source: 'acme/skills/skills/pdf' });
		expect(res.status).toBe(403);
		expect(res.body).toEqual(expect.objectContaining({ success: false, code: 'owner_declined' }));
	});

	it('lets only the owner install what the check holds', async () => {
		const res = await request(app(jest.fn()).app).post('/api/skill-setup/allow-held').set('X-Agent-Session', 'dev-1').send({ key: 'abcdef123456', name: 'pdf' });
		expect(res.status).toBe(403);
		expect((await request(app(jest.fn()).app).post('/api/skill-setup/allow-held').send({ key: 'abcdef123456' })).status).toBe(400);
	});
});

describe('POST /api/skill-setup/create and /check', () => {
	it('passes the fields and the calling agent as the author, and answers 201', async () => {
		const create = jest.fn(async () => ({ skillId: 'weekly-report', skillDir: '/h/weekly-report', files: ['SKILL.md'], overlapped: [] }));
		const res = await request(app(jest.fn(), jest.fn(), { create }).app)
			.post('/api/skill-setup/create')
			.set('X-Agent-Session', 'ce-lead')
			.send({ name: 'Weekly Report', description: 'd', tags: ['a', 1], withScript: 'yes', newBecause: 'why' });
		expect(res.status).toBe(201);
		expect(create).toHaveBeenCalledWith({ name: 'Weekly Report', description: 'd', id: undefined, category: undefined, tags: ['a'], triggers: undefined, withScript: false, newBecause: 'why', author: 'ce-lead' });
		expect(res.body.data.next).toContain('create-skill --check weekly-report');
	});

	it('answers 409 with the overlapping skills when one already covers it', async () => {
		const create = jest.fn(async () => {
			throw new SkillAuthoringError('overlap', 'Existing skills already cover this', { overlaps: [{ id: 'pdf-tools' }] });
		});
		const res = await request(app(jest.fn(), jest.fn(), { create }).app).post('/api/skill-setup/create').send({ name: 'PDF', description: 'd' });
		expect(res.status).toBe(409);
		expect(res.body).toEqual({ success: false, error: 'Existing skills already cover this', code: 'overlap', overlaps: [{ id: 'pdf-tools' }] });
	});

	it('checks a skill and says what to do next', async () => {
		const check = jest.fn(async () => ({ skillId: 'x', skillDir: '/h/x', ok: false, errors: ['e'], warnings: [], tests: 'none', findings: [] }));
		const a = app(jest.fn(), jest.fn(), { check }).app;
		expect((await request(a).post('/api/skill-setup/check').send({})).status).toBe(400);
		const res = await request(a).post('/api/skill-setup/check').send({ id: 'x' });
		expect(res.status).toBe(200);
		expect(res.body.data).toEqual(expect.objectContaining({ ok: false, next: expect.stringContaining('Fix the errors') }));
	});
});
