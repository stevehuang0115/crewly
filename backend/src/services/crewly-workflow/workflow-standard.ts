/**
 * The standard of a workflow: what "good" is, stated before any work starts
 * (specs/2026-12-28-crewly-workflow-standard.md).
 *
 * A version 2 workflow states one of two kinds:
 * - `checks`: things that can be checked without judgement. The list in the
 *   file is the whole standard.
 * - `exemplars`: a standard pack kept per team: the criteria, good examples,
 *   and examples with a known score ("anchors") the verifier is calibrated
 *   against. A run starts only when the team's pack is complete and confirmed
 *   by the owner.
 *
 * Pure: this module reads no files. The store does.
 *
 * @module services/crewly-workflow/workflow-standard
 */

import type {
  StandardAnchor,
  StandardCriterion,
  StandardExemplar,
  StandardPack,
  WorkflowDefinition,
  WorkflowStandardState,
} from './workflow.types.js';

/** Fewest good examples a pack holds when the workflow does not say. */
export const STANDARD_DEFAULT_MIN_EXEMPLARS = 3;
/** Fewest examples with a known score a pack holds when the workflow does not say. */
export const STANDARD_DEFAULT_MIN_ANCHORS = 2;
/** Largest gap between the verifier's score and an anchor's when the workflow does not say. */
export const STANDARD_DEFAULT_TOLERANCE = 5;
/** Tries at calibration when the workflow does not say. */
export const STANDARD_DEFAULT_CALIBRATION_ROUNDS = 2;
/** Most criteria, examples or anchors one pack may hold. */
export const STANDARD_MAX_ITEMS = 50;
/** Longest text of one field of a pack, in characters. */
export const STANDARD_MAX_TEXT = 2000;

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The checks of a workflow as plain sentences: `standard.checks` in a
 * version 2 file, `verifier.checks` in a version 1 file.
 *
 * @param def - A valid workflow
 * @returns One sentence per check
 */
export function standardChecksOf(def: WorkflowDefinition): string[] {
  if (def.standard?.kind === 'checks') return (def.standard.checks ?? []).map((c) => c.says);
  return def.verifier.checks ?? [];
}

/**
 * The lowest score the verifier accepts.
 *
 * @param def - A valid workflow
 * @returns The bar, or undefined when the verifier does not score
 */
export function acceptBarOf(def: WorkflowDefinition): number | undefined {
  const v = def.verifier;
  if (v.method !== 'scored' || !v.scale || !v.tiers) return undefined;
  let cursor = v.scale.min;
  let bar: number | undefined;
  for (const tier of v.tiers) {
    const from = tier.from ?? cursor;
    if (tier.action === 'accept' && (bar === undefined || from < bar)) bar = from;
    if (tier.below !== undefined) cursor = tier.below;
  }
  return bar;
}

/** What a workflow asks of its team's pack. */
export function standardMinimumsOf(def: WorkflowDefinition): { exemplars: number; anchors: number } {
  return {
    exemplars: def.standard?.min?.exemplars ?? STANDARD_DEFAULT_MIN_EXEMPLARS,
    anchors: def.standard?.min?.anchors ?? STANDARD_DEFAULT_MIN_ANCHORS,
  };
}

/**
 * Reads the parts of a pack a person or an agent may write, and says what is
 * wrong with them. Fields Crewly keeps itself (version, status, who
 * confirmed) are not read here.
 *
 * @param def - The workflow the pack is for
 * @param raw - The parsed `standard.yaml`, or what a caller sent
 * @returns The criteria, examples and anchors that could be read, and every problem in plain words
 */
export function readStandardContent(
  def: WorkflowDefinition,
  raw: unknown,
): { criteria: StandardCriterion[]; exemplars: StandardExemplar[]; anchors: StandardAnchor[]; source?: StandardPack['source']; problems: string[] } {
  const problems: string[] = [];
  const criteria: StandardCriterion[] = [];
  const exemplars: StandardExemplar[] = [];
  const anchors: StandardAnchor[] = [];
  if (!isObj(raw)) return { criteria, exemplars, anchors, problems: ['The pack must be a mapping with criteria, exemplars and anchors.'] };

  const ids = new Set<string>();
  const idOf = (item: Obj, at: string): string | null => {
    const id = text(item.id);
    if (!ID.test(id)) {
      problems.push(`${at}: the id must be lowercase letters, digits and dashes.`);
      return null;
    }
    if (ids.has(id)) {
      problems.push(`${at}: the id "${id}" is used twice.`);
      return null;
    }
    ids.add(id);
    return id;
  };
  const short = (value: unknown, at: string, what: string): string => {
    const out = text(value);
    if (!out) problems.push(`${at}: ${what} is missing.`);
    else if (out.length > STANDARD_MAX_TEXT) problems.push(`${at}: ${what} is longer than ${STANDARD_MAX_TEXT} characters.`);
    return out.slice(0, STANDARD_MAX_TEXT);
  };
  const list = (value: unknown, name: string): Obj[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
      problems.push(`${name} must be a list.`);
      return [];
    }
    if (value.length > STANDARD_MAX_ITEMS) problems.push(`${name} holds more than ${STANDARD_MAX_ITEMS} items.`);
    return value.slice(0, STANDARD_MAX_ITEMS).filter((item, i) => {
      if (isObj(item)) return true;
      problems.push(`${name}[${i}] must be a mapping.`);
      return false;
    }) as Obj[];
  };

  list(raw.exemplars, 'exemplars').forEach((item, i) => {
    const at = `exemplars[${i}]`;
    const id = idOf(item, at);
    const title = short(item.title, at, 'the title');
    const ref = short(item.ref, at, 'the link or path (ref)');
    const why = short(item.why, at, 'why it is good');
    if (id && title && ref && why) exemplars.push({ id, title, ref, why });
  });

  const scale = def.verifier.scale;
  list(raw.anchors, 'anchors').forEach((item, i) => {
    const at = `anchors[${i}]`;
    const id = idOf(item, at);
    const title = short(item.title, at, 'the title');
    const ref = short(item.ref, at, 'the link or path (ref)');
    const why = short(item.why, at, 'why it has this score');
    const score = item.score;
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      problems.push(`${at}: the known score is missing.`);
      return;
    }
    if (scale && (score < scale.min || score > scale.max)) {
      problems.push(`${at}: the score ${score} is outside the scale (${scale.min} to ${scale.max}).`);
      return;
    }
    if (id && title && ref && why) anchors.push({ id, title, ref, why, score });
  });

  const shown = new Set([...exemplars.map((e) => e.id), ...anchors.map((a) => a.id)]);
  list(raw.criteria, 'criteria').forEach((item, i) => {
    const at = `criteria[${i}]`;
    const id = idOf(item, at);
    const name = short(item.name, at, 'the name');
    const full = short(item.full, at, 'what full marks look like');
    const weight = item.weight;
    if (typeof weight !== 'number' || !(weight > 0)) {
      problems.push(`${at}: the weight must be a number above 0.`);
      return;
    }
    const refs = Array.isArray(item.exemplars) ? item.exemplars.filter((r): r is string => typeof r === 'string') : [];
    const known = refs.filter((r) => shown.has(r));
    for (const r of refs) if (!shown.has(r)) problems.push(`${at}: "${r}" is not one of the examples.`);
    if (known.length === 0) problems.push(`${at}: name at least one example that shows it (exemplars).`);
    if (id && name && full) criteria.push({ id, name, weight, full, ...(known.length ? { exemplars: known } : {}) });
  });

  const min = standardMinimumsOf(def);
  if (criteria.length === 0) problems.push('The pack has no criteria.');
  if (exemplars.length < min.exemplars) problems.push(`The pack has ${exemplars.length} good example(s); this workflow asks for ${min.exemplars}.`);
  if (anchors.length < min.anchors) problems.push(`The pack has ${anchors.length} example(s) with a known score; this workflow asks for ${min.anchors}.`);
  const bar = acceptBarOf(def);
  if (bar !== undefined && anchors.length > 0) {
    if (!anchors.some((a) => a.score < bar)) problems.push(`No example with a known score is below the bar (${bar}): the verifier must be shown what failing looks like.`);
    if (!anchors.some((a) => a.score >= bar)) problems.push(`No example with a known score reaches the bar (${bar}): the verifier must be shown what passing looks like.`);
  }

  let source: StandardPack['source'];
  if (isObj(raw.source)) {
    const by = text(raw.source.by).slice(0, 200);
    const how = text(raw.source.how).slice(0, STANDARD_MAX_TEXT);
    const at = text(raw.source.at).slice(0, 40);
    if (by || how || at) source = { ...(by ? { by } : {}), ...(at ? { at } : {}), ...(how ? { how } : {}) };
  }
  return { criteria, exemplars, anchors, ...(source ? { source } : {}), problems };
}

/**
 * What a confirmation covers: each criterion with its weight, each anchor
 * with its known score.
 *
 * @param pack - Criteria and anchors
 * @returns The two lists as `id:number` strings, sorted
 */
export function confirmedPartOf(pack: { criteria: readonly StandardCriterion[]; anchors: readonly StandardAnchor[] }): { criteria: string[]; anchors: string[] } {
  return {
    criteria: pack.criteria.map((c) => `${c.id}:${c.weight}`).sort(),
    anchors: pack.anchors.map((a) => `${a.id}:${a.score}`).sort(),
  };
}

/**
 * Whether the owner's confirmation still covers the pack. Adding a good
 * example or one more anchor keeps it. Changing a criterion, a weight, or
 * the score of an anchor the owner saw (or removing that anchor) does not:
 * that would let the measure be moved after the owner agreed to it.
 *
 * @param pack - The pack as it is now
 * @returns True when the confirmation still holds
 */
export function confirmationHolds(pack: Pick<StandardPack, 'criteria' | 'anchors' | 'confirmed'>): boolean {
  const seen = pack.confirmed;
  if (!seen || !Array.isArray(seen.criteria) || !Array.isArray(seen.anchors)) return false;
  const now = confirmedPartOf(pack);
  const agreed = [...seen.criteria].sort();
  if (now.criteria.length !== agreed.length || now.criteria.some((c, i) => c !== agreed[i])) return false;
  return seen.anchors.every((a) => now.anchors.includes(a));
}

/**
 * Where a workflow's standard stands for one team.
 *
 * @param def - A valid workflow
 * @param pack - The team's pack as stored, or undefined when there is none
 * @param now - The time, for the pack's age
 * @param folder - Where the pack is kept
 * @returns The state, whether a run may start, and what is missing
 */
export function standardStateOf(def: WorkflowDefinition, pack: StandardPack | undefined, now: Date, folder?: string): WorkflowStandardState {
  if (def.schemaVersion !== 2 || !def.standard) return { state: 'not-needed', canRun: true, problems: [] };
  if (def.standard.kind === 'checks') return { state: 'in-file', canRun: true, problems: [] };
  const where = folder ? { folder } : {};
  if (!pack) {
    return { state: 'missing', canRun: false, problems: ['This team has no standard pack for this workflow yet.'], ...where };
  }
  const { problems } = readStandardContent(def, pack);
  if (problems.length > 0) return { state: 'incomplete', canRun: false, problems, ...where, pack };
  const everyVersion = def.standard.confirm === 'every-version';
  const confirmed = pack.status === 'confirmed' && confirmationHolds(pack) && (!everyVersion || pack.confirmed?.version === pack.version);
  if (!confirmed) {
    return { state: 'draft', canRun: false, problems: ['The owner has not confirmed this standard pack yet.'], ...where, pack };
  }
  const days = Math.floor((now.getTime() - new Date(pack.updatedAt).getTime()) / 86_400_000);
  const stale = def.standard.refreshDays && Number.isFinite(days) && days > def.standard.refreshDays ? { staleDays: days } : {};
  return { state: 'ready', canRun: true, problems: [], ...stale, ...where, pack };
}

/**
 * The lines of the run brief that state the standard and how the verifier
 * proves its scores.
 *
 * @param def - A valid workflow
 * @param state - The team's standard, when the run has one
 * @returns Markdown lines; empty for a version 1 file
 */
export function renderStandardForBrief(def: WorkflowDefinition, state?: WorkflowStandardState): string[] {
  const standard = def.standard;
  if (def.schemaVersion !== 2 || !standard) return [];
  const lines: string[] = ['', '## The standard: what good is'];
  const v = def.verifier;

  if (standard.kind === 'checks') {
    lines.push('Give this list to whoever does the work before they start, and to the verifier. Each line says what must be true and how it is checked.');
    for (const check of standard.checks ?? []) lines.push(`- \`${check.id}\`: ${check.says} How to check: ${check.verify}`);
    if (v.method !== 'human') lines.push('', 'The verifier checks every line the way it says, and writes down what it saw (the output, the file, the link). "Looks fine" is not a check.');
    if (v.cite) lines.push('A rejection names the id of each line that failed.');
    return lines;
  }

  const pack = state?.pack;
  if (!pack) {
    lines.push('This team has no confirmed standard pack. Do not start the work: tell the owner.');
    return lines;
  }
  lines.push(`This team's standard pack (version ${pack.version}${pack.confirmed ? `, confirmed by the owner on ${pack.confirmed.at.slice(0, 10)}` : ''}) is in \`${state?.folder ?? 'the pack folder'}\`. Give it to the authors before they start and to the verifier before it scores: the work is judged against it and against nothing else.`);
  if (state?.staleDays) lines.push(`The pack was last changed ${state.staleDays} days ago. Say so in the hand-in.`);
  lines.push('', 'Criteria:');
  for (const c of pack.criteria) lines.push(`- \`${c.id}\` ${c.name} (${c.weight}): ${c.full}${c.exemplars?.length ? ` Shown by: ${c.exemplars.join(', ')}.` : ''}`);
  lines.push('', 'Good examples:');
  for (const e of pack.exemplars) lines.push(`- \`${e.id}\` ${e.title}: ${e.ref}. ${e.why}`);

  const tolerance = def.calibration?.tolerance ?? STANDARD_DEFAULT_TOLERANCE;
  const rounds = def.calibration?.maxRounds ?? STANDARD_DEFAULT_CALIBRATION_ROUNDS;
  const bar = acceptBarOf(def);
  lines.push('', '## Calibration: the verifier proves its scores first');
  lines.push(`The pack holds ${pack.anchors.length} examples with a known score (${pack.anchors.map((a) => `\`${a.id}\``).join(', ')}). Their scores are in \`standard.yaml\` in the pack folder. Do not show those scores to the verifier.`);
  lines.push(`1. Before any new work is judged, each member of the ${v.agent} position scores every one of those examples alone, with the criteria above.`);
  lines.push(`2. You compare. The verifier is calibrated when every score is within ${tolerance} of the known score${bar !== undefined ? ` and every example known to be below ${bar} was also scored below ${bar}` : ''}.`);
  lines.push(`3. If not: tell the verifier which examples it missed and by how much, have it re-read the criteria and the good examples, and score again. At most ${rounds} ${rounds === 1 ? 'try' : 'tries'}.`);
  lines.push(
    def.calibration?.onFail === 'fail'
      ? '4. Still not calibrated: end the run as failed and report the two sets of scores to the owner.'
      : '4. Still not calibrated: stop and ask the owner, with the two sets of scores side by side. Do not judge new work with an uncalibrated verifier.',
  );
  lines.push(`5. Write the result (pack version, who scored, both sets of scores, the date) to \`calibration/\` in the pack folder. A verifier with a record there for pack version ${pack.version} does not calibrate again.`);
  if (v.cite) lines.push('', 'In every scorecard, each deduction names the criterion it falls under and the example it is measured against (for instance "hook -8: no hook in the first 3 seconds, compare `ex-2`"). A deduction that names neither does not count.');
  return lines;
}

/**
 * The message that asks an agent to put a team's standard pack together.
 *
 * @param def - A workflow whose standard may come from research
 * @param ctx - The team, where the pack goes, and how to save it
 * @returns The brief as Markdown
 */
export function renderStandardResearchBrief(def: WorkflowDefinition, ctx: { teamId: string; teamName: string; folder: string; current?: WorkflowStandardState }): string {
  const min = standardMinimumsOf(def);
  const scale = def.verifier.scale;
  const bar = acceptBarOf(def);
  const lines: string[] = [];
  lines.push(`# Find the standard for "${def.name}" (${def.id}), team ${ctx.teamName}`);
  lines.push('', 'Before this team runs the workflow, it needs a written standard: what good is, shown by real examples. You put it together; the owner confirms it. Nobody on the team produces anything for this workflow until then.');
  lines.push('', '## What to do', def.standard?.research?.does ?? 'Find the best finished examples of this kind of work and work out what makes them good.');
  if (ctx.current?.problems.length) {
    lines.push('', '## What the pack is missing now');
    for (const problem of ctx.current.problems) lines.push(`- ${problem}`);
  }
  lines.push('', '## What the pack must hold');
  lines.push(`- Criteria: the few dimensions the work is scored on. Each has a weight${scale ? ` (they should add up to ${scale.max - scale.min})` : ''}, one sentence on what full marks look like, and at least one example that shows it.`);
  lines.push(`- At least ${min.exemplars} good examples: real finished pieces, each with a link or a file and one sentence on why it is good.`);
  lines.push(`- At least ${min.anchors} examples with a known score${scale ? ` on the ${scale.min} to ${scale.max} scale` : ''}${bar !== undefined ? `, at least one below ${bar} and at least one at ${bar} or above` : ''}. Say in one sentence why each has its score. The verifier is tested against these.`);
  lines.push('- Where each example came from and how you chose it (source).');
  lines.push('', '## How to save it');
  lines.push(`Keep the example files in \`${ctx.folder}\` (large files: keep the link, not the file). Write the pack as YAML and save it with:`);
  lines.push('', '```', `crewly workflow standard ${def.id} --team ${ctx.teamId} --set <your-file.yaml>`, '```');
  lines.push('', '```yaml');
  lines.push('criteria:', '  - id: hook', '    name: Opening hook', '    weight: 25', '    full: The first three seconds give a reason to keep watching.', '    exemplars: [ex-1]');
  lines.push('exemplars:', '  - id: ex-1', '    title: Short title of the piece', '    ref: https://… or a path inside the pack folder', '    why: One sentence on why it is good.');
  lines.push('anchors:', '  - id: an-1', '    title: Short title of the piece', '    ref: https://… or a path inside the pack folder', `    score: ${bar !== undefined ? bar - 20 : 60}`, '    why: One sentence on why it has this score.');
  lines.push('source:', '  how: Where the examples came from and how they were chosen.', '```');
  lines.push('', 'The command tells you what is still missing. When it says the pack is complete, tell the owner it is waiting for their confirmation and show them the criteria and the examples. You cannot confirm it yourself.');
  return `${lines.join('\n')}\n`;
}
