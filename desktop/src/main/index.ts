/**
 * Crewly Desktop: the window and tray icon around a Crewly that runs as the
 * user's background service.
 *
 * On start the app makes sure Crewly is installed and running
 * ({@link ensureCrewly}), showing each step on a splash screen, then loads the
 * dashboard from `http://localhost:8787`. Closing the window hides it; Crewly
 * and its agents keep running, also after the app quits. Choosing an agent
 * tool, signing in to a subscription or entering an API key all happen in
 * the dashboard.
 *
 * On macOS there is no background service: the app starts Crewly itself and
 * stops it when the app quits (closing the window only hides it). A Crewly
 * that already runs on the port is opened as it is and left running. Two
 * variables move the app for a test or a second copy: `CREWLY_DESKTOP_PORT`
 * (the port) and `CREWLY_DESKTOP_HOME` (the folder used as the home folder).
 *
 * @module desktop/main
 */

import { BrowserWindow, Menu, type Tray, app, clipboard, ipcMain, nativeTheme, shell } from 'electron';
import { firstUrl, testOpenUrl } from './ide';
import * as fs from 'fs';
import * as path from 'path';
import { ownBackendPid, stopOwnBackend } from './mac-backend';
import { RUNTIME, StartupError, type Step, crewlyCli, ensureCrewly, runtimePaths, stopCrewly, tailFile } from './runtime';
import { BRAND_NAMES, SETTINGS_DIR, brandOfAppName, brandText } from './brand';
import { stringsFor } from './strings';
import { createTray } from './tray';

/** What the splash screen shows. */
interface SplashState {
	step: Step;
	firstRun: boolean;
	/** How far the unpacking is, 0 to 1; absent or null when not known */
	progress?: number | null;
	error?: string;
}

// Windows starts the app inside its install folder, and every process Crewly
// starts inherits that as its working directory. A folder that is some
// process's working directory cannot be deleted, so the uninstaller would
// leave it behind. Work from the user's home folder instead.
const mac = process.platform === 'darwin';
// macOS only: another folder to use as the home folder (the build's own test, a second copy next to the real one).
const homeOverride = mac && process.env.CREWLY_DESKTOP_HOME ? path.resolve(process.env.CREWLY_DESKTOP_HOME) : null;
const home = homeOverride ?? app.getPath('home');
if (homeOverride) {
	fs.mkdirSync(homeOverride, { recursive: true });
	// Its own window settings and its own "already open" lock, apart from the real app's.
	app.setPath('userData', path.join(homeOverride, 'Library', 'Application Support', 'crewly'));
}
/** The name this build goes by (its product name). */
const brand = brandOfAppName(app.getName());
if (!homeOverride && brand !== 'crewly') {
	// Under another name the app would get a settings folder and an "already
	// open" lock of its own, and run beside the copy installed under the first
	// name. Keep both where they were.
	app.setPath('userData', path.join(app.getPath('appData'), SETTINGS_DIR));
}
try {
	process.chdir(home);
} catch {
	// Keep the folder Windows chose.
}

const localAppData = mac ? path.join(home, 'Library', 'Application Support') : process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
const paths = runtimePaths(process.resourcesPath, localAppData, home);
const splashFile = path.join(__dirname, '..', '..', 'static', 'splash.html');
const iconFile = path.join(__dirname, '..', '..', 'build', 'icon.png');

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let starting = false;
let toldAboutTray = false;
/** macOS: the Crewly the app started has been stopped, so the quit may go on. */
let backendStopped = false;
let state: SplashState = { step: 'check', firstRun: !fs.existsSync(paths.stamp) };

/** Append a line to the app's own log. */
function log(line: string): void {
	try {
		fs.mkdirSync(path.dirname(paths.desktopLog), { recursive: true });
		fs.appendFileSync(paths.desktopLog, `${new Date().toISOString()} ${line}\n`);
	} catch {
		// the log is best-effort
	}
}

/** Whether a URL is the Crewly dashboard. */
function isDashboard(url: string): boolean {
	return url.startsWith(`${RUNTIME.URL}/`) || url === RUNTIME.URL || url.startsWith(`http://127.0.0.1:${RUNTIME.PORT}/`);
}

/** Whether a page is our splash screen (the only page allowed to use the bridge). */
function isSplash(url: string): boolean {
	return url.startsWith('file:') && url.endsWith('/splash.html');
}

function setState(next: SplashState): void {
	state = next;
	if (window && isSplash(window.webContents.getURL())) window.webContents.send('splash:state', state);
}

function showWindow(): void {
	if (!window) return;
	if (window.isMinimized()) window.restore();
	window.show();
	window.focus();
}

/** Text for the error screen: the failing step, the reason and the log tails. */
function failureDetails(error: unknown): string {
	const step = error instanceof StartupError ? error.step : state.step;
	const message = brandText(error instanceof Error ? error.message : String(error), brand);
	return [
		`${BRAND_NAMES[brand]} Desktop ${app.getVersion()} · step: ${step}`,
		message,
		'',
		`--- ${paths.serviceLog} ---`,
		tailFile(paths.serviceLog, 30) || '(empty)',
		'',
		`--- ${paths.desktopLog} ---`,
		tailFile(paths.desktopLog, 20) || '(empty)',
	].join('\n');
}

/** Install or start Crewly as needed, then show the dashboard. */
async function startup(): Promise<void> {
	if (starting || quitting || !window) return;
	starting = true;
	const firstRun = !fs.existsSync(paths.stamp);
	try {
		if (!isSplash(window.webContents.getURL())) await window.loadFile(splashFile);
		setState({ step: 'check', firstRun });
		let logged: string | null = null;
		const began = Date.now();
		await ensureCrewly(paths, (step, detail, progress) => {
			// One log line per step (with the seconds since the start), not one per percent.
			if (step !== logged) {
				logged = step;
				log(`step ${step}${detail ? ` (${detail})` : ''} +${Math.round((Date.now() - began) / 1000)}s`);
			}
			setState({ step, firstRun, progress });
		});
		// The new Crewly when this computer has it, else the dashboard.
		await window.loadURL(testOpenUrl(RUNTIME.URL, process.env.CREWLY_DESKTOP_OPEN) ?? (await firstUrl(RUNTIME.URL)));
		void screenshotForTests();
	} catch (error) {
		log(`failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
		setState({ step: state.step, firstRun, error: failureDetails(error) });
	} finally {
		starting = false;
	}
}

/**
 * For the installer's automated test only: when CREWLY_DESKTOP_SCREENSHOT
 * names a file, save a picture of the dashboard there a few seconds after it
 * loads, so the test can show what a new user sees.
 */
async function screenshotForTests(): Promise<void> {
	const file = process.env.CREWLY_DESKTOP_SCREENSHOT;
	if (!file || !window) return;
	try {
		await new Promise((resolve) => setTimeout(resolve, 12_000));
		const image = await window.webContents.capturePage();
		fs.writeFileSync(file, image.toPNG());
		log(`screenshot saved (${window.webContents.getURL()}, title "${window.webContents.getTitle()}")`);
	} catch (error) {
		log(`screenshot failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function createWindow(): void {
	window = new BrowserWindow({
		width: 1320,
		height: 880,
		minWidth: 900,
		minHeight: 600,
		title: BRAND_NAMES[brand],
		icon: iconFile,
		autoHideMenuBar: true,
		// Same colours as the splash screen, so the window is not a white rectangle while the first page loads.
		backgroundColor: nativeTheme.shouldUseDarkColors ? '#111317' : '#ffffff',
		webPreferences: { preload: path.join(__dirname, '..', 'preload', 'index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
	});

	// Links that leave the dashboard (sign-in pages, docs) open in the user's browser.
	window.webContents.setWindowOpenHandler(({ url }) => {
		if (isDashboard(url)) return { action: 'allow' };
		if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
		return { action: 'deny' };
	});
	window.webContents.on('will-navigate', (event, url) => {
		if (isDashboard(url) || isSplash(url)) return;
		event.preventDefault();
		if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
	});
	// Crewly went away under the page (an update, a restart): wait for it on the splash screen.
	window.webContents.on('did-finish-load', () => {
		const url = window?.webContents.getURL() ?? '';
		if (isDashboard(url)) log(`dashboard loaded (${url})`);
	});
	window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
		if (!isMainFrame || !isDashboard(url)) return;
		log(`dashboard failed to load (${code} ${description})`);
		void startup();
	});

	window.on('close', (event) => {
		if (quitting) return;
		event.preventDefault();
		window?.hide();
		// Balloons are a Windows thing; on macOS the app stays in the Dock and the menu bar.
		if (!toldAboutTray && tray && !mac) {
			toldAboutTray = true;
			tray.displayBalloon({ title: BRAND_NAMES[brand], content: stringsFor(app.getLocale(), process.platform, brand).stillRunning, iconType: 'info' });
		}
	});
	window.on('closed', () => {
		window = null;
	});
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.setAppUserModelId('com.crewly.desktop');
	app.on('second-instance', showWindow);
	// macOS: a click on the Dock icon brings the hidden window back.
	app.on('activate', showWindow);

	app.whenReady().then(() => {
		const texts = stringsFor(app.getLocale(), process.platform, brand);
		log(`started ${app.getVersion()} (${process.platform} ${process.arch}), runtime at ${paths.rt}`);
		Menu.setApplicationMenu(
			Menu.buildFromTemplate([
				// macOS: the menu named after the app, with About and Quit.
				...(mac ? [{ role: 'appMenu' as const }] : []),
				{ role: 'editMenu' },
				{ role: 'viewMenu' },
				{ role: 'windowMenu' },
			]),
		);

		const fromSplash = (event: { sender: { getURL: () => string } }): boolean => isSplash(event.sender.getURL());
		ipcMain.handle('splash:init', (event) => (fromSplash(event) ? { texts, state } : null));
		ipcMain.on('splash:retry', (event) => {
			if (fromSplash(event)) void startup();
		});
		ipcMain.on('splash:open-logs', (event) => {
			if (fromSplash(event)) void shell.openPath(path.dirname(paths.serviceLog));
		});
		ipcMain.on('splash:copy-details', (event) => {
			if (fromSplash(event) && state.error) clipboard.writeText(state.error);
		});

		createWindow();
		tray = createTray(iconFile, texts, {
			open: showWindow,
			restart: () => {
				void (async () => {
					showWindow();
					if (window) await window.loadFile(splashFile);
					setState({ step: 'stop', firstRun: false });
					await stopCrewly(paths);
					await startup();
				})();
			},
			stopAndQuit: () => {
				void (async () => {
					log('stop and quit');
					if (fs.existsSync(paths.cli)) await crewlyCli(paths, ['stop']);
					quitting = true;
					app.quit();
				})();
			},
			openLogs: () => void shell.openPath(path.dirname(paths.serviceLog)),
			quit: () => {
				quitting = true;
				app.quit();
			},
		});
		void startup();
	});

	// The tray keeps the app alive with the window hidden.
	app.on('window-all-closed', () => undefined);
	app.on('before-quit', (event) => {
		quitting = true;
		// macOS: the Crewly this app started stops with the app. One that was
		// started another way is not ours (no pid on record) and keeps running.
		if (!mac || backendStopped || ownBackendPid(paths) === null) return;
		event.preventDefault();
		log('quit: stopping the Crewly this app started');
		void stopOwnBackend(paths)
			.catch((error: unknown) => log(`quit: stop failed: ${error instanceof Error ? error.message : String(error)}`))
			.then(() => {
				backendStopped = true;
				log('quit: Crewly stopped');
				app.quit();
			});
	});
	// A plain `kill` (or a logout that signals the app) quits the same way, so Crewly is stopped too.
	if (mac) {
		for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(name, () => app.quit());
	}
}
