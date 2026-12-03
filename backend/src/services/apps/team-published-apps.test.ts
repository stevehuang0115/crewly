import { describe, it, expect } from '@jest/globals';
import { appsPublishedBy, composeTeamAppsNotice } from './team-published-apps.js';
import type { AppRegistryEntry } from './apps-registry.service.js';

const entry = (over: Partial<AppRegistryEntry>): AppRegistryEntry => ({
	appId: 'a1',
	name: 'App',
	url: 'https://apps.example/a1',
	agentSession: null,
	source: null,
	currentVersion: 1,
	cursor: 0,
	createdAt: '2026-01-01T00:00:00Z',
	updatedAt: '2026-01-01T00:00:00Z',
	...over,
});

describe('appsPublishedBy', () => {
	it('returns the live apps whose publisher is one of the sessions', () => {
		const apps = appsPublishedBy(
			[entry({ appId: 'x', agentSession: 'milo-1' }), entry({ appId: 'y', agentSession: 'other' }), entry({ appId: 'z', agentSession: null })],
			new Set(['milo-1']),
		);
		expect(apps.map((a) => a.appId)).toEqual(['x']);
	});

	it('leaves out apps already gone from Cloud', () => {
		expect(appsPublishedBy([entry({ agentSession: 'milo-1', deleted: true })], new Set(['milo-1']))).toEqual([]);
	});

	it('an empty session set matches nothing (no members is not "everything")', () => {
		expect(appsPublishedBy([entry({ agentSession: 'milo-1' })], new Set())).toEqual([]);
	});
});

describe('composeTeamAppsNotice', () => {
	it('is empty with no apps', () => {
		expect(composeTeamAppsNotice([])).toBe('');
	});

	it('names each app and says what to do', () => {
		const text = composeTeamAppsNotice([{ appId: 'vm4p556kuj', name: 'AZ', url: 'u', agentSession: 'milo-1' }]);
		expect(text).toContain('vm4p556kuj');
		expect(text).toContain('milo-1');
		expect(text).toContain('hand each to another agent');
	});
});
