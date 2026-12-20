import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { createSkillResolver, readSkillVersion, type KnownSkill, type SkillResolverDeps } from './workflow-skill-resolver.js';
import { contentTeam, member } from './workflow-test-fixtures.js';

let root: string;
let project: string;
let home: string;
const team = contentTeam();
const luna = member('Luna', 'content-strategist');

async function skill(dir: string, version?: string, file: 'SKILL.md' | 'skill.json' = 'SKILL.md'): Promise<string> {
  await mkdir(dir, { recursive: true });
  const body = file === 'SKILL.md' ? `---\nname: x\n${version ? `version: "${version}"\n` : ''}---\n\n# x\n` : JSON.stringify(version ? { version } : {});
  await writeFile(path.join(dir, file), body);
  return dir;
}

function resolver(over: Partial<SkillResolverDeps> = {}) {
  return createSkillResolver({
    home,
    projectPathsOf: async () => [project],
    roleSkills: async () => [],
    local: async () => null,
    library: async () => null,
    ...over,
  });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'wf-skill-'));
  project = path.join(root, 'marketing');
  home = path.join(root, 'home');
  await mkdir(project, { recursive: true });
  await mkdir(home, { recursive: true });
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('createSkillResolver', () => {
  it('finds a private skill in the team project, with the version it states', async () => {
    const dir = await skill(path.join(project, 'skills', 'content-judge'), '1.1');
    expect(await resolver().skillStatus({ id: 'content-judge', minVersion: '1.1' }, luna, team)).toEqual({
      id: 'content-judge',
      minVersion: '1.1',
      state: 'have',
      where: 'team-project',
      path: dir,
      version: '1.1',
    });
  });

  it('finds a private skill in .claude/skills, .crewly/skills and the Crewly home', async () => {
    await skill(path.join(project, '.claude', 'skills', 'a'));
    await skill(path.join(project, '.crewly', 'skills', 'b'));
    await skill(path.join(home, 'skills', 'c'), '2.0', 'skill.json');
    await skill(path.join(home, 'skills', 'group', 'd'));
    const r = resolver();
    expect((await r.skillStatus({ id: 'a' }, luna, team)).where).toBe('team-project');
    expect((await r.skillStatus({ id: 'b' }, luna, team)).where).toBe('team-project');
    expect(await r.skillStatus({ id: 'c' }, luna, team)).toMatchObject({ state: 'have', where: 'crewly-home', version: '2.0' });
    expect((await r.skillStatus({ id: 'd' }, luna, team)).where).toBe('crewly-home');
  });

  it("the team's own copy wins over an installed one", async () => {
    await skill(path.join(project, 'skills', 'content-judge'), '1.3');
    const installed: KnownSkill = { installed: true, bundled: false, version: '1.0', path: '/lib/content-judge' };
    expect(await resolver({ local: async () => installed }).skillStatus({ id: 'content-judge' }, luna, team)).toMatchObject({ where: 'team-project', version: '1.3' });
  });

  it('is outdated when the copy is older than asked for, or states no version', async () => {
    await skill(path.join(project, 'skills', 'old'), '1.0');
    await skill(path.join(project, 'skills', 'unstated'));
    const r = resolver();
    expect(await r.skillStatus({ id: 'old', minVersion: '1.1' }, luna, team)).toMatchObject({ state: 'outdated', version: '1.0' });
    const unstated = await r.skillStatus({ id: 'unstated', minVersion: '1.1' }, luna, team);
    expect(unstated.state).toBe('outdated');
    expect(unstated.version).toBeUndefined();
    expect((await r.skillStatus({ id: 'unstated' }, luna, team)).state).toBe('have');
  });

  it('tells a skill shipped with Crewly from one installed from the library', async () => {
    const r = resolver({ local: async (id) => ({ installed: true, bundled: id === 'delegate-task', version: '1.0' }) });
    expect(await r.skillStatus({ id: 'delegate-task' }, luna, team)).toMatchObject({ state: 'have', where: 'crewly' });
    expect(await r.skillStatus({ id: 'xhs-downloader' }, luna, team)).toMatchObject({ state: 'have', where: 'installed' });
  });

  it('counts a skill assigned by role or by hand, unless the member excludes it', async () => {
    const r = resolver({ roleSkills: async (role) => (role === 'content-strategist' ? ['seo-check'] : []) });
    expect(await r.skillStatus({ id: 'seo-check' }, luna, team)).toMatchObject({ state: 'have', where: 'assigned' });
    expect((await r.skillStatus({ id: 'seo-check' }, member('Dana', 'content-strategist', { excludedRoleSkills: ['seo-check'] }), team)).state).toBe('missing');
    expect((await r.skillStatus({ id: 'own' }, member('Lyra', 'content-strategist', { skillOverrides: ['own'] }), team)).where).toBe('assigned');
    // No folder means no version to compare.
    expect((await r.skillStatus({ id: 'seo-check', minVersion: '1.0' }, luna, team)).state).toBe('outdated');
  });

  it('says a skill in the library can be installed, when it is new enough', async () => {
    const r = resolver({ library: async () => ({ installed: false, bundled: false, version: '1.2' }) });
    expect(await r.skillStatus({ id: 'x' }, luna, team)).toEqual({ id: 'x', state: 'installable', where: 'library', version: '1.2' });
    expect((await r.skillStatus({ id: 'x', minVersion: '1.2' }, luna, team)).state).toBe('installable');
    expect((await r.skillStatus({ id: 'x', minVersion: '2.0' }, luna, team)).state).toBe('missing');
  });

  it('is missing, with the places a private skill goes, when it is nowhere', async () => {
    expect(await resolver().skillStatus({ id: 'content-judge' }, luna, team)).toEqual({
      id: 'content-judge',
      state: 'missing',
      privatePlaces: [path.join(project, 'skills', 'content-judge'), path.join(home, 'skills', 'content-judge')],
    });
  });

  it('still answers when the library, the local lookup or the project list fails', async () => {
    const boom = async (): Promise<never> => {
      throw new Error('offline');
    };
    const r = resolver({ library: boom, local: boom, projectPathsOf: boom, roleSkills: boom });
    expect(await r.skillStatus({ id: 'x' }, luna, team)).toEqual({ id: 'x', state: 'missing', privatePlaces: [path.join(home, 'skills', 'x')] });
  });

  it('does not count a folder that is not a skill', async () => {
    await mkdir(path.join(project, 'skills', 'notes'), { recursive: true });
    await writeFile(path.join(project, 'skills', 'notes', 'README.md'), 'x');
    expect((await resolver().skillStatus({ id: 'notes' }, luna, team)).state).toBe('missing');
  });
});

describe('readSkillVersion', () => {
  it('reads SKILL.md front matter, then skill.json, and a number as text', async () => {
    expect(await readSkillVersion(await skill(path.join(root, 'a'), '1.1'))).toBe('1.1');
    expect(await readSkillVersion(await skill(path.join(root, 'b'), '3.0.1', 'skill.json'))).toBe('3.0.1');
    await mkdir(path.join(root, 'c'));
    await writeFile(path.join(root, 'c', 'SKILL.md'), '---\nname: c\nversion: 2\n---\n');
    expect(await readSkillVersion(path.join(root, 'c'))).toBe('2');
    expect(await readSkillVersion(path.join(root, 'nowhere'))).toBeUndefined();
  });
});
