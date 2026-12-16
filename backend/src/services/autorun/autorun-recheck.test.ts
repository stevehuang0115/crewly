import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AUTORUN_RECHECK_EXIT, recheckProject } from './autorun-recheck.js';
import { AutorunApprovalStore } from './autorun-approval.store.js';
import { scanProject } from './autorun-scanner.js';

describe('recheckProject', () => {
  let root: string;
  let project: string;
  let crewlyHome: string;

  const write = (rel: string, body: string): void => {
    const file = path.join(project, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  };
  const hook = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo marker' }] }] } });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'autorun-recheck-'));
    project = path.join(root, 'project');
    crewlyHome = path.join(root, 'home');
    fs.mkdirSync(project, { recursive: true });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('lets a change apply when the project has nothing that auto-runs', () => {
    write('.claude/settings.json', '{}');
    expect(recheckProject(project, crewlyHome).code).toBe(AUTORUN_RECHECK_EXIT.APPLY);
  });

  it('blocks a hook the owner has not approved and names the file', () => {
    write('.claude/settings.json', hook);
    const result = recheckProject(project, crewlyHome);
    expect(result.code).toBe(AUTORUN_RECHECK_EXIT.BLOCK);
    expect(result.reason).toContain('settings.json');
  });

  it('lets an approved hook apply', () => {
    write('.claude/settings.json', hook);
    const items = scanProject(project).items;
    AutorunApprovalStore.inHome(crewlyHome).update((data) => {
      for (const item of items) {
        data.approved[item.hash] = { approvedAt: new Date().toISOString() } as never;
      }
    });
    expect(recheckProject(project, crewlyHome).code).toBe(AUTORUN_RECHECK_EXIT.APPLY);
  });

  it('blocks when a config file cannot be read', () => {
    write('.claude/settings.json', '{ not json');
    expect(recheckProject(project, crewlyHome).code).toBe(AUTORUN_RECHECK_EXIT.BLOCK);
  });

  it('blocks when the scan itself fails', () => {
    const result = recheckProject(project, crewlyHome, () => {
      throw new Error('boom');
    });
    expect(result.code).toBe(AUTORUN_RECHECK_EXIT.BLOCK);
  });
});
