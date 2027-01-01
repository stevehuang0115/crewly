/**
 * Turns a workflow into words: the rules a person reads on the detail page,
 * and the brief the decomposer receives when a run starts.
 *
 * Each rule says who keeps it. In this version Crewly checks the file, the
 * team fit and the run's time limit; everything else is an instruction the
 * agents are expected to follow, and the page says so.
 *
 * @module services/crewly-workflow/workflow-brief
 */

import { brand } from '../../../../config/brand.js';
import { skillRefOf, type WorkflowBundledSkill, type WorkflowDefinition, type WorkflowFit, type WorkflowRule, type WorkflowTier, type WorkflowStandardState } from './workflow.types.js';
import { STANDARD_DEFAULT_CALIBRATION_ROUNDS, STANDARD_DEFAULT_TOLERANCE, renderStandardForBrief, standardChecksOf, standardMinimumsOf } from './workflow-standard.js';
import { renderFeedbackForBrief } from './workflow-standard-feedback.js';

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "2 hours", "90 minutes", "4 hours 30 minutes". */
export function formatMinutes(minutes: number): string {
  if (minutes < 120 || minutes % 30 !== 0) return plural(minutes, 'minute');
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? plural(hours, 'hour') : `${plural(hours, 'hour')} ${plural(rest, 'minute')}`;
}

function tierRange(tier: WorkflowTier, min: number): string {
  const from = tier.from ?? min;
  if (tier.below === undefined) return from <= min ? `Any score` : `${from} and up`;
  if (from <= min) return `Below ${tier.below}`;
  return tier.below - from === 1 ? `${from}` : `${from} to ${tier.below - 1}`;
}

/** The agent ids that produce what the verdict step judges. */
function authorsOf(def: WorkflowDefinition): string[] {
  const verdict = def.steps.find((s) => s.id === def.verifier.step);
  if (!verdict) return [];
  const judged = new Set(verdict.consumes ?? []);
  return [...new Set(def.steps.filter((s) => (s.produces ?? []).some((p) => judged.has(p))).map((s) => s.agent))];
}

/**
 * The workflow's rules in plain words, each with who keeps it.
 *
 * @param def - A valid workflow
 * @returns Rules in reading order
 */
export function describeWorkflowRules(def: WorkflowDefinition): WorkflowRule[] {
  const rules: WorkflowRule[] = [];
  const authors = authorsOf(def).join(' or ') || 'author';
  const v = def.verifier;

  rules.push({
    id: 'fit',
    text: 'A run starts only when every position has a member on the team and nothing it needs is missing.',
    keptBy: 'crewly',
  });
  rules.push({ id: 'decompose', text: `The ${def.decomposer} breaks the job down and hands out the work.`, keptBy: 'agents' });
  if (def.flow === 'kept') {
    rules.push({ id: 'order', text: brand`Crewly opens one step at a time: a step cannot be handed in before the one before it passed, and only by a member who holds its position.`, keptBy: 'crewly' });
    if (def.steps.some((step) => step.checks?.length)) {
      rules.push({ id: 'checks', text: brand`Crewly runs each step's checks on what is handed in, the cheap ones first; work that fails one does not move on.`, keptBy: 'crewly' });
    }
    rules.push({ id: 'rounds', text: brand`Crewly holds a judged step to its score, sends work below it back to its author, and counts the rework rounds.`, keptBy: 'crewly' });
  } else if (def.flow === 'program') {
    rules.push({ id: 'program', text: brand`The workflow's own program walks the steps${def.program?.note ? ` (${def.program.note})` : ''} and reports each one; Crewly shows the run and does not start it.`, keptBy: 'agents' });
  }

  if (v.method === 'scored' && v.scale && v.tiers) {
    for (const tier of v.tiers) {
      const range = tierRange(tier, v.scale.min);
      const outcome =
        tier.action === 'rework'
          ? `goes back to the ${authors}, up to ${plural(def.rework.maxRounds, 'time')}`
          : tier.then === 'human-gate'
            ? `goes to you${tier.flag ? `, marked "${tier.flag}"` : ''}`
            : 'is accepted';
      rules.push({ id: `tier:${tier.id}`, text: `${range}: ${outcome}.`, keptBy: 'agents' });
    }
  } else if (v.method === 'checklist') {
    rules.push({
      id: 'checklist',
      text: `The ${v.agent} checks ${plural(standardChecksOf(def).length, 'item')}; ${v.passPolicy === 'majority' ? 'most' : 'all'} must pass, otherwise the work goes back to the ${authors}, up to ${plural(def.rework.maxRounds, 'time')}.`,
      keptBy: 'agents',
    });
  } else {
    rules.push({ id: 'human-verifier', text: 'You accept or reject the work yourself.', keptBy: 'agents' });
  }

  if (def.schemaVersion === 2 && def.standard?.kind === 'checks') {
    rules.push({ id: 'standard', text: 'Every check says how it is checked, and the authors get the list before they start.', keptBy: 'agents' });
  } else if (def.schemaVersion === 2 && def.standard?.kind === 'exemplars') {
    const min = standardMinimumsOf(def);
    rules.push({
      id: 'standard',
      text: `A run starts only when this team has a standard pack you confirmed: the criteria, at least ${plural(min.exemplars, 'good example')} and ${plural(min.anchors, 'example')} with a known score.`,
      keptBy: 'crewly',
    });
    rules.push({
      id: 'calibration',
      text: `Before judging new work, the ${v.agent} scores the examples with a known score and must land within ${def.calibration?.tolerance ?? STANDARD_DEFAULT_TOLERANCE} of each, in at most ${plural(def.calibration?.maxRounds ?? STANDARD_DEFAULT_CALIBRATION_ROUNDS, 'try', 'tries')}; otherwise ${def.calibration?.onFail === 'fail' ? 'the run fails' : 'you are asked'}.`,
      keptBy: 'agents',
    });
  }
  if (v.cite) rules.push({ id: 'cite', text: 'Every deduction names the criterion or check it rests on.', keptBy: 'agents' });

  if (v.independence?.notAuthor) rules.push({ id: 'not-author', text: 'Nobody judges their own work.', keptBy: 'agents' });
  if ((v.independence?.reviewers ?? 1) > 1) {
    const band = v.independence?.noiseBand;
    rules.push({
      id: 'reviewers',
      text: `${v.independence?.reviewers} reviewers score each item on their own; the result is their mean${band ? ` (a gap of ${band} or less is noise)` : ''}.`,
      keptBy: 'agents',
    });
  }

  const exhausted =
    def.rework.onExhausted === 'escalate'
      ? `the ${def.rework.escalateTo ?? def.decomposer} decides what happens`
      : def.rework.onExhausted === 'accept-best'
        ? 'the best version so far is taken'
        : 'the item fails';
  if (v.method !== 'human') rules.push({ id: 'exhausted', text: `When the rounds are used up, ${exhausted}.`, keptBy: 'agents' });

  for (const gate of def.humanGates ?? []) {
    rules.push({ id: `gate:${gate.id}`, text: gate.note ?? `After the ${gate.after} step the run waits for your yes.`, keptBy: 'agents' });
  }

  rules.push({
    id: 'max-time',
    text: brand`The run may take ${formatMinutes(def.stop.maxMinutes)}. When that time is up and the run is still open, Crewly tells the ${def.decomposer} to stop and report to you.`,
    keptBy: 'crewly',
  });
  if (def.stop.stallMinutes) {
    const onStall =
      def.stop.onStall === 'fail' ? 'the run fails' : def.stop.onStall === 'report-owner' ? 'you are told' : `the ${def.decomposer} steps in`;
    rules.push({ id: 'stall', text: `If no step finishes for ${formatMinutes(def.stop.stallMinutes)}, ${onStall}.`, keptBy: 'agents' });
  }
  return rules;
}

/** What `renderWorkflowBrief` needs about one run. */
export interface WorkflowBriefContext {
  /** Values the person filled in, by input id. */
  inputs: Record<string, string>;
  /** The team fit the run starts from: who fills which position. */
  fit: WorkflowFit;
  /** Id of the request the run is tracked under. */
  requestId?: string;
  /** The run, once it has an id: verdicts are handed in under it */
  runId?: string;
  /** Skills the workflow comes with. */
  bundledSkills?: readonly WorkflowBundledSkill[];
  /** When the run's time is up (ISO). */
  deadline?: string;
  /** Where the team's standard stands (version 2 workflows). */
  standard?: WorkflowStandardState;
}

/**
 * Renders the brief the decomposer receives when a run starts.
 *
 * @param def - A valid workflow
 * @param ctx - The run: inputs, who fills each position, the request, the deadline
 * @returns The brief as Markdown
 */
export function renderWorkflowBrief(def: WorkflowDefinition, ctx: WorkflowBriefContext): string {
  const lines: string[] = [];
  const v = def.verifier;
  const authors = authorsOf(def);
  const names = (agentId: string): string => {
    const fit = ctx.fit.agents.find((a) => a.agentId === agentId);
    const members = fit?.members.map((m) => m.name).join(', ');
    return members ? `${agentId} (${members})` : agentId;
  };

  lines.push(`# Workflow run: ${def.name} (${def.id} v${def.version})`);
  lines.push('');
  lines.push(`You are the **${def.decomposer}** of this run: you break the job down, hand out the work, and keep the run moving until it is done or stopped. Follow the steps and rules below as written. They are the owner's instructions for this kind of job.`);
  if (ctx.requestId) lines.push('', `Track the run under request \`${ctx.requestId}\`: pass it as the request id on every task you delegate.`);
  lines.push('', brand`Begin every task you delegate with the id of its step in square brackets, for example \`[${(def.steps.find((s) => s.agent !== def.decomposer) ?? def.steps[0]).id}] …\`. Crewly shows the owner where the run is from these marks; a task without one is shown outside the steps.`);

  lines.push('', '## Inputs');
  for (const input of def.inputs ?? []) {
    const value = ctx.inputs[input.id];
    lines.push(`- **${input.label ?? input.id}** (\`${input.id}\`): ${value && value.trim() ? value.trim() : '(not given)'}`);
  }
  if ((def.inputs ?? []).length === 0) lines.push('- (none)');

  lines.push('', '## Who does what');
  for (const agent of def.agents) {
    const fit = ctx.fit.agents.find((a) => a.agentId === agent.id);
    const members = fit?.members.map((m) => `${m.name} (\`${m.sessionName}\`)`).join(', ') || '(nobody matched)';
    lines.push(`- **${agent.id}**: ${members}${agent.description ? `. ${agent.description}` : ''}`);
  }

  const bundled = ctx.bundledSkills ?? [];
  if (bundled.length > 0) {
    lines.push('', '## Skills that come with this workflow');
    lines.push('Use these copies for this run, also when the team has a skill with the same name. Tell each member you delegate to which folder to read.');
    for (const skill of bundled) {
      const users = def.agents.filter((a) => (a.needs?.skills ?? []).some((r) => skillRefOf(r).id === skill.id) || (def.verifier.skill === skill.id && def.verifier.agent === a.id)).map((a) => a.id);
      lines.push(`- **${skill.id}**${skill.version ? ` (version ${skill.version})` : ''}: \`${skill.path}\`${users.length ? `, used by ${users.join(', ')}` : ''}. Start with its \`SKILL.md\`.`);
    }
  }

  lines.push('', '## Steps');
  def.steps.forEach((step, i) => {
    const parts = [`${i + 1}. **${step.id}**, done by ${names(step.agent)}${step.forEach ? `, once for each item of \`${step.forEach}\`` : ''}: ${step.does}`];
    if (step.consumes?.length) parts.push(`   - Takes: ${step.consumes.map((c) => `\`${c}\``).join(', ')}`);
    if (step.produces?.length) parts.push(`   - Hands over: ${step.produces.map((p) => `\`${p}\``).join(', ')}`);
    parts.push(`   - Then: ${step.next?.length ? step.next.map((n) => `step **${n}**`).join(', ') : step.id === v.step ? 'the verdict below decides' : 'the run is done'}`);
    if (step.timeout) parts.push(`   - Time for one run of this step: ${formatMinutes(step.timeout)}`);
    lines.push(...parts);
  });

  lines.push('', '## Acceptance');
  if (v.method === 'human') {
    lines.push('The owner accepts or rejects the work. Bring it to the owner and wait for the answer.');
  } else {
    lines.push(`The **${v.agent}** accepts the work in step **${v.step}**${v.skill ? `, using the \`${v.skill}\` skill (the rubric is in the skill; the bar is here)` : ''}.`);
    if (v.method === 'scored' && v.scale && v.tiers) {
      lines.push('', `Scale: ${v.scale.min} to ${v.scale.max}. What each score means:`);
      for (const tier of v.tiers) {
        const outcome =
          tier.action === 'rework'
            ? 'send it back for rework (see below). Do not show it to the owner.'
            : tier.then === 'human-gate'
              ? `accepted by the verifier; it goes to the owner for a yes or no${tier.flag ? `, marked "${tier.flag}"` : ''}.`
              : 'accepted.';
        lines.push(`- ${tierRange(tier, v.scale.min)}: ${outcome}`);
      }
    } else if (v.method === 'checklist') {
      lines.push('', `Checks (${v.passPolicy === 'majority' ? 'most' : 'all'} must pass):`);
      if (def.standard?.kind === 'checks') lines.push('- Every line of the standard below.');
      else for (const check of v.checks ?? []) lines.push(`- ${check}`);
    }
    const reviewers = v.independence?.reviewers ?? 1;
    lines.push('', 'Who judges which item:');
    if (reviewers > 1) {
      lines.push(`- Give every item to ${reviewers} members of the ${v.agent} position. Each scores it alone, before seeing anyone else's score. The verdict is the mean of their scores.`);
      if (v.independence?.noiseBand) lines.push(`- Scores that differ by ${v.independence.noiseBand} or less are noise: take the mean. A bigger gap: ask both reviewers for their deductions and settle it before the verdict.`);
    } else {
      lines.push(`- Give every item to one member of the ${v.agent} position.`);
    }
    if (v.independence?.notAuthor) lines.push('- A member never judges an item they wrote. When a member fills both positions, give their item to the others.');
    lines.push('- Write down, per item, who wrote it and who judged it, so the choice can be checked later.');
  }

  lines.push(...renderStandardForBrief(def, ctx.standard));
  lines.push(...renderFeedbackForBrief(def, ctx.standard?.feedback));
  if (ctx.runId && def.verifier.method === 'scored') {
    lines.push(
      '',
      '## Verdicts go through Crewly',
      brand`Every score the ${def.verifier.agent} position gives is handed in by the one who judged: \`crewly workflow verdict ${ctx.runId} --score <score> [--item <which piece>]\`. Crewly keeps it with the run${def.standard?.kind === 'exemplars' ? ', refuses it from a verifier that is not calibrated,' : ''} and writes the run's score into the key results that are accepted by this workflow. A score that only appears in a message is not on record.`,
    );
  }

  if (v.method !== 'human') {
    lines.push('', '## Rework');
    lines.push(`- Rejected work goes back to the member who wrote it (${authors.join(', ') || 'the author'})${def.rework.carry?.length ? `, together with ${def.rework.carry.map((c) => `\`${c}\``).join(' and ')}` : ''}.`);
    lines.push(`- An item may go back ${plural(def.rework.maxRounds, 'time')}. Count the rounds per item.`);
    lines.push(
      def.rework.onExhausted === 'escalate'
        ? `- When the rounds are used up, stop reworking that item: the ${def.rework.escalateTo ?? def.decomposer} decides (drop it, rewrite the assignment, or bring it to the owner with the scorecards).`
        : def.rework.onExhausted === 'accept-best'
          ? '- When the rounds are used up, take the best-scoring version and say in the hand-in that it did not reach the bar.'
          : '- When the rounds are used up, the item fails: report it, with the scorecards.',
    );
  }

  if (def.humanGates?.length) {
    lines.push('', '## Where the owner must say yes');
    for (const gate of def.humanGates) lines.push(`- After step **${gate.after}**: wait for the owner.${gate.note ? ` ${gate.note}` : ''}`);
  }

  lines.push('', '## When to stop');
  lines.push(brand`- The whole run may take ${formatMinutes(def.stop.maxMinutes)}${ctx.deadline ? ` (until ${ctx.deadline})` : ''}. Crewly will tell you when the time is up; then stop handing out work and report to the owner what is done and what is not.`);
  if (def.stop.stallMinutes) {
    const onStall =
      def.stop.onStall === 'fail'
        ? 'end the run as failed and report to the owner'
        : def.stop.onStall === 'report-owner'
          ? 'tell the owner what is stuck'
          : 'find out what is stuck and unblock it or reassign it';
    lines.push(`- If no step finishes for ${formatMinutes(def.stop.stallMinutes)}: ${onStall}.`);
  }
  lines.push('- When the run ends for any reason, close the request with a short result: what was produced, the scores, and what is waiting for the owner.');

  if (def.outputs?.length) {
    lines.push('', '## What the run hands back');
    for (const output of def.outputs) lines.push(`- ${output.label ?? output.id} (${output.kind})`);
  }
  return `${lines.join('\n')}\n`;
}
