/**
 * Test double for `StorageService.getTeams` + `updateTeam` over jest mocks.
 *
 * The real `updateTeam` reads the team from disk under its lock and hands the
 * mutator that fresh copy, never the object an earlier `getTeams()` returned.
 * A double that runs the mutator on the object the code under test already
 * changed hides a mutator that forgets a field: the field is "saved" anyway.
 *
 * Here the stored state is a snapshot taken each time `getTeams()` answers
 * (before the caller can change what it got). `updateTeam` runs the mutator on
 * a fresh clone of that snapshot, and what it writes is passed to `saveTeam`
 * (the mock tests already assert on) and becomes the stored state.
 */

import { jest } from '@jest/globals';

type AnyTeam = { id: string; [key: string]: unknown };
type AnyMock = jest.Mock<(...args: any[]) => any>;

const clone = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

export interface TeamStorageDouble {
  /** A jest mock (configure with `mockResolvedValue` as usual) that snapshots what it answers. */
  getTeams: AnyMock;
  /** `StorageService.updateTeam` over the snapshot; calls `saveTeam(team)` when it writes. */
  updateTeam: AnyMock;
  /** The teams as "stored" now: the last read, with the writes of `updateTeam` applied. */
  stored(): AnyTeam[];
}

/**
 * Build the double.
 *
 * @param saveTeam - Returns the `saveTeam` mock to report writes to (looked up at write time)
 * @returns `getTeams` and `updateTeam` to put on the storage mock
 */
export function teamStorageDouble(saveTeam: () => ((team: any) => unknown) | undefined): TeamStorageDouble {
  let stored: AnyTeam[] = [];

  const getTeams = new Proxy(jest.fn() as AnyMock, {
    apply(target, thisArg, args) {
      const result = Reflect.apply(target, thisArg, args) as unknown;
      // Registered before the caller's own `await` continues, so the snapshot
      // is what the "disk" held at the read, not what the caller made of it.
      Promise.resolve(result).then(
        (teams) => {
          if (Array.isArray(teams)) stored = clone(teams) as AnyTeam[];
        },
        () => undefined,
      );
      return result;
    },
  }) as AnyMock;

  const updateTeam = jest.fn(async (id: string, mutate: (team: any) => unknown) => {
    const index = stored.findIndex((t) => t.id === id);
    if (index === -1) return null;
    const fresh = clone(stored[index]);
    const result = mutate(fresh);
    if (typeof (result as { then?: unknown } | null | undefined)?.then === 'function') {
      throw new Error('updateTeam: the mutator must be synchronous (it runs under the team lock)');
    }
    if (result === false) return fresh;
    stored[index] = clone(fresh);
    await saveTeam()?.(fresh);
    return fresh;
  }) as AnyMock;

  return { getTeams, updateTeam, stored: () => clone(stored) };
}
