import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { listMessageFiles } from '../chat-v2/message-file-open.js';
import { lineSafeName, OwnerFilesError, parseOwnerFiles, splitOwnerFiles, withOwnerFiles } from './owner-message-files.js';

const A = `hf_${'a'.repeat(22)}`;
const B = `hf_${'b'.repeat(22)}`;

describe('owner message files', () => {
  let root: string;
  beforeEach(() => (root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-files-'))));
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /** A hand-off service that has these files (id → name). */
  const having = (names: Record<string, string>) => ({
    downloadToInbox: jest.fn(async (id: string) => {
      if (!names[id]) throw new Error('gone');
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      const at = path.join(dir, names[id]);
      fs.writeFileSync(at, 'x'.repeat(2048));
      return { path: at, fileName: names[id], sizeBytes: 2048 };
    }),
  });

  it('reads the ids, without repeats, and refuses anything else', () => {
    expect(parseOwnerFiles(undefined)).toEqual([]);
    expect(parseOwnerFiles([A, A, B])).toEqual([A, B]);
    for (const bad of ['x', ['../../etc/passwd'], [1], Array(11).fill(A)]) expect(() => parseOwnerFiles(bad)).toThrow(OwnerFilesError);
  });

  it('writes a line per file that the file opener reads back by name', async () => {
    const text = await withOwnerFiles(' see these ', [A, B], root, having({ [A]: 'shot [1].png', [B]: 'Q4 (final).pdf' }));
    expect(text.split('\n')[0]).toBe('see these');
    const found = listMessageFiles({ content: text, metadata: null, attachments: [] } as never);
    expect(found.map((f) => [f.name, f.mimeType])).toEqual(expect.arrayContaining([['shot (1).png', 'image/png'], ['Q4 (final).pdf', 'application/pdf']]));
    for (const f of found) expect(fs.existsSync(f.path)).toBe(true);
  });

  it('files alone make a message', async () => {
    expect(await withOwnerFiles('', [A], root, having({ [A]: 'a.png' }))).toBe(`[Slack Image: ${path.join(root, A, 'a.png')}, image/png]`);
  });

  it('refuses the whole message when one file does not come', async () => {
    await expect(withOwnerFiles('hi', [A, B], root, having({ [A]: 'a.png' }))).rejects.toMatchObject({ status: 502, code: 'owner_files_not_received' });
  });

  it('gives a name without an extension one', () => {
    expect(lineSafeName('Makefile')).toBe('Makefile.bin');
    expect(lineSafeName('a\nb.txt')).toBe('a b.txt');
  });

  it('splits its own lines and hints from the words, and leaves other lines alone', async () => {
    const text = await withOwnerFiles('two\nlines', [A, B], root, having({ [A]: 'note.m4a', [B]: 'b.png' }));
    expect(splitOwnerFiles(text, root)).toMatchObject({ text: 'two\nlines', files: [{ name: 'note.m4a' }, { name: 'b.png' }] });
    const typed = 'look [Slack Image: x]\n[Slack Image: /etc/secret.png, image/png]';
    expect(splitOwnerFiles(typed, root)).toEqual({ text: typed, files: [] });
    const escape = `[Slack Image: ${root}/../secret.png, image/png]`;
    expect(splitOwnerFiles(escape, root)).toEqual({ text: escape, files: [] });
  });
});
