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
 *   crewly workflow standard <id> --team <teamId>                 # where the team's standard stands
 *   crewly workflow standard <id> --team <teamId> --set pack.yaml  # save the team's standard pack
 *   crewly workflow standard <id> --team <teamId> --research       # ask the workflow's research agent for it
 *   crewly workflow standard <id> --team <teamId> --confirm        # the owner's yes
 *   crewly workflow standard <id> --team <teamId> --calibrate '{"a1": 62}'  # a verifier's scores of the known examples
 *   crewly workflow owner-said <run id> --accepted|--rejected --note "<the owner's words>"  # pass the owner's decision on
 *   crewly workflow hand-in <run id> --step <step> --output name=<where> [--score <n>] [--note <text>]  # hand in a step Crewly keeps
 *   crewly workflow open <id> --team <teamId> [--title <text>] [--program <what runs it>]   # a run its own program walks
 *   crewly workflow report <run id> --step <step> --state working|done|sent-back|stuck [--score <n>] [--spend <usd>] [--note <text>]
 *   crewly workflow finish <run id> --outcome done|failed [--note <text>]
 *
 * list, show, validate and install read files directly (no backend needed).
 * fit and run ask the running backend, which knows the teams.
 *
 * @module cli/commands/workflow
 */

import { brand, brandText } from '../../../config/brand.js';
import chalk from 'chalk';
import * as path from 'path';
import { readFile, stat } from 'fs/promises';
import { parse as parseYaml } from 'yaml';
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
import { skillRefOf, type LoadedWorkflow, type WorkflowFit, type WorkflowStandardState, type WorkflowValidationResult } from '../../../backend/src/services/crewly-workflow/workflow.types.js';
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
  /** hand-in, report: the step */
  step?: string;
  /** hand-in: `name=where`, repeatable */
  output?: string[];
  /** report: where the step stands */
  state?: string;
  /** report: what the step cost, in dollars */
  spend?: string;
  /** open: what the run is about, and what walks it */
  title?: string;
  program?: string;
  /** open: folder the work is in */
  folder?: string;
  /** finish: done or failed */
  outcome?: string;
  /** verdict: the score, which piece of work it is about, and a note */
  score?: string;
  item?: string;
  note?: string;
  /** owner-said: the owner accepted the work */
  accepted?: boolean;
  /** owner-said: the owner sent the work back */
  rejected?: boolean;
  /** standard: a YAML file with criteria, exemplars and anchors to save */
  set?: string;
  /** standard: the owner confirms the pack */
  confirm?: boolean;
  /** standard: ask the workflow's research agent to put the pack together */
  research?: boolean;
  /** standard: a verifier's scores of the examples with a known score, as JSON */
  calibrate?: string;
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
  /** Any other call to the backend (default: fetch). */
  call?: (method: 'GET' | 'PUT', urlPath: string, body: unknown, port: string) => Promise<{ status: number; body: any }>;
  /** Reads a text file (default: the real one). */
  readText?: (file: string) => Promise<string>;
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
  print(`Examined: ${e.agents} agents, ${e.steps} steps, ${e.tiers} tiers, ${e.skills} skills, ${e.humanGates} human gates${e.standardChecks ? `, ${e.standardChecks} standard checks` : ''}`);
  for (const issue of validation.errors) print(chalk.red(`  error    ${issue.field ? `${issue.field}: ` : ''}${issue.message}`));
  for (const issue of validation.warnings) print(chalk.yellow(`  warning  ${issue.field ? `${issue.field}: ` : ''}${issue.message}`));
  print(validation.valid ? chalk.green('Valid.') : chalk.red(`Not valid: ${validation.errors.length} problem(s).`));
}

async function callBackend(method: 'GET' | 'PUT', urlPath: string, body: unknown, port: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://localhost:${port}${urlPath}`, {
    method,
    ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const STANDARD_STATE_TEXT: Record<WorkflowStandardState['state'], string> = {
  'not-needed': 'This workflow states no standard (a version 1 file).',
  'in-file': 'The standard is the list of checks in the workflow file. Nothing to set up.',
  missing: 'No standard pack yet.',
  incomplete: 'The pack is not complete.',
  draft: 'The pack is complete and waits for the owner to confirm it.',
  ready: 'The pack is confirmed. Runs may start.',
};

function printStandard(state: WorkflowStandardState, print: (line: string) => void): void {
  const colour = state.canRun ? chalk.green : state.state === 'draft' ? chalk.yellow : chalk.red;
  print(colour(STANDARD_STATE_TEXT[state.state] ?? state.state));
  if (state.folder) print(chalk.gray(state.folder));
  const pack = state.pack;
  if (pack) {
    print(`Version ${pack.version}: ${pack.criteria.length} criteria, ${pack.exemplars.length} good examples, ${pack.anchors.length} with a known score.`);
    for (const c of pack.criteria) print(`  ${c.id} (${c.weight}): ${c.name}`);
    if (pack.confirmed) print(chalk.gray(`Confirmed ${pack.confirmed.at.slice(0, 10)} (version ${pack.confirmed.version}).`));
  }
  if (state.staleDays) print(chalk.yellow(`Last changed ${state.staleDays} days ago: time to look at it again.`));
  for (const problem of state.problems) print(chalk.red(`  ${problem}`));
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
 * @param action - list | show | validate | install | fit | run | wait | standard | verdict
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
      for (const rule of describeWorkflowRules(def)) print(`  [${rule.keptBy === 'crewly' ? brandText('Crewly checks') : 'agents follow'}] ${rule.text}`);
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
        print(chalk.red(brand`Could not reach the Crewly backend on port ${port}: ${(error as Error).message}. Is Crewly running?`));
        return 1;
      }
      if (options.json) {
        print(JSON.stringify(res.body, null, 2));
        return res.status < 300 ? 0 : 1;
      }
      const fit: WorkflowFit | undefined = action === 'fit' ? res.body?.data : res.body?.data?.fit;
      if (res.status >= 300) {
        print(chalk.red(res.body?.error ?? `The backend answered ${res.status}`));
        if (res.body?.code === 'standard-not-ready') {
          print(`See what is missing: crewly workflow standard ${target} --team ${options.team}`);
          return 1;
        }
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

    case 'standard': {
      if (!needTarget('id')) return 1;
      if (!options.team) {
        print(chalk.red('--team <teamId> is required for standard'));
        return 1;
      }
      const base = `/api/workflows/${encodeURIComponent(target as string)}/standard`;
      const call = deps.call ?? callBackend;
      let res: { status: number; body: any };
      try {
        if (options.set) {
          let pack: unknown;
          try {
            pack = parseYaml(await (deps.readText ?? ((file: string) => readFile(file, 'utf8')))(path.resolve(options.set)));
          } catch (error) {
            print(chalk.red(`Could not read ${options.set}: ${(error as Error).message}`));
            return 1;
          }
          res = await call('PUT', base, { teamId: options.team, pack, by: process.env.CREWLY_SESSION_NAME || 'cli' }, port);
        } else if (options.calibrate) {
          let scores: unknown;
          try {
            scores = JSON.parse(options.calibrate);
          } catch {
            print(chalk.red('--calibrate takes JSON: \'{"<example id>": <score>, …}\''));
            return 1;
          }
          res = await deps.post(`${base}/calibrate`, { teamId: options.team, scores, by: process.env.CREWLY_SESSION_NAME || 'cli' }, port);
        } else if (options.confirm) {
          res = await deps.post(`${base}/confirm`, { teamId: options.team }, port);
        } else if (options.research) {
          res = await deps.post(`${base}/research`, { teamId: options.team }, port);
        } else {
          res = await call('GET', `${base}?teamId=${encodeURIComponent(options.team)}`, undefined, port);
        }
      } catch (error) {
        print(chalk.red(brand`Could not reach the Crewly backend on port ${port}: ${(error as Error).message}. Is Crewly running?`));
        return 1;
      }
      if (options.json) {
        print(JSON.stringify(res.body, null, 2));
        return res.status < 300 ? 0 : 1;
      }
      if (res.status >= 300) {
        print(chalk.red(res.status === 401 || res.status === 403 ? 'Only the owner can confirm a standard pack.' : res.body?.error ?? `The backend answered ${res.status}`));
        if (res.body?.data?.state) printStandard(res.body.data, print);
        return 1;
      }
      if (options.calibrate && !options.set && res.status < 300) {
        const r = res.body.data as { passed: boolean; round: number; maxRounds: number; triesLeft: number; missed: Array<{ id: string; direction: string }>; already?: boolean };
        if (r.passed) {
          print(chalk.green(r.already ? 'Already calibrated on this version of the pack.' : `Calibrated (try ${r.round} of ${r.maxRounds}). Your verdicts count.`));
          return 0;
        }
        print(chalk.yellow(`Not calibrated (try ${r.round} of ${r.maxRounds}, ${r.triesLeft} left).`));
        for (const m of r.missed) print(`  ${m.id}: scored ${m.direction === 'too-high' ? 'too high' : 'too low'}`);
        print(r.triesLeft > 0 ? 'Re-read the criteria and the good examples, then score again.' : 'No tries left: stop and tell the lead. Do not judge new work.');
        return 1;
      }
      if (options.research && !options.set && !options.confirm) {
        const asked = res.body.data;
        print(asked.delivered ? chalk.green(`Asked ${asked.memberName} to put the standard pack together.`) : chalk.yellow(`${asked.memberName} could not be reached right now.`));
        return asked.delivered ? 0 : 1;
      }
      printStandard(res.body.data, print);
      const calibrated = (res.body.data.calibration?.calibrated ?? []) as Array<{ by: string; at: string }>;
      if (res.body.data.state === 'ready' && !options.set) print(calibrated.length ? `Calibrated on this version: ${calibrated.map((c) => c.by).join(', ')}.` : 'Nobody is calibrated on this version yet.');
      if (res.body.data.state === 'draft') print(res.body.data.ownerAsked ? 'The owner has been asked to confirm it.' : `The owner confirms it with: crewly workflow standard ${target} --team ${options.team} --confirm`);
      return options.set ? (res.body.data.state === 'incomplete' ? 1 : 0) : 0;
    }

    case 'verdict': {
      const score = Number(options.score);
      if (!target || options.score === undefined || !Number.isFinite(score)) {
        print(chalk.red('Use: crewly workflow verdict <run id> --score <number> [--item <which piece>] [--note <text>]'));
        return 1;
      }
      let res: { status: number; body: any };
      try {
        res = await deps.post(
          `/api/workflows/runs/${encodeURIComponent(target)}/verdict`,
          { score, ...(options.item ? { item: options.item } : {}), ...(options.note ? { note: options.note } : {}), by: process.env.CREWLY_SESSION_NAME || 'cli' },
          port,
        );
      } catch (error) {
        print(chalk.red(brand`Could not reach the Crewly backend on port ${port}: ${(error as Error).message}. Is Crewly running?`));
        return 1;
      }
      if (options.json) {
        print(JSON.stringify(res.body, null, 2));
        return res.status < 300 ? 0 : 1;
      }
      if (res.status >= 300) {
        print(chalk.red(res.body?.error ?? `The backend answered ${res.status}`));
        return 1;
      }
      print(chalk.green(`Recorded. The run's score is now ${res.body.data.score} (${res.body.data.verdicts.length} ${res.body.data.verdicts.length === 1 ? 'verdict' : 'verdicts'}).`));
      return 0;
    }

    case 'hand-in':
    case 'open':
    case 'report':
    case 'finish': {
      const by = process.env.CREWLY_SESSION_NAME || 'cli';
      const number = (value: string | undefined): number | undefined => (value === undefined ? undefined : Number(value));
      const score = number(options.score);
      const spend = number(options.spend);
      let urlPath: string;
      let body: Record<string, unknown>;
      if (action === 'hand-in') {
        const outputs: Record<string, string> = {};
        for (const pair of options.output ?? []) {
          const at = pair.indexOf('=');
          if (at > 0) outputs[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
        }
        if (!target || !options.step || (score !== undefined && !Number.isFinite(score)) || (options.output ?? []).some((pair) => pair.indexOf('=') <= 0)) {
          print(chalk.red('Use: crewly workflow hand-in <run id> --step <step> [--output name=<where>]... [--score <number>] [--rejected] [--note <text>]'));
          return 1;
        }
        urlPath = `/api/workflows/runs/${encodeURIComponent(target)}/steps/${encodeURIComponent(options.step)}/hand-in`;
        body = { outputs, ...(score !== undefined ? { score } : {}), ...(options.rejected ? { rejected: true } : {}), ...(options.note ? { note: options.note } : {}), by };
      } else if (action === 'open') {
        if (!target || !options.team) {
          print(chalk.red('Use: crewly workflow open <workflow id> --team <teamId> [--title <text>] [--program <what runs it>] [--folder <path>]'));
          return 1;
        }
        urlPath = `/api/workflows/${encodeURIComponent(target)}/program-run`;
        body = { teamId: options.team, ...(options.title ? { title: options.title } : {}), ...(options.program ? { program: options.program } : {}), ...(options.folder ? { folder: options.folder } : {}), by };
      } else if (action === 'report') {
        if (!target || !options.step || !options.state || (score !== undefined && !Number.isFinite(score)) || (spend !== undefined && !Number.isFinite(spend))) {
          print(chalk.red('Use: crewly workflow report <run id> --step <step> --state working|done|sent-back|stuck [--score <number>] [--spend <usd>] [--note <text>]'));
          return 1;
        }
        urlPath = `/api/workflows/runs/${encodeURIComponent(target)}/steps/${encodeURIComponent(options.step)}/report`;
        body = { state: options.state, ...(score !== undefined ? { score } : {}), ...(spend !== undefined ? { spendUsd: spend } : {}), ...(options.note ? { note: options.note } : {}), by };
      } else {
        if (!target || !options.outcome) {
          print(chalk.red('Use: crewly workflow finish <run id> --outcome done|failed [--note <text>]'));
          return 1;
        }
        urlPath = `/api/workflows/runs/${encodeURIComponent(target)}/finish`;
        body = { outcome: options.outcome, ...(options.note ? { note: options.note } : {}) };
      }
      let res: { status: number; body: any };
      try {
        res = await deps.post(urlPath, body, port);
      } catch (error) {
        print(chalk.red(brand`Could not reach the Crewly backend on port ${port}: ${(error as Error).message}. Is Crewly running?`));
        return 1;
      }
      if (options.json) {
        print(JSON.stringify(res.body, null, 2));
        return res.status < 300 && res.body?.data?.accepted !== false ? 0 : 1;
      }
      if (res.status >= 300) {
        print(chalk.red(res.body?.error ?? `The backend answered ${res.status}`));
        return 1;
      }
      const data = res.body.data ?? {};
      if (action === 'hand-in') {
        for (const check of data.checks ?? []) {
          print(`${check.ok ? chalk.green('  passed') : chalk.red('  failed')}  ${check.says ?? check.id}${typeof check.seconds === 'number' ? chalk.gray(` (${check.seconds}s)`) : ''}`);
          if (!check.ok && check.tail) print(chalk.gray(String(check.tail).split('\n').map((line: string) => `          ${line}`).join('\n')));
        }
        print(data.accepted ? chalk.green(data.message) : chalk.red(data.message));
        return data.accepted ? 0 : 1;
      }
      if (action === 'open') {
        print(chalk.green(`Run ${data.runId} is open. Steps: ${(data.steps ?? []).join(', ')}.`));
        print(`Report each step:  crewly workflow report ${data.runId} --step <step> --state working|done|sent-back|stuck`);
        print(`When it is over:   crewly workflow finish ${data.runId} --outcome done|failed`);
        return 0;
      }
      print(chalk.green(action === 'report' ? `Recorded: ${options.step} is ${options.state}.` : `The run is closed as ${data.outcome}.`));
      return 0;
    }

    case 'owner-said': {
      if (!target || options.accepted === options.rejected || !options.note?.trim()) {
        print(chalk.red('Use: crewly workflow owner-said <run id> --accepted | --rejected --note "<what the owner said, in their words>" [--item <which piece>]'));
        return 1;
      }
      let res: { status: number; body: any };
      try {
        res = await deps.post(
          `/api/workflows/runs/${encodeURIComponent(target)}/owner-verdict`,
          { verdict: options.accepted ? 'accepted' : 'rejected', note: options.note.trim(), ...(options.item ? { item: options.item } : {}) },
          port,
        );
      } catch (error) {
        print(chalk.red(brand`Could not reach the Crewly backend on port ${port}: ${(error as Error).message}. Is Crewly running?`));
        return 1;
      }
      if (options.json) {
        print(JSON.stringify(res.body, null, 2));
        return res.status < 300 ? 0 : 1;
      }
      if (res.status >= 300) {
        print(chalk.red(res.body?.error ?? `The backend answered ${res.status}`));
        return 1;
      }
      print(chalk.green(`Kept with the run${res.body.data.standard ? " and beside the team's standard pack: later runs are briefed with it" : ''}.`));
      if (res.body.data.standard?.feedback?.drift) print(chalk.yellow('The owner has now disagreed with the verifier more than once on this version of the pack. Have the criteria revised and confirmed again.'));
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
      print(chalk.red(`Unknown action "${action}". Use: list | show | validate | install | fit | run | wait | standard | verdict | owner-said | hand-in | open | report | finish`));
      return 1;
  }
}
