/**
 * Reads Crewly Workflow files from this machine.
 *
 * Four places, first one wins on an id clash:
 * 1. built in: `<package>/config/workflows/<id>/workflow.yaml`
 * 2. a project (private): `<project>/workflows/<id>/workflow.yaml` or
 *    `<project>/.crewly/workflows/<id>/workflow.yaml`
 * 3. local: `~/.crewly/workflows/<id>/workflow.yaml` (installed or made here)
 * 4. plugins: `~/.crewly/marketplace/plugins/<plugin>/workflows/<id>/workflow.yaml`
 *
 * A file that does not parse or validate is still listed, with its errors,
 * so a person can see why it cannot run.
 *
 * @module services/crewly-workflow/workflow-loader.service
 */

import { cp, mkdir, readdir, readFile, rm, stat } from 'fs/promises';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import { CREWLY_PLUGIN_CONSTANTS, MARKETPLACE_CONSTANTS } from '../../constants.js';
import { getCrewlyHomePath } from '../core/crewly-home.utils.js';
import { findPackageRoot } from '../../utils/package-root.js';
import { asWorkflowDefinition, validateWorkflow } from './workflow-validator.js';
import { isSkillDir, readSkillVersion } from './workflow-skill-folder.js';
import { skillRefOf, type LoadedWorkflow, type WorkflowBundledSkill, type WorkflowDefinition, type WorkflowSource, type WorkflowValidationResult } from './workflow.types.js';

/** File name of a workflow inside its folder. */
export const WORKFLOW_FILE_NAME = 'workflow.yaml';
/** Folder name that holds workflows, in the package config, the Crewly home and a plugin. */
export const WORKFLOWS_DIR_NAME = 'workflows';
/** Largest workflow file read, in bytes. */
export const WORKFLOW_MAX_FILE_BYTES = 256 * 1024;

/** Folders the loader reads. */
export interface WorkflowLoaderDirs {
  builtinDir: string;
  localDir: string;
  pluginsDir: string;
  /**
   * Project folders. Each may hold private workflows in `workflows/` or
   * `.crewly/workflows/`: they stay in the project's own repository and are
   * never published.
   */
  projectDirs?: string[];
}

/**
 * The folders of the running install.
 *
 * @param packageRoot - The install's folder when the caller already knows it
 *   (the CLI does: its compiled modules have no `__dirname`). Without one it is
 *   found from this file, then from the working directory; when neither is
 *   inside a Crewly install there are no built-in workflows, and the local
 *   and plugin ones are still read.
 * @returns Built-in, local and plugin folders
 */
export function defaultWorkflowDirs(packageRoot?: string | null): WorkflowLoaderDirs {
  const home = getCrewlyHomePath();
  let root = packageRoot ?? null;
  if (!root) {
    for (const start of [(): string => __dirname, (): string => process.cwd()]) {
      try {
        root = findPackageRoot(start());
        break;
      } catch {
        // `__dirname` is not defined in an ES module, or the folder is outside an install.
      }
    }
  }
  return {
    builtinDir: root ? path.join(root, 'config', WORKFLOWS_DIR_NAME) : '',
    localDir: path.join(home, WORKFLOWS_DIR_NAME),
    pluginsDir: path.join(home, MARKETPLACE_CONSTANTS.DIR_NAME, CREWLY_PLUGIN_CONSTANTS.INSTALL_DIR_NAME),
  };
}

function failed(message: string): WorkflowValidationResult {
  return {
    valid: false,
    errors: [{ field: '', message }],
    warnings: [],
    examined: { agents: 0, steps: 0, tiers: 0, skills: 0, humanGates: 0 },
  };
}

/**
 * Reads and validates one workflow file.
 *
 * @param file - Absolute path of a `workflow.yaml`
 * @param source - Where it was found
 * @param pluginId - The plugin it belongs to, when any
 * @param projectPath - The project it belongs to, when any
 * @returns The workflow with its validation result; never throws
 */
/** Folder of a workflow that holds the skills it comes with. */
export const WORKFLOW_SKILLS_DIR_NAME = 'skills';

/**
 * The skills a workflow comes with: each folder of `<workflow>/skills/` that
 * is a skill (it has `SKILL.md`, `execute.sh` or `skill.json`).
 *
 * @param workflowDir - The workflow's folder
 * @returns Bundled skills sorted by id; empty when there is no `skills` folder
 */
export async function readBundledSkills(workflowDir: string): Promise<WorkflowBundledSkill[]> {
  const root = path.join(workflowDir, WORKFLOW_SKILLS_DIR_NAME);
  const out: WorkflowBundledSkill[] = [];
  for (const name of await subfolders(root)) {
    const dir = path.join(root, name);
    if (!isSkillDir(dir)) continue;
    const version = await readSkillVersion(dir);
    out.push({ id: name, path: dir, ...(version ? { version } : {}) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Every skill id a workflow uses: what its positions need and what its verifier scores with. */
function usedSkillIds(def: WorkflowDefinition): Set<string> {
  const ids = new Set<string>();
  for (const agent of def.agents) for (const ref of agent.needs?.skills ?? []) ids.add(skillRefOf(ref).id);
  if (def.verifier.skill) ids.add(def.verifier.skill);
  return ids;
}

/** A bundled skill nobody uses is dead weight that looks like a dependency: warn. */
function checkBundledSkills(bundled: WorkflowBundledSkill[], def: WorkflowDefinition | undefined, validation: WorkflowValidationResult): void {
  if (!def) return;
  const used = usedSkillIds(def);
  for (const skill of bundled) {
    if (!used.has(skill.id)) {
      validation.warnings.push({ field: `skills/${skill.id}`, message: 'comes with the workflow but no position needs it and the verifier does not use it' });
    }
  }
}

export async function readWorkflowFile(file: string, source: WorkflowSource, pluginId?: string, projectPath?: string): Promise<LoadedWorkflow> {
  const folderId = path.basename(path.dirname(file));
  const base: Pick<LoadedWorkflow, 'id' | 'source' | 'file' | 'pluginId' | 'projectPath'> = {
    id: folderId,
    source,
    file,
    ...(pluginId ? { pluginId } : {}),
    ...(projectPath ? { projectPath } : {}),
  };
  let text: string;
  try {
    const info = await stat(file);
    if (info.size > WORKFLOW_MAX_FILE_BYTES) return { ...base, validation: failed(`the file is larger than ${WORKFLOW_MAX_FILE_BYTES} bytes`) };
    text = await readFile(file, 'utf8');
  } catch (error) {
    return { ...base, validation: failed(`cannot read the file: ${(error as Error).message}`) };
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    return { ...base, validation: failed(`not valid YAML: ${(error as Error).message}`) };
  }
  const validation = validateWorkflow(raw);
  const definition = asWorkflowDefinition(raw, validation);
  if (definition && source !== 'local' && definition.id !== folderId) {
    validation.valid = false;
    validation.errors.push({ field: 'id', message: `must equal its folder name ("${folderId}")` });
  }
  const readme = await readFile(path.join(path.dirname(file), 'README.md'), 'utf8').catch(() => undefined);
  const bundledSkills = await readBundledSkills(path.dirname(file));
  checkBundledSkills(bundledSkills, definition, validation);
  return {
    ...base,
    id: validation.valid && definition ? definition.id : folderId,
    ...(validation.valid && definition ? { definition } : {}),
    validation,
    ...(readme ? { readme } : {}),
    ...(bundledSkills.length ? { bundledSkills } : {}),
  };
}

async function subfolders(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      // A link to a folder counts: a private workflow can stay in its owner's folder and be linked here.
      const isDir = entry.isDirectory() || (entry.isSymbolicLink() && (await stat(path.join(dir, entry.name)).then((s) => s.isDirectory(), () => false)));
      if (isDir) names.push(entry.name);
    }
    return names.sort();
  } catch {
    return [];
  }
}

async function readFolder(dir: string, source: WorkflowSource, pluginId?: string, projectPath?: string): Promise<LoadedWorkflow[]> {
  const out: LoadedWorkflow[] = [];
  for (const name of await subfolders(dir)) {
    const file = path.join(dir, name, WORKFLOW_FILE_NAME);
    if (!(await stat(file).then((s) => s.isFile(), () => false))) continue;
    out.push(await readWorkflowFile(file, source, pluginId, projectPath));
  }
  return out;
}

/**
 * Private workflows of the given projects. A project's `workflows/` folder can
 * belong to another tool, so a `workflow.yaml` there that does not declare
 * `schemaVersion` is not ours and is left out instead of listed as broken.
 */
async function readProjects(projectDirs: readonly string[]): Promise<LoadedWorkflow[]> {
  const out: LoadedWorkflow[] = [];
  for (const project of [...new Set(projectDirs.map((p) => path.resolve(p)))]) {
    for (const sub of [WORKFLOWS_DIR_NAME, path.join('.crewly', WORKFLOWS_DIR_NAME)]) {
      for (const workflow of await readFolder(path.join(project, sub), 'project', undefined, project)) {
        const foreign = !workflow.definition && workflow.validation.errors.some((e) => e.field === 'schemaVersion' || e.field === '');
        if (!foreign) out.push(workflow);
      }
    }
  }
  return out;
}

/**
 * Lists every workflow on this machine.
 *
 * @param dirs - Folders to read (default: the running install's)
 * @returns Workflows sorted by id; on an id clash built-in wins over a project's, a project's over local, local over plugin
 */
export async function listWorkflows(dirs: WorkflowLoaderDirs = defaultWorkflowDirs()): Promise<LoadedWorkflow[]> {
  const found: LoadedWorkflow[] = [
    ...(await readFolder(dirs.builtinDir, 'builtin')),
    ...(await readProjects(dirs.projectDirs ?? [])),
    ...(await readFolder(dirs.localDir, 'local')),
  ];
  for (const pluginId of await subfolders(dirs.pluginsDir)) {
    found.push(...(await readFolder(path.join(dirs.pluginsDir, pluginId, WORKFLOWS_DIR_NAME), 'plugin', pluginId)));
  }
  const byId = new Map<string, LoadedWorkflow>();
  for (const workflow of found) if (!byId.has(workflow.id)) byId.set(workflow.id, workflow);
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Finds one workflow by id.
 *
 * @param id - Workflow id
 * @param dirs - Folders to read
 * @returns The workflow, or undefined
 */
export async function getWorkflow(id: string, dirs: WorkflowLoaderDirs = defaultWorkflowDirs()): Promise<LoadedWorkflow | undefined> {
  return (await listWorkflows(dirs)).find((w) => w.id === id);
}

/**
 * Installs a workflow folder (or a single `workflow.yaml`) into the local
 * folder of this machine. The file must validate first; nothing else is
 * installed with it (no skills, no members).
 *
 * @param sourcePath - A folder holding `workflow.yaml`, or the file itself
 * @param dirs - Folders of the install
 * @returns The installed workflow
 * @throws Error when the file is not valid, or the id belongs to a built-in workflow
 */
export async function installWorkflow(sourcePath: string, dirs: WorkflowLoaderDirs = defaultWorkflowDirs()): Promise<LoadedWorkflow> {
  const resolved = path.resolve(sourcePath);
  const isDir = await stat(resolved).then((s) => s.isDirectory(), () => false);
  const file = isDir ? path.join(resolved, WORKFLOW_FILE_NAME) : resolved;
  const candidate = await readWorkflowFile(file, 'local');
  if (!candidate.definition) {
    const first = candidate.validation.errors[0];
    throw new Error(`The workflow is not valid (${candidate.validation.errors.length} problem(s)); first: ${first?.field ? `${first.field}: ` : ''}${first?.message ?? 'unknown'}`);
  }
  const id = candidate.definition.id;
  if ((await readFolder(dirs.builtinDir, 'builtin')).some((w) => w.id === id)) {
    throw new Error(`"${id}" is a built-in workflow; give yours another id`);
  }
  const target = path.join(dirs.localDir, id);
  await mkdir(dirs.localDir, { recursive: true });
  await rm(target, { recursive: true, force: true });
  if (isDir) {
    await cp(resolved, target, { recursive: true, filter: (src) => !path.basename(src).startsWith('.') || src === resolved });
  } else {
    await mkdir(target, { recursive: true });
    await cp(resolved, path.join(target, WORKFLOW_FILE_NAME));
  }
  return readWorkflowFile(path.join(target, WORKFLOW_FILE_NAME), 'local');
}
