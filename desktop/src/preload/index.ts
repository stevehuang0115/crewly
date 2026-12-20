/**
 * Bridge for the splash screen only (`static/splash.html`). The Crewly
 * dashboard itself is loaded without any bridge.
 *
 * @module desktop/preload
 */

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('crewlyDesktop', {
	/** Texts and the current state, asked once when the page loads */
	init: (): Promise<unknown> => ipcRenderer.invoke('splash:init'),
	/** Called whenever the start-up moves on or fails */
	onState: (listener: (state: unknown) => void): void => {
		ipcRenderer.on('splash:state', (_event, state) => listener(state));
	},
	retry: (): void => ipcRenderer.send('splash:retry'),
	openLogs: (): void => ipcRenderer.send('splash:open-logs'),
	copyDetails: (): void => ipcRenderer.send('splash:copy-details'),
});
