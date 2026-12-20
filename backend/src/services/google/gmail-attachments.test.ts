/**
 * Tests for the outgoing-attachment loader: what is read, and what is refused
 * before any draft can be made.
 *
 * @module services/google/gmail-attachments.test
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { attachmentMimeType, getRefusedAttachmentPaths, loadGmailAttachments, summarizeAttachments } from './gmail-attachments.js';

let root: string;
let crewlyHome: string;
const saved = { HOME: process.env.HOME, CREWLY_HOME: process.env.CREWLY_HOME };

/** Write a file under the temp root, creating its directories. */
function put(relative: string, content = 'x'): string {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gmail-att-')));
  crewlyHome = path.join(root, '.crewly');
  fs.mkdirSync(crewlyHome, { recursive: true });
  process.env.HOME = root;
  process.env.CREWLY_HOME = crewlyHome;
});

afterEach(() => {
  process.env.HOME = saved.HOME;
  if (saved.CREWLY_HOME === undefined) delete process.env.CREWLY_HOME;
  else process.env.CREWLY_HOME = saved.CREWLY_HOME;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('loadGmailAttachments', () => {
  it('reads each file with its name and type, in order', () => {
    const files = [put('docs/Contract.PDF', 'pdf-bytes'), put('docs/rows.csv', 'a,b'), put('docs/blob.unknown', '??')];
    const loaded = loadGmailAttachments(files);
    expect(loaded.map((a) => [a.filename, a.mimeType, a.content.toString()])).toEqual([
      ['Contract.PDF', 'application/pdf', 'pdf-bytes'],
      ['rows.csv', 'text/csv', 'a,b'],
      ['blob.unknown', 'application/octet-stream', '??'],
    ]);
    expect(summarizeAttachments(loaded)).toEqual([
      { filename: 'Contract.PDF', size: 9 },
      { filename: 'rows.csv', size: 3 },
      { filename: 'blob.unknown', size: 2 },
    ]);
  });

  it('returns nothing for no paths', () => {
    expect(loadGmailAttachments([])).toEqual([]);
  });

  it('follows a symlink to an allowed file and keeps the given name', () => {
    const target = put('docs/v3-final.bin', 'real');
    const link = path.join(root, 'docs', 'report.pdf');
    fs.symlinkSync(target, link);
    expect(loadGmailAttachments([link])[0]).toMatchObject({ filename: 'report.pdf', mimeType: 'application/pdf' });
  });

  it.each([
    '.crewly/secrets/key.txt',
    '.crewly/credentials/store.json',
    '.crewly/config.env',
    '.crewly/service.env',
    '.crewly/api-token',
    '.crewly/settings.json',
    '.crewly/cloud/config.json',
    '.crewly/slack-credentials.json',
  ])('refuses the credential location %s', (relative) => {
    expect(() => loadGmailAttachments([put(relative)])).toThrow(/Refusing to attach .*credential location/);
  });

  it.each([
    // user secret stores
    '.ssh/id_ed25519', '.ssh/id_rsa.pub', '.ssh/config', '.ssh/deploy', '.gnupg/private-keys-v1.d/a',
    '.aws/credentials', '.aws/config', '.azure/msal_token_cache.json', '.kube/config',
    '.config/gcloud/application_default_credentials.json', '.config/gh/hosts.yml',
    'Library/Keychains/login.keychain-db', '.docker/config.json', '.netrc', '.npmrc',
  ])('refuses the user secret location %s before reading it', (relative) => {
    expect(() => loadGmailAttachments([put(relative)])).toThrow(/Refusing to attach/);
  });

  it.each([
    ['.env', 'env-file'], ['.env.local', 'env-file'], ['.env.production', 'env-file'], ['.ENV', 'env-file'], ['.envrc', 'env-file'], ['prod.env', 'env-file'],
    ['server.pem', 'key-file'], ['tls.KEY', 'key-file'], ['cert.p12', 'key-file'], ['cert.pfx', 'key-file'], ['putty.ppk', 'key-file'], ['release.keystore', 'key-file'], ['store.jks', 'key-file'],
    ['id_rsa', 'ssh-private-key'], ['id_ed25519', 'ssh-private-key'], ['id_ecdsa_sk', 'ssh-private-key'],
    ['login.keychain', 'keychain'], ['login.keychain-db', 'keychain'],
    ['.netrc', 'tool-credentials'], ['_netrc', 'tool-credentials'], ['.NPMRC', 'tool-credentials'], ['.pypirc', 'tool-credentials'], ['.git-credentials', 'tool-credentials'],
  ])('refuses a file named %s anywhere (%s)', (name, rule) => {
    expect(() => loadGmailAttachments([put(`project/sub/${name}`)])).toThrow(`its name marks it as a secret file (${rule})`);
  });

  it('refuses a link with an ordinary name to a secret-named file, and the reverse', () => {
    const env = put('project/.env');
    const innocent = path.join(root, 'report.pdf');
    fs.symlinkSync(env, innocent);
    expect(() => loadGmailAttachments([innocent])).toThrow(/env-file/);
    const named = path.join(root, 'server.pem');
    fs.symlinkSync(put('project/notes.txt'), named);
    expect(() => loadGmailAttachments([named])).toThrow(/key-file/);
  });

  it('refuses a link into a user secret directory and another spelling of its case', () => {
    put('.aws/notes.txt');
    fs.symlinkSync(path.join(root, '.aws'), path.join(root, 'tools'));
    expect(() => loadGmailAttachments([path.join(root, 'tools', 'notes.txt')])).toThrow(/credential location \(\.aws\)/);
    expect(() => loadGmailAttachments([path.join(root, '.AWS', 'notes.txt')])).toThrow(/credential location/);
  });

  it('lists the system keychains', () => {
    expect(getRefusedAttachmentPaths().map((g) => g.path)).toEqual(expect.arrayContaining(['/Library/Keychains', '/System/Library/Keychains']));
  });

  it('still attaches ordinary project files, including near-miss names', () => {
    const names = [
      'deck.pdf', 'logo.png', 'rows.csv', 'environment.md', 'env-setup.pdf', 'key-findings.pdf', 'monkey.png',
      'id_rsa.pub', 'package.json', 'docker/config.json', 'ssh/readme.txt', '.env/report.pdf',
    ];
    const loaded = loadGmailAttachments(names.map((n) => put(`project/${n}`)));
    expect(loaded).toHaveLength(names.length);
  });

  it('refuses everything the credential guard lists', () => {
    const refused = getRefusedAttachmentPaths();
    let checked = 0;
    for (const g of refused) {
      if (!g.path.startsWith(crewlyHome + path.sep)) continue;
      const file = g.isDirectory ? path.join(g.path, 'inside') : g.path;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
      expect(() => loadGmailAttachments([file])).toThrow(/credential location/);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(15);
  });

  it('refuses the legacy home when CREWLY_HOME points elsewhere', () => {
    process.env.CREWLY_HOME = path.join(root, 'other-home');
    expect(() => loadGmailAttachments([put('.crewly/secrets/k')])).toThrow(/credential location/);
    expect(() => loadGmailAttachments([put('other-home/config.env')])).toThrow(/credential location/);
  });

  it('refuses a symlink that points into a guarded directory', () => {
    const secret = put('.crewly/secrets/key.txt');
    const link = path.join(root, 'notes.txt');
    fs.symlinkSync(secret, link);
    expect(() => loadGmailAttachments([link])).toThrow(/credential location/);
  });

  it('refuses a path through a symlinked directory into a guarded one', () => {
    put('.crewly/secrets/key.txt');
    fs.symlinkSync(path.join(crewlyHome, 'secrets'), path.join(root, 'innocent'));
    expect(() => loadGmailAttachments([path.join(root, 'innocent', 'key.txt')])).toThrow(/credential location/);
  });

  it('refuses a guarded path spelled with .. or in another case', () => {
    put('.crewly/secrets/key.txt');
    put('docs/a.txt');
    expect(() => loadGmailAttachments([`${root}/docs/../.crewly/secrets/key.txt`])).toThrow(/credential location/);
    expect(() => loadGmailAttachments([path.join(crewlyHome, 'SECRETS', 'key.txt')])).toThrow(/credential location/);
  });

  it('refuses a second hard link to a guarded file', () => {
    const secret = put('.crewly/secrets/key.txt');
    const link = path.join(root, 'copy.txt');
    fs.linkSync(secret, link);
    expect(() => loadGmailAttachments([link])).toThrow(/more than one hard link/);
  });

  it('refuses a missing file, and one bad path refuses the whole list', () => {
    const good = put('docs/a.pdf');
    expect(() => loadGmailAttachments([good, path.join(root, 'nope.pdf')])).toThrow(`Attachment not found: ${path.join(root, 'nope.pdf')}`);
  });

  it('refuses a directory', () => {
    fs.mkdirSync(path.join(root, 'folder'));
    expect(() => loadGmailAttachments([path.join(root, 'folder')])).toThrow(/not a regular file/);
  });

  it('refuses a named pipe without hanging', () => {
    const fifo = path.join(root, 'pipe');
    execFileSync('mkfifo', [fifo]);
    expect(() => loadGmailAttachments([fifo])).toThrow(/not a regular file/);
  });

  it('refuses a relative path and a name with a line break', () => {
    expect(() => loadGmailAttachments(['docs/a.pdf'])).toThrow(/must be absolute/);
    expect(() => loadGmailAttachments([put('docs/a\r\nBcc: x@y.z.txt')])).toThrow(/control characters/);
  });

  it('refuses a total over the limit, counted across files', () => {
    const files = [put('a.bin', '123456'), put('b.bin', '123456')];
    expect(() => loadGmailAttachments(files, { maxTotalBytes: 11 })).toThrow(/total limit/);
    expect(loadGmailAttachments(files, { maxTotalBytes: 12 })).toHaveLength(2);
  });

  it('caps the total at 25 MB by default', () => {
    const big = put('big.bin', '');
    fs.truncateSync(big, 25 * 1024 * 1024 + 1);
    expect(() => loadGmailAttachments([big])).toThrow(/over the 25 MB total limit/);
  });

  it('reports every refusal as a 400 validation error', () => {
    expect(() => loadGmailAttachments([path.join(root, 'nope')])).toThrow(expect.objectContaining({ status: 400, code: 'validation' }));
  });
});

describe('attachmentMimeType', () => {
  it('goes by the extension without case', () => {
    expect(attachmentMimeType('a.DOCX')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(attachmentMimeType('noext')).toBe('application/octet-stream');
  });
});
