import { readFileSync } from 'fs';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import {
  acceptBarOf,
  confirmationHolds,
  confirmedPartOf,
  readStandardContent,
  renderStandardForBrief,
  renderStandardResearchBrief,
  standardChecksOf,
  standardStateOf,
} from './workflow-standard.js';
import { BUILTIN_WORKFLOWS_DIR, contentStandardPack, contentWorkflow, contentWorkflowV2 } from './workflow-test-fixtures.js';
import type { StandardPack, WorkflowDefinition } from './workflow.types.js';

const buildAndReview = (): WorkflowDefinition => parseYaml(readFileSync(path.join(BUILTIN_WORKFLOWS_DIR, 'build-and-review', 'workflow.yaml'), 'utf8')) as WorkflowDefinition;
const NOW = new Date('2026-12-28T12:00:00.000Z');

/** A stored pack built from the fixture content. */
function pack(extra: Partial<StandardPack> = {}): StandardPack {
  const content = readStandardContent(contentWorkflowV2(), contentStandardPack());
  return {
    schemaVersion: 1,
    workflowId: 'content-with-standard',
    teamId: 'team-content',
    version: 1,
    status: 'draft',
    criteria: content.criteria,
    exemplars: content.exemplars,
    anchors: content.anchors,
    updatedAt: '2026-12-27T12:00:00.000Z',
    ...extra,
  };
}

/** The same pack, confirmed by the owner as it is. */
function confirmed(extra: Partial<StandardPack> = {}): StandardPack {
  const base = pack(extra);
  return { ...base, status: 'confirmed', confirmed: { version: base.version, by: 'owner', at: '2026-12-27T13:00:00.000Z', ...confirmedPartOf(base) } };
}

describe('acceptBarOf and standardChecksOf', () => {
  it('reads the lowest accepted score from the tiers', () => {
    expect(acceptBarOf(contentWorkflowV2())).toBe(80);
    expect(acceptBarOf(buildAndReview())).toBeUndefined();
  });

  it('reads the checks from the standard in a version 2 file and from the verifier in a version 1 file', () => {
    expect(standardChecksOf(buildAndReview())).toHaveLength(4);
    expect(standardChecksOf(buildAndReview())[1]).toBe('The tests pass.');
    const v1: any = contentWorkflow();
    v1.verifier = { agent: 'judge', step: 'judge', method: 'checklist', checks: ['Sources are linked'] };
    expect(standardChecksOf(v1)).toEqual(['Sources are linked']);
  });
});

describe('readStandardContent', () => {
  it('accepts a complete pack', () => {
    const content = readStandardContent(contentWorkflowV2(), contentStandardPack());
    expect(content.problems).toEqual([]);
    expect(content.criteria.map((c) => c.id)).toEqual(['hook', 'proof']);
    expect(content.exemplars).toHaveLength(3);
    expect(content.anchors.map((a) => a.score)).toEqual([88, 62]);
    expect(content.source).toEqual({ how: 'Top posts of the niche, last 90 days.' });
  });

  it('says what a thin pack is missing', () => {
    const thin = contentStandardPack();
    thin.exemplars = thin.exemplars.slice(0, 1);
    thin.anchors = thin.anchors.slice(0, 1);
    thin.criteria[0].exemplars = ['ex-1'];
    thin.criteria[1].exemplars = ['ex-1'];
    const { problems } = readStandardContent(contentWorkflowV2(), thin);
    expect(problems).toContain('The pack has 1 good example(s); this workflow asks for 3.');
    expect(problems).toContain('The pack has 1 example(s) with a known score; this workflow asks for 2.');
    expect(problems).toContain('No example with a known score is below the bar (80): the verifier must be shown what failing looks like.');
  });

  it('wants an anchor on each side of the bar', () => {
    const high = contentStandardPack();
    high.anchors[1].score = 85;
    expect(readStandardContent(contentWorkflowV2(), high).problems).toEqual(['No example with a known score is below the bar (80): the verifier must be shown what failing looks like.']);
    const low = contentStandardPack();
    low.anchors[0].score = 70;
    expect(readStandardContent(contentWorkflowV2(), low).problems).toEqual(['No example with a known score reaches the bar (80): the verifier must be shown what passing looks like.']);
  });

  it('refuses a score off the scale, a criterion no example shows, and a repeated id', () => {
    const off = contentStandardPack();
    off.anchors[0].score = 140;
    expect(readStandardContent(contentWorkflowV2(), off).problems).toContain('anchors[0]: the score 140 is outside the scale (0 to 100).');

    const bare = contentStandardPack();
    delete bare.criteria[0].exemplars;
    bare.criteria[1].exemplars = ['nope'];
    const problems = readStandardContent(contentWorkflowV2(), bare).problems;
    expect(problems).toContain('criteria[0]: name at least one example that shows it (exemplars).');
    expect(problems).toContain('criteria[1]: "nope" is not one of the examples.');

    const twice = contentStandardPack();
    twice.exemplars[1].id = 'ex-1';
    expect(readStandardContent(contentWorkflowV2(), twice).problems).toContain('exemplars[1]: the id "ex-1" is used twice.');
  });

  it('answers something that is not a pack with one problem', () => {
    expect(readStandardContent(contentWorkflowV2(), 'hello').problems).toEqual(['The pack must be a mapping with criteria, exemplars and anchors.']);
  });
});

describe('standardStateOf', () => {
  it('asks nothing of a version 1 file, and nothing more than the file of a checks standard', () => {
    expect(standardStateOf(contentWorkflow(), undefined, NOW)).toEqual({ state: 'not-needed', canRun: true, problems: [] });
    expect(standardStateOf(buildAndReview(), undefined, NOW)).toEqual({ state: 'in-file', canRun: true, problems: [] });
  });

  it('holds a run back until the pack is there, complete and confirmed', () => {
    const def = contentWorkflowV2();
    expect(standardStateOf(def, undefined, NOW, '/p')).toMatchObject({ state: 'missing', canRun: false, folder: '/p' });
    expect(standardStateOf(def, pack({ anchors: [] }), NOW)).toMatchObject({ state: 'incomplete', canRun: false });
    expect(standardStateOf(def, pack(), NOW)).toMatchObject({ state: 'draft', canRun: false, problems: ['The owner has not confirmed this standard pack yet.'] });
    expect(standardStateOf(def, confirmed(), NOW)).toMatchObject({ state: 'ready', canRun: true, problems: [] });
  });

  it('does not take "confirmed" written into the file without the record of what was confirmed', () => {
    expect(standardStateOf(contentWorkflowV2(), pack({ status: 'confirmed' }), NOW).state).toBe('draft');
  });

  it('stops counting a confirmation once an anchor score or a weight has moved', () => {
    const def = contentWorkflowV2();
    const moved = confirmed();
    moved.anchors = moved.anchors.map((a) => (a.id === 'an-low' ? { ...a, score: 79 } : a));
    expect(confirmationHolds(moved)).toBe(false);
    expect(standardStateOf(def, moved, NOW).state).toBe('draft');

    const reweighed = confirmed();
    reweighed.criteria = reweighed.criteria.map((c) => (c.id === 'hook' ? { ...c, weight: 10 } : c));
    expect(confirmationHolds(reweighed)).toBe(false);

    // One more good example, or one more anchor, changes nothing the owner agreed to.
    const grown = confirmed();
    grown.exemplars = [...grown.exemplars, { id: 'ex-4', title: 'New', ref: 'https://example.com/4', why: 'Fresh.' }];
    grown.anchors = [...grown.anchors, { id: 'an-mid', title: 'Middling', ref: 'https://example.com/c', score: 75, why: 'Half a hook.' }];
    expect(confirmationHolds(grown)).toBe(true);
    expect(standardStateOf(def, grown, NOW).state).toBe('ready');
  });

  it('wants a new yes for every version when the workflow says so', () => {
    const def = contentWorkflowV2();
    def.standard!.confirm = 'every-version';
    const later = confirmed();
    later.version = 2;
    expect(standardStateOf(def, later, NOW).state).toBe('draft');
  });

  it('says when the pack is old', () => {
    const old = confirmed({ updatedAt: '2026-08-01T12:00:00.000Z' });
    expect(standardStateOf(contentWorkflowV2(), old, NOW)).toMatchObject({ state: 'ready', canRun: true, staleDays: 149 });
    expect(standardStateOf(contentWorkflowV2(), confirmed(), NOW).staleDays).toBeUndefined();
  });
});

describe('renderStandardForBrief', () => {
  it('adds nothing to a version 1 brief', () => {
    expect(renderStandardForBrief(contentWorkflow())).toEqual([]);
  });

  it('lists every check with how it is checked', () => {
    const text = renderStandardForBrief(buildAndReview()).join('\n');
    expect(text).toContain('## The standard: what good is');
    expect(text).toContain('- `tests-pass`: The tests pass. How to check: Run the project\'s test command yourself');
    expect(text).toContain('A rejection names the id of each line that failed.');
  });

  it('gives the pack to authors and judges, and keeps the known scores away from the judge', () => {
    const def = contentWorkflowV2();
    const state = standardStateOf(def, confirmed(), NOW, '/packs/team-content/content-with-standard');
    const text = renderStandardForBrief(def, state).join('\n');
    expect(text).toContain('version 1, confirmed by the owner on 2026-12-27');
    expect(text).toContain('`/packs/team-content/content-with-standard`');
    expect(text).toContain('- `hook` Opening hook (40): The first line gives a reason to keep reading. Shown by: ex-1, ex-2.');
    expect(text).toContain('## Calibration: the verifier proves its scores first');
    expect(text).toContain('every score is within 5 of the known score and every example known to be below 80 was also scored below 80');
    expect(text).toContain('At most 2 tries.');
    expect(text).toContain(`hands the scores to Crewly: \`crewly workflow standard content-with-standard --team team-content --calibrate '{"an-high": <score>, "an-low": <score>}'\``);
    expect(text).toContain('A verdict from anyone else does not count.');
    expect(text).toContain('stop and ask the owner');
    expect(text).toContain('A deduction that names neither does not count.');
    // The anchors are named, their scores are not.
    expect(text).toContain('`an-high`, `an-low`');
    expect(text).not.toContain('88');
    expect(text).not.toContain('62');
  });

  it('tells the decomposer not to start when there is no pack', () => {
    expect(renderStandardForBrief(contentWorkflowV2()).join('\n')).toContain('Do not start the work: tell the owner.');
  });
});

describe('renderStandardResearchBrief', () => {
  it('tells the research agent what to find, what the pack must hold and how to save it', () => {
    const def = contentWorkflowV2();
    const text = renderStandardResearchBrief(def, { teamId: 'team-content', teamName: 'Marketing', folder: '/packs/x', current: standardStateOf(def, undefined, NOW) });
    expect(text).toContain('# Find the standard for "Content production with a judge" (content-with-standard), team Marketing');
    expect(text).toContain('Find the best-performing posts of this format in this niche from the last 90 days');
    expect(text).toContain('- This team has no standard pack for this workflow yet.');
    expect(text).toContain('At least 3 good examples');
    expect(text).toContain('at least one below 80 and at least one at 80 or above');
    expect(text).toContain('crewly workflow standard content-with-standard --team team-content --set <your-file.yaml>');
    expect(text).toContain('You cannot confirm it yourself.');
  });
});
