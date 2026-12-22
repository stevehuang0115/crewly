import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
	ASK_RISKY_ASK_RULES,
	addAskRiskyRules,
	applyClaudePermissionLevel,
	applyPermissionLevelToClaudeCommands,
	effectivePermissionLevel,
	isPermissionLevel,
	resolvePermissionLevel,
} from './permission-level.js';

const LAUNCH = 'claude --dangerously-skip-permissions --agent "sam" --disallowedTools EnterPlanMode,ExitPlanMode --settings "/tmp/s.json"';

describe('permission level', () => {
	let dir: string;
	let settingsPath: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'perm-level-'));
		settingsPath = path.join(dir, 'settings.json');
		await fs.writeFile(settingsPath, JSON.stringify({ permissions: { deny: ['Read(/secret)'], allow: ['Bash'] }, hooks: { PreToolUse: [{ matcher: 'Bash' }] } }));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it('accepts only the three levels', () => {
		expect(isPermissionLevel('full')).toBe(true);
		expect(isPermissionLevel('ask-risky')).toBe(true);
		expect(isPermissionLevel('ask-all')).toBe(true);
		expect(isPermissionLevel('yolo')).toBe(false);
		expect(isPermissionLevel(undefined)).toBe(false);
	});

	it('resolves member, then team, then global, then full', () => {
		expect(resolvePermissionLevel({ member: 'ask-all', team: 'ask-risky', global: 'full' })).toBe('ask-all');
		expect(resolvePermissionLevel({ team: 'ask-risky', global: 'ask-all' })).toBe('ask-risky');
		expect(resolvePermissionLevel({ global: 'ask-all' })).toBe('ask-all');
		expect(resolvePermissionLevel({})).toBe('full');
	});

	it('skips a stored value that is not a level', () => {
		expect(resolvePermissionLevel({ member: 'everything', team: 'ask-risky' })).toBe('ask-risky');
	});

	it('keeps runtimes that cannot ask at full', () => {
		expect(effectivePermissionLevel('ask-risky', 'claude-code')).toBe('ask-risky');
		expect(effectivePermissionLevel('ask-risky', 'codex-cli')).toBe('full');
		expect(effectivePermissionLevel('ask-all', 'antigravity-cli')).toBe('full');
	});

	it('leaves the command alone at full', () => {
		expect(applyClaudePermissionLevel(LAUNCH, 'full')).toBe(LAUNCH);
	});

	it('swaps the skip flag for the level\'s permission mode and keeps every other flag', () => {
		const risky = applyClaudePermissionLevel(LAUNCH, 'ask-risky');
		expect(risky).toBe('claude --permission-mode acceptEdits --agent "sam" --disallowedTools EnterPlanMode,ExitPlanMode --settings "/tmp/s.json"');
		const all = applyClaudePermissionLevel(LAUNCH, 'ask-all');
		expect(all).toContain('--permission-mode default');
		expect(all).not.toContain('--dangerously-skip-permissions');
		expect(all).toContain('--settings "/tmp/s.json"');
	});

	it('leaves an owner\'s own command (no skip flag) alone', () => {
		expect(applyClaudePermissionLevel('claude --permission-mode plan', 'ask-all')).toBe('claude --permission-mode plan');
	});

	it('adds the ask-risky rules next to the guard\'s deny rules and hooks', async () => {
		await addAskRiskyRules(settingsPath);
		const written = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
		expect(written.permissions.deny).toEqual(['Read(/secret)']);
		expect(written.hooks.PreToolUse).toHaveLength(1);
		expect(written.permissions.allow).toEqual(['Bash', 'WebFetch', 'WebSearch']);
		expect(written.permissions.ask).toEqual(expect.arrayContaining(['Bash(git push *)', 'Bash(npm publish *)', 'Bash(sudo *)']));
		expect(written.permissions.ask).toHaveLength(ASK_RISKY_ASK_RULES.length);
	});

	it('does not duplicate rules when a session is relaunched', async () => {
		await addAskRiskyRules(settingsPath);
		await addAskRiskyRules(settingsPath);
		const written = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
		expect(written.permissions.ask).toHaveLength(ASK_RISKY_ASK_RULES.length);
	});

	it('applies ask-risky when the session settings are on the command', async () => {
		const result = await applyPermissionLevelToClaudeCommands([LAUNCH], 'ask-risky', settingsPath);
		expect(result.applied).toBe('ask-risky');
		expect(result.commands[0]).toContain('--permission-mode acceptEdits');
		expect(JSON.parse(await fs.readFile(settingsPath, 'utf-8')).permissions.ask).toContain('Bash(git push *)');
	});

	it('asks for everything when the rules have nowhere to go', async () => {
		const result = await applyPermissionLevelToClaudeCommands([LAUNCH], 'ask-risky', undefined);
		expect(result.applied).toBe('ask-all');
		expect(result.commands[0]).toContain('--permission-mode default');
	});

	it('asks for everything when the settings file cannot be rewritten', async () => {
		const result = await applyPermissionLevelToClaudeCommands([LAUNCH], 'ask-risky', path.join(dir, 'missing.json'));
		expect(result.applied).toBe('ask-all');
		expect(result.commands[0]).toContain('--permission-mode default');
	});

	it('reports full and changes nothing for a custom command', async () => {
		const result = await applyPermissionLevelToClaudeCommands(['claude --permission-mode plan'], 'ask-all', settingsPath);
		expect(result).toEqual({ commands: ['claude --permission-mode plan'], applied: 'full' });
	});

	it('changes nothing at full', async () => {
		const result = await applyPermissionLevelToClaudeCommands([LAUNCH], 'full', settingsPath);
		expect(result).toEqual({ commands: [LAUNCH], applied: 'full' });
		expect(JSON.parse(await fs.readFile(settingsPath, 'utf-8')).permissions.ask).toBeUndefined();
	});
});
