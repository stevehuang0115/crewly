#!/usr/bin/env node
/**
 * Write install-manifest.json: every file the published package contains, with
 * its size, so an installed copy can be checked for missing files
 * (specs/auto-update.md). Runs from `prepack`.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const manifestName = 'install-manifest.json';
const manifestPath = path.join(root, manifestName);

// The list must exist before `npm pack` so that the manifest is packed too.
fs.writeFileSync(manifestPath, '{"files":[]}\n');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const out = execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
  cwd: root,
  encoding: 'utf-8',
  maxBuffer: 64 * 1024 * 1024,
  shell: process.platform === 'win32',
});
const packed = Object.values(JSON.parse(out))[0];
const files = packed.files
  .filter((file) => file.path !== manifestName)
  .map((file) => ({ path: file.path, size: file.size }));
if (files.length === 0) {
  console.error('write-install-manifest: npm pack listed no files');
  process.exit(1);
}
fs.writeFileSync(manifestPath, `${JSON.stringify({ files })}\n`);
console.log(`write-install-manifest: ${files.length} files listed`);
