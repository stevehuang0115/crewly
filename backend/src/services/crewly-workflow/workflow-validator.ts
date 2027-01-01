/**
 * Validator for a Crewly Workflow file (specs/2026-12-20-crewly-workflow-v1.md, 2.10).
 *
 * Pure: it looks only at the parsed file. Whether a skill exists on this
 * machine, or a team has the members, is the fit check's job.
 *
 * The report says what was examined; a file with no agents or no steps
 * examined nothing and does not pass.
 *
 * @module services/crewly-workflow/workflow-validator
 */

import type {
  WorkflowDefinition,
  WorkflowExamined,
  WorkflowValidationIssue,
  WorkflowValidationResult,
} from './workflow.types.js';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ARTIFACT = /^[A-Za-z][A-Za-z0-9_-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

const TOP_LEVEL_KEYS = new Set([
  'schemaVersion', 'id', 'name', 'description', 'version', 'author', 'category', 'tags', 'crewly',
  'flow', 'program', 'inputs', 'outputs', 'agents', 'steps', 'decomposer', 'verifier', 'standard', 'calibration', 'rework', 'stop', 'humanGates',
]);
const AGENT_KEYS = new Set(['id', 'role', 'description', 'canDelegate', 'needs', 'count']);
const NEEDS_KEYS = new Set(['skills', 'tools', 'connectors', 'model', 'runtime']);
const STEP_KEYS = new Set(['id', 'agent', 'does', 'consumes', 'produces', 'next', 'forEach', 'timeout', 'checks', 'gate', 'backTo']);
const STEP_CHECK_KEYS = new Set(['id', 'run', 'says', 'timeout']);
const PROGRAM_KEYS = new Set(['kind', 'path', 'note']);
/** Most checks one step may name, and the longest one may run (seconds): as in workflow-keeper.ts. */
const CHECKS_MAX = 12;
const CHECK_MAX_SECONDS = 3600;
const VERIFIER_KEYS = new Set(['method', 'agent', 'step', 'skill', 'scale', 'tiers', 'checks', 'passPolicy', 'independence', 'cite']);
const STANDARD_KEYS = new Set(['kind', 'checks', 'sources', 'scope', 'min', 'research', 'confirm', 'refreshDays']);
const STANDARD_CHECK_KEYS = new Set(['id', 'says', 'verify']);
const STANDARD_EXEMPLAR_ONLY = ['sources', 'scope', 'min', 'research', 'confirm', 'refreshDays'];
const CALIBRATION_KEYS = new Set(['tolerance', 'maxRounds', 'onFail']);
const TIER_KEYS = new Set(['id', 'from', 'below', 'action', 'then', 'flag']);
const REWORK_KEYS = new Set(['maxRounds', 'carry', 'onExhausted', 'escalateTo']);
const STOP_KEYS = new Set(['maxMinutes', 'stallMinutes', 'onStall', 'onFail']);
const GATE_KEYS = new Set(['id', 'after', 'who', 'note']);

/** Fields an earlier draft of the format had; each now lives in one place. */
const MOVED_FIELDS: Record<string, string> = {
  'steps.verify': 'the acceptance step is named once, in verifier.step',
  'verifier.sendBack': 'rejected work always goes back to its author; what goes with it is rework.carry',
  'rework.sendTo': 'rejected work always goes back to its author',
};

/** Largest number of rework rounds a workflow may declare. */
export const WORKFLOW_MAX_REWORK_ROUNDS = 20;
/** Most tries at calibration a workflow may declare. */
export const WORKFLOW_MAX_CALIBRATION_ROUNDS = 10;
/** Fewest examples with a known score a pack may be asked for: one above the bar and one below it. */
export const WORKFLOW_MIN_ANCHORS = 2;
/** Longest run a workflow may declare, in minutes (7 days). */
export const WORKFLOW_MAX_RUN_MINUTES = 7 * 24 * 60;

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isCount(value: unknown, min = 1): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min;
}

/**
 * Validates a parsed workflow file.
 *
 * @param raw - The parsed YAML
 * @returns Errors, warnings and what was examined; `valid` is false on any error or when nothing was examined
 */
export function validateWorkflow(raw: unknown): WorkflowValidationResult {
  const errors: WorkflowValidationIssue[] = [];
  const warnings: WorkflowValidationIssue[] = [];
  const examined: WorkflowExamined = { agents: 0, steps: 0, tiers: 0, skills: 0, humanGates: 0 };
  const err = (field: string, message: string): void => void errors.push({ field, message });
  const warn = (field: string, message: string): void => void warnings.push({ field, message });
  const done = (): WorkflowValidationResult => ({ valid: errors.length === 0, errors, warnings, examined });

  if (!isObj(raw)) {
    err('', 'the file must be a YAML mapping');
    return done();
  }

  const unknownKeys = (obj: Obj, allowed: Set<string>, at: string, movedPrefix?: string): void => {
    for (const key of Object.keys(obj)) {
      if (allowed.has(key)) continue;
      const moved = movedPrefix ? MOVED_FIELDS[`${movedPrefix}.${key}`] : undefined;
      err(at ? `${at}.${key}` : key, moved ? `this field was removed: ${moved}` : 'unknown field');
    }
  };
  /** Skill references: an id, or `{ id, minVersion }`. Returns the ids. */
  const skillList = (value: unknown, at: string): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      err(at, 'must be a list');
      return [];
    }
    const out: string[] = [];
    value.forEach((item, i) => {
      if (isText(item)) return void out.push(item);
      if (!isObj(item) || !isText(item.id)) return err(`${at}[${i}]`, 'must be a skill id, or { id, minVersion }');
      for (const key of Object.keys(item)) if (key !== 'id' && key !== 'minVersion') err(`${at}[${i}].${key}`, 'unknown field');
      if (item.minVersion !== undefined && !/^\d+(\.\d+){0,3}$/.test(String(item.minVersion))) {
        err(`${at}[${i}].minVersion`, 'must be a version such as "1.1" or "2.0.3" (write it in quotes)');
      }
      out.push(item.id);
    });
    return out;
  };
  const textList = (value: unknown, at: string, pattern?: RegExp): string[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      err(at, 'must be a list');
      return [];
    }
    const out: string[] = [];
    value.forEach((item, i) => {
      if (!isText(item) || (pattern && !pattern.test(item))) err(`${at}[${i}]`, pattern ? 'must be a name (letters, digits, - and _)' : 'must be non-empty text');
      else out.push(item);
    });
    return out;
  };

  unknownKeys(raw, TOP_LEVEL_KEYS, '');
  if (raw.flow !== undefined && raw.flow !== 'brief' && raw.flow !== 'kept' && raw.flow !== 'program') err('flow', 'must be brief, kept or program');
  if (raw.program !== undefined) {
    if (!isObj(raw.program) || !isText(raw.program.kind)) err('program', 'must be { kind, path?, note? }');
    else unknownKeys(raw.program, PROGRAM_KEYS, 'program');
    if (raw.flow !== 'program') err('program', 'only a workflow with flow: program names its program');
  }

  // ----- header -----
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) err('schemaVersion', 'must be 1 or 2');
  const v2 = raw.schemaVersion === 2;
  if (!isText(raw.id) || !SLUG.test(raw.id)) err('id', 'must be a slug: lowercase letters, digits and dashes');
  if (!isText(raw.name)) err('name', 'is required');
  if (!isText(raw.description)) err('description', 'is required: the one line a person reads in the list');
  if (!isText(raw.version) || !SEMVER.test(raw.version)) err('version', 'must be a version such as 1.0.0');
  textList(raw.tags, 'tags');

  // ----- inputs / outputs -----
  const inputIds = new Set<string>();
  if (raw.inputs !== undefined && !Array.isArray(raw.inputs)) err('inputs', 'must be a list');
  (Array.isArray(raw.inputs) ? raw.inputs : []).forEach((input, i) => {
    const at = `inputs[${i}]`;
    if (!isObj(input)) return err(at, 'must be a mapping');
    if (!isText(input.id) || !ARTIFACT.test(input.id)) return err(`${at}.id`, 'must be a name');
    if (inputIds.has(input.id)) err(`${at}.id`, `"${input.id}" is used twice`);
    inputIds.add(input.id);
    if (!['text', 'choice', 'file', 'url'].includes(input.type as string)) err(`${at}.type`, 'must be text, choice, file or url');
    if (input.type === 'choice' && textList(input.options, `${at}.options`).length === 0) err(`${at}.options`, 'a choice needs at least one option');
  });
  if (raw.outputs !== undefined && !Array.isArray(raw.outputs)) err('outputs', 'must be a list');
  (Array.isArray(raw.outputs) ? raw.outputs : []).forEach((output, i) => {
    const at = `outputs[${i}]`;
    if (!isObj(output)) return err(at, 'must be a mapping');
    if (!isText(output.id)) err(`${at}.id`, 'is required');
    if (!['file', 'url', 'pr', 'text'].includes(output.kind as string)) err(`${at}.kind`, 'must be file, url, pr or text');
  });

  // ----- agents -----
  const agents = new Map<string, Obj>();
  const skills = new Set<string>();
  if (!Array.isArray(raw.agents) || raw.agents.length === 0) err('agents', 'at least one agent is required');
  (Array.isArray(raw.agents) ? raw.agents : []).forEach((agent, i) => {
    const at = `agents[${i}]`;
    if (!isObj(agent)) return err(at, 'must be a mapping');
    examined.agents += 1;
    unknownKeys(agent, AGENT_KEYS, at);
    if (!isText(agent.id) || !SLUG.test(agent.id)) return err(`${at}.id`, 'must be a slug');
    if (agents.has(agent.id)) err(`${at}.id`, `"${agent.id}" is used twice`);
    agents.set(agent.id, agent);
    if (!isText(agent.role)) err(`${at}.role`, 'is required: the team role this position is filled from');
    if (agent.count !== undefined && !isCount(agent.count)) err(`${at}.count`, 'must be a whole number, 1 or more');
    if (agent.canDelegate !== undefined && typeof agent.canDelegate !== 'boolean') err(`${at}.canDelegate`, 'must be true or false');
    if (agent.needs === undefined) return;
    if (!isObj(agent.needs)) return err(`${at}.needs`, 'must be a mapping');
    unknownKeys(agent.needs, NEEDS_KEYS, `${at}.needs`);
    for (const skill of skillList(agent.needs.skills, `${at}.needs.skills`)) skills.add(skill);
    textList(agent.needs.connectors, `${at}.needs.connectors`);
    if (agent.needs.runtime !== undefined && !isText(agent.needs.runtime)) err(`${at}.needs.runtime`, 'must be "any" or a runtime type');
    if (agent.needs.model !== undefined) {
      const tier = isObj(agent.needs.model) ? agent.needs.model.tier : undefined;
      if (!['fast', 'standard', 'strong'].includes(tier as string)) {
        err(`${at}.needs.model.tier`, 'must be fast, standard or strong (a tier, never a model name)');
      }
    }
    if (agent.needs.tools !== undefined) {
      if (!Array.isArray(agent.needs.tools)) err(`${at}.needs.tools`, 'must be a list');
      else {
        agent.needs.tools.forEach((tool, t) => {
          if (!isObj(tool) || !isText(tool.name) || !isText(tool.check)) err(`${at}.needs.tools[${t}]`, 'needs a name and a check command');
        });
      }
    }
  });

  // ----- steps -----
  const steps = new Map<string, { index: number; step: Obj }>();
  const stepList = Array.isArray(raw.steps) ? raw.steps : [];
  if (stepList.length === 0) err('steps', 'at least one step is required');
  stepList.forEach((step, i) => {
    if (isObj(step) && isText(step.id) && !steps.has(step.id)) steps.set(step.id, { index: i, step });
  });
  const produced = new Set<string>(inputIds);
  const producedBy = new Map<string, string>();
  const seenStepIds = new Set<string>();
  stepList.forEach((step, i) => {
    const at = `steps[${i}]`;
    if (!isObj(step)) return err(at, 'must be a mapping');
    examined.steps += 1;
    unknownKeys(step, STEP_KEYS, at, 'steps');
    if (!isText(step.id) || !SLUG.test(step.id)) err(`${at}.id`, 'must be a slug');
    else if (seenStepIds.has(step.id)) err(`${at}.id`, `"${step.id}" is used twice`);
    else seenStepIds.add(step.id);
    if (!isText(step.agent) || !agents.has(step.agent)) err(`${at}.agent`, `"${String(step.agent)}" is not one of the agents`);
    if (!isText(step.does)) err(`${at}.does`, 'is required: what the agent does in this step');
    if (step.timeout !== undefined && !isCount(step.timeout)) err(`${at}.timeout`, 'must be whole minutes, 1 or more');
    if (step.checks !== undefined) {
      if (!Array.isArray(step.checks)) err(`${at}.checks`, 'must be a list');
      else {
        if (step.checks.length > CHECKS_MAX) err(`${at}.checks`, `at most ${CHECKS_MAX} checks`);
        if (raw.flow !== 'kept') err(`${at}.checks`, 'checks are run by Crewly, so the workflow must say flow: kept');
        const seenChecks = new Set<string>();
        step.checks.forEach((check, c) => {
          const where = `${at}.checks[${c}]`;
          if (!isObj(check)) return err(where, 'must be a mapping');
          unknownKeys(check, STEP_CHECK_KEYS, where);
          if (!isText(check.id) || !SLUG.test(check.id)) err(`${where}.id`, 'must be a slug');
          else if (seenChecks.has(check.id)) err(`${where}.id`, `"${check.id}" is used twice`);
          else seenChecks.add(check.id);
          if (!isText(check.run)) err(`${where}.run`, 'is required: the command that exits 0 when the work is in order');
          if (check.says !== undefined && !isText(check.says)) err(`${where}.says`, 'must be non-empty text');
          if (check.timeout !== undefined && (!isCount(check.timeout) || check.timeout > CHECK_MAX_SECONDS)) err(`${where}.timeout`, `must be whole seconds, 1 to ${CHECK_MAX_SECONDS}`);
        });
      }
    }
    if (step.gate !== undefined) {
      if (!isObj(step.gate) || typeof step.gate.minScore !== 'number' || !Number.isFinite(step.gate.minScore)) err(`${at}.gate`, 'must be { minScore: <number> }');
      else for (const key of Object.keys(step.gate)) if (key !== 'minScore') err(`${at}.gate.${key}`, 'unknown field');
      if (raw.flow !== 'kept') err(`${at}.gate`, 'a gate is kept by Crewly, so the workflow must say flow: kept');
    }
    if (step.backTo !== undefined) {
      const target = isText(step.backTo) ? steps.get(step.backTo) : undefined;
      if (!target) err(`${at}.backTo`, `"${String(step.backTo)}" is not a step`);
      else if (target.index >= i) err(`${at}.backTo`, 'must name an earlier step');
    }

    const consumes = textList(step.consumes, `${at}.consumes`, ARTIFACT);
    consumes.forEach((name, c) => {
      if (!produced.has(name)) err(`${at}.consumes[${c}]`, `"${name}" is not an input and no earlier step produces it`);
    });
    if (step.forEach !== undefined) {
      if (!isText(step.forEach) || !produced.has(step.forEach)) {
        err(`${at}.forEach`, `"${String(step.forEach)}" is not an input and no earlier step produces it`);
      } else if (!consumes.includes(step.forEach)) {
        err(`${at}.forEach`, `"${step.forEach}" must also be listed in consumes`);
      }
    }
    textList(step.next, `${at}.next`).forEach((next, n) => {
      const target = steps.get(next);
      if (!target) err(`${at}.next[${n}]`, `"${next}" is not a step`);
      else if (target.index <= i) err(`${at}.next[${n}]`, `"${next}" comes earlier: steps only hand forward (going back is what rework is for)`);
    });
    for (const name of textList(step.produces, `${at}.produces`, ARTIFACT)) {
      if (isText(step.id) && !producedBy.has(name)) producedBy.set(name, step.id);
      produced.add(name);
    }
  });
  // A step nobody hands to (except the first) is never reached.
  const reached = new Set<string>();
  stepList.forEach((step) => {
    if (isObj(step) && Array.isArray(step.next)) for (const n of step.next) if (typeof n === 'string') reached.add(n);
  });
  stepList.forEach((step, i) => {
    if (i > 0 && isObj(step) && isText(step.id) && !reached.has(step.id)) err(`steps[${i}]`, `no step hands to "${step.id}"`);
  });

  // ----- decomposer -----
  const decomposer = raw.decomposer;
  if (!isText(decomposer) || !agents.has(decomposer)) {
    err('decomposer', 'is required: the agent that breaks the job down');
  } else {
    if (agents.get(decomposer)?.canDelegate !== true) err('decomposer', `"${decomposer}" must have canDelegate: true`);
    const first = stepList[0];
    if (isObj(first) && first.agent !== decomposer) err('steps[0].agent', `the first step belongs to the decomposer ("${decomposer}")`);
  }

  // ----- human gates -----
  const gates = new Set<string>();
  if (raw.humanGates !== undefined && !Array.isArray(raw.humanGates)) err('humanGates', 'must be a list');
  (Array.isArray(raw.humanGates) ? raw.humanGates : []).forEach((gate, i) => {
    const at = `humanGates[${i}]`;
    if (!isObj(gate)) return err(at, 'must be a mapping');
    examined.humanGates += 1;
    unknownKeys(gate, GATE_KEYS, at);
    if (!isText(gate.id) || !SLUG.test(gate.id)) err(`${at}.id`, 'must be a slug');
    else if (gates.has(gate.id)) err(`${at}.id`, `"${gate.id}" is used twice`);
    else gates.add(gate.id);
    if (!isText(gate.after) || !steps.has(gate.after)) err(`${at}.after`, `"${String(gate.after)}" is not a step`);
    if (gate.who !== 'owner') err(`${at}.who`, 'must be owner');
  });

  // ----- verifier -----
  let verdictStep: string | undefined;
  let anyRework = false;
  const verifier = raw.verifier;
  if (!isObj(verifier)) {
    err('verifier', 'is required: who accepts the work and the bar');
  } else {
    unknownKeys(verifier, VERIFIER_KEYS, 'verifier', 'verifier');
    const method = verifier.method;
    if (!['scored', 'checklist', 'human'].includes(method as string)) err('verifier.method', 'must be scored, checklist or human');

    if (method === 'human') {
      if (gates.size === 0) err('humanGates', 'a human verifier needs a human gate');
      for (const key of ['agent', 'step', 'skill', 'scale', 'tiers', 'checks', 'independence']) {
        if (verifier[key] !== undefined) err(`verifier.${key}`, 'does not apply when a person is the verifier');
      }
    } else {
      if (!isText(verifier.agent) || !agents.has(verifier.agent)) {
        err('verifier.agent', 'is required: the agent that accepts the work');
      } else if (verifier.agent === decomposer) {
        err('verifier.agent', 'the decomposer and the verifier must be different agents');
      }
      const entry = isText(verifier.step) ? steps.get(verifier.step) : undefined;
      if (!entry) {
        err('verifier.step', 'is required: the step that produces the verdict');
      } else {
        verdictStep = verifier.step as string;
        if (entry.step.agent !== verifier.agent) err('verifier.step', `step "${verdictStep}" is not done by the verifier agent`);
        if (textList(entry.step.consumes, '').length === 0) err('verifier.step', `step "${verdictStep}" consumes nothing, so it has nothing to judge`);
      }
      if (verifier.skill !== undefined) {
        if (!isText(verifier.skill)) err('verifier.skill', 'must be a skill id');
        else skills.add(verifier.skill);
      }
    }

    if (method === 'scored') {
      const scale = verifier.scale;
      const min = isObj(scale) ? scale.min : undefined;
      const max = isObj(scale) ? scale.max : undefined;
      if (typeof min !== 'number' || typeof max !== 'number' || !(min < max)) {
        err('verifier.scale', 'needs min and max, with min below max');
      } else if (!Array.isArray(verifier.tiers) || verifier.tiers.length === 0) {
        err('verifier.tiers', 'at least one tier is required');
      } else {
        const tierIds = new Set<string>();
        let cursor = min;
        let open = false;
        let anyAccept = false;
        verifier.tiers.forEach((tier, i) => {
          const at = `verifier.tiers[${i}]`;
          if (!isObj(tier)) return err(at, 'must be a mapping');
          examined.tiers += 1;
          unknownKeys(tier, TIER_KEYS, at);
          if (!isText(tier.id) || !SLUG.test(tier.id)) err(`${at}.id`, 'must be a slug');
          else if (tierIds.has(tier.id)) err(`${at}.id`, `"${tier.id}" is used twice`);
          else tierIds.add(tier.id);
          if (tier.action !== 'accept' && tier.action !== 'rework') err(`${at}.action`, 'must be accept or rework');
          if (tier.action === 'accept') anyAccept = true;
          if (tier.action === 'rework') anyRework = true;
          if (tier.then !== undefined) {
            if (tier.then !== 'human-gate') err(`${at}.then`, 'must be human-gate');
            else if (tier.action !== 'accept') err(`${at}.then`, 'only an accepted tier goes to a human gate');
            else if (gates.size === 0) err(`${at}.then`, 'there is no human gate to go to');
          }
          if (open) return err(at, 'comes after a tier with no upper end');
          const from = tier.from === undefined ? cursor : tier.from;
          if (typeof from !== 'number') return err(`${at}.from`, 'must be a number');
          if (from !== cursor) {
            err(`${at}.from`, from > cursor ? `scores from ${cursor} up to ${from} belong to no tier` : `overlaps the tier before it (which ends at ${cursor})`);
          }
          if (tier.below === undefined) {
            open = true;
            return;
          }
          if (typeof tier.below !== 'number' || tier.below <= from) return err(`${at}.below`, 'must be a number above the tier\'s start');
          if (tier.below > max) err(`${at}.below`, `is above the scale's max (${max})`);
          cursor = tier.below;
        });
        if (!open && cursor <= max) err('verifier.tiers', `scores from ${cursor} to ${max} belong to no tier: leave "below" off the last tier`);
        if (!anyAccept) err('verifier.tiers', 'no tier accepts the work');
      }
    }

    if (method === 'checklist') {
      if (v2) {
        if (verifier.checks !== undefined) err('verifier.checks', 'in a version 2 file the checks are stated once, in standard.checks');
      } else if (textList(verifier.checks, 'verifier.checks').length === 0) err('verifier.checks', 'at least one check is required');
      if (verifier.passPolicy !== undefined && verifier.passPolicy !== 'all' && verifier.passPolicy !== 'majority') {
        err('verifier.passPolicy', 'must be all or majority');
      }
      anyRework = true;
    }

    if (verifier.independence !== undefined && method !== 'human') {
      const ind = verifier.independence;
      if (!isObj(ind)) err('verifier.independence', 'must be a mapping');
      else {
        if (ind.notAuthor !== undefined && typeof ind.notAuthor !== 'boolean') err('verifier.independence.notAuthor', 'must be true or false');
        if (ind.noiseBand !== undefined && (typeof ind.noiseBand !== 'number' || ind.noiseBand < 0)) err('verifier.independence.noiseBand', 'must be 0 or more');
        if (ind.reviewers !== undefined) {
          const seats = isText(verifier.agent) ? (agents.get(verifier.agent)?.count ?? 1) : 1;
          if (!isCount(ind.reviewers)) err('verifier.independence.reviewers', 'must be a whole number, 1 or more');
          else if (isCount(seats) && ind.reviewers > seats) {
            err('verifier.independence.reviewers', `asks for ${ind.reviewers} reviewers but the verifier agent has count ${seats}`);
          }
        }
      }
    }
  }

  // ----- standard and calibration (version 2) -----
  const method = isObj(verifier) ? verifier.method : undefined;
  const standard = raw.standard;
  if (!v2) {
    if (raw.schemaVersion === 1) {
      if (standard !== undefined) err('standard', 'needs schemaVersion: 2');
      if (raw.calibration !== undefined) err('calibration', 'needs schemaVersion: 2');
      if (isObj(verifier) && verifier.cite !== undefined) err('verifier.cite', 'needs schemaVersion: 2');
      warn('standard', 'this workflow states no standard: the verifier judges without a stated measure of what good is. A version 2 file must state one.');
    }
  } else if (!isObj(standard)) {
    err('standard', 'is required: what good is, stated before any work starts (kind: checks or kind: exemplars)');
  } else {
    unknownKeys(standard, STANDARD_KEYS, 'standard');
    const kind = standard.kind;
    if (kind !== 'checks' && kind !== 'exemplars') err('standard.kind', 'must be checks or exemplars');

    if (kind === 'checks') {
      if (method === 'scored') err('standard.kind', 'a scored verifier needs kind: exemplars (a list of checks has no score)');
      for (const key of STANDARD_EXEMPLAR_ONLY) if (standard[key] !== undefined) err(`standard.${key}`, 'applies only to kind: exemplars');
      if (raw.calibration !== undefined) err('calibration', 'applies only to a standard of kind: exemplars');
      const checkIds = new Set<string>();
      if (!Array.isArray(standard.checks) || standard.checks.length === 0) err('standard.checks', 'at least one check is required');
      (Array.isArray(standard.checks) ? standard.checks : []).forEach((check, i) => {
        const at = `standard.checks[${i}]`;
        if (!isObj(check)) return err(at, 'must be a mapping with id, says and verify');
        examined.standardChecks = (examined.standardChecks ?? 0) + 1;
        unknownKeys(check, STANDARD_CHECK_KEYS, at);
        if (!isText(check.id) || !SLUG.test(check.id)) err(`${at}.id`, 'must be a slug');
        else if (checkIds.has(check.id)) err(`${at}.id`, `"${check.id}" is used twice`);
        else checkIds.add(check.id);
        if (!isText(check.says)) err(`${at}.says`, 'is required: what must be true');
        if (!isText(check.verify)) err(`${at}.verify`, 'is required: how the verifier finds out (the command to run, the file to read)');
      });
    }

    if (kind === 'exemplars') {
      if (method !== 'scored') err('standard.kind', 'kind: exemplars needs a scored verifier; a checklist or a person uses kind: checks');
      if (standard.checks !== undefined) err('standard.checks', 'applies only to kind: checks');
      const sources = textList(standard.sources, 'standard.sources');
      if (sources.length === 0) err('standard.sources', 'is required: owner, research, or both in the order to try them');
      sources.forEach((source, i) => {
        if (source !== 'owner' && source !== 'research') err(`standard.sources[${i}]`, 'must be owner or research');
      });
      const research = standard.research;
      if (sources.includes('research')) {
        if (!isObj(research)) err('standard.research', 'is required when research is a source: which agent finds the standard, and what it does');
        else {
          for (const key of Object.keys(research)) if (key !== 'agent' && key !== 'does') err(`standard.research.${key}`, 'unknown field');
          if (!isText(research.agent) || !agents.has(research.agent)) err('standard.research.agent', `"${String(research.agent)}" is not one of the agents`);
          else if (isObj(verifier) && research.agent === verifier.agent) err('standard.research.agent', 'the verifier does not pick its own standard: name another agent');
          if (!isText(research.does)) err('standard.research.does', 'is required: what the agent does to find the standard');
        }
      } else if (research !== undefined) {
        err('standard.research', 'applies only when research is one of the sources');
      }
      if (standard.scope !== undefined && standard.scope !== 'team') err('standard.scope', 'must be team');
      if (standard.min !== undefined) {
        if (!isObj(standard.min)) err('standard.min', 'must be a mapping');
        else {
          for (const key of Object.keys(standard.min)) if (key !== 'exemplars' && key !== 'anchors') err(`standard.min.${key}`, 'unknown field');
          if (standard.min.exemplars !== undefined && !isCount(standard.min.exemplars)) err('standard.min.exemplars', 'must be a whole number, 1 or more');
          if (standard.min.anchors !== undefined && !isCount(standard.min.anchors, WORKFLOW_MIN_ANCHORS)) {
            err('standard.min.anchors', `must be a whole number, ${WORKFLOW_MIN_ANCHORS} or more (one above the bar and one below it)`);
          }
        }
      }
      if (standard.confirm !== undefined && standard.confirm !== 'first-version' && standard.confirm !== 'every-version') {
        err('standard.confirm', 'must be first-version or every-version');
      }
      if (standard.refreshDays !== undefined && !isCount(standard.refreshDays)) err('standard.refreshDays', 'must be whole days, 1 or more');

      const calibration = raw.calibration;
      if (calibration !== undefined) {
        if (!isObj(calibration)) err('calibration', 'must be a mapping');
        else {
          unknownKeys(calibration, CALIBRATION_KEYS, 'calibration');
          const tolerance = calibration.tolerance;
          if (tolerance !== undefined && (typeof tolerance !== 'number' || tolerance < 0)) err('calibration.tolerance', 'must be 0 or more');
          const band = isObj(verifier) && isObj(verifier.independence) ? verifier.independence.noiseBand : undefined;
          if (typeof tolerance === 'number' && typeof band === 'number' && band > 0 && tolerance > band * 2) {
            err('calibration.tolerance', `is more than twice the noise band (${band}): a tolerance that wide calibrates nothing`);
          }
          if (calibration.maxRounds !== undefined && (!isCount(calibration.maxRounds) || calibration.maxRounds > WORKFLOW_MAX_CALIBRATION_ROUNDS)) {
            err('calibration.maxRounds', `must be a whole number from 1 to ${WORKFLOW_MAX_CALIBRATION_ROUNDS}`);
          }
          if (calibration.onFail !== undefined && calibration.onFail !== 'ask-owner' && calibration.onFail !== 'fail') err('calibration.onFail', 'must be ask-owner or fail');
        }
      }
    }

    if (isObj(verifier) && verifier.cite !== undefined) {
      if (typeof verifier.cite !== 'boolean') err('verifier.cite', 'must be true or false');
      else if (method === 'human') err('verifier.cite', 'does not apply when a person is the verifier');
    }
  }

  // ----- rework -----
  const rework = raw.rework;
  if (!isObj(rework)) {
    err('rework', 'is required: how many times work may go back, and what happens after');
  } else {
    unknownKeys(rework, REWORK_KEYS, 'rework', 'rework');
    if (!isCount(rework.maxRounds, anyRework ? 1 : 0) || rework.maxRounds > WORKFLOW_MAX_REWORK_ROUNDS) {
      err('rework.maxRounds', `is required: a whole number from 1 to ${WORKFLOW_MAX_REWORK_ROUNDS}`);
    }
    if (!['escalate', 'accept-best', 'fail'].includes(rework.onExhausted as string)) err('rework.onExhausted', 'must be escalate, accept-best or fail');
    if (rework.escalateTo !== undefined && (!isText(rework.escalateTo) || !agents.has(rework.escalateTo))) {
      err('rework.escalateTo', `"${String(rework.escalateTo)}" is not one of the agents`);
    }
    textList(rework.carry, 'rework.carry', ARTIFACT).forEach((name, i) => {
      if (verdictStep && producedBy.get(name) !== verdictStep) err(`rework.carry[${i}]`, `"${name}" is not produced by the verdict step "${verdictStep}"`);
    });
  }

  // ----- stop -----
  const stop = raw.stop;
  if (!isObj(stop)) {
    err('stop', 'is required: a workflow without a stop rule cannot be installed');
  } else {
    unknownKeys(stop, STOP_KEYS, 'stop');
    if (!isCount(stop.maxMinutes) || stop.maxMinutes > WORKFLOW_MAX_RUN_MINUTES) {
      err('stop.maxMinutes', `is required: whole minutes from 1 to ${WORKFLOW_MAX_RUN_MINUTES}`);
    }
    if (stop.stallMinutes !== undefined) {
      if (!isCount(stop.stallMinutes)) err('stop.stallMinutes', 'must be whole minutes, 1 or more');
      else if (isCount(stop.maxMinutes) && stop.stallMinutes >= stop.maxMinutes) err('stop.stallMinutes', 'must be shorter than maxMinutes');
    }
    if (stop.onStall !== undefined && !['ask-decomposer', 'report-owner', 'fail'].includes(stop.onStall as string)) {
      err('stop.onStall', 'must be ask-decomposer, report-owner or fail');
    }
    if (stop.onFail !== undefined && stop.onFail !== 'report-owner') err('stop.onFail', 'must be report-owner');
  }

  // ----- whole-file checks -----
  examined.skills = skills.size;
  if (examined.agents === 0 || examined.steps === 0) err('', 'nothing was examined: the file has no agents or no steps');
  for (const [id] of agents) {
    const used = stepList.some((step) => isObj(step) && step.agent === id);
    if (!used) warn('agents', `"${id}" has no step`);
  }

  return done();
}

/**
 * Narrows a parsed file to a definition once it has passed validation.
 *
 * @param raw - The parsed YAML
 * @param result - Its validation result
 * @returns The definition, or undefined when the file is not valid
 */
export function asWorkflowDefinition(raw: unknown, result: WorkflowValidationResult): WorkflowDefinition | undefined {
  return result.valid ? (raw as WorkflowDefinition) : undefined;
}
