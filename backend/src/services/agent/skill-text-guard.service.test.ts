import { isSkillTextGuardEnabled, prepareSkillTextGuard } from './skill-text-guard.service.js';
import { buildControlPlaneSettings, resolveControlPlanePaths } from './control-plane-guard.service.js';

describe('skill-text-guard service', () => {
	it('is on by default and off only with the kill switch', () => {
		expect(isSkillTextGuardEnabled({})).toBe(true);
		expect(isSkillTextGuardEnabled({ CREWLY_SKILL_TEXT_GUARD: '1' })).toBe(true);
		expect(isSkillTextGuardEnabled({ CREWLY_SKILL_TEXT_GUARD: '0' })).toBe(false);
	});

	it('builds a node command for the hook script on Bash', () => {
		const g = prepareSkillTextGuard('/opt/crewly', {});
		expect(g?.matcher).toBe('Bash');
		expect(g?.hookCommand).toContain("'/opt/crewly/config/hooks/skill-text-guard/guard.mjs'");
	});

	it('returns null when disabled', () => {
		expect(prepareSkillTextGuard('/opt/crewly', { CREWLY_SKILL_TEXT_GUARD: '0' })).toBeNull();
	});

	it('adds a PreToolUse group to the Claude settings only when given', () => {
		const paths = resolveControlPlanePaths({ crewlyHome: '/h', installRoot: '/i' }, []);
		const without = buildControlPlaneSettings(paths, 'bash hook.sh paths');
		const guard = prepareSkillTextGuard('/i', {});
		const withGuard = buildControlPlaneSettings(paths, 'bash hook.sh paths', undefined, undefined, undefined, null, null, undefined, guard);
		expect(withGuard.hooks.PreToolUse).toHaveLength(without.hooks.PreToolUse.length + 1);
		expect(withGuard.hooks.PreToolUse.at(-1)?.hooks[0].command).toBe(guard?.hookCommand);
	});
});
