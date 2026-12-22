import { resolveEffectivePermissionLevelForSession, resolvePermissionLevelForSession } from './permission-level.resolver.js';
import { ORCHESTRATOR_SESSION_NAME } from '../../constants.js';

const findMemberBySessionName = jest.fn();
const getSettings = jest.fn();

jest.mock('../core/storage.service.js', () => ({
	StorageService: { getInstance: () => ({ findMemberBySessionName: (...a: unknown[]) => findMemberBySessionName(...a) }) },
}));
jest.mock('../settings/settings.service.js', () => ({
	getSettingsService: () => ({ getSettings: () => getSettings() }),
}));

describe('resolvePermissionLevelForSession', () => {
	beforeEach(() => {
		findMemberBySessionName.mockReset();
		getSettings.mockReset();
		getSettings.mockResolvedValue({ general: {} });
	});

	it('keeps the orchestrator at full whatever is configured', async () => {
		getSettings.mockResolvedValue({ general: { agentPermissionLevel: 'ask-all' } });
		expect(await resolvePermissionLevelForSession(ORCHESTRATOR_SESSION_NAME)).toBe('full');
		expect(findMemberBySessionName).not.toHaveBeenCalled();
	});

	it('uses the member\'s own level first', async () => {
		getSettings.mockResolvedValue({ general: { agentPermissionLevel: 'full' } });
		findMemberBySessionName.mockResolvedValue({ member: { permissionLevel: 'ask-all' }, team: { permissionLevel: 'ask-risky' } });
		expect(await resolvePermissionLevelForSession('dev-sam-1')).toBe('ask-all');
	});

	it('falls back to the team, then the global default', async () => {
		findMemberBySessionName.mockResolvedValue({ member: {}, team: { permissionLevel: 'ask-risky' } });
		expect(await resolvePermissionLevelForSession('dev-sam-1')).toBe('ask-risky');
		getSettings.mockResolvedValue({ general: { agentPermissionLevel: 'ask-all' } });
		findMemberBySessionName.mockResolvedValue({ member: {}, team: {} });
		expect(await resolvePermissionLevelForSession('dev-sam-1')).toBe('ask-all');
	});

	it('is full when nothing is set, and for a session that is not a member', async () => {
		findMemberBySessionName.mockResolvedValue(null);
		expect(await resolvePermissionLevelForSession('one-off')).toBe('full');
	});

	it('does not stop a launch when storage or settings fail', async () => {
		getSettings.mockRejectedValue(new Error('no settings'));
		findMemberBySessionName.mockRejectedValue(new Error('disk'));
		expect(await resolvePermissionLevelForSession('dev-sam-1')).toBe('full');
	});
});

describe('resolveEffectivePermissionLevelForSession', () => {
	beforeEach(() => {
		findMemberBySessionName.mockReset();
		getSettings.mockReset();
		getSettings.mockResolvedValue({ general: {} });
	});

	it('is the chosen level for a Claude Code member', async () => {
		findMemberBySessionName.mockResolvedValue({ member: { permissionLevel: 'ask-risky', runtimeType: 'claude-code' }, team: {} });
		expect(await resolveEffectivePermissionLevelForSession('dev-sam-1')).toBe('ask-risky');
	});

	it('is full for a runtime that cannot ask', async () => {
		findMemberBySessionName.mockResolvedValue({ member: { permissionLevel: 'ask-all', runtimeType: 'codex-cli' }, team: {} });
		expect(await resolveEffectivePermissionLevelForSession('dev-sam-1')).toBe('full');
	});

	it('is full for the orchestrator, a session that is not a member, and when storage fails', async () => {
		getSettings.mockResolvedValue({ general: { agentPermissionLevel: 'ask-all' } });
		expect(await resolveEffectivePermissionLevelForSession(ORCHESTRATOR_SESSION_NAME)).toBe('full');
		findMemberBySessionName.mockResolvedValue(null);
		expect(await resolveEffectivePermissionLevelForSession('one-off')).toBe('full');
		findMemberBySessionName.mockRejectedValue(new Error('disk'));
		expect(await resolveEffectivePermissionLevelForSession('dev-sam-1')).toBe('full');
	});
});
