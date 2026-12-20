import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { getWorkflow, installWorkflow, listWorkflows, readWorkflowFile, type WorkflowLoaderDirs } from './workflow-loader.service.js';
import { BUILTIN_WORKFLOWS_DIR } from './workflow-test-fixtures.js';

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
    contentYaml = await readFile(path.join(BUILTIN_WORKFLOWS_DIR, 'content-production', 'workflow.yaml'), 'utf8');
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('every built-in workflow is valid', async () => {
    const builtin = await listWorkflows({ ...dirs, builtinDir: BUILTIN_WORKFLOWS_DIR });
    expect(builtin.length).toBeGreaterThan(0);
    for (const workflow of builtin) expect([workflow.id, workflow.validation.errors]).toEqual([workflow.id, []]);
    expect(builtin.find((w) => w.id === 'content-production')?.readme).toContain('Content production with a judge');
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
