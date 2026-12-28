import * as fs from 'fs';
import * as path from 'path';
import { PromptModule, ModuleConfig } from './prompt-module.interface.js';

/** Longest team soul put in a prompt, in characters. */
export const TEAM_SOUL_MAX_CHARS = 2400;
/** Longest parent-team soul put in a prompt, in characters. */
export const TEAM_SOUL_PARENT_MAX_CHARS = 700;

/** What a lead is asked to write when the team has no soul file. */
const SOUL_OUTLINE = [
	'- **What we are here to do**: the outcome this team exists for, in one or two sentences.',
	'- **What we do with what reaches us**: when a link, an idea or a piece of news comes in, what does this team make of it?',
	'- **What we do not do**: work that belongs to another team, and things we refuse to ship.',
	'- **What good looks like here**: the bar, in this team\'s own words.',
];

/** The part of a stored team this module reads. */
interface StoredTeam {
	name?: string;
	charter?: string;
	mission?: string;
	description?: string;
}

/**
 * Team soul module: what the agent's team is for, in the team's own words
 * (specs/2026-12-28-team-soul.md).
 *
 * An agent's soul says who the agent is. Nothing told a member what its team
 * is for: the charter is only shown to the orchestrator, for routing. So the
 * same link dropped on a marketing team and on an engineering team was read
 * by the same generic role prompt. With a team soul each member reads what
 * arrives the way its team would.
 *
 * Resolution, for the agent's team:
 *   1. `~/.crewly/teams/{teamId}/soul.md`
 *   2. the team's charter, else its mission, else its description
 * A parent team's soul file (nearest ancestor that has one) is shown first,
 * shortened, so a sub-team works inside its parent's purpose.
 *
 * Priority 2.2: right after the agent's own soul (2), before the expert
 * profile (2.5). Kept in every profile; not compactable, it is short and it
 * decides what the agent does with everything else.
 */
export class TeamSoulModule implements PromptModule {
	name = 'team_soul';
	priority = 2.2;
	maxTokens = 900;
	compactable = false;

	/**
	 * @param homeDir - Where `.crewly` lives (tests pass a temp folder)
	 */
	constructor(private readonly homeDir: () => string = () => process.env.HOME || process.env.USERPROFILE || '/tmp') {}

	/**
	 * Only agents on a team have a team soul.
	 *
	 * @param config - Module configuration
	 * @returns True when the agent has a team
	 */
	shouldInclude(config: ModuleConfig): boolean {
		return !!config.teamId && !config.evalMode;
	}

	/**
	 * Build the section; empty when the team says nothing about itself.
	 *
	 * @param config - Module configuration
	 * @returns Markdown, or ''
	 */
	async build(config: ModuleConfig): Promise<string> {
		const teamId = config.teamId;
		if (!teamId || !this.safeId(teamId)) return '';
		const team = this.readTeam(teamId);
		const name = team.name?.trim() || 'your team';
		const soul = this.readText(this.soulPath(teamId));
		const fallback = [team.charter, team.mission, team.description].map((t) => (typeof t === 'string' ? t.trim() : '')).find((t) => t.length > 0) ?? '';
		const own = soul ?? fallback;
		const parent = this.parentSoul(config.teamAncestorIds ?? []);
		if (!own && !parent && !config.canDelegate) return '';

		const lines: string[] = [`## Your Team's Soul: ${name}`, ''];
		lines.push(
			'This is what your team is for. The same message means different work to different teams: read whatever reaches you the way **this** team would, and hand over what belongs to another team instead of doing it yourself.',
			'',
		);
		if (parent) {
			lines.push(`**Part of ${parent.name}:**`, this.cap(parent.text, TEAM_SOUL_PARENT_MAX_CHARS), '');
		}
		if (own) {
			if (!soul) lines.push('_From the team\'s charter; the team has no soul file yet._', '');
			lines.push(this.cap(own, TEAM_SOUL_MAX_CHARS));
		} else {
			lines.push('_This team has not said what it is for._');
		}
		if (!soul && config.canDelegate) {
			lines.push(
				'',
				`**You lead this team: write its soul.** Put it in \`${this.soulPath(teamId)}\` (plain Markdown, under ${TEAM_SOUL_MAX_CHARS} characters) when you next have a quiet moment, and mention it in your next report to the owner; do not send a message only for this. Every member reads it at the start of each conversation. Cover:`,
				...SOUL_OUTLINE,
			);
		}
		return lines.join('\n');
	}

	/** Team ids are folder names: nothing that could leave the teams folder. */
	private safeId(id: string): boolean {
		return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes('..');
	}

	private teamDir(teamId: string): string {
		return path.join(this.homeDir(), '.crewly', 'teams', teamId);
	}

	private soulPath(teamId: string): string {
		return path.join(this.teamDir(teamId), 'soul.md');
	}

	/** The nearest ancestor that has a soul file. */
	private parentSoul(ancestorIds: readonly string[]): { name: string; text: string } | null {
		for (const id of ancestorIds) {
			if (!this.safeId(id)) continue;
			const text = this.readText(this.soulPath(id));
			if (text) return { name: this.readTeam(id).name?.trim() || 'the parent team', text };
		}
		return null;
	}

	private readTeam(teamId: string): StoredTeam {
		try {
			const raw = JSON.parse(fs.readFileSync(path.join(this.teamDir(teamId), 'config.json'), 'utf-8'));
			return raw && typeof raw === 'object' ? (raw as StoredTeam) : {};
		} catch {
			return {};
		}
	}

	private readText(filePath: string): string | null {
		try {
			const text = fs.readFileSync(filePath, 'utf-8').trim();
			return text.length > 0 ? text : null;
		} catch {
			return null;
		}
	}

	private cap(text: string, max: number): string {
		return text.length <= max ? text : `${text.slice(0, max).trimEnd()}\n\n_(shortened: keep the team soul under ${max} characters)_`;
	}
}
