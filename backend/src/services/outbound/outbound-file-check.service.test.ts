import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { outboundCheckReason, parseOutboundFileCheck, runOutboundFileChecks } from './outbound-file-check.service.js';

describe('outbound file checks', () => {
	let tmp: string;
	let dir: string;
	let work: string;
	let film: string;

	const register = (name: string, body: Record<string, unknown>): void => {
		fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(body));
	};
	const failing = jest.fn(async () => ({ code: 1, stdout: JSON.stringify({ ok: false, why: 'no score yet' }) }));

	beforeEach(() => {
		tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'outbound-check-')));
		dir = path.join(tmp, 'checks');
		work = path.join(tmp, 'work');
		fs.mkdirSync(dir);
		fs.mkdirSync(path.join(work, 'order-1'), { recursive: true });
		film = path.join(work, 'order-1', 'final.mp4');
		fs.writeFileSync(film, 'x');
		failing.mockClear();
	});

	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('lets every file through when nothing is registered', async () => {
		expect(await runOutboundFileChecks(film, { dir: path.join(tmp, 'none'), run: failing })).toEqual({ ok: true, warnings: [] });
		expect(failing).not.toHaveBeenCalled();
	});

	it('runs the check with the file as its last argument, and a pass says nothing', async () => {
		register('films', { paths: [work], command: ['/bin/check', 'check'], mode: 'refuse' });
		const run = jest.fn(async () => ({ code: 0, stdout: '{}' }));
		expect(await runOutboundFileChecks(film, { dir, run })).toEqual({ ok: true, warnings: [] });
		expect(run).toHaveBeenCalledWith(['/bin/check', 'check'], film);
	});

	it('warns by default and sends the file', async () => {
		register('films', { paths: [work], command: ['/bin/check'] });
		const verdict = await runOutboundFileChecks(film, { dir, run: failing });
		expect(verdict.ok).toBe(true);
		expect(verdict.warnings).toEqual(['The check "films" says this file is not ready: no score yet']);
	});

	it('refuses when the check is set to refuse, with the reason it gave', async () => {
		register('films', { paths: [work], command: ['/bin/check'], mode: 'refuse' });
		const verdict = await runOutboundFileChecks(film, { dir, run: failing });
		expect(verdict).toMatchObject({ ok: false, check: 'films' });
		expect(verdict.ok === false && verdict.refusal).toContain('no score yet');
	});

	it('only warns before the day a refusing check starts, and refuses from that day', async () => {
		register('films', { paths: [work], command: ['/bin/check'], mode: 'refuse', refuseFrom: '2027-01-05T00:00:00Z' });
		const before = await runOutboundFileChecks(film, { dir, run: failing, now: () => Date.parse('2027-01-04T23:00:00Z') });
		expect(before.ok).toBe(true);
		expect(before.warnings).toHaveLength(1);
		const after = await runOutboundFileChecks(film, { dir, run: failing, now: () => Date.parse('2027-01-05T00:00:00Z') });
		expect(after.ok).toBe(false);
	});

	it('leaves files outside the folders, and files of other kinds, alone', async () => {
		register('films', { paths: [work], extensions: ['.MP4', 'mov'], command: ['/bin/check'], mode: 'refuse' });
		const elsewhere = path.join(tmp, 'elsewhere.mp4');
		const notes = path.join(work, 'order-1', 'notes.txt');
		const sibling = path.join(tmp, 'work-old.mp4');
		for (const f of [elsewhere, notes, sibling]) fs.writeFileSync(f, 'x');
		for (const f of [elsewhere, notes, sibling]) expect((await runOutboundFileChecks(f, { dir, run: failing })).ok).toBe(true);
		expect(failing).not.toHaveBeenCalled();
		expect((await runOutboundFileChecks(film, { dir, run: failing })).ok).toBe(false);
	});

	it('still covers a file reached through a link', async () => {
		register('films', { paths: [work], command: ['/bin/check'], mode: 'refuse' });
		const link = path.join(tmp, 'shortcut.mp4');
		fs.symlinkSync(film, link);
		expect((await runOutboundFileChecks(link, { dir, run: failing })).ok).toBe(false);
	});

	it('never stops a file because a check could not be run', async () => {
		register('films', { paths: [work], command: ['/bin/check'], mode: 'refuse' });
		const verdict = await runOutboundFileChecks(film, { dir, run: async () => ({ code: null, stdout: '' }) });
		expect(verdict.ok).toBe(true);
		expect(verdict.warnings[0]).toContain('could not be run');
		const thrown = await runOutboundFileChecks(film, { dir, run: async () => { throw new Error('boom'); } });
		expect(thrown.ok).toBe(true);
	});

	it('skips a registration that is malformed', async () => {
		fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
		register('empty', { paths: [], command: ['/bin/check'], mode: 'refuse' });
		expect(await runOutboundFileChecks(film, { dir, run: failing })).toEqual({ ok: true, warnings: [] });
		expect(parseOutboundFileCheck('x', { paths: ['/a'] })).toBeNull();
	});

	it('reads the reason from JSON, or from plain output', () => {
		expect(outboundCheckReason('{"reason":"draft"}')).toBe('draft');
		expect(outboundCheckReason('not scored\n')).toBe('not scored');
		expect(outboundCheckReason('{"ok":false}')).toBe('{"ok":false}');
		expect(outboundCheckReason('')).toBe('the check gave no reason');
	});
});
