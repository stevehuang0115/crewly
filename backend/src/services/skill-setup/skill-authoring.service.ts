/**
 * Agents writing their own skills.
 *
 * `create-skill` scaffolds a skill at `~/.crewly/skills/<id>` (the folder the
 * catalog, `find-skill` and the dashboard read), and `check` says whether it
 * is fit to use and to share.
 *
 * Creating is gated by a judgment step, because a team that adds a skill for
 * every task ends with many near-copies nobody can choose between:
 *
 * - The new skill's name and description are searched against every skill
 *   on this machine and in the marketplace (`SkillDiscoveryService.find`).
 * - When an existing skill overlaps, the create is refused with the list and
 *   the instruction to use or extend one of them. The author may go on only
 *   by stating why none of them can be extended (`newBecause`), which is
 *   recorded next to the skill with the skills it overlapped.
 *
 * `check` reports: SKILL.md fields, `bash -n` of the script, the result of
 * the skill's own `execute.test.sh`, and the static scan (`skill-scan`). A
 * credential in the folder is an error; a risky command is a warning.
 *
 * @module services/skill-setup/skill-authoring.service
 */

import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { SKILL_SETUP_CONSTANTS } from '../../constants.js';
import { parseSkillMd } from '../../utils/skill-md-parser.js';
import { LoggerService } from '../core/logger.service.js';
import { SkillCatalogService } from '../skill/skill-catalog.service.js';
import { getSkillService } from '../skill/skill.service.js';
import { getSkillDiscoveryService, tokenize, type SkillCandidate } from './skill-discovery.service.js';
import { formatFindings, scanSkillDir, type SkillScanFinding } from './skill-scan.js';

const A = SKILL_SETUP_CONSTANTS.AUTHORING;
const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** Error of the authoring service. */
export class SkillAuthoringError extends Error {
	/**
	 * @param code - `invalid` (bad input), `exists` (the id is taken), `overlap`
	 *   (an existing skill covers it), `not_found` (no such skill made here)
	 * @param message - Message written for the agent
	 * @param details - Extra fields for the response
	 */
	constructor(
		public readonly code: 'invalid' | 'exists' | 'overlap' | 'not_found',
		message: string,
		public readonly details: Record<string, unknown> = {},
	) {
		super(message);
		this.name = 'SkillAuthoringError';
	}
}

/** An existing skill that overlaps a new one. */
export interface OverlapEntry {
	id: string;
	name: string;
	description: string;
	/** Where it is, when on this machine */
	skillDir?: string;
	installed: boolean;
	score: number;
}

/** Request to create a skill. */
export interface CreateSkillRequest {
	name: string;
	description: string;
	/** kebab-case id (default: from the name) */
	id?: string;
	category?: string;
	tags?: string[];
	triggers?: string[];
	/** Scaffold `execute.sh` and `execute.test.sh` (default: instructions only) */
	withScript?: boolean;
	/** Why no existing skill can be extended (required when one overlaps) */
	newBecause?: string;
	/** The calling agent */
	author?: string;
}

/** Result of a create. */
export interface CreateSkillResult {
	skillId: string;
	skillDir: string;
	files: string[];
	/** Skills it overlapped (empty unless `newBecause` was given) */
	overlapped: OverlapEntry[];
}

/** Result of a check. */
export interface SkillCheckResult {
	skillId: string;
	skillDir: string;
	/** True when there is no error */
	ok: boolean;
	errors: string[];
	warnings: string[];
	/** `passed`, `failed`, or `none` when the skill has no execute.test.sh */
	tests: 'passed' | 'failed' | 'none';
	testOutput?: string;
	findings: SkillScanFinding[];
}

/** Injectable dependencies. */
export interface SkillAuthoringDeps {
	/** Folder of skills made on this machine (default `~/.crewly/skills`) */
	userRoot?: string;
	/** Existing skills matching a text */
	find?: (query: string) => Promise<SkillCandidate[]>;
	/** Make the new skill visible (skill service + agents' catalog) */
	refresh?: () => Promise<void>;
	/** Run a command; resolves with its exit code and output */
	run?: (cmd: string, args: string[], cwd: string, timeoutMs: number) => Promise<{ code: number; output: string }>;
	now?: () => number;
}

/**
 * A kebab-case id from a name.
 *
 * @param name - Skill name
 * @returns Id, '' when the name has no latin letters or digits
 */
export function skillIdFromName(name: string): string {
	return (name || '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.replace(/^([0-9])/, 's-$1')
		.slice(0, A.MAX_ID_LENGTH)
		.replace(/-+$/g, '');
}

/**
 * How much an existing skill covers a new one, 0 to 1.
 *
 * `find-skill`'s ranking grows with the length of the query and expands
 * synonyms, so it cannot be compared against one threshold. This measures
 * coverage instead: the share of the new skill's name words that are words
 * of the existing skill's id, name or tags, and the share of its description
 * words found in the existing skill's text. A name that is fully covered, or
 * a description that mostly is, is an overlap; half of each together is too.
 *
 * @param fresh - The new skill's name and description
 * @param existing - An existing skill
 * @returns max(name coverage, description coverage, their mean + a bonus when both are substantial)
 *
 * @example
 * ```ts
 * overlapScore({ name: 'Weekly Report', description: '…' }, { id: 'weekly-marketing-report', … }); // 1
 * ```
 */
export function overlapScore(fresh: { name: string; description: string }, existing: Pick<SkillCandidate, 'id' | 'name' | 'tags' | 'description'>): number {
	const words = (text: string): string[] => tokenize(text).filter((t) => t.length >= 3 || /[^\x00-\x7f]/.test(t));
	const nameWords = new Set(words(`${existing.id.replace(/[-_]/g, ' ')} ${existing.name} ${existing.tags.join(' ')}`));
	const allText = `${existing.id} ${existing.name} ${existing.tags.join(' ')} ${existing.description}`.toLowerCase();
	const share = (tokens: string[], hit: (t: string) => boolean): number => (tokens.length ? tokens.filter(hit).length / tokens.length : 0);
	const freshName = [...new Set(words(fresh.name))];
	const freshDesc = [...new Set(words(fresh.description))];
	const nameCov = share(freshName, (t) => nameWords.has(t));
	const descCov = share(freshDesc, (t) => allText.includes(t));
	const both = nameCov >= 0.5 && descCov >= 0.4 ? (nameCov + descCov) / 2 + 0.2 : 0;
	return Math.min(1, Math.max(freshName.length >= 2 ? nameCov : nameCov * 0.6, freshDesc.length >= 6 ? descCov : 0, both));
}

/**
 * Run a command with a time limit.
 *
 * @param cmd - Program
 * @param args - Arguments
 * @param cwd - Working directory
 * @param timeoutMs - Limit
 * @returns Exit code (124 on timeout) and combined output
 */
function runCommand(cmd: string, args: string[], cwd: string, timeoutMs: number): Promise<{ code: number; output: string }> {
	return new Promise((resolve) => {
		execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, CREWLY_SKILL_CHECK: '1' } }, (error, stdout, stderr) => {
			const output = `${stdout ?? ''}${stderr ?? ''}`;
			if (!error) return resolve({ code: 0, output });
			const killed = (error as NodeJS.ErrnoException & { killed?: boolean }).killed === true;
			const code = typeof (error as { code?: unknown }).code === 'number' ? ((error as { code: number }).code) : 1;
			resolve({ code: killed ? 124 : code, output: killed ? `${output}\n(timed out after ${Math.round(timeoutMs / 1000)}s)` : output });
		});
	});
}

/** Creates and checks skills written by agents. */
export class SkillAuthoringService {
	private readonly userRoot: string;
	private readonly find: (query: string) => Promise<SkillCandidate[]>;
	private readonly refresh: () => Promise<void>;
	private readonly run: (cmd: string, args: string[], cwd: string, timeoutMs: number) => Promise<{ code: number; output: string }>;
	private readonly now: () => number;
	private readonly logger = LoggerService.getInstance().createComponentLogger('SkillAuthoring');

	/**
	 * @param deps - Injectable dependencies (all optional)
	 */
	constructor(deps: SkillAuthoringDeps = {}) {
		this.userRoot = deps.userRoot ?? path.join(os.homedir(), '.crewly', 'skills');
		this.find = deps.find ?? (async (query) => (await getSkillDiscoveryService().find(query, { probe: false, limit: A.OVERLAP_MAX_LISTED * 2 })).candidates);
		this.refresh =
			deps.refresh ??
			(async () => {
				await getSkillService().refresh().catch(() => undefined);
				await SkillCatalogService.getInstance().generateAgentCatalog().catch(() => undefined);
			});
		this.run = deps.run ?? runCommand;
		this.now = deps.now ?? Date.now;
	}

	/**
	 * Existing skills that cover the same need as a new one.
	 *
	 * @param name - New skill's name
	 * @param description - New skill's description
	 * @returns Overlapping skills, best match first
	 */
	async overlaps(name: string, description: string): Promise<OverlapEntry[]> {
		// Two searches (by name, by name + description) so a match on either is a candidate.
		const found = [...(await this.find(name).catch(() => [] as SkillCandidate[])), ...(await this.find(`${name} ${description}`).catch(() => [] as SkillCandidate[]))];
		const seen = new Set<string>();
		return found
			.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)))
			.map((c) => ({ c, score: overlapScore({ name, description }, c) }))
			.filter(({ score }) => score >= A.OVERLAP_MIN_SCORE)
			.sort((a, b) => b.score - a.score)
			.slice(0, A.OVERLAP_MAX_LISTED)
			.map(({ c, score }) => ({ id: c.id, name: c.name, description: c.description, ...(c.skillDir ? { skillDir: c.skillDir } : {}), installed: c.installed, score: Math.round(score * 100) / 100 }));
	}

	/**
	 * Scaffold a new skill, unless an existing one already covers it.
	 *
	 * @param input - Name, description and options
	 * @returns The new skill's folder and files
	 * @throws SkillAuthoringError `invalid`, `exists`, `overlap`
	 */
	async create(input: CreateSkillRequest): Promise<CreateSkillResult> {
		const name = (input.name ?? '').trim();
		const description = (input.description ?? '').replace(/\s+/g, ' ').trim();
		if (!name || description.length < 20) {
			throw new SkillAuthoringError('invalid', 'A skill needs a name and a description of at least 20 characters that says what it does AND when to use it (agents choose skills by the description).');
		}
		const skillId = (input.id ?? '').trim() || skillIdFromName(name);
		if (!ID.test(skillId) || skillId.length > A.MAX_ID_LENGTH) {
			throw new SkillAuthoringError('invalid', `"${skillId}" is not a valid skill id: use kebab-case (lower-case letters, digits, single dashes), at most ${A.MAX_ID_LENGTH} characters. Pass --id when the name is not in latin letters.`);
		}
		const skillDir = path.join(this.userRoot, skillId);
		if (await fs.stat(skillDir).then(() => true).catch(() => false)) {
			throw new SkillAuthoringError('exists', `A skill "${skillId}" already exists at ${skillDir}. Change that one (edit its SKILL.md / execute.sh, then run create-skill --check ${skillId}) instead of making another.`, { skillDir });
		}
		const newBecause = (input.newBecause ?? '').trim();
		const overlapped = await this.overlaps(name, description);
		if (overlapped.length > 0 && newBecause.length < 20) {
			const list = overlapped.map((o) => `- ${o.id}: ${o.description.slice(0, 140)}${o.skillDir ? ` (${o.skillDir})` : o.installed ? '' : ' (in the marketplace, not installed)'}`).join('\n');
			throw new SkillAuthoringError(
				'overlap',
				`Existing skills already cover this:\n${list}\n` +
					'Use one of them, or extend it (add the missing case to its SKILL.md / script) instead of adding a near-copy. ' +
					'Only if none can be extended, run create-skill again with --new-because "<which of these you looked at and why extending it does not work>" (20+ characters; it is recorded with the skill).',
				{ overlaps: overlapped },
			);
		}

		const files = ['SKILL.md'];
		await fs.mkdir(skillDir, { recursive: true });
		try {
			await fs.writeFile(path.join(skillDir, 'SKILL.md'), this.skillMd(skillId, name, description, input));
			if (input.withScript) {
				await fs.writeFile(path.join(skillDir, 'execute.sh'), EXECUTE_TEMPLATE.replace(/__ID__/g, skillId), { mode: 0o755 });
				await fs.writeFile(path.join(skillDir, 'execute.test.sh'), TEST_TEMPLATE.replace(/__ID__/g, skillId), { mode: 0o755 });
				files.push('execute.sh', 'execute.test.sh');
			}
			await fs.writeFile(
				path.join(skillDir, A.RECORD_FILE),
				`${JSON.stringify({ createdBy: input.author ?? 'unknown', createdAt: new Date(this.now()).toISOString(), ...(newBecause ? { newBecause, overlapped: overlapped.map((o) => o.id) } : {}) }, null, 2)}\n`,
			);
		} catch (error) {
			await fs.rm(skillDir, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}
		await this.refresh().catch(() => undefined);
		this.logger.info('Skill created by an agent', { skillId, author: input.author, withScript: !!input.withScript, overlapped: overlapped.map((o) => o.id) });
		return { skillId, skillDir, files, overlapped };
	}

	/**
	 * Check a skill made on this machine.
	 *
	 * @param skillId - Its id (folder name)
	 * @returns Errors, warnings, test result and scan findings
	 * @throws SkillAuthoringError `invalid`, `not_found`
	 */
	async check(skillId: string): Promise<SkillCheckResult> {
		if (!ID.test(skillId ?? '')) throw new SkillAuthoringError('invalid', `"${skillId}" is not a skill id.`);
		const skillDir = path.join(this.userRoot, skillId);
		const md = await fs.readFile(path.join(skillDir, 'SKILL.md'), 'utf-8').catch(() => null);
		if (md === null) throw new SkillAuthoringError('not_found', `No skill "${skillId}" was made on this machine (${skillDir} has no SKILL.md).`);

		const errors: string[] = [];
		const warnings: string[] = [];
		let fm: Record<string, unknown> = {};
		let body = '';
		try {
			const parsed = parseSkillMd(md);
			fm = parsed.frontmatter as Record<string, unknown>;
			body = parsed.body ?? '';
		} catch (error) {
			errors.push(`SKILL.md frontmatter does not parse: ${error instanceof Error ? error.message : String(error)}`);
		}
		const description = typeof fm.description === 'string' ? fm.description.trim() : '';
		if (typeof fm.name !== 'string' || !fm.name.trim()) errors.push('SKILL.md has no "name".');
		if (!description) errors.push('SKILL.md has no "description".');
		else if (description.length < 40) warnings.push('The description is short: say what the skill does and when to use it, since agents choose skills by it.');
		if (/\bTODO\b/.test(md)) errors.push('SKILL.md still has TODO placeholders from the template: replace them with the real steps.');
		if (body.trim().length < 80) warnings.push('SKILL.md has almost no instructions.');

		const hasScript = await fs.stat(path.join(skillDir, 'execute.sh')).then((s) => s.isFile()).catch(() => false);
		const hasTest = await fs.stat(path.join(skillDir, 'execute.test.sh')).then((s) => s.isFile()).catch(() => false);
		let tests: SkillCheckResult['tests'] = 'none';
		let testOutput: string | undefined;
		if (hasScript) {
			const syntax = await this.run('bash', ['-n', 'execute.sh'], skillDir, A.SYNTAX_TIMEOUT_MS);
			if (syntax.code !== 0) errors.push(`execute.sh has a syntax error: ${syntax.output.trim().slice(0, 300)}`);
			if (!hasTest) warnings.push('execute.sh has no execute.test.sh: add one so a change that breaks the skill is caught.');
		}
		if (hasTest) {
			const r = await this.run('bash', ['execute.test.sh'], skillDir, A.TEST_TIMEOUT_MS);
			tests = r.code === 0 ? 'passed' : 'failed';
			testOutput = r.output.slice(-A.TEST_OUTPUT_TAIL);
			if (r.code !== 0) errors.push(`execute.test.sh failed (exit ${r.code}).`);
		}

		const findings = await scanSkillDir(skillDir);
		const secrets = findings.filter((f) => f.kind === 'secret');
		const dangers = findings.filter((f) => f.kind === 'danger');
		if (secrets.length) errors.push(`A credential is written into the skill; read it from the environment instead:\n${formatFindings(secrets).join('\n')}`);
		if (dangers.length) warnings.push(`Commands a reader should know about before using or sharing the skill:\n${formatFindings(dangers).join('\n')}`);

		return { skillId, skillDir, ok: errors.length === 0, errors, warnings, tests, ...(testOutput !== undefined ? { testOutput } : {}), findings };
	}

	/**
	 * The scaffolded SKILL.md.
	 *
	 * @param skillId - Id
	 * @param name - Name
	 * @param description - Description
	 * @param input - Options
	 * @returns File text
	 */
	private skillMd(skillId: string, name: string, description: string, input: CreateSkillRequest): string {
		const list = (key: string, values?: string[]): string[] => {
			const v = (values ?? []).map((x) => String(x).trim()).filter(Boolean);
			return v.length ? [`${key}:`, ...v.map((x) => `  - ${JSON.stringify(x)}`)] : [];
		};
		const fm = [
			`id: ${skillId}`,
			`name: ${JSON.stringify(name)}`,
			`description: ${JSON.stringify(description)}`,
			`version: ${A.INITIAL_VERSION}`,
			`category: ${JSON.stringify((input.category ?? '').trim() || A.DEFAULT_CATEGORY)}`,
			'skillType: claude-skill',
			...(input.author ? [`author: ${JSON.stringify(input.author)}`] : []),
			...list('triggers', input.triggers),
			...list('tags', input.tags),
			...(input.withScript ? ['execution:', '  type: script', '  script:', '    file: execute.sh', '    interpreter: bash', '    timeoutMs: 60000'] : []),
		];
		const usage = input.withScript
			? ['## Usage', '', '```bash', `bash ${path.join(this.userRoot, skillId)}/execute.sh '{"input":"…"}'`, '```', '', 'TODO: document each parameter and what the script prints.']
			: ['## Steps', '', '1. TODO: the first step, as it is really done.', '2. TODO: …'];
		return ['---', ...fm, '---', '', `# ${name}`, '', '## When to use', '', 'TODO: the situations this skill is for, and when NOT to use it.', '', ...usage, '', '## Checks', '', 'TODO: how to tell the result is right before reporting it done.', ''].join('\n');
	}
}

const EXECUTE_TEMPLATE = `#!/bin/bash
# __ID__ — TODO: one line on what this script does.
#
# Usage:
#   bash execute.sh '{"input":"…"}'
#
# Prints one JSON object. Reads any credential from the environment; never
# write one into this file.
set -euo pipefail

INPUT="\${1:-}"
[ -n "$INPUT" ] || { echo '{"success":false,"error":"Usage: execute.sh {\\"input\\":\\"…\\"}"}'; exit 1; }
VALUE=$(printf '%s' "$INPUT" | jq -r '.input // empty')
[ -n "$VALUE" ] || { echo '{"success":false,"error":"input is required"}'; exit 1; }

# TODO: do the work.
jq -cn --arg input "$VALUE" '{success: true, input: $input}'
`;

const TEST_TEMPLATE = `#!/bin/bash
# Tests for __ID__. Run: bash execute.test.sh (create-skill --check runs it).
set -uo pipefail
DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
PASS=0; FAIL=0
check() { if [ "$2" = "$3" ]; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "FAIL: $1"; echo "  want: $3"; echo "  got:  $2"; fi; }

OUT=$(bash "$DIR/execute.sh" '{"input":"hello"}')
check "echoes the input" "$(printf '%s' "$OUT" | jq -r .input)" "hello"

OUT=$(bash "$DIR/execute.sh" '{}' || true)
check "refuses a missing input" "$(printf '%s' "$OUT" | jq -r .success)" "false"

echo "=== Results: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ]
`;

let authoringSingleton: SkillAuthoringService | null = null;

/**
 * The process-wide authoring service.
 *
 * @returns The service
 */
export function getSkillAuthoringService(): SkillAuthoringService {
	if (!authoringSingleton) authoringSingleton = new SkillAuthoringService();
	return authoringSingleton;
}
