import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { existsSync } from 'fs';
import path from 'path';
import { defaultWorkflowDirs, getWorkflow, installWorkflow, listWorkflows, readWorkflowFile, type WorkflowLoaderDirs } from './workflow-loader.service.js';
import { BUILTIN_WORKFLOWS_DIR, FIXTURE_WORKFLOWS_DIR } from './workflow-test-fixtures.js';

describe('workflow loader', () => {
  let root: string;
  let dirs: WorkflowLoaderDirs;
  let contentYaml: string;

  /** Writes a copy of the content workflow under another id. */
  async function put(dir: string, id: string, edit: (yaml: string) => string = (y) => y): Promise<string> {
    await mkdir(path.join(dir, id), { recursive: true });
    const file = path.join(dir, id, 'workflow.yaml');
    await writeFile(file, edit(contentYaml.replace('id: content-production', `id: ${id}`)), 'utf8');
    return file;
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'crewly-workflows-'));
    dirs = { builtinDir: path.join(root, 'builtin'), localDir: path.join(root, 'local'), pluginsDir: path.join(root, 'plugins') };
    contentYaml = await readFile(path.join(FIXTURE_WORKFLOWS_DIR, 'content-production', 'workflow.yaml'), 'utf8');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('every built-in workflow is valid', async () => {
    const builtin = await listWorkflows({ ...dirs, builtinDir: BUILTIN_WORKFLOWS_DIR });
    expect(builtin.length).toBeGreaterThan(0);
    for (const workflow of builtin) expect([workflow.id, workflow.validation.errors]).toEqual([workflow.id, []]);
    expect(builtin.find((w) => w.id === 'build-and-review')?.readme).toContain('# Build and review');
    // A built-in workflow must work on any install: it needs no skill that does not ship with Crewly.
    for (const workflow of builtin) {
      const needed = (workflow.definition?.agents ?? []).flatMap((a) => (a.needs?.skills ?? []).map((s) => (typeof s === 'string' ? s : s.id)));
      const shipped = needed.filter((id) => existsSync(path.join(BUILTIN_WORKFLOWS_DIR, '..', 'skills', 'agent', 'core', id)) || workflow.bundledSkills?.some((b) => b.id === id));
      expect([workflow.id, needed]).toEqual([workflow.id, shipped]);
      expect(workflow.definition?.verifier.skill).toBeUndefined();
    }
  });

  it('lists built-in, local and plugin workflows, the first place winning a clash', async () => {
    await put(dirs.builtinDir, 'alpha');
    await put(dirs.localDir, 'alpha', (y) => y.replace('version: 1.0.0', 'version: 9.9.9'));
    await put(dirs.localDir, 'beta');
    await put(path.join(dirs.pluginsDir, 'video-studio', 'workflows'), 'gamma');
    const found = await listWorkflows(dirs);
    expect(found.map((w) => [w.id, w.source, w.pluginId, w.definition?.version])).toEqual([
      ['alpha', 'builtin', undefined, '1.0.0'],
      ['beta', 'local', undefined, '1.0.0'],
      ['gamma', 'plugin', 'video-studio', '1.0.0'],
    ]);
    expect((await getWorkflow('gamma', dirs))?.file).toContain(path.join('video-studio', 'workflows', 'gamma'));
    expect(await getWorkflow('nope', dirs)).toBeUndefined();
  });

  it("lists a project's private workflows, after built-in and before local", async () => {
    const project = path.join(root, 'marketing');
    await put(dirs.builtinDir, 'alpha');
    await put(path.join(project, 'workflows'), 'alpha');
    await put(path.join(project, 'workflows'), 'private-one');
    await put(path.join(project, '.crewly', 'workflows'), 'private-two');
    await put(dirs.localDir, 'private-one', (y) => y.replace('version: 1.0.0', 'version: 9.9.9'));
    const found = await listWorkflows({ ...dirs, projectDirs: [project, project] });
    expect(found.map((w) => [w.id, w.source, w.projectPath, w.definition?.version])).toEqual([
      ['alpha', 'builtin', undefined, '1.0.0'],
      ['private-one', 'project', project, '1.0.0'],
      ['private-two', 'project', project, '1.0.0'],
    ]);
    // Without the project they are not found: nothing was copied anywhere.
    expect((await listWorkflows(dirs)).map((w) => [w.id, w.source])).toEqual([['alpha', 'builtin'], ['private-one', 'local']]);
  });

  it("leaves out another tool's workflow.yaml in a project, and lists ours when it is broken", async () => {
    const project = path.join(root, 'app');
    await mkdir(path.join(project, 'workflows', 'ci'), { recursive: true });
    await writeFile(path.join(project, 'workflows', 'ci', 'workflow.yaml'), 'name: CI\non: push\njobs: {}\n');
    await put(path.join(project, 'workflows'), 'no-stop', (y) => y.replace(/\nstop:\n( {2}.*\n)+/, '\n'));
    const found = await listWorkflows({ ...dirs, projectDirs: [project] });
    expect(found.map((w) => [w.id, w.validation.valid])).toEqual([['no-stop', false]]);
  });

  it('is empty when no folder exists', async () => {
    expect(await listWorkflows(dirs)).toEqual([]);
  });

  it('lists a broken file with its errors instead of hiding it', async () => {
    await mkdir(path.join(dirs.localDir, 'broken'), { recursive: true });
    await writeFile(path.join(dirs.localDir, 'broken', 'workflow.yaml'), 'id: [unclosed', 'utf8');
    await put(dirs.localDir, 'no-stop', (y) => y.replace(/\nstop:\n( {2}.*\n)+/, '\n'));
    const found = await listWorkflows(dirs);
    expect(found.map((w) => [w.id, w.validation.valid, Boolean(w.definition)])).toEqual([
      ['broken', false, false],
      ['no-stop', false, false],
    ]);
    expect(found[0].validation.errors[0].message).toContain('not valid YAML');
    expect(found[1].validation.errors.map((e) => e.field)).toContain('stop');
  });

  it('wants a built-in or plugin workflow to sit in a folder named after its id', async () => {
    const file = await put(dirs.builtinDir, 'alpha', (y) => y.replace('id: alpha', 'id: other'));
    const read = await readWorkflowFile(file, 'builtin');
    expect(read.validation.errors).toEqual([{ field: 'id', message: 'must equal its folder name ("alpha")' }]);
  });

  /** Puts a skill folder into a workflow's own `skills` folder. */
  async function bundle(workflowFile: string, id: string, version?: string): Promise<string> {
    const dir = path.join(path.dirname(workflowFile), 'skills', id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${id}\n${version ? `version: "${version}"\n` : ''}---\n\n# ${id}\n`);
    return dir;
  }

  it('reads the skills a workflow comes with, and warns about one nobody uses', async () => {
    const file = await put(dirs.localDir, 'bundled');
    const judge = await bundle(file, 'content-judge', '1.1');
    await bundle(file, 'unused-skill');
    await mkdir(path.join(path.dirname(file), 'skills', 'notes'), { recursive: true }); // not a skill
    const workflow = await getWorkflow('bundled', dirs);
    expect(workflow?.bundledSkills).toEqual([
      { id: 'content-judge', path: judge, version: '1.1' },
      { id: 'unused-skill', path: path.join(path.dirname(file), 'skills', 'unused-skill') },
    ]);
    expect(workflow?.validation.valid).toBe(true);
    expect(workflow?.validation.warnings).toContainEqual({ field: 'skills/unused-skill', message: 'comes with the workflow but no position needs it and the verifier does not use it' });
    expect((await getWorkflow('bundled', dirs))?.validation.warnings.some((w) => w.field === 'skills/content-judge')).toBe(false);
  });

  it('lists a workflow whose folder is a link, with the skills it comes with', async () => {
    const real = await put(path.join(root, 'elsewhere'), 'linked');
    await bundle(real, 'content-judge', '1.1');
    await mkdir(dirs.localDir, { recursive: true });
    await symlink(path.dirname(real), path.join(dirs.localDir, 'linked'));
    await symlink(path.join(root, 'nowhere'), path.join(dirs.localDir, 'dangling'));
    const found = await listWorkflows(dirs);
    expect(found.map((w) => [w.id, w.validation.valid])).toEqual([['linked', true]]);
    expect(found[0].bundledSkills?.map((s) => [s.id, s.version])).toEqual([['content-judge', '1.1']]);
  });

  it('has no bundled skills when the workflow has no skills folder', async () => {
    await put(dirs.localDir, 'plain');
    expect((await getWorkflow('plain', dirs))?.bundledSkills).toBeUndefined();
  });

  it('installs a workflow together with the skills it comes with', async () => {
    const source = await put(path.join(root, 'incoming'), 'with-skill');
    await bundle(source, 'content-judge', '1.1');
    const installed = await installWorkflow(path.dirname(source), dirs);
    const target = path.join(dirs.localDir, 'with-skill', 'skills', 'content-judge');
    expect(installed.bundledSkills).toEqual([{ id: 'content-judge', path: target, version: '1.1' }]);
    expect(await readFile(path.join(target, 'SKILL.md'), 'utf8')).toContain('name: content-judge');
  });

  it('installs a valid folder into the local place, and nothing else', async () => {
    const source = path.join(root, 'download', 'my-flow');
    await put(path.join(root, 'download'), 'my-flow');
    await writeFile(path.join(source, 'README.md'), '# Mine', 'utf8');
    const installed = await installWorkflow(source, dirs);
    expect(installed).toMatchObject({ id: 'my-flow', source: 'local', readme: '# Mine' });
    expect((await listWorkflows(dirs)).map((w) => w.id)).toEqual(['my-flow']);
  });

  it('refuses to install an invalid file or over a built-in id', async () => {
    const bad = await put(path.join(root, 'download'), 'bad', (y) => y.replace('decomposer: planner', 'decomposer: judge'));
    await expect(installWorkflow(bad, dirs)).rejects.toThrow('The workflow is not valid');
    await put(dirs.builtinDir, 'alpha');
    const clash = await put(path.join(root, 'download'), 'alpha');
    await expect(installWorkflow(clash, dirs)).rejects.toThrow('built-in workflow');
    expect(await listWorkflows({ ...dirs, builtinDir: path.join(root, 'none') })).toEqual([]);
  });
});

describe('defaultWorkflowDirs', () => {
  it('uses the install folder it is given, wherever the command is run from', () => {
    expect(defaultWorkflowDirs('/opt/crewly').builtinDir).toBe(path.join('/opt/crewly', 'config', 'workflows'));
  });

  it('finds the install on its own, and outside one has no built-in folder instead of failing', async () => {
    expect(defaultWorkflowDirs().builtinDir).toBe(BUILTIN_WORKFLOWS_DIR);
    const cwd = jest.spyOn(process, 'cwd').mockReturnValue(tmpdir());
    try {
      // Found from this file, so the working directory does not matter.
      expect(defaultWorkflowDirs().builtinDir).toBe(BUILTIN_WORKFLOWS_DIR);
    } finally {
      cwd.mockRestore();
    }
    const dirs = { ...defaultWorkflowDirs(), builtinDir: '' };
    await expect(listWorkflows(dirs)).resolves.toEqual(expect.any(Array));
  });
});
