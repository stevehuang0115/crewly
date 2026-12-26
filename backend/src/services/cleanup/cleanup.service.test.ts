import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CleanupService, findBuildCaches, historyTotals, parseDockerSize } from './cleanup.service.js';
import { expandPath, normaliseRules, unsafeTargetReason } from './cleanup-rules.js';
import { listTrash, purgeTrash } from './cleanup-trash.js';

const DAY = 86_400_000;
const GB = 1024 ** 3;

describe('cleanup', () => {
	let root: string;
	let crewlyHome: string;
	let home: string;
	let now: number;

	const mkdirs = (p: string, file = 'f.bin'): string => {
		fs.mkdirSync(p, { recursive: true });
		fs.writeFileSync(path.join(p, file), 'x');
		return p;
	};
	const age = (p: string, days: number): void => {
		const t = new Date(now - days * DAY);
		for (const name of fs.readdirSync(p)) fs.utimesSync(path.join(p, name), t, t);
		fs.utimesSync(p, t, t);
	};
	const service = (extra: Record<string, unknown> = {}): CleanupService =>
		new CleanupService({
			crewlyHome,
			home,
			now: () => now,
			sizeOf: async () => 2 * GB,
			projectRoots: async () => [],
			docker: null,
			...extra,
		});

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-')));
		home = path.join(root, 'home');
		crewlyHome = path.join(home, '.crewly');
		fs.mkdirSync(crewlyHome, { recursive: true });
		now = Date.parse('2026-12-26T12:00:00Z');
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	describe('what may be named for cleaning', () => {
		it('refuses shallow paths, the home folder, the owner folders, Crewly home and system paths', () => {
			const ctx = { home: '/Users/sam', crewlyHome: '/Users/sam/.crewly' };
			expect(unsafeTargetReason('/Users', ctx)).toBe('too_shallow');
			expect(unsafeTargetReason('/Users/sam', ctx)).toBe('too_shallow');
			expect(unsafeTargetReason('/Users/sam/Downloads', ctx)).toBe('owner_folder');
			expect(unsafeTargetReason('/Users/sam/.crewly/logs', ctx)).toBe('crewly_home');
			expect(unsafeTargetReason('/usr/local/lib', ctx)).toBe('system_path');
			expect(unsafeTargetReason('relative/x', ctx)).toBe('not_absolute');
			expect(unsafeTargetReason('/Users/sam/work/video/frames', ctx)).toBeNull();
			expect(unsafeTargetReason('/Users/sam/Downloads/old-renders', ctx)).toBeNull();
		});

		it('expands ~ and drops a trailing slash; rules ignore junk', () => {
			expect(expandPath('~/a/b/', '/Users/sam')).toBe('/Users/sam/a/b');
			expect(expandPath('a/b', '/Users/sam')).toBeNull();
			const rules = normaliseRules({ autoClean: { intermediate: 'yes', 'build-cache': true }, trashDays: 500, intermediates: [{ path: 'x' }, { path: '/a/b/c', afterDays: 0 }], protect: ['~/keep', 7] }, '/Users/sam');
			expect(rules.autoClean).toEqual({ intermediate: false, 'build-cache': true, 'docker-images': false });
			expect(rules.trashDays).toBe(90);
			expect(rules.intermediates).toHaveLength(1);
			expect(rules.intermediates[0].afterDays).toBe(1);
			expect(rules.protect).toEqual(['/Users/sam/keep']);
		});
	});

	describe('a folder a team declared as intermediate work', () => {
		it('is offered only after its days are up, then cleaned into the trash and can be put back', async () => {
			const frames = mkdirs(path.join(home, 'work', 'video', 'frames'));
			const svc = service();
			const declared = await svc.declareIntermediate({ path: frames, afterDays: 30, label: 'October video frames', declaredBy: 'crewly_flo_pia' });
			expect(declared.ok).toBe(true);

			age(frames, 10);
			expect(await svc.suggestions(true)).toEqual([]);

			age(frames, 45);
			const [s] = await svc.suggestions(true);
			expect(s).toMatchObject({ kind: 'intermediate', label: 'October video frames', paths: [frames], bytes: 2 * GB, idleDays: 45, restorable: true, auto: false });

			const cleaned = await svc.clean([s.id, 'nope']);
			expect(cleaned.unknown).toEqual(['nope']);
			expect(cleaned.freedBytes).toBe(2 * GB);
			expect(fs.existsSync(frames)).toBe(false);
			const trash = await listTrash(crewlyHome);
			expect(trash).toHaveLength(1);
			expect(trash[0].expiresAt).toBe(new Date(now + 7 * DAY).toISOString());

			const back = await svc.restore(trash[0].id);
			expect(back?.restored).toEqual([frames]);
			expect(fs.existsSync(path.join(frames, 'f.bin'))).toBe(true);
			expect(await listTrash(crewlyHome)).toEqual([]);

			const history = await svc.history();
			expect(history).toEqual([expect.objectContaining({ by: 'owner', freed: { intermediate: 2 * GB }, label: 'October video frames' })]);
		});

		it('cannot be a repository, a protected path, a file, or an owner folder', async () => {
			const svc = service();
			const repo = mkdirs(path.join(home, 'work', 'repo'));
			fs.mkdirSync(path.join(repo, '.git'));
			expect(await svc.declareIntermediate({ path: repo, declaredBy: 'a' })).toEqual({ ok: false, error: 'is_a_repository' });
			expect(await svc.declareIntermediate({ path: path.join(home, 'Documents'), declaredBy: 'a' })).toEqual({ ok: false, error: 'owner_folder' });
			expect(await svc.declareIntermediate({ path: path.join(home, 'work', 'missing'), declaredBy: 'a' })).toEqual({ ok: false, error: 'not_a_folder' });
			const keep = mkdirs(path.join(home, 'work', 'final', 'cuts'));
			await svc.setRules({ protect: [path.join(home, 'work', 'final')] });
			expect(await svc.declareIntermediate({ path: keep, declaredBy: 'a' })).toEqual({ ok: false, error: 'protected' });
		});

		it('a protected path stops an earlier declaration from being offered', async () => {
			const frames = mkdirs(path.join(home, 'work', 'video', 'frames'));
			const svc = service();
			await svc.declareIntermediate({ path: frames, afterDays: 1, declaredBy: 'a' });
			age(frames, 5);
			expect(await svc.suggestions(true)).toHaveLength(1);
			await svc.setRules({ protect: [path.join(home, 'work', 'video')] });
			expect(await svc.suggestions(true)).toEqual([]);
		});
	});

	describe('build caches of a project', () => {
		it('finds only real caches, groups them per project, and leaves fresh ones', async () => {
			const project = path.join(home, 'projects', 'shop');
			const a = mkdirs(path.join(project, '.next', 'cache'));
			const b = mkdirs(path.join(project, 'apps', 'web', 'node_modules', '.cache'));
			const fresh = mkdirs(path.join(project, 'apps', 'api', '.turbo'));
			mkdirs(path.join(project, 'dist'));
			mkdirs(path.join(project, 'node_modules', 'left-pad'));
			expect((await findBuildCaches(project)).sort()).toEqual([a, b, fresh].sort());

			age(a, 40);
			age(b, 30);
			age(fresh, 2);
			const svc = service({ projectRoots: async () => [project], sizeOf: async () => 300 * 1024 ** 2 });
			const [s] = await svc.suggestions(true);
			expect(s).toMatchObject({ kind: 'build-cache', label: 'shop', where: project, idleDays: 30, bytes: 600 * 1024 ** 2 });
			expect(s.paths.sort()).toEqual([a, b].sort());

			await svc.clean([s.id]);
			expect(fs.existsSync(a)).toBe(false);
			expect(fs.existsSync(fresh)).toBe(true);
			expect(fs.existsSync(path.join(project, 'dist'))).toBe(true);
		});
	});

	describe('older image tags', () => {
		it('offers the tags behind the newest of each registry repository and removes only those', async () => {
			const listing = ['reg.example.dev/web 1.0.3 1.2GB', 'reg.example.dev/web 1.0.2 1.2GB', 'reg.example.dev/web 1.0.1 1.1GB', 'node 20 400MB'].join('\n');
			const calls: string[][] = [];
			const docker = async (args: string[]): Promise<string> => {
				calls.push(args);
				if (args[0] === 'images') return listing;
				if (args[1] === 'reg.example.dev/web:1.0.1') throw new Error('in use');
				return '';
			};
			const svc = service({ docker });
			const [s] = await svc.suggestions(true);
			expect(s).toMatchObject({ kind: 'docker-images', images: ['reg.example.dev/web:1.0.2', 'reg.example.dev/web:1.0.1'], bytes: 2.3e9, restorable: false });
			const cleaned = await svc.clean([s.id]);
			expect(calls.filter((c) => c[0] === 'rmi').map((c) => c[1])).toEqual(['reg.example.dev/web:1.0.2', 'reg.example.dev/web:1.0.1']);
			expect(cleaned.freedBytes).toBe(1.2e9);
			expect(cleaned.failed).toEqual([{ path: 'reg.example.dev/web:1.0.1', error: 'in use or already gone' }]);
		});

		it('reads docker sizes', () => {
			expect(parseDockerSize('1.5GB')).toBe(1.5e9);
			expect(parseDockerSize('340MB')).toBe(340e6);
			expect(parseDockerSize('12kB')).toBe(12e3);
			expect(parseDockerSize('?')).toBe(0);
		});
	});

	describe('after a janitor pass', () => {
		it('records what was freed, empties expired trash, and cleans the kinds set to "without asking"', async () => {
			const frames = mkdirs(path.join(home, 'work', 'video', 'frames'));
			const other = mkdirs(path.join(home, 'work', 'video', 'audio-tmp'));
			const svc = service();
			await svc.declareIntermediate({ path: frames, afterDays: 1, declaredBy: 'a' });
			age(frames, 5);

			await svc.afterPass({ freed: { worktrees: 3 * GB, stripped: 0, tmp: 5 }, lowDisk: false });
			expect(fs.existsSync(frames)).toBe(true);
			expect(await svc.history()).toEqual([expect.objectContaining({ by: 'auto', freed: { worktrees: 3 * GB, tmp: 5 } })]);

			await svc.setRules({ autoClean: { intermediate: true } as never });
			await svc.afterPass({ freed: {}, lowDisk: false });
			expect(fs.existsSync(frames)).toBe(false);
			expect(await listTrash(crewlyHome)).toHaveLength(1);

			now += 8 * DAY;
			await svc.afterPass({ freed: {}, lowDisk: false });
			expect(await listTrash(crewlyHome)).toEqual([]);

			await svc.declareIntermediate({ path: other, afterDays: 1, declaredBy: 'a' });
			age(other, 3);
			await svc.afterPass({ freed: {}, lowDisk: false });
			expect(await listTrash(crewlyHome)).toHaveLength(1);
			await svc.afterPass({ freed: {}, lowDisk: true });
			expect(await listTrash(crewlyHome)).toEqual([]);
		});

		it('the overview adds up the week', async () => {
			const svc = service({ disk: async () => ({ freeBytes: 15 * GB, totalBytes: 228 * GB, level: 'low' }) });
			await svc.record({ by: 'auto', freed: { worktrees: 4 * GB }, at: new Date(now - 2 * DAY).toISOString() });
			await svc.record({ by: 'auto', freed: { worktrees: 1 * GB }, at: new Date(now - 20 * DAY).toISOString() });
			await svc.record({ by: 'owner', freed: { intermediate: 2 * GB }, at: new Date(now - DAY).toISOString() });
			const o = await svc.overview();
			expect(o.disk.level).toBe('low');
			expect(o.auto).toEqual({ weekBytes: 4 * GB, byKind: { worktrees: 4 * GB } });
			expect(o.ownerWeekBytes).toBe(2 * GB);
			expect(o.suggestions).toEqual([]);
			expect(historyTotals(await svc.history(), 0).bytes).toBe(7 * GB);
		});
	});

	it('keepDays 0 deletes for good and purge leaves entries that are not due', async () => {
		const frames = mkdirs(path.join(home, 'work', 'video', 'frames'));
		const svc = service();
		await svc.declareIntermediate({ path: frames, afterDays: 1, declaredBy: 'a' });
		age(frames, 5);
		await svc.setRules({ trashDays: 0 });
		const [s] = await svc.suggestions(true);
		const cleaned = await svc.clean([s.id]);
		expect(cleaned.trash).toEqual([]);
		expect(cleaned.freedBytes).toBe(2 * GB);
		expect(fs.existsSync(frames)).toBe(false);
		expect(await purgeTrash(crewlyHome, { now })).toEqual({ bytes: 0, entries: 0 });
	});
});
