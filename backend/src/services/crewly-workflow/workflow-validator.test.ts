import { validateWorkflow } from './workflow-validator.js';
import { readFileSync } from 'fs';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import { BUILTIN_WORKFLOWS_DIR, contentWorkflow, contentWorkflowV2 } from './workflow-test-fixtures.js';

/** Messages of the errors on one field. */
function errorsAt(raw: unknown, field: string): string[] {
  return validateWorkflow(raw).errors.filter((e) => e.field === field).map((e) => e.message);
}

/** A copy of the content workflow with one change applied. */
function changed(change: (wf: any) => void): any {
  const wf: any = contentWorkflow();
  change(wf);
  return wf;
}

describe('validateWorkflow', () => {
  it('accepts the built-in content workflow and says what it examined', () => {
    const result = validateWorkflow(contentWorkflow());
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.examined).toEqual({ agents: 3, steps: 3, tiers: 3, skills: 2, humanGates: 1 });
  });

  it('accepts a skill by id or with the oldest version that will do, and refuses other shapes', () => {
    const ok = changed((wf) => (wf.agents[2].needs.skills = ['content-judge', { id: 'video-clip-judge', minVersion: '1.1' }]));
    expect(validateWorkflow(ok).errors).toEqual([]);
    expect(validateWorkflow(ok).examined.skills).toBe(3);
    expect(errorsAt(changed((wf) => (wf.agents[2].needs.skills = [{ minVersion: '1.1' }])), 'agents[2].needs.skills[0]')).toEqual(['must be a skill id, or { id, minVersion }']);
    expect(errorsAt(changed((wf) => (wf.agents[2].needs.skills = [{ id: 'x', minVersion: 'latest' }])), 'agents[2].needs.skills[0].minVersion')).toEqual([
      'must be a version such as "1.1" or "2.0.3" (write it in quotes)',
    ]);
    expect(errorsAt(changed((wf) => (wf.agents[2].needs.skills = [{ id: 'x', path: './skills/x' }])), 'agents[2].needs.skills[0].path')).toEqual(['unknown field']);
    // YAML reads an unquoted 1.1 as a number: it is still a version.
    expect(validateWorkflow(changed((wf) => (wf.agents[2].needs.skills = [{ id: 'x', minVersion: 1.1 }]))).errors).toEqual([]);
  });

  it('refuses a file that is not a mapping, and one with nothing to examine', () => {
    expect(validateWorkflow('hello').valid).toBe(false);
    expect(validateWorkflow([]).valid).toBe(false);
    const empty = validateWorkflow({ schemaVersion: 1, id: 'x', name: 'X', description: 'd', version: '1.0.0', agents: [], steps: [] });
    expect(empty.valid).toBe(false);
    expect(empty.errors.map((e) => e.message)).toContain('nothing was examined: the file has no agents or no steps');
  });

  it('refuses unknown fields, and names where a removed field went', () => {
    expect(errorsAt(changed((wf) => (wf.colour = 'red')), 'colour')).toEqual(['unknown field']);
    expect(errorsAt(changed((wf) => (wf.steps[2].verify = true)), 'steps[2].verify')[0]).toContain('verifier.step');
    expect(errorsAt(changed((wf) => (wf.rework.sendTo = 'author')), 'rework.sendTo')[0]).toContain('goes back to its author');
    expect(errorsAt(changed((wf) => (wf.verifier.sendBack = { to: 'author' })), 'verifier.sendBack')[0]).toContain('rework.carry');
  });

  it('requires a stop rule and a rework limit', () => {
    expect(errorsAt(changed((wf) => delete wf.stop), 'stop')[0]).toContain('cannot be installed');
    expect(errorsAt(changed((wf) => delete wf.stop.maxMinutes), 'stop.maxMinutes')).toHaveLength(1);
    expect(errorsAt(changed((wf) => delete wf.rework.maxRounds), 'rework.maxRounds')).toHaveLength(1);
    expect(errorsAt(changed((wf) => (wf.rework.maxRounds = 0)), 'rework.maxRounds')).toHaveLength(1);
    expect(errorsAt(changed((wf) => (wf.stop.stallMinutes = 240)), 'stop.stallMinutes')).toEqual(['must be shorter than maxMinutes']);
  });

  it('requires the decomposer and the verifier to be different agents', () => {
    const same = changed((wf) => {
      wf.verifier.agent = 'planner';
    });
    expect(errorsAt(same, 'verifier.agent')).toEqual(['the decomposer and the verifier must be different agents']);
    expect(errorsAt(changed((wf) => (wf.decomposer = 'nobody')), 'decomposer')).toHaveLength(1);
    expect(errorsAt(changed((wf) => (wf.agents[0].canDelegate = false)), 'decomposer')).toEqual(['"planner" must have canDelegate: true']);
  });

  it('checks that the verdict step exists and is done by the verifier', () => {
    expect(errorsAt(changed((wf) => (wf.verifier.step = 'write')), 'verifier.step')).toEqual(['step "write" is not done by the verifier agent']);
    expect(errorsAt(changed((wf) => (wf.verifier.step = 'nope')), 'verifier.step')).toHaveLength(1);
  });

  it('checks that every consumed artifact comes from an input or an earlier step', () => {
    expect(errorsAt(changed((wf) => (wf.steps[1].consumes = ['outline'])), 'steps[1].consumes[0]')[0]).toContain('no earlier step produces it');
    expect(errorsAt(changed((wf) => (wf.steps[1].forEach = 'outline')), 'steps[1].forEach')).toHaveLength(1);
    expect(validateWorkflow(changed((wf) => (wf.steps[0].consumes = ['topic']))).valid).toBe(true);
  });

  it('lets steps hand forward only, and wants every later step reached', () => {
    expect(errorsAt(changed((wf) => (wf.steps[2].next = ['write'])), 'steps[2].next[0]')[0]).toContain('comes earlier');
    expect(errorsAt(changed((wf) => (wf.steps[0].next = ['nope'])), 'steps[0].next[0]')).toEqual(['"nope" is not a step']);
    expect(errorsAt(changed((wf) => (wf.steps[1].next = [])), 'steps[2]')).toEqual(['no step hands to "judge"']);
  });

  it('checks that the tiers cover the whole scale once', () => {
    const gap = changed((wf) => (wf.verifier.tiers[1].from = 85));
    expect(errorsAt(gap, 'verifier.tiers[1].from')).toEqual(['scores from 80 up to 85 belong to no tier']);
    const overlap = changed((wf) => (wf.verifier.tiers[1].from = 70));
    expect(errorsAt(overlap, 'verifier.tiers[1].from')[0]).toContain('overlaps');
    const short = changed((wf) => (wf.verifier.tiers[2].below = 100));
    expect(errorsAt(short, 'verifier.tiers')[0]).toContain('scores from 100 to 100 belong to no tier');
    const noAccept = changed((wf) => (wf.verifier.tiers = [{ id: 'again', action: 'rework' }]));
    expect(errorsAt(noAccept, 'verifier.tiers')).toEqual(['no tier accepts the work']);
  });

  it('needs a human gate for a tier that goes to one', () => {
    expect(errorsAt(changed((wf) => delete wf.humanGates), 'verifier.tiers[1].then')).toEqual(['there is no human gate to go to']);
  });

  it('checks reviewers against the verifier seats, and carry against the verdict step', () => {
    expect(errorsAt(changed((wf) => (wf.verifier.independence.reviewers = 3)), 'verifier.independence.reviewers')[0]).toContain('count 2');
    expect(errorsAt(changed((wf) => (wf.rework.carry = ['draft'])), 'rework.carry[0]')[0]).toContain('not produced by the verdict step');
  });

  it('takes a model tier, never a model name', () => {
    expect(errorsAt(changed((wf) => (wf.agents[1].needs.model.tier = 'claude-opus')), 'agents[1].needs.model.tier')).toHaveLength(1);
  });

  it('accepts a checklist verifier and a human verifier', () => {
    const checklist = changed((wf) => {
      wf.verifier = { agent: 'judge', step: 'judge', method: 'checklist', checks: ['Sources are linked', 'No invented numbers'] };
    });
    expect(validateWorkflow(checklist).errors).toEqual([]);
    const human = changed((wf) => {
      wf.verifier = { method: 'human' };
      wf.rework = { maxRounds: 0, onExhausted: 'fail' };
    });
    expect(validateWorkflow(human).errors).toEqual([]);
    expect(errorsAt(changed((wf) => (wf.verifier = { method: 'human', agent: 'judge' })), 'verifier.agent')).toHaveLength(1);
  });

  it('warns about an agent with no step', () => {
    const spare = changed((wf) => wf.agents.push({ id: 'editor', role: 'content-strategist' }));
    const result = validateWorkflow(spare);
    expect(result.valid).toBe(true);
    expect(result.warnings).toContainEqual({ field: 'agents', message: '"editor" has no step' });
  });

  describe('version 2: the standard', () => {
    const v2 = (change: (wf: any) => void = () => undefined): any => {
      const wf: any = contentWorkflowV2();
      change(wf);
      return wf;
    };
    const buildAndReview = (change: (wf: any) => void = () => undefined): any => {
      const wf: any = parseYaml(readFileSync(path.join(BUILTIN_WORKFLOWS_DIR, 'build-and-review', 'workflow.yaml'), 'utf8'));
      change(wf);
      return wf;
    };

    it('accepts a pack standard with calibration, and a checks standard', () => {
      const scored = validateWorkflow(v2());
      expect(scored.errors).toEqual([]);
      expect(scored.warnings.filter((w) => w.field === 'standard')).toEqual([]);
      const checked = validateWorkflow(buildAndReview());
      expect(checked.errors).toEqual([]);
      expect(checked.examined.standardChecks).toBe(4);
    });

    it('warns that a version 1 file states no standard, and refuses a version 2 file without one', () => {
      const v1 = validateWorkflow(contentWorkflow());
      expect(v1.valid).toBe(true);
      expect(v1.warnings.map((w) => w.field)).toContain('standard');
      expect(errorsAt(v2((wf) => delete wf.standard), 'standard')).toEqual(['is required: what good is, stated before any work starts (kind: checks or kind: exemplars)']);
      expect(errorsAt(changed((wf) => (wf.standard = { kind: 'checks' })), 'standard')).toEqual(['needs schemaVersion: 2']);
      expect(errorsAt(changed((wf) => (wf.schemaVersion = 3)), 'schemaVersion')).toEqual(['must be 1 or 2']);
    });

    it('matches the kind to the verifier', () => {
      expect(errorsAt(v2((wf) => (wf.standard = { kind: 'checks', checks: [{ id: 'a', says: 'A.', verify: 'Look.' }] })), 'standard.kind')).toEqual([
        'a scored verifier needs kind: exemplars (a list of checks has no score)',
      ]);
      expect(errorsAt(buildAndReview((wf) => (wf.standard = { kind: 'exemplars', sources: ['owner'] })), 'standard.kind')).toEqual([
        'kind: exemplars needs a scored verifier; a checklist or a person uses kind: checks',
      ]);
    });

    it('wants every check to say how it is checked, and the checks stated once', () => {
      expect(errorsAt(buildAndReview((wf) => delete wf.standard.checks[1].verify), 'standard.checks[1].verify')).toEqual([
        'is required: how the verifier finds out (the command to run, the file to read)',
      ]);
      expect(errorsAt(buildAndReview((wf) => (wf.standard.checks = [])), 'standard.checks')).toEqual(['at least one check is required']);
      expect(errorsAt(buildAndReview((wf) => (wf.standard.checks[1].id = 'does-the-task')), 'standard.checks[1].id')).toEqual(['"does-the-task" is used twice']);
      expect(errorsAt(buildAndReview((wf) => (wf.verifier.checks = ['Tests pass'])), 'verifier.checks')).toEqual([
        'in a version 2 file the checks are stated once, in standard.checks',
      ]);
      expect(errorsAt(buildAndReview((wf) => (wf.calibration = { tolerance: 5 })), 'calibration')).toEqual(['applies only to a standard of kind: exemplars']);
    });

    it('wants a research agent that is not the verifier when research is a source', () => {
      expect(errorsAt(v2((wf) => delete wf.standard.research), 'standard.research')).toEqual([
        'is required when research is a source: which agent finds the standard, and what it does',
      ]);
      expect(errorsAt(v2((wf) => (wf.standard.research.agent = 'judge')), 'standard.research.agent')).toEqual(['the verifier does not pick its own standard: name another agent']);
      expect(errorsAt(v2((wf) => (wf.standard.research.agent = 'nobody')), 'standard.research.agent')).toEqual(['"nobody" is not one of the agents']);
      expect(errorsAt(v2((wf) => (wf.standard.sources = ['owner'])), 'standard.research')).toEqual(['applies only when research is one of the sources']);
      expect(errorsAt(v2((wf) => (wf.standard.sources = ['web'])), 'standard.sources[0]')).toEqual(['must be owner or research']);
    });

    it('keeps the minimums and the tolerance meaningful', () => {
      expect(errorsAt(v2((wf) => (wf.standard.min = { exemplars: 0, anchors: 2 })), 'standard.min.exemplars')).toEqual(['must be a whole number, 1 or more']);
      expect(errorsAt(v2((wf) => (wf.standard.min = { exemplars: 3, anchors: 1 })), 'standard.min.anchors')).toEqual([
        'must be a whole number, 2 or more (one above the bar and one below it)',
      ]);
      expect(errorsAt(v2((wf) => (wf.calibration.tolerance = 11)), 'calibration.tolerance')).toEqual(['is more than twice the noise band (5): a tolerance that wide calibrates nothing']);
      expect(errorsAt(v2((wf) => (wf.calibration.maxRounds = 0)), 'calibration.maxRounds')).toEqual(['must be a whole number from 1 to 10']);
      expect(errorsAt(v2((wf) => (wf.calibration.onFail = 'ignore')), 'calibration.onFail')).toEqual(['must be ask-owner or fail']);
      expect(errorsAt(v2((wf) => (wf.standard.confirm = 'never')), 'standard.confirm')).toEqual(['must be first-version or every-version']);
    });
  });
});
