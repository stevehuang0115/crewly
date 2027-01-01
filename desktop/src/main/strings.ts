/**
 * Texts of the desktop shell, in English and Chinese.
 *
 * @module desktop/main/strings
 */

import { BRAND_NAMES, type BrandId, brandText } from './brand';
import type { Step } from './runtime';

/** Every text the shell shows. */
export interface Strings {
	/** The product's name, for the splash heading and window titles */
	appName: string;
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

const en: Omit<Strings, 'appName'> = {
	steps: {
		check: 'Checking what is installed…',
		stop: 'Stopping the running Crewly to update it…',
		unpack: 'Setting up Node.js, Git Bash and Crewly…',
		service: 'Registering Crewly to start when you sign in…',
		start: 'Starting Crewly…',
		ready: 'Ready',
	},
	firstRunNote: 'The first start sets up everything Crewly needs. It usually takes a few minutes, up to ten on a slow disk or while antivirus scans the new files. Later starts take seconds.',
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

const zh: Omit<Strings, 'appName'> = {
	steps: {
		check: '正在检查已安装的内容…',
		stop: '正在停止运行中的 Crewly 以便更新…',
		unpack: '正在准备 Node.js、Git Bash 和 Crewly…',
		service: '正在设置登录 Windows 后自动启动…',
		start: '正在启动 Crewly…',
		ready: '已就绪',
	},
	firstRunNote: '第一次启动要准备好 Crewly 需要的全部组件，通常几分钟；磁盘较慢或杀毒软件扫描新文件时最长约十分钟。之后启动只需几秒。',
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

/** Texts replaced on one platform. */
type MacTexts = Partial<Omit<Strings, 'steps'>> & { steps: Partial<Strings['steps']> };

/** What reads differently on macOS: nothing but Node.js and Crewly is set up, and quitting the app stops Crewly. */
const macEn: MacTexts = {
	steps: {
		stop: 'Stopping Crewly…',
		unpack: 'Setting up Node.js and Crewly…',
	},
	firstRunNote: 'The first start sets up everything Crewly needs. It usually takes under a minute. Later starts take seconds.',
	trayQuit: 'Quit Crewly',
	stillRunning: 'Crewly keeps running while the app is open. Quit the app to stop it.',
};

const macZh: MacTexts = {
	steps: {
		stop: '正在停止 Crewly…',
		unpack: '正在准备 Node.js 和 Crewly…',
	},
	firstRunNote: '第一次启动要准备好 Crewly 需要的全部组件，通常不到一分钟。之后启动只需几秒。',
	trayQuit: '退出 Crewly',
	stillRunning: '应用开着时 Crewly 一直运行。退出应用即可停止它。',
};

/**
 * Pick the texts for a locale and platform.
 *
 * @param locale - e.g. `zh-CN`, `en-US`
 * @param platform - Platform the app runs on
 * @returns Chinese for any `zh` locale, else English; with the macOS wording on macOS
 */
export function stringsFor(locale: string, platform: string = process.platform, brand: BrandId = 'crewly'): Strings {
	const chinese = locale.toLowerCase().startsWith('zh');
	const base = chinese ? zh : en;
	const mac = chinese ? macZh : macEn;
	const texts: Omit<Strings, 'appName'> = platform !== 'darwin' ? base : { ...base, ...mac, steps: { ...base.steps, ...mac.steps } };
	const named = (value: string): string => brandText(value, brand);
	const steps = Object.fromEntries(Object.entries(texts.steps).map(([step, text]) => [step, named(text)])) as Record<Step, string>;
	const rest = Object.fromEntries(Object.entries(texts).filter(([key]) => key !== 'steps').map(([key, text]) => [key, named(text as string)])) as Omit<Strings, 'appName' | 'steps'>;
	return { ...rest, steps, appName: BRAND_NAMES[brand] };
}
