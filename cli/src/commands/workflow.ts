/**
 * CLI Workflow Command (specs/2026-12-20-crewly-workflow-v1.md).
 *
 * Usage:
 *   crewly workflow list
 *   crewly workflow show <id>
 *   crewly workflow validate <path>          # a folder or a workflow.yaml
 *   crewly workflow install <path>           # copy a valid workflow to ~/.crewly/workflows
 *   crewly workflow fit <id> --team <teamId>
 *   crewly workflow run <id> --team <teamId> --input topic="..." --input platform=x-short-post
 *
 * list, show, validate and install read files directly (no backend needed).
 * fit and run ask the running backend, which knows the teams.
 *
 * @module cli/commands/workflow
 */

import chalk from 'chalk';
import * as path from 'path';
import { stat } from 'fs/promises';
import { describeWorkflowRules } from '../../../backend/src/services/crewly-workflow/workflow-brief.js';
import {
  defaultWorkflowDirs,
  getWorkflow,
  installWorkflow,
  listWorkflows,
  readWorkflowFile,
  WORKFLOW_FILE_NAME,
  type WorkflowLoaderDirs,
} from '../../../backend/src/services/crewly-workflow/workflow-loader.service.js';
import { skillRefOf, type LoadedWorkflow, type WorkflowFit, type WorkflowValidationResult } from '../../../backend/src/services/crewly-workflow/workflow.types.js';
import { DEFAULT_WEB_PORT } from '../constants.js';
import { resolvePackageRoot } from '../utils/package-root.js';
import { workflowWait } from './workflow-wait.js';

/** Options accepted by `crewly workflow`. */
export interface WorkflowOptions {
  /** fit, run: the team */
  team?: string;
  /** run: `id=value`, repeatable */
  input?: string[];
  /** Print JSON instead of text */
  json?: boolean;
  /** Backend port (default: the standard one) */
  port?: string;
  /** wait: minutes before it gives up */
  timeout?: string;
}

/** What the command touches outside itself (injectable for tests). */
export interface WorkflowCommandDeps {
  print: (line: string) => void;
  list: () => Promise<LoadedWorkflow[]>;
  get: (id: string) => Promise<LoadedWorkflow | undefined>;
  read: (file: string) => Promise<LoadedWorkflow>;
  install: (sourcePath: string) => Promise<LoadedWorkflow>;
  /** POST to the backend; resolves with the HTTP status and the parsed body. */
  post: (urlPath: string, body: unknown, port: string) => Promise<{ status: number; body: any }>;
}

/** The install's folders plus every project's, where private workflows live. */
async function machineDirs(): Promise<WorkflowLoaderDirs> {
  let projectDirs: string[] = [];
  try {
    const { StorageService } = await import('../../../backend/src/services/core/storage.service.js');
    projectDirs = (await StorageService.getInstance().getProjects()).map((p) => p.path);
  } catch {
    // No readable project list: the built-in, local and plugin workflows are still listed.
  }
  return { ...defaultWorkflowDirs(resolvePackageRoot()), projectDirs };
}

const defaultDeps: WorkflowCommandDeps = {
  print: (line) => console.log(line),
  list: async () => listWorkflows(await machineDirs()),
  get: async (id) => getWorkflow(id, await machineDirs()),
  read: (file) => readWorkflowFile(file, 'local'),
  install: (sourcePath) => installWorkflow(sourcePath, defaultWorkflowDirs(resolvePackageRoot())),
  post: async (urlPath, body, port) => {
    const res = await fetch(`http://localhost:${port}${urlPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  },
};

function printReport(validation: WorkflowValidationResult, print: (line: string) => void): void {
  const e = validation.examined;
  print(`Examined: ${e.agents} agents, ${e.steps} steps, ${e.tiers} tiers, ${e.skills} skills, ${e.humanGates} human gates`);
  for (const issue of validation.errors) print(chalk.red(`  error    ${issue.field ? `${issue.field}: ` : ''}${issue.message}`));
  for (const issue of validation.warnings) print(chalk.yellow(`  warning  ${issue.field ? `${issue.field}: ` : ''}${issue.message}`));
  print(validation.valid ? chalk.green('Valid.') : chalk.red(`Not valid: ${validation.errors.length} problem(s).`));
}

function printFit(fit: WorkflowFit, print: (line: string) => void): void {
  print(`${fit.workflowId} on team "${fit.teamName}": ${fit.ready ? chalk.green('ready') : chalk.red('not ready')}`);
  for (const agent of fit.agents) {
    const label = agent.status === 'ready' ? chalk.green('ready') : agent.status === 'needs' ? chalk.yellow('missing something') : chalk.red('no member');
    print(`  ${agent.agentId} (${agent.role} x${agent.count}): ${label}${agent.members.length ? `, ${agent.members.map((m) => m.name).join(', ')}` : ''}`);
    for (const gap of agent.gaps) print(chalk.red(`    missing: ${gap}`));
    for (const note of agent.notes) print(chalk.gray(`    note: ${note}`));
  }
}

function parseInputs(pairs: string[] | undefined): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const pair of pairs ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) return `--input takes id=value, got "${pair}"`;
    out[pair.slice(0, eq).trim()] = pair.slice(eq + 1);
  }
  return out;
}

/**
 * Runs `crewly workflow <action>`.
 *
 * @param action - list | show | validate | install | fit | run | wait
 * @param target - A workflow id, or a path for validate and install
 * @param options - Flags
 * @param deps - Outside effects (tests)
 * @returns Process exit code
 */
export async function workflowCommand(
  action: string,
  target: string | undefined,
  options: WorkflowOptions = {},
  deps: WorkflowCommandDeps = defaultDeps,
): Promise<number> {
  const { print } = deps;
  const port = options.port ?? String(process.env.WEB_PORT ?? DEFAULT_WEB_PORT);
  const needTarget = (what: string): boolean => {
    if (target) return true;
    print(chalk.red(`Usage: crewly workflow ${action} <${what}>`));
    return false;
  };

  switch (action) {
    case 'list': {
      const workflows = await deps.list();
      if (options.json) {
        print(JSON.stringify(workflows.map((w) => ({ id: w.id, source: w.source, valid: w.validation.valid, name: w.definition?.name, version: w.definition?.version })), null, 2));
        return 0;
      }
      if (workflows.length === 0) print('No workflows on this machine.');
      for (const w of workflows) {
        const state = w.validation.valid ? '' : chalk.red(` (not valid: ${w.validation.errors.length} problem(s))`);
        print(`${chalk.bold(w.id)}${w.definition ? ` v${w.definition.version}` : ''}  [${w.source}${w.pluginId ? `: ${w.pluginId}` : ''}${w.projectPath ? `: ${w.projectPath}` : ''}]${state}`);
        if (w.definition) print(chalk.gray(`  ${w.definition.description}`));
      }
      return 0;
    }

    case 'show': {
      if (!needTarget('id')) return 1;
      const workflow = await deps.get(target as string);
      if (!workflow) {
        print(chalk.red(`There is no workflow "${target}". See: crewly workflow list`));
        return 1;
      }
      if (options.json) {
        print(JSON.stringify(workflow, null, 2));
        return workflow.validation.valid ? 0 : 1;
      }
      print(`${chalk.bold(workflow.definition?.name ?? workflow.id)}  (${workflow.id}, ${workflow.source})`);
      print(chalk.gray(workflow.file));
      const def = workflow.definition;
      if (!def) {
        printReport(workflow.validation, print);
        return 1;
      }
      print(def.description);
      print('');
      print('Agents');
      for (const agent of def.agents) {
        const tags = [agent.id === def.decomposer ? 'breaks the job down' : '', agent.id === def.verifier.agent ? 'accepts the work' : ''].filter(Boolean);
        const needs = [...(agent.needs?.skills ?? []).map(skillRefOf).map((s) => `skill ${s.id}${s.minVersion ? ` ${s.minVersion} or newer` : ''}`), agent.needs?.model ? `${agent.needs.model.tier} model` : ''].filter(Boolean);
        print(`  ${agent.id}: ${agent.role} x${agent.count ?? 1}${tags.length ? ` (${tags.join(', ')})` : ''}${needs.length ? `; needs ${needs.join(', ')}` : ''}`);
      }
      if (workflow.bundledSkills?.length) {
        print('');
        print('Comes with');
        for (const skill of workflow.bundledSkills) print(`  skill ${skill.id}${skill.version ? ` v${skill.version}` : ''}  ${chalk.gray(skill.path)}`);
      }
      print('');
      print('Steps');
      def.steps.forEach((step, i) => print(`  ${i + 1}. ${step.id} (${step.agent})${step.forEach ? ` for each of ${step.forEach}` : ''}${step.next?.length ? ` -> ${step.next.join(', ')}` : ''}`));
      print('');
      print('Rules');
      for (const rule of describeWorkflowRules(def)) print(`  [${rule.keptBy === 'crewly' ? 'Crewly checks' : 'agents follow'}] ${rule.text}`);
      print('');
      printReport(workflow.validation, print);
      return 0;
    }

    case 'validate': {
      if (!needTarget('path')) return 1;
      const resolved = path.resolve(target as string);
      const isDir = await stat(resolved).then((s) => s.isDirectory(), () => false);
      const workflow = await deps.read(isDir ? path.join(resolved, WORKFLOW_FILE_NAME) : resolved);
      if (options.json) print(JSON.stringify(workflow.validation, null, 2));
      else printReport(workflow.validation, print);
      return workflow.validation.valid ? 0 : 1;
    }

    case 'install': {
      if (!needTarget('path')) return 1;
      try {
        const installed = await deps.install(target as string);
        print(chalk.green(`Installed "${installed.id}" on this machine.`));
        print(chalk.gray(installed.file));
        print(`Nothing else was installed. Check it against a team: crewly workflow fit ${installed.id} --team <teamId>`);
        return 0;
      } catch (error) {
        print(chalk.red((error as Error).message));
        return 1;
      }
    }

    case 'fit':
    case 'run': {
      if (!needTarget('id')) return 1;
      if (!options.team) {
        print(chalk.red(`--team <teamId> is required for ${action}`));
        return 1;
      }
      const inputs = parseInputs(options.input);
      if (typeof inputs === 'string') {
        print(chalk.red(inputs));
        return 1;
      }
      let res: { status: number; body: any };
      try {
        res = await deps.post(`/api/workflows/${encodeURIComponent(target as string)}/${action}`, action === 'run' ? { teamId: options.team, inputs } : { teamId: options.team }, port);
      } catch (error) {
        print(chalk.red(`Could not reach the Crewly backend on port ${port}: ${(error as Error).message}. Is Crewly running?`));
        return 1;
      }
      if (options.json) {
        print(JSON.stringify(res.body, null, 2));
        return res.status < 300 ? 0 : 1;
      }
      const fit: WorkflowFit | undefined = action === 'fit' ? res.body?.data : res.body?.data?.fit;
      if (res.status >= 300) {
        print(chalk.red(res.body?.error ?? `The backend answered ${res.status}`));
        if (fit) printFit(fit, print);
        return 1;
      }
      if (fit) printFit(fit, print);
      if (action === 'fit') return fit?.ready ? 0 : 1;
      const run = res.body.data.run;
      print(chalk.green(`Run started. Request ${run.requestId}, handed to ${run.decomposerName || run.decomposerSession || 'the decomposer'}.`));
      if (!run.briefDelivered) print(chalk.yellow('The brief could not be delivered to the agent right now; it is in the request.'));
      print(`Time limit: ${run.deadline}`);
      return 0;
    }

    case 'wait':
      return workflowWait(target, { timeout: options.timeout }, {
        print,
        fetch: (apiPath, init) => fetch(`http://localhost:${port}${apiPath}`, init),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
      });

    default:
      print(chalk.red(`Unknown action "${action}". Use: list | show | validate | install | fit | run | wait`));
      return 1;
  }
}
