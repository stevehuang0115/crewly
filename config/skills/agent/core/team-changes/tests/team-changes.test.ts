import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * The team change ledger, through the real scripts against a throwaway home:
 * `update-team-norm` and `update-sop` record each change and keep the version
 * they replaced; `team-changes` lists, keeps, reverts and retires.
 */

const CORE = join(__dirname, '..', '..');
const TEAM = 'team-0001';
const WHY = { reason: 'Two tasks were sent back on 12/10 with no reason.', watch: 'send-backs with no reason: 2, expect 0' };

/** A tool's JSON answer, or one ledger line. */
interface Out {
	success?: boolean;
	error: string;
	changeId: string;
	action: string;
	path: string;
	backup: string;
	afterHash: string;
	changes: Array<{ target: string; verdict: string }>;
}

let home: string;
const teamHome = (): string => join(home, '.crewly', 'teams', TEAM);

/** Run a skill; returns its JSON, or the JSON error it printed. */
function run(skill: string, payload: Record<string, unknown>, env: Record<string, string> = {}): Out {
	try {
		const out = execFileSync('bash', [join(CORE, skill, 'execute.sh'), JSON.stringify({ teamId: TEAM, ...payload })], {
			encoding: 'utf-8',
			env: { ...process.env, HOME: home, CREWLY_SESSION_NAME: 'lead-session', ...env },
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return JSON.parse(out);
	} catch (err) {
		const text = String((err as { stderr: string }).stderr);
		return JSON.parse(text.slice(text.lastIndexOf('{\n')));
	}
}

const ledger = (): Array<Out> =>
	readFileSync(join(teamHome(), 'changes', 'ledger.jsonl'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
const norm = (id: string): string => readFileSync(join(teamHome(), 'norms', `${id}.md`), 'utf-8');

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), 'crewly-team-changes-'));
	mkdirSync(teamHome(), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('update-team-norm / update-sop', () => {
	it('refuse a change with no reason or no watch, and write nothing', () => {
		const got = run('update-team-norm', { normId: 'handoff', title: 'Handoff', content: 'v1', reason: WHY.reason });
		expect(got.error).toContain('reason and watch are required');
		expect(existsSync(join(teamHome(), 'norms', 'handoff.md'))).toBe(false);
		expect(run('update-sop', { sopId: 'release', title: 'Release', content: 'x' }).error).toContain('reason and watch are required');
	});

	it('record a change with who, why and what to watch', () => {
		const got = run('update-team-norm', { normId: 'handoff', title: 'Handoff', content: 'v1', ...WHY });
		expect(got).toMatchObject({ success: true, action: 'created' });
		const [entry] = ledger();
		expect(entry).toMatchObject({ id: got.changeId, kind: 'norm', target: 'handoff', path: 'norms/handoff.md', action: 'created', by: 'lead-session', ...WHY, beforeHash: '' });
		expect(entry.afterHash).toMatch(/^[0-9a-f]{64}$/);
		expect(entry.backup).toBeUndefined();
	});

	it('keep the version an update replaced', () => {
		run('update-team-norm', { normId: 'handoff', title: 'Handoff', content: 'v1', ...WHY });
		const second = run('update-team-norm', { normId: 'handoff', content: 'v2', ...WHY });
		const entry = ledger()[1];
		expect(entry).toMatchObject({ action: 'updated', backup: `changes/versions/${second.changeId}.md` });
		expect(readFileSync(join(teamHome(), entry.backup), 'utf-8')).toContain('v1');
		expect(norm('handoff')).toContain('v2');
	});

	it('record an SOP in a category under its path', () => {
		const got = run('update-sop', { sopId: 'release', category: 'common', title: 'Release', content: 'steps', ...WHY });
		expect(got.success).toBe(true);
		expect(ledger()[0]).toMatchObject({ kind: 'sop', target: 'common/release', path: 'sops/common/release.md' });
	});

	it('keep a norm id inside the norms folder', () => {
		run('update-team-norm', { normId: '../../escape', title: 'E', content: 'x', ...WHY });
		expect(existsSync(join(home, '.crewly', 'escape.md'))).toBe(false);
		expect(ledger()[0].path.startsWith('norms/')).toBe(true);
		expect(ledger()[0].path).not.toContain('..');
	});

	it('refuse a new norm past the limit, but still update an existing one', () => {
		run('update-team-norm', { normId: 'a', title: 'A', content: 'x', ...WHY });
		const env = { CREWLY_TEAM_NORM_LIMIT: '1' };
		expect(run('update-team-norm', { normId: 'b', title: 'B', content: 'x', ...WHY }, env).error).toContain('already has 1 norms');
		expect(run('update-team-norm', { normId: 'a', content: 'y', ...WHY }, env).success).toBe(true);
	});
});

describe('team-changes', () => {
	it('lists changes with their verdict', () => {
		const a = run('update-team-norm', { normId: 'a', title: 'A', content: 'x', ...WHY });
		run('team-changes', { action: 'keep', changeId: a.changeId, reason: '2 before, 0 after' });
		run('update-team-norm', { normId: 'b', title: 'B', content: 'x', ...WHY });
		const got = run('team-changes', {});
		expect(got.changes.map((c) => [c.target, c.verdict])).toEqual([['a', 'kept'], ['b', 'none yet']]);
		expect(got.changes[0]).toMatchObject({ ...WHY, ageDays: 0 });
	});

	it('reverts an update to the version before it', () => {
		run('update-team-norm', { normId: 'handoff', title: 'Handoff', content: 'v1', ...WHY });
		const before = norm('handoff');
		const second = run('update-team-norm', { normId: 'handoff', content: 'v2', ...WHY });
		expect(run('team-changes', { action: 'revert', changeId: second.changeId, reason: 'no effect' })).toMatchObject({ success: true, action: 'reverted' });
		expect(norm('handoff')).toBe(before);
		expect(ledger().pop()).toMatchObject({ action: 'reverted', refersTo: second.changeId, reason: 'no effect' });
	});

	it('removes the file when the reverted change created it', () => {
		const first = run('update-team-norm', { normId: 'handoff', title: 'Handoff', content: 'v1', ...WHY });
		run('team-changes', { action: 'revert', changeId: first.changeId, reason: 'not needed' });
		expect(existsSync(join(teamHome(), 'norms', 'handoff.md'))).toBe(false);
	});

	it('refuses to revert past a later change, or a file edited by hand since', () => {
		const first = run('update-team-norm', { normId: 'handoff', title: 'Handoff', content: 'v1', ...WHY });
		const second = run('update-team-norm', { normId: 'handoff', content: 'v2', ...WHY });
		expect(run('team-changes', { action: 'revert', changeId: first.changeId, reason: 'x' }).error).toContain('changed again after');
		writeFileSync(join(teamHome(), 'norms', 'handoff.md'), 'edited by hand');
		expect(run('team-changes', { action: 'revert', changeId: second.changeId, reason: 'x' }).error).toContain('changed again after');
		expect(norm('handoff')).toBe('edited by hand');
	});

	it('refuses a second revert of the same change', () => {
		const first = run('update-team-norm', { normId: 'handoff', title: 'Handoff', content: 'v1', ...WHY });
		run('team-changes', { action: 'revert', changeId: first.changeId, reason: 'x' });
		expect(run('team-changes', { action: 'revert', changeId: first.changeId, reason: 'x' }).error).toContain('already reverted');
	});

	it('retires an SOP, and a revert brings it back', () => {
		run('update-sop', { sopId: 'release', category: 'common', title: 'Release', content: 'steps', ...WHY });
		const file = join(teamHome(), 'sops', 'common', 'release.md');
		const text = readFileSync(file, 'utf-8');
		const gone = run('team-changes', { action: 'retire', kind: 'sop', id: 'common/release', reason: 'merged into deploy' });
		expect(gone).toMatchObject({ success: true, action: 'retired' });
		expect(existsSync(file)).toBe(false);
		run('team-changes', { action: 'revert', changeId: gone.changeId, reason: 'still needed' });
		expect(readFileSync(file, 'utf-8')).toBe(text);
	});

	it('needs a reason for keep, revert and retire, and a known change', () => {
		const first = run('update-team-norm', { normId: 'handoff', title: 'Handoff', content: 'v1', ...WHY });
		for (const action of ['keep', 'revert']) expect(run('team-changes', { action, changeId: first.changeId }).error).toContain('reason is required');
		expect(run('team-changes', { action: 'retire', kind: 'norm', id: 'handoff' }).error).toContain('reason is required');
		expect(run('team-changes', { action: 'revert', changeId: 'c-nope', reason: 'x' }).error).toContain('No change c-nope');
		expect(run('team-changes', { action: 'retire', kind: 'norm', id: '../config', reason: 'x' }).error).toContain('Invalid id');
	});
});
