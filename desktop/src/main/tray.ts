/**
 * The tray icon and its menu.
 *
 * @module desktop/main/tray
 */

import { Menu, Tray, nativeImage } from 'electron';
import type { Strings } from './strings';

/** What the tray menu can do. */
export interface TrayActions {
	open: () => void;
	restart: () => void;
	stopAndQuit: () => void;
	openLogs: () => void;
	quit: () => void;
}

/**
 * Create the tray icon.
 *
 * @param iconPath - PNG used for the icon
 * @param texts - Menu texts
 * @param actions - Menu handlers
 * @returns The tray
 */
export function createTray(iconPath: string, texts: Strings, actions: TrayActions): Tray {
	const mac = process.platform === 'darwin';
	// The macOS menu bar is 22 points high; 18 is the usual size of an icon in it.
	const size = mac ? 18 : 16;
	const tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: size, height: size }));
	tray.setToolTip(texts.trayTooltip);
	tray.setContextMenu(
		Menu.buildFromTemplate([
			{ label: texts.trayOpen, click: actions.open },
			{ label: texts.trayRestart, click: actions.restart },
			{ label: texts.trayLogs, click: actions.openLogs },
			{ type: 'separator' },
			{ label: texts.trayQuit, click: actions.quit },
			// On macOS quitting the app already stops the Crewly it started.
			...(mac ? [] : [{ label: texts.trayStop, click: actions.stopAndQuit }]),
		]),
	);
	// On macOS a click on the icon opens the menu itself.
	if (!mac) tray.on('click', actions.open);
	return tray;
}
