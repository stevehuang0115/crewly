import { describeWorkflowRules, formatMinutes, renderWorkflowBrief } from './workflow-brief.js';
import { checkWorkflowFit } from './workflow-fit.js';
import { contentTeam, contentWorkflow, contentWorkflowV2 } from './workflow-test-fixtures.js';

describe('formatMinutes', () => {
  it('reads as a person would say it', () => {
    expect(formatMinutes(1)).toBe('1 minute');
    expect(formatMinutes(30)).toBe('30 minutes');
    expect(formatMinutes(90)).toBe('90 minutes');
    expect(formatMinutes(240)).toBe('4 hours');
    expect(formatMinutes(270)).toBe('4 hours 30 minutes');
  });
});

describe('describeWorkflowRules', () => {
  it('puts the bar in plain words and says who keeps each rule', () => {
    const rules = describeWorkflowRules(contentWorkflow());
    const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
    expect(byId['tier:keep-revising'].text).toBe('Below 80: goes back to the writer, up to 3 times.');
    expect(byId['tier:to-owner'].text).toBe('80 to 89: goes to you.');
    expect(byId['tier:strong'].text).toBe('90 and up: goes to you, marked "top".');
    expect(byId['reviewers'].text).toBe('2 reviewers score each item on their own; the result is their mean (a gap of 5 or less is noise).');
    expect(byId['exhausted'].text).toBe('When the rounds are used up, the planner decides what happens.');
    // Only what code checks or acts on is marked as kept by Crewly.
    expect(rules.filter((r) => r.keptBy === 'crewly').map((r) => r.id)).toEqual(['fit', 'max-time']);
    expect(byId['tier:keep-revising'].keptBy).toBe('agents');
    expect(byId['max-time'].text).toContain('4 hours');
  });
});

describe('renderWorkflowBrief', () => {
  it('gives the decomposer the inputs, the people, the steps, the bar and the limits', async () => {
    const def = contentWorkflow();
    const fit = await checkWorkflowFit(def, contentTeam(), { skillStatus: async (ref) => ({ ...ref, state: 'have' }) });
    const brief = renderWorkflowBrief(def, {
      inputs: { topic: 'Why small teams ship faster', platform: 'x-short-post' },
      fit,
      requestId: 'req-1',
      deadline: '2026-12-20T16:00:00.000Z',
    });
    expect(brief).toContain('# Workflow run: Content production with a judge (content-production v1.0.0)');
    expect(brief).toContain('request `req-1`');
    expect(brief).toContain('- **Topic card** (`topic`): Why small teams ship faster');
    expect(brief).toContain('- **planner**: Ella (`team-ella`)');
    expect(brief).toContain('2. **write**, done by writer (Luna, Lyra, Dana), once for each item of `assignments`');
    expect(brief).toContain('- Below 80: send it back for rework (see below). Do not show it to the owner.');
    expect(brief).toContain('- 90 and up: accepted by the verifier; it goes to the owner for a yes or no, marked "top".');
    expect(brief).toContain('Give every item to 2 members of the judge position. Each scores it alone');
    expect(brief).toContain('A member never judges an item they wrote.');
    expect(brief).toContain('- An item may go back 3 times. Count the rounds per item.');
    expect(brief).toContain('together with `scorecard` and `topFixes`');
    expect(brief).toContain('The whole run may take 4 hours (until 2026-12-20T16:00:00.000Z).');
    expect(brief).toContain('If no step finishes for 30 minutes: find out what is stuck');
    expect(brief).toContain("Nothing goes out without the owner's explicit yes.");
  });

  it('names the folder of each skill the workflow comes with, and who uses it', async () => {
    const def = contentWorkflow();
    const fit = await checkWorkflowFit(def, contentTeam(), { skillStatus: async (ref) => ({ ...ref, state: 'have' }) });
    const brief = renderWorkflowBrief(def, { inputs: {}, fit, deadline: '2026-12-20T16:00:00.000Z', bundledSkills: [{ id: 'content-judge', path: '/wf/skills/content-judge', version: '1.1' }] });
    expect(brief).toContain('## Skills that come with this workflow');
    expect(brief).toContain('- **content-judge** (version 1.1): `/wf/skills/content-judge`, used by judge. Start with its `SKILL.md`.');
    expect(brief).toContain('Use these copies for this run, also when the team has a skill with the same name.');
    expect(renderWorkflowBrief(def, { inputs: {}, fit, deadline: '2026-12-20T16:00:00.000Z' })).not.toContain('Skills that come with');
  });

  it('marks an input that was not given', async () => {
    const def = contentWorkflow();
    const fit = await checkWorkflowFit(def, contentTeam(), { skillStatus: async (ref) => ({ ...ref, state: 'have' }) });
    expect(renderWorkflowBrief(def, { inputs: { topic: 'T' }, fit })).toContain('(`platform`): (not given)');
  });

describe('the standard in the rules', () => {
  it('says that Crewly holds a run back until the pack is confirmed, and how the judge proves its scores', () => {
    const rules = describeWorkflowRules(contentWorkflowV2());
    const byId = Object.fromEntries(rules.map((r) => [r.id, r]));
    expect(byId['standard']).toEqual({
      id: 'standard',
      text: 'A run starts only when this team has a standard pack you confirmed: the criteria, at least 3 good examples and 2 examples with a known score.',
      keptBy: 'crewly',
    });
    expect(byId['calibration'].text).toBe('Before judging new work, the judge scores the examples with a known score and must land within 5 of each, in at most 2 tries; otherwise you are asked.');
    expect(byId['cite'].keptBy).toBe('agents');
    expect(describeWorkflowRules(contentWorkflow()).map((r) => r.id)).not.toContain('standard');
  });
});
});
