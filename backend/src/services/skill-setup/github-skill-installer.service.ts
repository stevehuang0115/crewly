/**
 * Install a skill straight from a GitHub repository.
 *
 * The marketplace installer only reads Crewly's own repo, and by default
 * only `SKILL.md` + `execute.sh`. Skills other people publish (a folder with
 * a `SKILL.md`, usually with `scripts/` or reference files next to it) could
 * not be used. This installs such a folder:
 *
 * - **Source.** `owner/repo[/path][@ref]`, or a github.com URL
 *   (`https://github.com/owner/repo/tree/<ref>/<path>`). `path` is the folder
 *   that holds `SKILL.md` (default: the repo root).
 * - **Pinned.** The ref is resolved to a commit once; every file is fetched
 *   at that commit, and the commit and a sha256 of the files are recorded in
 *   `.crewly-source.json`. Nothing updates it later: a new version is a new
 *   install, approved again.
 * - **Whole folder, bounded.** Every regular file under the folder is
 *   installed (executable bits kept). Symlinks and submodules are skipped. A
 *   folder over {@link G.MAX_FILES} files or {@link G.MAX_TOTAL_BYTES} is refused.
 * - **Third-party, always: checked first.** The folder is downloaded to a
 *   holding folder and nothing in it is run. The install check reads it
 *   (install-precheck) and its card goes to the owner; the install stops
 *   there. When the owner allows it, the files are moved into place from
 *   that same folder, after their checksum is verified again. The owner's
 *   answer stands for that checksum only.
 *
 * The files are staged next to the install directory and moved into place
 * only when all of them arrived and `SKILL.md` is valid.
 *
 * @module services/skill-setup/github-skill-installer.service
 */

import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { SKILL_SETUP_CONSTANTS } from '../../constants.js';
import type { InstalledItemRecord, MarketplaceOperationResult } from '../../types/marketplace.types.js';
import { parseSkillMd } from '../../utils/skill-md-parser.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { LoggerService } from '../core/logger.service.js';
import { registerExternalSkill, resolveInstallFile } from '../marketplace/marketplace-installer.service.js';
import { getInstallPath } from '../marketplace/marketplace.service.js';
import { getInstallPrecheck, precheckHoldRoot } from '../install-precheck/install-precheck.wiring.js';
import type { InstallPrecheckService } from '../install-precheck/install-precheck.service.js';
import { cardBody, type PrecheckPublisher, type PrecheckVerdict } from '../install-precheck/precheck.rules.js';
import type { PrecheckPending } from '../install-precheck/precheck.store.js';
import { SkillInstallError } from './skill-install-job.service.js';
import { formatFindings, scanSkillDir } from './skill-scan.js';

const G = SKILL_SETUP_CONSTANTS.GITHUB;

/** A skill folder in a GitHub repo. */
export interface GithubSkillSource {
	owner: string;
	repo: string;
	/** Folder that holds SKILL.md, '' for the repo root (no leading or trailing slash) */
	path: string;
	/** Branch, tag or commit; undefined = the default branch */
	ref?: string;
}

/** Recorded in the installed folder. */
export interface GithubSkillSourceRecord extends GithubSkillSource {
	source: 'github';
	/** The commit every file was fetched at */
	commit: string;
	/** sha256 over the installed files (path + content, sorted by path) */
	checksum: string;
	installedAt: string;
	files: number;
}

/** Result of an install. */
export interface GithubInstallResult {
	skillId: string;
	name: string;
	description: string;
	installPath: string;
	commit: string;
	checksum: string;
	files: string[];
	/** Entries left out (symlinks, submodules) */
	skipped: string[];
	/** False when the skill has no execute.sh: its SKILL.md is the instructions */
	hasScript: boolean;
	/** Lines of the static scan (credentials, risky commands) to read before the first use; not a safety verdict */
	warnings: string[];
}

/** The folder is checked and waits for the owner; nothing was installed. */
export interface GithubInstallHeld {
	held: true;
	skillId: string;
	name: string;
	commit: string;
	checksum: string;
	verdict: PrecheckVerdict;
	/** Why the verdict is not `ok` */
	reasons: string[];
	/** The check, section by section (what the card shows) */
	check: string[];
	/** Card with the owner (null when the owner is the caller, or no card could be posted yet) */
	decisionId: string | null;
}

/** What a held install needs to be finished (kept with the pending answer). */
interface HeldInstall {
	src: GithubSkillSource;
	commit: string;
	files: Array<{ rel: string; executable: boolean }>;
	skipped: string[];
	description: string;
}

/** Request of an install. */
export interface GithubInstallInput {
	source: string;
	/** The caller holds an owner credential (dashboard) */
	ownerDashboard: boolean;
	/** Agent to tell when the owner answers the check */
	requesterSession?: string;
	/** Checksum the owner confirms after reading the check (owner callers only) */
	confirm?: string;
	/** The skill's name, typed to confirm a blocked skill (owner callers only) */
	confirmName?: string;
}

/** Injectable dependencies. */
export interface GithubSkillInstallerDeps {
	fetch?: typeof fetch;
	/** Install directory of a skill id */
	installPathFor?: (skillId: string) => string;
	/** Register the installed folder (manifest, catalog) */
	register?: (record: InstalledItemRecord) => Promise<MarketplaceOperationResult>;
	/** The install check (default: the process-wide one) */
	precheck?: () => InstallPrecheckService;
	/** Where checked folders wait for the owner (default: under the Crewly home) */
	holdRoot?: () => string;
	/** GitHub token (default: the {@link G.TOKEN_ENV} env var) */
	token?: () => string | undefined;
	now?: () => number;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Parse `owner/repo[/path][@ref]` or a github.com URL.
 *
 * @param input - What the caller typed
 * @returns The source, or null when it is not a GitHub skill source
 *
 * @example
 * ```ts
 * parseGithubSkillSource('anthropics/skills/skills/pdf@main');
 * // → { owner: 'anthropics', repo: 'skills', path: 'skills/pdf', ref: 'main' }
 * parseGithubSkillSource('https://github.com/anthropics/skills/tree/main/skills/pdf');
 * // → the same
 * ```
 */
export function parseGithubSkillSource(input: string): GithubSkillSource | null {
	let text = (input ?? '').trim();
	if (!text) return null;
	let ref: string | undefined;
	const url = /^https?:\/\/(?:www\.)?github\.com\/(.+)$/i.exec(text);
	if (url) {
		const parts = url[1].replace(/[?#].*$/, '').replace(/\.git$/, '').split('/').filter(Boolean);
		if (parts.length < 2) return null;
		// /owner/repo/tree/<ref>/<path…> (a ref with a slash cannot be told from a path here: pass `@ref` for those)
		if (parts[2] === 'tree' || parts[2] === 'blob') {
			ref = parts[3];
			text = [parts[0], parts[1], ...parts.slice(4)].join('/');
			if (parts[2] === 'blob') text = text.replace(/\/?SKILL\.md$/i, '');
		} else {
			text = parts.join('/');
		}
	}
	const at = text.lastIndexOf('@');
	if (at > 0) {
		ref = text.slice(at + 1) || ref;
		text = text.slice(0, at);
	}
	const [owner, repoRaw, ...rest] = text.split('/').filter(Boolean);
	const repo = repoRaw?.replace(/\.git$/, '');
	if (!owner || !repo || !NAME.test(owner) || !NAME.test(repo)) return null;
	if (rest.some((seg) => seg === '..' || seg === '.')) return null;
	if (ref !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(ref)) return null;
	return { owner, repo, path: rest.join('/'), ...(ref ? { ref } : {}) };
}

/**
 * The local id of a skill installed from GitHub: `gh-<owner>-<repo>-<folder>`.
 *
 * @param src - Source
 * @returns Id (lower case, `[a-z0-9-]`)
 */
export function githubSkillId(src: GithubSkillSource): string {
	const folder = src.path ? path.posix.basename(src.path) : '';
	const parts = [src.owner, src.repo, ...(folder && folder.toLowerCase() !== src.repo.toLowerCase() ? [folder] : [])];
	return G.ID_PREFIX + parts.join('-').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** One entry of a git tree. */
interface TreeEntry {
	path: string;
	mode: string;
	type: string;
	size?: number;
}

/** Installs skills from GitHub repositories. */
export class GithubSkillInstallerService {
	private readonly fetchFn: typeof fetch;
	private readonly installPathFor: (skillId: string) => string;
	private readonly register: (record: InstalledItemRecord) => Promise<MarketplaceOperationResult>;
	private readonly precheck: () => InstallPrecheckService;
	private readonly holdRoot: () => string;
	private readonly token: () => string | undefined;
	private readonly now: () => number;
	private readonly logger = LoggerService.getInstance().createComponentLogger('GithubSkillInstaller');

	/**
	 * @param deps - Injectable dependencies (all optional)
	 */
	constructor(deps: GithubSkillInstallerDeps = {}) {
		this.fetchFn = deps.fetch ?? fetch;
		this.installPathFor = deps.installPathFor ?? ((id) => getInstallPath('skill', id));
		this.register = deps.register ?? registerExternalSkill;
		this.precheck = deps.precheck ?? getInstallPrecheck;
		this.holdRoot = deps.holdRoot ?? (() => precheckHoldRoot(getCrewlyHomePath()));
		this.token = deps.token ?? (() => process.env[G.TOKEN_ENV]?.trim() || undefined);
		this.now = deps.now ?? Date.now;
	}

	/**
	 * Check a skill folder from GitHub and install it when the owner has
	 * allowed exactly this content; otherwise it waits for the owner.
	 *
	 * @param input - Source and who is asking
	 * @returns What was installed, or what waits for the owner (`held`)
	 * @throws SkillInstallError `invalid_setup` (bad source / not a skill / too large),
	 *   `not_found` (repo, ref or folder missing), `owner_declined`
	 */
	async install(input: GithubInstallInput): Promise<GithubInstallResult | GithubInstallHeld> {
		const src = parseGithubSkillSource(input.source);
		if (!src) {
			throw new SkillInstallError('invalid_setup', `"${input.source}" is not a GitHub skill source. Use owner/repo/path-to-skill-folder[@ref] or a github.com URL of the folder that holds SKILL.md.`);
		}
		const skillId = githubSkillId(src);
		const commit = await this.resolveCommit(src);
		const { files, skipped } = await this.listFiles(src, commit);
		const root = this.holdRoot();
		const staging = path.join(root, `${skillId}.${process.pid}.${this.now()}.tmp`);
		const hash = createHash('sha256');
		let held = staging;
		try {
			await fs.mkdir(staging, { recursive: true });
			for (const f of files) {
				const target = resolveInstallFile(staging, f.rel);
				if (!target) throw new SkillInstallError('invalid_setup', `Refusing ${f.rel}: its path is outside the skill folder.`);
				const content = await this.download(src, commit, f.full);
				hash.update(`${f.rel}\0${content.length}\0`).update(content);
				await fs.mkdir(path.dirname(target), { recursive: true });
				// Not executable while held: nothing here runs before the owner answers.
				await fs.writeFile(target, content, { mode: 0o644 });
			}
			const meta = await this.readSkillMeta(staging, src);
			const checksum = hash.digest('hex');
			held = path.join(root, checksum);
			await fs.rm(held, { recursive: true, force: true });
			await fs.rename(staging, held);

			const where = `github.com/${src.owner}/${src.repo}${src.path ? `/${src.path}` : ''} @ ${commit.slice(0, 12)}`;
			const install: HeldInstall = { src, commit, files: files.map((f) => ({ rel: f.rel, executable: f.executable })), skipped, description: meta.description };
			const publisher = await this.lookupPublisher(src.owner);
			const precheck = this.precheck();
			const outcome = await precheck.submit({
				kind: 'github',
				checksum,
				id: skillId,
				name: meta.name,
				description: meta.description,
				source: where,
				publisher,
				dir: held,
				leftOut: skipped,
				install: install as unknown as Record<string, unknown>,
				...(input.requesterSession ? { requesterSession: input.requesterSession } : {}),
				owner: input.ownerDashboard,
				...(input.confirm ? { confirm: input.confirm } : {}),
				...(input.confirmName ? { confirmName: input.confirmName } : {}),
			});
			if (outcome.state === 'declined') {
				if (!precheck.isWaiting(checksum)) await fs.rm(held, { recursive: true, force: true }).catch(() => undefined);
				throw new SkillInstallError('owner_declined', `The owner declined this version of ${meta.name} (${where}) on ${outcome.at.slice(0, 10)}, so it is not installed and they are not asked again. Carry on without it; a different version is checked afresh.`);
			}
			if (outcome.state === 'waiting') {
				// The owner's own request keeps no folder: they confirm with the checksum and it is fetched again.
				if (input.ownerDashboard && !precheck.isWaiting(checksum)) await fs.rm(held, { recursive: true, force: true }).catch(() => undefined);
				this.logger.info('GitHub skill held for the owner', { skillId, commit, verdict: outcome.result.verdict, decisionId: outcome.decisionId });
				return {
					held: true,
					skillId,
					name: meta.name,
					commit,
					checksum,
					verdict: outcome.result.verdict,
					reasons: outcome.result.reasons,
					check: cardBody({ name: meta.name, description: meta.description, publisher, inspection: outcome.inspection, leftOut: skipped, now: this.now(), source: where, result: outcome.result }),
					decisionId: outcome.decisionId,
				};
			}
			return await this.place(skillId, meta.name, held, checksum, install, outcome.by);
		} catch (error) {
			await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * Finish an install the owner allowed on its card (the `github` finisher
	 * of the install check).
	 *
	 * @param pending - What waited
	 * @param checksum - Checksum the owner answered for
	 * @returns One line for the agent that asked
	 * @throws When the held files are gone or no longer match the checksum
	 */
	async finishHeld(pending: PrecheckPending, checksum: string): Promise<{ message: string }> {
		const r = await this.place(pending.id, pending.name, pending.dir, checksum, pending.install as unknown as HeldInstall, pending.decisionId || 'owner');
		return {
			message: r.hasScript
				? `It is at ${r.installPath}. Read its SKILL.md, then run: bash ${r.installPath}/execute.sh`
				: `It is at ${r.installPath} and has no execute.sh: read ${r.installPath}/SKILL.md and follow it.`,
		};
	}

	/**
	 * Move checked files into place: only when they still match the checksum
	 * the owner answered for.
	 *
	 * @param skillId - Local id
	 * @param name - Skill name
	 * @param held - Folder with the checked files
	 * @param checksum - Expected checksum
	 * @param install - What was downloaded
	 * @param by - Card (or `owner`) that allowed it
	 * @returns What was installed
	 */
	private async place(skillId: string, name: string, held: string, checksum: string, install: HeldInstall, by: string): Promise<GithubInstallResult> {
		const hash = createHash('sha256');
		for (const f of install.files) {
			const target = resolveInstallFile(held, f.rel);
			if (!target) throw new SkillInstallError('invalid_setup', `Refusing ${f.rel}: its path is outside the skill folder.`);
			const content = await fs.readFile(target).catch(() => null);
			if (!content) throw new Error(`the checked files are gone (${f.rel}); ask for the install again`);
			hash.update(`${f.rel}\0${content.length}\0`).update(content);
		}
		if (hash.digest('hex') !== checksum) throw new Error('the held files no longer match what was checked; not installing. Ask for the install again');
		for (const f of install.files) {
			if (f.executable) await fs.chmod(path.join(held, f.rel), 0o755);
		}
		const { src, commit } = install;
		const installPath = this.installPathFor(skillId);
		const record: GithubSkillSourceRecord = { source: 'github', ...src, commit, checksum, installedAt: new Date(this.now()).toISOString(), files: install.files.length };
		await fs.writeFile(path.join(held, G.SOURCE_FILE), `${JSON.stringify(record, null, 2)}\n`);
		await fs.rm(installPath, { recursive: true, force: true });
		await fs.mkdir(path.dirname(installPath), { recursive: true });
		await fs.rename(held, installPath).catch(async (err: NodeJS.ErrnoException) => {
			if (err.code !== 'EXDEV') throw err;
			await fs.cp(held, installPath, { recursive: true });
			await fs.rm(held, { recursive: true, force: true });
		});
		const registered = await this.register({
			id: skillId,
			type: 'skill',
			name,
			version: commit.slice(0, 12),
			installedAt: record.installedAt,
			installPath,
			checksum: `sha256:${checksum}`,
		});
		if (!registered.success) throw new Error(registered.message);
		this.logger.info('Installed a skill from GitHub', { skillId, repo: `${src.owner}/${src.repo}`, path: src.path, commit, files: install.files.length, allowedBy: by });
		return {
			skillId,
			name,
			description: install.description,
			installPath,
			commit,
			checksum: `sha256:${checksum}`,
			files: install.files.map((f) => f.rel),
			skipped: install.skipped,
			hasScript: install.files.some((f) => f.rel === 'execute.sh'),
			warnings: formatFindings(await scanSkillDir(installPath)),
		};
	}

	/**
	 * Who the publishing account is, as GitHub tells it.
	 *
	 * @param login - Account
	 * @returns The account, with `lookupError` when GitHub did not answer
	 */
	private async lookupPublisher(login: string): Promise<PrecheckPublisher> {
		try {
			const res = await this.api(`/users/${encodeURIComponent(login)}`, 'application/vnd.github+json');
			if (!res.ok) return { login, host: 'GitHub', lookupError: `GitHub answered ${res.status}` };
			const body = (await res.json()) as { type?: unknown; created_at?: unknown };
			if (typeof body.created_at !== 'string') return { login, host: 'GitHub', lookupError: 'GitHub gave no creation date' };
			return { login, host: 'GitHub', ...(typeof body.type === 'string' ? { type: body.type } : {}), createdAt: body.created_at };
		} catch (error) {
			return { login, host: 'GitHub', lookupError: error instanceof Error ? error.message.slice(0, 80) : 'request failed' };
		}
	}

	/**
	 * Resolve the ref (or the default branch) to a commit sha.
	 *
	 * @param src - Source
	 * @returns 40-hex commit sha
	 */
	private async resolveCommit(src: GithubSkillSource): Promise<string> {
		const res = await this.api(`/repos/${src.owner}/${src.repo}/commits/${encodeURIComponent(src.ref ?? 'HEAD')}`, 'application/vnd.github.sha');
		if (res.status === 404 || res.status === 422) {
			throw new SkillInstallError('not_found', `GitHub has no ${src.owner}/${src.repo}${src.ref ? ` at "${src.ref}"` : ''} (or it is private and no ${G.TOKEN_ENV} is set).`);
		}
		if (!res.ok) throw new Error(this.httpError(res, 'resolving the commit'));
		const sha = (await res.text()).trim();
		if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('GitHub returned no commit sha');
		return sha;
	}

	/**
	 * The regular files under the skill folder at a commit.
	 *
	 * @param src - Source
	 * @param commit - Commit sha
	 * @returns Files (path in the repo, path in the skill folder, executable bit) and skipped entries
	 */
	private async listFiles(src: GithubSkillSource, commit: string): Promise<{ files: Array<{ full: string; rel: string; executable: boolean }>; skipped: string[] }> {
		const res = await this.api(`/repos/${src.owner}/${src.repo}/git/trees/${commit}?recursive=1`, 'application/vnd.github+json');
		if (!res.ok) throw new Error(this.httpError(res, 'listing the files'));
		const body = (await res.json()) as { tree?: TreeEntry[]; truncated?: boolean };
		const prefix = src.path ? `${src.path}/` : '';
		const under = (body.tree ?? []).filter((e) => e.path.startsWith(prefix) && e.type !== 'tree');
		const where = `${src.owner}/${src.repo}${src.path ? `/${src.path}` : ''}`;
		if (!under.some((e) => e.path === `${prefix}SKILL.md` && e.type === 'blob')) {
			if (body.truncated) throw new SkillInstallError('invalid_setup', `${src.owner}/${src.repo} is too large to list; cannot confirm ${where} holds a SKILL.md.`);
			const found = (body.tree ?? []).filter((e) => e.type === 'blob' && /(^|\/)SKILL\.md$/.test(e.path)).map((e) => path.posix.dirname(e.path)).slice(0, 12);
			throw new SkillInstallError('not_found', `${where} has no SKILL.md, so it is not a skill folder.${found.length ? ` Folders with a SKILL.md in this repo: ${found.map((f) => (f === '.' ? '(repo root)' : f)).join(', ')}.` : ''}`);
		}
		const skipped: string[] = [];
		const files: Array<{ full: string; rel: string; executable: boolean }> = [];
		let bytes = 0;
		for (const e of under) {
			const rel = e.path.slice(prefix.length);
			// Without a path the repo root is the skill: leave out the repo's own housekeeping.
			if (rel.startsWith('.git/') || rel.startsWith('.github/')) continue;
			if (e.type !== 'blob' || e.mode === '120000') {
				skipped.push(rel);
				continue;
			}
			bytes += e.size ?? 0;
			files.push({ full: e.path, rel, executable: e.mode === '100755' });
		}
		if (files.length > G.MAX_FILES || bytes > G.MAX_TOTAL_BYTES) {
			throw new SkillInstallError('invalid_setup', `${where} has ${files.length} files (${Math.round(bytes / 1024)} KB); a skill folder may hold at most ${G.MAX_FILES} files and ${Math.round(G.MAX_TOTAL_BYTES / 1024 / 1024)} MB. Point at the skill's own folder, not the whole repo.`);
		}
		return { files, skipped };
	}

	/**
	 * Fetch one file at the pinned commit.
	 *
	 * @param src - Source
	 * @param commit - Commit sha
	 * @param full - Path in the repo
	 * @returns Content
	 */
	private async download(src: GithubSkillSource, commit: string, full: string): Promise<Buffer> {
		const url = `${G.RAW_BASE}/${src.owner}/${src.repo}/${commit}/${full.split('/').map(encodeURIComponent).join('/')}`;
		const token = this.token();
		const res = await this.fetchFn(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(G.REQUEST_TIMEOUT_MS) });
		if (!res.ok) throw new Error(`Failed to download ${full}: ${res.status} ${res.statusText}`);
		return Buffer.from(await res.arrayBuffer());
	}

	/**
	 * Name and description from the staged SKILL.md.
	 *
	 * @param dir - Staged folder
	 * @param src - Source (for the message)
	 * @returns Name and description
	 * @throws SkillInstallError `invalid_setup` when either is missing
	 */
	private async readSkillMeta(dir: string, src: GithubSkillSource): Promise<{ name: string; description: string }> {
		let fm: Record<string, unknown> = {};
		try {
			fm = parseSkillMd(await fs.readFile(path.join(dir, 'SKILL.md'), 'utf-8')).frontmatter as Record<string, unknown>;
		} catch {
			fm = {};
		}
		const name = typeof fm.name === 'string' ? fm.name.trim() : '';
		const description = typeof fm.description === 'string' ? fm.description.trim() : '';
		if (!name || !description) {
			throw new SkillInstallError('invalid_setup', `The SKILL.md in ${src.owner}/${src.repo}${src.path ? `/${src.path}` : ''} has no "name" and "description" in its frontmatter, so it cannot be listed for agents.`);
		}
		return { name, description };
	}

	/**
	 * Call the GitHub API.
	 *
	 * @param route - Path under the API base
	 * @param accept - Accept header
	 * @returns Response
	 */
	private api(route: string, accept: string): Promise<Response> {
		const token = this.token();
		return this.fetchFn(`${G.API_BASE}${route}`, {
			headers: { Accept: accept, 'User-Agent': 'crewly', 'X-GitHub-Api-Version': '2022-11-28', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
			signal: AbortSignal.timeout(G.REQUEST_TIMEOUT_MS),
		});
	}

	/**
	 * Message for a failed GitHub call.
	 *
	 * @param res - Response
	 * @param doing - What was being done
	 * @returns Message
	 */
	private httpError(res: Response, doing: string): string {
		const limited = res.status === 403 || res.status === 429;
		return `GitHub answered ${res.status} while ${doing}${limited ? ` (rate limit; set ${G.TOKEN_ENV} in service.env to raise it, or try again later)` : ''}.`;
	}
}

let installerSingleton: GithubSkillInstallerService | null = null;

/**
 * The process-wide installer.
 *
 * @returns The service
 */
export function getGithubSkillInstallerService(): GithubSkillInstallerService {
	if (!installerSingleton) {
		const svc = new GithubSkillInstallerService();
		getInstallPrecheck().registerFinisher('github', (pending, checksum) => svc.finishHeld(pending, checksum));
		installerSingleton = svc;
	}
	return installerSingleton;
}
