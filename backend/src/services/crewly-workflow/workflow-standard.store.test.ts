import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import { WorkflowStandardError, WorkflowStandardStore } from './workflow-standard.store.js';
import { contentStandardPack, contentWorkflow, contentWorkflowV2 } from './workflow-test-fixtures.js';

describe('WorkflowStandardStore', () => {
  let home: string;
  let now: Date;
  let projects: string[];
  let store: WorkflowStandardStore;
  const def = contentWorkflowV2();

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'crewly-standards-'));
    now = new Date('2026-12-28T12:00:00.000Z');
    projects = [];
    store = new WorkflowStandardStore({ homeDir: home, now: () => now, projectPathsOf: async () => projects });
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('keeps a pack with the project when the team has exactly one, otherwise under the Crewly home', async () => {
    expect(await store.folderOf('content-with-standard', 'team-content')).toBe(path.join(home, 'standards', 'team-content', 'content-with-standard'));
    projects = ['/work/site'];
    expect(await store.folderOf('content-with-standard', 'team-content')).toBe(path.join('/work/site', '.crewly', 'standards', 'team-content', 'content-with-standard'));
    projects = ['/work/site', '/work/app'];
    expect(await store.folderOf('content-with-standard', 'team-content')).toBe(path.join(home, 'standards', 'team-content', 'content-with-standard'));
  });

  it('refuses an id that would leave the standards folder', async () => {
    await expect(store.folderOf('../x', 'team-content')).rejects.toMatchObject({ code: 'bad-id' });
    await expect(store.folderOf('content-with-standard', '../../etc')).rejects.toMatchObject({ code: 'bad-id' });
  });

  it('starts with no pack, saves a draft, and is ready once the owner confirms', async () => {
    expect(await store.state(def, 'team-content')).toMatchObject({ state: 'missing', canRun: false });

    const saved = await store.save(def, 'team-content', contentStandardPack(), 'team-ella');
    expect(saved).toMatchObject({ state: 'draft', canRun: false });
    expect(saved.pack).toMatchObject({ version: 1, status: 'draft', workflowId: 'content-with-standard', teamId: 'team-content' });
    expect(saved.pack?.source).toMatchObject({ by: 'team-ella', how: 'Top posts of the niche, last 90 days.' });

    const ready = await store.confirm(def, 'team-content', 'a1b2c3d4');
    expect(ready).toMatchObject({ state: 'ready', canRun: true });
    expect(ready.pack?.confirmed).toMatchObject({ version: 1, by: 'a1b2c3d4', criteria: ['hook:40', 'proof:60'], anchors: ['an-high:88', 'an-low:62'] });

    const onDisk = parseYaml(await readFile(path.join(home, 'standards', 'team-content', 'content-with-standard', 'standard.yaml'), 'utf8'));
    expect(onDisk.status).toBe('confirmed');
    expect((await store.state(def, 'team-content')).state).toBe('ready');
  });

  it('keeps the confirmation when a good example is added, and drops it when an anchor score moves', async () => {
    await store.save(def, 'team-content', contentStandardPack(), 'team-ella');
    await store.confirm(def, 'team-content', 'owner');

    const more = contentStandardPack();
    more.exemplars.push({ id: 'ex-4', title: 'New', ref: 'https://example.com/4', why: 'Fresh.' });
    const grown = await store.save(def, 'team-content', more, 'team-ella');
    expect(grown).toMatchObject({ state: 'ready', canRun: true });
    expect(grown.pack?.version).toBe(2);

    const moved = contentStandardPack();
    moved.anchors[1].score = 78;
    const draft = await store.save(def, 'team-content', moved, 'team-luna');
    expect(draft).toMatchObject({ state: 'draft', canRun: false });
    expect(draft.pack?.confirmed).toBeUndefined();
    expect(draft.pack?.version).toBe(3);
  });

  it('keeps the owner\'s decisions beside the pack and says when the pack has drifted', async () => {
    await expect(store.addFeedback(def, 'team-content', { runId: 'run-1', verdict: 'accepted', by: 'owner' })).rejects.toMatchObject({ code: 'nothing-to-confirm' });
    await expect(store.addFeedback(contentWorkflow(), 'team-content', { runId: 'run-1', verdict: 'accepted', by: 'owner' })).rejects.toMatchObject({ code: 'no-pack-needed' });
    await store.save(def, 'team-content', contentStandardPack(), 'team-ella');
    await store.confirm(def, 'team-content', 'owner');
    expect((await store.state(def, 'team-content')).feedback).toBeUndefined();

    const first = await store.addFeedback(def, 'team-content', { runId: 'run-1', verdict: 'rejected', by: 'owner', score: 85, note: 'Slow start' });
    expect(first.kept).toBe(false);
    expect(first.feedback).toMatchObject({ runId: 'run-1', verdict: 'rejected', packVersion: 1, at: '2026-12-28T12:00:00.000Z' });
    expect(first.state).toMatchObject({ state: 'ready', feedback: { rejected: 1, disagreements: 1, drift: false } });
    // An agent passing the owner's words on is kept, and proves nothing.
    await store.addFeedback(def, 'team-content', { runId: 'run-2', verdict: 'rejected', by: 'team-ella', relayed: true, score: 90, note: 'he said no' });
    expect((await store.state(def, 'team-content')).feedback).toMatchObject({ rejected: 2, disagreements: 1, drift: false });
    const third = await store.addFeedback(def, 'team-content', { runId: 'run-3', verdict: 'accepted', by: 'owner', score: 70 });
    expect(third.state.feedback).toMatchObject({ accepted: 1, rejected: 2, disagreements: 2, drift: true });
    expect(third.state.feedback?.latest.map((f) => f.runId)).toEqual(['run-3', 'run-2', 'run-1']);
    // The pack itself did not move: still version 1, still confirmed.
    expect(third.state.pack).toMatchObject({ version: 1, status: 'confirmed' });
  });

  it('makes an accepted piece a good example on the owner\'s word, keeping the confirmation and the calibration', async () => {
    await store.save(def, 'team-content', contentStandardPack(), 'team-ella');
    await store.confirm(def, 'team-content', 'owner');
    expect((await store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 62 }, 'team-vera')).passed).toBe(true);

    const kept = await store.addFeedback(def, 'team-content', { runId: 'run-1', verdict: 'accepted', by: 'owner', title: 'Glasses video', ref: 'out/glasses.mp4', note: 'This is the tone', keep: true });
    expect(kept.kept).toBe(true);
    expect(kept.state).toMatchObject({ state: 'ready', canRun: true });
    expect(kept.state.pack?.version).toBe(2);
    expect(kept.state.pack?.exemplars[3]).toEqual({ id: 'owner-4', title: 'Glasses video', ref: 'out/glasses.mp4', why: 'This is the tone' });
    expect(await store.calibrationOf(def, 'team-content')).toMatchObject({ packVersion: 2, calibrated: [{ by: 'team-vera' }] });

    // The same link twice, a decision an agent passed on, and a piece without a link add no example.
    expect((await store.addFeedback(def, 'team-content', { runId: 'run-2', verdict: 'accepted', by: 'owner', title: 'Again', ref: 'out/glasses.mp4', keep: true })).kept).toBe(false);
    expect((await store.addFeedback(def, 'team-content', { runId: 'run-3', verdict: 'accepted', by: 'team-ella', relayed: true, title: 'Other', ref: 'out/other.mp4', keep: true })).kept).toBe(false);
    expect((await store.addFeedback(def, 'team-content', { runId: 'run-4', verdict: 'accepted', by: 'owner', title: 'No link', keep: true })).kept).toBe(false);
    expect((await store.state(def, 'team-content')).pack?.version).toBe(2);

    // With `confirm: every-version` an added example would undo the owner's yes: it is not added.
    const strict = contentWorkflowV2();
    strict.standard!.confirm = 'every-version';
    expect((await store.addFeedback(strict, 'team-content', { runId: 'run-5', verdict: 'accepted', by: 'owner', title: 'Strict', ref: 'out/strict.mp4', keep: true })).kept).toBe(false);
  });

  it('saves what could be read of a thin pack and names what is missing', async () => {
    const thin = contentStandardPack();
    thin.anchors = [];
    const state = await store.save(def, 'team-content', thin, 'team-ella');
    expect(state.state).toBe('incomplete');
    expect(state.problems).toContain('The pack has 0 example(s) with a known score; this workflow asks for 2.');
    await expect(store.confirm(def, 'team-content', 'owner')).rejects.toMatchObject({ code: 'not-complete' });
  });

  it('does not confirm a pack that is not there, and keeps no pack for a workflow without one', async () => {
    await expect(store.confirm(def, 'team-content', 'owner')).rejects.toMatchObject({ code: 'nothing-to-confirm' });
    await expect(store.save(contentWorkflow(), 'team-content', contentStandardPack(), 'x')).rejects.toBeInstanceOf(WorkflowStandardError);
    expect(await store.state(contentWorkflow(), 'team-content')).toEqual({ state: 'not-needed', canRun: true, problems: [] });
  });

  it('does not take "confirmed" typed into the file by hand', async () => {
    const saved = await store.save(def, 'team-content', contentStandardPack(), 'team-ella');
    const file = path.join(saved.folder as string, 'standard.yaml');
    await writeFile(file, (await readFile(file, 'utf8')).replace('status: draft', 'status: confirmed'), 'utf8');
    expect((await store.state(def, 'team-content')).state).toBe('draft');
  });

  it('reads a file that is not YAML as no pack', async () => {
    const saved = await store.save(def, 'team-content', contentStandardPack(), 'team-ella');
    await writeFile(path.join(saved.folder as string, 'standard.yaml'), '{ not: [yaml', 'utf8');
    expect((await store.state(def, 'team-content')).state).toBe('missing');
  });

  describe('calibration', () => {
    const ready = async () => {
      await store.save(def, 'team-content', contentStandardPack(), 'team-ella');
      await store.confirm(def, 'team-content', 'owner');
    };

    it('is refused until the owner has confirmed the pack, and for a workflow without one', async () => {
      await expect(store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 62 }, 'team-vera')).rejects.toMatchObject({ code: 'not-confirmed' });
      await store.save(def, 'team-content', contentStandardPack(), 'team-ella');
      await expect(store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 62 }, 'team-vera')).rejects.toMatchObject({ code: 'not-confirmed' });
      await expect(store.calibrate(contentWorkflow(), 'team-content', {}, 'team-vera')).rejects.toMatchObject({ code: 'no-pack-needed' });
      expect(await store.calibrationOf(def, 'team-content')).toEqual({ packVersion: 1, calibrated: [] });
    });

    it('passes a verifier whose scores are within the tolerance, keeps the record, and does not ask again', async () => {
      await ready();
      const result = await store.calibrate(def, 'team-content', { 'an-high': 85, 'an-low': 66 }, 'team-vera');
      expect(result).toEqual({ passed: true, round: 1, maxRounds: 2, triesLeft: 0, missed: [], packVersion: 1 });
      expect(await store.calibrationOf(def, 'team-content')).toEqual({ packVersion: 1, calibrated: [{ by: 'team-vera', at: '2026-12-28T12:00:00.000Z' }] });
      // Scores that would fail change nothing once there is a passing record.
      expect(await store.calibrate(def, 'team-content', { 'an-high': 10, 'an-low': 99 }, 'team-vera')).toMatchObject({ passed: true, already: true });
      const onDisk = JSON.parse(await readFile(path.join(home, 'standards', 'team-content', 'content-with-standard', 'calibration.json'), 'utf8'));
      expect(onDisk.attempts).toHaveLength(1);
    });

    it('names what was missed and in which direction, never the known score, and stops after the last try', async () => {
      await ready();
      const first = await store.calibrate(def, 'team-content', { 'an-high': 70, 'an-low': 81 }, 'team-vera');
      expect(first).toEqual({
        passed: false,
        round: 1,
        maxRounds: 2,
        triesLeft: 1,
        missed: [
          { id: 'an-high', direction: 'too-low' },
          { id: 'an-low', direction: 'too-high' },
        ],
        packVersion: 1,
      });
      expect(JSON.stringify(first)).not.toMatch(/88|62/);
      const second = await store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 70 }, 'team-vera');
      expect(second).toMatchObject({ passed: false, round: 2, triesLeft: 0, missed: [{ id: 'an-low', direction: 'too-high' }] });
      await expect(store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 62 }, 'team-vera')).rejects.toMatchObject({
        code: 'out-of-tries',
        message: 'team-vera is not calibrated after 2 tries: stop and ask the owner to look at the examples and the criteria',
      });
      // Another verifier has its own tries.
      expect(await store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 62 }, 'team-otto')).toMatchObject({ passed: true, round: 1 });
      expect((await store.calibrationOf(def, 'team-content')).calibrated.map((c) => c.by)).toEqual(['team-otto']);
    });

    it('does not count a try whose scores cannot be compared', async () => {
      await ready();
      await expect(store.calibrate(def, 'team-content', { 'an-high': 88 }, 'team-vera')).rejects.toMatchObject({ code: 'bad-scores', message: 'These scores cannot be compared: "an-low" has no score: every example is scored' });
      await expect(store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 62, other: 1 }, 'team-vera')).rejects.toMatchObject({ code: 'bad-scores' });
      await expect(store.calibrate(def, 'team-content', [88, 62], 'team-vera')).rejects.toMatchObject({ code: 'bad-scores' });
      expect(await store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 62 }, 'team-vera')).toMatchObject({ passed: true, round: 1 });
    });

    it('starts over when the pack changes', async () => {
      await ready();
      await store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 62 }, 'team-vera');
      const more = contentStandardPack();
      more.exemplars.push({ id: 'ex-4', title: 'New', ref: 'https://example.com/4', why: 'Fresh.' });
      await store.save(def, 'team-content', more, 'team-ella');
      expect(await store.calibrationOf(def, 'team-content')).toEqual({ packVersion: 2, calibrated: [] });
      expect(await store.calibrate(def, 'team-content', { 'an-high': 88, 'an-low': 62 }, 'team-vera')).toMatchObject({ passed: true, round: 1, packVersion: 2 });
    });
  });
});
