/**
 * Tests for the team soul module: what an agent is told its team is for.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TeamSoulModule, TEAM_SOUL_MAX_CHARS } from './team-soul.module.js';
import { PromptAssemblyService } from './prompt-assembly.service.js';
import type { ModuleConfig } from './prompt-module.interface.js';

describe('TeamSoulModule', () => {
	let home: string;
	let mod: TeamSoulModule;

	const config = (overrides: Partial<ModuleConfig> = {}): ModuleConfig => ({
		sessionName: 'mk-luna',
		memberId: 'member-1',
		role: 'developer',
		teamId: 'team-mk',
		agentSkillsPath: '/tmp/skills',
		tlSkillsPath: '/tmp/tl-skills',
		projectRoot: '/tmp/project',
		...overrides,
	});
	const teamDir = (id: string) => path.join(home, '.crewly', 'teams', id);
	const team = (id: string, data: Record<string, unknown>) => {
		fs.mkdirSync(teamDir(id), { recursive: true });
		fs.writeFileSync(path.join(teamDir(id), 'config.json'), JSON.stringify({ id, ...data }));
	};
	const soul = (id: string, text: string) => {
		fs.mkdirSync(teamDir(id), { recursive: true });
		fs.writeFileSync(path.join(teamDir(id), 'soul.md'), text);
	};

	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), 'team-soul-'));
		mod = new TeamSoulModule(() => home);
	});

	afterEach(() => {
		fs.rmSync(home, { recursive: true, force: true });
	});

	it('sits right after the agent\'s own soul and is registered by default', () => {
		expect(mod).toMatchObject({ name: 'team_soul', priority: 2.2, compactable: false });
		const names = new PromptAssemblyService().getModules().map((m) => m.name);
		expect(names).toContain('team_soul');
	});

	it('is for agents on a team, and left out of eval runs', () => {
		expect(mod.shouldInclude(config())).toBe(true);
		expect(mod.shouldInclude(config({ teamId: undefined }))).toBe(false);
		expect(mod.shouldInclude(config({ evalMode: true }))).toBe(false);
	});

	it('two teams given the same message read different souls', async () => {
		team('team-mk', { name: 'Marketing' });
		soul('team-mk', 'We turn what happens in the market into posts that bring people to the product.');
		team('team-eng', { name: 'Engineering' });
		soul('team-eng', 'We ship and keep the product working. News is a reason to check our own code.');
		const mk = await mod.build(config());
		const eng = await mod.build(config({ teamId: 'team-eng' }));
		expect(mk).toContain("## Your Team's Soul: Marketing");
		expect(mk).toContain('We turn what happens in the market into posts');
		expect(mk).toContain('read whatever reaches you the way **this** team would');
		expect(eng).toContain("## Your Team's Soul: Engineering");
		expect(eng).toContain('News is a reason to check our own code.');
		expect(eng).not.toContain('posts that bring people');
		expect(mk).not.toContain('no soul file yet');
	});

	it('falls back to the charter, then the mission, then the description, and says so', async () => {
		team('team-mk', { name: 'Marketing', charter: 'Owns the blog and social posts.', mission: 'M', description: 'D' });
		const text = await mod.build(config());
		expect(text).toContain("_From the team's charter; the team has no soul file yet._");
		expect(text).toContain('Owns the blog and social posts.');
		expect(text).not.toContain('You lead this team');
		team('team-mk', { name: 'Marketing', charter: '  ', mission: 'Make the product known.' });
		expect(await mod.build(config())).toContain('Make the product known.');
		team('team-mk', { name: 'Marketing', description: 'The marketing team.' });
		expect(await mod.build(config())).toContain('The marketing team.');
	});

	it('says nothing to a member when the team has said nothing about itself', async () => {
		team('team-mk', { name: 'Marketing' });
		expect(await mod.build(config())).toBe('');
		expect(await mod.build(config({ teamId: 'no-such-team' }))).toBe('');
	});

	it('asks the lead to write the soul while there is no soul file, and stops once there is one', async () => {
		team('team-mk', { name: 'Marketing', charter: 'Owns the blog.' });
		const lead = await mod.build(config({ canDelegate: true }));
		expect(lead).toContain('**You lead this team: write its soul.**');
		expect(lead).toContain(path.join(teamDir('team-mk'), 'soul.md'));
		expect(lead).toContain('- **What we do with what reaches us**');
		expect(lead).toContain('do not send a message only for this');
		team('team-empty', { name: 'Empty' });
		const empty = await mod.build(config({ teamId: 'team-empty', canDelegate: true }));
		expect(empty).toContain('_This team has not said what it is for._');
		expect(empty).toContain('**You lead this team: write its soul.**');
		soul('team-mk', 'We write.');
		expect(await mod.build(config({ canDelegate: true }))).not.toContain('You lead this team');
	});

	it('a sub-team reads its parent\'s soul first, shortened, from the nearest ancestor that has one', async () => {
		team('team-ce', { name: 'CE' });
		soul('team-ce', `Help people move countries. ${'x'.repeat(900)}`);
		team('team-root', { name: 'Root' });
		soul('team-root', 'Root soul.');
		team('team-mk', { name: 'CE Posts' });
		soul('team-mk', 'We publish what applicants need to know this week.');
		const text = await mod.build(config({ teamAncestorIds: ['team-none', 'team-ce', 'team-root'] }));
		expect(text).toContain('**Part of CE:**');
		expect(text).toContain('Help people move countries.');
		expect(text).toContain('_(shortened: keep the team soul under 700 characters)_');
		expect(text).not.toContain('Root soul.');
		expect(text.indexOf('**Part of CE:**')).toBeLessThan(text.indexOf('We publish what applicants need'));
	});

	it('shortens a soul that is too long and ignores an id that is not a folder name', async () => {
		team('team-mk', { name: 'Marketing' });
		soul('team-mk', 'y'.repeat(TEAM_SOUL_MAX_CHARS + 500));
		const text = await mod.build(config());
		expect(text).toContain(`_(shortened: keep the team soul under ${TEAM_SOUL_MAX_CHARS} characters)_`);
		expect(text).not.toContain('y'.repeat(TEAM_SOUL_MAX_CHARS + 1));
		expect(await mod.build(config({ teamId: '../../etc' }))).toBe('');
		expect(await mod.build(config({ teamId: 'a/b' }))).toBe('');
	});
});
