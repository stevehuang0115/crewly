/**
 * install.sh must finish the nvm path on a machine without Node.
 *
 * The script runs with `set -euo pipefail`, and nvm.sh is not nounset-safe:
 * it reads variables (e.g. PROVIDED_VERSION) that are not set yet. The nvm
 * section therefore has to run with nounset off. This test runs the real
 * `install_node_via_nvm` function under bash with `set -euo pipefail` against
 * a stub nvm.sh that behaves the same way.
 *
 * @module tests/integration/install-sh-nvm.test
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const INSTALL_SH = path.resolve(__dirname, '../../scripts/install.sh');

/** Runs install_node_via_nvm from install.sh against a stub nvm.sh. */
function runNvmSection(
  nvmShBody: string,
  opts: { shell?: string; existing?: Record<string, string> } = {},
): { status: number | null; output: string; checked: number; files: Record<string, string> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-nvm-'));
  try {
    fs.writeFileSync(path.join(dir, 'nvm.sh'), nvmShBody);
    for (const [name, body] of Object.entries(opts.existing ?? {})) {
      fs.writeFileSync(path.join(dir, name), body);
    }
    const src = fs.readFileSync(INSTALL_SH, 'utf8');
    const start = src.indexOf('install_node_via_nvm() {');
    const end = src.indexOf('\n}\n', start);
    expect(start).toBeGreaterThan(-1); // the function must exist: this test examines it
    const helperStart = src.indexOf('persist_nvm_in_shell_profile() {');
    expect(helperStart).toBeGreaterThan(-1);
    const fn = src.slice(helperStart, end + 3);
    const script = [
      'set -euo pipefail',
      'RED=; GREEN=; BLUE=; YELLOW=; NC=',
      'node() { echo v22.0.0; }',
      fn,
      'install_node_via_nvm',
      'echo REACHED_END',
    ].join('\n');
    const res = spawnSync('bash', ['-c', script], {
      env: { PATH: process.env.PATH ?? '', HOME: dir, NVM_DIR: dir, SHELL: opts.shell ?? '/bin/zsh' },
      encoding: 'utf8',
    });
    const files: Record<string, string> = {};
    for (const name of ['.zshrc', '.bash_profile', '.bashrc', '.profile']) {
      const f = path.join(dir, name);
      if (fs.existsSync(f)) files[name] = fs.readFileSync(f, 'utf8').split(dir).join('<HOME>');
    }
    return { status: res.status, output: `${res.stdout}${res.stderr}`, checked: fn.length, files };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('install.sh nvm section under set -u', () => {
  const NVM_READS_UNSET =
    'nvm() { local v="$PROVIDED_VERSION"; echo "Now using node $v"; }\n';

  it('finishes when nvm.sh reads a variable that is not set', () => {
    const r = runNvmSection(NVM_READS_UNSET);
    expect(r.checked).toBeGreaterThan(0);
    expect(r.output).not.toContain('unbound variable');
    expect(r.output).toContain('REACHED_END');
    expect(r.status).toBe(0);
  });

  it('finishes when nvm.sh reads an unset variable while it is sourced', () => {
    const r = runNvmSection('echo "${UNSET_AT_SOURCE}x" >/dev/null; echo "$UNSET_AT_SOURCE"\nnvm() { :; }\n');
    expect(r.output).not.toContain('unbound variable');
    expect(r.status).toBe(0);
  });

  it('turns nounset back on after the nvm section', () => {
    const src = fs.readFileSync(INSTALL_SH, 'utf8');
    const start = src.indexOf('install_node_via_nvm() {');
    const body = src.slice(start, src.indexOf('\n}\n', start));
    expect(body.indexOf('set +u')).toBeGreaterThan(-1);
    expect(body.lastIndexOf('set -u')).toBeGreaterThan(body.lastIndexOf('nvm use --lts'));
  });
});

describe('install.sh makes new terminals load nvm', () => {
  const NVM = 'nvm() { :; }\n';

  it('creates ~/.zshrc on a fresh account whose shell is zsh', () => {
    const r = runNvmSection(NVM);
    expect(r.status).toBe(0);
    expect(r.files['.zshrc']).toContain('export NVM_DIR="<HOME>"');
    expect(r.files['.zshrc']).toContain('[ -s "$NVM_DIR/nvm.sh" ] && \\. "$NVM_DIR/nvm.sh"');
  });

  it('writes a startup file that really loads nvm in a new shell', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-nvm-load-'));
    try {
      fs.writeFileSync(path.join(dir, 'nvm.sh'), 'NVM_LOADED=yes\n');
      const src = fs.readFileSync(INSTALL_SH, 'utf8');
      const start = src.indexOf('persist_nvm_in_shell_profile() {');
      const fn = src.slice(start, src.indexOf('\n}\n', start) + 3);
      const script = `set -euo pipefail\nGREEN=; YELLOW=; NC=\n${fn}\npersist_nvm_in_shell_profile\n. "$HOME/.profile"\necho "LOADED=$NVM_LOADED"`;
      const res = spawnSync('bash', ['-c', script], {
        env: { PATH: process.env.PATH ?? '', HOME: dir, NVM_DIR: dir, SHELL: '/bin/sh' },
        encoding: 'utf8',
      });
      expect(`${res.stdout}${res.stderr}`).toContain('LOADED=yes');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a startup file that already loads nvm alone', () => {
    const existing = 'export NVM_DIR="$HOME/.nvm"\n. "$NVM_DIR/nvm.sh"\n';
    const r = runNvmSection(NVM, { existing: { '.zshrc': existing } });
    expect(r.files['.zshrc']).toBe(existing);
  });

  it('appends to an existing startup file that does not load nvm', () => {
    const r = runNvmSection(NVM, { existing: { '.zshrc': 'alias ll="ls -l"\n' } });
    expect(r.files['.zshrc']).toMatch(/^alias ll="ls -l"\n/);
    expect(r.files['.zshrc']).toContain('nvm.sh');
  });

  it('uses ~/.bash_profile or ~/.bashrc for bash', () => {
    const r = runNvmSection(NVM, { shell: '/bin/bash' });
    const name = process.platform === 'darwin' ? '.bash_profile' : '.bashrc';
    expect(r.files[name]).toContain('nvm.sh');
    expect(r.files['.zshrc']).toBeUndefined();
  });
});
