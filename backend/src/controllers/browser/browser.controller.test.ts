/**
 * Tests for Browser Controller
 *
 * Covers the original 503-when-disconnected surface AND the M2 per-tab
 * dispatch handlers (`/bind`, `/unbind`, `/bindings`) plus the tabId
 * resolution priority threading agentSession through to the bridge.
 *
 * @module controllers/browser/browser.controller.test
 */

import express from 'express';
import request from 'supertest';
import { createBrowserRouter } from './browser.routes.js';
import { commandTimeoutFor, classifyDispatchFailure, classifyExtensionFailure, clearOwnerViewportCache } from './browser.controller.js';
import {
	BrowserBridgeService,
	type BrowserCommandResponse,
} from '../../services/browser/browser-bridge.service.js';
import { TaskPoolService } from '../../services/task-pool/task-pool.service.js';
import { ownerUnlessAgentForTests } from '../../middleware/caller-identity.testing.js';
import { BROWSER_BRIDGE_CONSTANTS, BROWSER_OWNER_INPUT_CONSTANTS } from '../../constants.js';

// Mock the task pool so agentGoal auto-derive is deterministic: by default no
// active claim → no derived goal (keeps tests that don't care unaffected).
// Individual tests override getInstance to simulate a claimed work item.
jest.mock('../../services/task-pool/task-pool.service.js', () => ({
	TaskPoolService: {
		getInstance: jest.fn(() => ({
			getClaimService: () => ({ getActiveClaimByAgent: jest.fn().mockResolvedValue(undefined) }),
			findWorkItem: jest.fn().mockResolvedValue(null),
		})),
	},
}));

// Mock logger. `info` is shared so the dispatch log line can be asserted.
const mockLogInfo = jest.fn();
const mockLogWarn = jest.fn();
jest.mock('../../services/core/logger.service.js', () => ({
	LoggerService: {
		getInstance: () => ({
			createComponentLogger: () => ({
				info: (...args: unknown[]) => mockLogInfo(...args),
				warn: (...args: unknown[]) => mockLogWarn(...args),
				error: jest.fn(),
				debug: jest.fn(),
			}),
		}),
	},
}));

// Mock ws module (not needed for controller tests but required by service import)
jest.mock('ws', () => ({
	WebSocketServer: jest.fn(() => ({
		on: jest.fn(),
		close: jest.fn(),
	})),
	WebSocket: { OPEN: 1, CLOSED: 3 },
}));

describe('Browser Controller', () => {
	let app: express.Application;

	beforeEach(() => {
		BrowserBridgeService.resetInstance();
		app = express();
		app.use(ownerUnlessAgentForTests);
		app.use(express.json());
		app.use('/api/browser', createBrowserRouter());
	});

	afterEach(() => {
		BrowserBridgeService.resetInstance();
	});

	describe('GET /api/browser/status', () => {
		it('should return disconnected status when no Chrome Extension is connected', async () => {
			const res = await request(app).get('/api/browser/status');
			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({
				connected: false,
				clientCount: 0,
				wsPath: '/ws/browser',
			});
		});

		// REGRESSION (2026-05-28 browser-relay fix): TRANSPORT-HONESTY +
		// STATUS-DISTINCTION invariants. The status payload must name the
		// browser transport ('cloud-relay-ws') and report a single canonical
		// `drivable` predicate, so a caller can never read "cloud connected"
		// as "a browser is drivable". With no browser registered, drivable is
		// false even though the response is otherwise well-formed.
		it('reports transport-tagged, honest drivability (drivable=false with no browser)', async () => {
			const res = await request(app).get('/api/browser/status');
			expect(res.status).toBe(200);
			expect(res.body.transport).toBe('cloud-relay-ws');
			expect(res.body.drivable).toBe(false);
			// drivable must mirror proxy.available — one source of truth.
			expect(res.body.drivable).toBe(res.body.proxy.available);
			// No browser → no instances surfaced.
			expect(res.body.instances).toEqual([]);
		});
	});

	describe('POST /api/browser/navigate', () => {
		it('should return 503 when no Chrome Extension is connected', async () => {
			const res = await request(app)
				.post('/api/browser/navigate')
				.send({ url: 'https://example.com' });
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('NO_BROWSER_CLIENT');
		});
	});

	describe('POST /api/browser/screenshot', () => {
		it('should return 503 when no Chrome Extension is connected', async () => {
			const res = await request(app).post('/api/browser/screenshot');
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('NO_BROWSER_CLIENT');
		});
	});

	describe('wait-for-selector honours the caller timeout', () => {
		it('does not cut a 45000ms wait at the 30000ms default', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const sendSpy = jest
				.spyOn(bridge, 'sendCommand')
				.mockResolvedValue({ id: 'w1', success: true, result: {} } as Awaited<ReturnType<typeof bridge.sendCommand>>);
			await request(app).post('/api/browser/wait-for-selector').send({ selector: '#x', timeout: 45000 });
			expect(sendSpy.mock.calls[0][2]).toBe(50000);
		});

		it('caps a huge timeout at the named maximum', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const sendSpy = jest
				.spyOn(bridge, 'sendCommand')
				.mockResolvedValue({ id: 'w2', success: true, result: {} } as Awaited<ReturnType<typeof bridge.sendCommand>>);
			await request(app).post('/api/browser/wait-for-selector').send({ selector: '#x', timeout: 99999999 });
			expect(sendSpy.mock.calls[0][2]).toBe(BROWSER_BRIDGE_CONSTANTS.MAX_COMMAND_TIMEOUT_MS);
		});

		it('never goes below the default and ignores junk values', () => {
			expect(commandTimeoutFor(1000)).toBe(30000);
			expect(commandTimeoutFor('45000')).toBe(50000);
			expect(commandTimeoutFor(undefined)).toBeUndefined();
			expect(commandTimeoutFor('abc')).toBeUndefined();
			expect(commandTimeoutFor(-5)).toBeUndefined();
		});
	});

	describe('screenshot timeouts and honest failure reasons (crewly#1080)', () => {
		it('gives screenshots a longer command timeout than the default', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const sendSpy = jest
				.spyOn(bridge, 'sendCommand')
				.mockResolvedValue({ id: 's1', success: true, result: {} } as Awaited<ReturnType<typeof bridge.sendCommand>>);
			await request(app).post('/api/browser/screenshot');
			expect(sendSpy.mock.calls[0][2]).toBe(90000);
			await request(app).post('/api/browser/full-page-screenshot');
			expect(sendSpy.mock.calls[1][2]).toBe(90000);
		});

		it('answers 504 BROWSER_COMMAND_TIMEOUT, not NO_BROWSER_CLIENT, when a connected browser times out', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			jest.spyOn(bridge, 'sendCommand').mockRejectedValue(new Error("Command 'screenshot' timed out after 90000ms"));
			const res = await request(app).post('/api/browser/screenshot');
			expect(res.status).toBe(504);
			expect(res.body.code).toBe('BROWSER_COMMAND_TIMEOUT');
			expect(res.body.error).toMatch(/connected but did not answer/);
		});

		it('classifies dispatch failures', () => {
			expect(classifyDispatchFailure('click', [])).toMatchObject({ status: 503, code: 'NO_BROWSER_CLIENT' });
			expect(classifyDispatchFailure('screenshot', ["direct-ws: Command 'screenshot' timed out after 1ms", "proxy-relay: Browser command 'screenshot' timed out after 1ms"])).toMatchObject({
				status: 504,
				code: 'BROWSER_COMMAND_TIMEOUT',
			});
			expect(classifyDispatchFailure('screenshot', ['proxy-relay: Max payload size exceeded'])).toMatchObject({ status: 413, code: 'BROWSER_PAYLOAD_TOO_LARGE' });
			expect(classifyDispatchFailure('screenshot', ["proxy-relay: Browser extension disconnected while capturing 'screenshot': the result was probably too large for the relay's 1 MiB frame limit."])).toMatchObject({ status: 413, code: 'BROWSER_PAYLOAD_TOO_LARGE' });
			expect(classifyDispatchFailure('screenshot', ['direct-ws: socket closed'])).toMatchObject({ status: 503, code: 'NO_BROWSER_CLIENT' });
		});

		it('status says how a browser is drivable', async () => {
			const res = await request(app).get('/api/browser/status');
			expect(res.body.drivableVia).toBeNull();
			expect(res.body.drivableNote).toMatch(/clientCount/);
		});
	});

	describe('POST /api/browser/read-text', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app)
				.post('/api/browser/read-text')
				.send({});
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('NO_BROWSER_CLIENT');
		});
	});

	describe('GET /api/browser/tabs', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app).get('/api/browser/tabs');
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('NO_BROWSER_CLIENT');
		});
	});

	describe('POST /api/browser/click', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app)
				.post('/api/browser/click')
				.send({ selector: '#btn' });
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('NO_BROWSER_CLIENT');
		});

		// -------------------------------------------------------------------
		// Fix B / Layered Click Dispatch — backend response-shape audit (T5)
		// -------------------------------------------------------------------
		//
		// Trace findings (Max, 2026-05-02):
		//
		// PATH:  remote-browser skill → POST /api/browser/click
		//          → browser.controller.ts::click (L393)
		//            → sendToolCommand(req, res, 'click', req.body)
		//              → BrowserBridgeService.sendCommand (direct WS)
		//                | OR BrowserProxyService.sendCommand (proxy)
		//                | OR BrowserRelayAdapter.sendViaRelay (relay)
		//          → Chrome Extension processes layeredClick(...)
		//          → Extension WS reply → handleMessage / handleRelayPayload
		//            → pending.resolve(msg as BrowserCommandResponse)
		//          → res.json(result) in sendToolCommand
		//
		// CONCLUSION: the backend is a transparent pass-through.
		//
		//   1. browser.controller.ts forwards req.body verbatim — no field
		//      whitelist on the request side.
		//   2. BrowserBridgeService.handleMessage (L355–362) calls
		//      `pending.resolve(msg as BrowserCommandResponse)` — the `as`
		//      cast is type-only; JS preserves all extra fields on the
		//      parsed JSON object.
		//   3. BrowserProxyService.handleRelayPayload (L683–704) and
		//      BrowserRelayAdapter.handleRelayResponse (L192–212) use the
		//      same pattern.
		//   4. sendToolCommand calls `res.json(result)` with the whole
		//      BrowserCommandResponse object on every successful path.
		//
		// Therefore the new fields introduced by layeredClick — `layer`,
		// `verified`, `attempts[]`, `totalDurationMs` — flow end-to-end
		// without modification. There is NO `messaging/relay-bridge.service.ts`
		// allowlist as the spec suspected; that file does not exist (the
		// suspected path is the WS-relay path through the three services
		// listed above, none of which strip fields).
		//
		// CAPS: per spec §7 risks, `attempts.length ≤ 3` and `error` strings
		// truncated to 200 chars are enforced at the EXTENSION boundary, not
		// here. The backend trusts whatever the extension sends.
		describe('Fix B layered-click response shape', () => {
			it('preserves layer / verified / attempts / totalDurationMs end-to-end', async () => {
				const bridge = BrowserBridgeService.getInstance();
				markBridgeConnected(bridge);

				// Realistic layered-click result nested under .result, matching
				// the existing extension wrapper pattern (see selectOption test).
				const layeredResult = {
					clicked: true,
					verified: true,
					layer: 'L1_CDP_POINTER' as const,
					attempts: [
						{
							layer: 'L1_CDP_POINTER' as const,
							verifierResult: 'pass' as const,
							durationMs: 47,
						},
					],
					totalDurationMs: 252,
					selector: '[data-qa="manifest-textarea"]',
					tag: 'BUTTON',
				};

				jest.spyOn(bridge, 'sendCommand').mockResolvedValue({
					id: 'click-1',
					success: true,
					result: layeredResult,
				} as Awaited<ReturnType<typeof bridge.sendCommand>>);

				const res = await request(app)
					.post('/api/browser/click')
					.send({
						selector: '[data-qa="manifest-textarea"]',
						expectAfter: '[data-qa="manifest-modal-open"]',
					});

				expect(res.status).toBe(200);
				expect(res.body).toMatchObject({
					id: 'click-1',
					success: true,
					result: {
						clicked: true,
						verified: true,
						layer: 'L1_CDP_POINTER',
						totalDurationMs: 252,
					},
				});
				// attempts array preserved with full shape — this is the
				// canonical regression: relay/bridge MUST NOT strip array fields.
				expect(Array.isArray(res.body.result.attempts)).toBe(true);
				expect(res.body.result.attempts).toHaveLength(1);
				expect(res.body.result.attempts[0]).toEqual({
					layer: 'L1_CDP_POINTER',
					verifierResult: 'pass',
					durationMs: 47,
				});
				// Other optional fields preserved
				expect(res.body.result.selector).toBe('[data-qa="manifest-textarea"]');
				expect(res.body.result.tag).toBe('BUTTON');
			});

			it('preserves a multi-attempt failure shape with error strings', async () => {
				const bridge = BrowserBridgeService.getInstance();
				markBridgeConnected(bridge);

				// Worst case: all three layers ran, all failed. Verifies that
				// the backend forwards every attempt and the error strings.
				const layeredResult = {
					clicked: false,
					verified: false,
					layer: null,
					attempts: [
						{ layer: 'L1_CDP_POINTER', verifierResult: 'fail', durationMs: 250 },
						{ layer: 'L2_MAIN_WORLD', error: 'tab not focused', durationMs: 30 },
						{ layer: 'L3_RAW_DOM_BURST', verifierResult: 'fail', durationMs: 120 },
					],
					totalDurationMs: 412,
					selector: '#nope',
				};

				jest.spyOn(bridge, 'sendCommand').mockResolvedValue({
					id: 'click-2',
					success: true, // domain failure — transport still succeeded
					result: layeredResult,
				} as Awaited<ReturnType<typeof bridge.sendCommand>>);

				const res = await request(app)
					.post('/api/browser/click')
					.send({ selector: '#nope', verifier: { kind: 'mutation' } });

				expect(res.status).toBe(200); // domain failure ≠ HTTP error
				expect(res.body.result.clicked).toBe(false);
				expect(res.body.result.verified).toBe(false);
				expect(res.body.result.layer).toBeNull();
				expect(res.body.result.attempts).toHaveLength(3);
				// Layer order preserved
				expect(res.body.result.attempts.map((a: { layer: string }) => a.layer)).toEqual([
					'L1_CDP_POINTER',
					'L2_MAIN_WORLD',
					'L3_RAW_DOM_BURST',
				]);
				// Error string from L2 preserved verbatim
				expect(res.body.result.attempts[1].error).toBe('tab not focused');
				expect(res.body.result.totalDurationMs).toBe(412);
			});

			it('forwards new opt-in params (expectAfter / verifier / layers / reactIdleQuietMs) verbatim to the extension', async () => {
				const bridge = BrowserBridgeService.getInstance();
				markBridgeConnected(bridge);
				const sendSpy = jest
					.spyOn(bridge, 'sendCommand')
					.mockResolvedValue({
						id: 'click-3',
						success: true,
						result: { clicked: true, verified: true, layer: 'L2_MAIN_WORLD', attempts: [], totalDurationMs: 80 },
					} as Awaited<ReturnType<typeof bridge.sendCommand>>);

				const reqBody = {
					selector: '#combo',
					expectAfter: '[role="listbox"]',
					verifier: { kind: 'selector', expectAfter: '[role="listbox"]', timeoutMs: 500 },
					layers: ['L2_MAIN_WORLD', 'L3_RAW_DOM_BURST'],
					reactIdleQuietMs: 250,
					reactIdleMaxWaitMs: 1500,
				};

				const res = await request(app).post('/api/browser/click').send(reqBody);

				expect(res.status).toBe(200);
				expect(sendSpy).toHaveBeenCalledTimes(1);
				expect(sendSpy.mock.calls[0][0]).toBe('click');
				// All new params reach the extension untouched.
				expect(sendSpy.mock.calls[0][1]).toEqual(expect.objectContaining(reqBody));
			});
		});
	});

	describe('POST /api/browser/execute', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app)
				.post('/api/browser/execute')
				.send({ code: 'document.title' });
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('NO_BROWSER_CLIENT');
		});
	});

	describe('GET /api/browser/cookies', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app).get('/api/browser/cookies');
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('NO_BROWSER_CLIENT');
		});
	});

	describe('GET /api/browser/console', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app).get('/api/browser/console');
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('NO_BROWSER_CLIENT');
		});
	});

	describe('POST /api/browser/fill', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app)
				.post('/api/browser/fill')
				.send({ selector: '#input', value: 'hello' });
			expect(res.status).toBe(503);
		});
	});

	describe('POST /api/browser/hover', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app)
				.post('/api/browser/hover')
				.send({ selector: '#link' });
			expect(res.status).toBe(503);
		});
	});

	describe('POST /api/browser/full-page-screenshot', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app).post('/api/browser/full-page-screenshot');
			expect(res.status).toBe(503);
		});
	});

	describe('POST /api/browser/search-text', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app)
				.post('/api/browser/search-text')
				.send({ text: 'hello' });
			expect(res.status).toBe(503);
		});
	});

	describe('POST /api/browser/select-option', () => {
		it('should return 503 when not connected', async () => {
			const res = await request(app)
				.post('/api/browser/select-option')
				.send({ selector: '#level', value: 'opt2' });
			expect(res.status).toBe(503);
		});

		it('forwards selector + value through sendCommand as the selectOption tool', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const sendSpy = jest
				.spyOn(bridge, 'sendCommand')
				.mockResolvedValue({
					id: 'sel-1',
					success: true,
					result: { selectedValue: 'opt2', selectedText: 'Option 2' },
				} as Awaited<ReturnType<typeof bridge.sendCommand>>);

			const res = await request(app)
				.post('/api/browser/select-option')
				.send({ selector: '#level', value: 'opt2' });

			expect(res.status).toBe(200);
			expect(sendSpy).toHaveBeenCalledTimes(1);
			expect(sendSpy.mock.calls[0][0]).toBe('selectOption');
			expect(sendSpy.mock.calls[0][1]).toEqual(
				expect.objectContaining({ selector: '#level', value: 'opt2' }),
			);
		});

		it('accepts label / index / strategy alternatives in the body', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const sendSpy = jest
				.spyOn(bridge, 'sendCommand')
				.mockResolvedValue({
					id: 'sel-2',
					success: true,
					result: { selectedValue: '', selectedText: '' },
				} as Awaited<ReturnType<typeof bridge.sendCommand>>);

			await request(app)
				.post('/api/browser/select-option')
				.send({ selector: '#level', label: 'Beginner', strategy: 'aria' });
			expect(sendSpy.mock.calls[0][1]).toEqual(
				expect.objectContaining({
					selector: '#level',
					label: 'Beginner',
					strategy: 'aria',
				}),
			);

			await request(app)
				.post('/api/browser/select-option')
				.send({ selector: '#level', index: 2 });
			expect(sendSpy.mock.calls[1][1]).toEqual(
				expect.objectContaining({ selector: '#level', index: 2 }),
			);
		});
	});
});

// ---------------------------------------------------------------------------
// Per-tab dispatch (M2) — bind / unbind / bindings + tabId resolution priority
// ---------------------------------------------------------------------------

/**
 * Mark the bridge as connected so `sendToolCommand` enters Path 2 (the
 * direct-WS branch) where per-tab routing lives. We only need
 * `isConnected()` to return true; the actual WS plumbing is irrelevant
 * because we stub the methods that would have hit it.
 */
function markBridgeConnected(bridge: BrowserBridgeService): void {
	jest.spyOn(bridge, 'isConnected').mockReturnValue(true);
	jest.spyOn(bridge, 'hasDirectClient').mockReturnValue(true);
}

describe('Browser Controller — per-tab dispatch (M2)', () => {
	let app: express.Application;

	beforeEach(() => {
		BrowserBridgeService.resetInstance();
		app = express();
		app.use(ownerUnlessAgentForTests);
		app.use(express.json());
		app.use('/api/browser', createBrowserRouter());
		jest.restoreAllMocks();
	});

	afterEach(() => {
		BrowserBridgeService.resetInstance();
		jest.restoreAllMocks();
	});

	// -------------------------------------------------------------------------
	// POST /api/browser/bind
	// -------------------------------------------------------------------------

	describe('POST /api/browser/bind', () => {
		it('returns 400 when X-Agent-Session header is missing', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const res = await request(app).post('/api/browser/bind').send({});
			expect(res.status).toBe(400);
			expect(res.body.error).toBe('agent_session_required');
		});

		it('returns 503 NO_BROWSER_CLIENT when extension not connected', async () => {
			// bridge.isConnected() returns false by default — no Extension wired.
			const res = await request(app)
				.post('/api/browser/bind')
				.set('X-Agent-Session', 'agent-A')
				.send({});
			expect(res.status).toBe(503);
			expect(res.body.code).toBe('NO_BROWSER_CLIENT');
		});

		// Regression: over the Cloud relay there is no direct WS client; the
		// bridge learns the Extension is reachable only through the proxy. The
		// old bridge→proxy lookup was a bare `require()` that threw in the ESM
		// build (swallowed → null), so /bind answered 503 with a browser plainly
		// registered on the relay while /status reported drivable:true from the
		// same proxy. The registry makes the proxy visible without require().
		it('binds over the relay path when only the proxy reports a browser (no direct WS client)', async () => {
			const { BrowserProxyService } = await import('../../services/browser/browser-proxy.service.js');
			const proxy = BrowserProxyService.getInstance();
			jest.spyOn(proxy, 'isAvailable').mockReturnValue(true);

			const bridge = BrowserBridgeService.getInstance();
			expect(bridge.isConnected()).toBe(true);
			jest.spyOn(bridge, 'bindAgentTab').mockResolvedValue({
				agentSession: 'agent-relay',
				tabId: 7,
				windowId: 1,
				boundAt: new Date(),
				lastActivityAt: new Date(),
			});

			const res = await request(app)
				.post('/api/browser/bind')
				.set('X-Agent-Session', 'agent-relay')
				.send({});

			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({ success: true, data: { tabId: 7, windowId: 1 } });
		});

		it('returns the new tabId on success and increments bindingCount', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			jest.spyOn(bridge, 'bindAgentTab').mockResolvedValue({
				agentSession: 'agent-A',
				tabId: 42,
				windowId: 9,
				boundAt: new Date(),
				lastActivityAt: new Date(),
			});

			const res = await request(app)
				.post('/api/browser/bind')
				.set('X-Agent-Session', 'agent-A')
				.send({});

			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({
				success: true,
				data: { tabId: 42, windowId: 9 },
			});
			// bindAgentTab called with foreground=false by default
			expect(bridge.bindAgentTab).toHaveBeenCalledWith(
				'agent-A',
				expect.objectContaining({ foreground: false })
			);
		});

		it('forwards foreground:true when body.active === true', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const spy = jest.spyOn(bridge, 'bindAgentTab').mockResolvedValue({
				agentSession: 'agent-A',
				tabId: 7,
				boundAt: new Date(),
				lastActivityAt: new Date(),
			});

			await request(app)
				.post('/api/browser/bind')
				.set('X-Agent-Session', 'agent-A')
				.send({ active: true });

			expect(spy).toHaveBeenCalledWith(
				'agent-A',
				expect.objectContaining({ foreground: true })
			);
		});

		it('returns 503 with retryAfterMs when tab pool is full', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const err = new Error('tab_pool_full: 50 bindings at hard cap 50');
			(err as Error & { code?: string }).code = 'tab_pool_full';
			jest.spyOn(bridge, 'bindAgentTab').mockRejectedValue(err);

			const res = await request(app)
				.post('/api/browser/bind')
				.set('X-Agent-Session', 'agent-A')
				.send({});

			expect(res.status).toBe(503);
			expect(res.body.error).toBe('tab_pool_full');
			expect(typeof res.body.retryAfterMs).toBe('number');
			expect(res.body.retryAfterMs).toBeGreaterThan(0);
		});

		it('returns 502 bind_failed for other Extension errors', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			jest.spyOn(bridge, 'bindAgentTab').mockRejectedValue(
				new Error('Extension refused: permission_denied')
			);

			const res = await request(app)
				.post('/api/browser/bind')
				.set('X-Agent-Session', 'agent-A')
				.send({});

			expect(res.status).toBe(502);
			expect(res.body.error).toBe('bind_failed');
			expect(res.body.details).toMatch(/permission_denied/);
		});
	});

	// -------------------------------------------------------------------------
	// POST /api/browser/unbind
	// -------------------------------------------------------------------------

	describe('POST /api/browser/unbind', () => {
		it('returns 400 when X-Agent-Session header is missing', async () => {
			const res = await request(app).post('/api/browser/unbind').send({});
			expect(res.status).toBe(400);
			expect(res.body.error).toBe('agent_session_required');
		});

		it('returns 200 with released:true when unbind succeeded', async () => {
			const bridge = BrowserBridgeService.getInstance();
			jest.spyOn(bridge, 'unbindAgentTab').mockResolvedValue({
				released: true,
				tabClosed: true,
			});

			const res = await request(app)
				.post('/api/browser/unbind')
				.set('X-Agent-Session', 'agent-A')
				.send({});

			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({
				success: true,
				data: { released: true, tabClosed: true },
			});
			expect(bridge.unbindAgentTab).toHaveBeenCalledWith(
				'agent-A',
				expect.objectContaining({ closeTab: true })
			);
		});

		it('returns released:false when no binding existed', async () => {
			const bridge = BrowserBridgeService.getInstance();
			jest.spyOn(bridge, 'unbindAgentTab').mockResolvedValue({
				released: false,
				tabClosed: false,
			});

			const res = await request(app)
				.post('/api/browser/unbind')
				.set('X-Agent-Session', 'agent-no-binding')
				.send({});

			expect(res.status).toBe(200);
			expect(res.body.data.released).toBe(false);
		});

		it('forwards closeTab:false when body.closeTab === false', async () => {
			const bridge = BrowserBridgeService.getInstance();
			const spy = jest.spyOn(bridge, 'unbindAgentTab').mockResolvedValue({
				released: true,
				tabClosed: false,
			});

			await request(app)
				.post('/api/browser/unbind')
				.set('X-Agent-Session', 'agent-A')
				.send({ closeTab: false });

			expect(spy).toHaveBeenCalledWith(
				'agent-A',
				expect.objectContaining({ closeTab: false })
			);
		});
	});

	// -------------------------------------------------------------------------
	// GET /api/browser/bindings
	// -------------------------------------------------------------------------

	describe('GET /api/browser/bindings', () => {
		it('returns the binding snapshot plus cap metadata', async () => {
			const bridge = BrowserBridgeService.getInstance();
			const fakeBoundAt = new Date('2026-04-25T00:00:00.000Z');
			const fakeActivity = new Date('2026-04-25T01:00:00.000Z');
			jest.spyOn(bridge, 'listBindings').mockReturnValue([
				{
					agentSession: 'agent-A',
					tabId: 11,
					boundAt: fakeBoundAt,
					lastActivityAt: fakeActivity,
				},
				{
					agentSession: 'agent-B',
					tabId: 12,
					boundAt: fakeBoundAt,
					lastActivityAt: fakeActivity,
				},
			]);

			const res = await request(app).get('/api/browser/bindings');
			expect(res.status).toBe(200);
			expect(res.body.success).toBe(true);
			expect(res.body.data.bindings).toHaveLength(2);
			expect(res.body.data.bindings[0].tabId).toBe(11);
			expect(res.body.data.bindings[1].tabId).toBe(12);
			expect(typeof res.body.data.hardCap).toBe('number');
			expect(typeof res.body.data.softWarn).toBe('number');
		});
	});

	// -------------------------------------------------------------------------
	// tabId resolution priority on data-plane endpoints (§4.2)
	// -------------------------------------------------------------------------

	describe('tabId resolution priority on POST /api/browser/navigate', () => {
		const okResponse: BrowserCommandResponse = {
			id: 'r1',
			success: true,
			result: { url: 'https://example.com' },
		};

		it('routes through sendCommandForAgent when X-Agent-Session is set', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const spy = jest
				.spyOn(bridge, 'sendCommandForAgent')
				.mockResolvedValue(okResponse);
			jest.spyOn(bridge, 'sendCommand').mockResolvedValue(okResponse);

			await request(app)
				.post('/api/browser/navigate')
				.set('X-Agent-Session', 'agent-A')
				.send({ url: 'https://example.com' });

			expect(spy).toHaveBeenCalledTimes(1);
			expect(spy).toHaveBeenCalledWith(
				'agent-A',
				'navigate',
				expect.objectContaining({ url: 'https://example.com' }),
				undefined,
				expect.any(String),
				undefined // agentGoal — none supplied on this request
			);
			expect(bridge.sendCommand).not.toHaveBeenCalled();
		});

		it('forwards the X-Agent-Goal header through to sendCommandForAgent', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const spy = jest
				.spyOn(bridge, 'sendCommandForAgent')
				.mockResolvedValue(okResponse);
			jest.spyOn(bridge, 'sendCommand').mockResolvedValue(okResponse);

			await request(app)
				.post('/api/browser/navigate')
				.set('X-Agent-Session', 'agent-A')
				.set('X-Agent-Goal', 'Verify crewlyai.com DMARC setup')
				.send({ url: 'https://example.com' });

			expect(spy).toHaveBeenCalledWith(
				'agent-A',
				'navigate',
				expect.objectContaining({ url: 'https://example.com' }),
				undefined,
				expect.any(String),
				'Verify crewlyai.com DMARC setup' // agentGoal threaded from the header
			);
		});

		it('decodes a base64 X-Agent-Goal (non-ASCII goals) before forwarding it', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const spy = jest
				.spyOn(bridge, 'sendCommandForAgent')
				.mockResolvedValue(okResponse);
			jest.spyOn(bridge, 'sendCommand').mockResolvedValue(okResponse);

			await request(app)
				.post('/api/browser/navigate')
				.set('X-Agent-Session', 'agent-A')
				.set('X-Agent-Goal', `b64:${Buffer.from('核对 DMARC 设置', 'utf-8').toString('base64')}`)
				.send({ url: 'https://example.com' });

			expect(spy).toHaveBeenCalledWith(
				'agent-A',
				'navigate',
				expect.objectContaining({ url: 'https://example.com' }),
				undefined,
				expect.any(String),
				'核对 DMARC 设置',
			);
		});

		it('auto-derives agentGoal from the agent\'s active work item when no header is set', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const spy = jest
				.spyOn(bridge, 'sendCommandForAgent')
				.mockResolvedValue(okResponse);
			jest.spyOn(bridge, 'sendCommand').mockResolvedValue(okResponse);

			// Agent 'agent-A' has an active claim on a work item titled "Fix the login bug".
			(TaskPoolService.getInstance as jest.Mock).mockReturnValueOnce({
				getClaimService: () => ({
					getActiveClaimByAgent: jest.fn().mockResolvedValue({ workItemId: 'wi-9' }),
				}),
				findWorkItem: jest.fn().mockResolvedValue({ title: 'Fix the login bug' }),
			});

			await request(app)
				.post('/api/browser/navigate')
				.set('X-Agent-Session', 'agent-A')
				.send({ url: 'https://example.com' }); // note: NO X-Agent-Goal header

			expect(spy).toHaveBeenCalledWith(
				'agent-A',
				'navigate',
				expect.objectContaining({ url: 'https://example.com' }),
				undefined,
				expect.any(String),
				'Fix the login bug' // auto-derived from the work item title
			);
		});

		it('falls back to sendCommand (legacy active-tab) when no agentSession is set', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			const sendSpy = jest.spyOn(bridge, 'sendCommand').mockResolvedValue(okResponse);
			const forAgentSpy = jest
				.spyOn(bridge, 'sendCommandForAgent')
				.mockResolvedValue(okResponse);

			await request(app)
				.post('/api/browser/navigate')
				.send({ url: 'https://example.com' });

			expect(sendSpy).toHaveBeenCalledTimes(1);
			expect(forAgentSpy).not.toHaveBeenCalled();
		});

		it('returns 403 when explicit tabId is owned by a different agent', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			jest.spyOn(bridge, 'listBindings').mockReturnValue([
				{
					agentSession: 'agent-other',
					tabId: 99,
					boundAt: new Date(),
					lastActivityAt: new Date(),
				},
			]);
			jest.spyOn(bridge, 'sendCommandForAgent').mockResolvedValue(okResponse);

			const res = await request(app)
				.post('/api/browser/navigate')
				.set('X-Agent-Session', 'agent-mine')
				.send({ url: 'https://example.com', tabId: 99 });

			expect(res.status).toBe(403);
			expect(res.body.error).toBe('tab_owned_by_other_agent');
			expect(bridge.sendCommandForAgent).not.toHaveBeenCalled();
		});

		it('allows explicit tabId when it belongs to the calling agent', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			jest.spyOn(bridge, 'listBindings').mockReturnValue([
				{
					agentSession: 'agent-mine',
					tabId: 77,
					boundAt: new Date(),
					lastActivityAt: new Date(),
				},
			]);
			const spy = jest
				.spyOn(bridge, 'sendCommandForAgent')
				.mockResolvedValue(okResponse);

			const res = await request(app)
				.post('/api/browser/navigate')
				.set('X-Agent-Session', 'agent-mine')
				.send({ url: 'https://example.com', tabId: 77 });

			expect(res.status).toBe(200);
			expect(spy).toHaveBeenCalled();
		});

		it('allows explicit tabId when no agent owns that tabId yet', async () => {
			const bridge = BrowserBridgeService.getInstance();
			markBridgeConnected(bridge);
			jest.spyOn(bridge, 'listBindings').mockReturnValue([]);
			const spy = jest
				.spyOn(bridge, 'sendCommandForAgent')
				.mockResolvedValue(okResponse);

			const res = await request(app)
				.post('/api/browser/navigate')
				.set('X-Agent-Session', 'agent-anon')
				.send({ url: 'https://example.com', tabId: 33 });

			expect(res.status).toBe(200);
			expect(spy).toHaveBeenCalled();
		});
	});
});

// =============================================================================
// Live browser view
// =============================================================================

describe('live browser view endpoints', () => {
	/** A fresh app with an empty session registry. */
	function setup() {
		const app = express();
		app.use(ownerUnlessAgentForTests);
		app.use(express.json());
		app.use('/api/browser', createBrowserRouter());
		return app;
	}

	let sessions: import('../../services/browser/browser-session.service.js').BrowserSessionService;

	beforeEach(async () => {
		const mod = await import('../../services/browser/browser-session.service.js');
		mod.BrowserSessionService.resetInstance();
		sessions = mod.BrowserSessionService.getInstance();
		sessions.clear();
	});

	afterEach(async () => {
		const mod = await import('../../services/browser/browser-session.service.js');
		mod.BrowserSessionService.resetInstance();
	});

	it('lists nothing before any agent has used the browser', async () => {
		const res = await request(setup()).get('/api/browser/sessions');

		expect(res.status).toBe(200);
		expect(res.body.data.sessions).toEqual([]);
	});

	it('lists a session once an agent has acted', async () => {
		sessions.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://x.test' } });

		const res = await request(setup()).get('/api/browser/sessions');

		expect(res.body.data.sessions).toHaveLength(1);
		expect(res.body.data.sessions[0]).toMatchObject({ id: 'pia', status: 'navigating' });
	});

	it('can leave out finished sessions', async () => {
		sessions.noteAction({ agentSession: 'pia', tool: 'navigate' });
		sessions.endSession('pia');

		const res = await request(setup()).get('/api/browser/sessions?active=1');

		expect(res.body.data.sessions).toEqual([]);
	});

	it('returns one session, or 404 for an agent that has not used the browser', async () => {
		sessions.noteAction({ agentSession: 'pia', tool: 'navigate' });

		const found = await request(setup()).get('/api/browser/sessions/pia');
		expect(found.status).toBe(200);
		expect(found.body.data.session.id).toBe('pia');

		const missing = await request(setup()).get('/api/browser/sessions/nobody');
		expect(missing.status).toBe(404);
	});

	it('404s for a frame that has not been captured yet', async () => {
		sessions.noteAction({ agentSession: 'pia', tool: 'navigate' });

		const res = await request(setup()).get('/api/browser/sessions/pia/frame');

		expect(res.status).toBe(404);
	});

	it('serves the frame as image bytes that no cache may keep', async () => {
		// A frame is a picture of whatever the owner happens to be logged into.
		// It must not linger in a disk cache or an intermediary.
		sessions.noteAction({ agentSession: 'pia', tool: 'navigate' });
		sessions.setCapturer(async () => ({ base64: Buffer.from('hello').toString('base64'), format: 'jpeg' }));
		await sessions.captureFrame('pia');

		const res = await request(setup()).get('/api/browser/sessions/pia/frame');

		expect(res.status).toBe(200);
		expect(res.headers['content-type']).toContain('image/jpeg');
		expect(res.headers['cache-control']).toContain('no-store');
		expect(res.body.toString()).toBe('hello');
	});

	it('gives frame.json the viewport and scale of the picture when they are known, and leaves them out when not', async () => {
		sessions.noteAction({ agentSession: 'pia', tool: 'navigate' });
		sessions.setCapturer(async () => ({ base64: 'AAAA', format: 'jpeg', devicePixelRatio: 2, viewport: { width: 1280, height: 800 } }));
		await sessions.captureFrame('pia');

		const known = await request(setup()).get('/api/browser/sessions/pia/frame.json');
		expect(known.status).toBe(200);
		expect(known.body.data).toMatchObject({ base64: 'AAAA', mimeType: 'image/jpeg', devicePixelRatio: 2, viewport: { width: 1280, height: 800 } });
		expect(typeof known.body.data.scale).toBe('number');

		sessions.noteAction({ agentSession: 'leo', tool: 'navigate' });
		sessions.setCapturer(async () => ({ base64: 'BBBB', format: 'jpeg' }));
		await sessions.captureFrame('leo');
		const unknown = await request(setup()).get('/api/browser/sessions/leo/frame.json');
		expect(unknown.status).toBe(200);
		expect(unknown.body.data).not.toHaveProperty('viewport');
	});

	it('shows where an agent click landed on the session, and nothing for a click with no known point', async () => {
		BrowserBridgeService.resetInstance();
		const bridge = BrowserBridgeService.getInstance();
		markBridgeConnected(bridge);
		const send = jest.spyOn(bridge, 'sendCommandForAgent');
		try {
			send.mockResolvedValue({ id: 'r', success: true, result: { clicked: true, method: 'js-fallback' } });
			await request(setup()).post('/api/browser/click').set('X-Agent-Session', 'pia').send({ selector: '#next' });
			const before = await request(setup()).get('/api/browser/sessions/pia');
			expect(before.body.data.session.lastAction).toContain('#next');
			expect(before.body.data.session).not.toHaveProperty('lastPointer');

			send.mockResolvedValue({ id: 'r', success: true, result: { clicked: true, x: 412, y: 96, method: 'cdp' } });
			const clicked = await request(setup()).post('/api/browser/click').set('X-Agent-Session', 'pia').send({ selector: '#next' });
			expect(clicked.status).toBe(200);

			const one = await request(setup()).get('/api/browser/sessions/pia');
			expect(one.body.data.session.lastPointer).toEqual({ x: 412, y: 96, kind: 'click', at: expect.any(Number) });
			const list = await request(setup()).get('/api/browser/sessions');
			expect(list.body.data.sessions[0].lastPointer).toMatchObject({ x: 412, y: 96, kind: 'click' });

			// A command the extension failed leaves the pointer where it was.
			send.mockResolvedValue({ id: 'r', success: false, error: 'tab closed', result: { x: 1, y: 2 } });
			await request(setup()).post('/api/browser/click').set('X-Agent-Session', 'pia').send({ selector: '#next' });
			expect(sessions.getSession('pia')?.lastPointer).toMatchObject({ x: 412, y: 96 });
		} finally {
			send.mockRestore();
			BrowserBridgeService.resetInstance();
		}
	});

	it('marks a session stopped, and 404s for one that does not exist', async () => {
		sessions.noteAction({ agentSession: 'pia', tool: 'navigate' });

		const ok = await request(setup()).post('/api/browser/sessions/pia/stop');
		expect(ok.status).toBe(200);
		expect(ok.body.data.session.status).toBe('stopped');

		const missing = await request(setup()).post('/api/browser/sessions/nobody/stop');
		expect(missing.status).toBe(404);
	});
});

// ---------------------------------------------------------------------------
// Extension refusals get real statuses (incident 2026-09-23)
// ---------------------------------------------------------------------------

describe('classifyExtensionFailure', () => {
	const fail = (error: string) => ({ id: 'x', success: false, error });

	it('maps another connection owning the tab to 403', () => {
		expect(
			classifyExtensionFailure(
				fail('tab_owned_by_other_client: tab 5 belongs to another Crewly connection on this account'),
			),
		).toEqual({ code: 'tab_owned_by_other_client', status: 403 });
	});

	it('maps a closed tab to 404 tab_not_found, in both wordings', () => {
		expect(classifyExtensionFailure(fail('Tab 5 no longer exists. Bind a new tab instead of reusing this tabId.')))
			.toEqual({ code: 'tab_not_found', status: 404 });
		expect(classifyExtensionFailure(fail('No tab with id: 5.'))).toEqual({ code: 'tab_not_found', status: 404 });
	});

	it('passes everything else through', () => {
		expect(classifyExtensionFailure(fail('Detached while handling command.'))).toBeNull();
		expect(classifyExtensionFailure({ id: 'x', success: true, result: {} })).toBeNull();
	});
});

describe('Browser Controller — extension refusal statuses', () => {
	let app: express.Application;

	beforeEach(() => {
		jest.restoreAllMocks();
		BrowserBridgeService.resetInstance();
		app = express();
		app.use(ownerUnlessAgentForTests);
		app.use(express.json());
		app.use('/api/browser', createBrowserRouter());
	});

	afterEach(() => {
		BrowserBridgeService.resetInstance();
	});

	it('answers 403 when the extension says the tab is another connection’s', async () => {
		const bridge = BrowserBridgeService.getInstance();
		jest.spyOn(bridge, 'isConnected').mockReturnValue(true);
		jest.spyOn(bridge, 'sendCommandForAgent').mockResolvedValue({
			id: 'r',
			success: false,
			error: 'tab_owned_by_other_client: tab 5 belongs to another Crewly connection on this account',
		});

		const res = await request(app)
			.post('/api/browser/read-text')
			.set('X-Agent-Session', 'agent-A')
			.send({ tabId: 5 });

		expect(res.status).toBe(403);
		expect(res.body.code).toBe('tab_owned_by_other_client');
		expect(res.body.error).toMatch(/another Crewly connection/);
	});

	it('answers 404 tab_not_found when the named tab is gone, so the skill can rebind', async () => {
		const bridge = BrowserBridgeService.getInstance();
		jest.spyOn(bridge, 'isConnected').mockReturnValue(true);
		jest.spyOn(bridge, 'sendCommandForAgent').mockResolvedValue({
			id: 'r',
			success: false,
			error: 'No tab with id: 5.',
		});

		const res = await request(app)
			.post('/api/browser/read-text')
			.set('X-Agent-Session', 'agent-A')
			.send({ tabId: 5 });

		expect(res.status).toBe(404);
		expect(res.body.code).toBe('tab_not_found');
	});

	it('still answers 200 for an ordinary extension failure', async () => {
		const bridge = BrowserBridgeService.getInstance();
		jest.spyOn(bridge, 'isConnected').mockReturnValue(true);
		jest.spyOn(bridge, 'sendCommandForAgent').mockResolvedValue({
			id: 'r',
			success: false,
			error: 'Element not found: #a',
		});

		const res = await request(app)
			.post('/api/browser/click')
			.set('X-Agent-Session', 'agent-A')
			.send({ selector: '#a' });

		expect(res.status).toBe(200);
		expect(res.body.success).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Dispatch log (incident 2026-09-23): every page command leaves a line naming
// the agent, the tab it asked for, and the tab it was sent for.
// ---------------------------------------------------------------------------

describe('Browser Controller — dispatch log', () => {
	let app: express.Application;
	const ok: BrowserCommandResponse = { id: 'r', success: true, result: { text: 'x' } };

	/** The dispatch log entries written so far. */
	const dispatchLines = (): Array<Record<string, unknown>> =>
		mockLogInfo.mock.calls
			.filter((c) => c[0] === 'Browser command dispatched')
			.map((c) => c[1] as Record<string, unknown>);

	beforeEach(() => {
		jest.restoreAllMocks();
		mockLogInfo.mockReset();
		BrowserBridgeService.resetInstance();
		app = express();
		app.use(ownerUnlessAgentForTests);
		app.use(express.json());
		app.use('/api/browser', createBrowserRouter());
	});

	afterEach(() => {
		BrowserBridgeService.resetInstance();
	});

	it('logs read-text with the requested and dispatched tabId', async () => {
		const bridge = BrowserBridgeService.getInstance();
		markBridgeConnected(bridge);
		jest.spyOn(bridge, 'sendCommandForAgent').mockResolvedValue(ok);

		await request(app)
			.post('/api/browser/read-text')
			.set('X-Agent-Session', 'agent-lyra')
			.send({ tabId: 1383674346 });

		expect(dispatchLines()).toEqual([
			expect.objectContaining({
				tool: 'readText',
				path: 'direct-ws',
				agentSession: 'agent-lyra',
				requestedTabId: 1383674346,
				dispatchedTabId: 1383674346,
				outcome: 'ok',
			}),
		]);
		expect(dispatchLines()[0]).toHaveProperty('relaySessionId');
	});

	it('logs the bound tab as dispatched when execute-js names none', async () => {
		const bridge = BrowserBridgeService.getInstance();
		markBridgeConnected(bridge);
		jest.spyOn(bridge, 'sendCommandForAgent').mockResolvedValue(ok);
		jest.spyOn(bridge, 'getBinding').mockReturnValue({
			agentSession: 'agent-lyra',
			tabId: 1383674343,
			boundAt: new Date(),
			lastActivityAt: new Date(),
		});

		await request(app)
			.post('/api/browser/execute-js')
			.set('X-Agent-Session', 'agent-lyra')
			.send({ code: 'location.href' });

		expect(dispatchLines()).toEqual([
			expect.objectContaining({
				tool: 'executeJs',
				requestedTabId: null,
				dispatchedTabId: 1383674343,
			}),
		]);
	});

	it('logs a null dispatched tab when the extension is left to choose', async () => {
		const bridge = BrowserBridgeService.getInstance();
		markBridgeConnected(bridge);
		jest.spyOn(bridge, 'sendCommand').mockResolvedValue(ok);

		await request(app).post('/api/browser/read-text').send({});

		expect(dispatchLines()).toEqual([
			expect.objectContaining({ tool: 'readText', agentSession: null, dispatchedTabId: null }),
		]);
	});

	it('logs a failed path with its error, not only successes', async () => {
		const bridge = BrowserBridgeService.getInstance();
		markBridgeConnected(bridge);
		jest.spyOn(bridge, 'sendCommandForAgent').mockRejectedValue(new Error('Detached while handling command.'));

		await request(app)
			.post('/api/browser/read-text')
			.set('X-Agent-Session', 'agent-lyra')
			.send({ tabId: 7 });

		expect(dispatchLines()[0]).toEqual(
			expect.objectContaining({ path: 'direct-ws', outcome: 'Detached while handling command.' }),
		);
	});

	it('logs when no browser is connected at all', async () => {
		await request(app).post('/api/browser/read-text').send({});

		expect(dispatchLines()).toEqual([
			expect.objectContaining({ path: 'none', outcome: 'no browser connected' }),
		]);
	});
});

// ---------------------------------------------------------------------------
// Owner input while the owner holds the wheel
// ---------------------------------------------------------------------------

describe('POST /api/browser/sessions/:id/input (owner drives)', () => {
	const SECRET = 'hunter2-Real-Passw0rd!';
	const TAB = 4242;
	let app: express.Application;
	let sessions: import('../../services/browser/browser-session.service.js').BrowserSessionService;
	let sendCommand: jest.SpyInstance;

	/** Every argument any logger received, flattened to text. */
	const everythingLogged = (): string =>
		JSON.stringify([...mockLogInfo.mock.calls, ...mockLogWarn.mock.calls]);

	beforeEach(async () => {
		jest.restoreAllMocks();
		mockLogInfo.mockReset();
		mockLogWarn.mockReset();
		clearOwnerViewportCache();
		BrowserBridgeService.resetInstance();
		const mod = await import('../../services/browser/browser-session.service.js');
		mod.BrowserSessionService.resetInstance();
		sessions = mod.BrowserSessionService.getInstance();
		sessions.clear();
		sessions.setCapturer(async () => ({ base64: 'RlJBTUU=', format: 'jpeg', devicePixelRatio: 2 }));

		const bridge = BrowserBridgeService.getInstance();
		markBridgeConnected(bridge);
		jest.spyOn(bridge, 'getBinding').mockReturnValue({
			agentSession: 'pia',
			tabId: TAB,
			boundAt: new Date(),
			lastActivityAt: new Date(),
		});
		sendCommand = jest.spyOn(bridge, 'sendCommand').mockImplementation(async (tool: string) => {
			if (tool === 'executeJs') return { id: 'r', success: true, result: { value: { width: 1280, height: 800 } } };
			if (tool === 'insertText') return { id: 'r', success: true, result: { success: true, length: SECRET.length, method: 'cdp' } };
			return { id: 'r', success: true, result: {} };
		});

		app = express();
		app.use(ownerUnlessAgentForTests);
		app.use(express.json());
		app.use('/api/browser', createBrowserRouter());

		sessions.noteAction({ agentSession: 'pia', tool: 'navigate', params: { url: 'https://dmca.copyright.gov/' } });
	});

	afterEach(async () => {
		const mod = await import('../../services/browser/browser-session.service.js');
		mod.BrowserSessionService.resetInstance();
		BrowserBridgeService.resetInstance();
	});

	/** Post one input as the owner (no agent header). */
	const post = (body: unknown) => request(app).post('/api/browser/sessions/pia/input').send(body as object);

	it('refuses an agent, even while the owner holds the wheel', async () => {
		sessions.takeControl('pia');
		const res = await request(app)
			.post('/api/browser/sessions/pia/input')
			.set('X-Agent-Session', 'pia')
			.send({ kind: 'key', key: 'Enter' });

		expect(res.status).toBe(403);
		expect(res.body.code).toBe('agent_not_owner');
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it('is a 409 unless the owner has taken control', async () => {
		const res = await post({ kind: 'key', key: 'Enter' });

		expect(res.status).toBe(409);
		expect(res.body.code).toBe('not_owner_control');
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it('is a 404 for a session that does not exist, and a 400 for bad input', async () => {
		const missing = await request(app).post('/api/browser/sessions/nobody/input').send({ kind: 'back' });
		expect(missing.status).toBe(404);

		sessions.takeControl('pia');
		const bad = await post({ kind: 'key', key: 'F5' });
		expect(bad.status).toBe(400);
		expect(bad.body.code).toBe('invalid_input');
	});

	it('is a 409 when the agent has no tab to drive', async () => {
		sessions.takeControl('pia');
		jest.spyOn(BrowserBridgeService.getInstance(), 'getBinding').mockReturnValue(undefined);

		const res = await post({ kind: 'back' });

		expect(res.status).toBe(409);
		expect(res.body.code).toBe('no_bound_tab');
	});

	it('maps a tap on the frame to CSS pixels on the bound tab, and clicks there', async () => {
		sessions.takeControl('pia');
		// 1x display, half-scale frame: 640x400 frame over a 1280x800 viewport.
		const res = await post({ kind: 'tap', x: 320, y: 100, frameWidth: 640, frameHeight: 400 });

		expect(res.status).toBe(200);
		expect(sendCommand).toHaveBeenCalledWith('executeJs', expect.objectContaining({ tabId: TAB }), expect.any(Number));
		expect(sendCommand).toHaveBeenCalledWith('click', expect.objectContaining({ x: 640, y: 200, tabId: TAB }), expect.any(Number));
	});

	it('measures the viewport once, not on every tap', async () => {
		sessions.takeControl('pia');
		await post({ kind: 'tap', x: 1, y: 1, frameWidth: 640, frameHeight: 400 });
		await post({ kind: 'tap', x: 2, y: 2, frameWidth: 640, frameHeight: 400 });

		expect(sendCommand.mock.calls.filter((c) => c[0] === 'executeJs')).toHaveLength(1);
		expect(sendCommand.mock.calls.filter((c) => c[0] === 'click')).toHaveLength(2);
	});

	it('estimates the viewport from the frame when the page cannot be measured', async () => {
		sessions.takeControl('pia');
		sendCommand.mockImplementation(async (tool: string) =>
			tool === 'executeJs' ? { id: 'r', success: false, error: 'Cannot access a chrome:// URL' } : { id: 'r', success: true, result: {} },
		);
		// A scaled (0.5) frame is CSS px x 0.5 whatever the DPR: a 640x400 frame
		// is a 1280x800 viewport, so its middle is (640, 400).
		await sessions.captureFrame('pia');

		await post({ kind: 'tap', x: 320, y: 200, frameWidth: 640, frameHeight: 400 });

		expect(sendCommand).toHaveBeenCalledWith('click', expect.objectContaining({ x: 640, y: 400, tabId: TAB }), expect.any(Number));
	});

	it('types by inserting at the focused element, and never keeps, echoes or logs the text', async () => {
		sessions.takeControl('pia');
		const res = await post({ kind: 'type', text: SECRET });

		expect(res.status).toBe(200);
		expect(sendCommand).toHaveBeenCalledWith('insertText', { text: SECRET, tabId: TAB }, expect.any(Number));

		// Not in the reply, not on the session, not in any log line.
		expect(JSON.stringify(res.body)).not.toContain(SECRET);
		const session = sessions.getSession('pia')!;
		expect(JSON.stringify(session)).not.toContain(SECRET);
		expect(session.lastAction).toBe(`You typed ${SECRET.length} characters`);
		expect(everythingLogged()).not.toContain(SECRET);
		expect(everythingLogged()).toContain(`"length":${SECRET.length}`);

		const listed = await request(app).get('/api/browser/sessions');
		expect(JSON.stringify(listed.body)).not.toContain(SECRET);
	});

	it('does not log the text when typing fails either', async () => {
		sessions.takeControl('pia');
		sendCommand.mockImplementation(async () => ({
			id: 'r',
			success: true,
			result: { success: false, length: 0, method: 'cdp', error: 'No focused element' },
		}));

		const res = await post({ kind: 'type', text: SECRET });

		expect(res.status).toBe(502);
		expect(JSON.stringify(res.body)).not.toContain(SECRET);
		expect(everythingLogged()).not.toContain(SECRET);
	});

	it('sends each kind to the right operation', async () => {
		sessions.takeControl('pia');

		await post({ kind: 'key', key: 'Enter' });
		await post({ kind: 'scroll', dy: -400 });
		await post({ kind: 'navigate', url: 'secure.login.gov' });
		await post({ kind: 'back' });

		const tools = sendCommand.mock.calls.map((c) => [c[0], c[1]]);
		expect(tools).toEqual([
			['executeJs', expect.objectContaining({ code: expect.stringContaining('"Enter"'), tabId: TAB })],
			// The scroll button measures the page once, then wheels at its middle.
			['executeJs', expect.objectContaining({ code: expect.stringContaining('visualViewport'), tabId: TAB })],
			['wheel', { x: 640, y: 400, deltaX: 0, deltaY: -400, tabId: TAB }],
			['navigate', { url: 'https://secure.login.gov/', tabId: TAB }],
			['executeJs', expect.objectContaining({ code: expect.stringContaining('history.back()'), tabId: TAB })],
		]);
		expect(sessions.getSession('pia')!.url).toBe('https://secure.login.gov/');
		expect(sessions.getSession('pia')!.control).toBe('owner');
	});

	it('scrolls with a wheel under the finger when the owner swipes the frame', async () => {
		sessions.takeControl('pia');
		// 640x400 frame over a 1280x800 viewport; finger dragged 100 frame px up.
		const res = await post({ kind: 'swipe', x: 320, y: 300, dx: 0, dy: -100, frameWidth: 640, frameHeight: 400 });

		expect(res.status).toBe(200);
		expect(sendCommand).toHaveBeenCalledWith('wheel', { x: 640, y: 600, deltaX: 0, deltaY: 200, tabId: TAB }, expect.any(Number));
		expect(sessions.getSession('pia')!.lastAction).toBe('You scrolled down');
		expect(res.body.data.frame).toMatchObject({ base64: 'RlJBTUU=' });
	});

	it('falls back to a document scroll on an extension that has no wheel', async () => {
		sessions.takeControl('pia');
		sendCommand.mockImplementation(async (tool: string) => {
			if (tool === 'executeJs') return { id: 'r', success: true, result: { value: { width: 1280, height: 800 } } };
			if (tool === 'wheel') return { id: 'r', success: false, error: 'Unknown tool: wheel' };
			return { id: 'r', success: true, result: { scrolled: true } };
		});

		const res = await post({ kind: 'swipe', x: 320, y: 300, dx: 0, dy: -100, frameWidth: 640, frameHeight: 400 });

		expect(res.status).toBe(200);
		expect(sendCommand).toHaveBeenCalledWith('scroll', { x: 0, y: 200, tabId: TAB }, expect.any(Number));
	});

	it('remembers an old extension: no more wheel attempts, and unscaled frames from then on', async () => {
		sessions.takeControl('pia');
		const capturer = jest.fn(async (_agent: string, _opts: { format: string; quality: number; scale?: number }) => ({ base64: 'RlJBTUU=', format: 'jpeg', devicePixelRatio: 2 }));
		sessions.setCapturer(capturer);
		sendCommand.mockImplementation(async (tool: string) => {
			if (tool === 'executeJs') return { id: 'r', success: true, result: { value: { width: 1280, height: 800 } } };
			if (tool === 'wheel') return { id: 'r', success: false, error: 'Unknown tool: wheel' };
			return { id: 'r', success: true, result: { scrolled: true } };
		});

		await post({ kind: 'swipe', x: 320, y: 300, dx: 0, dy: -100, frameWidth: 640, frameHeight: 400 });
		expect(sessions.isLegacyExtension('pia')).toBe(true);
		// The frame taken right after already came back unscaled.
		expect(capturer.mock.calls.at(-1)?.[1]).not.toHaveProperty('scale');

		sendCommand.mockClear();
		await post({ kind: 'swipe', x: 320, y: 300, dx: 0, dy: -100, frameWidth: 640, frameHeight: 400 });
		await post({ kind: 'scroll', dy: 400 });

		const tools = sendCommand.mock.calls.map((c) => c[0]);
		expect(tools).not.toContain('wheel');
		expect(sendCommand).toHaveBeenCalledWith('scroll', { x: 0, y: 200, tabId: TAB }, expect.any(Number));
		expect(sendCommand).toHaveBeenCalledWith('scroll', { x: 0, y: 400, tabId: TAB }, expect.any(Number));
	});

	it('reloading the extension lets each session find out again', async () => {
		sessions.markLegacyExtension('pia');
		await request(app).post('/api/browser/extension/reload').send({});
		expect(sessions.isLegacyExtension('pia')).toBe(false);
	});

	it('the scroll buttons still work when the page cannot be measured', async () => {
		sessions.takeControl('pia');
		sendCommand.mockImplementation(async (tool: string) =>
			tool === 'executeJs' ? { id: 'r', success: false, error: 'Cannot access a chrome:// URL' } : { id: 'r', success: true, result: {} },
		);

		const res = await post({ kind: 'scroll', dy: 400 });

		expect(res.status).toBe(200);
		expect(sendCommand).toHaveBeenCalledWith('scroll', { x: 0, y: 400, tabId: TAB }, expect.any(Number));
	});

	it('bypasses the irreversible-action hold, which exists to stop agents, not the owner', async () => {
		sessions.takeControl('pia');
		const res = await post({ kind: 'key', key: 'Enter' });

		expect(res.status).toBe(200);
		expect(sessions.getSession('pia')!.pending).toBeUndefined();
	});

	it('returns a fresh frame with the result, so the phone need not wait for a poll', async () => {
		sessions.takeControl('pia');
		const res = await post({ kind: 'scroll', dy: 300 });

		expect(res.body.data.frame).toMatchObject({ base64: 'RlJBTUU=', mimeType: 'image/jpeg', devicePixelRatio: 2 });
		expect(res.headers['cache-control']).toContain('no-store');
	});

	it('does not send a tap twice when only the relay proxy is connected', async () => {
		// `isConnected()` is true for the proxy alone, and `bridge.sendCommand`
		// then goes through that proxy: the fallback sent the tap again.
		const { BrowserProxyService } = await import('../../services/browser/browser-proxy.service.js');
		const bridge = BrowserBridgeService.getInstance();
		jest.spyOn(bridge, 'hasDirectClient').mockReturnValue(false);
		const proxy = BrowserProxyService.getInstance();
		jest.spyOn(proxy, 'isAvailable').mockReturnValue(true);
		const viaProxy = jest.spyOn(proxy, 'sendCommand').mockRejectedValue(new Error("Browser command 'executeJs' timed out after 15000ms"));
		sessions.takeControl('pia');

		const res = await post({ kind: 'back' });

		expect(res.status).toBe(503);
		expect(viaProxy).toHaveBeenCalledTimes(1);
		expect(sendCommand).not.toHaveBeenCalled();
	});

	describe('mouse: move, click with a button and a count, press and release', () => {
		const at = { x: 320, y: 100, frameWidth: 640, frameHeight: 400 };
		const BASE = ['tap', 'type', 'key', 'scroll', 'swipe', 'navigate', 'back'];
		const MOUSE = ['move', 'click', 'press', 'release'];
		let controller: typeof import('./browser.controller.js');

		/** Calls of the extension's `mouse` tool, params only. */
		const mouseCalls = (): Array<Record<string, unknown>> =>
			sendCommand.mock.calls.filter((c) => c[0] === 'mouse').map((c) => c[1] as Record<string, unknown>);

		/** An extension with the mouse tool (0.4.33+), or one without. */
		const extension = (hasMouse: boolean): void => {
			sendCommand.mockImplementation(async (tool: string) => {
				if (tool === 'executeJs') return { id: 'r', success: true, result: { value: { width: 1280, height: 800 } } };
				if (tool === 'capabilities') {
					return hasMouse
						? { id: 'r', success: true, result: { version: '0.4.33', ownerInput: MOUSE } }
						: { id: 'r', success: false, error: 'Unknown tool: capabilities' };
				}
				if (tool === 'mouse' && !hasMouse) return { id: 'r', success: false, error: 'Unknown tool: mouse' };
				return { id: 'r', success: true, result: {} };
			});
		};

		beforeEach(async () => {
			controller = await import('./browser.controller.js');
			controller.resetOwnerMouseState();
			extension(true);
		});

		afterEach(() => {
			controller.resetOwnerMouseState();
		});

		it('moves the pointer to the page point a tap there would hit', async () => {
			sessions.takeControl('pia');
			const res = await post({ kind: 'move', ...at });

			expect(res.status).toBe(200);
			expect(mouseCalls()).toEqual([{ action: 'move', x: 640, y: 200, tabId: TAB }]);
			expect(res.body.data.session.lastAction).toBe('You moved the pointer');
		});

		it('right-clicks and double-clicks as the portal asks', async () => {
			sessions.takeControl('pia');
			const right = await post({ kind: 'click', ...at, button: 'right', count: 1 });
			const double = await post({ kind: 'click', ...at, button: 'left', count: 2 });

			expect(right.status).toBe(200);
			expect(right.body.data.session.lastAction).toBe('You right-clicked the page');
			expect(double.body.data.session.lastAction).toBe('You double-clicked the page');
			expect(mouseCalls()).toEqual([
				{ action: 'click', x: 640, y: 200, button: 'right', clickCount: 1, tabId: TAB },
				{ action: 'click', x: 640, y: 200, button: 'left', clickCount: 2, tabId: TAB },
			]);
		});

		it('presses, drags and releases', async () => {
			sessions.takeControl('pia');
			await post({ kind: 'press', ...at, button: 'left' });
			await post({ kind: 'move', ...at, x: 400 });
			const up = await post({ kind: 'release', ...at, x: 400, button: 'left' });

			expect(up.status).toBe(200);
			expect(mouseCalls().map((c) => [c.action, c.x])).toEqual([
				['down', 640],
				['move', 800],
				['up', 800],
			]);
		});

		it('lists the input kinds on the session once the owner takes control', async () => {
			const taken = await request(app).post('/api/browser/sessions/pia/take-control');
			expect(taken.status).toBe(200);
			// Asked in the background; the next look at the session has it.
			await new Promise((resolve) => setImmediate(resolve));

			const res = await request(app).get('/api/browser/sessions/pia');
			expect(res.body.data.session.inputKinds).toEqual([...BASE, ...MOUSE]);
			const list = await request(app).get('/api/browser/sessions');
			expect(list.body.data.sessions[0].inputKinds).toEqual([...BASE, ...MOUSE]);
			expect(sendCommand.mock.calls.filter((c) => c[0] === 'capabilities')).toHaveLength(1);
		});

		it('advertises only the old kinds for an extension without a mouse, and refuses the rest in the portal\'s words', async () => {
			extension(false);
			await request(app).post('/api/browser/sessions/pia/take-control');
			await new Promise((resolve) => setImmediate(resolve));
			expect((await request(app).get('/api/browser/sessions/pia')).body.data.session.inputKinds).toEqual(BASE);

			const res = await post({ kind: 'move', ...at });

			expect(res.status).toBe(400);
			expect(res.body).toEqual({
				success: false,
				code: 'invalid_input',
				error: 'kind must be one of tap, type, key, scroll, swipe, navigate, back',
			});
			expect(mouseCalls()).toEqual([]);
			// The old kinds still work.
			expect((await post({ kind: 'tap', ...at })).status).toBe(200);
		});

		it('asks an extension that had no mouse again later, since it updates itself', async () => {
			extension(false);
			sessions.takeControl('pia');
			expect((await post({ kind: 'move', ...at })).status).toBe(400);

			extension(true);
			// Still believed for a while: no second question per move.
			expect((await post({ kind: 'move', ...at })).status).toBe(400);
			expect(sendCommand.mock.calls.filter((c) => c[0] === 'capabilities')).toHaveLength(1);

			const realNow = Date.now;
			// The clock keeps running, a little over the recheck time ahead.
			const ahead = BROWSER_OWNER_INPUT_CONSTANTS.CAPABILITIES_RECHECK_MS + 1000;
			jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
			const res = await post({ kind: 'move', ...at });
			expect(res.status).toBe(200);
			expect(res.body.data.session.inputKinds).toEqual([...BASE, ...MOUSE]);
		});

		it('stops advertising a mouse when the extension turns out not to know the tool', async () => {
			sessions.takeControl('pia');
			expect((await post({ kind: 'move', ...at })).status).toBe(200);

			// Swapped for an older build without anyone saying so.
			extension(false);
			controller.clearOwnerViewportCache();
			const res = await post({ kind: 'click', ...at, button: 'right', count: 1 });

			expect(res.status).toBe(400);
			expect(res.body.error).toBe('kind must be one of tap, type, key, scroll, swipe, navigate, back');
			expect(sessions.getSession('pia')!.inputKinds).toEqual(BASE);
		});

		it('asks again after the extension is reloaded', async () => {
			sessions.takeControl('pia');
			await post({ kind: 'move', ...at });
			expect(sessions.getSession('pia')!.inputKinds).toEqual([...BASE, ...MOUSE]);

			controller.forgetOwnerInputKinds();

			expect(sessions.getSession('pia')!.inputKinds).toBeUndefined();
		});

		it('sets the last-action line once for a run of moves, not once per move', async () => {
			sessions.takeControl('pia');
			const noted = jest.spyOn(sessions, 'noteOwnerAction');
			await post({ kind: 'move', ...at });
			await post({ kind: 'move', ...at, x: 330 });
			await post({ kind: 'move', ...at, x: 340 });

			expect(mouseCalls()).toHaveLength(3);
			expect(noted).toHaveBeenCalledTimes(1);

			// Something else in between: the next move says so again.
			await post({ kind: 'key', key: 'Tab' });
			await post({ kind: 'move', ...at, x: 350 });
			expect(noted.mock.calls.map((c) => c[1])).toEqual(['You moved the pointer', 'You pressed Tab', 'You moved the pointer']);
		});

		it('does not log a line per move at info', async () => {
			sessions.takeControl('pia');
			await post({ kind: 'move', ...at });
			const lines = mockLogInfo.mock.calls.map((c) => c[0]);
			expect(lines).not.toContain('Owner drove a browser session');
		});

		it('sends only the newest of the moves that arrive while one is on its way', async () => {
			sessions.takeControl('pia');
			await controller.driveOwnerInput('pia', { kind: 'move', ...at }, { waitForFrame: false });
			jest.spyOn(sessions, 'frameAfter').mockResolvedValue(true);

			// The page is slow to take the next move.
			let land: (() => void) | undefined;
			sendCommand.mockImplementation(async (tool: string) => {
				if (tool === 'mouse') await new Promise<void>((resolve) => (land = resolve));
				return { id: 'r', success: true, result: {} };
			});
			await new Promise((resolve) => setTimeout(resolve, BROWSER_OWNER_INPUT_CONSTANTS.MOVE_MIN_INTERVAL_MS + 5));
			const before = mouseCalls().length;

			const first = controller.driveOwnerInput('pia', { kind: 'move', ...at, x: 100 }, { waitForFrame: false });
			await new Promise((resolve) => setImmediate(resolve));
			const second = controller.driveOwnerInput('pia', { kind: 'move', ...at, x: 200 }, { waitForFrame: false });
			const third = controller.driveOwnerInput('pia', { kind: 'move', ...at, x: 300 }, { waitForFrame: false });

			// The one in the middle was overtaken: done, without reaching the page.
			await expect(second).resolves.toEqual({ status: 200, body: { success: true }, superseded: true });
			expect(mouseCalls().length).toBe(before + 1);

			land?.();
			await expect(first).resolves.toEqual({ status: 200, body: { success: true } });
			for (let i = 0; i < 400 && mouseCalls().length < before + 2; i += 1) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			land?.();
			await expect(third).resolves.toEqual({ status: 200, body: { success: true } });

			expect(mouseCalls().slice(before).map((c) => c.x)).toEqual([200, 600]);
		});

		it('drops a waiting move when a click arrives, since the click says where the pointer is', async () => {
			sessions.takeControl('pia');
			await controller.driveOwnerInput('pia', { kind: 'move', ...at }, { waitForFrame: false });
			jest.spyOn(sessions, 'frameAfter').mockResolvedValue(true);

			// Straight after a move: this one has to wait its turn.
			const waiting = controller.driveOwnerInput('pia', { kind: 'move', ...at, x: 100 }, { waitForFrame: false });
			await new Promise((resolve) => setImmediate(resolve));
			const click = await controller.driveOwnerInput('pia', { kind: 'click', ...at, button: 'right', count: 1 }, { waitForFrame: false });

			expect(click.status).toBe(200);
			await expect(waiting).resolves.toMatchObject({ status: 200, superseded: true });
			expect(mouseCalls().map((c) => c.action)).toEqual(['move', 'click']);
		});

		it('lets go of a button the owner left held when they hand the browser back', async () => {
			sessions.takeControl('pia');
			await post({ kind: 'press', ...at, button: 'left' });
			await post({ kind: 'move', ...at, x: 400 });

			const res = await request(app).post('/api/browser/sessions/pia/release-control');

			expect(res.status).toBe(200);
			expect(mouseCalls().at(-1)).toEqual({ action: 'up', x: 800, y: 200, button: 'left', tabId: TAB });

			// Nothing held: nothing sent.
			sessions.takeControl('pia');
			const before = mouseCalls().length;
			await request(app).post('/api/browser/sessions/pia/release-control');
			expect(mouseCalls().length).toBe(before);
		});
	});

	it('for the live channel, answers as soon as the input is delivered and pictures it afterwards', async () => {
		const { driveOwnerInput } = await import('./browser.controller.js');
		sessions.takeControl('pia');
		const pictured = jest.spyOn(sessions, 'frameAfter').mockReturnValue(new Promise(() => undefined));

		const outcome = await driveOwnerInput('pia', { kind: 'key', key: 'Enter' }, { waitForFrame: false });

		expect(outcome).toEqual({ status: 200, body: { success: true } });
		expect(pictured).toHaveBeenCalledWith('pia', expect.any(Number), expect.any(Number));
	});

	it('the live channel is refused like the REST route when the owner does not hold the session', async () => {
		const { driveOwnerInput, applyOwnerControl } = await import('./browser.controller.js');

		await expect(driveOwnerInput('pia', { kind: 'back' }, { waitForFrame: false })).resolves.toMatchObject({ status: 409, body: { code: 'not_owner_control' } });
		await expect(driveOwnerInput('nobody', { kind: 'back' }, { waitForFrame: false })).resolves.toMatchObject({ status: 404 });
		await expect(applyOwnerControl('nobody', 'take')).resolves.toMatchObject({ status: 404 });

		await expect(applyOwnerControl('pia', 'take')).resolves.toMatchObject({ status: 200 });
		expect(sessions.getSession('pia')!.control).toBe('owner');
		await expect(applyOwnerControl('pia', 'stop')).resolves.toMatchObject({ status: 200 });
		expect(sessions.getSession('pia')!.status).toBe('stopped');
	});

	it('tells the portal where to open the live channel', async () => {
		const res = await request(app).get('/api/browser/sessions/live-endpoint');

		expect(res.status).toBe(200);
		expect(res.body.data).toMatchObject({ v: 1, relayConnected: expect.any(Boolean) });
		expect(res.body.data).toHaveProperty('deviceId');
	});

	it('points the IDE this backend serves at its own socket when the computer is not on the Cloud relay', async () => {
		const { IdeRelayLocalGateway } = await import('../../websocket/ide-relay-local.gateway.js');
		const { BrowserProxyService } = await import('../../services/browser/browser-proxy.service.js');
		jest.spyOn(BrowserProxyService.getInstance(), 'getDeviceId').mockReturnValue(null);
		jest.spyOn(BrowserProxyService.getInstance(), 'isConnected').mockReturnValue(false);
		expect((await request(app).get('/api/browser/sessions/live-endpoint')).body.data).toEqual({ v: 1, deviceId: null, relayConnected: false });

		jest.spyOn(IdeRelayLocalGateway, 'current').mockReturnValue({ deviceId: 'dev-local' } as unknown as InstanceType<typeof IdeRelayLocalGateway>);
		expect((await request(app).get('/api/browser/sessions/live-endpoint')).body.data).toEqual({ v: 1, deviceId: 'dev-local', relayConnected: true });
	});

	it('is a 503 when no browser is connected', async () => {
		sessions.takeControl('pia');
		jest.spyOn(BrowserBridgeService.getInstance(), 'isConnected').mockReturnValue(false);
		jest.spyOn(BrowserBridgeService.getInstance(), 'hasDirectClient').mockReturnValue(false);

		const res = await post({ kind: 'back' });

		expect(res.status).toBe(503);
		expect(res.body.code).toBe('NO_BROWSER_CLIENT');
	});
});

describe('POST /sessions/:id/pending/:pendingId — with browser approval cards', () => {
	afterEach(async () => {
		const { BrowserApprovalService } = await import('../../services/browser/browser-approval.service.js');
		BrowserApprovalService.setInstance(null);
	});

	it('answers through the approval service, so the Slack card settles too', async () => {
		const { BrowserApprovalService } = await import('../../services/browser/browser-approval.service.js');
		const answerFromBrowserPage = jest.fn().mockResolvedValue({ id: 'vera', agentSession: 'vera', status: 'acting' });
		BrowserApprovalService.setInstance({ answerFromBrowserPage } as unknown as InstanceType<typeof BrowserApprovalService>);
		const app = express();
		app.use(ownerUnlessAgentForTests);
		app.use(express.json());
		app.use('/api/browser', createBrowserRouter());

		const ok = await request(app).post('/api/browser/sessions/vera/pending/vera:1:1').send({ decision: 'approve' });
		expect(ok.status).toBe(200);
		expect(answerFromBrowserPage).toHaveBeenCalledWith('vera', 'vera:1:1', 'approve');
		expect(ok.body.data.session).toMatchObject({ agentSession: 'vera' });

		answerFromBrowserPage.mockResolvedValueOnce(undefined);
		const missing = await request(app).post('/api/browser/sessions/vera/pending/nope').send({ decision: 'reject' });
		expect(missing.status).toBe(404);

		const bad = await request(app).post('/api/browser/sessions/vera/pending/nope').send({ decision: 'maybe' });
		expect(bad.status).toBe(400);
	});
});

describe('owner-only approvals and no-session bypass (2026-10-03 LinkedIn post)', () => {
	const makeApp = (): express.Application => {
		const app = express();
		app.use(express.json());
		app.use('/api/browser', createBrowserRouter());
		return app;
	};

	afterEach(() => {
		BrowserBridgeService.resetInstance();
	});

	it('an agent cannot approve its own held action', async () => {
		const res = await request(makeApp())
			.post('/api/browser/sessions/ella/pending/ella:1:1')
			.set('X-Agent-Session', 'ella')
			.send({ decision: 'approve' });
		expect(res.status).toBe(403);
		expect(res.body.code).toBe('agent_not_owner');
	});

	it('an agent cannot take control (owner input is never held)', async () => {
		const res = await request(makeApp())
			.post('/api/browser/sessions/ella/take-control')
			.set('X-Agent-Session', 'ella')
			.send({});
		expect(res.status).toBe(403);
	});

	it('an irreversible action without X-Agent-Session is refused, not sent', async () => {
		const bridge = BrowserBridgeService.getInstance();
		markBridgeConnected(bridge);
		const send = jest.spyOn(bridge, 'sendCommand').mockResolvedValue({ id: 'r', success: true, result: {} });
		const res = await request(makeApp())
			.post('/api/browser/click')
			.send({ selector: 'button.comments-comment-box__submit-button' });
		expect(res.status).toBe(403);
		expect(res.body.code).toBe('agent_session_required');
		expect(send).not.toHaveBeenCalled();
	});

	it('a submitting keystroke from an identified agent is held (409), not sent', async () => {
		const bridge = BrowserBridgeService.getInstance();
		markBridgeConnected(bridge);
		const send = jest.spyOn(bridge, 'sendCommandForAgent').mockResolvedValue({ id: 'r', success: true, result: {} });
		const res = await request(makeApp())
			.post('/api/browser/press-key')
			.set('X-Agent-Session', 'ella-held-key')
			.send({ key: 'Ctrl+Enter' });
		expect(res.status).toBe(409);
		expect(res.body.code).toBe('awaiting_owner');
		// Only the tab-URL lookup reached the browser; the key did not.
		expect(send.mock.calls.map((c) => c[1])).toEqual(['getTabs']);
	});
});

describe('Crewly tab group is known from startup (crewly#1014 review #4)', () => {
	it('creating the router subscribes to the tab inventory', async () => {
		const { resetCrewlyTabsForTesting } = await import('./browser.controller.js');
		resetCrewlyTabsForTesting();
		BrowserBridgeService.resetInstance();
		const spy = jest.spyOn(BrowserBridgeService.getInstance(), 'onTabInventory');
		createBrowserRouter();
		expect(spy).toHaveBeenCalledTimes(1);
		BrowserBridgeService.resetInstance();
	});
});

describe('Browser Controller — choosing between several browsers', () => {
	let app: express.Application;
	const mini = { instanceId: 'aaaa1111-mini', instanceName: 'Chrome (macOS)', sessionId: 's1', lastSeenAt: '2026-11-20T10:00:00Z' };
	const mbp = { instanceId: 'bbbb2222-mbp', instanceName: 'Chrome (macOS)', sessionId: 's2', lastSeenAt: '2026-11-20T11:00:00Z' };

	/**
	 * A proxy that reports two connected browsers and an in-memory pin store.
	 *
	 * @returns The proxy and the pin-store spies
	 */
	async function twoBrowsers(): Promise<{ proxy: import('../../services/browser/browser-proxy.service.js').BrowserProxyService; pins: Record<string, jest.Mock> }> {
		const { BrowserProxyService } = await import('../../services/browser/browser-proxy.service.js');
		const proxy = BrowserProxyService.getInstance();
		jest.spyOn(proxy, 'isAvailable').mockReturnValue(true);
		jest.spyOn(proxy, 'getInstances').mockReturnValue([mini, mbp]);
		const pins = {
			pinFor: jest.fn(),
			describe: jest.fn().mockReturnValue({}),
			set: jest.fn((b: { instanceId: string; instanceName: string }) => ({ ...b, pinnedAt: 'now' })),
			clear: jest.fn().mockReturnValue(true),
		};
		jest.spyOn(proxy, 'getPinStore').mockReturnValue(pins as unknown as ReturnType<typeof proxy.getPinStore>);
		return { proxy, pins };
	}

	beforeEach(() => {
		BrowserBridgeService.resetInstance();
		app = express();
		app.use(ownerUnlessAgentForTests);
		app.use(express.json());
		app.use('/api/browser', createBrowserRouter());
		jest.restoreAllMocks();
	});

	afterEach(() => {
		BrowserBridgeService.resetInstance();
		jest.restoreAllMocks();
	});

	it('answers 409 BROWSER_AMBIGUOUS with the candidates instead of picking one', async () => {
		const { proxy } = await twoBrowsers();
		const { BrowserTargetError } = await import('../../services/browser/browser-target.js');
		jest.spyOn(BrowserBridgeService.getInstance(), 'sendCommandForAgent').mockRejectedValue(
			new BrowserTargetError('BROWSER_AMBIGUOUS', '2 browsers are connected', [{ id: mini.instanceId, name: mini.instanceName }, { id: mbp.instanceId, name: mbp.instanceName }]),
		);
		const relayed = jest.spyOn(proxy, 'sendCommand');

		const res = await request(app).post('/api/browser/navigate').set('X-Agent-Session', 'ce-owen').send({ url: 'https://example.com' });

		expect(res.status).toBe(409);
		expect(res.body.code).toBe('BROWSER_AMBIGUOUS');
		expect(res.body.browsers).toHaveLength(2);
		expect(relayed).not.toHaveBeenCalled();
	});

	it('never falls back to another browser when the named one fails', async () => {
		const { proxy } = await twoBrowsers();
		jest.spyOn(proxy, 'sendCommand').mockRejectedValue(new Error("Browser command 'navigate' timed out after 5ms"));
		const other = jest.spyOn(BrowserBridgeService.getInstance(), 'sendCommandForAgent');

		const res = await request(app)
			.post('/api/browser/navigate')
			.set('X-Agent-Session', 'ce-owen')
			.send({ url: 'https://example.com', instance: mini.instanceId });

		expect(res.status).toBe(504);
		expect(other).not.toHaveBeenCalled();
	});

	it('opens the agent\'s tab in the browser the bind call names', async () => {
		await twoBrowsers();
		const bind = jest.spyOn(BrowserBridgeService.getInstance(), 'bindAgentTab').mockResolvedValue({
			agentSession: 'ce-owen',
			tabId: 7,
			instanceId: mini.instanceId,
			boundAt: new Date(),
			lastActivityAt: new Date(),
		});

		const res = await request(app).post('/api/browser/bind').set('X-Agent-Session', 'ce-owen').send({ instance: 'aaaa1111' });

		expect(res.status).toBe(200);
		expect(res.body.data.instanceId).toBe(mini.instanceId);
		expect(bind).toHaveBeenCalledWith('ce-owen', expect.objectContaining({ instance: 'aaaa1111' }));
	});

	it('lists browsers with a label that tells same-named ones apart', async () => {
		const { pins } = await twoBrowsers();
		pins.describe.mockReturnValue({ agent: { instanceId: mbp.instanceId, instanceName: mbp.instanceName, pinnedAt: 'now' } });

		const res = await request(app).get('/api/browser/instances').set('X-Agent-Session', 'ce-owen');

		expect(res.body.instances.map((i: { label: string }) => i.label)).toEqual(['Chrome (macOS) [id aaaa1111]', 'Chrome (macOS) [id bbbb2222]']);
		expect(res.body.instances[1].yourChoice).toBe(true);
		expect(res.body.instances[0].yourChoice).toBeUndefined();
	});

	describe('POST /api/browser/pin', () => {
		it('remembers a browser for the calling agent, by id prefix', async () => {
			const { pins } = await twoBrowsers();
			const res = await request(app).post('/api/browser/pin').set('X-Agent-Session', 'ce-owen').send({ instance: 'aaaa1111' });

			expect(res.status).toBe(200);
			expect(res.body.data.scope).toBe('agent');
			expect(pins.set).toHaveBeenCalledWith(mini, 'ce-owen');
		});

		it('rejects a name two browsers share and one that is not connected', async () => {
			const { pins } = await twoBrowsers();
			const shared = await request(app).post('/api/browser/pin').set('X-Agent-Session', 'ce-owen').send({ instance: 'Chrome (macOS)' });
			const missing = await request(app).post('/api/browser/pin').set('X-Agent-Session', 'ce-owen').send({ instance: 'Firefox' });

			expect(shared.status).toBe(409);
			expect(shared.body.code).toBe('BROWSER_AMBIGUOUS');
			expect(missing.body.code).toBe('BROWSER_NOT_CONNECTED');
			expect(pins.set).not.toHaveBeenCalled();
		});

		it('keeps the machine default for the owner and the orchestrator', async () => {
			const { pins } = await twoBrowsers();
			const member = await request(app).post('/api/browser/pin').set('X-Agent-Session', 'ce-owen').send({ instance: 'aaaa1111', machineDefault: true });
			const orc = await request(app).post('/api/browser/pin').set('X-Agent-Session', 'crewly-orc').send({ instance: 'aaaa1111', machineDefault: true });

			expect(member.status).toBe(403);
			expect(orc.status).toBe(200);
			expect(orc.body.data.scope).toBe('machine');
			expect(pins.set).toHaveBeenCalledTimes(1);
			expect(pins.set).toHaveBeenCalledWith(mini, undefined);
		});

		it('lets the owner set the machine default and warns when a tab is still open elsewhere', async () => {
			const { pins } = await twoBrowsers();
			const owner = await request(app).post('/api/browser/pin').send({ instance: 'bbbb2222', machineDefault: true });
			expect(owner.status).toBe(200);
			expect(pins.set).toHaveBeenCalledWith(mbp, undefined);

			jest.spyOn(BrowserBridgeService.getInstance(), 'getBinding').mockReturnValue({
				agentSession: 'ce-owen',
				tabId: 7,
				instanceId: mini.instanceId,
				boundAt: new Date(),
				lastActivityAt: new Date(),
			});
			const switched = await request(app).post('/api/browser/pin').set('X-Agent-Session', 'ce-owen').send({ instance: 'bbbb2222' });
			expect(switched.body.data.note).toContain('--action done');
			const same = await request(app).post('/api/browser/pin').set('X-Agent-Session', 'ce-owen').send({ instance: 'aaaa1111' });
			expect(same.body.data.note).toBeUndefined();
		});

		it('forgets a choice and needs an agent unless it is the machine default', async () => {
			const { pins } = await twoBrowsers();
			const cleared = await request(app).post('/api/browser/pin').set('X-Agent-Session', 'ce-owen').send({ clear: true });
			const anonymous = await request(app).post('/api/browser/pin').send({ instance: 'aaaa1111' });

			expect(cleared.body.data.cleared).toBe(true);
			expect(pins.clear).toHaveBeenCalledWith('ce-owen');
			expect(anonymous.status).toBe(400);
		});
	});
});
