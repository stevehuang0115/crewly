/**
 * Texts of the desktop shell, in English and Chinese.
 *
 * @module desktop/main/strings
 */

import type { Step } from './runtime';

/** Every text the shell shows. */
export interface Strings {
	steps: Record<Step, string>;
	firstRunNote: string;
	failedTitle: string;
	failedHint: string;
	retry: string;
	openLogs: string;
	copyDetails: string;
	copied: string;
	trayOpen: string;
	trayRestart: string;
	trayStop: string;
	trayLogs: string;
	trayQuit: string;
	trayTooltip: string;
	stillRunning: string;
}

const en: Strings = {
	steps: {
		check: 'Checking what is installed…',
		stop: 'Stopping the running Crewly to update it…',
		'unpack-node': 'Setting up Node.js…',
		'unpack-git': 'Setting up Git Bash…',
		'unpack-jq': 'Setting up tools…',
		'unpack-crewly': 'Setting up Crewly…',
		service: 'Registering Crewly to start when you sign in…',
		start: 'Starting Crewly…',
		ready: 'Ready',
	},
	firstRunNote: 'The first start takes a few minutes. Later starts take seconds.',
	failedTitle: 'Crewly could not start',
	failedHint: 'Try again. If it keeps failing, send us the details below.',
	retry: 'Try again',
	openLogs: 'Open the log folder',
	copyDetails: 'Copy details',
	copied: 'Copied',
	trayOpen: 'Open Crewly',
	trayRestart: 'Restart Crewly',
	trayStop: 'Stop Crewly and quit',
	trayLogs: 'Open the log folder',
	trayQuit: 'Close this window (Crewly keeps running)',
	trayTooltip: 'Crewly',
	stillRunning: 'Crewly keeps running in the background. Use the tray icon to open or stop it.',
};

const zh: Strings = {
	steps: {
		check: '正在检查已安装的内容…',
		stop: '正在停止运行中的 Crewly 以便更新…',
		'unpack-node': '正在准备 Node.js…',
		'unpack-git': '正在准备 Git Bash…',
		'unpack-jq': '正在准备工具…',
		'unpack-crewly': '正在准备 Crewly…',
		service: '正在设置登录 Windows 后自动启动…',
		start: '正在启动 Crewly…',
		ready: '已就绪',
	},
	firstRunNote: '第一次启动需要几分钟，之后只需几秒。',
	failedTitle: 'Crewly 没能启动',
	failedHint: '请重试。如果一直失败，请把下面的详细信息发给我们。',
	retry: '重试',
	openLogs: '打开日志文件夹',
	copyDetails: '复制详细信息',
	copied: '已复制',
	trayOpen: '打开 Crewly',
	trayRestart: '重启 Crewly',
	trayStop: '停止 Crewly 并退出',
	trayLogs: '打开日志文件夹',
	trayQuit: '关闭窗口（Crewly 继续在后台运行）',
	trayTooltip: 'Crewly',
	stillRunning: 'Crewly 仍在后台运行。可以通过托盘图标打开或停止它。',
};

/**
 * Pick the texts for a locale.
 *
 * @param locale - e.g. `zh-CN`, `en-US`
 * @returns Chinese for any `zh` locale, else English
 */
export function stringsFor(locale: string): Strings {
	return locale.toLowerCase().startsWith('zh') ? zh : en;
}
