import {
	buildMachinePickerBlocks,
	extractExplicitMachineTarget,
	extractMachineFromThreadText,
	MACHINE_PICKER_BUTTON_PREFIX,
	MACHINE_PICKER_CANCEL_ACTION_ID,
	MACHINE_PICKER_SELECT_ACTION_ID,
	matchMachineChoice,
	parseMachinePickerInteraction,
	type MachineChoice,
} from './machine-routing.utils.js';

const MACHINES: MachineChoice[] = [
	{ instanceId: 'dev-air', name: 'iriss-air.lan', isLocal: true, online: true },
	{ instanceId: 'dev-win', name: 'DESKTOP-RIG1SOO', isLocal: false, online: true },
	{ instanceId: 'dev-mini', name: 'Steves-Mac-Mini.local', isLocal: false, online: true },
];

describe('machine-routing.utils', () => {
	describe('extractMachineFromThreadText', () => {
		it('extracts machine from auto-upgrade header `(machine: DESKTOP-RIG1SOO)`', () => {
			expect(
				extractMachineFromThreadText(
					'*Crewly auto-upgraded to 1.47.12 (machine: DESKTOP-RIG1SOO)*\nMachine: DESKTOP-RIG1SOO\nPrevious version: 1.47.11',
				),
			).toBe('DESKTOP-RIG1SOO');
		});

		it('extracts machine from standalone `Machine:` line', () => {
			expect(extractMachineFromThreadText('Status report\nMachine: Steves-Mac-Mini.local\nDone')).toBe('Steves-Mac-Mini.local');
		});

		it('extracts machine from `on <hostname>` notice', () => {
			expect(extractMachineFromThreadText('Antigravity CLI is not installed on iriss-air.lan. Reply `install antigravity` here.')).toBe('iriss-air.lan');
			expect(extractMachineFromThreadText('Antigravity CLI is installed on DESKTOP-RIG1SOO.')).toBe('DESKTOP-RIG1SOO');
		});

		it('ignores ordinary English phrases like "on your phone"', () => {
			expect(extractMachineFromThreadText('Reply `login` here to sign in on your phone.')).toBeNull();
			expect(extractMachineFromThreadText(null)).toBeNull();
		});
	});

	describe('extractExplicitMachineTarget', () => {
		it('parses English trailing `on <machine>` and cleans the command', () => {
			expect(extractExplicitMachineTarget('install antigravity on DESKTOP-RIG1SOO')).toEqual({
				machine: 'DESKTOP-RIG1SOO',
				cleanedText: 'install antigravity',
			});
			expect(extractExplicitMachineTarget('relogin agy for iriss-air.lan!')).toEqual({
				machine: 'iriss-air.lan',
				cleanedText: 'relogin agy',
			});
		});

		it('parses Chinese leading `在 <machine> 上 ...`', () => {
			expect(extractExplicitMachineTarget('在 DESKTOP-RIG1SOO 上安装 antigravity')).toEqual({
				machine: 'DESKTOP-RIG1SOO',
				cleanedText: '安装 antigravity',
			});
			expect(extractExplicitMachineTarget('帮我在 iriss-air.lan 重新登录 agy')).toEqual({
				machine: 'iriss-air.lan',
				cleanedText: '重新登录 agy',
			});
		});

		it('does not treat harness names or generic nouns as machine names', () => {
			expect(extractExplicitMachineTarget('relogin on claude')).toEqual({
				machine: null,
				cleanedText: 'relogin on claude',
			});
			expect(extractExplicitMachineTarget('install antigravity')).toEqual({
				machine: null,
				cleanedText: 'install antigravity',
			});
		});
	});

	describe('matchMachineChoice', () => {
		it('matches by exact id, exact name (case-insensitive), and hostname stem', () => {
			expect(matchMachineChoice('dev-win', MACHINES)?.name).toBe('DESKTOP-RIG1SOO');
			expect(matchMachineChoice('desktop-rig1soo', MACHINES)?.instanceId).toBe('dev-win');
			expect(matchMachineChoice('iriss-air', MACHINES)?.instanceId).toBe('dev-air');
			expect(matchMachineChoice('steves-mac-mini', MACHINES)?.instanceId).toBe('dev-mini');
			expect(matchMachineChoice('unknown-box', MACHINES)).toBeNull();
		});
	});

	describe('buildMachinePickerBlocks & parseMachinePickerInteraction', () => {
		it('builds inline buttons for <= 4 machines plus Cancel and parses button click', () => {
			const blocks = buildMachinePickerBlocks({
				requestId: 'mp-1',
				commandLabel: 'install antigravity',
				machines: MACHINES,
			});
			const actions = blocks.find((b) => b.type === 'actions');
			expect(actions?.elements).toHaveLength(4); // 3 machines + Cancel
			const winBtn = actions?.elements?.[1] as { action_id: string; value: string; text: { text: string } };
			expect(winBtn.action_id).toBe(`${MACHINE_PICKER_BUTTON_PREFIX}1`);
			expect(winBtn.text.text).toBe('DESKTOP-RIG1SOO');

			const parsed = parseMachinePickerInteraction({
				user: { id: 'U-OWNER' },
				channel: { id: 'D123' },
				message: { ts: '100.2', thread_ts: '100.1' },
				actions: [{ action_id: winBtn.action_id, value: winBtn.value }],
			});
			expect(parsed).toEqual({
				userId: 'U-OWNER',
				channelId: 'D123',
				messageTs: '100.2',
				threadTs: '100.1',
				requestId: 'mp-1',
				instanceId: 'dev-win',
				cancelled: false,
			});
		});

		it('switches to a static_select dropdown for > 4 machines and parses dropdown selection', () => {
			const fiveMachines: MachineChoice[] = [
				...MACHINES,
				{ instanceId: 'dev-4', name: 'linux-box-1', isLocal: false, online: true },
				{ instanceId: 'dev-5', name: 'linux-box-2', isLocal: false, online: true },
			];
			const blocks = buildMachinePickerBlocks({
				requestId: 'mp-2',
				commandLabel: 'relogin antigravity',
				machines: fiveMachines,
			});
			const actions = blocks.find((b) => b.type === 'actions');
			expect(actions?.elements).toHaveLength(2); // static_select + Cancel
			const select = actions?.elements?.[0] as unknown as {
				type: string;
				action_id: string;
				options: Array<{ value: string }>;
			};
			expect(select.type).toBe('static_select');
			expect(select.action_id).toBe(MACHINE_PICKER_SELECT_ACTION_ID);
			expect(select.options).toHaveLength(5);

			const parsed = parseMachinePickerInteraction({
				user: { id: 'U-OWNER' },
				container: { channel_id: 'D123', message_ts: '200.2' },
				actions: [{ action_id: MACHINE_PICKER_SELECT_ACTION_ID, selected_option: select.options[4] }],
			});
			expect(parsed).toEqual({
				userId: 'U-OWNER',
				channelId: 'D123',
				messageTs: '200.2',
				requestId: 'mp-2',
				instanceId: 'dev-5',
				cancelled: false,
			});
		});

		it('parses Cancel button click and ignores unrelated actions', () => {
			const parsedCancel = parseMachinePickerInteraction({
				user: { id: 'U-OWNER' },
				channel: { id: 'D123' },
				message: { ts: '300.2' },
				actions: [{ action_id: MACHINE_PICKER_CANCEL_ACTION_ID, value: JSON.stringify({ r: 'mp-3', c: 1 }) }],
			});
			expect(parsedCancel).toMatchObject({ requestId: 'mp-3', cancelled: true });

			expect(
				parseMachinePickerInteraction({
					user: { id: 'U-OWNER' },
					channel: { id: 'D123' },
					message: { ts: '300.2' },
					actions: [{ action_id: 'decision:a', value: '{}' }],
				}),
			).toBeNull();
		});
	});
});
