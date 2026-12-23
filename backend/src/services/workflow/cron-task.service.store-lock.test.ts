/**
 * Cron store writes under the REAL store lock, on real files in a temp
 * directory (cron-task.service.test.ts mocks the lock as a pass-through).
 *
 * Every read-modify-write of a store takes that store's lock, so two writers
 * at once both land, and no path takes the same lock twice (which would hang:
 * the lock is not re-entrant).
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CronTaskService } from './cron-task.service.js';

const ORCHESTRATOR = 'orchestrator';

describe('CronTaskService store lock', () => {
  let home: string;
  let cron: CronTaskService;

  const create = (targetTeamId: string, targetAgent: string, taskDescription: string) =>
    cron.create({ cronExpression: '0 9 * * *', targetAgent, targetTeamId, taskDescription, createdBy: 'user' });
  const descriptions = async (teamId: string): Promise<string[]> =>
    (await cron.getByTeam(teamId)).map((t) => t.taskDescription).sort();
  const globalFile = (): string => path.join(home, 'cron-tasks.json');
  const globalTasks = (): Array<{ id: string; targetTeamId: string; taskDescription: string }> =>
    JSON.parse(fs.readFileSync(globalFile(), 'utf-8')).tasks;
  /** Make every task of a team's store due now. */
  const makeDue = (teamId: string): void => {
    const file = cron.getStoreFile(teamId);
    const store = JSON.parse(fs.readFileSync(file, 'utf-8')) as { tasks: Array<{ nextRunAt: string }> };
    for (const t of store.tasks) t.nextRunAt = '2020-01-01T00:00:00.000Z';
    fs.writeFileSync(file, JSON.stringify(store));
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'crewly-cron-lock-'));
    cron = new CronTaskService(home);
  });

  afterEach(() => {
    cron.stop();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('keeps every one of many creates made at once, in a team store and in the global store', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `task-${String(i).padStart(2, '0')}`);

    await Promise.all([
      ...names.map((n) => create('a', 's-one', n)),
      ...names.map((n) => create(ORCHESTRATOR, 's-orc', n)),
    ]);

    expect(await descriptions('a')).toEqual(names);
    expect(globalTasks().map((t) => t.taskDescription).sort()).toEqual(names);
  });

  it('still returns the existing task for two identical creates made at once', async () => {
    const [first, second] = await Promise.all([create('a', 's-one', 'same'), create('a', 's-one', 'same')]);

    expect(second.id).toBe(first.id);
    expect(await descriptions('a')).toEqual(['same']);
  });

  it('create, update, delete and a move at once all land', async () => {
    const mine = await create('a', 's-mover', 'mine');
    const kept = await create('a', 's-stay', 'kept');
    const gone = await create('a', 's-stay', 'gone');
    const orchestrated = await create(ORCHESTRATOR, 's-mover', 'orchestrated');
    // An orchestrator task that names the old team for the mover.
    const store = JSON.parse(fs.readFileSync(globalFile(), 'utf-8'));
    store.tasks[0].targetTeamId = 'a';
    fs.writeFileSync(globalFile(), JSON.stringify(store));

    const [changed, updated, deleted] = await Promise.all([
      cron.moveMemberTasks('s-mover', 'a', 'b'),
      cron.update(kept.id, { taskDescription: 'kept, edited' }),
      cron.delete(gone.id),
      create('a', 's-stay', 'new in a'),
      create('b', 's-other', 'new in b'),
      create(ORCHESTRATOR, 's-orc', 'new global'),
    ]);

    expect(changed.sort()).toEqual([mine.id, orchestrated.id].sort());
    expect(updated?.taskDescription).toBe('kept, edited');
    expect(deleted).toBe(true);
    expect(await descriptions('a')).toEqual(['kept, edited', 'new in a']);
    expect(await descriptions('b')).toEqual(['mine', 'new in b']);
    expect(globalTasks().map((t) => [t.taskDescription, t.targetTeamId]).sort()).toEqual([
      ['new global', ORCHESTRATOR],
      ['orchestrated', 'b'],
    ]);
  });

  it('a move within one team changes nothing and does not wait for itself', async () => {
    const mine = await create('a', 's-mover', 'mine');

    expect(await cron.moveMemberTasks('s-mover', 'a', 'a')).toEqual([]);

    expect((await cron.getByTeam('a')).map((t) => t.id)).toEqual([mine.id]);
  });

  it('two moves in opposite directions at once both finish', async () => {
    await create('a', 's-one', 'one');
    await create('b', 's-two', 'two');

    await Promise.all([
      cron.moveMemberTasks('s-one', 'a', 'b'),
      cron.moveMemberTasks('s-two', 'b', 'a'),
      cron.moveMemberTasks('s-none', 'b', 'a'),
      cron.moveMemberTasks('s-none', 'a', 'b'),
    ]);

    expect(await descriptions('a')).toEqual(['two']);
    expect(await descriptions('b')).toEqual(['one']);
  });

  it('a task that creates, updates and deletes tasks while it runs does not hang the tick', async () => {
    const due = await create('a', 's-one', 'due');
    const other = await create('a', 's-one', 'other');
    const doomed = await create('a', 's-one', 'doomed');
    makeDue('a');
    // Only `due` should fire: the others are pushed back by hand.
    const file = cron.getStoreFile('a');
    const store = JSON.parse(fs.readFileSync(file, 'utf-8')) as { tasks: Array<{ id: string; nextRunAt: string }> };
    for (const t of store.tasks) if (t.id !== due.id) t.nextRunAt = '2999-01-01T00:00:00.000Z';
    fs.writeFileSync(file, JSON.stringify(store));
    let ran = 0;
    cron.setExecutionCallback(async () => {
      ran += 1;
      await create('a', 's-one', 'made by the task');
      await create(ORCHESTRATOR, 's-orc', 'made by the task');
      await cron.update(other.id, { taskDescription: 'other, edited' });
      await cron.delete(doomed.id);
    });

    await cron.evaluateTasks();

    expect(ran).toBe(1);
    expect(await descriptions('a')).toEqual(['due', 'made by the task', 'other, edited']);
    expect(globalTasks().map((t) => t.taskDescription)).toEqual(['made by the task']);
    // The run of the due task is recorded on the store as it is now.
    expect((await cron.getByTeam('a')).find((t) => t.id === due.id)?.lastRunAt).toBeTruthy();
  });

  it('a create that lands while the legacy store is migrated is kept', async () => {
    const legacy = (id: string, targetTeamId: string) => ({
      id,
      cronExpression: '0 9 * * *',
      timezone: 'UTC',
      targetAgent: 's-one',
      targetTeamId,
      taskDescription: id,
      createdBy: 'user',
      createdAt: '2026-01-01T00:00:00.000Z',
      enabled: true,
      lastRunAt: null,
      nextRunAt: '2999-01-01T00:00:00.000Z',
    });
    fs.writeFileSync(globalFile(), JSON.stringify({ tasks: [legacy('old-a', 'a'), legacy('old-orc', ORCHESTRATOR), legacy('old-b', 'b')] }));

    const [migrated] = await Promise.all([
      cron.migrateGlobalToTeamScoped(),
      create('a', 's-one', 'new in a'),
      create('b', 's-one', 'new in b'),
      create(ORCHESTRATOR, 's-orc', 'new global'),
    ]);

    expect(migrated).toBe(2);
    expect(await descriptions('a')).toEqual(['new in a', 'old-a']);
    expect(await descriptions('b')).toEqual(['new in b', 'old-b']);
    expect(globalTasks().map((t) => t.taskDescription).sort()).toEqual(['new global', 'old-orc']);
    // Second run is a no-op.
    expect(await cron.migrateGlobalToTeamScoped()).toBe(0);
  });
});
