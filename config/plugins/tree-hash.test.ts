import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { isTreeHashExcluded, listTreeFiles, treeHash, treeHashFromEntries } from './tree-hash.js';

describe('treeHash', () => {
	let tmp: string;
	let repo: string;

	beforeEach(() => {
		tmp = mkdtempSync(path.join(os.tmpdir(), 'tree-hash-'));
		repo = path.join(tmp, 'repo');
		mkdirSync(path.join(repo, 'ui'), { recursive: true });
		writeFileSync(path.join(repo, 'plugin.json'), '{"id":"x"}');
		writeFileSync(path.join(repo, 'README.md'), 'hello');
		writeFileSync(path.join(repo, 'ui', 'index.html'), '<html></html>');
	});

	afterEach(() => {
		rmSync(tmp, { recursive: true, force: true });
	});

	it('hashes a repo folder and its installed copy identically', () => {
		const installed = path.join(tmp, 'installed');
		cpSync(repo, installed, { recursive: true });
		// An installed copy has other timestamps, a Finder file and no .gitignore.
		utimesSync(path.join(installed, 'README.md'), new Date(2001, 1, 1), new Date(2001, 1, 1));
		writeFileSync(path.join(installed, '.DS_Store'), 'junk');
		const a = treeHash(repo);
		const b = treeHash(installed);
		expect(a.checksum).toBe(b.checksum);
		expect(a.files).toEqual(['README.md', 'plugin.json', 'ui/index.html']);
		expect(a.files.length).toBe(3);
		expect(a.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	it('changes when one byte changes', () => {
		const before = treeHash(repo).checksum;
		writeFileSync(path.join(repo, 'README.md'), 'hellp');
		expect(treeHash(repo).checksum).not.toBe(before);
	});

	it('changes when a file is renamed', () => {
		const before = treeHash(repo).checksum;
		cpSync(path.join(repo, 'README.md'), path.join(repo, 'README2.md'));
		rmSync(path.join(repo, 'README.md'));
		expect(treeHash(repo).checksum).not.toBe(before);
	});

	it('changes when a file is added', () => {
		const before = treeHash(repo).checksum;
		writeFileSync(path.join(repo, 'extra.txt'), 'x');
		expect(treeHash(repo).checksum).not.toBe(before);
	});

	it('ignores files on the fixed exclude list', () => {
		const before = treeHash(repo).checksum;
		writeFileSync(path.join(repo, '.DS_Store'), 'junk');
		writeFileSync(path.join(repo, 'ui', 'index.html.swp'), 'junk');
		expect(treeHash(repo).checksum).toBe(before);
	});

	it('sorts files bytewise so the order does not depend on the filesystem', () => {
		writeFileSync(path.join(repo, 'B.txt'), '1');
		writeFileSync(path.join(repo, 'a.txt'), '2');
		expect(listTreeFiles(repo)).toEqual(['B.txt', 'README.md', 'a.txt', 'plugin.json', 'ui/index.html']);
	});

	it('refuses an empty folder instead of returning a hash of nothing', () => {
		const empty = path.join(tmp, 'empty');
		mkdirSync(empty);
		writeFileSync(path.join(empty, '.DS_Store'), 'junk');
		expect(() => treeHash(empty)).toThrow(/no files/);
	});

	it('refuses symlinks', () => {
		symlinkSync(path.join(repo, 'README.md'), path.join(repo, 'link.md'));
		expect(() => treeHash(repo)).toThrow(/symlink/);
	});

	it('reports total size', () => {
		expect(treeHash(repo).sizeBytes).toBe('{"id":"x"}'.length + 'hello'.length + '<html></html>'.length);
	});

	it('isTreeHashExcluded matches names and suffixes only', () => {
		expect(isTreeHashExcluded('.DS_Store')).toBe(true);
		expect(isTreeHashExcluded('a.swp')).toBe(true);
		expect(isTreeHashExcluded('plugin.json')).toBe(false);
	});
});

describe('treeHashFromEntries', () => {
	it('equals the folder hash of the same files and skips excluded paths', () => {
		const tmp = mkdtempSync(path.join(os.tmpdir(), 'tree-hash-mem-'));
		try {
			mkdirSync(path.join(tmp, 'ui'), { recursive: true });
			writeFileSync(path.join(tmp, 'plugin.json'), '{"id":"x"}');
			writeFileSync(path.join(tmp, 'ui', 'index.html'), '<html></html>');
			const entries = new Map<string, Buffer>([
				['plugin.json', Buffer.from('{"id":"x"}')],
				['ui/index.html', Buffer.from('<html></html>')],
				['.DS_Store', Buffer.from('junk')],
			]);
			expect(treeHashFromEntries(entries).checksum).toBe(treeHash(tmp).checksum);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it('throws on zero files and changes when one byte changes', () => {
		expect(() => treeHashFromEntries(new Map())).toThrow();
		const a = treeHashFromEntries(new Map([['a.txt', Buffer.from('1')]]));
		const b = treeHashFromEntries(new Map([['a.txt', Buffer.from('2')]]));
		expect(a.checksum).not.toBe(b.checksum);
	});
});
