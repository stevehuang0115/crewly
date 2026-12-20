/**
 * Tests for agents writing skills: the overlap gate, the scaffold, and the
 * check (fields, leftover TODO, syntax, the skill's own tests, the scan).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SKILL_SETUP_CONSTANTS } from '../../constants.js';
import type { SkillCandidate } from './skill-discovery.service.js';
import { overlapScore, SkillAuthoringService, skillIdFromName } from './skill-authoring.service.js';

const A = SKILL_SETUP_CONSTANTS.AUTHORING;
const DESC = 'How the team writes the weekly report and when to use it';
const cand = (id: string, score: number, over: Partial<SkillCandidate> = {}): SkillCandidate =>
	({ id, name: id, description: `${id} description`, tags: [], triggers: [], source: 'installed', official: false, officialReason: '', installed: true, score, ...over }) as SkillCandidate;

describe('skillIdFromName', () => {
	it('makes a kebab-case id, and nothing from a name with no latin letters', () => {
		expect(skillIdFromName('Weekly Report (v2)!')).toBe('weekly-report-v2');
		expect(skillIdFromName('3D Render')).toBe('s-3d-render');
		expect(skillIdFromName('每周汇报')).toBe('');
	});
});

describe('overlapScore', () => {
	const existing = (id: string, description: string, tags: string[] = []) => ({ id, name: id, tags, description });

	it('is 1 when every word of the new name is a word of an existing skill, whatever its ranking score', () => {
		expect(overlapScore({ name: 'Weekly Report', description: 'x' }, existing('weekly-marketing-report', 'Marketing numbers'))).toBe(1);
		expect(overlapScore({ name: 'Voice Transcriber', description: 'Transcribe an audio or voice message into text' }, existing('transcribe-audio', 'Transcribe audio and voice messages to text', ['voice', 'transcriber']))).toBe(1);
	});

	it('is above the threshold when half the name and much of the description are covered', () => {
		const s = overlapScore({ name: 'PDF Maker', description: 'Turn a markdown document into a PDF file to send to someone' }, existing('generate-pdf', 'Turn markdown into a PDF document file'));
		expect(s).toBeGreaterThanOrEqual(A.OVERLAP_MIN_SCORE);
	});

	it('is below the threshold for unrelated skills that share a common word', () => {
		const resize = { name: 'Resize Images', description: 'Resize a folder of images to the sizes the site needs. Use before uploading article images.' };
		expect(overlapScore(resize, existing('xhs-article-to-image', 'Turn an article into a cover image for a post'))).toBeLessThan(A.OVERLAP_MIN_SCORE);
		expect(overlapScore({ name: 'Translate Document', description: 'Translate a document between Chinese and English keeping the formatting' }, existing('generate-pdf', 'Turn a markdown document into a PDF'))).toBeLessThan(A.OVERLAP_MIN_SCORE);
	});
});

describe('SkillAuthoringService', () => {
	let root: string;
	let refreshed: number;

	function svc(existing: SkillCandidate[] = []): SkillAuthoringService {
		return new SkillAuthoringService({
			userRoot: root,
			find: async () => existing,
			refresh: async () => {
				refreshed += 1;
			},
			now: () => Date.parse('2026-12-09T12:00:00Z'),
		});
	}

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-authoring-'));
		refreshed = 0;
	});
	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it('scaffolds an instructions-only skill, records who made it, and makes it visible', async () => {
		const r = await svc().create({ name: 'Weekly Report', description: DESC, tags: ['report'], author: 'ce-lead' });
		expect(r).toEqual({ skillId: 'weekly-report', skillDir: path.join(root, 'weekly-report'), files: ['SKILL.md'], overlapped: [] });
		const md = fs.readFileSync(path.join(r.skillDir, 'SKILL.md'), 'utf-8');
		expect(md).toContain('id: weekly-report');
		expect(md).toContain(`description: ${JSON.stringify(DESC)}`);
		expect(md).toContain(`version: ${A.INITIAL_VERSION}`);
		expect(md).toContain(`category: "${A.DEFAULT_CATEGORY}"`);
		expect(md).toContain('  - "report"');
		expect(fs.existsSync(path.join(r.skillDir, 'execute.sh'))).toBe(false);
		expect(JSON.parse(fs.readFileSync(path.join(r.skillDir, A.RECORD_FILE), 'utf-8'))).toEqual({ createdBy: 'ce-lead', createdAt: '2026-12-09T12:00:00.000Z' });
		expect(refreshed).toBe(1);
	});

	it('refuses a near-copy and lists what already covers it; nothing is written', async () => {
		const existing = [cand('pdf-reader', 6, { skillDir: '/m/pdf-reader', description: 'Read PDF files' }), cand('image-resize', 9, { description: 'Resize images' })];
		await expect(svc(existing).create({ name: 'PDF Reader', description: 'Read text out of PDF files when needed' })).rejects.toMatchObject({
			code: 'overlap',
			message: expect.stringContaining('- pdf-reader: Read PDF files (/m/pdf-reader)'),
			details: { overlaps: [expect.objectContaining({ id: 'pdf-reader', score: 1 })] },
		});
		// A reason that says nothing is not a reason.
		await expect(svc(existing).create({ name: 'PDF Reader', description: 'Read text out of PDF files when needed', newBecause: 'need it' })).rejects.toMatchObject({ code: 'overlap' });
		expect(fs.readdirSync(root)).toEqual([]);
		expect(refreshed).toBe(0);
	});

	it('creates despite an overlap when the author says why, and records the reason and what it overlapped', async () => {
		const why = 'pdf-reader cannot read scanned forms and adding OCR there breaks its setup';
		const r = await svc([cand('pdf-reader', 6)]).create({ name: 'PDF Reader', description: 'Read text out of PDF files when needed', newBecause: why, author: 'dev-1' });
		expect(r.overlapped.map((o) => o.id)).toEqual(['pdf-reader']);
		expect(JSON.parse(fs.readFileSync(path.join(r.skillDir, A.RECORD_FILE), 'utf-8'))).toEqual(expect.objectContaining({ newBecause: why, overlapped: ['pdf-reader'] }));
	});

	it('refuses a bad id, a thin description, and an id that already exists', async () => {
		await expect(svc().create({ name: '每周汇报', description: DESC })).rejects.toMatchObject({ code: 'invalid' });
		await expect(svc().create({ name: 'X', description: 'too short' })).rejects.toMatchObject({ code: 'invalid' });
		await expect(svc().create({ name: 'X', id: '../etc', description: DESC })).rejects.toMatchObject({ code: 'invalid' });
		await svc().create({ name: '每周汇报', id: 'weekly-brief', description: DESC });
		await expect(svc().create({ name: 'Weekly Brief', description: DESC })).rejects.toMatchObject({ code: 'exists' });
	});

	it('check fails a fresh scaffold on its TODO placeholders, and passes once the script and tests are real', async () => {
		const s = svc();
		const r = await s.create({ name: 'Echo', description: DESC, withScript: true });
		expect(r.files).toEqual(['SKILL.md', 'execute.sh', 'execute.test.sh']);
		expect(fs.statSync(path.join(r.skillDir, 'execute.sh')).mode & 0o111).not.toBe(0);

		const fresh = await s.check('echo');
		expect(fresh.ok).toBe(false);
		expect(fresh.errors).toEqual([expect.stringContaining('TODO placeholders')]);
		// The scaffolded script and its test already run.
		expect(fresh.tests).toBe('passed');

		const mdPath = path.join(r.skillDir, 'SKILL.md');
		fs.writeFileSync(mdPath, fs.readFileSync(mdPath, 'utf-8').replace(/TODO/g, 'Done').concat('\nRun the script with the input, read the JSON it prints, and report the echoed value to whoever asked.\n'));
		const fixed = await s.check('echo');
		expect(fixed).toEqual(expect.objectContaining({ ok: true, errors: [], tests: 'passed', findings: [] }));
	});

	it('check reports a syntax error, a failing test and a credential as errors, and a risky command as a warning', async () => {
		const s = svc();
		const r = await s.create({ name: 'Bad', description: DESC, withScript: true });
		fs.writeFileSync(path.join(r.skillDir, 'SKILL.md'), '---\nname: Bad\ndescription: short\n---\n\nSteps.\n');
		fs.writeFileSync(path.join(r.skillDir, 'execute.sh'), `#!/bin/bash\nKEY="AKIA${'A'.repeat(16)}"\nsudo true\nif then\n`);
		const res = await s.check('bad');
		expect(res.ok).toBe(false);
		expect(res.tests).toBe('failed');
		expect(res.errors.join('\n')).toMatch(/syntax error/);
		expect(res.errors.join('\n')).toMatch(/execute\.test\.sh failed/);
		expect(res.errors.join('\n')).toMatch(/A credential is written into the skill/);
		expect(res.errors.join('\n')).not.toContain(`AKIA${'A'.repeat(16)}`);
		expect(res.warnings.join('\n')).toMatch(/uses sudo/);
		expect(res.warnings.join('\n')).toMatch(/description is short/);
	});

	it('check says so when the skill was not made here', async () => {
		await expect(svc().check('nope')).rejects.toMatchObject({ code: 'not_found' });
		await expect(svc().check('../x')).rejects.toMatchObject({ code: 'invalid' });
	});
});
