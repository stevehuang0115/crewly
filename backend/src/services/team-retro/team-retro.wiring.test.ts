/**
 * Tests for the nightly team retro's file helpers and on/off switch.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { TEAM_RETRO_CONSTANTS as C } from '../../constants.js';
import { listSopFiles, teamRetroEnabled, writeNightDigest } from './team-retro.wiring.js';

describe('teamRetroEnabled', () => {
	it('is on by default, off by the setting, and the env switch wins', () => {
		expect(teamRetroEnabled({}, undefined)).toBe(true);
		expect(teamRetroEnabled({}, false)).toBe(false);
		expect(teamRetroEnabled({ [C.ENV_SWITCH]: '0' }, true)).toBe(false);
		expect(teamRetroEnabled({ [C.ENV_SWITCH]: 'false' }, true)).toBe(false);
		expect(teamRetroEnabled({ [C.ENV_SWITCH]: '1' }, undefined)).toBe(true);
	});
});

describe('retro files', () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'team-retro-'));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it('lists Markdown SOPs at any depth and returns nothing for a missing folder', async () => {
		expect(await listSopFiles(path.join(dir, 'none'))).toEqual([]);
		await fs.mkdir(path.join(dir, 'pm'), { recursive: true });
		await fs.writeFile(path.join(dir, 'a.md'), 'x');
		await fs.writeFile(path.join(dir, 'pm', 'b.md'), 'x');
		await fs.writeFile(path.join(dir, 'pm', 'notes.txt'), 'x');
		const names = (await listSopFiles(dir)).map((f) => f.name).sort();
		expect(names).toEqual(['a.md', path.join('pm', 'b.md')]);
	});

	it("writes the night's digest, returns its paths, and keeps only the newest nights", async () => {
		for (let i = 0; i < C.KEEP_NIGHTS + 2; i++) {
			const d = new Date(2026, 0, 1 + i);
			const night = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
			const p = await writeNightDigest(dir, night, `digest ${night}`);
			expect(p.digest).toBe(path.join(dir, night, C.DIGEST_FILE));
			expect(p.draft).toBe(path.join(dir, night, C.DRAFT_FILE));
			expect(p.decisions).toBe(path.join(dir, night, C.DECISIONS_FILE));
			expect(await fs.readFile(p.digest, 'utf-8')).toBe(`digest ${night}`);
		}
		const nights = (await fs.readdir(dir)).sort();
		expect(nights).toHaveLength(C.KEEP_NIGHTS);
		expect(nights[0]).toBe('2026-01-03');
	});
});
