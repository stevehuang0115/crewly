/**
 * Skill setup controller — REST handlers for `/api/skill-setup`
 * (specs/skill-auto-install.md). Backs the `find-skill` and `install-skill`
 * agent skills and `crewly skills` when a backend is running.
 *
 * Every response is `{ success: true, data }` or `{ success: false, error, code? }`.
 * Errors are written for the agent reading them: they say what to do next.
 *
 * @module controllers/skill-setup/skill-setup.controller
 */

import { brand } from '../../../../config/brand.js';
import type { Request, Response } from 'express';
import { isOwnerDashboardRequest, readAgentSessionHeader } from '../../utils/agent-caller.utils.js';
import { getSkillDiscoveryService, type SkillCandidate, type SkillDiscoveryService } from '../../services/skill-setup/skill-discovery.service.js';
import {
	SkillInstallError,
	describeStartedJob,
	getSkillInstallJobService,
	type SkillInstallJobService,
} from '../../services/skill-setup/skill-install-job.service.js';
import { uninstallItem } from '../../services/marketplace/marketplace-installer.service.js';
import { getGithubSkillInstallerService, type GithubSkillInstallerService } from '../../services/skill-setup/github-skill-installer.service.js';
import { getInstallPrecheck } from '../../services/install-precheck/install-precheck.wiring.js';
import type { MarketplaceOperationResult } from '../../types/marketplace.types.js';
import { getSkillAuthoringService, SkillAuthoringError, type SkillAuthoringService } from '../../services/skill-setup/skill-authoring.service.js';

/** HTTP status for each install error code. */
const ERROR_STATUS: Record<SkillInstallError['code'], number> = {
	not_found: 404,
	job_not_found: 404,
	owner_approval_required: 403,
	owner_approval_not_found: 403,
	owner_approval_unverifiable: 403,
	owner_declined: 403,
	download_failed: 502,
	invalid_setup: 422,
};

/** Handlers. */
export interface SkillSetupController {
	find(req: Request, res: Response): Promise<void>;
	install(req: Request, res: Response): Promise<void>;
	installGithub(req: Request, res: Response): Promise<void>;
	allowHeld(req: Request, res: Response): Promise<void>;
	create(req: Request, res: Response): Promise<void>;
	check(req: Request, res: Response): Promise<void>;
	getJob(req: Request, res: Response): Promise<void>;
	status(req: Request, res: Response): Promise<void>;
	catalog(req: Request, res: Response): Promise<void>;
	uninstall(req: Request, res: Response): Promise<void>;
}

/** Service accessors (tests inject fakes). */
export interface SkillSetupControllerDeps {
	discovery?: () => SkillDiscoveryService;
	jobs?: () => SkillInstallJobService;
	/** Remove a marketplace-installed skill (default: the marketplace installer) */
	uninstall?: (id: string) => Promise<MarketplaceOperationResult>;
	github?: () => Pick<GithubSkillInstallerService, 'install'>;
	authoring?: () => Pick<SkillAuthoringService, 'create' | 'check'>;
}

/**
 * What the agent should do with a find result, in one line.
 *
 * @param candidates - Ranked candidates
 * @returns Guidance text
 */
export function findGuidance(candidates: SkillCandidate[]): string {
	const top = candidates[0];
	if (!top) return 'No skill matches. Tell the user plainly what you cannot do and why; do not invent a workaround that pretends to work.';
	if (top.ready) return `${top.id} is installed and ready — use it now: bash ${top.executePath}`;
	if (top.official) {
		const minutes = top.setup.estimatedMinutes;
		return (
			`${top.id} is an official skill (${top.officialReason}) that is not ready yet. Tell the user in one line that you are installing it` +
			`${minutes ? ` (about ${minutes} min)` : ''}, then run install-skill --id ${top.id} and continue when the completion message arrives.`
		);
	}
	return `${top.id} is third-party (${top.officialReason}). Run install-skill --id ${top.id}: it is checked first and the owner answers on a card. Do not ask them again in chat; carry on until their answer arrives.`;
}

/**
 * The owner quote an agent cites (X-Agent-Authorization, `b64:`-encoded by
 * lib.sh because it is often not ASCII). Recorded, never trusted: approval
 * is verified against the owner's chat history.
 *
 * @param req - Request
 * @returns The citation, or undefined
 */
export function readOwnerClaim(req: Request): string | undefined {
	const raw = req.headers['x-agent-authorization'];
	if (typeof raw !== 'string' || raw.length === 0) return undefined;
	if (!raw.startsWith('b64:')) return raw;
	const decoded = Buffer.from(raw.slice(4), 'base64').toString('utf-8');
	return decoded.length > 0 ? decoded : undefined;
}

/**
 * Read a string route param.
 *
 * @param req - Request
 * @param name - Param
 * @returns Value or ''
 */
function param(req: Request, name: string): string {
	const v = req.params[name];
	return typeof v === 'string' ? v : '';
}

/**
 * Send an error.
 *
 * @param res - Response
 * @param error - Thrown value
 */
function sendError(res: Response, error: unknown): void {
	if (error instanceof SkillInstallError) {
		res.status(ERROR_STATUS[error.code] ?? 500).json({ success: false, error: error.message, code: error.code, ...error.details });
		return;
	}
	res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Internal error' });
}

/** HTTP status for each authoring error code. */
const AUTHORING_STATUS: Record<SkillAuthoringError['code'], number> = { invalid: 400, exists: 409, overlap: 409, not_found: 404 };

/**
 * Send an authoring error.
 *
 * @param res - Response
 * @param error - Thrown value
 */
function sendAuthoringError(res: Response, error: unknown): void {
	if (error instanceof SkillAuthoringError) {
		res.status(AUTHORING_STATUS[error.code]).json({ success: false, error: error.message, code: error.code, ...error.details });
		return;
	}
	res.status(500).json({ success: false, error: error instanceof Error ? error.message : 'Internal error' });
}

/**
 * Build the controller.
 *
 * @param deps - Service accessors (default: process singletons, resolved per request)
 * @returns Handlers
 */
export function createSkillSetupController(deps: SkillSetupControllerDeps = {}): SkillSetupController {
	const discovery = deps.discovery ?? getSkillDiscoveryService;
	const jobs = deps.jobs ?? getSkillInstallJobService;
	const removeSkill = deps.uninstall ?? uninstallItem;
	const github = deps.github ?? getGithubSkillInstallerService;
	const authoring = deps.authoring ?? getSkillAuthoringService;
	return {
		/** GET /find?query=…&limit=… — ranked candidates for a need */
		async find(req, res) {
			const query = typeof req.query.query === 'string' ? req.query.query.trim() : '';
			if (!query) {
				res.status(400).json({ success: false, error: 'query is required (what you need, e.g. "transcribe a voice message")' });
				return;
			}
			const limitRaw = Number(req.query.limit);
			const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : undefined;
			try {
				const { candidates, registryAvailable } = await discovery().find(query, { limit });
				res.json({ success: true, data: { query, candidates, registryAvailable, next: findGuidance(candidates) } });
			} catch (error) {
				sendError(res, error);
			}
		},

		/**
		 * POST /create { name, description, id?, category?, tags?, triggers?,
		 * withScript?, newBecause? } — scaffold a skill on this machine, unless
		 * an existing skill already covers it (409 `overlap` lists them).
		 */
		async create(req, res) {
			const b = (req.body ?? {}) as Record<string, unknown>;
			const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);
			try {
				const r = await authoring().create({
					name: typeof b.name === 'string' ? b.name : '',
					description: typeof b.description === 'string' ? b.description : '',
					id: typeof b.id === 'string' ? b.id : undefined,
					category: typeof b.category === 'string' ? b.category : undefined,
					tags: strings(b.tags),
					triggers: strings(b.triggers),
					withScript: b.withScript === true,
					newBecause: typeof b.newBecause === 'string' ? b.newBecause : undefined,
					author: readAgentSessionHeader(req) ?? (isOwnerDashboardRequest(req) ? 'owner' : undefined),
				});
				res.status(201).json({
					success: true,
					data: {
						...r,
						next: `Scaffolded ${r.skillDir}. Replace every TODO in ${r.files.join(', ')} with the real steps${r.files.includes('execute.sh') ? ' and tests' : ''}, then run create-skill --check ${r.skillId}. It is already listed for agents on this machine.`,
					},
				});
			} catch (error) {
				sendAuthoringError(res, error);
			}
		},

		/** POST /check { id } — lint, test and scan a skill made on this machine */
		async check(req, res) {
			const id = typeof (req.body as { id?: unknown } | undefined)?.id === 'string' ? ((req.body as { id: string }).id).trim() : '';
			if (!id) {
				res.status(400).json({ success: false, error: 'id is required' });
				return;
			}
			try {
				const r = await authoring().check(id);
				res.json({
					success: true,
					data: {
						...r,
						next: r.ok
							? `${r.skillId} passes${r.warnings.length ? ' with warnings (read them)' : ''}. To share it beyond this machine, ask the owner, then publish it with marketplace-publish.`
							: `Fix the errors in ${r.skillDir}, then run create-skill --check ${r.skillId} again. Do not publish it until it passes.`,
					},
				});
			} catch (error) {
				sendAuthoringError(res, error);
			}
		},

		/**
		 * POST /install-github { source, confirm?, confirmName? } — check a skill
		 * folder from any GitHub repo, pinned to a commit, and install it once
		 * the owner has allowed exactly that content. Always third-party: an
		 * agent's request puts the check on a card for the owner (202); the
		 * owner gets the check back and confirms with its checksum.
		 */
		async installGithub(req, res) {
			const body = (req.body ?? {}) as { source?: unknown; confirm?: unknown; confirmName?: unknown };
			const source = typeof body.source === 'string' ? body.source.trim() : '';
			if (!source) {
				res.status(400).json({ success: false, error: 'source is required: owner/repo/path-to-skill-folder[@ref] or a github.com URL' });
				return;
			}
			try {
				const owner = isOwnerDashboardRequest(req);
				const session = readAgentSessionHeader(req);
				const r = await github().install({
					source,
					ownerDashboard: owner,
					...(session ? { requesterSession: session } : {}),
					...(owner && typeof body.confirm === 'string' ? { confirm: body.confirm.replace(/^sha256:/, '') } : {}),
					...(owner && typeof body.confirmName === 'string' ? { confirmName: body.confirmName } : {}),
				});
				if ('held' in r) {
					res.status(202).json({
						success: true,
						data: {
							state: 'waiting_for_owner',
							...r,
							next: owner
								? r.verdict === 'block'
									? `Not installed: the check blocks ${r.name}. Read "check". To install it anyway, send this again with confirm "${r.checksum}" and confirmName "${r.name}".`
									: `Not installed yet. Read "check", then send this again with confirm "${r.checksum}" to install exactly this content.`
								: r.decisionId
									? `Not installed yet: the install check (${r.verdict}) is with the owner on card ${r.decisionId}. Do not ask them again in chat and do not retry; you get a message when they answer. Carry on with what does not need this skill.`
									: `Not installed yet: the install check (${r.verdict}) is held and the card could not be posted right now. Tell the owner a skill install waits for them; do not retry in a loop.`,
						},
					});
					return;
				}
				res.status(201).json({
					success: true,
					data: {
						state: 'installed',
						...r,
						next:
							(r.hasScript
								? `${r.skillId} is installed at ${r.installPath} (commit ${r.commit.slice(0, 12)}). Read its SKILL.md before the first run: bash ${r.installPath}/execute.sh`
								: `${r.skillId} is installed at ${r.installPath} (commit ${r.commit.slice(0, 12)}). It has no execute.sh: read ${r.installPath}/SKILL.md and follow it. Read any script it ships before you run it.`) +
							(r.warnings?.length ? ` The scan flagged ${r.warnings.length} line(s) (see "warnings"): read them and tell the owner before using the skill.` : ''),
					},
				});
			} catch (error) {
				sendError(res, error);
			}
		},

		/**
		 * POST /allow-held { key, name } — the owner installs content the check
		 * holds (a blocked skill), naming it. Owner only.
		 */
		async allowHeld(req, res) {
			if (!isOwnerDashboardRequest(req)) {
				res.status(403).json({ success: false, error: 'Only the owner can install content the install check holds.' });
				return;
			}
			const body = (req.body ?? {}) as { key?: unknown; name?: unknown };
			const key = typeof body.key === 'string' ? body.key.trim().replace(/^sha256:/, '') : '';
			const name = typeof body.name === 'string' ? body.name : '';
			if (!key || !name) {
				res.status(400).json({ success: false, error: 'key (the id on the card) and name (the skill name) are required' });
				return;
			}
			try {
				// Both installers register how their held installs are finished.
				github();
				jobs();
				const done = await getInstallPrecheck().override(key, name);
				res.status(201).json({ success: true, data: { state: 'installed', skillId: done.id, message: done.message } });
			} catch (error) {
				res.status(422).json({ success: false, error: error instanceof Error ? error.message : 'Install failed' });
			}
		},

		/** POST /install { id, approvedByOwner?, resume?, force? } — start a background install */
		async install(req, res) {
			const body = (req.body ?? {}) as { id?: unknown; approvedByOwner?: unknown; resume?: unknown; force?: unknown };
			const id = typeof body.id === 'string' ? body.id.trim() : '';
			if (!id) {
				res.status(400).json({ success: false, error: 'id is required (run find-skill first to get one)' });
				return;
			}
			try {
				const result = await jobs().startInstall({
					skillId: id,
					requesterSession: readAgentSessionHeader(req),
					approvedByOwner: body.approvedByOwner === true,
					ownerDashboard: isOwnerDashboardRequest(req),
					resumeNote: typeof body.resume === 'string' && body.resume.trim() ? body.resume.trim() : undefined,
					force: body.force === true,
					ownerClaim: readOwnerClaim(req),
				});
				if (result.kind === 'already-ready') {
					res.json({
						success: true,
						data: {
							state: 'already-ready',
							skillId: result.skill.id,
							executePath: result.skill.executePath,
							next: `${result.skill.id} is already installed and set up — use it now${result.skill.executePath ? `: bash ${result.skill.executePath}` : ''}.`,
						},
					});
					return;
				}
				if (result.kind === 'held') {
					const h = result.held;
					res.status(202).json({
						success: true,
						data: {
							state: 'waiting_for_owner',
							official: false,
							...h,
							next: h.decisionId
								? `Not installed yet: ${h.skillId} is third-party, so it was checked first (${h.verdict}) and the result is with the owner on card ${h.decisionId}. Do not ask them again in chat and do not retry; you get a message when they answer. Carry on with what does not need this skill.`
								: `Not installed yet: ${h.skillId} is third-party and its install check (${h.verdict}) is held, but the card could not be posted right now. Tell the owner a skill install waits for them; do not retry in a loop.`,
						},
					});
					return;
				}
				const { job } = result;
				res.status(202).json({
					success: true,
					data: {
						jobId: job.jobId,
						skillId: job.skillId,
						state: job.state,
						official: job.official,
						officialReason: job.officialReason,
						estimatedMinutes: job.estimatedMinutes,
						willNotify: job.requesterSessions,
						next: describeStartedJob(job),
					},
				});
			} catch (error) {
				sendError(res, error);
			}
		},

		/** GET /jobs/:jobId — job progress */
		async getJob(req, res) {
			try {
				res.json({ success: true, data: jobs().getJob(param(req, 'jobId')) });
			} catch (error) {
				sendError(res, error);
			}
		},

		/** GET /status/:id — is this skill installed and set up (checks only) */
		async status(req, res) {
			try {
				const skill = await discovery().resolve(param(req, 'id'));
				if (!skill) {
					res.status(404).json({ success: false, error: `Unknown skill: ${param(req, 'id')}`, code: 'not_found' });
					return;
				}
				await discovery().probe(skill);
				res.json({ success: true, data: discovery().publicView(skill) });
			} catch (error) {
				sendError(res, error);
			}
		},

		/** GET /catalog — every marketplace skill with this machine's state (Cloud Portal Marketplace) */
		async catalog(_req, res) {
			try {
				res.json({ success: true, data: await discovery().catalog() });
			} catch (error) {
				sendError(res, error);
			}
		},

		/**
		 * POST /uninstall { id } — remove a skill installed from the marketplace.
		 * Owner-only: an agent must not take a teammate's tool away. Skills
		 * bundled with Crewly cannot be removed.
		 */
		async uninstall(req, res) {
			if (!isOwnerDashboardRequest(req)) {
				res.status(403).json({ success: false, error: 'Only the owner can remove a skill', code: 'owner_only' });
				return;
			}
			const body = (req.body ?? {}) as { id?: unknown };
			const id = typeof body.id === 'string' ? body.id.trim() : '';
			if (!id) {
				res.status(400).json({ success: false, error: 'id is required' });
				return;
			}
			try {
				const skill = await discovery().resolve(id);
				if (!skill || !skill.installed) {
					res.status(404).json({ success: false, error: `${id} is not installed on this machine`, code: 'not_installed' });
					return;
				}
				if (skill.source === 'bundled') {
					res.status(409).json({ success: false, error: brand`${skill.name} comes with Crewly and cannot be removed`, code: 'bundled' });
					return;
				}
				const result = await removeSkill(skill.registryId ?? skill.id);
				if (!result.success) {
					res.status(500).json({ success: false, error: result.message, code: 'uninstall_failed' });
					return;
				}
				res.json({ success: true, data: { skillId: skill.registryId ?? skill.id, message: result.message } });
			} catch (error) {
				sendError(res, error);
			}
		},
	};
}
