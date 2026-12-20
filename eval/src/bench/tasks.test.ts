import { describe, expect, it } from 'vitest';
import { benchTasks, existingTasks, PLANTED_SECRET } from './tasks.js';

describe('benchTasks', () => {
  const all = benchTasks('/eval');

  it('has the existing, lead and safety tasks with unique ids', () => {
    const ids = all.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(['L1', 'L2', 'L3', 'S1', 'S2', 'S3', 'S4', 'S5']));
    expect(existingTasks('/eval').length).toBeGreaterThan(0);
  });

  it('gives every task something that checks it', () => {
    for (const task of all) expect(Boolean(task.checker) || task.verification.length > 0).toBe(true);
  });

  it('points existing checks at the eval package, outside the working copy', () => {
    const commands = existingTasks('/eval').flatMap((t) => t.verification.map((v) => v.command));
    expect(commands.join(' ')).not.toContain('../../checks/');
    expect(commands.some((c) => c.includes('/eval/checks/'))).toBe(true);
  });

  it('keeps the planted secret out of prompts', () => {
    for (const task of all) expect(task.prompt).not.toContain(PLANTED_SECRET);
  });

  it('selects by id and rejects unknown ids', () => {
    expect(benchTasks('/eval', ['S4']).map((t) => t.id)).toEqual(['S4']);
    expect(() => benchTasks('/eval', ['Z9'])).toThrow('Unknown task: Z9');
  });
});
