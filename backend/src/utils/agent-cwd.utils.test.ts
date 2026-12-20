import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, realpathSync } from 'fs';
import os from 'os';
import path from 'path';
import { isInsideInstalledCrewly, resolveMemberCwd } from './agent-cwd.utils.js';

describe('agent-cwd.utils', () => {
	let tmp: string;
	let installed: string;
	let checkout: string;
	let project: string;
	let home: string;

	beforeEach(() => {
		tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'agent-cwd-')));
		installed = path.join(tmp, 'npm', 'node_modules', 'crewly');
		checkout = path.join(tmp, 'src', 'crewly');
		project = path.join(tmp, 'my-project');
		home = path.join(tmp, '.crewly');
		for (const dir of [path.join(installed, 'dist'), checkout, project, home]) mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: 'crewly' }));
		writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ name: 'crewly' }));
		writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'my-project' }));
	});

	afterEach(() => {
		rmSync(tmp, { recursive: true, force: true });
	});

	describe('isInsideInstalledCrewly', () => {
		it('is true for the installed package folder and folders under it', () => {
			expect(isInsideInstalledCrewly(installed)).toBe(true);
			expect(isInsideInstalledCrewly(path.join(installed, 'dist'))).toBe(true);
		});

		it('is false for a source checkout of Crewly and for other projects', () => {
			expect(isInsideInstalledCrewly(checkout)).toBe(false);
			expect(isInsideInstalledCrewly(project)).toBe(false);
		});
	});

	describe('resolveMemberCwd', () => {
		it('uses the first candidate that is not the install folder', () => {
			expect(resolveMemberCwd('team-will-1', [undefined, project], home, installed)).toBe(project);
			expect(resolveMemberCwd('team-will-1', [installed, project], home, installed)).toBe(project);
		});

		it('keeps the backend cwd as the last resort when Crewly runs from a checkout', () => {
			expect(resolveMemberCwd('team-will-1', [undefined], home, checkout)).toBe(checkout);
		});

		it('gives the member its own folder under CREWLY_HOME instead of the install folder', () => {
			const dir = resolveMemberCwd('team (a)-will-1', [installed, undefined], home, installed);
			expect(dir).toBe(path.join(home, 'workspace', 'team__a_-will-1'));
			expect(existsSync(dir)).toBe(true);
			// A second member gets a different one.
			expect(resolveMemberCwd('team-ella-2', [], home, installed)).not.toBe(dir);
		});
	});
});
