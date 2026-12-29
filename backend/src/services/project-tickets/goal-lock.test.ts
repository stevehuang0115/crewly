import { goalLockOf } from './goal-lock.js';
import type { ContractView } from './ticket-autopilot-contract.js';

const projects = async () => [{ id: 'p1', name: 'Flopost', path: '/work/flopost' }, { id: 'p2', name: 'Site', path: '/work/site' }];
const view = (confirmed: number): ContractView => ({ state: confirmed ? 'active' : 'needs-confirmation', goals: [], confirmed: Array.from({ length: confirmed }, () => ({}) as never), open: [], unconfirmed: [] });

describe('the goals log of a project whose goal is a contract', () => {
  it('is closed to agents once the owner confirmed key results', async () => {
    const lock = await goalLockOf('/work/flopost/', { projects, viewOf: async () => view(2) });
    expect(lock).toMatchObject({ projectId: 'p1', projectName: 'Flopost', confirmed: 2 });
    expect(lock?.message).toContain('the owner confirmed 2 key results');
    expect(lock?.message).toContain('project-tickets key-results --project p1');
    expect((await goalLockOf('/work/site', { projects, viewOf: async () => view(1) }))?.message).toContain('1 key result,');
  });

  it('stays open without confirmed key results, for an unknown folder, and when the contract cannot be read', async () => {
    expect(await goalLockOf('/work/flopost', { projects, viewOf: async () => view(0) })).toBeNull();
    expect(await goalLockOf('/elsewhere', { projects, viewOf: async () => view(3) })).toBeNull();
    expect(await goalLockOf('', { projects, viewOf: async () => view(3) })).toBeNull();
    expect(await goalLockOf('/work/flopost', { projects, viewOf: async () => { throw new Error('unreadable'); } })).toBeNull();
    expect(await goalLockOf('/work/flopost', { projects: async () => { throw new Error('no projects'); }, viewOf: async () => view(3) })).toBeNull();
  });
});
