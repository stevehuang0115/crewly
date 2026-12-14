/**
 * Screencast events from the Chrome extension
 * (specs/2026-12-14-live-browser-stream.md, section 1).
 *
 * The extension sends them unasked, on whichever connection started the
 * screencast: the direct socket or the relay. Both arrive here.
 */

import { getBrowserSessions } from './browser-session.service.js';

/**
 * Take a message from the extension if it is a screencast event.
 *
 * @param msg - Parsed message
 * @returns True when it was a screencast event (handled, even if ignored)
 */
export function handleBrowserStreamEvent(msg: unknown): boolean {
	const event = msg as { type?: unknown; event?: unknown; tabId?: unknown; data?: unknown; metadata?: unknown; reason?: unknown } | null;
	if (typeof event !== 'object' || event === null || event.type !== 'event') return false;
	if (typeof event.tabId !== 'number') return false;

	if (event.event === 'screencastFrame') {
		if (typeof event.data === 'string') {
			const metadata = (typeof event.metadata === 'object' && event.metadata !== null ? event.metadata : {}) as {
				deviceWidth?: unknown;
				deviceHeight?: unknown;
			};
			getBrowserSessions().ingestStreamFrame({
				tabId: event.tabId,
				data: event.data,
				metadata: {
					...(typeof metadata.deviceWidth === 'number' ? { deviceWidth: metadata.deviceWidth } : {}),
					...(typeof metadata.deviceHeight === 'number' ? { deviceHeight: metadata.deviceHeight } : {}),
				},
			});
		}
		return true;
	}
	if (event.event === 'screencastEnded') {
		getBrowserSessions().noteStreamEnded(event.tabId, typeof event.reason === 'string' ? event.reason : undefined);
		return true;
	}
	return false;
}
