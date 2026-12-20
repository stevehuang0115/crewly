/**
 * Crewly Workflows API client (`/api/workflows`,
 * specs/2026-12-20-crewly-workflow-v1.md). Uses `fetch` and unwraps
 * `{ success, data }`.
 *
 * @module services/workflows.service
 */

/** Base path of the workflows API. */
export const WORKFLOWS_API_BASE = '/api/workflows';

/** A failed workflows call, with its HTTP status and any data the server sent along. */
export class WorkflowsApiError extends Error {
	/**
	 * @param message - Server error text
	 * @param status - HTTP status
	 * @param data - Extra data of the answer (the fit, when a run was refused)
	 */
	constructor(
		message: string,
		public readonly status: number,
		public readonly data?: { fit?: WorkflowFit; validation?: WorkflowValidation },
	) {
		super(message);
		this.name = 'WorkflowsApiError';
	}
}

/** One position of a workflow, as the list shows it. */
export interface WorkflowAgentSummary {
	id: string;
	role: string;
	count: number;
}

/** A workflow in the list. */
export interface WorkflowSummary {
	id: string;
	source: 'builtin' | 'project' | 'local' | 'plugin';
	pluginId?: string;
	/** The project a private workflow lives in. */
	projectPath?: string;
	valid: boolean;
	errorCount: number;
	name: string;
	description: string;
	version: string;
	category: string;
	tags: string[];
	agents: WorkflowAgentSummary[];
	stepCount: number;
	/** Ids of the skills the workflow comes with. */
	bundledSkillIds?: string[];
}

/** One validation finding. */
export interface WorkflowIssue {
	field: string;
	message: string;
}

/** The validation report of a workflow file. */
export interface WorkflowValidation {
	valid: boolean;
	errors: WorkflowIssue[];
	warnings: WorkflowIssue[];
	examined: { agents: number; steps: number; tiers: number; skills: number; humanGates: number };
}

/** One rule in plain words; `keptBy` says whether Crewly checks it or the agents are told to follow it. */
export interface WorkflowRule {
	id: string;
	text: string;
	keptBy: 'crewly' | 'agents';
}

/** A skill a position needs: its id, or its id with the oldest version that will do. */
export type WorkflowSkillRef = string | { id: string; minVersion?: string };

/** Where a needed skill stands for a position on the chosen team. */
export interface WorkflowSkillStatus {
	id: string;
	minVersion?: string;
	/** have: usable. outdated: too old. installable: in the Crewly library. missing: nowhere (a private skill that is not here). */
	state: 'have' | 'outdated' | 'installable' | 'missing';
	version?: string;
	where?: 'workflow' | 'team-project' | 'crewly-home' | 'crewly' | 'installed' | 'assigned' | 'library';
	path?: string;
	privatePlaces?: string[];
}

/** The parts of the workflow file the detail page draws. */
export interface WorkflowDefinition {
	id: string;
	name: string;
	description: string;
	version: string;
	inputs?: Array<{ id: string; label?: string; type: 'text' | 'choice' | 'file' | 'url'; required?: boolean; options?: string[] }>;
	agents: Array<{
		id: string;
		role: string;
		description?: string;
		count?: number;
		needs?: { skills?: WorkflowSkillRef[]; connectors?: string[]; tools?: Array<{ name: string }>; model?: { tier: string }; runtime?: string };
	}>;
	steps: Array<{ id: string; agent: string; does: string; consumes?: string[]; produces?: string[]; next?: string[]; forEach?: string }>;
	decomposer: string;
	verifier: { method: 'scored' | 'checklist' | 'human'; agent?: string; step?: string; skill?: string };
	humanGates?: Array<{ id: string; after: string; note?: string }>;
}

/** One workflow with everything the detail page shows. */
export interface WorkflowDetail extends WorkflowSummary {
	file: string;
	validation: WorkflowValidation;
	definition: WorkflowDefinition | null;
	rules: WorkflowRule[];
	readme: string | null;
	/** Skills in the workflow's own `skills` folder; a run uses these copies. */
	bundledSkills?: Array<{ id: string; version?: string; path: string }>;
}

/** Fit of one position against a team. */
export interface WorkflowAgentFit {
	agentId: string;
	role: string;
	count: number;
	status: 'ready' | 'needs' | 'no-member';
	members: Array<{ id: string; name: string; sessionName: string }>;
	gaps: string[];
	notes: string[];
	/** Each skill the position needs and where it stands. */
	skills?: WorkflowSkillStatus[];
}

/** Fit of a workflow against a team. */
export interface WorkflowFit {
	workflowId: string;
	teamId: string;
	teamName: string;
	ready: boolean;
	agents: WorkflowAgentFit[];
}

/** A started run. */
export interface WorkflowRun {
	runId: string;
	workflowId: string;
	teamId: string;
	requestId: string;
	decomposerSession: string;
	startedAt: string;
	deadline: string;
	briefDelivered: boolean;
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
	const res = await fetch(`${WORKFLOWS_API_BASE}${path}`, init);
	const body = (await res.json().catch(() => ({}))) as { success?: boolean; data?: unknown; error?: string };
	if (!res.ok || !body.success) {
		throw new WorkflowsApiError(body.error ?? `Request failed (${res.status})`, res.status, body.data as WorkflowsApiError['data']);
	}
	return body.data as T;
}

function post<T>(path: string, payload: unknown): Promise<T> {
	return call<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
}

/**
 * Lists the workflows on this machine.
 *
 * @returns Workflows, sorted by id
 */
export function fetchWorkflows(): Promise<WorkflowSummary[]> {
	return call<WorkflowSummary[]>('');
}

/**
 * Loads one workflow.
 *
 * @param id - Workflow id
 * @returns The workflow with its report and rules
 */
export function fetchWorkflow(id: string): Promise<WorkflowDetail> {
	return call<WorkflowDetail>(`/${encodeURIComponent(id)}`);
}

/**
 * Compares a workflow with a team.
 *
 * @param id - Workflow id
 * @param teamId - Team id
 * @returns Fit per position
 */
export function fetchWorkflowFit(id: string, teamId: string): Promise<WorkflowFit> {
	return post<WorkflowFit>(`/${encodeURIComponent(id)}/fit`, { teamId });
}

/**
 * Starts a run.
 *
 * @param id - Workflow id
 * @param teamId - Team id
 * @param inputs - Values by input id
 * @returns The run and the fit it started from
 */
export function startWorkflowRun(id: string, teamId: string, inputs: Record<string, string>): Promise<{ run: WorkflowRun; fit: WorkflowFit }> {
	return post<{ run: WorkflowRun; fit: WorkflowFit }>(`/${encodeURIComponent(id)}/run`, { teamId, inputs });
}

/** Base path of the skill install API. */
export const SKILL_SETUP_API_BASE = '/api/skill-setup';
/** How often a running install is asked for its state. */
export const SKILL_INSTALL_POLL_MS = 2000;
/** How long an install is waited for before the page stops asking. */
export const SKILL_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Installs a skill from the Crewly library and waits until it is done.
 *
 * @param skillId - Skill id
 * @param wait - Pause between two looks at the job (replaceable in tests)
 * @returns Resolves when the skill is installed
 * @throws Error with the server's words when the install is refused, fails or takes too long
 */
export async function installLibrarySkill(skillId: string, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
	type Answer = { success?: boolean; error?: string; data?: { state?: string; jobId?: string; message?: string } };
	const read = async (path: string, init?: RequestInit): Promise<NonNullable<Answer['data']>> => {
		const res = await fetch(`${SKILL_SETUP_API_BASE}${path}`, init);
		const body = (await res.json().catch(() => ({}))) as Answer;
		if (!res.ok || !body.success) throw new Error(body.error ?? `Install failed (${res.status})`);
		return body.data ?? {};
	};
	let job = await read('/install', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: skillId }) });
	const jobId = job.jobId;
	for (let waited = 0; job.state === 'running' && jobId; waited += SKILL_INSTALL_POLL_MS) {
		if (waited >= SKILL_INSTALL_TIMEOUT_MS) throw new Error(`Installing ${skillId} is taking longer than expected. Check again in a few minutes.`);
		await wait(SKILL_INSTALL_POLL_MS);
		job = await read(`/jobs/${encodeURIComponent(jobId)}`);
	}
	if (job.state === 'failed') throw new Error(job.message ?? `Installing ${skillId} failed`);
}
