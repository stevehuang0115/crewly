/**
 * Browser Routes
 *
 * Router configuration for Crewly in Chrome REST API endpoints.
 * These endpoints are called by the remote-browser skill to control
 * the user's Chrome browser via the WebSocket bridge.
 *
 * @module controllers/browser/browser.routes
 */

import { Router } from 'express';
import {
	getStatus,
	getInstances,
	connectProxy,
	navigate,
	screenshot,
	readText,
	getTabs,
	reloadExtension,
	execute,
	executeJs,
	click,
	fill,
	type,
	scroll,
	scrollInElement,
	hover,
	pressKey,
	getElement,
	waitForSelector,
	getCookies,
	getLocalStorage,
	getConsole,
	fullPageScreenshot,
	getInteractiveElements,
	searchText,
	listOptions,
	selectOption,
	setFileInput,
	bindTab,
	pinBrowser,
	unbindTab,
	getBindings,
	listBrowserSessions,
	getBrowserLiveEndpoint,
	getBrowserSession,
	getBrowserSessionFrame,
	getBrowserSessionFrameJson,
	askOwnerForBrowser,
	stopBrowserSession,
	takeBrowserControl,
	releaseBrowserControl,
	sendOwnerBrowserInput,
	resolveBrowserPending,
	watchCrewlyTabs,
} from './browser.controller.js';
import { BrowserBridgeService } from '../../services/browser/browser-bridge.service.js';
import { ownerOnly } from '../../middleware/caller-identity.middleware.js';

/** 403 for an agent on the owner's live-browser controls (#999: these had no caller check). */
const OWNER_ONLY_BROWSER = Object.freeze({
	success: false,
	code: 'agent_not_owner',
	error: 'Only the owner can stop, take over, hand back or answer a held action in a browser session.',
});

/** 403 for an agent driving a browser the owner took over. */
const OWNER_ONLY_BROWSER_INPUT = Object.freeze({
	success: false,
	code: 'agent_not_owner',
	error: 'Only the owner can drive a browser they have taken over. Agents use the normal browser tools.',
});

/**
 * Create the browser bridge router with all browser control endpoints.
 *
 * @returns Express router for /api/browser routes
 */
export function createBrowserRouter(): Router {
	const router = Router();
	// Know Crewly's own tab group from startup (crewly#1014): a writing call
	// with no bound tab is judged by the active tab in that group.
	watchCrewlyTabs(BrowserBridgeService.getInstance());

	// GET /api/browser/status — connection status (includes proxy + instances)
	router.get('/status', getStatus);

	// GET /api/browser/instances — list connected browser instances
	router.get('/instances', getInstances);
	// POST /api/browser/pin — remember which browser an agent (or this machine) uses
	router.post('/pin', pinBrowser);

	// POST /api/browser/proxy/connect — manually connect proxy to Cloud Relay
	router.post('/proxy/connect', connectProxy);

	// GET /api/browser/tabs — list open tabs
	router.get('/tabs', getTabs);

	// Reload the Chrome extension from the build on disk (applies an update remotely)
	router.post('/extension/reload', reloadExtension);

	// GET /api/browser/cookies — get cookies (optional ?domain=)
	router.get('/cookies', getCookies);

	// GET /api/browser/console — get console messages (optional ?clear=true)
	router.get('/console', getConsole);

	// POST /api/browser/navigate — navigate to URL
	router.post('/navigate', navigate);

	// POST /api/browser/screenshot — capture screenshot
	router.post('/screenshot', screenshot);

	// POST /api/browser/read-text — read page text
	router.post('/read-text', readText);

	// POST /api/browser/execute — execute safe predefined operations
	router.post('/execute', execute);

	// POST /api/browser/execute-js — execute arbitrary JavaScript code
	router.post('/execute-js', executeJs);

	// POST /api/browser/click — click element or coordinates
	router.post('/click', click);

	// POST /api/browser/fill — fill form field
	router.post('/fill', fill);

	// POST /api/browser/type — type text with delay
	router.post('/type', type);

	// POST /api/browser/scroll — scroll page
	router.post('/scroll', scroll);

	// POST /api/browser/scroll-in-element — scroll within element
	router.post('/scroll-in-element', scrollInElement);

	// POST /api/browser/hover — hover over element
	router.post('/hover', hover);

	// POST /api/browser/press-key — press keyboard key
	router.post('/press-key', pressKey);

	// POST /api/browser/get-element — get element info
	router.post('/get-element', getElement);

	// POST /api/browser/wait-for-selector — wait for element
	router.post('/wait-for-selector', waitForSelector);

	// POST /api/browser/local-storage — get local storage
	router.post('/local-storage', getLocalStorage);

	// POST /api/browser/full-page-screenshot — full page capture
	router.post('/full-page-screenshot', fullPageScreenshot);

	// POST /api/browser/get-interactive-elements — list interactive elements
	router.post('/get-interactive-elements', getInteractiveElements);

	// POST /api/browser/search-text — search for text on page
	router.post('/search-text', searchText);

	// POST /api/browser/list-options — list select options
	router.post('/list-options', listOptions);

	// POST /api/browser/select-option — select an option in a native <select>
	router.post('/select-option', selectOption);

	// POST /api/browser/set-file-input — set files on file input via CDP
	router.post('/set-file-input', setFileInput);

	// ----- Per-tab dispatch (§4.2) -----
	// POST /api/browser/bind — bind a fresh tab for the calling agent
	router.post('/bind', bindTab);
	// POST /api/browser/unbind — release the calling agent's bound tab
	router.post('/unbind', unbindTab);
	// GET /api/browser/bindings — diagnostic snapshot of all agent→tab bindings
	router.get('/bindings', getBindings);

	// Live browser view — what each agent is doing, and a recent picture of it.
	// The frame route returns image bytes for an <img> and is owner-surface
	// only; see BrowserSessionService for why frames never go anywhere else.
	router.get('/sessions', listBrowserSessions);
	// Before `/sessions/:id`: the portal asks where to open the live channel.
	router.get('/sessions/live-endpoint', getBrowserLiveEndpoint);
	router.get('/sessions/:id', getBrowserSession);
	router.get('/sessions/:id/frame', getBrowserSessionFrame);
	// JSON variant for callers reaching this instance over the relay, whose
	// REST passthrough cannot carry raw bytes.
	router.get('/sessions/:id/frame.json', getBrowserSessionFrameJson);
	router.post('/sessions/:id/stop', ownerOnly(OWNER_ONLY_BROWSER), stopBrowserSession);
	// The agent is stuck on something only the owner can do in the page: ask them, with a link that takes control.
	router.post('/ask-owner', askOwnerForBrowser);

	// Taking the wheel. While the owner holds it the agent is refused, so the
	// two can never drive the same page at once.
	router.post('/sessions/:id/take-control', ownerOnly(OWNER_ONLY_BROWSER), takeBrowserControl);
	router.post('/sessions/:id/release-control', ownerOnly(OWNER_ONLY_BROWSER), releaseBrowserControl);
	// The owner's own taps, text and keys while they hold the wheel — so an
	// owner on a phone can actually drive, not just lock the agent out.
	router.post('/sessions/:id/input', ownerOnly(OWNER_ONLY_BROWSER_INPUT), sendOwnerBrowserInput);
	router.post('/sessions/:id/pending/:pendingId', ownerOnly(OWNER_ONLY_BROWSER), resolveBrowserPending);

	return router;
}
