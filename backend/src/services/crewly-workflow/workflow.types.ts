/**
 * Types for a Crewly Workflow: one `workflow.yaml` that says how several
 * agents work together on one kind of job (specs/2026-12-20-crewly-workflow-v1.md).
 *
 * A workflow names roles (not people), what each role needs, the steps and
 * hand-offs, who breaks the job down (decomposer), who accepts it (verifier)
 * with a pass bar, when work goes back, and when the run stops.
 *
 * @module services/crewly-workflow/workflow.types
 */

/** Model tiers a workflow may ask for. Never a model name. */
export type WorkflowModelTier = 'fast' | 'standard' | 'strong';

/** One value the person fills in before a run. */
export interface WorkflowInput {
  id: string;
  label?: string;
  type: 'text' | 'choice' | 'file' | 'url';
  required?: boolean;
  /** Allowed values of a `choice`. */
  options?: string[];
}

/** One thing a run hands back. */
export interface WorkflowOutput {
  id: string;
  label?: string;
  kind: 'file' | 'url' | 'pr' | 'text';
}

/** A skill a position needs: its id, or its id with the oldest version that will do. */
export type WorkflowSkillRef = string | { id: string; minVersion?: string };

/**
 * A skill reference in its long form.
 *
 * @param ref - `content-judge` or `{ id: content-judge, minVersion: "1.1" }`
 * @returns Id and, when given, the oldest version that will do
 */
export function skillRefOf(ref: WorkflowSkillRef): { id: string; minVersion?: string } {
  return typeof ref === 'string' ? { id: ref } : { id: ref.id, ...(ref.minVersion ? { minVersion: String(ref.minVersion) } : {}) };
}

/** What a role needs. A requirement, never an assignment. */
export interface WorkflowAgentNeeds {
  /** Skills by id. A workflow never contains a skill; it names it. */
  skills?: WorkflowSkillRef[];
  /** CLI tools that must exist, each with a command that proves it. */
  tools?: Array<{ name: string; check: string }>;
  connectors?: string[];
  model?: { tier: WorkflowModelTier };
  /** `any` or a runtime type such as `claude-code`. */
  runtime?: string;
}

/** One position in the workflow. A team maps its members onto it. */
export interface WorkflowAgent {
  id: string;
  /** Team role the position is filled from, e.g. `content-strategist`. */
  role: string;
  description?: string;
  canDelegate?: boolean;
  needs?: WorkflowAgentNeeds;
  /** How many members the position needs (default 1). */
  count?: number;
}

/** One unit of work by one agent, with its hand-off. */
export interface WorkflowStep {
  id: string;
  agent: string;
  /** Instruction to the agent. */
  does: string;
  consumes?: string[];
  produces?: string[];
  next?: string[];
  /** Name of a list artifact: the step runs once per item. */
  forEach?: string;
  /** Minutes one run of the step may take. */
  timeout?: number;
}

/** One band of the pass bar. `from` is inclusive, `below` exclusive. */
export interface WorkflowTier {
  id: string;
  from?: number;
  below?: number;
  action: 'accept' | 'rework';
  /** Accepting does not publish: the work goes to a person. */
  then?: 'human-gate';
  flag?: string;
}

/** Who accepts the work, and the bar. */
export interface WorkflowVerifier {
  method: 'scored' | 'checklist' | 'human';
  /** Agent id of the verifier (not for `human`). */
  agent?: string;
  /** The step that produces the verdict (not for `human`). */
  step?: string;
  /** The skill that holds the rubric. */
  skill?: string;
  scale?: { min: number; max: number };
  tiers?: WorkflowTier[];
  checks?: string[];
  passPolicy?: 'all' | 'majority';
  independence?: {
    /** The verifier is never the author of what it judges. */
    notAuthor?: boolean;
    /** Independent reviewers per item; the verdict is their mean. */
    reviewers?: number;
    /** A spread between reviewers up to this is noise. */
    noiseBand?: number;
  };
}

/** When rejected work goes back. It always goes back to its author. */
export interface WorkflowRework {
  /** Send-backs per item before `onExhausted` applies. */
  maxRounds: number;
  /** Artifacts of the verdict step the author receives. */
  carry?: string[];
  onExhausted: 'escalate' | 'accept-best' | 'fail';
  /** Agent id (default: the decomposer). */
  escalateTo?: string;
}

/** When the run stops. */
export interface WorkflowStop {
  /** Whole run, minutes. */
  maxMinutes: number;
  /** No step finished in this many minutes. */
  stallMinutes?: number;
  onStall?: 'ask-decomposer' | 'report-owner' | 'fail';
  onFail?: 'report-owner';
}

/** A point where the run waits for a person. */
export interface WorkflowHumanGate {
  id: string;
  /** Step id the gate follows. */
  after: string;
  who: 'owner';
  note?: string;
}

/** The parsed `workflow.yaml`. */
export interface WorkflowDefinition {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  category?: string;
  tags?: string[];
  crewly?: { minVersion?: string };
  inputs?: WorkflowInput[];
  outputs?: WorkflowOutput[];
  agents: WorkflowAgent[];
  steps: WorkflowStep[];
  /** Agent id of who breaks the job down. */
  decomposer: string;
  verifier: WorkflowVerifier;
  rework: WorkflowRework;
  stop: WorkflowStop;
  humanGates?: WorkflowHumanGate[];
}

/** One validation finding: where it is and what is wrong. */
export interface WorkflowValidationIssue {
  /** Path of the field, e.g. `steps[1].consumes[0]`. */
  field: string;
  message: string;
}

/** What the validator looked at. A report that examined nothing is not a pass. */
export interface WorkflowExamined {
  agents: number;
  steps: number;
  tiers: number;
  skills: number;
  humanGates: number;
}

/** Result of validating a workflow file. */
export interface WorkflowValidationResult {
  valid: boolean;
  errors: WorkflowValidationIssue[];
  warnings: WorkflowValidationIssue[];
  examined: WorkflowExamined;
}

/** Where a workflow file was read from. */
export type WorkflowSource = 'builtin' | 'project' | 'local' | 'plugin';

/** A workflow file found on this machine. */
/**
 * A skill that comes with a workflow: a skill folder in the workflow's own
 * `skills/` folder. A run of the workflow uses this copy.
 */
export interface WorkflowBundledSkill {
  id: string;
  /** Version the skill states, when it states one. */
  version?: string;
  /** Absolute path of the skill folder. */
  path: string;
}

export interface LoadedWorkflow {
  /** Folder name; equals `definition.id` when the file is valid. */
  id: string;
  source: WorkflowSource;
  /** Plugin id when `source` is `plugin`. */
  pluginId?: string;
  /** Project folder when `source` is `project`. */
  projectPath?: string;
  /** Absolute path of `workflow.yaml`. */
  file: string;
  /** Present when the file parsed into an object with a valid shape. */
  definition?: WorkflowDefinition;
  validation: WorkflowValidationResult;
  /** `README.md` next to the file, when there is one. */
  readme?: string;
  /** Skills in the workflow's own `skills/` folder. */
  bundledSkills?: WorkflowBundledSkill[];
}

/**
 * Who makes a rule hold. `crewly` = code checks or acts on it; `agents` = it
 * is written into the brief and the agents are expected to follow it.
 */
export type WorkflowRuleKeeper = 'crewly' | 'agents';

/** One rule of the workflow in plain words, with who keeps it. */
export interface WorkflowRule {
  id: string;
  text: string;
  keptBy: WorkflowRuleKeeper;
}

/**
 * Where a needed skill stands for one position.
 * - `have`: on this machine (or assigned to the members) and new enough
 * - `outdated`: found, but older than the workflow asks for (or its version is not stated)
 * - `installable`: not on this machine, listed in the Crewly library
 * - `missing`: not on this machine and not in the library (a private skill that is not here)
 */
export interface WorkflowSkillStatus {
  id: string;
  minVersion?: string;
  state: 'have' | 'outdated' | 'installable' | 'missing';
  /** Version found (this machine's copy, or the library's for `installable`). */
  version?: string;
  /** Where the copy that counts was found. */
  where?: 'workflow' | 'team-project' | 'crewly-home' | 'crewly' | 'installed' | 'assigned' | 'library';
  /** Folder of the copy on this machine. */
  path?: string;
  /** Where a private skill would be found, when `missing`. */
  privatePlaces?: string[];
}

/** Fit of one workflow position against a team. */
export interface WorkflowAgentFit {
  agentId: string;
  role: string;
  count: number;
  status: 'ready' | 'needs' | 'no-member';
  /** Members matched to the position (at most `count`). */
  members: Array<{ id: string; name: string; sessionName: string }>;
  /** What stops the position from being ready. */
  gaps: string[];
  /** Things worth knowing that do not block a run. */
  notes: string[];
  /** Each skill the position needs and where it stands. */
  skills: WorkflowSkillStatus[];
}

/** Fit of a workflow against a team. */
export interface WorkflowFit {
  workflowId: string;
  teamId: string;
  teamName: string;
  ready: boolean;
  agents: WorkflowAgentFit[];
}
