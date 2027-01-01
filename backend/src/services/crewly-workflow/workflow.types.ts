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
  /**
   * Commands Crewly runs on a hand-in before it counts, in this order, stopping
   * at the first that fails: write the cheap ones first (`flow: kept`).
   */
  checks?: WorkflowStepCheck[];
  /** The score this step needs to move on (`flow: kept`). */
  gate?: { minScore: number };
  /** The step a score below the gate sends the work back to (default: the step that made what this one judges). */
  backTo?: string;
}

/** One check of a step: a command that exits 0 when the work is in order. */
export interface WorkflowStepCheck {
  id: string;
  /** The command, run through the shell in the run's folder */
  run: string;
  /** What it checks, in words */
  says?: string;
  /** Longest it may run, in seconds */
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
  /** Version 1 files only. A version 2 file states its checks in `standard.checks`. */
  checks?: string[];
  passPolicy?: 'all' | 'majority';
  /** Each deduction names the criterion, check or exemplar it rests on (version 2). */
  cite?: boolean;
  independence?: {
    /** The verifier is never the author of what it judges. */
    notAuthor?: boolean;
    /** Independent reviewers per item; the verdict is their mean. */
    reviewers?: number;
    /** A spread between reviewers up to this is noise. */
    noiseBand?: number;
  };
}

/** One thing that can be checked without judgement, and how to check it. */
export interface WorkflowStandardCheck {
  id: string;
  /** What must be true. */
  says: string;
  /** How the verifier finds out: the command to run, the file to read. */
  verify: string;
}

/**
 * What "good" is for this workflow, stated before any work starts (version 2).
 * - `checks`: a list of things that can be checked without judgement; the list is the standard.
 * - `exemplars`: a standard pack kept per team (criteria, good examples, examples with a known score).
 */
export interface WorkflowStandard {
  kind: 'checks' | 'exemplars';
  /** `checks` only. */
  checks?: WorkflowStandardCheck[];
  /** `exemplars` only: where the pack may come from, in order. */
  sources?: Array<'owner' | 'research'>;
  /** A pack is kept per team and used again by later runs. */
  scope?: 'team';
  /** Fewest good examples and examples with a known score a pack must hold. */
  min?: { exemplars?: number; anchors?: number };
  /** Who finds the standard when the owner gave none. */
  research?: { agent: string; does: string };
  /** When the owner confirms a pack: its first version, or every version. */
  confirm?: 'first-version' | 'every-version';
  /** Days after which the page says the pack is old. */
  refreshDays?: number;
}

/** How the verifier proves its scores before judging new work (version 2, `exemplars` only). */
export interface WorkflowCalibration {
  /** Largest gap allowed between the verifier's score and an anchor's known score. */
  tolerance?: number;
  /** Tries before `onFail` applies. */
  maxRounds?: number;
  onFail?: 'ask-owner' | 'fail';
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
  schemaVersion: 1 | 2;
  id: string;
  name: string;
  description: string;
  version: string;
  author?: string;
  category?: string;
  tags?: string[];
  crewly?: { minVersion?: string };
  /**
   * Who keeps the flow: `brief` (the decomposer reads the steps; the default),
   * `kept` (Crewly walks them) or `program` (the workflow's own program walks
   * them and reports). See workflow-keeper.ts.
   */
  flow?: 'brief' | 'kept' | 'program';
  /** For `flow: program`: what runs the steps, for people to read. */
  program?: { kind: string; path?: string; note?: string };
  inputs?: WorkflowInput[];
  outputs?: WorkflowOutput[];
  agents: WorkflowAgent[];
  steps: WorkflowStep[];
  /** Agent id of who breaks the job down. */
  decomposer: string;
  verifier: WorkflowVerifier;
  /** What "good" is. Required in a version 2 file. */
  standard?: WorkflowStandard;
  calibration?: WorkflowCalibration;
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
  /** Checks of a `checks` standard. Absent in reports made before version 2. */
  standardChecks?: number;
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

/** One dimension the verifier scores. */
export interface StandardCriterion {
  id: string;
  name: string;
  /** Points this dimension is worth. */
  weight: number;
  /** What full marks look like, in one sentence. */
  full: string;
  /** Ids of the examples that show it. */
  exemplars?: string[];
}

/** One example in a pack: a finished piece everyone agrees is good. */
export interface StandardExemplar {
  id: string;
  title: string;
  /** A link, or a path inside the pack folder. */
  ref: string;
  /** Why it is good, in one sentence. */
  why: string;
}

/** An example with a known score. The verifier is calibrated against these. */
export interface StandardAnchor extends StandardExemplar {
  score: number;
}

/**
 * A standard pack: what "good" is for one workflow on one team. Kept as
 * `standard.yaml` in the pack folder and used again by every later run.
 */
export interface StandardPack {
  schemaVersion: 1;
  workflowId: string;
  teamId: string;
  /** Counts up with every saved change. */
  version: number;
  status: 'draft' | 'confirmed';
  criteria: StandardCriterion[];
  exemplars: StandardExemplar[];
  anchors: StandardAnchor[];
  /** Who put the pack together, when, and where the examples were found. */
  source?: { by?: string; at?: string; how?: string };
  /** The version the owner confirmed, by which credential, and when. */
  confirmed?: {
    version: number;
    by: string;
    at: string;
    /** What the owner saw: each criterion with its weight, each anchor with its score. A later change to any of these needs a new confirmation. */
    criteria: string[];
    anchors: string[];
  };
  updatedAt: string;
}

/**
 * Where a workflow's standard stands for one team.
 * - `not-needed`: a version 1 file, which states no standard
 * - `in-file`: a `checks` standard; the list in the file is all there is
 * - `missing`: no pack yet
 * - `incomplete`: a pack that does not hold what the workflow asks for
 * - `draft`: a complete pack the owner has not confirmed
 * - `ready`: a complete, confirmed pack
 */
export interface WorkflowStandardState {
  state: 'not-needed' | 'in-file' | 'missing' | 'incomplete' | 'draft' | 'ready';
  /** A run may start. */
  canRun: boolean;
  /** What is missing, in plain words. */
  problems: string[];
  /** Days since the pack last changed, when that is more than `refreshDays`. */
  staleDays?: number;
  /** Folder the pack is kept in. */
  folder?: string;
  pack?: StandardPack;
  /** What the owner decided about finished work judged against this pack. */
  feedback?: StandardFeedbackSummary;
}

/** The owner's decision on one finished piece of work, kept beside the pack. */
export interface StandardFeedback {
  id: string;
  at: string;
  runId: string;
  verdict: 'accepted' | 'rejected';
  /** `owner`, or the session of the agent that passed the owner's words on */
  by: string;
  /** Passed on by an agent: shown, but it does not count toward drift */
  relayed?: boolean;
  /** Which piece of work, when the run makes several */
  item?: string;
  title?: string;
  /** Link or path of the piece */
  ref?: string;
  /** The owner's words */
  note?: string;
  /** The run's score when the owner decided */
  score?: number;
  /** Version of the pack the work was judged against */
  packVersion: number;
}

/** The owner's decisions for one pack, summed up. */
export interface StandardFeedbackSummary {
  accepted: number;
  rejected: number;
  /** Times the owner and the verifier disagreed on the pack version in use */
  disagreements: number;
  /** The pack no longer measures what the owner means */
  drift: boolean;
  /** The newest decisions, newest first */
  latest: StandardFeedback[];
}
