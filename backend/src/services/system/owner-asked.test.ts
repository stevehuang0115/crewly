import { findOwnerAsk, ownerAskedFor } from './owner-asked.js';
import { SYSTEM_CONTROL_CONSTANTS } from '../../constants.js';

describe('ownerAskedFor', () => {
	it.each([
		'升级 crewly',
		'升级',
		'帮我把 Crewly 升到最新版本',
		'更新一下 crewly',
		'upgrade crewly',
		'<@U123ABC> please update Crewly to the latest version',
		'Upgrade',
	])('reads "%s" as a request to upgrade', (text) => {
		expect(ownerAskedFor('upgrade', text)).toBe(true);
	});

	it.each(['重启 crewly', '重启', 'restart Crewly when you can', 'reboot the backend'])('reads "%s" as a request to restart', (text) => {
		expect(ownerAskedFor('restart', text)).toBe(true);
	});

	it.each([
		'先不要升级 crewly',
		'别升级 crewly',
		"don't upgrade crewly yet",
		'要不要升级 crewly？',
		'should we upgrade crewly?',
		'update the README for the visa project and send it to me',
		'把这篇文章更新一下，加上上周的数据再发给我',
		'',
	])('does not read "%s" as a request to upgrade', (text) => {
		expect(ownerAskedFor('upgrade', text)).toBe(false);
	});

	it('keeps the two actions apart', () => {
		expect(ownerAskedFor('restart', '升级 crewly')).toBe(false);
		expect(ownerAskedFor('upgrade', '重启 crewly')).toBe(false);
	});
});

describe('findOwnerAsk', () => {
	const now = 1_800_000_000_000;
	const at = (minutesAgo: number, preview: string, key = `k${minutesAgo}`) => ({ key, preview, receivedAt: now - minutesAgo * 60_000 });

	it('finds the newest message that asks for the action', () => {
		expect(findOwnerAsk('upgrade', [at(20, '升级 crewly'), at(2, 'upgrade crewly'), at(1, '今天的日报呢')], now)?.key).toBe('k2');
	});

	it('ignores a message older than the window', () => {
		const minutes = SYSTEM_CONTROL_CONSTANTS.OWNER_ASK_WINDOW_MS / 60_000;
		expect(findOwnerAsk('upgrade', [at(minutes + 1, '升级 crewly')], now)).toBeNull();
		expect(findOwnerAsk('upgrade', [at(minutes - 1, '升级 crewly')], now)).not.toBeNull();
	});

	it('ignores a message stamped well into the future', () => {
		expect(findOwnerAsk('upgrade', [at(-60, '升级 crewly')], now)).toBeNull();
	});

	it('finds nothing when the owner asked for something else', () => {
		expect(findOwnerAsk('restart', [at(1, '升级 crewly')], now)).toBeNull();
		expect(findOwnerAsk('upgrade', [], now)).toBeNull();
	});
});
