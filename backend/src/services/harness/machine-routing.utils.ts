/**
 * Multi-machine Slack routing helpers for harness install / relogin commands.
 *
 * When several Crewly machines share one Slack bot DM, only the primary
 * machine receives inbound messages. These pure helpers let the primary:
 * 1. Detect the target machine from a thread's root message
 *    (`Crewly auto-upgraded … (machine: DESKTOP-RIG1SOO)`, `Machine: …`,
 *    `… on iriss-air.lan`).
 * 2. Parse an explicit machine suffix/prefix in the owner's own command
 *    (`install antigravity on DESKTOP-RIG1SOO`, `在 DESKTOP-RIG1SOO 安装 agy`).
 * 3. Build and parse a Slack Block Kit picker (buttons for <= 4 machines,
 *    `static_select` dropdown for > 4 machines) when the command is ambiguous.
 *
 * @module services/harness/machine-routing.utils
 */

import type { SlackBlock } from '../../types/slack.types.js';

/** Prefix shared by every Slack Block Kit action_id emitted by the machine picker. */
export const MACHINE_PICKER_ACTION_PREFIX = 'harness_machine_pick:';

/** Action id for the `static_select` dropdown used when > 4 machines are available. */
export const MACHINE_PICKER_SELECT_ACTION_ID = `${MACHINE_PICKER_ACTION_PREFIX}select`;

/** Action id for the Cancel button. */
export const MACHINE_PICKER_CANCEL_ACTION_ID = `${MACHINE_PICKER_ACTION_PREFIX}cancel`;

/** Action id prefix for individual machine buttons (<= 4 machines). */
export const MACHINE_PICKER_BUTTON_PREFIX = `${MACHINE_PICKER_ACTION_PREFIX}btn:`;

/** Maximum machine buttons shown inline before switching to a dropdown (Slack allows 5 elements per actions block, leaving 1 slot for Cancel). */
export const MAX_INLINE_MACHINE_BUTTONS = 4;

/** A Crewly machine belonging to the same account. */
export interface MachineChoice {
	/** Stable device / instance ID used by Cloud relay */
	instanceId: string;
	/** Human-readable machine hostname (e.g. `DESKTOP-RIG1SOO`, `iriss-air.lan`) */
	name: string;
	/** True for the machine currently running this process */
	isLocal: boolean;
	/** Whether the machine is currently online / reachable */
	online: boolean;
}

/** Parsed result of a Slack Block Kit machine-picker interaction. */
export interface ParsedMachinePickerInteraction {
	userId: string;
	channelId: string;
	messageTs: string;
	threadTs?: string;
	requestId: string;
	instanceId?: string;
	cancelled: boolean;
}

/** Valid machine hostname token (letters, digits, dot, hyphen, underscore). */
const HOST_TOKEN = '[A-Za-z0-9][A-Za-z0-9._-]{1,63}';

/** `(machine: DESKTOP-RIG1SOO)` in upgrade / status headers. */
const PAREN_MACHINE_RE = new RegExp(`\\(machine:\\s*(${HOST_TOKEN})\\)`, 'i');

/** `Machine: DESKTOP-RIG1SOO` on its own line. */
const LINE_MACHINE_RE = new RegExp(`^\\s*machine:\\s*(${HOST_TOKEN})\\b`, 'im');

/**
 * `... on iriss-air.lan` or `... on DESKTOP-RIG1SOO` in Crewly notices.
 * Requires either a dot (`.lan`, `.local`, `.internal`) or an uppercase/hyphenated
 * hostname so ordinary English phrases like "on your phone" never match.
 */
const ON_HOST_NOTICE_RE =
	/\bon\s+([A-Za-z0-9][A-Za-z0-9_-]*\.[A-Za-z0-9._-]+|[A-Z][A-Z0-9_-]{2,63})\b/;

/**
 * Extract the target machine hostname mentioned in a Slack thread's root message.
 *
 * @param text - Root message text (plain or Slack mrkdwn)
 * @returns Machine name, or null when none is found
 */
export function extractMachineFromThreadText(text: string | null | undefined): string | null {
	if (!text) return null;
	// Strip basic Slack bold/code formatting before matching
	const clean = text.replace(/[*`]/g, '');
	const paren = clean.match(PAREN_MACHINE_RE);
	if (paren?.[1]) return paren[1].replace(/[.,;:!?]+$/, '');
	const line = clean.match(LINE_MACHINE_RE);
	if (line?.[1]) return line[1].replace(/[.,;:!?]+$/, '');
	const onHost = clean.match(ON_HOST_NOTICE_RE);
	if (onHost?.[1]) return onHost[1].replace(/[.,;:!?]+$/, '');
	return null;
}

/** Trailing `on <machine>` / `for <machine>` in English owner commands. */
const EXPLICIT_EN_SUFFIX_RE = new RegExp(
	`\\s+(?:on|for)\\s+(?:machine\\s+)?(${HOST_TOKEN})\\s*[.。!！~～]*$`,
	'i',
);

/** Leading `在 <machine> (上)?` in Chinese owner commands. */
const EXPLICIT_ZH_PREFIX_RE = new RegExp(
	`^(?:(?:请|帮我|帮忙|麻烦(?:你)?)\\s*)?在\\s*(${HOST_TOKEN})\\s*(?:上|机器上|电脑上|这台(?:机子|机器|电脑)上)?\\s*(.+)$`,
	'i',
);

/** Words after `on` that are NOT machine names (e.g. `relogin on claude` / `on phone`). */
const NON_MACHINE_WORDS = new Set([
	'claude',
	'codex',
	'antigravity',
	'agy',
	'gemini',
	'phone',
	'mobile',
	'browser',
	'slack',
	'account',
	'cli',
]);

/**
 * Extract an explicit target machine name from the owner's command, returning
 * both the machine hint and the command text with that targeting phrase removed.
 *
 * Examples:
 * - `"install antigravity on DESKTOP-RIG1SOO"` → `{ machine: "DESKTOP-RIG1SOO", cleanedText: "install antigravity" }`
 * - `"在 iriss-air.lan 上安装 antigravity"` → `{ machine: "iriss-air.lan", cleanedText: "安装 antigravity" }`
 * - `"install antigravity"` → `{ machine: null, cleanedText: "install antigravity" }`
 *
 * @param text - Raw owner DM text
 * @returns Extracted machine name (if any) and cleaned command text
 */
export function extractExplicitMachineTarget(text: string): { machine: string | null; cleanedText: string } {
	const trimmed = text.trim();
	const zhMatch = trimmed.match(EXPLICIT_ZH_PREFIX_RE);
	if (zhMatch?.[1] && zhMatch[2] && !NON_MACHINE_WORDS.has(zhMatch[1].toLowerCase())) {
		return { machine: zhMatch[1], cleanedText: zhMatch[2].trim() };
	}
	const enMatch = trimmed.match(EXPLICIT_EN_SUFFIX_RE);
	if (enMatch?.[1] && !NON_MACHINE_WORDS.has(enMatch[1].toLowerCase())) {
		const cleaned = trimmed.slice(0, trimmed.length - enMatch[0].length).trim();
		if (cleaned.length > 0) {
			return { machine: enMatch[1], cleanedText: cleaned };
		}
	}
	return { machine: null, cleanedText: trimmed };
}

/** Normalize a hostname by lowercasing and stripping common local-network suffixes. */
function hostnameStem(name: string): string {
	return name.trim().toLowerCase().replace(/\.(?:local|lan|home|arpa)$/i, '');
}

/**
 * Match a machine name or instance ID against the known machines of the account.
 *
 * @param query - Hostname, short stem, or instance ID
 * @param machines - Available machine choices
 * @returns Matching machine, or null when none match
 */
export function matchMachineChoice(
	query: string,
	machines: readonly MachineChoice[],
): MachineChoice | null {
	const q = query.trim().toLowerCase();
	if (!q) return null;
	// 1. Exact instanceId
	const byId = machines.find((m) => m.instanceId.toLowerCase() === q);
	if (byId) return byId;
	// 2. Exact name
	const byName = machines.find((m) => m.name.trim().toLowerCase() === q);
	if (byName) return byName;
	// 3. Stem match (e.g. `iriss-air` ↔ `iriss-air.lan`, `steves-mac-mini` ↔ `Steves-Mac-Mini.local`)
	const qStem = hostnameStem(q);
	const byStem = machines.find((m) => hostnameStem(m.name) === qStem);
	return byStem ?? null;
}

/** Short display label for a machine inside Slack buttons/options (max 75 chars). */
function formatMachineOptionLabel(machine: MachineChoice): string {
	const suffix = machine.isLocal ? ' (this machine)' : '';
	const maxBase = 75 - suffix.length;
	const base = machine.name.length > maxBase ? `${machine.name.slice(0, maxBase - 1)}…` : machine.name;
	return `${base}${suffix}`;
}

/**
 * Build Slack Block Kit blocks asking the owner which machine should handle a
 * harness command. Uses inline buttons for <= 4 machines and a `static_select`
 * dropdown for > 4 machines so it always fits cleanly within Slack limits.
 *
 * @param options - Picker parameters
 * @returns Slack Block Kit blocks
 */
export function buildMachinePickerBlocks(options: {
	requestId: string;
	commandLabel: string;
	machines: readonly MachineChoice[];
	/** Question shown above the choices (default: which machine should run the command) */
	prompt?: string;
}): SlackBlock[] {
	const { requestId, commandLabel, machines } = options;
	const headerBlock: SlackBlock = {
		type: 'section',
		text: {
			type: 'mrkdwn',
			text: options.prompt ?? `Which machine should run \`${commandLabel}\`?`,
		},
	};

	const cancelElement = {
		type: 'button' as const,
		text: { type: 'plain_text' as const, text: 'Cancel' },
		action_id: MACHINE_PICKER_CANCEL_ACTION_ID,
		value: JSON.stringify({ r: requestId, c: 1 }),
	};

	let actionsBlock: SlackBlock;
	if (machines.length <= MAX_INLINE_MACHINE_BUTTONS) {
		const buttons = machines.map((machine, idx) => ({
			type: 'button' as const,
			text: { type: 'plain_text' as const, text: formatMachineOptionLabel(machine) },
			action_id: `${MACHINE_PICKER_BUTTON_PREFIX}${idx}`,
			value: JSON.stringify({ r: requestId, m: machine.instanceId }),
		}));
		actionsBlock = {
			type: 'actions',
			elements: [...buttons, cancelElement],
		};
	} else {
		const selectOptions = machines.slice(0, 100).map((machine) => ({
			text: { type: 'plain_text' as const, text: formatMachineOptionLabel(machine) },
			value: JSON.stringify({ r: requestId, m: machine.instanceId }),
		}));
		actionsBlock = {
			type: 'actions',
			elements: [
				{
					type: 'static_select',
					action_id: MACHINE_PICKER_SELECT_ACTION_ID,
					placeholder: { type: 'plain_text' as const, text: 'Select a machine…' },
					options: selectOptions,
				} as unknown as NonNullable<SlackBlock['elements']>[number],
				cancelElement,
			],
		};
	}

	const hintBlock: SlackBlock = {
		type: 'context',
		elements: [
			{
				type: 'mrkdwn',
				text: 'Or reply in this thread with the machine name (e.g. `DESKTOP-RIG1SOO`).',
			} as unknown as NonNullable<SlackBlock['elements']>[number],
		],
	};

	return [headerBlock, actionsBlock, hintBlock];
}

/**
 * Parse a Slack `block_actions` payload from either Socket Mode or Cloud relay
 * when it belongs to the machine picker.
 *
 * @param payload - Raw Slack interaction payload
 * @returns Parsed choice, or null when the interaction is not for the machine picker
 */
export function parseMachinePickerInteraction(payload: unknown): ParsedMachinePickerInteraction | null {
	if (!payload || typeof payload !== 'object') return null;
	const p = payload as Record<string, unknown>;
	const actions = Array.isArray(p['actions']) ? p['actions'] : [];
	const action = actions[0] as Record<string, unknown> | undefined;
	if (!action || typeof action['action_id'] !== 'string') return null;
	if (!action['action_id'].startsWith(MACHINE_PICKER_ACTION_PREFIX)) return null;

	const rawValue =
		typeof action['value'] === 'string'
			? action['value']
			: typeof (action['selected_option'] as Record<string, unknown> | undefined)?.['value'] === 'string'
				? ((action['selected_option'] as Record<string, unknown>)['value'] as string)
				: null;
	if (!rawValue) return null;

	let parsed: { r?: unknown; m?: unknown; c?: unknown };
	try {
		parsed = JSON.parse(rawValue) as { r?: unknown; m?: unknown; c?: unknown };
	} catch {
		return null;
	}
	if (typeof parsed.r !== 'string' || !parsed.r) return null;

	const userObj = p['user'] as Record<string, unknown> | undefined;
	const userId = typeof userObj?.['id'] === 'string' ? userObj['id'] : '';
	const channelObj = p['channel'] as Record<string, unknown> | undefined;
	const containerObj = p['container'] as Record<string, unknown> | undefined;
	const messageObj = p['message'] as Record<string, unknown> | undefined;
	const channelId =
		(typeof channelObj?.['id'] === 'string' && channelObj['id']) ||
		(typeof containerObj?.['channel_id'] === 'string' && containerObj['channel_id']) ||
		'';
	const messageTs =
		(typeof messageObj?.['ts'] === 'string' && messageObj['ts']) ||
		(typeof containerObj?.['message_ts'] === 'string' && containerObj['message_ts']) ||
		'';
	const threadTs =
		(typeof messageObj?.['thread_ts'] === 'string' && messageObj['thread_ts']) ||
		(typeof containerObj?.['thread_ts'] === 'string' && containerObj['thread_ts']) ||
		undefined;

	if (!userId || !channelId || !messageTs) return null;

	const cancelled = parsed.c === 1 || action['action_id'] === MACHINE_PICKER_CANCEL_ACTION_ID;
	const instanceId = !cancelled && typeof parsed.m === 'string' && parsed.m ? parsed.m : undefined;
	if (!cancelled && !instanceId) return null;

	return {
		userId,
		channelId,
		messageTs,
		...(threadTs ? { threadTs } : {}),
		requestId: parsed.r,
		...(instanceId ? { instanceId } : {}),
		cancelled,
	};
}
