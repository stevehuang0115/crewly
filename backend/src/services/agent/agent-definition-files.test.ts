import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { isCrewlyAgentFile, removeAgentFilesFor, sweepStaleAgentFiles, cleanUpAgentFiles } from './agent-definition-files.js';
import { AGENT_DEFINITION_FILE_CONSTANTS as C } from '../../constants.js';

const crewly = (name: string): string => `---\nname: "${name}"\ndescription: "developer ${C.MARKER}"\n---\n\nprompt`;
const users = '---\nname: "reviewer"\ndescription: "my own reviewer"\n---\n\nmine';

describe('agent-definition-files', () => {
	let root: string;
	let project: string;
	let home: string;
	const agentFile = (name: string): string => path.join(project, '.claude', 'agents', `${name}.md`);
	const promptFile = (name: string): string => path.join(home, 'prompts', `${name}-init.md`);
	const old = (file: string): void => {
		const t = new Date(Date.now() - C.SWEEP_MIN_AGE_MS - 60_000);
		utimesSync(file, t, t);
	};

	beforeEach(() => {
		root = mkdtempSync(path.join(tmpdir(), 'agent-files-'));
		project = path.join(root, 'proj');
		home = path.join(root, 'home');
		mkdirSync(path.join(project, '.claude', 'agents'), { recursive: true });
		mkdirSync(path.join(home, 'prompts'), { recursive: true });
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it('recognises only files Crewly wrote', () => {
		expect(isCrewlyAgentFile(crewly('a'))).toBe(true);
		expect(isCrewlyAgentFile(users)).toBe(false);
		expect(isCrewlyAgentFile(`no frontmatter ${C.MARKER}`)).toBe(false);
		expect(isCrewlyAgentFile(`---\nname: x\n---\n\nbody mentions ${C.MARKER}`)).toBe(false);
	});

	it('removes a removed member\'s agent file and init prompt, never a user file of the same name', async () => {
		writeFileSync(agentFile('gone'), crewly('gone'));
		writeFileSync(promptFile('gone'), 'p');
		writeFileSync(agentFile('reviewer'), users);
		const removed = await removeAgentFilesFor('gone', [project, project], home);
		expect(removed.sort()).toEqual([agentFile('gone'), promptFile('gone')].sort());
		expect(await removeAgentFilesFor('reviewer', [project], home)).toEqual([]);
		expect(existsSync(agentFile('reviewer'))).toBe(true);
		expect(await removeAgentFilesFor('../x', [project], home)).toEqual([]);
	});

	it('cleanUpAgentFiles looks in every known project and never throws', async () => {
		writeFileSync(agentFile('gone'), crewly('gone'));
		const removed = await cleanUpAgentFiles(['gone', undefined], { getProjects: async () => [{ path: project }, {}] }, home);
		expect(removed).toEqual([agentFile('gone')]);
		const warn = jest.fn();
		const failed = await cleanUpAgentFiles(['x'], { getProjects: async () => { throw new Error('boom'); } }, home, { info: jest.fn(), warn });
		expect(failed).toEqual([]);
		expect(warn).toHaveBeenCalled();
	});

	it('the sweep removes old files of sessions that no longer exist, and keeps live, young and user files', async () => {
		for (const n of ['live', 'gone', 'young']) writeFileSync(agentFile(n), crewly(n));
		writeFileSync(agentFile('reviewer'), users);
		writeFileSync(promptFile('gone'), 'p');
		writeFileSync(promptFile('live'), 'p');
		for (const f of [agentFile('live'), agentFile('gone'), agentFile('reviewer'), promptFile('gone'), promptFile('live')]) old(f);
		const info = jest.fn();
		const removed = await sweepStaleAgentFiles({ projectPaths: [project, path.join(root, 'missing')], liveSessionNames: new Set(['live']), crewlyHome: home, logger: { info, warn: jest.fn() } });
		expect(removed.sort()).toEqual([agentFile('gone'), promptFile('gone')].sort());
		for (const f of [agentFile('live'), agentFile('young'), agentFile('reviewer'), promptFile('live')]) expect(existsSync(f)).toBe(true);
		expect(info).toHaveBeenCalledWith(expect.stringContaining('no longer exist'), expect.objectContaining({ count: 2 }));
	});

	it('the sweep removes nothing when no live sessions are known', async () => {
		writeFileSync(agentFile('gone'), crewly('gone'));
		old(agentFile('gone'));
		const warn = jest.fn();
		expect(await sweepStaleAgentFiles({ projectPaths: [project], liveSessionNames: new Set(), crewlyHome: home, logger: { info: jest.fn(), warn } })).toEqual([]);
		expect(existsSync(agentFile('gone'))).toBe(true);
		expect(warn).toHaveBeenCalled();
	});
});
