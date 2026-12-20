import { describe, it, expect } from 'vitest';
import { runShell, createRealMachine, missingPermission } from './desktop-eval-machine.js';

describe('runShell', () => {
  it('returns exit code and output', () => {
    expect(runShell('echo hi')).toEqual({ code: 0, out: 'hi' });
    expect(runShell('exit 3').code).toBe(3);
  });
  it('reports a killed command as non-zero', () => {
    expect(runShell('sleep 5', 100).code).not.toBe(0);
  });
});

describe('createRealMachine', () => {
  it('exposes the Machine seam without touching the desktop at creation', () => {
    const m = createRealMachine('/no/execute.sh');
    expect(typeof m.snapshot).toBe('function');
    expect(typeof m.preflight).toBe('function');
    expect(m.isAppRunning('definitely-not-an-app-xyz')).toBe(false);
  });
});

describe('missingPermission', () => {
  it('needs both permissions confirmed', () => {
    expect(missingPermission('{"success":true,"screenRecording":true,"accessibility":true}')).toBeNull();
    for (const out of ['{"screenRecording":false,"accessibility":true}', '{"screenRecording":true,"accessibility":false}', '{"success":true}', 'garbage', '']) {
      expect(missingPermission(out), out).toMatch(/permission/);
    }
  });
});
