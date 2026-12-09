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
 * - **Third-party, always.** The owner installs it from the dashboard, or an
 *   agent passes `approvedByOwner` and an owner chat message that names the
 *   repo or the skill must exist (`isOwnerSourceApproval`).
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
import { getChatV2Service } from '../chat-v2/chat-v2.singleton.js';
import { LoggerService } from '../core/logger.service.js';
import { registerExternalSkill, resolveInstallFile } from '../marketplace/marketplace-installer.service.js';
import { getInstallPath } from '../marketplace/marketplace.service.js';
import { isOwnerSourceApproval, SkillInstallError } from './skill-install-job.service.js';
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

/** Request of an install. */
export interface GithubInstallInput {
	source: string;
	/** The caller holds an owner credential (dashboard) */
	ownerDashboard: boolean;
	/** An agent says the owner approved in chat (verified against the chat history) */
	approvedByOwner: boolean;
}

/** Injectable dependencies. */
export interface GithubSkillInstallerDeps {
	fetch?: typeof fetch;
	/** Install directory of a skill id */
	installPathFor?: (skillId: string) => string;
	/** Register the installed folder (manifest, catalog) */
	register?: (record: InstalledItemRecord) => Promise<MarketplaceOperationResult>;
	/** Owner-authored chat messages since a time (throws when chat is unreadable) */
	recentOwnerMessages?: (sinceMs: number) => string[];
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
	private readonly recentOwnerMessages: (sinceMs: number) => string[];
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
		this.recentOwnerMessages = deps.recentOwnerMessages ?? ((since) => getChatV2Service().getRecentOwnerMessageContents(since));
		this.token = deps.token ?? (() => process.env[G.TOKEN_ENV]?.trim() || undefined);
		this.now = deps.now ?? Date.now;
	}

	/**
	 * Install a skill folder from GitHub.
	 *
	 * @param input - Source and who is asking
	 * @returns What was installed
	 * @throws SkillInstallError `invalid_setup` (bad source / not a skill / too large),
	 *   `not_found` (repo, ref or folder missing), `owner_approval_*`
	 */
	async install(input: GithubInstallInput): Promise<GithubInstallResult> {
		const src = parseGithubSkillSource(input.source);
		if (!src) {
			throw new SkillInstallError('invalid_setup', `"${input.source}" is not a GitHub skill source. Use owner/repo/path-to-skill-folder[@ref] or a github.com URL of the folder that holds SKILL.md.`);
		}
		const skillId = githubSkillId(src);
		const evidence = this.checkApproval(src, skillId, input);

		const commit = await this.resolveCommit(src);
		const { files, skipped } = await this.listFiles(src, commit);
		const installPath = this.installPathFor(skillId);
		const staging = `${installPath}.staging`;
		await fs.rm(staging, { recursive: true, force: true });
		const hash = createHash('sha256');
		try {
			await fs.mkdir(staging, { recursive: true });
			for (const f of files) {
				const target = resolveInstallFile(staging, f.rel);
				if (!target) throw new SkillInstallError('invalid_setup', `Refusing ${f.rel}: its path is outside the skill folder.`);
				const content = await this.download(src, commit, f.full);
				hash.update(`${f.rel}\0${content.length}\0`).update(content);
				await fs.mkdir(path.dirname(target), { recursive: true });
				await fs.writeFile(target, content, { mode: f.executable ? 0o755 : 0o644 });
			}
			const meta = await this.readSkillMeta(staging, src);
			const checksum = hash.digest('hex');
			const record: GithubSkillSourceRecord = { source: 'github', ...src, commit, checksum, installedAt: new Date(this.now()).toISOString(), files: files.length };
			await fs.writeFile(path.join(staging, G.SOURCE_FILE), `${JSON.stringify(record, null, 2)}\n`);
			await fs.rm(installPath, { recursive: true, force: true });
			await fs.rename(staging, installPath);
			const registered = await this.register({
				id: skillId,
				type: 'skill',
				name: meta.name,
				version: commit.slice(0, 12),
				installedAt: record.installedAt,
				installPath,
				checksum: `sha256:${checksum}`,
			});
			if (!registered.success) throw new Error(registered.message);
			this.logger.info('Installed a skill from GitHub', { skillId, repo: `${src.owner}/${src.repo}`, path: src.path, commit, files: files.length, approvedBy: evidence ? evidence.slice(0, 200) : 'owner dashboard' });
			return {
				skillId,
				name: meta.name,
				description: meta.description,
				installPath,
				commit,
				checksum: `sha256:${checksum}`,
				files: files.map((f) => f.rel),
				skipped,
				hasScript: files.some((f) => f.rel === 'execute.sh'),
				warnings: formatFindings(await scanSkillDir(installPath).catch(() => [])),
			};
		} catch (error) {
			await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * The trust rule: the owner's dashboard, or an agent with an owner chat
	 * message that names the repo or the skill.
	 *
	 * @param src - Source
	 * @param skillId - Local id
	 * @param input - Request
	 * @returns The approving message (undefined for the dashboard)
	 * @throws SkillInstallError when approval is missing
	 */
	private checkApproval(src: GithubSkillSource, skillId: string, input: GithubInstallInput): string | undefined {
		if (input.ownerDashboard) return undefined;
		const repo = `${src.owner}/${src.repo}`;
		const where = `${repo}${src.path ? `/${src.path}` : ''}`;
		const who = `"${where}" is third-party code from GitHub`;
		const cmd = `install-skill --repo ${where}${src.ref ? `@${src.ref}` : ''} --approved-by-owner`;
		if (!input.approvedByOwner) {
			throw new SkillInstallError(
				'owner_approval_required',
				`${who}, so it is not installed automatically. Ask the owner in chat whether to install it: name the repo (${repo}), say what the skill does and why an existing skill does not cover it. Only after they say yes, run: ${cmd}`,
				{ official: false },
			);
		}
		let messages: string[];
		try {
			messages = this.recentOwnerMessages(this.now() - SKILL_SETUP_CONSTANTS.OWNER_APPROVAL_LOOKBACK_MS);
		} catch (error) {
			throw new SkillInstallError('owner_approval_unverifiable', `${who}. --approved-by-owner could not be checked because the owner's chat history is unreadable (${error instanceof Error ? error.message : String(error)}); not installing.`);
		}
		const names = [repo, src.repo, ...(src.path ? [path.posix.basename(src.path)] : []), skillId];
		const evidence = messages.find((m) => isOwnerSourceApproval(m, names));
		if (!evidence) {
			const hours = Math.round(SKILL_SETUP_CONSTANTS.OWNER_APPROVAL_LOOKBACK_MS / 3_600_000);
			throw new SkillInstallError(
				'owner_approval_not_found',
				`${who}. --approved-by-owner was passed, but no owner message in the last ${hours}h approves it by name. Ask the owner in chat first (name ${repo}); run this again after they say yes.`,
			);
		}
		return evidence;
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
	if (!installerSingleton) installerSingleton = new GithubSkillInstallerService();
	return installerSingleton;
}
