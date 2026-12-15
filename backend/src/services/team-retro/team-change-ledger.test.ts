import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { TEAM_CHANGE_CONSTANTS as C } from '../../constants.js';
import { openChanges, parseLedger, readTeamChanges, teamChangeLines, unrecordedFiles, type TeamChange } from './team-change-ledger.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-14T12:00:00Z');
const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

function change(over: Partial<TeamChange>): TeamChange {
	return { id: 'c-1', at: new Date(NOW - DAY).toISOString(), kind: 'norm', target: 'handoff', path: 'norms/handoff.md', action: 'created', by: 'lead', reason: 'two send-backs', watch: 'send-backs: 2, expect 0', afterHash: 'h1', ...over };
}

describe('parseLedger', () => {
	it('reads changes and skips lines that are not one', () => {
		const text = [JSON.stringify(change({})), 'not json', '', JSON.stringify({ id: 'x' }), JSON.stringify(change({ id: 'c-2', at: 'never' }))].join('\n');
		expect(parseLedger(text).map((c) => c.id)).toEqual(['c-1']);
	});
});

describe('openChanges', () => {
	it('lists a change until it is kept or reverted, and marks it due after a week', () => {
		const changes = [
			change({ id: 'old', at: new Date(NOW - 8 * DAY).toISOString() }),
			change({ id: 'new', at: new Date(NOW - 2 * DAY).toISOString() }),
			change({ id: 'kept-one', at: new Date(NOW - 9 * DAY).toISOString() }),
			change({ id: 'v1', action: 'kept', refersTo: 'kept-one' }),
			change({ id: 'gone', at: new Date(NOW - 9 * DAY).toISOString() }),
			change({ id: 'v2', action: 'reverted', refersTo: 'gone' }),
		];
		const open = openChanges(changes, NOW);
		expect(open.map((o) => [o.change.id, o.due])).toEqual([['old', true], ['new', false]]);
		expect(open[0].ageDays).toBe(8);
	});

	it('lists a retirement too: it is a change that can be taken back', () => {
		expect(openChanges([change({ action: 'retired', afterHash: '' })], NOW)).toHaveLength(1);
	});
});

describe('unrecordedFiles', () => {
	it('flags a file that differs from its last record', () => {
		const files = [{ path: 'norms/handoff.md', hash: 'edited', modifiedAt: NOW - 30 * DAY }];
		expect(unrecordedFiles(files, [change({})], NOW)).toHaveLength(1);
		expect(unrecordedFiles([{ ...files[0], hash: 'h1' }], [change({})], NOW)).toHaveLength(0);
	});

	it('uses the last record of a file, not an earlier one', () => {
		const changes = [change({ afterHash: 'h1' }), change({ id: 'c-2', action: 'updated', afterHash: 'h2' })];
		expect(unrecordedFiles([{ path: 'norms/handoff.md', hash: 'h2', modifiedAt: NOW }], changes, NOW)).toHaveLength(0);
	});

	it('flags a file with no record only when it changed lately', () => {
		const recent = { path: 'sops/new.md', hash: 'a', modifiedAt: NOW - DAY };
		const old = { path: 'sops/old.md', hash: 'b', modifiedAt: NOW - (C.UNRECORDED_WINDOW_DAYS + 1) * DAY };
		expect(unrecordedFiles([recent, old], [], NOW).map((f) => f.path)).toEqual(['sops/new.md']);
	});
});

describe('teamChangeLines', () => {
	const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

	it('says none, and that the norm count is fine, for a quiet team', () => {
		const text = teamChangeLines({ open: [], unrecorded: [], normCount: 2 }, 20, dateOf).join('\n');
		expect(text).toContain('no verdict yet\n\nNone.');
		expect(text).toContain(`Norms: 2 of ${C.NORM_LIMIT}`);
		expect(text).toContain('Fine.');
	});

	it('shows each open change with its reason and watch, and marks the due ones', () => {
		const open = openChanges([change({ id: 'old', at: new Date(NOW - 8 * DAY).toISOString() }), change({ id: 'new' })], NOW);
		const text = teamChangeLines({ open, unrecorded: [{ path: 'sops/x.md', hash: 'a', modifiedAt: NOW }], normCount: C.NORM_LIMIT }, 20, dateOf).join('\n');
		expect(text).toContain('2 change(s), 1 due for a verdict');
		expect(text).toContain('- DUE old: created norm "handoff"');
		expect(text).toContain('- new: created norm "handoff"');
		expect(text).toContain('Why: two send-backs');
		expect(text).toContain('Watch: send-backs: 2, expect 0');
		expect(text).toContain('- sops/x.md (changed 2026-12-14)');
		expect(text).toContain('At the limit');
	});
});

describe('readTeamChanges', () => {
	let home: string;
	beforeEach(() => {
		home = mkdtempSync(path.join(tmpdir(), 'crewly-team-changes-'));
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	it('is empty for a team with no ledger and no files', async () => {
		expect(await readTeamChanges(home, NOW)).toEqual({ open: [], unrecorded: [], normCount: 0 });
	});

	it('reads the ledger and compares it with the files on disk', async () => {
		mkdirSync(path.join(home, 'norms'), { recursive: true });
		mkdirSync(path.join(home, 'sops', 'common'), { recursive: true });
		mkdirSync(path.join(home, C.DIR), { recursive: true });
		writeFileSync(path.join(home, 'norms', 'handoff.md'), 'as recorded');
		writeFileSync(path.join(home, 'sops', 'common', 'release.md'), 'edited by hand');
		writeFileSync(path.join(home, C.DIR, C.LEDGER_FILE), [
			JSON.stringify(change({ afterHash: sha('as recorded') })),
			JSON.stringify(change({ id: 'c-2', kind: 'sop', target: 'common/release', path: 'sops/common/release.md', afterHash: sha('as the tool wrote it') })),
		].join('\n') + '\n');
		const got = await readTeamChanges(home, Date.now());
		expect(got.normCount).toBe(1);
		expect(got.open.map((o) => o.change.id)).toEqual(['c-1', 'c-2']);
		expect(got.unrecorded.map((f) => f.path)).toEqual(['sops/common/release.md']);
	});
});
