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
	const tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 }));
	tray.setToolTip(texts.trayTooltip);
	tray.setContextMenu(
		Menu.buildFromTemplate([
			{ label: texts.trayOpen, click: actions.open },
			{ label: texts.trayRestart, click: actions.restart },
			{ label: texts.trayLogs, click: actions.openLogs },
			{ type: 'separator' },
			{ label: texts.trayQuit, click: actions.quit },
			{ label: texts.trayStop, click: actions.stopAndQuit },
		]),
	);
	tray.on('click', actions.open);
	return tray;
}
